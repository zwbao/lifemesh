#!/usr/bin/env node
/** Assemble one local DSH bundle. The source tree stays usable as a TS workspace.
 * Reuse tsdown for first-party code, pnpm for the locked runtime graph and npm pack
 * for bundled dependencies. Never run third-party lifecycle scripts or publish.
 */
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { constants } from 'node:fs';
import { copyFile, cp, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { build } from 'tsdown';
import { LIFEMESH_RELEASE } from '../../packages/dsh-health-core/src/host/release.ts';

const here=dirname(fileURLToPath(import.meta.url));
const root=resolve(here,'../..'), packages=join(root,'packages');
const suite=join(packages,'dsh-health-suite');
const output=resolve(process.env.LIFEMESH_PACKAGE_DIR||join(root,'dist','plugin'));
const lock=join(here,'pnpm-lock.yaml');
const refresh=process.argv.includes('--refresh-lock');
const json=async file=>JSON.parse(await readFile(file,'utf8'));
const pkg=await json(join(suite,'package.json'));
const arch=process.arch, platform=process.platform;
const vecOs=platform==='win32'?'windows':platform;
const vecPackage=`sqlite-vec-${vecOs}-${arch}`;
const vecLib=`vec0.${platform==='darwin'?'dylib':platform==='win32'?'dll':'so'}`;
const packedHelpers=['@deepseek-ai/dsh-tools','@deepseek-ai/dsh-scope'];
const deepseek=createRequire(createRequire(join(packages,'dsh-health-core','package.json')).resolve(packedHelpers[0]));
const helperDir=id=>resolve(dirname(deepseek.resolve(id)),'..');
const workspacePackages=(await readdir(packages)).filter(p=>p.startsWith('dsh-health-') && p!=='dsh-health-cli').sort();

// Keep the same versions as the installed workspace. The standalone lock also pins
// indirect dependencies, which the monorepo resolves against different peer groups.
async function runtimeDependencies() {
  const result={};
  for(const name of workspacePackages){
    const dir=join(packages,name);
    const {dependencies}=await json(join(dir,'package.json'));
    for(const id of Object.keys(dependencies??{})){
      if(id.startsWith('@lifemesh/')) continue;
      const {version}=await json(join(dir,'node_modules',id,'package.json'));
      if(result[id]) assert.equal(result[id], version,'Conflicting dependency '+id);
      result[id]=version;
    }
  }
  // The optional S3 driver is a dynamic import and the CQL worker uses require.resolve.
  result['@aws-sdk/client-s3']=(await json(join(packages,'dsh-health-vault/node_modules/@aws-sdk/client-s3/package.json'))).version;
  for(const id of ['@deepseek-ai/cordis','@deepseek-ai/schemastery','@deepseek-ai/dsh-brand','@deepseek-ai/dsh-util-values','@deepseek-ai/dsh-llm']){
    const meta=await json(join(helperDir(id),'package.json'));
    assert.equal(meta.name,id);
    result[id]=meta.version;
  }
  return Object.fromEntries(Object.entries(result).sort(([a],[b])=>a.localeCompare(b,'en')));
}

const scratch=await mkdtemp(join(tmpdir(),'lifemesh-plugin-'));
const stage=join(scratch,'package');
const run=(cmd,args,dir=stage)=>execFileSync(cmd,args,{
  cwd:dir,encoding:'utf8',stdio:['ignore','pipe','inherit'],timeout:180000,maxBuffer:24*1024*1024,
  env:{...process.env,npm_config_ignore_scripts:'true',npm_config_audit:'false'},
});

try {
  await build({
    config:false, cwd:root, entry:{index:'packages/dsh-health-suite/src/index.ts'}, outDir:stage,
    target:'node22',platform:'node',format:'esm',fixedExtension:false,dts:false,
    deps:{ neverBundle:true, alwaysBundle:[/^@lifemesh\//,...packedHelpers], onlyBundle:packedHelpers },
  });
  const dependencies=await runtimeDependencies();
  const manifest={
    name:pkg.name, version:pkg.version, icon:pkg.icon, lifemeshRelease:LIFEMESH_RELEASE, private:true, type:'module', description:pkg.description, license:pkg.license,
    os:[platform], cpu:[arch], engines:(await json(join(root,'package.json'))).engines,
    exports:{'.':'./index.js','./client':'./client.js','./package.json':'./package.json'},
    dsh:{...pkg.dsh,bundle:{patch:'./cordis.patch.yml'}},
    files:['index.js','client.js','icon.svg','web','skills','sidecar','cordis.patch.yml','THIRD_PARTY.txt'],
    dependencies,bundleDependencies:Object.keys(dependencies),
  };
  await writeFile(join(stage,'package.json'),JSON.stringify(manifest,null,2)+'\n');
  const stageLock=join(stage,'pnpm-lock.yaml');
  if(!refresh) await copyFile(lock,stageLock);
  const install=['install','--offline','--ignore-scripts','--prod','--node-linker=hoisted',
    '--config.package-import-method=copy',refresh?'--no-frozen-lockfile':'--frozen-lockfile'];
  run('pnpm',install);
  // npm pack interprets the upstream sqlite-vec 0.1.9 "files": [] as empty and
  // silently drops both the loader and its extension. Scope this to private copies.
  for(const [id,files] of [['sqlite-vec',['index.cjs','index.mjs','index.d.ts']],[vecPackage,[vecLib]]]){
    const file=join(stage,'node_modules',id,'package.json');
    const meta=await json(file);
    if(meta.version==='0.1.9' && Array.isArray(meta.files) && !meta.files.length){
      meta.files=files;
      await rm(file);
      await writeFile(file,JSON.stringify(meta,null,2)+'\n',{flag:'wx'});
    }
  }
  await copyFile(join(suite,'icon.svg'),join(stage,'icon.svg'));
  await copyFile(join(suite,'src/client.js'),join(stage,'client.js'));
  await copyFile(join(root,'profiles/lifemesh.patch.yml'),join(stage,'cordis.patch.yml'));
  const filter=file=>!['.DS_Store','__pycache__','.venv'].includes(basename(file)) && !file.endsWith('.pyc');
  await cp(join(packages,'dsh-health-ui/src/web'),join(stage,'web'),{recursive:true,filter});
  await mkdir(join(stage,'skills/lifemesh-adapt'),{recursive:true});
  await copyFile(join(root,'.dsh/skills/lifemesh-adapt/SKILL.md'),join(stage,'skills/lifemesh-adapt/SKILL.md'));
  const sidecar='sidecar/lifemesh-bio-sidecar';
  for(const name of ['src','README.md','pyproject.toml','uv.lock']){
    await cp(join(root,sidecar,name),join(stage,sidecar,name),{recursive:true,filter});
  }
  const notices=await Promise.all(packedHelpers.map(async id=>id+'\n'+await readFile(join(helperDir(id),'LICENSE'),'utf8')));
  await writeFile(join(stage,'THIRD_PARTY.txt'),notices.join('\n\n'));
  const [{filename}]=JSON.parse(run('npm',['pack','--offline','--ignore-scripts','--json','--pack-destination',scratch]));
  const tarball=join(scratch,filename);
  const audit=join(scratch,'check');
  await mkdir(audit);
  run('tar',['-xzf',tarball,'-C',audit]);
  const unpacked=join(audit,'package');
  run(process.execPath,['--input-type=module','-e',`
    import assert from 'node:assert/strict';
    import {createRequire} from 'node:module';
    import {readFileSync} from 'node:fs';
    import {CHILDREN} from './index.js';
    import Database from 'better-sqlite3-multiple-ciphers';
    import * as vec from 'sqlite-vec';
    assert.equal(CHILDREN.length,8);
    const registry=CHILDREN.find(([key])=>key==='copilot')[1].validateToolSchemas();
    assert.deepEqual(registry.sort(),['health_compute','health_discover']);
    const db=new Database(':memory:');
    try { vec.load(db); assert(db.prepare('select vec_version() as v').get().v); }
    finally { db.close(); }
    const load=createRequire(import.meta.url);
    for(const id of ['cql-exec-fhir','cql-execution','cql-execution/lib/elm/builder.js']) load.resolve(id);
    const {icon}=JSON.parse(readFileSync('package.json','utf8'));
    assert.deepEqual(readFileSync(icon),readFileSync('web/lifemesh.svg'));
    for(const file of ['skills/lifemesh-adapt/SKILL.md','web/index.html','web/lifemesh-banner.png','web/views/adapt.js','web/views/measurements.js','client.js','cordis.patch.yml','sidecar/lifemesh-bio-sidecar/pyproject.toml']) assert(readFileSync(file).length);
    await import('@aws-sdk/client-s3');
    await import('fzstd');
  `],unpacked);
  if(refresh) await copyFile(stageLock,lock);
  const bytes=await readFile(tarball);
  const sha256=createHash('sha256').update(bytes).digest('hex');
  const artifact=filename.replace(/\.tgz$/,`-${platform}-${arch}-${sha256.slice(0,12)}.tgz`);
  await mkdir(output,{recursive:true});
  const file=join(output,artifact);
  try {await copyFile(tarball,file,constants.COPYFILE_EXCL);}
  catch(error) {
    if(error.code!=='EEXIST' || !(await readFile(file)).equals(bytes)) throw error;
  }
  console.log(JSON.stringify({artifact,bytes:bytes.length,sha256,unpacked:true,platform,arch},null,2));
} finally {
  await rm(scratch,{recursive:true,force:true,maxRetries:4,retryDelay:250});
}

