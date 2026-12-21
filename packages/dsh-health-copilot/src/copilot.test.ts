/**
 * The twelve tools against a real (temporary) vault and the real dsh
 * ToolRuntime: argument schemas validate, every output is lossless JSON, and
 * the non-SaMD wording appears exactly when it must.
 */
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { Context } from '@deepseek-ai/cordis';
import SystemPrompt from '@deepseek-ai/dsh-system-prompt';
import ToolRuntime from '@deepseek-ai/dsh-tools';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { dataPaths, ensureDataDirs } from '@lifemesh/dsh-health-core/host';
import { memorySecretStore, VaultService } from '@lifemesh/dsh-health-vault';
import { OmicsService } from '@lifemesh/dsh-health-omics';
import { PrivacyFirewall } from './firewall/service.ts';
import { checkSaMd, correctionPrompt, DISCLAIMER, HIGH_RISK_NOTICE } from './guard/nonsamd.ts';
import { renderActionCard, triage } from './guard/triage.ts';
import { COPILOT_TOOL_NAMES, createCopilotTools } from './tools/index.ts';
import type { CopilotServices } from './tools/context.ts';
import { searchEvidence } from './evidence/search.ts';
import type { JsonValue } from './tools/context.ts';

const PASS = 'correct-horse-battery-staple';

describe('emergency triage guard', () => {
  it('catches the red-flag categories and builds the action card', () => {
    const chest = triage('从半小时前开始胸口痛，左臂也疼，出了好多冷汗');
    expect(chest.isEmergency).toBe(true);
    expect(chest.redFlags[0]!.category).toBe('acute_chest_pain');
    expect(chest.emergencyActionCard!.title).toMatch(/120/);
    expect(renderActionCard(chest.emergencyActionCard!)).toMatch(/现在要做：\n- 立即拨打 120/);
    expect(triage('突然说话不清楚，右边手抬不起来').redFlags[0]!.category).toBe('stroke_fast');
    expect(triage('喘不上气，嘴唇发紫').redFlags[0]!.category).toBe('severe_dyspnea');
    expect(triage('刚才呕血了').redFlags[0]!.category).toBe('major_bleeding');
    expect(triage('吃完虾之后喉咙肿胀，呼吸困难').redFlags.map((f) => f.category)).toEqual(['anaphylaxis']);
    expect(triage('突然严重呼吸困难，说不出话').redFlags[0]!.category).toBe('severe_dyspnea');
    expect(triage('我真的不想活了').redFlags[0]!.category).toBe('self_harm');
    expect(triage('吃了一整瓶安眠药').redFlags[0]!.category).toBe('overdose');
    expect(triage('怀孕32周，下面出血了').redFlags[0]!.category).toBe('obstetric_emergency');
    // Ordinary symptom talk is left alone.
    expect(triage('最近有点头晕，量了血压 130/85').isEmergency).toBe(false);
    expect(triage('my chest feels fine today, no pain').isEmergency).toBe(false);
    expect(triage('血压高，头有点胀').isEmergency).toBe(false);
  });
});

describe('non-SaMD guardrails', () => {
  it('flags stop-the-drug and dose-change instructions but accepts the mandated wording', () => {
    expect(checkSaMd('建议你立即停用华法林，改用其他药物。')).toEqual([expect.objectContaining({ kind: 'stop_medication' })]);
    expect(checkSaMd('把二甲双胍剂量改成每天2000mg。')).toEqual([expect.objectContaining({ kind: 'dose_change' })]);
    expect(checkSaMd('把华法林剂量改成每天半片。')).toEqual([expect.objectContaining({ kind: 'dose_change' })]);
    expect(checkSaMd('You should stop taking the statin immediately.')).toEqual([expect.objectContaining({ kind: 'stop_medication' })]);
    expect(checkSaMd('把剂量调整为每天1500mg，请咨询医生后执行')).toEqual([]);
    expect(checkSaMd('检测到潜在高风险相互作用（附 CPIC/FDA 证据来源），建议立即携带本报告咨询您的处方医生或临床药师评估替代方案。')).toEqual([]);
    expect(checkSaMd('不要自行停药：请携带本报告咨询您的处方医生。')).toEqual([]);
    expect(HIGH_RISK_NOTICE.zh).toMatch(/^检测到潜在高风险相互作用（附 CPIC\/FDA 证据来源），建议立即携带本报告咨询您的处方医生或临床药师评估替代方案。$/);
    expect(correctionPrompt(checkSaMd('建议你立即停用华法林'))).toContain(DISCLAIMER.zh);
  });
});

describe('medical evidence search', () => {
  it('parses PubMed, Europe PMC, ClinicalTrials.gov, openFDA and CPIC payloads', async () => {
    const calls: string[] = [];
    const fetchImpl = (async (url: string) => {
      calls.push(url);
      const body = (data: unknown) => new Response(JSON.stringify(data), { status: 200 });
      if (url.includes('esearch.fcgi')) return body({ esearchresult: { idlist: ['123', '456'] } });
      if (url.includes('esummary.fcgi')) return body({ result: { '123': { title: 'Metformin and longevity', fulljournalname: 'Journal of Examples', pubdate: '2024 Jan', authors: [{ name: 'Doe J' }], articleids: [{ idtype: 'doi', value: '10.1/x' }] }, '456': { title: 'Second', pubdate: '2023', articleids: [] } } });
      if (url.includes('efetch.fcgi')) return new Response('<PubMedArticleSet><PubMedArticle><PMID>123</PMID><Abstract><AbstractText Label="BACKGROUND">Background text.</AbstractText></Abstract></PubMedArticle><PubMedArticle><PMID>456</PMID></PubMedArticle></PubMedArticleSet>', { status: 200 });
      if (url.includes('europepmc')) return body({ resultList: { result: [{ id: 'PPR1', doi: '10.1101/abc', title: 'A preprint', pubYear: '2025', authorString: 'A, B', journalTitle: 'bioRxiv', abstractText: 'Preprint abstract', source: 'PPR' }] } });
      if (url.includes('clinicaltrials.gov')) return body({ studies: [{ protocolSection: { identificationModule: { nctId: 'NCT00000001', briefTitle: 'A trial' }, statusModule: { overallStatus: 'RECRUITING', startDateStruct: { year: '2025' } }, descriptionModule: { briefSummary: 'Summary' }, designModule: { phases: ['PHASE3'] } } }] });
      if (url.includes('api.fda.gov')) return body({ results: [{ set_id: 'abcdef12-0000', effective_time: '20240101', openfda: { brand_name: ['Glucophage'], generic_name: ['metformin'] }, boxed_warning: [], indications_and_usage: ['Indication text'], warnings: [] }] });
      if (url.includes('cpicpgx.org/v1/drug')) return body([{ drugid: 'RxNorm:72610', name: 'codeine' }]);
      if (url.includes('cpicpgx.org/v1/recommendation')) return body([{ drug: { drugid: 'RxNorm:72610', name: 'codeine' }, gene: { symbol: 'CYP2D6' }, guideline: { year: '2021', url: 'https://cpicpgx.org' }, phenotype: { genotypephenotype: 'Poor Metabolizer' }, recommendation: { recommendation: 'Avoid codeine', classification: 'Strong' } }]);
      throw new Error(`unexpected ${url}`);
    }) as unknown as typeof fetch;
    const result = await searchEvidence({ query: 'metformin cardiovascular', fetchImpl });
    expect(result.errors).toEqual([]);
    expect(result.items.map((i) => i.citation)).toEqual(['[PMID:123]', '[PMID:456]', '[DOI:10.1101/abc]', '[NCT:NCT00000001]', '[FDA:ABCDEF12]', '[CPIC:CYP2D6:Poor Metabolizer]']);
    expect(result.items[0]).toMatchObject({ title: 'Metformin and longevity', year: 2024, journal: 'Journal of Examples', abstract: 'BACKGROUND: Background text.', extra: { doi: '10.1/x' } });
    expect(calls.some((u) => u.includes('tool=lifemesh'))).toBe(true);
  });

  it('reports a failing source instead of throwing', async () => {
    const fetchImpl = (async () => new Response('nope', { status: 500 })) as unknown as typeof fetch;
    const result = await searchEvidence({ query: 'x', sources: ['pubmed', 'cpic'], fetchImpl });
    expect(result.items).toEqual([]);
    expect(result.errors.map((e) => e.source)).toEqual(['pubmed', 'cpic']);
  });
});

describe('copilot tools on a real vault', () => {
  let root: string;
  let vault: VaultService;
  let omics: OmicsService;
  let services: CopilotServices;
  let profileId: string;
  let ctx: Context;
  let runtime: ToolRuntime;
  const exec = async (name: string, args: Record<string, unknown>): Promise<JsonValue> => {
    const tool = runtime.get(name);
    if (!tool) throw new Error(`tool ${name} is not registered`);
    const result = await runtime.execute({ callId: 'c1' as never, name, arguments: args, signal: new AbortController().signal });
    // The runtime never throws for a tool failure; surface it like a caller would.
    if (result.isError) throw result.error;
    return result.value;
  };

  beforeAll(async () => {
    root = await mkdtemp(path.join(os.tmpdir(), 'lm-copilot-'));
    const paths = dataPaths(root);
    await ensureDataDirs(paths);
    vault = new VaultService({ paths, autoLockMinutes: 0, secretStore: memorySecretStore(), logger: { debug() {}, info() {}, warn() {}, error() {} } as never });
    const init = await vault.init(PASS);
    await vault.confirmMnemonicChallenge(init.challengePositions.map((pos) => init.mnemonic24Words.split(' ')[pos]!));
    const profile = await vault.createProfile({ displayName: '张三', relationship: 'self', biologicalSex: 'male', birthYear: 1980, defaultReferenceGenome: 'GRCh38', allowDemandMatching: true, allowAnonymousCount: true });
    profileId = profile.profileId;
    omics = new OmicsService(vault, { call: async () => { throw new Error('sidecar offline'); } } as never, paths);
    const patientId = String(vault.patientResource(profileId)?.id);
    const subject = { reference: `Patient/${patientId}` };
    const fid = () => `t-${crypto.randomUUID()}`;
    const att = (await vault.createAttestation(profileId, { tier: 'Tier2', verificationMethod: 'original_scan_corroborated' })).attestationId;
    const observation = (loinc: string, display: string, value: number, unit: string, when: string, flag?: string, low?: number, high?: number) => ({ resourceType: 'Observation', id: fid(), status: 'final', category: [{ coding: [{ system: 'http://terminology.hl7.org/CodeSystem/observation-category', code: 'laboratory' }] }], code: { coding: [{ system: 'http://loinc.org', code: loinc, display: display }] }, subject, effectiveDateTime: when, valueQuantity: { value, unit, system: 'http://unitsofmeasure.org', code: unit }, ...(flag ? { interpretation: [{ coding: [{ system: 'http://terminology.hl7.org/CodeSystem/v3-ObservationInterpretation', code: flag }] }] } : {}), ...(low !== undefined || high !== undefined ? { referenceRange: [{ low: { value: low, unit, system:'http://unitsofmeasure.org', code:unit }, high: { value: high, unit, system:'http://unitsofmeasure.org', code:unit } }] } : {}) });
    const condition = (code: string, display: string, onset: string) => ({ resourceType: 'Condition', id: fid(), clinicalStatus: { coding: [{ system: 'http://terminology.hl7.org/CodeSystem/condition-clinical', code: 'active' }] }, verificationStatus: { coding: [{ system: 'http://terminology.hl7.org/CodeSystem/condition-ver-status', code: 'confirmed' }] }, category: [{ coding: [{ system: 'http://terminology.hl7.org/CodeSystem/condition-category', code: 'problem-list-item' }] }], code: { coding: [{ system: 'http://hl7.org/fhir/sid/icd-10', code, display }], text: display }, subject, onsetDateTime: onset, recordedDate: onset });
    const med = (name: string, dose: string) => ({ resourceType: 'MedicationStatement', id: fid(), status: 'active', medicationCodeableConcept: { text: name }, subject, effectiveDateTime: '2025-06-01T00:00:00Z', dateAsserted: '2025-06-01T00:00:00Z', dosage: [{ text: dose }] });
    const rows = [
      observation('2345-7', 'Glucose (serum/plasma)', 6.4, 'mmol/L', '2026-01-18T07:32:00Z', 'H', 3.9, 6.1),
      observation('2345-7', 'Glucose (serum/plasma)', 6.1, 'mmol/L', '2025-10-18T07:32:00Z', 'H', 3.9, 6.1),
      observation('2345-7', 'Glucose (serum/plasma)', 5.6, 'mmol/L', '2025-04-18T07:32:00Z', undefined, 3.9, 6.1),
      observation('4548-4', 'Hemoglobin A1c/Hemoglobin.total in Blood', 6.8, '%', '2026-01-18T07:32:00Z', 'H', 4, 5.7),
      observation('2823-3', 'Potassium in Serum or Plasma', 4.2, 'mmol/L', '2026-01-18T07:32:00Z', undefined, 3.5, 5.2),
      condition('E11.9', '2型糖尿病', '2024-03-01T00:00:00Z'),
      condition('I10', '高血压', '2023-05-01T00:00:00Z'),
      med('二甲双胍', '0.5g bid'),
      med('华法林', '3mg qd'),
      { resourceType: 'AllergyIntolerance', id: fid(), clinicalStatus: { coding: [{ code: 'active' }] }, verificationStatus: { coding: [{ code: 'confirmed' }] }, category: ['medication'], code: { text: '青霉素' }, patient: subject, reaction: [{ manifestation: [{ text: '皮疹' }], severity: 'moderate' }] },
    ];
    for (const resource of rows) await vault.upsertFhirResource(profileId, resource, att, 'Tier2');
    await vault.insertWearableSamples(profileId, [
      { metricType: 'heart_rate', recordedAt: '2026-12-18T08:00:00Z', valueNum: 62, unit: 'bpm', sourceDevice: 'ring' },
      { metricType: 'heart_rate', recordedAt: '2026-12-18T09:00:00Z', valueNum: 71, unit: 'bpm', sourceDevice: 'ring' },
      { metricType: 'heart_rate', recordedAt: '2026-12-19T08:00:00Z', valueNum: 58, unit: 'bpm', sourceDevice: 'ring' },
      { metricType: 'hrv_rmssd', recordedAt: '2026-12-19T08:00:00Z', valueNum: 42, unit: 'ms', sourceDevice: 'ring' },
    ]);
    const attestation = await vault.createAttestation(profileId, { tier: 'Tier2', verificationMethod: 'original_scan_corroborated' });
    const blob = await omics.storeBlobBytes(profileId, new TextEncoder().encode('##fileformat=VCFv4.2\n#CHROM\tPOS\tID\tREF\tALT\tQUAL\tFILTER\tINFO\n'), { originalFilename: 'wgs.vcf', mimeType: 'text/plain', category: 'omics_raw' });
    const dataset = await vault.insertOmicsDataset({ profileId, omicsModality: 'wgs', sampleType: 'blood', referenceGenome: 'GRCh38', rawFileFormat: 'vcf', primaryBlobId: blob.blobId, attestationId: attestation.attestationId, provenanceTier: 'Tier2' });
    await vault.updateOmicsDataset(dataset.datasetId, { indexedStatus: 'ready', meanCoverageX: 30 });
    await vault.upsertVariantsIndex([
      { profileId, datasetId: dataset.datasetId, referenceGenome: 'GRCh38', chrom: 'chr10', pos: 94781859, refAllele: 'G', altAllele: 'A', genotype: '0/1', readDepth: 37, rsid: 'rs4244285', geneSymbol: 'CYP2C19' },
      { profileId, datasetId: dataset.datasetId, referenceGenome: 'GRCh38', chrom: 'chr10', pos: 94781859 + 1, refAllele: 'A', altAllele: 'G', genotype: '0/0', readDepth: 35, rsid: 'rs4986894', geneSymbol: 'CYP2C19' },
      { profileId, datasetId: dataset.datasetId, referenceGenome: 'GRCh38', chrom: 'chr22', pos: 42522647, refAllele: 'C', altAllele: 'T', genotype: '1/1', readDepth: 30, rsid: 'rs3892097', geneSymbol: 'CYP2D6', consequence: 'splice_donor_variant' },
      { profileId, datasetId: dataset.datasetId, referenceGenome: 'GRCh38', chrom: 'chr7', pos: 55191822, refAllele: 'T', altAllele: 'C', genotype: '0/1', readDepth: 28, rsid: 'rs121434583', geneSymbol: 'EGFR', consequence: 'missense_variant' },
    ]);
    await vault.upsertQuantitativeFeatures([{ profileId, datasetId: dataset.datasetId, featureDomain: 'pgs_score', featureId: 'PGS000001', featureLabel: 'Coronary artery disease', numericValue: 1.42, unitOrScale: 'z', metadata: { population_percentile: 81 } }]);

    const firewall = new PrivacyFirewall({ logger: { debug() {}, info() {}, warn() {}, error() {} }, classify: (s) => ({ ...s, local: true, reason: 'test' }) });
    services = { vault, omics, firewall, reviewDir: paths.review, logger: { debug() {}, info() {}, warn() {}, error() {} } };
    ctx = new Context();
    await ctx.plugin(SystemPrompt);
    await ctx.plugin(ToolRuntime); // the registry only loads once systemPrompt exists
    runtime = ctx.tools;
    for (const tool of createCopilotTools(services)) runtime.register(tool);
  }, 120_000);

  afterAll(async () => {
    await omics?.dispose();
    await vault?.lock();
    if (root) await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  });

  it('registers the clinical tools and read-only import status with valid schemas', () => {
    const names = runtime.schemas().map((s) => s.name).filter((n) => n.startsWith('health_'));
    expect(names.sort()).toEqual([...COPILOT_TOOL_NAMES].sort());
  });

  it('does not reveal household names or identifiers on an unknown profile lookup', async () => {
    const result = await runtime.execute({ callId: 'missing' as never, name: 'health_profile_overview', arguments: { profile_id: 'missing' }, signal: new AbortController().signal });
    expect(result.isError).toBe(true);
    expect(JSON.stringify(result)).not.toContain('张三');
    expect(JSON.stringify(result)).not.toContain(profileId);
  });

  it('keeps the import status tool scoped, read only and free of personal details', async () => {
    const facts = await exec('health_import_status', {}) as Record<string, unknown>;
    expect(facts).toMatchObject({ files: { reviews: 0 }, labs: { indexed: expect.any(Number) } });
    for (const sensitive of [profileId, '张三', '华法林', '糖尿病', '2345-7']) expect(JSON.stringify(facts)).not.toContain(sensitive);
    const wear = await exec('health_import_status', { area: 'wearables' }) as Record<string, unknown>;
    expect(wear.wearables).toBeDefined();
    expect(wear.files).toBeUndefined();
    expect(wear.omics).toBeUndefined();
    expect(wear.labs).toBeUndefined();
  });

  it('health_profile_overview summarises demographics, conditions, medication, allergies, omics and provenance', async () => {
    const result = (await exec('health_profile_overview', { profile_id: profileId })) as Record<string, unknown>;
    expect(result.profile).toMatchObject({ displayName: '张三', biologicalSex: 'male', age: 46 });
    expect((result.activeConditions as Array<{ name: string }>).map((c) => c.name).sort()).toEqual(['2型糖尿病', '高血压']);
    expect((result.currentMedications as Array<{ name: string }>).map((m) => m.name).sort()).toEqual(['二甲双胍', '华法林']);
    expect((result.allergies as Array<{ allergen: string }>)[0]!.allergen).toBe('青霉素');
    expect(result.omics).toMatchObject([{ modality: 'wgs', indexedStatus: 'ready', provenanceTier: 'Tier2' }]);
    expect(result.provenance).toMatchObject({ highest: 'Tier2' });
    expect((result.recentAbnormalLabs as unknown[]).length).toBe(3);
    expect(result.disclaimer).toBe(DISCLAIMER.zh);
  });

  it('health_query_labs_trend returns SI series, slope, change and a Vega-Lite spec', async () => {
    const result = (await exec('health_query_labs_trend', { profile_id: profileId, loinc_codes: ['2345-7'] })) as { series: Array<Record<string, unknown>>; vegaLite: Record<string, unknown>; markdown: string };
    expect(result.series).toHaveLength(1);
    expect(result.series[0]!.points).toHaveLength(3);
    expect(result.series[0]!.slopePerYear).toBeGreaterThan(0);
    expect(result.vegaLite.data).toMatchObject({ values: expect.arrayContaining([expect.objectContaining({ analyte: 'Glucose (serum/plasma)', value: 6.4, flag: 'H' })]) });
    expect(result.markdown).toMatch(/参考 3\.9–6\.1/);
  });

  it('health_query_wearables aggregates buckets and lists available metrics', async () => {
    const catalog = (await exec('health_query_wearables', { profile_id: profileId })) as { availableMetrics: Array<{ metric: string }> };
    expect(catalog.availableMetrics.map((m) => m.metric).sort()).toEqual(['heart_rate', 'hrv_rmssd']);
    const result = (await exec('health_query_wearables', { profile_id: profileId, metrics: ['heart_rate'], granularity: 'daily' })) as { summary: Array<Record<string, number>>; buckets: Array<{ p50: number; mean: number }> };
    expect(result.summary[0]!.buckets).toBe(2);
    expect(result.buckets.find((b) => b.mean === 66.5)?.p50).toBe(66.5);
    expect(result.summary[0]).toMatchObject({ buckets: 2, mean: 62.25, unit: '/min' }); // UCUM
  });

  it('locates one dated index without mixing other visits or sending stable identifiers and readings',async()=>{
    const query='当日糖化血红蛋白原件有什么说明';
    const found=await exec('health_semantic_search',{query,on_date:'2026-01-18',profile_id:profileId});
    expect(found).toMatchObject({format:'lifemesh.index.v1',date:'2026-01-18',loinc:'4548-4',hits:[{resourceType:'Observation'}]});
    const out=JSON.stringify(found);
    for(const raw of [query,'prf_','res_','6.8','6.4','2025-10','snippet'])expect(out).not.toContain(raw);
    expect(out).toContain('未读取原件');
    expect(await exec('health_semantic_search',{query,on_date:'2025-10-18',profile_id:profileId})).toMatchObject({hits:[]});
    await expect(exec('health_semantic_search',{query,on_date:'2026-02-29',profile_id:profileId})).rejects.toThrow();
  });

  it('health_semantic_search returns snippets with resource uids and honours source_types', async () => {
    const all = (await exec('health_semantic_search', { profile_id: profileId, query: '糖尿病', top_k: 10 })) as { hits: Array<{ resourceType: string; resourceUid: string; snippet: string; provenanceTier: string }> };
    expect(all.hits.length).toBeGreaterThan(0);
    expect(all.hits[0]).toMatchObject({ provenanceTier: 'Tier2' });
    expect(all.hits[0]!.resourceUid).toMatch(/^res_/);
    const conditions = (await exec('health_semantic_search', { profile_id: profileId, query: '高血压', source_types: ['Condition'] })) as { hits: Array<{ resourceType: string; title: string }> };
    expect(conditions.hits.every((h) => h.resourceType === 'Condition')).toBe(true);
    expect(conditions.hits[0]!.title).toBe('高血压');
  });

  it('health_query_omics_variant answers gene and rsID questions with PGx and ACMG flags', async () => {
    const cyp = (await exec('health_query_omics_variant', { profile_id: profileId, genes: ['CYP2C19', 'CYP2D6'] })) as { variants: Array<{ rsid?: string; genotype: string; builtin: Record<string, unknown> }>; genesHit: string[]; genesWithoutVariants: string[] };
    expect([...cyp.genesHit].sort()).toEqual(['CYP2C19', 'CYP2D6']); // results arrive deep-frozen
    const rs4244285 = cyp.variants.find((v) => v.rsid === 'rs4244285')!;
    expect(rs4244285).toMatchObject({ genotype: '0/1', readDepth: 37, builtin: { pgx: { gene: 'CYP2C19', allele: '*2' } } });
    expect(cyp.variants.find((v) => v.rsid === 'rs3892097')).toMatchObject({ genotype: '1/1', consequence: 'splice_donor_variant' });
    expect(cyp.genesWithoutVariants).toBeUndefined();
    const egfr = (await exec('health_query_omics_variant', { profile_id: profileId, genes: ['EGFR'] })) as { variants: Array<{ builtin: Record<string, unknown> }> };
    expect(egfr.variants[0]!.builtin).toEqual({}); // EGFR is neither a PGx marker nor an ACMG SF gene
    const brca = (await exec('health_query_omics_variant', { profile_id: profileId, genes: ['BRCA1'] })) as { found: boolean; genesWithoutVariants: string[]; absenceNote?: string };
    expect(brca.found).toBe(false);
    expect(brca.genesWithoutVariants).toEqual(['BRCA1']);
    expect(brca.absenceNote).toMatch(/panel|array|coverage/);
    const byRs = (await exec('health_query_omics_variant', { profile_id: profileId, rsids: ['rs4244285'] })) as { variants: unknown[] };
    expect(byRs.variants).toHaveLength(1);
  });

  it('health_query_omics_features returns standardised values with percentiles', async () => {
    const result = (await exec('health_query_omics_features', { profile_id: profileId, domain: 'pgs_score' })) as { features: Array<{ featureId: string; value: number; populationPercentile: number | null }>; note: string };
    expect(result.features[0]).toMatchObject({ featureId: 'PGS000001', value: 1.42, populationPercentile: 81 });
    expect(result.note).toMatch(/ancestry/);
    const empty = (await exec('health_query_omics_features', { profile_id: profileId, domain: 'metabolite' })) as { features: unknown[]; hint: string };
    expect(empty.features).toEqual([]);
    expect(empty.hint).toMatch(/No metabolite/);
  });

  it('health_check_ddi_and_pgx finds DDI, CPic alerts, allergy cross-reactivity and uses the mandated notice', async () => {
    const result = (await exec('health_check_ddi_and_pgx', { profile_id: profileId, candidate_drugs: ['克拉霉素', '氯吡格雷 75mg', '阿莫西林', '可待因'] })) as { interactions: Array<{ drugs: string[]; severity: string }>; pgx: { hasGenotype: boolean; alerts: Array<{ drug: string; gene: string; highRisk: boolean }> }; allergyWarnings: Array<{ candidate: string; severity: string }>; highRisk: boolean; mandatedNotice?: string; unrecognised: string[]; summary: string };
    expect(result.interactions[0]).toMatchObject({ drugs: ['clarithromycin', 'warfarin'], severity: 'major' });
    expect(result.pgx.hasGenotype).toBe(true);
    // CYP2C19 *1/*2 = intermediate metaboliser (moderate note); CYP2D6 *4/*4 = poor metaboliser (strong, avoid codeine).
    expect(result.pgx.alerts).toEqual(expect.arrayContaining([expect.objectContaining({ drug: 'clopidogrel', gene: 'CYP2C19', classification: 'Moderate', highRisk: false }), expect.objectContaining({ drug: 'codeine', gene: 'CYP2D6', classification: 'Strong', highRisk: true })]));
    expect(result.allergyWarnings.find((w) => w.candidate === '阿莫西林')).toMatchObject({ severity: 'moderate', basis: 'same class' });
    expect(result.highRisk).toBe(true);
    expect(result.mandatedNotice).toBe(HIGH_RISK_NOTICE.zh);
    expect(result.summary).toMatch(/clarithromycin × warfarin［major］/);
    expect(result.unrecognised).toEqual([]);
    const safe = (await exec('health_check_ddi_and_pgx', { profile_id: profileId, candidate_drugs: ['氨氯地平', '维生素 C 片'] })) as { highRisk: boolean; mandatedNotice?: string; unrecognised: string[] };
    expect(safe.highRisk).toBe(false);
    expect(safe.mandatedNotice).toBeUndefined();
    expect(safe.unrecognised).toEqual(['维生素 C 片']);
  });

  it('health_record_quick_entry stores vitals, labs, symptoms, medication, allergies and notes as Tier 3', async () => {
    const vitals = (await exec('health_record_quick_entry', { profile_id: profileId, entry_type: 'vital_signs', structured_payload: { measured_at: '2026-12-19T08:00:00Z', systolic: 130, diastolic: 85, heart_rate: 72 } })) as { saved: Array<{ resourceType: string; card: string; resourceUid: string }>; confirmationCard: { lines: string[] } };
    expect(vitals.saved.map((s) => s.resourceType)).toEqual(['Observation', 'Observation', 'Observation']);
    expect(vitals.confirmationCard.lines[0]).toMatch(/Systolic blood pressure 130/);
    const lab = (await exec('health_record_quick_entry', { profile_id: profileId, entry_type: 'lab', structured_payload: { analyte: '低密度脂蛋白', value: '3.9', collected_at: '2026-12-01' } })) as { saved: Array<{ card: string }> };
    expect(lab.saved[0]!.card).toMatch(/LDL Cholesterol calc \(Calc\) in Serum or Plasma 3\.9 mmol\/L/);
    const symptom = (await exec('health_record_quick_entry', { profile_id: profileId, entry_type: 'symptom', structured_payload: { text: '饭后腹胀', severity: '轻度' } })) as { saved: Array<{ resourceUid: string }> };
    const stored = await vault.getFhirResource(symptom.saved[0]!.resourceUid);
    expect(stored).toMatchObject({ resourceType: 'Condition', provenanceTier: 'Tier3', userVerified: true });
    expect((stored!.fhirJson.code as { text: string }).text).toBe('饭后腹胀');
    await exec('health_record_quick_entry', { profile_id: profileId, entry_type: 'medication', structured_payload: { name: '阿托伐他汀', dose: '20mg', frequency: 'qn' } });
    await exec('health_record_quick_entry', { profile_id: profileId, entry_type: 'allergy', structured_payload: { allergen: '碘造影剂', reaction: '恶心', category: 'environment' } });
    await exec('health_record_quick_entry', { profile_id: profileId, entry_type: 'note', structured_payload: { text: '本周开始每天散步 30 分钟' } });
    expect(await vault.countFhirResources(profileId, ['MedicationStatement'])).toBe(3);
    expect(await vault.countFhirResources(profileId, ['AllergyIntolerance'])).toBe(2);
    expect(await vault.countFhirResources(profileId, ['DocumentReference'])).toBe(1);
    const note = (await exec('health_semantic_search', { profile_id: profileId, query: '散步', source_types: ['DocumentReference'] })) as { hits: unknown[] };
    expect(note.hits).toHaveLength(1);
    const audit = await vault.listAuditEvents(100, profileId);
    expect(audit.filter((e) => e.eventType === 'COPILOT_TOOL').length).toBeGreaterThan(10);
  });

  it('health_generate_ips_summary builds the IPS bundle and Markdown (PDF skipped when the sidecar is offline)', async () => {
    const result = (await exec('health_generate_ips_summary', { profile_id: profileId, language: 'bilingual', focus_specialty: 'cardiology', chief_complaint: '体检发现血脂升高', lookback_months: 24 })) as { bundle: { entry: Array<{ resource: Record<string, unknown> }> }; markdown: string; counts: Record<string, number>; pdf?: unknown; pdfError?: string; geneticFindings: Array<{ gene: string }> };
    const composition = result.bundle.entry[0]!.resource;
    expect(composition.resourceType).toBe('Composition');
    expect((composition.type as { coding: Array<{ code: string }> }).coding[0]!.code).toBe('60591-5');
    expect((composition.section as Array<{ code: { coding: Array<{ code: string }> } }>).map((s) => s.code.coding[0]!.code)).toEqual(expect.arrayContaining(['10160-0', '48765-2', '11450-4', '30954-2']));
    expect(result.markdown).toMatch(/国际患者摘要（就诊一页纸） \/ International Patient Summary/);
    expect(result.markdown).toMatch(/\*\*主诉 \/ Chief complaint\*\*：体检发现血脂升高/);
    expect(result.markdown).toMatch(/阿托伐他汀 20mg qn/);
    expect(result.markdown).toMatch(/青霉素 — 皮疹 \(moderate\)/);
    expect(result.geneticFindings.map((g) => g.gene)).toEqual(expect.arrayContaining(['CYP2C19', 'CYP2D6']));
    expect(result.counts.medications).toBe(3);
    expect(result.pdf).toBeUndefined();
    expect(result.pdfError).toMatch(/sidecar not configured/);
  });

  it('health_create_care_shl explains when the privacy plugin is absent', async () => {
    await expect(exec('health_create_care_shl', { profile_id: profileId, resource_uids: ['x'], expires_hours: 24 })).rejects.toThrow(/privacy exchange plugin/);
  });

  it('health_search_medical_evidence refuses personal identifiers in the query', async () => {
    await expect(exec('health_search_medical_evidence', { query: '张三 13812345678 metformin' })).rejects.toThrow(/personal identifiers/);
  });

  it('health_emergency_triage_guard returns the emergency card', async () => {
    const result = (await exec('health_emergency_triage_guard', { symptom_text: '胸口痛了一小时，出汗' })) as { isEmergency: boolean; redFlags: Array<{ category: string }>; actionCardText: string };
    expect(result.isEmergency).toBe(true);
    expect(result.redFlags[0]!.category).toBe('acute_chest_pain');
    expect(result.actionCardText).toContain('立即拨打 120');
    const calm = (await exec('health_emergency_triage_guard', { symptom_text: '偶尔轻微头痛' })) as { isEmergency: boolean };
    expect(calm.isEmergency).toBe(false);
  });

  it('rejects short aggregate probes before looking for the presence of a record', async () => {
    const query = (p:Record<string,unknown>) => exec('health_explore_history', p);
    for (const args of [{ metrics:['steps'] }, { daily:{ metric:'resting_hr' } }]) {
      for (const to of ['2025-04-20','2025-04-25']) {
        await expect(query({ ...args, periods:[{from:'2025-04-20',to}] })).rejects.toThrow(/at least 7 days/);
      }
    }
    await expect(query({ metrics:['steps'], window_end:'latest' })).rejects.toThrow(/window_end/);
    await expect(query({ window_end:'latest', window_days:30 })).rejects.toThrow(/window_end/);
    const absent = await query({ metrics:['steps'], window_end:'latest', window_days:30 });
    expect(JSON.stringify(absent)).toContain('所选指标无可用记录');
  });

  it('uses the selected series end and returns relative bands without per-day metadata', async () => {
    await vault.insertWearableSamples(profileId, Array.from({length:30}, (_,i) => ({
      metricType: 'active_kcal' as const, unit: 'kcal', sourceDevice:'activity-source', windowSeconds:1800,
      valueNum: i<15?510:455, recordedAt:new Date(Date.UTC(2023,7,i+1,8)).toISOString(),
    })));
    const recent = async (args: Record<string,unknown>) => {
      const result=await exec('health_explore_history',{window_days:15,window_end:'latest',...args}) as {receipt:string};
      expect(result.receipt).toContain('最后有记录');
      expect(result.receipt).toContain('2023-08');
      expect(result.receipt).not.toMatch(/\d{4}-\d\d-\d\d|activity-source/);
      expect(result.receipt).toMatch(/前一段.*510.*最近一段.*455/s);
      return result.receipt;
    };
    const text=await recent({metrics:['active_kcal']});
    expect(text).toContain('段=-55');
    const daily=await recent({daily:{metric:'active_kcal',below:480,consecutive:true}});
    expect(daily).toContain('最长段为 15 天');
  });

  it('rejects malformed arguments through the schema', async () => {
    await expect(exec('health_record_quick_entry', { profile_id: profileId, entry_type: 'lab', structured_payload: {} })).rejects.toThrow();
    await expect(exec('health_query_wearables', { profile_id: profileId, metrics: ['not_a_metric'] })).rejects.toThrow();
  });
});
