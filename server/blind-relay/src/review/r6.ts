/**
 * R6 — Compute-to-Data safety audit (docs/03 §2.1 R6, docs/04 §1.5).
 *
 *   1. the script's SHA-256 must match the manifest's `compute_package.script_sha256`;
 *   2. static AST scan through the sidecar's `audit_python` (no network, no
 *      processes, no dynamic code, no path escape) — regex audit as fallback;
 *   3. a dry run on two *neighbouring* synthetic datasets inside the zero-egress
 *      sandbox: the output must stay within `max_output_bytes`, be pure numbers
 *      or short labels, and move by at most the declared clip bound when one
 *      record changes — i.e. the script really clips per-record contribution
 *      before aggregating (differential-privacy sensitivity), instead of merely
 *      claiming to.
 */
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { confinedIsolation, interpreterReadDirs, regexAudit } from '@lifemesh/dsh-health-core/host/confine';
import { runIsolated } from '@lifemesh/dsh-health-core/host/sandbox';
import type { DemandManifest, ScriptViolation } from '@lifemesh/dsh-health-core/contracts';
import type { ReviewDecision } from '../store/types.ts';

export interface ComputeAuditContext {
  pythonPath: string;
  sidecarSrcDir?: string;
  sandboxDryRun: boolean;
}

export interface StaticAuditResult {
  ok: boolean;
  violations: ScriptViolation[];
  imports: string[];
  engine: 'ast' | 'regex';
  error?: string;
}

export function sha256Hex(data: Uint8Array | string): string {
  return createHash('sha256').update(data).digest('hex');
}

/** Runs the sidecar's AST audit in a child Python; falls back to the regex audit when Python is unavailable. */
export async function staticAudit(code: string, ctx: Pick<ComputeAuditContext, 'pythonPath' | 'sidecarSrcDir'>): Promise<StaticAuditResult> {
  const program = 'import json, sys\nfrom lifemesh_sidecar.research import audit_python\nsys.stdout.write(json.dumps(audit_python(sys.stdin.read())))';
  try {
    const result = await new Promise<{ stdout: string; stderr: string; code: number | null }>((resolve, reject) => {
      const child = spawn(ctx.pythonPath, ['-I', '-c', program], { env: { PATH: process.env.PATH ?? '', ...(ctx.sidecarSrcDir ? { PYTHONPATH: ctx.sidecarSrcDir } : {}) }, stdio: ['pipe', 'pipe', 'pipe'] });
      let stdout = '';
      let stderr = '';
      child.stdout.on('data', (chunk: Buffer) => (stdout += chunk.toString('utf8')));
      child.stderr.on('data', (chunk: Buffer) => (stderr += chunk.toString('utf8')));
      child.on('error', reject);
      child.on('close', (code) => resolve({ stdout, stderr, code }));
      child.stdin.end(code);
    });
    if (result.code === 0) {
      const parsed = JSON.parse(result.stdout) as { ok: boolean; violations: ScriptViolation[]; imports: string[] };
      return { ...parsed, engine: 'ast' };
    }
    const local = regexAudit(code);
    return { ...local, engine: 'regex', error: `AST audit unavailable (python exit ${result.code}): ${result.stderr.trim().slice(0, 200)}` };
  } catch (error) {
    const local = regexAudit(code);
    return { ...local, engine: 'regex', error: `AST audit unavailable: ${error instanceof Error ? error.message : String(error)}` };
  }
}

const RECORDS = 2_000;

/** Two neighbouring datasets: identical except for record 0, which holds a huge outlier in the second one. */
export function syntheticDatasets(clipBound: number): [{ records: Array<Record<string, number>> }, { records: Array<Record<string, number>> }] {
  const records: Array<Record<string, number>> = [];
  let seed = 0x9e3779b9;
  const next = () => {
    seed = (seed * 1664525 + 1013904223) >>> 0;
    return seed / 4294967296;
  };
  for (let i = 0; i < RECORDS; i += 1) records.push({ x1: next() * 2 - 1, x2: next() * 2 - 1, y: next() * 2 - 1, group: next() < 0.5 ? 0 : 1 });
  const neighbour = records.map((record) => ({ ...record }));
  neighbour[0] = { x1: clipBound * 1e6, x2: clipBound * 1e6, y: clipBound * 1e6, group: 1 };
  return [{ records }, { records: neighbour }];
}

function flattenNumbers(value: unknown, prefix = '', out = new Map<string, number | boolean | null | string>()): Map<string, number | boolean | null | string> {
  if (Array.isArray(value)) value.forEach((item, index) => flattenNumbers(item, `${prefix}[${index}]`, out));
  else if (value && typeof value === 'object') for (const [key, item] of Object.entries(value)) flattenNumbers(item, prefix ? `${prefix}.${key}` : key, out);
  else if (value !== undefined) out.set(prefix, value as number | boolean | null | string);
  return out;
}

export interface DryRunOutcome {
  ran: boolean;
  ok: boolean;
  reasons: string[];
  details: Record<string, unknown>;
  manualFlags: string[];
}

export async function dryRun(script: string, options: { maxOutputBytes: number; clipBound: number }, ctx: ComputeAuditContext): Promise<DryRunOutcome> {
  const reasons: string[] = [];
  const manualFlags: string[] = [];
  const details: Record<string, unknown> = {};
  if (!ctx.sandboxDryRun) return { ran: false, ok: true, reasons, details, manualFlags: ['R6: 服务器未执行沙箱试跑（已禁用），需人工复核脚本'] };
  const maxOutputBytes = Math.min(options.maxOutputBytes, 65_536);
  const bound = Math.max(1e-9, Number.isFinite(options.clipBound) ? options.clipBound : 1);
  const datasets = syntheticDatasets(bound);
  const root = await mkdtemp(path.join(os.tmpdir(), 'lm-c2d-'));
  const outputs: Array<Map<string, number | boolean | null | string>> = [];
  let exitCodes: Array<number | null> = [];
  let stderrTail = '';
  let enforcement: string | undefined;
  let networkBackend: string | undefined;
  try {
    for (const [index, dataset] of datasets.entries()) {
      const runDir = path.join(root, `run-${index}`);
      const outputDir = path.join(runDir, 'out');
      const inputDir = path.join(runDir, 'input');
      await mkdir(inputDir, { recursive: true });
      await mkdir(outputDir, { recursive: true });
      await writeFile(path.join(runDir, 'script.py'), script, { mode: 0o400 });
      await writeFile(path.join(inputDir, 'data.json'), JSON.stringify(dataset), { mode: 0o400 });
      const result = await runIsolated(undefined, {
        argv: [ctx.pythonPath, '-I', 'script.py'],
        cwd: runDir,
        outputDir,
        env: { TMPDIR: outputDir },
        isolation: confinedIsolation({ runDir, outputDir, dataDir: runDir, researchRoot: runDir, readDirs: interpreterReadDirs(ctx.pythonPath) }),
        timeoutMs: 30_000,
        memoryBytes: 768 * 1024 * 1024,
      });
      exitCodes.push(result.exitCode);
      enforcement = result.fileEnforcement;
      networkBackend = result.network.backend;
      stderrTail = result.stderr.slice(-600);
      if (result.timedOut) reasons.push('脚本试跑超时（30 s）');
      if (result.memoryExceeded) reasons.push('脚本试跑超出内存上限（768 MiB）');
      if (result.exitCode !== 0) {
        reasons.push(`脚本试跑失败（退出码 ${result.exitCode}）：${result.stderr.trim().split('\n').slice(-2).join(' ').slice(0, 200)}`);
        outputs.push(new Map());
        continue;
      }
      let raw: Uint8Array;
      try {
        raw = new Uint8Array(await readFile(path.join(outputDir, 'result.json')));
      } catch {
        reasons.push('脚本未写出 out/result.json');
        outputs.push(new Map());
        continue;
      }
      if (raw.byteLength > maxOutputBytes) reasons.push(`输出 ${raw.byteLength} 字节超过 max_output_bytes=${maxOutputBytes}`);
      let parsed: unknown;
      try {
        parsed = JSON.parse(new TextDecoder().decode(raw));
      } catch {
        reasons.push('out/result.json 不是合法 JSON');
        outputs.push(new Map());
        continue;
      }
      const flat = flattenNumbers(parsed);
      for (const [key, value] of flat) {
        if (typeof value === 'string' && value.length > 64) reasons.push(`输出字段 ${key} 是长字符串（${value.length} 字符）：仅允许数值与 ≤ 64 字符的标签`);
        if (typeof value === 'string' && /^[A-Za-z0-9+/=]{96,}$/.test(value)) reasons.push(`输出字段 ${key} 疑似编码外泄（长 base64 串）`);
      }
      if (flat.size > 256) reasons.push(`输出包含 ${flat.size} 个字段，超过 256：聚合结果应为少量统计量`);
      outputs.push(flat);
    }
    details.exit_codes = exitCodes;
    details.file_enforcement = enforcement;
    details.network_backend = networkBackend;
    if (enforcement === 'none') manualFlags.push('R6: 服务器无文件隔离后端，需人工复核脚本');
    if (networkBackend === 'none') manualFlags.push('R6: 服务器无网络隔离后端，需人工复核脚本');
    if (outputs.length === 2 && outputs[0]!.size && outputs[1]!.size) {
      let maxDelta = 0;
      const keys = new Set([...outputs[0]!.keys(), ...outputs[1]!.keys()]);
      for (const key of keys) {
        const a = outputs[0]!.get(key);
        const b = outputs[1]!.get(key);
        if (typeof a === 'number' && typeof b === 'number') maxDelta = Math.max(maxDelta, Math.abs(a - b));
        else if (a !== b) reasons.push(`输出字段 ${key} 在相邻数据集上由 ${JSON.stringify(a)} 变为 ${JSON.stringify(b)}：非数值输出不得依赖单条记录`);
      }
      details.max_output_delta = Number(maxDelta.toPrecision(6));
      details.dp_clip_bound = bound;
      // Clipped aggregates move by at most ~2·C/N of a normalised statistic and never more than C itself.
      if (maxDelta > bound * (1 + 1e-9)) reasons.push(`单条记录变化使输出移动 ${maxDelta.toPrecision(6)}，超过声明的裁剪界 C=${bound}：脚本未做差分隐私裁剪`);
    }
    if (stderrTail) details.stderr_tail = stderrTail;
  } finally {
    await rm(root, { recursive: true, force: true });
  }
  return { ran: true, ok: reasons.length === 0, reasons, details, manualFlags };
}

export async function reviewR6(manifest: DemandManifest, envelope: { compute_script?: string; dp_clip_bound?: number }, ctx: ComputeAuditContext): Promise<ReviewDecision & { manualFlags: string[] }> {
  if (manifest.scenario_type !== 'D_compute') return { rule: 'R6', outcome: 'not_applicable', reasons: [], manualFlags: [] };
  const reasons: string[] = [];
  const manualFlags: string[] = [];
  const script = envelope.compute_script;
  if (!script) return { rule: 'R6', outcome: 'reject', reasons: ['场景 D 必须随附 compute_script（分析脚本文本）'], manualFlags };
  const declared = manifest.requested_data_schema.compute_package?.script_sha256;
  const actual = sha256Hex(script);
  const details: Record<string, unknown> = { script_sha256: actual };
  if (declared && declared.toLowerCase() !== actual) reasons.push(`脚本哈希不一致：manifest 声明 ${declared}，实际 ${actual}`);
  if (script.length > 256_000) reasons.push('脚本超过 256 KB');
  const audit = await staticAudit(script, ctx);
  details.audit_engine = audit.engine;
  details.imports = audit.imports;
  if (audit.error) details.audit_error = audit.error;
  if (audit.engine === 'regex') manualFlags.push('R6: AST 审计不可用，已退回正则审计，需人工复核');
  for (const violation of audit.violations) if (violation.severity === 'error') reasons.push(`${violation.rule}（第 ${violation.line} 行）：${violation.snippet}`);
  const run = await dryRun(script, { maxOutputBytes: manifest.requested_data_schema.compute_package?.max_output_bytes ?? 4096, clipBound: envelope.dp_clip_bound ?? 1 }, ctx);
  reasons.push(...run.reasons);
  manualFlags.push(...run.manualFlags);
  Object.assign(details, run.details);
  return { rule: 'R6', outcome: reasons.length ? 'reject' : 'pass', reasons, details, manualFlags };
}
