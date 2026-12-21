/**
 * Confinement for scripts that must not reach the network (docs/02 §3.5, docs/03 R6).
 *
 * `confinedIsolation` builds the strongest isolation this machine offers — a
 * Seatbelt profile that denies the network and confines reads/writes to the run
 * directory on macOS, bubblewrap with explicit read-only mounts on Linux — and
 * `regexAudit` is the local, regex-level stand-in for the sidecar's AST audit.
 * Shared by the Auto-Research sandbox and the relay's Compute-to-Data review.
 */
import { spawnSync } from 'node:child_process';
import { existsSync, realpathSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { networkIsolation, type NetworkIsolation } from './sandbox.ts';
import type { ScriptViolation } from '../contracts/sidecar.ts';

const NETWORK_MODULES = ['socket', 'urllib', 'http', 'requests', 'httpx', 'aiohttp', 'ftplib', 'smtplib', 'ssl', 'telnetlib', 'xmlrpc', 'webbrowser', 'paramiko'];
const DYNAMIC_MODULES = ['importlib', 'runpy', 'pickle', 'marshal', 'shelve'];
const PROCESS_MODULES = ['subprocess', 'ctypes', 'multiprocessing'];
const MODULE_CATEGORY = new Map<string, string>([...NETWORK_MODULES.map((m) => [m, 'network'] as const), ...DYNAMIC_MODULES.map((m) => [m, 'dynamic-code'] as const), ...PROCESS_MODULES.map((m) => [m, 'process'] as const)]);
const FORBIDDEN_IMPORT = new RegExp(`^\\s*(?:import|from)\\s+(${[...MODULE_CATEGORY.keys()].join('|')})\\b`, 'm');
const FORBIDDEN_CALL = /\b(?:os\.system|os\.popen|os\.remove|os\.unlink|subprocess\.|eval\(|exec\(|__import__\(|compile\()/;

/** Local fallback of the sidecar audit for hosts without a sidecar (regex level, still blocks the obvious). */
export function regexAudit(code: string): { ok: boolean; violations: ScriptViolation[]; imports: string[] } {
  const violations: ScriptViolation[] = [];
  code.split('\n').forEach((line, i) => {
    const match = FORBIDDEN_IMPORT.exec(line);
    if (match) violations.push({ rule: `forbidden:${MODULE_CATEGORY.get(match[1]!)}`, line: i + 1, col: 1, snippet: line.trim().slice(0, 160), severity: 'error' });
    else if (FORBIDDEN_CALL.test(line)) violations.push({ rule: 'forbidden:process', line: i + 1, col: 1, snippet: line.trim().slice(0, 160), severity: 'error' });
  });
  const imports = [...code.matchAll(/^\s*(?:import|from)\s+([\w.]+)/gm)].map((m) => m[1]!).filter((m) => !MODULE_CATEGORY.has(m.split('.')[0]!));
  return { ok: !violations.length, violations, imports: [...new Set(imports)] };
}

const interpreterDirs = new Map<string, string[]>();

/** The interpreter's own prefix directories, which a read-confined script still needs. */
export function interpreterReadDirs(python: string): string[] {
  const cached = interpreterDirs.get(python);
  if (cached) return cached;
  let dirs: string[] = [];
  try {
    const result = spawnSync(python, ['-I', '-c', 'import sys, json; print(json.dumps(sorted({sys.prefix, sys.base_prefix, sys.base_exec_prefix, sys.exec_prefix})))'], { encoding: 'utf8', timeout: 15_000 });
    if (result.status === 0) dirs = (JSON.parse(result.stdout.trim()) as string[]).filter(Boolean);
  } catch {
    dirs = [];
  }
  interpreterDirs.set(python, dirs);
  return dirs;
}

/** Seatbelt matches canonical paths: `/tmp` and `/var/folders` are symlinks on macOS. */
function canonical(p: string): string {
  try {
    return realpathSync(p);
  } catch {
    return path.resolve(p);
  }
}

interface ReadScope {
  runDir: string;
  outputDir: string;
  dataDir: string;
  researchRoot: string;
  readDirs?: string[];
  platform?: NodeJS.Platform;
  home?: string;
}

function below(p:string, root:string) {
  const rel=path.relative(root,p);
  return rel!==''&&rel!=='..'&&!rel.startsWith('..'+path.sep)&&!path.isAbsolute(rel);
}

function seatbeltProfile(reads:string[], output:string):string {
  const q=(p:string)=>JSON.stringify(p);
  const libraries=['/System','/usr/lib','/usr/share','/opt/homebrew/Cellar','/opt/homebrew/opt','/Library/Apple/System','/private/var/db/timezone'];
  const runtime=[...libraries,...reads];
  const files=['/','/dev/null','/dev/urandom','/dev/random','/dev/stdin','/dev/stdout','/dev/stderr','/etc/localtime','/private/etc/localtime',canonical(process.execPath)];
  const parents=new Set<string>(['/','/opt/homebrew','/opt/homebrew/bin','/opt/homebrew/opt','/dev','/tmp','/var']);
  for(const dir of runtime.concat(files)){
    for(let p=path.dirname(dir);p!=='/';p=path.dirname(p))parents.add(p);
  }
  return [
    '(version 1)','(allow default)','(deny network*)',
    '(deny file-read*)','(deny file-write*)',
    '(allow file-read* (regex #"^/opt/homebrew/etc/openssl@[0-9]+/openssl[.]cnf$"))',
    // A venv may point at a version alias next to the canonical interpreter.
    ...reads.slice(1).map(path.dirname).filter(p=>p!=='/'&&p!==os.homedir()&&p!=='/Users'&&p!=='/private/tmp')
      .map(p=>'(allow file-read-metadata (subpath '+q(p)+'))'),
    '(allow file-read-metadata '+[...parents].map(p=>'(literal '+q(p)+')').join(' ')+')',
    '(allow file-read* '+runtime.map(p=>'(subpath '+q(p)+')').join(' ')+' '+files.map(p=>'(literal '+q(p)+')').join(' ')+')',
    '(allow file-write* (subpath '+q(output)+') (literal "/dev/null") (literal "/dev/stdout") (literal "/dev/stderr"))',
  ].join('\n');
}

/** Only the run directory and trusted runtime files are visible. Never fall back to network-only execution. */
export function confinedIsolation(opts: ReadScope): NetworkIsolation {
  const platform=opts.platform??process.platform;
  const run=canonical(opts.runDir),output=canonical(opts.outputDir),home=canonical(opts.home??os.homedir());
  const readDirs=[...new Set((opts.readDirs??[]).map(canonical))];
  const none={backend:'none',prefix:[],detail:'verified read and write boundaries unavailable'} as const;
  const protectedDirs=[home,run,...[opts.dataDir,opts.researchRoot].filter(Boolean).map(canonical)];
  if(!below(output,run)||run==='/'||run===home||readDirs.some(p=>protectedDirs.some(d=>d===p||below(d,p))))return {...none,prefix:[]};
  const reads=[run,...readDirs];
  if(platform==='darwin'){
    const profile=seatbeltProfile(reads,output);
    return {backend:'seatbelt',prefix:['/usr/bin/sandbox-exec','-p',profile],detail:'macOS Seatbelt: explicit data reads and output writes, deny network*'};
  }
  if(platform==='linux'&&networkIsolation(platform).backend==='bwrap'){
    const dirs=[...new Set(['/usr','/bin','/lib','/lib64',canonical(process.execPath),...reads].filter(p=>existsSync(p)))];
    return {backend:'bwrap',prefix:['bwrap','--unshare-net','--unshare-ipc','--unshare-pid','--die-with-parent','--new-session',
      '--dev','/dev','--proc','/proc','--tmpfs','/tmp',...dirs.flatMap(p=>['--ro-bind',p,p]),'--bind',output,output,'--chdir',run],
      detail:'bubblewrap with explicit read-only mounts and writable output'};
  }
  return {...none,prefix:[]};
}
