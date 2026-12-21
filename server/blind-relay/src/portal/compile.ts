/**
 * AI-assisted CQL compiler (docs/05 §4.4 `POST /v1/portal/demands/compile-cql`):
 * natural-language eligibility → ELM + omics probes + stage-2 criteria.
 *
 * Stage 1 is always compiled deterministically from a small clinical lexicon
 * (conditions → ICD-10, age bands, sex, lab bounds, a few actionable gene
 * probes): it has to be auditable and must never produce a singling-out query,
 * which the R3 audit re-checks on every compile. An optional LLM endpoint only
 * rewrites the stage-2 natural-language criteria.
 */
import { ICD10, buildElmLibrary, type ConditionSpec, type LabSpec } from '@lifemesh/dsh-health-core/util';
import type { DemandScenarioType, OmicsProbeClause, Stage2Criterion } from '@lifemesh/dsh-health-core/contracts';
import type { RelayConfig } from '../config.ts';
import { auditCql } from '../review/r3.ts';

interface LexiconEntry {
  pattern: RegExp;
  codes: ConditionSpec[];
}

/** Built-in condition lexicon: ICD-10 codes for the conditions most demands name. */
export const CONDITION_LEXICON: LexiconEntry[] = [
  { pattern: /non[- ]small cell lung|\bnsclc\b|非小细胞肺(癌|腺癌)/i, codes: [{ system: ICD10, code: 'C34.9', display: 'Malignant neoplasm of bronchus and lung', text: 'Non-small cell lung cancer' }] },
  { pattern: /small cell lung|\bsclc\b|小细胞肺癌/i, codes: [{ system: ICD10, code: 'C34.9', display: 'Malignant neoplasm of bronchus and lung', text: 'Small cell lung cancer' }] },
  { pattern: /lung (cancer|adenocarcinoma|carcinoma)|肺癌/i, codes: [{ system: ICD10, code: 'C34.9', display: 'Malignant neoplasm of bronchus and lung' }] },
  { pattern: /breast (cancer|carcinoma)|乳腺癌/i, codes: [{ system: ICD10, code: 'C50.9', display: 'Malignant neoplasm of breast of unspecified site' }] },
  { pattern: /colorectal|colon (cancer|adenocarcinoma)|rectal cancer|(结|直)肠癌/i, codes: [{ system: ICD10, code: 'C18.9', display: 'Malignant neoplasm of colon, unspecified' }] },
  { pattern: /prostate (cancer|adenocarcinoma)|前列腺癌/i, codes: [{ system: ICD10, code: 'C61', display: 'Malignant neoplasm of prostate' }] },
  { pattern: /pancreatic (cancer|adenocarcinoma)|胰腺癌/i, codes: [{ system: ICD10, code: 'C25.9', display: 'Malignant neoplasm of pancreas, unspecified' }] },
  { pattern: /gastric (cancer|adenocarcinoma)|stomach cancer|胃癌/i, codes: [{ system: ICD10, code: 'C16.9', display: 'Malignant neoplasm of stomach, unspecified' }] },
  { pattern: /hepatocellular|liver cancer|肝癌/i, codes: [{ system: ICD10, code: 'C22.0', display: 'Liver cell carcinoma' }] },
  { pattern: /melanoma|黑色素瘤/i, codes: [{ system: ICD10, code: 'C43.9', display: 'Malignant melanoma of skin, unspecified' }] },
  { pattern: /ovarian (cancer|carcinoma)|卵巢癌/i, codes: [{ system: ICD10, code: 'C56', display: 'Malignant neoplasm of ovary' }] },
  { pattern: /type\s*2 diabetes|\bt2d\b|[2二]\s*型糖尿病/i, codes: [{ system: ICD10, code: 'E11.9', display: 'Type 2 diabetes mellitus without complications' }] },
  { pattern: /type\s*1 diabetes|\bt1d\b|[1一]\s*型糖尿病/i, codes: [{ system: ICD10, code: 'E10.9', display: 'Type 1 diabetes mellitus without complications' }] },
  { pattern: /hypertension|高血压/i, codes: [{ system: ICD10, code: 'I10', display: 'Essential (primary) hypertension' }] },
  { pattern: /atrial fibrillation|房颤|心房颤动/i, codes: [{ system: ICD10, code: 'I48.91', display: 'Unspecified atrial fibrillation' }] },
  { pattern: /heart failure|心力衰竭|心衰/i, codes: [{ system: ICD10, code: 'I50.9', display: 'Heart failure, unspecified' }] },
  { pattern: /hypercholesterolemia|dyslipidemia|高胆固醇|高血脂|血脂异常/i, codes: [{ system: ICD10, code: 'E78.5', display: 'Hyperlipidemia, unspecified' }] },
  { pattern: /asthma|哮喘/i, codes: [{ system: ICD10, code: 'J45.9', display: 'Asthma, unspecified' }] },
  { pattern: /\bcopd\b|chronic obstructive pulmonary|慢阻肺|慢性阻塞性肺/i, codes: [{ system: ICD10, code: 'J44.9', display: 'Chronic obstructive pulmonary disease, unspecified' }] },
  { pattern: /chronic kidney|\bckd\b|慢性肾(脏)?病/i, codes: [{ system: ICD10, code: 'N18.9', display: 'Chronic kidney disease, unspecified' }] },
  { pattern: /alzheimer|阿尔茨海默/i, codes: [{ system: ICD10, code: 'G30.9', display: 'Alzheimer disease, unspecified' }] },
  { pattern: /major depress|depressive disorder|抑郁症/i, codes: [{ system: ICD10, code: 'F33.1', display: 'Major depressive disorder, recurrent, moderate' }] },
  { pattern: /obes|肥胖/i, codes: [{ system: ICD10, code: 'E66.9', display: 'Obesity, unspecified' }] },
  { pattern: /hepatitis c|\bhcv\b|丙肝|丙型肝炎/i, codes: [{ system: ICD10, code: 'B18.2', display: 'Chronic viral hepatitis C' }] },
  { pattern: /hepatitis b|\bhbv\b|乙肝|乙型肝炎/i, codes: [{ system: ICD10, code: 'B18.1', display: 'Chronic viral hepatitis B without delta-agent' }] },
  { pattern: /multiple sclerosis|\bms\b|多发性硬化/i, codes: [{ system: ICD10, code: 'G35', display: 'Multiple sclerosis' }] },
  { pattern: /rheumatoid arthritis|类风湿/i, codes: [{ system: ICD10, code: 'M06.9', display: 'Rheumatoid arthritis, unspecified' }] },
  { pattern: /ankylosing spondylitis|强直性脊柱炎/i, codes: [{ system: ICD10, code: 'M45.9', display: 'Ankylosing spondylitis of unspecified site in spine' }] },
  { pattern: /inflammatory bowel|\bcrohn|ulcerative colitis|克罗恩|溃疡性结肠炎|炎症性肠病/i, codes: [{ system: ICD10, code: 'K51.9', display: 'Ulcerative colitis, unspecified' }] },
];

const GENE_PROBES: Array<{ pattern: RegExp; clause: Omit<OmicsProbeClause, 'probe_id'> }> = [
  { pattern: /\begfr\b[^.]{0,40}(mutation|mutant|positive|activating|敏感突变|突变)/i, clause: { probe_type: 'gene_pathogenic', gene_symbol: 'EGFR' } },
  { pattern: /\bkras\b|\bkras\b[^.]{0,30}(mutation|g12|突变)/i, clause: { probe_type: 'gene_pathogenic', gene_symbol: 'KRAS' } },
  { pattern: /\bbraf\b[^.]{0,20}v600|v600e|braf 突变/i, clause: { probe_type: 'variant_exact', gene_symbol: 'BRAF', hgvs_p_list: ['p.Val600Glu'] } },
  { pattern: /\balk\b[^.]{0,30}(rearrangement|fusion|positive|positive)|alk 融合/i, clause: { probe_type: 'gene_pathogenic', gene_symbol: 'ALK' } },
  { pattern: /\bbrca[12]\b/i, clause: { probe_type: 'gene_pathogenic', gene_symbol: 'BRCA1' } },
  { pattern: /\bher2\b[^.]{0,20}(positive|amplif|overexpress)|her2 阳性/i, clause: { probe_type: 'quantitative_feature_range', feature_domain: 'protein_abundance', feature_id: 'ERBB2', min_value: 1 } },
  { pattern: /\bmsi-?h\b|dmmr|微卫星不稳定/i, clause: { probe_type: 'quantitative_feature_range', feature_domain: 'rna_pathway_score', feature_id: 'MSI', min_value: 1 } },
];

// `\b` never matches before a CJK character, so the Chinese alternatives are anchored by their own boundary class.
const WORD_START = '(?<![A-Za-z0-9_])';
const AGE_BETWEEN = new RegExp(`${WORD_START}(?:ages?|aged|age|年龄)[^\\d]{0,20}(\\d{1,3})\\s*(?:-|–|—|~|to|and|到|至|～)\\s*(\\d{1,3})\\s*(?:years?|y\\.?o\\.?|岁)`, 'i');
const AGE_MIN = new RegExp(`${WORD_START}(?:age[ds]?|aged|年龄)[^\\d]{0,15}(?:≥|>=|⩾|>|over|older than|above|at least|not less than|大于|以上)\\s*(\\d{1,3})\\s*(?:years?|y\\.?o\\.?|岁)?`, 'i');
const AGE_MAX = new RegExp(`${WORD_START}(?:age[sd]?|aged|年龄)[^\\d]{0,15}(?:≤|<=|⩽|<|under|younger than|below|up to|less than|小于|以下)\\s*(\\d{1,3})\\s*(?:years?|y\\.?o\\.?|岁)?`, 'i');
// A sex restriction is inferred only from wording that restricts: mentioning both sexes ("Males or non-pregnant
// females", "either sex", 男女不限) or a pregnancy / contraception precaution says nothing about who may enrol.
const BOTH_SEXES = /\b(?:males?|men|females?|women)\s*(?:,|or|and|\/|&|\bor\s+non-?pregnant\s+)\s*(?:non-?pregnant\s+)?(?:females?|women|males?|men)\b|\beither\s+sex\b|\ball\s+sexes\b|\bany\s+(?:sex|gender)\b|\bregardless\s+of\s+(?:the\s+)?(?:sex|gender)\b|男[^。；;\n]{0,4}女|女[^。；;\n]{0,4}男|性别不限|不论性别/i;
const FEMALE_ONLY = /\bpost-?menopausal\s+(?:women|females?)\b|\b(?:women|female\s+(?:participants|patients|subjects|volunteers)|females?)\s+only\b|\bmust\s+be\s+(?:a\s+)?(?:non-?pregnant\s+)?(?:female|woman)\b|\bfemale\s+(?:participants|patients|subjects|volunteers)\b(?!\s*(?:and|or|,)\s*(?:male|men))|\bfemales?\b[^.;]*\b(?:are\s+)?eligible\b(?![^.;]*\b(?:males?|men)\b)|女性|妇女/i;
const MALE_ONLY = /\b(?:men|male\s+(?:participants|patients|subjects|volunteers)|males?)\s+only\b|\bmust\s+be\s+(?:a\s+)?(?:male|man)\b|\bmale\s+(?:participants|patients|subjects|volunteers)\b(?!\s*(?:and|or|,)\s*(?:female|women))|男性/i;
/** Lab rules: the analyte alternatives are grouped, so the comparison and its value always belong to the same match. */
const ABOVE = '(?:≥|>=|⩾|>|above|greater than|at least|高于)';
const BELOW = '(?:≤|<=|⩽|<|under|below|less than|低于)';

const LABS: Array<{ pattern: RegExp; lab: (value: number) => LabSpec }> = [
  { pattern: new RegExp(`${WORD_START}e?gfr\\b[^.\\d]{0,20}${ABOVE}\\s*(\\d{1,3})`, 'i'), lab: (value) => ({ loinc: '33914-3', min: value, unit: 'mL/min/{1.73_m2}' }) },
  { pattern: new RegExp(`${WORD_START}(?:hba1c|glycated hemoglobin|糖化血红蛋白)[^.\\d]{0,15}${BELOW}\\s*(\\d{1,2}(?:\\.\\d)?)\\s*%?`, 'i'), lab: (value) => ({ loinc: '4548-4', max: value, unit: '%' }) },
  { pattern: new RegExp(`${WORD_START}ldl(?:-?c)?\\b[^.\\d]{0,20}${BELOW}\\s*(\\d{2,3})\\s*(?:mg\/dl)?`, 'i'), lab: (value) => ({ loinc: '2089-1', max: value, unit: 'mg/dL' }) },
  { pattern: new RegExp(`${WORD_START}platelets?\\b[^.\\d]{0,20}${ABOVE}\\s*(\\d{2,4})`, 'i'), lab: (value) => ({ loinc: '26515-7', min: value, unit: '10*3/uL' }) },
  { pattern: new RegExp(`${WORD_START}hemoglobin\\b[^.\\d]{0,20}${ABOVE}\\s*(\\d{1,2}(?:\\.\\d)?)\\s*(?:g\/dl)?`, 'i'), lab: (value) => ({ loinc: '718-7', min: value, unit: 'g/dL' }) },
  { pattern: new RegExp(`${WORD_START}(?:alt|alanine(?: aminotransferase)?)\\b[^.\\d]{0,25}${BELOW}\\s*(\\d{2,3})`, 'i'), lab: (value) => ({ loinc: '1742-6', max: value, unit: 'U/L' }) },
];

const EXCLUSION_CUES = /\b(?:exclud|must not|should not|no history|without|contraindicat|not eligible|unlikely to)\b|排除|除外|不得|禁忌/i;
const INCLUSION_HEADING = /^(?:inclusion criteria|纳入标准|入组标准|入选标准)/i;
const EXCLUSION_HEADING = /^(?:exclusion criteria|排除标准|剔除标准)/i;

export interface CompileResult {
  stage1_cql_elm: Record<string, unknown>;
  stage1_omics_probes: { logic_operator: 'AND' | 'OR'; clauses: OmicsProbeClause[] };
  stage2_llm_criteria: Stage2Criterion[];
  warnings: string[];
  /** Fragments of the text no rule understood, for the author to review. */
  unparsed: string[];
}

export interface CompileInput {
  natural_language: string;
  scenario_type?: DemandScenarioType;
  id?: string;
}

/** Splits eligibility prose into sentences / bullets and tags inclusion vs exclusion. */
export function splitCriteria(text: string): Array<{ text: string; type: 'inclusion' | 'exclusion' }> {
  const sections = text.split(/\n+/).flatMap((line) => line.split(/(?<=[.;。；])\s+(?=[A-Z\u4e00-\u9fff])/));
  let mode: 'inclusion' | 'exclusion' | undefined;
  const out: Array<{ text: string; type: 'inclusion' | 'exclusion' }> = [];
  for (const raw of sections) {
    const line = raw.replace(/^\s*(?:[-*•]|\d+[.)])\s*/, '').trim();
    if (!line) continue;
    if (INCLUSION_HEADING.test(line)) {
      mode = 'inclusion';
      continue;
    }
    if (EXCLUSION_HEADING.test(line)) {
      mode = 'exclusion';
      continue;
    }
    if (mode) out.push({ text: line, type: mode });
    else out.push({ text: line, type: EXCLUSION_CUES.test(line) ? 'exclusion' : 'inclusion' });
  }
  return out;
}

/** Everything the deterministic analyser understood about an eligibility text, before it becomes ELM. */
export interface EligibilityAnalysis {
  conditions: ConditionSpec[];
  excludeConditions: ConditionSpec[];
  ageMin?: number;
  ageMax?: number;
  sex?: 'male' | 'female';
  labs: LabSpec[];
  clauses: OmicsProbeClause[];
  criteria: Array<{ text: string; type: 'inclusion' | 'exclusion' }>;
  unparsed: string[];
  warnings: string[];
}

/** Which single sex a criterion sentence restricts enrolment to, if any. */
export function isSexRestriction(sentence: string): 'male' | 'female' | undefined {
  if (BOTH_SEXES.test(sentence)) return undefined;
  if (FEMALE_ONLY.test(sentence)) return 'female';
  if (MALE_ONLY.test(sentence)) return 'male';
  return undefined;
}

/** The deterministic analyser: lexicon-driven, no model involved. Conditions are read per criterion sentence so an exclusion stays an exclusion. */
export function analyzeEligibility(text: string): EligibilityAnalysis {
  const warnings: string[] = [];
  const unparsed: string[] = [];
  const conditions: ConditionSpec[] = [];
  const excludeConditions: ConditionSpec[] = [];
  const clauses: OmicsProbeClause[] = [];
  const labs: LabSpec[] = [];
  const criteria = splitCriteria(text);
  const understoodBy = (sentence: string) => CONDITION_LEXICON.some((e) => e.pattern.test(sentence)) || GENE_PROBES.some((p) => p.pattern.test(sentence)) || LABS.some((l) => l.pattern.test(sentence)) || AGE_BETWEEN.test(sentence) || AGE_MIN.test(sentence) || AGE_MAX.test(sentence) || isSexRestriction(sentence);
  for (const criterion of criteria) {
    const target = criterion.type === 'exclusion' ? excludeConditions : conditions;
    for (const entry of CONDITION_LEXICON) if (entry.pattern.test(criterion.text)) target.push(...entry.codes);
    if (!understoodBy(criterion.text)) unparsed.push(criterion.text);
  }
  // An exclusion section may also negate what the inclusion section requires: keep only exclusions that are not also inclusions.
  const inclusionKeys = new Set(conditions.map((c) => c.code));
  for (let i = excludeConditions.length - 1; i >= 0; i -= 1) if (inclusionKeys.has(excludeConditions[i]!.code)) excludeConditions.splice(i, 1);
  for (const probe of GENE_PROBES) if (probe.pattern.test(text)) clauses.push({ probe_id: `probe_${clauses.length + 1}`, ...probe.clause });
  for (const { pattern, lab } of LABS) {
    const match = pattern.exec(text);
    if (match?.[1] !== undefined) labs.push(lab(Number(match[1])));
  }
  const between = AGE_BETWEEN.exec(text);
  const minMatch = AGE_MIN.exec(text);
  const maxMatch = AGE_MAX.exec(text);
  const ageMin = between ? Number(between[1]) : minMatch ? Number(minMatch[1]) : undefined;
  const ageMax = between ? Number(between[2]) : maxMatch ? Number(maxMatch[1]) : undefined;
  if (ageMin !== undefined && ageMax !== undefined && ageMax - ageMin < 5) warnings.push(`年龄区间 [${ageMin}, ${ageMax}] 跨度不足 5 岁：R3 会拒绝过窄的年龄区间（儿科研究需人工特批 ≥ 2 岁）`);
  const femaleOnly = criteria.filter((criterion) => isSexRestriction(criterion.text) === 'female').length;
  const maleOnly = criteria.filter((criterion) => isSexRestriction(criterion.text) === 'male').length;
  if (femaleOnly && maleOnly) warnings.push('文本同时出现仅限女性与仅限男性的表述：未生成性别条件，请人工确认');
  const sex = femaleOnly && !maleOnly ? ('female' as const) : maleOnly && !femaleOnly ? ('male' as const) : undefined;
  if (!conditions.length && !excludeConditions.length && !clauses.length && !labs.length && ageMin === undefined && ageMax === undefined && !sex) warnings.push('未能从文本中识别任何结构化条件：请改写或手工补充 stage1 条件');
  return { conditions, excludeConditions, ageMin, ageMax, sex, labs, clauses, criteria: criteria.length ? criteria : [{ text: text.trim(), type: 'inclusion' }], unparsed, warnings };
}

/** The deterministic compiler: lexicon-driven, no model involved; the analysis is turned into ELM, probes and stage-2 criteria. */
export function compileNaturalLanguage(input: CompileInput): CompileResult {
  const analysis = analyzeEligibility(input.natural_language);
  const { criteria, conditions, excludeConditions, labs, clauses, unparsed, warnings } = analysis;
  const stage2: Stage2Criterion[] = criteria.map((criterion, index) => ({ criterion_id: `${criterion.type === 'inclusion' ? 'inc' : 'exc'}_${String(index + 1).padStart(2, '0')}`, type: criterion.type, text: criterion.text.slice(0, 500), weight: 1, mandatory: true }));
  return {
    stage1_cql_elm: buildElmLibrary({ id: input.id ?? 'draft', conditions, excludeConditions, ageMinYears: analysis.ageMin, ageMaxYears: analysis.ageMax, sex: analysis.sex, labs }),
    stage1_omics_probes: { logic_operator: 'AND', clauses },
    stage2_llm_criteria: stage2,
    warnings,
    unparsed,
  };
}

/** Optional LLM rewrite of the stage-2 criteria; the deterministic result is kept when the model fails validation. */
export async function refineWithLlm(result: CompileResult, input: CompileInput, config: RelayConfig): Promise<CompileResult> {
  if (!config.llm) return result;
  try {
    const response = await fetch(`${config.llm.endpoint.replace(/\/$/, '')}/chat/completions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...(config.llm.apiKey ? { authorization: `Bearer ${config.llm.apiKey}` } : {}) },
      body: JSON.stringify({
        model: config.llm.model,
        temperature: 0,
        response_format: { type: 'json_object' },
        messages: [
          { role: 'system', content: 'You convert clinical trial eligibility prose into a JSON object {"criteria":[{"criterion_id":string,"type":"inclusion"|"exclusion","text":string,"weight":number,"mandatory":boolean}]}. Keep each criterion short and faithful. Reply with JSON only.' },
          { role: 'user', content: input.natural_language.slice(0, 12_000) },
        ],
      }),
      signal: AbortSignal.timeout(30_000),
    });
    if (!response.ok) throw new Error(`llm ${response.status}`);
    const json = (await response.json()) as { choices?: Array<{ message?: { content?: string } }> };
    const parsed = JSON.parse(json.choices?.[0]?.message?.content ?? '{}') as { criteria?: unknown };
    if (!Array.isArray(parsed.criteria)) throw new Error('llm returned no criteria array');
    const criteria: Stage2Criterion[] = parsed.criteria
      .filter((c): c is Stage2Criterion => !!c && typeof c === 'object' && typeof (c as Stage2Criterion).text === 'string' && ['inclusion', 'exclusion'].includes((c as Stage2Criterion).type))
      .map((c, index) => ({ criterion_id: `${c.type === 'inclusion' ? 'inc' : 'exc'}_${String(index + 1).padStart(2, '0')}`, type: c.type, text: c.text.slice(0, 500), weight: typeof c.weight === 'number' && c.weight >= 0.1 && c.weight <= 1 ? c.weight : 1, mandatory: c.mandatory ?? true }));
    if (criteria.length) return { ...result, stage2_llm_criteria: criteria };
  } catch (error) {
    return { ...result, warnings: [...result.warnings, `LLM 改写未成功，已保留确定性编译结果：${error instanceof Error ? error.message : String(error)}`] };
  }
  return result;
}

/** Runs the R3 audit on a compiled draft so an author learns about red lines before submitting. */
export function auditCompiled(result: CompileResult): { rejected: string[]; manual: string[] } {
  const audit = auditCql(result.stage1_cql_elm);
  return { rejected: audit.findings.map((f) => `${f.reason}：${f.evidence.join('；')}`), manual: audit.manualFlags };
}
