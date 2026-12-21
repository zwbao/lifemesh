/**
 * Network-isolated sandbox for research scripts (docs/02 §5).
 *
 * dsh's own sandbox confines *file writes* only — on macOS it is a Seatbelt
 * profile without a network clause and on Linux bwrap without `--unshare-net`.
 * LifeMesh wraps that confinement in a second, outer layer that denies the
 * network outright, then checks the policy against a live local control before any
 * research code runs. No proof, no run.
 */
import { spawn, spawnSync } from 'node:child_process';
import { readdir, readFile } from 'node:fs/promises';
import type { Context } from '@deepseek-ai/cordis';
import type { SandboxEnforcement, SandboxProvider } from '@deepseek-ai/dsh-sandbox';

export type IsolationBackend = 'seatbelt' | 'bwrap' | 'unshare' | 'docker' | 'none';

export interface NetworkIsolation {
  backend: IsolationBackend;
  /** argv prefix that makes every following process network-less. */
  prefix: string[];
  detail: string;
}

/** macOS: everything allowed except any socket traffic. */
const SEATBELT_NO_NETWORK = '(version 1)(allow default)(deny network*)';

// A supervisor outside the candidate sandbox keeps one real loopback listener open.
// No DNS, no public IP and no health data. Both children run identical code.
// A startup error, timeout, outright crash or an already-restricted parent is inconclusive.
const CONTROL = `
const net=require('node:net'),fs=require('node:fs');
const namespace=process.platform==='linux'?fs.readlinkSync('/proc/self/ns/net'):'';
const client=net.connect({host:'127.0.0.1',port:Number(process.argv[1])});
function report(status){console.log(JSON.stringify({status,namespace}));client.destroy()}
client.once('connect',()=>report('connected'));
client.once('error',err=>report(err.code));
client.setTimeout(1500,()=>process.exit(2));
`;
const SUPERVISOR = `
const {spawnSync}=require('node:child_process');
const {prefix,backend}=JSON.parse(process.argv[1]),probe=process.argv[2];
const server=require('node:net').createServer(socket=>socket.destroy());
server.listen(0,'127.0.0.1',()=>{
  function run(args){
    const [runner,...rest]=[...args,process.execPath,'-e',probe,String(server.address().port)];
    const r=spawnSync(runner,rest,{timeout:4000,encoding:'utf8',stdio:['ignore','pipe','ignore'],maxBuffer:1024});
    if(r.error||r.signal||r.status!==0)throw Error('inconclusive');
    return JSON.parse(r.stdout);
  }
  const before=run([]);
  if(before.status!=='connected')process.exit(2);
  const inner=run(prefix);
  const ok=backend==='seatbelt'?['EPERM','EACCES'].includes(inner.status):
    before.namespace&&inner.namespace&&inner.namespace!==before.namespace&&
    ['ENETUNREACH','ECONNREFUSED','EPERM','EACCES','EHOSTUNREACH'].includes(inner.status);
  server.close();
  if(!ok)process.exitCode=2;else console.log('verified');
});
`;

export function hasBinary(command: string): boolean {
  const result = spawnSync('/bin/sh', ['-c', `command -v ${JSON.stringify(command)} >/dev/null 2>&1`], { stdio: 'ignore' });
  return result.status === 0;
}

/** Pick the strongest isolation the machine offers. `binaries` is injectable for tests. */
export function networkIsolation(
  platform: NodeJS.Platform = process.platform,
  binaries: ReadonlySet<string> = new Set(['bwrap', 'unshare'].filter(hasBinary)),
  dockerImage?: string,
): NetworkIsolation {
  if (dockerImage && hasBinary('docker')) {
    return { backend: 'docker', prefix: ['docker', 'run', '--rm', '--pull', 'never', '--network', 'none'], detail: `docker run --network none (${dockerImage})` };
  }
  if (platform === 'darwin') {
    return { backend: 'seatbelt', prefix: ['/usr/bin/sandbox-exec', '-p', SEATBELT_NO_NETWORK], detail: 'macOS Seatbelt profile (deny network*)' };
  }
  if (platform === 'linux' && binaries.has('bwrap')) {
    return {
      backend: 'bwrap',
      prefix: ['bwrap', '--unshare-net', '--unshare-user', '--bind', '/', '/', '--dev-bind', '/dev', '/dev', '--proc', '/proc', '/proc'],
      detail: 'bubblewrap --unshare-net',
    };
  }
  if (platform === 'linux' && binaries.has('unshare')) {
    return { backend: 'unshare', prefix: ['unshare', '--user', '--map-root-user', '--net'], detail: 'util-linux unshare --net (user namespace)' };
  }
  return { backend: 'none', prefix: [], detail: 'no network isolation backend available' };
}

export class SandboxIsolationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'SandboxIsolationError';
  }
}

export function probeNetworkIsolation(isolation: NetworkIsolation): boolean {
  const {backend,prefix}=isolation;
  const [exe,first,profile]=prefix;
  if (backend==='seatbelt') {
    if (process.platform!=='darwin'||exe!=='/usr/bin/sandbox-exec'||prefix.length!==3||first!=='-p'||!profile?.includes('(deny network*)')) return false;
  } else if (backend==='unshare'||backend==='bwrap') {
    if (process.platform!=='linux'||exe!==backend||!prefix.includes(backend==='bwrap'?'--unshare-net':'--net')) return false;
  } else return false;
  const result=spawnSync(process.execPath,['-e',SUPERVISOR,JSON.stringify({backend,prefix}),CONTROL],{
    cwd:'/',env:sandboxEnv('/'),timeout:10_000,encoding:'utf8',stdio:['ignore','pipe','ignore'],maxBuffer:64,
  });
  return !result.error&&!result.signal&&result.status===0&&result.stdout.trim()==='verified';
}

export interface IsolatedRunOptions {
  argv: string[];
  /** Working directory with the script and read-only inputs. */
  cwd: string;
  /** The only writable directory (dsh "workspace-write" root). */
  outputDir: string;
  env?: Record<string, string>;
  /** Default 300 000 ms (PRD: 300 s). */
  timeoutMs?: number;
  /** Default 8 GiB RSS of the whole process group. */
  memoryBytes?: number;
  /** Default 1 MiB per stream. */
  maxOutputBytes?: number;
  signal?: AbortSignal;
  isolation?: NetworkIsolation;
}

export interface IsolatedRunResult {
  exitCode: number | null;
  signal: string | null;
  stdout: string;
  stderr: string;
  stdoutTruncated: boolean;
  stderrTruncated: boolean;
  timedOut: boolean;
  memoryExceeded: boolean;
  durationMs: number;
  fileEnforcement: SandboxEnforcement | 'none';
  network: NetworkIsolation;
  networkVerified: boolean;
  argv: string[];
}

/** Environment every sandboxed process gets: no API keys, no DSH internals, no home credentials. */
export function sandboxEnv(cwd: string, extra?: Record<string, string>): Record<string, string> {
  return {
    PATH: '/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin',
    HOME: cwd,
    TMPDIR: cwd,
    LANG: 'C.UTF-8',
    LC_ALL: 'C.UTF-8',
    PYTHONDONTWRITEBYTECODE: '1',
    PYTHONUNBUFFERED: '1',
    // Policy arguments must not inject credentials, preload code or replace the interpreter.
    ...(extra?.TMPDIR ? { TMPDIR:extra.TMPDIR } : {}),
  };
}

/** Sum of resident memory of a whole process group in bytes; undefined when it cannot be measured. */
export async function processGroupRssBytes(pgid: number, platform = process.platform): Promise<number | undefined> {
  if (platform === 'darwin') {
    const out = spawnSync('/bin/ps', ['-o', 'rss=', '-g', String(pgid)], { encoding: 'utf8' });
    if (out.status !== 0) return undefined;
    return out.stdout
      .split('\n')
      .reduce<number>((sum, line) => sum + (Number(line.trim()) || 0), 0) * 1024;
  }
  if (platform === 'linux') {
    try {
      let total = 0;
      for (const entry of await readdir('/proc')) {
        if (!/^\d+$/.test(entry)) continue;
        try {
          const stat = await readFile(`/proc/${entry}/stat`, 'utf8');
          const afterComm = stat.slice(stat.lastIndexOf(')') + 2).split(' ');
          const pgrp = Number(afterComm[2]);
          const rssPages = Number(afterComm[21]);
          if (pgrp === pgid && Number.isFinite(rssPages)) total += rssPages * 4096;
        } catch {
          // the process exited between readdir and read
        }
      }
      return total;
    } catch {
      return undefined;
    }
  }
  return undefined;
}

function collect(stream: NodeJS.ReadableStream, maxBytes: number, onChunk: (text: string) => void): { text: () => string; truncated: () => boolean } {
  const chunks: Buffer[] = [];
  let size = 0;
  let overflow = false;
  stream.on('data', (chunk: Buffer) => {
    const remaining = maxBytes - size;
    if (remaining <= 0) {
      overflow = true;
      return;
    }
    const kept = chunk.subarray(0, remaining);
    if (kept.length < chunk.length) overflow = true;
    chunks.push(kept);
    size += kept.length;
    onChunk(kept.toString('utf8'));
  });
  return { text: () => Buffer.concat(chunks).toString('utf8'), truncated: () => overflow };
}

/**
 * Run `argv` with no network, read-only filesystem except `outputDir`, a wall
 * clock and a memory ceiling. Throws `SandboxIsolationError` before starting
 * when isolation cannot be proven.
 */
export async function runIsolated(ctx: Context | undefined, options: IsolatedRunOptions): Promise<IsolatedRunResult> {
  if (options.signal?.aborted) throw new SandboxIsolationError('request cancelled');
  const isolation = structuredClone(options.isolation ?? networkIsolation());
  if (!probeNetworkIsolation(isolation)) {
    throw new SandboxIsolationError(`refusing to run: network isolation is not in effect (${isolation.detail})`);
  }
  let argv = options.argv;
  let fileEnforcement: SandboxEnforcement | 'none' = 'none';
  const sandbox = ctx?.get('sandbox') as SandboxProvider | undefined;
  // A network-only profile must not be reported as file confinement.
  if (!sandbox && ((isolation.backend === 'bwrap' && isolation.prefix.includes('--ro-bind')) ||
       (isolation.backend === 'seatbelt' && isolation.prefix[2]?.includes('(deny file-write*)')))) fileEnforcement = 'partial';
  if (sandbox) {
    try {
      const confined = sandbox.confine(options.argv, { mode: 'workspace-write', workspaceRoot: options.outputDir });
      argv = confined.argv;
      fileEnforcement = confined.enforcement;
    } catch (error) {
      throw new SandboxIsolationError(`filesystem confinement unavailable: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
  const finalArgv = [...isolation.prefix, ...argv];
  const started = Date.now();
  const child = spawn(finalArgv[0]!, finalArgv.slice(1), { cwd: options.cwd, env: sandboxEnv(options.cwd, options.env), stdio: ['ignore', 'pipe', 'pipe'], detached: true });
  const stdout = collect(child.stdout!, options.maxOutputBytes ?? 1024 * 1024, () => undefined);
  const stderr = collect(child.stderr!, options.maxOutputBytes ?? 1024 * 1024, () => undefined);

  const state = { timedOut: false, memoryExceeded: false };
  let terminating = false;
  const kill = (reason: 'timeout' | 'memory' | 'abort'): void => {
    if (terminating) return;
    terminating = true;
    if (reason === 'timeout') state.timedOut = true;
    if (reason === 'memory') state.memoryExceeded = true;
    try {
      if (child.pid) process.kill(-child.pid, 'SIGTERM');
      else child.kill('SIGTERM');
    } catch {
      child.kill('SIGTERM');
    }
    setTimeout(() => {
      if (child.exitCode!==null||child.signalCode!==null) return;
      try {
        if (child.pid) process.kill(-child.pid, 'SIGKILL');
        else child.kill('SIGKILL');
      } catch {
        child.kill('SIGKILL');
      }
    }, 5000).unref();
  };

  const timeoutMs = options.timeoutMs ?? 300_000;
  const timer = setTimeout(() => kill('timeout'), timeoutMs);
  const memoryBytes = options.memoryBytes ?? 8 * 1024 * 1024 * 1024;
  let measuring = false;
  const monitor = setInterval(async () => {
    if (!child.pid || measuring) return;
    measuring = true;
    try {
      const rss = await processGroupRssBytes(child.pid);
      if (rss !== undefined && rss > memoryBytes) kill('memory');
    } finally {
      measuring = false;
    }
  }, 500);
  const onAbort = (): void => kill('abort');
  options.signal?.addEventListener('abort', onAbort, { once: true });
  if (options.signal?.aborted) onAbort();

  const outcome = await new Promise<{ exitCode: number | null; signal: string | null }>((resolve, reject) => {
    child.once('error', reject);
    child.once('close', (exitCode, signal) => resolve({ exitCode, signal }));
  }).finally(() => {
    clearTimeout(timer);
    clearInterval(monitor);
    options.signal?.removeEventListener('abort', onAbort);
  });

  return {
    exitCode: outcome.exitCode,
    signal: outcome.signal,
    stdout: stdout.text(),
    stderr: stderr.text(),
    stdoutTruncated: stdout.truncated(),
    stderrTruncated: stderr.truncated(),
    timedOut: state.timedOut,
    memoryExceeded: state.memoryExceeded,
    durationMs: Date.now() - started,
    fileEnforcement,
    network: isolation,
    networkVerified: true,
    argv: finalArgv,
  };
}
