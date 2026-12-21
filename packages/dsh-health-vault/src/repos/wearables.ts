/**
 * `wearable_timeseries` — high-frequency physiological samples (Open mHealth
 * compatible), deduplicated on (profile, metric, time, device), aggregated per
 * hour / day / week with the spread statistics the copilot and N-of-1 engine need.
 */
import type { WearableAggregate, WearableQuery, WearableSampleInput, WearableSeriesPoint, WearableSeriesQuery, WearableMetricType, WearableWriteOptions, WearableWriteReceipt } from '@lifemesh/dsh-health-core/contracts';
import { WEARABLE_METRIC_TYPES } from '@lifemesh/dsh-health-core/contracts';
import { quantile, convertUnit, measurementTime, measurementWindow, ucumUnit, wearableByMetricType } from '@lifemesh/dsh-health-core/util';
import type { VaultDatabase } from '../database.ts';
import type { Row } from './helpers.ts';
import { evidenceWriter, installWearableEvidence } from './wearable-evidence.ts';

export function isWearableMetric(value: unknown): value is WearableMetricType {
  return typeof value === 'string' && (WEARABLE_METRIC_TYPES as readonly string[]).includes(value);
}

/** Atomically maintain the unambiguous projection. A later conflicting
 * record removes the entire group, even across imports and restarts. */
export function insertWearableSamples(db: VaultDatabase, profileId: string, samples: WearableSampleInput[], options: WearableWriteOptions | boolean = {}): number {
  const { countNew, source, onReceipt } = typeof options === 'boolean' ? { countNew: options } : options;
  const receipt: WearableWriteReceipt = { added: 0, merged: 0, conflicted: 0, withdrawn: 0 };
  if (samples.length) db.transaction(() => {
    installWearableEvidence(db);
    const link = evidenceWriter(db, profileId, source);
    const previousMax = Number((db.prepare('SELECT max(series_id) AS id FROM wearable_timeseries').get() as Row).id ?? 0);
    const repeats = new Map<number, number>();
    const identity = 'profile_id=? AND metric_type=? AND recorded_at=? AND source_device=?';
    const existing = db.prepare('SELECT * FROM wearable_timeseries WHERE ' + identity);
    const disputed = db.prepare('SELECT 1 FROM lm_wearable_conflicts_v1 WHERE ' + identity + ' LIMIT 1');
    const fields = '(profile_id,metric_type,recorded_at,source_device,value_num,unit,window_seconds,quality_score)';
    const add = db.prepare('INSERT INTO wearable_timeseries ' + fields + ' VALUES (?,?,?,?,?,?,?,?)');
    const park = db.prepare('INSERT INTO lm_wearable_conflicts_v1 ' + fields + ` VALUES (?,?,?,?,?,?,?,?)
      ON CONFLICT DO UPDATE SET value_num=excluded.value_num RETURNING conflict_id`);
    const move = db.prepare('UPDATE lm_wearable_evidence_v1 SET conflict_id=?, series_id=NULL WHERE series_id=?');
    const remove = db.prepare('DELETE FROM wearable_timeseries WHERE series_id=?');
    for (const sample of samples) {
      const { metricType, valueNum, sourceDevice } = sample;
      const recordedAt = measurementTime(sample.recordedAt);
      const unit = ucumUnit(sample.unit);
      if (!isWearableMetric(metricType) || unit !== wearableByMetricType(metricType)?.unit || !recordedAt ||
          !Number.isFinite(valueNum) || !sourceDevice?.trim() || sourceDevice.includes('\0') ||
          (sample.windowSeconds !== undefined && (!Number.isFinite(sample.windowSeconds) || sample.windowSeconds < 0)) ||
          (sample.qualityScore !== undefined && (!Number.isFinite(sample.qualityScore) || sample.qualityScore < 0 || sample.qualityScore > 1))) {
        throw new Error('invalid wearable measurement');
      }
      // v1's window is NOT NULL. Reserve -1 for unknown instead of inventing
      // a minute of observation. A real zero-length interval remains zero.
      const duration = sample.windowSeconds ?? -1;
      const quality = sample.qualityScore ?? null;
      const key = [profileId, metricType, recordedAt, sourceDevice];
      const row = existing.get(...key) as Row | undefined;
      if (!row && !disputed.get(...key)) {
        const id = Number(add.run(...key, valueNum, unit, duration, quality).lastInsertRowid);
        link?.(sample.evidence, id, null);
        receipt.added++;
        continue;
      }
      if (row) {
        const id = Number(row.series_id);
        const copies = repeats.get(id) ?? 0;
        if (row.value_num === valueNum && row.unit === unit && row.window_seconds === duration && row.quality_score === quality) {
          link?.(sample.evidence, id, null);
          repeats.set(id, copies + 1);
          receipt.merged++;
          continue;
        }
        const prior = park.get(...key, row.value_num, row.unit, row.window_seconds, row.quality_score) as Row;
        move.run(prior.conflict_id, id);
        remove.run(id);
        // Reclassify every earlier member of this batch, including copies.
        receipt.merged -= copies;
        receipt.conflicted += copies;
        if (id <= previousMax) receipt.withdrawn++;
        else { receipt.added--; receipt.conflicted++; }
      }
      const variant = park.get(...key, valueNum, unit, duration, quality) as Row;
      link?.(sample.evidence, null, Number(variant.conflict_id));
      receipt.conflicted++;
    }
  }).immediate();
  onReceipt?.({ ...receipt });
  return receipt.added + (countNew ? 0 : receipt.merged);
}

// Legacy share callers supply from/to. Intersect both named scopes instead
// of ignoring one, and reject malformed or inverted bounds before reading.
function constrainWindow(query: WearableQuery | WearableSeriesQuery, where: string[], values: unknown[]) {
  if (!query.profileId?.trim()) throw new RangeError('Missing wearable profile');
  const alias = query as { from?: string; to?: string };
  for (const scope of [measurementWindow(query.dateFrom, query.dateTo), measurementWindow(alias.from, alias.to)]) {
    if (scope.from) { where.push('recorded_at >= ?'); values.push(scope.from); }
    if (scope.to) { where.push('recorded_at < ?'); values.push(scope.to); }
  }
}

const BUCKET_START: Record<WearableQuery['granularity'], string> = {
  hourly: "strftime('%Y-%m-%dT%H:00:00.000Z', recorded_at)",
  daily: "strftime('%Y-%m-%dT00:00:00.000Z', recorded_at)",
  // Monday 00:00 UTC of the sample's ISO week.
  weekly: "strftime('%Y-%m-%dT00:00:00.000Z', date(recorded_at, '-6 days', 'weekday 1'))",
};

export function queryWearables(db: VaultDatabase, query: WearableQuery): WearableAggregate[] {
  if (!query.metrics.length) return [];
  const where: string[] = ['profile_id = ?', `metric_type IN (${query.metrics.map(() => '?').join(',')})`];
  const values: unknown[] = [query.profileId, ...query.metrics];
  constrainWindow(query, where, values);
  if (query.sourceDevice !== undefined) {
    where.push('source_device = ?');
    values.push(query.sourceDevice);
  }
  const start = BUCKET_START[query.granularity];
  const rows = db
    .prepare(
      `SELECT metric_type, unit, source_device, ${start} AS bucket_start, value_num, window_seconds
       FROM wearable_timeseries WHERE ${where.join(' AND ')} ORDER BY metric_type, bucket_start, source_device, recorded_at`,
    )
    .iterate(...values) as Iterable<Row>;

  const grouped = new Map<string, { metricType: string; unit: string; sourceDevice: string; bucketStart: string; values: number[]; windows: number[] }>();
  for (const row of rows) {
    const key = JSON.stringify([row.metric_type, row.bucket_start, row.source_device, row.unit]);
    let group = grouped.get(key);
    if (!group) {
      group = { metricType: row.metric_type as string, unit: row.unit as string, sourceDevice: row.source_device as string, bucketStart: row.bucket_start as string, values: [], windows: [] };
      grouped.set(key, group);
    }
    group.values.push(row.value_num as number);
    group.windows.push(Number(row.window_seconds) < 0 ? 60 : Number(row.window_seconds)); // legacy estimated cadence only
  }
  const bucketSeconds = { hourly: 3600, daily: 86_400, weekly: 604_800 }[query.granularity];
  const out: WearableAggregate[] = [];
  for (const group of grouped.values()) {
    const sorted = [...group.values].sort((a, b) => a - b);
    const n = sorted.length;
    const mean = sorted.reduce((a, b) => a + b, 0) / n;
    const variance = n > 1 ? sorted.reduce((acc, v) => acc + (v - mean) ** 2, 0) / (n - 1) : 0;
    const windows = [...group.windows].sort((a, b) => a - b);
    const expected = Math.max(1, Math.round(bucketSeconds / Math.max(1, quantile(windows, 0.5))));
    const bucketEnd = new Date(new Date(group.bucketStart).getTime() + bucketSeconds * 1000).toISOString();
    out.push({
      metricType: group.metricType as WearableMetricType,
      bucketStart: group.bucketStart,
      bucketEnd,
      unit: group.unit,
      sourceDevice: group.sourceDevice,
      count: n,
      mean,
      stdDev: Math.sqrt(variance),
      p10: quantile(sorted, 0.1),
      p50: quantile(sorted, 0.5),
      p90: quantile(sorted, 0.9),
      missingRate: Math.min(1, Math.max(0, 1 - n / expected)),
    });
  }
  return out;
}

export function queryWearableSeries(db: VaultDatabase, query: WearableSeriesQuery): WearableSeriesPoint[] {
  const where: string[] = ['profile_id = ?', 'metric_type = ?'];
  const values: unknown[] = [query.profileId, query.metricType];
  constrainWindow(query, where, values);
  const granularity = query.granularity ?? 'raw';
  const rows = (
    granularity === 'daily'
      ? db
          .prepare(
            `SELECT strftime('%Y-%m-%dT00:00:00.000Z', recorded_at) AS recorded_at, avg(value_num) AS value_num, unit, source_device, count(*) AS n
             FROM wearable_timeseries WHERE ${where.join(' AND ')} GROUP BY 1, unit, source_device ORDER BY 1, source_device, unit`,
          )
          .all(...values)
      : db.prepare(`SELECT recorded_at, value_num, unit, source_device, window_seconds FROM wearable_timeseries WHERE ${where.join(' AND ')} ORDER BY recorded_at, source_device`).all(...values)
  ) as Row[];
  return rows.map((row) => ({ recordedAt: row.recorded_at as string, ...(row.window_seconds != null && Number(row.window_seconds) >= 0 ? { windowSeconds: Number(row.window_seconds) } : {}), valueNum: row.value_num as number, unit: row.unit as string, sourceDevice: row.source_device as string }));
}

/** Convert every sample into the metric's canonical unit (e.g. CGM mg/dL → mmol/L, weight lb → kg). */
export function normaliseSampleUnit(sample: WearableSampleInput, targetUnit: string, molarMass?: number): WearableSampleInput {
  if (sample.unit === targetUnit) return sample;
  const temperature = sample.metricType === 'skin_temp_delta' ? 'difference' : undefined;
  return { ...sample, valueNum: convertUnit(sample.valueNum, sample.unit, targetUnit, { molarMass, temperature }), unit: targetUnit };
}

/** The import picker needs available channels, even if all observations
 * predate the default chart window. It never needs the observations here. */
export function inventory(db: VaultDatabase, profileId: string) {
  const rows = db.prepare(`SELECT metric_type, count(*) AS n, max(recorded_at) AS latest
    FROM wearable_timeseries WHERE profile_id = ? GROUP BY metric_type ORDER BY n DESC`).all(profileId) as Row[];
  return rows.map(r => ({ metric: r.metric_type as WearableMetricType, count: Number(r.n), latest: String(r.latest) }));
}
