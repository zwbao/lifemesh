/**
 * RFC 9180 HPKE with the suite LifeMesh pins everywhere (docs/04 §4.1):
 *   KEM DHKEM(X25519, HKDF-SHA256) 0x0020 · KDF HKDF-SHA256 0x0001 · AEAD ChaCha20Poly1305 0x0003
 *
 * A delivery ("drop") is a hybrid envelope (docs/04 §4.2): a one-shot HPKE seal
 * of a random 256-bit content key plus chunk metadata, and the payload itself
 * encrypted chunk-by-chunk with XChaCha20-Poly1305 under that content key so a
 * multi-GB omics slice never has to fit in memory.
 */
import { AeadId, CipherSuite, KdfId, KemId } from 'hpke-js';
import { blake2b } from '@noble/hashes/blake2.js';
import { sha256 } from '@noble/hashes/sha2.js';
import { xchacha20poly1305 } from '@noble/ciphers/chacha.js';
import { concat, fromBase64Url, randomBytes, toBase64Url, toHex, u32le, u64le, utf8 } from './bytes.ts';

export const HPKE_SUITE_NAME = 'DHKEM-X25519-HKDF-SHA256-ChaCha20Poly1305';
export const HPKE_KEM_ID = 0x0020;
export const HPKE_KDF_ID = 0x0001;
export const HPKE_AEAD_ID = 0x0003;
export const ENVELOPE_VERSION = '1.0.0';
export const PAYLOAD_CHUNK_BYTES = 4 * 1024 * 1024;
const TAG_BYTES = 16;
const HEADER_DOMAIN = utf8('lifemesh:drop:sealed-header:v1');
const CHUNK_DOMAIN = utf8('lifemesh:drop:chunk:v1');

let cachedSuite: CipherSuite | undefined;

export function hpkeSuite(): CipherSuite {
  cachedSuite ??= new CipherSuite({ kem: KemId.DhkemX25519HkdfSha256, kdf: KdfId.HkdfSha256, aead: AeadId.Chacha20Poly1305 });
  return cachedSuite;
}

export interface HpkeKeyPairBytes {
  /** 32-byte raw X25519 public key. */
  publicKeyRaw: Uint8Array;
  /** 32-byte raw X25519 private key. */
  privateKeyRaw: Uint8Array;
}

export async function generateHpkeKeyPair(): Promise<HpkeKeyPairBytes> {
  const suite = hpkeSuite();
  const pair = await suite.kem.generateKeyPair();
  return {
    publicKeyRaw: new Uint8Array(await suite.kem.serializePublicKey(pair.publicKey)),
    privateKeyRaw: new Uint8Array(await suite.kem.serializePrivateKey(pair.privateKey)),
  };
}

/** SEQUENCE { INTEGER 0, SEQUENCE { OID 1.3.101.110 }, OCTET STRING { OCTET STRING (32) } } */
const X25519_PKCS8_PREFIX = Uint8Array.of(0x30, 0x2e, 0x02, 0x01, 0x00, 0x30, 0x05, 0x06, 0x03, 0x2b, 0x65, 0x6e, 0x04, 0x22, 0x04, 0x20);

/**
 * Public key for a raw 32-byte X25519 private key: X25519(sk, u) with u = 9 (RFC 7748 §6.1),
 * through WebCrypto so no curve library is pulled in for one scalar multiplication.
 * WebCrypto only imports OKP private keys as PKCS#8, so the raw scalar is wrapped in the
 * fixed RFC 8410 template (16-byte prefix + 32-byte key).
 */
export async function hpkePublicKeyFromPrivateKey(privateKeyRaw: Uint8Array): Promise<Uint8Array> {
  if (privateKeyRaw.length !== 32) throw new Error('X25519 private key must be 32 bytes');
  const pkcs8 = new Uint8Array(48);
  pkcs8.set(X25519_PKCS8_PREFIX, 0);
  pkcs8.set(privateKeyRaw, 16);
  const privateKey = await crypto.subtle.importKey('pkcs8', pkcs8, { name: 'X25519' }, false, ['deriveBits']);
  const base = new Uint8Array(32);
  base[0] = 9;
  const basePoint = await crypto.subtle.importKey('raw', base, { name: 'X25519' }, false, []);
  return new Uint8Array(await crypto.subtle.deriveBits({ name: 'X25519', public: basePoint }, privateKey, 256));
}

/** Base64url of a raw 32-byte X25519 public key — the form published in a Demand Manifest. */
export function hpkePublicKeyToBase64Url(publicKeyRaw: Uint8Array): string {
  if (publicKeyRaw.length !== 32) throw new Error('X25519 public key must be 32 bytes');
  return toBase64Url(publicKeyRaw);
}

export interface HpkeSealed {
  /** enc — the encapsulated ephemeral public key. */
  encapsulatedKey: Uint8Array;
  ciphertext: Uint8Array;
}

/** HPKE single-shot seal (base mode). `aad` doubles as the HPKE info context. */
export async function hpkeSeal(recipientPublicKeyRaw: Uint8Array, plaintext: Uint8Array, aad: Uint8Array): Promise<HpkeSealed> {
  const suite = hpkeSuite();
  const recipientPublicKey = await suite.kem.deserializePublicKey(recipientPublicKeyRaw);
  const sender = await suite.createSenderContext({ recipientPublicKey, info: aad });
  const ciphertext = await sender.seal(plaintext, aad);
  return { encapsulatedKey: new Uint8Array(sender.enc), ciphertext: new Uint8Array(ciphertext) };
}

export async function hpkeOpen(recipientPrivateKeyRaw: Uint8Array, encapsulatedKey: Uint8Array, ciphertext: Uint8Array, aad: Uint8Array): Promise<Uint8Array> {
  const suite = hpkeSuite();
  const recipientKey = await suite.kem.deserializePrivateKey(recipientPrivateKeyRaw);
  const recipient = await suite.createRecipientContext({ recipientKey, enc: encapsulatedKey, info: aad });
  return new Uint8Array(await recipient.open(ciphertext, aad));
}

// ---------------------------------------------------------------------------
// Chunked payload encryption under the content key
// ---------------------------------------------------------------------------

export interface SealedHeader {
  cek: string;
  nonce_seed: string;
  chunk_size: number;
  chunk_count: number;
  total_plaintext_bytes: number;
  plaintext_sha256: string;
  compression: 'zstd' | 'gzip' | 'none';
}

export interface HpkeEnvelope {
  envelope_version: string;
  demand_id: string;
  drop_id: string;
  hpke_suite: string;
  hpke_encapsulated_key: string;
  hpke_sealed_header: string;
  aad: string;
  chunk_count: number;
  total_ciphertext_bytes: number;
  chunk_sha256: string[];
  return_channel_pubkey: string;
  ttl_expires_at: string;
}

export interface SealedDrop {
  envelope: HpkeEnvelope;
  chunks: Uint8Array[];
  /** SHA-256 of the exact plaintext bundle — what the eConsent records. */
  payloadPlaintextSha256: string;
}

function chunkNonce(seed: Uint8Array, index: number): Uint8Array {
  return blake2b(concat(seed, u64le(index)), { dkLen: 24 });
}

function chunkAad(aad: Uint8Array, index: number, plainLength: number): Uint8Array {
  return concat(CHUNK_DOMAIN, aad, u64le(index), u32le(plainLength));
}

export function dropAadString(demandId: string, dropId: string): string {
  return `lifemesh:drop:v1:${demandId}:${dropId}`;
}

export interface SealDropOptions {
  demandId: string;
  dropId: string;
  /** Base64url X25519 public key the recipient encrypts return-of-results to. */
  returnChannelPubkey: string;
  ttlExpiresAt: string;
  chunkSize?: number;
  compress?: boolean;
}

/**
 * Payload compression. zstd where Node has it (≥ 22.15, smaller multi-omics payloads); gzip through the
 * platform's `CompressionStream` everywhere else, which covers Node ≥ 18 and every browser. The header records
 * which one a drop used, so a sender that upgrades never breaks old readers. Reading is symmetric: every
 * runtime can open both formats, zstd through `node:zlib` or, in the browser, the pure-JS decoder.
 */
export async function compressPayload(plaintext: Uint8Array): Promise<{ data: Uint8Array; compression: SealedHeader['compression'] }> {
  const zlib = nodeZlib();
  if (zlib?.zstdCompressSync) return { data: new Uint8Array(zlib.zstdCompressSync(plaintext)), compression: 'zstd' };
  return { data: await throughGzip(plaintext, true), compression: 'gzip' };
}

export async function decompressPayload(data: Uint8Array, compression: SealedHeader['compression']): Promise<Uint8Array> {
  if (compression === 'none') return data;
  if (compression === 'gzip') return throughGzip(data, false);
  const zlib = nodeZlib();
  if (compression === 'zstd') return zlib?.zstdDecompressSync ? new Uint8Array(zlib.zstdDecompressSync(data)) : zstdDecompressPortable(data);
  throw new Error(`this runtime cannot read ${compression}-compressed drops`);
}

/**
 * zstd without `node:zlib`: a small pure-JS decoder, so the browser portal reads the drops that Node-side
 * plugins seal. Loaded on demand; nothing but the decoder is ever fetched, and nothing is compressed with it.
 */
export async function zstdDecompressPortable(data: Uint8Array): Promise<Uint8Array> {
  const { decompress } = await import('fzstd');
  return new Uint8Array(decompress(data));
}

async function throughGzip(data: Uint8Array, compress: boolean): Promise<Uint8Array> {
  const Codec = compress ? CompressionStream : DecompressionStream;
  // A ReadableStream instead of a Blob, so the payload is streamed from where it already is rather than copied first.
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(data);
      controller.close();
    },
  }).pipeThrough(new Codec('gzip') as unknown as ReadableWritablePair<Uint8Array, Uint8Array>);
  return new Uint8Array(await new Response(stream).arrayBuffer());
}

/** `node:zlib` when running in Node; undefined in the browser (the type-only import is erased at build time). */
function nodeZlib(): typeof import('node:zlib') | undefined {
  return typeof process === 'undefined' ? undefined : (process.getBuiltinModule('node:zlib') as typeof import('node:zlib'));
}

function sha256Hex(data: Uint8Array): string {
  return toHex(sha256(data));
}

export async function sealDrop(plaintext: Uint8Array, recipientPublicKeyRaw: Uint8Array, options: SealDropOptions): Promise<SealedDrop> {
  const chunkSize = options.chunkSize ?? PAYLOAD_CHUNK_BYTES;
  if (!Number.isInteger(chunkSize) || chunkSize <= 0) throw new Error('chunk size must be a positive integer');
  const compressed = options.compress === false ? { data: plaintext, compression: 'none' as const } : await compressPayload(plaintext);
  const cek = randomBytes(32);
  const nonceSeed = randomBytes(24);
  const aad = utf8(dropAadString(options.demandId, options.dropId));
  const chunkCount = Math.ceil(compressed.data.length / chunkSize);
  const chunks: Uint8Array[] = [];
  const chunkHashes: string[] = [];
  for (let index = 0; index < chunkCount; index++) {
    const plain = compressed.data.subarray(index * chunkSize, (index + 1) * chunkSize);
    const cipher = xchacha20poly1305(cek, chunkNonce(nonceSeed, index), chunkAad(aad, index, plain.length));
    const sealed = cipher.encrypt(plain);
    chunks.push(sealed);
    chunkHashes.push(sha256Hex(sealed));
  }
  const header: SealedHeader = {
    cek: toBase64Url(cek),
    nonce_seed: toBase64Url(nonceSeed),
    chunk_size: chunkSize,
    chunk_count: chunkCount,
    total_plaintext_bytes: compressed.data.length,
    plaintext_sha256: sha256Hex(compressed.data),
    compression: compressed.compression,
  };
  const sealedHeader = await hpkeSeal(recipientPublicKeyRaw, utf8(JSON.stringify(header)), concat(HEADER_DOMAIN, aad));
  const envelope: HpkeEnvelope = {
    envelope_version: ENVELOPE_VERSION,
    demand_id: options.demandId,
    drop_id: options.dropId,
    hpke_suite: HPKE_SUITE_NAME,
    hpke_encapsulated_key: toBase64Url(sealedHeader.encapsulatedKey),
    hpke_sealed_header: toBase64Url(sealedHeader.ciphertext),
    aad: dropAadString(options.demandId, options.dropId),
    chunk_count: chunkCount,
    total_ciphertext_bytes: chunks.reduce((n, c) => n + c.length, 0),
    chunk_sha256: chunkHashes,
    return_channel_pubkey: options.returnChannelPubkey,
    ttl_expires_at: options.ttlExpiresAt,
  };
  cek.fill(0);
  return { envelope, chunks, payloadPlaintextSha256: sha256Hex(plaintext) };
}

export interface OpenedDrop {
  plaintext: Uint8Array;
  header: SealedHeader;
}

/** Verifies every chunk's tag and hash before decrypting; any tampering rejects the whole drop. */
export async function openDrop(envelope: HpkeEnvelope, chunks: AsyncIterable<Uint8Array> | Iterable<Uint8Array>, recipientPrivateKeyRaw: Uint8Array): Promise<OpenedDrop> {
  if (envelope.envelope_version !== ENVELOPE_VERSION) throw new Error(`unsupported envelope version ${envelope.envelope_version}`);
  if (envelope.hpke_suite !== HPKE_SUITE_NAME) throw new Error(`unsupported HPKE suite ${envelope.hpke_suite}`);
  if (envelope.aad !== dropAadString(envelope.demand_id, envelope.drop_id)) throw new Error('envelope AAD does not match its identifiers');
  const aad = utf8(envelope.aad);
  const headerBytes = await hpkeOpen(
    recipientPrivateKeyRaw,
    fromBase64Url(envelope.hpke_encapsulated_key),
    fromBase64Url(envelope.hpke_sealed_header),
    concat(HEADER_DOMAIN, aad),
  );
  const header = JSON.parse(new TextDecoder().decode(headerBytes)) as SealedHeader;
  const cek = fromBase64Url(header.cek);
  const nonceSeed = fromBase64Url(header.nonce_seed);
  const parts: Uint8Array[] = [];
  let index = 0;
  for await (const chunk of chunks) {
    if (index >= header.chunk_count) throw new Error('drop has more chunks than its header declares');
    if (sha256Hex(chunk) !== envelope.chunk_sha256[index]) throw new Error(`drop chunk ${index} does not match its hash`);
    if (chunk.length < TAG_BYTES) throw new Error(`drop chunk ${index} is truncated`);
    const expectedPlain = Math.min(header.chunk_size, header.total_plaintext_bytes - index * header.chunk_size);
    try {
      parts.push(xchacha20poly1305(cek, chunkNonce(nonceSeed, index), chunkAad(aad, index, expectedPlain)).decrypt(chunk));
    } catch {
      throw new Error(`drop chunk ${index} failed authentication`);
    }
    index++;
  }
  if (index !== header.chunk_count) throw new Error('drop is incomplete');
  const compressed = concat(...parts);
  if (sha256Hex(compressed) !== header.plaintext_sha256) throw new Error('drop payload does not match its header hash');
  cek.fill(0);
  return { plaintext: await decompressPayload(compressed, header.compression), header };
}

