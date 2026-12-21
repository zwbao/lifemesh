/** `ingestion_jobs` — the import pipeline's state machine and its 5-second review queue (docs/01 §5.1). */
import type { AppleImportCounts, ImportFacts, IngestionJobRecord, IngestionStatus } from '@lifemesh/dsh-health-core/contracts';
import { newJobId } from '@lifemesh/dsh-health-core/util';
import type { VaultDatabase } from '../database.ts';
import { now, parseJson, toJson, type Row } from './helpers.ts';

const COLUMNS = 'job_id, profile_id, blob_id, pipeline_type, status, progress_pct, pending_review_json, error_message, created_at, completed_at';

function toJob(row: Row): IngestionJobRecord {
  return {
    jobId: row.job_id as string,
    profileId: row.profile_id as string,
    ...(row.blob_id ? { blobId: row.blob_id as string } : {}),
    pipelineType: row.pipeline_type as string,
    status: row.status as IngestionStatus,
    progressPct: row.progress_pct as number,
    ...(row.pending_review_json ? { pendingReview: parseJson<Record<string, unknown>>(row.pending_review_json as string) } : {}),
    ...(row.error_message ? { errorMessage: row.error_message as string } : {}),
    createdAt: row.created_at as string,
    ...(row.completed_at ? { completedAt: row.completed_at as string } : {}),
  };
}

export function createIngestionJob(db: VaultDatabase, input: { profileId: string; blobId?: string; pipelineType: string }, jobId = newJobId()): IngestionJobRecord {
  db.prepare(`INSERT INTO ingestion_jobs (${COLUMNS}) VALUES (?, ?, ?, ?, 'queued', 0, NULL, NULL, ?, NULL)`).run(jobId, input.profileId, input.blobId ?? null, input.pipelineType, now());
  return getIngestionJob(db, jobId)!;
}

const PATCH: Record<string, string> = {
  status: 'status',
  progressPct: 'progress_pct',
  pendingReview: 'pending_review_json',
  errorMessage: 'error_message',
  completedAt: 'completed_at',
  blobId: 'blob_id',
};

export function updateIngestionJob(db: VaultDatabase, jobId: string, patch: Partial<IngestionJobRecord>): void {
  const sets: string[] = [];
  const values: unknown[] = [];
  for (const [key, column] of Object.entries(PATCH)) {
    const value = patch[key as keyof IngestionJobRecord];
    if (value === undefined) continue;
    sets.push(`${column} = ?`);
    values.push(typeof value === 'object' ? toJson(value) : value);
  }
  // Reaching a terminal state stamps completion unless the caller supplied one.
  if ((patch.status === 'committed' || patch.status === 'failed') && patch.completedAt === undefined) {
    sets.push('completed_at = COALESCE(completed_at, ?)');
    values.push(now());
  }
  if (!sets.length) return;
  values.push(jobId);
  db.prepare(`UPDATE ingestion_jobs SET ${sets.join(', ')} WHERE job_id = ?`).run(...values);
}

export function getIngestionJob(db: VaultDatabase, jobId: string): IngestionJobRecord | undefined {
  const row = db.prepare(`SELECT ${COLUMNS} FROM ingestion_jobs WHERE job_id = ?`).get(jobId) as Row | undefined;
  return row ? toJob(row) : undefined;
}

export function listIngestionJobs(db: VaultDatabase, profileId: string, status?: IngestionStatus): IngestionJobRecord[] {
  const rows = (
    status
      ? db.prepare(`SELECT ${COLUMNS} FROM ingestion_jobs WHERE profile_id = ? AND status = ? ORDER BY created_at DESC`).all(profileId, status)
      : db.prepare(`SELECT ${COLUMNS} FROM ingestion_jobs WHERE profile_id = ? ORDER BY created_at DESC LIMIT 500`).all(profileId)
  ) as Row[];
  return rows.map(toJob);
}

/** A saved blob alone says nothing about whether parsing finished. Older
 * releases emitted bogus 'committed' rows on a retry; ignore those too. */
export function reuseIngestionJob(db: VaultDatabase, profileId: string, blobId: string, pipelineType: string): IngestionJobRecord | undefined {
  const row = db.prepare(`UPDATE ingestion_jobs
    SET pending_review_json = json_set(coalesce(pending_review_json, '{}'), '$.repeats',
      coalesce(json_extract(pending_review_json, '$.repeats'), 0) + 1)
    WHERE job_id = (
      SELECT job_id FROM ingestion_jobs
      WHERE profile_id = ? AND blob_id = ? AND pipeline_type = ?
        AND status IN ('committed', 'awaiting_user_review')
        AND json_extract(pending_review_json, '$.duplicateOfBlobId') IS NULL
        AND coalesce(json_extract(pending_review_json, '$.discarded'), 0) = 0
      ORDER BY created_at DESC LIMIT 1
    ) RETURNING ${COLUMNS}`).get(profileId, blobId, pipelineType) as Row | undefined;
  return row ? toJob(row) : undefined;
}

/** Never pass the pending JSON, a filename, a profile key or a raw error
 * through to a model. The last Apple receipt is distinct from total rows
 * across all imports and devices in the active profile. */
function appleCounts(raw: unknown): AppleImportCounts | undefined {
  if (!raw || typeof raw !== 'string') return;
  const input = parseJson<Record<string, unknown>>(raw);
  const fields = ['records', 'unsupported', 'invalid', 'duplicates', 'merged', 'added', 'metrics'] as const;
  if (!input || fields.some(k => !Number.isSafeInteger(input[k]) || Number(input[k]) < 0) || typeof input.truncated !== 'boolean') return;
  const [records, unsupported, invalid, duplicates, merged, added, metrics] = fields.map(k => Number(input[k])) as [number, number, number, number, number, number, number];
  const conflicted = input.conflicted ?? 0;
  const withdrawn = input.withdrawn ?? 0;
  if (typeof conflicted !== 'number' || !Number.isSafeInteger(conflicted) || conflicted < 0 ||
      typeof withdrawn !== 'number' || !Number.isSafeInteger(withdrawn) || withdrawn < 0 || withdrawn > conflicted) return;
  if (records !== unsupported + invalid + duplicates + merged + added + conflicted) return;
  return { records, unsupported, invalid, duplicates, merged, added, metrics, truncated: input.truncated,
    ...(input.conflicted !== undefined ? { conflicted, withdrawn } : {}) };
}

export function importFacts(db: VaultDatabase, profileId: string, nowMs = Date.now()): ImportFacts {
  const since = (days: number) => new Date(nowMs - days * 86400000).toISOString();
  const one = (sql: string, ...args: string[]) => db.prepare(sql).get(...args) as Row;
  const jobs = one(`SELECT
    count(DISTINCT blob_id) AS originals,
    count(*) FILTER (WHERE status='committed' AND json_extract(pending_review_json, '$.kind')='archive') AS archived,
    sum(CASE WHEN json_type(pending_review_json, '$.repeats')='integer' THEN max(0,json_extract(pending_review_json, '$.repeats')) ELSE 0 END) AS repeats,
    count(*) FILTER (WHERE status='awaiting_user_review') AS reviews,
    sum(CASE WHEN status='awaiting_user_review' THEN json_array_length(pending_review_json, '$.drafts') ELSE 0 END) AS drafts,
    count(*) FILTER (WHERE status='failed') AS failed,
    count(*) FILTER (WHERE status='failed' AND json_extract(pending_review_json, '$.reason')='space') AS space,
    count(*) FILTER (WHERE status='parsing' OR (status='queued' AND pipeline_type!='measurement_table')) AS processing,
    count(*) FILTER (WHERE status='queued' AND pipeline_type='measurement_table') AS waiting
    FROM ingestion_jobs WHERE profile_id=?`, profileId);
  const labs = one(`SELECT count(*) AS n, count(*) FILTER (WHERE observed_at>=?) AS recent
    FROM clinical_observations_idx WHERE profile_id=?`, since(730), profileId);
  const months = (db.prepare(`SELECT DISTINCT substr(observed_at,1,7) AS month FROM clinical_observations_idx
    WHERE profile_id=? ORDER BY month DESC LIMIT 12`).all(profileId) as Row[]).flatMap(x =>
    typeof x.month === 'string' && /^\d{4}-(0[1-9]|1[012])$/.test(x.month) ? [x.month] : []).reverse();
  const wear = one(`SELECT count(*) AS n, count(DISTINCT metric_type) AS metrics, count(*) FILTER (WHERE recorded_at>=?) AS recent
    FROM wearable_timeseries WHERE profile_id=?`, since(30), profileId);
  const last = db.prepare(`SELECT json_extract(pending_review_json,'$.coverage') AS counts FROM ingestion_jobs
    WHERE profile_id=? AND pipeline_type='wearable_apple_health' AND status='committed' ORDER BY created_at DESC LIMIT 1`).get(profileId) as Row | undefined;
  const latestAppleImport = appleCounts(last?.counts);
  const variantIndexes = { ready: 0, failed: 0, pending: 0, missingCoordinateMap: 0 };
  const methylation = { tables: 0, queryableSites: 0 };
  const features = one(`SELECT count(*) AS n, count(*) FILTER (WHERE feature_domain='microbiome_taxon') AS microbial,
    count(*) FILTER (WHERE feature_domain='epigenetic_clock') AS clocks FROM omics_quantitative_features WHERE profile_id=?`, profileId);
  const datasets = db.prepare(`SELECT raw_file_format, indexed_status, collection_date, json_extract(qc_metrics_json, '$.error') AS error,
    json_extract(qc_metrics_json, '$.validatedSites') AS sites FROM omics_datasets WHERE profile_id=?`).all(profileId) as Row[];
  const years = datasets.flatMap(d => typeof d.collection_date === 'string' && /^(?:19|20)\d{2}(?:-\d{2}){0,2}(?:T.*)?$/.test(d.collection_date)
    ? [d.collection_date.slice(0,4)] : []);
  for (const d of datasets) {
    if (d.raw_file_format === 'CPG_BETA_CSV' && d.indexed_status === 'ready' && Number.isSafeInteger(d.sites) && Number(d.sites) > 0) {
      methylation.tables++;
      methylation.queryableSites += Number(d.sites);
    } else if (/^(?:VCF(?:\.GZ)?|BCF|23ANDME|PLINK)$/i.test(String(d.raw_file_format))) {
      if (d.indexed_status === 'ready') variantIndexes.ready++;
      else if (d.indexed_status === 'failed') {
        variantIndexes.failed++;
        if (/chain file|coordinate mapping/i.test(String(d.error))) variantIndexes.missingCoordinateMap++;
      } else variantIndexes.pending++;
    }
  }
  return {
    files: {
      encryptedOriginals: Number(jobs.originals), archivedOnly: Number(jobs.archived), repeatsSkipped: Number(jobs.repeats ?? 0),
      reviews: Number(jobs.reviews), reviewItems: Number(jobs.drafts ?? 0), failedAttempts: Number(jobs.failed),
      insufficientSpace: Number(jobs.space), processing: Number(jobs.processing), waitingForDefinition: Number(jobs.waiting),
    },
    labs: { indexed: Number(labs.n), last730Days: Number(labs.recent), months },
    wearables: { stored: Number(wear.n), metrics: Number(wear.metrics), last30Days: Number(wear.recent), ...(latestAppleImport ? { latestAppleImport } : {}) },
    omics: { variantIndexes, methylation, datasets: datasets.length,
      collectionYears: [...new Set(years)].sort().slice(-12), undated: datasets.length-years.length,
      features: { total:Number(features.n), microbial:Number(features.microbial), clocks:Number(features.clocks) },
    },
  };
}
