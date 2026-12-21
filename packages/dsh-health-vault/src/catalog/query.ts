import type { CatalogStatus, MeasurementIssue, MeasurementPoint, MeasurementQuery, MeasurementSeries, MeasurementSummary } from '@lifemesh/dsh-health-core/contracts';
import { CatalogError, type Catalog } from '@lifemesh/dsh-health-core/catalog';
import { projectionCurrent } from './projections.ts';
import type { VaultDatabase } from '../database.ts';
import { measurementWindow } from '@lifemesh/dsh-health-core/util';

type PointRow = {
  definition_id: string; source_id: string; kind: MeasurementPoint['source']; row_number: number;
  observed_at: string; recorded_as: string; raw: string; raw_unit: string | null;
  numeric_value: number | null; category: string | null; quality: number | null;
  tier: string; matched_by: string; total: number;
};
const limit = (n: number | undefined, fallback: number, max: number) =>
  n !== undefined && Number.isSafeInteger(n) && n > 0 ? Math.min(n, max) : fallback;
function asPoint(row: PointRow): MeasurementPoint {
  return {
    sourceId: row.source_id, source: row.kind, row: row.row_number, observedAt: row.observed_at,
    recordedAs: row.recorded_as, raw: row.raw, rawUnit: row.raw_unit ?? undefined,
    value: row.numeric_value ?? row.category!, quality: row.quality ?? undefined, tier: row.tier, matchedBy: row.matched_by,
  };
}

// Filenames, unsliced source-level issues and local trials are management
// data. They have no validated attribution to a filtered measurement query.
export function managementQuery(query: MeasurementQuery): boolean {
  return query.definitionId === undefined && query.search === undefined && query.from === undefined && query.to === undefined;
}

/** One SQLite snapshot covers both the catalog version and all series in the response. */
export function queryMeasurements(db: VaultDatabase, query: MeasurementQuery, status: CatalogStatus, release?: Catalog): MeasurementSummary {
  const profile = query.profileId;
  if (!profile?.trim() || (query.definitionId !== undefined && !query.definitionId.trim())) throw new RangeError('Invalid measurement scope');
  const window = measurementWindow(query.from, query.to);
  const from = window.from ?? '', to = window.to ?? 'Z';
  const instantsOnly = (window.from ?? window.to)?.length === 24 ? 1 : 0;
  const version = status.version;
  if (release && (release.version !== version || !projectionCurrent(db, version))) throw new CatalogError('interrupted');
  const summary: MeasurementSummary = { catalog: status, series: [], totalSeries: 0, sources: [], totalSources: 0, issues: [] };
  if (managementQuery(query)) {
    const tables = db.prepare(`SELECT t.source_id,t.filename,p.point_count,p.issue_count,p.issues_json,COUNT(*) OVER() AS n
      FROM lm_measurement_tables t JOIN lm_measurement_inputs i ON i.kind='table' AND i.source_id=t.source_id
      LEFT JOIN lm_measurement_projections p ON p.ordinal=i.ordinal AND p.version=?
      WHERE t.profile_id=? ORDER BY i.ordinal DESC LIMIT 100`).all(version, profile) as {
        source_id: string; filename: string; point_count: number | null; issue_count: number; issues_json: string | null; n: number;
      }[];
    summary.totalSources = tables[0]?.n ?? 0;
    summary.sources = tables.map(t => ({
      sourceId: t.source_id, filename: t.filename, points: t.point_count ?? 0, issues: t.issue_count ?? 0,
      status: t.point_count === null || (!t.point_count && JSON.parse(t.issues_json!).waiting) ? 'waiting' : t.issue_count ? 'review' : 'indexed',
    }));
  }
  if (!release) {
    if (summary.totalSources) summary.issues.push({ reason: 'waiting', count: summary.totalSources });
    return summary;
  }
  const issues = managementQuery(query) ? db.prepare(`SELECT j.key AS reason,SUM(j.value) AS count
    FROM lm_measurement_inputs i JOIN lm_measurement_projections p ON p.ordinal=i.ordinal, json_each(p.issues_json) j
    WHERE i.profile_id=? AND p.version=? AND p.issue_count>0 GROUP BY j.key`).all(profile, version) as MeasurementSummary['issues'] : [];
  const defs = new Map(release.definitions.map(def => [def.id, def]));
  const search = query.search?.trim().normalize('NFC').toLowerCase();
  const idsInScope = [...defs.values()].filter(def =>
    (!query.definitionId || query.definitionId === def.id) &&
    (!search || [def.id, ...Object.values(def.labels), ...def.aliases ?? []].some(s => s.normalize('NFC').toLowerCase().includes(search)))
  ).map(def => def.id);
  // A repeated export must not turn one sample into two. A disagreement is
  // withheld in its entirety, never settled by importing the newest file.
  const groups = db.prepare(`WITH times AS (
      SELECT definition_id,observed_at,COUNT(DISTINCT COALESCE(numeric_value,category)) AS variants
      FROM lm_measurement_points WHERE version=? AND profile_id=? AND observed_at>=? AND observed_at<?
        AND (?=0 OR length(observed_at)=24) AND definition_id IN (SELECT value FROM json_each(?))
      GROUP BY definition_id,observed_at
    ) SELECT definition_id,SUM(variants>1) AS conflicts,MAX(CASE WHEN variants=1 THEN observed_at END) AS latest
      FROM times GROUP BY definition_id ORDER BY latest DESC,definition_id`)
    .all(version, profile, from, to, instantsOnly, JSON.stringify(idsInScope)) as {definition_id: string; conflicts: number; latest: string | null}[];
  const conflicts = groups.reduce((n, g) => n + g.conflicts, 0);
  if (conflicts) issues.push({ reason: 'conflict' as MeasurementIssue, count: conflicts });
  summary.issues = issues;
  const ids = groups.filter(row => row.latest).map(row => row.definition_id);
  summary.totalSeries = ids.length;
  const start = limit(query.offset, 0, 10_000);
  const selected = ids.slice(start, start + limit(query.series, 20, 60));
  if (!selected.length) return summary;
  const rows = db.prepare(`WITH samples AS (
      SELECT p.*, i.kind, i.source_id,
        ROW_NUMBER() OVER same_moment AS source_rank,
        MIN(COALESCE(numeric_value,category)) OVER whole AS lo,
        MAX(COALESCE(numeric_value,category)) OVER whole AS hi
      FROM lm_measurement_points p JOIN lm_measurement_inputs i ON i.ordinal=p.ordinal
      WHERE p.version=? AND p.profile_id=? AND i.profile_id=p.profile_id AND p.observed_at>=? AND p.observed_at<?
        AND (?=0 OR length(p.observed_at)=24)
        AND definition_id IN (${selected.map(() => '?').join(',')})
      WINDOW whole AS (PARTITION BY definition_id,observed_at),
        same_moment AS (whole ORDER BY tier, quality DESC, raw_unit, raw, recorded_as, matched_by, i.kind, i.source_id, row_number)
    ), ranked AS (
      SELECT *,ROW_NUMBER() OVER(PARTITION BY definition_id ORDER BY observed_at DESC) AS recency,
        COUNT(*) OVER(PARTITION BY definition_id) AS total
      FROM samples WHERE source_rank=1 AND lo=hi
    ) SELECT * FROM ranked WHERE recency<=? ORDER BY observed_at`)
    .all(version, profile, from, to, instantsOnly, ...selected, limit(query.points, 30, Math.floor(5000 / selected.length))) as PointRow[];
  const series = new Map<string, MeasurementSeries>();
  for (const row of rows) {
    const def = defs.get(row.definition_id)!;
    let item = series.get(def.id);
    if (!item) {
      item = { id: def.id, revision: def.revision, kind: def.kind, labels: { ...def.labels }, method: def.method,
        specimen: def.specimen, device: def.device, windowSeconds: def.windowSeconds,
        unit: def.value.type === 'quantity' ? def.value.unit : undefined, total: row.total, points: [] };
      series.set(def.id, item);
    }
    item.points.push(asPoint(row));
  }
  summary.series = selected.map(id => series.get(id)!);
  return summary;
}
