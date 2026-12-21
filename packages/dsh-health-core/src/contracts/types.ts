/**
 * LifeMesh shared domain types — the contract every Cordis sub-plugin programs against.
 *
 * The first block mirrors docs/05 §2 verbatim (the PRD's "共享领域核心类型定义"). The
 * remaining blocks add the wire-level types the detailed specs define elsewhere
 * (Demand Manifest, local policy, consent scenarios, sidecar RPC) so that all eight
 * plugins, the CLI and the web UI share one source of truth.
 */

// ============================================================================
// docs/05 §2 — shared domain core types
// ============================================================================

export type ProvenanceTier = 'Tier1' | 'Tier2' | 'Tier3';
export type ScenarioType = 'A_trial' | 'B_rwd' | 'C_longitudinal' | 'D_compute' | 'E_care_share';
export type OmicsModality =
  | 'wgs'
  | 'wes'
  | 'targeted_panel'
  | 'dtc_genotyping_array'
  | 'bulk_rnaseq'
  | 'scrnaseq'
  | 'spatial_transcriptomics'
  | 'proteomics_ms'
  | 'proteomics_affinity'
  | 'metabolomics_ms'
  | 'epigenetics_methylation'
  | 'epigenetics_atac'
  | 'microbiome_16s'
  | 'microbiome_shotgun'
  | 'immune_repertoire_airr';

export type Relationship = 'self' | 'parent' | 'spouse' | 'child' | 'other';
export type BiologicalSex = 'male' | 'female' | 'other' | 'unknown';
export type ReferenceGenome = 'GRCh37' | 'GRCh38' | 'T2T-CHM13';

export interface ProfileSummary {
  profileId: string;
  displayName: string;
  relationship: Relationship;
  biologicalSex: BiologicalSex;
  birthYear?: number;
  defaultReferenceGenome: ReferenceGenome;
  allowDemandMatching: boolean;
  allowAnonymousCount: boolean;
}

export interface FhirQueryFilter {
  profileId: string;
  resourceTypes?: string[];
  codeSystem?: string;
  codes?: string[];
  effectiveFrom?: string;
  effectiveTo?: string;
  minProvenanceTier?: ProvenanceTier;
  limit?: number;
}

export interface FhirStoredResource {
  resourceUid: string;
  profileId: string;
  resourceType: string;
  fhirJson: Record<string, unknown>;
  provenanceTier: ProvenanceTier;
  effectiveDate?: string;
  sourceBlobId?: string;
  userVerified: boolean;
}

export interface OmicsRegionQuery {
  profileId: string;
  datasetId?: string;
  referenceGenome: 'GRCh38';
  regions: string[];
  minReadDepth?: number;
  includeClinvarOnly?: boolean;
}

export interface OmicsSliceVariant {
  chrom: string;
  pos: number;
  ref: string;
  alt: string;
  genotype: string;
  geneSymbol?: string;
  rsid?: string;
  hgvsP?: string;
  clinvarClnsig?: string;
  readDepth?: number;
}

export interface OmicsSliceResult {
  datasetId: string;
  variantCount: number;
  sanitizedVcfContent: string;
  variants: OmicsSliceVariant[];
}

export interface RedactionContext {
  sessionId: string;
  redactedText: string;
  entityCount: number;
  entityTypesDetected: string[];
}

export type ResearchPhase =
  | 'parse_spec'
  | 'data_grounding'
  | 'ideate'
  | 'sandbox_exec'
  | 'stat_audit'
  | 'lit_grounding'
  | 'adversarial_critic'
  | 'synthesize_report';

export interface ResearchRunStatus {
  runId: string;
  profileId: string;
  status: 'running' | 'completed' | 'aborted' | 'failed';
  currentPhase: ResearchPhase;
  iterationsCompleted: number;
  acceptedFindings: number;
  rejectedFindings: number;
  reportMarkdown?: string;
}

export type CriterionVerdict = 'MET' | 'NOT_MET' | 'UNKNOWN_MISSING_TEST' | 'UNKNOWN_AMBIGUOUS';

export interface CriterionEvidence {
  criterionId: string;
  verdict: CriterionVerdict;
  confidence: number;
  evidenceResourceUids: string[];
  evidenceQuote: string;
  missingActionHint?: string;
}

export type MatchStatus = 'NO_MATCH' | 'PARTIAL_MATCH_ACTIONABLE' | 'HIGH_MATCH';

export interface MatchEvaluationResult {
  matchUid: string;
  profileId: string;
  demandId: string;
  policyVerdict: 'allowed' | 'blocked_by_local_policy';
  stage1Passed: boolean;
  matchStatus: MatchStatus;
  matchScore: number;
  criteriaEvidence: CriterionEvidence[];
}

export interface ConsentExecutionReceipt {
  grantId: string;
  scenarioType: ScenarioType;
  dropId?: string;
  shlUrl?: string;
  shlPasscode?: string;
  econsentSignature: string;
  payloadSha256: string;
  createdAt: string;
}

// ============================================================================
// Demand network — docs/03 §1 (Demand Manifest v1.0.0) and §3 (local policy DSL)
// ============================================================================

export type OrgType =
  | 'pharma'
  | 'cro'
  | 'academic_hospital'
  | 'research_institute'
  | 'biotech'
  | 'public_health'
  | 'public_trial_mirror';
export type KybTrustGrade = 'A+' | 'A' | 'B';
export type DemandScenarioType = 'A_trial' | 'B_rwd' | 'C_longitudinal' | 'D_compute';
export type ProbeType =
  | 'modality_exists'
  | 'variant_exact'
  | 'gene_pathogenic'
  | 'region_coverage'
  | 'quantitative_feature_range'
  | 'pgx_phenotype'
  | 'hla_allele';
export type OmicsSliceMode = 'none' | 'targeted_vcf_regions' | 'quantitative_features_only' | 'full_raw_omics_explicit';
export type DeidentificationPreset = 'hipaa_safe_harbor' | 'strict_pseudonymized' | 'patient_initiated_identifiable_trial';

export interface LocalizedText {
  en: string;
  zh?: string;
}

export interface EthicsAttestation {
  irb_or_ec_id: string;
  issuing_board: string;
  dua_sha256: string;
  dua_url: string;
}

export interface DemandPublisher {
  org_id: string;
  org_name: string;
  org_type: OrgType;
  kyb_trust_grade: KybTrustGrade;
  registry_id?: string;
  ethics_attestation: EthicsAttestation;
}

export interface PreferredSite {
  city: string;
  country_iso2: string;
  site_name?: string;
}

export interface LocationPreference {
  delivery_mode: 'fully_remote_global' | 'hybrid_sites' | 'onsite_preferred';
  preferred_sites?: PreferredSite[];
}

export interface OmicsProbeClause {
  probe_id: string;
  probe_type: ProbeType;
  modality?: OmicsModality;
  min_coverage_x?: number;
  reference_genome?: 'GRCh38';
  chrom?: string;
  pos_start?: number;
  pos_end?: number;
  gene_symbol?: string;
  rsid?: string;
  hgvs_p_list?: string[];
  feature_domain?: string;
  feature_id?: string;
  min_value?: number;
  max_value?: number;
  allowed_categories?: string[];
  negate?: boolean;
}

export interface Stage1OmicsProbes {
  logic_operator: 'AND' | 'OR';
  clauses: OmicsProbeClause[];
}

export interface Stage2Criterion {
  criterion_id: string;
  type: 'inclusion' | 'exclusion';
  text: string;
  weight: number;
  mandatory?: boolean;
}

export interface DemandEligibility {
  stage1_cql_elm: Record<string, unknown>;
  stage1_omics_probes: Stage1OmicsProbes;
  stage2_llm_criteria: Stage2Criterion[];
}

export interface OmicsSliceSpec {
  mode: OmicsSliceMode;
  regions_grch38?: string[];
  feature_domains?: string[];
  strip_vcf_sample_headers?: true;
}

export interface LongitudinalSchedule {
  interval_days?: number;
  total_duration_days?: number;
}

export interface ComputePackage {
  container_image_digest?: string;
  script_sha256?: string;
  script_ed25519_sig?: string;
  max_output_bytes?: number;
}

export interface RequestedDataSchema {
  fhir_resource_types: string[];
  deidentification_preset: DeidentificationPreset;
  retention_days: number;
  wearable_metrics?: string[];
  omics_slice_spec?: OmicsSliceSpec;
  longitudinal_schedule?: LongitudinalSchedule;
  compute_package?: ComputePackage;
}

export interface EconomicIncentive {
  enabled: boolean;
  per_participant_usd_cents?: number;
  escrow_commitment_id?: string;
  max_participants_funded?: number;
}

export interface ReturnOfResults {
  promised: boolean;
  description?: string;
  estimated_days?: number;
}

export interface ValueProposition {
  clinical_benefit_summary: string;
  economic_incentive: EconomicIncentive;
  return_of_results: ReturnOfResults;
}

export interface DemandCrypto {
  recipient_hpke_x25519_pubkey: string;
  dap_task_id: string;
  dap_leader_url: string;
  dap_helper_url: string;
  privacy_pass_issuer_key_id: string;
  platform_ed25519_signature: string;
}

export interface TransparencyProof {
  log_id: string;
  leaf_index: number;
  tree_size: number;
  signed_tree_head: string;
  inclusion_audit_path: string[];
}

export interface DemandManifest {
  manifest_version: '1.0.0';
  demand_id: string;
  created_at: string;
  expires_at: string;
  publisher: DemandPublisher;
  scenario_type: DemandScenarioType;
  title: LocalizedText;
  summary_markdown: LocalizedText;
  location_preference?: LocationPreference;
  min_provenance_tier: ProvenanceTier;
  eligibility: DemandEligibility;
  requested_data_schema: RequestedDataSchema;
  value_proposition: ValueProposition;
  crypto: DemandCrypto;
  transparency_proof: TransparencyProof;
}

export interface SignedTreeHead {
  tree_size: number;
  timestamp: string;
  root_hash: string;
  ed25519_sig: string;
}

export interface DemandSyncResponse {
  items: DemandManifest[];
  latest_sth: SignedTreeHead;
  next_cursor: number;
  revoked_demand_ids: string[];
}

export type PolicyScenarioGate = Record<DemandScenarioType, boolean>;

export interface PolicyGlobalDefaults {
  sync_enabled?: boolean;
  sync_interval_minutes?: number;
  participate_in_anonymous_counting?: boolean;
  require_verified_transparency_log?: boolean;
  min_org_trust_grade?: KybTrustGrade;
  allowed_scenarios?: PolicyScenarioGate;
  blocked_org_ids?: string[];
  blocked_omics_export_modes?: OmicsSliceMode[];
  min_economic_incentive_usd?: Partial<Record<DemandScenarioType, number>>;
  always_allow_zero_pay_clinical_trials?: boolean;
  quiet_hours_local?: string;
  max_notifications_per_day?: number;
  trusted_local_lan_hosts?: string[];
}

export interface PolicyProfileOverride {
  allowed_scenarios?: PolicyScenarioGate;
  min_org_trust_grade?: KybTrustGrade;
  min_economic_incentive_usd?: Partial<Record<DemandScenarioType, number>>;
  preferred_match_score_threshold?: number;
}

export interface LocalPolicy {
  policy_version: string;
  global_defaults?: PolicyGlobalDefaults;
  profile_overrides?: Record<string, PolicyProfileOverride>;
}

// ============================================================================
// Consent, settlement and counting — docs/04 and docs/03 §5
// ============================================================================


export interface DeidentifiedPreview {
  previewId: string;
  humanSummary: string;
  exactPayloadJson: string;
  omicsSlicePreview?: string;
  /** Number of direct identifiers removed, split by FHIR vs. omics slice. */
  removedIdentifierCount: { fhir: number; omics: number };
  /** True when the demand asks for full raw omics and the local policy allowed it. */
  requiresGenomicRiskConfirmation: boolean;
}

export type MatchBucket = 0 | 1 | 2 | 3 | 4 | 5;

export interface FeasibilityEstimate {
  demand_id: string;
  batch_completed_at: string;
  privacy_guarantee: { protocol: string; epsilon: number; k_threshold: number };
  estimated_cohort:
    | { status: 'below_k_threshold'; display: string }
    | {
        status: 'ok';
        high_match_total_range: [number, number];
        by_provenance_tier: {
          tier1_verified_range: [number, number];
          tier2_corroborated_range: [number, number];
          tier3_self_reported_range: [number, number];
        };
        partial_match_actionable_range: [number, number];
      };
}

// ============================================================================
// Wearables — docs/01 §1 DDL `wearable_timeseries.metric_type`
// ============================================================================

export type WearableMetricType =
  | 'heart_rate'
  | 'resting_hr'
  | 'hrv_rmssd'
  | 'hrv_sdnn'
  | 'spo2'
  | 'respiratory_rate'
  | 'skin_temp_delta'
  | 'blood_glucose_cgm'
  | 'bp_systolic'
  | 'bp_diastolic'
  | 'steps'
  | 'active_kcal'
  | 'sleep_stage_deep_min'
  | 'sleep_stage_rem_min'
  | 'sleep_stage_light_min'
  | 'sleep_stage_awake_min'
  | 'vo2_max'
  | 'body_weight_kg'
  | 'body_fat_pct';

export const WEARABLE_METRIC_TYPES: readonly WearableMetricType[] = [
  'heart_rate', 'resting_hr', 'hrv_rmssd', 'hrv_sdnn', 'spo2', 'respiratory_rate', 'skin_temp_delta',
  'blood_glucose_cgm', 'bp_systolic', 'bp_diastolic', 'steps', 'active_kcal', 'sleep_stage_deep_min',
  'sleep_stage_rem_min', 'sleep_stage_light_min', 'sleep_stage_awake_min', 'vo2_max', 'body_weight_kg', 'body_fat_pct',
];

export const OMICS_MODALITIES: readonly OmicsModality[] = [
  'wgs', 'wes', 'targeted_panel', 'dtc_genotyping_array', 'bulk_rnaseq', 'scrnaseq', 'spatial_transcriptomics',
  'proteomics_ms', 'proteomics_affinity', 'metabolomics_ms', 'epigenetics_methylation', 'epigenetics_atac',
  'microbiome_16s', 'microbiome_shotgun', 'immune_repertoire_airr',
];

export const TIER_RANK: Record<ProvenanceTier, number> = { Tier1: 1, Tier2: 2, Tier3: 3 };

/** True when `tier` meets or exceeds a demand's `min_provenance_tier`. */
export function tierMeets(tier: ProvenanceTier, minTier: ProvenanceTier): boolean {
  return TIER_RANK[tier] <= TIER_RANK[minTier];
}

export const GRADE_RANK: Record<KybTrustGrade, number> = { 'A+': 3, A: 2, B: 1 };

/** True when `grade` meets or exceeds a policy's `min_org_trust_grade`. */
export function gradeMeets(grade: KybTrustGrade, minGrade: KybTrustGrade): boolean {
  return GRADE_RANK[grade] >= GRADE_RANK[minGrade];
}
