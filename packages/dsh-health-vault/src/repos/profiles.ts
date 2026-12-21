/** `profiles` — one row per family member, the isolation boundary for everything else. */
import type { ProfileRecord, ProfileSummary } from '@lifemesh/dsh-health-core/contracts';
import { newProfileId } from '@lifemesh/dsh-health-core/util';
import type { VaultDatabase } from '../database.ts';
import { now, toInt, type Row } from './helpers.ts';

export type ProfileInsert = Omit<ProfileSummary, 'profileId'> & Partial<Pick<ProfileRecord, 'birthMonth' | 'birthDay' | 'ancestrySelfReport' | 'ancestryInferredJson'>>;

export type ProfilePatch = Partial<Omit<ProfileRecord, 'profileId' | 'createdAt' | 'updatedAt'>>;

const COLUMNS = `profile_id, display_name, relationship, biological_sex, birth_year, birth_month, birth_day, ancestry_self_report, ancestry_inferred_json, default_reference_genome, allow_demand_matching, allow_anonymous_count, created_at, updated_at`;

export function toProfile(row: Row): ProfileRecord {
  return {
    profileId: row.profile_id as string,
    displayName: row.display_name as string,
    relationship: row.relationship as ProfileSummary['relationship'],
    biologicalSex: (row.biological_sex as ProfileSummary['biologicalSex'] | null) ?? 'unknown',
    ...(row.birth_year === null ? {} : { birthYear: row.birth_year as number }),
    defaultReferenceGenome: row.default_reference_genome as ProfileSummary['defaultReferenceGenome'],
    allowDemandMatching: row.allow_demand_matching === 1,
    allowAnonymousCount: row.allow_demand_matching === 1 && row.allow_anonymous_count === 1,
    ...(row.birth_month === null ? {} : { birthMonth: row.birth_month as number }),
    ...(row.birth_day === null ? {} : { birthDay: row.birth_day as number }),
    ...(row.ancestry_self_report === null ? {} : { ancestrySelfReport: row.ancestry_self_report as string }),
    ...(row.ancestry_inferred_json === null ? {} : { ancestryInferredJson: row.ancestry_inferred_json as string }),
    createdAt: row.created_at as string,
    updatedAt: row.updated_at as string,
  };
}

export function insertProfile(db: VaultDatabase, input: ProfileInsert, profileId = newProfileId()): ProfileRecord {
  const ts = now();
  const matching = Object.hasOwn(input, 'allowDemandMatching') && input.allowDemandMatching === true;
  db.prepare(
    `INSERT INTO profiles (${COLUMNS}) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    profileId,
    input.displayName,
    input.relationship,
    input.biologicalSex ?? 'unknown',
    input.birthYear ?? null,
    input.birthMonth ?? null,
    input.birthDay ?? null,
    input.ancestrySelfReport ?? null,
    input.ancestryInferredJson ?? null,
    input.defaultReferenceGenome ?? 'GRCh38',
    matching ? 1 : 0,
    matching && Object.hasOwn(input, 'allowAnonymousCount') && input.allowAnonymousCount === true ? 1 : 0,
    ts,
    ts,
  );
  return getProfile(db, profileId)!;
}

export function getProfile(db: VaultDatabase, profileId: string): ProfileRecord | undefined {
  const row = db.prepare(`SELECT ${COLUMNS} FROM profiles WHERE profile_id = ?`).get(profileId) as Row | undefined;
  return row ? toProfile(row) : undefined;
}

export function listProfiles(db: VaultDatabase): ProfileRecord[] {
  return (db.prepare(`SELECT ${COLUMNS} FROM profiles ORDER BY created_at ASC`).all() as Row[]).map(toProfile);
}

const PATCHABLE: ReadonlyArray<keyof ProfilePatch> = ['displayName', 'relationship', 'biologicalSex', 'birthYear', 'birthMonth', 'birthDay', 'ancestrySelfReport', 'ancestryInferredJson', 'defaultReferenceGenome', 'allowDemandMatching', 'allowAnonymousCount'];
const PATCH_COLUMNS: Record<string, string> = {
  displayName: 'display_name',
  relationship: 'relationship',
  biologicalSex: 'biological_sex',
  birthYear: 'birth_year',
  birthMonth: 'birth_month',
  birthDay: 'birth_day',
  ancestrySelfReport: 'ancestry_self_report',
  ancestryInferredJson: 'ancestry_inferred_json',
  defaultReferenceGenome: 'default_reference_genome',
  allowDemandMatching: 'allow_demand_matching',
  allowAnonymousCount: 'allow_anonymous_count',
};

export function updateProfile(db: VaultDatabase, profileId: string, patch: ProfilePatch): ProfileRecord {
  patch = { ...patch };
  if (patch.allowDemandMatching === false || (patch.allowDemandMatching === true && patch.allowAnonymousCount === undefined && !getProfile(db, profileId)?.allowDemandMatching)) {
    patch.allowAnonymousCount = false;
  }
  if (patch.allowAnonymousCount === true && !(patch.allowDemandMatching ?? getProfile(db, profileId)?.allowDemandMatching)) {
    throw new Error('请先允许本机研究匹配');
  }
  const sets: string[] = [];
  const values: unknown[] = [];
  for (const key of PATCHABLE) {
    if (!Object.hasOwn(patch, key) || patch[key] === undefined) continue;
    const value = patch[key];
    if ((key === 'allowDemandMatching' || key === 'allowAnonymousCount') && typeof value !== 'boolean') {
      throw new Error('研究偏好必须是布尔值');
    }
    sets.push(`${PATCH_COLUMNS[key]} = ?`);
    values.push(typeof value === 'boolean' ? toInt(value) : value);
  }
  if (sets.length) {
    values.push(now(), profileId);
    db.prepare(`UPDATE profiles SET ${sets.join(', ')}, updated_at = ? WHERE profile_id = ?`).run(...values);
  }
  const updated = getProfile(db, profileId);
  if (!updated) throw new Error(`profile ${profileId} does not exist`);
  return updated;
}

export function deleteProfile(db: VaultDatabase, profileId: string): void {
  db.prepare('DELETE FROM profiles WHERE profile_id = ?').run(profileId);
}
