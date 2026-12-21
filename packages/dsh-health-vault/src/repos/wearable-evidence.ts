/** Sparse, local adjunct to the v1 index. No backfill, no separate database.
 * An ordinary measurement still occupies a single row in wearable_timeseries.
 * Only ambiguous groups move to the conflict table, with their source links. */
import type { WearableEvidence, WearableWriteOptions } from '@lifemesh/dsh-health-core/contracts';
import type { VaultDatabase } from '../database.ts';
import type { Row } from './helpers.ts';

export function installWearableEvidence(db: VaultDatabase) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS lm_wearable_conflicts_v1 (
      conflict_id INTEGER PRIMARY KEY,
      profile_id TEXT NOT NULL REFERENCES profiles(profile_id) ON DELETE CASCADE,
      metric_type TEXT NOT NULL, recorded_at TEXT NOT NULL, source_device TEXT NOT NULL,
      value_num REAL NOT NULL, unit TEXT NOT NULL, window_seconds REAL NOT NULL, quality_score REAL
    );
    CREATE UNIQUE INDEX IF NOT EXISTS lm_wearable_variant_v1 ON lm_wearable_conflicts_v1 (
      profile_id, metric_type, recorded_at, source_device, value_num, unit, window_seconds,
      quality_score IS NULL, coalesce(quality_score, 0)
    );

    CREATE TABLE IF NOT EXISTS lm_wearable_sources_v1 (
      source_id INTEGER PRIMARY KEY,
      profile_id TEXT NOT NULL REFERENCES profiles(profile_id) ON DELETE CASCADE,
      blob_id TEXT NOT NULL REFERENCES raw_blob_manifests(blob_id) ON DELETE CASCADE,
      job_id TEXT NOT NULL REFERENCES ingestion_jobs(job_id) ON DELETE CASCADE,
      source_sha256 TEXT NOT NULL,
      reader TEXT NOT NULL, time_precision TEXT NOT NULL, utc_offset TEXT NOT NULL,
      device_known INTEGER NOT NULL, source_version TEXT NOT NULL, method TEXT NOT NULL,
      UNIQUE(job_id, blob_id, source_sha256, reader, time_precision, utc_offset, device_known, source_version, method)
    );
    CREATE TABLE IF NOT EXISTS lm_wearable_evidence_v1 (
      source_id INTEGER NOT NULL REFERENCES lm_wearable_sources_v1(source_id) ON DELETE CASCADE,
      record_index INTEGER NOT NULL, column_index INTEGER NOT NULL,
      series_id INTEGER REFERENCES wearable_timeseries(series_id) ON DELETE CASCADE,
      conflict_id INTEGER REFERENCES lm_wearable_conflicts_v1(conflict_id) ON DELETE CASCADE,
      CHECK((series_id IS NULL) <> (conflict_id IS NULL)),
      PRIMARY KEY(source_id, record_index, column_index)
    ) WITHOUT ROWID;
    CREATE INDEX IF NOT EXISTS lm_wearable_location_v1 ON lm_wearable_evidence_v1(series_id);
    CREATE INDEX IF NOT EXISTS lm_wearable_dispute_v1 ON lm_wearable_evidence_v1(conflict_id)
      WHERE conflict_id IS NOT NULL;

    -- One row per source location, not per reading. Readers must count
    -- series_id once and retain the evidence set. No implicit legacy proof.
    CREATE VIEW IF NOT EXISTS lm_wearable_observations_v1 AS
      SELECT w.series_id, w.profile_id, w.metric_type, w.recorded_at, w.source_device,
        w.value_num, w.unit, nullif(w.window_seconds, -1) AS window_seconds, w.quality_score,
        s.blob_id, s.job_id, s.source_sha256, s.reader, s.time_precision, s.utc_offset,
        s.device_known, s.source_version, s.method, e.record_index, e.column_index
      FROM wearable_timeseries w
      JOIN lm_wearable_evidence_v1 e ON e.series_id = w.series_id
      JOIN lm_wearable_sources_v1 s ON s.source_id = e.source_id AND s.profile_id = w.profile_id
      JOIN raw_blob_manifests b ON b.blob_id = s.blob_id AND b.profile_id = w.profile_id
      WHERE b.category = 'wearable_export' AND b.plaintext_sha256 = s.source_sha256
        AND EXISTS (
          SELECT 1 FROM ingestion_jobs j
          WHERE j.job_id = s.job_id AND j.profile_id = s.profile_id AND j.blob_id = s.blob_id
            AND j.pipeline_type = CASE s.reader WHEN 'csv/2' THEN 'wearable_csv'
              WHEN 'apple-health/2' THEN 'wearable_apple_health' END
            AND j.status = 'committed' AND j.completed_at IS NOT NULL
            AND json_valid(j.pending_review_json)
            AND json_extract(j.pending_review_json, '$.reader') = s.reader
            AND json_extract(j.pending_review_json, '$.sourceSha256') = s.source_sha256
            AND json_extract(j.pending_review_json, '$.duplicateOfBlobId') IS NULL
            AND coalesce(json_extract(j.pending_review_json, '$.discarded'), 0) = 0
        );

    -- An older writer must not re-introduce a disputed point or overwrite
    -- a reading while leaving its old evidence attached. Fail atomically.
    CREATE TRIGGER IF NOT EXISTS lm_wearable_guard_insert_v1 BEFORE INSERT ON wearable_timeseries
      WHEN EXISTS (SELECT 1 FROM lm_wearable_conflicts_v1
        WHERE profile_id = NEW.profile_id AND metric_type = NEW.metric_type
          AND recorded_at = NEW.recorded_at AND source_device = NEW.source_device)
      BEGIN SELECT RAISE(ABORT, 'wearable conflict requires a compatible writer'); END;
    CREATE TRIGGER IF NOT EXISTS lm_wearable_guard_update_v1 BEFORE UPDATE ON wearable_timeseries
      WHEN OLD.series_id IS NOT NEW.series_id OR OLD.profile_id IS NOT NEW.profile_id
        OR OLD.metric_type IS NOT NEW.metric_type OR OLD.recorded_at IS NOT NEW.recorded_at
        OR OLD.source_device IS NOT NEW.source_device OR OLD.value_num IS NOT NEW.value_num
        OR OLD.unit IS NOT NEW.unit OR OLD.window_seconds IS NOT NEW.window_seconds
        OR OLD.quality_score IS NOT NEW.quality_score
      BEGIN SELECT RAISE(ABORT, 'wearable changes require a compatible writer'); END;
  `);
}

/** Normalize repeated source metadata once per batch. A previously seen
 * source coordinate can replay the same fact, never silently change it. */
export function evidenceWriter(db: VaultDatabase, profileId: string, source: WearableWriteOptions['source']) {
  if (!source) return;
  const owner = db.prepare(`SELECT 1 FROM raw_blob_manifests b
    JOIN ingestion_jobs j ON j.blob_id=b.blob_id AND j.profile_id=b.profile_id
    WHERE b.profile_id=? AND b.blob_id=? AND b.category='wearable_export' AND b.plaintext_sha256=?
      AND j.job_id=? AND j.status='parsing' AND j.pipeline_type=?`)
    .get(profileId, source.blobId, source.sourceSha256, source.jobId,
      source.reader === 'csv/2' ? 'wearable_csv' : 'wearable_apple_health');
  if (!owner || !/^[a-f0-9]{64}$/.test(source.sourceSha256) ||
      !['apple-health/2', 'csv/2'].includes(source.reader)) throw new Error('invalid wearable source');

  const sources = new Map<string, number>();
  const addSource = db.prepare(`INSERT INTO lm_wearable_sources_v1
    (profile_id, blob_id, job_id, source_sha256, reader, time_precision, utc_offset, device_known, source_version, method)
    VALUES(?,?,?,?,?,?,?,?,?,?) ON CONFLICT DO UPDATE SET reader=excluded.reader RETURNING source_id`);
  const add = db.prepare(`INSERT INTO lm_wearable_evidence_v1
    (source_id, record_index, column_index, series_id, conflict_id) VALUES(?,?,?,?,?)
    ON CONFLICT DO NOTHING`);
  const match = db.prepare(`SELECT 1 FROM lm_wearable_evidence_v1 WHERE source_id=? AND record_index=?
    AND column_index=? AND series_id IS ? AND conflict_id IS ?`);
  return (locations: WearableEvidence[] | undefined, seriesId: number | null, conflictId: number | null) => {
    if (!locations?.length) throw new Error('missing wearable evidence');
    for (const location of locations) {
      const { recordIndex, columnIndex, timePrecision, utcOffset, deviceKnown, sourceVersion, method } = location;
      if (!Number.isSafeInteger(recordIndex) || recordIndex < 1 || !Number.isSafeInteger(columnIndex) ||
        (source.reader === 'csv/2' ? columnIndex < 1 : columnIndex !== 0) ||
        !['minute','second','millisecond'].includes(timePrecision) || typeof deviceKnown !== 'boolean' ||
        !/^(?:Z|[+-](?:(?:0\d|1[0-3]):[0-5]\d|14:00))$/.test(utcOffset) || utcOffset === '-00:00') {
        throw new Error('invalid wearable evidence');
      }
      const fields = [timePrecision, utcOffset, Number(deviceKnown), sourceVersion ?? '', method ?? ''];
      const key = JSON.stringify(fields);
      let id = sources.get(key);
      if (!id) {
        id = Number((addSource.get(profileId, source.blobId, source.jobId, source.sourceSha256, source.reader, ...fields) as Row).source_id);
        sources.set(key, id);
      }
      const args = [id, recordIndex, columnIndex, seriesId, conflictId];
      if (!add.run(...args).changes && !match.get(...args)) throw new Error('wearable evidence changed on replay');
    }
  };
}
