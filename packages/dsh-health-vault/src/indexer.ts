/**
 * Turning stored FHIR resources into the rows the PRD's index tables hold:
 * the primary code, the clinical date, the FTS5 text (Chinese characters spaced
 * so the `unicode61` tokenizer sees them one by one) and the SI-normalised
 * `clinical_observations_idx` rows that trend charts and Stage 1 CQL read.
 */
import {
  analyteByLoinc,
  analyteByKey,
  displayUnit,
  flagAgainstRange,
  applicableReferenceRange,
  measurementNumber,
  measurementTime,
  quantityUnit,
  isRecord,
  qualitativeFlag,
  referenceRangeFor,
  SYSTEMS,
  toIsoUtc,
  tryConvertUnit,
  ucumUnit,
  type AnalyteDef,
  type FhirQuantity,
  type FhirResource,
  type InterpretationFlag,
} from '@lifemesh/dsh-health-core/util';
import { distinctCoding, observationClock, observationIssue } from './observation.ts';

export interface PrimaryCode {
  system?: string;
  code?: string;
  version?: string;
  display?: string;
}

const CODE_SYSTEM_RANK: readonly string[] = [SYSTEMS.loinc, SYSTEMS.snomed, SYSTEMS.icd10, SYSTEMS.rxnorm, SYSTEMS.hgnc, SYSTEMS.hgvs, SYSTEMS.cvx, SYSTEMS.atc];

type Coding = { system?: string; code?: string; display?: string; version?: string };
type Concept = { coding?: Coding[]; text?: string };

function asConcept(value: unknown): Concept | undefined {
  return isRecord(value) ? { coding: Array.isArray(value.coding) ? (value.coding as Coding[]).filter((c) => isRecord(c) && typeof c.code === 'string') : undefined, text: typeof value.text === 'string' ? value.text : undefined } : undefined;
}

function bestCode(concept: Concept | undefined): PrimaryCode | undefined {
  if (!concept?.coding?.length) return concept?.text ? { display: concept.text } : undefined;
  let best: { coding: Coding; rank: number } | undefined;
  concept.coding.forEach((coding, index) => {
    const rank = CODE_SYSTEM_RANK.indexOf(coding.system ?? '');
    const score = rank === -1 ? CODE_SYSTEM_RANK.length + index : rank;
    if (!best || score < best.rank) best = { coding, rank: score };
  });
  return { system: best!.coding.system, code: best!.coding.code, version: best!.coding.version, display: best!.coding.display ?? concept.text };
}

/** The one code that identifies the resource for matching and trend charts (LOINC before SNOMED CT before ICD-10 …). */
export function primaryCodeOf(resource: FhirResource): PrimaryCode | undefined {
  const r = resource;
  switch (r.resourceType) {
    case 'Observation':
    case 'Condition':
    case 'AllergyIntolerance':
    case 'Procedure':
    case 'DiagnosticReport':
    case 'Specimen':
      return bestCode(asConcept(r.code));
    case 'MedicationStatement':
    case 'MedicationRequest':
      return bestCode(asConcept(r.medicationCodeableConcept));
    case 'Immunization':
      return bestCode(asConcept(r.vaccineCode));
    case 'DocumentReference':
      return bestCode(asConcept(r.type));
    case 'Encounter':
      return bestCode(asConcept((r.type as unknown[] | undefined)?.[0])) ?? bestCode(asConcept(r.class));
    case 'FamilyMemberHistory': {
      const condition = (r.condition as Array<{ code?: unknown }> | undefined)?.[0];
      return condition ? bestCode(asConcept(condition.code)) : undefined;
    }
    default:
      return undefined;
  }
}

function startOf(period: unknown): unknown {
  return isRecord(period) ? period.start : undefined;
}

/** Clinical date in ISO-8601 UTC: when the fact was observed, not when it was recorded. */
export function effectiveDateOf(resource: FhirResource): string | undefined {
  const r = resource;
  let candidates: unknown[];
  switch (r.resourceType) {
    case 'Observation':
      return measurementTime(observationClock(r), true);
    case 'Condition':
      candidates = [r.onsetDateTime, startOf(r.onsetPeriod), r.recordedDate, r.abatementDateTime];
      break;
    case 'AllergyIntolerance':
      candidates = [r.onsetDateTime, r.recordedDate, r.lastOccurrence];
      break;
    case 'MedicationStatement':
      candidates = [r.effectiveDateTime, startOf(r.effectivePeriod), r.dateAsserted];
      break;
    case 'MedicationRequest':
      candidates = [r.authoredOn, r.effectiveDateTime, startOf(r.effectivePeriod)];
      break;
    case 'Immunization':
      candidates = [r.occurrenceDateTime, r.recorded];
      break;
    case 'Procedure':
      candidates = [r.performedDateTime, startOf(r.performedPeriod)];
      break;
    case 'Encounter':
      candidates = [startOf(r.period), isRecord(r.period) ? r.period.end : undefined];
      break;
    case 'DiagnosticReport':
      candidates = [r.effectiveDateTime, startOf(r.effectivePeriod), r.issued];
      break;
    case 'DocumentReference':
      candidates = [r.date, startOf(isRecord(r.context) ? r.context.period : undefined)];
      break;
    case 'Specimen':
      candidates = [isRecord(r.collection) ? r.collection.collectedDateTime : undefined, r.receivedTime];
      break;
    case 'Patient':
      candidates = [r.birthDate];
      break;
    default:
      candidates = [r.date, r.recordedDate, r.issued];
  }
  for (const candidate of candidates) {
    const iso = typeof candidate === 'string' ? toIsoUtc(candidate) : undefined;
    if (iso) return iso;
  }
  return typeof r.meta?.lastUpdated === 'string' ? toIsoUtc(r.meta.lastUpdated) : undefined;
}

export function statusOf(resource: FhirResource): string | undefined {
  const r = resource;
  if (typeof r.status === 'string') return r.status;
  if (r.resourceType === 'Patient') return r.active === false ? 'inactive' : 'active';
  if (r.resourceType === 'DocumentReference' && typeof r.docStatus === 'string') return r.docStatus;
  return undefined;
}

// ---------------------------------------------------------------------------
// Full text
// ---------------------------------------------------------------------------

const TEXT_KEYS = new Set(['text', 'display', 'title', 'valueString', 'conclusion', 'description', 'family', 'given', 'div']);
const SKIP_KEYS = new Set(['extension', 'modifierExtension', 'meta', 'reference', 'system']);
const CJK = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/u;

/** Put a space on both sides of every CJK character so unicode61 indexes each one as a token. */
export function spaceCjk(text: string): string {
  let out = '';
  for (const ch of text) {
    if (CJK.test(ch)) {
      if (out && !out.endsWith(' ')) out += ' ';
      out += ch;
      out += ' ';
    } else {
      out += ch;
    }
  }
  return out.replace(/[ \t]+/g, ' ').replace(/ +\n/g, '\n').trim();
}

/** Undo `spaceCjk` for display (snippets). */
export function despaceCjk(text: string): string {
  return text.replace(/([\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]) (?=[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]|[，。、；：！？）」』])/gu, '$1');
}

function stripHtml(div: string): string {
  return div
    .replace(/<[^>]+>/g, ' ')
    .replace(/&[a-z#0-9]+;/gi, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function collectText(node: unknown, out: string[]): void {
  if (Array.isArray(node)) {
    for (const item of node) collectText(item, out);
    return;
  }
  if (!isRecord(node)) return;
  for (const [key, value] of Object.entries(node)) {
    if (SKIP_KEYS.has(key)) continue;
    if (TEXT_KEYS.has(key) && typeof value === 'string') out.push(key === 'div' ? stripHtml(value) : value);
    else collectText(value, out);
  }
}

/** Everything a person would search for in a resource: display names, narrative, values, notes. */
export function searchableTextOf(resource: FhirResource): string {
  const parts: string[] = [resource.resourceType];
  collectText(resource, parts);
  return spaceCjk(parts.filter(Boolean).join('\n')).slice(0, 60_000);
}

// ---------------------------------------------------------------------------
// Observation index rows
// ---------------------------------------------------------------------------

export interface ObservationIndexRow {
  obsIdxId: string;
  resourceUid: string;
  profileId: string;
  loincCode?: string;
  analyteName: string;
  valueNumeric?: number;
  unitUcum?: string;
  rawValueText?: string;
  refRangeLow?: number;
  refRangeHigh?: number;
  interpretationFlag?: InterpretationFlag;
  observedAt: string;
  unitUnverified?: boolean;
  rangeUnverified?: boolean;
  codingVersion?: string;
}

export interface ObservationIndexContext {
  profileId: string;
  resourceUid: string;
  sex?: 'male' | 'female';
  /** Kept for callers compiled against the previous interface. Never a sampling clock. */
  fallbackObservedAt?: string;
  specimen?: FhirResource;
}

const FLAG_SET: readonly string[] = ['L', 'LL', 'N', 'H', 'HH', 'A', 'POS', 'NEG'];

function printedFlag(interpretation: unknown): InterpretationFlag | undefined {
  if (!Array.isArray(interpretation)) return;
  const flags = new Set(interpretation.flatMap(i => asConcept(i)?.coding ?? [])
    .filter(c => c.system === SYSTEMS.interpretation && c.code && FLAG_SET.includes(c.code)).map(c => c.code));
  if (flags.size === 1) return [...flags][0] as InterpretationFlag;
}

/** A scalar encoded as text still needs a real unit. A comparator, range,
 * special value or ambiguous decimal is left in the original as text. */
export function parseNumericText(text: string): { value: number; unit?: string } | undefined {
  const match = /^([+-]?(?:\d+(?:\.\d+)?|\.\d+)(?:[Ee][+-]?\d{1,3})?)\s*(\S*)$/.exec(text.trim());
  if (!match) return;
  const value = measurementNumber(match[1]);
  const unit = match[2];
  if (value === undefined || (unit && tryConvertUnit(1, unit, unit) === undefined)) return;
  return { value, ...(unit ? { unit } : {}) };
}

function referenceBounds(ranges: unknown, sex: ObservationIndexContext['sex'], analyte: AnalyteDef) {
  const range = applicableReferenceRange(ranges, sex);
  const convert = (q?: FhirQuantity) => {
    if (!q || q.comparator !== undefined || typeof q.value !== 'number') return;
    const unit = quantityUnit(q);
    if (unit) return tryConvertUnit(q.value, unit, analyte.siUnit, { analyte });
  };
  const low = convert(range?.low), high = convert(range?.high);
  if (!range || (range.low !== undefined && low === undefined) || (range.high !== undefined && high === undefined) ||
      (low === undefined && high === undefined) || (low !== undefined && high !== undefined && low > high)) return;
  return { low, high };
}

function rowFor(ctx: ObservationIndexContext, resource: FhirResource, part: Record<string, unknown>,
    observedAt: string, obsIdxId: string): ObservationIndexRow | undefined {
  if (observationIssue(resource, part)) return;
  const concept = asConcept(part.code);
  const coding = bestCode(concept);
  const loincCode = coding?.system === SYSTEMS.loinc && distinctCoding(concept?.coding ?? [], SYSTEMS.loinc)
    ? coding.code : undefined;
  const analyte = loincCode ? analyteByLoinc(loincCode) : undefined;
  const base: ObservationIndexRow = {
    obsIdxId, resourceUid: ctx.resourceUid, profileId: ctx.profileId, observedAt,
    loincCode, analyteName: analyte?.en ?? coding?.display ?? concept?.text ?? coding?.code ?? 'unknown',
    codingVersion: coding?.version, interpretationFlag: printedFlag(part.interpretation),
  };
  let quantity: FhirQuantity | undefined;
  if (isRecord(part.valueQuantity)) {
    quantity = part.valueQuantity;
    if (typeof quantity.value !== 'number' || !Number.isFinite(quantity.value)) return;
    base.rawValueText = String(quantity.comparator ?? '') + quantity.value + (quantity.unit ?? quantity.code ?? '');
  } else if (typeof part.valueString === 'string') {
    base.rawValueText = part.valueString;
    quantity = parseNumericText(part.valueString);
    if (!quantity) base.interpretationFlag ??= qualitativeFlag(part.valueString);
  } else if (isRecord(part.valueCodeableConcept)) {
    const c = asConcept(part.valueCodeableConcept);
    base.rawValueText = c?.text ?? c?.coding?.[0]?.display ?? c?.coding?.[0]?.code;
  } else if (typeof part.valueBoolean === 'boolean' || typeof part.valueInteger === 'number') {
    base.rawValueText = String(part.valueBoolean ?? part.valueInteger);
  } else if (isRecord(part.valueRange)) {
    base.rawValueText = JSON.stringify(part.valueRange);
  } else return;

  if (!quantity || !loincCode || quantity.comparator !== undefined || quantity.value === undefined) return base;
  const rawUnit = quantityUnit(quantity);
  if (!rawUnit && (quantity.system !== undefined || quantity.code !== undefined || quantity.unit !== undefined)) return base;
  const normalized = analyte && rawUnit ? tryConvertUnit(quantity.value, rawUnit, analyte.siUnit, { analyte }) : undefined;
  if (!analyte || normalized === undefined) {
    return { ...base, unitUnverified: true, valueNumeric: quantity.value, unitUcum: rawUnit };
  }
  const range = referenceBounds(part.referenceRange, ctx.sex, analyte);
  return {
    ...base, unitUcum: analyte.siUnit, valueNumeric: normalized,
    refRangeLow: range?.low, refRangeHigh: range?.high,
    rangeUnverified: part.referenceRange !== undefined && !range,
    interpretationFlag: base.interpretationFlag ?? (range ? flagAgainstRange(normalized, range.low, range.high) : undefined),
  };
}

/** One row per value. The original FHIR record retains non-point data. */
export function observationIndexRows(resource: FhirResource, ctx: ObservationIndexContext): ObservationIndexRow[] {
  if (resource.resourceType !== 'Observation') return [];
  const observedAt = effectiveDateOf(resource);
  if (!observedAt || (resource.specimen !== undefined && (!isRecord(resource.specimen) ||
      (resource.specimen.reference !== undefined && !ctx.specimen)))) return [];
  const rows: ObservationIndexRow[] = [];
  const main = rowFor(ctx, resource, resource, observedAt, ctx.resourceUid);
  if (main) rows.push(main);
  if (Array.isArray(resource.component)) resource.component.forEach((component, index) => {
    if (!isRecord(component)) return;
    const row = rowFor(ctx, resource, component, observedAt, ctx.resourceUid + '#' + index);
    if (row) rows.push(row);
  });
  return rows;
}

/** Reference range from the dictionary (SI unit) for a lab row whose report printed none. */
export function dictionaryRange(loincCode: string | undefined, sex?: 'male' | 'female', ageYears?: number): { low?: number; high?: number; unit?: string } | undefined {
  const analyte = loincCode ? analyteByLoinc(loincCode) : undefined;
  if (!analyte) return undefined;
  const range = referenceRangeFor(analyte, sex, ageYears);
  return range ? { low: range.low, high: range.high, unit: analyte.siUnit } : undefined;
}

export function analyteFor(loincCode: string | undefined, key?: string): AnalyteDef | undefined {
  return (key ? analyteByKey(key) : undefined) ?? (loincCode ? analyteByLoinc(loincCode) : undefined);
}

/** "5.4 %" or "8.1 mmol/L (H)" — the lab tools' human-readable value. */
export function describeLabValue(value: number | undefined, unit: string | undefined, flag: InterpretationFlag | undefined): string {
  const number = value === undefined ? '?' : Number.isInteger(value) ? String(value) : String(Number(value.toFixed(3)));
  return `${number} ${displayUnit(unit)}${flag && flag !== 'N' ? ` (${flag})` : ''}`;
}

