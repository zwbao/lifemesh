import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { randomBytes } from '@lifemesh/dsh-health-core/crypto';
import { dataPaths, ensureDataDirs } from '@lifemesh/dsh-health-core/host';
import { memorySecretStore } from '@lifemesh/dsh-health-vault';
import { VaultService } from '@lifemesh/dsh-health-vault';
import { detectOmicsFormat, isVariantModality } from './format.ts';
import { LoopbackRangeProxy, parseRangeHeader } from './range-proxy.ts';
import { evaluateProbes, validateProbeSpec, type ProbeSpec } from './probes.ts';
import { LmencReader, encryptFile } from '@lifemesh/dsh-health-core/crypto/lmenc';

const PASS = 'correct-horse-battery-staple';

describe('range header parsing', () => {
  it('parses the forms htslib issues', () => {
    expect(parseRangeHeader('bytes=0-99', 1000)).toEqual({ start: 0, end: 99 });
    expect(parseRangeHeader('bytes=500-', 1000)).toEqual({ start: 500, end: 999 });
    expect(parseRangeHeader('bytes=-100', 1000)).toEqual({ start: 900, end: 999 });
    expect(parseRangeHeader('bytes=900-5000', 1000)).toEqual({ start: 900, end: 999 });
    expect(parseRangeHeader('bytes=1000-', 1000)).toBe('unsatisfiable');
    expect(parseRangeHeader('bytes=5-2', 1000)).toBe('unsatisfiable');
    expect(parseRangeHeader('chunks=1-2', 1000)).toBe('unsatisfiable');
    expect(parseRangeHeader(undefined, 1000)).toBeUndefined();
    expect(parseRangeHeader('bytes=-5', 0)).toBe('unsatisfiable');
  });
});

describe('format detection', () => {
  it('recognises VCF, BGZF VCF, BCF, 23andMe and friends from name and magic bytes', () => {
    const vcf = Buffer.from('##fileformat=VCFv4.2\n#CHROM\tPOS\tID\tREF\tALT\tQUAL\tFILTER\tINFO\n');
    const gzipHead = Buffer.concat([Buffer.from([0x1f, 0x8b, 0x08, 0x04]), Buffer.alloc(10)]);
    expect(detectOmicsFormat('genome.vcf', vcf).format).toBe('vcf');
    expect(detectOmicsFormat('exome.vcf.gz', gzipHead).format).toBe('vcf');
    expect(detectOmicsFormat('exome.vcf.gz', gzipHead).gzip).toBe(true);
    expect(detectOmicsFormat('sample.bcf', Buffer.from('BCF\x02\x02')).format).toBe('bcf');
    expect(detectOmicsFormat('sample.cram', Buffer.from('CRAM')).format).toBe('cram');
    expect(detectOmicsFormat('genome.txt', Buffer.from('# This data file is provided by 23andMe\n')).format).toBe('23andme');
    expect(detectOmicsFormat('data.h5ad', Buffer.from([0x89, 0x48, 0x44, 0x46, 0x0d, 0x0a, 0x1a, 0x0a])).format).toBe('h5ad');
    expect(detectOmicsFormat('tbl.parquet', Buffer.from('PAR1')).format).toBe('parquet');
    expect(detectOmicsFormat('x.fastq.gz', gzipHead).format).toBe('fastq');
    expect(detectOmicsFormat('mystery.bin', Buffer.alloc(64)).format).toBe('unknown');
    expect(isVariantModality('wgs')).toBe(true);
    expect(isVariantModality('proteomics_ms')).toBe(false);
  });
});

describe('loopback range proxy', () => {
  let root = '';
  let proxy: LoopbackRangeProxy;
  const secret = Buffer.alloc(10 * 1024 * 1024 + 123, 0);
  for (let i = 0; i < secret.length; i++) secret[i] = (i * 7 + 3) & 0xff;

  afterEach(async () => {
    await proxy?.stop();
    if (root) await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  });

  async function start() {
    root = await mkdtemp(path.join(os.tmpdir(), 'lm-proxy-'));
    const source = path.join(root, 'plain.bin');
    const container = path.join(root, 'blob.lmenc');
    await writeFile(source, secret);
    const dek = randomBytes(32);
    await encryptFile(source, container, dek);
    const reader = await LmencReader.open(container);
    proxy = new LoopbackRangeProxy();
    const handle = await proxy.issue('blb-1', 'genome.vcf.gz', { reader, fileDek: dek });
    return handle;
  }

  it('serves exact ranges out of the encrypted container and refuses requests without the token', async () => {
    const handle = await start();
    const headers = { authorization: `Bearer ${handle.bearerToken}` };
    // A 1-byte range deep inside chunk 2 proves only that chunk is touched.
    const offset = 4 * 1024 * 1024 + 38;
    const partial = await fetch(handle.url, { headers: { ...headers, range: `bytes=${offset}-${offset + 4095}` } });
    expect(partial.status).toBe(206);
    expect(partial.headers.get('content-range')).toBe(`bytes ${offset}-${offset + 4095}/${secret.length}`);
    expect(Buffer.from(await partial.arrayBuffer()).equals(secret.subarray(offset, offset + 4096))).toBe(true);
    // Open-ended, suffix and whole-file reads.
    const open = await fetch(handle.url, { headers: { ...headers, range: 'bytes=10485760-' } });
    expect(Buffer.from(await open.arrayBuffer()).equals(secret.subarray(10485760))).toBe(true);
    const suffix = await fetch(handle.url, { headers: { ...headers, range: 'bytes=-123' } });
    expect(Buffer.from(await suffix.arrayBuffer()).equals(secret.subarray(-123))).toBe(true);
    const whole = await fetch(handle.url, { headers });
    expect(whole.status).toBe(200);
    expect(whole.headers.get('content-length')).toBe(String(secret.length));
    expect(Buffer.from(await whole.arrayBuffer()).equals(secret)).toBe(true);
    const unsat = await fetch(handle.url, { headers: { ...headers, range: `bytes=${secret.length + 10}-` } });
    expect(unsat.status).toBe(416);
    // Everything that is not the token holder is refused.
    expect((await fetch(handle.url)).status).toBe(401);
    expect((await fetch(handle.url, { headers: { authorization: 'Bearer nope' } })).status).toBe(401);
    const other = await proxy.issue('blb-2', 'other.bin', { reader: await LmencReader.open(path.join(root, 'blob.lmenc')), fileDek: randomBytes(32) });
    expect((await fetch(handle.url, { headers: { authorization: `Bearer ${other.bearerToken}` } })).status).toBe(403);
    other.dispose();
    // HEAD and 405.
    expect((await fetch(handle.url, { method: 'HEAD', headers })).status).toBe(200);
    expect((await fetch(handle.url, { method: 'POST', headers })).status).toBe(405);
    // The listener is loopback-only.
    expect(handle.url.startsWith('http://127.0.0.1:')).toBe(true);
    expect(handle.url.endsWith('/blob/blb-1/genome.vcf.gz')).toBe(true);
    // Disposing the handle revokes the token.
    handle.dispose();
    expect((await fetch(handle.url, { headers })).status).toBe(401);
    expect(proxy.sessionCount).toBe(0);
  });

  it('never yields a byte of plaintext on disk and reports truncated containers', async () => {
    const handle = await start();
    const container = await readFile(path.join(root, 'blob.lmenc'));
    expect(container.includes(secret.subarray(0, 1024))).toBe(false);
    expect(container.subarray(0, 8).toString('latin1')).toBe('LMENC01\0');
    handle.dispose();
    const truncated = path.join(root, 'trunc.lmenc');
    await writeFile(truncated, container.subarray(0, container.length - 17));
    await expect(LmencReader.open(truncated)).rejects.toThrow(/truncated/);
  });
});

describe('deterministic omics probes', () => {
  const datasets = [{ datasetId: 'd1', profileId: 'p', omicsModality: 'wgs', indexedStatus: 'ready', meanCoverageX: 32.5, referenceGenome: 'GRCh38', qcMetrics: { source_genome: 'GRCh38', sample_count: 1, liftover_applied: false } }];
  const variants = [
    { variantUid: 'v1', rsid: 'rs1801133', profileId: 'p', datasetId: 'd1', referenceGenome: 'GRCh38', chrom: 'chr1', pos: 11796321, refAllele: 'C', altAllele: 'T', genotype: '0/1', clinvarClnsig: undefined, updatedAt: '' },
    { variantUid: 'v2', profileId: 'p', datasetId: 'd1', referenceGenome: 'GRCh38', chrom: 'chr13', pos: 32906648, refAllele: 'A', altAllele: 'G', genotype: '0/0', updatedAt: '' },
    { variantUid: 'v3', profileId: 'p', datasetId: 'd1', referenceGenome: 'GRCh38', chrom: 'chr13', pos: 43094464, refAllele: 'A', altAllele: 'G', genotype: '0/1', geneSymbol: 'BRCA1', hgvsP: 'p.Cys61Gly', clinvarClnsig: 'Pathogenic', updatedAt: '' },
  ];
  const features = [
    { featureUid: 'f1', profileId: 'p', datasetId: 'd1', featureDomain: 'pgx_star_allele', featureId: 'CYP2C19', featureLabel: 'CYP2C19', categoricalValue: '*1/*2', computedAt: '' },
    { featureUid: 'f2', profileId: 'p', datasetId: 'd1', featureDomain: 'hla_type', featureId: 'HLA-B', featureLabel: 'HLA-B', categoricalValue: 'HLA-B*57:01', computedAt: '' },
    { featureUid: 'f3', profileId: 'p', datasetId: 'd1', featureDomain: 'epigenetic_clock', featureId: 'grimage', featureLabel: 'GrimAge', numericValue: 48.2, computedAt: '' },
  ];
  const deps = {
    datasets: async () => datasets as never,
    indexedVariants: async (q: { genes?: string[]; rsids?: string[]; regions?: string[] }) => {
      if (q.genes) return variants.filter((v) => q.genes!.includes(v.geneSymbol ?? '')) as never;
      if (q.regions) return variants.filter((v) => q.regions!.some((r) => v.chrom === r.split(':')[0])) as never;
      return variants as never;
    },
    features: async (_p: string, domain?: string, ids?: string[]) => features.filter((f) => (!domain || f.featureDomain === domain) && (!ids?.length || ids.includes(f.featureId))) as never,
    sliceVariants: async () => undefined,
  };

  it('answers every probe type and combines clauses with the manifest operator', async () => {
    const spec: ProbeSpec = {
      logic_operator: 'AND',
      clauses: [
        { probe_id: 'a', probe_type: 'modality_exists', modality: 'wgs', min_coverage_x: 30 },
        { probe_id: 'b', probe_type: 'variant_exact', rsid: 'rs1801133', chrom: 'chr1', pos_start: 11796321 },
        { probe_id: 'c', probe_type: 'gene_pathogenic', gene_symbol: 'BRCA1' },
        { probe_id: 'd', probe_type: 'pgx_phenotype', feature_id: 'CYP2C19', allowed_categories: ['*2'] },
        { probe_id: 'e', probe_type: 'hla_allele', feature_id: 'HLA-B', allowed_categories: ['*57:01'] },
        { probe_id: 'f', probe_type: 'quantitative_feature_range', feature_domain: 'epigenetic_clock', feature_id: 'grimage', min_value: 40, max_value: 60 },
        { probe_id: 'g', probe_type: 'region_coverage', min_coverage_x: 20 },
      ],
    };
    expect(validateProbeSpec(spec)).toEqual([]);
    const result = await evaluateProbes('p', spec, deps);
    expect(result.verdict).toBe('INDETERMINATE');
    expect(result.clauses.map((c) => c.outcome)).toEqual(['PASS', 'PASS', 'PASS', 'PASS', 'PASS', 'INDETERMINATE', 'INDETERMINATE']);
    const failing = await evaluateProbes('p', { logic_operator: 'AND', clauses: [spec.clauses[1]!, { probe_id: 'x', probe_type: 'variant_exact', chrom: 'chr13', pos_start: 32906648 }] }, deps);
    expect(failing.verdict).toBe('FAIL');
    const unknown = await evaluateProbes('p', { logic_operator: 'AND', clauses: [spec.clauses[1]!, { probe_id: 'y', probe_type: 'gene_pathogenic', gene_symbol: 'LDLR' }] }, deps);
    expect(unknown.verdict).toBe('INDETERMINATE');
    const or = await evaluateProbes('p', { logic_operator: 'OR', clauses: [{ probe_id: 'z', probe_type: 'gene_pathogenic', gene_symbol: 'LDLR' }, spec.clauses[2]!] }, deps);
    expect(or.verdict).toBe('PASS');
    const negated = await evaluateProbes('p', { logic_operator: 'AND', clauses: [{ probe_id: 'n', probe_type: 'variant_exact', chrom: 'chr13', pos_start: 32906648, negate: true }] }, deps);
    expect(negated.verdict).toBe('PASS');
  });

  it('never converts incomplete, ambiguous or unrelated rows into a positive or negated match', async () => {
    const probe = { probe_id: 'p', probe_type: 'variant_exact' as const, rsid: 'rs1801133', chrom: 'chr1', pos_start: 11796321 };
    const run = async (clause: ProbeSpec['clauses'][number], custom = {}) =>
      (await evaluateProbes('p', { logic_operator: 'AND', clauses: [clause] }, { ...deps, ...custom })).verdict;
    for (const edit of [{ rsid: 'rs99' }, { pos_start: 11796322 }, { min_coverage_x: 1 }]) {
      expect(await run({ ...probe, ...edit })).toBe('INDETERMINATE');
    }
    for (const edit of [{ genotype: '0/.' }, { genotype: '.|1' }, { genotype: '0/' }, { genotype: '1/2' },
      { profileId: 'another' }, { referenceGenome: 'GRCh37' }, { datasetId: 'stale' }]) {
      expect(await run({ ...probe, negate: true }, { indexedVariants: async () => [{ ...variants[0], ...edit }] })).toBe('INDETERMINATE');
    }
    expect(await run(probe, { indexedVariants: async () => [variants[0], { ...variants[0], genotype: '0/0' }] })).toBe('INDETERMINATE');
    expect(await run(probe, { indexedVariants: async () => Array(51).fill(variants[0]) })).toBe('INDETERMINATE');
    expect(await run(probe, { datasets: async () => [{ ...datasets[0], qcMetrics: {} }] })).toBe('INDETERMINATE');
    for (const clinvarClnsig of ['Risk_factor', 'drug_response', 'conflicting_interpretations_of_pathogenicity', 'Benign']) {
      expect(await run({ probe_id: 'g', probe_type: 'gene_pathogenic', gene_symbol: 'BRCA1', hgvs_p_list: ['p.Cys61Gly'], negate: true },
        { indexedVariants: async () => [{ ...variants[2], clinvarClnsig }] })).toBe('INDETERMINATE');
    }
    const pgx = { probe_id: 'p', probe_type: 'pgx_phenotype' as const, feature_id: 'CYP2C19', allowed_categories: ['*2'] };
    expect(await run(pgx, { features: async () => [{ ...features[0], categoricalValue: '*1/*20' }] })).toBe('FAIL');
    expect(await run(pgx, { features: async () => [{ ...features[0], metadata: { source: 'autoresearch' } }] })).toBe('INDETERMINATE');
    expect((await evaluateProbes('p', { logic_operator: 'AND', clauses: [] }, deps)).verdict).toBe('INDETERMINATE');
  });

  it('rejects malformed or non-GRCh38 probe specs', () => {
    expect(validateProbeSpec({ logic_operator: 'XOR', clauses: [] })).not.toEqual([]);
    expect(validateProbeSpec({ logic_operator: 'AND', clauses: [{ probe_id: 'a', probe_type: 'variant_exact', reference_genome: 'GRCh37' }] })).toEqual(['clauses[0]: probes must use GRCh38 coordinates']);
    expect(validateProbeSpec(null)).toHaveLength(1);
  });
});

describe('blob storage in the vault', () => {
  it('encrypts a file into blobs/ without plaintext on disk and reads it back', async () => {
    const { OmicsService } = await import('./omics.ts');
    const root = await mkdtemp(path.join(os.tmpdir(), 'lm-omics-'));
    const paths = dataPaths(root);
    await ensureDataDirs(paths);
    const vault = new VaultService({ paths, autoLockMinutes: 0, secretStore: memorySecretStore(), logger: { debug() {}, info() {}, warn() {}, error() {} } as never });
    const init = await vault.init(PASS);
    await vault.confirmMnemonicChallenge(init.challengePositions.map((pos) => init.mnemonic24Words.split(' ')[pos]!));
    const profile = await vault.createProfile({ displayName: '本人', relationship: 'self', biologicalSex: 'male', birthYear: 1980, defaultReferenceGenome: 'GRCh38', allowDemandMatching: true, allowAnonymousCount: true });
    const sidecar = { call: async () => {
      throw new Error('sidecar not available in this test');
    } } as never;
    const omics = new OmicsService(vault, sidecar, paths);
    try {
      const source = path.join(root, 'report.vcf');
      const text = '##fileformat=VCFv4.2\n#CHROM\tPOS\tID\tREF\tALT\tQUAL\tFILTER\tINFO\tFORMAT\tS\nchr1\t100\t.\tA\tG\t50\tPASS\t.\tGT\t0/1\n';
      await writeFile(source, text);
      const stored = await omics.storeEncryptedBlob({ profileId: profile.profileId, filePath: source, mimeType: 'text/plain', category: 'omics_raw' });
      expect(stored.backupTier).toBe('nas_only');
      const encrypted = await readFile(path.join(paths.blobs, stored.encryptedRelPath));
      expect(encrypted.includes(Buffer.from('fileformat'))).toBe(false);
      expect(encrypted.subarray(0, 8).toString('latin1')).toBe('LMENC01\0');
      const chunks: Uint8Array[] = [];
      for await (const piece of omics.readBlobStream(stored.blobId)) chunks.push(piece);
      expect(Buffer.concat(chunks).toString('utf8')).toBe(text);
      expect(Buffer.from(await omics.readBlobBytes(stored.blobId)).toString('utf8')).toBe(text);
      expect(await omics.verifyBlobIntegrity(stored.blobId)).toEqual({ ok: true });
      // Same content → same manifest entry (dedup), no second blob.
      expect((await omics.storeEncryptedBlob({ profileId: profile.profileId, filePath: source, mimeType: 'text/plain', category: 'omics_raw' })).blobId).toBe(stored.blobId);
      const inMemory = await omics.storeBlobBytes(profile.profileId, Buffer.from('tiny'), { originalFilename: 'tiny.txt', mimeType: 'text/plain', category: 'omics_index' });
      expect(Buffer.from(await omics.readBlobBytes(inMemory.blobId)).toString()).toBe('tiny');
      expect(await omics.verifyBlobIntegrity(inMemory.blobId)).toEqual({ ok: true });
      await expect(omics.openLoopbackRangeUrl('other-profile', stored.blobId)).rejects.toMatchObject({ code: 'profile_mismatch' });
      const handle = await omics.openLoopbackRangeUrl(profile.profileId, stored.blobId);
      const headers = { authorization: 'Bearer ' + handle.bearerToken };
      expect((await fetch(handle.url, { method: 'HEAD', headers })).status).toBe(200);
      await vault.lock();
      expect((await fetch(handle.url, { headers })).status).toBe(401);
      expect(omics.proxy.sessionCount).toBe(0);
      handle.dispose();
    } finally {
      await omics.dispose();
      await vault.lock();
      await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    }
  });

  it('sanitises VCF headers before a slice leaves the vault', async () => {
    const { sanitizeVcf } = await import('./omics.ts');
    const vcf = [
      '##fileformat=VCFv4.2',
      '##fileDate=20260101',
      '##source=GATK',
      '##GATKCommandLine=<ID=HaplotypeCallerCommandLine,CL="HaplotypeCaller --input /Users/someone/private.vcf">',
      '##reference=file:///Users/someone/hg38.fa',
      '##contig=<ID=chr1,length=248956422>',
      '##pedigree=<ID=John_Doe>',
      '#CHROM\tPOS\tID\tREF\tALT\tQUAL\tFILTER\tINFO\tFORMAT\tJohn_Doe\tJane_Doe',
      'chr1\t100\t.\tA\tG\t50\tPASS\t.\tGT\t0/1\t0/0',
    ].join('\n');
    expect(() => sanitizeVcf(vcf)).toThrow(/single-sample/);
    const single = vcf.replace('\tJane_Doe', '').replace('\t0/0', '').replace('PASS\t.', 'PASS\tNAME=John_Doe').replace('##fileDate', '##private=Jane_Doe\n##fileDate');
    const out = sanitizeVcf(single, 'SAMPLE');
    expect(out).not.toMatch(/John|Jane|someone|fileDate|GATKCommandLine|pedigree|source=/);
    expect(out).toContain('##contig=<ID=chr1,length=248956422>');
    expect(out).toContain('#CHROM\tPOS\tID\tREF\tALT\tQUAL\tFILTER\tINFO\tFORMAT\tSAMPLE');
    expect(out).toContain('chr1\t100\t.\tA\tG\t50\tPASS\t.\tGT\t0/1');
  });
});
