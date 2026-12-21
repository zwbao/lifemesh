/**
 * `fhir_resources` (+ `clinical_observations_idx`, `fhir_fts`, `vault_embeddings`).
 *
 * Preserve upstream revisions and unresolved candidates. Only explicit
 * corrections displace a conflicting clinical value from the same authority.
 */
import type { FhirQueryFilter, FhirStoredResource, ProvenanceTier } from '@lifemesh/dsh-health-core/contracts';
import { TIER_RANK } from '@lifemesh/dsh-health-core/contracts';
import { canonicalJsonStringify, measurementTime, newResourceUid, type FhirResource } from '@lifemesh/dsh-health-core/util';
import { effectiveDateOf, observationIndexRows, primaryCodeOf, searchableTextOf, statusOf, type ObservationIndexRow } from '../indexer.ts';
import type { VaultDatabase } from '../database.ts';
import { indexClinicalIdentity, revisionResolver, sourceNamespace, specimenResolver, type Provenance } from '../observation.ts';
import { parseJson, toBool, type Row } from './helpers.ts';

export interface FhirUpsertParams {
  profileId: string;
  resource: FhirResource;
  attestationId: string;
  tier: ProvenanceTier;
  sourceBlobId?: string;
  extractionConfidence?: number;
  userVerified?: boolean;
  effectiveDate?: string;
  /** Sex of the profile, for sex-specific reference ranges. */
  sex?: 'male' | 'female';
}

export interface FhirUpsertResult {
  resourceUid: string;
  versionId: number;
  /** Previous version that was soft-deleted by this upsert. */
  supersededUid?: string;
  /** The stored JSON was identical to the live version; nothing changed. */
  unchanged: boolean;
  indexRows: ObservationIndexRow[];
}

export interface FhirRow extends Row {
  resource_uid: string;
  profile_id: string;
  resource_type: string;
  fhir_id: string;
  version_id: number;
  is_deleted: number;
  fhir_json: string;
  provenance_tier: ProvenanceTier;
  effective_date: string | null;
  source_blob_id: string | null;
  user_verified: number;
  extraction_confidence: number | null;
  attestation_id: string;
  created_at: string;
  updated_at: string;
}

const COLUMNS = 'resource_uid, profile_id, resource_type, fhir_id, version_id, is_deleted, status, effective_date, primary_code_system, primary_code, primary_display, fhir_json, source_blob_id, attestation_id, provenance_tier, extraction_confidence, user_verified, created_at, updated_at';

const TIER_ORDER = `CASE provenance_tier WHEN 'Tier1' THEN 1 WHEN 'Tier2' THEN 2 ELSE 3 END`;

export function toStoredResource(row: FhirRow): FhirStoredResource {
  return {
    resourceUid: row.resource_uid,
    profileId: row.profile_id,
    resourceType: row.resource_type,
    fhirJson: parseJson<Record<string, unknown>>(row.fhir_json)!,
    provenanceTier: row.provenance_tier,
    ...(row.effective_date ? { effectiveDate: row.effective_date } : {}),
    ...(row.source_blob_id ? { sourceBlobId: row.source_blob_id } : {}),
    userVerified: toBool(row.user_verified),
  };
}

export function ftsUpsert(db: VaultDatabase, resourceUid: string, profileId: string, resourceType: string, text: string): void {
  db.prepare('DELETE FROM fhir_fts WHERE resource_uid = ?').run(resourceUid);
  db.prepare('INSERT INTO fhir_fts (resource_uid, profile_id, resource_type, searchable_text) VALUES (?, ?, ?, ?)').run(resourceUid, profileId, resourceType, text);
}

export function embeddingDelete(db: VaultDatabase, resourceUid: string): void {
  db.prepare('DELETE FROM vault_embeddings WHERE chunk_uid = ?').run(resourceUid);
}

type Candidate = FhirRow & Provenance;

function precedence(next: FhirUpsertParams, old: Candidate): 'replace' | 'archive' | 'conflict' | 'same' {
  const current: FhirResource = JSON.parse(old.fhir_json);
  const incoming = next.resource;
  if (canonicalJsonStringify(current) === canonicalJsonStringify(incoming)) {
    const stronger = TIER_RANK[next.tier] < TIER_RANK[old.provenance_tier] ||
      (next.userVerified && !old.user_verified) || (!old.source_blob_id && next.sourceBlobId);
    return stronger ? 'replace' : 'same';
  }
  if (incoming.resourceType !== 'Observation' && incoming.resourceType !== 'Specimen') return 'replace';
  // FHIR version ids are opaque. Use a supplied revision clock, never local
  // ingest time or lexical order of version ids.
  const before = measurementTime(current.meta?.lastUpdated);
  const after = measurementTime(incoming.meta?.lastUpdated);
  if (before && after && before !== after && current.meta?.versionId && incoming.meta?.versionId &&
      current.meta.versionId !== incoming.meta.versionId) return after > before ? 'replace' : 'archive';
  const priority = (r: FhirResource, verified: boolean) => {
    if (r.status === 'entered-in-error' || r.status === 'cancelled' ||
        (r.resourceType === 'Specimen' && r.status !== undefined && r.status !== 'available')) return 4;
    if (verified) return 3;
    if (r.status === 'corrected' || r.status === 'amended') return 2;
    return r.status === 'final' || r.resourceType === 'Specimen' ? 1 : 0;
  };
  const delta = priority(incoming, !!next.userVerified) - priority(current, !!old.user_verified);
  return delta > 0 ? 'replace' : delta < 0 ? 'archive' : 'conflict';
}

function indexObservation(db: VaultDatabase, profileId: string, resourceUid: string, resource: FhirResource, source: Provenance, sex?: FhirUpsertParams['sex']) {
  const specimen = specimenResolver(db)(profileId, resource, source);
  const rows = observationIndexRows(resource, { profileId, resourceUid, sex, specimen });
  for (const row of rows) {
    db.prepare('INSERT INTO clinical_observations_idx (obs_idx_id,resource_uid,profile_id,loinc_code,analyte_name,value_numeric,' +
      'unit_ucum,raw_value_text,ref_range_low,ref_range_high,interpretation_flag,observed_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)')
      .run(row.obsIdxId, resourceUid, profileId, row.loincCode ?? null, row.analyteName, row.unitUnverified ? null : row.valueNumeric ?? null,
        row.unitUcum ?? null, row.rawValueText ?? null, row.refRangeLow ?? null, row.refRangeHigh ?? null, row.interpretationFlag ?? null, row.observedAt);
  }
  return rows;
}

const SOURCES = 'SELECT r.*, a.issuer_name, a.issuer_did_or_url FROM fhir_resources r JOIN provenance_attestations a ' +
  'ON a.attestation_id=r.attestation_id AND a.profile_id=r.profile_id ';

function refreshDependents(db: VaultDatabase, profile: string, specimenId: string, sex?: FhirUpsertParams['sex']) {
  const observations = db.prepare(SOURCES + "WHERE r.profile_id=? AND r.resource_type='Observation' AND r.is_deleted=0 " +
    "AND json_extract(r.fhir_json,'$.specimen.reference')=?").all(profile, 'Specimen/' + specimenId) as Candidate[];
  refreshObservations(db, observations, sex);
}

function refreshObservations(db: VaultDatabase, observations: Candidate[], sex?: FhirUpsertParams['sex']) {
  const unique = revisionResolver(db);
  for (const row of observations) {
    const profile = row.profile_id;
    db.prepare('DELETE FROM clinical_observations_idx WHERE resource_uid=?').run(row.resource_uid);
    const obs = JSON.parse(row.fhir_json);
    if (unique(profile, obs, row)) indexObservation(db, profile, row.resource_uid, obs, row, sex);
  }
}

export function upsertFhirResource(db: VaultDatabase, params: FhirUpsertParams): FhirUpsertResult {
  const { resource, profileId } = params;
  const code = primaryCodeOf(resource);
  const clinical = resource.resourceType === 'Observation' || resource.resourceType === 'Specimen';
  const effectiveDate = clinical ? effectiveDateOf(resource) : params.effectiveDate ?? effectiveDateOf(resource);
  return db.transaction((): FhirUpsertResult => {
    const source = db.prepare('SELECT attestation_id,issuer_name,issuer_did_or_url,provenance_tier,verification_method FROM provenance_attestations WHERE attestation_id=? AND profile_id=?')
      .get(params.attestationId, profileId) as (Provenance & { provenance_tier: ProvenanceTier; verification_method: string }) | undefined;
    if (!source || (params.sourceBlobId && !db.prepare('SELECT 1 FROM raw_blob_manifests WHERE blob_id=? AND profile_id=?').get(params.sourceBlobId, profileId))) {
      throw new Error('Mismatched FHIR source profile');
    }
    // The caller may downgrade an uncertain result but cannot promote it
    // beyond its own proof, including legacy over-ranked manual attestations.
    if (TIER_RANK[params.tier] < TIER_RANK[source.provenance_tier] ||
        (source.verification_method === 'self_reported_manual' && params.tier !== 'Tier3') ||
        (source.verification_method === 'original_scan_corroborated' && params.tier === 'Tier1')) {
      throw new Error('Mismatched FHIR provenance tier');
    }
    if (clinical) indexClinicalIdentity(db);
    const origin = sourceNamespace(resource, source);
    const live = (db.prepare(SOURCES + 'WHERE r.profile_id=? AND r.resource_type=? AND r.fhir_id=? AND r.is_deleted=0 ORDER BY r.version_id DESC')
      .all(profileId, resource.resourceType, resource.id!) as Candidate[]).filter(r => !clinical || sourceNamespace(JSON.parse(r.fhir_json), r) === origin);
    const decisions = live.map(row => ({ row, action: precedence(params, row) }));
    const same = decisions.find(d => d.action === 'same')?.row;
    if (same) return { resourceUid: same.resource_uid, versionId: same.version_id, unchanged: true, indexRows: [] };
    const archive = decisions.some(d => d.action === 'archive');
    if (archive) {
      // A late, stale replay is evidence once, not another current revision.
      const prior = db.prepare('SELECT resource_uid,version_id FROM fhir_resources WHERE profile_id=? AND resource_type=? AND fhir_id=? ' +
        'AND is_deleted=1 AND attestation_id=? AND source_blob_id IS ? AND provenance_tier=? AND fhir_json=? LIMIT 1')
        .get(profileId, resource.resourceType, resource.id!, params.attestationId, params.sourceBlobId ?? null, params.tier,
          JSON.stringify(resource)) as Pick<FhirRow, 'resource_uid' | 'version_id'> | undefined;
      if (prior) return { resourceUid: prior.resource_uid, versionId: prior.version_id, unchanged: true, indexRows: [] };
    }
    const conflict = decisions.some(d => d.action === 'conflict');
    const now = new Date().toISOString();
    let supersededUid: string | undefined;
    if (!archive) for (const { row, action } of decisions) {
      if (action === 'replace') supersededUid ??= row.resource_uid;
      // Updating a live competitor also invalidates its catalog projection.
      db.prepare('UPDATE fhir_resources SET is_deleted=?, updated_at=? WHERE resource_uid=?')
        .run(action === 'replace' ? 1 : 0, now, row.resource_uid);
      db.prepare('DELETE FROM clinical_observations_idx WHERE resource_uid=?').run(row.resource_uid);
    }
    const versionId = (db.prepare('SELECT COALESCE(MAX(version_id),0)+1 AS next FROM fhir_resources WHERE profile_id=? AND resource_type=? AND fhir_id=?')
      .get(profileId, resource.resourceType, resource.id!) as {next: number}).next;
    const resourceUid = newResourceUid();
    db.prepare('INSERT INTO fhir_resources (' + COLUMNS + ') VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)')
      .run(resourceUid, profileId, resource.resourceType, resource.id!, versionId, archive ? 1 : 0, statusOf(resource) ?? null,
        effectiveDate ?? null, code?.system ?? null, code?.code ?? null, code?.display ?? null, JSON.stringify(resource),
        params.sourceBlobId ?? null, params.attestationId, params.tier, params.extractionConfidence ?? null, params.userVerified ? 1 : 0, now, now);
    let indexRows: ObservationIndexRow[] = [];
    if (!archive) {
      if (resource.resourceType === 'Observation' && !conflict) indexRows = indexObservation(db, profileId, resourceUid, resource, source, params.sex);
      if (resource.resourceType === 'Specimen') refreshDependents(db, profileId, resource.id!, params.sex);
      ftsUpsert(db, resourceUid, profileId, resource.resourceType, searchableTextOf(resource));
    }
    return { resourceUid, versionId, supersededUid, unchanged: false, indexRows };
  }).immediate();
}

export function getFhirRow(db: VaultDatabase, resourceUid: string): FhirRow | undefined {
  return db.prepare(`SELECT ${COLUMNS} FROM fhir_resources WHERE resource_uid = ?`).get(resourceUid) as FhirRow | undefined;
}

export function getFhirResource(db: VaultDatabase, resourceUid: string): FhirStoredResource | undefined {
  const row = getFhirRow(db, resourceUid);
  return row && !toBool(row.is_deleted) ? toStoredResource(row) : undefined;
}

/** Every live resource of the profile (optionally of some types), newest version only — the CQL data source. */
export function listFhirJson(db: VaultDatabase, profileId: string, resourceTypes?: readonly string[]): Array<{ resourceUid: string; resource: FhirResource; tier: ProvenanceTier }> {
  const rows = (
    resourceTypes?.length
      ? db.prepare(`SELECT resource_uid, fhir_json, provenance_tier FROM fhir_resources WHERE profile_id = ? AND is_deleted = 0 AND resource_type IN (${resourceTypes.map(() => '?').join(',')}) ORDER BY effective_date ASC`).all(profileId, ...resourceTypes)
      : db.prepare(`SELECT resource_uid, fhir_json, provenance_tier FROM fhir_resources WHERE profile_id = ? AND is_deleted = 0 ORDER BY effective_date ASC`).all(profileId)
  ) as Row[];
  return rows.map((row) => ({ resourceUid: row.resource_uid as string, resource: parseJson<FhirResource>(row.fhir_json as string)!, tier: row.provenance_tier as ProvenanceTier }));
}

export function queryFhirResources(db: VaultDatabase, filter: FhirQueryFilter): FhirStoredResource[] {
  const where: string[] = ['is_deleted = 0'];
  const values: unknown[] = [];
  if (!filter.profileId?.trim()) throw new RangeError('Missing profile');
  where.push('profile_id = ?');
  values.push(filter.profileId);
  if (filter.resourceTypes?.length) {
    where.push(`resource_type IN (${filter.resourceTypes.map(() => '?').join(',')})`);
    values.push(...filter.resourceTypes);
  }
  if (filter.codes?.length) {
    if (filter.codeSystem) where.push('primary_code_system = ?');
    where.push(`primary_code IN (${filter.codes.map(() => '?').join(',')})`);
    if (filter.codeSystem) values.push(filter.codeSystem);
    values.push(...filter.codes);
  }
  const from = measurementTime(filter.effectiveFrom, true);
  const to = measurementTime(filter.effectiveTo, true);
  if ((filter.effectiveFrom !== undefined && !from) || (filter.effectiveTo !== undefined && !to) ||
      (from && to && (from.length !== to.length || from > to))) throw new RangeError('Invalid FHIR range');
  if ((from ?? to)?.length === 24) where.push('length(effective_date)=24');
  if (from) {
    where.push('effective_date >= ?');
    values.push(from);
  }
  if (to) {
    where.push(to.length === 10 ? 'substr(effective_date,1,10) <= ?' : 'effective_date <= ?');
    values.push(to);
  }
  if (filter.minProvenanceTier) {
    where.push(`${TIER_ORDER} <= ?`);
    values.push(TIER_RANK[filter.minProvenanceTier]);
  }
  const limit = Math.min(Math.max(filter.limit ?? 500, 1), 5000);
  const rows = db.prepare(`SELECT ${COLUMNS} FROM fhir_resources WHERE ${where.join(' AND ')} ORDER BY effective_date DESC LIMIT ?`).all(...values, limit) as FhirRow[];
  return rows.map(toStoredResource);
}

export function listFhirResourceUids(db: VaultDatabase, profileId: string, resourceTypes?: string[]): string[] {
  const rows = (
    resourceTypes?.length
      ? db.prepare(`SELECT resource_uid FROM fhir_resources WHERE profile_id = ? AND is_deleted = 0 AND resource_type IN (${resourceTypes.map(() => '?').join(',')}) ORDER BY effective_date DESC`).all(profileId, ...resourceTypes)
      : db.prepare('SELECT resource_uid FROM fhir_resources WHERE profile_id = ? AND is_deleted = 0 ORDER BY effective_date DESC').all(profileId)
  ) as Row[];
  return rows.map((row) => row.resource_uid as string);
}

export function countFhirResources(db: VaultDatabase, profileId: string, resourceTypes?: string[]): number {
  const row = (
    resourceTypes?.length
      ? db.prepare(`SELECT count(*) AS n FROM fhir_resources WHERE profile_id = ? AND is_deleted = 0 AND resource_type IN (${resourceTypes.map(() => '?').join(',')})`).get(profileId, ...resourceTypes)
      : db.prepare('SELECT count(*) AS n FROM fhir_resources WHERE profile_id = ? AND is_deleted = 0').get(profileId)
  ) as Row;
  return Number(row.n);
}

/** Soft-delete the live version and drop its index rows; returns false when nothing live matched. */
export function deleteFhirResource(db: VaultDatabase, resourceUid: string): boolean {
  const purge = () => {
    const row = getFhirRow(db, resourceUid);
    if (!row || toBool(row.is_deleted)) return false;
    db.prepare('UPDATE fhir_resources SET is_deleted = 1, updated_at = ? WHERE resource_uid = ?').run(new Date().toISOString(), resourceUid);
    db.prepare('DELETE FROM clinical_observations_idx WHERE resource_uid = ?').run(resourceUid);
    db.prepare('DELETE FROM fhir_fts WHERE resource_uid = ?').run(resourceUid);
    embeddingDelete(db, resourceUid);
    if (row.resource_type === 'Observation' || row.resource_type === 'Specimen') {
      const sex = (db.prepare('SELECT biological_sex FROM profiles WHERE profile_id=?').get(row.profile_id) as Row)?.biological_sex;
      const applicable = sex === 'male' || sex === 'female' ? sex : undefined;
      if (row.resource_type === 'Specimen') refreshDependents(db, row.profile_id, row.fhir_id, applicable);
      else {
        // Removing one unresolved candidate can make its peer usable again.
        const peers = db.prepare(SOURCES + "WHERE r.profile_id=? AND r.resource_type='Observation' AND r.fhir_id=? AND r.is_deleted=0")
          .all(row.profile_id, row.fhir_id) as Candidate[];
        for (const peer of peers) db.prepare('UPDATE fhir_resources SET updated_at=updated_at WHERE resource_uid=?').run(peer.resource_uid);
        refreshObservations(db, peers, applicable);
      }
    }
    return true;
  };
  return db.transaction(purge)();
}

/** Rebuild FTS rows for every live resource (after a tokenizer or indexer change). */
export function rebuildFts(db: VaultDatabase): number {
  const rebuild = () => {
    db.prepare('DELETE FROM fhir_fts').run();
    const rows = db.prepare(`SELECT resource_uid, profile_id, resource_type, fhir_json FROM fhir_resources WHERE is_deleted = 0`).all() as Row[];
    for (const row of rows) {
      const resource = parseJson<FhirResource>(row.fhir_json as string)!;
      ftsUpsert(db, row.resource_uid as string, row.profile_id as string, row.resource_type as string, searchableTextOf(resource));
    }
    return rows.length;
  };
  return db.transaction(rebuild)();
}
