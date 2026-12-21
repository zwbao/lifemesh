/**
 * The privacy plugin loaded the way the host loads it, against the real thing: a vault on disk, the
 * copilot's de-identification firewall, a blind relay with its WebSocket chat, and a DAP Leader +
 * Helper whose tickets come from the relay's own Privacy Pass issuer.
 *
 * The walks below follow docs/04's state machine end to end — anonymous count, scenario B (preview →
 * re-authenticated eConsent → HPKE drop → organisation decrypts → DeliveryAck → blinded voucher →
 * anonymous redemption → return of results), scenario A and E (SMART Health Links, revoked), the
 * double-blind chat, scenario D (audited script in the zero-egress sandbox, noisy preview, confirmed
 * send), the policy gate and the Kill Switch.
 */
import { localAdapters } from './local-regression.ts';
import { signCatalog } from '@lifemesh/dsh-health-core/catalog';
import { createHash, generateKeyPairSync, randomBytes, randomUUID } from 'node:crypto';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { execFileSync } from 'node:child_process';
import { ScriptSandbox } from '@lifemesh/dsh-health-autoresearch/sandbox';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import { Context } from '@deepseek-ai/cordis';
import SystemPrompt from '@deepseek-ai/dsh-system-prompt';
import ToolRuntime from '@deepseek-ai/dsh-tools';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { dataPaths, ensureDataDirs } from '@lifemesh/dsh-health-core/host';
import type { DemandManifest, MatchEvaluationResult } from '@lifemesh/dsh-health-core/contracts';
import { decryptShlFile, fromBase64Url, openDrop, parseShlLink, sealDrop, toBase64Url, toHex, utf8 } from '@lifemesh/dsh-health-core/crypto';
import type { JsonRoute } from '../../dsh-health-core/src/host/routes.ts';
import { memorySecretStore, VaultService } from '@lifemesh/dsh-health-vault';
import { OmicsService } from '@lifemesh/dsh-health-omics';
import { PrivacyFirewall } from '@lifemesh/dsh-health-copilot/firewall';
import { DapAggregator, MemoryAggregatorStore, PrivacyGateway, TypeScriptLaplaceNoise, startAggregatorServer } from '@lifemesh/dap-aggregator';
import { buildApp, createRuntime, startRelayServer, type RelayRuntime } from '@lifemesh/blind-relay';
import { envelopeOf, makeOrg, portal, registerOrg } from '../../../server/blind-relay/src/test-helpers.ts';
import privacyPlugin, { Config, type Config as PrivacyConfig, type JsonValue } from './index.ts';
import { joinBlindChat } from './chat.ts';
import { stableJson, verifyEconsent, type EConsentDocument } from './econsent.ts';
import { PrivacyExchangeService } from './service.ts';
import { RelayClient } from './relay-client.ts';

const PASS = 'correct-horse-battery-staple';
const quiet = { debug() {}, info() {}, warn() {}, error() {} };
const TOOL_NAMES = ['health_privacy_status', 'health_privacy_preview', 'health_privacy_consent', 'health_privacy_grants', 'health_privacy_revoke', 'health_privacy_kill_switch', 'health_privacy_wallet', 'health_privacy_redeem', 'health_privacy_shl_create', 'health_privacy_chat_open', 'health_privacy_chat_bind', 'health_privacy_chat_send', 'health_privacy_chat_close', 'health_privacy_c2d_prepare', 'health_privacy_c2d_send', 'health_privacy_reconcile'];
const exec = () => ({ signal: new AbortController().signal, deferContext() {}, concludeTurn() {} }) as never;
const sha256Hex = (data: Uint8Array | string) => createHash('sha256').update(data).digest('hex');
let python: string;
const sidecarSrc = path.resolve(import.meta.dirname, '../../../sidecar/lifemesh-bio-sidecar/src');
const C2D_SCRIPT = [
  'import json',
  "with open('input/data.json', 'r', encoding='utf-8') as handle:",
  '    view = json.load(handle)',
  "entries = (view.get('fhir') or {}).get('entry') or []",
  "result = {'resource_count': len(entries), 'mean_value': 2.5, 'arm': 'cohort'}",
  "with open('out/result.json', 'w', encoding='utf-8') as handle:",
  '    json.dump(result, handle)',
  '',
].join('\n');

const freePort = (): Promise<number> =>
  new Promise((resolve) => {
    const probe = createServer();
    probe.listen(0, '127.0.0.1', () => {
      const { port } = probe.address() as AddressInfo;
      probe.close(() => resolve(port));
    });
  });

describe('the privacy plugin on a real host, relay, firewall and DAP aggregators', () => {
  let root: string;
  let vault: VaultService;
  let ctx: Context;
  let service: PrivacyExchangeService;
  let relay: { url: string; close: () => Promise<void> };
  let runtime: RelayRuntime;
  let relayApp: ReturnType<typeof buildApp>;
  let leader: DapAggregator;
  let helper: DapAggregator;
  const closers: Array<() => Promise<void>> = [];
  const disposers: Array<() => Promise<void> | void> = [];
  const routes = new Map<string, JsonRoute>();
  let profileId: string;
  let secondProfile: string;
  let secondResource: string;
  let catalogToken = '';
  const publisher = generateKeyPairSync('ed25519');
  let patientId: string;
  let observationUid: string;
  let conditionUid: string;
  let org: Awaited<ReturnType<typeof makeOrg>>;
  let leaderUrl: string;
  let helperUrl: string;
  const ADMIN = 'operator-token';
  const PEER = 'leader-helper-shared-token';
  const demands: Record<string, DemandManifest> = {};
  const taskId = toBase64Url(new Uint8Array(32).fill(3));

  let local: ReturnType<typeof localAdapters>;
  const call = async <T = JsonValue>(name: string, args: Record<string, unknown> = {}): Promise<T> => (await local.get(name)!.execute(args, exec())) as T;
  const route = async (routePath: string, request: { method?: string; query?: URLSearchParams; body?: unknown; remote?: boolean } = {}): Promise<{ status: number; body: Record<string, unknown> }> => {
    const registered = routes.get(routePath);
    if (!registered) throw new Error(`route ${routePath} not registered`);
    const method = request.method ?? 'GET';
    const query = request.query ?? new URLSearchParams();
    const payload = request.body === undefined ? [] : [Buffer.from(JSON.stringify(request.body))];
    const req = Object.assign(Readable.from(payload), { method, url: `${routePath}${query.toString() ? `?${query}` : ''}`, socket: { remoteAddress: request.remote ? '192.0.2.5' : '127.0.0.1' },
      headers: { 'content-type': 'application/json', host: '127.0.0.1:3000', origin: 'http://127.0.0.1:3000', 'sec-fetch-site': 'same-origin' } }) as never;
    let status = 200;
    const chunks: Buffer[] = [];
    let finished: () => void = () => undefined;
    const ended = new Promise<void>((resolve) => {
      finished = resolve;
    });
    const res = { writeHead(code: number) { status = code; }, write(chunk: Buffer) { chunks.push(chunk); return true; }, end() { finished(); }, once() {} } as never;
    await (registered.handler as unknown as (request: unknown, response: unknown) => Promise<void>)(req, res);
    await ended;
    const text = Buffer.concat(chunks).toString('utf8');
    return { status, body: text ? (JSON.parse(text) as Record<string, unknown>) : {} };
  };

  /** Frames travel through the relay asynchronously. */
  const waitFor = async (condition: () => boolean, timeoutMs = 5_000): Promise<void> => {
    const started = Date.now();
    while (!condition()) {
      if (Date.now() - started > timeoutMs) throw new Error('condition not met in time');
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
  };

  /** What the organisation's client does: list the drop, fetch every chunk and open it with the org key. */
  const orgOpensDrop = async (demandId: string): Promise<{ envelope: Record<string, unknown>; plaintext: Record<string, unknown>; raw: Uint8Array; dropId: string }> => {
    const listing = (await (await portal(relayApp, org, 'GET', `/v1/portal/demands/${encodeURIComponent(demandId)}/drops`)).json()) as { drops: Array<{ drop_id: string; envelope: Record<string, unknown>; chunk_download_urls: string[] }> };
    expect(listing.drops).toHaveLength(1);
    const drop = listing.drops[0]!;
    const chunks: Uint8Array[] = [];
    for (const url of drop.chunk_download_urls) chunks.push(new Uint8Array(await (await fetch(url)).arrayBuffer()));
    const opened = await openDrop(drop.envelope as never, chunks, org.hpke.privateKeyRaw);
    return { envelope: drop.envelope, plaintext: JSON.parse(new TextDecoder().decode(opened.plaintext)) as Record<string, unknown>, raw: opened.plaintext, dropId: drop.drop_id };
  };

  /** What a doctor's browser does with a SMART Health Link. */
  const readShl = async (shlUrl: string, passcode?: string): Promise<{ status: number; bundle?: Record<string, unknown>; manifest?: Record<string, unknown> }> => {
    const payload = parseShlLink(shlUrl);
    const manifestResponse = await fetch(payload.url);
    const manifest = (await manifestResponse.json()) as Record<string, unknown>;
    if (!manifestResponse.ok) return { status: manifestResponse.status, manifest };
    const files = manifest.files as Array<{ location: string }>;
    const fileResponse = await fetch(files[0]!.location, { headers: passcode ? { 'x-shl-passcode': passcode } : {} });
    if (!fileResponse.ok) return { status: fileResponse.status, manifest };
    const jwe = await fileResponse.text();
    const { content } = await decryptShlFile(jwe, fromBase64Url(payload.key));
    return { status: 200, manifest, bundle: JSON.parse(new TextDecoder().decode(content)) as Record<string, unknown> };
  };

  beforeAll(async () => {
    root = await mkdtemp(path.join(os.tmpdir(), 'lm-privacy-plugin-'));
    process.env.LIFEMESH_DATA_DIR = root;
    // The relay launches Python with -I. Install the checkout's real AST
    // audit module in an ephemeral interpreter without pip or network access.
    const interpreter = process.env.LIFEMESH_SIDECAR_PYTHON || 'python3';
    python = execFileSync(interpreter, ['-I', '-B', '-c', [
      'import pathlib, shutil, sys, venv',
      'target = pathlib.Path(sys.argv[1])',
      'venv.EnvBuilder(with_pip=False, symlinks=True).create(target)',
      'site = next((target / "lib").glob("python*/site-packages"))',
      'shutil.copytree(pathlib.Path(sys.argv[2]) / "lifemesh_sidecar", site / "lifemesh_sidecar", ignore=shutil.ignore_patterns("__pycache__"))',
      'print(target / "bin" / "python3")',
    ].join('\n'), path.join(root, 'py'), sidecarSrc], { encoding: 'utf8', timeout: 15_000 }).trim();
    const paths = dataPaths(root);
    await ensureDataDirs(paths);
    vault = new VaultService({ paths, autoLockMinutes: 0, secretStore: memorySecretStore(), logger: quiet as never,
      catalog: { autoUpdate: false, url: 'https://fixture.invalid/catalog', channel: 'pilot',
        publicKey: publisher.publicKey.export({ format: 'jwk' }).x, fetchImpl: async () => new Response(catalogToken) } });
    const init = await vault.init(PASS);
    await vault.confirmMnemonicChallenge(init.challengePositions.map((pos) => init.mnemonic24Words.split(' ')[pos]!));
    profileId = (await vault.createProfile({ displayName: '张三', relationship: 'self', biologicalSex: 'male', birthYear: 1931, defaultReferenceGenome: 'GRCh38', allowDemandMatching: true, allowAnonymousCount: true })).profileId;
    const att = (await vault.createAttestation(profileId, { tier: 'Tier2', verificationMethod: 'original_scan_corroborated' })).attestationId;
    patientId = String(vault.patientResource(profileId)?.id);
    conditionUid = await vault.upsertFhirResource(profileId, { resourceType: 'Condition', id: 'cond-1', clinicalStatus: { text: 'active' }, code: { coding: [{ system: 'http://hl7.org/fhir/sid/icd-10', code: 'C34.9', display: 'Malignant neoplasm of bronchus and lung' }] }, subject: { reference: `Patient/${patientId}` }, onsetDateTime: '2024-02-01', note: [{ text: '确诊于市第一医院呼吸科，主管医生王主任，电话 13800138000' }] }, att, 'Tier2');
    observationUid = await vault.upsertFhirResource(profileId, { resourceType: 'Observation', id: 'obs-1', status: 'final', identifier: [{ system: 'http://hospital.example/mrn', value: 'MRN-778812' }], code: { coding: [{ system: 'http://loinc.org', code: '29463-7', display: 'Body weight' }] }, subject: { reference: `Patient/${patientId}` }, effectiveDateTime: '2026-11-03T08:30:00Z', valueQuantity: { value: 62.5, unit: 'kg' } }, att, 'Tier2');
    secondProfile = (await vault.createProfile({ displayName: 'Synthetic second profile', relationship: 'other', biologicalSex: 'unknown',
      defaultReferenceGenome: 'GRCh38', allowDemandMatching: false, allowAnonymousCount: false })).profileId;
    secondResource = vault.listFhirJson(secondProfile, ['Patient'])[0]!.resourceUid;
    await vault.writePolicy({ policy_version: '1.0', global_defaults: { sync_enabled: true, participate_in_anonymous_counting: true,
      min_economic_incentive_usd: { B_rwd: 20, C_longitudinal: 0, D_compute: 0 }, min_org_trust_grade: 'B' } }, PASS);
    const omics = new OmicsService(vault, { call: async () => { throw new Error('sidecar offline'); } } as never, paths);
    const firewall = new PrivacyFirewall({ logger: quiet, classify: () => ({ provider: 'local', model: 'test', local: true, reason: 'test' }), knownTerms: async () => ({}) } as never);

    // The DAP pair first (the relay learns the Leader's address), then the relay with its issuer.
    const [relayPort, leaderPort, helperPort] = await Promise.all([freePort(), freePort(), freePort()]);
    helper = new DapAggregator({ role: 'helper', store: new MemoryAggregatorStore(), adminToken: ADMIN, peerToken: PEER });
    const helperServer = await startAggregatorServer(helper, { port: helperPort });
    closers.push(helperServer.close);
    helperUrl = helperServer.url;
    const leaderStore = new MemoryAggregatorStore();
    leader = new DapAggregator({ role: 'leader', store: leaderStore, adminToken: ADMIN, peerToken: PEER, helperUrl, issuerDirectoryUrl: `http://127.0.0.1:${relayPort}/.well-known/private-token-issuer-directory`, gateway: new PrivacyGateway(leaderStore, new TypeScriptLaplaceNoise()) });
    const leaderServer = await startAggregatorServer(leader, { port: leaderPort, processIntervalMs: 0 });
    closers.push(leaderServer.close);
    leaderUrl = leaderServer.url;
    const url = `http://127.0.0.1:${relayPort}`;
    runtime = await createRuntime({ autoKyb: true, autoPublish: true, publicBaseUrl: url, logger: quiet as never, pythonPath: python, sidecarSrcDir: sidecarSrc, registry: { fetchImpl: (async () => new Response(JSON.stringify({ protocolSection: { identificationModule: { nctId: 'NCT04268890' }, statusModule: { overallStatus: 'RECRUITING' }, sponsorCollaboratorsModule: { leadSponsor: { name: org.org_name } } } }), { status: 200, headers: { 'content-type': 'application/json' } })) as never }, dapLeaderUrl: leaderUrl, dapAdminToken: ADMIN });
    relay = await startRelayServer(runtime, { port: relayPort });
    relayApp = buildApp(runtime);
    org = await makeOrg();
    await registerOrg(relayApp, org);

    const manifest = (id: string, scenario: string, title: string, schema: DemandManifest['requested_data_schema'], incentive: DemandManifest['value_proposition']['economic_incentive']): DemandManifest =>
      ({
        manifest_version: '1.0.0',
        demand_id: id,
        created_at: new Date().toISOString(),
        expires_at: new Date(Date.now() + 30 * 86_400_000).toISOString(),
        publisher: { org_id: org.did, org_name: org.org_name, org_type: org.org_type, kyb_trust_grade: org.grade, ...(scenario === 'A_trial' ? { registry_id: 'NCT04268890' } : {}), ethics_attestation: { irb_or_ec_id: 'IRB-2026-0412', issuing_board: 'Board', dua_sha256: 'f'.repeat(64), dua_url: 'https://example.org/dua.pdf' } },
        scenario_type: scenario,
        title: { en: title },
        summary_markdown: { en: `${title} — a ${scenario} demand published by the host test.` },
        min_provenance_tier: 'Tier3',
        eligibility: {
          stage1_cql_elm: { library: { identifier: { id: `LifeMesh_${id}`, version: '1.0.0' }, usings: { def: [{ localIdentifier: 'System', uri: 'urn:hl7-org:elm-types:r1' }, { localIdentifier: 'FHIR', uri: 'http://hl7.org/fhir', version: '4.0.1' }] }, statements: { def: [{ name: 'Patient', context: 'Patient', expression: { type: 'SingletonFrom', operand: { type: 'Retrieve', dataType: '{http://hl7.org/fhir}Patient', templateId: 'http://hl7.org/fhir/StructureDefinition/Patient' } } }, { name: 'MeetsInclusionCriteria', context: 'Patient', accessLevel: 'Public', expression: { type: 'Exists', operand: { type: 'Query', source: [{ alias: 'C', expression: { type: 'Retrieve', dataType: '{http://hl7.org/fhir}Condition', templateId: 'http://hl7.org/fhir/StructureDefinition/Condition', codeProperty: 'code', codes: { type: 'List', element: [{ type: 'Code', system: { type: 'CodeSystemRef', name: 'ICD10' }, code: 'C34.9' }] } } }] } } }] }, codeSystems: { def: [{ name: 'ICD10', id: 'http://hl7.org/fhir/sid/icd-10', accessLevel: 'Public' }] } } },
          stage1_omics_probes: { logic_operator: 'AND', clauses: [] },
          stage2_llm_criteria: [{ criterion_id: 'inc_01', type: 'inclusion', text: `${title} lung condition cohort enrolled participants`, weight: 1, mandatory: true }],
        },
        requested_data_schema: schema,
        value_proposition: { clinical_benefit_summary: `${title} evidence`, economic_incentive: incentive, return_of_results: { promised: scenario === 'B_rwd', description: 'Cohort percentile report', estimated_days: 30 } },
        crypto: { recipient_hpke_x25519_pubkey: toBase64Url(org.hpke.publicKeyRaw), dap_task_id: taskId, dap_leader_url: leaderUrl, dap_helper_url: helperUrl, privacy_pass_issuer_key_id: 'issuer', platform_ed25519_signature: '' },
        transparency_proof: { log_id: '', leaf_index: 0, tree_size: 1, signed_tree_head: '', inclusion_audit_path: [] },
      }) as DemandManifest;

    const specs: Array<[string, DemandManifest, Record<string, unknown> | undefined]> = [
      ['dmd_2026_host_onco_b', manifest('dmd_2026_host_onco_b', 'B_rwd', 'Bronchogenic retrospective weight panel', { fhir_resource_types: ['Condition', 'Observation', 'Patient'], deidentification_preset: 'hipaa_safe_harbor', retention_days: 90, omics_slice_spec: { mode: 'targeted_vcf_regions', regions_grch38: ['chr7:55019017-55211628'], strip_vcf_sample_headers: true } }, { enabled: true, per_participant_usd_cents: 5000, max_participants_funded: 10, escrow_commitment_id: 'esc_host_b' }), undefined],
      ['dmd_2026_host_onco_a', manifest('dmd_2026_host_onco_a', 'A_trial', 'Adjuvant pulmonary registry referral trial', { fhir_resource_types: ['Condition', 'Patient'], deidentification_preset: 'patient_initiated_identifiable_trial', retention_days: 60 }, { enabled: false }), undefined],
      ['dmd_2026_host_follow_c', manifest('dmd_2026_host_follow_c', 'C_longitudinal', 'Cardiac rhythm follow-up subscription cohort', { fhir_resource_types: [], deidentification_preset: 'hipaa_safe_harbor', retention_days: 90, wearable_metrics: ['resting_hr'], longitudinal_schedule: { interval_days: 7, total_duration_days: 30 } }, { enabled: false }), undefined],
      ['dmd_2026_host_c2d_d', manifest('dmd_2026_host_c2d_d', 'D_compute', 'Federated gradient validation compute study', { fhir_resource_types: ['Observation'], deidentification_preset: 'hipaa_safe_harbor', retention_days: 30, compute_package: { script_sha256: sha256Hex(C2D_SCRIPT), max_output_bytes: 4096 } }, { enabled: false }), { compute_script: C2D_SCRIPT, dp_clip_bound: 1 }],
    ];
    for (const [id, draft, extra] of specs) {
      if (draft.value_proposition.economic_incentive.escrow_commitment_id) await portal(relayApp, org, 'POST', '/v1/portal/escrow/deposits', { commitment_id: draft.value_proposition.economic_incentive.escrow_commitment_id, amount_usd_cents: 100000 });
      const published = (await (await portal(relayApp, org, 'POST', '/v1/portal/demands', envelopeOf(org, draft, extra ?? {}))).json()) as { status: string; manifest: DemandManifest; review?: { decisions?: Array<{ rule: string; outcome: string; reasons?: string[] }> } };
      expect(published.status, id + ': ' + JSON.stringify(published.review ?? {})).toBe('published');
      demands[id] = published.manifest;
      await vault.upsertSyncedDemand({ demandId: id, manifest: published.manifest as unknown as Record<string, unknown>, merkleLeafIndex: published.manifest.transparency_proof.leaf_index, merkleVerified: true, scenarioType: draft.scenario_type, expiresAt: published.manifest.expires_at });
    }

    ctx = new Context();
    disposers.push(ctx.provide('healthExchangeRehearsal', { vault, relay: url, issuer: url, leader: leaderUrl, helper: helperUrl }));
    disposers.push(ctx.provide('healthVault', vault), ctx.provide('healthOmics', omics), ctx.provide('healthFirewall', firewall));
    disposers.push(
      ctx.provide('webServer', { register: (route: JsonRoute) => { routes.set(route.path, route); return () => routes.delete(route.path); } }),
      ctx.provide('connection', { requestRejection: () => undefined }),
    );
    const promptFiber = ctx.plugin(SystemPrompt);
    await promptFiber;
    const toolsFiber = ctx.plugin(ToolRuntime);
    await toolsFiber;
    disposers.push(() => toolsFiber.dispose(), () => promptFiber.dispose());
    const fiber = ctx.plugin(privacyPlugin, Config({ relayUrl: url, dapLeaderUrl: leaderUrl, dapHelperUrl: helperUrl, autoCount: false, autoReconcile: false, requireReauth: true, reauthWindowSeconds: 300, previewTtlMinutes: 30, c2dEpsilon: 1 } as unknown as PrivacyConfig));
    await fiber;
    local = localAdapters(ctx);
    disposers.push(() => fiber.dispose());
    service = ctx.get('healthPrivacy') as PrivacyExchangeService;
  }, 120_000);

  afterAll(async () => {
    for (const room of service?.chatSessions() ?? []) service.closeChat(room.roomToken);
    for (const disposer of disposers.reverse()) await disposer();
    for (const close of closers.reverse()) await close();
    await relay?.close();
    await vault?.lock().catch(() => undefined);
    if (root) await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    delete process.env.LIFEMESH_DATA_DIR;
  });

  it('registers only local services and routes, never the retired model tools or prompt', async () => {
    for (const name of TOOL_NAMES) {
      expect(ctx.tools.get(name), name).toBeUndefined();
      expect(local.get(name)?.name).toBe(name);
    }
    const assembly = await ctx.systemPrompt.assemble();
    expect(assembly.sections.some((section) => section.name === 'lifemesh-health-privacy')).toBe(false);
    expect(assembly.tools.filter(tool => tool.name.startsWith('health_'))).toEqual([]);
    expect(typeof service.executeConsentGrant).toBe('function');
    expect((await route('/api/lifemesh/privacy/status', { remote: true })).status).toBe(403);
    expect(service.status().rehearsal).toBe(true);
    expect([...routes.keys()].sort()).toEqual(['/api/lifemesh/privacy/authorize', '/api/lifemesh/privacy/c2d/prepare', '/api/lifemesh/privacy/c2d/send', '/api/lifemesh/privacy/chat/bind', '/api/lifemesh/privacy/chat/close', '/api/lifemesh/privacy/chat/messages', '/api/lifemesh/privacy/chat/open', '/api/lifemesh/privacy/chat/send', '/api/lifemesh/privacy/chat/sessions', '/api/lifemesh/privacy/consent', '/api/lifemesh/privacy/counting', '/api/lifemesh/privacy/grants', '/api/lifemesh/privacy/kill-switch', '/api/lifemesh/privacy/preview', '/api/lifemesh/privacy/reconcile', '/api/lifemesh/privacy/redeem', '/api/lifemesh/privacy/resume', '/api/lifemesh/privacy/revoke', '/api/lifemesh/privacy/shl', '/api/lifemesh/privacy/status', '/api/lifemesh/privacy/wallet']);
    expect((await route('/api/lifemesh/privacy/status')).body).toMatchObject({ relayUrl: relay.url, unlocked: true, outboundPaused: false, reauthRequired: true, firewallReady: true, counting: { submitted: 0 } });
  });

  it('a local relay and an unlocked vault alone never permit traffic', async () => {
    const fetchImpl = vi.fn<typeof fetch>();
    const offline = new PrivacyExchangeService({ ...service.deps, rehearsal: undefined, fetchImpl },
      { relayBaseUrl: relay.url, privacyPassIssuerUrl: relay.url, dapLeaderUrl: leaderUrl, dapHelperUrl: helperUrl }, { requireReauth: false });
    expect(offline.status()).toMatchObject({ rehearsal: false, reauthRequired: true });
    const view = await offline.buildDeidentifiedPreview(profileId, 'dmd_2026_host_onco_b');
    await expect(offline.executeConsentGrant(profileId, view.demandId, 'B_rwd', view.previewId)).rejects.toMatchObject({ code: 'exchange_disabled' });
    await expect(offline.prepareComputeToData(profileId, 'dmd_2026_host_c2d_d')).rejects.toMatchObject({ code: 'exchange_disabled' });
    await expect(offline.openBlindChat(profileId, 'dmd_2026_host_onco_a')).rejects.toMatchObject({ code: 'exchange_disabled' });
    await offline.submitAnonymousDapCount(profileId, view.demandId, { profileId, demandId: view.demandId, policyVerdict: 'allowed', matchStatus: 'HIGH_MATCH' } as MatchEvaluationResult);
    await offline.reconcile();
    expect(offline.countingStatus()).toMatchObject({ queueLength: 0, submitted: 0 });
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it('binds the active profile, the selected data and one authorization to one vault session', async () => {
    const id = 'dmd_2026_host_onco_a';
    await expect(service.listGrants(secondProfile)).rejects.toMatchObject({ code: 'profile_changed' });
    await expect(service.walletBalance(secondProfile)).rejects.toMatchObject({ code: 'profile_changed' });
    await expect(service.buildDeidentifiedPreview(secondProfile, id)).rejects.toMatchObject({ code: 'profile_changed' });
    await expect(service.buildDeidentifiedPreview(profileId, id, { resourceUids: [secondResource] })).rejects.toMatchObject({ code: 'resource_not_found' });
    await expect(service.buildDeidentifiedPreview(profileId, id, { resourceUids: [observationUid] })).rejects.toMatchObject({ code: 'resource_not_found' });
    await expect(service.buildDeidentifiedPreview(profileId, id, { resourceUids: [] })).rejects.toMatchObject({ code: 'empty_shl' });
    const preview = await service.buildDeidentifiedPreview(profileId, id);
    await expect(service.executeConsentGrant(profileId, id, 'A_trial', preview.previewId)).rejects.toMatchObject({ code: 'empty_shl' });
    await expect(service.executeConsentGrant(profileId, id, 'A_trial', preview.previewId, { resourceUids: [secondResource] })).rejects.toMatchObject({ code: 'preview_mismatch' });
    await service.authorizeConsent(PASS, { action: 'consent', target: preview.previewId });
    expect(service.status().reauthWindowOpen).toBe(true);
    vault.setActiveProfileId(secondProfile);
    vault.setActiveProfileId(profileId);
    expect(service.status().reauthWindowOpen).toBe(false);
    await expect(service.executeConsentGrant(profileId, id, 'A_trial', preview.previewId, { resourceUids: preview.resourceUids })).rejects.toMatchObject({ code: 'preview_mismatch' });
    expect(await service.listGrants()).toEqual([]);
  });

  it('requires a new preview if the profile data changes after consent review', async () => {
    const preview = await service.buildDeidentifiedPreview(profileId, 'dmd_2026_host_onco_b');
    await service.authorizeConsent(PASS, { action: 'consent', target: preview.previewId });
    await vault.createAttestation(profileId, { tier: 'Tier2', verificationMethod: 'original_scan_corroborated' });
    await expect(service.executeConsentGrant(profileId, preview.demandId, 'B_rwd', preview.previewId)).rejects.toMatchObject({ code: 'preview_mismatch' });
    expect(await service.listGrants()).toEqual([]);
    service.forgetReauth();
  });

  it('reports one anonymous count: a blind ticket from the relay issuer, a sharded report to the Leader', async () => {
    const match: MatchEvaluationResult = { matchUid: 'mch_1', profileId, demandId: 'dmd_2026_host_onco_b', policyVerdict: 'allowed', stage1Passed: true, matchStatus: 'HIGH_MATCH', matchScore: 0.92, criteriaEvidence: [] };
    await service.submitAnonymousDapCount(profileId, match.demandId, { ...match, profileId: secondProfile });
    await service.submitAnonymousDapCount(profileId, match.demandId, { ...match, policyVerdict: 'blocked_by_local_policy' });
    expect(service.countingStatus()).toMatchObject({ submitted: 0, queueLength: 0 });
    await service.submitAnonymousDapCount(profileId, 'dmd_2026_host_onco_b', match);
    expect(service.countingStatus()).toMatchObject({ submitted: 1, failed: 0, queueLength: 0, reportedThisEpoch: true });
    const state = await leader.store.state();
    expect(state.tasks.map((task) => task.taskId)).toContain(taskId);
    expect(state.leaderReports).toHaveLength(1);
    expect(state.spentNonces).toHaveLength(1);
    // Nothing about who or what: the Leader holds a sealed report and a spent nonce.
    expect(JSON.stringify(state.leaderReports)).not.toMatch(/profile|dmd_2026_host|HIGH_MATCH/);
    expect((await route('/api/lifemesh/privacy/counting')).body).toMatchObject({ submitted: 1 });
  }, 60_000);

  it('scenario B: shows exactly what would be sent, refuses without re-authentication, then delivers a drop the organisation can open and verify', async () => {
    const preview = await call<Record<string, unknown>>('health_privacy_preview', { profile_id: profileId, demand_id: 'dmd_2026_host_onco_b' });
    expect(preview).toMatchObject({ scenarioType: 'B_rwd', identifiable: false, requiresGenomicRiskConfirmation: false, incentiveUsdCents: 5000, orgName: org.org_name, redactionEngine: 'local-detectors' });
    expect(preview.humanSummary).toContain('Presidio 未运行');
    expect(preview.humanSummary).toContain('已剔除');
    const payload = JSON.parse(preview.exactPayloadJson as string) as { study_pseudonym: string; fhir: { entry: Array<{ resource: Record<string, unknown> }> }; omics: { note?: string; mode: string } | null };
    expect(payload.study_pseudonym).toMatch(/^psn_[0-9a-f]{32}$/);
    expect(payload.fhir.entry.map((entry) => entry.resource.resourceType).sort()).toEqual(['Condition', 'Observation', 'Patient']);
    const text = JSON.stringify(payload);
    for (const leak of ['张三', '13800138000', '王主任', 'MRN-778812', '2024-02-01', '2026-11-03', '1931']) expect(text).not.toContain(leak);
    const condition = payload.fhir.entry.find((entry) => entry.resource.resourceType === 'Condition')!.resource as { onsetDateTime?: string; note?: Array<{ text?: string }>; subject?: { reference?: string } };
    expect(condition.onsetDateTime).not.toBe('2024-02-01');
    expect(Math.round((Date.parse(`${condition.onsetDateTime}T00:00:00Z`) - Date.parse('2024-02-01T00:00:00Z')) / 86_400_000)).toBe(preview.dateShiftDays);
    expect(condition.subject?.reference).toBe(`Patient/${payload.study_pseudonym}`);
    expect(String(condition.note?.[0]?.text)).not.toContain('13800138000');
    expect(String(condition.note?.[0]?.text)).toBe('<HOSPITAL>呼吸科，主管医生<DOCTOR>，电话 <CONTACT>');
    expect(payload.omics?.mode).toBe('targeted_vcf_regions');
    expect(payload.omics?.note).toMatch(/no omics slice/);
    expect(preview.removedIdentifierCount).toMatchObject({ fhir: expect.any(Number) });
    expect((preview.removedIdentifierCount as { fhir: number }).fhir).toBeGreaterThan(0);

    // No re-authentication window: nothing leaves, whichever tool or route asks.
    await expect(service.executeConsentGrant(profileId, 'dmd_2026_host_onco_b', 'B_rwd', preview.previewId as string)).rejects.toMatchObject({ code: 'sensitive_reauth_required' });
    await expect(service.authorizeConsent('wrong passphrase', { action: 'consent', target: String(preview.previewId) })).rejects.toThrow();
    expect((await route('/api/lifemesh/privacy/consent', { method: 'POST', body: { profile_id: profileId, demand_id: 'dmd_2026_host_onco_b', scenario_type: 'B_rwd', preview_id: preview.previewId } })).status).toBe(401);
    const sealedState = JSON.parse(await readFile(path.join(root, 'privacy', 'state.json'), 'utf8')) as { sealed: Record<string, string> };
    expect(sealedState.sealed[`preview:${preview.previewId}`]).not.toContain('张三');

    expect((await route('/api/lifemesh/privacy/authorize', { method: 'POST', body: { passphrase: PASS, approval: { action: 'consent', target: preview.previewId } } })).status).toBe(200);
    const receipt = (await route('/api/lifemesh/privacy/consent', { method: 'POST', body: { profile_id: profileId, demand_id: 'dmd_2026_host_onco_b', scenario_type: 'B_rwd', preview_id: preview.previewId } })).body as { grantId: string; dropId: string; econsentSignature: string; payloadSha256: string; scenarioType: string };
    expect(receipt).toMatchObject({ scenarioType: 'B_rwd' });
    expect(receipt.dropId).toMatch(/^drp_[0-9a-f]{32}$/);

    // The organisation: decrypt with its key, verify the eConsent and the payload hash it binds.
    const opened = await orgOpensDrop('dmd_2026_host_onco_b');
    expect(opened.dropId).toBe(receipt.dropId);
    expect(sha256Hex(opened.raw)).toBe(receipt.payloadSha256);
    const { econsent, ...dataPayload } = opened.plaintext;
    const document = econsent as unknown as EConsentDocument;
    expect(verifyEconsent(document)).toBe(true);
    expect(document).toMatchObject({ grant_id: receipt.grantId, demand_id: 'dmd_2026_host_onco_b', scenario_type: 'B_rwd', study_pseudonym: payload.study_pseudonym, dua_sha256_accepted: 'f'.repeat(64), signed_at: expect.any(String) });
    expect(document.consented_scope).toMatchObject({ fhir_resource_count: 3, fhir_resource_types: ['Condition', 'Observation', 'Patient'], omics_slice_mode: 'targeted_vcf_regions', omics_regions_grch38: ['chr7:55019017-55211628'], deidentification_preset: 'hipaa_safe_harbor', retention_days: 90 });
    expect(document.payload_plaintext_sha256).toBe(sha256Hex(utf8(stableJson(dataPayload))));
    expect(document.payload_plaintext_sha256).toBe(sha256Hex(utf8(preview.exactPayloadJson as string)));
    expect(stableJson(dataPayload)).toBe(preview.exactPayloadJson);
    expect(document.signer_ephemeral_ed25519_pubkey).toMatch(/^[A-Za-z0-9_-]{59}$/);
    expect(Date.parse(document.revocable_until!) - Date.parse(document.signed_at)).toBe(90 * 86_400_000);
    expect(opened.envelope.return_channel_pubkey).toBe(toBase64Url(fromBase64Url(opened.envelope.return_channel_pubkey as string)));

    const grants = await service.listGrants(profileId);
    expect(grants).toEqual([expect.objectContaining({ grantId: receipt.grantId, demandId: 'dmd_2026_host_onco_b', scenarioType: 'B_rwd', status: 'completed', dropIds: [receipt.dropId], incentiveUsdCents: 5000 })]);
    const stored = (await vault.getConsentGrant(receipt.grantId))!;
    expect(verifyEconsent(stored.econsent as unknown as EConsentDocument)).toBe(true);
    expect(stored.econsentSignature).toBe(receipt.econsentSignature);
    // The preview is spent; a second consent with it is refused.
    await expect(service.executeConsentGrant(profileId, 'dmd_2026_host_onco_b', 'B_rwd', preview.previewId as string)).rejects.toMatchObject({ code: 'record_not_found' });
    const events = await vault.listAuditEvents(200, profileId);
    expect(events.map((event) => event.eventType)).toEqual(expect.arrayContaining(['ANONYMOUS_COUNT_SUBMITTED', 'CONSENT_GRANTED']));
    expect(JSON.stringify(events.find((event) => event.eventType === 'CONSENT_GRANTED')?.payload)).not.toContain('张三');
  }, 60_000);

  it('scenario B: the DeliveryAck releases a blind-signed voucher that is banked locally and redeemed without a link to the study', async () => {
    const grants = await service.listGrants(profileId);
    const dropId = grants[0]!.dropIds[0]!;
    expect(await service.walletBalance(profileId)).toEqual({ readyUsdCents: 0, pendingUsdCents: 5000, redeemedUsdCents: 0, voucherCount: 0 });
    // The organisation checks provenance and schema, then acknowledges; the escrow blind-signs the request.
    const ack = (await (await portal(relayApp, org, 'POST', `/v1/portal/drops/${dropId}/ack`, { status: 'ACCEPTED' })).json()) as { status: string; voucher_issued: boolean };
    expect(ack).toEqual({ status: 'accepted_burned', voucher_issued: true });
    const report = await service.reconcileDeliveries(profileId);
    expect(report).toEqual({ vouchersUnblinded: 1, resultsReceived: 0 });
    expect(await service.walletBalance(profileId)).toEqual({ readyUsdCents: 5000, pendingUsdCents: 0, redeemedUsdCents: 0, voucherCount: 1 });
    const vouchers = await service.listVouchers(profileId);
    expect(vouchers).toEqual([expect.objectContaining({ grantId: grants[0]!.grantId, amountUsdCents: 5000, status: 'ready' })]);
    // The token is sealed at rest under the vault key.
    const raw = (await vault.listVouchers(profileId))[0]!;
    expect(raw.tokenCiphertext).toMatch(/^v1:/);
    expect(raw.tokenCiphertext).not.toContain('v_secret');
    expect(Object.keys((JSON.parse(await readFile(path.join(root, 'privacy', 'state.json'), 'utf8')) as { sealed: Record<string, string> }).sealed).some((slot) => slot.startsWith('voucher:'))).toBe(false);

    const wallet = await call<Record<string, unknown>>('health_privacy_wallet', { profile_id: profileId });
    expect(wallet.wallet).toEqual({ readyUsdCents: 5000, pendingUsdCents: 0, redeemedUsdCents: 0, voucherCount: 1 });
    await service.authorizeConsent(PASS, { action: 'redeem', target: vouchers[0]!.voucherId, payout: { type: 'llm_credits', target: 'deepseek-api' } });
    await expect(service.redeemBlindedVoucher(vouchers[0]!.voucherId, { type: 'fiat', target: 'other' })).rejects.toMatchObject({ code: 'sensitive_reauth_required' });
    const redeemed = await call<{ status: string; receiptId: string }>('health_privacy_redeem', { voucher_id: vouchers[0]!.voucherId, payout_type: 'llm_credits', payout_target: 'deepseek-api' });
    expect(redeemed.status).toBe('queued');
    expect(redeemed.receiptId).toBeTruthy();
    expect(await service.walletBalance(profileId)).toEqual({ readyUsdCents: 0, pendingUsdCents: 0, redeemedUsdCents: 5000, voucherCount: 0 });
    expect((await vault.listVouchers(profileId))[0]).toMatchObject({ status: 'redeemed_llm_credits' });
    await expect(service.redeemBlindedVoucher(vouchers[0]!.voucherId, { type: 'fiat', target: 'acct_1' })).rejects.toMatchObject({ code: 'voucher_not_redeemable' });
    await expect(service.redeemBlindedVoucher('vch_missing', { type: 'fiat', target: 'acct_1' })).rejects.toMatchObject({ code: 'voucher_not_found' });
  }, 60_000);

  it('return of results: the organisation seals its report to the return channel; it is decrypted, archived in the vault and burned on the relay', async () => {
    const grants = await service.listGrants(profileId);
    const dropId = grants[0]!.dropIds[0]!;
    const drop = (await runtime.store.drops.get(dropId))!;
    const returnKey = drop.envelope!.return_channel_pubkey;
    const sealed = await sealDrop(utf8(JSON.stringify({ format: 'lifemesh.return.v1', title: '队列百分位对照报告', markdown: '## 第一段\n您的静息心率位于队列第 40 百分位。\n\n## 第二段\n建议与主管医生讨论。' })), fromBase64Url(returnKey), { demandId: drop.demand_id, dropId, returnChannelPubkey: returnKey, ttlExpiresAt: new Date(Date.now() + 3_600_000).toISOString() });
    const init = (await (await portal(relayApp, org, 'POST', `/v1/portal/drops/${dropId}/return-results/init`, { chunk_count: sealed.chunks.length })).json()) as { upload_urls: string[] };
    for (const [index, url] of init.upload_urls.entries()) expect((await fetch(url, { method: 'PUT', body: new Uint8Array(sealed.chunks[index]!) })).ok).toBe(true);
    expect((await portal(relayApp, org, 'POST', `/v1/portal/drops/${dropId}/return-results`, { hpke_envelope_json: sealed.envelope })).status).toBe(200);

    expect(await service.reconcile(profileId)).toMatchObject({ vouchersUnblinded: 0, resultsReceived: 1 });
    expect(await service.reconcileDeliveries(profileId)).toEqual({ vouchersUnblinded: 0, resultsReceived: 0 });
    const documents = await vault.listFhirJson(profileId, ['DocumentReference']);
    expect(documents).toHaveLength(1);
    const report = documents[0]!.resource as { description?: string; content?: Array<{ attachment?: { data?: string } }>; text?: { div?: string }; subject?: { reference?: string } };
    expect(report.description).toBe('队列百分位对照报告');
    expect(report.subject?.reference).toBe(`Patient/${patientId}`);
    expect(Buffer.from(report.content![0]!.attachment!.data!, 'base64').toString('utf8')).toContain('第 40 百分位');
    expect(report.text?.div).toContain('建议与主管医生讨论');
    expect((await vault.getFhirResource(documents[0]!.resourceUid))?.provenanceTier).toBe('Tier3');
    // Pulled and decrypted: the ciphertext is gone from the relay.
    expect((await runtime.store.drops.get(dropId))!.return_of_results).toBeUndefined();
    expect((await vault.listAuditEvents(100, profileId)).map((event) => event.eventType)).toContain('RETURN_OF_RESULTS_RECEIVED');
  }, 60_000);

  let shlGrantId: string;
  let shlUrl: string;
  it('scenario A: previews the identifiable referral, then issues a passcode-protected SMART Health Link the centre can read', async () => {
    const preview = await service.buildDeidentifiedPreview(profileId, 'dmd_2026_host_onco_a');
    expect(preview).toMatchObject({ scenarioType: 'A_trial', identifiable: true, requiresGenomicRiskConfirmation: false, incentiveUsdCents: 0 });
    expect(preview.humanSummary).toContain('可识别');
    expect(preview.resourceUids).toEqual(expect.arrayContaining([conditionUid]));
    const payload = JSON.parse(preview.exactPayloadJson) as { fhir: { entry: Array<{ resource: Record<string, unknown> }> } };
    expect(payload.fhir.entry.map((entry) => entry.resource.resourceType).sort()).toEqual(['Condition', 'Patient']);
    expect(JSON.stringify(payload)).toContain('张三');
    expect(JSON.stringify(payload)).toContain('2024-02-01');

    await expect(service.executeConsentGrant(profileId, preview.demandId, 'A_trial', preview.previewId, { resourceUids: preview.resourceUids,
      contact: { phone: '13911112222' } })).rejects.toMatchObject({ code: 'preview_mismatch' });
    const reviewed = await service.buildDeidentifiedPreview(profileId, preview.demandId, { resourceUids: preview.resourceUids, contact: { phone: '13911112222' } });
    await service.authorizeConsent(PASS, { action: 'consent', target: reviewed.previewId });
    const receipt = await service.executeConsentGrant(profileId, preview.demandId, 'A_trial', reviewed.previewId, { resourceUids: reviewed.resourceUids });
    shlGrantId = receipt.grantId;
    shlUrl = receipt.shlUrl!;
    expect(receipt.shlPasscode).toMatch(/^\d{6}$/);
    expect(shlUrl).toContain(`${relay.url}/shl#shlink:/`);
    const link = parseShlLink(shlUrl);
    expect(link.flag).toBe('P');
    expect(link.label).toContain('预筛转介');
    // Wrong passcode is refused; the right one yields a bundle the relay could not read.
    expect((await readShl(shlUrl, receipt.shlPasscode === '000000' ? '000001' : '000000')).status).toBe(401);
    const read = await readShl(shlUrl, receipt.shlPasscode);
    expect(read.status).toBe(200);
    expect(read.bundle).toEqual(JSON.parse(reviewed.exactPayloadJson).fhir);
    expect(read.manifest).toMatchObject({ passcode_required: true, flag: 'P' });
    const types = ((read.bundle!.entry as Array<{ resource: { resourceType: string } }>).map((entry) => entry.resource.resourceType));
    expect(types.sort()).toEqual(['Condition', 'Patient', 'RelatedPerson']);
    const contact = (read.bundle!.entry as Array<{ resource: Record<string, unknown> }>).find((entry) => entry.resource.resourceType === 'RelatedPerson')!.resource;
    expect(contact.telecom).toEqual([{ system: 'phone', value: '13911112222', use: 'mobile' }]);
    expect(Math.floor((Date.parse((await vault.getConsentGrant(receipt.grantId))!.expiresAt!) - Date.now()) / 3_600_000)).toBeGreaterThanOrEqual(335);
    await expect(service.shlLink(receipt.grantId)).rejects.toMatchObject({ code: 'sensitive_reauth_required' });
    await service.authorizeConsent(PASS, { action: 'show', target: receipt.grantId });
    expect(await service.shlLink(receipt.grantId)).toMatchObject({ shlUrl, shlPasscode: receipt.shlPasscode });
    const grant = (await vault.getConsentGrant(receipt.grantId))!;
    expect(grant).toMatchObject({ status: 'active', demandId: 'dmd_2026_host_onco_a', scenarioType: 'A_trial', recipientOrgId: org.did });
    expect((grant.econsent as unknown as EConsentDocument).consented_scope).toMatchObject({ deidentification_preset: 'patient_initiated_identifiable_trial', fhir_resource_count: 3 });
  }, 60_000);

  it('scenario A stage 1: two strangers exchange invite codes and talk over the relay in ciphertext only', async () => {
    await expect(service.openBlindChat(profileId, 'dmd_2026_host_onco_b')).rejects.toMatchObject({ code: 'wrong_scenario' });
    const alice = await service.openBlindChat(profileId, 'dmd_2026_host_onco_a');
    expect(alice.nickname).toMatch(/^Candidate-[0-9A-F]{4}$/);
    expect(alice.inviteCode).toBe(`lmchat.v1:${alice.roomToken}:${alice.publicKeyB64Url}`);
    await expect(service.sendChatMessage(alice.roomToken, 'hello')).rejects.toMatchObject({ code: 'peer_not_bound' });
    const coordinator = await joinBlindChat(relay.url, alice.inviteCode);
    expect(coordinator.roomToken).toBe(alice.roomToken);
    expect(coordinator.boundPeerKey).toBe(alice.publicKeyB64Url);
    // An unbound key that merely appears in the room is offered, never trusted.
    await waitFor(() => alice.offeredPeerKey === coordinator.publicKeyB64Url);
    expect(alice.offeredPeerKey).toBe(coordinator.publicKeyB64Url);
    expect(alice.boundPeerKey).toBeNull();
    await service.bindChatPeer(alice.roomToken, coordinator.inviteCode);
    expect(alice.boundPeerKey).toBe(coordinator.publicKeyB64Url);

    const receivedByCoordinator: Array<{ text: string; self: boolean }> = [];
    const receivedByAlice: Array<{ text: string; self: boolean }> = [];
    coordinator.onMessage((message) => receivedByCoordinator.push({ text: message.text, self: message.self }));
    service.onChatMessage(alice.roomToken, (event) => receivedByAlice.push({ text: event.text, self: event.self }));
    const sent = await call<{ seq: number }>('health_privacy_chat_send', { room_token: alice.roomToken, text: '入排标准里要求未做过 EGFR 抑制剂治疗，我 2024 年只用过化疗，算符合吗？' });
    expect(sent.seq).toBe(1);
    await coordinator.send('符合。请问方便提供病理报告和基因检测报告吗？');
    await waitFor(() => receivedByAlice.length === 1 && receivedByCoordinator.length === 1);
    expect(receivedByCoordinator).toEqual([{ text: '入排标准里要求未做过 EGFR 抑制剂治疗，我 2024 年只用过化疗，算符合吗？', self: false }]);
    expect(receivedByAlice).toEqual([{ text: '符合。请问方便提供病理报告和基因检测报告吗？', self: false }]);
    expect(runtime.chat.roomCount).toBe(1);
    // A third socket cannot join: the room is full.
    const third = new WebSocket(alice.relayWsUrl);
    const thirdOpened = await new Promise<boolean>((resolve) => {
      third.addEventListener('open', () => resolve(true));
      third.addEventListener('close', () => resolve(false));
      third.addEventListener('error', () => resolve(false));
    });
    expect(thirdOpened).toBe(false);
    expect((await route('/api/lifemesh/privacy/chat/sessions')).body).toMatchObject({ sessions: [{ roomToken: alice.roomToken, nickname: alice.nickname, connected: true, boundPeerKey: coordinator.publicKeyB64Url }] });
    await call('health_privacy_chat_close', { room_token: alice.roomToken });
    coordinator.dispose();
    expect(service.chatSessions()).toEqual([]);
    await expect(service.sendChatMessage(alice.roomToken, 'late')).rejects.toMatchObject({ code: 'chat_not_found' });
  }, 60_000);

  it('scenario E: a 24-hour care link that the Kill Switch later destroys', async () => {
    const input = { profileId, resourceUids: [observationUid], expiresHours: 24, requirePasscode: true, label: '门诊分享' };
    await expect(service.buildCarePreview({ ...input, resourceUids: [secondResource] })).rejects.toMatchObject({ code: 'resource_not_found' });
    const preview = await service.buildCarePreview(input);
    await expect(service.createCareShl(input)).rejects.toMatchObject({ code: 'missing_preview' });
    await service.authorizeConsent(PASS, { action: 'care', target: preview.previewId });
    await expect(service.createCareShl({ ...input, resourceUids: [secondResource] }, preview.previewId)).rejects.toMatchObject({ code: 'preview_mismatch' });
    const receipt = await service.createCareShl(input, preview.previewId);
    expect(receipt.scenarioType).toBe('E_care_share');
    const read = await readShl(receipt.shlUrl!, receipt.shlPasscode);
    expect(read.status).toBe(200);
    expect(read.manifest).toMatchObject({ label: '门诊分享' });
    expect((read.bundle!.entry as unknown[]).map((entry) => (entry as { resource: { id: string } }).resource.id)).toEqual(['obs-1']);
    const grant = (await vault.getConsentGrant(receipt.grantId))!;
    expect(grant).toMatchObject({ status: 'active', scenarioType: 'E_care_share' });
    expect(grant.demandId).toBeUndefined();
    expect(Math.floor((Date.parse(grant.expiresAt!) - Date.now()) / 3_600_000)).toBe(23);
    await expect(service.createCareShl({ profileId, resourceUids: [], expiresHours: 24, requirePasscode: true })).rejects.toMatchObject({ code: 'empty_shl' });
    await expect(service.buildCarePreview({ profileId, resourceUids: ['res_missing'], expiresHours: 24, requirePasscode: true })).rejects.toMatchObject({ code: 'resource_not_found' });
    const revoked = await route('/api/lifemesh/privacy/revoke', { method: 'POST', body: { grant_id: receipt.grantId } });
    expect(revoked.body).toEqual({ revoked: receipt.grantId, pendingRevokes: 0 });
    expect((await vault.getConsentGrant(receipt.grantId))!.status).toBe('revoked');
    expect((await readShl(receipt.shlUrl!, receipt.shlPasscode)).status).toBe(410);
    expect(await service.shlLink(receipt.grantId)).toBeNull();
  }, 60_000);

  it('scenario D: verifies the audited script, runs it in the zero-egress sandbox, and sends only the confirmed noisy rows', async () => {
    // The fixture is reviewed and pinned here, independently of the relay.
    // Both the AST audit and Python calculation run on the actual local inputs.
    const audit = {
      interpreterPath: async () => python,
      call: async (method: string, args: { code: string }) => {
        if (method !== 'research.audit_script') throw new Error('Unexpected sidecar method');
        return JSON.parse(execFileSync(python, ['-I', '-B', '-c', 'import json,sys; sys.path.insert(0, sys.argv[1]); from lifemesh_sidecar.research import audit_python; print(json.dumps(audit_python(sys.stdin.read())))', sidecarSrc],
          { input: args.code, encoding: 'utf8', timeout: 10_000 }));
      },
    };
    await expect(service.prepareComputeToData(profileId, 'dmd_2026_host_c2d_d')).rejects.toMatchObject({ code: 'script_failed' });
    const options = { trustedScripts: [C2D_SCRIPT], pythonPath: python };
    const sandbox = new ScriptSandbox(options, audit as never, { dataDir: root, researchRoot: dataPaths(root).researchRuns });
    service.setSandbox(sandbox);
    const prepared = await call<Record<string, unknown>>('health_privacy_c2d_prepare', { profile_id: profileId, demand_id: 'dmd_2026_host_c2d_d' });
    expect(prepared.status).toBe('preview_ready');
    const rows = prepared.preview as Array<{ name: string; value: number | string }>;
    expect(rows.map((row) => row.name)).toEqual(['$.resource_count', '$.mean_value', '$.arm']);
    expect(rows[2]).toEqual({ name: '$.arm', value: 'cohort' });
    // Clipped to ±1, then noised (Laplace at scale 1): neither the record count nor the mean comes back exactly.
    expect(Number.isInteger(rows[0]!.value)).toBe(true);
    expect(Math.abs((rows[0]!.value as number) - 1)).toBeLessThanOrEqual(6);
    // The continuous mechanism never leaves the float untouched: the true 2.5 was clipped to 1 and noised.
    expect(Math.abs((rows[1]!.value as number) - 1)).toBeLessThanOrEqual(6);
    expect(rows[1]!.value).not.toBe(1);
    expect(rows[1]!.value).not.toBe(2.5);
    expect(prepared.audit).toMatchObject({ scriptSha256: sha256Hex(C2D_SCRIPT), clipBound: 1, epsilon: 1, scale: 1, outputBytes: expect.any(Number), values: 2 });
    expect((prepared.audit as { isolation: { backend: string } }).isolation.backend).not.toBe('none');
    expect((prepared.audit as { fileEnforcement: string }).fileEnforcement).not.toBe('none');

    // What was shown is what is sent: different rows are refused; the confirmation needs re-authentication again.
    await expect(service.sendComputeToDataResult(profileId, 'dmd_2026_host_c2d_d', [{ name: '$.arm', value: 'cohort' }])).rejects.toMatchObject({ code: 'preview_mismatch' });
    await expect(service.executeConsentGrant(profileId, 'dmd_2026_host_c2d_d', 'D_compute', String(prepared.previewId))).rejects.toMatchObject({ code: 'wrong_scenario' });
    await service.authorizeConsent(PASS, { action: 'compute', target: String(prepared.previewId) });
    await expect(call('health_privacy_c2d_send', { profile_id: profileId, demand_id: 'dmd_2026_host_c2d_d' })).rejects.toMatchObject({ code: 'preview_mismatch' });
    const receipt = await service.sendComputeToDataResult(profileId, 'dmd_2026_host_c2d_d', rows);
    expect(receipt).toMatchObject({ status: 'sent', grantId: expect.any(String), dropId: expect.stringMatching(/^drp_[0-9a-f]{32}$/), preview: rows });
    const opened = await orgOpensDrop('dmd_2026_host_c2d_d');
    expect(((opened.plaintext.omics as Record<string, unknown>).features as unknown[])).toEqual(rows);
    expect((opened.plaintext.econsent as unknown as EConsentDocument).scenario_type).toBe('D_compute');
    expect(opened.plaintext.fhir).toBeNull();
    const grant = (await vault.getConsentGrant(receipt.grantId as string))!;
    expect(grant).toMatchObject({ status: 'completed', scenarioType: 'D_compute' });
    // One confirmation per preparation.
    await expect(service.sendComputeToDataResult(profileId, 'dmd_2026_host_c2d_d', rows)).rejects.toMatchObject({ code: 'record_not_found' });
  }, 120_000);

  it('scenario D: a script whose output carries free text, or that does not run, is refused before anything is previewed', async () => {
    const previous = service;
    previous.setSandbox({ run: async ({ runDir }) => ({ ok: true, audit: { ok: true, violations: [] }, exitCode: 0, outputs: { n: 1, note: 'Patient John Smith, MRN 12345' }, isolation: { backend: 'fake' }, fileEnforcement: 'fake', stderr: '' }) });
    await expect(service.prepareComputeToData(profileId, 'dmd_2026_host_c2d_d')).rejects.toMatchObject({ code: 'output_refused' });
    service.setSandbox({ run: async () => ({ ok: false, audit: { ok: true, violations: [] }, exitCode: 1, outputs: {}, isolation: { backend: 'fake' }, fileEnforcement: 'fake', error: 'script crashed' }) });
    await expect(service.prepareComputeToData(profileId, 'dmd_2026_host_c2d_d')).rejects.toMatchObject({ code: 'script_failed' });
    service.setSandbox({ run: async ({ runDir }) => ({ ok: true, audit: { ok: false, violations: [{ rule: 'network' }] }, exitCode: null, outputs: {}, isolation: { backend: 'none' }, fileEnforcement: 'none' }) });
    await expect(service.prepareComputeToData(profileId, 'dmd_2026_host_c2d_d')).rejects.toMatchObject({ code: 'script_failed' });
    service.setSandbox(undefined);
    // A tampered script never passes verification: the relay serves what it audited, so tamper with the copy in the store.
    const stored = await runtime.store.submissions.getByDemandId('dmd_2026_host_c2d_d');
    await runtime.store.submissions.update({ ...stored!, envelope: { ...stored!.envelope, compute_script: `${C2D_SCRIPT}# tampered` } });
    await expect(service.prepareComputeToData(profileId, 'dmd_2026_host_c2d_d')).rejects.toMatchObject({ code: 'script_not_verified' });
    await runtime.store.submissions.update({ ...stored!, envelope: { ...stored!.envelope, compute_script: C2D_SCRIPT } });
  }, 60_000);

  it('scenario C: the first instalment carries only whitelisted metrics with shifted dates, and the next push is the same participant', async () => {
    const day = 86_400_000;
    const today = Math.floor(Date.now() / day) * day;
    const at = (offset: number) => new Date(today + offset * day).toISOString();
    const samples = (from: number, count: number) => Array.from({ length: count }, (_, n) => ({
      metricType: 'resting_hr' as const, recordedAt: at(from + n), valueNum: 60 + from + n, unit: '/min', sourceDevice: 'Apple Watch S10-Alice',
    }));
    // Include out-of-window rows on both sides of the exact UTC day boundary.
    await vault.insertWearableSamples(profileId, samples(-10, 11));
    const preview = await service.buildDeidentifiedPreview(profileId, 'dmd_2026_host_follow_c');
    const payload = JSON.parse(preview.exactPayloadJson) as { study_pseudonym: string; fhir: unknown; wearables: Array<{ metric_type: string; points: Array<{ date: string }>; window: { from: string; to: string } }> };
    expect(payload.fhir).toBeNull();
    expect(payload.wearables).toHaveLength(1);
    expect(payload.wearables[0]).toMatchObject({ metric_type: 'resting_hr', granularity: 'daily' });
    expect(payload.wearables[0]!.points.length).toBeGreaterThanOrEqual(7);
    expect(JSON.stringify(payload)).not.toContain('Apple Watch');
    const shifted = (n: number) => at(n + preview.dateShiftDays).slice(0, 10);
    expect(payload.wearables[0]!.points[0]!.date).not.toBe(at(-7).slice(0, 10));
    expect(payload.wearables[0]!.window).toEqual({ from: shifted(-7), to: shifted(0) });
    expect(payload.wearables[0]!.points).toEqual(samples(-7, 7).map((sample, i) => ({ date: shifted(i - 7), value: sample.valueNum })));
    await service.authorizeConsent(PASS, { action: 'consent', target: preview.previewId });
    const receipt = await service.executeConsentGrant(profileId, 'dmd_2026_host_follow_c', 'C_longitudinal', preview.previewId);
    const grant = (await vault.getConsentGrant(receipt.grantId))!;
    expect(grant).toMatchObject({ status: 'active', scenarioType: 'C_longitudinal' });
    expect(Date.parse(grant.nextSyncAt!) - Date.now()).toBeGreaterThan(6.9 * 86_400_000);
    expect((grant.econsent as unknown as EConsentDocument).consented_scope).toMatchObject({ wearable_metrics: ['resting_hr'], interval_days: 7, total_duration_days: 30, retention_days: 30 });
    // A new, previously unrecognized field arrives AFTER consent. Only the individual sees it.
    const fixture = (name: string) => readFile(new URL('../../../examples/measurements/' + name, import.meta.url));
    const catalog = JSON.parse((await fixture('catalog.json')).toString());
    catalog.expiresAt = new Date(Date.now() + 30 * 86_400_000).toISOString();
    catalog.issuedAt = new Date(Date.now() - 10_000).toISOString();
    catalogToken = await signCatalog(catalog, publisher.privateKey);
    vault.measurements.capture(profileId, 'private-sensor.csv', await fixture('sensor.csv'));
    await vault.measurements.checkForUpdates();
    expect(vault.measurements.query({ profileId }).series.find(v => v.id === 'example.sensor.balance')?.total).toBe(2);
    // Seven days later the subscription pushes the next window under the same pseudonym and date shift.
    await vault.insertWearableSamples(profileId, samples(1, 7));
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(Date.parse(grant.nextSyncAt!));
    let report;
    try { report = await service.reconcile(); } finally { vi.useRealTimers(); }
    expect(report.subscriptionsPushed).toBe(1);
    const grants = await service.listGrants(profileId);
    const subscription = grants.find((item) => item.grantId === receipt.grantId)!;
    expect(subscription.dropIds).toHaveLength(2);
    expect(subscription.status).toBe('active');
    const listing = (await (await portal(relayApp, org, 'GET', `/v1/portal/demands/${encodeURIComponent('dmd_2026_host_follow_c')}/drops`)).json()) as { drops: Array<{ drop_id: string; envelope: Record<string, unknown>; chunk_download_urls: string[] }> };
    expect(listing.drops).toHaveLength(2);
    const pseudonyms = new Set<string>();
    for (const drop of listing.drops) {
      const chunks: Uint8Array[] = [];
      for (const url of drop.chunk_download_urls) chunks.push(new Uint8Array(await (await fetch(url)).arrayBuffer()));
      const opened = await openDrop(drop.envelope as never, chunks, org.hpke.privateKeyRaw);
      const plaintext = JSON.parse(new TextDecoder().decode(opened.plaintext)) as typeof payload;
      const start = drop.drop_id === receipt.dropId ? -7 : 0;
      expect(plaintext.wearables[0]!.window).toEqual({ from: shifted(start), to: shifted(start + 7) });
      expect(plaintext.wearables[0]!.points).toEqual(samples(start, 7).map((sample, i) => ({ date: shifted(start + i), value: sample.valueNum })));
      expect(JSON.stringify(plaintext)).not.toMatch(/balance_pct|private-sensor|example.sensor|device-a|fixture-sensor/);
      expect((plaintext as unknown as { econsent: EConsentDocument }).econsent.consented_scope.wearable_metrics).toEqual(['resting_hr']);
      pseudonyms.add(plaintext.study_pseudonym);
    }
    expect(pseudonyms.size).toBe(1);
    expect([...pseudonyms][0]).toBe(payload.study_pseudonym);
    const id = 'dmd_2026_host_follow_c';
    const old = (await vault.getSyncedDemand(id))!;
    const pending = await service.buildDeidentifiedPreview(profileId, id);
    const edited = structuredClone(old);
    const schema = edited.manifest.requested_data_schema as Record<string, unknown>;
    schema.wearable_metrics = ['resting_hr', 'steps'];
    await vault.upsertSyncedDemand(edited);
    try {
      await expect(service.executeConsentGrant(profileId, id, 'C_longitudinal', pending.previewId)).rejects.toMatchObject({ code: 'preview_mismatch' });
      await vault.updateConsentGrant(receipt.grantId, { nextSyncAt: new Date(Date.now() - 1_000).toISOString() });
      const refused = await service.reconcile();
      expect(refused.subscriptionsPushed).toBe(0);
      expect(refused.problems.join()).toContain('重新预览并授权');
      expect((await service.listGrants(profileId)).find(v => v.grantId === receipt.grantId)?.dropIds).toHaveLength(2);
    } finally { await vault.upsertSyncedDemand(old); }
  }, 60_000);

  it('the policy file has the last word, a locked vault stops everything, and the Kill Switch ends it all', async () => {
    const policy = await vault.readPolicy();
    await vault.writePolicy({ policy_version: '1.0', global_defaults: { ...policy.global_defaults, blocked_omics_export_modes: ['targeted_vcf_regions', 'full_raw_omics_explicit'] } }, PASS);
    await expect(service.buildDeidentifiedPreview(profileId, 'dmd_2026_host_onco_b')).rejects.toMatchObject({ code: 'blocked_by_local_policy' });
    await vault.writePolicy({ policy_version: '1.0', global_defaults: { ...policy.global_defaults, allowed_scenarios: { A_trial: false, B_rwd: true, C_longitudinal: true, D_compute: true }, blocked_omics_export_modes: policy.global_defaults?.blocked_omics_export_modes ?? [] } }, PASS);
    await expect(service.buildDeidentifiedPreview(profileId, 'dmd_2026_host_onco_a')).rejects.toMatchObject({ code: 'blocked_by_local_policy' });
    await vault.writePolicy({ ...policy, profile_overrides: { [profileId]: { allowed_scenarios: { A_trial: true, B_rwd: false, C_longitudinal: true, D_compute: true } } } }, PASS);
    await expect(service.buildDeidentifiedPreview(profileId, 'dmd_2026_host_onco_b')).rejects.toMatchObject({ code: 'blocked_by_local_policy' });
    await vault.writePolicy(policy, PASS);
    await expect(service.buildDeidentifiedPreview(profileId, 'dmd_2026_host_onco_b')).resolves.toBeTruthy();

    const stale = await service.buildDeidentifiedPreview(profileId, 'dmd_2026_host_onco_b');
    await service.authorizeConsent(PASS, { action: 'consent', target: stale.previewId });
    expect(service.status().reauthWindowOpen).toBe(true);
    await vault.lock();
    await expect(service.buildDeidentifiedPreview(profileId, 'dmd_2026_host_onco_b')).rejects.toMatchObject({ code: 'vault_locked' });
    expect((await route('/api/lifemesh/privacy/wallet')).status).toBe(423);
    expect(service.countingStatus()).toMatchObject({ paused: true, queueLength: 0, usedEpochs: [], submitted: 0 });
    await vault.unlock(PASS);
    expect(service.status().reauthWindowOpen).toBe(false);
    await expect(service.executeConsentGrant(profileId, stale.demandId, stale.scenarioType, stale.previewId)).rejects.toMatchObject({ code: 'preview_mismatch' });

    let stoppedBeforeRequest = false;
    const revoke = vi.spyOn(RelayClient.prototype, 'revokeShl').mockImplementationOnce(async () => {
      stoppedBeforeRequest = (await vault.getConsentGrant(shlGrantId))!.status === 'revoked' && service.status().outboundPaused;
      throw new Error('offline');
    });
    const pulled = await call<{ revokedCount: number }>('health_privacy_kill_switch', {}).finally(() => revoke.mockRestore());
    expect(stoppedBeforeRequest).toBe(true);
    expect(service.status().pendingRevokes).toBeGreaterThan(0);
    expect((await service.reconcile()).revokesDelivered).toBeGreaterThan(0);
    expect(pulled.revokedCount).toBeGreaterThanOrEqual(2);
    expect((await route('/api/lifemesh/privacy/status')).body).toMatchObject({ outboundPaused: true, reauthWindowOpen: false, openChats: 0 });
    expect((await vault.getConsentGrant(shlGrantId))!.status).toBe('revoked');
    expect((await readShl(shlUrl, '123456')).status).toBe(410);
    expect(await service.listGrants(profileId).then((grants) => grants.every((grant) => grant.status !== 'active'))).toBe(true);
    await expect(service.createCareShl({ profileId, resourceUids: [observationUid], expiresHours: 24, requirePasscode: true })).rejects.toMatchObject({ code: 'outbound_paused' });
    await expect(service.buildDeidentifiedPreview(profileId, 'dmd_2026_host_onco_b').then((preview) => service.executeConsentGrant(profileId, 'dmd_2026_host_onco_b', 'B_rwd', preview.previewId))).rejects.toMatchObject({ code: 'outbound_paused' });
    expect((await service.reconcile()).subscriptionsPushed).toBe(0);
    expect(service.countingStatus().paused).toBe(true);
    await service.submitAnonymousDapCount(profileId, 'dmd_2026_host_onco_b', { matchUid: 'mch_2', profileId, demandId: 'dmd_2026_host_onco_b', policyVerdict: 'allowed', stage1Passed: true, matchStatus: 'NO_MATCH', matchScore: 0, criteriaEvidence: [] });
    expect(service.countingStatus()).toMatchObject({ submitted: 1, queueLength: 0 });
    const events = await vault.listAuditEvents(100);
    expect(events.map((event) => event.eventType)).toEqual(expect.arrayContaining(['KILL_SWITCH', 'CONSENT_REVOKED', 'SHL_REVOKED', 'CONSENT_REVOCATION_SYNCED']));
    expect(JSON.stringify(events.find((event) => event.eventType === 'KILL_SWITCH')?.payload)).not.toContain('张三');

    expect((await route('/api/lifemesh/privacy/resume', { method: 'POST' })).status).toBe(401);
    await service.authorizeConsent(PASS, { action: 'resume', target: 'outbound' });
    expect((await route('/api/lifemesh/privacy/resume', { method: 'POST' })).body).toMatchObject({ outboundPaused: false, killedAt: null });
    expect(service.countingStatus().paused).toBe(false);
    const grants = await call<Record<string, unknown>>('health_privacy_grants', { profile_id: profileId });
    expect((grants.grants as Array<{ status: string }>).some((grant) => grant.status === 'revoked')).toBe(true);
    const status = await call<Record<string, unknown>>('health_privacy_status', {});
    expect(status.counting).toMatchObject({ submitted: 1, paused: false });
  }, 60_000);

  it('stops an in-flight delivery after initiation and before any ciphertext is committed', async () => {
    const preview = await service.buildDeidentifiedPreview(profileId, 'dmd_2026_host_onco_b');
    await service.authorizeConsent(PASS, { action: 'consent', target: preview.previewId });
    const initiate = RelayClient.prototype.initDrop;
    const start = vi.spyOn(RelayClient.prototype, 'initDrop').mockImplementationOnce(async function (this: RelayClient, input) {
      const result = await initiate.call(this, input);
      await service.killAllActiveGrants();
      return result;
    });
    const commit = vi.spyOn(RelayClient.prototype, 'commitDrop');
    try {
      await expect(service.executeConsentGrant(profileId, preview.demandId, 'B_rwd', preview.previewId)).rejects.toMatchObject({ code: 'outbound_paused' });
      expect(start).toHaveBeenCalledOnce();
      expect(commit).not.toHaveBeenCalled();
      expect(service.status().outboundPaused).toBe(true);
    } finally {
      start.mockRestore();
      commit.mockRestore();
    }
  }, 60_000);
});
