/**
 * Auto-Research against the real Python sidecar (research runners) and the real
 * sandbox interpreter (the sidecar venv, so scipy and PyMC are available):
 * script audit, star alleles with CPIC guidance, ClinVar-snapshot annotation
 * under QC, ancestry-normalised PGS, power analysis, lagged association with
 * confounder control, the Bayesian N-of-1 fit — and one full genomic run plus
 * an N-of-1 experiment through the service. Needs the sidecar venv; set
 * LIFEMESH_SIDECAR_PYTHON to run.
 */
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { dataPaths, ensureDataDirs } from '@lifemesh/dsh-health-core/host';
import { SidecarManager } from '@lifemesh/dsh-health-core/sidecar';
import type { BayesianNof1Result } from '@lifemesh/dsh-health-core/contracts';
import { memorySecretStore, VaultService } from '@lifemesh/dsh-health-vault';
import { OmicsService } from '@lifemesh/dsh-health-omics';
import { AutoResearchService } from './service.ts';
import { SCRIPT_PRELUDE } from './pipelines/common.ts';

const PYTHON = process.env.LIFEMESH_SIDECAR_PYTHON;
const PASS = 'correct-horse-battery-staple';
const quiet = { debug() {}, info() {}, warn() {}, error() {} };
const DAY = 86_400_000;

/** GRCh38 marker rows: two PGx genes, one ACMG SF P/LP site (BRCA1), one low-depth P/LP call, PGS and AIM markers. */
const VARIANTS = [
  { chrom: 'chr10', pos: 94781859, ref: 'G', alt: 'A', genotype: '0/1', readDepth: 30, rsid: 'rs4244285', geneSymbol: 'CYP2C19' },
  { chrom: 'chr22', pos: 42524847, ref: 'G', alt: 'A', genotype: '0/1', readDepth: 25, rsid: 'rs3892097', geneSymbol: 'CYP2D6' },
  { chrom: 'chr17', pos: 43124027, ref: 'ACT', alt: 'A', genotype: '0/1', readDepth: 40, rsid: undefined, geneSymbol: 'BRCA1' },
  { chrom: 'chr17', pos: 43057062, ref: 'T', alt: 'TT', genotype: '0/1', readDepth: 4, rsid: undefined, geneSymbol: 'BRCA1' },
  { chrom: 'chr1', pos: 55505647, ref: 'T', alt: 'C', genotype: '0/1', readDepth: 31, rsid: 'rs11591147', geneSymbol: 'PCSK9' },
  { chrom: 'chr19', pos: 11120275, ref: 'A', alt: 'T', genotype: '0/1', readDepth: 28, rsid: 'rs6511720', geneSymbol: 'SORT1' },
  { chrom: 'chr16', pos: 56963232, ref: 'C', alt: 'T', genotype: '0/0', readDepth: 33, rsid: 'rs646776', geneSymbol: 'CEFT' },
  { chrom: 'chr19', pos: 44908622, ref: 'T', alt: 'C', genotype: '0/1', readDepth: 26, rsid: 'rs429358', geneSymbol: 'APOE' },
  { chrom: 'chr19', pos: 44908684, ref: 'T', alt: 'C', genotype: '0/0', readDepth: 27, rsid: 'rs7412', geneSymbol: 'APOE' },
  { chrom: 'chr2', pos: 136608646, ref: 'T', alt: 'C', genotype: '0/0', readDepth: 35, rsid: 'rs1426654', geneSymbol: 'SLC24A5' },
  { chrom: 'chr5', pos: 33951696, ref: 'C', alt: 'G', genotype: '1/1', readDepth: 29, rsid: 'rs16891982', geneSymbol: 'SLC45A2' },
  { chrom: 'chr1', pos: 67530513, ref: 'T', alt: 'C', genotype: '1/1', readDepth: 30, rsid: 'rs3827760', geneSymbol: 'EDAR' },
  { chrom: 'chr1', pos: 8412421, ref: 'C', alt: 'T', genotype: '0/0', readDepth: 32, rsid: 'rs2814778', geneSymbol: 'BCAM' },
  { chrom: 'chr15', pos: 28365618, ref: 'T', alt: 'C', genotype: '0/0', readDepth: 24, rsid: 'rs12913832', geneSymbol: 'OCA2' },
  { chrom: 'chr15', pos: 28380000, ref: 'T', alt: 'C', genotype: '0/0', readDepth: 22, rsid: 'rs17822931', geneSymbol: 'OCA2' },
];

describe.skipIf(!PYTHON)('autoresearch sidecar integration', () => {
  let root: string;
  let paths: ReturnType<typeof dataPaths>;
  let vault: VaultService;
  let manager: SidecarManager;
  let profileId: string;

  beforeAll(async () => {
    root = await mkdtemp(path.join(os.tmpdir(), 'lm-research-sidecar-'));
    paths = dataPaths(root);
    await ensureDataDirs(paths);
    vault = new VaultService({ paths, autoLockMinutes: 0, secretStore: memorySecretStore(), logger: quiet as never });
    const init = await vault.init(PASS);
    await vault.confirmMnemonicChallenge(init.challengePositions.map((pos) => init.mnemonic24Words.split(' ')[pos]!));
    profileId = (await vault.createProfile({ displayName: '张三', relationship: 'self', biologicalSex: 'male', birthYear: 1980, defaultReferenceGenome: 'GRCh38', allowDemandMatching: true, allowAnonymousCount: true })).profileId;
    manager = new SidecarManager({ paths, python: PYTHON!, idleShutdownMs: 0, logger: quiet as never });
  }, 180_000);

  afterAll(async () => {
    await manager?.shutdown();
    await vault?.lock();
    if (root) await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  });

  it('audits scripts statically: the standard data view passes, network and foreign paths are refused', async () => {
    const good = await manager.call('research.audit_script', { language: 'python', code: SCRIPT_PRELUDE + "\nimport numpy as np\nemit({'mean': float(np.mean([1, 2, 3]))})\n" }, { timeoutMs: 60_000 });
    expect(good).toMatchObject({ ok: true, violations: [] });
    expect(good.imports).toEqual(expect.arrayContaining(['json', 'numpy']));
    const net = await manager.call('research.audit_script', { language: 'python', code: "import urllib.request\nprint(urllib.request.urlopen('http://127.0.0.1').read())\n" }, { timeoutMs: 60_000 });
    expect(net.ok).toBe(false);
    expect(net.violations.map((v) => v.rule).join(' ')).toMatch(/urllib|network|socket|import/i);
    const sock = await manager.call('research.audit_script', { language: 'python', code: "import socket\ns = socket.create_connection(('127.0.0.1', 80))\n" }, { timeoutMs: 60_000 });
    expect(sock.ok).toBe(false);
    const foreign = await manager.call('research.audit_script', { language: 'python', code: "data = open(os.path.expanduser('~/.ssh/id_ed25519')).read()\n" }, { timeoutMs: 60_000 });
    expect(foreign.ok).toBe(false);
    const view = await manager.call('research.audit_script', { language: 'python', code: "DATA = json.load(open('input/data.json'))\nemit({'n': len(DATA['variants'])})\n" }, { timeoutMs: 60_000 });
    expect(view.ok).toBe(true);
    await expect(manager.call('research.audit_script', { language: 'r' as never, code: 'x' }, { timeoutMs: 60_000 })).rejects.toThrow(/python/i);
  }, 120_000);

  it('declines incomplete diplotypes and checks the local annotation snapshot under QC', async () => {
    const pharmcat = await manager.call('research.run_pharmcat', { variants: VARIANTS, ref_genome: 'GRCh38', genes: ['CYP2C19', 'CYP2D6'] }, { timeoutMs: 120_000 });
    expect(pharmcat).toMatchObject({ status: 'unavailable', geneCalls: [], phenotypes: [] });
    const homozygote = { chrom: '7', pos: 99672916, ref: 'A', alt: 'G', genotype: '1|1', rsid: 'rs776746', readDepth: 26 };
    const demo = await manager.call('research.run_pharmcat', { variants: [homozygote], ref_genome: 'GRCh38' }, undefined);
    expect(demo.geneCalls[0]).toMatchObject({ diplotype: ['*3/*3'], recommendations: [], cpicLevel: 'none' });
    const missing = await manager.call('research.run_pharmcat', { variants: [{ ...homozygote, genotype: './1' }], ref_genome: 'GRCh38' }, undefined);
    expect(missing.geneCalls).toEqual([]);

    const cravat = await manager.call('research.run_opencravat', { variants: VARIANTS, ref_genome: 'GRCh38' }, { timeoutMs: 120_000 });
    expect(cravat.status).toBe('ok');
    expect(cravat.version).toBeTruthy();
    const byPos = (pos: number) => cravat.annotations.find((a) => a.pos === pos)!;
    expect(byPos(43124027)).toMatchObject({ geneSymbol: 'BRCA1', clinvarClnsig: 'Pathogenic', clinvarReviewStars: 4, isPathogenicOrLikely: true, acmgSfGene: true, qcFiltered: null });
    // DP 4 is below the QC floor: annotated, but filtered and never a hit.
    expect(byPos(43057062)).toMatchObject({ isPathogenicOrLikely: false, qcFiltered: 'low_depth' });
    expect(cravat.acmgSfHits).toEqual(['BRCA1:chr17:43124027:ACT>A']);
    // Snapshot keys resolve with or without the `chr` prefix, and the gene comes from the snapshot when a row lacks one.
    const unprefixed = await manager.call('research.run_opencravat', { variants: [{ chrom: '17', pos: 43057062, ref: 'T', alt: 'TT', genotype: '0/1', readDepth: 40 }], ref_genome: 'GRCh38' }, { timeoutMs: 120_000 });
    expect(unprefixed.annotations[0]).toMatchObject({ geneSymbol: 'BRCA1', clinvarClnsig: 'Pathogenic', isPathogenicOrLikely: true });
    expect(cravat.qcFilteredCount).toBe(1);
    expect(byPos(55505647)).toMatchObject({ geneSymbol: 'PCSK9', isPathogenicOrLikely: false, acmgSfGene: true });
    // A gene filter keeps only that gene's rows.
    const cypOnly = await manager.call('research.run_opencravat', { variants: VARIANTS, ref_genome: 'GRCh38', genes: ['CYP2C19'] }, { timeoutMs: 120_000 });
    expect(cypOnly.annotations.map((a) => a.geneSymbol)).toEqual(['CYP2C19']);
  }, 180_000);

  it('demonstrates complete polygenic panels only with explicit reference and parses VCF input', async () => {
    const partial = await manager.call('research.run_pgs', { variants: VARIANTS.slice(0, 5), ref_genome: 'GRCh38', pgs_ids: ['DEMO-LDL-C'] }, undefined);
    expect(partial).toMatchObject({ status: 'unavailable', scores: [] });
    const pgs = await manager.call('research.run_pgs', { variants: VARIANTS, ref_genome: 'GRCh38', pgs_ids: ['DEMO-LDL-C'], ancestry_self_report: 'EUR' }, { timeoutMs: 120_000 });
    expect(pgs.status).toBe('ok');
    expect(pgs.ancestry.method).toBe('self-reported');
    expect(['EUR', 'EAS', 'SAS', 'AFR', 'AMR']).toContain(pgs.ancestry.nearestPopulation);
    const score = pgs.scores.find((s) => s.pgsId === 'DEMO-LDL-C')!;
    expect(score.weightSource).toMatch(/demo/i);
    expect(score.matchedVariants).toBe(5);
    expect(Object.keys(score.zByPopulation ?? {})).toEqual(expect.arrayContaining(['EUR', 'EAS', 'AFR']));
    // The same raw score is judged against each population's own distribution: Z differs by ancestry.
    const zs = Object.values(score.zByPopulation ?? {});
    expect(Math.max(...zs) - Math.min(...zs)).toBeGreaterThan(0.1);
    expect(score.ancestryNormalizedZ).toBeCloseTo(score.zByPopulation![pgs.ancestry.nearestPopulation as keyof typeof score.zByPopulation] as number, 6);
    expect(score.percentile).toBeGreaterThanOrEqual(0);
    expect(score.percentile).toBeLessThanOrEqual(100);
    const selfReported = await manager.call('research.run_pgs', { variants: VARIANTS, ref_genome: 'GRCh38', pgs_ids: ['DEMO-LDL-C'], ancestry_self_report: 'EAS' }, { timeoutMs: 120_000 });
    expect(selfReported.ancestry).toMatchObject({ nearestPopulation: 'EAS', method: 'self-reported' });
    // VCF text is accepted instead of variant rows (piped from an encrypted store in production).
    const vcfText = ['#CHROM\tPOS\tID\tREF\tALT\tQUAL\tFILTER\tINFO\tFORMAT\tSAMPLE', 'chr10\t94781859\trs4244285\tG\tA\t.\tPASS\t.\tGT:DP\t0/1:30', 'chr22\t42524847\trs3892097\tG\tA\t.\tPASS\t.\tGT:DP\t0/1:25'].join('\n');
    const fromVcf = await manager.call('research.run_pharmcat', { vcf_text: vcfText, ref_genome: 'GRCh38', genes: ['CYP2C19', 'CYP2D6'] }, { timeoutMs: 120_000 });
    expect(fromVcf).toMatchObject({ status: 'unavailable', geneCalls: [], phenotypes: [] });
  }, 180_000);

  it('plans N-of-1 power, tests lagged associations with confounder control, and fits the Bayesian model', async () => {
    const power = await manager.call('research.power_analysis', { baseline_mean: 1.3, baseline_sd: 0.12, mcid: 0.1, design: 'ABAB' }, { timeoutMs: 60_000 });
    expect(power.perPhaseDays).toBeGreaterThanOrEqual(7);
    expect(power.plan.map((p) => p.phase)).toEqual(['A', 'B', 'A', 'B']);
    expect(power.washoutDays).toBe(0);
    expect(power.totalDays).toBe(power.plan.at(-1)!.endOffsetDay + 1);

    // 90 days: activity drives HDL four days later; weight drifts and drives both — a confounder to partial out.
    const activity: Array<{ t: string; v: number }> = [];
    const hdl: Array<{ t: string; v: number }> = [];
    const weight: Array<{ t: string; v: number }> = [];
    let act = 200;
    for (let d = 0; d < 90; d++) {
      act = Math.max(80, act + Math.sin(d / 5) * 40 + ((d * 7919) % 23) - 11);
      const w = 74 + d * 0.02 + Math.sin(d / 11);
      const t = new Date(Date.parse('2026-03-01T07:00:00Z') + d * DAY).toISOString();
      activity.push({ t, v: act + (w - 74) * 25 });
      hdl.push({ t, v: 1.2 + 0.0022 * act + (w - 74) * 0.05 + (((d * 31) % 17) - 8) * 0.006 });
      weight.push({ t, v: w });
    }
    // The confounder travels with the request as its own series and is interpolated at the paired dates.
    const series = [{ name: 'activity', domain: 'wearable' as const, points: activity }, { name: 'hdl', domain: 'clinical' as const, points: hdl }, { name: 'weight', domain: 'clinical' as const, points: weight }];
    const association = await manager.call('research.cross_modal_association', { series, lag_days_max: 28, min_n: 20, fdr_alpha: 0.05, confounders: ['weight'], match_tolerance_days: 3 }, { timeoutMs: 120_000 });
    expect(association.fdrMethod).toMatch(/bh|benjamini/i);
    expect(association.m).toBe(association.tests.length);
    // Every pair is scanned over the same 7-day lag grid and every test records the confounder it partialled out.
    expect(association.tests.every((t) => t.confoundersControlled.includes('weight'))).toBe(true);
    const pairs = [...association.tests];
    const lagsOf = (a: string, b: string) => pairs.filter((t) => t.seriesA === a && t.seriesB === b).map((t) => t.lagDays);
    expect(lagsOf('activity', 'hdl')).toEqual([0, 7, 14, 21, 28]);
    expect(lagsOf('activity', 'weight')).toEqual([]);
    expect(lagsOf('hdl', 'weight')).toEqual([]);
    // Same-day activity → HDL is the true link: strong, precise, robust to outlier removal, and it survives partialling out weight.
    const link = pairs.filter((t) => t.seriesA === 'activity' && t.seriesB === 'hdl');
    expect(link.every((t) => t.n === 90 - t.lagDays && t.robustToOutlier)).toBe(true);
    expect(link[0]).toMatchObject({ lagDays: 0, n: 90, significant: true, confoundersControlled: ['weight'] });
    expect(link[0]!.coefficient).toBeGreaterThan(0.9);
    expect(link[0]!.ci95[1]).toBeLessThan(1);
    expect(link[0]!.ci95[0]).toBeGreaterThan(0.8);
    // The lag search is not a fishing licence: a lag with no real relation comes back non-significant after correction …
    expect(link.find((t) => t.lagDays === 7)!.significant).toBe(false);
    // … and slowly drifting series are autocorrelated, which the diagnostics must flag (the critic's G3 reads this).
    expect(association.autocorrelation.find((a) => a.series === 'activity')).toMatchObject({ autocorrelated: true });
    expect(association.trends.find((t) => t.series === 'weight')).toBeUndefined();
    // BH-FDR: adjusted p-values are monotone in p and never below it.
    const sorted = [...association.tests].sort((a, b) => a.pValue - b.pValue);
    for (let i = 1; i < sorted.length; i++) {
      expect(sorted[i]!.pAdjusted).toBeGreaterThanOrEqual(sorted[i - 1]!.pAdjusted - 1e-12);
      expect(sorted[i]!.pAdjusted).toBeGreaterThanOrEqual(sorted[i]!.pValue - 1e-12);
    }
    expect(sorted[0]!.pAdjusted).toBeLessThan(0.05);
    expect(association.rejectedCount).toBeGreaterThan(0);
    // Two independent white-noise series must not be called significant anywhere on the lag grid (no false positive from the lag search).
    // xorshift32: every intermediate stays within 32 bits, so the sequence is reproducible across runs.
    const lcg = (seed: number) => () => {
      seed ^= seed << 13;
      seed ^= seed >>> 17;
      seed ^= seed << 5;
      return (seed >>> 0) / 4294967296 - 0.5;
    };
    const white = (seed: number) => { const next = lcg(seed); return Array.from({ length: 60 }, (_, d) => ({ t: new Date(Date.parse('2026-03-01T07:00:00Z') + d * DAY).toISOString(), v: next() * 0.4 + 5 })); };
    const nullResult = await manager.call('research.cross_modal_association', { series: [{ name: 'a', domain: 'clinical', points: white(7) }, { name: 'b', domain: 'clinical', points: white(91) }], lag_days_max: 21, min_n: 20 }, { timeoutMs: 120_000 });
    expect(nullResult.tests.length).toBe(4);
    expect(nullResult.tests.every((t) => !t.significant)).toBe(true);
    expect(Math.max(...nullResult.tests.map((t) => Math.abs(t.coefficient)))).toBeLessThan(0.4);
    await expect(manager.call('research.cross_modal_association', { series: [series[0]!] }, { timeoutMs: 60_000 })).rejects.toThrow(/two series/);
    // A constant series has no correlation: reported as degenerate, never as NaN on the wire.
    const flat = white(3).map((p) => ({ ...p, v: 5 }));
    const degenerate = await manager.call('research.cross_modal_association', { series: [{ name: 'flat', domain: 'clinical', points: flat }, { name: 'b', domain: 'clinical', points: white(91) }], lag_days_max: 7, min_n: 20 }, { timeoutMs: 120_000 });
    expect(degenerate.tests).toEqual([]);
    expect(degenerate.excluded).toHaveLength(2);

    // ABAB with a +0.3 mmol/L effect in the B phases, AR(1) noise.
    const records: Array<{ t: string; y: number; treat: number }> = [];
    let epsilon = 0;
    const day = (offset: number) => new Date(Date.parse('2026-01-01T07:00:00Z') + offset * DAY).toISOString();
    const windows = [1, 3].map((phase) => ({ start: day(phase * 30).slice(0, 10), end: day(phase * 30 + 29).slice(0, 10) }));
    for (let phase = 0; phase < 4; phase++) {
      const startDay = phase * 30;
      for (let d = 0; d < 30; d++) {
        epsilon = 0.5 * epsilon + (Math.sin(startDay + d * 1.7) + Math.cos((startDay + d) * 0.9)) * 0.02;
        records.push({ t: new Date(Date.parse('2026-01-01T07:00:00Z') + (startDay + d) * DAY).toISOString(), y: 1.3 + (phase % 2 === 1 ? 0.3 : 0) + epsilon, treat: phase % 2 === 1 ? 1 : 0 });
      }
    }
    const fit = await manager.call('research.fit_bayesian_nof1', { timeseries_records: records, intervention_windows: windows, mcid_threshold: 0.15, draws: 800, tune: 800 }, { timeoutMs: 300_000 });
    if (fit.status !== 'ok') throw new Error(fit.message);
    expect(fit.nObs).toBe(120);
    expect(fit.convergence).toMatchObject({ converged: true, divergences: 0 });
    expect(['pymc', 'metropolis']).toContain(fit.convergence.backend);
    expect(fit.effect.deltaMean).toBeGreaterThan(0.2);
    expect(fit.effect.deltaMean).toBeLessThan(0.4);
    expect(fit.effect.hdi95[0]).toBeGreaterThan(0.1);
    expect(fit.effect.probPositive).toBeGreaterThan(0.99);
    expect(fit.effect.probExceedsMcid).toBeGreaterThan(0.9);
    expect(fit.posteriorSamples.delta.length).toBeGreaterThan(100);
    expect(fit.plotPngBase64 ?? '').toMatch(/^iVBOR/);
    const tooShort = await manager.call('research.fit_bayesian_nof1', { timeseries_records: records.slice(0, 10), intervention_windows: windows }, { timeoutMs: 60_000 });
    expect(tooShort.status).toBe('error');
    expect(tooShort.message).toMatch(/14/);
  }, 600_000);

  it('blocks personal demo panels and runs both directions of an N-of-1 experiment through the real service', async () => {
    const omics = new OmicsService(vault, manager, paths);
    const patientId = String(vault.patientResource(profileId)?.id);
    const att = (await vault.createAttestation(profileId, { tier: 'Tier2', verificationMethod: 'original_scan_corroborated' })).attestationId;
    const blob = await omics.storeBlobBytes(profileId, new TextEncoder().encode('VCF'), { originalFilename: 'wgs.vcf', mimeType: 'text/plain', category: 'omics_raw' });
    const datasetId = (await vault.insertOmicsDataset({ profileId, omicsModality: 'wgs', sampleType: 'saliva', referenceGenome: 'GRCh38', rawFileFormat: 'vcf', primaryBlobId: blob.blobId, attestationId: att, provenanceTier: 'Tier2' })).datasetId;
    await vault.upsertVariantsIndex(VARIANTS.map((v) => ({ profileId, datasetId, referenceGenome: 'GRCh38', chrom: v.chrom, pos: v.pos, refAllele: v.ref, altAllele: v.alt, genotype: v.genotype, readDepth: v.readDepth, ...(v.rsid ? { rsid: v.rsid } : {}), geneSymbol: v.geneSymbol, consequence: 'missense_variant' })));
    // 120 days of HDL with a +0.3 effect in the two B phases of an ABAB diary.
    for (let d = 0; d < 120; d++) {
      const phase = Math.floor(d / 30);
      const value = 1.3 + (phase % 2 === 1 ? 0.3 : 0) + ((d * 37) % 11 - 5) * 0.01;
      await vault.upsertFhirResource(profileId, { resourceType: 'Observation', id: `obs-${d}`, status: 'final', code: { coding: [{ system: 'http://loinc.org', code: '2085-9', display: 'HDL Cholesterol' }] }, subject: { reference: `Patient/${patientId}` }, effectiveDateTime: new Date(Date.parse('2026-01-01T07:00:00Z') + d * DAY).toISOString(), valueQuantity: { value: Number(value.toFixed(4)), unit: 'mmol/L', system: 'http://unitsofmeasure.org', code: 'mmol/L' } }, att, 'Tier2');
    }
    const service = new AutoResearchService({ vault, omics, paths, sidecar: manager, evidence: { search: async () => [] }, sandboxOptions: { pythonPath: PYTHON!, timeoutMs: 300_000 } });
    const { runId } = await service.startResearchRun(profileId, `---
run_title: "genomic pgx prs"
profile_id: "${profileId}"
pipeline_preset: "genomic_pgx_prs"
budget: {max_wall_minutes: 20, max_iterations: 10, max_llm_tokens: 0}
data_scope:
  clinical_loinc: []
  wearable_metrics: []
  omics_datasets: ["${datasetId}"]
  target_genes: ["BRCA1", "CYP2C19", "CYP2D6"]
  pgs_traits: ["DEMO-LDL-C"]
rigor_constraints:
  min_sample_points_for_stats: 20
  require_literature_grounding: false
---
## 研究目标
1. 筛查致病位点、药物基因组与多基因评分。
`);
    const outcome = await service.wait(runId);
    expect(outcome.status).toBe('failed');
    expect(outcome.accepted).toEqual([]);
    expect(await vault.queryQuantitativeFeatures(profileId, 'pgx_star_allele')).toEqual([]);
    expect(await vault.listRadarSubscriptions(profileId)).toEqual([]);

    const { experimentId, power } = await service.createNof1Experiment(profileId, { title: 'hdl-abab', designType: 'ABAB', mcid: 0.1, intervention: { name: 'exercise', windows: [{ start: '2026-01-31', end: '2026-03-01' }, { start: '2026-04-01', end: '2026-04-30' }], mcid: 0.1 }, primaryEndpoints: [{ loinc: '2085-9' }] });
    expect(power!.perPhaseDays).toBeGreaterThan(5);
    const evaluation = (await service.evaluateNof1Experiment(experimentId)) as unknown as BayesianNof1Result;
    if (evaluation.status !== 'ok') throw new Error(evaluation.message);
    expect(evaluation.convergence).toMatchObject({ converged: true });
    expect(evaluation.effect.probPositive).toBeGreaterThan(0.95);
    expect(evaluation.effect.deltaMean).toBeGreaterThan(0.2);
    expect(evaluation.effect.deltaMean).toBeLessThan(0.4);
    expect(evaluation.plotPngBase64 ?? '').toMatch(/^iVBOR/);
    const record = (await service.listExperimentRecords(profileId))[0]!;
    expect(record.latestBayesianSummary).toMatchObject({ design: 'ABAB', endpoint: 'LOINC 2085-9 HDL 胆固醇' });
    // Complementary exposure windows reverse the sign without changing the probability's definition.
    const negative = await service.startResearchRun(profileId, `---
run_title: "complementary exposure"
profile_id: "self"
pipeline_preset: "n_of_1_experiment"
budget: {max_wall_minutes: 10, max_iterations: 2, max_llm_tokens: 0}
data_scope:
  clinical_loinc: ["2085-9"]
  intervention:
    name: "synthetic"
    mcid: 0.1
    windows:
      - {start: "2026-01-01", end: "2026-01-30"}
      - {start: "2026-03-02", end: "2026-03-31"}
rigor_constraints: {min_sample_points_for_stats: 20, require_literature_grounding: false}
---
## 研究目标
1. 估算对应时段与终点的关联。
`);
    const opposite = await service.wait(negative.runId);
    const effect = opposite.accepted.find((f) => f.kind === 'nof1_effect');
    expect(effect, JSON.stringify(opposite.rejected)).toBeDefined();
    expect(effect!.outputs['deltaMean']).toBeLessThan(-0.2);
    expect(effect!.outputs['probPositive']).toBeLessThan(0.05);
    expect(effect!.outputs['nObs']).toBe(120);
    expect(effect!.summary).toContain('P(δ>0)');
    await service.dispose();
    await omics.dispose();
  }, 600_000);
});
