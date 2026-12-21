/** Fixed scripts only. A passing lint or a successful probe never grants code authority. */
import { constants } from 'node:fs';
import { lstat, mkdir, open, readdir, realpath, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { runIsolated, type IsolatedRunResult, type NetworkIsolation } from '@lifemesh/dsh-health-core/host';
import { confinedIsolation, interpreterReadDirs } from '@lifemesh/dsh-health-core/host/confine';
import type { ScriptViolation, SidecarService } from '@lifemesh/dsh-health-core/contracts';

export interface SandboxOptions {
  timeoutMs?: number;
  memoryBytes?: number;
  maxOutputBytes?: number;
  pythonPath?: string;
  /** Pinned by trusted installation code before any request. Never populated from a plan or fetched script. */
  trustedScripts?: readonly string[];
  run?: (options: { argv: string[]; cwd: string; outputDir: string; timeoutMs: number; memoryBytes: number; maxOutputBytes: number; isolation: NetworkIsolation }) => Promise<IsolatedRunResult>;
}

export interface SandboxRunRequest {
  script: string;
  runDir: string;
  signal?: AbortSignal;
}

export interface SandboxRunResult {
  ok: boolean;
  audit: { ok: boolean; violations: ScriptViolation[]; imports: string[] };
  exitCode: number | null;
  stdout: string;
  stderr: string;
  timedOut: boolean;
  memoryExceeded: boolean;
  durationMs: number;
  outputs: Record<string, unknown>;
  isolation: NetworkIsolation;
  fileEnforcement: IsolatedRunResult['fileEnforcement'];
  error?: string;
}

const refusal = (rule: string): SandboxRunResult['audit'] => ({
  ok: false, imports: [], violations: [{ rule, severity: 'error', line: 1, col: 1, snippet: '' }],
});

function validJson(node: unknown, depth = 0): boolean {
  if (depth > 32) return false;
  if (node === null || typeof node !== 'object') return typeof node !== 'number' || Number.isFinite(node);
  return Object.entries(node).every(([key, value]) =>
    !['__proto__', 'constructor', 'prototype'].includes(key) && validJson(value, depth + 1));
}

async function readOutput(file: string, limit: number): Promise<Record<string, unknown>> {
  const handle = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = await handle.stat();
    if (!stat.isFile() || stat.nlink !== 1 || stat.size <= 0 || stat.size > limit) throw new Error('invalid result file');
    const buffer = Buffer.alloc(stat.size + 1);
    const { bytesRead } = await handle.read(buffer);
    if (bytesRead !== stat.size) throw new Error('result size changed');
    const value: unknown = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(buffer.subarray(0, bytesRead)));
    if (!value || typeof value !== 'object' || Array.isArray(value) || !Object.keys(value).length || !validJson(value)) {
      throw new Error('invalid result object');
    }
    return value as Record<string, unknown>;
  } finally {
    await handle.close();
  }
}

export class ScriptSandbox {
  private readonly trustedScripts: ReadonlySet<string>;
  private readonly options: SandboxOptions;
  private readonly sidecar?: Pick<SidecarService, 'call' | 'interpreterPath'>;
  private readonly limits: { dataDir: string; researchRoot: string };

  constructor(options: SandboxOptions = {}, sidecar?: Pick<SidecarService, 'call' | 'interpreterPath'>, limits = { dataDir: '', researchRoot: '' }) {
    this.options = { ...options };
    this.trustedScripts = new Set(options.trustedScripts);
    this.sidecar = sidecar;
    this.limits = { ...limits };
  }

  async audit(code: string): Promise<SandboxRunResult['audit']> {
    if (!code || Buffer.byteLength(code) > 128 * 1024) return refusal('invalid_script_size');
    try {
      const audit = await this.sidecar?.call('research.audit_script', { code, language: 'python' }, { timeoutMs: 20_000 });
      if (audit && Array.isArray(audit.imports) && Array.isArray(audit.violations)) {
        if (audit.ok === true && !audit.violations.length) return audit;
        if (audit.ok === false) return audit;
      }
    } catch { /* An unavailable AST auditor does not authorize a fallback. */ }
    return refusal('audit_unavailable');
  }

  async run({ script, runDir, signal }: SandboxRunRequest): Promise<SandboxRunResult> {
    const started = Date.now();
    const audit = this.trustedScripts.has(script) && !signal?.aborted
      ? await this.audit(script) : refusal('unregistered_or_cancelled');
    const blocked = (error: string): SandboxRunResult => ({
      ok: false, audit, exitCode: null, stdout: '', stderr: '', timedOut: false, memoryExceeded: false,
      durationMs: Date.now() - started, outputs: {}, isolation: { backend: 'none', prefix: [], detail: 'unverified' },
      fileEnforcement: 'none', error,
    });
    if (!audit.ok || signal?.aborted) return blocked('script blocked by the audit or execution policy');
    try {
      const python = this.options.pythonPath || await this.sidecar?.interpreterPath();
      if (!python || !path.isAbsolute(python) || !this.limits.dataDir) return blocked('interpreter or data root unavailable');
      const root = await realpath(this.limits.dataDir);
      const relative = path.relative(path.resolve(this.limits.dataDir), path.resolve(runDir));
      if (!relative || relative.startsWith('..') || path.isAbsolute(relative) || await realpath(runDir) !== path.join(root, relative)) {
        return blocked('invalid workspace');
      }
      const inputDir = path.join(runDir, 'input');
      const outputDir = path.join(runDir, 'out');
      if (!(await lstat(inputDir)).isDirectory()) return blocked('invalid input directory');
      const inputs = await readdir(inputDir);
      if (!inputs.includes('data.json')) return blocked('missing input');
      for (const name of inputs) {
        const file = await lstat(path.join(inputDir, name));
        if (!['data.json', 'sidecar.json'].includes(name) || !file.isFile() || file.nlink !== 1) return blocked('invalid input');
      }
      await mkdir(outputDir, { recursive: true, mode: 0o700 });
      if (!(await lstat(outputDir)).isDirectory() || (await readdir(outputDir)).length ||
          (await readdir(runDir)).some(name => !['input', 'out'].includes(name))) return blocked('workspace not fresh');
      // Exclusive creation also prevents a second launch in a directory used by an earlier attempt.
      await writeFile(path.join(runDir, 'script.py'), script, { mode: 0o400, flag: 'wx' });
      const readDirs = interpreterReadDirs(python);
      if (!readDirs.length) return blocked('runtime unavailable');
      const isolation = confinedIsolation({ runDir, outputDir, ...this.limits, readDirs });
      if (!['seatbelt', 'bwrap'].includes(isolation.backend)) return blocked('file isolation unavailable');
      const options = {
        argv: [python, '-I', 'script.py'], cwd: runDir, outputDir, isolation,
        timeoutMs: this.options.timeoutMs ?? 300_000, memoryBytes: this.options.memoryBytes ?? 8 * 1024 ** 3,
        maxOutputBytes: this.options.maxOutputBytes ?? 1024 * 1024,
      };
      if (signal?.aborted) return blocked('cancelled');
      const result = this.options.run ? await this.options.run(options) :
        await runIsolated(undefined, { ...options, env: { TMPDIR: outputDir }, signal });
      if (!result.networkVerified || result.network.backend !== isolation.backend || !result.fileEnforcement ||
          result.fileEnforcement === 'none' || signal?.aborted) return blocked('isolation not confirmed or cancelled');
      const ok = result.exitCode === 0 && !result.signal && !result.timedOut && !result.memoryExceeded;
      const outputs = ok ? await readOutput(path.join(outputDir, 'result.json'), options.maxOutputBytes) : {};
      return {
        ok, audit, exitCode: result.exitCode, stdout: '', stderr: '', timedOut: result.timedOut,
        memoryExceeded: result.memoryExceeded, durationMs: result.durationMs, outputs, isolation: result.network,
        fileEnforcement: result.fileEnforcement,
      };
    } catch {
      return blocked('sandbox or bounded result verification failed');
    }
  }
}
