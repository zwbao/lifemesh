/** A local trial may read the active profile. A peer may contribute only a bounded, public binding. */
import { randomUUID } from 'node:crypto';
import { setImmediate as yieldToHost } from 'node:timers/promises';
import { isDeepStrictEqual } from 'node:util';
import { CatalogError, definitionSchema, normalizeHeader, verifyCatalog, type Catalog, type Definition } from '@lifemesh/dsh-health-core/catalog';
import { taskText } from '@lifemesh/dsh-health-core/catalog/adaptation';
import { compile, Hold, mergeBinding } from '@lifemesh/dsh-health-core/catalog/compile';
import { describePeer, fingerprint, signalSchema, type Signal } from '@lifemesh/dsh-health-core/catalog/discovery';
import { checkPeerInputs, demandKey, problemKey, recipeKey } from '@lifemesh/dsh-health-core/catalog/peers';
import type { AdaptationResult, AdaptationService, AdaptationStatus, HostAdapter, LocalResult, ModelRef } from '@lifemesh/dsh-health-core/contracts';
import type { VaultDatabase } from '../database.ts';
import { appendAuditEvent } from '../repos/audit.ts';
import { compatibility } from './compatibility.ts';
import { InputReader, type Input } from './projections.ts';
import { discoveryOrigin, scan, snapshot } from './discovery.ts';
import { contribute, getRound, granted, grantRevision, installationId, realm, setGrant, type Round } from './peer-network.ts';
import { Readers, type Projection } from './readers.ts';
import { checkOnTable, corresponds, fromModel, problemFor, type Problem } from './trial.ts';
import { trustedFeed, type CatalogOptions } from './updates.ts';

interface Dependencies {
  getDb(): VaultDatabase;
  active(): string | undefined;
  clock(): Date;
  confirm(passphrase:string): Promise<void>;
  options: CatalogOptions;
}
interface Local { demand:string; signal:string; definition:string; expires:string; held?:number }
interface Pending {
  round:Round; token:string; problem?:Problem;
  phase:{ type:'ask'; model?:ModelRef } | { type:'trial'; signal:Signal; definition:Definition };
}
const interrupted = () => new CatalogError('interrupted');
const keyFor = (p:Problem) => problemKey(p.signal,p.delimiter,p.task.fields);
const label = (d:{ labels:Record<string,string> }) => d.labels['zh-Hans'] ?? d.labels.en!;
const ttl = 5*60_000;
const maxFiles = 32;
const byteBudget = 16*1024*1024;

// Page by identifier so a whole collection of potentially large originals is never loaded at once.
function* tables(db:VaultDatabase, profile:string) {
  const entries = db.prepare(`SELECT i.source_id AS id, length(t.original) AS size
    FROM lm_measurement_inputs i JOIN lm_measurement_tables t ON t.source_id=i.source_id AND t.profile_id=i.profile_id
    WHERE i.profile_id=? AND i.kind='table' ORDER BY i.ordinal DESC LIMIT ?`).all(profile,maxFiles) as {id:string;size:number}[];
  const get = db.prepare('SELECT original FROM lm_measurement_tables WHERE profile_id=? AND source_id=?');
  let budget = byteBudget;
  for (const { id, size } of entries) {
    if ((budget -= size) < 0) break;
    const row = get.get(profile,id) as { original:Buffer } | undefined;
    if (row) yield row.original;
  }
}

function summary(def:Definition, id:string, points:Projection['points']): LocalResult {
  const sameTime = new Map<string,Projection['points'][number]>();
  for (const point of points) {
    const prior = sameTime.get(point.observedAt);
    if (prior && prior.value!==point.value) throw new Hold('inconsistent_local_values');
    sameTime.set(point.observedAt,point);
  }
  const latest = [...sameTime.values()].sort((a,b) => b.observedAt.localeCompare(a.observedAt)).slice(0,60);
  return { id, title:label(def), method:def.method, device:def.device, specimen:def.specimen, windowSeconds:def.windowSeconds,
    unit:def.value.type === 'quantity' ? def.value.unit : '', count:sameTime.size,
    latest:latest[0]!.value, recordedAs:latest[0]!.recordedAs,
    recent:latest.map(({observedAt,recordedAs,raw,rawUnit,value})=>({observedAt,recordedAs,raw,rawUnit,value})) };
}

function recipes(db:VaultDatabase, profile:string, scope:string, now:Date):Local[] {
  return db.prepare(`SELECT demand,signal,definition,expires,h.demand IS NOT NULL AS held FROM lm_local_recipes
    LEFT JOIN lm_local_recipe_holds h USING(profile_id,scope,demand)
    WHERE profile_id=? AND scope=? AND expires>? AND base=(SELECT digest FROM lm_catalog_releases
    WHERE version=(SELECT active FROM lm_catalog_control)) AND vocab IN (SELECT digest FROM lm_feedback_vocab)`)
    .all(profile,scope,now.toISOString()) as Local[];
}

function localBinding(row:Local) {
  try {
    const definition = definitionSchema.parse(JSON.parse(row.definition));
    const signal = signalSchema.parse(JSON.parse(row.signal));
    if (demandKey(signal)===row.demand) return {signal,definition};
  } catch { /* A malformed local entry may still be removed by its owner. */ }
}

// Reference bindings are assembled from signed metric, method and source dictionaries.
// Only observations with actual local evidence can produce a receipt.
function projectLocal(db:VaultDatabase, profile:string, signal:Signal, def:Definition,
  compare?:{ prior:Readers; next:Readers; observed:Set<string> }) {
  const inputs = db.prepare(`SELECT * FROM lm_measurement_inputs WHERE profile_id=? AND kind=?
    ORDER BY ordinal DESC LIMIT ?`).all(profile,signal.source,signal.source==='table' ? maxFiles : 4096) as Input[];
  const loader = new InputReader(db);
  // Tag sources in one pass through the production reader. The tags are
  // local only, and never replace the actual definition in a projection.
  const reader = new Readers({definitions:compare ? def.sources.map((src,i)=>({...def,id:String(i),sources:[src]})) : [def]});
  const points:Projection['points'] = [];
  for (const input of inputs) {
    const read = loader.read(input,reader);
    if (!read.points.length) continue;
    if (Object.keys(read.issues).length || read.points.some(p=>p.rawUnit!==signal.unit)) throw new Hold('inconsistent_source');
    if (compare) {
      for (const point of read.points) {
        compare.observed.add(point.definitionId);
        point.definitionId = def.id;
      }
      const before = loader.read(input,compare.prior).points;
      const after = loader.read(input,compare.next).points;
      const intact = new Set(after.map(p=>JSON.stringify(p)));
      if (after.length!==before.length+read.points.length || ![...before,...read.points].every(p=>intact.has(JSON.stringify(p)))) {
        throw new Hold('local_collision');
      }
    }
    points.push(...read.points);
    if (points.length>25000) throw new Hold('projection_limit');
  }
  if (!points.length) throw new Hold('no_data');
  return summary(def,demandKey(signal),points);
}

async function publicMatches(r:Round) {
  const {found} = await scan(r.db,r.profile,r.base.catalog.version,r.terms.body,r.alive);
  r.alive();
  const matching:Signal[] = [];
  for (const s of found.values()) {
    try { describePeer(r.terms.body,s); } catch { continue; }
    matching.push(s);
  }
  return matching;
}

// A v1 table layout names exactly one binding. Derive it only from the signed
// source, and only when the same vocabulary independently allows every role
// to be shared. A discriminator or other unrepresentable constraint fails
// strict layout validation and is never dropped to make the source fit.
function explicitBinding(r:Round,p:Problem) {
  if (r.terms.body.channel==='pilot') return;
  let sources:Definition['sources'];
  try { sources = describePeer(r.terms.body,p.signal).sources; } catch { return; }
  if (sources.length<=1) return;
  const matches:Signal[] = [];
  for (const src of sources) {
    if (src.type!=='table') continue;
    const {type,delimiter,decimal,...mapping} = src;
    const item = signalSchema.safeParse({...p.signal,layout:{delimiter,decimal,mapping}});
    if (!item.success || !corresponds(p,item.data) || mapping.column!==p.metricColumn) continue;
    try { describePeer(r.terms.body,item.data); } catch { continue; }
    matches.push(item.data);
  }
  if (matches.length===1) return matches[0];
}

function checkAll(r:Round, p:Problem | undefined, s:Signal) {
  describePeer(r.terms.body,s);
  if (!s.layout) {
    const base = r.base.catalog;
    const {definition:next,sources} = compile(base,r.terms.body,s);
    compatibility(base,next,s.unit,sources);
    const definition = { ...next,sources };
    const compare = { prior:new Readers(base), next:new Readers({ definitions:[...base.definitions.filter(d=>d.id!==next.id),next] }),
      observed:new Set<string>() };
    const preview = projectLocal(r.db,r.profile,s,definition,compare);
    // v1 cannot describe a subset of a vocabulary bundle on the wire.
    // A partial read remains useful locally, but gives neither a positive nor a negative vote.
    const complete = compare.observed.size===sources.length && (sources.length===1 || r.terms.body.channel==='pilot');
    return {definition:{...definition,sources:sources.filter((_,i)=>compare.observed.has(String(i)))},preview,complete};
  }
  if (!p) throw new Hold('missing_problem');
  // A single installation counts once. Every matching original in the bounded local window has to pass.
  let definition:Definition | undefined;
  const points:Projection['points'] = [];
  for (const bytes of tables(r.db,r.profile)) {
    const shape = problemFor(bytes,r.terms.body);
    if (!shape || keyFor(shape)!==keyFor(p)) continue;
    const check = checkOnTable(r.base.catalog,r.terms.body,shape,s,bytes);
    points.push(...check.points);
    definition = check.definition;
  }
  if (!definition || !points.length) throw new Hold('no_data');
  return { definition, preview:summary(definition,keyFor(p),points),complete:true };
}

export class Adaptation implements AdaptationService {
  private readonly deps:Dependencies;
  private pending?:Pending;
  private action?:AbortController;
  private background?:AbortController;
  private expiry?:NodeJS.Timeout;
  private cache?:{ db:VaultDatabase; key:string; results:AdaptationStatus };

  constructor(deps:Dependencies) { this.deps = deps; }

  cancel():void {
    this.cache = undefined;
    this.action?.abort();
    this.background?.abort();
    this.background = this.action = this.pending = undefined;
    clearTimeout(this.expiry);
  }

  private db(profile:string) {
    if (!profile || profile !== this.deps.active()) throw interrupted();
    return this.deps.getDb();
  }

  status(profile:string):AdaptationStatus {
    const db = this.db(profile);
    const scope = realm(this.deps.options);
    const enabled = granted(db,profile,scope);
    const rows = recipes(db,profile,scope,this.deps.clock());
    const key = JSON.stringify([profile,scope,enabled,rows,rows.length && snapshot(db,profile)]);
    if (this.cache?.db===db && this.cache.key===key) return structuredClone(this.cache.results);
    const local:LocalResult[] = [];
    const inactive:{id:string; title:string}[] = [];
    // Trial projections are disposable. A deleted original cannot linger in another index or an export.
    for (const row of rows) {
      const saved = localBinding(row);
      if (!saved || row.held) {
        inactive.push({id:row.demand,title:saved ? label(saved.definition) : '本机规则不可用'});
        continue;
      }
      try { local.push(projectLocal(db,profile,saved.signal,saved.definition)); }
      catch (error) {
        if (!(error instanceof Hold)) throw error;
        inactive.push({id:row.demand,title:label(saved.definition)});
      }
    }
    const results = { enabled, local, ...(inactive.length && {inactive}), ...(enabled && { installation:installationId(db,scope) }) };
    this.cache = {db,key,results};
    return structuredClone(results);
  }

  /** Atomic with catalog promotion. Never changes the profile's grant, lifetime or original data.
   * No network, cross-profile reads of source data or old receipts are involved.
   */
  reconcile(db:VaultDatabase, catalog:Catalog, digest:string):void {
    const scope = realm(this.deps.options);
    const rows = db.prepare(`SELECT profile_id,demand,signal,definition,expires FROM lm_local_recipes
      WHERE scope=? AND base=(SELECT digest FROM lm_catalog_releases WHERE version=(SELECT active FROM lm_catalog_control))`)
      .all(scope) as (Local & {profile_id:string})[];
    const discard = db.prepare('DELETE FROM lm_local_recipes WHERE profile_id=? AND scope=? AND demand=?');
    const keep = db.prepare('UPDATE lm_local_recipes SET base=?,expires=? WHERE profile_id=? AND scope=? AND demand=?');
    for (const row of rows) {
      const key = [row.profile_id,scope,row.demand];
      try {
        const signal = signalSchema.parse(JSON.parse(row.signal));
        const def = definitionSchema.parse(JSON.parse(row.definition));
        const merged = mergeBinding(catalog,def,signal.unit);
        if (merged.definition.id!==def.id || merged.definition.value.type!=='quantity' ||
          def.value.type!=='quantity' || merged.definition.value.unit!==def.value.unit) throw new Hold('identity_change');
        compatibility(catalog,merged.definition,signal.unit,def.sources);
      } catch { discard.run(...key); continue; }
      const expires = new Date(Math.min(Date.parse(row.expires),Date.parse(catalog.expiresAt))).toISOString();
      keep.run(digest,expires,...key);
    }
    db.prepare('DELETE FROM lm_local_recipes WHERE expires<=?').run(this.deps.clock().toISOString());
  }

  async consent(profile:string, enabled:boolean, passphrase?:string) {
    if (typeof enabled!=='boolean') throw new CatalogError('invalid');
    this.cancel();
    const db = this.db(profile);
    const permit = this.action = new AbortController();
    const scope = realm(this.deps.options);
    const revision = grantRevision(db,profile);
    if (enabled) await this.deps.confirm(passphrase ?? '');
    if (permit.signal.aborted || !db.open || db !== this.db(profile) || realm(this.deps.options)!==scope) throw interrupted();
    db.transaction(() => {
      if (enabled && revision!==grantRevision(db,profile)) throw interrupted();
      setGrant(db,profile,this.deps.options,enabled,this.deps.clock());
    }).immediate();
    this.action = undefined;
    if (enabled) void this.synchronize(profile).catch(() => {});
    return this.status(profile);
  }

  private async round(profile:string, controller:AbortController, allowOffline=false):Promise<Round> {
    const { options,clock } = this.deps;
    const db = this.db(profile);
    if (!trustedFeed(options) || !discoveryOrigin(options)) throw new CatalogError('unconfigured');
    const scope = realm(options);
    const revision = grantRevision(db,profile);
    const state = JSON.stringify(snapshot(db,profile));
    const until = clock().getTime() + ttl;
    const current = db.prepare('SELECT signed,digest FROM lm_catalog_releases WHERE version=(SELECT active FROM lm_catalog_control) AND installed_at IS NOT NULL')
      .get() as { signed:string; digest:string } | undefined;
    if (!current || current.digest !== fingerprint(current.signed)) throw new CatalogError('unconfigured');
    let pinned:Round | undefined;
    const alive = () => {
      if (controller.signal.aborted || !db.open || this.db(profile)!==db || clock().getTime()>=until ||
          realm(options)!==scope || JSON.stringify(snapshot(db,profile))!==state) throw interrupted();
      if (pinned) {
        checkPeerInputs(pinned.terms,pinned.base,clock());
        if (!db.prepare('SELECT 1 FROM lm_feedback_vocab WHERE channel=? AND digest=?')
          .get(pinned.base.catalog.channel,pinned.terms.digest)) throw interrupted();
      }
    };
    const catalog = await verifyCatalog(current.signed,options.publicKey!);
    alive();
    pinned = await getRound(db,profile,{ catalog,digest:current.digest },options,clock,controller.signal,alive,allowOffline);
    alive();
    if (grantRevision(db,profile)!==revision) throw interrupted();
    if (pinned.offline) return pinned;
    // Never even offer an invalid or competing mapping. Quarantine local trials if others found a conflict.
    const seen = new Map<string,Signal>();
    const blocked = new Set(pinned.pool.blocked);
    for (const s of pinned.pool.candidates) {
      try {
        const {sources} = describePeer(pinned.terms.body,s);
        if (catalog.channel!=='pilot' && sources.length!==1) continue;
      } catch { continue; }
      const key = demandKey(s);
      if (blocked.has(key)) continue;
      const prior = seen.get(key);
      if (prior && recipeKey(prior)!==recipeKey(s)) {
        seen.delete(key);
        blocked.add(key);
      } else seen.set(key,s);
    }
    pinned.pool.candidates = [...seen.values()];
    pinned.pool.blocked = [...blocked];
    // An unsigned pool can suspend a trial, never erase the user's decision.
    db.transaction(()=>{
      alive();
      for (const row of recipes(db,profile,scope,clock())) {
        if (blocked.has(row.demand)===Boolean(row.held)) continue;
        if (row.held) db.prepare('DELETE FROM lm_local_recipe_holds WHERE profile_id=? AND scope=? AND demand=?')
          .run(profile,scope,row.demand);
        else db.prepare('INSERT INTO lm_local_recipe_holds VALUES(?,?,?)').run(profile,scope,row.demand);
        appendAuditEvent(db,{profileId:profile,actor:'catalog',eventType:row.held?'LOCAL_RULE_RESUMED':'LOCAL_RULE_HELD',
          payload:{demand:row.demand,reason:'peer_conflict'}});
      }
    }).immediate();
    return pinned;
  }

  private *problems(r:Round) {
    const seen = new Set<string>();
    const released = new Readers(r.base.catalog);
    for (const bytes of tables(r.db,r.profile)) {
      const p = problemFor(bytes,r.terms.body);
      if (!p || seen.has(keyFor(p))) continue;
      seen.add(keyFor(p));
      if (released.table(bytes).points.some(x => normalizeHeader(x.matchedBy) === normalizeHeader(p.metricColumn))) continue;
      yield p;
    }
  }

  private remember(r:Round, problem:Problem | undefined, phase:Pending['phase']) {
    r.alive();
    const token = randomUUID();
    this.pending = { round:r, token, ...structuredClone({problem,phase}) };
    clearTimeout(this.expiry);
    this.expiry = setTimeout(() => { if (this.pending?.token === token) this.cancel(); },ttl);
    this.expiry.unref();
    return token;
  }

  private consume(profile:string,token:string,type:Pending['phase']['type']) {
    const p = this.pending;
    if (!p || p.round.profile!==profile || p.phase.type!==type || p.token!==token) throw interrupted();
    this.pending = undefined;
    clearTimeout(this.expiry);
    p.round.alive();
    if (p.round.grantRevision!==grantRevision(p.round.db,profile)) throw interrupted();
    return p;
  }

  private async trial(r:Round, p:Problem | undefined, signal:Signal, source:'host'|'peers'|'terms', tokens?:number,
    prior?:Definition):Promise<AdaptationResult> {
    r.alive();
    let check:ReturnType<typeof checkAll>;
    try { check = checkAll(r,p,signal); }
    catch {
      if (source === 'peers') await contribute(r,signal,'fail',this.deps.options,this.deps.clock);
      r.alive();
      return { state:source === 'host' ? 'invalid_proposal' : 'conflict', task:p?.task, tokens };
    }
    if (prior && check.definition.sources.every(src=>prior.sources.some(old=>isDeepStrictEqual(old,src)))) return {state:'covered'};
    const contribution = check.complete ? await contribute(r,signal,'pass',this.deps.options,this.deps.clock)
      : granted(r.db,r.profile,r.scope) ? 'unavailable' : 'off';
    const token = this.remember(r,p,{ type:'trial', signal, definition:check.definition });
    return { state:'trial', ...check.preview, token, signal, minimum:r.terms.body.peers!.minimum, source, contribution, tokens };
  }

  async prepare(profile:string, model?:ModelRef):Promise<AdaptationResult> {
    this.cancel();
    model = model && {...model};
    const r = await this.round(profile,this.action = new AbortController(),true);
    const active = recipes(r.db,profile,r.scope,this.deps.clock());
    const exact = new Set<string>();
    let covered = false;
    let unresolved:Problem | undefined;
    let blocked = false;
    for (const p of this.problems(r)) {
      const id = keyFor(p);
      const binding = explicitBinding(r,p);
      if (binding) exact.add(demandKey(p.signal));
      if (r.pool.blocked.includes(id)) { blocked = true; continue; }
      if (active.some(x => x.demand===id)) { covered = true; continue; }
      const match = r.pool.candidates.find(s => corresponds(p,s));
      if (binding && match && recipeKey(binding)!==recipeKey(match)) { blocked = true; continue; }
      const candidate = binding ?? match;
      if (candidate) {
        const result = await this.trial(r,p,candidate,match?'peers':'terms');
        if (result.state!=='conflict') return result;
        blocked = true;
        continue;
      }
      unresolved ??= p;
    }
    for (const signal of await publicMatches(r)) {
      const id = demandKey(signal);
      if (exact.has(id)) continue;
      if (r.pool.blocked.includes(id)) { blocked = true; continue; }
      const saved = active.find(x=>x.demand===id);
      const prior = saved && localBinding(saved)?.definition;
      if (prior && prior.sources.length===describePeer(r.terms.body,signal).sources.length) { covered = true; continue; }
      const shared = r.pool.candidates.some(s=>recipeKey(s)===recipeKey(signal));
      const result = await this.trial(r,undefined,signal,shared?'peers':'terms',undefined,prior);
      if (result.state==='covered') covered=true;
      else if (result.state==='conflict') blocked=true;
      else return result;
    }
    if (!unresolved) return { state:blocked ? 'conflict' : covered ? 'covered' : 'unsupported' };
    if (r.offline) throw new CatalogError('network');
    const p = unresolved;
    const title = label(r.terms.body.markers.find(m => m.id===p.signal.marker)!);
    const token = this.remember(r,p,{ type:'ask',model });
    return { state:'ask', token, model, title, task:p.task, enabled:granted(r.db,profile,r.scope) };
  }

  async solve(profile:string, token:string, host:HostAdapter):Promise<AdaptationResult> {
    const {round:r, problem:p, phase} = this.consume(profile,token,'ask');
    if (phase.type!=='ask' || !phase.model || !p) throw new CatalogError('unconfigured');
    const expected = phase.model;
    // Recheck the shared pool just before spending credits, including proposals received while the sheet was open.
    const live = await this.round(profile,this.action!);
    r.alive();
    if (live.pool.blocked.includes(keyFor(p))) return { state:'conflict' };
    const match = live.pool.candidates.find(s => corresponds(p,s));
    if (match) return this.trial(live,p,match,'peers');
    const current = host.selection();
    if (!current || expected.provider!==current.provider || expected.model!==current.model) throw interrupted();
    r.alive();
    if (r.grantRevision!==grantRevision(r.db,profile)) throw interrupted();
    const answer = await host.solve(taskText(p.task),expected,r.cancel);
    r.alive();
    if(answer.truncated)return {state:'incomplete',tokens:answer.tokens};
    let signal:Signal;
    try { signal = fromModel(p,answer.text); }
    catch (e) {
      const kind = e instanceof Hold ? e.message : undefined;
      return { state:kind==='needs_reader'||kind==='insufficient' ? kind : 'invalid_proposal', task:p.task, tokens:answer.tokens };
    }
    return this.trial(live,p,signal,'host',answer.tokens);
  }

  use(profile:string, token:string):void {
    const {round:r, phase} = this.consume(profile,token,'trial');
    if (phase.type!=='trial') throw interrupted();
    this.cache = undefined;
    const id = demandKey(phase.signal);
    const expires = new Date(Math.min(Date.parse(r.terms.body.expiresAt),Date.parse(r.base.catalog.expiresAt))).toISOString();
    r.db.transaction(() => {
      r.alive();
      if (r.grantRevision!==grantRevision(r.db,profile)) throw interrupted();
      r.db.prepare('INSERT OR REPLACE INTO lm_local_recipes VALUES(?,?,?,?,?,?,?,?)').run(
        profile,r.scope,id,r.base.digest,r.terms.digest,JSON.stringify(phase.signal),JSON.stringify(phase.definition),expires);
      appendAuditEvent(r.db,{ profileId:profile, actor:'user', eventType:'LOCAL_RULE_ENABLED',payload:{ demand:id,expires } });
    }).immediate();
  }

  undo(profile:string, id:string):void {
    this.cancel();
    const db = this.db(profile);
    db.transaction(() => {
      const deleted = db.prepare('DELETE FROM lm_local_recipes WHERE profile_id=? AND scope=? AND demand=?')
        .run(profile,realm(this.deps.options),id).changes;
      if (!deleted) throw interrupted();
      appendAuditEvent(db,{ profileId:profile, actor:'user', eventType:'LOCAL_RULE_REMOVED',payload:{ demand:id } });
    }).immediate();
  }

  /** A scheduled update can check a local match. There is intentionally no model or local activation capability here. */
  async synchronize(profile:string):Promise<void> {
    const db = this.db(profile);
    if (this.background || this.pending || !granted(db,profile,realm(this.deps.options))) return;
    const controller = this.background = new AbortController();
    try {
      const r = await this.round(profile,controller);
      const stored = recipes(db,profile,r.scope,this.deps.clock());
      let multiple = false;
      for (const signal of await publicMatches(r)) {
        if (r.pool.blocked.includes(demandKey(signal))) continue;
        if (r.terms.body.channel!=='pilot' && describePeer(r.terms.body,signal).sources.length>1) {
          multiple=true;
          continue;
        }
        const shared = r.pool.candidates.some(s=>recipeKey(s)===recipeKey(signal));
        let valid = true;
        try { if (!checkAll(r,undefined,signal).complete) continue; } catch { valid = false; }
        if (valid || shared) await contribute(r,signal,valid?'pass':'fail',this.deps.options,this.deps.clock);
        await yieldToHost();
        r.alive();
      }
      if (!multiple && !stored.length && !r.pool.candidates.length) return;
      for (const p of this.problems(r)) {
        if (r.pool.blocked.includes(keyFor(p))) continue;
        const peer = r.pool.candidates.find(s => corresponds(p,s));
        const binding = explicitBinding(r,p);
        if (binding && peer && recipeKey(binding)!==recipeKey(peer)) continue;
        const saved = stored.find(row => row.demand === keyFor(p));
        const signals = new Map<string,Signal>();
        if (peer) signals.set(recipeKey(peer),peer);
        if (binding) signals.set(recipeKey(binding),binding);
        if (saved) {
          const local = localBinding(saved)?.signal;
          if (local) signals.set(recipeKey(local),local);
        }
        for (const signal of signals.values()) {
          await yieldToHost();
          r.alive();
          let valid = true;
          try { checkAll(r,p,signal); } catch { valid = false; }
          if (!valid && (!peer || recipeKey(peer)!==recipeKey(signal))) continue;
          await contribute(r,signal,valid?'pass':'fail',this.deps.options,this.deps.clock);
        }
      }
    } finally { if (this.background === controller) this.background = undefined; }
  }
}
