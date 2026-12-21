/* Four (pilot) or twelve (--stable) SQLCipher vaults, actual loopback collector, signing CLI and relay.
 * No provider credentials, external requests or fixed user data. --timer waits for an unattended client update.
 */
import assert from 'node:assert/strict';
import { generateKeyPairSync, randomUUID } from 'node:crypto';
import { mkdtemp, writeFile, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawn, spawnSync } from 'node:child_process';
import { setTimeout as pause } from 'node:timers/promises';
import { once } from 'node:events';
import { createServer } from 'node:net';
import { VaultService, memorySecretStore } from '../../packages/dsh-health-vault/src/index.ts';
import { dataPaths, ensureDataDirs } from '../../packages/dsh-health-core/src/host/index.ts';
import { signCatalog, verifyCatalog } from '../../packages/dsh-health-core/src/catalog/index.ts';
import { fingerprint } from '../../packages/dsh-health-core/src/catalog/discovery.ts';
import { recipeKey } from '../../packages/dsh-health-core/src/catalog/peers.ts';
import { createRuntime } from '../../server/blind-relay/src/relay.ts';
import { startRelayServer } from '../../server/blind-relay/src/serve.ts';

const cli = fileURLToPath(new URL('../../server/measurement-discovery/dist/cli.mjs',import.meta.url));
const sample = file => readFile(new URL('../../examples/' + file, import.meta.url));
const timer = process.argv.includes('--timer');
const root = await mkdtemp(join(tmpdir(),'lifemesh-evolution-'));
const feed = join(root,'catalog.jws');
const channel = process.argv.includes('--stable') ? 'stable' : 'pilot';
const now = Date.now();
const dates = { issuedAt:new Date(now-60_000).toISOString(),expiresAt:new Date(now+86400_000).toISOString() };
const cleanup = [];
const key = async name => {
  const {privateKey,publicKey} = generateKeyPairSync('ed25519');
  const pem = join(root,name + '.pem');
  await writeFile(pem,privateKey.export({type:'pkcs8',format:'pem'}),{flag:'wx',mode:0o600});
  return {key:privateKey,pem,pub:publicKey.export({format:'jwk'}).x};
};
async function until(fn,ms=6000) {
  const start = Date.now();
  while (Date.now()-start<ms) {
    const result = await fn();
    if (result) return result;
    await pause(90);
  }
  throw new Error('Timed out waiting for ' + fn.toString().slice(0,100));
}

try {
  const publisher = await key('release'), author = await key('terms');
  const opts = {cwd:root,env:{PATH:process.env.PATH, HOME:root, LIFEMESH_CATALOG_FILE:feed, LIFEMESH_CATALOG_CHANNEL:channel,
    LIFEMESH_CATALOG_PUBLIC_KEY:publisher.pub,LIFEMESH_DISCOVERY_PUBLIC_KEY:author.pub,LIFEMESH_DISCOVERY_PORT:'0',
    LIFEMESH_DISCOVERY_DB:join(root,'pool.db'),LIFEMESH_DISCOVERY_VOCABULARY:join(root,'dictionary.jws')}};
  const run = (...args) => {
    const result = spawnSync(process.execPath,[cli,...args],{...opts,encoding:'utf8'});
    assert.equal(result.status,0,result.stderr);
    return JSON.parse(result.stdout);
  };
  const child = (...args) => {
    const p = spawn(process.execPath,[cli,...args],{...opts,stdio:['ignore','pipe','inherit']});
    let output = '';
    p.stdout.on('data',chunk => output += chunk);
    cleanup.push(async () => {
      if (p.exitCode===null && !p.signalCode) {
        const stopped = once(p,'close');
        p.kill('SIGTERM');
        await stopped;
      }
    });
    return () => { if (p.exitCode!==null) throw new Error('CLI failed'); return output; };
  };
  const v1 = {...JSON.parse(await sample('measurements/catalog.json')),...dates,channel};
  const signed = await signCatalog(v1,publisher.key);
  await writeFile(feed,signed);
  let origin, vocab;
  const declarations = [];
  async function serve(installations) {
    const terms = join(root,'dictionary.json');
    const peers = installations ? {minimum:10,installations} : {minimum:3};
    const dictionary=JSON.parse(await sample('discovery/vocabulary.json'));
    if (installations) {
      // Only the public dictionary can opt each exact table layout into sharing.
      // No names are copied from an installed vault or its CSV header.
      const marker=dictionary.markers.find(m=>m.id==='steps');
      for (const {type,delimiter,decimal,...mapping} of marker.sources) {
        assert.equal(type,'table');
        dictionary.publicColumns.push(...Object.values(mapping));
        marker.valueColumns.push(mapping.column);
        declarations.push({marker:marker.id,context:'clip.60s',source:type,unit:marker.units[0],layout:{delimiter,decimal,mapping}});
      }
      dictionary.publicColumns=[...new Set(dictionary.publicColumns)];
      assert.equal(new Set(declarations.map(recipeKey)).size,3);
    }
    await writeFile(terms,JSON.stringify({...dictionary,...dates,channel,peers}));
    vocab = run('vocabulary',terms,author.pem,opts.env.LIFEMESH_DISCOVERY_VOCABULARY);
    const output = child('serve');
    const endpoint = await until(()=>output().includes('\n') && JSON.parse(output()).origin);
    if (origin) assert.equal(endpoint,origin);
    origin = endpoint;
  }
  const relay = await startRelayServer(await createRuntime({catalog:{file:feed,publicKey:publisher.pub,channel}}),{port:0});
  cleanup.push(()=>relay.close());
  const url = relay.url + '/v1/measurements/catalog.jws';
  const first = await sample('discovery/host/first.csv');
  const second = await sample('discovery/host/next.csv');
  const answer = (await sample('discovery/host/flash-output.json')).toString();
  const posts = [];
  let replayCalls = 0;
  async function install(name,bytes,automatic=false,bootstrap=false) {
    const paths = dataPaths(join(root,name));
    await ensureDataDirs(paths);
    const pass = randomUUID();
    const network = [];
    const vault = new VaultService({paths,autoLockMinutes:0,secretStore:memorySecretStore(),catalog:{
      url,channel,publicKey:publisher.pub,discoveryOrigin:origin,discoveryPublicKey:author.pub,
      autoUpdate:automatic,intervalMinutes:1,fetchImpl:async(input,init)=>{
        const addr = new URL(String(input));
        assert.ok([origin,relay.url].includes(addr.origin));
        assert.equal(addr.search,'');
        network.push(addr.pathname);
        const res = await fetch(input,init);
        if (init?.method==='POST') {
          assert.equal(addr.pathname,'/v1/checks');
          const {proof,installation} = JSON.parse(String(init.body));
          const data = Buffer.from(proof.split('.')[1],'base64url').toString();
          assert.doesNotMatch(data,/private_note|PRIVATE|2026-07|2026-08|\.csv|demo-clip|person-|@/i);
          assert.equal(JSON.parse(data).verdict,'pass');
          assert.equal(JSON.parse(data).vocabulary,vocab.digest);
          assert.equal(res.status,204);
          posts.push({name,installation,signal:JSON.parse(data).signal});
        }
        return res;
      },
    }});
    cleanup.push(()=>vault.lock());
    const challenge = await vault.init(pass);
    await vault.confirmMnemonicChallenge(challenge.challengePositions.map(p=>challenge.mnemonic24Words.split(' ')[p]));
    if (bootstrap && automatic) vault.measurements.setAutomatic(false);
    const {profileId:id} = await vault.createProfile({displayName:'person-'+name,relationship:'self',biologicalSex:'unknown',
      defaultReferenceGenome:'GRCh38',allowDemandMatching:false,allowAnonymousCount:false});
    const api = vault.measurements;
    const adapt = api.adaptation;
    if (!bootstrap) {
      await api.checkForUpdates();
      assert.equal(api.status().version,1);
    }
    const {sourceId} = api.capture(id,name+'.csv',bytes);
    const view = () => api.query({profileId:id,points:8});
    assert.equal(view().totalSeries,0);
    assert.equal(view().totalSources,1);
    assert.equal(network.filter(x=>x!=='/v1/measurements/catalog.jws').length,0);
    return {id,sourceId,api,adapt,view,vault,pass,network,enable:()=>adapt.consent(id,true,pass)};
  }
  async function pilot() {
    await serve();
    const a = await install('A',first);
    const b = await install('B',second);
    const c = await install('C',Buffer.from(first.toString().replace(';41;',';32;').replace(';68;',';71;')));
    const d = await install('D',Buffer.from(second.toString().replace(';97;',';103;')),timer);
    const selection = () => ({provider:'replay-only',model:'flash-fixture'});
    const host = { selection,async solve(prompt) {
      assert.equal(fingerprint(prompt),'81686cf0b1289ea0d2bbe47af42e647aa7f47cf66ab2343457801291bfe8a71b');
      replayCalls++;
      return {text:answer};
    }};
    const task = await a.adapt.prepare(a.id,selection());
    assert.equal(task.state,'ask');
    assert.equal(replayCalls,0);
    const trial = await a.adapt.solve(a.id,task.token,host);
    assert.equal(trial.state,'trial');
    assert.equal(trial.latest,68);
    assert.equal(trial.count,2);
    assert.equal(trial.contribution,'off');
    assert.equal(a.view().adaptation.local.length,0);
    a.adapt.use(a.id,trial.token);
    assert.equal(a.view().adaptation.local[0].latest,68);
    assert.equal(a.view().totalSeries,0);
    assert.equal(posts.length,0);
    await a.enable();
    await until(()=>posts.length===1);
    const poll = async () => (await fetch(origin+'/v1/candidates')).json();
    const pool = await poll();
    assert.equal(pool.candidates.length,1);
    assert.doesNotMatch(JSON.stringify(pool),/installation|proof|private_note|PRIVATE|2026-07/);
    a.adapt.undo(a.id,trial.id);
    assert.equal(a.view().adaptation.local.length,0);
    assert.equal(a.view().totalSources,1);
    const again = await a.adapt.prepare(a.id);
    assert.equal(again.source,'peers');
    assert.equal(again.contribution,'already');
    a.adapt.use(a.id,again.token);
    await a.vault.lock();
    await a.vault.unlock(a.pass);
    assert.equal(a.view().adaptation.local[0].latest,68);
    await b.enable();
    await until(()=>posts.length===2);
    const another = await b.adapt.prepare(b.id);
    assert.equal(another.latest,97);
    assert.equal(another.source,'peers');
    b.adapt.cancel();
    await b.adapt.synchronize(b.id);
    assert.equal(posts.length,2);
    assert.equal(run('publish',publisher.pem).waiting,1);
    assert.equal(await readFile(feed,'utf8'),signed);
    assert.deepEqual(run('statistics'),[]);
    const published = child('publish',publisher.pem,'--watch');
    await c.enable();
    await until(()=>posts.length===3);
    assert.equal(new Set(posts.map(e=>e.installation)).size,3);
    const issued = await until(()=>published().includes('"version"') && JSON.parse(published()),24000);
    assert.equal(issued.applied,1);
    const next = await verifyCatalog(await readFile(feed,'utf8'),publisher.pub);
    assert.equal(next.version,2);
    assert.deepEqual(next.definitions.slice(0,-1),v1.definitions);
    assert.equal((await poll()).candidates.length,0);
    if (timer) await until(()=>d.api.status().version===2,85000);
    else await d.api.checkForUpdates();
    assert.equal(d.view().series[0].points[0].value,103);
    assert.equal(d.view().adaptation.enabled,false);
    assert.ok(d.network.every(p=>p==='/v1/measurements/catalog.jws'));
    for (const who of [a,b,c]) {
      await who.api.checkForUpdates();
      assert.equal(who.view().adaptation.local.length,0);
      assert.equal(who.view().totalSeries,1);
    }
    assert.equal(replayCalls,1);
    assert.equal(posts.length,3);
    const readings = [a,b,c,d].map(x=>x.view().series[0].points.map(p=>p.value));
    assert.deepEqual(readings,[[41,68],[97],[32,71],[103]]);
    console.log(JSON.stringify({isolatedVaults:4,liveModelCalls:0,replayedModelAnswers:replayCalls,localTrial:true,undo:true,
      retainedAfterUnlock:true,threshold:3,distinctContributors:3,unchangedAtTwo:true,publishedAutomatically:true,
      timerBackfill:timer,nonParticipantRequests:d.network,privateCellsInChecks:0,version:next.version,readings},null,2));
  }
  async function stable() {
    // The installation identity is scoped to the pinned origin, even before its first release.
    // Keep the port reserved until the test authority has all ten public keys.
    const port = createServer(socket=>socket.destroy());
    port.listen(0,'127.0.0.1');
    await once(port,'listening');
    cleanup.push(async()=>{if (port.listening) await new Promise(r=>port.close(r));});
    opts.env.LIFEMESH_DISCOVERY_PORT = String(port.address().port);
    origin = 'http://127.0.0.1:' + port.address().port;
    const enrolled = [], keys = [], expected = [];
    const samples = await Promise.all(['zh','en','de'].map(lang=>sample('discovery/steps-'+lang+'.csv')));
    for (let n=0;n<11;n++) {
      const kind = n%3;
      const offset = n*10;
      const values = [[52],[73,79],[67]][kind];
      const localized = samples.map(bytes=>Buffer.from(bytes.toString().replace(/([,;])(52|73|79|67)(?=[,;])/g,
        (_,sep,val)=>sep+String(Number(val)+offset))));
      const member = await install('member-'+n,localized[kind],true,true);
      // Preserve each original input and observe all three bindings separately
      // on every admitted installation. The outsider keeps one input only.
      if (n<10) for (const [index,bytes] of localized.entries()) {
        if (index!==kind) member.api.capture(member.id,'additional-'+index+'.csv',bytes);
      }
      assert.equal(member.view().totalSources,n<10 ? 3 : 1);
      assert.equal(member.view().totalSeries,0);
      const {installation} = await member.enable();
      assert.ok(installation);
      assert.equal(member.network.length,0);
      enrolled.push(member);
      keys.push(installation);
      expected.push(values.map(v=>v+offset));
    }
    assert.equal(new Set(keys).size,11);
    const admitted = keys.slice(0,10);
    const outsider = enrolled.pop();
    await new Promise(resolve=>port.close(resolve));
    await serve(admitted);
    const published = child('publish',publisher.pem,'--watch');
    const reader = await install('reader',Buffer.from(samples[0].toString().replace(',52,',',204,')),timer);
    const activate = async member => {
      member.api.setAutomatic(true);
      await member.api.checkForUpdates();
    };
    const checkVotes = count => {
      assert.equal(posts.length,count*declarations.length);
      return declarations.map(declaration=>{
        const votes = posts.filter(p=>recipeKey(p.signal)===recipeKey(declaration));
        assert.equal(votes.length,count);
        assert.deepEqual(new Set(votes.map(p=>p.installation)),new Set(admitted.slice(0,count)));
        return votes.length;
      });
    };
    for (const member of enrolled.slice(0,9)) await activate(member);
    await until(()=>posts.length===9*declarations.length);
    const atNine = checkVotes(9);
    await outsider.api.checkForUpdates();
    const preview = await outsider.adapt.prepare(outsider.id);
    assert.equal(preview.state,'trial');
    assert.equal(preview.contribution,'not_enrolled');
    assert.equal(preview.latest,expected.at(-1).at(-1));
    outsider.adapt.cancel();
    assert(!outsider.network.includes('/v1/checks'));
    const lookups = enrolled[0].network.filter(p=>p==='/v1/candidates').length;
    await enrolled[0].adapt.synchronize(enrolled[0].id);
    assert.equal(enrolled[0].network.filter(p=>p==='/v1/candidates').length,lookups+1);
    checkVotes(9);
    assert.deepEqual(run('publish',publisher.pem),{version:1,waiting:3,applied:0,blocked:0});
    assert.equal(await readFile(feed,'utf8'),signed);
    await activate(enrolled.at(-1));
    await until(()=>posts.length===10*declarations.length);
    const atTen = checkVotes(10);
    const issued = await until(()=>published().includes('"version"') && JSON.parse(published()),24000);
    assert.deepEqual(issued,{version:2,waiting:0,applied:3,blocked:0});
    const next = await verifyCatalog(await readFile(feed,'utf8'),publisher.pub);
    assert.equal(next.version,2);
    assert.equal(next.channel,'stable');
    assert.deepEqual(next.definitions.slice(0,-1),v1.definitions);
    assert.equal(next.definitions.at(-1).sources.length,3);
    if (timer) await until(()=>reader.api.status().version===2,85000);
    else await reader.api.checkForUpdates();
    assert.equal(reader.view().series[0].points[0].value,204);
    assert.equal(reader.view().adaptation.enabled,false);
    assert.ok(reader.network.every(p=>p==='/v1/measurements/catalog.jws'));
    const members = [...enrolled,outsider];
    for (const member of members) {
      await member.api.checkForUpdates();
      assert.equal(member.view().adaptation.local.length,0);
      assert.equal(member.view().totalSeries,1);
    }
    const readings = members.map(m=>m.view().series[0].points.filter(p=>p.sourceId===m.sourceId).map(p=>p.value));
    assert.deepEqual(readings,expected);
    for (const [index,member] of enrolled.entries()) {
      assert.deepEqual(member.view().series[0].points.map(p=>p.value),[73,79,52,67].map(n=>n+10*index));
      assert.equal(member.network.filter(p=>p==='/v1/checks').length,declarations.length);
    }
    assert(!outsider.network.includes('/v1/checks'));
    checkVotes(10);
    console.log(JSON.stringify({channel,isolatedVaults:12,authority:'ephemeral signed list of ten local installation keys',
      automaticEnrollment:false,liveModelCalls:0,threshold:10,distinctContributors:10,unchangedAtNine:true,
      verifiedBindings:declarations.length,checksPerBinding:{atNine,atTen},totalReceipts:posts.length,
      outsiderLocalTrial:preview.latest,outsiderPosts:0,outsiderReceived:true,duplicatePosts:0,publishedAutomatically:true,
      timerBackfill:timer,nonParticipantRequests:reader.network,nonParticipantReading:204,privateCellsInChecks:0,
      version:next.version,readings},null,2));
  }
  if (channel==='stable') await stable();
  else await pilot();
} finally {
  for (const close of cleanup.reverse()) await close();
  await rm(root,{recursive:true,force:true});
}
