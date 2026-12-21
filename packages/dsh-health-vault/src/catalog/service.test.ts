import { generateKeyPairSync, randomUUID } from 'node:crypto';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setImmediate as nextTurn } from 'node:timers/promises';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { dataPaths, ensureDataDirs } from '@lifemesh/dsh-health-core/host';
import { signCatalog, MAX_CATALOG_BYTES, type Catalog } from '@lifemesh/dsh-health-core/catalog';
import { demandKey, checkReceipt, type Pool, type Envelope } from '@lifemesh/dsh-health-core/catalog/peers';
import { fingerprint, parseVocabulary, signVocabulary, type Signal } from '@lifemesh/dsh-health-core/catalog/discovery';
import { discoveryOrigin } from './discovery.ts';
import { memorySecretStore } from '../keychain.ts';
import { VaultService } from '../service.ts';
import type { VaultDatabase } from '../database.ts';
import { trustedFeed, type CatalogOptions } from './updates.ts';

const fixture = (name: string) => readFileSync(new URL('../../../../examples/measurements/' + name, import.meta.url));
const release: Catalog = JSON.parse(fixture('catalog.json').toString());
const { privateKey, publicKey } = generateKeyPairSync('ed25519');
const pub = publicKey.export({ format: 'jwk' }).x!;
const pass = randomUUID();
const now = new Date('2026-09-01T00:00:00Z');
const cleanup: (() => Promise<unknown>)[] = [];
afterEach(async () => { for (const close of cleanup.splice(0).reverse()) await close(); });

async function local(options: CatalogOptions = {}) {
  const root = await mkdtemp(join(tmpdir(), 'lm-catalog-'));
  const paths = dataPaths(root);
  cleanup.push(() => rm(root, { recursive: true, force: true, maxRetries: 4 }));
  await ensureDataDirs(paths);
  let signed = await signCatalog(release, privateKey);
  const config: CatalogOptions = {
    url: 'https://fixture.invalid/catalog.jws', publicKey: pub, channel: 'pilot', autoUpdate: false,
    fetchImpl: async () => new Response(signed), ...options,
  };
  function build() {
    const vault = new VaultService({ paths, now: () => now, autoLockMinutes: 0, secretStore: memorySecretStore(), catalog: config });
    cleanup.push(() => vault.lock());
    return vault;
  }
  const vault = build();
  const mnemonic = await vault.init(pass);
  await vault.confirmMnemonicChallenge(mnemonic.challengePositions.map(i => mnemonic.mnemonic24Words.split(' ')[i]!));
  const profile = (displayName: string) => vault.createProfile({
    displayName, relationship: 'self', biologicalSex: 'unknown', defaultReferenceGenome: 'GRCh38',
    allowDemandMatching: true, allowAnonymousCount: false,
  });
  const { profileId } = await profile('Sample');
  return {
    vault, api: vault.measurements, profileId, profile, paths, build, config, set: (v: string) => { signed = v; },
    publish: async (patch: Partial<Catalog>) => { signed = await signCatalog({ ...release, ...patch }, privateKey); },
  };
}

describe('signed, local-only measurement projections', () => {
  it('previews quoted fields only for the active profile, excludes cells from discovery responses',async()=>{
    const {api,profileId,profile}=await local();
    const file=api.capture(profileId,'test.csv',Buffer.from('measurement,"when, UTC"\n"<span>LOCAL_ONLY</span>",2026-01-01\n'));
    expect(api.previewTable!(profileId,file.sourceId)).toMatchObject({columns:2,sample:[['measurement','when, UTC'],['<span>LOCAL_ONLY</span>','2026-01-01']]});
    expect(JSON.stringify(api.query({profileId}))).not.toContain('LOCAL_ONLY');
    const other=await profile('Other');
    expect(()=>api.previewTable!(other.profileId,file.sourceId)).toThrow();
    expect(()=>api.previewTable!(profileId,'missing')).toThrow();
  });

  it('uses a public GET on unlock, recovers a previously unknown table after restart, and retains the last snapshot offline', async () => {
    const requests: { url?: string; method?: string; body: string; cookie?: string }[] = [];
    const signed = await signCatalog(release, privateKey);
    const server = createServer(async (req, res) => {
      let body = '';
      for await (const chunk of req) body += chunk;
      requests.push({ url: req.url, method: req.method, cookie: req.headers.cookie, body });
      res.writeHead(200, { 'content-type': 'application/jose' }).end(signed);
    });
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
    const stop = () => new Promise<void>(resolve => server.close(() => resolve()));
    cleanup.push(stop);
    const url = 'http://127.0.0.1:' + (server.address() as {port: number}).port + '/catalog.jws';
    const { vault, profileId, api, build, config, paths } = await local({ url, fetchImpl: fetch, autoUpdate: true });
    api.setAutomatic(false);
    const captured = api.capture(profileId, 'Family-secret-123.csv', fixture('lab.csv'));
    expect(captured.status).toBe('queued');
    expect(api.query({ profileId }).issues).toEqual([{ reason: 'waiting', count: 1 }]);
    await vault.lock();
    expect((await readFile(paths.vaultDb)).includes(Buffer.from('Family-secret-123'))).toBe(false);
    expect(requests).toHaveLength(0);
    const client = build();
    await client.unlock(pass);
    expect(client.measurements.status().autoUpdate).toBe(false);
    client.measurements.setAutomatic(true);
    await vi.waitFor(() => expect(client.measurements.status().version).toBe(1), { timeout: 5000 });
    expect(requests).toEqual([{ url: '/catalog.jws', method: 'GET', cookie: undefined, body: '' }]);
    expect((await client.getIngestionJob(captured.jobId))?.status).toBe('committed');
    const old = client.measurements.query({ profileId });
    expect(old.series).toHaveLength(2);
    expect(client.measurements.query({ profileId, search: '示例甲' }).series[0]?.points.map(p => p.value)).toEqual([12.5,15]);
    expect(client.measurements.capture(profileId, 'renamed.csv', fixture('lab.csv'))).toMatchObject({ duplicate: true, jobId: captured.jobId });
    await Promise.all([client.measurements.checkForUpdates(), client.measurements.checkForUpdates()]);
    expect(requests).toHaveLength(2);
    expect((await client.listAuditEvents(100)).filter(e => e.eventType === 'CATALOG_ACTIVATED')).toHaveLength(1);
    await stop();
    await expect(client.measurements.checkForUpdates()).rejects.toMatchObject({ code: 'network' });
    expect(client.measurements.query({ profileId }).series).toEqual(old.series);
    expect((await client.verifyAuditChain()).ok).toBe(true);
    expect(config.publicKey).toBe(pub);
  });

  it('keeps the original release active on tampering, wrong key, channel, time, version, oversized or incompatible instructions', async () => {
    const { api, publish, set, profileId, vault } = await local();
    await api.checkForUpdates();
    api.capture(profileId, 'lab.csv', fixture('lab.csv'));
    const original = api.query({ profileId });
    const reject = async (code: string) => {
      await expect(api.checkForUpdates()).rejects.toMatchObject({ code });
      const retained = api.query({ profileId });
      expect(retained.series).toEqual(original.series);
      expect(retained.catalog).toMatchObject({ version: 1, problem: code });
    };
    const good = await signCatalog(release, privateKey);
    set(good.slice(0, -10) + 'xxxxxxxxxx');
    await reject('signature');
    set(await signCatalog(release, generateKeyPairSync('ed25519').privateKey));
    await reject('signature');
    set('a'.repeat(MAX_CATALOG_BYTES + 1));
    await reject('too_large');
    await publish({ version: 2, channel: 'other' }); await reject('channel');
    await publish({ version: 2, expiresAt: '2026-08-31T12:00:00Z' }); await reject('expired');
    await publish({ version: 2, issuedAt: '2026-09-02T00:00:00Z' }); await reject('future');
    await publish({ review: { ...release.review, summary: 'same version, incompatible content' } }); await reject('conflict');
    await publish({ version: 2, definitions: [] }); await reject('conflict');
    await publish({ version: 2, definitions: release.definitions.map(d => ({...d, aliases:['changed']})) }); await reject('conflict');
    await publish({ version: 2, definitions: release.definitions.map(d => ({...d, revision: 2, method: 'other-' + d.method})) }); await reject('conflict');
    expect((await vault.verifyAuditChain()).ok).toBe(true);
    expect(trustedFeed({ url: 'http://other.invalid/config', publicKey: pub })).toBeUndefined();
    expect(trustedFeed({ url: 'https://other.invalid/config?profile=name', publicKey: pub })).toBeUndefined();
  });

  it('applies reviewed withdrawals without losing sources or allowing signed replay', async () => {
    const { api, publish, profileId } = await local();
    api.capture(profileId, 'lab.csv', fixture('lab.csv'));
    await api.checkForUpdates();
    const retired = release.definitions.map(d => d.id);
    await publish({ version: 2, definitions: [], withdrawn: retired });
    await api.checkForUpdates();
    expect(api.query({profileId})).toMatchObject({ series: [], totalSources: 1, catalog: {version: 2} });
    await publish({version: 1});
    await expect(api.checkForUpdates()).rejects.toMatchObject({ code: 'downgrade' });
    await publish({version: 3});
    await expect(api.checkForUpdates()).rejects.toMatchObject({ code: 'downgrade' });
  });

  it('resumes an interrupted staging pass and keeps old results visible until the new release commits', async () => {
    const { api, vault, profileId, publish, build } = await local();
    await api.checkForUpdates();
    for (let i = 1; i <= 12; i++) {
      api.capture(profileId, 'sensor.csv', Buffer.from(fixture('sensor.csv').toString().replaceAll('11-01', '11-' + String(i).padStart(2,'0'))));
    }
    const next = release.definitions.map(d => ({...d, revision: 2, aliases: ['New keyword']}));
    await publish({version: 2, definitions: next});
    const db = (vault as unknown as {vaultDb: VaultDatabase}).vaultDb;
    const installing = api.checkForUpdates();
    const rejected = expect(installing).rejects.toMatchObject({code:'interrupted'});
    for (let i=0; i<1000; i++) {
      await nextTurn();
      const state = db.prepare('SELECT cursor FROM lm_catalog_releases WHERE version=2').get() as {cursor:number}|undefined;
      if (state && state.cursor > 0) break;
    }
    expect(api.status()).toMatchObject({ version: 1, indexing: 2 });
    expect(api.query({profileId, search: 'New keyword'}).series).toHaveLength(0);
    await vault.lock();
    await rejected;
    const restarted = build();
    await restarted.unlock(pass);
    expect(restarted.measurements.status()).toMatchObject({ version: 1, indexing: 2 });
    await restarted.measurements.checkForUpdates();
    const data = restarted.measurements.query({profileId, search: 'New keyword'});
    expect(data.catalog.version).toBe(2);
    expect(data.series[0]).toMatchObject({total:24,revision:2});
    expect((await restarted.verifyAuditChain()).ok).toBe(true);
  });

  it('deduplicates overlapping exports, excludes conflicts and never crosses profiles or grants', async () => {
    const { api, profileId, profile, vault } = await local();
    const other = (await profile('Other')).profileId;
    await api.checkForUpdates();
    const original = fixture('sensor.csv');
    api.capture(profileId, 'sensor.csv', original);
    api.capture(other, 'sensor.csv', original);
    api.capture(profileId, 'overlap.csv', Buffer.from(original.toString().replaceAll('\n','\r\n')));
    const window = { profileId, from:'2026-11-01T01:30:00-04:00', to:'2026-11-01T01:30:00-05:00' };
    expect(api.query(window).series[0]?.points.map(p=>p.value)).toEqual([82]);
    const conflict = api.capture(profileId, 'other.csv', Buffer.from(original.toString().replace('82,','78,')));
    expect(api.query({profileId}).series[0]?.total).toBe(1);
    expect(api.query({profileId}).issues).toContainEqual({reason:'conflict',count:1});
    expect(api.query({profileId:other}).series[0]?.total).toBe(2);
    expect(api.remove(other, conflict.sourceId)).toBe(false);
    expect(api.remove(profileId, conflict.sourceId)).toBe(true);
    expect(api.query({profileId}).series[0]?.total).toBe(2);
    expect(vault.listFhirJson(profileId, ['Observation'])).toHaveLength(0);
    expect(await vault.queryWearables({profileId,metrics:['heart_rate','spo2'],granularity:'daily'})).toHaveLength(0);
    expect(await vault.listConsentGrants(profileId)).toHaveLength(0);
  });
});

const discoveryFixture = (name: string) => readFileSync(new URL('../../../../examples/discovery/' + name, import.meta.url));
const vocabulary = parseVocabulary(JSON.parse(discoveryFixture('vocabulary.json').toString()));
const discovery = { discoveryOrigin: 'https://compatibility.invalid', discoveryPublicKey: pub };
async function feedbackClient() {
  const requests: { url: string; body: string; init?: RequestInit }[] = [];
  let v = await signVocabulary(vocabulary, privateKey);
  let signed = await signCatalog(release, privateKey);
  let fail = false;
  const client = await local({ ...discovery, fetchImpl: async (input, init) => {
    const url = String(input);
    requests.push({ url, body: String(init?.body ?? ''), init });
    if (url.endsWith('catalog.jws')) return new Response(signed);
    if (url.endsWith('vocabulary.jws')) return new Response(v);
    if (fail) throw new Error('temporary');
    return new Response(null, { status: 204 });
  } });
  return { ...client, requests, feedback: client.api.feedback, block: (b: boolean) => { fail = b; },
    setCatalog: (s: string) => { signed = s; }, setVocabulary: (s: string) => { v = s; },
    table: (lang = 'en') => client.api.capture(client.profileId, 'Sensitive_name.csv', discoveryFixture('steps-' + lang + '.csv')) };
}

describe('voluntary compatibility signals', () => {
  it('makes no request until preview, keeps an exact frozen payload and disallows duplicates', async () => {
    const { table, feedback, requests, profileId, vault, api } = await feedbackClient();
    table(); table('de'); table('zh');
    expect(api.query({profileId}).issues).toEqual([{reason:'waiting',count:3}]);
    expect(requests).toEqual([]);
    const preview = await feedback.preview(profileId);
    expect(requests).toHaveLength(1);
    expect(requests[0]).toMatchObject({url:'https://compatibility.invalid/v1/vocabulary.jws', body:'', init:{method:'GET'}});
    expect(preview.choices).toHaveLength(1);
    const { report } = preview.choices[0]!;
    expect(report.signal).toEqual({ marker:'steps', context:'clip.60s', source:'table', unit:'{steps}' });
    const expected = JSON.stringify(report);
    report.signal.marker = 'forged';
    const sent = feedback.send(profileId, report.nonce, pass);
    await expect(feedback.send(profileId, report.nonce, pass)).rejects.toThrow();
    await sent;
    expect(requests).toHaveLength(2);
    expect(requests[1]).toMatchObject({ body: expected, url: preview.destination,
      init: { redirect:'error', credentials:'omit', referrerPolicy:'no-referrer', method:'POST', headers:{'content-type':'application/json'} } });
    for (const secret of ['Sensitive_name', 'PRIVATE', 'step_count', '2026-07', profileId, pass, 'forged']) expect(requests[1]!.body).not.toContain(secret);
    expect((await feedback.preview(profileId))).toMatchObject({ choices: [], sent: true });
    expect(await vault.listConsentGrants(profileId)).toEqual([]);
    await vault.lock();
    await vault.unlock(pass);
    expect((await feedback.preview(profileId)).choices).toHaveLength(0);
  });

  it('reuses a receipt only after an explicit retry, including a lost response', async () => {
    const { table, feedback, requests, profileId, block } = await feedbackClient();
    table();
    const first = (await feedback.preview(profileId)).choices[0]!;
    block(true);
    await expect(feedback.send(profileId, first.report.nonce, pass)).rejects.toMatchObject({code:'network'});
    await expect(feedback.send(profileId, first.report.nonce, pass)).rejects.toMatchObject({code:'interrupted'});
    block(false);
    const retry = (await feedback.preview(profileId)).choices[0]!;
    expect(retry.report).toEqual(first.report);
    await feedback.send(profileId, retry.report.nonce, pass);
    expect(requests.filter(r => r.body).map(r => r.body)).toEqual([JSON.stringify(first.report),JSON.stringify(first.report)]);
  });

  it('invalidates pending approvals at lock, profile switch, deletion, changed version and failed local auth', async () => {
    const { table, feedback, requests, profileId, vault, profile, api, setCatalog } = await feedbackClient();
    const other = (await profile('Alternate')).profileId;
    const first = table();
    const nonce = async () => (await feedback.preview(profileId)).choices[0]!.report.nonce;
    const refused = (s: string) => expect(feedback.send(profileId, s, pass)).rejects.toMatchObject({code:'interrupted'});
    await expect(feedback.preview(other)).rejects.toThrow();
    const a = await nonce();
    vault.setActiveProfileId(other);
    vault.setActiveProfileId(profileId);
    await refused(a);
    const b = await nonce();
    await vault.lock();
    await vault.unlock(pass);
    await refused(b);
    const c = await nonce();
    api.remove(profileId,first.sourceId);
    await refused(c);
    table();
    const d = await nonce();
    await expect(feedback.send(profileId, d, 'wrong')).rejects.toMatchObject({code:'wrong_passphrase'});
    await refused(d);
    const e = await nonce();
    setCatalog(await signCatalog({...release, version:2}, privateKey));
    await api.checkForUpdates();
    await refused(e);
    expect(requests.filter(r => r.body)).toEqual([]);
  });

  it('will not use untrusted origins, altered vocabularies, rollback, unsupported units or private tokens', async () => {
    for (const origin of ['https://name:pass@x.org','http://x.org','https://x.org?u=1','https://x.org/#token','https://x.org/reports']) {
      expect(discoveryOrigin({ ...discovery, discoveryOrigin: origin })).toBeUndefined();
    }
    expect(discoveryOrigin({ discoveryOrigin: 'http://127.0.0.1:8043' })).toBeUndefined();
    expect(discoveryOrigin({ ...discovery, discoveryOrigin: 'http://[::1]:8090/' })).toBe('http://[::1]:8090');
    const { api, feedback, profileId, requests, setVocabulary } = await feedbackClient();
    api.capture(profileId, 'secret.csv', Buffer.from('at,ssn,name\n2026,123,SECRET'));
    api.capture(profileId, 'a.csv', Buffer.from(discoveryFixture('steps-en.csv').toString().replaceAll('{steps}', 'mg/dL')));
    setVocabulary('not.signed');
    await expect(feedback.preview(profileId)).rejects.toMatchObject({code:'signature'});
    setVocabulary(await signVocabulary({ ...vocabulary, version: 2 }, privateKey));
    expect(await feedback.preview(profileId)).toMatchObject({choices:[], unmatched:true});
    setVocabulary(await signVocabulary(vocabulary, privateKey));
    await expect(feedback.preview(profileId)).rejects.toMatchObject({code:'downgrade'});
    expect(requests.every(r=>!r.body)).toBe(true);
  });

  it('can discover a previously unlisted LOINC code without leaking display text, method, ids or results', async () => {
    const { vault, profileId, feedback } = await feedbackClient();
    const att = await vault.createAttestation(profileId, { tier:'Tier3', verificationMethod:'self_reported_manual' });
    for (const [i, code] of ['2345-7', '2345-6', '718-7'].entries()) {
      await vault.upsertFhirResource(profileId, {
        resourceType:'Observation', status:'final', id:'secret-' + i,
        category:[{coding:[{ system:'http://terminology.hl7.org/CodeSystem/observation-category', code:'laboratory' }]}],
        subject:{reference:'Patient/' + vault.patientResource(profileId)!.id},
        code:{coding:[{system:'http://loinc.org',code,display:'SECRET_LABEL'}]},
        effectiveDateTime:'2026-01-03T01:00:00Z', valueQuantity: {value:873.42,unit:'mg/dL'},
        ...(i === 2 ? { method: { text:'SECRET_METHOD' } } : {}),
      },att.attestationId,'Tier3');
    }
    const { choices } = await feedback.preview(profileId);
    expect(choices).toHaveLength(1);
    expect(choices[0]?.report.signal).toEqual({marker:'loinc.2345-7', context:'as-coded',unit:'mg/dL',source:'fhir'});
    expect(JSON.stringify(choices)).not.toMatch(/secret|873[.]42/i);
  });
});

const firstCsv = discoveryFixture('host/first.csv');
const nextCsv = discoveryFixture('host/next.csv');
const answer = discoveryFixture('host/flash-output.json').toString();
const model = { provider:'fixture',model:'replay' };
const mapping:Signal = {marker:'steps',context:'clip.60s',source:'table',unit:'{steps}',
  layout:{ delimiter:';',decimal:'.',mapping:JSON.parse(answer).mapping } };
async function adapting() {
  const base = await signCatalog(release,privateKey);
  const terms = await signVocabulary(vocabulary,privateKey);
  const pool:Pool = { schema:1,vocabulary:fingerprint(terms),base:fingerprint(base),candidates:[],blocked:[] };
  const sent:Envelope[] = [];
  const client = await local({ ...discovery, fetchImpl:async (url,req) => {
    if (String(url).endsWith('catalog.jws')) return new Response(base);
    if (String(url).endsWith('vocabulary.jws')) return new Response(terms);
    if (String(url).endsWith('candidates')) return Response.json(pool);
    if (String(url).endsWith('checks')) {
      expect(req?.credentials).toBe('omit');
      expect(req?.redirect).toBe('error');
      sent.push(JSON.parse(String(req?.body)));
      return new Response(null,{status:204});
    }
    throw new Error('Unexpected path');
  } });
  const { api,profileId } = client;
  await api.checkForUpdates();
  const host = {selection:()=>model, solve:vi.fn(async (_prompt:string) => ({text:answer,tokens:100}))};
  const adapt = api.adaptation;
  const ask = async () => {
    const result = await adapt.prepare(profileId,model);
    if (result.state!=='ask') throw new Error(result.state);
    return result.token;
  };
  const receipt = async (index:number) => (await checkReceipt(sent[index],{body:vocabulary,digest:pool.vocabulary},
    {catalog:release,digest:pool.base},now)).receipt;
  return { ...client,pool,sent,host,adapt,ask,receipt,id:profileId };
}

describe('solve once, validate on-device, reuse without a model',()=>{
  it('previews a frozen public shape, requires explicit local use, survives lock and undoes without changing official data',async()=>{
    const {api,vault,id,adapt,ask,host,sent} = await adapting();
    const captured = api.capture(id,'private-name.csv',firstCsv);
    const token = await ask();
    expect(host.solve).not.toHaveBeenCalled();
    const pending = adapt.solve(id,token,host);
    await expect(adapt.solve(id,token,host)).rejects.toMatchObject({code:'interrupted'});
    const trial = await pending;
    if (trial.state!=='trial') throw new Error(trial.state);
    expect(trial).toMatchObject({ latest:68,count:2,contribution:'off',source:'host',tokens:100 });
    expect(host.solve).toHaveBeenCalledOnce();
    const prompt = host.solve.mock.calls[0]![0];
    expect(prompt).toContain('walk_total');
    expect(prompt).not.toMatch(/PRIVATE|private-name|private_note|2026-07|demo-clip|pedometer|steps|;41;|;68;/);
    expect(adapt.status(id)).toEqual({enabled:false,local:[]});
    adapt.use(id,trial.token);
    expect(()=>adapt.use(id,trial.token)).toThrow();
    expect(api.query({profileId:id}).series).toHaveLength(0);
    expect((await adapt.prepare(id,model)).state).toBe('covered');
    await vault.lock();
    await vault.unlock(pass);
    expect(adapt.status(id).local[0]?.latest).toBe(68);
    api.capture(id,'second.csv',nextCsv);
    expect(adapt.status(id).local[0]).toMatchObject({ latest:97,count:3 });
    expect(api.remove(id,captured.sourceId)).toBe(true);
    expect(adapt.status(id).local[0]?.count).toBe(1);
    adapt.undo(id,trial.id);
    expect(adapt.status(id).local).toEqual([]);
    expect(api.query({profileId:id}).totalSources).toBe(1);
    expect(sent).toHaveLength(0);
  });

  it('preserves locally enabled rules on unrelated updates, without spending more model credits',async()=>{
    const {api,id,adapt,ask,host,config} = await adapting();
    api.capture(id,'steps.csv',firstCsv);
    const trial = await adapt.solve(id,await ask(),host);
    if (trial.state!=='trial') throw new Error(trial.state);
    adapt.use(id,trial.token);
    const signed = await signCatalog({...release,version:2},privateKey);
    config.fetchImpl = async ()=>new Response(signed);
    await api.checkForUpdates();
    expect(adapt.status(id).local[0]?.latest).toBe(68);
    expect(host.solve).toHaveBeenCalledOnce();
    adapt.undo(id,trial.id);
    expect(adapt.status(id).local).toHaveLength(0);
  });

  it('does not install, share or retry an unfinished model turn, even if its prefix parses',async()=>{
    const {api,id,adapt,host,ask}=await adapting();
    api.capture(id,'first.csv',firstCsv);
    const solve=vi.fn(async()=>({text:answer,tokens:898,truncated:true}));
    expect(await adapt.solve(id,await ask(),{...host,solve})).toMatchObject({state:'incomplete',tokens:898});
    expect(solve).toHaveBeenCalledTimes(1);
    expect(adapt.status(id).local).toHaveLength(0);
  });

  it('prefers an intervening peer solution and never runs a submitted script or pays for a repair',async()=>{
    const {api,id,adapt,pool,host,ask} = await adapting();
    api.capture(id,'first.csv',firstCsv);
    const token = await ask();
    pool.candidates = [mapping];
    expect(await adapt.solve(id,token,host)).toMatchObject({state:'trial',source:'peers',latest:68});
    expect(host.solve).not.toHaveBeenCalled();
    pool.candidates = [];
    for (const text of ['{}',JSON.stringify({...JSON.parse(answer),script:'no'}),answer.replace('walk_total','private_note'),
        answer.replace('model_code','algorithm'),answer.replace('recorded_utc','x')]) {
      host.solve.mockResolvedValueOnce({text,tokens:1});
      expect(await adapt.solve(id,await ask(),host)).toMatchObject({state:'invalid_proposal'});
    }
    host.solve.mockResolvedValueOnce({text:JSON.stringify({format:'lifemesh.adapt.v1',kind:'needs_reader'}),tokens:1});
    expect(await adapt.solve(id,await ask(),host)).toMatchObject({state:'needs_reader'});
    expect(host.solve).toHaveBeenCalledTimes(6);
    expect(adapt.status(id).local).toHaveLength(0);
  });

  it('requires opt-in once and shares one installation across profiles without sharing their local rules or choices',async()=>{
    const {api,id,profile,vault,adapt,pool,sent,host,receipt} = await adapting();
    api.capture(id,'source.csv',nextCsv);
    pool.candidates = [mapping];
    await adapt.synchronize(id);
    expect(sent).toHaveLength(0);
    await expect(adapt.consent(id,true,'wrong')).rejects.toMatchObject({code:'wrong_passphrase'});
    const grant = await adapt.consent(id,true,pass);
    await vi.waitFor(()=>expect(sent).toHaveLength(1));
    const first = await receipt(0);
    expect(first).toMatchObject({signal:mapping,verdict:'pass'});
    expect(JSON.stringify(first)).not.toMatch(/SECOND_PRIVATE|private_note|2026-08|source[.]csv|demo-clip/);
    const preview = await adapt.prepare(id);
    if (preview.state!=='trial') throw new Error(preview.state);
    expect(preview.contribution).toBe('already');
    adapt.use(id,preview.token);
    const family = (await profile('Family')).profileId;
    vault.setActiveProfileId(family);
    api.capture(family,'other.csv',firstCsv);
    expect(adapt.status(family)).toEqual({enabled:false,local:[]});
    expect((await adapt.consent(family,true,pass)).installation).toBe(grant.installation);
    await adapt.synchronize(family);
    expect(sent).toHaveLength(1);
    vault.setActiveProfileId(id);
    expect(adapt.status(id).local).toHaveLength(1);
    await adapt.consent(id,false);
    await adapt.synchronize(id);
    expect(adapt.status(id).enabled).toBe(false);
    expect(sent).toHaveLength(1);
    expect(host.solve).not.toHaveBeenCalled();
  });

  it('rejects stale tickets on changed inputs, model, profile and lock',async()=>{
    const {api,id,profile,vault,adapt,ask,host} = await adapting();
    api.capture(id,'a.csv',firstCsv);
    const token = await ask();
    api.capture(id,'b.csv',nextCsv);
    await expect(adapt.solve(id,token,host)).rejects.toMatchObject({code:'interrupted'});
    await expect(adapt.solve(id,await ask(),{ ...host,selection:()=>({...model,model:'other'}) })).rejects.toThrow();
    const family = (await profile('Other')).profileId;
    const before = await ask();
    vault.setActiveProfileId(family);
    vault.setActiveProfileId(id);
    await expect(adapt.solve(id,before,host)).rejects.toThrow();
    const final = await ask();
    await vault.lock();
    await expect(adapt.solve(id,final,host)).rejects.toThrow();
    expect(host.solve).not.toHaveBeenCalled();
  });

  it('stops local reuse on conflict and sends a single failure if another matching original has invalid data',async()=>{
    const {api,id,adapt,pool,sent,receipt} = await adapting();
    pool.candidates = [mapping];
    api.capture(id,'a.csv',firstCsv);
    const trial = await adapt.prepare(id);
    if (trial.state!=='trial') throw new Error(trial.state);
    adapt.use(id,trial.token);
    api.capture(id,'bad.csv',Buffer.from(nextCsv.toString().replace(';97;',';?;')));
    await adapt.consent(id,true,pass);
    await vi.waitFor(()=>expect(sent).toHaveLength(1));
    expect((await receipt(0)).verdict).toBe('fail');
    pool.candidates = [];
    pool.blocked = [demandKey(mapping)];
    expect(await adapt.prepare(id,model)).toEqual({state:'conflict'});
    expect(adapt.status(id).local).toHaveLength(0);
  });
});

describe('known public fields with a new method or device',()=>{
  it('combines matching localized headers locally and recognizes time-zone duplicates without a model',async()=>{
    const {api,id,adapt,host,receipt,sent} = await adapting();
    for (const locale of ['en','zh','de']) api.capture(id,locale+'.csv',discoveryFixture('steps-'+locale+'.csv'));
    const trial = await adapt.prepare(id,model);
    expect(trial).toMatchObject({state:'trial',count:4,latest:67,source:'terms',contribution:'off'});
    if (trial.state!=='trial') throw new Error(trial.state);
    adapt.use(id,trial.token);
    expect(adapt.status(id).local[0]?.count).toBe(4);
    expect(adapt.status(id).local[0]?.recent.map(p=>p.value)).toEqual([67,52,79,73]);
    await adapt.consent(id,true,pass);
    await vi.waitFor(()=>expect(sent.length).toBe(1));
    const proof = (await receipt(0));
    expect(proof.signal).toEqual({marker:'steps',context:'clip.60s',unit:'{steps}',source:'table'});
    expect(host.solve).not.toHaveBeenCalled();
  });

  it('requires typed method and specimen evidence before checking a previously unknown observation method',async()=>{
    const {vault,api,id,adapt} = await adapting();
    const {attestationId} = await vault.createAttestation(id,{tier:'Tier3',verificationMethod:'self_reported_manual'});
    const subject = {reference:'Patient/'+vault.patientResource(id)!.id};
    await vault.upsertFhirResource(id,{resourceType:'Observation',status:'final',subject,id:'synthetic-qz',
      code:{coding:[{system:'https://fixture.invalid/tests',code:'QZ',version:'2026'}]},
      method:{coding:[{system:'https://fixture.invalid/method',code:'C'}]},
      specimen:{reference:'Specimen/demo-sample'},effectiveDateTime:'2026-08-17T14:30:00Z',
      valueQuantity:{value:38.75,code:'mg/dL',system:'http://unitsofmeasure.org'}},attestationId,'Tier3');
    expect(await adapt.prepare(id)).toEqual({state:'unsupported'});
    await vault.upsertFhirResource(id,{resourceType:'Specimen',id:'demo-sample',subject,
      type:{coding:[{system:'https://fixture.invalid/specimens',code:'S'}]}},attestationId,'Tier3');
    const trial = await adapt.prepare(id);
    expect(trial).toMatchObject({state:'trial',source:'terms',latest:38.75,signal:{source:'fhir',context:'example.c'}});
    if (trial.state!=='trial') throw new Error(trial.state);
    adapt.use(id,trial.token);
    expect(api.query({profileId:id}).totalSeries).toBe(0);
    expect(adapt.status(id).local).toMatchObject([{method:'assay-c',unit:'mg/dL'}]);
  });

  it('isolates a synthetic quantitative feature recorded using a second platform',async()=>{
    const {vault,api,id,adapt,sent,receipt} = await adapting();
    const {attestationId} = await vault.createAttestation(id,{tier:'Tier3',verificationMethod:'self_reported_manual'});
    const blob = await vault.insertBlobManifest({profileId:id,originalFilename:'specific.csv',category:'omics_raw',mimeType:'text/csv',
      cipherSuite:'XChaCha20-Poly1305',plaintextSha256:'a'.repeat(64),plaintextSizeBytes:100,encryptedRelPath:'aa/fixture.lmenc',
      chunkSizeBytes:4194304,totalChunks:1,backupTier:'nas_only'});
    const {datasetId} = await vault.insertOmicsDataset({ profileId:id,omicsModality:'proteomics_affinity',sampleType:'fixture-sample',
      rawFileFormat:'csv',primaryBlobId:blob.blobId,attestationId,provenanceTier:'Tier3',collectionDate:'2026-01-22' });
    await vault.upsertQuantitativeFeatures([{profileId:id,datasetId,featureDomain:'protein_abundance',
      featureId:'FixtureQZ',featureLabel:'Private',numericValue:17.75,unitOrScale:'a.u.',metadata:{method:'platform-b'}}]);
    expect(api.query({profileId:id}).totalSeries).toBe(0);
    const trial = await adapt.prepare(id);
    expect(trial).toMatchObject({state:'trial',source:'terms',latest:17.75,signal:{source:'feature',context:'example.platform'}});
    if (trial.state!=='trial') throw new Error(trial.state);
    adapt.use(id,trial.token);
    await adapt.consent(id,true,pass);
    await vi.waitFor(()=>expect(sent.length).toBe(1));
    const proof = await receipt(0);
    expect(proof.signal).toEqual({marker:'qz',source:'feature',context:'example.platform',unit:'a.u.'});
    expect(JSON.stringify(proof)).not.toMatch(/Private|specific|17[.]75|fixture-sample|FixtureQZ/);
  });

  it('never contributes an unlisted code, even if its public shape can be counted on request',async()=>{
    const {vault,id,adapt,sent} = await adapting();
    const att = await vault.createAttestation(id, {tier:'Tier3',verificationMethod:'self_reported_manual'});
    await vault.upsertFhirResource(id, {resourceType:'Observation',status:'final',id:'unknown',
      category:[{coding:[{system:'http://terminology.hl7.org/CodeSystem/observation-category',code:'laboratory'}]}],
      subject:{reference:'Patient/'+vault.patientResource(id)!.id},code:{coding:[{system:'http://loinc.org',code:'2345-7'}]},
      effectiveDateTime:'2026-05-03T11:00:00Z',valueQuantity:{value:123.4,unit:'mg/dL'}},att.attestationId,'Tier3');
    await adapt.consent(id,true,pass);
    await adapt.synchronize(id);
    expect(await adapt.prepare(id)).toEqual({state:'unsupported'});
    expect(sent).toHaveLength(0);
  });
});
