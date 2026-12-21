/** Local regression utilities. Matching does not call a provider or an embedding service.
 * Similarity is useful for finding excerpts, never for deciding eligibility. */
import type { CriterionEvidence, CriterionVerdict, HybridSearchHit, ProvenanceTier, Stage2Criterion } from '@lifemesh/dsh-health-core/contracts';

type FhirResource = Record<string, unknown>;

export interface Stage2Model {
  complete(input: { system: string; prompt: string; maxTokens: number }): Promise<{ text: string; usageTokens?: number }>;
}

/** One record extract offered to the model, already reduced to its clinical content. */
/** `Stage1Fact` sources carry what Stage 1 computed (age band, sex) and have no tier of their own. */
export const FACT_RESOURCE_TYPE = 'Stage1Fact';

export interface ContextSource {
  resourceUid: string;
  resourceType: string;
  provenanceTier?: ProvenanceTier;
  effectiveDate?: string;
  text: string;
}

/** Stage 1 evidence for local review. These hints cannot establish a semantic verdict. */
export interface Stage1Hint {
  statement: string;
  label: string;
  resourceUids: string[];
}

export interface ContextVault {
  hybridSearch(profileId: string, query: string, topK: number): Promise<HybridSearchHit[]>;
  listFhirJson(profileId: string, resourceTypes?: readonly string[]): Array<{ resourceUid: string; resource: FhirResource; tier: ProvenanceTier }>;
}

export interface Stage2Result {
  evaluations: CriterionEvidence[];
  score: { status: 'UNDETERMINED'; score: null; reasons: string[] };
  modelUsed: boolean;
  tokensUsed: number;
  warnings: string[];
}

const VERDICTS: readonly CriterionVerdict[] = ['MET', 'NOT_MET', 'UNKNOWN_MISSING_TEST', 'UNKNOWN_AMBIGUOUS'];

const STOP_WORDS = new Set(['the', 'a', 'an', 'and', 'or', 'of', 'to', 'with', 'without', 'who', 'have', 'has', 'had', 'is', 'are', 'be', 'been', 'patient', 'patients', 'years', 'year', 'old', 'age', 'aged', 'between', 'must', 'prior', 'history', 'documented', 'confirmed', 'diagnosis', 'diagnosed', 'evidence', 'within', 'at', 'least', 'no', 'not', 'any', 'all', 'for', 'in', 'on', 'by', 'from', 'than', 'more', 'less', '的', '有', '无', '且', '或', '与', '和', '者', '患者', '诊断', '确诊', '既往', '内', '小于', '大于']);

/** A word is a run of letters or digits that is not Han; Han runs are handled as bigrams. */
const TOKEN_PATTERN = new RegExp(String.raw`\p{Script=Han}+|(?:(?!\p{Script=Han})[\p{L}\p{N}])+(?:[-_](?:(?!\p{Script=Han})[\p{L}\p{N}])+)*`, 'gu');

/** Words plus CJK bigrams, so Chinese extracts match Chinese criteria the same way English ones do. */
export function tokens(text: string): Set<string> {
  const out = new Set<string>();
  for (const raw of text.toLowerCase().match(TOKEN_PATTERN) ?? []) {
    if (/^\p{Script=Han}+$/u.test(raw)) {
      if (raw.length <= 2) {
        if (raw.length === 2) out.add(raw);
      } else for (let index = 0; index + 2 <= raw.length; index += 1) out.add(raw.slice(index, index + 2));
    } else if (raw.length >= 2 && !STOP_WORDS.has(raw)) out.add(raw);
  }
  return out;
}

const overlap = (a: Set<string>, b: Set<string>): number => {
  let shared = 0;
  for (const token of a) if (b.has(token)) shared += 1;
  return shared;
};

const asRecord = (value: unknown): Record<string, unknown> => (value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : {});
const asList = (value: unknown): unknown[] => (Array.isArray(value) ? value : []);

function codeText(concept: unknown): string {
  const record = asRecord(concept);
  const coding = asRecord(asList(record['coding'])[0]);
  return [text(record['text']), text(coding['display']), coding['code'] ? `${text(coding['code'])}${coding['system'] ? ` (${text(coding['system']).replace(/^https?:\/\//, '')})` : ''}` : '']
    .filter(Boolean)
    .join(' · ');
}

function text(value: unknown): string {
  return typeof value === 'string' ? value.trim() : '';
}

function dateOf(resource: Record<string, unknown>): string {
  for (const key of ['effectiveDateTime', 'onsetDateTime', 'performedPeriod', 'effectivePeriod', 'authoredOn', 'issued', 'recordedDate', 'occurrenceDateTime', 'date', 'period']) {
    const value = resource[key];
    if (text(value)) return text(value);
    const start = text(asRecord(value)['start']);
    if (start) return start;
  }
  return '';
}

function valueText(observation: Record<string, unknown>): string {
  for (const [key, value] of Object.entries(observation)) {
    if (!key.startsWith('value')) continue;
    if (key === 'valueQuantity') {
      const quantity = asRecord(value);
      return `${quantity['value'] ?? ''}${quantity['unit'] ? ` ${text(quantity['unit'])}` : quantity['code'] ? ` ${text(quantity['code'])}` : ''}`.trim();
    }
    if (key === 'valueCodeableConcept') return codeText(value);
    if (typeof value === 'object') {
      if (text(asRecord(value)['value']) || typeof asRecord(value)['value'] === 'number') return String(asRecord(value)['value']);
      continue;
    }
    return String(value);
  }
  return asList(observation['component'])
    .map((component) => {
      const record = asRecord(component);
      return `${codeText(record['code'])}=${valueText(record)}`;
    })
    .join('; ');
}

/**
 * One line of local review text. Free text may contain identifiers and must stay on device.
 */
export function compactResource(resource: FhirResource, limit = 700): string {
  const type = text(resource['resourceType']) || 'Resource';
  const date = dateOf(resource);
  const head = `${type}${date ? ` [${date}]` : ''}: `;
  let body: string;
  switch (type) {
    case 'Patient':
      body = [resource['gender'] ? `sex ${text(resource['gender'])}` : '', resource['birthDate'] ? `born ${text(resource['birthDate'])}` : ''].filter(Boolean).join(', ');
      break;
    case 'Condition':
      body = [codeText(resource['code']), text(asRecord(resource['clinicalStatus'])['text']) ? `(${text(asRecord(resource['clinicalStatus'])['text'])})` : '', text(asRecord(resource['verificationStatus'])['text'])].filter(Boolean).join(' ');
      break;
    case 'Observation':
      body = [codeText(resource['code']), valueText(resource)].filter(Boolean).join(' = ');
      break;
    case 'AllergyIntolerance':
      body = [codeText(resource['code']), ...asList(resource['reaction']).map((reaction) => asList(asRecord(reaction)['manifestation']).map(codeText).join(', '))].filter(Boolean).join(' — reaction: ');
      break;
    case 'MedicationRequest':
    case 'MedicationStatement':
      body = [codeText(resource['medicationCodeableConcept']), text(asRecord(asList(resource['dosageInstruction'])[0])['text']), text(resource['status'])].filter(Boolean).join(' — ');
      break;
    case 'Immunization':
      body = [codeText(resource['vaccineCode']), text(resource['status'])].filter(Boolean).join(' — ');
      break;
    case 'Encounter':
      body = [...asList(resource['type']).map(codeText), ...asList(resource['reasonCode']).map(codeText), text(asRecord(asList(resource['class'])[0])['display'])].filter(Boolean).join(' — ');
      break;
    default: {
      const narrative = asRecord(asRecord(resource['text'])['div']);
      const pieces = [codeText(resource['type']), codeText(resource['code']), text(resource['description']), text(resource['title']), text(narrative['div']), ...asList(resource['result']).map(codeText)];
      body = pieces.filter(Boolean).join(' — ');
    }
  }
  const line = `${head}${body.replace(/\s+/g, ' ')}`;
  return line.length > limit ? `${line.slice(0, limit - 1)}…` : line;
}

export interface RetrieveContextOptions {
  /** @deprecated No embedding search is performed. */
  perCriterion?: number;
  /** Hard ceiling on local extracts. */
  maxSources?: number;
  /** Hard ceiling on context characters. */
  maxChars?: number;
}

/**
 * Local lexical recall only. Hybrid search may use a network embedding provider.
 */
export async function retrieveContext(vault: ContextVault, profileId: string, criteria: Stage2Criterion[], hints: Stage1Hint[] = [], options: RetrieveContextOptions = {}): Promise<ContextSource[]> {
  const maxSources = options.maxSources ?? 24;
  const maxChars = options.maxChars ?? 12_000;
  const all = vault.listFhirJson(profileId).filter((entry) => entry.resource['resourceType'] !== 'Patient');
  const byUid = new Map(all.map((entry) => [entry.resourceUid, entry]));
  const weight = new Map<string, number>();
  const add = (uid: string, points: number): void => void weight.set(uid, (weight.get(uid) ?? 0) + points);
  for (const criterion of criteria) {
    const needle = tokens(criterion.text);
    for (const entry of all) {
      const shared = [...needle].filter((token) => tokens(compactResource(entry.resource)).has(token));
      if (shared.length >= 2 || (shared.length === 1 && shared[0]!.length >= 5 && /\p{L}/u.test(shared[0]!))) add(entry.resourceUid, 0.5);
    }
  }
  for (const hint of hints) for (const uid of hint.resourceUids) add(uid, 100);
  const ranked = [...weight.entries()].sort((a, b) => b[1] - a[1]);
  const sources: ContextSource[] = [];
  let chars = 0;
  for (const [uid] of ranked) {
    const entry = byUid.get(uid);
    if (!entry) continue;
    const resourceText = compactResource(entry.resource);
    if (chars + resourceText.length > maxChars || sources.length >= maxSources) break;
    sources.push({ resourceUid: uid, resourceType: text(entry.resource['resourceType']), provenanceTier: entry.tier, ...(dateOf(entry.resource) ? { effectiveDate: dateOf(entry.resource) } : {}), text: resourceText });
    chars += resourceText.length;
    if (sources.length >= maxSources) break;
  }
  return sources;
}

/** Formats synthetic examples for local regression. No transport or provider is attached. */
export function buildPrompt(criteria: Stage2Criterion[], sources: ContextSource[], demand: { title?: string; summary?: string }): string {
  const lines = ['DEMAND', `${demand.title ?? ''}${demand.summary ? `\n${demand.summary.slice(0, 1200)}` : ''}`, '', 'CRITERIA'];
  for (const criterion of criteria) lines.push(`- [${criterion.criterion_id}] ${criterion.type}${criterion.mandatory === false ? ' (optional)' : ' (mandatory)'}: ${criterion.text}`);
  lines.push('', 'PATIENT RECORD EXTRACTS (id · resource · provenance tier · date)');
  sources.forEach((source, index) => lines.push(`${index + 1}. [${source.resourceUid}] ${source.resourceType} · ${source.provenanceTier ?? 'computed from the record'}${source.effectiveDate ? ` · ${source.effectiveDate}` : ''}\n   ${source.text}`));
  lines.push('', 'Items marked "computed from the record" are facts Stage 1 established from the Patient resource (age, sex); cite them like any extract.', 'Evaluate every criterion. Answer with the JSON object only.');
  return lines.join('\n');
}

/** The first balanced JSON object in a model reply, fenced or not. */
export function extractJsonObject(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    /* not bare JSON */
  }
  const fenced = /```(?:json)?\s*([\s\S]*?)```/.exec(text);
  if (fenced?.[1]) {
    try {
      return JSON.parse(fenced[1]);
    } catch {
      /* fall through to a bracket scan */
    }
  }
  const start = text.indexOf('{');
  if (start < 0) return undefined;
  let depth = 0;
  let inString = false;
  for (let index = start; index < text.length; index += 1) {
    const char = text[index];
    if (inString) {
      if (char === '\\') index += 1;
      else if (char === '"') inString = false;
      continue;
    }
    if (char === '"') inString = true;
    else if (char === '{') depth += 1;
    else if (char === '}') {
      depth -= 1;
      if (depth === 0) {
        try {
          return JSON.parse(text.slice(start, index + 1));
        } catch {
          return undefined;
        }
      }
    }
  }
  return undefined;
}

/** How well a quote is backed by the extract it cites. */
export function quoteSupport(quote: string, sourceText: string): 'verbatim' | 'fuzzy' | 'none' {
  const needle = quote.trim();
  if (needle.length < 4) return 'none';
  if (sourceText.includes(needle)) return 'verbatim';
  const quoteTokens = tokens(quote);
  if (!quoteTokens.size) return 'none';
  const have = tokens(sourceText);
  return overlap(quoteTokens, have) / quoteTokens.size >= 0.7 ? 'fuzzy' : 'none';
}

function normaliseVerdict(value: unknown): CriterionVerdict | undefined {
  const key = String(value ?? '')
    .toUpperCase()
    .replace(/[\s-]+/g, '_');
  if ((VERDICTS as readonly string[]).includes(key)) return key as CriterionVerdict;
  if (key === 'UNKNOWN') return 'UNKNOWN_AMBIGUOUS';
  return undefined;
}

/**
 * Checks the model's judgments against the extracts: unknown ids are dropped, unsupported quotes
 * downgrade confidence, a MET without support becomes UNKNOWN. Every intervention is reported.
 */
export function attributeEvidence(criteria: Stage2Criterion[], output: unknown, sources: ContextSource[]): { evaluations: CriterionEvidence[]; warnings: string[] } {
  const warnings: string[] = [];
  const known = new Map(sources.map((source) => [source.resourceUid, source]));
  const given = new Map<string, Record<string, unknown>>();
  const duplicate = new Set<string>();
  for (const item of asList(asRecord(output)['criteria_evaluations'])) {
    const record = asRecord(item);
    const id = text(record['criterion_id']);
    if (given.has(id)) duplicate.add(id);
    if (id) given.set(id, record);
  }
  for (const id of given.keys()) if (!criteria.some((criterion) => criterion.criterion_id === id)) warnings.push(`模型返回了未定义的条款 ${id}，已忽略`);
  const evaluations = criteria.map((criterion): CriterionEvidence => {
    const record = given.get(criterion.criterion_id);
    if (!record || duplicate.has(criterion.criterion_id)) {
      warnings.push(`模型没有评估条款 ${criterion.criterion_id}`);
      return { criterionId: criterion.criterion_id, verdict: 'UNKNOWN_AMBIGUOUS', confidence: 0.3, evidenceResourceUids: [], evidenceQuote: '', missingActionHint: '模型未返回该条款的判定，需重新评估或人工确认' };
    }
    const verdict = normaliseVerdict(record['verdict']);
    if (!verdict) warnings.push(`条款 ${criterion.criterion_id} 的判定无法识别（${String(record['verdict'])}），按未知处理`);
    const confidence = Math.min(1, Math.max(0, typeof record['confidence'] === 'number' && Number.isFinite(record['confidence']) ? record['confidence'] : 0.5));
    const uids = [...new Set(asList(record['evidence_resource_uids']).map((uid) => text(uid)))].filter((uid) => known.has(uid));
    const dropped = asList(record['evidence_resource_uids']).length - uids.length;
    if (dropped > 0) warnings.push(`条款 ${criterion.criterion_id} 引用了 ${dropped} 个不在上下文中的资源 id，已丢弃`);
    const quote = text(record['evidence_quote']);
    const supported = quote && uids.length && !dropped && uids.some(uid => quoteSupport(quote, known.get(uid)!.text) === 'verbatim');
    let finalVerdict: CriterionVerdict = verdict ?? 'UNKNOWN_AMBIGUOUS';
    let finalConfidence = confidence;
    let hint = text(record['missing_action_hint']) || undefined;
    if ((finalVerdict === 'MET' || finalVerdict === 'NOT_MET') && !supported) {
      warnings.push(`条款 ${criterion.criterion_id} ${uids.length ? '引用不在所引记录中' : '没有可引用的证据'}，改为未知`);
      finalVerdict = 'UNKNOWN_AMBIGUOUS';
      finalConfidence = Math.min(finalConfidence, 0.5);
      hint = '证据引用无法在档案中核实，需人工确认';
    }
    if (finalVerdict === 'UNKNOWN_MISSING_TEST' && !hint) hint = `需补充：${criterion.text} 所需的检查或报告`;
    return { criterionId: criterion.criterion_id, verdict: finalVerdict, confidence: Math.round(finalConfidence * 100) / 100, evidenceResourceUids: supported ? uids : [], evidenceQuote: supported ? quote : '', ...(hint ? { missingActionHint: hint } : {}) };
  });
  return { evaluations, warnings };
}

/**
 * Stage 1 facts without a resource behind them (age, sex) as citable sources, so the model can back a
 * criterion with them and the attribution check has something to verify the quote against.
 */
export function factSources(hints: Stage1Hint[]): ContextSource[] {
  const seen = new Set<string>();
  return hints
    .filter((hint) => !hint.resourceUids.length)
    .map((hint) => ({ resourceUid: `fact_${hint.statement.toLowerCase()}`, resourceType: FACT_RESOURCE_TYPE, text: hint.label }))
    .filter((source) => !seen.has(source.resourceUid) && seen.add(source.resourceUid));
}

/** Preserves the old function signature without deriving a verdict from term overlap. */
export function lexicalFallback(criteria: Stage2Criterion[], _sources: ContextSource[], _hints: Stage1Hint[]): CriterionEvidence[] {
  return criteria.map(criterion => ({
    criterionId: criterion.criterion_id, verdict: 'UNKNOWN_AMBIGUOUS', confidence: 0,
    evidenceResourceUids: [], evidenceQuote: '', missingActionHint: '语义条款尚未判定，请在本机核对',
  }));
}

export interface Stage2Input {
  criteria: Stage2Criterion[];
  sources: ContextSource[];
  hints?: Stage1Hint[];
  model?: Stage2Model;
  demand?: { title?: string; summary?: string };
  maxTokens?: number;
}

export async function runStage2(input: Stage2Input): Promise<Stage2Result> {
  const criteria = Array.isArray(input.criteria) ? input.criteria.filter(row => text(row?.criterion_id)) : [];
  const reasons = [criteria.length ? '语义条款尚未判定，请在本机核对' : '需求没有 Stage 2 条款'];
  return {
    evaluations: lexicalFallback(criteria, [], []),
    score: { status: 'UNDETERMINED', score: null, reasons },
    modelUsed: false, tokensUsed: 0, warnings: reasons,
  };
}
