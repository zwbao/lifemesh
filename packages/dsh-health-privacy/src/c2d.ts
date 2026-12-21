/**
 * Compute-to-Data (docs/04 §1.5): the organisation's script comes to the data, never the reverse.
 *
 *   1. the script is fetched from the relay as the platform audited it; its SHA-256 must equal the
 *      manifest's `compute_package.script_sha256`, and it must carry the organisation's Ed25519
 *      signature (when the manifest declares one) and the platform's review signature;
 *   2. it runs in the zero-egress sandbox on a read-only, de-identified view of exactly the data the
 *      demand declared — never the vault itself;
 *   3. its output passes a hard boundary — at most `max_output_bytes` (never above 64 KiB) of pure
 *      numbers and short labels, no free text — and is then clipped and noised locally (Laplace,
 *      ε per value) so even the aggregate that leaves is differentially private;
 *   4. the user sees the noisy rows and confirms them before anything is sealed and sent.
 */
import { sha256 } from '@noble/hashes/sha2.js';
import { ed25519FromDidKey, ed25519Verify, fromBase64Url, fromHex, toHex, utf8 } from '@lifemesh/dsh-health-core/crypto';
import type { DemandManifest } from '@lifemesh/dsh-health-core/contracts';

export const C2D_MAX_OUTPUT_BYTES = 64 * 1024;
export const C2D_LABEL_MAX_CHARS = 32;
export const C2D_MAX_ROWS = 2000;
export const C2D_MAX_DEPTH = 6;
export const C2D_DEFAULT_EPSILON = 1.0;
export const C2D_VIEW_FORMAT = 'lifemesh.c2d-view.v1';

/** Short labels only: letters, digits and a few symbols — never prose, never identifiers with paths. */
const LABEL_PATTERN = /^[\p{L}\p{N}][\p{L}\p{N} _.\-%/:+\-]*$/u;

export type C2dRow = { name: string; value: number | string };

export interface BoundaryViolation {
  path: string;
  reason: string;
}

export interface BoundaryResult {
  ok: boolean;
  violations: BoundaryViolation[];
  rows: C2dRow[];
  bytes: number;
}

/** Flattens the script's JSON into `name → number | short label` rows, refusing anything free-form. */
export function checkOutputBoundary(output: unknown, maxOutputBytes: number): BoundaryResult {
  const bytes = new TextEncoder().encode(JSON.stringify(output)).byteLength;
  const limit = Math.min(Math.max(1, maxOutputBytes || C2D_MAX_OUTPUT_BYTES), C2D_MAX_OUTPUT_BYTES);
  const violations: BoundaryViolation[] = [];
  const rows: C2dRow[] = [];
  if (bytes > limit) violations.push({ path: '$', reason: `output is ${bytes} bytes, the limit is ${limit}` });
  const walk = (node: unknown, path: string, depth: number): void => {
    if (violations.length > 20 || rows.length > C2D_MAX_ROWS) return;
    if (node === null || node === undefined) return;
    if (typeof node === 'number') {
      if (!Number.isFinite(node)) {
        violations.push({ path, reason: 'non-finite number' });
        return;
      }
      rows.push({ name: path, value: node });
      return;
    }
    if (typeof node === 'boolean') {
      rows.push({ name: path, value: node ? 1 : 0 });
      return;
    }
    if (typeof node === 'string') {
      if (node.length > C2D_LABEL_MAX_CHARS) violations.push({ path, reason: `string of ${node.length} characters (max ${C2D_LABEL_MAX_CHARS})` });
      else if (!LABEL_PATTERN.test(node)) violations.push({ path, reason: 'string is not a short label' });
      else rows.push({ name: path, value: node });
      return;
    }
    if (depth >= C2D_MAX_DEPTH) {
      violations.push({ path, reason: `nesting deeper than ${C2D_MAX_DEPTH}` });
      return;
    }
    if (Array.isArray(node)) {
      if (node.length > C2D_MAX_ROWS) {
        violations.push({ path, reason: `array of ${node.length} items (max ${C2D_MAX_ROWS})` });
        return;
      }
      node.forEach((item, index) => walk(item, `${path}[${index}]`, depth + 1));
      return;
    }
    if (typeof node === 'object') {
      for (const [key, value] of Object.entries(node as Record<string, unknown>)) walk(value, path ? `${path}.${key}` : key, depth + 1);
      return;
    }
    violations.push({ path, reason: `value of type ${typeof node}` });
  };
  walk(output, '$', 0);
  if (rows.length > C2D_MAX_ROWS) violations.push({ path: '$', reason: `more than ${C2D_MAX_ROWS} values` });
  return { ok: violations.length === 0, violations, rows: rows.slice(0, C2D_MAX_ROWS), bytes };
}

export interface PrivatizeOptions {
  /** Per-value L2 clip bound (the script's declared `dp_clip_bound`, default 1). */
  clipBound: number;
  /** Local differential privacy budget per value. */
  epsilon: number;
  /** Draws one Laplace-distributed noise sample at the given scale (OpenDP when available). */
  noise: (scale: number) => Promise<number>;
}

export interface PrivatizeResult {
  rows: C2dRow[];
  clipBound: number;
  epsilon: number;
  scale: number;
  numericValues: number;
}

/** Clips every number to ±clipBound and adds Laplace noise at scale 1/ε; labels pass unchanged. */
export async function privatizeRows(rows: C2dRow[], options: PrivatizeOptions): Promise<PrivatizeResult> {
  const clipBound = options.clipBound > 0 ? options.clipBound : 1;
  const epsilon = options.epsilon > 0 ? options.epsilon : C2D_DEFAULT_EPSILON;
  const scale = 1 / epsilon;
  let numericValues = 0;
  const out: C2dRow[] = [];
  for (const row of rows) {
    if (typeof row.value !== 'number') {
      out.push(row);
      continue;
    }
    const clipped = Math.max(-clipBound, Math.min(clipBound, row.value));
    let noisy = clipped + (await options.noise(scale));
    // Whole-number inputs stay whole numbers (the discrete Laplace mechanism).
    if (Number.isInteger(row.value)) noisy = Math.round(noisy);
    numericValues += 1;
    out.push({ name: row.name, value: Number(noisy.toFixed(6)) });
  }
  return { rows: out, clipBound, epsilon, scale, numericValues };
}

/** Standard Laplace from uniform noise: inverse-CDF sampling with `u ∈ (0, 1)`. */
export function laplaceSample(scale: number): number {
  let u = 0;
  while (u === 0) u = crypto.getRandomValues(new Uint32Array(1))[0]! / 4294967296;
  return -scale * Math.sign(u - 0.5) * Math.log(1 - 2 * Math.abs(u - 0.5));
}

export function scriptSha256(script: string): string {
  return toHex(sha256(utf8(script)));
}

/** What the organisation signs for its script: domain ‖ sha256(script). */
export function orgScriptSigningBytes(sha256Hex: string): Uint8Array {
  return utf8Concat(utf8('lifemesh:compute-script:org:v1:'), fromHex(sha256Hex));
}

/** What the platform signs once its review (R6: hash, AST audit, neighbouring dry run) passes. */
export function platformScriptSigningBytes(demandId: string, sha256Hex: string): Uint8Array {
  return utf8Concat(utf8('lifemesh:compute-script:v1'), utf8(demandId), fromHex(sha256Hex));
}

export interface ComputeScriptAttestation {
  script: string;
  script_sha256: string;
  platform_ed25519_sig: string;
}

export interface VerifyPackageResult {
  ok: boolean;
  problems: string[];
  sha256: string;
}

/** Step 1 of docs/04 §1.5, on the device. */
export function verifyComputePackage(manifest: DemandManifest, fetched: ComputeScriptAttestation, platformPublicKey: string): VerifyPackageResult {
  const problems: string[] = [];
  const pkg = manifest.requested_data_schema.compute_package;
  if (manifest.scenario_type !== 'D_compute') problems.push('the demand is not a Compute-to-Data demand');
  if (!pkg) problems.push('the demand declares no compute_package');
  const actual = scriptSha256(fetched.script);
  if (fetched.script_sha256 && fetched.script_sha256.toLowerCase() !== actual) problems.push('the relay’s script hash does not match the script it served');
  if (!pkg?.script_sha256) problems.push('the manifest declares no script_sha256');
  else if (pkg.script_sha256.toLowerCase() !== actual) problems.push('the script does not match the manifest’s script_sha256');
  if (pkg?.script_ed25519_sig) {
    const orgKey = ed25519FromDidKey(manifest.publisher.org_id);
    let valid = false;
    try {
      valid = !!orgKey && ed25519Verify(orgKey, orgScriptSigningBytes(actual), fromBase64Url(pkg.script_ed25519_sig));
    } catch {
      valid = false;
    }
    if (!valid) problems.push('the organisation’s script signature does not verify');
  }
  let platform = false;
  try {
    platform = !!fetched.platform_ed25519_sig && ed25519Verify(fromBase64Url(platformPublicKey), platformScriptSigningBytes(manifest.demand_id, actual), fromBase64Url(fetched.platform_ed25519_sig));
  } catch {
    platform = false;
  }
  if (!platform) problems.push('the platform review signature does not verify');
  return { ok: problems.length === 0, problems, sha256: actual };
}

function utf8Concat(...parts: Uint8Array[]): Uint8Array {
  const out = new Uint8Array(parts.reduce((n, part) => n + part.byteLength, 0));
  let at = 0;
  for (const part of parts) {
    out.set(part, at);
    at += part.byteLength;
  }
  return out;
}
