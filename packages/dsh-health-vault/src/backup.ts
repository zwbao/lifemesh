/**
 * Zero-knowledge incremental backup (docs/01 §2.2 step 3).
 *
 *   1. an online, consistent snapshot of `vault.db` (`VACUUM INTO` under the vault
 *      key — this engine has no `sqlcipher_export` — read back into memory);
 *   2. the snapshot is cut into 4 MiB blocks; each is addressed by a BLAKE3 keyed
 *      with the backup key and sealed with XChaCha20-Poly1305;
 *   3. only blocks the target does not already hold are uploaded;
 *   4. `blobs/` files join only when their `backup_tier` allows it, as they are
 *      already `.lmenc` ciphertext;
 *   5. the manifest is sealed too, so the target stores ciphertext only.
 *
 * A standalone backup requires the 24 recovery words to open its sealed manifest.
 */
import Database from 'better-sqlite3-multiple-ciphers';
import { createHash } from 'node:crypto';
import { constants, createReadStream, existsSync } from 'node:fs';
import { copyFile, lstat, mkdir, mkdtemp, readdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { blake3 } from 'hash-wasm';
import { xchacha20poly1305 } from '@noble/ciphers/chacha.js';
import { writeFileAtomic } from '@lifemesh/dsh-health-core/util';
import { concat, hkdfSha256, randomBytes, toHex, u32le, type KeyRing } from '@lifemesh/dsh-health-core/crypto';
import { VAULT_CIPHER_PRAGMAS, closeVaultDatabase, openVaultDatabase, type VaultDatabase } from './database.ts';
import type { VaultMeta } from './meta.ts';

export const BACKUP_VERSION = 1 as const;
export const BACKUP_CHUNK_BYTES = 4 * 1024 * 1024;

export interface BackupChunk {
  index: number;
  bytes: number;
  /** Snapshot blocks: keyed BLAKE3 of the plaintext, the block's address on the target. Blob blocks: SHA-256 of the ciphertext. */
  id: string;
  blake3: string;
}

export interface BackupManifest {
  version: typeof BACKUP_VERSION;
  created_at: string;
  snapshot_sha256: string;
  snapshot_bytes: number;
  chunk_bytes: number;
  chunks: BackupChunk[];
  /** `vault.meta.json` as it was — restore needs it to re-wrap the MVK. */
  vault_meta: VaultMeta;
  blobs: Array<{ blob_id: string; rel_path: string; sha256: string; bytes: number; chunks: BackupChunk[] }>;
}

/** Where encrypted blocks live. Implementations: `file://`, `s3://`, `webdav(s)://`. */
export interface BackupTarget {
  readonly uri: string;
  /** Hex addresses of the blocks already stored under `prefix`. */
  listChunks(prefix: string): Promise<Set<string>>;
  putChunk(prefix: string, id: string, data: Uint8Array): Promise<void>;
  getChunk(prefix: string, id: string): Promise<Uint8Array>;
  /** Opaque sealed objects (manifests). */
  putObject(name: string, data: Uint8Array): Promise<void>;
  getObject(name: string): Promise<Uint8Array | undefined>;
  listManifests(): Promise<string[]>;
}

interface Chunked {
  sha256: string;
  bytes: number;
  chunks: BackupChunk[];
}

/** Stream a file through 4 MiB blocks, calling `onBlock` for each; memory stays bounded for multi-GB files. */
async function chunkStream(file: string, onBlock: (chunk: BackupChunk, data: Uint8Array) => Promise<void>, chunkBytes = BACKUP_CHUNK_BYTES): Promise<Chunked> {
  const whole = createHash('sha256');
  const chunks: BackupChunk[] = [];
  let pending: Uint8Array = new Uint8Array(0);
  let bytes = 0;
  let index = 0;
  const flush = async (data: Uint8Array): Promise<void> => {
    whole.update(data);
    bytes += data.length;
    const chunk: BackupChunk = { index: index++, bytes: data.length, id: createHash('sha256').update(data).digest('hex'), blake3: await blake3(data) };
    chunks.push(chunk);
    await onBlock(chunk, data);
  };
  for await (const piece of createReadStream(file)) {
    pending = pending.length ? Buffer.concat([pending, piece as Uint8Array]) : (piece as Uint8Array);
    while (pending.length >= chunkBytes) {
      await flush(pending.subarray(0, chunkBytes));
      pending = pending.subarray(chunkBytes);
    }
  }
  // An empty file still yields one (zero-length) block so the manifest is never blank.
  if (pending.length || index === 0) await flush(pending);
  return { sha256: whole.digest('hex'), bytes, chunks };
}

export async function sha256File(file: string): Promise<string> {
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(file)) hash.update(chunk as Buffer);
  return hash.digest('hex');
}

/** Cut an in-memory buffer into 4 MiB blocks (the last one may be short). */
function splitBlocks(data: Uint8Array, chunkBytes = BACKUP_CHUNK_BYTES): Uint8Array[] {
  const blocks: Uint8Array[] = [];
  for (let offset = 0; offset < data.length || blocks.length === 0; offset += chunkBytes) blocks.push(data.subarray(offset, Math.min(offset + chunkBytes, data.length)));
  return blocks;
}

// --- snapshot blocks: sealed and content-addressed under the backup key -------------------
//
// The engine's SQLCipher page ciphertext is not deterministic (the same plaintext page is
// encrypted to different bytes on every write), so ciphertext-level deduplication can never
// match. Blocks are therefore cut from the *decrypted* snapshot in memory and addressed by a
// keyed BLAKE3 of the plaintext: unchanged 4 MiB regions keep their address across backups
// (so only increments are uploaded), while the target — which never sees the key — can neither
// read the content nor correlate blocks between vaults.

function snapshotKeys(keys: KeyRing) {
  const idKey = hkdfSha256(keys.backupKey(), 'lifemesh:backup:block-id:v1');
  const sealKey = hkdfSha256(keys.backupKey(), 'lifemesh:backup:block-seal:v1');
  const manifestKey = hkdfSha256(keys.backupKey(), 'lifemesh:backup:manifest:v1');
  return { idKey, sealKey, manifestKey };
}

function blockAad(index: number, bytes: number): Uint8Array {
  return concat(new TextEncoder().encode('lifemesh:backup:block:v1'), u32le(index), u32le(bytes));
}

/** A sealed block = 24-byte XChaCha20 nonce ‖ ciphertext ‖ 16-byte tag; the nonce travels inside the object. */
async function sealBlock(sealKey: Uint8Array, idKey: Uint8Array, index: number, plaintext: Uint8Array): Promise<BackupChunk & { data: Uint8Array }> {
  const nonce = randomBytes(24);
  const sealed = xchacha20poly1305(sealKey, nonce, blockAad(index, plaintext.length)).encrypt(plaintext);
  return { index, bytes: plaintext.length, id: await blake3(plaintext, 256, idKey), blake3: await blake3(plaintext), data: concat(nonce, sealed) };
}

function openBlock(sealKey: Uint8Array, chunk: Pick<BackupChunk, 'index' | 'bytes'>, stored: Uint8Array): Uint8Array {
  if (stored.length < 24) throw new Error(`backup block ${chunk.index} is truncated`);
  return xchacha20poly1305(sealKey, stored.subarray(0, 24), blockAad(chunk.index, chunk.bytes)).decrypt(stored.subarray(24));
}

function sealJson(key: Uint8Array, value: unknown): Uint8Array {
  const nonce = randomBytes(24);
  const plaintext = new TextEncoder().encode(JSON.stringify(value));
  return concat(nonce, xchacha20poly1305(key, nonce, new TextEncoder().encode('lifemesh:backup:manifest:v1')).encrypt(plaintext));
}

function openJson<T>(key: Uint8Array, stored: Uint8Array): T {
  return JSON.parse(new TextDecoder().decode(xchacha20poly1305(key, stored.subarray(0, 24), new TextEncoder().encode('lifemesh:backup:manifest:v1')).decrypt(stored.subarray(24)))) as T;
}

/** Upload the blocks of an already-encrypted file (`.lmenc`) the target does not have yet; addressed by SHA-256 of the ciphertext. */
async function writeChunks(target: BackupTarget, prefix: string, file: string): Promise<Chunked & { uploaded: number }> {
  const present = await target.listChunks(prefix);
  let uploaded = 0;
  const result = await chunkStream(file, async (chunk, data) => {
    if (!present.has(chunk.id)) {
      await target.putChunk(prefix, chunk.id, data);
      uploaded++;
    }
  });
  return { ...result, uploaded };
}

async function restoreBlob(target: BackupTarget, root: string, directory: string, blob: BackupManifest['blobs'][number]): Promise<void> {
  // Some v1 records contain a rooted-looking path appended by path.join.
  // Preserve that layout but never allow a parent component or a symlink to redirect a write.
  const dest = path.join(root, blob.rel_path);
  const rel = path.relative(root, dest);
  if (!rel.endsWith('.lmenc') || rel.startsWith('..' + path.sep) || path.isAbsolute(rel)) throw new Error('invalid recovery file path');
  let dir = root;
  for (const segment of rel.split(path.sep).slice(0, -1)) {
    dir = path.join(dir, segment);
    await mkdir(dir, { recursive: true, mode: 0o700 });
    if (!(await lstat(dir)).isDirectory()) throw new Error('invalid recovery file directory');
  }
  async function* verifiedChunks() {
    const hash = createHash('sha256');
    for (const chunk of blob.chunks) {
      if (!/^[0-9a-f]{64}$/.test(chunk.id)) throw new Error('invalid backup block identifier');
      const data = await target.getChunk('blobs', chunk.id);
      if (createHash('sha256').update(data).digest('hex') !== chunk.id) throw new Error(`backup block ${chunk.id.slice(0, 12)} is corrupt`);
      hash.update(data);
      yield data;
    }
    if (hash.digest('hex') !== blob.sha256) throw new Error('a recovery file failed its SHA-256 check');
  }
  const staged = path.join(directory, 'attachment.lmenc');
  await writeFile(staged, verifiedChunks(), { flag: 'wx', mode: 0o600 });
  try {
    await copyFile(staged, dest, constants.COPYFILE_EXCL);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
    if (!(await lstat(dest)).isFile() || await sha256File(dest) !== blob.sha256) throw new Error('a different file already exists at the recovery destination');
  }
  await rm(staged);
}

/**
 * A consistent, decrypted image of the open database, held only in memory.
 *
 * The PRD names SQLCipher's `sqlcipher_export`. This engine (SQLite3 Multiple Ciphers) does
 * not register that function and its backup API refuses encrypted databases, so `VACUUM INTO`
 * takes the online snapshot: a compacted file under the vault key, verified by opening it,
 * and never leaving plaintext on disk. Compaction also keeps page positions stable between
 * backups, which is what makes 4 MiB block deduplication effective.
 */
/**
 * Zero the reserved tail of every page. Under SQLCipher each page carries a random
 * 16-byte IV and a 64-byte HMAC in its reserved bytes; they survive decryption as
 * random noise, so without this step no two snapshots of an unchanged vault would
 * ever share a block. SQLite ignores reserved bytes, so the image stays valid.
 */
export function normalizeSnapshotImage(image: Buffer): Buffer {
  if (image.length < 100 || image.subarray(0, 16).toString('latin1') !== 'SQLite format 3\0') throw new Error('snapshot is not a SQLite image');
  const pageSize = image.readUInt16BE(16) === 1 ? 65_536 : image.readUInt16BE(16);
  if (pageSize < 512 || image.length % pageSize !== 0) throw new Error('snapshot image is not a whole number of pages');
  const reserved = image[20]!;
  if (reserved === 0) return image;
  for (let offset = pageSize; offset <= image.length; offset += pageSize) image.fill(0, offset - reserved, offset);
  return image;
}

export async function snapshotPlaintext(db: VaultDatabase, keys: KeyRing, workDir: string): Promise<{ plaintext: Buffer; tables: number }> {
  await mkdir(workDir, { recursive: true, mode: 0o700 });
  const dest = path.join(workDir, `snapshot-${toHex(randomBytes(8))}.db`);
  try {
    await rm(dest, { force: true });
    db.exec(`VACUUM INTO '${dest.replace(/'/g, "''")}'`);
    const check = openVaultDatabase(dest, keys, { readonly: true });
    try {
      const tables = Number((check.prepare("SELECT count(*) AS n FROM sqlite_master WHERE type = 'table'").get() as { n: number }).n);
      if (tables === 0) throw new Error('backup snapshot has no tables');
      return { plaintext: normalizeSnapshotImage(check.serialize()), tables };
    } finally {
      closeVaultDatabase(check);
    }
  } finally {
    await rm(dest, { force: true });
    await rm(`${dest}-wal`, { force: true });
    await rm(`${dest}-shm`, { force: true });
  }
}

/**
 * Encrypt a plaintext snapshot file in place under the vault key, so a restored image
 * becomes a normal `vault.db`. The plaintext exists only inside the 0700 work directory
 * for the moment between the write and the `rekey`.
 */
export function encryptInPlace(plaintextPath: string, keys: KeyRing): void {
  const db = new Database(plaintextPath, { fileMustExist: true });
  try {
    // The staged snapshot is disposable. Keep SQLite scratch and rollback data in memory.
    db.pragma('temp_store = MEMORY');
    db.pragma('journal_mode = MEMORY');
    db.pragma("cipher = 'sqlcipher'");
    for (const pragma of VAULT_CIPHER_PRAGMAS.filter((p) => !/journal_mode/i.test(p))) db.pragma(pragma);
    db.pragma(`rekey = "${keys.sqlCipherKeyPragma()}"`);
  } finally {
    db.close();
  }
}

export interface ExportBackupOptions {
  /** Include `blobs/` files whose `backup_tier` allows cloud backup. Default true. */
  includeBlobs?: boolean;
  blobEntries?: Array<{ blob_id: string; rel_path: string }>;
  blobsDir?: string;
}

export interface ExportBackupResult {
  manifest: BackupManifest;
  uploadedChunks: number;
}

/** Snapshot, seal, deduplicate, upload. Returns the manifest written to the target. */
export async function exportBackup(db: VaultDatabase, keys: KeyRing, target: BackupTarget, meta: VaultMeta, workDir: string, options: ExportBackupOptions): Promise<ExportBackupResult> {
  const { idKey, sealKey, manifestKey } = snapshotKeys(keys);
  const { plaintext } = await snapshotPlaintext(db, keys, workDir);
  const snapshotSha = toHex(createHash('sha256').update(plaintext).digest());
  const present = await target.listChunks('db');
  const chunks: BackupChunk[] = [];
  let uploadedChunks = 0;
  for (const [index, block] of splitBlocks(plaintext).entries()) {
    const sealed = await sealBlock(sealKey, idKey, index, block);
    chunks.push({ index: sealed.index, bytes: sealed.bytes, id: sealed.id, blake3: sealed.blake3 });
    if (!present.has(sealed.id)) {
      await target.putChunk('db', sealed.id, sealed.data);
      uploadedChunks++;
    }
  }
  const blobs: BackupManifest['blobs'] = [];
  for (const entry of options.includeBlobs === false ? [] : options.blobEntries ?? []) {
    const file = path.join(options.blobsDir ?? '', entry.rel_path);
    if (!(await stat(file).catch(() => undefined))?.isFile()) continue;
    const uploaded = await writeChunks(target, 'blobs', file);
    blobs.push({ blob_id: entry.blob_id, rel_path: entry.rel_path, sha256: uploaded.sha256, bytes: uploaded.bytes, chunks: uploaded.chunks });
    uploadedChunks += uploaded.uploaded;
  }
  const manifest: BackupManifest = {
    version: BACKUP_VERSION,
    created_at: new Date().toISOString(),
    snapshot_sha256: snapshotSha,
    snapshot_bytes: plaintext.length,
    chunk_bytes: BACKUP_CHUNK_BYTES,
    chunks,
    vault_meta: meta,
    blobs,
  };
  const sealedManifest = sealJson(manifestKey, manifest);
  await target.putObject(`manifests/${snapshotSha}.lmenc`, sealedManifest);
  await target.putObject('manifests/latest.lmenc', sealedManifest);
  return { manifest, uploadedChunks };
}

/** Open a sealed manifest; throws if it was not sealed under this vault's backup key. */
export function decryptManifest(stored: Uint8Array, keys: KeyRing): BackupManifest {
  return openJson<BackupManifest>(snapshotKeys(keys).manifestKey, stored);
}

/** Newest manifest on the target, or undefined. The manifest is sealed; only the key holder can read it. */
export async function latestManifest(target: BackupTarget, keys: KeyRing): Promise<BackupManifest | undefined> {
  const { manifestKey } = snapshotKeys(keys);
  const latest = await target.getObject('manifests/latest.lmenc');
  if (latest) {
    try {
      return openJson<BackupManifest>(manifestKey, latest);
    } catch {
      return undefined; // sealed under another key: not this vault's backup
    }
  }
  const manifests: BackupManifest[] = [];
  for (const name of await target.listManifests()) {
    const stored = await target.getObject(name);
    if (!stored) continue;
    try {
      const manifest = decryptManifest(stored, keys);
      if (manifest.version === BACKUP_VERSION) manifests.push(manifest);
    } catch {
      // a manifest this key cannot open is not ours
    }
  }
  return manifests.sort((a, b) => b.created_at.localeCompare(a.created_at))[0];
}

export interface RestoreResult {
  restoredBlobs: number;
  /** The staged, encrypted `vault.db`, not yet moved into place. */
  stagedDb: string;
  cleanup: () => Promise<void>;
}

/**
 * Reassemble and decrypt the snapshot into a staged `vault.db` and put the blobs back.
 * Every block is authenticated and checked (BLAKE3, then the whole-image SHA-256) before
 * anything is written; the database is then verified under the key by the caller.
 */
export async function restoreBackup(target: BackupTarget, manifest: BackupManifest, keys: KeyRing, dataDir: { dbPath: string; blobsDir: string; workDir: string }, verify: (stagedDb: string, keys: KeyRing) => Promise<void>): Promise<RestoreResult> {
  const { sealKey, idKey } = snapshotKeys(keys);
  await mkdir(dataDir.workDir, { recursive: true, mode: 0o700 });
  const hash = createHash('sha256');
  const parts: Uint8Array[] = [];
  for (const chunk of manifest.chunks) {
    if (!/^[0-9a-f]{64}$/.test(chunk.id)) throw new Error('invalid backup block identifier');
    const plain = openBlock(sealKey, chunk, await target.getChunk('db', chunk.id));
    if (plain.length !== chunk.bytes) throw new Error(`snapshot block ${chunk.index} has the wrong size`);
    if ((await blake3(plain)) !== chunk.blake3 || (await blake3(plain, 256, idKey)) !== chunk.id) throw new Error(`snapshot block ${chunk.index} failed its BLAKE3 check`);
    hash.update(plain);
    parts.push(plain);
  }
  const snapshotSha = hash.digest('hex');
  if (snapshotSha !== manifest.snapshot_sha256) throw new Error('backup snapshot failed its SHA-256 check');
  const directory = await mkdtemp(path.join(dataDir.workDir, 'restore-'));
  const staging = path.join(directory, 'vault.db');
  const cleanup = () => rm(directory, { recursive: true, force: true, maxRetries: 3 });
  try {
    // mkdtemp creates a private (0700) directory. A failed write, encryption or
    // verification must remove the whole attempt, including any journal files.
    try {
      await writeFile(staging, parts, { flag: 'wx', mode: 0o600 });
    } finally {
      for (const bytes of parts) bytes.fill(0);
    }
    encryptInPlace(staging, keys);
    await verify(staging, keys);
    await mkdir(dataDir.blobsDir, { recursive: true, mode: 0o700 });
    if (!(await lstat(dataDir.blobsDir)).isDirectory()) throw new Error('invalid recovery directory');
    for (const blob of manifest.blobs) await restoreBlob(target, dataDir.blobsDir, directory, blob);
    return { restoredBlobs: manifest.blobs.length, stagedDb: staging, cleanup };
  } catch (error) {
    await cleanup();
    throw error;
  }
}

export function requireIdleDestination(dbPath: string): void {
  if (['-wal', '-shm', '-journal'].some(suffix => existsSync(dbPath + suffix))) {
    throw new Error('vault may be in use. Restore to a separate directory.');
  }
}

/** Move a verified, encrypted staged database into place as `dbPath`. */
export async function commitRestoredDatabase(stagedDb: string, dbPath: string, replaceExisting: boolean): Promise<void> {
  requireIdleDestination(dbPath);
  if (!replaceExisting) return copyFile(stagedDb, dbPath, constants.COPYFILE_EXCL);
  // Do not unlink a previous database before its replacement has succeeded.
  await rename(stagedDb, dbPath);
}

// ---------------------------------------------------------------------------
// Targets
// ---------------------------------------------------------------------------

class FileTarget implements BackupTarget {
  readonly uri: string;
  private readonly root: string;
  constructor(
    uri: string,
    root: string,
  ) {
    this.uri = uri;
    this.root = root;
  }

  private chunkPath(prefix: string, id: string): string {
    return path.join(this.root, 'chunks', prefix, id.slice(0, 2), `${id}.lmchunk`);
  }

  async listChunks(prefix: string): Promise<Set<string>> {
    const names = new Set<string>();
    const dir = path.join(this.root, 'chunks', prefix);
    for (const shard of await readdir(dir).catch(() => [] as string[])) {
      if (!/^[0-9a-f]{2}$/.test(shard)) continue;
      for (const file of await readdir(path.join(dir, shard))) {
        if (file.endsWith('.lmchunk')) names.add(file.slice(0, -'.lmchunk'.length));
      }
    }
    return names;
  }

  async putChunk(prefix: string, id: string, data: Uint8Array): Promise<void> {
    const file = this.chunkPath(prefix, id);
    await mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
    await writeFileAtomic(file, data);
  }

  async getChunk(prefix: string, id: string): Promise<Uint8Array> {
    return readFile(this.chunkPath(prefix, id));
  }

  async putObject(name: string, data: Uint8Array): Promise<void> {
    const file = path.join(this.root, name);
    await mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
    await writeFileAtomic(file, data);
  }

  async getObject(name: string): Promise<Uint8Array | undefined> {
    try {
      return new Uint8Array(await readFile(path.join(this.root, name)));
    } catch {
      return undefined;
    }
  }

  async listManifests(): Promise<string[]> {
    return (await readdir(path.join(this.root, 'manifests')).catch(() => [] as string[])).filter((f) => f.endsWith('.lmenc') && f !== 'latest.lmenc').map((f) => `manifests/${f}`);
  }
}

class WebDavTarget implements BackupTarget {
  readonly uri: string;
  private readonly baseUrl: string;
  private readonly headers: Record<string, string>;
  private readonly fetchImpl: typeof fetch;
  constructor(
    uri: string,
    baseUrl: string,
    headers: Record<string, string>,
    fetchImpl: typeof fetch,
  ) {
    this.uri = uri;
    this.baseUrl = baseUrl;
    this.headers = headers;
    this.fetchImpl = fetchImpl;
  }

  private url(name: string): string {
    return `${this.baseUrl.replace(/\/+$/, '')}/${name}`.replace(/\/+$/, '');
  }

  private async listDirectory(directory: string): Promise<string[]> {
    const response = await this.fetchImpl(this.url(directory), { method: 'PROPFIND', headers: { ...this.headers, depth: '1' }, signal: AbortSignal.timeout(30_000) });
    if (!response.ok) return [];
    const text = await response.text();
    return [...text.matchAll(/<(?:[a-z0-9]+:)?href>[^<]*?([^/<]+(?:\/)?(?:[^/<]*)?)<\/(?:[a-z0-9]+:)?href>/gi)].map((m) => decodeURIComponent(m[1]!));
  }

  async listChunks(prefix: string): Promise<Set<string>> {
    const names = new Set<string>();
    for (const shard of await this.listDirectory(`chunks/${prefix}`)) {
      if (!/^[0-9a-f]{2}$/.test(shard)) continue;
      for (const file of await this.listDirectory(`chunks/${prefix}/${shard}`)) {
        if (file.endsWith('.lmchunk')) names.add(file.slice(0, -'.lmchunk'.length));
      }
    }
    return names;
  }

  async putChunk(prefix: string, id: string, data: Uint8Array): Promise<void> {
    const response = await this.fetchImpl(this.url(`chunks/${prefix}/${id.slice(0, 2)}/${id}.lmchunk`), { method: 'PUT', headers: { ...this.headers, 'content-type': 'application/octet-stream' }, body: data, signal: AbortSignal.timeout(120_000) });
    if (![200, 201, 204].includes(response.status)) throw new Error(`WebDAV PUT failed: ${response.status}`);
  }

  private async get(name: string): Promise<Response> {
    const response = await this.fetchImpl(this.url(name), { headers: this.headers, signal: AbortSignal.timeout(120_000) });
    if (!response.ok) throw new Error(`WebDAV GET ${name} failed: ${response.status}`);
    return response;
  }

  async getChunk(prefix: string, id: string): Promise<Uint8Array> {
    return new Uint8Array(await (await this.get(`chunks/${prefix}/${id.slice(0, 2)}/${id}.lmchunk`)).arrayBuffer());
  }

  async putObject(name: string, data: Uint8Array): Promise<void> {
    const response = await this.fetchImpl(this.url(name), { method: 'PUT', headers: { ...this.headers, 'content-type': 'application/octet-stream' }, body: data, signal: AbortSignal.timeout(30_000) });
    if (![200, 201, 204].includes(response.status)) throw new Error(`WebDAV PUT failed: ${response.status}`);
  }

  async getObject(name: string): Promise<Uint8Array | undefined> {
    try {
      return new Uint8Array(await (await this.get(name)).arrayBuffer());
    } catch {
      return undefined;
    }
  }

  async listManifests(): Promise<string[]> {
    return (await this.listDirectory('manifests')).filter((f) => f.endsWith('.lmenc') && f !== 'latest.lmenc').map((f) => `manifests/${f}`);
  }
}

interface S3Module {
  S3Client: new (config: Record<string, unknown>) => { send: (command: unknown) => Promise<unknown> };
  PutObjectCommand: new (input: Record<string, unknown>) => unknown;
  GetObjectCommand: new (input: Record<string, unknown>) => unknown;
  ListObjectsV2Command: new (input: Record<string, unknown>) => unknown;
}

/** `s3://bucket/prefix` — the SDK is imported on first use so it stays an optional dependency. */
class S3Target implements BackupTarget {
  private loaded?: Promise<{ mod: S3Module; client: { send: (command: unknown) => Promise<unknown> } }>;

  readonly uri: string;
  private readonly bucket: string;
  private readonly prefix: string;
  private readonly options: { endpoint?: string; region?: string; accessKeyId?: string; secretAccessKey?: string; sessionToken?: string };

  constructor(
    uri: string,
    bucket: string,
    prefix: string,
    options: { endpoint?: string; region?: string; accessKeyId?: string; secretAccessKey?: string; sessionToken?: string },
  ) {
    this.uri = uri;
    this.bucket = bucket;
    this.prefix = prefix;
    this.options = options;
  }

  private async init(): Promise<{ mod: S3Module; client: { send: (command: unknown) => Promise<unknown> } }> {
    if (!this.loaded) {
      this.loaded = (async () => {
        const mod = (await import('@aws-sdk/client-s3')) as unknown as S3Module;
        const client = new mod.S3Client({
          ...(this.options.endpoint ? { endpoint: this.options.endpoint, forcePathStyle: true } : {}),
          ...(this.options.region ? { region: this.options.region } : {}),
          ...(this.options.accessKeyId ? { credentials: { accessKeyId: this.options.accessKeyId, secretAccessKey: this.options.secretAccessKey ?? '', sessionToken: this.options.sessionToken } } : {}),
        });
        return { mod, client };
      })();
    }
    return this.loaded;
  }

  private key(name: string): string {
    return `${this.prefix.replace(/^\/+|\/+$/g, '')}/${name}`.replace(/^\//, '');
  }

  private async getBytes(name: string): Promise<Uint8Array> {
    const { mod, client } = await this.init();
    const response = (await client.send(new mod.GetObjectCommand({ Bucket: this.bucket, Key: this.key(name) }))) as { Body?: { transformToByteArray?: () => Promise<Uint8Array> } };
    const bytes = await response.Body?.transformToByteArray?.();
    if (!bytes) throw new Error(`S3 object ${name} is empty`);
    return bytes;
  }

  async listChunks(prefix: string): Promise<Set<string>> {
    const { mod, client } = await this.init();
    const names = new Set<string>();
    let token: string | undefined;
    do {
      const page = (await client.send(new mod.ListObjectsV2Command({ Bucket: this.bucket, Prefix: this.key(`chunks/${prefix}/`), ContinuationToken: token }))) as { Contents?: Array<{ Key?: string }>; NextContinuationToken?: string };
      for (const item of page.Contents ?? []) {
        const base = path.basename(item.Key ?? '');
        if (base.endsWith('.lmchunk')) names.add(base.slice(0, -'.lmchunk'.length));
      }
      token = page.NextContinuationToken;
    } while (token);
    return names;
  }

  async putChunk(prefix: string, id: string, data: Uint8Array): Promise<void> {
    const { mod, client } = await this.init();
    await client.send(new mod.PutObjectCommand({ Bucket: this.bucket, Key: this.key(`chunks/${prefix}/${id.slice(0, 2)}/${id}.lmchunk`), Body: data, ContentType: 'application/octet-stream' }));
  }

  async getChunk(prefix: string, id: string): Promise<Uint8Array> {
    return this.getBytes(`chunks/${prefix}/${id.slice(0, 2)}/${id}.lmchunk`);
  }

  async putObject(name: string, data: Uint8Array): Promise<void> {
    const { mod, client } = await this.init();
    await client.send(new mod.PutObjectCommand({ Bucket: this.bucket, Key: this.key(name), Body: data, ContentType: 'application/octet-stream' }));
  }

  async getObject(name: string): Promise<Uint8Array | undefined> {
    try {
      return await this.getObjectOrUndefined(name);
    } catch {
      return undefined;
    }
  }

  private async getObjectOrUndefined(name: string): Promise<Uint8Array | undefined> {
    const { mod, client } = await this.init();
    try {
      const response = (await client.send(new mod.GetObjectCommand({ Bucket: this.bucket, Key: this.key(name) }))) as { Body?: { transformToByteArray?: () => Promise<Uint8Array> } };
      const bytes = await response.Body?.transformToByteArray?.();
      return bytes ?? undefined;
    } catch (error) {
      if (String(error).includes('NoSuchKey') || (error as { name?: string }).name === 'NoSuchKey') return undefined;
      throw error;
    }
  }

  async listManifests(): Promise<string[]> {
    const { mod, client } = await this.init();
    const page = (await client.send(new mod.ListObjectsV2Command({ Bucket: this.bucket, Prefix: this.key('manifests/') }))) as { Contents?: Array<{ Key?: string }> };
    const base = this.key('');
    return (page.Contents ?? []).map((item) => item.Key?.slice(base.length) ?? '').filter((k) => k.endsWith('.lmenc') && k !== 'manifests/latest.lmenc');
  }
}

export type ParsedBackupUri = { kind: 'file'; root: string } | { kind: 'webdav'; url: string } | { kind: 's3'; bucket: string; prefix: string };

/** `file:///path`, a plain path, `s3://bucket/prefix`, `webdav(s)://host/path`, `http(s)://host/path`. */
export function parseBackupUri(uri: string): ParsedBackupUri {
  if (uri.startsWith('s3://')) {
    const [bucket = '', ...rest] = uri.slice(5).split('/');
    if (!bucket) throw new Error(`s3 backup URI needs a bucket: ${uri}`);
    return { kind: 's3', bucket, prefix: rest.join('/') };
  }
  if (/^(webdav|webdavs):\/\//i.test(uri)) {
    const url = new URL(uri);
    url.protocol = url.protocol.toLowerCase() === 'webdavs:' ? 'https:' : 'http:';
    return { kind: 'webdav', url: url.toString() };
  }
  if (/^https?:\/\//i.test(uri)) return { kind: 'webdav', url: uri };
  return { kind: 'file', root: uri.startsWith('file://') ? fileURLToPath(uri) : path.resolve(uri) };
}

export function openBackupTarget(uri: string, env: NodeJS.ProcessEnv = process.env, fetchImpl: typeof fetch = fetch): BackupTarget {
  const parsed = parseBackupUri(uri);
  if (parsed.kind === 'file') return new FileTarget(`file://${parsed.root}`, parsed.root);
  if (parsed.kind === 'webdav') {
    const headers: Record<string, string> = {};
    if (env.LIFEMESH_WEBDAV_AUTH) headers.authorization = env.LIFEMESH_WEBDAV_AUTH;
    return new WebDavTarget(uri, parsed.url, headers, fetchImpl);
  }
  return new S3Target(uri, parsed.bucket, parsed.prefix, { endpoint: env.LIFEMESH_S3_ENDPOINT, region: env.LIFEMESH_S3_REGION, accessKeyId: env.LIFEMESH_S3_ACCESS_KEY_ID, secretAccessKey: env.LIFEMESH_S3_SECRET_ACCESS_KEY, sessionToken: env.LIFEMESH_S3_SESSION_TOKEN });
}
