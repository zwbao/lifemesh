/** Opt-in, offline integration. Only DSH route dispatch and the sign-in
 * decision are stand-ins. HTTP, browser File, vault, Python and TileDB are real. */
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { mkdtemp, open, readdir, rm, stat } from 'node:fs/promises';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import type { Context } from '@deepseek-ai/cordis';
import { chromium, type Browser } from 'playwright-core';
import { expect, it } from 'vitest';
import { dataPaths, ensureDataDirs, registerJsonRoute } from '@lifemesh/dsh-health-core/host';
import { SidecarManager } from '@lifemesh/dsh-health-core/sidecar';
import { memorySecretStore, VaultService } from '@lifemesh/dsh-health-vault';
import { OmicsService } from '@lifemesh/dsh-health-omics';
import { IngestService } from '../../dsh-health-ingest/src/service.ts';
import { buildUiRoutes } from './facade.ts';
import { registerStaticApp } from './static.ts';

const generate = String.raw`
import sys, random, pysam
rng = random.Random(912)
with pysam.BGZFile(sys.argv[1], 'w') as f:
    f.write(b'##fileformat=VCFv4.2\n##reference=GRCh38\n##contig=<ID=chr1,length=248956422>\n')
    f.write(b'##INFO=<ID=SYN,Number=1,Type=String,Description="Synthetic padding">\n')
    f.write(b'##FORMAT=<ID=GT,Number=1,Type=String,Description="Genotype">\n')
    f.write(b'##FORMAT=<ID=DP,Number=1,Type=Integer,Description="Read depth">\n')
    f.write(b'#CHROM\tPOS\tID\tREF\tALT\tQUAL\tFILTER\tINFO\tFORMAT\tSYNTHETIC\n')
    for n in range(16384):
        f.write(f'chr1\t{10001+n}\t.\tA\tG\t50\tPASS\tSYN={rng.randbytes(4096).hex()}\tGT:DP\t0/1:30\n'.encode())
with pysam.VariantFile(sys.argv[1]) as vcf:
    assert len(vcf.header.samples) == 1 and sum(1 for _ in vcf) == 16384
`;

type Handler = (req: IncomingMessage, res: ServerResponse) => void | Promise<void>;
it.skipIf(process.env.LIFEMESH_TRANSFER_E2E !== '1')('imports a real >64 MiB BGZF VCF from the browser and queries the encrypted index', async () => {
  const python = process.env.LIFEMESH_SIDECAR_PYTHON;
  const executablePath = process.env.LIFEMESH_CHROMIUM;
  if (!python || !executablePath) throw new Error('Set the offline LIFEMESH_SIDECAR_PYTHON and LIFEMESH_CHROMIUM paths');
  const root = await mkdtemp(path.join(tmpdir(), 'lm-tr-'));
  const paths = dataPaths(root);
  await ensureDataDirs(paths);
  const quiet = { info() {}, warn() {}, error() {}, debug() {} };
  const vault = new VaultService({ paths, autoLockMinutes: 0, secretStore: memorySecretStore(), logger: quiet });
  const manager = new SidecarManager({ paths, python, logger: quiet, idleShutdownMs: 0 });
  const omics = new OmicsService(vault, manager, paths);
  const ingest = new IngestService(vault, omics, manager);
  const handlers = new Map<string, Handler>();
  const ctx = {
    webServer: { register({ path, handler }: { path: string; handler: Handler }) {
      handlers.set(path, handler);
      return () => handlers.delete(path);
    } },
    connection: { requestRejection: () => undefined }, logger: () => quiet,
  } as unknown as Context;
  const server = createServer((req, res) => {
    if (req.url === '/') {
      res.writeHead(200, { 'content-type': 'text/html' });
      return res.end('<input type=file>');
    }
    const handle = handlers.get(req.url?.startsWith('/lifemesh/') ? '/lifemesh' : req.url!);
    if (!handle) { res.writeHead(404); res.end(); return; }
    void handle(req, res);
  });
  let browser: Browser | undefined;
  try {
    const init = await vault.init('test-only-synthetic-vault-passphrase');
    await vault.confirmMnemonicChallenge(init.challengePositions.map(p => init.mnemonic24Words.split(' ')[p]!));
    const { profileId } = await vault.createProfile({ displayName: 'Test', relationship: 'self', biologicalSex: 'unknown',
      defaultReferenceGenome: 'GRCh38', allowDemandMatching: false, allowAnonymousCount: false });
    const route = buildUiRoutes({ vault, ingest, dataDir: root, appVersion: 'test' }).find(r => r.path.endsWith('/ingest/transfer'));
    expect(route).toBeDefined();
    registerJsonRoute(ctx, route!);
    registerStaticApp(ctx);
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
    const origin = 'http://127.0.0.1:' + (server.address() as { port: number }).port;
    const input = path.join(root, '合成-大文件.vcf.gz');
    await promisify(execFile)(python, ['-I', '-B', '-c', generate, input], { timeout: 120_000 });
    const size = (await stat(input)).size;
    expect(size).toBeGreaterThan(64 * 1024 ** 2);
    const hash = createHash('sha256');
    for await (const bytes of createReadStream(input)) hash.update(bytes);
    browser = await chromium.launch({ executablePath, headless: true, args: ['--disable-background-networking',
      '--disable-component-update', '--disable-sync', '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1'] });
    const page = await browser.newPage();
    await page.goto(origin);
    await page.locator('input').setInputFiles(input);
    const start = Date.now();
    const receipt = await page.evaluate(`(async () => {
      const { transferFile } = await import('/lifemesh/transfer.js');
      const file = document.querySelector('input').files[0];
      const progress = [];
      const original = window.fetch.bind(window);
      let lostChunk = false, lostReceipt = false;
      window.fetch = async (url, opts) => {
        const response = await original(url, opts);
        if (response.ok && url.endsWith('/ingest/transfer')) {
          const { action, offset } = JSON.parse(opts.body);
          if (action === 'chunk' && offset > 0 && !lostChunk) { lostChunk = true; throw new TypeError('lost chunk ack'); }
          if (action === 'finish' && !lostReceipt) { lostReceipt = true; throw new TypeError('lost receipt'); }
        }
        return response;
      };
      const result = await transferFile(file, { profileId: ${JSON.stringify(profileId)}, onProgress: p => progress.push(p) });
      window.fetch = original;
      return { result, lostChunk, lostReceipt, progress };
    })()`) as { result: { jobId: string; status: string }; lostChunk: boolean; lostReceipt: boolean; progress: { phase: string; loaded: number }[] };
    const elapsed = Date.now() - start;
    expect(receipt.result.status).toBe('committed');
    expect(receipt.lostChunk && receipt.lostReceipt).toBe(true);
    expect(receipt.progress.some(p => p.phase === 'retrying')).toBe(true);
    expect(receipt.progress.at(-1)).toMatchObject({ phase: 'importing', loaded: size });
    const job = await vault.getIngestionJob(receipt.result.jobId);
    expect(job?.pendingReview).toMatchObject({ sourceFilename: path.basename(input), kind: 'omics' });
    expect(await vault.getBlobManifest(job!.blobId!)).toMatchObject({ profileId, plaintextSizeBytes: size, plaintextSha256: hash.digest('hex') });
    const [dataset] = await vault.listOmicsDatasets(profileId);
    const indexed = await omics.ensureIndexed(dataset!.datasetId, 120_000);
    expect(indexed.indexedStatus, JSON.stringify(indexed.qcMetrics)).toBe('ready');
    expect(indexed.qcMetrics).toMatchObject({ indexed_into_tiledb: 16384 });
    const query = await omics.queryVariantsByRegion({ profileId, referenceGenome: 'GRCh38', regions: ['chr1:10001-10003'] });
    expect(query.variantCount).toBe(3);
    const duplicate = await page.evaluate(`(async () => {
      const { transferFile } = await import('/lifemesh/transfer.js');
      return transferFile(document.querySelector('input').files[0], { profileId: ${JSON.stringify(profileId)} });
    })()`);
    expect(duplicate).toMatchObject({ duplicate: true, jobId: receipt.result.jobId });
    expect(await vault.listOmicsDatasets(profileId)).toHaveLength(1);
    expect(await vault.listIngestionJobs(profileId)).toHaveLength(1);
    const xml = path.join(root, 'export.xml');
    const writer = await open(xml, 'wx', 0o600);
    try {
      const one = '<Record type="HKQuantityTypeIdentifierHeartRate" sourceName="合成表" unit="count/min" startDate="2026-01-18 12:00:00 +0800" value="75"/>\n';
      await writer.writeFile('<HealthData>\n' + one);
      const block = Buffer.from(('<Record type="SyntheticUnknown" note="' + 'x'.repeat(2048) + '"/>\n').repeat(512));
      for (let n = 0; n < 64; n++) await writer.writeFile(block);
      await writer.writeFile(one + '<Record type="HKCategoryTypeIdentifierSleepAnalysis" sourceName="合成表" startDate="2026-01-18 23:30:00 +0800" endDate="2026-01-19 00:30:00 +0800" value="HKCategoryValueSleepAnalysisAsleepCore"/>\n</HealthData>');
    } finally { await writer.close(); }
    const xmlSize = (await stat(xml)).size;
    expect(xmlSize).toBeGreaterThan(64 * 1024 ** 2);
    await page.locator('input').setInputFiles(xml);
    const apple = await page.evaluate(`(async () => {
      const { transferFile } = await import('/lifemesh/transfer.js');
      return transferFile(document.querySelector('input').files[0], { profileId: ${JSON.stringify(profileId)}, hint: 'wearable' });
    })()`);
    expect(apple).toMatchObject({ status: 'committed', job: { pipelineType: 'wearable_apple_health', pendingReview: {
      coverage: { records: 32771, unsupported: 32768, duplicates: 1, added: 2, invalid: 0, truncated: false },
    } } });
    // The same readings from a different container must not count twice.
    await promisify(execFile)(python, ['-I', '-B', '-c',
      'import zipfile\nwith zipfile.ZipFile("export.zip","w",zipfile.ZIP_DEFLATED) as z: z.write("export.xml","apple_health_export/export.xml")'],
      { cwd: root });
    await page.locator('input').setInputFiles(path.join(root, 'export.zip'));
    const zipped = await page.evaluate(`(async () => {
      const { transferFile } = await import('/lifemesh/transfer.js');
      return transferFile(document.querySelector('input').files[0], { profileId: ${JSON.stringify(profileId)} });
    })()`);
    expect(zipped).toMatchObject({ status: 'committed', job: { pendingReview: {
      coverage: { records: 32771, unsupported: 32768, duplicates: 1, added: 0, merged: 2, invalid: 0, truncated: false },
    } } });
    expect(await ingest.appleSleepIntervals(profileId)).toHaveLength(1);
    expect((await readdir(paths.tmp)).filter(name => name.startsWith('lm-transfer-'))).toEqual([]);
    console.info('Synthetic transfer', { size, elapsedMsIncludingTwoRetriesAndQC: elapsed, indexed: 16384, queried: query.variantCount, xmlSize });
  } finally {
    await browser?.close();
    server.closeAllConnections();
    if (server.listening) await new Promise<void>(resolve => server.close(() => resolve()));
    await omics.dispose();
    await manager.shutdown();
    await vault.lock();
    await rm(root, { recursive: true, force: true, maxRetries: 3 });
  }
}, 300_000);
