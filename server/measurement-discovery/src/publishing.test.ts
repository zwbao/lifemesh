import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, describe, expect, it } from 'vitest';
import { signCatalog } from '@lifemesh/dsh-health-core/catalog';
import { signVocabulary, type Signal } from '@lifemesh/dsh-health-core/catalog/discovery';
import { attest, demandKey, utcDay } from '@lifemesh/dsh-health-core/catalog/peers';
import { Counter, loadVocabulary } from './collector.ts';
import { loadBase } from './consensus.ts';
import { keyId, read, write } from './files.ts';
import { dictionary, initial, now, signal, signer } from './fixtures.test-support.ts';

const cleanup: (() => void)[] = [];
afterEach(() => { while (cleanup.length) cleanup.pop()!(); });
const table: Signal = { marker:'qz', context:'example.c', source:'table', unit:'mg/dL' };
const fhir: Signal = { ...table, source:'fhir', unit:'g/L' };
const feature: Signal = { marker:'qz', context:'example.platform', source:'feature', unit:'a.u.' };

async function publication(channel = 'pilot') {
  const root = mkdtempSync(join(tmpdir(), 'lm-publish-'));
  const file = join(root,'db'), feed = join(root,'catalog.jws');
  const author = signer(), publisher = signer();
  const keys = Array.from({length:channel === 'pilot' ? 3 : 10}, () => signer());
  const peers = { minimum:keys.length, installations:keys.map(keyId) };
  const v = await loadVocabulary(await signVocabulary({...dictionary,channel,peers},author),keyId(author),channel,now);
  const token = await signCatalog({...initial, channel},publisher);
  write(feed,token);
  const base = await loadBase(token,keyId(publisher),channel,now);
  const counter = new Counter(file);
  counter.activate(v);
  cleanup.push(() => { counter.close(); rmSync(root,{recursive:true,force:true}); });
  const quorum = async (rule:Signal,count=keys.length,time=now) => {
    for (const key of keys.slice(0,count)) {
      const proof = await attest({ schema:1, reader:1, day:utcDay(time), base:base.digest, vocabulary:v.digest,
        signal:rule, verdict:'pass' },key);
      await counter.peers.submit({installation:keyId(key),proof},v,base,time);
    }
  };
  return { file, feed, token, base, v, counter, publisher, quorum,
    publish:() => counter.peers.advance(v,base,publisher,feed,now),
    load:() => loadBase(read(feed),keyId(publisher),channel,now) };
}

describe('scope of automatic publication', () => {
  it('does not infer the two missing source/unit combinations and still publishes unrelated checks', async () => {
    const r = await publication();
    await r.quorum(table);
    await r.quorum(fhir);
    await r.quorum(feature);
    expect(await r.publish()).toMatchObject({applied:2, blocked:1});
    const added = (await r.load()).catalog.definitions.slice(initial.definitions.length);
    expect(added.find(d=>d.method==='platform-b')).toBeDefined();
    const lab = added.find(d=>d.method==='assay-c')!;
    expect(lab.sources).toHaveLength(1);
    expect(lab.value).toMatchObject({allowedUnits:[lab.sources[0]!.type==='table' ? table.unit : fhir.unit]});
  });

  it('permits the complete matrix when each binding has its own quorum', async () => {
    const r = await publication();
    for (const rule of [table,fhir,{...table,unit:fhir.unit},{...fhir,unit:table.unit}]) await r.quorum(rule);
    expect(await r.publish()).toMatchObject({applied:4, blocked:0});
    const lab = (await r.load()).catalog.definitions.find(d=>d.method==='assay-c')!;
    expect(lab.sources).toHaveLength(2);
    expect(lab.value).toMatchObject({allowedUnits:expect.arrayContaining([table.unit,fhir.unit])});
  });

  it('keeps ambiguous v1 bundles out of the admitted channel', async () => {
    const r = await publication('stable');
    await expect(r.quorum(signal)).rejects.toThrow('ambiguous_binding');
    await r.quorum(feature);
    expect(await r.publish()).toMatchObject({applied:1, blocked:0});
  });

  it('uses the signed threshold even if the in-memory policy changes before publication',async()=>{
    const r = await publication('stable');
    await r.quorum(feature,9);
    r.v.body.peers!.minimum=9;
    expect(await r.publish()).toMatchObject({applied:0,waiting:1});
    expect(read(r.feed)).toBe(r.token);
  });

  it('stops publication if the policy expires before the release is committed',async()=>{
    const r = await publication();
    await r.quorum(feature);
    const expired=()=>new Date(r.v.body.expiresAt);
    await expect(r.counter.peers.advance(r.v,r.base,r.publisher,r.feed,now,expired)).rejects.toThrow('expired');
    expect(read(r.feed)).toBe(r.token);
  });

  it('counts a new signed check after the previous window expires even before scheduled cleanup',async()=>{
    const r = await publication();
    await r.quorum(feature,1);
    const fresh=new Date(+now+30*86400_000);
    await r.quorum(feature,3,fresh);
    expect(await r.counter.peers.advance(r.v,r.base,r.publisher,r.feed,fresh)).toMatchObject({applied:1,waiting:0});
  });

  it('refuses to count or reissue a previous feed after restart even with still valid signatures',async () => {
    const r = await publication();
    await r.quorum(feature);
    await r.publish();
    writeFileSync(r.feed,r.token);
    const restarted = new Counter(r.file);
    try {
      await expect(restarted.peers.advance(r.v,r.base,r.publisher,r.feed,now)).rejects.toThrow('stale_inputs');
      expect(() => restarted.peers.pool(r.v,r.base,now)).toThrow('stale_inputs');
      await expect(r.quorum(table)).rejects.toThrow('stale_inputs');
      expect(read(r.feed)).toBe(r.token);
    } finally { restarted.close(); }
  });

  it('quarantines a malformed stored declaration without suppressing a different approved demand', async () => {
    const r = await publication();
    await r.quorum(table);
    await r.quorum(feature);
    const store = new DatabaseSync(r.file);
    try { store.prepare("UPDATE receipts SET signal='{' WHERE demand=?").run(demandKey(table)); }
    finally { store.close(); }
    expect(r.counter.peers.pool(r.v,r.base,now)).toMatchObject({candidates:[feature],blocked:[demandKey(table)]});
    expect(await r.publish()).toMatchObject({applied:1,blocked:1});
    expect((await r.load()).catalog.definitions.at(-1)?.method).toBe('platform-b');
  });
});
