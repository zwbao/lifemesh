/**
 * E2EE drop boxes (docs/04 §4.2, docs/05 §4.3): the client seals its payload to
 * the organisation's HPKE key, uploads ciphertext chunks, then commits the
 * envelope. The relay checks shapes, sizes and the AAD binding, serves the
 * envelope to the organisation, and burns every chunk on ack (or 48 h TTL);
 * an accepted drop releases a blind-signed voucher from escrow.
 */
import { createHash, randomUUID } from 'node:crypto';
import { ENVELOPE_VERSION, HPKE_SUITE_NAME, fromBase64Url, type HpkeEnvelope } from '@lifemesh/dsh-health-core/crypto';
import { isVoucherDenomination } from '@lifemesh/dsh-health-core/crypto/blind-voucher';
import type { BlindedVoucherRequest } from '@lifemesh/dsh-health-core/crypto/blind-voucher';
import type { RelayConfig } from '../config.ts';
import type { BlobStore } from '../blob/blob-store.ts';
import type { RelayStore, DropRecord } from '../store/types.ts';
import { newReceiptToken, reserveEscrow, type VoucherIssuer } from './escrow.ts';

export class RelayError extends Error {
  readonly status: number;
  readonly code: string;
  constructor(
    status: number,
    message: string,
    code = 'relay_error',
  ) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

const sha256Hex = (value: string) => createHash('sha256').update(value).digest('hex');

export const DROP_ID_PATTERN = /^drp_[0-9a-f]{32}$/;

/** A drop id the client may generate itself (random, so the sealed AAD can bind it before the relay knows the drop). */
export function clientDropId(): string {
  return `drp_${randomUUID().replaceAll('-', '')}`;
}

export function chunkKey(dropId: string, index: number): string {
  return `drops/${dropId}/${index}.chunk`;
}

/** Where the organisation's encrypted return-of-results report for a drop lives. */
export function returnChunkKey(dropId: string, index: number): string {
  return `returns/${dropId}/${index}.chunk`;
}

/** Structural check of an envelope: every field the relay relies on must be well-formed; nothing is decrypted. */
export function validateEnvelope(envelope: HpkeEnvelope, expected: { demandId: string; dropId: string; chunkCount: number; totalCiphertextBytes: number }): void {
  if (envelope.envelope_version !== ENVELOPE_VERSION) throw new RelayError(422, `envelope_version 必须为 ${ENVELOPE_VERSION}`, 'bad_envelope');
  if (envelope.hpke_suite !== HPKE_SUITE_NAME) throw new RelayError(422, `hpke_suite 必须为 ${HPKE_SUITE_NAME}`, 'bad_envelope');
  if (envelope.demand_id !== expected.demandId || envelope.drop_id !== expected.dropId) throw new RelayError(422, '信封的 demand_id / drop_id 与本次投递不一致', 'bad_envelope');
  if (envelope.aad !== `lifemesh:drop:v1:${expected.demandId}:${expected.dropId}`) throw new RelayError(422, '信封 aad 必须为 lifemesh:drop:v1:{demand_id}:{drop_id}', 'bad_envelope');
  if (envelope.chunk_count !== expected.chunkCount) throw new RelayError(422, `信封 chunk_count (${envelope.chunk_count}) 与初始化声明 (${expected.chunkCount}) 不一致`, 'bad_envelope');
  if (envelope.total_ciphertext_bytes !== expected.totalCiphertextBytes) throw new RelayError(422, '信封 total_ciphertext_bytes 与初始化声明不一致', 'bad_envelope');
  if (envelope.chunk_sha256.length !== envelope.chunk_count) throw new RelayError(422, 'chunk_sha256 数量与 chunk_count 不一致', 'bad_envelope');
  for (const [name, value] of [['hpke_encapsulated_key', envelope.hpke_encapsulated_key], ['hpke_sealed_header', envelope.hpke_sealed_header], ['return_channel_pubkey', envelope.return_channel_pubkey]] as const) {
    try {
      if (fromBase64Url(value).length === 0) throw new Error('empty');
    } catch {
      throw new RelayError(422, `${name} 必须是 base64url`, 'bad_envelope');
    }
  }
  if (Number.isNaN(Date.parse(envelope.ttl_expires_at))) throw new RelayError(422, 'ttl_expires_at 必须是 ISO 日期', 'bad_envelope');
}

export class DropboxService {
  private readonly store: RelayStore;
  private readonly blobs: BlobStore;
  private readonly config: RelayConfig;
  private readonly issuer: VoucherIssuer;
  constructor(
    store: RelayStore,
    blobs: BlobStore,
    config: RelayConfig,
    issuer: VoucherIssuer,
  ) {
    this.store = store;
    this.blobs = blobs;
    this.config = config;
    this.issuer = issuer;
  }

  private receiptMatches(drop: DropRecord, token: string | undefined): boolean {
    return !!token && sha256Hex(token) === drop.receipt_token_hash;
  }

  /**
   * The envelope's AAD binds the drop id, and the exact ciphertext size is only known after sealing — so the
   * client generates `drop_id`, seals, then initialises with the true sizes. Without one the relay mints an id
   * (useful for size-known-in-advance payloads).
   */
  async init(input: { demand_id: string; chunk_count: number; total_ciphertext_bytes: number; blinded_voucher_req?: BlindedVoucherRequest; drop_id?: string }): Promise<{ drop_id: string; upload_urls: string[]; drop_receipt_token: string; chunk_keys: string[] }> {
    const submission = await this.store.submissions.getByDemandId(input.demand_id);
    if (!submission || submission.status !== 'published') throw new RelayError(404, '需求不存在或未发布', 'unknown_demand');
    if (!Number.isInteger(input.chunk_count) || input.chunk_count < 1 || input.chunk_count > this.config.maxDropChunks) throw new RelayError(422, `chunk_count 必须在 1..${this.config.maxDropChunks}`, 'bad_chunk_count');
    if (!Number.isInteger(input.total_ciphertext_bytes) || input.total_ciphertext_bytes < 1 || input.total_ciphertext_bytes > this.config.maxDropBytes) throw new RelayError(422, `total_ciphertext_bytes 必须在 1..${this.config.maxDropBytes}`, 'bad_total_bytes');
    if (input.blinded_voucher_req) {
      const incentive = submission.manifest.value_proposition.economic_incentive;
      const amount = incentive.per_participant_usd_cents ?? 0;
      if (!incentive.enabled || input.blinded_voucher_req.amount_usd_cents !== amount || input.blinded_voucher_req.denomination_id !== `usd-${amount}`) throw new RelayError(422, 'blinded_voucher_req 面额与需求激励不一致', 'bad_voucher_request');
      if (!isVoucherDenomination(amount)) throw new RelayError(422, '需求激励面额不在托管支持的面额列表内', 'bad_voucher_request');
      let blindedBytes = 0;
      try {
        blindedBytes = fromBase64Url(input.blinded_voucher_req.blinded_msg ?? '').length;
      } catch {
        blindedBytes = 0;
      }
      if (blindedBytes === 0 || blindedBytes > 256) throw new RelayError(422, 'blinded_msg 必须是最多 256 字节的 base64url', 'bad_voucher_request');
    }
    if (submission.manifest.expires_at <= this.config.now!().toISOString()) throw new RelayError(404, '需求已过期', 'unknown_demand');
    if (input.drop_id !== undefined && !DROP_ID_PATTERN.test(input.drop_id)) throw new RelayError(422, 'drop_id 必须形如 drp_<32 位十六进制>', 'bad_drop_id');
    const dropId = input.drop_id ?? clientDropId();
    if (await this.store.drops.get(dropId)) throw new RelayError(409, 'drop_id 已被使用', 'duplicate_drop');
    const now = this.config.now!().toISOString();
    const receiptToken = newReceiptToken();
    const chunkKeys = Array.from({ length: input.chunk_count }, (_, index) => chunkKey(dropId, index));
    const tickets: Array<{ key: string; uploadUrl: string | null }> = [];
    for (const key of chunkKeys) tickets.push(await this.blobs.createUpload(key, 6 * 3_600));
    await this.store.drops.insert({ drop_id: dropId, demand_id: input.demand_id, org_id: submission.org_id, chunk_count: input.chunk_count, total_ciphertext_bytes: input.total_ciphertext_bytes, status: 'initialized', receipt_token_hash: sha256Hex(receiptToken), ...(input.blinded_voucher_req ? { blinded_voucher_req: input.blinded_voucher_req } : {}), created_at: now });
    return { drop_id: dropId, upload_urls: tickets.map((t) => t.uploadUrl ?? this.config.publicBaseUrl.replace(/\/$/, '') + '/v1/blobs/' + t.key), drop_receipt_token: receiptToken, chunk_keys: chunkKeys };
  }

  async commit(dropId: string, receiptToken: string | undefined, envelope: HpkeEnvelope): Promise<{ status: DropRecord['status']; expires_at: string }> {
    const drop = await this.store.drops.get(dropId);
    if (!drop) throw new RelayError(404, '投递不存在', 'unknown_drop');
    if (!this.receiptMatches(drop, receiptToken)) throw new RelayError(403, 'drop_receipt_token 无效', 'bad_receipt_token');
    if (drop.status !== 'initialized') throw new RelayError(409, `投递当前状态为 ${drop.status}，不能再提交`, 'wrong_drop_status');
    validateEnvelope(envelope, { demandId: drop.demand_id, dropId, chunkCount: drop.chunk_count, totalCiphertextBytes: drop.total_ciphertext_bytes });
    let total = 0;
    for (let index = 0; index < drop.chunk_count; index += 1) {
      const size = await this.blobs.size(chunkKey(dropId, index));
      if (size === undefined) throw new RelayError(409, `密文分片 ${index} 尚未上传`, 'missing_chunk');
      total += size;
    }
    if (total !== drop.total_ciphertext_bytes) throw new RelayError(409, `已上传密文共 ${total} 字节，与声明的 ${drop.total_ciphertext_bytes} 不一致`, 'chunk_size_mismatch');
    const now = this.config.now!();
    const expiresAt = new Date(now.getTime() + this.config.dropTtlHours * 3_600_000).toISOString();
    await this.store.drops.update({ ...drop, status: 'committed', envelope, expires_at: expiresAt });
    return { status: 'committed', expires_at: expiresAt };
  }

  async status(dropId: string, receiptToken: string | undefined): Promise<{ status: DropRecord['status']; blinded_voucher_sig?: string; return_of_results_hpke_envelope?: HpkeEnvelope; return_of_results_download_urls?: string[]; ack_reason?: string }> {
    const drop = await this.store.drops.get(dropId);
    if (!drop) throw new RelayError(404, '投递不存在', 'unknown_drop');
    if (!this.receiptMatches(drop, receiptToken)) throw new RelayError(403, 'drop_receipt_token 无效', 'bad_receipt_token');
    const report = drop.return_of_results;
    return {
      status: drop.status,
      ...(drop.blinded_voucher_sig ? { blinded_voucher_sig: drop.blinded_voucher_sig } : {}),
      ...(report ? { return_of_results_hpke_envelope: report, return_of_results_download_urls: await Promise.all(Array.from({ length: report.chunk_count }, (_, index) => this.blobs.downloadUrl(returnChunkKey(dropId, index), 900))) } : {}),
      ...(drop.ack_reason ? { ack_reason: drop.ack_reason } : {}),
    };
  }

  /**
   * Kill Switch (docs/04 §1.4): the depositor's anonymous termination receipt. Knowledge of the receipt
   * token proves it is the depositor, so no identity is involved; whatever the organisation has not
   * collected yet is burned at once and the drop is closed to acknowledgement.
   */
  async terminate(dropId: string, receiptToken: string | undefined): Promise<{ status: DropRecord['status']; terminated: boolean }> {
    const drop = await this.store.drops.get(dropId);
    if (!drop) throw new RelayError(404, '投递不存在', 'unknown_drop');
    if (!this.receiptMatches(drop, receiptToken)) throw new RelayError(403, 'drop_receipt_token 无效', 'bad_receipt_token');
    if (drop.status !== 'initialized' && drop.status !== 'committed') return { status: drop.status, terminated: false };
    await this.burn(drop);
    await this.store.drops.update({ ...drop, status: 'revoked_by_sender' });
    return { status: 'revoked_by_sender', terminated: true };
  }

  /** Return of results, step 1 (docs/04 §6.3): upload tickets for the report the organisation sealed to the client's `return_channel_pubkey`. */
  async initReturn(dropId: string, orgId: string, chunkCount: number): Promise<string[]> {
    const drop = await this.liveForReturn(dropId, orgId);
    if (!drop.envelope) throw new RelayError(409, '投递尚未提交信封', 'wrong_drop_status');
    if (!Number.isInteger(chunkCount) || chunkCount < 1 || chunkCount > this.config.maxDropChunks) throw new RelayError(422, `chunk_count 必须在 1..${this.config.maxDropChunks}`, 'bad_chunk_count');
    const tickets: Array<{ key: string; uploadUrl: string | null }> = [];
    for (let index = 0; index < chunkCount; index += 1) tickets.push(await this.blobs.createUpload(returnChunkKey(dropId, index), 6 * 3_600));
    return tickets.map((t) => t.uploadUrl ?? this.config.publicBaseUrl.replace(/\/$/, '') + '/v1/blobs/' + t.key);
  }

  /** Return of results, step 2: the report envelope, accepted once every chunk is in place and sized as declared. */
  async attachReturn(dropId: string, orgId: string, envelope: HpkeEnvelope): Promise<{ attached: true }> {
    const drop = await this.liveForReturn(dropId, orgId);
    if (!drop.envelope) throw new RelayError(409, '投递尚未提交信封', 'wrong_drop_status');
    if (envelope.envelope_version !== ENVELOPE_VERSION || envelope.hpke_suite !== HPKE_SUITE_NAME) throw new RelayError(422, `信封必须为 ${ENVELOPE_VERSION} / ${HPKE_SUITE_NAME}`, 'bad_envelope');
    if (envelope.demand_id !== drop.demand_id || envelope.drop_id !== dropId || envelope.aad !== `lifemesh:drop:v1:${drop.demand_id}:${dropId}`) throw new RelayError(422, '回传信封必须沿用原投递的 demand_id / drop_id / aad', 'bad_envelope');
    if (envelope.return_channel_pubkey !== drop.envelope.return_channel_pubkey) throw new RelayError(422, '回传信封必须密封到客户端的 return_channel_pubkey', 'bad_envelope');
    if (!Number.isInteger(envelope.chunk_count) || envelope.chunk_count < 1 || envelope.chunk_count > this.config.maxDropChunks || envelope.chunk_sha256.length !== envelope.chunk_count) throw new RelayError(422, '回传信封 chunk_count / chunk_sha256 无效', 'bad_envelope');
    let total = 0;
    for (let index = 0; index < envelope.chunk_count; index += 1) {
      const size = await this.blobs.size(returnChunkKey(dropId, index));
      if (size === undefined) throw new RelayError(409, `回传密文分片 ${index} 尚未上传`, 'missing_chunk');
      total += size;
    }
    if (total !== envelope.total_ciphertext_bytes) throw new RelayError(409, `已上传回传密文共 ${total} 字节，与声明的 ${envelope.total_ciphertext_bytes} 不一致`, 'chunk_size_mismatch');
    await this.store.drops.update({ ...drop, return_of_results: envelope, return_of_results_at: this.config.now!().toISOString() });
    return { attached: true };
  }

  /** The client confirms it pulled and decrypted the report; the relay erases the ciphertext at once. */
  async burnReturn(dropId: string, receiptToken: string | undefined): Promise<{ deleted: true }> {
    const drop = await this.store.drops.get(dropId);
    if (!drop) throw new RelayError(404, '投递不存在', 'unknown_drop');
    if (!this.receiptMatches(drop, receiptToken)) throw new RelayError(403, 'drop_receipt_token 无效', 'bad_receipt_token');
    await this.eraseReturn(drop);
    return { deleted: true };
  }

  private async liveForReturn(dropId: string, orgId: string): Promise<DropRecord> {
    const drop = await this.store.drops.get(dropId);
    if (!drop || drop.org_id !== orgId) throw new RelayError(404, '投递不存在', 'unknown_drop');
    if (drop.status !== 'committed' && drop.status !== 'accepted_burned') throw new RelayError(409, `投递当前状态为 ${drop.status}，不能回传`, 'wrong_drop_status');
    return drop;
  }

  private async eraseReturn(drop: DropRecord): Promise<void> {
    const count = drop.return_of_results?.chunk_count ?? 0;
    for (let index = 0; index < count; index += 1) await this.blobs.delete(returnChunkKey(drop.drop_id, index));
    const { return_of_results: _report, return_of_results_at: _at, ...rest } = drop;
    void _report;
    void _at;
    await this.store.drops.update(rest as DropRecord);
  }

  /** Envelopes waiting for the organisation (ciphertext locations only; the relay has no key). */
  /** What the organisation may see of its drop box: the envelope and the bookkeeping fields, never the receipt-token hash or the blinded voucher request. */
  async listForOrg(demandId: string, orgId: string): Promise<Array<Pick<DropRecord, 'drop_id' | 'demand_id' | 'status' | 'envelope' | 'chunk_count' | 'total_ciphertext_bytes' | 'created_at' | 'expires_at'>>> {
    const drops = await this.store.drops.listByDemand(demandId);
    return drops
      .filter((d) => d.org_id === orgId && d.status === 'committed' && d.envelope)
      .map((d) => ({ drop_id: d.drop_id, demand_id: d.demand_id, status: d.status, envelope: d.envelope!, chunk_count: d.chunk_count, total_ciphertext_bytes: d.total_ciphertext_bytes, created_at: d.created_at, ...(d.expires_at ? { expires_at: d.expires_at } : {}) }));
  }

  async chunkDownloadUrl(dropId: string, orgId: string, index: number): Promise<string> {
    const drop = await this.store.drops.get(dropId);
    if (!drop || drop.org_id !== orgId || drop.status !== 'committed') throw new RelayError(404, '投递不存在或不可下载', 'unknown_drop');
    if (!Number.isInteger(index) || index < 0 || index >= drop.chunk_count) throw new RelayError(422, '分片序号越界', 'bad_chunk_index');
    return this.blobs.downloadUrl(chunkKey(dropId, index), 900);
  }

  /** Organisation's delivery acknowledgement: burn the ciphertext, release the voucher on ACCEPTED. */
  async ack(dropId: string, orgId: string, ack: { status: 'ACCEPTED' | 'REJECTED'; reason?: string }, auto = false): Promise<{ status: DropRecord['status']; voucher_issued: boolean }> {
    const drop = await this.store.drops.get(dropId);
    if (!drop || drop.org_id !== orgId) throw new RelayError(404, '投递不存在', 'unknown_drop');
    if (drop.status !== 'committed') throw new RelayError(409, `投递当前状态为 ${drop.status}`, 'wrong_drop_status');
    if (ack.status === 'REJECTED' && !ack.reason?.trim()) throw new RelayError(422, '退回必须填写理由', 'reason_required');
    const now = this.config.now!().toISOString();
    const accepted = ack.status === 'ACCEPTED';
    let voucherIssued = false;
    const next: DropRecord = { ...drop, status: accepted ? 'accepted_burned' : 'rejected_burned', acked_at: now, ...(ack.reason ? { ack_reason: ack.reason } : {}) };
    if (accepted && drop.blinded_voucher_req) {
      const incentive = (await this.store.submissions.getByDemandId(drop.demand_id))?.manifest.value_proposition.economic_incentive;
      if (incentive?.enabled && incentive.escrow_commitment_id && (await reserveEscrow(this.store, incentive.escrow_commitment_id, orgId, incentive.per_participant_usd_cents ?? 0))) {
        next.blinded_voucher_sig = await this.issuer.sign(incentive.per_participant_usd_cents ?? 0, drop.blinded_voucher_req);
        voucherIssued = true;
      }
    }
    await this.burn(drop);
    await this.store.drops.update(next);
    return { status: next.status, voucher_issued: voucherIssued };
  }

  /** 48 h after commit the ciphertext is gone; 72 h without an ack counts as acceptance (docs/04 §6.2). */
  async sweep(): Promise<{ expired: number; autoAccepted: number; expiredReturns: number }> {
    const now = this.config.now!().getTime();
    const committed = await this.store.drops.listByStatus('committed');
    let expired = 0;
    let autoAccepted = 0;
    let expiredReturns = 0;
    for (const drop of committed) {
      const ageHours = (now - Date.parse(drop.created_at)) / 3_600_000;
      if (ageHours >= this.config.autoAcceptHours) {
        await this.ack(drop.drop_id, drop.org_id, { status: 'ACCEPTED', reason: '72 小时无合规异议，托管自动默认验收' }, true);
        autoAccepted += 1;
      } else if (drop.expires_at && Date.parse(drop.expires_at) <= now) {
        await this.burn(drop);
        await this.store.drops.update({ ...drop, status: 'expired_burned' });
        expired += 1;
      }
    }
    const stale = await this.store.drops.listByStatus('initialized');
    for (const drop of stale) if (now - Date.parse(drop.created_at) > 6 * 3_600_000) await this.store.drops.update({ ...drop, status: 'expired_burned' });
    // A report nobody pulled for 48 h is burned like every other ciphertext.
    for (const status of ['committed', 'accepted_burned'] as const) {
      for (const drop of await this.store.drops.listByStatus(status)) {
        if (drop.return_of_results_at && now - Date.parse(drop.return_of_results_at) >= this.config.dropTtlHours * 3_600_000) {
          await this.eraseReturn(drop);
          expiredReturns += 1;
        }
      }
    }
    return { expired, autoAccepted, expiredReturns };
  }

  private async burn(drop: DropRecord): Promise<void> {
    for (let index = 0; index < drop.chunk_count; index += 1) await this.blobs.delete(chunkKey(drop.drop_id, index));
  }
}
