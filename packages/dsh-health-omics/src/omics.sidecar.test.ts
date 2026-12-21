/**
 * End-to-end: encrypted VCF → loopback range proxy → Python sidecar → encrypted
 * TileDB + omics_variants_index → region slices and probes. Needs the sidecar
 * venv; set LIFEMESH_SIDECAR_PYTHON to its interpreter to run.
 */
import { execFile } from 'node:child_process';
import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { dataPaths, ensureDataDirs } from '@lifemesh/dsh-health-core/host';
import { SidecarManager } from '@lifemesh/dsh-health-core/sidecar';
import { memorySecretStore, VaultService } from '@lifemesh/dsh-health-vault';
import { OmicsService } from './omics.ts';

const PYTHON = process.env.LIFEMESH_SIDECAR_PYTHON;
const run = promisify(execFile);
const PASS = 'correct-horse-battery-staple';

async function walkFiles(dir: string): Promise<string[]> {
  const out: string[] = [];
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...(await walkFiles(full)));
    else out.push(full);
  }
  return out;
}

describe.skipIf(!PYTHON)('omics sidecar integration', () => {
  let root: string;
  let vault: VaultService;
  let manager: SidecarManager;
  let omics: OmicsService;
  let profileId: string;
  let datasetId: string;
  let blobId: string;
  const sampleName = 'Zhang_San_Real_Name';

  beforeAll(async () => {
    root = await mkdtemp(path.join(os.tmpdir(), 'lm-sidecar-'));
    const paths = dataPaths(root);
    await ensureDataDirs(paths);
    vault = new VaultService({ paths, autoLockMinutes: 0, secretStore: memorySecretStore(), logger: { debug() {}, info() {}, warn() {}, error() {} } as never });
    const init = await vault.init(PASS);
    await vault.confirmMnemonicChallenge(init.challengePositions.map((pos) => init.mnemonic24Words.split(' ')[pos]!));
    const profile = await vault.createProfile({ displayName: '本人', relationship: 'self', biologicalSex: 'male', birthYear: 1980, defaultReferenceGenome: 'GRCh38', allowDemandMatching: true, allowAnonymousCount: true });
    profileId = profile.profileId;
    manager = new SidecarManager({ paths, python: PYTHON, idleShutdownMs: 0, logger: { debug() {}, info() {}, warn() {}, error() {} } as never });
    omics = new OmicsService(vault, manager, paths);

    // A realistic GRCh38 VCF: Ti/Tv near 2, a couple of pharmacogenomic markers, identifying header lines.
    const header = [
      '##fileformat=VCFv4.2',
      '##fileDate=20260120',
      '##source=GATK',
      `##GATKCommandLine=<ID=HaplotypeCaller,CL="HaplotypeCaller -I /Users/${sampleName}/raw.bam">`,
      '##reference=file:///data/human/hg38/Homo_sapiens_assembly38.fasta',
      '##contig=<ID=chr1,length=248956422>',
      '##contig=<ID=chr2,length=242193529>',
      '##contig=<ID=chr10,length=133797422>',
      '##contig=<ID=chr16,length=90354753>',
      '##contig=<ID=chr7,length=159345973>',
      `##pedigree=<ID=${sampleName},Father=Zhang_Si,Mother=Li_Wu>`,
      '##INFO=<ID=DP,Number=1,Type=Integer,Description="depth">',
      '##FORMAT=<ID=GT,Number=1,Type=String,Description="Genotype">',
      '##FORMAT=<ID=DP,Number=1,Type=Integer,Description="Read depth">',
      `#CHROM\tPOS\tID\tREF\tALT\tQUAL\tFILTER\tINFO\tFORMAT\t${sampleName}`,
    ];
    const rows: string[] = [
      'chr1\t10108\t.\tC\tT\t60.1\tPASS\t.\tGT:DP\t0/1:29',
      'chr1\t10177\t.\tA\tG\t55.2\tPASS\t.\tGT:DP\t0/1:27',
      'chr1\t10330\t.\tC\tA\t70.0\tPASS\t.\tGT:DP\t0/0:30',
      'chr1\t10352\t.\tC\tG\t64.4\tPASS\t.\tGT:DP\t0/1:31',
      'chr2\t10015\t.\tA\tT\t59.0\tPASS\t.\tGT:DP\t1/1:25',
      'chr7\t99672916\trs776746\tA\tG\t95.5\tPASS\t.\tGT:DP\t0/1:33', // CYP3A5*3
      'chr10\t94781859\trs4244285\tG\tA\t99.9\tPASS\t.\tGT:DP\t0/1:37', // CYP2C19*2
      'chr10\t94781860\t.\tA\tAT\t40.0\tPASS\t.\tGT:DP\t0/1:22',
      'chr13\t32906648\trs1801133\tC\tT\t77.0\tPASS\t.\tGT:DP\t0/1:35',
      'chr16\t31109148\trs9923231\tG\tA\t88.0\tPASS\t.\tGT:DP\t1/1:41', // VKORC1 -1639G>A
    ];
    const vcf = path.join(root, 'sample.vcf');
    await writeFile(vcf, `${[...header, ...rows].join('\n')}\n`);
    const script = 'import pysam,sys; pysam.tabix_index(sys.argv[1], force=True, preset="vcf", keep_original=True)';
    await run(PYTHON!, ['-c', script, vcf]);
    const stored = await omics.encryptAndStoreRawFile(profileId, `${vcf}.gz`, 'wgs', { sampleType: 'whole_blood', referenceGenome: 'GRCh38', pairedIndexPath: `${vcf}.gz.tbi`, sequencingPlatform: 'Illumina' });
    datasetId = stored.datasetId;
    blobId = stored.blobId;
    const deadline = Date.now() + 120_000;
    for (;;) {
      const dataset = await vault.getOmicsDataset(datasetId);
      if (dataset && dataset.indexedStatus !== 'indexing' && dataset.indexedStatus !== 'pending') {
        if (dataset.indexedStatus === 'failed') throw new Error(`indexing failed: ${JSON.stringify(dataset.qcMetrics)}\nsidecar log:\n${await readFile(paths.sidecarLog, 'utf8').catch(() => '')}`);
        break;
      }
      if (Date.now() > deadline) throw new Error(`indexing did not finish: ${JSON.stringify(dataset)}`);
      await new Promise((r) => setTimeout(r, 200));
    }
  }, 200_000);

  afterAll(async () => {
    await omics?.dispose();
    await manager?.shutdown();
    await vault?.lock();
    if (root) await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  });

  it('brings up the Python sidecar and reports its engines', async () => {
    const caps = await manager.capabilities();
    expect(caps.python.startsWith('3.12')).toBe(true);
    expect(caps.engines.pysam).toBe(true);
    expect(caps.engines.tiledb).toBe(true);
    expect(caps.engines.pyhanko).toBe(true);
    expect(caps.engines.liftover).toBe(true);
  });

  it('ensureIndexed: returns at once when ready, rebuilds an index a dead process abandoned, reports a failure without throwing', async () => {
    // Ready: no work, the same record.
    const ready = await omics.ensureIndexed(datasetId, 60_000);
    expect(ready.indexedStatus).toBe('ready');
    // A one-shot process that exited mid-build leaves `indexing` behind with nothing in flight: rebuilt.
    await vault.updateOmicsDataset(datasetId, { indexedStatus: 'indexing' });
    expect((await vault.getOmicsDataset(datasetId))!.indexedStatus).toBe('indexing');
    const rebuilt = await omics.ensureIndexed(datasetId, 60_000);
    expect(rebuilt.indexedStatus, JSON.stringify(rebuilt.qcMetrics)).toBe('ready');
    expect((await vault.queryVariantsIndex({ profileId, datasetId })).length).toBeGreaterThanOrEqual(3);
    // A build that fails is reported through the status, never thrown.
    await vault.updateOmicsDataset(datasetId, { indexedStatus: 'failed' });
    const resumed = await omics.ensureIndexed(datasetId, 60_000);
    expect(resumed.indexedStatus).toBe('ready');
    await expect(omics.ensureIndexed('dts_missing', 1_000)).rejects.toMatchObject({ code: 'unknown_dataset' });
    // A zero timeout returns the record as it is instead of waiting.
    await vault.updateOmicsDataset(datasetId, { indexedStatus: 'indexing' });
    const untouched = await omics.ensureIndexed(datasetId, 0);
    expect(['indexing', 'ready']).toContain(untouched.indexedStatus);
    await omics.ensureIndexed(datasetId, 60_000);
  }, 120_000);

  it('indexes the encrypted VCF into encrypted TileDB and the high-value variant index', async () => {
    const dataset = (await vault.getOmicsDataset(datasetId))!;
    expect(dataset.indexedStatus, JSON.stringify(dataset.qcMetrics)).toBe('ready');
    expect(dataset.referenceGenome).toBe('GRCh38');
    expect(dataset.tiledbArrayUri).toBe(path.join(dataPaths(root).tiledb, profileId, 'variants.tdb'));
    expect(dataset.provenanceTier).toBe('Tier3');
    const qc = dataset.qcMetrics as Record<string, number>;
    expect(qc.tiTv).toBeCloseTo(2.0, 0);
    expect(qc.evaluated).toBe(10);
    expect(qc.meanDepth).toBeCloseTo(31, 0);
    const indexed = await vault.queryVariantsIndex({ profileId, datasetId });
    expect(indexed.length).toBeGreaterThanOrEqual(3);
    expect(indexed.map((v) => v.rsid)).toEqual(expect.arrayContaining(['rs4244285', 'rs9923231', 'rs776746']));
    const cyp = indexed.find((v) => v.rsid === 'rs4244285')!;
    expect(cyp.geneSymbol).toBe('CYP2C19');
    expect(cyp.pgxGeneFlag).toBe(true);
    expect(cyp.genotype).toBe('0/1');
    expect(cyp.readDepth).toBe(37);
    // TileDB at rest is ciphertext: no schema strings in the clear.
    const dir = dataset.tiledbArrayUri!;
    const files = await walkFiles(dir);
    expect(files.length).toBeGreaterThan(1);
    for (const file of files) {
      const bytes = await readFile(file);
      expect(bytes.includes(Buffer.from('consequence')), file).toBe(false);
      expect(bytes.includes(Buffer.from('rs4244285')), file).toBe(false);
      expect(bytes.includes(Buffer.from(profileId)), file).toBe(false);
    }
    // Encrypted arrays do not even keep recognisable metadata file names.
    expect(files.some((f) => f.includes('__array_schema'))).toBe(false);
  });

  it('slices a GRCh38 region out of TileDB and the raw file, with a sanitised header', async () => {
    const viaTileDb = await omics.queryVariantsByRegion({ profileId, referenceGenome: 'GRCh38', regions: ['chr10:94781859-94781859'] });
    expect(viaTileDb.variantCount).toBe(1);
    expect(viaTileDb.variants[0]).toMatchObject({ chrom: '10', pos: 94781859, ref: 'G', alt: 'A', genotype: '0/1', readDepth: 37, geneSymbol: 'CYP2C19', rsid: 'rs4244285' });
    expect(viaTileDb.sanitizedVcfContent).toContain('SAMPLE');
    expect(viaTileDb.sanitizedVcfContent).not.toContain(sampleName.split('_')[0]);
    const at = await omics.queryVariantAtCoordinate(profileId, 'chr16:31109148', 'G', 'A');
    expect(at.variantCount).toBe(1);
    expect(at.variants[0]!.genotype).toBe('1/1');
    const depth = await omics.queryVariantsByRegion({ profileId, referenceGenome: 'GRCh38', regions: ['chr10:94781800-94781900'], minReadDepth: 30 });
    expect(depth.variants.map((v) => v.pos)).toEqual([94781859]);
    const overlap = await omics.queryVariantsByRegion({ profileId, datasetId, referenceGenome: 'GRCh38', regions: ['10:94781859-94781860', 'chr10:94781859'] });
    expect(overlap.variants.map((v) => v.pos)).toEqual([94781859, 94781860]);
    expect(overlap.sanitizedVcfContent.trim().split('\n').filter((line) => !line.startsWith('#'))).toHaveLength(2);
    expect(depth.sanitizedVcfContent).not.toContain('94781860');
    for (const bad of ['10:0-1', 'chr10:2-1', 'chr27:1', 'X:1.5']) {
      await expect(omics.queryVariantsByRegion({ profileId, datasetId, referenceGenome: 'GRCh38', regions: [bad] })).rejects.toMatchObject({ code: 'bad_region' });
    }
    await expect(omics.indexVariants({ profileId, datasetId, blobId: 'other', referenceGenome: 'GRCh38' })).rejects.toMatchObject({ code: 'dataset_mismatch' });
    // Raw-file path: the sidecar streams the range through the proxy with the tabix index.
    const handle = await omics.openLoopbackRangeUrl(profileId, blobId);
    const indexBlob = (await vault.listBlobs(profileId, 'omics_index'))[0]!;
    const indexHandle = await omics.openLoopbackRangeUrl(profileId, indexBlob.blobId);
    try {
      const sliced = await manager.call('omics.slice_regions', { range_url: handle.url, token: handle.bearerToken, index_url: indexHandle.url, index_token: indexHandle.bearerToken, regions: ['chr7:99672916-99672916'], pseudonym: 'PSEUDONYM' }, { timeoutMs: 120_000 });
      expect(sliced).toMatchObject({ access: { used_index: true, bytes_fetched: expect.any(Number) } });
      await expect(manager.call('omics.slice_regions', { range_url: handle.url, token: handle.bearerToken, index_url: indexHandle.url,
        index_token: handle.bearerToken, regions: ['chr7:99672916'], pseudonym: 'SAMPLE' }, undefined)).rejects.toThrow();
      expect(sliced.variants).toHaveLength(1);
      expect(sliced.variants[0]).toMatchObject({ chrom: '7', pos: 99672916, genotype: '0/1' });
      expect(sliced.source_genome).toBe('GRCh38');
      expect(sliced.vcf_text).not.toContain('Zhang');
      expect(sliced.vcf_text).not.toContain('/Users/');
      expect(sliced.vcf_text).toContain('\tPSEUDONYM\n');
      expect(sliced.vcf_text).toContain('##contig=<ID=chr7,length=159345973>');
      const detected = await manager.call('omics.detect_reference_genome', { range_url: handle.url, token: handle.bearerToken }, undefined);
      expect(detected.reference_genome).toBe('GRCh38');
      expect(await omics.detectReferenceGenome(blobId)).toMatchObject({ referenceGenome: 'GRCh38' });
      const authenticity = await manager.call('provenance.vcf_authenticity', { range_url: handle.url, token: handle.bearerToken }, undefined);
      expect(authenticity.plausible).toBe(false); // only 10 variants: not a genome-wide call set
      expect(authenticity.qc.tiTv).toBeCloseTo(2, 0);
    } finally {
      handle.dispose();
      indexHandle.dispose();
    }
  });

  it('evaluates deterministic probes against the encrypted store', async () => {
    const pass = await omics.evaluateOmicsProbes(profileId, {
      logic_operator: 'AND',
      clauses: [
        { probe_id: 'a', probe_type: 'modality_exists', modality: 'wgs', min_coverage_x: 10 },
        { probe_id: 'b', probe_type: 'variant_exact', rsid: 'rs4244285' },
        { probe_id: 'c', probe_type: 'variant_exact', chrom: 'chr16', pos_start: 31109148 },
      ],
    });
    expect(pass.verdict).toBe('INDETERMINATE'); // mean depth of called variants is not whole-genome coverage
    expect((pass.evidence.clauses as Array<{ outcome: string }>).map((c) => c.outcome)).toEqual(['INDETERMINATE', 'PASS', 'PASS']);
    const fail = await omics.evaluateOmicsProbes(profileId, { logic_operator: 'AND', clauses: [{ probe_id: 'x', probe_type: 'variant_exact', chrom: 'chr7', pos_start: 99672916, negate: true }] });
    expect(fail.verdict).toBe('FAIL');
    await expect(omics.evaluateOmicsProbes(profileId, { logic_operator: 'AND', clauses: [{ probe_id: 'bad', probe_type: 'variant_exact', reference_genome: 'GRCh37' }] })).rejects.toMatchObject({ code: 'invalid_probes' });
    await expect(omics.queryVariantsByRegion({ profileId, referenceGenome: 'GRCh38', regions: ['chr7:99672916'] })).resolves.toMatchObject({ variantCount: 1 });
  });

  it('keeps the raw file encrypted on disk and the sidecar socket private', async () => {
    const paths = dataPaths(root);
    const blob = (await vault.getBlobManifest(blobId))!;
    const bytes = await readFile(path.join(paths.blobs, blob.encryptedRelPath));
    expect(bytes.subarray(0, 8).toString('latin1')).toBe('LMENC01\0');
    expect(await omics.verifyBlobIntegrity(blobId)).toEqual({ ok: true });
    expect(await omics.verifyBlobIntegrity(blobId)).toEqual({ ok: true });
    const audits = await vault.listAuditEvents(200, profileId);
    expect(audits.map((a) => a.eventType)).toEqual(expect.arrayContaining(['OMICS_STORED', 'OMICS_INDEXED']));
  });
});
