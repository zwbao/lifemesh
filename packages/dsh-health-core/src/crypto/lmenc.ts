/**
 * The `.lmenc` chunked-AEAD container (docs/01 §4.2.1).
 *
 *   Header (128 B, plaintext, authenticated as the AAD prefix of every chunk)
 *     0..7    magic "LMENC01\0"          8..9   format version (u16 LE = 1)
 *     10..11  cipher id (u16 LE = 1 → XChaCha20-Poly1305)
 *     12..15  chunk plaintext size (u32 LE, default 4 MiB)
 *     16..23  original plaintext size (u64 LE)   24..31 total chunk count (u64 LE)
 *     32..63  plaintext SHA-256           64..79 blob UUID (16 B)
 *     80..103 base nonce seed (24 B random)      104..127 reserved (zero)
 *   Chunk i at 128 + i * (chunkSize + 16): ciphertext || 16-byte Poly1305 tag
 *     Nonce_i = BLAKE2b-192(seed || u64le(i))
 *     AAD_i   = header || u64le(i) || u32le(plaintext length of chunk i)
 *
 * Fixed stride gives O(1) random access: any plaintext offset lives in chunk
 * `offset // chunkSize`, so a reader decrypts only the one or two chunks it needs.
 */
import { blake2b } from '@noble/hashes/blake2.js';
import { xchacha20poly1305 } from '@noble/ciphers/chacha.js';
import { createHash } from 'node:crypto';
import { open, type FileHandle } from 'node:fs/promises';
import { dirname } from 'node:path';
import { mkdirp } from '../util/fs.ts';
import { concat, readU16le, readU32le, readU64le, randomBytes, toHex, u16le, u32le, u64le } from './bytes.ts';

export const LMENC_MAGIC = Buffer.from('LMENC01\0', 'latin1');
export const LMENC_HEADER_BYTES = 128;
export const LMENC_TAG_BYTES = 16;
export const LMENC_DEFAULT_CHUNK = 4 * 1024 * 1024;
export const LMENC_MAX_CHUNK = 64 * 1024 * 1024;
export const LMENC_CIPHER_ID = 1;
export const LMENC_VERSION = 1;
export const LMENC_CIPHER_SUITE = 'XChaCha20-Poly1305';
export const LMENC_NONCE_SEED_BYTES = 24;
export const LMENC_UUID_BYTES = 16;
const NONCE_BYTES = 24;

export interface LmencHeader {
  version: number;
  cipherId: number;
  chunkSize: number;
  plaintextSize: bigint;
  totalChunks: bigint;
  plaintextSha256: Uint8Array;
  blobUuid: Uint8Array;
  nonceSeed: Uint8Array;
  /** The exact 128 bytes on disk; every chunk's AAD starts with it. */
  raw: Uint8Array;
}

export interface HeaderFields {
  chunkSize: number;
  plaintextSize: bigint;
  totalChunks: bigint;
  plaintextSha256: Uint8Array;
  blobUuid: Uint8Array;
  nonceSeed: Uint8Array;
}

export function totalChunksFor(plaintextSize: bigint, chunkSize: number): bigint {
  return plaintextSize === 0n ? 0n : (plaintextSize - 1n) / BigInt(chunkSize) + 1n;
}

export function packHeader(fields: HeaderFields, version = LMENC_VERSION, cipherId = LMENC_CIPHER_ID): LmencHeader {
  if (fields.plaintextSha256.length !== 32) throw new Error('plaintext SHA-256 must be 32 bytes');
  if (fields.blobUuid.length !== LMENC_UUID_BYTES) throw new Error('blob UUID must be 16 bytes');
  if (fields.nonceSeed.length !== LMENC_NONCE_SEED_BYTES) throw new Error('nonce seed must be 24 bytes');
  const raw = concat(
    LMENC_MAGIC,
    u16le(version),
    u16le(cipherId),
    u32le(fields.chunkSize),
    u64le(fields.plaintextSize),
    u64le(fields.totalChunks),
    fields.plaintextSha256,
    fields.blobUuid,
    fields.nonceSeed,
    new Uint8Array(24),
  );
  if (raw.length !== LMENC_HEADER_BYTES) throw new Error(`lmenc header must be ${LMENC_HEADER_BYTES} bytes (got ${raw.length})`);
  return { ...fields, version, cipherId, raw };
}

export function parseHeader(bytes: Uint8Array): LmencHeader {
  if (bytes.length < LMENC_HEADER_BYTES) throw new Error('lmenc file is shorter than its header');
  for (let i = 0; i < LMENC_MAGIC.length; i++) {
    if (bytes[i] !== LMENC_MAGIC[i]) throw new Error('not a LifeMesh .lmenc container');
  }
  const version = readU16le(bytes, 8);
  const cipherId = readU16le(bytes, 10);
  if (version !== LMENC_VERSION) throw new Error(`unsupported lmenc format version ${version}`);
  if (cipherId !== LMENC_CIPHER_ID) throw new Error(`unsupported lmenc cipher id ${cipherId}`);
  const chunkSize = readU32le(bytes, 12);
  if (chunkSize === 0 || chunkSize > LMENC_MAX_CHUNK) throw new Error(`implausible lmenc chunk size ${chunkSize}`);
  const fields: HeaderFields = {
    chunkSize,
    plaintextSize: readU64le(bytes, 16),
    totalChunks: readU64le(bytes, 24),
    plaintextSha256: bytes.slice(32, 64),
    blobUuid: bytes.slice(64, 80),
    nonceSeed: bytes.slice(80, 104),
  };
  if (fields.totalChunks !== totalChunksFor(fields.plaintextSize, chunkSize)) {
    throw new Error('lmenc header chunk count does not match the plaintext size');
  }
  return { ...fields, version, cipherId, raw: bytes.slice(0, LMENC_HEADER_BYTES) };
}

export function chunkNonce(nonceSeed: Uint8Array, chunkIndex: number | bigint): Uint8Array {
  return blake2b(concat(nonceSeed, u64le(chunkIndex)), { dkLen: NONCE_BYTES });
}

export function chunkAad(header: LmencHeader, chunkIndex: number | bigint, plaintextLength: number): Uint8Array {
  return concat(header.raw, u64le(chunkIndex), u32le(plaintextLength));
}

/** Length of plaintext chunk `i`; 0 past the end. */
export function chunkPlainLength(header: Pick<LmencHeader, 'chunkSize' | 'plaintextSize'>, chunkIndex: number | bigint): number {
  const start = BigInt(chunkIndex) * BigInt(header.chunkSize);
  if (start >= header.plaintextSize) return 0;
  const remaining = header.plaintextSize - start;
  return remaining >= BigInt(header.chunkSize) ? header.chunkSize : Number(remaining);
}

export function chunkCipherOffset(header: Pick<LmencHeader, 'chunkSize'>, chunkIndex: number | bigint): number {
  return LMENC_HEADER_BYTES + Number(BigInt(chunkIndex) * BigInt(header.chunkSize + LMENC_TAG_BYTES));
}

export function chunkCipherLength(header: Pick<LmencHeader, 'chunkSize' | 'plaintextSize'>, chunkIndex: number | bigint): number {
  return chunkPlainLength(header, chunkIndex) + LMENC_TAG_BYTES;
}

export function encryptChunk(fileDek: Uint8Array, header: LmencHeader, chunkIndex: number, plaintext: Uint8Array): Uint8Array {
  if (plaintext.length !== chunkPlainLength(header, chunkIndex)) throw new Error(`chunk ${chunkIndex} plaintext has the wrong length`);
  const cipher = xchacha20poly1305(fileDek, chunkNonce(header.nonceSeed, chunkIndex), chunkAad(header, chunkIndex, plaintext.length));
  return cipher.encrypt(plaintext);
}

/** Throws on any tampering: the Poly1305 tag covers the chunk, its index, its length and the whole header. */
export function decryptChunk(fileDek: Uint8Array, header: LmencHeader, chunkIndex: number | bigint, ciphertext: Uint8Array): Uint8Array {
  const plainLength = chunkPlainLength(header, chunkIndex);
  if (ciphertext.length !== plainLength + LMENC_TAG_BYTES) throw new Error(`lmenc chunk ${chunkIndex} has an unexpected length`);
  const decipher = xchacha20poly1305(fileDek, chunkNonce(header.nonceSeed, chunkIndex), chunkAad(header, chunkIndex, plainLength));
  try {
    return decipher.decrypt(ciphertext);
  } catch {
    throw new Error(`lmenc chunk ${chunkIndex} failed authentication — the file was modified or the key is wrong`);
  }
}

export interface EncryptOptions {
  chunkSize?: number;
}

export interface EncryptResult {
  header: LmencHeader;
  plaintextSha256: string;
  plaintextSize: bigint;
  totalChunks: bigint;
}

function validateChunkSize(chunkSize: number): void {
  if (!Number.isInteger(chunkSize) || chunkSize <= 0 || chunkSize > LMENC_MAX_CHUNK) {
    throw new Error('chunk size must be an integer between 1 byte and 64 MiB');
  }
}

/** Read exactly one chunk at `offset`, short only at end of file. */
async function readChunkAt(handle: FileHandle, offset: number, chunkSize: number): Promise<Buffer> {
  const buffer = Buffer.alloc(chunkSize);
  let filled = 0;
  while (filled < chunkSize) {
    const { bytesRead } = await handle.read(buffer, filled, chunkSize - filled, offset + filled);
    if (bytesRead === 0) break;
    filled += bytesRead;
  }
  return filled === chunkSize ? buffer : buffer.subarray(0, filled);
}

/**
 * Stream-encrypt `sourcePath` into `destPath` in fixed-size chunks with bounded
 * memory (two or three chunk buffers, regardless of file size).
 *
 * The header carries the plaintext SHA-256 and is the AAD prefix of every chunk,
 * so it must be final before chunk 0 is sealed. Pass one hashes the source; pass
 * two encrypts and writes chunk by chunk. Nothing is buffered beyond one chunk.
 */
export async function encryptFile(
  sourcePath: string,
  destPath: string,
  fileDek: Uint8Array,
  options: EncryptOptions = {},
): Promise<EncryptResult> {
  const chunkSize = options.chunkSize ?? LMENC_DEFAULT_CHUNK;
  validateChunkSize(chunkSize);
  await mkdirp(dirname(destPath));
  const input = await open(sourcePath, 'r');
  let output: FileHandle | undefined;
  try {
    const plaintextSize = BigInt((await input.stat()).size);
    const totalChunks = totalChunksFor(plaintextSize, chunkSize);
    const hash = createHash('sha256');
    for (let offset = 0; offset < plaintextSize; ) {
      const chunk = await readChunkAt(input, offset, chunkSize);
      if (chunk.length === 0) throw new Error('source file is shorter than its reported size');
      hash.update(chunk);
      offset += chunk.length;
    }
    if (BigInt((await input.stat()).size) !== plaintextSize) throw new Error('source file changed size while it was being encrypted');
    const header = packHeader({
      chunkSize,
      plaintextSize,
      totalChunks,
      plaintextSha256: new Uint8Array(hash.digest()),
      blobUuid: randomBytes(LMENC_UUID_BYTES),
      nonceSeed: randomBytes(LMENC_NONCE_SEED_BYTES),
    });
    output = await open(destPath, 'wx');
    await output.chmod(0o600);
    await output.write(Buffer.from(header.raw), 0, LMENC_HEADER_BYTES, 0);
    let written = 0n;
    for (let index = 0; index < Number(totalChunks); index++) {
      const plain = await readChunkAt(input, index * chunkSize, chunkSize);
      const cipher = encryptChunk(fileDek, header, index, new Uint8Array(plain));
      await output.write(Buffer.from(cipher), 0, cipher.length, LMENC_HEADER_BYTES + Number(written));
      written += BigInt(cipher.length);
      plain.fill(0);
    }
    await output.sync();
    return {
      header,
      plaintextSha256: toHex(header.plaintextSha256),
      plaintextSize,
      totalChunks,
    };
  } finally {
    await input.close().catch(() => {});
    await output?.close().catch(() => {});
  }
}

/** An open container handle for random-access reads. Callers must `close()`. */
export class LmencReader {
  private readonly handle: FileHandle;
  private closed = false;

  readonly header: LmencHeader;
  private readonly fileSize: bigint;

  private constructor(handle: FileHandle, header: LmencHeader, fileSize: bigint) {
    this.header = header;
    this.fileSize = fileSize;
    this.handle = handle;
  }

  static async open(path: string): Promise<LmencReader> {
    const handle = await open(path, 'r');
    try {
      const stat = await handle.stat();
      const head = Buffer.alloc(LMENC_HEADER_BYTES);
      await handle.read(head, 0, LMENC_HEADER_BYTES, 0);
      const header = parseHeader(new Uint8Array(head));
      const expected = BigInt(LMENC_HEADER_BYTES) + header.plaintextSize + header.totalChunks * BigInt(LMENC_TAG_BYTES);
      if (BigInt(stat.size) !== expected) throw new Error('lmenc container is truncated or longer than its header declares');
      return new LmencReader(handle, header, BigInt(stat.size));
    } catch (error) {
      await handle.close().catch(() => {});
      throw error;
    }
  }

  get plaintextSize(): bigint {
    return this.header.plaintextSize;
  }

  /**
   * Decrypt plaintext bytes `[start, end)` (end exclusive, clamped to the plaintext
   * size). Only the overlapping chunks are read and authenticated; the rest of the
   * file is never touched. Resolves to a zero-length buffer for an empty range.
   */
  async readRange(fileDek: Uint8Array, start: bigint | number, end: bigint | number): Promise<Buffer> {
    if (this.closed) throw new Error('lmenc reader is closed');
    const from = BigInt(start < 0 ? 0 : start);
    const to = BigInt(end) > this.header.plaintextSize ? this.header.plaintextSize : BigInt(end);
    if (from >= to) return Buffer.alloc(0);
    const { chunkSize } = this.header;
    const first = from / BigInt(chunkSize);
    const last = (to - 1n) / BigInt(chunkSize);
    const out = Buffer.alloc(Number(to - from));
    let outOffset = 0;
    for (let index = first; index <= last; index++) {
      const cipherLength = chunkCipherLength(this.header, index);
      const cipher = Buffer.alloc(cipherLength);
      await this.handle.read(cipher, 0, cipherLength, chunkCipherOffset(this.header, index));
      const plain = decryptChunk(fileDek, this.header, index, new Uint8Array(cipher));
      const plainStart = index === first ? Number(from - first * BigInt(chunkSize)) : 0;
      const take = Math.min(plain.length - plainStart, out.length - outOffset);
      out.set(Buffer.from(plain.buffer, plain.byteOffset + plainStart, take), outOffset);
      outOffset += take;
      plain.fill(0);
    }
    return out;
  }

  /** Iterate the whole plaintext in chunk-sized pieces, authenticating every chunk. */
  async *stream(fileDek: Uint8Array): AsyncGenerator<Uint8Array, void, void> {
    for (let index = 0; index < this.header.totalChunks; index++) {
      yield await this.readRange(fileDek, BigInt(index) * BigInt(this.header.chunkSize), BigInt(index + 1) * BigInt(this.header.chunkSize));
    }
  }

  /** Full integrity pass: every chunk's tag plus the header's plaintext SHA-256. */
  async verify(fileDek: Uint8Array): Promise<{ ok: boolean; reason?: string }> {
    const hash = createHash('sha256');
    for (let index = 0; index < this.header.totalChunks; index++) {
      try {
        hash.update(await this.readRange(fileDek, BigInt(index) * BigInt(this.header.chunkSize), BigInt(index + 1) * BigInt(this.header.chunkSize)));
      } catch (error) {
        return { ok: false, reason: error instanceof Error ? error.message : String(error) };
      }
    }
    if (toHex(new Uint8Array(hash.digest())) !== toHex(this.header.plaintextSha256)) return { ok: false, reason: 'plaintext SHA-256 does not match the header' };
    return { ok: true };
  }

  async close(): Promise<void> {
    if (!this.closed) {
      this.closed = true;
      await this.handle.close();
    }
  }
}
