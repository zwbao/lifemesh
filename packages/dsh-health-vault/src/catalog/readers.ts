/** A small set of reviewed readers. Inputs and catalogs are data, never code. */
import { parse } from 'csv-parse/sync';
import { normalizeHeader, type Catalog, type Coding, type Definition, type FhirSource, type Source, type TableSource } from '@lifemesh/dsh-health-core/catalog';
import { analyteByLoinc, measurementNumber as numeric, measurementTime, quantityUnit, SYSTEMS, tryConvertUnit } from '@lifemesh/dsh-health-core/util';
import { distinctCoding, observationClock, observationIssue } from '../observation.ts';
import type { MeasurementIssue, MeasurementPoint } from '@lifemesh/dsh-health-core/contracts';

export const MAX_TABLE_BYTES = 4 * 1024 * 1024;
export const MAX_CELLS = 300_000;
export const MAX_POINTS = 25_000;
/** A bounded text-only view. No validation of clinical meaning and no
 * interpolation of time, unit, method or device. Treat even the first
 * line as private. Parse quoted cells with the same installed CSV reader. */
export function previewTableBytes(bytes:Uint8Array) {
  if(bytes.length>MAX_TABLE_BYTES)throw new RangeError('table limit');
  const text=new TextDecoder('utf-8',{fatal:true}).decode(bytes);
  if(text.includes('\0'))throw new Error('invalid table');
  const choices:string[][][]=[];
  for (const delimiter of [',',';','\t']){
    try{
      const rows:string[][]=parse(text,{delimiter,bom:true,to:7,max_record_size:16384,skip_empty_lines:true});
      const n=rows[0]?.length??0;
      if(n>=2 && n<=256 && rows.every(r=>r.length===n))choices.push(rows);
    } catch { /* next delimiter */ }
  }
  if(choices.length!==1)throw new Error('ambiguous table');
  const rows=choices[0]!,columns=rows[0]!.length;
  let truncated=rows.length>6 || columns>24;
  const sample=rows.slice(0,6).map(r=>r.slice(0,24).map(value=>{
    if(value.length<=160)return value;
    truncated=true;
    return value.slice(0,159)+'…';
  }));
  return {columns,sample,truncated};
}

type ObjectMap = Record<string, unknown>;
type Value = Omit<MeasurementPoint, 'sourceId' | 'source'> & { definitionId: string };
type Binding<S = Source> = { def: Definition; rule: S };
type Reason = Exclude<MeasurementIssue, 'conflict'>;
export type Projection = { points: Value[]; issues: Partial<Record<Reason, number>> };

const obj = (x: unknown): ObjectMap => x && typeof x === 'object' && !Array.isArray(x) ? x as ObjectMap : {};
const list = (x: unknown): ObjectMap[] => Array.isArray(x) ? x.map(obj) : [];
const identity = (system: unknown, code: unknown) => JSON.stringify([system, code]);
const matches = (item: ObjectMap, coding: Coding) => item.system === coding.system && item.code === coding.code && item.version === coding.version;
const empty = (): Projection => ({ points: [], issues: {} });
const issue = (out: Projection, reason: Reason) => { out.issues[reason] = (out.issues[reason] ?? 0) + 1; };

export const instant = measurementTime;

// Report the furthest successful discriminator, independent of release order.
function mismatch(previous: Reason | undefined, next: Reason): Reason {
  const order: Reason[] = ['waiting', 'version', 'method', 'specimen', 'device'];
  return previous && order.indexOf(previous) > order.indexOf(next) ? previous : next;
}

interface Raw {
  row: number;
  tier: string;
  matchedBy: string;
  time: unknown;
  value: unknown;
  unit?: unknown;
  quality?: unknown;
  decimal?: '.' | ',';
}

function append(out: Projection, def: Definition, raw: Raw, probe: boolean): void {
  if (typeof raw.time !== 'string') return issue(out, 'invalid_time');
  const observedAt = instant(raw.time, def.kind !== 'wearable');
  if (!observedAt) return issue(out, 'invalid_time');
  const quality = numeric(raw.quality, raw.decimal ?? '.');
  if (raw.quality !== undefined && (quality === undefined || quality <= 0 || quality > 1)) return issue(out, 'quality');
  let value: number | string;
  if (def.value.type === 'quantity') {
    const n = numeric(raw.value, raw.decimal ?? '.');
    if (n === undefined) return issue(out, 'invalid_value');
    if (typeof raw.unit !== 'string' || !def.value.allowedUnits.includes(raw.unit)) return issue(out, 'unit');
    // A public vocabulary can recognize a unit token but may not normalize it.
    const converted = probe || raw.unit === def.value.unit ? n : tryConvertUnit(n, raw.unit, def.value.unit);
    if (converted === undefined || !Number.isFinite(converted)) return issue(out, 'unit');
    value = converted;
  } else {
    if (typeof raw.value !== 'string' || !def.value.choices.includes(raw.value)) return issue(out, 'invalid_value');
    value = raw.value;
  }
  if (out.points.length >= MAX_POINTS) throw new RangeError('Too many measurements');
  out.points.push({
    definitionId: def.id, row: raw.row, observedAt, recordedAs: raw.time, raw: String(raw.value),
    ...(typeof raw.unit === 'string' ? { rawUnit: raw.unit } : {}),
    value, tier: raw.tier, matchedBy: raw.matchedBy, ...(quality === undefined ? {} : { quality }),
  });
}

/** Exact codes are used for recognition. Labels and aliases are only used for discovery in the UI. */
export class Readers {
  private readonly tables = new Map<string, Binding<TableSource>[]>();
  private readonly observations = new Map<string, Binding<FhirSource>[]>();
  private readonly features = new Map<string, Definition[]>();

  private readonly probe: boolean;

  constructor(catalog: Pick<Catalog, 'definitions'>, mode: 'normalize' | 'probe' = 'normalize') {
    this.probe = mode === 'probe';
    for (const def of catalog.definitions) {
      for (const rule of def.sources) {
        if (rule.type === 'table') {
          const group = this.tables.get(rule.delimiter) ?? [];
          group.push({ rule, def });
          this.tables.set(rule.delimiter, group);
        } else if (rule.type === 'fhir') {
          const key = identity(rule.coding.system, rule.coding.code);
          const group = this.observations.get(key) ?? [];
          group.push({ rule, def });
          this.observations.set(key, group);
        } else {
          const key = identity(rule.domain, rule.featureId);
          const group = this.features.get(key) ?? [];
          group.push(def);
          this.features.set(key, group);
        }
      }
    }
  }

  table(bytes: Uint8Array): Projection {
    const rejected = (reason: Reason): Projection => ({ points: [], issues: { [reason]: 1 } });
    if (bytes.byteLength > MAX_TABLE_BYTES) return rejected('too_large');
    let text: string;
    try { text = new TextDecoder('utf8', { fatal: true }).decode(bytes); }
    catch { return rejected('invalid_table'); }
    if (!text.trim() || text.includes('\0')) return rejected('invalid_table');
    let selected: { options: Binding<TableSource>[]; delimiter: string; names: string[] } | undefined;
    for (const [delimiter, bindings] of this.tables) {
      let header: string[];
      try {
        const rows = parse(text, { delimiter, to: 1, skip_empty_lines: true, max_record_size: 16_384 }) as string[][];
        header = rows[0] ?? [];
      } catch { continue; }
      const names = header.map(normalizeHeader);
      const index = new Set(names);
      const options = bindings.filter(({ rule }) => index.has(normalizeHeader(rule.column)) && index.has(normalizeHeader(rule.time)));
      if (options.length === 0) continue;
      if (selected || index.size !== names.length || names.includes('')) return rejected('ambiguous');
      if (names.length > 256) return rejected('too_large');
      selected = { options, delimiter, names };
    }
    if (!selected) return rejected('waiting');
    const { options, delimiter, names } = selected;
    const columns = new Map(names.map((name, i) => [name, i]));
    const readers = new Map<number, Binding<TableSource>[]>();
    for (const binding of options) {
      const column = columns.get(normalizeHeader(binding.rule.column))!;
      const siblings = readers.get(column) ?? [];
      siblings.push(binding);
      readers.set(column, siblings);
    }
    const out = empty();
    let line = 0;
    try {
      // Process one record at a time. No unbounded array of rows is retained by csv-parse.
      parse(text, {
        delimiter, skip_empty_lines: true, from: 2, max_record_size: 64 * 1024,
        on_record: (row: string[]) => {
          if (++line * names.length > MAX_CELLS || line * options.length > 1_000_000) throw new RangeError('Table exceeds work limit');
          if (row.length !== names.length) throw new Error('Invalid column count');
          const get = (col: string): string | undefined => row[columns.get(normalizeHeader(col)) ?? -1]?.trim();
          for (const [col, candidates] of readers) {
            const raw = row[col]?.trim();
            let reason: Reason = 'waiting';
            const matches = candidates.filter(({ rule, def }) => {
              if (rule.where && get(rule.where.column) !== rule.where.equals) return false;
              for (const field of ['method', 'specimen', 'device'] as const) {
                const column = rule[`${field}Column`] ?? (columns.has(field) ? field : undefined);
                if (column && (!def[field] || get(column) !== def[field])) {
                  reason = mismatch(reason, field);
                  return false;
                }
              }
              return true;
            });
            if (matches.length !== 1) { issue(out, matches.length ? 'ambiguous' : reason); continue; }
            const { rule, def } = matches[0]!;
            const rawUnit = rule.unitColumn ? get(rule.unitColumn) : rule.unit;
            if (rule.unit && columns.has('unit') && get('unit') !== rule.unit) { issue(out, 'unit'); continue; }
            append(out, def, {
              row: line, tier: 'Tier3', matchedBy: rule.column, time: get(rule.time), value: raw,
              unit: rawUnit, decimal: rule.decimal,
              quality: rule.qualityColumn ? get(rule.qualityColumn) ?? '' : undefined,
            }, this.probe);
          }
          return null;
        },
      });
    } catch (e) { return rejected(e instanceof RangeError ? 'too_large' : 'invalid_table'); }
    if (!line) return rejected('invalid_table');
    if (!out.points.length && !Object.keys(out.issues).length) return rejected('waiting');
    return out;
  }

  observation(resource: ObjectMap, tier: string, specimenType?: ObjectMap): Projection {
    const out = empty();
    const time = observationClock(resource);
    const parts = [resource, ...list(resource.component)];
    for (const [row, part] of parts.entries()) {
      const candidates = new Map<string, Binding<FhirSource>>();
      let reason: Reason | undefined;
      const codings = list(obj(part.code).coding);
      for (const item of codings) {
        const possible = this.observations.get(identity(item.system, item.code));
        if (!possible) continue;
        reason ??= 'version';
        for (const binding of possible) {
          const { rule, def } = binding;
          if (!matches(item, rule.coding)) continue;
          if (!distinctCoding(codings, rule.coding.system)) { reason = 'ambiguous'; continue; }
          const qualifier = matchContext(def, rule, resource, specimenType);
          if (qualifier) { reason = mismatch(reason, qualifier); continue; }
          candidates.set(def.id, binding);
        }
      }
      if (!candidates.size) { if (reason) issue(out, reason); continue; }
      if (candidates.size > 1) { issue(out, 'ambiguous'); continue; }
      const fault = observationIssue(resource, part);
      if (fault) { issue(out, fault); continue; }
      const { def, rule } = [...candidates.values()][0]!;
      const q = obj(part.valueQuantity);
      if (q.comparator !== undefined) { issue(out, 'invalid_value'); continue; }
      const unit = quantityUnit(q);
      const raw = def.value.type === 'quantity' ? q.value : part.valueCode ?? part.valueString;
      if (def.value.type === 'quantity') {
        if (typeof raw !== 'number' || !Number.isFinite(raw)) { issue(out, 'invalid_value'); continue; }
        const analyte = rule.coding.system === SYSTEMS.loinc ? analyteByLoinc(rule.coding.code) : undefined;
        if (!unit || (analyte && tryConvertUnit(raw, unit, analyte.siUnit, { analyte }) === undefined)) {
          issue(out, 'unit'); continue;
        }
      }
      append(out, def, { row, tier, matchedBy: [rule.coding.system, rule.coding.code, rule.coding.version].filter(Boolean).join('|'),
        time, value: raw, unit }, this.probe);
    }
    return out;
  }

  feature(row: ObjectMap): Projection {
    const out = empty();
    const options = this.features.get(identity(row.feature_domain, row.feature_id));
    if (!options) return out;
    const metadata = obj(JSON.parse(String(row.metadata_json ?? '{}')));
    let reason: Reason = 'method';
    const candidates = options.filter(def => {
      if (metadata.method !== def.method) return false;
      if (def.specimen && row.sample_type !== def.specimen) { reason = mismatch(reason, 'specimen'); return false; }
      if ((def.device ?? undefined) !== (metadata.device ?? row.sequencing_platform ?? undefined)) { reason = mismatch(reason, 'device'); return false; }
      return true;
    });
    if (candidates.length !== 1) { issue(out, candidates.length ? 'ambiguous' : reason); return out; }
    const def = candidates[0]!;
    append(out, def, {
      row: 0, tier: String(row.provenance_tier), matchedBy: String(row.feature_domain) + '|' + row.feature_id,
      time: metadata.observedAt ?? row.collection_date,
      value: def.value.type === 'quantity' ? row.numeric_value : row.categorical_value,
      unit: row.unit_or_scale,
    }, this.probe);
    return out;
  }
}

function matchContext(def: Definition, rule: FhirSource, resource: ObjectMap, specimenType?: ObjectMap): Reason | undefined {
  const method = obj(resource.method);
  if (rule.methodCoding) {
    if (!distinctCoding(list(method.coding), rule.methodCoding.system) || !list(method.coding).some(item => matches(item, rule.methodCoding!))) return 'method';
  } else if (resource.method && (method.text !== def.method || list(method.coding).length)) return 'method';
  const specimen = obj(resource.specimen);
  if (rule.specimenCoding) {
    if (!distinctCoding(list(specimenType?.coding), rule.specimenCoding.system) || !list(specimenType?.coding).some(item => matches(item, rule.specimenCoding!))) return 'specimen';
  } else if (resource.specimen && (specimen.display !== def.specimen || !def.specimen || specimen.reference || specimen.identifier)) return 'specimen';
  const device = obj(resource.device);
  if (rule.deviceCoding) {
    const identifier = obj(device.identifier);
    if (!matches({ system: identifier.system, code: identifier.value }, rule.deviceCoding)) return 'device';
  } else if (resource.device && (device.display !== def.device || !def.device || device.reference || device.identifier)) return 'device';
  return;
}
