/**
 * Lifecycle of the Python sidecar (docs/01 §7, docs/05 §4).
 *
 * First use creates an isolated virtual environment under
 * `<data>/runtime/venv` (Python 3.12 via `uv` when available, otherwise
 * `python -m venv`), installs the `lifemesh-bio-sidecar` package into it, and
 * starts `python -m lifemesh_sidecar.rpc_server` on a 0600 Unix socket. The
 * process is stopped after an idle period and restarted on the next call.
 */
import { spawn, type ChildProcess } from 'node:child_process';
import { existsSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { mkdtemp, open, readFile, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { SidecarCallOptions, SidecarCapabilities, SidecarMethodMap, SidecarMethodName, SidecarService } from '../contracts/sidecar.ts';
import type { DataPaths } from '../host/paths.ts';
import { SidecarClient, SidecarError } from './client.ts';

export interface SidecarLogger {
  info(message: string): void;
  warn(message: string): void;
  error(message: string): void;
}

export interface SidecarManagerOptions {
  paths: DataPaths;
  /** Use this interpreter as-is (dependencies must already be installed). Skips the venv bootstrap. */
  python?: string;
  /** Directory holding the sidecar's `pyproject.toml`; default: `$LIFEMESH_SIDECAR_DIR`, then a search upwards from this module. */
  packageDir?: string;
  /** `uv` binary; `false` forces `python -m venv` + `pip`. */
  uv?: string | false;
  /** Stop the process after this many idle milliseconds; 0 keeps it running. Default 10 min. */
  idleShutdownMs?: number;
  startupTimeoutMs?: number;
  installTimeoutMs?: number;
  /** Python requested from uv / looked up on PATH. Default "3.12". */
  pythonVersion?: string;
  logger?: SidecarLogger;
  env?: NodeJS.ProcessEnv;
  /** Test seam. */
  spawnImpl?: typeof spawn;
}

const quiet: SidecarLogger = { info: () => undefined, warn: () => undefined, error: () => undefined };

/** Restart ceiling: three relaunches within ten minutes stop further attempts until the window clears. */
const RESTART_WINDOW_MS = 600_000;
const MAX_RESTARTS_PER_WINDOW = 3;

export class SidecarUnavailableError extends Error {
  readonly detail: unknown;
  constructor(message: string, detail?: unknown) {
    super(message);
    this.detail = detail;
    this.name = 'SidecarUnavailableError';
  }
}

/** Locate `sidecar/lifemesh-bio-sidecar` from `$LIFEMESH_SIDECAR_DIR` or by walking up from `startDir`. */
export function defaultSidecarPackageDir(startDir: string, env: NodeJS.ProcessEnv = process.env): string | undefined {
  const fromEnv = env.LIFEMESH_SIDECAR_DIR?.trim();
  if (fromEnv) return path.resolve(fromEnv);
  let dir = path.resolve(startDir);
  for (let i = 0; i < 12; i++) {
    const candidate = path.join(dir, 'sidecar', 'lifemesh-bio-sidecar');
    if (existsSync(path.join(candidate, 'pyproject.toml'))) return candidate;
    const parent = path.dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return undefined;
}

export function findBinary(command: string, env: NodeJS.ProcessEnv = process.env): string | undefined {
  if (command.includes(path.sep)) return existsSync(command) ? command : undefined;
  for (const dir of (env.PATH ?? '').split(path.delimiter).filter(Boolean)) {
    const candidate = path.join(dir, command);
    if (existsSync(candidate)) return candidate;
  }
  return undefined;
}

export class SidecarManager implements SidecarService {
  readonly dataDir: string;
  private readonly options: SidecarManagerOptions;
  private readonly logger: SidecarLogger;
  private client?: SidecarClient;
  private child?: ChildProcess;
  private logStream?: Awaited<ReturnType<typeof open>>;
  private starting?: Promise<SidecarClient>;
  private preparing?: Promise<string>;
  private installer?: ChildProcess;
  private socketDir?: string;

  private async discardSocket(dir: string | undefined): Promise<void> {
    if (!dir) return;
    if (this.socketDir === dir) this.socketDir = undefined;
    await rm(dir, { recursive: true, force: true }).catch(() => undefined);
  }
  private generation=0;
  private capabilitiesCache?: SidecarCapabilities;
  private interpreter?: string;
  private idleTimer?: NodeJS.Timeout;
  private relaunches: number[] = [];
  private everStarted = false;
  private stopping = false;

  constructor(options: SidecarManagerOptions) {
    this.options = options;
    this.dataDir = options.paths.root;
    this.logger = options.logger ?? quiet;
  }

  get pythonBin(): string | undefined {
    return this.options.python ?? this.interpreter;
  }

  isRunning(): boolean {
    return Boolean(this.child && this.child.exitCode === null && this.client?.connected);
  }

  /** Interpreter path; bootstraps the venv on first call. */
  async interpreterPath(): Promise<string> {
    return this.ensureInterpreter();
  }

  async ready(): Promise<SidecarCapabilities> {
    return this.capabilities();
  }

  async capabilities(): Promise<SidecarCapabilities> {
    if (!this.capabilitiesCache) {
      const client = await this.ensureStarted();
      this.capabilitiesCache = await client.call<SidecarCapabilities>('system.capabilities', {}, { timeoutMs: 30_000 });
    }
    return this.capabilitiesCache;
  }

  call<K extends SidecarMethodName>(method: K, params: SidecarMethodMap[K]['params'], options?: SidecarCallOptions): Promise<SidecarMethodMap[K]['result']> {
    return this.callInner(method, params, options) as Promise<SidecarMethodMap[K]['result']>;
  }

  private async callInner(method: SidecarMethodName, params: unknown, options?: SidecarCallOptions): Promise<unknown> {
    const client = await this.ensureStarted();
    this.touchIdle();
    try {
      return await client.call(method, params, options);
    } catch (error) {
      // A dropped connection is retried once on a fresh process; a method error is the caller's.
      if (error instanceof SidecarError && !client.connected && !this.stopping) {
        const restarted = await this.ensureStarted();
        this.touchIdle();
        return restarted.call(method, params, options);
      }
      throw error;
    }
  }

  async shutdown(): Promise<void> {
    this.stopping = true;
    this.generation++;
    this.installer?.kill('SIGTERM');
    try {
      if (this.idleTimer) clearTimeout(this.idleTimer);
      this.client?.close();
      this.client = undefined;
      this.capabilitiesCache = undefined;
      this.relaunches = [];
      const child = this.child;
      this.child = undefined;
      if (child && child.exitCode === null) {
        child.kill('SIGTERM');
        await new Promise<void>((resolve) => {
          const force = setTimeout(() => child.kill('SIGKILL'), 5000);
          child.once('exit', () => {
            clearTimeout(force);
            resolve();
          });
        });
      }
      await this.discardSocket(this.socketDir);
      await this.logStream?.close().catch(() => undefined);
      this.logStream = undefined;
    } finally {
      this.stopping = false;
    }
  }

  private touchIdle(): void {
    const idle = this.options.idleShutdownMs ?? 600_000;
    if (this.idleTimer) clearTimeout(this.idleTimer);
    if (idle > 0 && this.child) this.idleTimer = setTimeout(() => void this.shutdown(), idle);
  }

  private env(): NodeJS.ProcessEnv {
    const { PATH, HOME, UV_OFFLINE, PIP_NO_INDEX, UV_CACHE_DIR } = process.env;
    return { PATH, HOME, UV_OFFLINE, PIP_NO_INDEX, UV_CACHE_DIR, ...(this.options.env ?? {}) };
  }

  /** Downloads and builds must not occupy DSH's event loop. Keep bounded
   * diagnostics and no credential-bearing installer output in UI errors. */
  private async runBinary(command: string, args: string[], timeoutMs: number): Promise<void> {
    const epoch=this.generation;
    await new Promise<void>((resolve,reject)=>{
      const child=spawn(command,args,{env:this.env(),stdio:['ignore','ignore','pipe']});
      this.installer=child;
      let timedOut=false;
      const timer=setTimeout(()=>{timedOut=true;child.kill('SIGKILL');},timeoutMs);
      let stderr='';
      child.stderr?.setEncoding('utf8');
      child.stderr?.on('data',(chunk:string)=>{stderr=(stderr+chunk).slice(-4000);});
      const clear=()=>{
        clearTimeout(timer);
        if(this.installer===child)this.installer=undefined;
      };
      child.once('error',error=>{clear();reject(new SidecarUnavailableError('无法启动本机依赖安装程序。',error));});
      child.once('close',code=>{
        clear();
        if(epoch!==this.generation) return reject(new SidecarUnavailableError('安装已中止。'));
        if(code===0 && !timedOut) return resolve();
        const hint=timedOut?'下载超时':/no space|ENOSPC/i.test(stderr)?'磁盘空间不足':
          /network|connect|offline|download|timeout/i.test(stderr)?'请检查网络或本机依赖缓存':'请检查 Python 3.12 和安装环境';
        reject(new SidecarUnavailableError(`本机分析依赖未安装完成。${hint}。重试会复用已下载的缓存。`));
      });
    });
  }

  private ensureInterpreter(): Promise<string> {
    if(!this.preparing)this.preparing=this.prepareInterpreter().finally(()=>{this.preparing=undefined;});
    return this.preparing;
  }

  /** Resolve the interpreter, creating the venv and installing the sidecar package when needed. */
  private async prepareInterpreter(): Promise<string> {
    if (this.options.python) return this.options.python;
    if (this.interpreter) return this.interpreter;
    const venvDir = this.options.paths.venv;
    const venvPython = path.join(venvDir, 'bin', 'python');
    const packageDir = this.options.packageDir ?? defaultSidecarPackageDir(path.dirname(fileURLToPath(import.meta.url)), this.options.env ?? process.env);
    const created = existsSync(venvPython);
    if (!packageDir && !created) throw new SidecarUnavailableError('sidecar package directory not found; set LIFEMESH_SIDECAR_DIR');
    if (packageDir) {
      // A venv can exist after a failed installation. Only mark a complete install,
      // and refresh the editable link when DSH moves the package during an upgrade.
      const marker = path.join(venvDir, '.lifemesh-installed');
      const manifest = await readFile(path.join(packageDir, 'pyproject.toml'));
      const expected = createHash('sha256').update(packageDir).update(manifest).digest('hex');
      if (!created || (await readFile(marker, 'utf8').catch(() => '')) !== expected) {
        this.logger.info(`preparing the sidecar environment in ${venvDir}`);
        const installTimeout = this.options.installTimeoutMs ?? 7_200_000;
        const uv = this.options.uv === false ? undefined : (this.options.uv ?? findBinary('uv', this.env()));
        if (uv) {
          if (!created) await this.runBinary(uv, ['venv', '--python', this.options.pythonVersion ?? '3.12', venvDir], installTimeout);
          await this.runBinary(uv, ['pip', 'install', '--python', venvPython, '-e', packageDir], installTimeout);
        } else {
          if (!created) {
            const python = findBinary(`python${this.options.pythonVersion ?? '3.12'}`, this.env()) ?? findBinary('python3', this.env());
            if (!python) throw new SidecarUnavailableError('neither uv nor python3 is available to create the sidecar environment');
            await this.runBinary(python, ['-m', 'venv', venvDir], installTimeout);
          }
          await this.runBinary(venvPython, ['-m', 'pip', 'install', '-e', packageDir], installTimeout);
        }
        await writeFile(marker, expected, { mode: 0o600 });
      }
    }
    this.interpreter = venvPython;
    return venvPython;
  }

  private ensureStarted(): Promise<SidecarClient> {
    if (this.isRunning()) return Promise.resolve(this.client!);
    if (this.starting) return this.starting;
    this.starting = this.start().finally(() => {
      this.starting = undefined;
    });
    return this.starting;
  }

  private async start(): Promise<SidecarClient> {
    const now = Date.now();
    this.relaunches = this.relaunches.filter((t) => now - t < RESTART_WINDOW_MS);
    if (this.everStarted) {
      if (this.relaunches.length >= MAX_RESTARTS_PER_WINDOW) {
        throw new SidecarUnavailableError(`the sidecar crashed ${MAX_RESTARTS_PER_WINDOW} times within ${RESTART_WINDOW_MS / 60_000} minutes; not restarting again yet`);
      }
      this.relaunches.push(now);
    }
    if (this.child && this.child.exitCode === null) {
      this.child.kill('SIGKILL');
      this.child = undefined;
    }
    this.client?.close();
    this.client = undefined;
    const generation=this.generation;
    const python = await this.ensureInterpreter();
    if(generation!==this.generation)throw new SidecarUnavailableError("已取消本机服务启动。");
    const { paths } = this.options;
    if (!this.logStream) this.logStream = await open(paths.sidecarLog, 'a', 0o600).catch(() => undefined);
    // AF_UNIX limits are in *bytes*. Keep the vault and logs in place. A
    // fresh owner-only directory avoids predictable paths on shared machines.
    await this.discardSocket(this.socketDir);
    const dir = Buffer.byteLength(paths.sidecarSocket) > 103 && process.platform !== 'win32'
      ? await mkdtemp('/tmp/lm-rpc-') : undefined;
    const socket = dir ? path.join(dir, 'rpc.sock') : paths.sidecarSocket;
    if (generation !== this.generation) {
      await this.discardSocket(dir);
      throw new SidecarUnavailableError('已取消本机服务启动。');
    }
    this.socketDir = dir;
    let child: ChildProcess;
    try {
      child = (this.options.spawnImpl ?? spawn)(
      python,
      ['-m', 'lifemesh_sidecar.rpc_server', '--socket', socket, '--data-dir', paths.root],
      { stdio: ['ignore', this.logStream?.fd ?? 'ignore', this.logStream?.fd ?? 'ignore'], detached: false, env: this.env() },
      );
    } catch (err) {
      await this.discardSocket(dir);
      throw err;
    }
    this.child = child;
    if (dir) child.once('close', () => {
      if (this.socketDir === dir) void this.discardSocket(dir);
    });
    child.once('exit', (code, signal) => {
      if (this.child !== child) return;
      this.child = undefined;
      this.client?.close();
      this.client = undefined;
      this.capabilitiesCache = undefined;
      if (code !== 0 && !this.stopping) this.logger.warn(`sidecar exited (code ${code}, signal ${signal}); see ${paths.sidecarLog}`);
    });
    child.once('error', (error) => this.logger.error(`sidecar could not be started: ${error.message}`));

    const startupTimeoutMs = this.options.startupTimeoutMs ?? 90_000;
    const deadline = Date.now() + startupTimeoutMs;
    let lastError: unknown;
    while (Date.now() < deadline) {
      if (child.exitCode !== null) throw new SidecarUnavailableError(`sidecar exited during startup with code ${child.exitCode}; see ${paths.sidecarLog}`);
      const client = new SidecarClient(socket);
      try {
        await client.connect();
        await client.call('system.ping', {}, { timeoutMs: 5000 });
        this.client = client;
        this.everStarted = true;
        this.touchIdle();
        return client;
      } catch (error) {
        client.close();
        lastError = error;
        await new Promise((resolve) => setTimeout(resolve, 250));
      }
    }
    child.kill('SIGKILL');
    throw new SidecarUnavailableError(`sidecar did not answer on ${socket} within ${startupTimeoutMs} ms`, lastError);
  }
}
