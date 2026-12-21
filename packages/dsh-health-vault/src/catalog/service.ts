import { createHash, randomUUID } from 'node:crypto';
import { setImmediate as yieldToHost } from 'node:timers/promises';
import { CatalogError, READER_VERSION, checkSuccessor, checkValidity, parseCatalog, verifyCatalog, type Catalog } from '@lifemesh/dsh-health-core/catalog';
import type { CatalogStatus, MeasurementQuery, MeasurementService, MeasurementSummary } from '@lifemesh/dsh-health-core/contracts';
import type { VaultDatabase } from '../database.ts';
import { appendAuditEvent } from '../repos/audit.ts';
import { createIngestionJob, getIngestionJob, updateIngestionJob } from '../repos/jobs.ts';
import { Adaptation } from './adaptation.ts';
import { discoveryOrigin, Feedback } from './discovery.ts';
import { MAX_TABLE_BYTES, previewTableBytes } from './readers.ts';
import { ProjectionWriter, projectionCurrent, updateTableJobs } from './projections.ts';
import { managementQuery, queryMeasurements } from './query.ts';
import { download, saveHistory, trustedFeed, validateTransition, type CatalogOptions } from './updates.ts';

interface Control {
  active: number;
  paused: number;
  checked_at: string | null;
  problem: CatalogStatus['problem'] | null;
}
interface Release {
  version: number; signed: string; digest: string; cursor: number; installed_at: string | null;
}
const hash = (v: string | Uint8Array) => createHash('sha256').update(v).digest('hex');
const control = (db: VaultDatabase) => db.prepare('SELECT * FROM lm_catalog_control').get() as Control;
const releaseAt = (db: VaultDatabase, v: number) =>
  db.prepare('SELECT * FROM lm_catalog_releases WHERE version=?').get(v) as Release | undefined;
const record = (db: VaultDatabase, eventType: string, payload: Record<string, unknown>, profileId?: string) =>
  appendAuditEvent(db, { eventType, actor: 'catalog', payload, profileId });

export class Measurements implements MeasurementService {
  readonly feedback: Feedback;
  readonly adaptation: Adaptation;
  private readonly activeProfile: () => string | undefined;
  private readonly options: CatalogOptions;
  private readonly channel: string;
  private readonly clock: () => Date;
  private readonly getDb: () => VaultDatabase;
  private timer?: NodeJS.Timeout;
  private cancel?: AbortController;
  private inFlight?: Promise<CatalogStatus>;
  private active?: { db: VaultDatabase; catalog: Catalog; writer: ProjectionWriter; installedAt: string };

  constructor(getDb: () => VaultDatabase, options: CatalogOptions = {}, clock = () => new Date(), activeProfile: () => string | undefined = () => undefined,
    confirm: (passphrase: string) => Promise<void> = async () => { throw new CatalogError('unconfigured'); }) {
    this.activeProfile = activeProfile;
    this.adaptation = new Adaptation({ getDb, options, clock, active:activeProfile, confirm });
    this.feedback = new Feedback(getDb, options, clock, activeProfile, confirm);
    this.getDb = getDb;
    this.options = options;
    this.channel = options.channel ?? 'stable';
    this.clock = clock;
  }

  /** Called on unlock, also for a freshly confirmed new vault. Never touches the idle timer. */
  start(): void {
    this.stop();
    const db = this.getDb();
    this.schedule(db, true);
  }

  stop(): void {
    this.feedback.cancel();
    this.adaptation.cancel();
    if (this.timer) clearTimeout(this.timer);
    this.timer = undefined;
    this.cancel?.abort();
    this.cancel = undefined;
    this.inFlight = undefined;
    this.active = undefined;
  }

  private automatic(state: Control): boolean {
    return !!trustedFeed(this.options) && this.options.autoUpdate !== false && !state.paused;
  }

  private schedule(db: VaultDatabase, first: boolean): void {
    if (!db.open) return;
    const state = control(db);
    if (!this.automatic(state)) return;
    const minutes = this.options.intervalMinutes;
    const interval = Math.min(1440, Math.max(1, minutes && Number.isFinite(minutes) ? minutes : 360)) * 60_000;
    const previous = Date.parse(state.checked_at ?? '');
    const age = this.clock().getTime() - previous;
    const remaining = Number.isFinite(age) && age >= 0 ? Math.max(0, interval - age) : 0;
    const pending = db.prepare('SELECT 1 FROM lm_catalog_releases WHERE installed_at IS NULL').get();
    const delay = first && (pending || !remaining) ? 500 : (remaining || interval) * (1 + Math.random() * 0.1);
    this.timer = setTimeout(() => {
      this.timer = undefined;
      if (db.open && this.automatic(control(db))) {
        void this.update(true).catch(() => { /* status and audit capture the failure */ });
      }
    }, delay);
    this.timer.unref();
  }

  private current(db: VaultDatabase, version: number) {
    if (!version) return;
    if (this.active?.db === db && this.active.catalog.version === version) return this.active;
    // Only snapshots accepted by verifyCatalog and promoted in the same encrypted DB are readable.
    const data = releaseAt(db, version);
    if (!data?.installed_at || hash(data.signed) !== data.digest) throw new CatalogError('storage');
    const catalog = parseCatalog(JSON.parse(Buffer.from(data.signed.split('.')[1]!, 'base64url').toString('utf8')));
    if (catalog.version !== version) throw new CatalogError('storage');
    return this.active = { db, catalog, writer: new ProjectionWriter(db, catalog), installedAt: data.installed_at };
  }

  status(): CatalogStatus {
    const db = this.getDb();
    return db.transaction(() => {
      const state = control(db);
      const active = this.current(db, state.active);
      const pending = db.prepare('SELECT version FROM lm_catalog_releases WHERE installed_at IS NULL').get() as { version: number } | undefined;
      return {
        discoveryOrigin: discoveryOrigin(this.options),
        configured: Boolean(trustedFeed(this.options)), autoUpdate: this.automatic(state),
        canToggle: Boolean(trustedFeed(this.options)) && this.options.autoUpdate !== false, activeChannel: active?.catalog.channel,
        channel: this.channel, reader: READER_VERSION, version: state.active, definitions: active?.catalog.definitions.length ?? 0,
        checkedAt: state.checked_at ?? undefined, installedAt: active?.installedAt, expiresAt: active?.catalog.expiresAt,
        expired: active ? Date.parse(active.catalog.expiresAt) <= this.clock().getTime() : false,
        review: active ? { ...active.catalog.review } : undefined, problem: state.problem ?? undefined,
        indexing: pending?.version,
      };
    })();
  }

  setAutomatic(enabled: boolean): CatalogStatus {
    if (typeof enabled!=='boolean') throw new CatalogError('invalid');
    const db = this.getDb();
    if (!trustedFeed(this.options) || this.options.autoUpdate === false) throw new CatalogError('unconfigured');
    this.stop();
    db.transaction(() => {
      db.prepare('UPDATE lm_catalog_control SET paused=?').run(enabled ? 0 : 1);
      record(db, 'CATALOG_AUTO_UPDATE', { enabled });
    }).immediate();
    if (enabled) this.schedule(db, true);
    return this.status();
  }

  /** Manual checks are still possible when scheduled updates have been paused. */
  checkForUpdates(): Promise<CatalogStatus> {
    return this.update(false);
  }

  private update(scheduled:boolean): Promise<CatalogStatus> {
    if (this.inFlight) return this.inFlight;
    const db = this.getDb();
    if (this.timer) clearTimeout(this.timer);
    const controller = new AbortController();
    this.cancel = controller;
    const task = this.sync(db, controller.signal,scheduled).finally(() => {
      if (this.cancel !== controller) return;
      this.cancel = undefined;
      this.inFlight = undefined;
      this.schedule(db, false);
    });
    this.inFlight = task;
    return task;
  }

  private async sync(db: VaultDatabase, signal: AbortSignal, scheduled:boolean): Promise<CatalogStatus> {
    const {url,publicKey} = this.options;
    const profile = this.activeProfile();
    const alive = () => {
      if (signal.aborted || !db.open || db !== this.getDb() || this.options.url!==url || this.options.publicKey!==publicKey ||
          (this.options.channel ?? 'stable')!==this.channel || (scheduled && !this.automatic(control(db)))) {
        throw new CatalogError('interrupted');
      }
    };
    try {
      alive();
      const signed = await download(this.options, signal);
      const catalog = await verifyCatalog(signed, publicKey!);
      alive();
      checkValidity(catalog, this.channel, this.clock());
      const digest = hash(signed);
      const version = catalog.version;
      const build = db.transaction(() => {
        alive();
        const state = control(db);
        const staged = db.prepare('SELECT version FROM lm_catalog_releases WHERE installed_at IS NULL').get() as {version: number} | undefined;
        if (version < Math.max(state.active, staged?.version ?? 0)) throw new CatalogError('downgrade');
        const existing = releaseAt(db, version);
        if (existing && existing.digest !== digest) throw new CatalogError('conflict');
        if (state.active === version) {
          db.prepare('UPDATE lm_catalog_control SET checked_at=?, problem=NULL').run(this.clock().toISOString());
          return false;
        }
        const previous = this.current(db,state.active);
        if (previous) checkSuccessor(previous.catalog,catalog);
        validateTransition(db, catalog);
        if (!existing) {
          db.prepare('DELETE FROM lm_catalog_releases WHERE installed_at IS NULL').run();
          db.prepare('INSERT INTO lm_catalog_releases(version,digest,signed) VALUES (?,?,?)').run(version, digest, signed);
          record(db, 'CATALOG_STAGED', { version, digest, previous: state.active });
        }
        return true;
      }).immediate();
      if (build) {
        const writer = new ProjectionWriter(db, catalog);
        // Yield between transactions. On lock, interruption or restart, the same
        // verified snapshot resumes at its last *committed* source ordinal.
        for (;;) {
          await yieldToHost();
          alive();
          const done = db.transaction(() => {
            alive();
            if (control(db).active === version) return true; // another process completed the same snapshot
            const current = db.prepare('SELECT digest FROM lm_catalog_releases WHERE version=?').get(version) as {digest: string} | undefined;
            if (!current || current.digest !== digest) throw new CatalogError('interrupted');
            if (!writer.batch().done) return false;
            checkValidity(catalog, this.channel, this.clock());
            const installed = this.clock().toISOString();
            this.adaptation.reconcile(db,catalog,digest);
            saveHistory(db, catalog);
            updateTableJobs(db, version);
            db.prepare('UPDATE lm_catalog_releases SET installed_at=? WHERE version=?').run(installed, version);
            db.prepare('UPDATE lm_catalog_control SET active=?, checked_at=?, problem=NULL').run(version, installed);
            db.prepare('DELETE FROM lm_catalog_releases WHERE version<>?').run(version);
            record(db, 'CATALOG_ACTIVATED', { version, digest, reference: catalog.review.reference,
              definitions: catalog.definitions.length, withdrawn: catalog.withdrawn });
            return true;
          }).immediate();
          if (done) break;
        }
      }
      this.refresh();
      if (profile && profile===this.activeProfile() && discoveryOrigin(this.options) && this.automatic(control(db))) {
        void this.adaptation.synchronize(profile).catch(() => {});
      }
      return this.status();
    } catch (error) {
      alive();
      const problem = error instanceof CatalogError ? error.code : 'storage';
      db.transaction(() => {
        const prior = control(db);
        db.prepare('UPDATE lm_catalog_control SET problem=?, checked_at=?').run(problem, this.clock().toISOString());
        if (problem !== prior.problem) record(db, 'CATALOG_REJECTED', { problem, retained: prior.active });
      }).immediate();
      throw error instanceof CatalogError ? error : new CatalogError('storage');
    }
  }

  /** Incremental projection for writes made by current or legacy clients. */
  refresh(): void {
    const db = this.getDb();
    while (!projectionCurrent(db, control(db).active)) {
      const done = db.transaction(() => {
        const version = control(db).active;
        const current = this.current(db, version);
        if (!current) return true;
        const batch = current.writer.batch();
        updateTableJobs(db, version, batch.rebuilt ? undefined : batch.tables);
        return batch.done;
      }).immediate();
      if (done) break;
    }
  }

  query(query: MeasurementQuery): MeasurementSummary {
    const db = this.getDb();
    this.refresh();
    return db.transaction(() => {
      const status = this.status();
      const release = this.current(db, status.version)?.catalog;
      const result: MeasurementSummary = queryMeasurements(db, query, status, release);
      if (managementQuery(query) && status.discoveryOrigin && release && query.profileId === this.activeProfile()) {
        result.adaptation = this.adaptation.status(query.profileId);
      }
      return result;
    })();
  }

  inputRevision(profileId: string): number {
    const row = this.getDb().prepare('SELECT revision FROM lm_profile_inputs WHERE profile_id=?').get(profileId) as {revision: number} | undefined;
    return row?.revision ?? 0;
  }

  previewTable(profileId:string,sourceId:string) {
    if(!profileId || this.activeProfile()!==profileId)throw new CatalogError('interrupted');
    const table=this.getDb().prepare('SELECT original FROM lm_measurement_tables WHERE profile_id=? AND source_id=?')
      .get(profileId,sourceId) as {original:Uint8Array}|undefined;
    if(!table)throw new CatalogError('storage');
    return previewTableBytes(table.original);
  }

  capture(profileId: string, filename: string, bytes: Uint8Array) {
    if (bytes.length > MAX_TABLE_BYTES) throw new CatalogError('too_large');
    const db = this.getDb();
    const digest = hash(bytes);
    const result = db.transaction(() => {
      const previous = db.prepare('SELECT source_id,job_id FROM lm_measurement_tables WHERE profile_id=? AND digest=?')
        .get(profileId, digest) as {source_id: string; job_id: string} | undefined;
      if (previous) return { sourceId: previous.source_id, jobId: previous.job_id, duplicate: true };
      const { jobId } = createIngestionJob(db, { profileId, pipelineType: 'measurement_table' });
      const sourceId = randomUUID();
      db.prepare('INSERT INTO lm_measurement_tables(source_id,profile_id,digest,filename,original,job_id) VALUES(?,?,?,?,?,?)')
        .run(sourceId, profileId, digest, (filename.split(/[\\/]/).at(-1) ?? '').slice(0, 180), Buffer.from(bytes), jobId);
      updateIngestionJob(db, jobId, { pendingReview: { waitingForCatalog: true }, errorMessage: '原件已加密保存，等待检测定义' });
      record(db, 'MEASUREMENT_TABLE_SAVED', { sourceId, bytes: bytes.length }, profileId);
      return { sourceId, jobId, duplicate: false };
    }).immediate();
    this.refresh();
    if (!result.duplicate && discoveryOrigin(this.options) && this.activeProfile()===profileId && this.automatic(control(db))) {
      void this.adaptation.synchronize(profileId).catch(() => {});
    }
    const job = getIngestionJob(db, result.jobId)!;
    const status: 'queued' | 'committed' | 'failed' = job.status === 'committed' || job.status === 'failed' ? job.status : 'queued';
    return { ...result, status };
  }

  remove(profileId: string, sourceId: string): boolean {
    const db = this.getDb();
    return db.transaction(() => {
      const row = db.prepare('SELECT job_id FROM lm_measurement_tables WHERE source_id=? AND profile_id=?')
        .get(sourceId, profileId) as {job_id: string} | undefined;
      if (!row) return false;
      db.prepare('DELETE FROM ingestion_jobs WHERE job_id=? AND profile_id=?').run(row.job_id, profileId);
      record(db, 'MEASUREMENT_TABLE_REMOVED', { sourceId }, profileId);
      return true;
    }).immediate();
  }
}
