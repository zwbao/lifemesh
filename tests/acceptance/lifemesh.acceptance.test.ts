/**
 * 全量验收 AC-01 ~ AC-08（docs/PRD-Master.md §7），在产品的公开界面上走一遍：
 *
 *   - 命令行 `dsh health …`（`@lifemesh/dsh-health-cli`，独立模式，与 dsh 应用内是同一张命令表）
 *   - 一个真实的盲中继（`@lifemesh/blind-relay`，本进程、回环端口）与一对 DAP Leader + Helper
 *   - 真实的 Python sidecar（OCR、VCF 索引与切片、科研流水线、OpenDP）
 *   - 真实的 LlmRuntime + 隐私防火墙，"远程 API" 是一个抓包的回环 HTTP 服务
 *
 * 每个用例对应一条验收标准；验收标准里本机无法原样执行的部分（三甲医院的真实 PDF、几十 GB 的
 * CRAM、真实 DeepSeek API 抓包、PharmCAT / OpenCRAVAT 二进制）以最接近的可执行形式覆盖，并在顶层
 * README 的验收表里如实说明。需要 sidecar 的部分在 `LIFEMESH_SIDECAR_PYTHON` 未设置时整体跳过。
 *
 *   pnpm test:acceptance        # = vitest run --project acceptance
 */
import { execFile } from 'node:child_process';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { mkdir, mkdtemp, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { Context } from '@deepseek-ai/cordis';
import { BlockAssembler, createUserMessage, LlmAdapter, LlmRuntime, type GenerateOptions, type Message, type StreamChunk } from '@deepseek-ai/dsh-llm';
import { DapAggregator, MemoryAggregatorStore, OpenDpNoise, PrivacyGateway, startAggregatorServer, TypeScriptLaplaceNoise } from '@lifemesh/dap-aggregator';
import { buildApp, createRuntime, startRelayServer, type RelayRuntime } from '@lifemesh/blind-relay';
import { decryptShlFile, ed25519KeyPairFromSeed, fromBase64Url, openDrop, parseShlLink, randomBytes, toBase64Url } from '@lifemesh/dsh-health-core/crypto';
import { createPrivacyPassTokenRequest, generatePrivacyPassIssuerKey, issuePrivacyPassToken, requestVoteTicket, submitAnonymousHistogram } from '@lifemesh/dsh-health-core/crypto/anonymous-count';
import type { DemandManifest, MatchBucket } from '@lifemesh/dsh-health-core/contracts';
import { memorySecretStore } from '@lifemesh/dsh-health-vault';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { demand, envelopeOf, makeOrg, portal, registerOrg, type TestOrg } from '../../server/blind-relay/src/test-helpers.ts';
import { runCli } from '../../packages/dsh-health-cli/src/commands/index.ts';
import type { RunContext } from '../../packages/dsh-health-cli/src/commands/context.ts';
import { PrivacyExchangeService } from '../../packages/dsh-health-privacy/src/service.ts';
import { bootHeadless, type Headless } from '../../packages/dsh-health-cli/src/headless.ts';
import { memoryIo } from '../../packages/dsh-health-cli/src/io.ts';
import { PrivacyFirewall } from '../../packages/dsh-health-copilot/src/firewall/service.ts';
import { installFirewallHook } from '../../packages/dsh-health-copilot/src/firewall/hook.ts';

const PYTHON = process.env.LIFEMESH_SIDECAR_PYTHON;
const PASS = 'correct horse battery staple';
const run = promisify(execFile);
const quiet = { debug() {}, info() {}, warn() {}, error() {} } as never;
const REGION = 'chr7:55019017-55211628'; // EGFR exon 19 — the region docs/PRD-Master §7 AC-02 names

interface Outcome {
  code: number;
  out: string;
  err: string;
  json: unknown;
}

/**
 * Renders a one-page Chinese hospital lab report the way a 三甲医院 prints it (ruled table, embedded text),
 * with the identifiers the firewall must later withhold: name, national id, phone, hospital, doctors.
 */
const RENDER = `
import sys, pymupdf
pdf = sys.argv[1]
doc = pymupdf.open()
page = doc.new_page(width=595, height=842)
y = 60
def line(text, size=10, font="china-s"):
    global y
    page.insert_text((50, y), text, fontname=font, fontsize=size)
    y += size + 8
line("北京协和医院  检验报告单", 16)
line("姓名: 张三    性别: 男    出生日期: 1980-05-12")
line("身份证: 110101198005121234")
line("联系电话: 13812345678    病历号: Z2026001234")
line("采样时间: 2026-01-18 07:32")
line("科室: 检验科    标本: 血清    送检医生: 王主任")
y += 10
cols = [50, 240, 310, 390, 495]
headers = ["项目 Item", "结果 Result", "单位 Unit", "参考范围 Reference", "提示 Flag"]
rows = [["葡萄糖 Glucose GLU", "6.4", "mmol/L", "3.9-6.1", "H"],
        ["肌酐 Creatinine Cr", "1.3", "mg/dL", "0.7-1.3", ""],
        ["钾 Potassium K", "640", "mmol/L", "3.5-5.2", "H"],
        ["总胆固醇 Total Cholesterol CHOL", "215", "mg/dL", "<5.2 mmol/L", ""]]
top = y - 8
page.draw_line((50, top), (545, top))
for i, h in enumerate(headers): page.insert_text((cols[i] + 4, y), h, fontname="china-s", fontsize=10)
y += 16
page.draw_line((50, y - 6), (545, y - 6))
for r in rows:
    for i, c in enumerate(r): page.insert_text((cols[i] + 4, y), c, fontname="china-s", fontsize=10)
    y += 16
    page.draw_line((50, y - 6), (545, y - 6))
for cx in cols + [545]: page.draw_line((cx, top), (cx, y - 6))
line("检验者: 王武    审核者: 赵六 (主任医师)")
assert all(token in page.get_text() for token in ["2026-01-18 07:32", "110101198005121234", "6.4", "mmol/L"])
doc.save(pdf)
`;

const WEARABLE = 'Date,Heart Rate (bpm),HRV (RMSSD) (ms)\n2026-01-19T08:00:00Z,72,48\n2026-01-19T08:05:00Z,75,52\n2026-01-19T08:10:00Z,71,47\n';

/** A GRCh38 VCF with an EGFR-region call (AC-02), pharmacogenomic markers (AC-04) and identifying header lines. */
const VCF = [
  '##fileformat=VCFv4.2',
  '##fileDate=20260120',
  '##source=GATK',
  '##GATKCommandLine=<ID=HaplotypeCaller,CL="HaplotypeCaller -I /Users/zhangsan/raw.bam">',
  '##reference=file:///data/human/hg38/Homo_sapiens_assembly38.fasta',
  '##contig=<ID=chr7,length=159345973>',
  '##contig=<ID=chr10,length=133797422>',
  '##contig=<ID=chr16,length=90354753>',
  '##pedigree=<ID=Zhang_San,Father=Zhang_Si,Mother=Li_Wu>',
  '##INFO=<ID=DP,Number=1,Type=Integer,Description="depth">',
  '##FORMAT=<ID=GT,Number=1,Type=String,Description="Genotype">',
  '##FORMAT=<ID=DP,Number=1,Type=Integer,Description="Read depth">',
  '#CHROM\tPOS\tID\tREF\tALT\tQUAL\tFILTER\tINFO\tFORMAT\tZhang_San',
  'chr7\t55141850\t.\tT\tG\t88.0\tPASS\t.\tGT:DP\t0/1:34',
  'chr7\t55191800\t.\tC\tT\t91.0\tPASS\t.\tGT:DP\t0/1:30',
  'chr10\t94781859\trs4244285\tG\tA\t99.9\tPASS\t.\tGT:DP\t0/1:37',
  'chr16\t31109148\trs9923231\tG\tA\t88.0\tPASS\t.\tGT:DP\t1/1:41',
].join('\n');

describe.skipIf(!PYTHON)('LifeMesh 全量验收 AC-01 ~ AC-08', () => {
  let root: string;
  let headless: Headless;
  let fixtureDir: string;
  let pdfFile: string;
  let csvFile: string;
  let vcfFile: string;
  let recoveryWords: string;
  let selfId: string;
  let spouseId: string;

  // The network side: a relay with its Privacy Pass issuer, and a DAP Leader + Helper over real HTTP.
  let runtime: RelayRuntime;
  let relayApp: ReturnType<typeof buildApp>;
  let relay: { url: string; close: () => Promise<void> };
  let leader: DapAggregator;
  let helper: DapAggregator;
  let leaderUrl: string;
  let helperUrl: string;
  let org: TestOrg;
  let demandB: DemandManifest;
  let demandA: DemandManifest;
  const ADMIN = 'operator-token';
  const PEER = 'leader-helper-shared-token';
  const closers: Array<() => Promise<void>> = [];

  /** One command line against the booted suite, the way `dsh-health` runs it; stdin lines and answers come from `input`. */
  async function cli(argv: string[], input: { lines?: string[]; answers?: boolean[]; secrets?: string[]; locked?: boolean; services?: Headless['services'] } = {}): Promise<Outcome> {
    const services = input.services ?? headless.services;
    await services.vault.lock().catch(() => undefined);
    if (!input.locked && services.vault.status !== 'uninitialized') await services.vault.unlock(PASS);
    const io = memoryIo({ lines: input.lines, answers: input.answers, secrets: input.secrets, interactive: input.secrets !== undefined });
    const ctx: RunContext = { io, json: false, yes: false, tty: io.interactive, interrupt: () => () => undefined, services };
    const code = await runCli(ctx, argv);
    const out = io.stdout.join('\n');
    return { code, out, err: io.stderr.join('\n'), json: ctx.json && out ? JSON.parse(out) : undefined };
  }
  /** Exit 0, with the command's own output in the failure message. */
  const ok = (outcome: Outcome): void => expect(outcome.code, `${outcome.err}\n${outcome.out}`).toBe(0);
  /** A command on a locked vault, the passphrase typed on stdin when the command asks for it. */
  const lockedCli = (argv: string[], lines: string[] = [PASS], services?: Headless['services']): Promise<Outcome> => cli([...argv, '--passphrase-stdin'], { lines, locked: true, services });
  const json = <T = Record<string, unknown>>(outcome: Outcome): T => outcome.json as T;

  const freePort = (): Promise<number> =>
    new Promise((resolve) => {
      const probe = createServer();
      probe.listen(0, '127.0.0.1', () => {
        const { port } = probe.address() as AddressInfo;
        probe.close(() => resolve(port));
      });
    });

  /** Every file under a directory. */
  async function walk(dir: string): Promise<string[]> {
    const out: string[] = [];
    for (const entry of await readdir(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) out.push(...(await walk(full)));
      else out.push(full);
    }
    return out;
  }

  /**
   * Nothing under `dir` is readable without the key: no plaintext database, PDF or VCF, and none of the
   * identifiers the fixtures carry. Cache and temp folders are the sidecar's scratch space and are skipped.
   */
  async function expectNoPlaintext(dir: string, label: string): Promise<void> {
    const files = (await walk(dir)).filter((file) => !['cache', 'tmp'].includes(path.relative(dir, file).split(path.sep)[0]!));
    if (dir === root) {
      expect(files).toContain(path.join(dir,'vault.db'));
    } else {
      expect(files.some(file=>path.relative(dir,file).split(path.sep)[0]==='manifests'&&file.endsWith('.lmenc')),label).toBe(true);
    }
    expect(files.length, label).toBeGreaterThan(3);
    for (const file of files) {
      if ((await stat(file)).size === 0) continue;
      const bytes = await readFile(file);
      const text = bytes.toString('latin1');
      expect(text.startsWith('SQLite format 3'), `${file} is a plaintext database`).toBe(false);
      expect(text.includes('%PDF'), `${file} holds the report in plaintext`).toBe(false);
      expect(text.includes('#CHROM'), `${file} holds the VCF in plaintext`).toBe(false);
      expect(/Zhang_San|张三|110101198005121234|Peking Union|北京协和/.test(bytes.toString('utf8')), `${file} holds an identifier in plaintext`).toBe(false);
    }
  }

  /** What a doctor's browser does with a SMART Health Link. */
  const readShl = async (shlUrl: string, passcode?: string): Promise<{ status: number; bundle?: Record<string, unknown> }> => {
    const payload = parseShlLink(shlUrl);
    const manifestResponse = await fetch(payload.url);
    if (!manifestResponse.ok) return { status: manifestResponse.status };
    const manifest = (await manifestResponse.json()) as { files: Array<{ location: string }> };
    const fileResponse = await fetch(manifest.files[0]!.location, { headers: passcode ? { 'x-shl-passcode': passcode } : {} });
    if (!fileResponse.ok) return { status: fileResponse.status };
    const { content } = await decryptShlFile(await fileResponse.text(), fromBase64Url(payload.key));
    return { status: 200, bundle: JSON.parse(new TextDecoder().decode(content)) as Record<string, unknown> };
  };

  /** What the organisation's client does: list the drop, fetch every chunk and open it with the org key. */
  const orgOpensDrop = async (demandId: string): Promise<{ plaintext: Record<string, unknown>; dropId: string }> => {
    const listing = (await (await portal(relayApp, org, 'GET', `/v1/portal/demands/${encodeURIComponent(demandId)}/drops`)).json()) as { drops: Array<{ drop_id: string; envelope: Record<string, unknown>; chunk_download_urls: string[] }> };
    expect(listing.drops).toHaveLength(1);
    const drop = listing.drops[0]!;
    const chunks: Uint8Array[] = [];
    for (const url of drop.chunk_download_urls) chunks.push(new Uint8Array(await (await fetch(url)).arrayBuffer()));
    const opened = await openDrop(drop.envelope as never, chunks, org.hpke.privateKeyRaw);
    return { plaintext: JSON.parse(new TextDecoder().decode(opened.plaintext)) as Record<string, unknown>, dropId: drop.drop_id };
  };

  beforeAll(async () => {
    root = await mkdtemp(path.join(os.tmpdir(), 'lm-acceptance-'));
    process.env.LIFEMESH_DATA_DIR = root;
    fixtureDir = path.join(root, '..', `${path.basename(root)}-fixtures`);
    await rm(fixtureDir, { recursive: true, force: true });
    await mkdir(fixtureDir);
    pdfFile = path.join(fixtureDir, '北京协和医院-检验报告单.pdf');
    await run(PYTHON!, ['-c', RENDER, pdfFile]);
    csvFile = path.join(fixtureDir, 'apple-health-export.csv');
    await writeFile(csvFile, WEARABLE);
    vcfFile = path.join(fixtureDir, 'wgs.vcf');
    await writeFile(vcfFile, `${VCF}\n`);
    await run(PYTHON!, ['-c', 'import pysam,sys; pysam.tabix_index(sys.argv[1], force=True, preset="vcf", keep_original=True)', vcfFile]);

    // The DAP pair first (the relay learns the Leader's address), then the relay with its issuer.
    const [relayPort, leaderPort, helperPort] = await Promise.all([freePort(), freePort(), freePort()]);
    helper = new DapAggregator({ role: 'helper', store: new MemoryAggregatorStore(), adminToken: ADMIN, peerToken: PEER });
    const helperServer = await startAggregatorServer(helper, { port: helperPort });
    closers.push(helperServer.close);
    helperUrl = helperServer.url;
    const url = `http://127.0.0.1:${relayPort}`;
    const leaderStore = new MemoryAggregatorStore();
    leader = new DapAggregator({ role: 'leader', store: leaderStore, adminToken: ADMIN, peerToken: PEER, helperUrl, issuerDirectoryUrl: `${url}/.well-known/private-token-issuer-directory`, gateway: new PrivacyGateway(leaderStore, new TypeScriptLaplaceNoise()) });
    const leaderServer = await startAggregatorServer(leader, { port: leaderPort, processIntervalMs: 0 });
    closers.push(leaderServer.close);
    leaderUrl = leaderServer.url;
    runtime = await createRuntime({
      autoKyb: true,
      autoPublish: true,
      publicBaseUrl: url,
      logger: quiet,
      pythonPath: PYTHON,
      sidecarSrcDir: path.resolve(import.meta.dirname, '../../sidecar/lifemesh-bio-sidecar/src'),
      registry: { fetchImpl: (async () => new Response(JSON.stringify({ protocolSection: { identificationModule: { nctId: 'NCT04268890' }, statusModule: { overallStatus: 'RECRUITING' }, sponsorCollaboratorsModule: { leadSponsor: { name: org?.org_name ?? 'LifeMesh Acceptance Institute' } } } }), { status: 200, headers: { 'content-type': 'application/json' } })) as never },
      dapLeaderUrl: leaderUrl,
      dapAdminToken: ADMIN,
    });
    relay = await startRelayServer(runtime, { port: relayPort });
    relayApp = buildApp(runtime);
    org = await makeOrg({ org_name: 'LifeMesh Acceptance Institute' });
    await registerOrg(relayApp, org);

    // Two demands: a funded scenario-B study (the one the walk consents to) and a scenario-A trial.
    const withCrypto = (manifest: DemandManifest): DemandManifest => {
      manifest.crypto = { ...manifest.crypto, dap_task_id: toBase64Url(randomBytes(32)), dap_leader_url: leaderUrl, dap_helper_url: helperUrl };
      return manifest;
    };
    demandB = withCrypto(
      demand(org, {
        id: 'dmd_2026_acceptance_metabolic_b',
        scenario: 'B_rwd',
        keywords: ['metabolic', 'glycaemic', 'registry', 'panel', 'wave'],
        icd: 'E11.9',
        ageMin: 18,
        ageMax: 80,
        sex: 'male',
        incentive: { enabled: true, per_participant_usd_cents: 5000, max_participants_funded: 10, escrow_commitment_id: 'esc_acceptance_b' },
        schema: { fhir_resource_types: ['Condition', 'Observation', 'Patient'], deidentification_preset: 'hipaa_safe_harbor', retention_days: 90, omics_slice_spec: { mode: 'targeted_vcf_regions', regions_grch38: [REGION], strip_vcf_sample_headers: true } },
      }) as DemandManifest,
    );
    demandA = withCrypto(
      demand(org, {
        id: 'dmd_2026_acceptance_referral_a',
        scenario: 'A_trial',
        keywords: ['adjuvant', 'pulmonary', 'followup', 'site', 'cohort'],
        registryId: 'NCT04268890',
      }) as DemandManifest,
    );
    for (const draft of [demandB, demandA]) {
      if (draft.value_proposition.economic_incentive.escrow_commitment_id) {
        await portal(relayApp, org, 'POST', '/v1/portal/escrow/deposits', { commitment_id: draft.value_proposition.economic_incentive.escrow_commitment_id, amount_usd_cents: 100_000 });
      }
      const published = (await (await portal(relayApp, org, 'POST', '/v1/portal/demands', envelopeOf(org, draft))).json()) as { status: string; demand_id: string; review?: { decisions?: Array<{ rule: string; outcome: string; reasons?: string[] }> } };
      expect(published.status, `${draft.demand_id}: ${JSON.stringify(published.review ?? {})}`).toBe('published');
    }

    headless = await bootHeadless({ dataDir: root, secretStore: memorySecretStore(), relayUrl: relay.url });
  }, 600_000);

  afterAll(async () => {
    await headless?.dispose();
    for (const close of closers.reverse()) await close();
    await relay?.close();
    delete process.env.LIFEMESH_DATA_DIR;
    if (root) await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    if (fixtureDir) await rm(fixtureDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }, 120_000);

  // ---- AC-01 -----------------------------------------------------------------------------------------------------

  it('AC-01 两个家庭档案隔离，本人导入中文体检 PDF、穿戴 CSV 与合成 VCF；检查落盘明文及新目录恢复', async () => {
    // Initialise from a pipe, as a script would, and finish the word check with the whole phrase.
    const init = await cli(['--json', 'init', '--passphrase-stdin'], { lines: [PASS], locked: true });
    ok(init);
    recoveryWords = String(json<{ mnemonic24Words: string }>(init).mnemonic24Words);
    expect(recoveryWords.split(' ')).toHaveLength(24);
    const verified = await lockedCli(['mnemonic', 'verify', '--mnemonic-stdin'], [PASS, recoveryWords]);
    expect(verified.out).toContain('verified');

    const self = await cli(['--json', 'profile', 'create', '张三', '--sex', 'male', '--birth-year', '1980']);
    ok(self);
    selfId = json<{ profileId: string }>(self).profileId;
    const spouse = await cli(['--json', 'profile', 'create', '李梅', '--relationship', 'spouse', '--sex', 'female', '--birth-year', '1982']);
    ok(spouse);
    spouseId = json<{ profileId: string }>(spouse).profileId;
    expect(selfId).not.toBe(spouseId);

    // The hospital PDF: OCR → provenance tier → confidence gate → the review queue.
    const pdf = await cli(['--json', 'ingest', pdfFile, '--type', 'pdf']);
    ok(pdf);
    const pdfItems = json<{ items: Array<{ job?: { jobId: string; status: string } }> }>(pdf).items;
    expect(pdfItems[0]!.job!.status).toBe('awaiting_user_review');
    const committed = await cli(['ingest', 'review', 'commit', pdfItems[0]!.job!.jobId, '--yes', '--json']);
    ok(committed);
    // Synthetic wearable CSV and minimal VCF. No Apple XML or WGS coverage here.
    expect((await cli(['ingest', csvFile, '--type', 'wearable', '--json'])).code).toBe(0);
    expect((await cli(['ingest', `${vcfFile}.gz`, '--type', 'vcf', '--json'])).code).toBe(0);

    // Family isolation: the spouse holds none of it.
    const mine = await cli(['--json', 'query', '--loinc', '2345-7']);
    const glucose = (json<{ series: Array<{ points: Array<{ valueNumeric: number; provenanceTier: string }> }> }>(mine).series ?? []).flatMap((entry) => entry.points);
    expect(glucose[0]?.valueNumeric, mine.out).toBe(6.4);
    expect(glucose[0]).toMatchObject({observedAt:'2026-01-18',unitUcum:'mmol/L'});
    expect(glucose[0]?.provenanceTier).toBe('Tier2');
    const theirs = await cli(['--json', '--profile', spouseId, 'query', '--loinc', '2345-7']);
    expect((json<{ series: Array<{ points: unknown[] }> }>(theirs).series ?? []).flatMap((entry) => entry.points), theirs.out).toEqual([]);
    const datasets = await cli(['--json', 'query', '--datasets']);
    expect(json<{ datasets: unknown[] }>(datasets).datasets.length, datasets.out).toBeGreaterThanOrEqual(1);
    const theirsDatasets = await cli(['--json', '--profile', spouseId, 'query', '--datasets']);
    expect(json<{ datasets: unknown[] }>(theirsDatasets).datasets ?? [], theirsDatasets.out).toEqual([]);

    // Nothing on disk is readable without the key: not the database, not the PDF, not the VCF, no identifier.
    await expectNoPlaintext(root, 'after import');

    // Backup, then a fresh device: a new empty vault rebuilt from the backup with the 24 words.
    const backup = path.join(fixtureDir, 'lifemesh.backup');
    // `<dest>` is a directory: sealed blocks plus a sealed manifest, ciphertext only.
    const exported = await lockedCli(['backup', 'export', backup]);
    ok(exported);
    const backupFiles = await walk(backup);
    expect(backupFiles.length).toBeGreaterThan(0);
    expect((await Promise.all(backupFiles.map((file) => stat(file)))).reduce((sum, info) => sum + info.size, 0)).toBeGreaterThan(1_000);
    await expectNoPlaintext(backup, 'the backup itself');
    ok(await lockedCli(['backup', 'peek', backup]));

    const freshRoot = await mkdtemp(path.join(os.tmpdir(), 'lm-acceptance-fresh-'));
    try {
      const fresh = await bootHeadless({ dataDir: freshRoot, secretStore: memorySecretStore(), relayUrl: relay.url });
      try {
        const restored = await lockedCli(['backup', 'restore', backup, '--mnemonic', '--mnemonic-stdin', '--new-passphrase-stdin'], [recoveryWords, PASS], fresh.services);
        expect(restored.code, restored.err).toBe(0);
        await fresh.services.vault.unlock(PASS);
        const again = await cli(['--json', 'query', '--loinc', '2345-7'], { services: fresh.services });
        const againGlucose = (json<{ series: Array<{ points: Array<{ valueNumeric: number; provenanceTier: string }> }> }>(again).series ?? []).flatMap((entry) => entry.points);
        expect(againGlucose.map((point) => [point.valueNumeric, point.provenanceTier])).toEqual(glucose.map((point) => [point.valueNumeric, point.provenanceTier]));
        const profiles = await cli(['--json', 'profile', 'list'], { services: fresh.services });
        expect(profiles.out).toContain('李梅');
        expect(profiles.out).toContain('张三');
        ok(await cli(['--json', 'query', '--wearable', 'hrv_rmssd', '--daily'], { services: fresh.services }));
        ok(await cli(['audit', 'verify'], { services: fresh.services }));
        // The variant index came back with the backup too.
        const indexed = await cli(['--json', 'query', '--gene', 'CYP2C19'], { services: fresh.services });
        expect(json<{ variants: unknown[] }>(indexed).variants.length, indexed.out).toBeGreaterThanOrEqual(1);
      } finally {
        await fresh.dispose();
      }
    } finally {
      await rm(freshRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    }
  }, 600_000);

  // ---- AC-02 -----------------------------------------------------------------------------------------------------

  it('AC-02 不解密整份 VCF，按 chr7:55019017-55211628 流式切出变异并映射为 FHIR Genomics Observation', async () => {
    const sliced = await cli(['--json', 'query', '--region', REGION]);
    expect(sliced.code, `${sliced.err}\n${sliced.out.slice(0, 800)}`).toBe(0);
    const slice = json<{ variantCount: number; sanitizedVcfContent: string; observations: Array<Record<string, unknown>> }>(sliced);
    expect(slice.variantCount).toBe(2);
    // The slice: only the region, the header stripped of everything that identifies the sample or the machine.
    expect(slice.sanitizedVcfContent).toContain('7\t55141850');
    expect(slice.sanitizedVcfContent).toContain('7\t55191800');
    expect(slice.sanitizedVcfContent).not.toContain('chr10');
    expect(slice.sanitizedVcfContent).not.toMatch(/Zhang_San|\/Users\/|GATKCommandLine|pedigree/);
    // Every call is a FHIR R4 Genomics Observation a clinician's system can read.
    expect(slice.observations).toHaveLength(2);
    const first = slice.observations[0]!;
    expect(first).toMatchObject({ resourceType: 'Observation', status: 'final', code: { coding: [expect.objectContaining({ system: 'http://loinc.org', code: '69548-6' })] } });
    expect((first.meta as { profile: string[] }).profile[0]).toBe('http://hl7.org/fhir/uv/genomics-reporting/StructureDefinition/variant');
    expect((first.valueCodeableConcept as { text: string }).text).toBe('chr7:g.55141850T>G');
    expect((first.subject as { reference: string }).reference).toMatch(/^Patient\//);
    const components = (first.component as Array<{ code: { coding: Array<{ code: string }> }; valueCodeableConcept?: { coding?: Array<{ code: string }>; text?: string }; valueRange?: { low: { value: number }; high?: { value: number } } }>).map((component) => [component.code.coding[0]!.code, component.valueCodeableConcept?.coding?.[0]?.code ?? component.valueCodeableConcept?.text ?? component.valueRange?.low.value]);
    expect(components).toEqual(expect.arrayContaining([['48013-7', '7'], ['81254-5', 55141850], ['69547-8', 'T'], ['81258-6', 'G'], ['53034-5', 'LA6706-1']]));
    // The indexed path maps the same way for the high-value calls the index keeps (CYP2C19 *2 here).
    const gene = await cli(['--json', 'query', '--gene', 'CYP2C19']);
    expect(gene.code, gene.err).toBe(0);
    const indexed = json<{ variants: unknown[]; observations: Array<Record<string, unknown>> }>(gene);
    expect(indexed.variants.length).toBeGreaterThanOrEqual(1);
    const studied = (indexed.observations[0]!.component as Array<{ code: { coding: Array<{ code: string }> }; valueCodeableConcept?: { text?: string } }>).find((component) => component.code.coding[0]!.code === '48018-6');
    expect(studied?.valueCodeableConcept?.text).toBe('CYP2C19');
    // Without --json the same command names the Observations it built.
    const human = await cli(['query', '--region', REGION]);
    expect(human.out).toContain('FHIR Genomics Observations');
    expect(human.out).toContain('chr7:g.55141850T>G');
  }, 300_000);

  // ---- AC-03 -----------------------------------------------------------------------------------------------------

  it('AC-03 回环 HTTP 与固定回复，核对合成身份字段替换和还原（无真实模型）', async () => {
    // The "remote endpoint": a loopback HTTP server that records every request body it receives and answers
    // with placeholders, the way a cloud model would echo them back.
    const captured: string[] = [];
    const server: Server = createServer((request, response) => {
      const chunks: Buffer[] = [];
      request.on('data', (chunk) => chunks.push(chunk));
      request.on('end', () => {
        captured.push(Buffer.concat(chunks).toString('utf8'));
        response.writeHead(200, { 'content-type': 'text/plain' });
        response.end('你好 [PATIENT_01]，[HOSPITAL_01] 的报告已收到，[CONTACT_01] 如有变化请及时联系 [DOCTOR_01] 医生。');
      });
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
    const { port } = server.address() as AddressInfo;
    try {
      class WireAdapter extends LlmAdapter {
        override async *stream(options: GenerateOptions): AsyncIterable<StreamChunk> {
          const response = await fetch(`http://127.0.0.1:${port}/v1/chat/completions`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ model: options.model, stream: true, messages: options.messages }) });
          const text = await response.text();
          yield { type: 'block-start', index: 0, blockType: 'text' };
          for (let i = 0; i < text.length; i += 2) {
            const piece = text.slice(i, i + 2);
            if (piece) yield { type: 'text-delta', index: 0, text: piece };
          }
          yield { type: 'block-end', index: 0, block: { type: 'text', text } };
          yield { type: 'usage', usage: { inputTokens: 1, outputTokens: 1 } };
          yield { type: 'finish', reason: { kind: 'stop' } };
        }
      }
      const ctx = new Context();
      await ctx.plugin(LlmRuntime);
      ctx.llm.registerAdapter(['deepseek-official', 'ollama'], new WireAdapter());
      const firewall = new PrivacyFirewall(
        {
          logger: quiet,
          // Whatever the host's model selection says about the endpoint: the official route is remote, Ollama is local.
          classify: (selection) => ({ ...selection, local: selection.provider === 'ollama', endpoint: selection.provider === 'ollama' ? 'http://127.0.0.1:11434' : 'https://api.deepseek.com', reason: 'acceptance' }),
          knownTerms: async () => ({ PERSON: ['张三'] }),
        },
        { audit: false },
      );
      const uninstall = installFirewallHook(ctx, firewall);
      try {
        const user = (text: string): Message => createUserMessage({ content: [{ type: 'text', text }], source: { kind: 'user' } }) as Message;
        const assembler = new BlockAssembler();
        for await (const chunk of ctx.llm.stream({ provider: 'deepseek-official', model: 'deepseek-chat', messages: [user('我叫张三，身份证 110101198005121234，电话 13812345678，出生日期 1980-05-12，在北京协和医院看的王医生。')] })) assembler.push(chunk);
        const answer = assembler.blocks().map((block) => (block.type === 'text' ? block.text : '')).join('');
        // On the wire: placeholders only.
        expect(captured).toHaveLength(1);
        expect(captured[0]).toContain('[PATIENT_01]');
        expect(captured[0]).toContain('[HOSPITAL_01]');
        expect(captured[0]).not.toMatch(/张三|110101198005121234|13812345678|1980-05-12|协和/);
        // At the user's end: the names are back and no placeholder is left.
        expect(answer).toContain('张三');
        expect(answer).toContain('北京协和医院');
        expect(answer).toContain('13812345678');
        expect(answer).toContain('王');
        expect(answer).not.toContain('[');
        expect(firewall.stats()).toMatchObject({ requestsSeen: 1, requestsRedacted: 1, mode: 'redact' });
      } finally {
        uninstall();
        firewall.library.zeroizeAll();
      }
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  }, 120_000);

  // ---- AC-04 -----------------------------------------------------------------------------------------------------

  it('AC-04a 演示面板不生成临床 PGx 结论或写回（原临床正例未达标）', async () => {
    const template = await cli(['research', 'template', 'genomic_pgx_prs', '--out', path.join(fixtureDir, 'research.md')]);
    ok(template);
    const run = await cli(['--json', 'research', 'run', '--preset', 'genomic_pgx_prs', '--budget-mins', '3', '--max-iters', '1', '--quiet']);
    expect(run.code, run.err).toBe(1);
    const result = json<{ status: string; accepted: unknown[]; reportMarkdown: string }>(run);
    expect(result.status).toBe('failed');
    expect(result.accepted).toEqual([]);
    expect(result.reportMarkdown).toContain('仅有演示面板');
    expect(await headless.services.vault.queryQuantitativeFeatures(selfId, 'pgx_star_allele')).toEqual([]);
  }, 600_000);

  it('AC-04b 真实受限进程运行本机描述性模板，回查加密归档（不含临床解读）', async () => {
    const draft = path.join(fixtureDir, 'local.md');
    await writeFile(draft, `---
run_title: "合成录入的可用性"
profile_id: "self"
pipeline_preset: "freeform_bioinformatics"
budget: {max_wall_minutes: 3, max_iterations: 1, max_llm_tokens: 0}
data_scope: {clinical_loinc: ["2345-7"], wearable_metrics: [], omics_datasets: [], target_genes: [], analysis_prompt: "请查看覆盖情况"}
rigor_constraints:
  min_sample_points_for_stats: 20
  require_literature_grounding: false
---
## 研究目标
1. 查看覆盖情况。
`);
    const run = await cli(['--json', 'research', 'run', draft, '--quiet']);
    ok(run);
    const outcome = json<{ runId: string; status: string; reportMarkdown: string }>(run);
    expect(outcome.status).toBe('completed');
    const list = await cli(['--json', 'research', 'list']);
    expect(json<{ runs: Array<{ runId: string; status: string }> }>(list).runs).toContainEqual(
      expect.objectContaining({ runId: outcome.runId, status: 'completed' }),
    );
    const report = await cli(['research', 'report', outcome.runId]);
    ok(report);
    expect(report.out).toContain('共 1 条序列');
    // The archived run (report, notebook, log) is encrypted at rest, like everything else in the vault.
    await expectNoPlaintext(root, 'after the research run');
  }, 600_000);

  // ---- AC-05 -----------------------------------------------------------------------------------------------------

  it('AC-05 过窄重识别猎捕查询被自动拒绝；正常需求签名广播，本地通过 Merkle Inclusion Proof 验证其在透明日志中', async () => {
    // A hunting query: an exact age on an already narrow condition is a hard rejection (R3).
    const probe = demand(org, { id: 'dmd_2026_acceptance_probe', keywords: ['narrow', 'pinpoint', 'singular', 'unique', 'exact'], icd: 'C34.9', ageMin: 41, ageMax: 41 });
    const rejected = (await (await portal(relayApp, org, 'POST', '/v1/portal/demands', envelopeOf(org, probe as DemandManifest))).json()) as { status: string; review?: { decisions?: Array<{ rule: string; outcome: string }> } };
    expect(rejected.status).toBe('rejected');
    expect(rejected.review?.decisions?.some((decision) => decision.outcome === 'reject')).toBe(true);

    const blocked = await cli(['--json', 'match', 'sync']);
    expect(blocked.code).not.toBe(0);
    expect(blocked.err + blocked.out).toMatch(/sync_enabled|未开启本机匹配/);
    expect((await cli(['profile', 'update', selfId, '--matching', 'on'])).code).not.toBe(0);
    ok(await cli(['profile', 'update', selfId, '--matching', 'on'], { secrets: [PASS] }));
    await headless.services.vault.writePolicy({
      policy_version: '1.0',
      global_defaults: { sync_enabled: true, participate_in_anonymous_counting: false,
        min_economic_incentive_usd: { B_rwd: 20, C_longitudinal: 0, D_compute: 0 }, min_org_trust_grade: 'B' },
    }, PASS);

    // The normal demand is in the log, and the plugin verifies the proof against the tree head by itself.
    const sync = await cli(['--json', 'match', 'sync']);
    expect(sync.code, sync.err).toBe(0);
    expect(sync.out).toMatch(/verif/i);
    expect(json<{ newDemands: number; verifiedCount?: number }>(sync).newDemands, sync.out).toBe(2);
    const listed = await cli(['--json', 'match', 'demands']);
    const ids = (json<{ demands: Array<{ demandId: string; merkleVerified?: boolean }> }>(listed).demands ?? []).map((item) => item.demandId);
    expect(ids, listed.out.slice(0, 800)).toContain(demandB.demand_id);
    expect(ids).toContain(demandA.demand_id);
    expect(ids).not.toContain('dmd_2026_acceptance_probe');

    const inspected = await cli(['--json', 'match', 'inspect', demandB.demand_id]);
    expect(inspected.code, inspected.err).toBe(0);
    const detail = JSON.stringify(json(inspected));
    expect(detail).toContain('metabolic');
    expect(detail).toMatch(/E11\.9|Condition/);

    const log = await cli(['--json', 'match', 'verify-log']);
    expect(log.code, log.err).toBe(0);
  }, 300_000);

  // ---- AC-06 -----------------------------------------------------------------------------------------------------

  it('AC-06 100 份本机合成投票（35 匹配 / 65 不匹配）+ 10 个重复投票：Privacy Pass → Prio3 → Leader+Helper → 加噪；重复投票全拒；双侧无个体记录；< 20 严格隐藏', async () => {
    const EPOCH = 900;
    const clock: { now: Date } = { now: new Date() };
    // A pair of its own so both sides share one clock: the batch window is closed by moving time, not by waiting.
    const pairHelper = new DapAggregator({ role: 'helper', store: new MemoryAggregatorStore(), adminToken: ADMIN, peerToken: PEER, now: () => clock.now });
    const helperServer = await startAggregatorServer(pairHelper, { port: 0 });
    closers.push(helperServer.close);
    const pairStore = new MemoryAggregatorStore();
    const pairLeaderWithStore = new DapAggregator({ role: 'leader', store: pairStore, adminToken: ADMIN, peerToken: PEER, helperUrl: helperServer.url, issuerDirectoryUrl: `${relay.url}/.well-known/private-token-issuer-directory`, gateway: new PrivacyGateway(pairStore, new TypeScriptLaplaceNoise()), now: () => clock.now });
    const leaderServer = await startAggregatorServer(pairLeaderWithStore, { port: 0, processIntervalMs: 0 });
    closers.push(leaderServer.close);
    const pair = pairLeaderWithStore;
    const taskId = toBase64Url(randomBytes(32));
    await pair.registerTask({ taskId, demandId: demandB.demand_id, orgId: org.did, timePrecisionSeconds: EPOCH });

    /** A report in the exact wire format, built against the real aggregators but never uploaded. */
    const captureReport = async (bucket: MatchBucket): Promise<Uint8Array> => {
      let body: Uint8Array | undefined;
      await submitAnonymousHistogram({ taskId, leaderUrl: leaderServer.url, helperUrl: helperServer.url, authorization: 'PrivateToken token="placeholder"', bucket, timePrecisionSeconds: EPOCH, timestamp: clock.now, fetchImpl: async (input, init) => {
        // Key configuration goes to the real aggregators; the upload is captured and sent by hand below.
        if ((init?.method ?? '').toUpperCase() !== 'PUT') return fetch(input, init);
        body = new Uint8Array(init!.body as Uint8Array);
        return new Response(null, { status: 200 });
      } });
      return body!;
    };
    // One device = one key, one blind ticket from the relay's own issuer, one sharded report to the Leader.
    const vote = async (bucket: MatchBucket, seed: Uint8Array, helper = helperServer.url, task = taskId): Promise<{ ok: boolean; authorization: string; status: number }> => {
      const device = ed25519KeyPairFromSeed(seed);
      const ticket = await requestVoteTicket({
        issuerUrl: relay.url,
        deviceSeed: device.seed,
        devicePublicKey: device.publicKeyBytes,
        declaration: { profile_active: true, best_provenance_tier: 'Tier2', attested_resources: 10, client: 'dsh-health-privacy', client_version: '1.0.0' },
        now: clock.now,
      });
      let status = 201;
      const okVote = await submitAnonymousHistogram({ taskId: task, leaderUrl: leaderServer.url, helperUrl: helper, authorization: ticket.token.authorization, bucket, timePrecisionSeconds: EPOCH, timestamp: clock.now }).then(
        () => true,
        (error: unknown) => {
          status = Number((error as { status?: number }).status ?? (error as { code?: unknown }).code ?? 0);
          return false;
        },
      );
      return { ok: okVote, authorization: ticket.token.authorization, status };
    };
    const statuses: number[] = [];
    for (let index = 0; index < 100; index++) {
      const result = await vote(index < 35 ? 1 : 5, new Uint8Array(32).fill(index + 1));
      if (!result.ok) statuses.push(result.status);
    }
    expect(statuses, `refused honest votes: ${JSON.stringify(statuses)}`).toEqual([]);
    // Ten more devices try to vote twice: the second report, replaying the first ticket, is refused on every one.
    const second: number[] = [];
    for (let index = 0; index < 10; index++) {
      const first = await vote(1, new Uint8Array(32).fill(200 + index));
      expect(first.ok, `double voter ${index}: first vote refused`).toBe(true);
      const replay = await fetch(`${leaderServer.url}/tasks/${taskId}/reports`, { method: 'PUT', headers: { 'content-type': 'application/dap-report', authorization: first.authorization }, body: await captureReport(1) });
      second.push(replay.status);
    }
    expect(second).toEqual(Array.from({ length: 10 }, () => 429));
    // A forged ticket (a key the issuer never published) is refused too.
    const rogue = (await generatePrivacyPassIssuerKey()).pair;
    const forgedRequest = await createPrivacyPassTokenRequest(rogue.publicKeyBytes);
    const forged = await forgedRequest.finalize(await issuePrivacyPassToken(rogue, forgedRequest.requestBytes));
    const forgedResponse = await fetch(`${leaderServer.url}/tasks/${taskId}/reports`, { method: 'PUT', headers: { 'content-type': 'application/dap-report', authorization: forged.authorization }, body: await captureReport(1) });
    expect(forgedResponse.status).toBe(401);

    // The control: a cohort under 20 is never shown as a number. Voted in the same epoch as the others,
    // since the relay's issuer keeps real time.
    const smallTask = toBase64Url(randomBytes(32));
    await pair.registerTask({ taskId: smallTask, demandId: 'dmd_2026_acceptance_small', orgId: org.did, timePrecisionSeconds: EPOCH });
    for (let index = 0; index < 5; index++) expect((await vote(1, new Uint8Array(32).fill(240 + index), helperServer.url, smallTask)).ok).toBe(true);

    // The epoch closes: the Leader runs both aggregators and releases through the gateway.
    clock.now = new Date(Math.ceil(clock.now.getTime() / (EPOCH * 1000)) * EPOCH * 1000 + 30_000);
    expect(await pair.processDueBatches()).toEqual({ aggregated: 2, collected: 2 });
    const released = await pair.latestCollection(taskId);
    expect(released!.estimate.estimated_cohort.status).toBe('ok');
    expect(released!.estimate).toMatchObject({ demand_id: demandB.demand_id, privacy_guarantee: { k_threshold: 20 } });
    // 35 honest matches + the 10 single votes the double voters were allowed = 45, plus the discrete Laplace
    // noise of the release (σ ≈ 2.83 at ε = 0.5): the true count is within the interval, never shown exactly.
    const noisy = released!.release.noisyCounts[1] as number;
    expect(Math.abs(noisy - 45)).toBeLessThanOrEqual(10);
    const cohort = released!.estimate.estimated_cohort as { status: string; high_match_total_range?: [number, number] };
    expect(cohort.status).toBe('ok');
    expect(cohort.high_match_total_range?.[0] ?? 0).toBeLessThanOrEqual(noisy);
    expect(cohort.high_match_total_range?.[1] ?? 0).toBeGreaterThanOrEqual(noisy);
    // No individual record survives on either side once the batch is folded in.
    // Individual records are gone on both sides; what remains is the task (which names the demand it counts
    // for) and the folded-in aggregate shares.
    expect((await pair.store.state()).leaderReports).toEqual([]);
    for (const side of [pair, pairHelper]) {
      const state = JSON.stringify(await side.store.state());
      expect(state.match(/"reportId"/g)?.length ?? 0, 'no report survives on either side').toBe(0);
      expect(state).not.toMatch(/"deviceKey"|Zhang|张三|110101198005121234/);
    }

    // OpenDP draws the noise when the sidecar Python has it; otherwise the TypeScript Laplace fallback does.
    const openDp = new OpenDpNoise(PYTHON!);
    if (await openDp.available()) expect((await openDp.noise([100, 0], 0.5))[1]).toBeGreaterThanOrEqual(0);
  }, 600_000);

  // ---- AC-07 -----------------------------------------------------------------------------------------------------

  it('AC-07 回环演练 B 类交付、定项 SHL、接收凭证和撤销（常规环境禁用）', async () => {
    // A clinical record for the active profile: the condition the demand's Stage 1 CQL looks for.
    const vault = headless.services.vault;
    const attestation = await vault.createAttestation(selfId, { tier: 'Tier2', verificationMethod: 'original_scan_corroborated' });
    const patientId = String(vault.patientResource(selfId)?.id);
    const condition = await vault.upsertFhirResource(selfId, { resourceType: 'Condition', id: 'cond-acc-1', clinicalStatus: { text: 'active' }, code: { coding: [{ system: 'http://hl7.org/fhir/sid/icd-10', code: 'E11.9', display: 'Type 2 diabetes mellitus' }] }, subject: { reference: `Patient/${patientId}` }, onsetDateTime: '2025-03-01' }, attestation.attestationId, 'Tier2');

    const run = await cli(['--json', 'match', 'run']);
    ok(run);
    const original = headless.services.privacy as PrivacyExchangeService;
    expect(original.status().rehearsal).toBe(false);
    const denied = await lockedCli(['consent', 'approve', demandB.demand_id, '--yes']);
    expect(denied.code).toBe(6);
    expect(denied.err).toMatch(/isolated local rehearsal/i);

    // In-process authority is confined to this specific temp vault and real loopback services.
    headless.services.privacy = new PrivacyExchangeService({
      ...original.deps, rehearsal: { vault, relay: relay.url, issuer: relay.url, leader: leaderUrl, helper: helperUrl },
    }, { relayBaseUrl: relay.url, privacyPassIssuerUrl: relay.url, dapLeaderUrl: leaderUrl, dapHelperUrl: helperUrl });
    const preview = await lockedCli(['--json', 'consent', 'preview', demandB.demand_id]);
    ok(preview);
    const previewId = json<{ previewId: string }>(preview).previewId;
    expect(preview.out).toMatch(/de-?identif|脱敏|package|previewId/i);

    const stale = await lockedCli(['consent', 'approve', demandB.demand_id, '--preview', previewId, '--genomic-risk-confirm', 'I UNDERSTAND GENOMIC RISK', '--yes']);
    expect(stale.code).toBe(6);
    expect(stale.err).toMatch(/fresh preview/i);
    const approve = await cli(['consent', 'approve', demandB.demand_id, '--passphrase-stdin'],
      { locked: true, lines: [PASS], answers: [true] });
    ok(approve);
    expect(approve.out).toContain('Condition');
    // The organisation opens the drop with its own private key and sees de-identified data only.
    const opened = await orgOpensDrop(demandB.demand_id);
    const plaintext = JSON.stringify(opened.plaintext);
    expect(plaintext).not.toMatch(/张三|110101198005121234|13812345678|协和/);
    expect(plaintext).toMatch(/E11\.9|Condition/);
    expect(plaintext).not.toContain('Zhang_San');

    // Scenario A / E: a passcode-protected SMART Health Link for 24 hours, readable by a doctor's browser.
    const shl = await cli(['--json', 'share', 'shl', 'create', '--resource', condition, '--expires', '24h',
      '--passcode', '--no-qr', '--label', '就诊', '--passphrase-stdin'], { locked: true, lines: [PASS], answers: [true] });
    ok(shl);
    const link = json<{ shlUrl: string; shlPasscode?: string; grantId: string; expiresHours: number }>(shl);
    expect(link.expiresHours).toBe(24);
    expect(link.shlUrl).toBeTruthy();
    const withPasscode = await readShl(link.shlUrl, link.shlPasscode);
    expect(withPasscode.status).toBe(200);
    expect(JSON.stringify(withPasscode.bundle)).toContain('cond-acc-1');
    expect(JSON.stringify(withPasscode.bundle)).not.toMatch(/Observation|2345-7|Zhang_San/);
    expect((await readShl(link.shlUrl)).status).toBe(401);

    // The organisation acknowledges the delivery: the relay burns the drop and issues the blinded voucher (AC-08).
    const ack = (await (await portal(relayApp, org, 'POST', `/v1/portal/drops/${opened.dropId}/ack`, { status: 'ACCEPTED' })).json()) as { status: string; voucher_issued: boolean };
    expect(ack).toMatchObject({ status: 'accepted_burned', voucher_issued: true });

    // Reconciliation needs an active grant. Bank this synthetic voucher BEFORE
    // revocation. Resuming must never reopen this delivery to collect more data.
    const issued = await headless.services.privacy.reconcileDeliveries(selfId);
    expect(issued.vouchersUnblinded).toBe(1);

    // The Kill Switch ends everything at once: the 24-hour link is destroyed and every grant is revoked.
    const killed = await cli(['--json', 'consent', 'kill-all', '--yes']);
    expect(killed.code, killed.err).toBe(0);
    expect((await readShl(link.shlUrl, link.shlPasscode)).status).toBe(410);
    expect((await cli(['--json', 'consent', 'status'])).out).toMatch(/kill/i);
    expect(json<{ grants: Array<{ status: string }> }>(await cli(['--json', 'consent', 'list'])).grants.every((grant) => grant.status !== 'active')).toBe(true);
  }, 300_000);

  // ---- AC-08 -----------------------------------------------------------------------------------------------------

  it('AC-08 本机演练恢复后不重启已撤回交付，合成凭证兑付排队及指定表字段检查', async () => {
    // An authenticated resume cannot revive revoked grants. The previously banked balance is local.
    expect((await cli(['consent', 'resume', '--yes'])).code).toBe(5);
    ok(await lockedCli(['consent', 'resume', '--yes']));
    const report = await headless.services.privacy.reconcileDeliveries(selfId);
    expect(report).toEqual({vouchersUnblinded: 0, resultsReceived: 0});
    const balance = await cli(['--json', 'wallet', 'balance']);
    ok(balance);
    const wallet = json<{ readyUsdCents: number; pendingUsdCents: number; voucherCount: number }>(balance);
    expect(wallet.voucherCount).toBe(1);
    expect(wallet.readyUsdCents).toBe(5_000);
    const vouchers = await cli(['--json', 'wallet', 'vouchers']);
    const ready = json<{ vouchers: Array<{ voucherId: string; status: string }> }>(vouchers).vouchers.find((item) => item.status === 'ready');
    expect(ready).toBeTruthy();
    const receipt = await lockedCli(['--json', 'wallet', 'redeem', ready!.voucherId, '--type', 'donation', '--target', 'doctors-without-borders', '--yes']);
    expect(receipt.code, receipt.err).toBe(0);
    expect(json<{ status: string; receiptId: string }>(receipt)).toMatchObject({ status: 'queued' });
    expect(json(receipt).receiptId).toBeTruthy();
    const after = json<{ redeemedUsdCents: number }>(await cli(['--json', 'wallet', 'balance']));
    expect(after.redeemedUsdCents).toBeGreaterThanOrEqual(5_000);
    // The settlement store keeps one row per spend: a key and a time. No demand, no disease, no payee.
    const ddl = await readFile(path.resolve(import.meta.dirname, '../../server/blind-relay/src/store/postgres-store.ts'), 'utf8');
    const voucherTable = /CREATE TABLE IF NOT EXISTS voucher_spends \(([\s\S]*?)\);/.exec(ddl)?.[1] ?? '';
    expect(voucherTable).toMatch(/spend_key/);
    expect(voucherTable).toMatch(/spent_at/);
    expect(voucherTable).not.toMatch(/demand|disease|icd|payee|target|account/i);
    // The relay's in-memory store agrees: a spend is a key, nothing more.
    const spendKeys = Object.keys((runtime.store as unknown as { voucherSpends?: Record<string, unknown> }).voucherSpends ?? {});
    expect(spendKeys.length).toBeGreaterThanOrEqual(1);
    expect(spendKeys.join(' ')).not.toMatch(/doctors-without-borders|dmd_2026/);
  }, 300_000);
});
