/**
 * SMART Health Link hosting (docs/04 §5): the relay stores a client-encrypted
 * JWE file, never the key. The link carries the key in its URL fragment; the
 * manifest endpoint hands out the ciphertext location; the management token
 * (hash stored) revokes the link and physically deletes the file.
 */
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { SHL_FLAG_PASSCODE, SHL_MAX_WRONG_PASSCODES, hashShlPasscode, toBase64Url, verifyShlPasscode } from '@lifemesh/dsh-health-core/crypto';
import type { RelayConfig } from '../config.ts';
import type { BlobStore } from '../blob/blob-store.ts';
import type { RelayStore, ShlRecord } from '../store/types.ts';
import { RelayError } from './dropbox.ts';

export interface ShlCreateInput {
  /** The client-encrypted JWE (compact serialisation); the relay never sees plaintext or `shl_key`. */
  jwe: string;
  content_type?: string;
  ttl_hours?: number;
  max_reads?: number;
  /** Six-digit passcode; only its salted hash is stored. */
  passcode?: string;
  label?: string;
}

export interface ShlManifestResponse {
  files: Array<{ contentType: string; location: string }>;
  exp: number;
  flag?: string;
  label?: string;
  passcode_required: boolean;
}

export class ShlService {
  private readonly store: RelayStore;
  private readonly blobs: BlobStore;
  private readonly config: RelayConfig;
  constructor(
    store: RelayStore,
    blobs: BlobStore,
    config: RelayConfig,
  ) {
    this.store = store;
    this.blobs = blobs;
    this.config = config;
  }

  async create(input: ShlCreateInput): Promise<{ manifest_id: string; manifest_url: string; management_token: string; exp: number }> {
    if (!input.jwe?.trim() || input.jwe.length > 4 * 1024 * 1024) throw new RelayError(422, 'jwe 必须是最多 4 MiB 的紧凑 JWE 字符串', 'bad_jwe');
    const ttlHours = input.ttl_hours ?? this.config.shl.defaultTtlHours;
    if (!(ttlHours > 0) || ttlHours > this.config.shl.maxTtlHours) throw new RelayError(422, `ttl_hours 必须在 (0, ${this.config.shl.maxTtlHours}]`, 'bad_ttl');
    const maxReads = input.max_reads ?? this.config.shl.defaultMaxReads;
    if (!Number.isInteger(maxReads) || maxReads < 1 || maxReads > 100) throw new RelayError(422, 'max_reads 必须是 1..100 的整数', 'bad_max_reads');
    if (input.passcode && !/^\d{6}$/.test(input.passcode)) throw new RelayError(422, '口令必须是 6 位数字', 'bad_passcode');
    const now = this.config.now!();
    const manifestId = `shl_${randomUUID().replaceAll('-', '')}`;
    const managementToken = toBase64Url(new Uint8Array(randomBytes(32)));
    const blobKey = `shl/${manifestId}.jwe`;
    const expiresAt = new Date(now.getTime() + ttlHours * 3_600_000);
    await this.blobs.put(blobKey, new TextEncoder().encode(input.jwe));
    const record: ShlRecord = {
      manifest_id: manifestId,
      blob_key: blobKey,
      content_type: input.content_type ?? 'application/fhir+json',
      management_token_hash: hashToken(managementToken),
      ...(input.passcode ? { passcode_hash: await hashShlPasscode(input.passcode) } : {}),
      wrong_passcodes: 0,
      max_reads: maxReads,
      reads: 0,
      expires_at: expiresAt.toISOString(),
      created_at: now.toISOString(),
      ...(input.label ? { label: input.label.slice(0, 80) } : {}),
    };
    await this.store.shl.insert(record);
    const manifestUrl = `${this.config.publicBaseUrl.replace(/\/$/, '')}/v1/shl/${manifestId}/manifest`;
    return { manifest_id: manifestId, manifest_url: manifestUrl, management_token: managementToken, exp: Math.floor(expiresAt.getTime() / 1000) };
  }

  private async live(manifestId: string): Promise<ShlRecord> {
    const record = await this.store.shl.get(manifestId);
    if (!record || record.revoked_at) throw new RelayError(410, '链接已失效', 'shl_gone');
    if (Date.parse(record.expires_at) <= this.config.now!().getTime()) {
      await this.destroy(record);
      throw new RelayError(410, '链接已过期', 'shl_gone');
    }
    if (record.reads >= record.max_reads) {
      await this.destroy(record);
      throw new RelayError(410, '链接已达最大读取次数', 'shl_gone');
    }
    if (record.wrong_passcodes >= SHL_MAX_WRONG_PASSCODES) {
      await this.destroy(record);
      throw new RelayError(410, '口令错误次数过多，链接已销毁', 'shl_gone');
    }
    return record;
  }

  async manifest(manifestId: string): Promise<ShlManifestResponse> {
    const record = await this.live(manifestId);
    return {
      files: [{ contentType: record.content_type, location: `${this.config.publicBaseUrl.replace(/\/$/, '')}/v1/shl/${manifestId}/files/0` }],
      exp: Math.floor(Date.parse(record.expires_at) / 1000),
      ...(record.passcode_hash ? { flag: SHL_FLAG_PASSCODE } : {}),
      ...(record.label ? { label: record.label } : {}),
      passcode_required: !!record.passcode_hash,
    };
  }

  /** Serves the ciphertext after the expiry / read-count / passcode gates. */
  async file(manifestId: string, passcode?: string): Promise<{ data: Uint8Array; contentType: string; readsLeft: number }> {
    const record = await this.live(manifestId);
    if (record.passcode_hash) {
      if (!passcode || !(await verifyShlPasscode(passcode, record.passcode_hash))) {
        await this.store.shl.update({ ...record, wrong_passcodes: record.wrong_passcodes + 1 });
        if (record.wrong_passcodes + 1 >= SHL_MAX_WRONG_PASSCODES) await this.destroy(record);
        throw new RelayError(401, '口令错误', 'bad_passcode');
      }
    }
    const data = await this.blobs.get(record.blob_key);
    await this.store.shl.update({ ...record, reads: record.reads + 1 });
    return { data, contentType: record.content_type, readsLeft: record.max_reads - record.reads - 1 };
  }

  /** Kill Switch: verify the management token, then physically erase the hosted ciphertext. */
  async revoke(manifestId: string, managementToken?: string): Promise<{ deleted: true }> {
    const record = await this.store.shl.get(manifestId);
    if (!record || record.revoked_at) return { deleted: true };
    if (!managementToken || hashToken(managementToken) !== record.management_token_hash) throw new RelayError(403, 'management_token 无效', 'bad_management_token');
    await this.destroy(record);
    return { deleted: true };
  }

  async sweep(): Promise<number> {
    const now = this.config.now!().getTime();
    let removed = 0;
    for (const record of await this.store.shl.list()) {
      if (record.revoked_at) continue;
      if (Date.parse(record.expires_at) <= now || record.reads >= record.max_reads) {
        await this.destroy(record);
        removed += 1;
      }
    }
    return removed;
  }

  private async destroy(record: ShlRecord): Promise<void> {
    await this.blobs.delete(record.blob_key);
    await this.store.shl.delete(record.manifest_id);
  }
}

function hashToken(token: string): string {
  return createHash('sha256').update(token).digest('hex');
}
