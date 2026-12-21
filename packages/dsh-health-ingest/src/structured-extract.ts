/**
 * OCR output → structured FHIR drafts with per-field confidence (docs/01 §5.1
 * `StructuredExtract` → `CodeNormalize` → `ConfidenceGate`).
 *
 * Two extractors feed the same normaliser: a deterministic rule-based one
 * (lab tables and inline result lines mapped through the LOINC dictionary,
 * UCUM unit conversion, printed reference ranges) and an optional LLM one that
 * follows the PRD's "DSH 当前模型（遵循脱敏策略）抽取结构化 FHIR JSON". A draft
 * auto-commits only when every field is ≥ 0.95 and no value is an outlier.
 */
import { canonicalJsonStringify, createNumericObservation, createObservation, findAnalyte, measurementNumber, measurementTime, newResourceUid, normalizeTerm, quantityUnit, tryConvertUnit, type AnalyteDef, type FhirCodeableConcept } from '@lifemesh/dsh-health-core/util';
import type { OcrBlock, OcrTable } from '@lifemesh/dsh-health-core/contracts';
import type { FhirResource } from '@lifemesh/dsh-health-core/util';

export const AUTO_COMMIT_GATE = 0.95;

export interface FieldConfidence {
  path: string;
  confidence: number;
  page?: number;
  bbox?: [number, number, number, number];
}

export interface FlaggedField {
  path: string;
  value: unknown;
  confidence: number;
  reason: string;
}

export interface FhirDraft {
  resourceType: string;
  id: string;
  fhirJson: Record<string, unknown>;
  /** Human label for the review UI. */
  label: string;
  fields: FieldConfidence[];
  flaggedFields: FlaggedField[];
  autoCommit: boolean;
}

export interface ExtractionInput {
  text: string;
  tables: OcrTable[];
  blocks: OcrBlock[];
  patientId: string;
  sex?: 'male' | 'female';
  birthYear?: number;
  /** Document metadata only. Never used as a sampling time. */
  defaultDate?: string;
  lang?: 'zh' | 'en' | 'auto';
}

export type DraftExtractor = (input: ExtractionInput) => Promise<FhirDraft[]>;

export interface ParsedValue {
  kind: 'number' | 'qualitative' | 'unknown';
  value?: number;
  comparator?: '<' | '>' | '<=' | '>=';
  text?: string;
  flag?: string;
}

const UNIT = /^(?:mg\/dL|mg\/dl|mmol\/L|µmol\/L|umol\/L|μmol\/L|nmol\/L|pmol\/L|g\/L|g\/dL|mg\/L|µg\/L|ug\/L|ng\/mL|pg\/mL|µg\/mL|μg\/mL|ng\/L|U\/L|IU\/L|mIU\/L|μIU\/mL|µIU\/mL|uIU\/mL|IU\/mL|U\/mL|kU\/L|%|mm\[Hg\]|mmHg|cmH2O|℃|°C|°F|10\^9\/L|10\^12\/L|10\^6\/L|×10\^9\/L|×10\^12\/L|×10\^6\/L|\/L|\/min|\/h|mm\/h|fL|pg|mEq\/L|mmol|kg|g|cm|m\/s|ms|s|sec|秒|次\/分|mm|mL|dL|L|U|IU|mol|mL\/min|g\/g|mg\/g|mg\/mmol|mmol\/mol|%B|个\/L|\/μL|\/uL|\/HP|\/hpf)$/i;
const RANGE = /^([+-]?[\d.,]+)\s*(?:-|~|～|–|—|to|至)\s*([+-]?[\d.,]+)\s*([^\d\s]\S*)?$/i;
const SINGLE_LIMIT = /^(<=|>=|[<>])\s*([+-]?[\d.,]+)\s*([^\d\s]\S*)?$/;
const NUMBER = /^(<=|>=|[<>])?\s*([+-]?[\d.,]+(?:[eE][+-]?\d{1,3})?)\s*([↑↓*HL高低\s]*)$/i;
const QUALITATIVE = /^(阴性|阳性|弱阳性|可疑|±|\+|\+\+|\+\+\+|-|—|negative|positive|reactive|non-?reactive|normal|abnormal|detected|not detected|未见异常|可见|未见|正常|异常)$/i;
const DATE = /(\d{4})[-/.](\d{1,2})[-/.](\d{1,2})(?:(?:T|\s+)(\d{1,2}):(\d{2})(?::(\d{2})(\.\d+)?)?(?:\s*(Z|[+-]\d{2}:?\d{2}))?)?/;
const EVENT_LABEL = /检查日期|体检日期|检查时间|体检时间|采样时间|采集时间|标本采集|收集时间|采样日期|检验日期|Collected|Collection time|Specimen collected|Drawn/i;

function numericToken(text?: string) {
  return (text ?? '').trim().replace(/[０-９＞＜＋－，．＝]/g, c => c.normalize('NFKC')).replace(/≤/g, '<=').replace(/≥/g, '>=');
}

/** Free text has no declared locale. One comma before three digits could
 * mean either thousands or a decimal. Keep it for review. */
function reportNumber(raw: string): number | undefined {
  if (!raw.includes(',')) return measurementNumber(raw);
  if (/^[+-]?\d{1,3}(,\d{3})+\.\d+$/.test(raw)) return measurementNumber(raw.replaceAll(',', ''));
  if (/^[+-]?\d{1,3}(\.\d{3})+,\d+$/.test(raw)) return measurementNumber(raw.replaceAll('.', ''), ',');
  if (/^[+-]?\d{1,3},\d{3}$/.test(raw)) return;
  return measurementNumber(raw, ',');
}

export function parseLabValue(text: string | undefined): ParsedValue {
  const t = numericToken(text).replace(/\s+/g, ' ');
  if (!t || t === '-' || t === '/' || t === '—') return { kind: 'unknown' };
  const qualitative = QUALITATIVE.exec(t);
  if (qualitative) return { kind: 'qualitative', text: t, ...(/^(阳性|弱阳性|可疑|\+|\+\+|\+\+\+|positive|reactive|异常|abnormal|可见|detected)/i.test(t) ? { flag: 'POS' } : {}) };
  const m = NUMBER.exec(t);
  if (!m) return { kind: 'unknown' };
  const comparator = m[1] as ParsedValue['comparator'];
  const value = reportNumber(m[2]!);
  const marks = (m[3] ?? '').replace(/\s/g, '');
  if (value === undefined || (/[↑高H]/i.test(marks) && /[↓低L]/i.test(marks))) return { kind: 'unknown', text: t };
  const flag = /[↑高H]/i.test(marks) ? 'H' : /[↓低L]/i.test(marks) ? 'L' : undefined;
  return { kind: 'number', value, ...(comparator ? { comparator } : {}), ...(flag ? { flag } : {}) };
}

type PrintedRange = { low?: number; high?: number; unit?: string; text?: string };

export function parseReferenceRange(text: string | undefined): PrintedRange | undefined {
  const t = numericToken(text);
  const range = RANGE.exec(t);
  if (range) {
    const low = reportNumber(range[1]!), high = reportNumber(range[2]!);
    if (low === undefined || high === undefined || low > high) return;
    return { low, high, ...(range[3] ? { unit: range[3] } : {}) };
  }
  const single = SINGLE_LIMIT.exec(t);
  if (single) {
    const value = reportNumber(single[2]!);
    if (value === undefined) return;
    // R4 low/high endpoints are inclusive. A strict limit needs its text.
    return {
      ...(single[1]!.startsWith('<') ? { high: value } : { low: value }),
      ...(single[3] ? { unit: single[3] } : {}),
      ...(single[1]!.length === 1 ? { text: text!.trim() } : {}),
    };
  }
}

function looksLikeUnit(cell: string): boolean {
  return UNIT.test(cell.trim());
}

function looksLikeDate(cell: string): boolean {
  return DATE.test(cell);
}

function confForAnalyte(cell: string, analyte: AnalyteDef): number {
  const tokens = cell.split(/[\s/()（）\[\]，,;；:：]+/).map((t) => normalizeTerm(t)).filter(Boolean);
  const names = [analyte.key, analyte.en, analyte.zh, ...analyte.aliases].map((n) => normalizeTerm(n)).filter(Boolean);
  // "葡萄糖 GLU" is exact when one of its tokens is a dictionary name; "血糖(空腹)" style substrings are a weaker match.
  return tokens.some((t) => names.some((n) => n === t)) ? 0.98 : 0.85;
}

// Current analyte dictionary covers serum/plasma and whole blood, not
// urine assays with overlapping abbreviations (GLU, WBC, PRO, ...).
function isUrineSpecimen(text: string): boolean {
  return /尿(?:液|常规|检|沉渣|糖|葡萄糖|蛋白|白蛋白|胆原|胆红素|比重|酮体|红细胞|白细胞|潜血|隐血|肌酐|酸碱度)|\burine\b|\burinalysis\b/i.test(text.normalize('NFKC'));
}

/** Dictionary lookup tolerant of the way labs write names ("钾 K", "葡萄糖(GLU)", "HbA1c 糖化血红蛋白"). */
export function findAnalyteInCell(cell: string | undefined): AnalyteDef | undefined {
  if (!cell || !cell.trim()) return undefined;
  if (isUrineSpecimen(cell)) return undefined;
  const whole = findAnalyte(cell);
  if (whole) return whole;
  const tokens = cell.split(/[\s/()（）\[\]，,;；:：]+/).map((t) => t.trim()).filter((t) => t.length >= 1);
  // Longest tokens first: the Chinese full name beats a one-letter abbreviation.
  for (const token of tokens.sort((a, b) => b.length - a.length)) {
    const found = findAnalyte(token);
    if (found) return found;
  }
  return undefined;
}

function blockConfidence(blocks: OcrBlock[], page: number, rowCells: string[]): number {
  if (!blocks.length) return 1;
  const pageBlocks = blocks.filter((b) => b.page === page);
  if (!pageBlocks.length) return 1;
  const hit = pageBlocks.filter((b) => rowCells.some((c) => c && b.text.includes(c.slice(0, Math.min(12, c.length)))));
  if (!hit.length) return 1;
  return Math.min(...hit.map((b) => (b as { confidence?: number }).confidence ?? 1));
}

export interface NormalisedObservation {
  resource: FhirResource;
  analyte?: AnalyteDef;
  label: string;
  fields: FieldConfidence[];
  flaggedFields: FlaggedField[];
}

/** Build an Observation draft with LOINC/UCUM normalisation (docs/01 §5.2). */
export function buildObservationDraft(input: {
  patientId: string;
  analyte?: AnalyteDef;
  nameText: string;
  value?: ParsedValue;
  unit?: string;
  range?: PrintedRange;
  effectiveDateTime?: string;
  dateConfidence: number;
  confidences: { code: number; value: number; unit: number };
  source?: { page?: number; bbox?: [number, number, number, number] };
  printedFlag?: string;
}): NormalisedObservation {
  const fields: FieldConfidence[] = [];
  const flagged: FlaggedField[] = [];
  const src = input.source ? { page: input.source.page, ...(input.source.bbox ? { bbox: input.source.bbox } : {}) } : {};
  const set = (path: string, confidence: number, value: unknown) => {
    fields.push({ path, confidence, ...src });
    if (confidence < AUTO_COMMIT_GATE) flagged.push({ path, value, confidence, reason: `confidence ${confidence.toFixed(2)} is below the ${AUTO_COMMIT_GATE} auto-commit gate` });
  };
  const analyte = input.analyte;
  const id = `obs-${newResourceUid().slice(4).replace(/_/g, '-')}`;
  const effectiveDateTime = measurementTime(input.effectiveDateTime, true);
  set('code', input.confidences.code, analyte?.loinc ?? input.nameText);
  set('effectiveDateTime', effectiveDateTime ? input.dateConfidence : 0, input.effectiveDateTime);

  if (input.value?.kind === 'number' && input.value.value !== undefined && Number.isFinite(input.value.value)) {
    const reportedUnit = input.unit?.trim() || '';
    const convert = (n: number, fromUnit: string, toUnit: string) => {
      if (!fromUnit || !toUnit || !quantityUnit({ unit: fromUnit })) return;
      return tryConvertUnit(n, fromUnit, toUnit, { analyte });
    };
    const normalized = analyte && convert(input.value.value, reportedUnit, analyte.siUnit);
    const value = normalized ?? input.value.value;
    const unit = normalized !== undefined && analyte ? analyte.siUnit : reportedUnit;
    const unitConfidence = normalized === undefined ? Math.min(input.confidences.unit, 0.7) : input.confidences.unit;
    const rangeUnit = input.range?.unit ?? reportedUnit;
    const rangeText = input.range?.text;
    let rangeLow = input.range?.low !== undefined ? convert(input.range.low, rangeUnit, unit) : undefined;
    let rangeHigh = input.range?.high !== undefined ? convert(input.range.high, rangeUnit, unit) : undefined;
    if ((rangeText && input.range?.low === undefined && input.range?.high === undefined) ||
        (input.range?.low !== undefined && rangeLow === undefined) || (input.range?.high !== undefined && rangeHigh === undefined) ||
        (rangeLow !== undefined && rangeHigh !== undefined && rangeLow > rangeHigh)) {
      set('referenceRange', 0, input.range);
      rangeLow = rangeHigh = undefined;
    }
    // Outlier gate: a value far beyond the printed range is more often an OCR misread than a real result.
    let valueConfidence = input.confidences.value;
    const farHigh = rangeHigh !== undefined && rangeHigh > 0 ? value > rangeHigh * 5 : false;
    const farLow = rangeLow !== undefined && rangeLow > 0 ? value < rangeLow / 5 : false;
    if (farHigh || farLow) {
      valueConfidence = Math.min(valueConfidence, 0.7);
      flagged.push({ path: 'value', value, confidence: valueConfidence, reason: 'value is far outside the printed reference range (possible OCR misread)' });
    }
    set('value', valueConfidence, value);
    set('valueQuantity.unit', unitConfidence, unit);
    if (rangeText) rangeLow = rangeHigh = undefined;
    const subject = { reference: `Patient/${input.patientId}` };
    const code: FhirCodeableConcept = analyte?.loinc ? { coding: [{ system: 'http://loinc.org', code: analyte.loinc, display: analyte.en }], text: input.nameText } : { text: input.nameText };
    const resource = analyte?.loinc
      ? createNumericObservation({
          id,
          loincCode: analyte.loinc,
          loincDisplay: analyte.en,
          subject,
          effectiveDateTime,
          value,
          unit,
          ...(rangeLow !== undefined ? { refLow: rangeLow } : {}),
          ...(rangeHigh !== undefined ? { refHigh: rangeHigh } : {}),
          ...(input.value.comparator ? { comparator: input.value.comparator } : {}),
          ...(input.value.flag === 'H' || input.value.flag === 'L' ? { interpretation: input.value.flag } : {}),
        })
      : createObservation({
          id,
          subject,
          effectiveDateTime,
          code,
          valueQuantity: { value, ...(unit ? { unit } : {}), comparator: input.value.comparator },
          ...(rangeLow !== undefined || rangeHigh !== undefined
            ? { referenceRange: [{ ...(rangeLow !== undefined ? { low: { value: rangeLow, unit, system: 'http://unitsofmeasure.org' } } : {}), ...(rangeHigh !== undefined ? { high: { value: rangeHigh, unit, system: 'http://unitsofmeasure.org' } } : {}) }] }
            : {}),
        });
    if (rangeText) resource.referenceRange = [{ text: rangeText + (!input.range?.unit && reportedUnit &&
      (input.range?.low !== undefined || input.range?.high !== undefined) ? ' ' + reportedUnit : '') }];
    return { resource, analyte, label: analyte ? `${analyte.zh} ${analyte.en}` : input.nameText, fields, flaggedFields: flagged };
  }
  if (input.value?.kind === 'qualitative') {
    // A qualitative result cannot certify a quantitative test code.
    set('valueString', analyte?.siUnit ? Math.min(input.confidences.value, 0.9) : input.confidences.value, input.value.text);
    const resource: FhirResource = {
      resourceType: 'Observation',
      id,
      status: 'final',
      code: analyte?.loinc ? { coding: [{ system: 'http://loinc.org', code: analyte.loinc, display: analyte.en }], text: input.nameText } : { text: input.nameText },
      subject: { reference: `Patient/${input.patientId}` },
      effectiveDateTime,
      valueString: input.value.text,
      ...(input.value.flag || input.printedFlag ? { interpretation: [{ coding: [{ system: 'http://terminology.hl7.org/CodeSystem/v3-ObservationInterpretation', code: input.value.flag ?? input.printedFlag }] }] } : {}),
    };
    return { resource, analyte, label: analyte ? `${analyte.zh} ${analyte.en}` : input.nameText, fields, flaggedFields: flagged };
  }
  set('value', 0.3, input.value?.text ?? null);
  const resource: FhirResource = { resourceType: 'Observation', id, status: 'final', code: { text: input.nameText }, subject: { reference: `Patient/${input.patientId}` }, effectiveDateTime, ...(input.value?.text ? { valueString: input.value.text } : {}) };
  return { resource, analyte, label: input.nameText, fields, flaggedFields: flagged };
}

function toDraft(n: NormalisedObservation): FhirDraft {
  return { resourceType: 'Observation', id: n.resource.id!, fhirJson: n.resource as Record<string, unknown>, label: n.label, fields: n.fields, flaggedFields: n.flaggedFields, autoCommit: n.flaggedFields.length === 0 };
}

/** Only an explicit observation/collection label identifies the event.
 * Multiple conflicting samples require row-level evidence. */
export function findReportDate(text: string): { date: string; confidence: number } | undefined {
  const labelled = new RegExp('(?:' + EVENT_LABEL.source + ')[:：\\s]*(' + DATE.source + ')(?![\\dT:.+-])', 'gi');
  const dates = new Set<string>();
  for (const match of text.normalize('NFKC').matchAll(labelled)) {
    const date = toIso(match[1]!);
    if (!date) return;
    dates.add(date);
  }
  if (dates.size === 1) return { date: [...dates][0]!, confidence: 0.98 };
}

/** The calendar day is known even when a report omits a wall-clock offset.
 * Do not encode that local reading as an absolute time. */
export function toIso(text: string): string | undefined {
  const token = text.trim();
  const match = DATE.exec(token);
  if (!match || match[0] !== token) return;
  const [, year, month, day, hour, minute, second = '00', fraction = '', zone] = match;
  const date = year + '-' + month!.padStart(2, '0') + '-' + day!.padStart(2, '0');
  if (hour === undefined) return measurementTime(date, true);
  const clock = date + 'T' + hour.padStart(2, '0') + ':' + minute + ':' + second + fraction;
  if (!zone) return measurementTime(clock + 'Z') ? date : undefined;
  return measurementTime(clock + zone.replace(/^([+-]\d\d)(\d\d)$/, '$1:$2'));
}

// ---------------------------------------------------------------------------
// Rule-based extractor
// ---------------------------------------------------------------------------

const NAME_HEADERS = ['项目', '检验项目', '项目名称', '名称', '指标', 'analyte', 'item', 'test', 'name', 'component', 'description', 'exam', '检查项目'];
const RESULT_HEADERS = ['结果', '测定值', '检验结果', '测量结果', '检测结果', '检查结果', 'result', 'value', 'results', 'observed value', '数值'];
const UNIT_HEADERS = ['单位', 'unit', 'units'];
const RANGE_HEADERS = ['参考范围', '参考值', '正常值', '参考区间', 'reference', 'ref', 'reference range', 'reference interval', 'normal range', 'normal value', 'biological reference interval'];
const FLAG_HEADERS = ['提示', '标志', 'flag', 'interpretation', '结果提示'];

function headerIndex(cells: string[], candidates: string[]): number {
  const lower = cells.map((c) => c.trim().toLowerCase());
  const exact = lower.findIndex(c => candidates.includes(c));
  return exact >= 0 ? exact : lower.findIndex(c => candidates.some(h => c.startsWith(h)));
}

export const ruleBasedExtractor: DraftExtractor = async (input: ExtractionInput): Promise<FhirDraft[]> => {
  const drafts: FhirDraft[] = [];
  const seen = new Set<string>();
  const reportDate = findReportDate(input.text);
  const push = (n: NormalisedObservation) => {
    const resource = n.resource as Record<string, unknown>;
    const key = canonicalJsonStringify({ ...resource, id: undefined });
    if (seen.has(key)) return;
    seen.add(key);
    drafts.push(toDraft(n));
  };

  for (const table of input.tables) {
    const rows = table.rows.filter((r) => r.some((c) => c.trim()));
    // Full-width radicals are common in Chinese PDF headers. Normalize labels
    // only, preserving superscripts, comparators and units in the measurements.
    const headers = rows.map(r => r.map(c => c.normalize('NFKC').trim().toLowerCase()));
    const urinePanel = rows.filter(r => isUrineSpecimen(r.slice(0, 2).join(' '))).length >= 2;
    if (urinePanel) continue;
    if (rows.length < 2) continue;
    const headerRow = headers.findIndex((r) => r.some((c) => NAME_HEADERS.some((h) => c.trim().toLowerCase() === h)) && r.some((c) => RESULT_HEADERS.some((h) => c.trim().toLowerCase() === h)));
    const columns = headerRow >= 0 ? { name: headerIndex(headers[headerRow]!, NAME_HEADERS), result: headerIndex(headers[headerRow]!, RESULT_HEADERS), unit: headerIndex(headers[headerRow]!, UNIT_HEADERS), range: headerIndex(headers[headerRow]!, RANGE_HEADERS), flag: headerIndex(headers[headerRow]!, FLAG_HEADERS) } : undefined;
    const eventColumn = headerRow >= 0 ? headers[headerRow]!.findIndex(c => EVENT_LABEL.test(c)) : -1;
    const dataRows = rows.slice(headerRow >= 0 ? headerRow + 1 : 0);
    for (const row of dataRows) {
      if (isUrineSpecimen(row.slice(0, 2).join(' '))) continue;
      const ocr = blockConfidence(input.blocks, table.page, row);
      let analyte: AnalyteDef | undefined;
      let nameCell = '';
      let nameIndex = -1;
      if (columns && columns.name >= 0) {
        nameCell = row[columns.name]?.normalize('NFKC').trim() ?? '';
        analyte = findAnalyteInCell(nameCell);
        nameIndex = columns.name;
      }
      if (!analyte) {
        for (let i = 0; i < row.length; i++) {
          const found = findAnalyteInCell(row[i]?.normalize('NFKC'));
          if (found && !parseLabValue(row[i]).value && !parseReferenceRange(row[i]) && !looksLikeUnit(row[i]!)) {
            analyte = found;
            nameCell = row[i]!.trim();
            nameIndex = i;
            break;
          }
        }
      }
      if (!analyte) continue;
      let value: ParsedValue = { kind: 'unknown' };
      let unit: string | undefined;
      let range: ReturnType<typeof parseReferenceRange>;
      let date: string | undefined;
      let dateConfidence = reportDate?.confidence ?? 0.5;
      if (columns && columns.result >= 0) {
        value = parseLabValue(row[columns.result]);
        if (columns.unit >= 0) unit = row[columns.unit]?.trim() || undefined;
        if (columns.range >= 0) {
          const text = row[columns.range]?.trim();
          if (text) range = parseReferenceRange(text) ?? { text };
        }
        if (columns.flag >= 0) value = { ...value, ...(value.flag ? {} : { flag: parseLabValue(row[columns.flag]!).flag }) };
      } else {
        for (let i = 0; i < row.length; i++) {
          if (i === nameIndex) continue;
          const cell = row[i]!.trim();
          if (!cell) continue;
          if (looksLikeDate(cell)) continue;
          const ref = parseReferenceRange(cell);
          if (ref && !range) {
            range = ref;
            continue;
          }
          if (looksLikeUnit(cell)) {
            if (!unit) unit = cell;
            continue;
          }
          if (value.kind === 'unknown') value = parseLabValue(cell);
        }
      }
      if (!unit && value.kind === 'unknown') {
        // Some reports fold the unit into the result cell ("6.4 mmol/L").
        const inline = /^((?:[<>]=?)?\s*[+-]?[\d.,]+)\s*(\S+)$/.exec(numericToken(columns ? row[columns.result] : undefined));
        if (inline && looksLikeUnit(inline[2]!)) {
          unit = inline[2];
          value = parseLabValue(inline[1]);
        }
      }
      if (value.kind === 'unknown' && !value.text) continue;
      if (eventColumn >= 0) {
        date = toIso(row[eventColumn] ?? '');
        dateConfidence = date ? 1 : 0;
      }
      const effective = eventColumn >= 0 ? date : reportDate?.date;
      const n = buildObservationDraft({
        patientId: input.patientId,
        analyte,
        nameText: nameCell || analyte.zh,
        value,
        unit,
        range,
        effectiveDateTime: effective,
        dateConfidence,
        confidences: { code: Math.min(ocr, confForAnalyte(nameCell, analyte)), value: value.kind === 'number' ? ocr : ocr * 0.95, unit: unit ? ocr : 0.8 },
        source: { page: table.page },
      });
      push(n);
    }
  }

  // Inline result lines outside tables: "葡萄糖 6.4 mmol/L ↑ (3.9-6.1)".
  if (drafts.length < 40) {
    for (const block of input.blocks.length ? input.blocks : [{ page: 1, bbox: [0, 0, 0, 0] as [number, number, number, number], text: input.text, kind: 'text' as const, confidence: 1 }]) {
      for (const line of block.text.split(/\n+/)) {
        if (line.length > 160) continue;
        const m = /^(.{2,40}?)\s*[:：]?\s*((?:[<>]=?)?\s*[+-]?\d[\d.,]*)\s*([^\s,;，；()（）]{1,10})?(?:\s*[↑↓*]+)?(?:\s*[（(]([^）)]{1,24})[）)])?/.exec(numericToken(line));
        if (!m) continue;
        const analyte = findAnalyteInCell(m[1]);
        if (!analyte || confForAnalyte(m[1]!, analyte) < AUTO_COMMIT_GATE || !m[3] || !looksLikeUnit(m[3])) continue;
        const value = parseLabValue(m[2]);
        if (value.kind !== 'number') continue;
        const range = m[4] ? parseReferenceRange(m[4]) : undefined;
        const ocr = (block as { confidence?: number }).confidence ?? 1;
        push(
          buildObservationDraft({
            patientId: input.patientId,
            analyte,
            nameText: m[1]!.trim(),
            value,
            unit: m[3],
            range,
            effectiveDateTime: reportDate?.date,
            dateConfidence: reportDate?.confidence ?? 0.5,
            confidences: { code: Math.min(ocr, 0.85), value: ocr, unit: m[3] ? 1 : 0.8 },
            source: { page: block.page, ...(block.bbox.every((v) => v === 0) ? {} : { bbox: block.bbox }) },
          }),
        );
      }
    }
  }

  // Narrative diagnoses and medications: always reviewed by a human.
  const diagnosis = /(?:初步诊断|出院诊断|门诊诊断|诊断|impression|diagnosis)\s*[:：]\s*([^\n]{2,120})/i.exec(input.text);
  if (diagnosis) {
    for (const text of diagnosis[1]!.split(/[,，;；、]/).map((s) => s.trim()).filter(Boolean)) {
      const id = `cond-${newResourceUid().slice(4).replace(/_/g, '-')}`;
      drafts.push({
        resourceType: 'Condition',
        id,
        label: `诊断: ${text}`,
        fhirJson: { resourceType: 'Condition', id, subject: { reference: `Patient/${input.patientId}` }, clinicalStatus: { text: 'active' }, verificationStatus: { text: 'confirmed' }, code: { text }, ...(reportDate ? { recordedDate: reportDate.date.slice(0, 10) } : {}) },
        fields: [{ path: 'code.text', confidence: 0.7 }],
        flaggedFields: [{ path: 'code.text', value: text, confidence: 0.7, reason: 'free-text diagnosis extracted from the narrative; confirm the wording' }],
        autoCommit: false,
      });
    }
  }
  const medication = /(?:目前用药|长期用药|服药|用药|medications?|medication history)\s*[:：]\s*([^\n]{2,160})/i.exec(input.text);
  if (medication) {
    for (const text of medication[1]!.split(/[,，;；]/).map((s) => s.trim()).filter(Boolean)) {
      const id = `med-${newResourceUid().slice(4).replace(/_/g, '-')}`;
      drafts.push({
        resourceType: 'MedicationStatement',
        id,
        label: `用药: ${text}`,
        fhirJson: { resourceType: 'MedicationStatement', id, status: 'active', subject: { reference: `Patient/${input.patientId}` }, medicationCodeableConcept: { text } },
        fields: [{ path: 'medicationCodeableConcept.text', confidence: 0.6 }],
        flaggedFields: [{ path: 'medicationCodeableConcept.text', value: text, confidence: 0.6, reason: 'free-text medication; confirm drug, dose and frequency' }],
        autoCommit: false,
      });
    }
  }
  return drafts;
};

// ---------------------------------------------------------------------------
// LLM-assisted extractor (DSH current model; the host's firewall redacts before any remote call)
// ---------------------------------------------------------------------------

/** Returns a JSON array string for a prompt. Implementations route through the host model adapter. */
export type LlmCompleter = (system: string, prompt: string) => Promise<string>;

const SYSTEM = `You extract structured clinical data from medical reports (Chinese and English) into FHIR R4 resources.
Rules: output ONLY a JSON array. Each element: {"resourceType":"Observation","name":"<as printed>","value":<number or string>,"unit":"<as printed>","effectiveDateTime":"<ISO 8601 or null>","referenceLow":<number|null>,"referenceHigh":<number|null>,"confidence":<0..1>}.
Use exactly the numbers and units printed; never convert units yourself; never invent values; confidence is how certain you are that the value, unit and row pairing are right.`;

export function createLlmExtractor(options: { complete: LlmCompleter; maxChars?: number }): DraftExtractor {
  const maxChars = options.maxChars ?? 40_000;
  return async (input: ExtractionInput): Promise<FhirDraft[]> => {
    const base = await ruleBasedExtractor(input);
    const known = new Set(base.filter((d) => d.resourceType === 'Observation').map((d) => `${d.label}|${JSON.stringify((d.fhirJson['valueQuantity'] as { value?: number } | undefined)?.value ?? d.fhirJson.valueString)}`));
    const text = input.text.slice(0, maxChars);
    if (!text.trim()) return base;
    let parsed: unknown;
    try {
      const raw = await options.complete(SYSTEM, `Report text:\n${text}\n\nTables:\n${input.tables.map((t) => t.rows.map((r) => r.join(' | ')).join('\n')).join('\n\n')}\n\nJSON array:`);
      parsed = JSON.parse(raw.replace(/^```(?:json)?/i, '').replace(/```$/, '').trim());
    } catch {
      return base;
    }
    if (!Array.isArray(parsed)) return base;
    const reportDate = findReportDate(input.text);
    for (const item of parsed) {
      if (!item || typeof item !== 'object') continue;
      const record = item as Record<string, unknown>;
      if (record.resourceType && record.resourceType !== 'Observation') continue;
      const name = String(record.name ?? '').trim();
      if (!name) continue;
      if (isUrineSpecimen(name)) continue;
      const analyte = findAnalyteInCell(name);
      const rawValue = record.value;
      const key = `${(analyte ? `${analyte.zh} ${analyte.en}` : name)}|${JSON.stringify(rawValue)}`;
      if (known.has(key)) continue; // the rule-based draft already covers it with higher confidence
      const value: ParsedValue = typeof rawValue === 'number' ? { kind: 'number', value: rawValue } : typeof rawValue === 'string' ? parseLabValue(rawValue) : { kind: 'unknown' };
      if (value.kind === 'unknown') continue;
      const unit = typeof record.unit === 'string' && record.unit.trim() ? record.unit.trim() : undefined;
      const low = typeof record.referenceLow === 'number' ? record.referenceLow : undefined;
      const high = typeof record.referenceHigh === 'number' ? record.referenceHigh : undefined;
      const date = typeof record.effectiveDateTime === 'string' ? toIso(record.effectiveDateTime) : undefined;
      const model = Math.max(0, Math.min(1, Number(record.confidence) || 0));
      // Model self-reports never reach the auto-commit gate on their own; they are reviewed or confirmed by rules.
      const confidences = { code: analyte ? Math.min(model, 0.9) : Math.min(model, 0.6), value: Math.min(model, 0.9), unit: unit ? Math.min(model, 0.9) : 0.6 };
      const n = buildObservationDraft({ patientId: input.patientId, analyte, nameText: name, value, unit, range: low !== undefined || high !== undefined ? { low, high } : undefined, effectiveDateTime: date ?? reportDate?.date, dateConfidence: date ? 0.9 : reportDate ? 0.8 : 0.5, confidences });
      base.push(toDraft(n));
      known.add(key);
    }
    return base;
  };
}

/** Apply the confidence gate to a list of drafts. */
export function confidenceGate(drafts: FhirDraft[]): { autoCommit: FhirDraft[]; needsReview: FhirDraft[] } {
  return { autoCommit: drafts.filter((d) => d.autoCommit), needsReview: drafts.filter((d) => !d.autoCommit) };
}
