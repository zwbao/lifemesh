/** `research_runs`, `n_of_1_experiments`, `literature_radar_subscriptions` (docs/02). */
import type { Nof1ExperimentRecord, RadarSubscriptionRecord, ResearchRunRecord } from '@lifemesh/dsh-health-core/contracts';
import { newRunId, uuidv7 } from '@lifemesh/dsh-health-core/util';
import type { VaultDatabase } from '../database.ts';
import { now, parseJson, type Row } from './helpers.ts';

const RUN_COLUMNS = 'run_id, profile_id, title, research_md_content, pipeline_preset, status, iterations_completed, accepted_findings_count, rejected_findings_count, report_markdown, artifact_blob_id, created_at, completed_at';

function toRun(row: Row): ResearchRunRecord {
  return {
    runId: row.run_id as string,
    profileId: row.profile_id as string,
    title: row.title as string,
    researchMdContent: row.research_md_content as string,
    pipelinePreset: row.pipeline_preset as ResearchRunRecord['pipelinePreset'],
    status: row.status as ResearchRunRecord['status'],
    iterationsCompleted: row.iterations_completed as number,
    acceptedFindingsCount: row.accepted_findings_count as number,
    rejectedFindingsCount: row.rejected_findings_count as number,
    ...(row.report_markdown ? { reportMarkdown: row.report_markdown as string } : {}),
    ...(row.artifact_blob_id ? { artifactBlobId: row.artifact_blob_id as string } : {}),
    createdAt: row.created_at as string,
    ...(row.completed_at ? { completedAt: row.completed_at as string } : {}),
  };
}

export type ResearchRunInsert = Omit<ResearchRunRecord, 'runId' | 'createdAt' | 'iterationsCompleted' | 'acceptedFindingsCount' | 'rejectedFindingsCount' | 'status' | 'currentPhase'>;

export function insertResearchRun(db: VaultDatabase, input: ResearchRunInsert, runId = newRunId()): ResearchRunRecord {
  db.prepare(`INSERT INTO research_runs (${RUN_COLUMNS}) VALUES (?, ?, ?, ?, ?, 'running', 0, 0, 0, NULL, NULL, ?, NULL)`).run(runId, input.profileId, input.title, input.researchMdContent, input.pipelinePreset, now());
  return getResearchRun(db, runId)!;
}

const RUN_PATCH: Record<string, string> = {
  status: 'status',
  title: 'title',
  iterationsCompleted: 'iterations_completed',
  acceptedFindingsCount: 'accepted_findings_count',
  rejectedFindingsCount: 'rejected_findings_count',
  reportMarkdown: 'report_markdown',
  artifactBlobId: 'artifact_blob_id',
  completedAt: 'completed_at',
};

export function updateResearchRun(db: VaultDatabase, runId: string, patch: Partial<ResearchRunRecord>): void {
  const sets: string[] = [];
  const values: unknown[] = [];
  for (const [key, column] of Object.entries(RUN_PATCH)) {
    const value = patch[key as keyof ResearchRunRecord];
    if (value === undefined) continue;
    sets.push(`${column} = ?`);
    values.push(value);
  }
  if (patch.status && patch.status !== 'running' && patch.completedAt === undefined) {
    sets.push('completed_at = COALESCE(completed_at, ?)');
    values.push(now());
  }
  if (!sets.length) return;
  values.push(runId);
  db.prepare(`UPDATE research_runs SET ${sets.join(', ')} WHERE run_id = ?`).run(...values);
}

export function getResearchRun(db: VaultDatabase, runId: string): ResearchRunRecord | undefined {
  const row = db.prepare(`SELECT ${RUN_COLUMNS} FROM research_runs WHERE run_id = ?`).get(runId) as Row | undefined;
  return row ? toRun(row) : undefined;
}

export function listResearchRuns(db: VaultDatabase, profileId: string): ResearchRunRecord[] {
  return (db.prepare(`SELECT ${RUN_COLUMNS} FROM research_runs WHERE profile_id = ? ORDER BY created_at DESC`).all(profileId) as Row[]).map(toRun);
}

// ---- N-of-1 ----

const NOF1_COLUMNS = 'experiment_id, profile_id, title, design_type, intervention_json, primary_endpoints_json, status, latest_bayesian_summary_json, started_at, ended_at';

function toNof1(row: Row): Nof1ExperimentRecord {
  return {
    experimentId: row.experiment_id as string,
    profileId: row.profile_id as string,
    title: row.title as string,
    designType: row.design_type as Nof1ExperimentRecord['designType'],
    intervention: parseJson<Record<string, unknown>>(row.intervention_json as string)!,
    primaryEndpoints: parseJson<unknown[]>(row.primary_endpoints_json as string) ?? [],
    status: row.status as Nof1ExperimentRecord['status'],
    ...(row.latest_bayesian_summary_json ? { latestBayesianSummary: parseJson<Record<string, unknown>>(row.latest_bayesian_summary_json as string) } : {}),
    ...(row.started_at ? { startedAt: row.started_at as string } : {}),
    ...(row.ended_at ? { endedAt: row.ended_at as string } : {}),
  };
}

export function insertNof1Experiment(db: VaultDatabase, input: Omit<Nof1ExperimentRecord, 'experimentId' | 'status'>): Nof1ExperimentRecord {
  const experimentId = `exp_${uuidv7().replaceAll('-', '_')}`;
  db.prepare(`INSERT INTO n_of_1_experiments (${NOF1_COLUMNS}) VALUES (?, ?, ?, ?, ?, ?, 'draft', NULL, ?, ?)`).run(experimentId, input.profileId, input.title, input.designType, JSON.stringify(input.intervention), JSON.stringify(input.primaryEndpoints), input.startedAt ?? null, input.endedAt ?? null);
  return getNof1Experiment(db, experimentId)!;
}

const NOF1_PATCH: Record<string, string> = {
  title: 'title',
  intervention: 'intervention_json',
  primaryEndpoints: 'primary_endpoints_json',
  status: 'status',
  latestBayesianSummary: 'latest_bayesian_summary_json',
  startedAt: 'started_at',
  endedAt: 'ended_at',
};

export function updateNof1Experiment(db: VaultDatabase, experimentId: string, patch: Partial<Nof1ExperimentRecord>): void {
  const sets: string[] = [];
  const values: unknown[] = [];
  for (const [key, column] of Object.entries(NOF1_PATCH)) {
    const value = patch[key as keyof Nof1ExperimentRecord];
    if (value === undefined) continue;
    sets.push(`${column} = ?`);
    values.push(typeof value === 'object' ? JSON.stringify(value) : value);
  }
  if (!sets.length) return;
  values.push(experimentId);
  db.prepare(`UPDATE n_of_1_experiments SET ${sets.join(', ')} WHERE experiment_id = ?`).run(...values);
}

export function getNof1Experiment(db: VaultDatabase, experimentId: string): Nof1ExperimentRecord | undefined {
  const row = db.prepare(`SELECT ${NOF1_COLUMNS} FROM n_of_1_experiments WHERE experiment_id = ?`).get(experimentId) as Row | undefined;
  return row ? toNof1(row) : undefined;
}

export function listNof1Experiments(db: VaultDatabase, profileId: string): Nof1ExperimentRecord[] {
  return (db.prepare(`SELECT ${NOF1_COLUMNS} FROM n_of_1_experiments WHERE profile_id = ? ORDER BY started_at DESC`).all(profileId) as Row[]).map(toNof1);
}

// ---- Literature radar ----

const RADAR_COLUMNS = 'sub_id, profile_id, watch_type, watch_key, last_known_state_hash, last_checked_at, unread_alerts_count';

function toRadar(row: Row): RadarSubscriptionRecord {
  return {
    subId: row.sub_id as string,
    profileId: row.profile_id as string,
    watchType: row.watch_type as RadarSubscriptionRecord['watchType'],
    watchKey: row.watch_key as string,
    ...(row.last_known_state_hash ? { lastKnownStateHash: row.last_known_state_hash as string } : {}),
    ...(row.last_checked_at ? { lastCheckedAt: row.last_checked_at as string } : {}),
    unreadAlertsCount: row.unread_alerts_count as number,
  };
}

export function upsertRadarSubscription(db: VaultDatabase, profileId: string, watchType: RadarSubscriptionRecord['watchType'], watchKey: string): void {
  const existing = db.prepare(`SELECT sub_id FROM literature_radar_subscriptions WHERE profile_id = ? AND watch_type = ? AND watch_key = ?`).get(profileId, watchType, watchKey) as Row | undefined;
  if (existing) return;
  db.prepare(`INSERT INTO literature_radar_subscriptions (${RADAR_COLUMNS}) VALUES (?, ?, ?, ?, NULL, NULL, 0)`).run(`sub_${uuidv7().replaceAll('-', '_')}`, profileId, watchType, watchKey);
}

export function listRadarSubscriptions(db: VaultDatabase, profileId: string): RadarSubscriptionRecord[] {
  return (db.prepare(`SELECT ${RADAR_COLUMNS} FROM literature_radar_subscriptions WHERE profile_id = ? ORDER BY watch_key`).all(profileId) as Row[]).map(toRadar);
}

const RADAR_PATCH: Record<string, string> = { watchKey: 'watch_key', lastKnownStateHash: 'last_known_state_hash', lastCheckedAt: 'last_checked_at', unreadAlertsCount: 'unread_alerts_count' };

export function updateRadarSubscription(db: VaultDatabase, subId: string, patch: Partial<RadarSubscriptionRecord>): void {
  const sets: string[] = [];
  const values: unknown[] = [];
  for (const [key, column] of Object.entries(RADAR_PATCH)) {
    const value = patch[key as keyof RadarSubscriptionRecord];
    if (value === undefined) continue;
    sets.push(`${column} = ?`);
    values.push(value);
  }
  if (!sets.length) return;
  values.push(subId);
  db.prepare(`UPDATE literature_radar_subscriptions SET ${sets.join(', ')} WHERE sub_id = ?`).run(...values);
}

export function deleteRadarSubscription(db: VaultDatabase, subId: string): void {
  db.prepare('DELETE FROM literature_radar_subscriptions WHERE sub_id = ?').run(subId);
}
