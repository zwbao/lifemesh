/** Synthetic regression cases exercise the shipping readers, never a reimplementation. */
import { isDeepStrictEqual } from 'node:util';
import { checkSuccessor, parseCatalog, type Catalog, type Definition, type Source } from '@lifemesh/dsh-health-core/catalog';
import { Readers, type Projection } from './readers.ts';
import { tryConvertUnit } from '@lifemesh/dsh-health-core/util';
export class CompatibilityError extends Error {}

type Fault = 'unit' | 'method' | 'time' | 'specimen' | 'device' | 'quality' | 'status' | 'version' | 'domain' | 'where';
const bad = '__unsupported__';
const quote = (value: string) => '"' + value.replaceAll('"', '""') + '"';

function read(r: Readers, def: Definition, src: Source, unit: string, fault?: Fault): Projection {
  const time = fault === 'time' ? 'not-an-instant' : '2026-06-12T07:00:00Z';
  const method = fault === 'method' ? bad : def.method;
  const specimen = fault === 'specimen' ? bad : def.specimen;
  const device = fault === 'device' ? bad : def.device;
  const quantity = def.value.type === 'quantity';
  const value = def.value.type === 'quantity' ? 12.5 : def.value.choices[0]!;
  if (fault === 'unit') unit = bad;
  if (src.type === 'table') {
    const row = new Map<string, string>([[src.time, time], [src.column, quantity && src.decimal === ',' ? '12,5' : String(value)]]);
    if (src.unitColumn) row.set(src.unitColumn, unit);
    if (src.methodColumn) row.set(src.methodColumn, method);
    if (src.specimenColumn) row.set(src.specimenColumn, specimen!);
    if (src.deviceColumn) row.set(src.deviceColumn, device!);
    if (src.qualityColumn) row.set(src.qualityColumn, fault === 'quality' ? '0' : '0.9');
    if (src.where) row.set(src.where.column, fault === 'where' ? bad : src.where.equals);
    const table = [[...row.keys()], [...row.values()]].map(cells => cells.map(quote).join(src.delimiter)).join('\n');
    return r.table(Buffer.from(table));
  }
  if (src.type === 'feature') {
    return r.feature({ feature_domain: fault === 'domain' ? bad : src.domain, feature_id: src.featureId,
      numeric_value: value, categorical_value: value, unit_or_scale: unit, collection_date: time,
      sample_type: specimen, metadata_json: JSON.stringify({ method, device }), provenance_tier: 'Tier3' });
  }
  return r.observation({
    status: fault === 'status' ? 'preliminary' : 'final', effectiveDateTime: time,
    code: { coding: [fault === 'version' ? { ...src.coding, version: bad } : src.coding] },
    ...(quantity ? { valueQuantity: { value, code: unit, system: 'http://unitsofmeasure.org' } } : { valueString: value }),
    ...(src.methodCoding ? { method: { coding: [fault === 'method' ? {} : src.methodCoding] } } :
      fault === 'method' ? { method: { text: bad } } : {}),
    ...(src.deviceCoding ? { device: { identifier: { system: src.deviceCoding.system, value: fault === 'device' ? bad : src.deviceCoding.code } } } : {}),
  }, 'Tier3', src.specimenCoding ? { coding: [fault === 'specimen' ? {} : src.specimenCoding] } : undefined);
}

function faults(src: Source, def: Definition): Fault[] {
  const list: Fault[] = ['time', 'method', 'unit'];
  if (src.type === 'table') {
    if (src.qualityColumn) list.push('quality');
    if (src.where) list.push('where');
    if (src.specimenColumn) list.push('specimen');
    if (src.deviceColumn) list.push('device');
  } else if (src.type === 'fhir') {
    list.push('version', 'status');
    if (src.specimenCoding) list.push('specimen');
    if (src.deviceCoding) list.push('device');
  } else {
    list.push('domain');
    if (def.specimen) list.push('specimen');
    if (def.device) list.push('device');
  }
  return list;
}

export interface Checks { prior: number; positive: number; negative: number; rejected: string[] }

export function compatibility(base: Catalog, candidate: Definition, unit: string, mappings: Source[]): Checks {
  const defs = base.definitions.filter(d => d.id !== candidate.id);
  const proposed = parseCatalog({ ...base, version: base.version + 1, definitions: [...defs, candidate] });
  checkSuccessor(base, proposed);
  const before = new Readers(base);
  const after = new Readers(proposed);
  const results: Checks = { prior: 0, positive: 0, negative: 0, rejected: [] };
  for (const def of base.definitions) {
    for (const src of def.sources) {
      const units = src.type === 'table' && src.unit ? [src.unit] : def.value.type === 'quantity' ? def.value.allowedUnits : [''];
      for (const oldUnit of units) {
        const old = read(before, def, src, oldUnit);
        if (!old.points.some(p => p.definitionId === def.id)) throw new CompatibilityError('baseline_needs_fixture');
        if (!isDeepStrictEqual(old, read(after, def, src, oldUnit))) throw new CompatibilityError('regression');
        results.prior++;
      }
    }
  }
  if (candidate.value.type !== 'quantity') throw new CompatibilityError('unsupported_value');
  for (const src of mappings) {
    const projected = read(after, candidate, src, unit);
    const point = projected.points[0];
    const expected = unit === candidate.value.unit ? 12.5 : tryConvertUnit(12.5, unit, candidate.value.unit);
    if (projected.points.length !== 1 || !point || point.definitionId !== candidate.id || point.rawUnit !== unit ||
        point.observedAt !== '2026-06-12T07:00:00.000Z' || point.value !== expected || Object.keys(projected.issues).length) {
      throw new CompatibilityError('mapping_not_unique');
    }
    results.positive++;
    for (const fault of faults(src, candidate)) {
      const invalid = read(after, candidate, src, unit, fault);
      if (invalid.points.some(p => p.definitionId === candidate.id)) throw new CompatibilityError('accepted_wrong_' + fault);
      results.negative++;
      if (!results.rejected.includes(fault)) results.rejected.push(fault);
    }
  }
  if (!results.positive || !results.negative) throw new CompatibilityError('missing_fixtures');
  return results;
}
