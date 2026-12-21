/** `synced_demands` and `local_match_results` (docs/03, docs/05). */
import type { MatchResultRecord, SyncedDemandRecord } from '@lifemesh/dsh-health-core/contracts';
import { newMatchUid } from '@lifemesh/dsh-health-core/util';
import type { VaultDatabase } from '../database.ts';
import { now, parseJson, toBool, toJson, type Row } from './helpers.ts';

const DEMAND_COLUMNS = 'demand_id, manifest_json, merkle_leaf_index, merkle_verified, scenario_type, expires_at, synced_at';

function toDemand(row: Row): SyncedDemandRecord {
  return {
    demandId: row.demand_id as string,
    manifest: parseJson<Record<string, unknown>>(row.manifest_json as string)!,
    merkleLeafIndex: row.merkle_leaf_index as number,
    merkleVerified: toBool(row.merkle_verified),
    scenarioType: row.scenario_type as string,
    expiresAt: row.expires_at as string,
    syncedAt: row.synced_at as string,
  };
}

export function upsertSyncedDemand(db: VaultDatabase, input: Omit<SyncedDemandRecord, 'syncedAt'>): void {
  db.prepare(
    `INSERT INTO synced_demands (${DEMAND_COLUMNS}) VALUES (?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(demand_id) DO UPDATE SET manifest_json = excluded.manifest_json, merkle_leaf_index = excluded.merkle_leaf_index, merkle_verified = excluded.merkle_verified, scenario_type = excluded.scenario_type, expires_at = excluded.expires_at, synced_at = excluded.synced_at`,
  ).run(input.demandId, JSON.stringify(input.manifest), input.merkleLeafIndex, input.merkleVerified ? 1 : 0, input.scenarioType, input.expiresAt, now());
}

export function getSyncedDemand(db: VaultDatabase, demandId: string): SyncedDemandRecord | undefined {
  const row = db.prepare(`SELECT ${DEMAND_COLUMNS} FROM synced_demands WHERE demand_id = ?`).get(demandId) as Row | undefined;
  return row ? toDemand(row) : undefined;
}

export function listSyncedDemands(db: VaultDatabase, includeExpired = false): SyncedDemandRecord[] {
  const rows = (
    includeExpired
      ? db.prepare(`SELECT ${DEMAND_COLUMNS} FROM synced_demands ORDER BY merkle_leaf_index`).all()
      : db.prepare(`SELECT ${DEMAND_COLUMNS} FROM synced_demands WHERE expires_at > ? ORDER BY merkle_leaf_index`).all(now())
  ) as Row[];
  return rows.map(toDemand);
}

export function deleteSyncedDemand(db: VaultDatabase, demandId: string): void {
  db.prepare('DELETE FROM synced_demands WHERE demand_id = ?').run(demandId);
}

const MATCH_COLUMNS = 'match_uid, profile_id, demand_id, policy_verdict, stage1_passed, stage2_executed, match_status, match_score, criteria_evidence_json, dap_reported, user_dismissed, evaluated_at';

const MATCH_WITH_VERSION = MATCH_COLUMNS + ', (SELECT fingerprint FROM lm_match_versions WHERE match_uid=local_match_results.match_uid) AS input_fingerprint';

function toMatch(row: Row): MatchResultRecord {
  return {
    ...(row.input_fingerprint ? { inputFingerprint: row.input_fingerprint as string } : {}),
    matchUid: row.match_uid as string,
    profileId: row.profile_id as string,
    demandId: row.demand_id as string,
    policyVerdict: row.policy_verdict as MatchResultRecord['policyVerdict'],
    stage1Passed: toBool(row.stage1_passed),
    stage2Executed: toBool(row.stage2_executed),
    matchStatus: row.match_status as MatchResultRecord['matchStatus'],
    matchScore: row.match_score as number,
    ...(row.criteria_evidence_json ? { criteriaEvidence: parseJson<MatchResultRecord['criteriaEvidence']>(row.criteria_evidence_json as string) } : {}),
    dapReported: toBool(row.dap_reported),
    userDismissed: toBool(row.user_dismissed),
    evaluatedAt: row.evaluated_at as string,
  };
}

/** One result per (profile, demand): re-evaluation replaces the previous verdict. */
export function upsertMatchResult(db: VaultDatabase, input: Omit<MatchResultRecord, 'matchUid' | 'evaluatedAt'>): MatchResultRecord {
  return db.transaction(() => {
    const matchUid = newMatchUid();
    db.prepare(
      `INSERT INTO local_match_results (${MATCH_COLUMNS}) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(profile_id, demand_id) DO UPDATE SET policy_verdict = excluded.policy_verdict, stage1_passed = excluded.stage1_passed, stage2_executed = excluded.stage2_executed, match_status = excluded.match_status, match_score = excluded.match_score, criteria_evidence_json = excluded.criteria_evidence_json, dap_reported = MAX(dap_reported,excluded.dap_reported), user_dismissed = MAX(user_dismissed,excluded.user_dismissed), evaluated_at = excluded.evaluated_at`,
    ).run(
      matchUid,
      input.profileId,
      input.demandId,
      input.policyVerdict,
      input.stage1Passed ? 1 : 0,
      input.stage2Executed ? 1 : 0,
      input.matchStatus,
      input.matchScore,
      toJson(input.criteriaEvidence) ?? null,
      input.dapReported ? 1 : 0,
      input.userDismissed ? 1 : 0,
      now(),
    );
    const stored = getMatchResult(db, input.profileId, input.demandId)!;
    if (input.inputFingerprint) {
      db.prepare('INSERT INTO lm_match_versions(match_uid,fingerprint) VALUES(?,?) ON CONFLICT(match_uid) DO UPDATE SET fingerprint=excluded.fingerprint')
        .run(stored.matchUid, input.inputFingerprint);
      stored.inputFingerprint = input.inputFingerprint;
    } else if (stored.inputFingerprint) {
      db.prepare('DELETE FROM lm_match_versions WHERE match_uid=?').run(stored.matchUid);
      delete stored.inputFingerprint;
    }
    return stored;
  }).immediate();
}

export function getMatchResult(db: VaultDatabase, profileId: string, demandId: string): MatchResultRecord | undefined {
  const row = db.prepare(`SELECT ${MATCH_WITH_VERSION} FROM local_match_results WHERE profile_id = ? AND demand_id = ?`).get(profileId, demandId) as Row | undefined;
  return row ? toMatch(row) : undefined;
}

/** Results of a demand that was revoked or expired; returns how many rows went. */
export function deleteMatchResultsForDemand(db: VaultDatabase, demandId: string): number {
  return db.prepare('DELETE FROM local_match_results WHERE demand_id = ?').run(demandId).changes;
}

export function listMatchResults(db: VaultDatabase, profileId?: string): MatchResultRecord[] {
  const rows = (
    profileId
      ? db.prepare(`SELECT ${MATCH_WITH_VERSION} FROM local_match_results WHERE profile_id = ? ORDER BY match_score DESC, evaluated_at DESC`).all(profileId)
      : db.prepare(`SELECT ${MATCH_WITH_VERSION} FROM local_match_results ORDER BY match_score DESC, evaluated_at DESC`).all()
  ) as Row[];
  return rows.map(toMatch);
}
