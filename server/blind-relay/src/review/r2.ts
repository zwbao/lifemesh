/**
 * R2 — data-minimisation audit (docs/03 §2.1): is what the demand asks for
 * proportionate to what it studies? Obvious over-collection is returned for
 * editing with the reason spelled out; nothing here is a hard rejection.
 */
import type { DemandManifest } from '@lifemesh/dsh-health-core/contracts';
import type { ReviewDecision } from '../store/types.ts';

const GENOMIC_TERMS = /genom|omic|sequenc|\bWGS\b|\bWES\b|\bVCF\b|variant|突变|基因|基因组|多组学|测序|SNP|pgx|pharmacogen|HLA|polygenic|\bPRS\b|\bPGS\b/i;
const BROAD_HISTORY_TYPES = new Set(['Condition', 'Procedure', 'DiagnosticReport', 'DocumentReference', 'Encounter', 'Observation', 'MedicationRequest', 'MedicationStatement', 'AllergyIntolerance', 'Immunization', 'FamilyMemberHistory']);
const LONGITUDINAL_TYPES = new Set(['Patient', 'Observation', 'Consent', 'Device', 'DiagnosticReport']);

/** Total span of `chrN:start-end` regions in bases. */
export function regionsSpan(regions: string[] | undefined): number {
  let total = 0;
  for (const region of regions ?? []) {
    const match = /^chr([0-9XYM]+):(\d+)-(\d+)$/.exec(region);
    if (match) total += Math.max(0, Number(match[3]) - Number(match[2]) + 1); // groups 2 and 3 are start and end; group 1 is the chromosome
  }
  return total;
}

export function reviewR2(manifest: DemandManifest): ReviewDecision {
  const reasons: string[] = [];
  const requested = manifest.requested_data_schema;
  const slice = requested.omics_slice_spec;
  const text = `${manifest.title.en} ${manifest.title.zh ?? ''} ${manifest.summary_markdown.en} ${manifest.summary_markdown.zh ?? ''} ${(manifest.eligibility.stage2_llm_criteria ?? []).map((c) => c.text).join(' ')}`;
  const genomicStudy = GENOMIC_TERMS.test(text);

  if (slice?.mode === 'full_raw_omics_explicit') {
    if (!genomicStudy) reasons.push('研究目的未涉及基因组/多组学，却索要 full_raw_omics_explicit（全量原始组学）：请改为 targeted_vcf_regions 或 quantitative_features_only');
    else if (manifest.scenario_type !== 'D_compute') reasons.push('全量原始组学只能以 Compute-to-Data（场景 D）方式在本地计算，不得外发；请改为 D_compute 或提供精确区段切片');
    else if (!requested.compute_package?.script_sha256) reasons.push('场景 D 全量组学计算必须随附 compute_package.script_sha256 与已签名的分析脚本');
  }
  if (slice?.mode === 'targeted_vcf_regions') {
    const span = regionsSpan(slice.regions_grch38);
    if (!slice.regions_grch38?.length) reasons.push('targeted_vcf_regions 必须声明 regions_grch38（精确区段），不得留空');
    else if (span > 50_000_000) reasons.push(`区段总跨度 ${(span / 1e6).toFixed(1)} Mb 超出“最小切片”比例（上限 50 Mb），请缩小到真正的靶点区段`);
    if (slice.strip_vcf_sample_headers !== true) reasons.push('组学切片必须声明 strip_vcf_sample_headers: true（剥离样本名与测序元数据）');
  }
  if (requested.fhir_resource_types.some((type) => type === '*' || type.toLowerCase() === 'resource' || type.toLowerCase() === 'any')) {
    reasons.push('fhir_resource_types 含通配符（全部资源类型）：请逐项列出研究所需的资源类型');
  }
  if (manifest.scenario_type === 'C_longitudinal' && requested.fhir_resource_types.some((type) => BROAD_HISTORY_TYPES.has(type) && !LONGITUDINAL_TYPES.has(type))) {
    const extra = requested.fhir_resource_types.filter((type) => BROAD_HISTORY_TYPES.has(type) && !LONGITUDINAL_TYPES.has(type));
    reasons.push(`纵向随访/穿戴研究无需全部历史诊断记录（${extra.join(', ')}）：请仅保留随访所需的资源类型`);
  }
  if (manifest.scenario_type === 'D_compute' && !requested.compute_package) reasons.push('场景 D（Compute-to-Data）必须在 requested_data_schema.compute_package 中声明容器镜像摘要与脚本哈希');
  if (requested.deidentification_preset === 'patient_initiated_identifiable_trial' && manifest.scenario_type !== 'A_trial') {
    reasons.push('可识别数据预设仅限患者主动发起的临床试验（场景 A）；科研需求请使用 hipaa_safe_harbor 或 strict_pseudonymized');
  }
  if (manifest.scenario_type === 'C_longitudinal' && !requested.longitudinal_schedule) reasons.push('纵向研究必须声明 longitudinal_schedule（同步周期与总时长）');
  return { rule: 'R2', outcome: reasons.length ? 'return_for_edit' : 'pass', reasons, details: { fhir_resource_types: requested.fhir_resource_types, omics_slice_mode: slice?.mode ?? 'none', retention_days: requested.retention_days } };
}
