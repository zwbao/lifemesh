import { CatalogError, type Catalog } from '@lifemesh/dsh-health-core/catalog';
import type { VaultDatabase } from '../database.ts';
import { Readers, type Projection } from './readers.ts';
import { indexClinicalIdentity, revisionResolver, specimenResolver, type Provenance } from '../observation.ts';
import { isRecord } from '@lifemesh/dsh-health-core/util';

export interface Input { ordinal: number; kind: 'table' | 'feature' | 'fhir'; source_id: string; profile_id: string }
type Row = Record<string, unknown>;

/** A shared, read-only loader for indexing and local compatibility previews. */
export class InputReader {
  private readonly table;
  private readonly observation;
  private readonly specimen;
  private readonly unique;
  private readonly feature;

  constructor(db: VaultDatabase) {
    this.table = db.prepare('SELECT original FROM lm_measurement_tables WHERE source_id=? AND profile_id=?');
    this.observation = db.prepare('SELECT r.fhir_json,r.provenance_tier,r.attestation_id,a.issuer_name,a.issuer_did_or_url ' +
      'FROM fhir_resources r JOIN provenance_attestations a ON a.attestation_id=r.attestation_id AND a.profile_id=r.profile_id ' +
      'WHERE r.resource_uid=? AND r.profile_id=? AND r.is_deleted=0');
    this.unique = revisionResolver(db);
    this.specimen = specimenResolver(db);
    this.feature = db.prepare(`SELECT q.*, d.collection_date, d.sample_type, d.sequencing_platform, d.provenance_tier
      FROM omics_quantitative_features q JOIN omics_datasets d ON d.dataset_id=q.dataset_id AND d.profile_id=q.profile_id
      WHERE q.feature_uid=? AND q.profile_id=?`);
  }

  read(input: Input, readers: Readers, observe?: (resource: Row) => void): Projection {
    const { source_id: id, profile_id: profile } = input;
    if (input.kind === 'table') {
      const row = this.table.get(id, profile) as {original: Buffer} | undefined;
      if (!row) throw new CatalogError('storage');
      return readers.table(row.original);
    }
    if (input.kind === 'feature') {
      const row = this.feature.get(id, profile) as Row | undefined;
      if (!row) return { points: [], issues: { source_status: 1 } };
      return readers.feature(row);
    }
    const row = this.observation.get(id, profile) as (Provenance & {fhir_json: string; provenance_tier: string}) | undefined;
    if (!row) throw new CatalogError('storage');
    const resource = JSON.parse(row.fhir_json);
    if (!this.unique(profile, resource, row)) return { points: [], issues: { ambiguous: 1 } };
    const specimen = this.specimen(profile, resource, row);
    if (resource.specimen?.reference !== undefined && !specimen) return { points: [], issues: { specimen: 1 } };
    observe?.(resource);
    return readers.observation(resource, row.provenance_tier, isRecord(specimen?.type) ? specimen.type : undefined);
  }
}

// Local derived format, independent of the signed catalog release protocol.
// A legacy writer can advance the source cursor without updating this marker.
const FORMAT = 2;
export function projectionCurrent(db: VaultDatabase, version: number, complete = true): boolean {
  if (!version) return true;
  if (!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='lm_projection_format'").get()) return false;
  const marker = db.prepare("SELECT f.format, f.cursor AS written, r.cursor FROM lm_projection_format f " +
    "JOIN lm_catalog_releases r ON f.version=r.version WHERE f.version=?").get(version) as
    {format: number; written: number; cursor: number} | undefined;
  if (marker && marker.format > FORMAT) throw new CatalogError('upgrade_required');
  return !!marker && marker.format === FORMAT && marker.written === marker.cursor &&
    (!complete || !db.prepare('SELECT 1 FROM lm_measurement_inputs WHERE ordinal>? LIMIT 1').get(marker.cursor));
}

/** All writes in a batch, including the cursor advance, share the caller's transaction. */
export class ProjectionWriter {
  private readonly db: VaultDatabase;
  private readonly readers: Readers;
  private readonly version: number;
  private readonly inputs: InputReader;
  private readonly putPoint;
  private readonly putProjection;
  private readonly advance;
  private readonly cursor;
  private readonly next;

  constructor(db: VaultDatabase, catalog: Catalog) {
    this.db = db;
    this.readers = new Readers(catalog);
    this.version = catalog.version;
    this.inputs = new InputReader(db);
    this.putProjection = db.prepare(`INSERT INTO lm_measurement_projections
      (version,ordinal,point_count,issues_json,issue_count) VALUES(?,?,?,?,?)`);
    this.putPoint = db.prepare(`INSERT INTO lm_measurement_points
      (version,ordinal,profile_id,definition_id,row_number,observed_at,recorded_as,raw,raw_unit,numeric_value,category,quality,tier,matched_by)
      VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?)`);
    this.advance = db.prepare('UPDATE lm_catalog_releases SET cursor=? WHERE version=?');
    this.cursor = db.prepare('SELECT cursor FROM lm_catalog_releases WHERE version=?');
    this.next = db.prepare('SELECT * FROM lm_measurement_inputs WHERE ordinal>? ORDER BY ordinal LIMIT ?');
  }

  /** Return true when there are no unprocessed sources, while holding the writer lock. */
  batch(limit = 128): { done: boolean; tables: string[]; rebuilt?: boolean } {
    const { db, version } = this;
    if (!Number.isSafeInteger(limit) || limit < 1) throw new RangeError('Invalid projection batch size');
    const connection: { inTransaction?: boolean; isTransaction?: boolean } = db;
    if (!(connection.inTransaction ?? connection.isTransaction)) throw new CatalogError('storage');
    let rebuild = false;
    if (!projectionCurrent(db, version, false)) {
      indexClinicalIdentity(db);
      db.exec('CREATE TABLE IF NOT EXISTS lm_projection_format (' +
        'version INTEGER PRIMARY KEY REFERENCES lm_catalog_releases ON DELETE CASCADE, format INTEGER NOT NULL, cursor INTEGER NOT NULL)');
      const prior = this.cursor.get(version) as {cursor: number} | undefined;
      if (!prior) throw new CatalogError('interrupted');
      // Rebuild only derived rows. Deletion, replay, validation and activation
      // share one transaction, so failure restores the complete prior state.
      rebuild = prior.cursor > 0;
      if (rebuild) {
        db.prepare('DELETE FROM lm_measurement_projections WHERE version=?').run(version);
        this.advance.run(0, version);
      }
    }
    let result = this.write(limit);
    if (rebuild) {
      while (!result.done) result = this.write(limit);
      const invalid = db.prepare('SELECT 1 FROM lm_measurement_inputs i LEFT JOIN lm_measurement_projections p ' +
        'ON i.ordinal=p.ordinal AND p.version=? WHERE p.ordinal IS NULL OR p.point_count<>(SELECT COUNT(*) ' +
        'FROM lm_measurement_points m WHERE m.version=p.version AND m.ordinal=i.ordinal AND m.profile_id=i.profile_id) LIMIT 1');
      if (invalid.get(version)) throw new CatalogError('storage');
    }
    db.prepare('INSERT OR REPLACE INTO lm_projection_format(version,format,cursor) ' +
      'SELECT version,?,cursor FROM lm_catalog_releases WHERE version=?').run(FORMAT, version);
    return { ...result, rebuilt: rebuild };
  }

  private write(limit: number): { done: boolean; tables: string[] } {
    const state = this.cursor.get(this.version) as {cursor: number} | undefined;
    if (!state) throw new CatalogError('interrupted');
    const inputs = this.next.all(state.cursor, limit) as Input[];
    const tables: string[] = [];
    let last = state.cursor;
    for (const input of inputs) {
      const { points, issues } = this.inputs.read(input, this.readers);
      const count = Object.values(issues).reduce((n, k) => n + k, 0);
      this.putProjection.run(this.version, input.ordinal, points.length, JSON.stringify(issues), count);
      for (const p of points) {
        this.putPoint.run(this.version, input.ordinal, input.profile_id, p.definitionId, p.row, p.observedAt,
          p.recordedAs, p.raw, p.rawUnit ?? null, typeof p.value === 'number' ? p.value : null,
          typeof p.value === 'string' ? p.value : null, p.quality ?? null, p.tier, p.matchedBy);
      }
      last = input.ordinal;
      if (input.kind === 'table') {
        tables.push(input.source_id);
        // Bound a transaction to one potentially large table.
        break;
      }
    }
    if (last !== state.cursor) this.advance.run(last, this.version);
    return { done: inputs.length < limit && (inputs.at(-1)?.ordinal ?? last) === last, tables };
  }
}

/** Only change user-visible jobs for a committed release, never while staging it. */
export function updateTableJobs(db: VaultDatabase, version: number, sourceIds?: string[]): void {
  if (sourceIds && !sourceIds.length) return;
  const rows = db.prepare(`SELECT t.job_id, p.point_count, p.issue_count, p.issues_json
    FROM lm_measurement_tables t JOIN lm_measurement_inputs i ON i.source_id=t.source_id AND i.kind='table'
    JOIN lm_measurement_projections p ON p.ordinal=i.ordinal AND p.version=?
    ${sourceIds ? 'WHERE t.source_id IN (' + sourceIds.map(() => '?').join(',') + ')' : ''}`)
    .all(version, ...(sourceIds ?? [])) as {job_id: string; point_count: number; issue_count: number; issues_json: string}[];
  const update = db.prepare(`UPDATE ingestion_jobs SET status=?, progress_pct=?, pending_review_json=?,
    error_message=?,completed_at=? WHERE job_id=?`);
  for (const row of rows) {
    const issues = JSON.parse(row.issues_json);
    const status = issues.waiting && !row.point_count ? 'queued' : row.issue_count ? 'failed' : 'committed';
    const label = status === 'queued' ? '原件已保存，等待检测定义' :
      status === 'failed' ? '部分字段无法自动识别，请查看检测目录中的核对提示' : null;
    update.run(status, status === 'queued' ? 0 : 100,
      JSON.stringify({ catalogVersion: version, points: row.point_count, issues }), label, status === 'queued' ? null : new Date().toISOString(), row.job_id);
  }
}
