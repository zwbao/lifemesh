/**
 * Where LifeMesh keeps its data.
 *
 * `LIFEMESH_DATA_DIR` overrides everything (tests and CLI use it); otherwise the
 * vault lives under the dsh home, `<DSH_HOME>/lifemesh`, i.e. `~/.dsh/lifemesh`.
 */
import { mkdir, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import path from 'node:path';

export const LIFEMESH_DATA_DIR_ENV = 'LIFEMESH_DATA_DIR';
export const DSH_HOME_ENV = 'DSH_HOME';

/** Same precedence as `@deepseek-ai/dsh-home-paths`: explicit path, `$DSH_HOME`, `~/.dsh`. */
export function resolveDshHome(env: Record<string, string | undefined> = process.env): string {
  const configured = env[DSH_HOME_ENV]?.trim();
  return path.resolve(configured || path.join(homedir(), '.dsh'));
}

export function resolveDataDir(env: Record<string, string | undefined> = process.env): string {
  const configured = env[LIFEMESH_DATA_DIR_ENV]?.trim();
  return path.resolve(configured || path.join(resolveDshHome(env), 'lifemesh'));
}

export interface DataPaths {
  root: string;
  vaultMeta: string;
  vaultDb: string;
  blobs: string;
  tiledb: string;
  researchRuns: string;
  policy: string;
  cache: string;
  runtime: string;
  venv: string;
  sidecar: string;
  sidecarSocket: string;
  sidecarLog: string;
  review: string;
  tmp: string;
}

export function dataPaths(root: string): DataPaths {
  const p = (...segments: string[]): string => path.join(root, ...segments);
  return {
    root,
    vaultMeta: p('vault.meta.json'),
    vaultDb: p('vault.db'),
    blobs: p('blobs'),
    tiledb: p('tiledb'),
    researchRuns: p('research_runs'),
    policy: p('policy.yaml'),
    cache: p('cache'),
    runtime: p('runtime'),
    venv: p('runtime', 'venv'),
    sidecar: p('runtime', 'sidecar'),
    sidecarSocket: p('runtime', 'sidecar', 'rpc.sock'),
    sidecarLog: p('runtime', 'sidecar', 'sidecar.log'),
    review: p('review'),
    tmp: p('tmp'),
  };
}

export function resolveDataPaths(env: Record<string, string | undefined> = process.env): DataPaths {
  return dataPaths(resolveDataDir(env));
}

/** Create the directory tree with owner-only permissions (0700). Idempotent. */
export async function ensureDataDirs(paths: DataPaths): Promise<void> {
  const dirs = [paths.root, paths.blobs, paths.tiledb, paths.researchRuns, paths.cache, paths.runtime, paths.sidecar, paths.review, paths.tmp];
  for (const dir of dirs) await mkdir(dir, { recursive: true, mode: 0o700 });
}

/** `blobs/xx/<sha256>.lmenc` — the first two hex digits shard the directory (docs/01 §3). */
export function blobPath(blobsDir: string, sha256Hex: string): string {
  const sha = sha256Hex.toLowerCase();
  if (!/^[0-9a-f]{64}$/.test(sha)) throw new Error(`blob paths are keyed by a SHA-256 hex digest, got "${sha256Hex}"`);
  return path.join(blobsDir, sha.slice(0, 2), `${sha}.lmenc`);
}

export function tiledbProfileDir(paths: DataPaths, profileId: string): string {
  return path.join(paths.tiledb, profileId);
}

export function researchRunDir(paths: DataPaths, runId: string): string {
  return path.join(paths.researchRuns, runId);
}

/**
 * Mark a freshly created data directory with a marker file so `init` can tell an
 * empty location from one that already holds a vault.
 */
export async function writeMarker(file: string, content: string): Promise<void> {
  await writeFile(file, content, { mode: 0o600 });
}
