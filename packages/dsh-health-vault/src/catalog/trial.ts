/** A small public problem can be extracted without passing any cell, file or raw header to a model.
 * Recognition of a shape is not proof of a correct mapping. Verify it against the actual local data.
 */
import { parse } from 'csv-parse/sync';
import { normalizeHeader, type Catalog, type Definition } from '@lifemesh/dsh-health-core/catalog';
import { ADAPT, parseAdaptation, type AdaptationCase } from '@lifemesh/dsh-health-core/catalog/adaptation';
import { compile, Hold } from '@lifemesh/dsh-health-core/catalog/compile';
import { canReuse, signalSchema, type Signal, type Vocabulary } from '@lifemesh/dsh-health-core/catalog/discovery';
import { compatibility } from './compatibility.ts';
import { MAX_TABLE_BYTES, Readers } from './readers.ts';

export interface Problem {
  task: AdaptationCase;
  delimiter: ',' | ';' | '\t';
  decimal: '.' | ',';
  signal: Signal;
  metricColumn: string;
}
export function problemFor(bytes: Uint8Array, v: Vocabulary): Problem | undefined {
  if (!v.peers || !v.publicColumns?.length || bytes.byteLength > MAX_TABLE_BYTES) return;
  const terms = new Map(v.publicColumns.map(c => [normalizeHeader(c), c]));
  const possible: Problem[] = [];
  for (const delimiter of [',',';','\t'] as const) {
    let rows: string[][];
    try {
      rows = parse(bytes, { delimiter, bom:true, skip_empty_lines:true, max_record_size:16384, to:33 });
    } catch { continue; }
    const headers = (rows.shift() ?? []).map(normalizeHeader);
    if (!rows.length || headers.length > 256 || headers.includes('') || new Set(headers).size !== headers.length) continue;
    // Reconstitute tokens from the signed set. Even spelling, casing and order are not copied.
    const fields = headers.flatMap(name => terms.has(name) ? [terms.get(name)!] : []).sort();
    if (fields.length < 4 || fields.length > 12) continue;
    const samples = rows.map(r => new Set(fields.map(col => r[headers.indexOf(normalizeHeader(col))]?.trim())));
    for (const marker of v.markers) {
      const valueColumns = marker.valueColumns?.filter(c => fields.includes(c));
      if (valueColumns?.length !== 1) continue;
      const metricColumn = valueColumns[0]!;
      const raw = rows.map(r => r[headers.indexOf(normalizeHeader(metricColumn))]?.trim()).filter(Boolean);
      if (!raw.length) continue;
      const comma = raw.some(x=>x!.includes(','));
      if (comma && raw.some(x=>x!.includes('.'))) continue;
      for (const ctx of v.contexts) {
        const required = [ctx.method,ctx.device,ctx.specimen].filter((s): s is string => s !== undefined);
        if (!samples.every(row => required.every(s => row.has(s)))) continue;
        const unit = marker.units.filter(u => samples.every(row => row.has(u)));
        if (unit.length !== 1 || !canReuse(marker,ctx,unit[0]!)) continue;
        const extra = fields.length - 4 - Number(!!ctx.device) - Number(!!ctx.specimen);
        if (extra < 0 || extra > 1) continue;
        possible.push({
          delimiter, decimal: comma ? ',' : '.', metricColumn,
          signal: { marker:marker.id, context:ctx.id, source:'table', unit:unit[0]! },
          task: { format:ADAPT, kind:'table.problem', fields, target:ctx.kind, specimen:!!ctx.specimen, device:!!ctx.device, quality:extra === 1 },
        });
      }
    }
  }
  if (possible.length === 1) return possible[0];
}

export function corresponds(p: Problem, s: Signal): boolean {
  const m = s.layout?.mapping;
  return !!m && s.marker === p.signal.marker && s.source === 'table' && s.context === p.signal.context &&
    s.unit === p.signal.unit && p.delimiter === s.layout!.delimiter &&
    JSON.stringify(Object.values(m).sort()) === JSON.stringify(p.task.fields);
}

export function fromModel(p: Problem, text: string): Signal {
  const answer = parseAdaptation(p.task, text);
  if (answer.kind !== 'table.bind') throw new Hold(answer.kind);
  if (answer.mapping.column !== p.metricColumn) throw new Hold('metric_mismatch');
  return signalSchema.parse({ ...p.signal, layout: { delimiter:p.delimiter, decimal:p.decimal, mapping:answer.mapping } });
}

export function checkOnTable(base: Catalog, v: Vocabulary, p: Problem, signal: Signal, bytes: Uint8Array) {
  if (!corresponds(p,signal) || p.metricColumn !== signal.layout?.mapping.column) throw new Hold('different_problem');
  const { definition, sources } = compile(base,v,signal);
  const checks = compatibility(base,definition,signal.unit,sources);
  const local: Definition = { ...definition, sources };
  const projection = new Readers({ definitions:[local] }).table(bytes);
  if (!projection.points.length || Object.keys(projection.issues).length ||
      projection.points.some(item => item.rawUnit !== signal.unit || normalizeHeader(item.matchedBy) !== normalizeHeader(p.metricColumn))) {
    throw new Hold('failed_local_check');
  }
  const existing = new Readers(base).table(bytes).points;
  const next = new Readers({ definitions:[...base.definitions.filter(d=>d.id !== definition.id),definition] }).table(bytes);
  if (next.points.length !== existing.length + projection.points.length) throw new Hold('local_collision');
  const intact = new Set(next.points.map(point => JSON.stringify(point)));
  if (![...existing,...projection.points].every(point => intact.has(JSON.stringify(point)))) throw new Hold('local_collision');
  return { definition: local, checks, points: projection.points };
}
