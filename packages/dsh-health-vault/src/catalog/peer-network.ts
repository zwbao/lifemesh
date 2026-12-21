/** User consent is scoped to this vault profile, channel, pins, origin and contribution protocol. */
import { createPrivateKey, createPublicKey, generateKeyPairSync } from 'node:crypto';
import { CatalogError } from '@lifemesh/dsh-health-core/catalog';
import { fingerprint, type Signal } from '@lifemesh/dsh-health-core/catalog/discovery';
import { attest, checkPeerInputs, demandKey, poolSchema, recipeKey, utcDay, type PeerBase, type Pool,
  type PublicTerms, type Receipt } from '@lifemesh/dsh-health-core/catalog/peers';
import type { VaultDatabase } from '../database.ts';
import { appendAuditEvent } from '../repos/audit.ts';
import { cachedTerms, discoveryOrigin, publicTerms } from './discovery.ts';
import { download, type CatalogOptions } from './updates.ts';

export interface Round {
  db: VaultDatabase; terms: PublicTerms; base: PeerBase; pool: Pool; scope: string; profile: string;
  origin: string; cancel: AbortSignal; alive: () => void;
  grantRevision:number; offline?: boolean;
}

export function realm(opts: CatalogOptions) {
  return fingerprint(JSON.stringify(['peer-check-v1', discoveryOrigin(opts), opts.discoveryPublicKey, opts.publicKey, opts.channel ?? 'stable']));
}
export function granted(db: VaultDatabase, profile: string, scope: string) {
  return !!db.prepare('SELECT 1 FROM lm_peer_grants WHERE profile_id=? AND scope=?').get(profile,scope);
}

/** The audit sequence also changes on revoke followed immediately by a fresh grant. */
export function grantRevision(db:VaultDatabase, profile:string) {
  const row = db.prepare(`SELECT seq_id FROM audit_event_log WHERE profile_id=? AND
    event_type IN ('PEER_CHECKS_ENABLED','PEER_CHECKS_DISABLED') ORDER BY seq_id DESC LIMIT 1`).get(profile) as {seq_id:number}|undefined;
  return row?.seq_id ?? 0;
}

function identity(db:VaultDatabase, scope:string) {
  return db.transaction(() => {
    const record = db.prepare('SELECT private_key FROM lm_peer_identity WHERE scope=?').get(scope) as {private_key:Buffer} | undefined;
    if (record) return createPrivateKey({ key:record.private_key, format:'der', type:'pkcs8' });
    const key = generateKeyPairSync('ed25519').privateKey;
    const bytes = key.export({ format:'der', type:'pkcs8' });
    try { db.prepare('INSERT INTO lm_peer_identity(scope,private_key) VALUES(?,?)').run(scope,bytes); }
    finally { bytes.fill(0); }
    return key;
  }).immediate();
}

export function installationId(db: VaultDatabase, scope: string) {
  return createPublicKey(identity(db,scope)).export({ format:'jwk' }).x;
}

export function setGrant(db: VaultDatabase, profile: string, opts: CatalogOptions, allow: boolean, now: Date) {
  const scope = realm(opts);
  const origin = discoveryOrigin(opts);
  if (!origin && allow) throw new CatalogError('unconfigured');
  return db.transaction(() => {
    db.prepare('DELETE FROM lm_peer_grants WHERE profile_id=?').run(profile);
    if (allow) db.prepare('INSERT INTO lm_peer_grants VALUES(?,?,?)').run(profile,scope,now.toISOString());
    appendAuditEvent(db,{profileId:profile,actor:'user',eventType:allow ? 'PEER_CHECKS_ENABLED' : 'PEER_CHECKS_DISABLED',
      payload:{origin,scope,protocol:1}});
    // One signing identity per installation vault and authority, shared across the family profiles.
    if (allow) installationId(db,scope);
  }).immediate();
}

function parsePool(text:string):Pool {
  try {
    const raw = JSON.parse(text);
    const result = poolSchema.safeParse(raw);
    if (result.success) return result.data;
    // Preserve the envelope, count limits and block list exactly. A malformed
    // declaration has no authority over other, independently valid candidates.
    const rejected = new Set<number>();
    for (const { path } of result.error.issues) {
      if (path[0]!=='candidates' || typeof path[1]!=='number') throw new CatalogError('invalid');
      rejected.add(path[1]);
    }
    return poolSchema.parse({...raw,candidates:raw.candidates.filter((_:unknown,index:number)=>!rejected.has(index))});
  } catch { throw new CatalogError('invalid'); }
}

export async function getRound(db: VaultDatabase, profile: string, base: PeerBase, opts: CatalogOptions, clock: () => Date,
  cancel: AbortSignal, alive: () => void, allowOffline = false): Promise<Round> {
  const origin = discoveryOrigin(opts);
  if (!origin) throw new CatalogError('unconfigured');
  const scope = realm(opts);
  const revision = grantRevision(db,profile);
  let terms:PublicTerms, text:string;
  try {
    terms = await publicTerms(db,opts,origin,clock,cancel,alive);
    checkPeerInputs(terms,base,clock());
    text = await download({ url:origin + '/v1/candidates', publicKey:opts.discoveryPublicKey,
      accept:'application/json', fetchImpl:opts.fetchImpl }, cancel);
  } catch (error) {
    if (!allowOffline || !(error instanceof CatalogError) || error.code!=='network') throw error;
    alive();
    terms = await cachedTerms(db,opts,origin,clock());
    alive();
    checkPeerInputs(terms,base,clock());
    const blocked = db.prepare('SELECT demand FROM lm_local_recipe_holds WHERE profile_id=? AND scope=?')
      .pluck().all(profile,scope) as string[];
    const pool:Pool = {schema:1,base:base.digest,vocabulary:terms.digest,candidates:[],blocked};
    return {db,profile,terms,base,pool,scope,origin,cancel,alive,grantRevision:revision,offline:true};
  }
  alive();
  const pool = parsePool(text);
  if (pool.base !== base.digest || pool.vocabulary !== terms.digest) throw new CatalogError('conflict');
  return { db, profile, terms, base, pool, scope, origin, cancel, alive, grantRevision:revision };
}

export type ReceiptState = 'off' | 'sent' | 'already' | 'unavailable' | 'not_enrolled';
export async function contribute(round: Round, signal: Signal, verdict: Receipt['verdict'], opts: CatalogOptions,
  clock: () => Date): Promise<ReceiptState> {
  const { db, profile, terms, base, scope, origin, cancel, alive } = round;
  alive();
  if (round.offline) return 'unavailable';
  if (!granted(db,profile,scope) || round.grantRevision!==grantRevision(db,profile)) return 'off';
  const now = clock();
  const policy = checkPeerInputs(terms,base,now);
  const key = identity(db,scope);
  const installation = createPublicKey(key).export({format:'jwk'}).x!;
  if (policy.installations && !policy.installations.includes(installation)) return 'not_enrolled';
  const evidence = fingerprint(JSON.stringify([base.digest,terms.digest,recipeKey(signal),verdict]));
  db.prepare('DELETE FROM lm_peer_sent WHERE until_day<=?').run(utcDay(now));
  if (db.prepare('SELECT 1 FROM lm_peer_sent WHERE scope=? AND evidence=?').get(scope,evidence)) return 'already';
  const proof = await attest({ schema:1, reader:1, day:utcDay(now), vocabulary:terms.digest, base:base.digest, signal, verdict },key);
  alive();
  if (!granted(db,profile,scope) || round.grantRevision!==grantRevision(db,profile) || realm(opts)!==scope) return 'off';
  const body = JSON.stringify({installation,proof});
  try {
    const response = await (opts.fetchImpl ?? fetch)(origin + '/v1/checks', {
      method:'POST', headers:{'content-type':'application/json'}, body, redirect:'error', credentials:'omit',
      referrerPolicy:'no-referrer', cache:'no-store', signal:AbortSignal.any([cancel,AbortSignal.timeout(12000)]),
    });
    await response.body?.cancel();
    if (response.status !== 204) return 'unavailable';
  } catch { return 'unavailable'; }
  alive();
  db.transaction(() => {
    db.prepare('INSERT OR REPLACE INTO lm_peer_sent VALUES(?,?,?)').run(scope,evidence,utcDay(now)+30);
    appendAuditEvent(db,{profileId:profile,actor:'catalog',eventType:'PEER_CHECK_SENT',
      payload:{ origin, demand:demandKey(signal), verdict, version:base.catalog.version }});
  }).immediate();
  return 'sent';
}
