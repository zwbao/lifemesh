/** Long and wide wearable tables share the same measurement and evidence checks. */
import { parse } from 'csv-parse/sync';
import { findWearableMetric, tryConvertUnit, ucumUnit } from '@lifemesh/dsh-health-core/util';
import type { WearableSampleInput } from '@lifemesh/dsh-health-core/contracts';
import { PLAUSIBLE_RANGES } from './plausibility.ts';
import { wearableInstant } from './wearable-time.ts';

/** RFC 4180 parser (quotes, embedded newlines); returns rows of string cells. */
export function parseDelimited(text: string, delimiter?: string): string[][] {
  const newline = text.indexOf('\n');
  const first = newline < 0 ? text : text.slice(0, newline);
  const sep = delimiter ?? (first.includes('\t') && !first.includes(',') ? '\t' : ',');
  return parse(text, { delimiter: sep, bom: true, skip_empty_lines: true, max_record_size: 65536 })
    .filter((row: string[]) => row.some(cell => cell.trim() !== ''));
}

function readNumber(raw: string | undefined): number {
  const value = raw?.trim();
  // No locale declaration. Never guess whether a comma denotes grouping.
  if (!value || !/^[+-]?(?:\d+(?:\.\d+)?|\.\d+)(?:e[+-]?\d+)?$/i.test(value)) return NaN;
  return Number(value);
}

export function parseTimestamp(text: string, zone?: string): string | undefined {
  return wearableInstant(text, zone)?.recordedAt;
}

// Exact aliases only. Try the entire concept before considering a unit suffix.
// E.g. a method in parentheses belongs to the concept.
function column(name: string, method?: string) {
  const label = name.normalize('NFKC').trim();
  const options = { exactOnly: true, method };
  const exact = findWearableMetric(label, options);
  const suffix = /\s*(?:\(([^()]+)\)|\[([^[\]]+)\])$/.exec(label);
  if (suffix) {
    const metric = findWearableMetric(label.slice(0, suffix.index), options);
    const unit = (suffix[1] ?? suffix[2])!.trim();
    // "Body weight (kg)" can also normalize to the key body_weight_kg.
    if (metric && (!exact || ucumUnit(unit) === metric.unit)) return { metric, unit };
  }
  if (exact) return { metric: exact, unit: '' };
}

const roles = {
  time: ['datetime', 'timestamp', 'recordedat', 'recorded', 'start', 'starttime', 'startdate', 'time', 'date', '记录时间', '时间', '日期', '开始时间'],
  end: ['end', 'endtime', 'enddate', '结束时间'],
  duration: ['windowseconds', 'durationseconds', 'duration(s)', 'duration[seconds]'],
  zone: ['timezone', 'tz', 'utcoffset', '时区'],
  metric: ['metric', 'metrictype', 'type', 'measurement', '指标', '类型'],
  value: ['value', 'val', '数值', '值'],
  unit: ['unit', 'units', '单位'],
  device: ['device', 'deviceid', 'sourcedevice', '设备', '设备编号'],
  source: ['source', 'sourcename', '来源'],
  version: ['sourceversion', 'deviceversion'],
  quality: ['quality', 'qualityscore'],
  method: ['method', 'measurementmethod', '方法'],
} as const;
type Role = keyof typeof roles;

export interface WearableCsvResult {
  samples: WearableSampleInput[];
  qc: { plausible: boolean; reasons: string[]; rows: number; rejected: number; hasUnmapped?: boolean; perMetric: Record<string, { kept: number; dropped: number; unit: string }> };
  detectedLayout: 'wide' | 'long' | 'none';
}

export function parseWearableCsv(text: string, options: { sourceDevice?: string; delimiter?: string; now?: Date } = {}): WearableCsvResult {
  const samples: WearableSampleInput[] = [];
  const qc: WearableCsvResult['qc'] = { plausible: true, reasons: [], rows: 0, rejected: 0, perMetric: {} };
  const reject = (why: string) => {
    if (!qc.reasons.includes(why)) qc.reasons.push(why);
    qc.rejected++;
  };
  const invalid = (reason: string): WearableCsvResult => {
    qc.plausible = false;
    qc.reasons.push(reason);
    return { samples, qc, detectedLayout: 'none' };
  };
  let rows: string[][];
  try { rows = parseDelimited(text, options.delimiter); }
  catch { return invalid('invalid table'); }
  if (rows.length < 2) return invalid('no data rows');
  qc.rows = rows.length - 1;
  const header = rows[0]!.map(h => h.trim());
  const indexes = new Map<Role, number>();
  const channels: number[] = [];
  for (const [i, name] of header.entries()) {
    const normalized = name.toLowerCase().replace(/[\s_-]/g, '');
    const role = (Object.keys(roles) as Role[]).find(k => (roles[k] as readonly string[]).includes(normalized));
    if (!role) channels.push(i);
    else if (indexes.has(role)) return invalid('ambiguous ' + role + ' columns');
    else indexes.set(role, i);
  }
  if (!indexes.has('time')) return invalid('no timestamp column recognised');
  const long = indexes.has('metric') && indexes.has('value');
  const valueColumns = long ? [indexes.get('value')!] : channels;
  if (long && channels.length) qc.hasUnmapped = true;
  const now = (options.now ?? new Date()).getTime();
  let recognised = long;
  for (let i = 1; i < rows.length; i++) {
    const row = rows[i]!;
    const cell = (role: Role) => row[indexes.get(role) ?? -1]?.trim() ?? '';
    const instant = wearableInstant(cell('time'), cell('zone'));
    const end = cell('end') ? wearableInstant(cell('end'), cell('zone')) : undefined;
    const interval = end && instant ? (Date.parse(end.recordedAt) - Date.parse(instant.recordedAt)) / 1000 : undefined;
    const duration = cell('duration') ? readNumber(cell('duration')) : interval;
    const quality = cell('quality') ? readNumber(cell('quality')) : undefined;
    const device = cell('device');
    const source = cell('source');
    const sourceDevice = device && source && device !== source ? JSON.stringify([source, device]) : device || source || options.sourceDevice || 'csv';
    for (const index of valueColumns) {
      const label = long ? cell('metric') : header[index]!;
      const channel = column(label, cell('method'));
      if (!channel) {
        if (label) qc.hasUnmapped = true;
        if (row[index]?.trim()) reject('unknown or ambiguous metric or method');
        continue;
      }
      recognised = true;
      if (!row[index]?.trim()) continue;
      const { metric } = channel;
      const metricType = metric.metricType as WearableSampleInput['metricType'];
      const stat = qc.perMetric[metricType] ??= { kept: 0, dropped: 0, unit: metric.unit };
      const drop = (why: string) => { stat.dropped++; reject(why); };
      if (!instant) { drop('invalid or incomplete timestamp or offset'); continue; }
      if (Date.parse(instant.recordedAt) > now + 86_400_000) {
        drop('timestamp in the future');
        qc.plausible = false;
        continue;
      }
      if ((cell('end') && !end) || (duration !== undefined && (!Number.isFinite(duration) || duration < 0 || (interval !== undefined && interval !== duration)))) {
        drop('invalid or contradictory duration');
        continue;
      }
      if (quality !== undefined && !(quality >= 0 && quality <= 1)) { drop('invalid quality score'); continue; }
      const unit = cell('unit') || channel.unit;
      if (!unit || (channel.unit && ucumUnit(unit) !== ucumUnit(channel.unit))) {
        drop('missing or contradictory unit');
        continue;
      }
      const raw = readNumber(row[index]);
      const value = tryConvertUnit(raw, unit, metric.unit, {
        analyte: metricType === 'blood_glucose_cgm' ? 'glu' : undefined,
        temperature: metricType === 'skin_temp_delta' ? 'difference' : undefined,
      });
      const range = PLAUSIBLE_RANGES[metricType];
      if (value === undefined || (range && (value < range[0] || value > range[1]))) {
        drop('invalid value or incompatible unit');
        continue;
      }
      const { recordedAt, ...clock } = instant;
      samples.push({
        metricType, recordedAt, valueNum: value, unit: metric.unit, sourceDevice,
        ...(duration !== undefined ? { windowSeconds: duration } : {}),
        ...(quality !== undefined ? { qualityScore: quality } : {}),
        evidence: [{
          recordIndex: i, columnIndex: index + 1, ...clock, deviceKnown: !!device,
          sourceVersion: cell('version') || undefined,
          method: metricType.startsWith('hrv_') ? metricType.slice(4).toUpperCase() : cell('method') || undefined,
        }],
      });
      stat.kept++;
    }
  }
  if (!recognised) return invalid('no wearable metric column recognised');
  if (!samples.length) {
    qc.plausible = false;
    qc.reasons.push('no usable samples');
  }
  samples.sort((a, b) => a.recordedAt < b.recordedAt ? -1 : a.recordedAt > b.recordedAt ? 1 : 0);
  return { samples, qc, detectedLayout: long ? 'long' : 'wide' };
}
