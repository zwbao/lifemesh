import { generateKeyPairSync, randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { dataPaths, ensureDataDirs } from '@lifemesh/dsh-health-core/host';
import { parseCatalog, signCatalog } from '@lifemesh/dsh-health-core/catalog';
import { demandKey, type Pool } from '@lifemesh/dsh-health-core/catalog/peers';
import { fingerprint, parseVocabulary, signVocabulary, type Signal } from '@lifemesh/dsh-health-core/catalog/discovery';
import { memorySecretStore } from '../keychain.ts';
import { VaultService } from '../service.ts';
import type { CatalogOptions } from './updates.ts';

const read = (name:string) => JSON.parse(readFileSync(new URL('../../../../examples/'+name,import.meta.url),'utf8'));
const release = parseCatalog(read('measurements/catalog.json'));
const dictionary = parseVocabulary(read('discovery/vocabulary.json'));
const signal:Signal = { marker:'steps', source:'table', context:'clip.60s', unit:'{steps}',layout:{
  delimiter:';',decimal:'.',mapping:{time:'recorded_utc',column:'walk_total',unitColumn:'count_unit',methodColumn:'algorithm',deviceColumn:'model_code'},
} };
const custom = Buffer.from('recorded_utc;walk_total;algorithm;model_code;count_unit\n2026-06-04T07:30:00Z;19;pedometer;demo-clip;{steps}');
const aliases = [
  'at,step_count,method,device,unit\n2026-04-01T10:00:00Z,117,pedometer,demo-clip,{steps}',
  '记录时间,计步数,方法,设备,单位\n2026-04-01T11:00:00Z,88,pedometer,demo-clip,{steps}',
  'Zeit;Schritte;Methode;Gerät;Einheit\n2026-04-01T12:00:00Z;53;pedometer;demo-clip;{steps}',
].map(s=>Buffer.from(s));
const cleanup: (()=>Promise<unknown>)[] = [];
afterEach(async()=>{ while(cleanup.length) await cleanup.pop()!(); });

async function local(channel='pilot') {
  const { privateKey,publicKey } = generateKeyPairSync('ed25519');
  const pin = publicKey.export({format:'jwk'}).x!;
  const pass = randomUUID();
  const root = await mkdtemp(join(tmpdir(),'lm-peer-client-'));
  cleanup.push(()=>rm(root,{recursive:true,force:true,maxRetries:3}));
  const paths = dataPaths(root);
  await ensureDataDirs(paths);
  const peers = channel==='pilot' ? dictionary.peers : {minimum:10,installations:Array.from({length:10},()=>
    generateKeyPairSync('ed25519').publicKey.export({format:'jwk'}).x!)};
  const state = {
    now:new Date('2026-09-01T00:00:00Z'), offline:false,
    catalog:await signCatalog({...release,channel},privateKey),terms:await signVocabulary({...dictionary,channel,peers},privateKey),
  };
  const pool:Pool = { schema:1,base:fingerprint(state.catalog),vocabulary:fingerprint(state.terms),candidates:[],blocked:[] };
  const sent:string[]=[];
  const config:CatalogOptions = {
    url:'http://127.0.0.1:2029/catalog.jws',discoveryOrigin:'http://127.0.0.1:2029',
    publicKey:pin,discoveryPublicKey:pin,autoUpdate:true,channel,
    fetchImpl:async (url,request)=>{
      if (request?.method==='POST') { sent.push(String(request.body)); return new Response(null,{status:204}); }
      if (state.offline) throw new Error('offline');
      if (String(url).endsWith('/catalog.jws')) return new Response(state.catalog);
      if (String(url).endsWith('/vocabulary.jws')) return new Response(state.terms);
      if (String(url).endsWith('/candidates')) return Response.json(pool);
      throw new Error('unexpected request');
    },
  };
  const open=()=>{
    const client = new VaultService({paths,now:()=>state.now,autoLockMinutes:0,secretStore:memorySecretStore(),catalog:config});
    cleanup.push(()=>client.lock());
    return client;
  };
  const vault = open();
  const challenge = await vault.init(pass);
  await vault.confirmMnemonicChallenge(challenge.challengePositions.map(i=>challenge.mnemonic24Words.split(' ')[i]!));
  const {profileId:id} = await vault.createProfile({displayName:'Synthetic',relationship:'self',biologicalSex:'unknown',
    defaultReferenceGenome:'GRCh38',allowDemandMatching:false,allowAnonymousCount:false});
  const api = vault.measurements;
  const adapt = api.adaptation;
  api.setAutomatic(false);
  await api.checkForUpdates();
  const add = (bytes:Buffer) => api.capture(id,'local.csv',bytes);
  const trial = async () => {
    const result = await adapt.prepare(id);
    if (result.state!=='trial') throw new Error(result.state);
    return result;
  };
  const restart = async () => { await vault.lock(); await vault.unlock(pass); };
  const second = async () => {
    const client=open();
    await client.unlock(pass);
    client.setActiveProfileId(id);
    return client.measurements;
  };
  const block = (path:string) => {
    const started=Promise.withResolvers<void>(), resume=Promise.withResolvers<void>();
    const request=config.fetchImpl!;
    config.fetchImpl=async (url,init)=>{
      if (String(url).endsWith(path)) { started.resolve(); await resume.promise; }
      return request(url,init);
    };
    return {started:started.promise,resume:resume.resolve};
  };
  return { api,id,adapt,add,pass,pool,state,sent,config,trial,restart,privateKey,second,block,peers };
}

describe('local authorization and evidence for public rules',()=>{
  it('confirms the checked mapping and keeps a reversible local hold across restarts',async()=>{
    const {id,adapt,pool,add,trial,restart} = await local();
    add(custom);
    pool.candidates=[signal];
    const t = await trial();
    t.signal.layout!.mapping.time='other';
    adapt.use(id,t.token);
    expect(adapt.status(id).local[0]?.latest).toBe(19);
    pool.candidates=[];
    pool.blocked=[demandKey(signal)];
    expect((await adapt.prepare(id)).state).toBe('conflict');
    await restart();
    expect(adapt.status(id)).toMatchObject({local:[],inactive:[{id:t.id}]});
    pool.blocked=[];
    expect((await adapt.prepare(id)).state).toBe('covered');
    expect(adapt.status(id).local[0]?.latest).toBe(19);
    adapt.undo(id,t.id);
    expect(adapt.status(id).local).toHaveLength(0);
  });

  it('allows local trials with verified terms while offline but never sends, calls a model, or uses expired terms',async()=>{
    const {id,adapt,state,sent,add,trial,restart,privateKey,pool} = await local();
    state.terms=await signVocabulary({...dictionary,expiresAt:'2026-09-02T00:00:00Z'},privateKey);
    pool.vocabulary=fingerprint(state.terms);
    expect((await adapt.prepare(id)).state).toBe('unsupported');
    await restart();
    state.offline=true;
    add(aliases[0]!);
    const t=await trial();
    expect(t).toMatchObject({state:'trial',source:'terms',latest:117});
    adapt.use(id,t.token);
    expect(adapt.status(id).local[0]?.latest).toBe(117);
    add(custom);
    await expect(adapt.prepare(id,{provider:'unused',model:'none'})).rejects.toMatchObject({code:'network'});
    state.now=new Date('2026-09-03T00:00:00Z');
    await expect(adapt.prepare(id)).rejects.toMatchObject({code:'expired'});
    expect(adapt.status(id).local).toHaveLength(0);
    expect(sent).toEqual([]);
  });

  it('does not let one observed alias attest to an entire family of sources',async()=>{
    const {id,adapt,pass,sent,add,trial}=await local();
    add(aliases[0]!);
    await adapt.consent(id,true,pass);
    expect((await trial()).latest).toBe(117);
    expect(sent).toEqual([]);
    add(aliases[1]!);
    add(aliases[2]!);
    expect((await trial()).contribution).toBe('sent');
    expect(sent).toHaveLength(1);
    await adapt.consent(id,false);
    await adapt.synchronize(id);
    expect(sent).toHaveLength(1);
  });

  it('only expands a stable table alias with independent permission for every role and no omitted constraint',async()=>{
    const {id,adapt,pass,add,state,pool,sent,privateKey,peers}=await local('stable');
    const {installation}=await adapt.consent(id,true,pass);
    adapt.cancel();
    const policy=structuredClone({...dictionary,channel:'stable',peers});
    policy.peers!.installations![0]=installation!;
    const refresh=async()=>{
      policy.version++;
      state.terms=await signVocabulary(policy,privateKey);
      pool.vocabulary=fingerprint(state.terms);
      await adapt.synchronize(id);
    };
    add(Buffer.from('at,step_count,method,device,unit,category\n2026-04-01T10:00:00Z,117,pedometer,demo-clip,{steps},known'));
    add(aliases[1]!);
    add(aliases[2]!);
    await refresh();
    expect(sent).toHaveLength(0);
    const marker=policy.markers.find(m=>m.id==='steps')!;
    marker.valueColumns!.push('step_count');
    policy.publicColumns!.push('at','step_count','method','unit');
    await refresh();
    expect(sent).toHaveLength(0);
    policy.publicColumns!.push('device');
    const src=marker.sources[0]!;
    if (src.type!=='table') throw new Error('expected a public table');
    src.where={column:'category',equals:'known'};
    await refresh();
    expect(sent).toHaveLength(0);
    delete src.where;
    await refresh();
    expect(sent).toHaveLength(1);
    const receipt=JSON.parse(Buffer.from(JSON.parse(sent[0]!).proof.split('.')[1],'base64url').toString());
    expect(receipt.signal.layout.mapping).toEqual({time:'at',column:'step_count',methodColumn:'method',unitColumn:'unit',deviceColumn:'device'});
    expect(JSON.stringify(receipt.signal)).not.toMatch(/117|category|known|2026-04/);
  });

  it('isolates malformed and unauthorized peer items without losing an unrelated valid trial',async()=>{
    const {id,adapt,add,pool,sent}=await local();
    add(custom);
    pool.candidates=[{...signal,marker:'unknown'}, {...signal,script:'unsupported'} as Signal, signal];
    const preview=await adapt.prepare(id);
    expect(preview).toMatchObject({state:'trial',latest:19,source:'peers'});
    expect(sent).toHaveLength(0);
  });

  it('keeps queued host consent bound to the selected model without allowing response mutation',async()=>{
    const {id,adapt,add}=await local();
    add(custom);
    const model={provider:'synthetic',model:'one'};
    const ask=await adapt.prepare(id,model);
    if (ask.state!=='ask') throw new Error(ask.state);
    ask.model!.model='two';
    const solve=vi.fn(async()=>({text:'{}'}));
    await expect(adapt.solve(id,ask.token,{selection:()=>ask.model,solve})).rejects.toMatchObject({code:'interrupted'});
    expect(solve).not.toHaveBeenCalled();
  });

  it('allows another local confirmation for a newly observed binding in the same family',async()=>{
    const {id,adapt,add,trial}=await local();
    add(aliases[0]!);
    adapt.use(id,(await trial()).token);
    add(aliases[1]!);
    expect(adapt.status(id).local[0]?.count).toBe(1);
    const next=await trial();
    expect(next.count).toBe(2);
    adapt.use(id,next.token);
    expect(adapt.status(id).local[0]?.count).toBe(2);
    expect((await adapt.prepare(id)).state).toBe('covered');
  });

  it('binds confirmation to the destination and invalidates an old preview after a vocabulary update',async()=>{
    const {api,id,adapt,config,add,pass,state,pool,privateKey,sent}=await local();
    add(aliases[0]!);
    const origin=config.discoveryOrigin;
    const granting=adapt.consent(id,true,pass);
    config.discoveryOrigin='http://127.0.0.1:2030';
    await expect(granting).rejects.toMatchObject({code:'interrupted'});
    expect(adapt.status(id).enabled).toBe(false);
    config.discoveryOrigin=origin;
    const choice=(await api.feedback.preview(id)).choices[0]!;
    state.terms=await signVocabulary({...dictionary,version:2},privateKey);
    pool.vocabulary=fingerprint(state.terms);
    await adapt.prepare(id);
    await expect(api.feedback.send(id,choice.report.nonce,pass)).rejects.toMatchObject({code:'interrupted'});
    expect(sent).toHaveLength(0);
  });

  it('keeps a manual catalog update separate from paused background checks and refuses signed time rollback',async()=>{
    const {api,adapt,state,privateKey}=await local();
    const sync=vi.spyOn(adapt,'synchronize');
    await api.checkForUpdates();
    expect(sync).not.toHaveBeenCalled();
    const issuedAt=new Date(Date.parse(release.issuedAt)-1000).toISOString();
    state.catalog=await signCatalog({...release,version:2,issuedAt},privateKey);
    await expect(api.checkForUpdates()).rejects.toMatchObject({code:'downgrade'});
    expect(api.status().version).toBe(1);
  });

  it('honors withdrawal from another open client during an in-flight candidate lookup',async()=>{
    const {id,adapt,add,pool,pass,sent,second,block}=await local();
    const other=await second();
    add(custom);
    pool.candidates=[signal];
    const gate=block('/candidates');
    const scheduled=vi.spyOn(adapt,'synchronize');
    await adapt.consent(id,true,pass);
    await gate.started;
    const stopped=expect(scheduled.mock.results[0]!.value).rejects.toMatchObject({code:'interrupted'});
    await other.adaptation.consent(id,false);
    gate.resume();
    await stopped;
    expect(adapt.status(id).enabled).toBe(false);
    expect(sent).toEqual([]);
  });

  it('rechecks a persisted pause before installing a scheduled response from another connection',async()=>{
    const {api,state,second,block,privateKey}=await local();
    const other=await second();
    state.now = new Date(+state.now+86400_000);
    state.catalog=await signCatalog({...release,version:2},privateKey);
    const gate=block('/catalog.jws');
    api.setAutomatic(true);
    await gate.started;
    const pending=expect(api.checkForUpdates()).rejects.toMatchObject({code:'interrupted'});
    other.setAutomatic(false);
    gate.resume();
    await pending;
    expect(api.status()).toMatchObject({autoUpdate:false,version:1});
    expect((await api.checkForUpdates()).version).toBe(2);
  });
});
