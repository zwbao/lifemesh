import {test} from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync, mkdirSync, writeFileSync, readFileSync, copyFileSync, rmSync, readdirSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {spawnSync} from 'node:child_process';

const id = '@lifemesh/dsh-health-suite';
function fixture(t) {
  const root = mkdtempSync(join(tmpdir(),'lifemesh-install-'));
  t.after(() => rmSync(root,{recursive:true,force:true}));
  const entry = join(root,'install.mjs');
  copyFileSync(join(import.meta.dirname,'install.mjs'),entry);
  const dir = join(root,'profiles','test');
  mkdirSync(dir,{recursive:true});
  const set = bundles => writeFileSync(join(dir,'package.json'),JSON.stringify({
    dependencies:bundles.length ? {[id]:'file:demo'} : {},
    dsh:{profile:{bundles}}, testValue:'not-for-output',
  }));
  function run(...args) {
    const {status,stdout,stderr} = spawnSync(process.execPath,[entry,'--profile','test',...args],
      {cwd:root, env:{HOME:root, DSH_HOME:root, PATH:process.env.PATH},encoding:'utf8',timeout:5000});
    const message = stdout+stderr;
    assert(!message.includes(root) && !message.includes('not-for-output'));
    return {status,message};
  }
  return {dir,root,set,run};
}
test('missing, incomplete and duplicate registrations are kept distinct',t=>{
  const {dir,set,run} = fixture(t);
  assert.match(run('--check').message,/Profile unavailable/);
  set([]);
  assert.match(run('--check').message,/not registered/);
  set([id]);
  assert.match(run().message,/Incomplete/);
  const module = join(dir,'node_modules',id);
  mkdirSync(module,{recursive:true});
  writeFileSync(join(module,'package.json'),JSON.stringify({name:id}));
  for (const file of ['client.js','index.js','cordis.patch.yml']) writeFileSync(join(module,file),'not-for-output');
  const before = readFileSync(join(dir,'package.json'),'utf8');
  assert.match(run().message,/already registered/);
  assert.equal(readFileSync(join(dir,'package.json'),'utf8'),before);
  set([id,id]);
  assert.match(run().message,/Incomplete/);
});
test('an invalid offline package cannot change the profile',t=>{
  const {dir,root,set,run}=fixture(t);
  set([]);
  const code = readFileSync(join(root,'install.mjs'),'utf8');
  const artifact = code.match(/lifemesh-dsh-health-suite-[\w.-]+-/)[0]+code.match(/const sha = '([a-f0-9]{64})'/)[1].slice(0,12)+'.tgz';
  writeFileSync(join(root,artifact),'wrong bytes');
  const result = run('--offline');
  assert.equal(result.status,1);
  assert.match(result.message,/checksum mismatch/);
  assert.deepEqual(readdirSync(dir),['package.json']);
});

test('an install request updates older packages, while checks remain read-only',t=>{
  const {dir,set,run}=fixture(t);
  set([]);
  assert.match(run('--update','--offline').message,/not registered/);
  set([id]);
  const module=join(dir,'node_modules',id);
  mkdirSync(module,{recursive:true});
  for (const f of ['client.js','index.js','cordis.patch.yml']) writeFileSync(join(module,f),'not-for-output');
  const mark=(lifemeshRelease,version='1.0.0') => writeFileSync(join(module,'package.json'),
    JSON.stringify({name:id,version,lifemeshRelease}));
  mark(undefined);
  const update=()=>run('--update','--offline');
  assert.match(update().message,/cannot be upgraded/);
  const file=join(dir,'package.json');
  const meta=JSON.parse(readFileSync(file,'utf8'));
  meta.dependencies[id]='file:.lifemesh-packages/lifemesh-dsh-health-suite-1.0.0-darwin-arm64-000000000000.tgz';
  const before=JSON.stringify(meta);
  writeFileSync(file,before);
  assert.match(run().message,/already registered/);
  assert.match(run('--check','--update').message,/already registered/);
  assert.match(run('--offline').message,/Unknown legacy version/);
  assert.match(update().message,/Place the release package/);
  mark('UX12');
  assert.match(update().message,/Place the release package/);
  mark('UX999');
  assert.match(update().message,/cannot be upgraded/);
  mark(undefined,'2.0.0');
  assert.match(update().message,/cannot be upgraded/);
  mark('UX13');
  assert.match(run('--check').message,/Update available: UX14/);
  assert.match(run('--offline').message,/update available: UX14[\s\S]*Place the release package/);
  mark('UX14');
  assert.match(update().message,/UX14 already registered/);
  assert.match(run('--check').message,/UX14 already registered/);
  assert.equal(readFileSync(file,'utf8'),before);
  assert.deepEqual(readdirSync(dir).sort(),['node_modules','package.json']);
});
