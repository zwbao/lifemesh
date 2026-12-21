/** A replaceable coordinator, not an approval queue. The signing process verifies every receipt again. */
import type { DatabaseSync } from 'node:sqlite';
import type { KeyObject } from 'node:crypto';
import { checkSuccessor, checkValidity, parseCatalog, signCatalog, source, verifyCatalog, type Catalog, type Source } from '@lifemesh/dsh-health-core/catalog';
import { compile, Hold } from '@lifemesh/dsh-health-core/catalog/compile';
import { describePeer, digestSchema, fingerprint, signalSchema, verifyVocabulary, type Signal } from '@lifemesh/dsh-health-core/catalog/discovery';
import { checkPeerInputs, checkReceipt, demandKey, recipeKey, utcDay, type Envelope, type PeerBase, type Pool } from '@lifemesh/dsh-health-core/catalog/peers';
import { compatibility } from '@lifemesh/dsh-health-vault/catalog/compatibility';
import type { VocabularyFile } from './collector.ts';
import { keyId, read, replaceFeed } from './files.ts';

export interface Base extends PeerBase { publicKey: string }
export async function loadBase(signed: string, publicKey: string, channel: string, now = new Date()): Promise<Base> {
  const catalog = await verifyCatalog(signed.trim(), publicKey);
  checkValidity(catalog, channel, now);
  return { catalog, digest: fingerprint(signed.trim()), publicKey };
}
interface Stored extends Envelope { base:string; demand: string; recipe: string; signal: string; verdict: string; day: number }
interface Group { signal?: Signal; votes: Stored[]; passes: number; blocked: boolean }
const limit = 512;
const maxReceipts = 50_000;
function bindings(v: VocabularyFile, signal: Signal) {
  const { sources } = describePeer(v.body,signal);
  // v1 can name a custom layout or a whole family of predeclared aliases. Only
  // the pilot accepts the latter when the family has more than one binding.
  if (v.body.channel !== 'pilot' && sources.length !== 1) throw new Hold('ambiguous_binding');
  return sources;
}
function groups(rows: Stored[], base: Base, v: VocabularyFile) {
  const result = new Map<string, Group>();
  for (const row of rows) {
    if (!digestSchema.safeParse(row.demand).success) continue;
    const group: Group = result.get(row.demand) ?? { votes: [], passes: 0, blocked: false };
    if (!group.signal) {
      try {
        group.signal = signalSchema.parse(JSON.parse(row.signal));
        bindings(v,group.signal);
        if (demandKey(group.signal)!==row.demand) group.blocked = true;
      } catch { group.blocked = true; }
    }
    if (!group.signal || row.verdict !== 'pass' || row.recipe !== recipeKey(group.signal)) group.blocked = true;
    // Carry a known public recipe across unrelated releases, never its positive votes.
    // Prior failures still quarantine this semantic demand for the remainder of the window.
    if (row.base===base.digest) {
      group.votes.push(row);
      if (row.verdict === 'pass') group.passes++;
    }
    result.set(row.demand, group);
  }
  for (const [key,group] of result) {
    if (group.votes.length || !group.signal) continue;
    try { compile(base.catalog,v.body,group.signal); }
    catch { result.delete(key); } // Already covered, withdrawn or incompatible with this base.
  }
  return result;
}
// Canonical source order also covers layouts constructed from a public role map.
const binding = (id:string, src:Source, unit:string) => JSON.stringify([id,source.parse(src),unit]);
function applyMapping(catalog: Catalog, v: VocabularyFile, signal: Signal, approved?: { id:string; pairs:Set<string> }) {
  const sources = bindings(v,signal);
  const defs = catalog.definitions;
  const prior = approved && defs.find(d => d.id===approved.id);
  // Another approved change in this batch may already have opened this exact pair.
  const before = new Set<string>();
  if (prior?.value.type==='quantity') {
    for (const src of prior.sources) for (const unit of prior.value.allowedUnits) before.add(binding(prior.id,src,unit));
    if (sources.every(src => before.has(binding(prior.id,src,signal.unit)))) return defs;
  }
  const { definition:next, operation } = compile(catalog,v.body,signal);
  if (!approved) compatibility(catalog,next,signal.unit,sources);
  else {
    // Catalog v1 applies all allowed units to all variable-unit sources. Verify
    // every newly readable pair against a quorum on the same immutable base.
    if (next.id!==approved.id || next.value.type!=='quantity') throw new Hold('identity_change');
    for (const unit of next.value.allowedUnits) {
      const added = next.sources.filter(src => !(src.type==='table' && src.unit && src.unit!==unit) &&
        !before.has(binding(next.id,src,unit)));
      if (added.some(src=>!approved.pairs.has(binding(next.id,src,unit)))) throw new Hold('unverified_combination');
      if (added.length) compatibility(catalog,next,unit,added);
    }
  }
  const definitions = operation === 'create' ? [...defs, next] : defs.map(d => d.id === next.id ? next : d);
  // Normalize property order just as the reader does before a subsequent rule compares revision history.
  return parseCatalog({...catalog,definitions}).definitions;
}

export class Consensus {
  private readonly db: DatabaseSync;
  constructor(db: DatabaseSync) {
    this.db = db;
    db.exec(`CREATE TABLE IF NOT EXISTS receipts (
      vocab TEXT NOT NULL, base TEXT NOT NULL, day INTEGER NOT NULL, demand TEXT NOT NULL,
      recipe TEXT NOT NULL, signal TEXT NOT NULL, installation TEXT NOT NULL, proof TEXT NOT NULL, verdict TEXT NOT NULL,
      PRIMARY KEY(vocab,base,demand,installation,recipe,verdict)
    ) WITHOUT ROWID;
    CREATE INDEX IF NOT EXISTS receipt_window ON receipts(day);
    CREATE TABLE IF NOT EXISTS catalog_heads (
      channel TEXT PRIMARY KEY, version INTEGER NOT NULL, digest TEXT NOT NULL, catalog TEXT NOT NULL
    ) WITHOUT ROWID;
    CREATE TABLE IF NOT EXISTS receipt_revision (id INTEGER PRIMARY KEY, rev INTEGER NOT NULL);
    INSERT OR IGNORE INTO receipt_revision VALUES(1,0);
    CREATE TRIGGER IF NOT EXISTS receipt_add AFTER INSERT ON receipts BEGIN UPDATE receipt_revision SET rev=rev+1; END;
    CREATE TRIGGER IF NOT EXISTS receipt_change AFTER UPDATE ON receipts BEGIN UPDATE receipt_revision SET rev=rev+1; END;
    CREATE TRIGGER IF NOT EXISTS receipt_remove AFTER DELETE ON receipts BEGIN UPDATE receipt_revision SET rev=rev+1; END;`);
  }
  prune(now: Date) {
    this.db.prepare('DELETE FROM receipts WHERE day<=?').run(utcDay(now) - 30);
  }
  private revision() { return this.db.prepare('SELECT rev FROM receipt_revision WHERE id=1').get()!.rev; }
  private ensureActive(v: VocabularyFile) {
    if (!this.db.prepare('SELECT 1 FROM epochs WHERE channel=? AND digest=?').get(v.body.channel, v.digest)) throw new Hold('stale_vocabulary');
  }
  private remember(catalog: Catalog, digest: string) {
    const prev = this.db.prepare('SELECT version,digest,CASE WHEN digest<>? THEN catalog END AS catalog FROM catalog_heads WHERE channel=?')
      .get(digest,catalog.channel);
    if (prev) {
      if (prev.digest===digest) return;
      if (Number(prev.version)>=catalog.version) throw new Hold('stale_inputs');
      checkSuccessor(parseCatalog(JSON.parse(String(prev.catalog))),catalog);
    }
    const stored = this.db.prepare(`INSERT INTO catalog_heads VALUES(?,?,?,?)
      ON CONFLICT(channel) DO UPDATE SET version=excluded.version,digest=excluded.digest,catalog=excluded.catalog
      WHERE catalog_heads.digest=?`).run(catalog.channel,catalog.version,digest,JSON.stringify(catalog),prev?.digest ?? null);
    if (!stored.changes) throw new Hold('stale_inputs');
  }
  private all(v: VocabularyFile, base: Base, now: Date) {
    checkPeerInputs(v, base, now);
    this.ensureActive(v);
    const day = utcDay(now);
    this.remember(base.catalog,base.digest);
    return groups(this.db.prepare(`SELECT base,demand,recipe,signal,installation,proof,verdict,day FROM receipts
      WHERE vocab=? AND day>? AND day<=? ORDER BY demand,installation`)
      .all(v.digest, day - 30, day) as unknown as Stored[],base,v);
  }
  pool(v: VocabularyFile, base: Base, now: Date): Pool {
    const candidates: Signal[] = [], blocked: string[] = [];
    for (const [key,g] of this.all(v, base, now)) {
      if (g.blocked || !g.signal) blocked.push(key);
      else candidates.push(g.signal);
    }
    return { schema:1, base:base.digest, vocabulary:v.digest, candidates, blocked };
  }
  async submit(input: unknown, v: VocabularyFile, base: Base, now: Date) {
    const { envelope, receipt, demand, recipe } = await checkReceipt(input,v,base,now);
    bindings(v,receipt.signal);
    this.ensureActive(v);
    const day = utcDay(now);
    const row = this.db.prepare('SELECT 1 FROM receipts WHERE vocab=? AND base=? AND demand=? AND recipe=? AND day>? AND day<=?')
      .get(v.digest, base.digest, demand, recipe,day-30,day);
    if (!row) {
      if (receipt.verdict !== 'pass' && !this.db.prepare(
        'SELECT 1 FROM receipts WHERE vocab=? AND demand=? AND recipe=? AND day>? AND day<=? AND verdict=?')
        .get(v.digest,demand,recipe,day-30,day,'pass')) throw new Hold('unknown_rule');
      // Recheck the proposal independently using the same bounded readers and old release corpus.
      applyMapping(base.catalog,v,receipt.signal);
    }
    this.db.exec('BEGIN IMMEDIATE');
    try {
      this.ensureActive(v);
      this.remember(base.catalog,base.digest);
      // The deduplication key deliberately omits the date. Remove expired
      // rows before inserting so an old receipt cannot swallow a fresh one.
      this.prune(now);
      if (!row && Number(this.db.prepare('SELECT COUNT(DISTINCT demand) n FROM receipts WHERE vocab=? AND demand<>?')
        .get(v.digest,demand)!.n) >= limit) throw new Hold('pool_full');
      const inserted = this.db.prepare('INSERT OR IGNORE INTO receipts VALUES(?,?,?,?,?,?,?,?,?)').run(
        v.digest,base.digest,receipt.day,demand,recipe,JSON.stringify(receipt.signal),envelope.installation,envelope.proof,receipt.verdict);
      if (inserted.changes && Number(this.db.prepare('SELECT COUNT(*) n FROM receipts').get()!.n) > maxReceipts) throw new Hold('pool_full');
      this.db.exec('COMMIT');
    } catch (e) { this.db.exec('ROLLBACK'); throw e; }
  }

  /** No more than one monotonically increasing release for a snapshot, including simultaneous changes. */
  async advance(v: VocabularyFile, base: Base, key: KeyObject, feed: string, now: Date, clock=()=>now) {
    if (keyId(key) !== base.publicKey) throw new Hold('wrong_publisher');
    const signedBase = read(feed);
    if (fingerprint(signedBase)!==base.digest || fingerprint(v.text)!==v.digest) throw new Hold('stale_inputs');
    // Reconstruct both inputs from their signed artifacts before using the
    // threshold, enrollment policy or any mapping supplied by the caller.
    v = {...v,body:await verifyVocabulary(v.text,v.publicKey,base.catalog.channel,now)};
    base = await loadBase(signedBase,base.publicKey,v.body.channel,now);
    const { minimum } = checkPeerInputs(v,base,now);
    this.prune(now);
    const revision = this.revision();
    const rows = this.all(v,base,now);
    const next = { ...base.catalog, definitions: [...base.catalog.definitions] };
    const pending = { waiting: 0, blocked: 0, applied: 0 };
    const accepted: string[] = [];
    const approved: { id:string; signal:Signal }[] = [];
    const pairs = new Set<string>();
    for (const [demand,g] of rows) {
      if (g.blocked || !g.signal) { pending.blocked++; continue; }
      if (g.passes < minimum) { pending.waiting++; continue; }
      const members = new Set<string>();
      try {
        for (const {installation,proof,day} of g.votes) {
          const vote = await checkReceipt({ installation, proof },v,base,now);
          if (vote.demand !== demand || vote.recipe !== recipeKey(g.signal) ||
              vote.receipt.verdict !== 'pass' || vote.receipt.day!==day) throw new Hold('bad_receipt');
          members.add(installation);
        }
        if (members.size < minimum || demandKey(g.signal) !== demand) throw new Hold('insufficient_checks');
        const { id } = compile(base.catalog,v.body,g.signal).definition;
        for (const src of bindings(v,g.signal)) pairs.add(binding(id,src,g.signal.unit));
        approved.push({id,signal:g.signal});
      } catch { pending.blocked++; }
    }
    for (const {id,signal} of approved) {
      try {
        next.definitions = applyMapping(next,v,signal,{id,pairs});
        accepted.push(recipeKey(signal));
        pending.applied++;
      } catch { pending.blocked++; }
    }
    if (!accepted.length) return { ...pending, version:base.catalog.version };
    const release = parseCatalog({ ...next, version:base.catalog.version+1, issuedAt:now.toISOString(),
      expiresAt:new Date(now.getTime()+30*86400000).toISOString(),
      review:{ reference:'peers-v1-' + fingerprint(JSON.stringify([base.digest,v.digest,accepted])),
        summary:`Independent checks >= ${minimum} per mapping · ${accepted.length} public mapping(s)` } });
    checkSuccessor(base.catalog,release);
    const signed = await signCatalog(release,key);
    const verified = await verifyCatalog(signed,base.publicKey);
    checkValidity(verified,v.body.channel,now);
    checkSuccessor(base.catalog,verified);
    // No new negative receipt or competing mapping may land in the gap before publication.
    this.db.exec('BEGIN IMMEDIATE');
    try {
      if (revision !== this.revision()) throw new Hold('new_receipts');
      this.ensureActive(v);
      const committing = clock();
      checkPeerInputs(v,base,committing);
      checkValidity(verified,v.body.channel,committing);
      if (utcDay(now)!==utcDay(committing)) throw new Hold('stale_inputs');
      this.remember(verified,fingerprint(signed));
      replaceFeed(feed,base.digest,signed);
      this.db.exec('COMMIT');
    } catch (e) { this.db.exec('ROLLBACK'); throw e; }
    return { ...pending, version:verified.version };
  }
}
