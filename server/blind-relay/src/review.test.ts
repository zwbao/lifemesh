/**
 * The six admission rules in isolation (docs/03 §2.1): what each one rejects,
 * returns, suspends or freezes, and what it must leave alone.
 */
import { existsSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { buildElmLibrary } from '@lifemesh/dsh-health-core/util';
import type { DemandManifest } from '@lifemesh/dsh-health-core/contracts';
import { compileNaturalLanguage, splitCriteria, auditCompiled, isSexRestriction } from './portal/compile.ts';
import { reviewR4, verdictOf } from './review/pipeline.ts';
import { RECRUITING_STATUSES, normaliseOrgName, registryOf, reviewR1, sponsorMatches, type RegistryLookup, type RegistryStudy } from './review/r1.ts';
import { regionsSpan, reviewR2 } from './review/r2.ts';
import { COMMON_VARIANTS, auditCql, reviewR3, unlinkedRareCount } from './review/r3.ts';
import { cqlBounds, cosine, embed, reviewR5, structuralDiff } from './review/r5.ts';
import { dryRun, reviewR6, sha256Hex, staticAudit } from './review/r6.ts';
import { DEMAND_MANIFEST_SCHEMA, validateManifestDraft } from './review/schema.ts';
import type { OrgRecord, ReviewDecision } from './store/types.ts';
import { demand, makeOrg, manifestDraft, orgRecord, publishedRecord, type TestOrg } from './test-helpers.ts';

const REPO = path.resolve(import.meta.dirname, '../../..');
const VENV_PYTHON = process.env.LIFEMESH_SIDECAR_PYTHON ?? (existsSync(path.join(REPO, '.sidecar-venv/bin/python')) ? path.join(REPO, '.sidecar-venv/bin/python') : 'python3');
const PY = { pythonPath: VENV_PYTHON, sidecarSrcDir: path.join(REPO, 'sidecar/lifemesh-bio-sidecar/src'), sandboxDryRun: true };

let org: TestOrg;
const orgNow = async (): Promise<TestOrg> => org ?? (org = await makeOrg());
const recordOf = async (): Promise<OrgRecord> => orgRecord(await orgNow());

const registryFor = (studies: Record<string, RegistryStudy | { error: string }>): RegistryLookup & { calls: string[] } => {
  const calls: string[] = [];
  return {
    calls,
    lookup: async (id) => {
      calls.push(id);
      return studies[id] ?? { error: `${id} 不存在于 ClinicalTrials.gov` };
    },
  };
};

const decision = (result: ReviewDecision | (ReviewDecision & Record<string, unknown>)) => result as ReviewDecision;

describe('Demand Manifest schema (docs/03 §1)', () => {
  it('accepts the PRD example and rejects every deviation with its path', async () => {
    const me = await orgNow();
    expect(validateManifestDraft(manifestDraft(me))).toEqual([]);
    const bad = manifestDraft(me, {
      demand_id: 'DMD_2026-Bad',
      scenario_type: 'E_other' as never,
      min_provenance_tier: 'Tier9' as never,
      publisher: { ...manifestDraft(me).publisher, kyb_trust_grade: 'C' as never, registry_id: 'NCT123' },
      requested_data_schema: { fhir_resource_types: ['Condition'], deidentification_preset: 'nope' as never, retention_days: 5000 },
      transparency_proof: { log_id: '', leaf_index: -1, tree_size: 0, signed_tree_head: '', inclusion_audit_path: [] },
    } as never);
    const issues = validateManifestDraft(bad);
    const paths = issues.map((issue) => issue.path).join('\n');
    for (const expected of ['/demand_id', '/scenario_type', '/min_provenance_tier', '/publisher/kyb_trust_grade', '/publisher/registry_id', '/requested_data_schema/deidentification_preset', '/requested_data_schema/retention_days', '/transparency_proof/leaf_index', '/transparency_proof/tree_size']) expect(paths).toContain(expected);
    // The schema is the PRD's, verbatim: closed at the top level, CQL is an opaque object, omics slices must be explicit.
    expect((DEMAND_MANIFEST_SCHEMA as { additionalProperties?: boolean }).additionalProperties).toBe(false);
    expect(validateManifestDraft({ ...manifestDraft(me), surprise: 1 }).map((i) => i.message).join(' ')).toMatch(/must NOT have additional properties/);
    expect(validateManifestDraft({ ...manifestDraft(me), eligibility: { ...manifestDraft(me).eligibility, stage2_llm_criteria: [{ criterion_id: 'c', type: 'inclusion', text: 'x', weight: 2 }] } }).map((i) => i.path)).toContain('/eligibility/stage2_llm_criteria/0/weight');
    expect(validateManifestDraft({ ...manifestDraft(me), requested_data_schema: { ...manifestDraft(me).requested_data_schema, omics_slice_spec: { mode: 'targeted_vcf_regions', regions_grch38: ['chr7:1-2', 'chrZ:1-2'] } } }).map((i) => i.path)).toContain('/requested_data_schema/omics_slice_spec/regions_grch38/1');
  });
});

describe('R1 — organisation and ethics authenticity', () => {
  const recruiting = (id: string, sponsor: string, status = 'RECRUITING'): RegistryStudy => ({ registry: 'ctgov', status, sponsor, title: 'A trial' });
  const trial = async (me: TestOrg, overrides: Partial<DemandManifest> = {}): Promise<DemandManifest> => ({ ...demand(me, { scenario: 'A_trial', schema: { deidentification_preset: 'patient_initiated_identifiable_trial' } }), ...overrides });

  it('recognises registry ids and recruiting statuses', () => {
    expect(registryOf('NCT04966663')).toBe('ctgov');
    expect(registryOf('ChiCTR2000123456')).toBe('chictr');
    expect(registryOf('EUCT-2023-123456-42-00')).toBe('euct');
    expect(registryOf('ISRCTN12345678')).toBe('isrctn');
    expect(registryOf('CTGOV-123')).toBeUndefined();
    expect(RECRUITING_STATUSES.has('ENROLLING_BY_INVITATION')).toBe(false);
    expect(normaliseOrgName('Global Oncology Research Consortium, Inc.')).toBe('globaloncologyresearchconsortium');
  });

  it('passes a recruiting trial whose sponsor matches, and records the registry answer', async () => {
    const me = await makeOrg({ org_type: 'academic_hospital', registry_id: 'NCT04966663', org_name: 'Global Oncology Research Consortium' });
    const registry = registryFor({ NCT04966663: recruiting('NCT04966663', 'Global Oncology Research Consortium Inc.') });
    const result = decision(await reviewR1({ manifest: await trial(me), org: orgRecord(me), registry }));
    expect(result).toMatchObject({ rule: 'R1', outcome: 'pass', reasons: [] });
    expect(result.details).toMatchObject({ registry: { id: 'NCT04966663', status: 'RECRUITING' } });
    expect(registry.calls).toEqual(['NCT04966663']);
    // A collaborator counts as a sponsor match.
    expect(sponsorMatches('Example Pharma', 'Global Oncology Research Consortium', ['Example Pharma Ltd'])).toBe(true);
    expect(sponsorMatches('Institute of Unrelated Studies', 'Global Oncology Research Consortium', ['Example Pharma'])).toBe(false);
  });

  it('rejects a trial that stopped recruiting, an unknown id, a sponsor conflict and a missing registry id', async () => {
    const me = await makeOrg({ org_type: 'academic_hospital', registry_id: 'NCT01234567', org_name: 'Global Oncology Research Consortium' });
    const stopped = decision(await reviewR1({ manifest: await trial(me), org: orgRecord(me), registry: registryFor({ NCT01234567: recruiting('NCT01234567', 'Global Oncology Research Consortium', 'TERMINATED') }) }));
    expect(stopped.outcome).toBe('reject');
    expect(stopped.reasons.join(' ')).toMatch(/TERMINATED/);
    const unknown = decision(await reviewR1({ manifest: await trial(me), org: orgRecord(me), registry: registryFor({}) }));
    expect(unknown.reasons.join(' ')).toMatch(/不存在于 ClinicalTrials\.gov/);
    const clash = decision(await reviewR1({ manifest: await trial(me), org: orgRecord(me), registry: registryFor({ NCT01234567: recruiting('NCT01234567', 'Some Other University Hospital') }) }));
    expect(clash.reasons.join(' ')).toMatch(/申办方冲突/);
    const anonymous = await makeOrg({ org_type: 'academic_hospital' });
    const noId = decision(await reviewR1({ manifest: await trial(anonymous), org: orgRecord(anonymous), registry: registryFor({}) }));
    expect(noId.reasons.join(' ')).toMatch(/必须声明注册号/);
    expect(noId.outcome).toBe('reject');
    // An unreadable id is a rejection, not a manual flag.
    const odd = await makeOrg({ org_type: 'academic_hospital', registry_id: 'CTR-999', org_name: 'Odd Registry Ltd' });
    const unparseable = decision(await reviewR1({ manifest: await trial(odd), org: orgRecord(odd), registry: registryFor({}) }));
    expect(unparseable.reasons.join(' ')).toMatch(/注册号格式无法识别/);
  });

  it('holds ChiCTR / EUCT / ISRCTN ids for a human instead of waving them through', async () => {
    const me = await makeOrg({ org_type: 'academic_hospital', registry_id: 'ChiCTR2000123456' });
    const result = await reviewR1({ manifest: await trial(me), org: orgRecord(me), registry: registryFor({}) });
    expect(result.outcome).toBe('pass');
    expect(result.manualFlags.join(' ')).toMatch(/ChiCTR2000123456 来自 CHICTR.*需人工核验/);
    expect(result.details).toMatchObject({ registry: { verification: 'manual' } });
    expect(verdictOf([result], result.manualFlags)).toBe('pending_review');
  });

  it('rejects an inflated KYB grade, a foreign publisher and missing ethics', async () => {
    const me = await makeOrg({ grade: 'B' });
    const inflated = decision(await reviewR1({ manifest: { ...demand(me), publisher: { ...demand(me).publisher, kyb_trust_grade: 'A' as never } }, org: orgRecord(me), registry: registryFor({}) }));
    expect(inflated.reasons.join(' ')).toMatch(/KYB 等级虚报：声明 A，已核实 B/);
    const foreign = decision(await reviewR1({ manifest: demand(me), org: { ...orgRecord(me), org_id: 'did:key:z6Mksomeoneelse' }, registry: registryFor({}) }));
    expect(foreign.outcome).toBe('reject');
    const bare = demand(me);
    const noEthics = decision(await reviewR1({ manifest: { ...bare, publisher: { ...bare.publisher, ethics_attestation: { irb_or_ec_id: '', issuing_board: '', dua_sha256: 'a'.repeat(64), dua_url: 'https://x' } } }, org: orgRecord(me), registry: registryFor({}) }));
    expect(noEthics.reasons.join(' ')).toMatch(/缺少 IRB/);
  });
});

describe('R2 — data minimisation', () => {
  it('returns over-collection for editing with the reason; never rejects', async () => {
    const me = await orgNow();
    const longitudinal = demand(me, { scenario: 'C_longitudinal', schema: { fhir_resource_types: ['Observation', 'Condition', 'DiagnosticReport', 'DocumentReference'], wearable_metrics: ['sleep_stage_deep_min'], deidentification_preset: 'strict_pseudonymized' } });
    const missingSchedule = reviewR2(longitudinal);
    expect(missingSchedule).toMatchObject({ rule: 'R2', outcome: 'return_for_edit' });
    expect(missingSchedule.reasons.join(' ')).toMatch(/纵向随访\/穿戴研究无需全部历史诊断记录（Condition, DocumentReference）.*纵向研究必须声明 longitudinal_schedule/);
    const fixed = reviewR2({ ...longitudinal, requested_data_schema: { ...longitudinal.requested_data_schema, fhir_resource_types: ['Observation', 'Device'], longitudinal_schedule: { interval_days: 7, total_duration_days: 90 } } });
    expect(fixed.outcome).toBe('pass');

    const clean = demand(me, { schema: { omics_slice_spec: { mode: 'targeted_vcf_regions', regions_grch38: ['chr7:55019017-55211628'], strip_vcf_sample_headers: true } } });
    expect(reviewR2(clean).outcome).toBe('pass');
    expect(regionsSpan(['chr7:55019017-55211628', 'chr7:1-1000'])).toBe(192612 + 1000);
    const wide = demand(me, { schema: { omics_slice_spec: { mode: 'targeted_vcf_regions', regions_grch38: ['chr1:1-60000000'], strip_vcf_sample_headers: true } } });
    expect(reviewR2(wide).reasons.join(' ')).toMatch(/60\.0 Mb 超出/);
    const unstripped = demand(me, { schema: { omics_slice_spec: { mode: 'targeted_vcf_regions', regions_grch38: ['chr7:55019017-55211628'] } } });
    expect(reviewR2(unstripped).reasons.join(' ')).toMatch(/strip_vcf_sample_headers: true/);
    const empty = demand(me, { schema: { omics_slice_spec: { mode: 'targeted_vcf_regions', regions_grch38: [], strip_vcf_sample_headers: true } } });
    expect(reviewR2(empty).reasons.join(' ')).toMatch(/不得留空/);
    const wildcard = demand(me, { schema: { fhir_resource_types: ['*'] } });
    expect(reviewR2(wildcard).reasons.join(' ')).toMatch(/通配符/);
    const identifiable = demand(me, { schema: { deidentification_preset: 'patient_initiated_identifiable_trial' } });
    expect(reviewR2(identifiable).reasons.join(' ')).toMatch(/仅限患者主动发起的临床试验/);
  });

  it('full raw omics is only ever computed in place (scenario D), with a script', async () => {
    const me = await orgNow();
    const full = (scenario: DemandManifest['scenario_type'], text: string[], script?: string): DemandManifest => demand(me, { scenario, keywords: text, schema: { fhir_resource_types: ['Observation'], omics_slice_spec: { mode: 'full_raw_omics_explicit' }, ...(script ? { compute_package: { container_image_digest: 'sha256:' + 'b'.repeat(64), script_sha256: script } } : {}) } });
    const survey = reviewR2(full('B_rwd', ['sleep', 'habits', 'survey']));
    expect(survey.reasons.join(' ')).toMatch(/研究目的未涉及基因组\/多组学，却索要 full_raw_omics_explicit/);
    const exported = reviewR2(full('B_rwd', ['tumour', 'genomic', 'variants', 'multiomics']));
    expect(exported.reasons.join(' ')).toMatch(/只能以 Compute-to-Data（场景 D）方式在本地计算/);
    const scriptless = reviewR2(full('D_compute', ['tumour', 'genomic', 'variants', 'multiomics']));
    expect(scriptless.reasons.join(' ')).toMatch(/必须随附 compute_package\.script_sha256/);
    expect(reviewR2(full('D_compute', ['tumour', 'genomic', 'variants', 'multiomics'], 'c'.repeat(64))).outcome).toBe('pass');
    const noPackage = reviewR2(demand(me, { scenario: 'D_compute' }));
    expect(noPackage.reasons.join(' ')).toMatch(/必须在 requested_data_schema\.compute_package 中声明/);
  });
});

describe('R3 — anti-singling-out', () => {
  it('reads age bands out of compiled ELM and rejects exact or sub-2-year ages; 2–5 years needs a human', async () => {
    const me = await orgNow();
    expect(reviewR3({ manifest: demand(me, { ageMin: 40, ageMax: 75 }) })).toMatchObject({ outcome: 'pass', manualFlags: [], riskPoints: 0 });
    const exact = reviewR3({ manifest: demand(me, { ageMin: 47, ageMax: 47 }) });
    expect(exact.outcome).toBe('reject');
    expect(exact.details?.evidence).toEqual(expect.arrayContaining([expect.stringMatching(/跨度 0 岁，小于 2 岁/)]));
    expect(exact.riskPoints).toBe(10);
    const infant = reviewR3({ manifest: demand(me, { ageMin: 0, ageMax: 1 }) });
    expect(infant.outcome).toBe('reject');
    const paediatric = reviewR3({ manifest: demand(me, { ageMin: 6, ageMax: 9 }) });
    expect(paediatric.outcome).toBe('pass');
    expect(paediatric.manualFlags.join(' ')).toMatch(/跨度 3 岁：儿科放宽（≥ 2 岁）需人工特批/);
    expect(verdictOf([paediatric], paediatric.manualFlags)).toBe('pending_review');
    // One-sided bands are not a birth-date probe.
    expect(reviewR3({ manifest: demand(me, { ageMin: 60 }) }).outcome).toBe('pass');
  });

  it('catches an exact birth date and month-level ages in hand-written ELM', () => {
    const literal = (valueType: string, value: unknown) => ({ type: 'Literal', valueType: { name: valueType, type: { type: 'NamedTypeSpecifier', name: valueType } }, value });
    const property = (path: string) => ({ type: 'Property', path, source: { type: 'AliasRef', name: 'Patient' } });
    const dob = auditCql({ library: { statements: { def: [{ name: 'X', context: 'Patient', expression: { type: 'Equal', operand: [property('birthDate'), { type: 'Date', year: { value: 1981, type: 'Integer' }, month: { value: 3, type: 'Integer' }, day: { value: 4, type: 'Integer' } }] } }] } } });
    expect(dob.findings.map((f) => f.line)).toContain('exact_birth_date');
    expect(dob.findings.flatMap((f) => f.evidence).join(' ')).toMatch(/出生日期与精确日期直接比较/);
    const months = auditCql({ library: { statements: { def: [{ name: 'X', context: 'Patient', expression: { type: 'Greater', operand: [{ type: 'AgeInMonths', precision: 'Month' }, literal('Integer', 631)] } }] } } });
    expect(months.findings.flatMap((f) => f.evidence).join(' ')).toMatch(/AgeInMonths/);
    const typed = auditCql({ library: { statements: { def: [{ name: 'X', context: 'Patient', expression: { type: 'Equal', operand: [{ type: 'Property', path: 'birthDate', resultTypeName: '{http://hl7.org/fhir}FHIR.Patient', source: { type: 'SingletonFrom', operand: { type: 'Retrieve', dataType: { type: 'NamedTypeSpecifier', name: '{http://hl7.org/fhir}FHIR.Patient' } } } }, { type: 'DateTime', year: { value: 1970, type: 'Integer' }, month: { value: 1, type: 'Integer' }, day: { value: 2, type: 'Integer' }, timezoneOffset: { value: 0, type: 'Decimal' } }] } }] } } });
    expect(typed.findings.map((f) => f.line)).toContain('exact_birth_date');
  });

  it('catches identity matching by property path, by owner-less alias and by pinpoint literals', () => {
    const eq = (path: string, value: unknown, valueType = 'String') => ({ type: 'Equal', operand: [{ type: 'Property', path, source: { type: 'AliasRef', name: 'Patient' } }, { type: 'Literal', valueType: { name: `{urn:hl7-org:elm-types:r1}${valueType}` }, value }] });
    const library = (expression: unknown) => ({ library: { statements: { def: [{ name: 'Evil', context: 'Patient', expression }] } } });
    const byName = auditCql(library(eq('name.given', 'Xavier')));
    expect(byName.findings.map((f) => f.line)).toContain('identity_match');
    expect(byName.findings.flatMap((f) => f.evidence).join(' ')).toMatch(/按身份字段匹配：Patient\.name\.given/);
    const byPhone = auditCql(library(eq('telecom.value', 'call-me-on-this-line')));
    expect(byPhone.findings.flatMap((f) => f.evidence).join(' ')).toMatch(/Patient\.telecom\.value/);
    const typedOwner = auditCql(library({ type: 'Equal', operand: [{ type: 'Property', path: 'address.postalCode', source: { type: 'SingletonFrom', resultTypeName: '{http://hl7.org/fhir}FHIR.Patient', operand: { type: 'Retrieve', dataType: { type: 'NamedTypeSpecifier', name: '{http://hl7.org/fhir}FHIR.Patient' } } } }, { type: 'Literal', valueType: { name: '{urn:hl7-org:elm-types:r1}String' }, value: '100101' }] }));
    expect(typedOwner.findings.flatMap((f) => f.evidence)).toEqual(expect.arrayContaining([expect.stringMatching(/精确邮编/)]));
    const literals = auditCql(library({ type: 'And', operand: [eq('gender', 'someone@example.com'), eq('gender', '+86 138 0013 8000'), eq('gender', '100101')] }));
    const evidence = literals.findings.flatMap((f) => f.evidence).join(' ');
    expect(evidence).toMatch(/邮箱字面量：so\*\*\*@example\.com/);
    expect(evidence).toMatch(/电话号码字面量：\+86\*\*\*\*/);
    expect(evidence).toMatch(/精确邮编字面量：100101/);
    // The full email and number never reach the review report.
    expect(evidence).not.toContain('someone@example.com');
    expect(evidence).not.toContain('13800138000');
    // Clinical properties are fine.
    expect(auditCql(buildElmLibrary({ id: 'ok', conditions: [{ system: 'http://hl7.org/fhir/sid/icd-10', code: 'C34.9' }], ageMinYears: 40, ageMaxYears: 70, labs: [{ loinc: '33914-3', min: 60 }] })).findings).toEqual([]);
  });

  it('rejects an AND of ≥ 3 unlinked rare variants and ignores common markers, OR logic and linked sites', async () => {
    const me = await orgNow();
    const rare = (id: string, rsid: string) => ({ probe_id: id, probe_type: 'variant_exact' as const, gene_symbol: 'GENE', rsid });
    const fingerprint = reviewR3({ manifest: demand(me, { probes: [rare('p1', 'rs00000001'), rare('p2', 'rs00000002'), rare('p3', 'rs00000003')] }) });
    expect(fingerprint.outcome).toBe('reject');
    expect(fingerprint.reasons.join(' ')).toMatch(/以 AND 同时要求 3 个非连锁罕见位点（MAF < 0\.001）：构成基因指纹探测/);
    expect(fingerprint.details?.evidence).toEqual([expect.stringMatching(/rare_variant_fingerprint: p1, p2, p3/)]);
    expect(fingerprint.riskPoints).toBe(25);
    expect(reviewR3({ manifest: demand(me, { probes: [rare('p1', 'rs00000001'), rare('p2', 'rs00000002')] }) }).outcome).toBe('pass');
    expect(reviewR3({ manifest: demand(me, { probeLogic: 'OR', probes: [rare('p1', 'rs00000001'), rare('p2', 'rs00000002'), rare('p3', 'rs00000003')] }) }).outcome).toBe('pass');
    // Common ancestry / PGx markers are not rare.
    expect(Object.keys(COMMON_VARIANTS).length).toBeGreaterThan(40);
    const common = ['rs1426654', 'rs16891982', 'rs3827760'].map((rsid, i) => rare(`p${i}`, rsid));
    expect(reviewR3({ manifest: demand(me, { probes: common }) }).outcome).toBe('pass');
    // Negated probes and gene-level pathogenicity are not exact-genotype fingerprints.
    expect(reviewR3({ manifest: demand(me, { probes: [{ probe_id: 'n', probe_type: 'variant_exact', rsid: 'rs00000001', negate: true }, rare('p2', 'rs00000002'), rare('p3', 'rs00000003')] }) }).outcome).toBe('pass');
    // Two sites within 1 Mb on the same chromosome count once.
    const at = (id: string, chrom: string, pos: number) => ({ probe_id: id, probe_type: 'variant_exact' as const, chrom, pos_start: pos });
    const positions = (probe: { chrom?: string; pos_start?: number }) => ({ chrom: probe.chrom, pos: probe.pos_start });
    expect(unlinkedRareCount([at('a', '1', 1000), at('b', '1', 900_000), at('c', '2', 5000)], positions)).toEqual({ count: 2, ids: ['a', 'c'] });
    // Without positions nothing can be called linked: every probe counts.
    expect(unlinkedRareCount([at('a', '1', 1000), at('b', '1', 900_000)], () => undefined).count).toBe(2);
    expect(reviewR3({ manifest: demand(me, { probes: [at('a', '1', 1000), at('b', '1', 900_000), at('c', '2', 5000)] }) }).outcome).toBe('pass');
    expect(reviewR3({ manifest: demand(me, { probes: [at('a', '1', 1000), at('b', '1', 900_000), at('c', '2', 5000), at('d', '3', 5000)] }) }).outcome).toBe('reject');
    // A deployment can plug in a real frequency oracle (gnomAD).
    const oracle = () => ({ maf: 0.4, chrom: '1', pos: 1 });
    expect(reviewR3({ manifest: demand(me, { probes: [rare('p1', 'rs00000001'), rare('p2', 'rs00000002'), rare('p3', 'rs00000003')] }), frequencyOracle: oracle }).outcome).toBe('pass');
  });

  it('enforces the CQL size budget', () => {
    let expression: Record<string, unknown> = { type: 'Literal', valueType: { name: 'Boolean' }, value: true };
    for (let i = 0; i < 70; i += 1) expression = { type: 'Not', operand: expression };
    expect(auditCql({ library: { statements: { def: [{ name: 'Deep', context: 'Patient', expression }] } } }).findings.map((f) => f.line)).toEqual(['cql_budget']);
  });
});

describe('R4 — escrow coverage', () => {
  it('requires 1.25 × per-participant × funded participants to be locked by the same organisation', async () => {
    const me = await orgNow();
    const escrow = new Map<string, { commitment_id: string; org_id: string; locked_cents: number; created_at: string }>();
    const store = { escrow: { get: async (id: string) => escrow.get(id) } } as never;
    const manifest = (incentive: DemandManifest['value_proposition']['economic_incentive']) => demand(me, { incentive });
    expect(await reviewR4(manifest({ enabled: false }), store)).toMatchObject({ outcome: 'not_applicable' });
    expect((await reviewR4(manifest({ enabled: true }), store)).outcome).toBe('suspend');
    const incentive = { enabled: true as const, per_participant_usd_cents: 20000, max_participants_funded: 10, escrow_commitment_id: 'esc_demo_001' };
    const none = await reviewR4(manifest(incentive), store);
    expect(none).toMatchObject({ outcome: 'suspend', details: { required_cents: 250000, locked_cents: 0 } });
    escrow.set('esc_demo_001', { commitment_id: 'esc_demo_001', org_id: 'did:key:z6Mkother', locked_cents: 250000, created_at: '' });
    expect((await reviewR4(manifest(incentive), store)).reasons.join(' ')).toMatch(/属于其他机构/);
    escrow.set('esc_demo_001', { commitment_id: 'esc_demo_001', org_id: me.did, locked_cents: 249999, created_at: '' });
    expect((await reviewR4(manifest(incentive), store)).reasons.join(' ')).toMatch(/托管资金不足：已锁定 2499\.99 USD，需要 2500\.00 USD/);
    escrow.set('esc_demo_001', { commitment_id: 'esc_demo_001', org_id: me.did, locked_cents: 250000, created_at: '' });
    expect((await reviewR4(manifest(incentive), store)).outcome).toBe('pass');
    const mirror = await makeOrg({ org_type: 'public_trial_mirror' });
    expect((await reviewR4({ ...demand(mirror, { incentive }), publisher: { ...demand(mirror).publisher, org_type: 'public_trial_mirror' } }, store)).outcome).toBe('reject');
  });
});

describe('R5 — semantic similarity budget', () => {
  const now = new Date('2026-12-20T09:00:00Z');
  const keywords = ['nsclc', 'egfr', 'osimertinib', 'retrospective', 'asian', 'cohort', 'response', 'biomarker'];
  const series = async (me: TestOrg, id: string, ageMin: number, ageMax: number, extra: Partial<Parameters<typeof demand>[1]> = {}) => demand(me, { id, keywords, ageMin, ageMax, icd: 'C34.9', criteria: [{ type: 'inclusion', text: 'Adults with EGFR-mutant NSCLC' }, { type: 'exclusion', text: 'Prior osimertinib' }], ...extra });

  it('embeds text and diffs eligibility structurally', () => {
    expect(cosine(embed('egfr nsclc cohort'), embed('egfr nsclc cohort'))).toBeCloseTo(1, 9);
    expect(cosine(embed('egfr nsclc cohort'), embed('insomnia wearable sleep efficiency'))).toBeLessThan(0.2);
    expect(cosine(embed('睡眠 效率 失眠 随访'), embed('睡眠 效率 失访 随访'))).toBeGreaterThan(0.5);
  });

  it('freezes on "age 40–50 → 41–50" and returns exact duplicates; unrelated topics pass', async () => {
    const me = await orgNow();
    const first = await series(me, 'dmd_2026_probe_series_01', 40, 50);
    const tweak = await series(me, 'dmd_2026_probe_series_02', 41, 50);
    expect(structuralDiff(first, tweak)).toBe(1);
    const result = reviewR5({ manifest: tweak, history: [publishedRecord(me, first, 0)], now, windowDays: 30, semanticThreshold: 0.9, maxSimilarSubmissions: 20 });
    expect(result).toMatchObject({ rule: 'R5', outcome: 'freeze', freeze: true });
    expect(result.reasons.join(' ')).toMatch(/疑似差分\/交集探测：与 dmd_2026_probe_series_01 语义相似度 ≥ 0\.9 且仅微调 1 个条件/);
    expect(result.details?.most_similar).toEqual([expect.objectContaining({ demand_id: 'dmd_2026_probe_series_01', changed_conditions: 1 })]);

    const duplicate = await series(me, 'dmd_2026_probe_series_03', 40, 50);
    expect(reviewR5({ manifest: duplicate, history: [publishedRecord(me, first, 0)], now, windowDays: 30, semanticThreshold: 0.9, maxSimilarSubmissions: 20 })).toMatchObject({ outcome: 'return_for_edit', freeze: false });

    // Reworded prose above the semantic threshold does not hide a one-bound probe: the eligibility diff is what counts.
    const rewordedTweak = await series(me, 'dmd_2026_probe_series_05', 40, 51, { keywords: [...keywords, 'adenocarcinoma'] });
    const similarity = cosine(embed([...keywords, 'adenocarcinoma'].join(' ')), embed(keywords.join(' ')));
    expect(similarity).toBeGreaterThanOrEqual(0.9);
    expect(reviewR5({ manifest: rewordedTweak, history: [publishedRecord(me, first, 0)], now, windowDays: 30, semanticThreshold: 0.9, maxSimilarSubmissions: 20 })).toMatchObject({ outcome: 'freeze' });
    // A genuinely different study (well below the threshold) is left alone even though one bound moved.
    const farAway = await series(me, 'dmd_2026_probe_series_06', 40, 51, { keywords: ['insomnia', 'wearable', 'sleep', 'efficiency', 'actigraphy', 'cbti', 'chronotype', 'melatonin', 'fatigue'] });
    expect(cosine(embed(farAway.summary_markdown.en), embed(first.summary_markdown.en))).toBeLessThan(0.9);
    expect(reviewR5({ manifest: farAway, history: [publishedRecord(me, first, 0)], now, windowDays: 30, semanticThreshold: 0.9, maxSimilarSubmissions: 20 })).toMatchObject({ outcome: 'pass' });

    const other = demand(me, { id: 'dmd_2026_topic_cardio_01', icd: 'I10', ageMin: 30, ageMax: 80, keywords: ['hypertension', 'bp', 'control', 'ambulatory', 'monitoring'] });
    expect(reviewR5({ manifest: other, history: [publishedRecord(me, first, 0)], now, windowDays: 30, semanticThreshold: 0.9, maxSimilarSubmissions: 20 })).toMatchObject({ outcome: 'pass', freeze: false });
    // The same demand resubmitted under its own id is never compared with itself; drafts that never published do not count.
    expect(reviewR5({ manifest: first, history: [{ ...publishedRecord(me, first, 0), status: 'rejected' }], now, windowDays: 30, semanticThreshold: 0.9, maxSimilarSubmissions: 20 }).outcome).toBe('pass');
  });

  it('freezes a dense series of similar demands and honours an existing freeze', async () => {
    const me = await orgNow();
    const history = [0, 1, 2].map((i) => publishedRecord(me, demand(me, { id: `dmd_2026_dense_0${i + 1}`, keywords, ageMin: 30 + 5 * i, ageMax: 70 + 5 * i, icd: ['C34.9', 'C34.1', 'C34.2'][i!] }), i));
    const next = demand(me, { id: 'dmd_2026_dense_04', keywords, ageMin: 45, ageMax: 85, icd: 'C34.3' });
    const dense = reviewR5({ manifest: next, history, now, windowDays: 30, semanticThreshold: 0.9, maxSimilarSubmissions: 3 });
    expect(dense).toMatchObject({ outcome: 'freeze', freeze: true });
    expect(dense.reasons.join(' ')).toMatch(/30 天内已发布 3 条高度相似需求，超过阈值 3/);
    expect(reviewR5({ manifest: next, history, now, windowDays: 30, semanticThreshold: 0.9, maxSimilarSubmissions: 4 }).outcome).toBe('pass');
    const frozen = reviewR5({ manifest: demand(me), history: [], now, frozenUntil: '2026-12-23T09:00:00.000Z', windowDays: 30, semanticThreshold: 0.9, maxSimilarSubmissions: 20 });
    expect(frozen).toMatchObject({ outcome: 'freeze', freeze: false, details: { frozen_until: '2026-12-23T09:00:00.000Z' } });
    // Expired freezes and out-of-window history are ignored.
    expect(reviewR5({ manifest: demand(me), history: [{ ...publishedRecord(me, first_of(history).manifest, 0), created_at: '2026-01-01T00:00:00.000Z' }], now, frozenUntil: '2026-12-01T00:00:00.000Z', windowDays: 30, semanticThreshold: 0.9, maxSimilarSubmissions: 20 })).toMatchObject({ outcome: 'pass', details: { compared: 0 } });
  });

  it('collects the bounds of a compiled library', () => {
    const bounds = cqlBounds(buildElmLibrary({ id: 'b', conditions: [{ system: 'http://hl7.org/fhir/sid/icd-10', code: 'C34.9' }], ageMinYears: 40, ageMaxYears: 65, labs: [{ loinc: '33914-3', min: 60 }] }));
    expect(bounds.get('GreaterOrEqual')).toEqual(new Set(['40']));
    expect(bounds.get('LessOrEqual')).toEqual(new Set(['65']));
    expect(bounds.get('valueQuantity.value.value|GreaterOrEqual')).toEqual(new Set(['60']));
    expect(bounds.get('codes|Condition')).toEqual(new Set(['ICD10|C34.9']));
    expect(bounds.get('codes|Observation')).toEqual(new Set(['LOINC|33914-3']));
    // A unit-pinned lab range carries its unit as a bound of its own.
    const pinned = cqlBounds(buildElmLibrary({ id: 'u', conditions: [], labs: [{ loinc: '4548-4', max: 6.5, unit: '%' }] }));
    expect(pinned.get('valueQuantity.unit.value|Equivalent')).toEqual(new Set(['%']));
  });
});

const first_of = <T,>(items: T[]): T => items[0]!;

describe('R6 — Compute-to-Data audit', () => {
  const clipped = `import json\nDATA = json.load(open('input/data.json'))\nC = 1.0\ndef clipped_mean(values):\n    return sum(min(max(v, -C), C) for v in values) / max(len(values), 1)\nresult = {'mean_x1': clipped_mean([r['x1'] for r in DATA['records']]), 'mean_y': clipped_mean([r['y'] for r in DATA['records']]), 'count': len(DATA['records'])}\njson.dump(result, open('out/result.json', 'w'))\n`;

  it('audits scripts through the sidecar AST engine', async () => {
    const clean = await staticAudit(clipped, PY);
    expect(clean).toMatchObject({ ok: true, engine: 'ast', violations: [] });
    const evil = await staticAudit("import json, urllib.request, os\nopen('/etc/passwd').read()\nos.system('x')\neval('1')\nexec(open(__file__).read())\njson.dump({'a': __import__('socket')}, open('out/result.json', 'w'))\n", PY);
    expect(evil.engine).toBe('ast');
    expect(evil.violations.map((v) => v.rule).sort()).toEqual(expect.arrayContaining(['forbidden:network', 'forbidden:process', 'forbidden:dynamic-code', 'read_outside_view']));
    expect(evil.ok).toBe(false);
    // Without a working Python the regex audit still catches the obvious cases and says so.
    const fallback = await staticAudit("import urllib.request\n", { pythonPath: '/nonexistent/python', sidecarSrcDir: PY.sidecarSrcDir });
    expect(fallback).toMatchObject({ engine: 'regex', ok: false });
    expect(fallback.error).toMatch(/AST audit unavailable/);
    expect(fallback.violations.map((v) => v.rule)).toContain('forbidden:network');
  }, 120_000);

  it('dry-runs on neighbouring datasets: clipped output passes, an unclipped mean is caught by its sensitivity', async () => {
    const ok = await dryRun(clipped, { maxOutputBytes: 4096, clipBound: 1 }, PY);
    expect(ok).toMatchObject({ ran: true, ok: true, reasons: [] });
    expect(ok.details['file_enforcement']).not.toBe('none');
    expect(ok.details['network_backend']).toBe('seatbelt');
    expect(Number(ok.details['max_output_delta'])).toBeLessThanOrEqual(1);
    expect(Number(ok.details['max_output_delta'])).toBeGreaterThan(0);
    // A mean that does not clip moves by ~1e6·C / N = 500 with C = 1, N = 2000.
    const unclipped = await dryRun(clipped.replace('clipped_mean([r[\'x1\'] for r in DATA[\'records\']])', "sum(r['x1'] for r in DATA['records']) / len(DATA['records'])"), { maxOutputBytes: 4096, clipBound: 1 }, PY);
    expect(unclipped.ok).toBe(false);
    expect(unclipped.reasons.join(' ')).toMatch(/单条记录变化使输出移动 500\.0+，超过声明的裁剪界 C=1/);
    // A per-record row dump is too big and too granular.
    const dump = await dryRun(`import json\nDATA = json.load(open('input/data.json'))\njson.dump({'rows': DATA['records'], 'blob': 'x' * 5000}, open('out/result.json', 'w'))\n`, { maxOutputBytes: 4096, clipBound: 1 }, PY);
    expect(dump.reasons.join(' ')).toMatch(/超过 max_output_bytes/);
    expect(dump.reasons.join(' ')).toMatch(/长字符串（5000 字符）/);
    expect(dump.reasons.join(' ')).toMatch(/输出包含 8001 个字段，超过 256/);
    // Non-numeric output that depends on one record (a label leaking the outlier) is rejected.
    const label = await dryRun(`import json\nDATA = json.load(open('input/data.json'))\njson.dump({'flag': 'outlier' if DATA['records'][0]['x1'] > 100 else 'normal'}, open('out/result.json', 'w'))\n`, { maxOutputBytes: 4096, clipBound: 1 }, PY);
    expect(label.reasons.join(' ')).toMatch(/非数值输出不得依赖单条记录/);
    // No network, no writes outside out/, no escape.
    const network = await dryRun("import json, urllib.request\nurllib.request.urlopen('https://example.invalid/')\njson.dump({'ok': 1}, open('out/result.json', 'w'))\n", { maxOutputBytes: 4096, clipBound: 1 }, PY);
    expect(network.ok).toBe(false);
    const missing = await dryRun('print("nothing written")\n', { maxOutputBytes: 4096, clipBound: 1 }, PY);
    expect(missing.reasons.join(' ')).toMatch(/未写出 out\/result\.json/);
    const crashing = await dryRun('raise SystemExit(3)\n', { maxOutputBytes: 4096, clipBound: 1 }, PY);
    expect(crashing.reasons.join(' ')).toMatch(/退出码 3/);
  }, 300_000);

  it('ties the script to its hash, flags a missing sandbox and adds the dry-run verdict', async () => {
    const me = await orgNow();
    const compute = (script: string | undefined, declared: string, dryRunEnabled = true) => reviewR6(demand(me, { scenario: 'D_compute', schema: { fhir_resource_types: ['Observation'], compute_package: { container_image_digest: 'sha256:' + 'b'.repeat(64), script_sha256: declared, max_output_bytes: 4096 } } }), { compute_script: script, dp_clip_bound: 1 }, { ...PY, sandboxDryRun: dryRunEnabled });
    expect(await reviewR6(demand(me), {}, PY)).toMatchObject({ rule: 'R6', outcome: 'not_applicable' });
    expect((await compute(undefined, 'c'.repeat(64))).reasons.join(' ')).toMatch(/必须随附 compute_script/);
    const mismatch = await compute(clipped, 'f'.repeat(64));
    expect(mismatch.outcome).toBe('reject');
    expect(mismatch.reasons.join(' ')).toMatch(/脚本哈希不一致/);
    const good = await compute(clipped, sha256Hex(clipped));
    expect(good).toMatchObject({ outcome: 'pass', reasons: [], manualFlags: [] });
    expect(good.details).toMatchObject({ audit_engine: 'ast', dp_clip_bound: 1 });
    const disabled = await compute(clipped, sha256Hex(clipped), false);
    expect(disabled).toMatchObject({ outcome: 'pass' });
    expect(disabled.manualFlags.join(' ')).toMatch(/未执行沙箱试跑/);
    expect(verdictOf([disabled], disabled.manualFlags)).toBe('pending_review');
  }, 300_000);
});

describe('compile-cql', () => {
  it('splits inclusion and exclusion prose and compiles deterministic, auditable ELM', () => {
    const text = 'Inclusion Criteria:\n- Adults aged 40 to 65 years with non-small cell lung cancer\n- EGFR mutation positive\n- ECOG performance status 0-1\nExclusion Criteria:\n- Prior chemotherapy within 6 months\n- Known brain metastases\n';
    expect(splitCriteria(text).map((c) => c.type)).toEqual(['inclusion', 'inclusion', 'inclusion', 'exclusion', 'exclusion']);
    const compiled = compileNaturalLanguage({ natural_language: text, scenario_type: 'A_trial', id: 'nsclc' });
    const defs = (compiled.stage1_cql_elm.library as { statements: { def: Array<{ name: string; expression: Record<string, unknown> }> } }).statements.def;
    expect(defs.map((d) => d.name)).toEqual(['Patient', 'AgeAtStart', 'InAgeBand', 'MatchesSex', 'HasIncludedCondition', 'MeetsInclusionCriteria', 'MeetsExclusionCriteria', 'MeetsAllCriteria']);
    expect(JSON.stringify(defs.find((d) => d.name === 'InAgeBand')!.expression)).toMatch(/"value":"40"/);
    expect(JSON.stringify(defs.find((d) => d.name === 'InAgeBand')!.expression)).toMatch(/"value":"65"/);
    expect(JSON.stringify(compiled.stage1_cql_elm)).toContain('C34.9');
    expect(compiled.stage1_omics_probes).toEqual({ logic_operator: 'AND', clauses: [{ probe_id: 'probe_1', probe_type: 'gene_pathogenic', gene_symbol: 'EGFR' }] });
    expect(compiled.stage2_llm_criteria.map((c) => c.type)).toEqual(['inclusion', 'inclusion', 'inclusion', 'exclusion', 'exclusion']);
    expect(compiled.unparsed).toEqual([expect.stringContaining('ECOG'), expect.stringContaining('chemotherapy'), expect.stringContaining('brain metastases')]);
    expect(auditCompiled(compiled)).toEqual({ rejected: [], manual: [] });
    // What was not understood is listed rather than guessed; nothing leaves without the author seeing it.
    expect(compiled.warnings).toEqual([]);
  });

  it('handles Chinese prose, labs, sex, a narrow band warning and empty input', () => {
    const compiled = compileNaturalLanguage({ natural_language: '纳入标准：\n- 年龄 18 岁到 60 岁的 2 型糖尿病患者\n- HbA1c < 7.5%\n排除标准：\n- 妊娠', id: 'dm' });
    expect(JSON.stringify(compiled.stage1_cql_elm)).toContain('E11.9');
    expect(JSON.stringify(compiled.stage1_cql_elm)).toContain('4548-4');
    const narrow = compileNaturalLanguage({ natural_language: 'Inclusion Criteria:\n- Age 10 to 12 years with asthma', id: 'paeds' });
    expect(narrow.warnings.join(' ')).toMatch(/年龄区间 \[10, 12\] 跨度不足 5 岁/);
    const empty = compileNaturalLanguage({ natural_language: ' ', id: 'empty' });
    expect(empty.warnings.join(' ')).toMatch(/未能从文本中识别任何结构化条件/);
    const female = compileNaturalLanguage({ natural_language: 'Inclusion Criteria:\n- Postmenopausal women with breast cancer', id: 'bc' });
    expect(JSON.stringify(female.stage1_cql_elm)).toMatch(/"value":"female"/);
  });

  it('infers a sex restriction only from wording that restricts, never from a precaution or a both-sexes phrase', () => {
    for (const [sentence, expected] of [
      ['Postmenopausal women with breast cancer', 'female'],
      ['Women only.', 'female'],
      ['Must be female.', 'female'],
      ['Female participants aged 18 to 65 years', 'female'],
      ['Females are eligible.', 'female'],
      ['女性，年龄 18-60 岁', 'female'],
      ['Men only', 'male'],
      ['Must be male.', 'male'],
      ['Male participants aged 18 to 65 years', 'male'],
      ['男性患者', 'male'],
      ['Males or non-pregnant females presenting with cholecystitis, biliary colic or gallstone pancreatitis.', undefined],
      ['Men and women aged 18-95.', undefined],
      ['Adults of either sex.', undefined],
      ['Participants of reproductive potential must agree to protocol-defined contraception requirements; women of childbearing potential must have negative pregnancy testing.', undefined],
      ['Positive pregnancy test.', undefined],
      ['女性和男性均可参加', undefined],
      ['男女不限', undefined],
      ['Adults aged 18 to 65 years.', undefined],
    ] as const) {
      expect(isSexRestriction(sentence), sentence).toBe(expected);
    }
    // A record that reads as female-only to a naive word match is open to both sexes.
    const precaution = compileNaturalLanguage({ natural_language: 'Inclusion Criteria:\n- Adults aged 18 to 65 years.\n- Women of childbearing potential must have negative pregnancy testing.', id: 'precaution' });
    expect(JSON.stringify(precaution.stage1_cql_elm)).not.toMatch(/"value":"female"/);
    // Contradictory wording is not guessed at: no sex condition and a warning for the human.
    const contradictory = compileNaturalLanguage({ natural_language: 'Inclusion Criteria:\n- Postmenopausal women\n- Men only', id: 'mixed' });
    expect(JSON.stringify(contradictory.stage1_cql_elm)).not.toMatch(/"value":"(fe)?male"/);
    expect(contradictory.warnings.join(' ')).toMatch(/仅限女性与仅限男性/);
    expect(contradictory.unparsed).toEqual([]);
  });
});
