/**
 * Demand orchestration (PRD-Master M4.2, docs/03 §1): the authoring model
 * behind the "new demand" wizard, the per-scenario defaults, and the function
 * that turns a draft into the Demand Manifest the relay reviews. The hints
 * mirror the relay's SCHEMA / R1 / R2 / R4 rules so an author fixes a problem
 * before it costs a submission.
 */
import { sha256, toHex } from '@lifemesh/dsh-health-core/crypto';
import type { DeidentificationPreset, DemandManifest, DemandScenarioType, OmicsProbeClause, PreferredSite, ProvenanceTier, Stage1OmicsProbes, Stage2Criterion } from '@lifemesh/dsh-health-core/contracts';
import { validateManifestDraft } from '@lifemesh/blind-relay/review/schema';
import type { CompileAnswer } from './relay.ts';
import { orgSign, type OrgWallet } from './wallet.ts';

export const SCENARIOS: ReadonlyArray<{ value: DemandScenarioType; label: string; description: string }> = [
  { value: 'A_trial', label: '场景 A · 临床试验招募', description: '患者主动发起的预筛转介：必须声明注册号（NCT / ChiCTR / EUCT / ISRCTN），中继会在线核对招募状态。' },
  { value: 'B_rwd', label: '场景 B · 回顾性科研 / 多组学 RWD', description: '脱敏切片 + 端到端加密投递。全量原始组学不可外发，只能请求精确区段的靶向切片或定量特征。' },
  { value: 'C_longitudinal', label: '场景 C · 纵向随访 / 穿戴', description: '按周期同步的纵向数据：必须声明同步周期与总时长，且只需随访所需的资源类型。' },
  { value: 'D_compute', label: '场景 D · Compute-to-Data', description: '数据不出本地：必须随附分析脚本，中继会做 AST 审计并在沙箱里试跑。' },
];

export const PROVENANCE_TIERS: ReadonlyArray<{ value: ProvenanceTier; label: string }> = [
  { value: 'Tier1', label: 'Tier 1 · 金标准（医院 / 实验室直连，密码学可验证）' },
  { value: 'Tier2', label: 'Tier 2 · 可信旁证（上传报告 OCR + 用户校对）' },
  { value: 'Tier3', label: 'Tier 3 · 自述（用户手输 / 穿戴设备）' },
];

export const DEIDENTIFICATION_PRESETS: ReadonlyArray<{ value: DeidentificationPreset; label: string; scenarios: DemandScenarioType[] }> = [
  { value: 'hipaa_safe_harbor', label: 'HIPAA Safe Harbor（18 类标识符全剥离）', scenarios: ['A_trial', 'B_rwd', 'C_longitudinal', 'D_compute'] },
  { value: 'strict_pseudonymized', label: '严格假名化（保留日期偏移与邮编前缀）', scenarios: ['A_trial', 'B_rwd', 'C_longitudinal', 'D_compute'] },
  { value: 'patient_initiated_identifiable_trial', label: '患者主动发起的可识别试验数据（仅场景 A）', scenarios: ['A_trial'] },
];

export const FHIR_RESOURCE_TYPES = ['Patient', 'Condition', 'Observation', 'MedicationStatement', 'MedicationRequest', 'Procedure', 'DiagnosticReport', 'DocumentReference', 'Encounter', 'AllergyIntolerance', 'Immunization', 'FamilyMemberHistory', 'Consent', 'Device'] as const;

export const OMICS_SLICE_MODES: ReadonlyArray<{ value: NonNullable<NonNullable<DemandManifest['requested_data_schema']['omics_slice_spec']>>['mode']; label: string }> = [
  { value: 'none', label: '不需要组学切片' },
  { value: 'targeted_vcf_regions', label: '靶向 VCF 区段切片（≤ 50 Mb，剥离样本头）' },
  { value: 'quantitative_features_only', label: '仅定量特征（表达量 / 通路评分等）' },
  { value: 'full_raw_omics_explicit', label: '全量原始组学（仅场景 D，本地计算）' },
];

export interface DemandDraft {
  id: string;
  createdAt: string;
  updatedAt: string;
  scenarioType: DemandScenarioType;
  /** `dmd_<year>_<slug>`: lowercase letters, digits and underscores, 6–48 characters after the year. */
  slug: string;
  titleEn: string;
  titleZh: string;
  summary: string;
  /** Natural-language inclusion / exclusion criteria, sent to the relay's compiler. */
  eligibilityText: string;
  registryId: string;
  deliveryMode: 'fully_remote_global' | 'hybrid_sites' | 'onsite_preferred';
  sites: PreferredSite[];
  minProvenanceTier: ProvenanceTier;
  fhirResourceTypes: string[];
  wearableMetrics?: string[];
  deidentificationPreset: DeidentificationPreset;
  retentionDays: number;
  omicsSliceMode: NonNullable<NonNullable<DemandManifest['requested_data_schema']['omics_slice_spec']>>['mode'];
  omicsRegions: string;
  omicsFeatureDomains: string;
  longitudinalIntervalDays: number | undefined;
  longitudinalTotalDays: number | undefined;
  /** Scenario D: the analysis script text; its SHA-256 goes into the manifest, the text travels beside it. */
  computeScript: string;
  computeMaxOutputBytes: number;
  dpClipBound: number;
  incentiveEnabled: boolean;
  perParticipantUsdCents: number | undefined;
  maxParticipantsFunded: number | undefined;
  escrowCommitmentId: string;
  clinicalBenefit: string;
  returnPromised: boolean;
  returnDescription: string;
  returnEstimatedDays: number | undefined;
  dapTaskId: string;
  dapLeaderUrl: string;
  dapHelperUrl: string;
  privacyPassIssuerKeyId: string;
  /** Expiry as `YYYY-MM-DD`; becomes the end of that day in UTC. */
  expiresOn: string;
  /** The last compile-cql answer and the text it was compiled from. */
  compiled?: { answer: CompileAnswer; sourceText: string; compiledAt: string };
  /** Author edits on top of the compiler's output. */
  stage2: Stage2Criterion[];
  probes: OmicsProbeClause[];
  probeLogic: 'AND' | 'OR';
}

export type DraftHint = { level: 'error' | 'warn'; text: string };

const DEFAULT_DAP = { dapLeaderUrl: 'https://dap-leader.lifemesh.org', dapHelperUrl: 'https://dap-helper.lifemesh.org', privacyPassIssuerKeyId: 'issuer_2026' };

export function newDraftId(): string {
  return crypto.randomUUID();
}

/** A draft with the defaults that make its scenario pass R2 out of the box. */
export function newDraft(scenarioType: DemandScenarioType = 'B_rwd', now: Date = new Date()): DemandDraft {
  const iso = now.toISOString();
  const year = now.getUTCFullYear();
  const expires = new Date(now.getTime() + 30 * 86_400_000);
  return {
    id: newDraftId(),
    createdAt: iso,
    updatedAt: iso,
    scenarioType,
    slug: `${String(year).slice(2)}_${newSlug(10)}`,
    titleEn: '',
    titleZh: '',
    summary: '',
    eligibilityText: 'Inclusion Criteria:\n- Age 18 to 80 years\n- ',
    registryId: '',
    deliveryMode: 'fully_remote_global',
    sites: [],
    minProvenanceTier: 'Tier2',
    wearableMetrics: [],
    fhirResourceTypes: scenarioType === 'C_longitudinal' ? [] : scenarioType === 'D_compute' ? ['Patient', 'Condition'] : ['Patient', 'Condition', 'Observation'],
    deidentificationPreset: 'hipaa_safe_harbor',
    retentionDays: scenarioType === 'C_longitudinal' ? 90 : 30,
    omicsSliceMode: scenarioType === 'B_rwd' ? 'targeted_vcf_regions' : 'none',
    omicsRegions: '',
    omicsFeatureDomains: '',
    longitudinalIntervalDays: scenarioType === 'C_longitudinal' ? 30 : undefined,
    longitudinalTotalDays: scenarioType === 'C_longitudinal' ? 365 : undefined,
    computeScript: '',
    computeMaxOutputBytes: 4096,
    dpClipBound: 1,
    incentiveEnabled: false,
    perParticipantUsdCents: undefined,
    maxParticipantsFunded: undefined,
    escrowCommitmentId: '',
    clinicalBenefit: '',
    returnPromised: true,
    returnDescription: '脱敏队列层面的汇总报告（不含个体记录）',
    returnEstimatedDays: 30,
    dapTaskId: `task_${newSlug(12)}`,
    ...DEFAULT_DAP,
    expiresOn: expires.toISOString().slice(0, 10),
    stage2: [],
    probes: [],
    probeLogic: 'AND',
  };
}

export const newSlug = (length: number): string => {
  const alphabet = 'abcdefghijklmnopqrstuvwxyz0123456789';
  const bytes = new Uint8Array(length);
  let out = '';
  while (out.length < length) {
    crypto.getRandomValues(bytes);
    for (const byte of bytes) {
      if (byte! < 248) out += alphabet[byte! % 36]!;
      if (out.length === length) break;
    }
  }
  return out;
};

export const DEMAND_ID_PATTERN = /^dmd_[0-9]{4}_[a-z0-9_]{6,48}$/;
const REGION_PATTERN = /^chr([0-9XYM]+):(\d+)-(\d+)$/;

/** `dmd_<year>_<slug>`; a slug too short to be unique gets random suffix. */
export function demandIdOf(slug: string, year: number): string {
  const clean = slug.toLowerCase().replace(/[^a-z0-9_]+/g, '_').replace(/^_+|_+$/g, '').slice(0, 48);
  const tail = clean.length >= 6 ? clean : `${clean}_${newSlug(6 - clean.length)}`.replace(/^_+/, '');
  return `dmd_${year}_${tail}`;
}

export function splitLines(text: string): string[] {
  return text.split(/[\n,;]+/).map((part) => part.trim()).filter(Boolean);
}

/** Total span of `chrN:start-end` regions in bases (0 for anything unparsable — which the hints flag). */
export function regionsSpan(regions: string[]): number {
  let total = 0;
  for (const region of regions) {
    const match = REGION_PATTERN.exec(region);
    if (match) total += Math.max(0, Number(match[3]) - Number(match[2]) + 1);
  }
  return total;
}

const ISO_DAY = /^\d{4}-\d{2}-\d{2}$/;

export function buildManifest(draft: DemandDraft, wallet: OrgWallet, now: Date = new Date()): DemandManifest {
  if (!ISO_DAY.test(draft.expiresOn)) throw new Error('有效期格式应为 YYYY-MM-DD');
  const compiled = draft.compiled?.answer;
  const stage2 = draft.stage2.length ? draft.stage2 : (compiled?.stage2_llm_criteria ?? []);
  const probes: OmicsProbeClause[] = draft.probes.length ? draft.probes : ((compiled?.stage1_omics_probes.clauses ?? []) as unknown as OmicsProbeClause[]);
  const regions = splitLines(draft.omicsRegions);
  const featureDomains = splitLines(draft.omicsFeatureDomains);
  const registryId = draft.registryId.trim() || wallet.profile.registryId?.trim();
  const compute = draft.scenarioType === 'D_compute' ? { container_image_digest: '', script_sha256: draft.computeScript ? toHex(sha256(new TextEncoder().encode(draft.computeScript))) : '', max_output_bytes: draft.computeMaxOutputBytes } : undefined;
  return {
    manifest_version: '1.0.0',
    demand_id: demandIdOf(draft.slug, now.getUTCFullYear()),
    created_at: now.toISOString(),
    expires_at: new Date(`${draft.expiresOn}T23:59:59Z`).toISOString(),
    publisher: {
      org_id: wallet.orgId,
      org_name: wallet.profile.orgName,
      org_type: wallet.profile.orgType,
      kyb_trust_grade: wallet.profile.kybTrustGrade,
      ...(registryId ? { registry_id: registryId } : {}),
      ethics_attestation: wallet.profile.ethics,
    },
    scenario_type: draft.scenarioType,
    title: { en: draft.titleEn.trim(), ...(draft.titleZh.trim() ? { zh: draft.titleZh.trim() } : {}) },
    summary_markdown: { en: draft.summary.trim() },
    location_preference: draft.deliveryMode === 'fully_remote_global' || !draft.sites.length ? { delivery_mode: draft.deliveryMode } : { delivery_mode: draft.deliveryMode, preferred_sites: draft.sites },
    min_provenance_tier: draft.minProvenanceTier,
    eligibility: {
      stage1_cql_elm: compiled?.stage1_cql_elm ?? emptyLibrary(draft),
      stage1_omics_probes: { logic_operator: draft.probeLogic, clauses: probes.map((probe, index) => ({ ...probe, probe_id: `probe_${index + 1}` })) } satisfies Stage1OmicsProbes,
      stage2_llm_criteria: stage2,
    },
    requested_data_schema: {
      fhir_resource_types: draft.fhirResourceTypes,
      ...(draft.scenarioType === 'C_longitudinal' && draft.wearableMetrics?.length ? { wearable_metrics: [...new Set(draft.wearableMetrics)] } : {}),
      deidentification_preset: draft.deidentificationPreset,
      retention_days: draft.retentionDays,
      ...(draft.omicsSliceMode !== 'none'
        ? {
            omics_slice_spec:
              draft.omicsSliceMode === 'targeted_vcf_regions'
                ? { mode: 'targeted_vcf_regions', regions_grch38: regions, strip_vcf_sample_headers: true }
                : draft.omicsSliceMode === 'quantitative_features_only'
                  ? { mode: 'quantitative_features_only', feature_domains: featureDomains }
                  : { mode: 'full_raw_omics_explicit' },
          }
        : {}),
      ...(draft.scenarioType === 'C_longitudinal' ? { longitudinal_schedule: { interval_days: draft.longitudinalIntervalDays, total_duration_days: draft.longitudinalTotalDays } } : {}),
      ...(compute ? { compute_package: compute } : {}),
    },
    value_proposition: {
      clinical_benefit_summary: draft.clinicalBenefit.trim(),
      economic_incentive: draft.incentiveEnabled
        ? { enabled: true, per_participant_usd_cents: draft.perParticipantUsdCents, max_participants_funded: draft.maxParticipantsFunded, escrow_commitment_id: draft.escrowCommitmentId.trim() || undefined }
        : { enabled: false },
      return_of_results: { promised: draft.returnPromised, ...(draft.returnPromised ? { description: draft.returnDescription.trim() || undefined, estimated_days: draft.returnEstimatedDays } : {}) },
    },
    crypto: {
      recipient_hpke_x25519_pubkey: wallet.hpkePublicKey,
      dap_task_id: draft.dapTaskId.trim(),
      dap_leader_url: draft.dapLeaderUrl.trim(),
      dap_helper_url: draft.dapHelperUrl.trim(),
      privacy_pass_issuer_key_id: draft.privacyPassIssuerKeyId.trim(),
      platform_ed25519_signature: '',
    },
    transparency_proof: { log_id: '', leaf_index: 0, tree_size: 1, signed_tree_head: '', inclusion_audit_path: [] },
  };
}

/** A library with no criteria: still valid ELM, so a draft can be schema-checked before it is compiled. */
function emptyLibrary(draft: DemandDraft): Record<string, unknown> {
  return {
    library: {
      identifier: { id: `LifeMesh_${draft.slug.replace(/[^A-Za-z0-9_]/g, '_')}`, version: '1.0.0' },
      schemaIdentifier: { id: 'urn:hl7-org:elm', version: 'r1' },
      usings: { def: [{ localIdentifier: 'System', uri: 'urn:hl7-org:elm-types:r1' }, { localIdentifier: 'FHIR', uri: 'http://hl7.org/fhir', version: '4.0.1' }] },
      parameters: { def: [] },
      statements: { def: [{ name: 'Patient', context: 'Patient', expression: { type: 'SingletonFrom', operand: { type: 'Retrieve', dataType: 'Patient' } } }] },
    },
  };
}

/** Everything that would fail the schema, with the JSON path — the same validator the relay runs first. */
export function schemaProblems(manifest: DemandManifest): string[] {
  return validateManifestDraft(manifest).map((issue) => `${issue.path || '(根)'}：${issue.message}`);
}

const GENOMIC_TERMS = /genom|omic|sequent|\bWGS\b|\bWES\b|\bVCF\b|variant|突变|基因|基因组|多组学|测序|\bSNP\b|pgx|pharmacogen|\bHLA\b|polygenic|\bPRS\b|\bPGS\b/i;
const BROAD_HISTORY_TYPES = new Set(['Condition', 'Procedure', 'DiagnosticReport', 'DocumentReference', 'Encounter', 'Observation', 'MedicationRequest', 'MedicationStatement', 'AllergyIntolerance', 'Immunization', 'FamilyMemberHistory']);
const LONGITUDINAL_TYPES = new Set(['Patient', 'Observation', 'Consent', 'Device', 'DiagnosticReport']);

/** Author-time checks in the relay's own vocabulary. `error` blocks submission in the UI; `warn` is shown next to the submit button. */
export function draftHints(draft: DemandDraft, manifest: DemandManifest): DraftHint[] {
  const hints: DraftHint[] = [];
  const error = (text: string) => hints.push({ level: 'error', text });
  const warn = (text: string) => hints.push({ level: 'warn', text });

  if (!draft.titleEn.trim()) error('请在基本信息填写研究标题');
  if (!draft.summary.trim()) error('请在基本信息填写研究摘要');
  if (!DEMAND_ID_PATTERN.test(manifest.demand_id)) error('需求 ID 不符合 dmd_<年份>_<小写字母数字下划线 6–48 位>');
  if (new Date(manifest.expires_at) <= new Date()) error('有效期已过');
  if (draft.scenarioType === 'A_trial' && !draft.registryId.trim() && !manifest.publisher.registry_id) error('场景 A（临床试验招募）必须声明注册号（NCT / ChiCTR / EUCT / ISRCTN）');
  if (draft.incentiveEnabled && (!(draft.perParticipantUsdCents! > 0) || !(draft.maxParticipantsFunded! > 0) || !draft.escrowCommitmentId.trim())) error('启用经济激励必须填写单人金额、资助人数与托管承诺 ID，否则会被挂起');
  if (!draft.compiled) {
    if (!draft.probes.length && !draft.stage2.length) error('请编译入排标准，或填写明确的筛选条件');
    else warn('只会提交手工设置的条件，未编译的入排文本不会生效');
  } else {
    for (const reason of draft.compiled.answer.audit.rejected) error(`编译结果未通过 R3 反猎捕审计：${reason}`);
    for (const warning of draft.compiled.answer.warnings) warn(`编译器提示：${warning}`);
    if (draft.compiled.sourceText !== draft.eligibilityText) error('入排标准已修改，请重新编译后再提交');
    if (draft.compiled.answer.unparsed.length) warn(`${draft.compiled.answer.unparsed.length} 句入排标准未被结构化，只保留在第二阶段语义条款里`);
  }
  const requested = manifest.requested_data_schema;
  const slice = requested.omics_slice_spec;
  const text = `${manifest.title.en} ${manifest.title.zh ?? ''} ${manifest.summary_markdown.en} ${manifest.eligibility.stage2_llm_criteria.map((c) => c.text).join(' ')}`;
  if (slice?.mode === 'full_raw_omics_explicit') {
    if (!GENOMIC_TERMS.test(text)) error('研究目的未涉及基因组 / 多组学，不能索要全量原始组学（full_raw_omics_explicit）');
    else if (draft.scenarioType !== 'D_compute') error('全量原始组学只能以 Compute-to-Data（场景 D）在本地计算，不能外发');
    else if (!requested.compute_package?.script_sha256) error('场景 D 全量组学计算必须随附分析脚本');
  }
  if (slice?.mode === 'targeted_vcf_regions') {
    const regions = splitLines(draft.omicsRegions);
    if (!regions.length) error('靶向 VCF 切片必须声明精确区段（如 chr7:55019017-55211628）');
    else {
      const bad = regions.filter((region) => !REGION_PATTERN.test(region));
      if (bad.length) error(`区段格式无法识别：${bad.join('、')}（应为 chrN:start-end）`);
      const span = regionsSpan(regions);
      if (span > 50_000_000) error(`区段总跨度 ${(span / 1e6).toFixed(1)} Mb 超出最小切片上限 50 Mb`);
    }
  }
  if (slice?.mode === 'quantitative_features_only' && !splitLines(draft.omicsFeatureDomains).length) error('仅定量特征模式必须声明 feature_domains');
  if (draft.scenarioType === 'D_compute') {
    if (!draft.computeScript.trim()) error('场景 D 必须随附分析脚本文本');
    if (!requested.compute_package?.script_sha256) error('场景 D 必须在 compute_package 中声明脚本哈希');
  }
  if (draft.scenarioType === 'C_longitudinal') {
    if (!draft.longitudinalIntervalDays || !draft.longitudinalTotalDays) error('纵向研究必须声明同步周期与总时长');
    if ((draft.longitudinalIntervalDays ?? 0) > (draft.longitudinalTotalDays ?? 0)) error('同步周期不能超过研究总时长');
    const extra = draft.fhirResourceTypes.filter((type) => BROAD_HISTORY_TYPES.has(type) && !LONGITUDINAL_TYPES.has(type));
    if (extra.length) error(`纵向随访研究无需全部历史诊断记录（${extra.join(', ')}）：仅保留随访所需的资源类型`);
  }
  if (draft.deidentificationPreset === 'patient_initiated_identifiable_trial' && draft.scenarioType !== 'A_trial') error('可识别数据预设仅限患者主动发起的临床试验（场景 A）');
  if (!draft.fhirResourceTypes.length && !requested.wearable_metrics?.length && (!slice || slice.mode === 'none'))
    error('请至少选择一个需要的指标或一种记录');
  for (const problem of schemaProblems(manifest)) error(`schema：${problem}`);
  return hints;
}
