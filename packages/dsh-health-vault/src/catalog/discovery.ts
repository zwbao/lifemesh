import { randomUUID } from 'node:crypto';
import { setImmediate as yieldToHost } from 'node:timers/promises';
import { CatalogError, normalizeHeader, type Definition } from '@lifemesh/dsh-health-core/catalog';
import {
  asCoded, bindings, checkVocabulary, describe, fingerprint, identityFields, LOINC_SYSTEM, REPORT_TYPE, signalKey,
  unlisted, verifyVocabulary, type Context, type Marker, type ReportChoice, type ReportPreview, type Signal, type Vocabulary,
} from '@lifemesh/dsh-health-core/catalog/discovery';
import type { VaultDatabase } from '../database.ts';
import { appendAuditEvent } from '../repos/audit.ts';
import { InputReader, type Input } from './projections.ts';
import { Readers } from './readers.ts';
import { download, trustedFeed, type CatalogOptions } from './updates.ts';

type Data = Record<string, unknown>;
const object = (value: unknown): Data => value && typeof value === 'object' ? value as Data : {};
const list = (value: unknown): Data[] => Array.isArray(value) ? value.map(object) : [];
const lifetime = 5 * 60_000;
const retention = 30 * 86400_000;

export function discoveryOrigin(opts: CatalogOptions) {
  const url = trustedFeed({ url: opts.discoveryOrigin, publicKey: opts.discoveryPublicKey });
  if (url && url.href === url.origin + '/') return url.origin;
}

export function snapshot(db: VaultDatabase, profile: string) {
  const state = db.prepare(`SELECT c.active,c.paused, r.revision, COUNT(i.ordinal) AS count, MAX(i.ordinal) AS latest
    FROM lm_catalog_control c JOIN lm_profile_inputs r ON r.profile_id=?
    LEFT JOIN lm_measurement_inputs i ON i.profile_id=r.profile_id GROUP BY r.profile_id`).get(profile) as
    { active: number; paused:number; revision: number; count: number; latest: number } | undefined;
  if (!state) throw new CatalogError('interrupted');
  return state;
}

export async function publicTerms(db: VaultDatabase, options: CatalogOptions, origin: string, clock: () => Date, signal: AbortSignal, alive: () => void) {
  const channel = options.channel ?? 'stable';
  const publicKey = options.discoveryPublicKey!;
  const signed = await download({ url: origin + '/v1/vocabulary.jws', publicKey, fetchImpl: options.fetchImpl }, signal);
  const v = await verifyVocabulary(signed, publicKey, channel, clock());
  alive();
  const digest = fingerprint(signed);
  db.transaction(() => {
    const current = db.prepare('SELECT version,digest FROM lm_feedback_vocab WHERE channel=?').get(channel) as { version: number; digest: string } | undefined;
    if (current && (v.version < current.version || (v.version === current.version && current.digest !== digest))) throw new CatalogError('downgrade');
    if (current?.digest !== digest) db.prepare('INSERT OR REPLACE INTO lm_feedback_vocab(channel,version,digest) VALUES(?,?,?)').run(channel,v.version,digest);
    db.prepare(`INSERT INTO lm_signed_vocab(channel,origin,pin,signed) VALUES(?,?,?,?) ON CONFLICT(channel) DO UPDATE
      SET origin=excluded.origin,pin=excluded.pin,signed=excluded.signed
      WHERE origin<>excluded.origin OR pin<>excluded.pin OR signed<>excluded.signed`).run(channel,origin,publicKey,signed);
  }).immediate();
  return { body:v, digest };
}

/** An offline trial uses only the latest signed vocabulary, never a cached candidate pool. */
export async function cachedTerms(db:VaultDatabase, options:CatalogOptions, origin:string, now:Date) {
  const channel = options.channel ?? 'stable';
  const pin = options.discoveryPublicKey!;
  const row = db.prepare(`SELECT s.signed,v.digest FROM lm_signed_vocab s JOIN lm_feedback_vocab v USING(channel)
    WHERE s.channel=? AND s.origin=? AND s.pin=?`).get(channel,origin,pin) as {signed:string;digest:string}|undefined;
  if (!row) throw new CatalogError('network');
  if (fingerprint(row.signed)!==row.digest) throw new CatalogError('storage');
  return {body:await verifyVocabulary(row.signed,pin,channel,now),digest:row.digest};
}

function probe(m: Marker, ctx: Context, auto = false): Definition {
  return { id: JSON.stringify([m.id, ctx.id]), revision: 1, ...identityFields(ctx), labels: m.labels,
    value: { type: 'quantity', unit: m.units[0]!, allowedUnits: m.units }, sources: auto ? m.sources : bindings(m, ctx) };
}

function unlistedSignal(v: Vocabulary, resource: Data): Signal | undefined {
  // A dedicated LOINC coding in a final, simple lab Observation. No guessing from notes or local codes.
  if (!v.allowUnlistedLoinc || resource.component || resource.specimen || resource.device || resource.method ||
      !list(resource.category).some(c => list(c.coding).some(t => t.system === 'http://terminology.hl7.org/CodeSystem/observation-category' && t.code === 'laboratory'))) return;
  const codes = list(object(resource.code).coding);
  const code = codes[0];
  if (codes.length !== 1 || code?.system !== LOINC_SYSTEM || typeof code.code !== 'string' || code.version !== undefined) return;
  const marker = unlisted(v, code.code);
  if (!marker) return;
  const readers = new Readers({ definitions: [probe(marker, asCoded, true)] }, 'probe');
  const unit = readers.observation(resource, 'Tier3').points[0]?.rawUnit;
  if (unit) return { marker: marker.id, context: asCoded.id, source: 'fhir', unit };
}

/** Read the same immutable inputs as the active index, including mixed tables and FHIR components.
 * The only output is a deduplicated public tuple. Probed values are never persisted or exposed.
 */
export async function scan(db: VaultDatabase, profile: string, active: number, v: Vocabulary, alive: () => void) {
  const definitions = v.markers.flatMap(m => v.contexts.map(ctx => probe(m, ctx))).filter(d => d.sources.length);
  const readers = new Readers({ definitions }, 'probe');
  const loader = new InputReader(db);
  const points = db.prepare('SELECT row_number,matched_by FROM lm_measurement_points WHERE version=? AND ordinal=? AND profile_id=?');
  const found = new Map<string, Signal>();
  const page = db.prepare(`SELECT * FROM lm_measurement_inputs WHERE profile_id=? AND ordinal<? ORDER BY ordinal DESC LIMIT 64`);
  const max = 4096;
  let before = Number.MAX_SAFE_INTEGER;
  let count = 0;
  let tables = 0;
  let unmatched = false;
  let limited = false;
  while (!limited) {
    alive();
    const rows = page.all(profile, before) as Input[];
    for (const row of rows) {
      if (++count > max || (row.kind === 'table' && ++tables > 32) || found.size >= 40) { limited = true; break; }
      before = row.ordinal;
      const seen = points.all(active, row.ordinal, profile) as { row_number: number; matched_by: string }[];
      const key = (n: number, match: string) => JSON.stringify([n, row.kind === 'table' ? normalizeHeader(match) : '']);
      const used = new Set(seen.map(p => key(p.row_number, p.matched_by)));
      let extra: Signal | undefined;
      const result = loader.read(row, readers, resource => { if (!seen.length) extra = unlistedSignal(v, resource); });
      if (extra) found.set(signalKey(extra), extra);
      if (!result.points.length && !seen.length && !extra) unmatched = true;
      for (const point of result.points) {
        if (!point.rawUnit || used.has(key(point.row, point.matchedBy))) continue;
        const [marker, context] = JSON.parse(point.definitionId) as [string, string];
        const signal = { marker, context, unit: point.rawUnit, source: row.kind };
        if (found.size >= 40) { limited = true; break; }
        found.set(signalKey(signal), signal);
      }
      if (row.kind === 'table') { await yieldToHost(); alive(); }
    }
    if (rows.length < 64) break;
    await yieldToHost();
  }
  return { found, limited, unmatched };
}

interface Pending {
  db: VaultDatabase; profile: string; snapshot: string; until: number; origin: string;
  pin: string; digest:string;
  controller: AbortController; vocabulary: Vocabulary; reports: Map<string, string>;
}

/** Neither auto-update nor research consent calls this service. No background POST or retry queue. */
export class Feedback {
  private readonly options: CatalogOptions;
  private readonly getDb: () => VaultDatabase;
  private readonly now: () => Date;
  private readonly active: () => string | undefined;
  private readonly confirm: (passphrase: string) => Promise<void>;
  private controller?: AbortController;
  private pending?: Pending;

  constructor(db: () => VaultDatabase, options: CatalogOptions, now: () => Date, active: () => string | undefined, confirm: (passphrase: string) => Promise<void>) {
    this.confirm = confirm;
    this.options = options;
    this.getDb = db;
    this.now = now;
    this.active = active;
  }
  cancel(): void {
    this.controller?.abort();
    this.controller = undefined;
    this.pending = undefined;
  }
  async preview(profile: string): Promise<ReportPreview> {
    this.cancel();
    const origin = discoveryOrigin(this.options);
    if (!origin) throw new CatalogError('unconfigured');
    const pin = this.options.discoveryPublicKey!;
    const channel = this.options.channel;
    const db = this.getDb();
    const controller = new AbortController();
    this.controller = controller;
    const alive = () => {
      if (controller.signal.aborted || !db.open || this.getDb() !== db || this.active() !== profile ||
          discoveryOrigin(this.options)!==origin || this.options.discoveryPublicKey!==pin ||
          this.options.channel!==channel) throw new CatalogError('interrupted');
    };
    alive();
    const {body:v, digest} = await publicTerms(db,this.options,origin,this.now,controller.signal,alive);
    const state = snapshot(db, profile);
    const { found, limited, unmatched } = await scan(db, profile, state.active, v, alive);
    alive();
    if (JSON.stringify(snapshot(db, profile)) !== JSON.stringify(state)) throw new CatalogError('interrupted');
    const now = this.now().getTime();
    const reports = new Map<string, string>();
    const choices: ReportChoice[] = [];
    let sent = false;
    db.transaction(() => {
      db.prepare('DELETE FROM lm_feedback_outbox WHERE expires<=?').run(now);
      const get = db.prepare('SELECT nonce,sent FROM lm_feedback_outbox WHERE profile_id=? AND digest=?');
      const put = db.prepare('INSERT INTO lm_feedback_outbox(profile_id,digest,nonce,expires) VALUES(?,?,?,?)');
      for (const [key, signal] of found) {
        const { marker, context } = describe(v, signal);
        const id = fingerprint(JSON.stringify([origin, digest, key]));
        const prior = get.get(profile, id) as { nonce: string; sent: number } | undefined;
        if (prior?.sent) { sent = true; continue; }
        const nonce = prior?.nonce ?? randomUUID();
        if (!prior) put.run(profile, id, nonce, Math.min(now + retention, Date.parse(v.expiresAt)));
        const choice: ReportChoice = {
          title: marker.labels['zh-Hans'] ?? marker.labels.en,
          detail: [context.method, context.specimen, context.device, context.windowSeconds && context.windowSeconds + ' s', signal.unit].filter(Boolean).join(' · '),
          report: { format: REPORT_TYPE, vocabulary: digest, nonce, signal },
        };
        choices.push(choice);
        reports.set(nonce, JSON.stringify(choice.report));
      }
    }).immediate();
    this.pending = { db, profile, snapshot: JSON.stringify(state), until: now + lifetime, controller, vocabulary: v, origin, pin, digest, reports };
    return { destination: origin + '/v1/reports', choices, limited, unmatched, sent };
  }

  async send(profile: string, nonce: string, passphrase: string): Promise<void> {
    const p = this.pending;
    const body = p?.reports.get(nonce);
    if (!p || !body || p.profile!==profile) throw new CatalogError('interrupted');
    const valid = () => {
      if (this.active()!==profile || p.controller.signal.aborted || this.now().getTime()>=p.until ||
          !p.db.open || p.db!==this.getDb() || JSON.stringify(snapshot(p.db,profile))!==p.snapshot ||
          discoveryOrigin(this.options)!==p.origin || this.options.discoveryPublicKey!==p.pin ||
          !p.db.prepare('SELECT 1 FROM lm_feedback_vocab WHERE channel=? AND digest=?').get(p.vocabulary.channel,p.digest)) {
        throw new CatalogError('interrupted');
      }
      checkVocabulary(p.vocabulary,this.options.channel ?? 'stable',this.now());
    };
    valid();
    this.pending = undefined; // Consume before awaiting authentication, including a failed attempt.
    await this.confirm(passphrase);
    valid();
    const db = p.db;
    const log = (eventType: string) => appendAuditEvent(db, { profileId: profile, actor: 'catalog', eventType,
      payload: { origin: p.origin, vocabulary: p.vocabulary.version } });
    log('COMPATIBILITY_REPORT_REQUESTED');
    try {
      const response = await (this.options.fetchImpl ?? fetch)(p.origin + '/v1/reports', {
        method: 'POST', headers: { 'content-type': 'application/json' }, body,
        credentials: 'omit', redirect: 'error', referrerPolicy: 'no-referrer', cache: 'no-store',
        signal: AbortSignal.any([p.controller.signal, AbortSignal.timeout(12000)]),
      });
      await response.body?.cancel();
      if (response.status !== 204) throw new CatalogError(response.status === 409 ? 'conflict' : 'network');
    } catch (error) {
      if (p.controller.signal.aborted) throw new CatalogError('interrupted');
      if (db.open) log('COMPATIBILITY_REPORT_UNCONFIRMED');
      throw error instanceof CatalogError ? error : new CatalogError('network');
    }
    if (!db.open || p.controller.signal.aborted) throw new CatalogError('interrupted');
    db.transaction(() => {
      db.prepare('UPDATE lm_feedback_outbox SET sent=1 WHERE profile_id=? AND nonce=?').run(profile, nonce);
      log('COMPATIBILITY_REPORT_SENT');
    }).immediate();
  }
}
