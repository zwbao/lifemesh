/**
 * Single-origin pilot. No public query, queue, identity or administration endpoint.
 * Aggregate daily buckets and replay fingerprints are deliberately separate tables.
 */
import { Consensus, type Base } from './consensus.ts';
import { DatabaseSync } from 'node:sqlite';
import { chmodSync, lstatSync, openSync, closeSync } from 'node:fs';
import { Hono } from 'hono';
import { bodyLimit } from 'hono/body-limit';
import {
  checkVocabulary, describe, fingerprint, reportSchema, signalKey, verifyVocabulary,
  type Report, type Signal, type Vocabulary,
} from '@lifemesh/dsh-health-core/catalog/discovery';

export const DAY = 86_400_000;
export const WINDOW = 30;
export const DEFAULT_THRESHOLD = 10;
export const MAX_DAILY = 100_000;
export interface VocabularyFile { text: string; digest: string; body: Vocabulary; publicKey:string }
export async function loadVocabulary(text: string, publicKey: string, channel: string, now = new Date()): Promise<VocabularyFile> {
  text = text.trim();
  return { text, digest: fingerprint(text), body: await verifyVocabulary(text, publicKey, channel, now), publicKey };
}
export interface Cluster { signal: Signal; reports: number; threshold: number; fromDay: number; throughDay: number }
export function validateThreshold(n: number) {
  if (!Number.isInteger(n) || n < 3 || n > MAX_DAILY) throw new Error('Threshold must be between 3 and ' + MAX_DAILY);
  return n;
}
const today = (d: Date) => Math.floor(d.getTime() / DAY);

export class Counter {
  readonly peers: Consensus;
  private readonly db: DatabaseSync;
  private readonly limit: number;
  private lastClean?: number;

  constructor(path: string, dailyLimit = MAX_DAILY) {
    if (!Number.isSafeInteger(dailyLimit) || dailyLimit < 1 || dailyLimit > MAX_DAILY) throw new Error('Invalid quota');
    if (path !== ':memory:') {
      const stat = lstatSync(path, { throwIfNoEntry: false });
      if (stat && !stat.isFile()) throw new Error('Expected a local database file');
      if (!stat) closeSync(openSync(path, 'wx', 0o600));
      if (process.platform !== 'win32') chmodSync(path, 0o600);
    }
    this.limit = dailyLimit;
    this.db = new DatabaseSync(path);
    this.db.exec(`PRAGMA busy_timeout=3000; PRAGMA trusted_schema=OFF; PRAGMA secure_delete=ON; PRAGMA journal_mode=WAL;
      CREATE TABLE IF NOT EXISTS replays (digest TEXT PRIMARY KEY, day INTEGER NOT NULL) WITHOUT ROWID;
      CREATE INDEX IF NOT EXISTS replay_expiry ON replays(day);
      CREATE TABLE IF NOT EXISTS totals (vocab TEXT NOT NULL, day INTEGER NOT NULL, bucket TEXT NOT NULL, n INTEGER NOT NULL,
        PRIMARY KEY(vocab,day,bucket)) WITHOUT ROWID;
      CREATE INDEX IF NOT EXISTS totals_expiry ON totals(day);
      CREATE TABLE IF NOT EXISTS epochs (channel TEXT PRIMARY KEY, version INTEGER NOT NULL, digest TEXT NOT NULL);
    `);
    this.peers = new Consensus(this.db);
  }
  private atomic<T>(fn: () => T): T {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const value = fn();
      this.db.exec('COMMIT');
      return value;
    } catch (error) { this.db.exec('ROLLBACK'); throw error; }
  }
  activate(v: VocabularyFile) {
    this.atomic(() => {
      const prev = this.db.prepare('SELECT version,digest FROM epochs WHERE channel=?').get(v.body.channel);
      if (prev && (Number(prev.version) > v.body.version || (prev.version === v.body.version && v.digest !== prev.digest))) {
        throw new Error('Vocabulary rollback or conflicting revision');
      }
      this.db.prepare('INSERT OR REPLACE INTO epochs VALUES(?,?,?)').run(v.body.channel, v.body.version, v.digest);
    });
  }
  prune(now: Date) {
    const day = today(now);
    if (day === this.lastClean) return;
    this.atomic(() => {
      const start = day - WINDOW + 1;
      this.peers.prune(now);
      this.db.prepare('DELETE FROM replays WHERE day<?').run(start);
      this.db.prepare('DELETE FROM totals WHERE day<?').run(start);
    });
    this.db.exec('PRAGMA wal_checkpoint(PASSIVE)');
    this.lastClean = day;
  }
  add(v: VocabularyFile, report: Report, now: Date): 'accepted' | 'full' | 'stale' {
    checkVocabulary(v.body, v.body.channel, now);
    if (v.digest !== report.vocabulary) return 'stale';
    describe(v.body, report.signal);
    this.prune(now);
    const day = today(now);
    const nonce = fingerprint(report.vocabulary + '/' + report.nonce);
    return this.atomic(() => {
      if (!this.db.prepare('SELECT 1 FROM epochs WHERE channel=? AND digest=?').get(v.body.channel, v.digest)) return 'stale';
      if (this.db.prepare('SELECT 1 FROM replays WHERE digest=?').get(nonce)) return 'accepted';
      if (Number(this.db.prepare('SELECT count(*) AS n FROM replays WHERE day=?').get(day)?.n) >= this.limit) return 'full';
      this.db.prepare('INSERT INTO replays VALUES(?,?)').run(nonce, day);
      this.db.prepare(`INSERT INTO totals VALUES(?,?,?,1) ON CONFLICT(vocab,day,bucket) DO UPDATE SET n=n+1`)
        .run(v.digest, day, signalKey(report.signal));
      return 'accepted';
    });
  }
  eligible(v: VocabularyFile, now: Date, threshold = DEFAULT_THRESHOLD): Cluster[] {
    validateThreshold(threshold);
    checkVocabulary(v.body, v.body.channel, now);
    this.prune(now);
    const throughDay = today(now), fromDay = throughDay - WINDOW + 1;
    const rows = this.db.prepare(`SELECT bucket,sum(n) AS reports FROM totals WHERE vocab=? AND day BETWEEN ? AND ?
        GROUP BY bucket HAVING sum(n)>=? ORDER BY reports DESC,bucket`).all(v.digest, fromDay, throughDay, threshold);
    return rows.map(r => {
      const [marker, context, unit, source, layout] = JSON.parse(String(r.bucket));
      const signal = { marker, context, unit, source, ...(layout && { layout }) };
      describe(v.body, signal);
      return { signal, reports: Number(r.reports), threshold, fromDay, throughDay };
    });
  }
  close() { this.db.close(); }
}

export function collector(counter: Counter, v: VocabularyFile, now = () => new Date(), current?: () => Promise<Base>) {
  const app = new Hono();
  checkVocabulary(v.body, v.body.channel, now());
  counter.activate(v);
  counter.prune(now());
  app.onError((_e, c) => c.body(null, 503));
  app.use('*', async (c, next) => {
    c.header('Cache-Control', 'no-store');
    c.header('X-Content-Type-Options', 'nosniff');
    if (new URL(c.req.url).search) return c.body(null, 400);
    try { checkVocabulary(v.body, v.body.channel, now()); } catch { return c.body(null, 503); }
    await next();
  });
  app.get('/v1/vocabulary.jws', c => c.body(v.text, 200, { 'content-type': 'application/jose' }));
  if (current && v.body.peers) {
    app.get('/v1/candidates', async c => c.json(counter.peers.pool(v,await current(),now())));
    app.post('/v1/checks', bodyLimit({ maxSize: 5200, onError: c => c.body(null,413) }), async c => {
      if (c.req.header('origin') || c.req.header('cookie') || c.req.header('authorization') ||
          c.req.header('content-encoding') || c.req.header('content-type') !== 'application/json') return c.body(null,400);
      const input = await c.req.json().catch(() => null);
      const base = await current();
      try { await counter.peers.submit(input,v,base,now()); }
      catch { return c.body(null,400); }
      return c.body(null,204);
    });
  }
  app.post('/v1/reports', bodyLimit({ maxSize: 768, onError: c => c.body(null, 413) }), async c => {
    if (!/^application\/json(?:;\s*charset=utf-8)?$/i.test(c.req.header('content-type') ?? '') || c.req.header('content-encoding')) {
      return c.body(null, 415);
    }
    // Clients post through the authenticated host, never from a cross-origin browser form.
    if (c.req.header('origin') || c.req.header('cookie') || c.req.header('authorization')) return c.body(null, 400);
    const parsed = reportSchema.safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) return c.body(null, 400);
    const report = parsed.data;
    if (report.signal.layout) return c.body(null,400);
    if (report.vocabulary !== v.digest) return c.body(null, 409);
    try { describe(v.body, report.signal); } catch { return c.body(null, 400); }
    const code = counter.add(v, report, now());
    return c.body(null, code === 'stale' ? 409 : code === 'full' ? 429 : 204);
  });
  return app;
}
