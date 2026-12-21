/**
 * Ciphertext object storage (docs/04 §4.2: "S3 临时密文桶"). Three backends
 * behind one interface: process memory and a local directory (tests, single
 * node) and S3 with pre-signed URLs (production). Only ciphertext ever lands
 * here; the relay holds no key for any of it.
 */
import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { mkdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { DeleteObjectCommand, GetObjectCommand, HeadObjectCommand, PutObjectCommand, S3Client } from '@aws-sdk/client-s3';
import { getSignedUrl } from '@aws-sdk/s3-request-presigner';
import { toBase64Url, utf8 } from '@lifemesh/dsh-health-core/crypto';
import type { S3Options } from '../config.ts';

export interface UploadTicket {
  key: string;
  /** Pre-signed (S3) or same-origin URL the client PUTs the ciphertext chunk to; null when uploads go through `put`. */
  uploadUrl: string | null;
}

export interface BlobStore {
  readonly backend: 'memory' | 'filesystem' | 's3';
  /** Signs same-origin upload/download tokens for the non-S3 backends; undefined for S3 (pre-signed URLs). */
  readonly signer?: BlobTokenSigner;
  createUpload(key: string, ttlSeconds: number): Promise<UploadTicket>;
  put(key: string, data: Uint8Array): Promise<void>;
  get(key: string): Promise<Uint8Array>;
  size(key: string): Promise<number | undefined>;
  /** Physical removal of the ciphertext (burn-after-reading, Kill Switch). */
  delete(key: string): Promise<void>;
  /** URL a recipient downloads the ciphertext from. */
  downloadUrl(key: string, ttlSeconds: number): Promise<string>;
  close(): Promise<void>;
}

/** Signs same-origin upload/download tokens for the non-S3 backends: HMAC over `key|purpose|expiry`. */
export class BlobTokenSigner {
  private readonly secret: Uint8Array;
  constructor(secret: Uint8Array = new Uint8Array(randomBytes(32))) {
    this.secret = secret;
  }

  sign(key: string, purpose: 'put' | 'get', expiresAtMs: number): string {
    const payload = `${purpose}|${key}|${expiresAtMs}`;
    return `${expiresAtMs}.${toBase64Url(createHmac('sha256', this.secret).update(utf8(payload)).digest())}`;
  }

  verify(key: string, purpose: 'put' | 'get', token: string, nowMs = Date.now()): boolean {
    const [expiry, mac] = token.split('.');
    if (!expiry || !mac || !/^\d+$/.test(expiry)) return false;
    const expected = createHmac('sha256', this.secret).update(utf8(`${purpose}|${key}|${expiry}`)).digest();
    const given = Buffer.from(mac, 'base64url');
    return given.length === expected.length && timingSafeEqual(given, expected) && Number(expiry) > nowMs;
  }
}

export class MemoryBlobStore implements BlobStore {
  readonly backend = 'memory' as const;
  readonly objects = new Map<string, Uint8Array>();
  readonly signer = new BlobTokenSigner();

  private readonly publicBaseUrl: string;

  constructor(publicBaseUrl: string = '') {
    this.publicBaseUrl = publicBaseUrl;
  }

  async createUpload(key: string, ttlSeconds: number): Promise<UploadTicket> {
    const expiresAt = Date.now() + ttlSeconds * 1000;
    return { key, uploadUrl: this.publicBaseUrl ? `${this.publicBaseUrl}/v1/blobs/${key}?token=${this.signer.sign(key, 'put', expiresAt)}` : null };
  }

  async put(key: string, data: Uint8Array): Promise<void> {
    this.objects.set(key, new Uint8Array(data));
  }

  async get(key: string): Promise<Uint8Array> {
    const data = this.objects.get(key);
    if (!data) throw new Error(`blob ${key} not found`);
    return new Uint8Array(data);
  }

  async size(key: string): Promise<number | undefined> {
    return this.objects.get(key)?.length;
  }

  async delete(key: string): Promise<void> {
    const data = this.objects.get(key);
    if (data) data.fill(0); // overwrite before dropping the reference
    this.objects.delete(key);
  }

  async downloadUrl(key: string, ttlSeconds: number): Promise<string> {
    const token = this.signer.sign(key, 'get', Date.now() + ttlSeconds * 1000);
    return `${this.publicBaseUrl}/v1/blobs/${key}?token=${token}`;
  }

  async close(): Promise<void> {}
}

export class FilesystemBlobStore implements BlobStore {
  readonly backend = 'filesystem' as const;
  readonly signer = new BlobTokenSigner();

  private readonly rootDir: string;
  private readonly publicBaseUrl: string;

  constructor(rootDir: string, publicBaseUrl: string) {
    this.rootDir = rootDir;
    this.publicBaseUrl = publicBaseUrl;
  }

  private file(key: string): string {
    const resolved = path.resolve(this.rootDir, key);
    if (!resolved.startsWith(path.resolve(this.rootDir) + path.sep)) throw new Error('invalid blob key');
    return resolved;
  }

  async createUpload(key: string, ttlSeconds: number): Promise<UploadTicket> {
    return { key, uploadUrl: `${this.publicBaseUrl}/v1/blobs/${key}?token=${this.signer.sign(key, 'put', Date.now() + ttlSeconds * 1000)}` };
  }

  async put(key: string, data: Uint8Array): Promise<void> {
    await mkdir(path.dirname(this.file(key)), { recursive: true, mode: 0o700 });
    await writeFile(this.file(key), data, { mode: 0o600 });
  }

  async get(key: string): Promise<Uint8Array> {
    try {
      return new Uint8Array(await readFile(this.file(key)));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') throw new Error(`blob ${key} not found`);
      throw error;
    }
  }

  async size(key: string): Promise<number | undefined> {
    try {
      return (await stat(this.file(key))).size;
    } catch {
      return undefined;
    }
  }

  async delete(key: string): Promise<void> {
    await rm(this.file(key), { force: true });
  }

  async downloadUrl(key: string, ttlSeconds: number): Promise<string> {
    return `${this.publicBaseUrl}/v1/blobs/${key}?token=${this.signer.sign(key, 'get', Date.now() + ttlSeconds * 1000)}`;
  }

  async close(): Promise<void> {}
}

export class S3BlobStore implements BlobStore {
  readonly backend = 's3' as const;
  private readonly client: S3Client;
  readonly signer = new BlobTokenSigner();

  private readonly options: S3Options;

  /** `injectedClient` lets tests stub the S3 API; production builds the client from `options`. */
  constructor(options: S3Options, injectedClient?: S3Client) {
    this.options = options;
    this.client = injectedClient ?? new S3Client({
      region: options.region,
      endpoint: options.endpoint,
      forcePathStyle: options.forcePathStyle ?? false,
      ...(options.accessKeyId ? { credentials: { accessKeyId: options.accessKeyId, secretAccessKey: options.secretAccessKey ?? '', sessionToken: options.sessionToken } } : {}),
    });
  }


  async createUpload(key: string, ttlSeconds: number): Promise<UploadTicket> {
    const url = await getSignedUrl(this.client, new PutObjectCommand({ Bucket: this.options.bucket, Key: key }), { expiresIn: ttlSeconds });
    return { key, uploadUrl: url };
  }

  async put(key: string, data: Uint8Array): Promise<void> {
    await this.client.send(new PutObjectCommand({ Bucket: this.options.bucket, Key: key, Body: data }));
  }

  async get(key: string): Promise<Uint8Array> {
    const response = await this.client.send(new GetObjectCommand({ Bucket: this.options.bucket, Key: key }));
    if (!response.Body) throw new Error(`blob ${key} not found`);
    return new Uint8Array(await response.Body.transformToByteArray());
  }

  async size(key: string): Promise<number | undefined> {
    try {
      return (await this.client.send(new HeadObjectCommand({ Bucket: this.options.bucket, Key: key }))).ContentLength;
    } catch {
      return undefined;
    }
  }

  async delete(key: string): Promise<void> {
    // The bucket lifecycle policy mops up anything that outlives the relay; the relay itself deletes on demand.
    await this.client.send(new DeleteObjectCommand({ Bucket: this.options.bucket, Key: key }));
  }

  async downloadUrl(key: string, ttlSeconds: number): Promise<string> {
    return getSignedUrl(this.client, new GetObjectCommand({ Bucket: this.options.bucket, Key: key }), { expiresIn: ttlSeconds });
  }

  async close(): Promise<void> {
    this.client.destroy();
  }
}
