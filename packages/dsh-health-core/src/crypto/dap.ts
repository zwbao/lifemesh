/**
 * DAP-09 on the wire (draft-ietf-ppm-dap-09), as the official `@divviup/dap` client encodes it.
 *
 * A report is the report id and time, the VDAF public share, and each aggregator's input share
 * sealed with HPKE (RFC 9180) to that aggregator's config. The Leader decrypts only its own share;
 * it forwards the Helper's ciphertext untouched, so it can never see the Helper's share.
 *
 * This file drives the client for a counting device and holds the parsers, the HPKE config encoder
 * and the AAD/INFO strings the aggregators need to read what the client sends.
 */
import DapTask from '@divviup/dap';
import { AeadId, CipherSuite, KdfId, KemId } from 'hpke-js';
import type { MatchBucket } from '../contracts/types.ts';
import { concat, toBase64Url, utf8 } from './bytes.ts';
import { HISTOGRAM_BUCKETS } from './histogram-vdaf.ts';
import { DEMAND_EPOCH_SECONDS } from './privacy-pass.ts';

export const DAP_VERSION = 'dap-09';
export const DAP_ROLE = { collector: 0, client: 1, leader: 2, helper: 3 } as const;
export const DAP_CONTENT_TYPES = { report: 'application/dap-report', hpkeConfigList: 'application/dap-hpke-config-list' } as const;
/** The KEM/KDF/AEAD triple the aggregators offer: LifeMesh's pinned suite (see `hpke.ts`). */
export const DAP_HPKE_SUITE = { kem: KemId.DhkemX25519HkdfSha256, kdf: KdfId.HkdfSha256, aead: AeadId.Chacha20Poly1305 } as const;
export const DAP_TASK_ID_BYTES = 32;
export const DAP_REPORT_ID_BYTES = 16;

export interface HpkeCiphertext {
  configId: number;
  /** The encapsulated ephemeral public key. */
  enc: Uint8Array;
  ciphertext: Uint8Array;
}

export interface DapHpkeConfig {
  id: number;
  kem: number;
  kdf: number;
  aead: number;
  /** Raw public key for the KEM: 32 bytes for X25519. */
  publicKey: Uint8Array;
}

export interface DapHpkeKeyPair {
  config: DapHpkeConfig;
  /** Raw private key: 32 bytes for X25519. */
  privateKeyRaw: Uint8Array;
}

export interface DapReport {
  /** 16 random bytes; also the VDAF nonce. */
  reportId: Uint8Array;
  /** Unix seconds, rounded down to the task's time precision, as the client sends it (uint64 on the wire). */
  time: number;
  publicShare: Uint8Array;
  leaderCiphertext: HpkeCiphertext;
  helperCiphertext: HpkeCiphertext;
}

/** A task id as the manifest carries it (base64url of 32 bytes; base64 with padding is accepted). */
export function taskIdBytes(taskId: string): Uint8Array {
  const normalized = taskId.replace(/-/g, '+').replace(/_/g, '/');
  const padded = normalized + '='.repeat((4 - (normalized.length % 4)) % 4);
  let binary: string;
  try {
    binary = atob(padded);
  } catch {
    throw new Error(`a DAP task id must be base64url of ${DAP_TASK_ID_BYTES} bytes: ${taskId}`);
  }
  if (binary.length !== DAP_TASK_ID_BYTES) throw new Error(`a DAP task id must name ${DAP_TASK_ID_BYTES} bytes: ${taskId}`);
  return Uint8Array.from(binary, (character) => character.charCodeAt(0));
}

/** Big-endian reader over one message; every read is bounds-checked. */
export class ByteReader {
  index = 0;
  private readonly view: DataView;
  readonly bytes: Uint8Array;

  constructor(bytes: Uint8Array) {
    this.bytes = bytes;
    this.view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  }
  take(length: number): Uint8Array {
    if (!Number.isInteger(length) || length < 0 || this.index + length > this.bytes.length) throw new Error('truncated DAP message');
    const slice = this.bytes.subarray(this.index, this.index + length);
    this.index += length;
    return slice;
  }
  u8(): number {
    this.take(1);
    return this.view.getUint8(this.index - 1);
  }
  u16(): number {
    this.take(2);
    return this.view.getUint16(this.index - 2);
  }
  u32(): number {
    this.take(4);
    return this.view.getUint32(this.index - 4);
  }
  u64(): number {
    this.take(8);
    return Number(this.view.getBigUint64(this.index - 8));
  }
  /** `opaque<N>`: a length prefix followed by that many bytes. */
  opaque(lengthBytes: 2 | 4): Uint8Array {
    return this.take(lengthBytes === 2 ? this.u16() : this.u32());
  }
  expectEnd(): void {
    if (this.index !== this.bytes.length) throw new Error(`trailing bytes in the DAP message (${this.bytes.length - this.index})`);
  }
}

function u16(value: number): Uint8Array {
  const out = new Uint8Array(2);
  new DataView(out.buffer).setUint16(0, value);
  return out;
}

function u32(value: number): Uint8Array {
  const out = new Uint8Array(4);
  new DataView(out.buffer).setUint32(0, value);
  return out;
}

/** DAP-09 `ReportMetadata` is `report_id[16] || time (uint64, seconds)`. */
function u64(value: number): Uint8Array {
  const out = new Uint8Array(8);
  new DataView(out.buffer).setBigUint64(0, BigInt(value));
  return out;
}

const opaque16 = (bytes: Uint8Array): Uint8Array => concat(u16(bytes.length), bytes);
const opaque32 = (bytes: Uint8Array): Uint8Array => concat(u32(bytes.length), bytes);

function parseCiphertext(reader: ByteReader): HpkeCiphertext {
  const configId = reader.u8();
  return { configId, enc: reader.opaque(2), ciphertext: reader.opaque(4) };
}

/** `Report = ReportMetadata(report_id, time) || opaque32<PublicShare> || HpkeCiphertext(leader) || HpkeCiphertext(helper)`. */
export function parseDapReport(bytes: Uint8Array): DapReport {
  const reader = new ByteReader(bytes);
  const reportId = reader.take(DAP_REPORT_ID_BYTES);
  const time = reader.u64();
  const publicShare = reader.opaque(4);
  const leaderCiphertext = parseCiphertext(reader);
  const helperCiphertext = parseCiphertext(reader);
  reader.expectEnd();
  return { reportId, time, publicShare, leaderCiphertext, helperCiphertext };
}

/** `HpkeConfig = id || kem_id || kdf_id || aead_id || opaque16<public_key>`. */
export function encodeHpkeConfig(config: DapHpkeConfig): Uint8Array {
  return concat(Uint8Array.of(config.id), u16(config.kem), u16(config.kdf), u16(config.aead), opaque16(config.publicKey));
}

/** `HpkeConfigList = array16<HpkeConfig>`: a byte length followed by the configs. */
export function encodeHpkeConfigList(configs: DapHpkeConfig[]): Uint8Array {
  const encoded = concat(...configs.map(encodeHpkeConfig));
  return concat(u16(encoded.length), encoded);
}

/** HPKE `info` for an input share: `"dap-09 input share" || version || role`. */
export function dapInputShareInfo(role: number): Uint8Array {
  return concat(utf8(`${DAP_VERSION} input share`), Uint8Array.of(1, role));
}

/** HPKE `aad` for an input share: task id, report metadata and the public share, so none can be swapped. */
export function dapInputShareAad(taskId: Uint8Array, reportId: Uint8Array, time: number, publicShare: Uint8Array): Uint8Array {
  return concat(taskId, reportId, u64(time), opaque32(publicShare));
}

/** `PlaintextInputShare = array16<Extension> || opaque32<payload>`. */
export function parsePlaintextInputShare(bytes: Uint8Array): { extensions: Uint8Array; payload: Uint8Array } {
  const reader = new ByteReader(bytes);
  const extensions = reader.opaque(2);
  const payload = reader.opaque(4);
  reader.expectEnd();
  return { extensions, payload };
}

export function dapCipherSuite(config: Pick<DapHpkeConfig, 'kem' | 'kdf' | 'aead'>): CipherSuite {
  return new CipherSuite({ kem: config.kem as KemId, kdf: config.kdf as KdfId, aead: config.aead as AeadId });
}

export async function generateDapHpkeKeyPair(id = 0): Promise<DapHpkeKeyPair> {
  const kem = dapCipherSuite(DAP_HPKE_SUITE).kem;
  const pair = await kem.generateKeyPair();
  return {
    config: { id, ...DAP_HPKE_SUITE, publicKey: new Uint8Array(await kem.serializePublicKey(pair.publicKey)) },
    privateKeyRaw: new Uint8Array(await kem.serializePrivateKey(pair.privateKey)),
  };
}

/** Opens an input share sealed to one aggregator's config. */
export async function dapOpen(keyPair: DapHpkeKeyPair, ciphertext: HpkeCiphertext, info: Uint8Array, aad: Uint8Array): Promise<Uint8Array> {
  const suite = dapCipherSuite(keyPair.config);
  const recipientKey = await suite.kem.deserializePrivateKey(keyPair.privateKeyRaw);
  const recipient = await suite.createRecipientContext({ recipientKey, enc: ciphertext.enc, info });
  return new Uint8Array(await recipient.open(ciphertext.ciphertext, aad));
}

export async function dapSeal(config: DapHpkeConfig, info: Uint8Array, plaintext: Uint8Array, aad: Uint8Array): Promise<HpkeCiphertext> {
  const suite = dapCipherSuite(config);
  const recipientPublicKey = await suite.kem.deserializePublicKey(config.publicKey);
  const { ct, enc } = await suite.seal({ recipientPublicKey, info }, plaintext, aad);
  return { configId: config.id, enc: new Uint8Array(enc), ciphertext: new Uint8Array(ct) };
}

// ---------------------------------------------------------------------------
// The client
// ---------------------------------------------------------------------------

export interface AnonymousCountSubmission {
  /** The demand's `crypto.dap_task_id`, `dap_leader_url` and `dap_helper_url`. */
  taskId: string;
  leaderUrl: string;
  helperUrl: string;
  /** The Privacy Pass ticket, as the `Authorization` header value. */
  authorization: string;
  bucket: MatchBucket;
  /** Reports are rounded down to this many seconds; the batch window. */
  timePrecisionSeconds?: number;
  timestamp?: Date;
  fetchImpl?: typeof fetch;
}

export interface SubmittedReport {
  /** Base64url report id. */
  reportId: string;
  time: number;
}

/**
 * Shards the bucket into two HPKE-sealed input shares with the official client and PUTs the report
 * to the Leader, authenticated with the ticket. The Leader never learns which device sent it.
 */
export async function submitAnonymousHistogram(input: AnonymousCountSubmission): Promise<SubmittedReport> {
  const fetchImpl = input.fetchImpl ?? fetch;
  const authenticated: typeof fetch = (request, init) => {
    if ((init?.method ?? 'GET').toUpperCase() !== 'PUT') return fetchImpl(request, init);
    const headers = new Headers(init?.headers);
    headers.set('authorization', input.authorization);
    return fetchImpl(request, { ...init, headers });
  };
  const task = new DapTask({
    id: input.taskId,
    leader: input.leaderUrl,
    helper: input.helperUrl,
    timePrecisionSeconds: input.timePrecisionSeconds ?? DEMAND_EPOCH_SECONDS,
    type: 'histogram',
    length: HISTOGRAM_BUCKETS,
    chunkLength: 1,
  });
  task.fetch = authenticated;
  const report = await task.generateReport(input.bucket, input.timestamp ? { timestamp: input.timestamp } : undefined);
  await task.sendReport(report);
  return { reportId: toBase64Url(report.metadata.reportId.encode()), time: report.metadata.time };
}
