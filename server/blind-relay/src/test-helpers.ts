/** Shared fixtures for the relay tests: organisations, signed manifests, portal request signing. */
import { randomBytes, randomUUID } from 'node:crypto';
import { canonicalJson, didKeyFromEd25519, ed25519KeyPairFromSeed, ed25519Sign, ed25519ToBase64Url, toBase64Url, utf8 } from '@lifemesh/dsh-health-core/crypto';
import { generateHpkeKeyPair, hpkePublicKeyToBase64Url } from '@lifemesh/dsh-health-core/crypto';
import { buildElmLibrary } from '@lifemesh/dsh-health-core/util';
import type { DemandManifest, DemandScenarioType, KybTrustGrade, OmicsProbeClause, OrgType } from '@lifemesh/dsh-health-core/contracts';
import type { Hono } from 'hono';

/** The app shape `buildApp` returns (its handlers read `rawBody` and `orgId` from the context). */
export type RelayApp = Hono<{ Variables: { rawBody: string; orgId: string } }>;
import { portalSigningBytes, PORTAL_HEADERS } from './signing.ts';
import type { RelayRuntime } from './relay.ts';
import type { OrgRecord, SubmissionEnvelope, SubmissionRecord } from './store/types.ts';

export const DUA_SHA = 'a'.repeat(64);

export interface TestOrg {
  seed: Uint8Array;
  did: string;
  hpke: Awaited<ReturnType<typeof generateHpkeKeyPair>>;
  org_name: string;
  org_type: OrgType;
  grade: KybTrustGrade;
  registry_id?: string;
}

export async function makeOrg(partial: Partial<TestOrg> = {}): Promise<TestOrg> {
  const seed = new Uint8Array(randomBytes(32));
  return {
    seed,
    did: didKeyFromEd25519(ed25519KeyPairFromSeed(seed).publicKeyBytes),
    hpke: await generateHpkeKeyPair(),
    org_name: 'Global Oncology Research Consortium',
    org_type: 'research_institute',
    grade: 'A',
    ...partial,
  };
}

export function sign(org: TestOrg, message: Uint8Array): string {
  return toBase64Url(ed25519Sign(org.seed, message));
}

export function orgPayload(org: TestOrg) {
  return {
    org_id: org.did,
    org_name: org.org_name,
    org_type: org.org_type,
    kyb_trust_grade: org.grade,
    hpke_x25519_pubkey: hpkePublicKeyToBase64Url(org.hpke.publicKeyRaw),
    ...(org.registry_id ? { registry_id: org.registry_id } : {}),
    ethics_attestation: { irb_or_ec_id: 'IRB-2026-0412', issuing_board: 'Central Ethics Committee', dua_sha256: DUA_SHA, dua_url: 'https://example.org/dua.pdf' },
    contact: 'research@example.org',
  };
}

export function manifestDraft(org: TestOrg, overrides: Partial<DemandManifest> = {}): DemandManifest {
  return {
    manifest_version: '1.0.0',
    demand_id: 'dmd_2026_nsclc_cohort_01',
    created_at: new Date().toISOString(),
    expires_at: new Date(Date.now() + 30 * 86_400_000).toISOString(),
    publisher: {
      org_id: org.did,
      org_name: org.org_name,
      org_type: org.org_type,
      kyb_trust_grade: org.grade,
      ...(org.registry_id ? { registry_id: org.registry_id } : {}),
      ethics_attestation: { irb_or_ec_id: 'IRB-2026-0412', issuing_board: 'Central Ethics Committee', dua_sha256: DUA_SHA, dua_url: 'https://example.org/dua.pdf' },
    },
    scenario_type: 'B_rwd',
    title: { en: 'Multi-centre EGFR cohort multi-omics study', zh: '多中心 EGFR 队列多组学研究' },
    summary_markdown: { en: 'Retrospective multi-omics study of NSCLC patients with EGFR mutations; targeted sequencing regions are requested.' },
    location_preference: { delivery_mode: 'fully_remote_global' },
    min_provenance_tier: 'Tier2',
    eligibility: {
      stage1_cql_elm: buildElmLibrary({ id: 'egfr', conditions: [{ system: 'http://hl7.org/fhir/sid/icd-10', code: 'C34.9' }], ageMinYears: 40, ageMaxYears: 75 }),
      stage1_omics_probes: { logic_operator: 'AND', clauses: [{ probe_id: 'p1', probe_type: 'gene_pathogenic', gene_symbol: 'EGFR' }] },
      stage2_llm_criteria: [
        { criterion_id: 'inc_01', type: 'inclusion', text: 'Histologically confirmed non-small cell lung cancer', weight: 1, mandatory: true },
        { criterion_id: 'exc_01', type: 'exclusion', text: 'Prior EGFR inhibitor therapy within 30 days', weight: 1, mandatory: true },
      ],
    },
    requested_data_schema: {
      fhir_resource_types: ['Condition', 'Observation', 'Patient'],
      deidentification_preset: 'hipaa_safe_harbor',
      retention_days: 90,
      omics_slice_spec: { mode: 'targeted_vcf_regions', regions_grch38: ['chr7:55019017-55211628'], strip_vcf_sample_headers: true },
    },
    value_proposition: {
      clinical_benefit_summary: 'Feasibility of a real-world EGFR cohort',
      economic_incentive: { enabled: false },
      return_of_results: { promised: true, description: 'Cohort percentile report', estimated_days: 30 },
    },
    crypto: { recipient_hpke_x25519_pubkey: hpkePublicKeyToBase64Url(org.hpke.publicKeyRaw), dap_task_id: 'task_demo', dap_leader_url: 'https://dap-leader.lifemesh.org', dap_helper_url: 'https://dap-helper.example.org', privacy_pass_issuer_key_id: 'issuer_2026', platform_ed25519_signature: '' },
    transparency_proof: { log_id: '', leaf_index: 0, tree_size: 1, signed_tree_head: '', inclusion_audit_path: [] },
    ...overrides,
  };
}

export function envelopeOf(org: TestOrg, manifest: DemandManifest, extra: Record<string, unknown> = {}) {
  const { transparency_proof: _proof, ...signed } = manifest;
  void _proof;
  return { manifest, org_signature: sign(org, canonicalJson(manifest)), ...extra };
}

/** Sends a portal request the way an organisation's client does. */
export async function portal(app: RelayApp, org: TestOrg, method: string, path: string, body?: unknown, headers: Record<string, string> = {}): Promise<Response> {
  const raw = body === undefined ? '' : JSON.stringify(body);
  const timestamp = new Date().toISOString();
  const nonce = randomBytes(16).toString('hex');
  const signature = toBase64Url(ed25519Sign(org.seed, portalSigningBytes(method, path, raw, timestamp, nonce)));
  return app.request(path, {
    method,
    headers: { 'content-type': 'application/json', [PORTAL_HEADERS.org]: org.did, [PORTAL_HEADERS.timestamp]: timestamp, [PORTAL_HEADERS.nonce]: nonce, [PORTAL_HEADERS.signature]: signature, ...headers },
    ...(body === undefined ? {} : { body: raw }),
  });
}

export async function admin(app: RelayApp, runtime: RelayRuntime, method: string, path: string, body?: unknown): Promise<Response> {
  return app.request(path, { method, headers: { 'content-type': 'application/json', authorization: `Bearer ${runtime.config.adminToken}` }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
}

/** Registers an organisation through the KYB route and returns its org id. */
export async function registerOrg(app: RelayApp, org: TestOrg): Promise<{ status: string }> {
  const payload = orgPayload(org);
  const response = await app.request('/v1/portal/orgs/kyb', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ org: payload, kyb_signature: sign(org, canonicalJson(payload)) }) });
  if (!response.ok) throw new Error(`kyb failed: ${response.status} ${await response.text()}`);
  return (await response.json()) as { status: string };
}

/** The organisation as the relay stores it after KYB. */
export function orgRecord(org: TestOrg): OrgRecord {
  return {
    org_id: org.did,
    org_name: org.org_name,
    org_type: org.org_type,
    kyb_trust_grade: org.grade,
    did_public_key: ed25519ToBase64Url(ed25519KeyPairFromSeed(org.seed).publicKeyBytes),
    hpke_x25519_pubkey: hpkePublicKeyToBase64Url(org.hpke.publicKeyRaw),
    ...(org.registry_id ? { registry_id: org.registry_id } : {}),
    ethics_attestation: ethics(),
    status: 'verified',
    risk_points: 0,
    created_at: new Date().toISOString(),
  };
}

const ethics = () => ({ irb_or_ec_id: 'IRB-2026-0412', issuing_board: 'Central Ethics Committee', dua_sha256: DUA_SHA, dua_url: 'https://example.org/dua.pdf' });

let demandCounter = 0;

export interface DemandSpec {
  /** `dmd_2026_…`; defaults to a fresh unique id. */
  id?: string;
  scenario?: DemandScenarioType;
  /** Words that make this demand's text unique (R5 embeds the title, summary and criteria). */
  keywords?: string[];
  icd?: string;
  ageMin?: number;
  ageMax?: number;
  sex?: 'male' | 'female';
  criteria?: Array<{ type: 'inclusion' | 'exclusion'; text: string }>;
  probes?: OmicsProbeClause[];
  probeLogic?: 'AND' | 'OR';
  /** Replaces the builder output entirely (hand-written ELM for audit tests). */
  elm?: Record<string, unknown>;
  schema?: Partial<DemandManifest['requested_data_schema']>;
  incentive?: DemandManifest['value_proposition']['economic_incentive'];
  registryId?: string;
}

const baseSchema = (): DemandManifest['requested_data_schema'] => ({ fhir_resource_types: ['Condition', 'Observation', 'Patient'], deidentification_preset: 'hipaa_safe_harbor', retention_days: 90 });

/** A clean, publishable demand whose text shares no vocabulary with any other demand built here. */
export function demand(org: TestOrg, spec: DemandSpec = {}): DemandManifest {
  const n = (demandCounter += 1);
  const words = spec.keywords ?? [`topic${n}`, `cohort${n}`, `arm${n}`, `site${n}`, `wave${n}`];
  const text = words.join(' ');
  const criteria = spec.criteria ?? [{ type: 'inclusion' as const, text: `${text} enrolled participants` }];
  return {
    manifest_version: '1.0.0',
    demand_id: spec.id ?? `dmd_2026_${randomUUID().replaceAll('-', '').slice(0, 20)}`,
    created_at: new Date().toISOString(),
    expires_at: new Date(Date.now() + 30 * 86_400_000).toISOString(),
    publisher: { org_id: org.did, org_name: org.org_name, org_type: org.org_type, kyb_trust_grade: org.grade, ...(org.registry_id || spec.registryId ? { registry_id: spec.registryId ?? org.registry_id } : {}), ethics_attestation: ethics() },
    scenario_type: spec.scenario ?? 'B_rwd',
    title: { en: `${text} registry review` },
    summary_markdown: { en: `Retrospective chart review of ${text}. Only the listed resource types leave the vault.` },
    location_preference: { delivery_mode: 'fully_remote_global' },
    min_provenance_tier: 'Tier2',
    eligibility: {
      stage1_cql_elm: spec.elm ?? buildElmLibrary({ id: `demand${n}`, conditions: spec.icd ? [{ system: 'http://hl7.org/fhir/sid/icd-10', code: spec.icd }] : [], ageMinYears: spec.ageMin, ageMaxYears: spec.ageMax, sex: spec.sex }),
      stage1_omics_probes: { logic_operator: spec.probeLogic ?? 'AND', clauses: spec.probes ?? [] },
      stage2_llm_criteria: criteria.map((criterion, index) => ({ criterion_id: `${criterion.type === 'inclusion' ? 'inc' : 'exc'}_${String(index + 1).padStart(2, '0')}`, ...criterion, weight: 1, mandatory: true })),
    },
    requested_data_schema: { ...baseSchema(), ...spec.schema },
    value_proposition: {
      clinical_benefit_summary: `Evidence on ${words[0]}.`,
      economic_incentive: spec.incentive ?? { enabled: false },
      return_of_results: { promised: false },
    },
    crypto: { recipient_hpke_x25519_pubkey: hpkePublicKeyToBase64Url(org.hpke.publicKeyRaw), dap_task_id: `task_${n}`, dap_leader_url: 'https://dap-leader.lifemesh.org', dap_helper_url: 'https://dap-helper.example.org', privacy_pass_issuer_key_id: 'issuer_2026', platform_ed25519_signature: '' },
    transparency_proof: { log_id: '', leaf_index: 0, tree_size: 1, signed_tree_head: '', inclusion_audit_path: [] },
  };
}

/** A submission record as the store would hold it once published. */
export function publishedRecord(org: TestOrg, manifest: DemandManifest, leafIndex: number): SubmissionRecord {
  const now = new Date().toISOString();
  const envelope: Omit<SubmissionEnvelope, 'manifest'> = { org_signature: '' };
  return { submission_id: `sub_${leafIndex}`, demand_id: manifest.demand_id, org_id: manifest.publisher.org_id, manifest, envelope, status: 'published', review: null, created_at: now, updated_at: now, leaf_index: leafIndex, published_at: now };
}

export { utf8 };
