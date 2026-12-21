import { execFile } from 'node:child_process';
import { createHash,randomUUID } from 'node:crypto';
import { link,readFile,unlink,writeFile } from 'node:fs/promises';
import { lstatSync,mkdirSync,readFileSync,realpathSync } from 'node:fs';
import { homedir } from 'node:os';
import { join,resolve } from 'node:path';
import { promisify } from 'node:util';
import { offline,running,target,type Build } from './updates.ts';

const exec = promisify(execFile);
const cli = '/Applications/DeepSeek Harness.app/Contents/Resources/runtime/cli/bin/dsh';
const id = '@lifemesh/dsh-health-suite';
const regular = (path:string) => lstatSync(path,{throwIfNoEntry:false})?.isFile();
const hash = (bytes:Buffer) => createHash('sha256').update(bytes).digest('hex');
const packageName = (prefix:string) => 'lifemesh-dsh-health-suite-1.0.0-' + target + '-' + prefix + '.tgz';
export type Profile = { name:string; dir:string };

// Only an installed copy can update itself. Both DSH and the loaded entry must
// identify the very same profile. No path or command comes from the conversation.
export function registration(profile?:Profile, entry=import.meta.dirname) {
  try {
    if (!profile || !/^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,95}$/.test(profile.name)) return;
    const home = realpathSync(process.env.DSH_HOME?.trim() || join(homedir(),'.dsh'));
    const dir = join(home,'profiles',profile.name);
    const layer = join(dir,'node_modules',id);
    if (realpathSync(profile.dir)!==dir || realpathSync(layer)!==layer || realpathSync(entry)!==layer) return;
    const manifest = (d:string) => {
      const file=join(d,'package.json');
      if (regular(file)) return JSON.parse(readFileSync(file,'utf8'));
    };
    const pkg=manifest(dir), meta=manifest(layer);
    const bundles=pkg?.dsh?.profile?.bundles, dep=pkg?.dependencies?.[id];
    if (!Array.isArray(bundles) || bundles.filter(x=>x===id).length!==1 ||
        typeof dep!=='string' || !dep.startsWith('file:') || meta?.name!==id || meta.version!=='1.0.0' ||
        !/^UX[1-9]\d{0,8}$/.test(meta.lifemeshRelease) ||
        !['index.js','client.js','cordis.patch.yml'].every(f=>regular(join(layer,f)))) return;
    const archive=resolve(dir,dep.slice(5));
    const suffix=/\/([\w.-]+-([a-f0-9]{12})\.tgz)$/.exec(archive);
    if (!suffix || suffix[1]!==packageName(suffix[2]!)) return;
    return {build:Number(meta.lifemeshRelease.slice(2)),home,dir,archive,name:profile.name};
  } catch { return; }
}
type Installed = NonNullable<ReturnType<typeof registration>>;

export function canUpgrade(current:Installed | undefined, release:Build) {
  return !!current && current.build===running && release.build>running &&
    !!release.sha256 && target==='darwin-arm64' && regular(cli) &&
    process.env.DSH_PERMISSION_MODE!=='read-only' && !offline();
}

// Accept only the bytes named by the official releases feed. Never follow
// arbitrary links from a release, run a downloaded installer, or forward headers.
export async function* download(build:Build, signal:AbortSignal) {
  if (!build.sha256 || build.name!==packageName(build.sha256.slice(0,12)) ||
      !Number.isSafeInteger(build.size) || build.size<=0 || build.size>40_000_000) throw Error();
  const url='https://github.com/zwbao/lifemesh/releases/download/v1.0.0-ux'+build.build+'/'+build.name;
  const redirect=await fetch(url,{credentials:'omit',redirect:'manual',signal});
  const destination=new URL(redirect.headers.get('location') ?? '');
  if (redirect.status!==302 || destination.origin!=='https://release-assets.githubusercontent.com' ||
      destination.username || destination.password) throw Error();
  const bytes=Buffer.alloc(build.size);
  let offset=0, progress=10;
  // Resume only the missing suffix of this same asset on transport interruption.
  for (let attempt=0; attempt<3 && offset<build.size; attempt++) {
    signal.throwIfAborted();
    const res=await fetch(destination,{credentials:'omit',redirect:'error',signal,
      headers:offset ? {range:'bytes='+offset+'-'} : {},
    });
    if (!res.body || Number(res.headers.get('content-length'))!==build.size-offset ||
        (offset===0 ? res.status!==200 : res.status!==206 ||
         res.headers.get('content-range')!=='bytes '+offset+'-'+(build.size-1)+'/'+build.size)) throw Error();
    try {
      for await (const data of res.body) {
        bytes.set(data,offset);
        offset+=data.length;
        if (offset*100>=build.size*progress && progress<100) {
          yield progress;
          progress+=10;
        }
      }
    } catch (error) {
      if (signal.aborted || error instanceof RangeError || attempt===2) throw error;
    }
  }
  if (offset!==bytes.length || hash(bytes)!==build.sha256) throw Error();
  return bytes;
}

async function* prepare(current:Installed, build:Build,signal:AbortSignal) {
  const cache=join(current.dir,'.lifemesh-packages');
  mkdirSync(cache,{recursive:true,mode:0o700});
  if (realpathSync(cache)!==cache) throw Error();
  const file=join(cache,build.name);
  if (!regular(file)) {
    const bytes=yield* download(build,signal);
    const temp=join(cache,randomUUID()+'.part');
    try {
      await writeFile(temp,bytes,{flag:'wx',mode:0o600,signal});
      await link(temp,file);
    } finally { await unlink(temp).catch(()=>{}); }
  }
  const stat=lstatSync(file);
  if (!stat.isFile() || stat.size!==build.size || hash(await readFile(file))!==build.sha256) throw Error();
  const {stdout}=await exec('/usr/bin/tar',['-xOzf',file,'package/package.json'],{
    signal,timeout:20000,maxBuffer:65536,env:{PATH:'/usr/bin:/bin'},
  });
  const meta=JSON.parse(stdout);
  if (meta.name!==id || meta.version!=='1.0.0' || meta.lifemeshRelease!=='UX'+build.build ||
      meta.dsh?.bundle?.patch!=='./cordis.patch.yml' || meta.scripts) throw Error();
  return file;
}

const busy = new Set<string>();
export async function* upgrade(current:Installed, build:Build, abort?:AbortSignal) {
  if (busy.has(current.dir)) return 'busy';
  busy.add(current.dir);
  let started=false;
  try {
    const timeout=AbortSignal.timeout(1_500_000);
    const signal=abort ? AbortSignal.any([timeout,abort]) : timeout;
    if (!canUpgrade(current,build) || signal.aborted) return 'unavailable';
    const file=yield* prepare(current,build,signal);
    yield 100;
    const before=registration(current);
    if (!canUpgrade(before,build) || before?.archive!==current.archive || signal.aborted) return 'unavailable';
    // Once DSH takes the profile lock, let it finish even if the user closes chat.
    // Don't pass provider keys, model configuration or package-manager overrides.
    started=true;
    await exec(cli,['plugin','--profile',current.name,'add','--offline','--ignore-scripts',file],{
      cwd:current.dir,timeout:120_000,maxBuffer:4_000_000,
      env:{HOME:homedir(),DSH_HOME:current.home,PATH:'/usr/bin:/bin:/usr/sbin:/sbin',DSH_TELEMETRY_MODE:'DISABLED'},
    });
    const after=registration(current);
    return after?.build===build.build && after.archive===file ? 'installed' : 'unconfirmed';
  } catch { return started ? 'unconfirmed' : 'unavailable'; }
  finally { busy.delete(current.dir); }
}
