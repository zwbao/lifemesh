import { describe, expect, it } from 'vitest';
import { canonicalJson, sha256 } from '@lifemesh/dsh-health-core/crypto';
import type { DemandManifest } from '@lifemesh/dsh-health-core/contracts';
import { validateManifestDraft } from '@lifemesh/blind-relay/review/schema';
import { blockingIssues, compileTrial, demandIdFor, MIRROR_ORG_TYPE, registryUrl, type MirrorIdentity } from './compile.ts';
import type { CtGovStudy } from './ctgov.ts';
import { fixture } from './test-registry.ts';

const sad = fixture<CtGovStudy>('NCT07931703.json');
const gallbladder = fixture<CtGovStudy>('NCT07222527.json');
const maleOnly = fixture<CtGovStudy>('NCT06867107.json');
const stopped = fixture<CtGovStudy>('NCT03827486.json');

const identity: MirrorIdentity = {
  orgId: 'did:key:z6MkhaXingNonRandomPlaceholderForTestsOnly1234',
  orgName: 'LifeMesh Public Trial Mirror',
  kybTrustGrade: 'B',
  hpkePublicKey: 'A'.repeat(43),
  dapLeaderUrl: 'https://dap-leader.lifemesh.org',
  dapHelperUrl: 'https://dap-helper.lifemesh.org',
  privacyPassIssuerKeyId: 'issuer_2026',
};

const hex = (bytes: Uint8Array): string => Buffer.from(bytes).toString('hex');

describe('registry record → Demand Manifest', () => {
  it('compiles a recruiting trial into a schema-valid mirror demand', () => {
    const { manifest, analysis } = compileTrial(sad, identity);
    expect(validateManifestDraft(manifest)).toEqual([]);
    expect(manifest.demand_id).toMatch(/^dmd_2026_nct07931703_[0-9a-f]{8}$/);
    expect(manifest.scenario_type).toBe('A_trial');
    expect(manifest.publisher).toMatchObject({ org_id: identity.orgId, org_name: identity.orgName, org_type: MIRROR_ORG_TYPE, kyb_trust_grade: 'B', registry_id: 'NCT07931703' });
    // Provenance: the attestation hashes the exact record every number was derived from, and points at it.
    expect(manifest.publisher.ethics_attestation.dua_sha256).toBe(hex(sha256(canonicalJson(sad.protocolSection))));
    expect(manifest.publisher.ethics_attestation.dua_url).toBe(registryUrl('NCT07931703'));
    // The mirror never pays and never promises results.
    expect(manifest.value_proposition.economic_incentive).toEqual({ enabled: false });
    expect(manifest.value_proposition.return_of_results.promised).toBe(false);
    expect(manifest.crypto).toMatchObject({ recipient_hpke_x25519_pubkey: identity.hpkePublicKey, dap_task_id: 'trial_nct07931703', privacy_pass_issuer_key_id: 'issuer_2026' });
    expect(manifest.requested_data_schema).toEqual({ fhir_resource_types: ['Condition', 'Observation', 'Patient', 'MedicationStatement'], deidentification_preset: 'hipaa_safe_harbor', retention_days: 30 });
    expect(manifest.created_at).toBe('2026-12-18T00:00:00.000Z');
    // Sites come from the registry's locations with ISO country codes.
    const preference = manifest.location_preference!;
    expect(preference.delivery_mode).toBe('hybrid_sites');
    const sites = preference.delivery_mode === 'hybrid_sites' ? preference.preferred_sites ?? [] : [];
    expect(sites.length).toBeGreaterThan(5);
    expect(sites.every((site) => /^[A-Z]{2}$/.test(site.country_iso2))).toBe(true);
    expect(sites[0]).toMatchObject({ city: 'Phoenix', country_iso2: 'US' });
    // Stage 1: the registry's structured age band, and the condition from the conditions module as understood from the prose.
    expect(analysis.ageBand).toEqual([18, 65]);
    // The registry says ALL, and the only mention of women is a contraception precaution: no sex condition.
    expect(analysis).not.toHaveProperty('sex');
    expect(manifest.eligibility.stage1_cql_elm).toMatchObject({ library: { identifier: { id: 'LifeMesh_NCT07931703', version: '1.0.0' } } });
    const statements = (manifest.eligibility.stage1_cql_elm as { library: { statements: { def: Array<{ name: string }> } } }).library.statements.def.map((d) => d.name);
    expect(statements).toEqual(expect.arrayContaining(['Patient', 'AgeAtStart', 'InAgeBand', 'MatchesSex', 'MeetsInclusionCriteria', 'MeetsExclusionCriteria', 'MeetsAllCriteria']));
    // Stage 2: the registry's own inclusion and exclusion sentences, numbered and weighted.
    const criteria = manifest.eligibility.stage2_llm_criteria;
    expect(criteria.length).toBeGreaterThan(15);
    expect(criteria.filter((c) => c.type === 'inclusion')).toHaveLength(10);
    expect(criteria.filter((c) => c.type === 'exclusion').length).toBeGreaterThan(5);
    expect(criteria[0]).toMatchObject({ criterion_id: 'inc_01', type: 'inclusion', mandatory: true, weight: 1 });
    expect(criteria[0]!.text).toContain('Adults aged 18 to 65 years');
    const firstExclusion = criteria.find((c) => c.type === 'exclusion')!;
    expect(firstExclusion.text).toContain('Current primary psychiatric disorder other than SAD');
    expect(criteria.every((c) => c.text.length <= 500 && c.weight >= 0.1 && c.weight <= 1)).toBe(true);
    expect(analysis.criteria).toBe(criteria.length);
    expect(analysis.probes).toBe(manifest.eligibility.stage1_omics_probes.clauses.length);
    expect(manifest.summary_markdown.en).toContain('ClinicalTrials.gov NCT07931703');
    expect(manifest.summary_markdown.en).toContain('- Status: RECRUITING');
    expect(manifest.summary_markdown.en).toContain('No payment is offered');
    expect(manifest.title.en.length).toBeLessThanOrEqual(160);
  });

  it('is deterministic: the same record compiles to the same eligibility, id and provenance hash', () => {
    const first = compileTrial(gallbladder, identity).manifest;
    const second = compileTrial(structuredClone(gallbladder), identity).manifest;
    expect(second.demand_id).toBe(first.demand_id);
    expect(second.eligibility).toEqual(first.eligibility);
    expect(second.publisher).toEqual(first.publisher);
    expect(second.summary_markdown).toEqual(first.summary_markdown);
    expect(second.location_preference).toEqual(first.location_preference);
    expect(validateManifestDraft(first)).toEqual([]);
    expect(first.eligibility.stage2_llm_criteria.some((c) => c.text.includes('cholecystitis'))).toBe(true);
  });

  it('gives a new registry version a new demand id', () => {
    const revised = structuredClone(sad);
    revised.protocolSection.statusModule.lastUpdatePostDateStruct = { date: '2026-12-19', type: 'ACTUAL' };
    expect(demandIdFor(sad)).not.toBe(demandIdFor(revised));
    expect(demandIdFor(revised)).toMatch(/^dmd_2026_nct07931703_[0-9a-f]{8}$/);
    const nextYear = structuredClone(sad);
    nextYear.protocolSection.statusModule.lastUpdatePostDateStruct = { date: '2027-01-02', type: 'ACTUAL' };
    expect(demandIdFor(nextYear)).toMatch(/^dmd_2027_nct07931703_[0-9a-f]{8}$/);
    expect(compileTrial(revised, identity).manifest.created_at).toBe('2026-12-19T00:00:00.000Z');
  });

  it('takes sex and age from the structured registry fields', () => {
    const { analysis, manifest } = compileTrial(maleOnly, identity);
    expect(analysis.sex).toBe('male');
    expect(analysis.ageBand).toEqual([16, 40]);
    expect(validateManifestDraft(manifest)).toEqual([]);
    // "Males or non-pregnant females" with sex ALL is not a restriction either.
    expect(compileTrial(gallbladder, identity).analysis).not.toHaveProperty('sex');
    const noLocations = structuredClone(gallbladder);
    noLocations.protocolSection.contactsLocationsModule = {};
    expect(compileTrial(noLocations, identity).manifest.location_preference).toEqual({ delivery_mode: 'fully_remote_global' });
  });

  it('reports stopped and unparseable records as blocking issues instead of throwing', () => {
    expect(blockingIssues(sad)).toEqual([]);
    expect(blockingIssues(stopped).map((i) => i.reason)).toEqual([expect.stringMatching(/status TERMINATED is not open for recruitment/)]);
    const broken = { protocolSection: { statusModule: { overallStatus: 'RECRUITING' } } } as unknown as CtGovStudy;
    expect(blockingIssues(broken)).toEqual([{ nctId: '?', reason: 'record has no NCT id' }]);
    const untitled = structuredClone(sad) as unknown as { protocolSection: Record<string, unknown> };
    delete untitled.protocolSection['eligibilityModule'];
    expect(blockingIssues(untitled as unknown as CtGovStudy)).toEqual([]);
    const noCriteria = compileTrial(untitled as unknown as CtGovStudy, identity);
    expect(noCriteria.analysis.stage1Empty).toBe(true);
    expect(noCriteria.manifest.eligibility.stage2_llm_criteria).toEqual([]);
    expect(validateManifestDraft(noCriteria.manifest as DemandManifest)).toEqual([]);
  });

  it('accepts relay-compiled overrides for stage 2 and the omics probes', () => {
    const overrides: NonNullable<Parameters<typeof compileTrial>[2]> = {
      stage2: [{ criterion_id: '', type: 'inclusion' as const, text: ' Adults 18–65 with social anxiety disorder ', weight: 0.8, mandatory: true }, { criterion_id: '', type: 'exclusion' as const, text: '   ', weight: 1, mandatory: true }],
      probes: [{ probe_id: 'probe_7', probe_type: 'gene_pathogenic', gene_symbol: 'BRCA1' }, { probe_id: 'probe_8', probe_type: 'variant_exact', gene_symbol: 'BRAF', hgvs_p_list: ['p.Val600Glu'] }],
    };
    const { manifest, analysis } = compileTrial(sad, identity, overrides);
    expect(manifest.eligibility.stage2_llm_criteria).toEqual([{ criterion_id: 'inc_01', type: 'inclusion', text: 'Adults 18–65 with social anxiety disorder', weight: 0.8, mandatory: true }]);
    expect(analysis.probes).toBe(2);
    // The mirror renumbers every probe so ids stay contiguous whatever the relay returned.
    expect(manifest.eligibility.stage1_omics_probes).toEqual({
      logic_operator: 'AND',
      clauses: [{ probe_id: 'probe_1', probe_type: 'gene_pathogenic', gene_symbol: 'BRCA1' }, { probe_id: 'probe_2', probe_type: 'variant_exact', gene_symbol: 'BRAF', hgvs_p_list: ['p.Val600Glu'] }],
    });
    expect(validateManifestDraft(manifest)).toEqual([]);
  });
});
