/**
 * The research service end-to-end on a real vault and the real zero-egress
 * sandbox (system python3 with numpy/scipy): five pipelines, six gates, encrypted
 * archive and refusal of unapproved calls, write-back and subscriptions.
 */
import { mkdtemp, rm, stat } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { dataPaths, ensureDataDirs, researchRunDir } from '@lifemesh/dsh-health-core/host';
import { SidecarManager } from '@lifemesh/dsh-health-core/sidecar';
import { memorySecretStore, VaultService } from '@lifemesh/dsh-health-vault';
import { OmicsService } from '@lifemesh/dsh-health-omics';
import { renderResearchMdTemplate } from './spec.ts';
import { AutoResearchService, ResearchSpecError } from './service.ts';

const PASS = 'correct-horse-battery-staple';
const quiet = { debug() {}, info() {}, warn() {}, error() {} };
const DAY = 86_400_000;
const START = Date.parse('2026-01-05T07:00:00Z');

describe('AutoResearchService on a real vault and sandbox', () => {
  let root: string;
  let paths: ReturnType<typeof dataPaths>;
  let vault: VaultService;
  let omics: OmicsService;
  let service: AutoResearchService;
  let profileId: string;
  let datasetId: string;
  let sidecar: SidecarManager;
  const evidenceCalls: string[] = [];

  beforeAll(async () => {
    root = await mkdtemp(path.join(os.tmpdir(), 'lm-research-'));
    paths = dataPaths(root);
    await ensureDataDirs(paths);
    vault = new VaultService({ paths, autoLockMinutes: 0, secretStore: memorySecretStore(), logger: quiet as never });
    const init = await vault.init(PASS);
    await vault.confirmMnemonicChallenge(init.challengePositions.map((pos) => init.mnemonic24Words.split(' ')[pos]!));
    profileId = (await vault.createProfile({ displayName: '张三', relationship: 'self', biologicalSex: 'male', birthYear: 1980, defaultReferenceGenome: 'GRCh38', allowDemandMatching: true, allowAnonymousCount: true })).profileId;
    sidecar = new SidecarManager({ paths, python: process.env.LIFEMESH_SIDECAR_PYTHON ?? '/unavailable', idleShutdownMs: 0, logger: quiet as never });
    omics = new OmicsService(vault, sidecar, paths);
    // 120 days of HDL driven by activity, glucose independent, weight as a confounder.
    const patientId = String(vault.patientResource(profileId)?.id);
    const subject = { reference: `Patient/${patientId}` };
    const att = (await vault.createAttestation(profileId, { tier: 'Tier2', verificationMethod: 'original_scan_corroborated' })).attestationId;
    const series: Array<{ loinc: string; display: string; unit: string; values: number[] }> = [];
    let activity = 100;
    const activityValues: number[] = [];
    const weightValues: number[] = [];
    const hdl: number[] = [];
    const glucose: number[] = [];
    for (let d = 0; d < 120; d++) {
      activity = Math.max(20, activity + (Math.sin(d / 9) * 15 + ((d * 7919) % 23) - 11));
      const weight = 72 + Math.sin(d / 30) * 1.5;
      activityValues.push(activity);
      weightValues.push(weight);
      hdl.push(1.1 + 0.004 * activity + (((d * 31) % 17) - 8) * 0.004);
      glucose.push(5.2 + (((d * 13) % 19) - 9) * 0.02);
    }
    series.push({ loinc: '2085-9', display: 'HDL Cholesterol', unit: 'mmol/L', values: hdl }, { loinc: '2345-7', display: 'Glucose', unit: 'mmol/L', values: glucose }, { loinc: '29463-7', display: 'Body weight', unit: 'kg', values: weightValues });
    for (const s of series) {
      for (const [d, value] of s.values.entries()) {
        await vault.upsertFhirResource(profileId, { resourceType: 'Observation', id: `obs-${s.loinc}-${d}`, status: 'final', category: [{ coding: [{ system: 'http://terminology.hl7.org/CodeSystem/observation-category', code: 'laboratory' }] }], code: { coding: [{ system: 'http://loinc.org', code: s.loinc, display: s.display }] }, subject, effectiveDateTime: new Date(START + d * DAY).toISOString(), valueQuantity: { value: Number(value.toFixed(3)), unit: s.unit, system: 'http://unitsofmeasure.org', code: s.unit } }, att, 'Tier2');
      }
    }
    await vault.insertWearableSamples(profileId, activityValues.map((value, d) => ({ metricType: 'active_kcal' as const, recordedAt: new Date(START + d * DAY).toISOString(), windowSeconds: 86_400, valueNum: Number(value.toFixed(1)), unit: 'kcal', sourceDevice: 'test-ring' })));
    // Variants: a P/LP LDLR site, a CYP2C19 *2 marker, and a PGS marker.
    const blob = await omics.storeBlobBytes(profileId, new TextEncoder().encode('VCF'), { originalFilename: 'wgs.vcf', mimeType: 'text/plain', category: 'omics_raw' });
    datasetId = (await vault.insertOmicsDataset({ profileId, omicsModality: 'wgs', sampleType: 'saliva', referenceGenome: 'GRCh38', rawFileFormat: 'vcf', primaryBlobId: blob.blobId, attestationId: att, provenanceTier: 'Tier2' })).datasetId;
    await vault.upsertVariantsIndex([
      { profileId, datasetId, referenceGenome: 'GRCh38', chrom: 'chr19', pos: 111, refAllele: 'G', altAllele: 'A', genotype: '0/1', readDepth: 31, rsid: 'rs1', geneSymbol: 'LDLR', consequence: 'missense_variant', clinvarClnsig: 'Pathogenic', clinvarReviewStars: 4 },
      { profileId, datasetId, referenceGenome: 'GRCh38', chrom: 'chr10', pos: 94781859, refAllele: 'G', altAllele: 'A', genotype: '0/1', readDepth: 37, rsid: 'rs4244285', geneSymbol: 'CYP2C19' },
      { profileId, datasetId, referenceGenome: 'GRCh38', chrom: 'chr19', pos: 44908684, refAllele: 'T', altAllele: 'C', genotype: '0/1', readDepth: 30, rsid: 'rs429358', geneSymbol: 'APOE' },
      { profileId, datasetId, referenceGenome: 'GRCh38', chrom: 'chr19', pos: 222, refAllele: 'C', altAllele: 'T', genotype: '1/1', readDepth: 4, rsid: 'rs9', geneSymbol: 'LDLR', consequence: 'missense_variant', clinvarClnsig: 'Benign', clinvarReviewStars: 2 },
    ]);
    service = new AutoResearchService({
      vault,
      omics,
      paths,
      sidecar,
      evidence: { search: async (query) => { evidenceCalls.push(query); return [{ key: '[PMID:300]', title: `Evidence on ${query.slice(0, 30)}`, year: 2025, source: 'pubmed' }]; } },
      fetchImpl: async () => { evidenceCalls.push('remote'); throw new Error('no network'); },
      sandboxOptions: { pythonPath: process.env.LIFEMESH_SIDECAR_PYTHON, timeoutMs: 120_000 },
    });
  }, 180_000);

  afterAll(async () => {
    service?.dispose();
    await omics?.dispose();
    await sidecar?.shutdown();
    await vault?.lock();
    if (root) await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  });

  it('rejects an invalid research.md before touching the vault', async () => {
    await expect(service.startResearchRun(profileId, 'nope')).rejects.toBeInstanceOf(ResearchSpecError);
    const parsed = service.parseResearchMd<{ runTitle: string }>('---\nrun_title: "x"\n---\n1. g');
    expect(parsed.ok).toBe(false);
    expect(await service.listRuns(profileId)).toEqual([]);
  });

  it('previews the real scope and rejects cross-profile instructions without creating any runs', async () => {
    const md = renderResearchMdTemplate('multiomics_cross_modal');
    const before = evidenceCalls.length;
    expect(await service.previewResearch(profileId, md)).toMatchObject({ ok: false });
    const valid = md + 'Compare available days';
    const preview = await service.previewResearch(profileId, valid);
    expect(preview).toMatchObject({ ok: true, profileId, budget: {maxWallMinutes: 30}, goals: ['Compare available days'] });
    if (preview.ok) expect(preview.readings.some(r => r.count > 0)).toBe(true);
    expect(preview).toMatchObject({ unresolved: ['gut_microbiome_2026q2'] });
    await expect(service.startResearchRun(profileId,valid)).rejects.toThrow(/未能确定研究数据集/);
    const conflicting = valid.replace('profile_id: "self"', 'profile_id: "someone-else"');
    await expect(service.previewResearch(profileId, conflicting)).rejects.toThrow(/档案不一致/);
    await expect(service.startResearchRun(profileId, conflicting)).rejects.toThrow(/档案不一致/);
    expect(await service.listRuns(profileId)).toEqual([]);
    expect(evidenceCalls).toHaveLength(before);
  });

  it.skipIf(!process.env.LIFEMESH_SIDECAR_PYTHON)('pipeline 2: cross-modal associations with FDR, confounders and robustness run in the sandbox and archive encrypted', async () => {
    const researchMd = `---
run_title: "活动量与血脂的滞后相关"
profile_id: "self"
pipeline_preset: "multiomics_cross_modal"
budget:
  max_wall_minutes: 10
  max_iterations: 6
  max_llm_tokens: 0
data_scope:
  clinical_loinc: ["2085-9", "2345-7"]
  wearable_metrics: ["active_kcal"]
  omics_datasets: []
  target_genes: []
  confounders: ["29463-7"]
rigor_constraints:
  min_sample_points_for_stats: 20
  multiple_testing_correction: "benjamini_hochberg_fdr"
  fdr_alpha: 0.05
  require_literature_grounding: false
  enable_adversarial_critic: true
---
## 研究目标
1. 排查活动量与 HDL 的滞后相关。
`;
    const { runId } = await service.startResearchRun(profileId, researchMd);
    const status = await service.getResearchRunStatus(runId);
    expect(status.status).toMatch(/running|completed/);
    const outcome = await service.wait(runId);
    expect(outcome.status).toBe('completed');
    expect(outcome.accepted, outcome.reportMarkdown).toHaveLength(1);
    const association = outcome.accepted[0]!;
    expect(association.title).toContain('BH-FDR');
    expect(association.descriptive).toBe(true);
    expect(association.statistics!.tests).toBe(39);
    expect(association.statistics!.adjusted).toHaveLength(39);
    expect(association.confoundersControlled).toEqual(['LOINC 29463-7 体重']);
    expect(association.citations).toEqual([]);
    expect(association.summary).not.toContain('最强关联');
    expect(outcome.reportMarkdown).toContain('未获独立授权，模型审稿未运行');
    // The report names the series in the lab's and the wearable catalogue's own words, not only by code.
    expect(outcome.reportMarkdown).toMatch(/HDL Cholesterol[\s\S]*活动能量/);
    // Vault archive: run record, encrypted notebook, audit trail, plaintext wiped.
    const record = await service.getRun(runId);
    expect(record!.status).toBe('completed');
    expect(record!.acceptedFindingsCount).toBe(outcome.accepted.length);
    expect(record!.reportMarkdown!.startsWith('# 活动量与血脂的滞后相关')).toBe(true);
    expect(record!.artifactBlobId).toBeTruthy();
    const notebook = JSON.parse(await service.getNotebook(runId)) as { cells: unknown[]; metadata: { lifemesh: { log: unknown[] } } };
    expect(notebook.cells.length).toBeGreaterThanOrEqual(3);
    expect(notebook.metadata.lifemesh.log.length).toBeGreaterThan(5);
    await expect(stat(researchRunDir(paths, runId))).rejects.toMatchObject({ code: 'ENOENT' });
    const events = await vault.listAuditEvents(100, profileId);
    expect(events.map((e) => e.eventType)).toEqual(expect.arrayContaining(['RESEARCH_RUN_STARTED', 'RESEARCH_RUN_COMPLETED']));
    expect(service.getLog(runId).map((e) => e.phase)).toEqual(expect.arrayContaining(['data_grounding', 'ideate', 'sandbox_exec', 'stat_audit', 'lit_grounding', 'adversarial_critic', 'synthesize_report']));
    expect(evidenceCalls).toEqual([]);
  }, 300_000);

  it('pipeline 1: demo knowledge cannot become a clinical feature, finding or subscription', async () => {
    const researchMd = `---
run_title: "wgs pgx prs"
profile_id: "${profileId}"
pipeline_preset: "genomic_pgx_prs"
budget: {max_wall_minutes: 10, max_iterations: 10, max_llm_tokens: 0}
data_scope:
  clinical_loinc: []
  wearable_metrics: []
  omics_datasets: ["${datasetId}"]
  target_genes: ["LDLR", "CYP2C19"]
  pgs_traits: ["DEMO-CAD"]
rigor_constraints:
  min_sample_points_for_stats: 20
  require_literature_grounding: false
---
## 研究目标
1. 筛查致病位点与药物基因组。
`;
    const { runId } = await service.startResearchRun(profileId, researchMd);
    const outcome = await service.wait(runId);
    expect(outcome.status).toBe('failed');
    expect(outcome.accepted).toEqual([]);
    expect(outcome.reportMarkdown).toContain('仅有演示面板');
    expect(await vault.queryQuantitativeFeatures(profileId, 'pgx_star_allele')).toEqual([]);
    expect(await vault.listRadarSubscriptions(profileId)).toEqual([]);
  });

  it.skipIf(!process.env.LIFEMESH_SIDECAR_PYTHON)('pipeline 3: N-of-1 power plan, Bayesian evaluation and the experiment record', async () => {
    const researchMd = `---
run_title: "n-of-1 design"
profile_id: "self"
pipeline_preset: "n_of_1_experiment"
budget: {max_wall_minutes: 10, max_iterations: 3, max_llm_tokens: 0}
data_scope:
  clinical_loinc: ["2085-9"]
  wearable_metrics: []
  omics_datasets: []
  target_genes: []
rigor_constraints:
  min_sample_points_for_stats: 20
---
## 研究目标
1. 设计实验。
`;
    const { runId } = await service.startResearchRun(profileId, researchMd);
    const outcome = await service.wait(runId);
    expect(outcome.status).toBe('completed');
    const design = outcome.accepted.find((f) => f.kind === 'nof1_design')!;
    expect(design.summary).toMatch(/每阶段约 \d+ 天/);
    expect(design.outputs['washoutDays']).toBe(0);
    expect(outcome.accepted.some((f) => f.kind === 'nof1_effect')).toBe(false);
    // Create → evaluate through the service.
    const { experimentId, power } = await service.createNof1Experiment(profileId, { title: 'magnesium', designType: 'ABAB', mcid: 0.1, intervention: { name: 'magnesium 300 mg', windows: [{ start: '2026-02-01', end: '2026-02-28' }] }, primaryEndpoints: [{ loinc: '2085-9' }] });
    expect(power!.perPhaseDays).toBeGreaterThanOrEqual(7);
    const evaluation = await service.evaluateNof1Experiment(experimentId);
    expect(evaluation['effect']).toMatchObject({ deltaMean: expect.any(Number), probPositive: expect.any(Number), mcid:0.1 });
    const record = (await service.listExperimentRecords(profileId))[0]!;
    expect(record.status).toBe('active');
    expect(record.latestBayesianSummary).toMatchObject({ plannedDesign:'ABAB', design: 'ABA', endpoint: 'LOINC 2085-9 HDL 胆固醇' });
    await expect(service.evaluateNof1Experiment('exp_missing')).rejects.toThrow(/not found/);
  }, 300_000);

  it('pipeline 4: refusals are not reported as successful comparisons', async () => {
    const researchMd = `---
run_title: "radar"
profile_id: "self"
pipeline_preset: "literature_radar_sweep"
budget: {max_wall_minutes: 10, max_iterations: 5, max_llm_tokens: 0}
data_scope: {clinical_loinc: [], wearable_metrics: [], omics_datasets: [], target_genes: ["LDLR"]}
rigor_constraints:
  min_sample_points_for_stats: 20
  require_literature_grounding: false
---
## 研究目标
1. 雷达。
`;
    const { runId } = await service.startResearchRun(profileId, researchMd);
    const outcome = await service.wait(runId);
    expect(outcome.status).toBe('failed');
    expect(outcome.accepted).toEqual([]);
    await expect(service.triggerLiteratureRadarSweep(profileId)).rejects.toThrow(/未授权/);
    expect(await vault.listRadarSubscriptions(profileId)).toEqual([]);
    expect(evidenceCalls).toEqual([]);
  });

  it.skipIf(!process.env.LIFEMESH_SIDECAR_PYTHON)('pipeline 5: freeform runs the template when no model is configured', async () => {
    const researchMd = `---
run_title: "freeform"
profile_id: "self"
pipeline_preset: "freeform_bioinformatics"
budget: {max_wall_minutes: 10, max_iterations: 2, max_llm_tokens: 0}
data_scope: {clinical_loinc: ["2085-9"], wearable_metrics: [], omics_datasets: [], target_genes: [], analysis_prompt: "Which series drifted last week?"}
rigor_constraints:
  min_sample_points_for_stats: 20
  require_literature_grounding: false
---
## 研究目标
1. 自由分析。
`;
    const { runId } = await service.startResearchRun(profileId, researchMd);
    const outcome = await service.wait(runId);
    expect(outcome.status).toBe('completed');
    const finding = outcome.accepted[0] ?? outcome.rejected[0]!.finding;
    expect(finding.summary).toMatch(/共 1 条序列/);
    expect(finding.numbers.length).toBeGreaterThan(3);
    expect(finding.script).toContain('模板模式');
    expect(outcome.accepted.length + outcome.rejected.length).toBe(1);
    expect(await service.getResearchRunStatus(runId)).toMatchObject({ status: 'completed', iterationsCompleted: 1 });
    await expect(service.abortResearchRun(runId)).rejects.toThrow(/not running/);
  }, 300_000);

  it('refuses multiple endpoints, contradictory MCID and invalid windows before persistence', async () => {
    const clinical = {loinc:'2085-9'};
    const before = await service.listExperimentRecords(profileId);
    await expect(service.createNof1Experiment(profileId,{ primaryEndpoints:[clinical, clinical] })).rejects.toThrow(/一个主要终点/);
    await expect(service.createNof1Experiment(profileId,{ primaryEndpoints:[clinical], mcid:1, intervention:{mcid:2} })).rejects.toThrow(/MCID/);
    await expect(service.createNof1Experiment(profileId,{ primaryEndpoints:[clinical], intervention:{windows:[{start:'2026-02-30',end:'2026-03-01'}]} })).rejects.toThrow(/日期/);
    expect(await service.listExperimentRecords(profileId)).toEqual(before);
  });

  it('does not disclose cached research across an active profile switch', async () => {
    const [run] = await service.listRuns(profileId);
    expect(run).toBeDefined();
    const other = await vault.createProfile({displayName:'Synthetic two',relationship:'self',biologicalSex:'male',birthYear:1992,defaultReferenceGenome:'GRCh38',allowDemandMatching:false,allowAnonymousCount:false});
    vault.setActiveProfileId(other.profileId);
    try {
      await expect(service.getRun(run!.runId)).rejects.toThrow(/档案/);
      await expect(service.wait(run!.runId)).rejects.toThrow(/档案/);
      await expect(service.getNotebook(run!.runId)).rejects.toThrow(/档案/);
      await expect(service.listRuns(profileId)).rejects.toThrow(/档案/);
      expect(service.getLog(run!.runId)).toEqual([]);
    } finally { vault.setActiveProfileId(profileId); }
  });
});
