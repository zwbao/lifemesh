import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, describe, expect, it } from 'vitest';
import { signCatalog, verifyCatalog } from '@lifemesh/dsh-health-core/catalog';
import { parseVocabulary, signVocabulary, type Signal } from '@lifemesh/dsh-health-core/catalog/discovery';
import { attest, checkReceipt, demandKey, utcDay, type Receipt } from '@lifemesh/dsh-health-core/catalog/peers';
import { Readers } from '@lifemesh/dsh-health-vault/catalog/readers';
import { collector, Counter, DAY, loadVocabulary } from './collector.ts';
import { dictionary, fixture, now, signal, signer } from './fixtures.test-support.ts';
import { loadBase } from './consensus.ts';
import { keyId, read, write } from './files.ts';

const mapping = { time:'recorded_utc', column:'walk_total', unitColumn:'count_unit', methodColumn:'algorithm', deviceColumn:'model_code' };
const rule:Signal = { ...signal, layout:{ delimiter:';', decimal:'.', mapping } };
const cleanup:(()=>void)[] = [];
afterEach(() => { while (cleanup.length) cleanup.pop()!(); });

async function round() {
  const f = await fixture();
  const dir = mkdtempSync(join(tmpdir(),'lm-peer-'));
  const db = join(dir,'c.db'), feed = join(dir,'catalog.jws');
  const c = new Counter(db);
  cleanup.push(() => { c.close(); rmSync(dir,{recursive:true,force:true}); });
  write(feed,f.token);
  const app = collector(c,f.v,()=>now, async () => f.base);
  const vote = async (key = signer(), patch:Partial<Receipt> = {}) => ({
    installation:keyId(key),
    proof:await attest({ schema:1, reader:1, signal:rule, day:utcDay(now), base:f.base.digest, vocabulary:f.v.digest, verdict:'pass', ...patch },key),
  });
  const post = async (v:unknown, path='/v1/checks',extra={}) => (await app.request(path,
    {method:'POST',headers:{'content-type':'application/json',...extra},body:JSON.stringify(v)})).status;
  const advance = (time=now) => c.peers.advance(f.v,f.base,f.publisher,feed,time);
  const pool = () => c.peers.pool(f.v,f.base,now);
  const quorum = async () => { for (let n=0;n<3;n++) expect(await post(await vote())).toBe(204); };
  return { ...f, vote, post, pool, advance, feed, db, c, app, quorum };
}

describe('installation-verified rule publication', () => {
  it('keeps statistics out of the quorum, counts one key once, serves only the public binding and publishes at three',async () => {
    const r = await round();
    for (let n=0;n<12;n++) expect(await r.post(r.report(),'/v1/reports')).toBe(204);
    expect(r.pool().candidates).toEqual([]);
    expect((await r.advance()).applied).toBe(0);
    const first = signer();
    const original = await r.vote(first);
    const codes = await Promise.all(Array.from({length:8},()=>r.post(original)));
    expect(new Set(codes)).toEqual(new Set([204]));
    expect(await r.post(await r.vote(first,{day:utcDay(now)-1}))).toBe(204);
    expect(await r.post(await r.vote())).toBe(204);
    expect(await r.advance()).toEqual({ version:1, waiting:1, applied:0, blocked:0 });
    expect(read(r.feed)).toBe(r.token);
    const pool = await (await r.app.request('/v1/candidates')).json();
    expect(pool).toEqual({schema:1,vocabulary:r.v.digest,base:r.base.digest,candidates:[rule],blocked:[]});
    expect(JSON.stringify(pool)).not.toContain(original.installation);
    expect(await r.post(await r.vote())).toBe(204);
    expect(await r.advance()).toEqual({ version:2, applied:1, waiting:0, blocked:0 });
    expect(read(r.feed+'.'+r.base.digest+'.bak')).toBe(r.token);
    const next = await verifyCatalog(read(r.feed),r.base.publicKey);
    expect(next.definitions.slice(0,-1)).toEqual(r.base.catalog.definitions);
    expect(next.review.reference).toMatch(/^peers-v1-/);
    const table = readFileSync(new URL('../../../examples/discovery/host/next.csv',import.meta.url));
    expect(new Readers(next).table(table).points.map(x=>x.value)).toEqual([97]);
    await expect(r.advance()).rejects.toThrow('stale_inputs');
  });

  it('blocks a rule when one installation reports a failed read even after three successes',async () => {
    const r = await round();
    expect(await r.post(await r.vote(undefined,{verdict:'fail'}))).toBe(400);
    await r.quorum();
    expect(await r.post(await r.vote(undefined,{verdict:'fail'}))).toBe(204);
    expect(r.pool().blocked).toEqual([demandKey(rule)]);
    expect(r.pool().candidates).toHaveLength(0);
    expect(await r.advance()).toMatchObject({version:1,applied:0,blocked:1});
  });

  it('quarantines disagreement on role assignment or decimal conventions for the same demand',async () => {
    const r = await round();
    await r.quorum();
    const alternate = {...rule,layout:{...rule.layout!, decimal:',' as const}};
    expect(demandKey(rule)).toBe(demandKey(alternate));
    expect(await r.post(await r.vote(undefined,{signal:alternate}))).toBe(204);
    expect((await r.advance()).blocked).toBe(1);
    expect(read(r.feed)).toBe(r.token);
  });

  it('rejects unbound inputs, personal headers, altered signatures, future and expired receipts',async () => {
    const r = await round();
    const proof = await r.vote();
    for (const patch of [{ day:utcDay(now)-30 }, {day:utcDay(now)+1}, {base:'0'.repeat(64)}, {vocabulary:'1'.repeat(64)},
      { signal:{...signal, source:'fhir' as const} },{ signal:{...rule, unit:'%'} },{signal:{...rule,layout:{...rule.layout!,mapping:{...mapping, time:'private_note'}}}}]) {
      expect(await r.post(await r.vote(undefined,patch))).toBe(400);
    }
    expect(await r.post({...proof, installation:keyId(signer())})).toBe(400);
    expect(await r.post({...proof,filename:'PRIVATE'})).toBe(400);
    expect(await r.post(proof,'/v1/checks',{origin:'https://cross.invalid'})).toBe(400);
    expect(await r.post({data:'x'.repeat(5800)})).toBe(413);
    expect(await r.post(r.report({layout:rule.layout}),'/v1/reports')).toBe(400);
    expect(r.pool().candidates).toHaveLength(0);
  });

  it('fails closed on unauthorized keys, too small a release policy or conflicting pins',async () => {
    const r = await round();
    expect(()=>parseVocabulary({...dictionary,channel:'stable'})).toThrow();
    const keys = Array.from({length:10},()=>signer());
    const installations = keys.map(keyId);
    expect(()=>parseVocabulary({...dictionary,channel:'stable',peers:{minimum:3,installations}})).toThrow();
    expect(()=>parseVocabulary({...dictionary,peers:{minimum:3, installations:[installations[0],...installations]}})).toThrow();
    expect(parseVocabulary({...dictionary,channel:'stable',peers:{minimum:10,installations}}).peers?.minimum).toBe(10);
    const restricted = await loadVocabulary(await signVocabulary({...dictionary,peers:{minimum:3,installations}},r.author),keyId(r.author),'pilot',now);
    await expect(checkReceipt(await r.vote(undefined,{vocabulary:restricted.digest}),restricted,r.base,now)).rejects.toThrow('unregistered_installation');
    await expect(checkReceipt(await r.vote(keys[0],{vocabulary:restricted.digest}),restricted,r.base,now)).resolves.toHaveProperty('demand',demandKey(rule));
    await expect(r.c.peers.advance(r.v,r.base,signer(),r.feed,now)).rejects.toThrow('wrong_publisher');
    writeFileSync(r.feed,'changed');
    await expect(r.advance()).rejects.toThrow('stale_inputs');
  });

  it('automatically publishes at ten admitted keys on the non-pilot channel, including a fresh signer process',async()=>{
    const r = await round();
    const keys = Array.from({length:10},()=>signer());
    const installations = keys.map(keyId);
    const channel = 'stable';
    const v = await loadVocabulary(await signVocabulary({...dictionary,channel,peers:{minimum:10,installations}},r.author),
      keyId(r.author),channel,now);
    const token = await signCatalog({...r.base.catalog,channel},r.publisher);
    const base = await loadBase(token,r.base.publicKey,channel,now);
    writeFileSync(r.feed,token);
    r.c.activate(v);
    const sender = new Counter(r.db);
    try {
      const submit = async(key=signer())=>r.c.peers.submit(await r.vote(key,{base:base.digest,vocabulary:v.digest}),v,base,now);
      const advance = () => sender.peers.advance(v,base,r.publisher,r.feed,now);
      await expect(submit()).rejects.toThrow('unregistered_installation');
      for (const key of keys.slice(0,9)) await submit(key);
      await submit(keys[0]);
      expect(await advance()).toMatchObject({version:1,waiting:1,applied:0});
      await submit(keys[9]);
      expect(await advance()).toMatchObject({version:2,waiting:0,applied:1});
      const signed = read(r.feed);
      const next = await verifyCatalog(signed,r.base.publicKey);
      expect(next.review.summary).toContain('>= 10');
      expect(installations.some(k=>JSON.stringify(next).includes(k))).toBe(false);
    } finally { sender.close(); }
  });

  it('carries a recipe through an unrelated update but requires three fresh checks against the new release',async()=>{
    const r = await round();
    for (let i=0;i<2;i++) expect(await r.post(await r.vote())).toBe(204);
    const other:Signal = {marker:'qz',source:'feature',context:'example.platform',unit:'a.u.'};
    for (let i=0;i<3;i++) expect(await r.post(await r.vote(undefined,{signal:other}))).toBe(204);
    expect(await r.advance()).toMatchObject({version:2,applied:1,waiting:1});
    const base = await loadBase(read(r.feed),r.base.publicKey,'pilot',now);
    const {peers} = r.c;
    expect(peers.pool(r.v,base,now).candidates).toEqual([rule]);
    const fresh = async () => peers.submit(await r.vote(undefined,{base:base.digest}),r.v,base,now);
    await fresh();
    const advance = () => peers.advance(r.v,base,r.publisher,r.feed,now);
    expect(await advance()).toMatchObject({version:2,applied:0,waiting:1});
    await fresh();
    await fresh();
    expect(await advance()).toMatchObject({version:3,applied:1,waiting:0});
    const next = await loadBase(read(r.feed),r.base.publicKey,'pilot',now);
    expect(peers.pool(r.v,next,now).candidates).toEqual([]);
  });

  it('publishes multilingual tables and two compatible representations of one new method together',async()=>{
    const r = await round();
    for (const patch of [signal, {marker:'qz',source:'fhir',context:'example.c',unit:'mg/dL'},
      {marker:'qz',source:'table',context:'example.c',unit:'mg/dL'}] as Signal[]) {
      for (let i=0;i<3;i++) expect(await r.post(await r.vote(undefined,{signal:patch}))).toBe(204);
    }
    expect(await r.advance()).toMatchObject({version:2,applied:3,blocked:0});
    const base = await loadBase(read(r.feed),r.base.publicKey,'pilot',now);
    const added = base.catalog.definitions.slice(r.base.catalog.definitions.length);
    expect(added.length).toBe(2);
    expect(added.find(d=>d.method==='assay-c')?.sources.length).toBe(2);
    expect(added.find(d=>d.method==='pedometer')?.sources.length).toBe(3);
    expect(r.c.peers.pool(r.v,base,now).candidates).toEqual([]);
  });

  it('revalidates the stored proofs at signing and forgets aged evidence',async () => {
    const r = await round();
    await r.quorum();
    const client = new DatabaseSync(r.db);
    try { client.exec("UPDATE receipts SET proof='invalid'"); } finally { client.close(); }
    expect(await r.advance()).toMatchObject({applied:0,blocked:1});
    expect(await r.advance(new Date(+now+DAY*30))).toMatchObject({applied:0,blocked:0,waiting:0});
    expect(r.pool().candidates).toEqual([]);
  });
});
