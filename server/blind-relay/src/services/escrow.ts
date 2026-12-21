/**
 * Escrow and blinded vouchers (docs/03 R4, docs/04 §6).
 *
 * Funds are locked before a demand can be broadcast; a voucher is blind-signed
 * only when a drop was accepted (or auto-accepted) against that demand. The
 * settlement exit verifies and spends vouchers with no knowledge of which
 * demand they came from — the spend table holds a hash of the voucher secret
 * and nothing else.
 */
import { createPrivateKey, createPublicKey, generateKeyPairSync, randomBytes, randomUUID, type KeyObject } from 'node:crypto';
import { toBase64Url } from '@lifemesh/dsh-health-core/crypto';
import { blindSignVoucher, generateVoucherKeyPair, isVoucherDenomination, verifyVoucherToken, voucherPublicInfo, voucherSpendKey, type BlindedVoucherRequest, type BlindedVoucherToken, type VoucherKeyPair, type VoucherPublicInfo } from '@lifemesh/dsh-health-core/crypto/blind-voucher';
import type { RelayStore } from '../store/types.ts';
import { RelayError } from './dropbox.ts';

function toPem(pair: VoucherKeyPair): { private_pem: string; public_pem: string } {
  return {
    private_pem: pair.privateKey!.export({ type: 'pkcs8', format: 'pem' }).toString(),
    public_pem: pair.publicKey.export({ type: 'spki', format: 'pem' }).toString(),
  };
}

function fromPem(denominationId: string, amountUsdCents: number, pems: { private_pem: string; public_pem: string }): VoucherKeyPair {
  const privateKey: KeyObject = createPrivateKey(pems.private_pem);
  return { denominationId, amountUsdCents, publicKey: createPublicKey(pems.public_pem), privateKey };
}

export class VoucherIssuer {
  private readonly cache = new Map<string, VoucherKeyPair>();

  private readonly store: RelayStore;

  constructor(store: RelayStore) {
    this.store = store;
  }

  /** Per-denomination RSA key, created once and persisted so vouchers outlive a restart. Only listed face values get a key. */
  async keyFor(amountUsdCents: number): Promise<VoucherKeyPair> {
    if (!isVoucherDenomination(amountUsdCents)) throw new RelayError(422, `面额 ${amountUsdCents} 美分不在托管支持的列表内`, 'bad_denomination');
    const id = `usd-${amountUsdCents}`;
    const cached = this.cache.get(id);
    if (cached) return cached;
    const stored = await this.store.voucherKeys.get(id);
    const pair = stored ? fromPem(id, amountUsdCents, stored) : generateVoucherKeyPair(id, amountUsdCents);
    if (!stored) await this.store.voucherKeys.put(id, toPem(pair));
    this.cache.set(id, pair);
    return pair;
  }

  /** What clients blind against; the private half never leaves the escrow. */
  async publicInfo(amountUsdCents: number): Promise<VoucherPublicInfo> {
    return voucherPublicInfo(await this.keyFor(amountUsdCents));
  }

  async sign(amountUsdCents: number, request: BlindedVoucherRequest): Promise<string> {
    if (request.amount_usd_cents !== amountUsdCents || request.denomination_id !== `usd-${amountUsdCents}`) throw new Error('voucher denomination does not match the demand incentive');
    return blindSignVoucher(await this.keyFor(amountUsdCents), request);
  }

  async redeem(token: BlindedVoucherToken): Promise<{ ok: true; amount_usd_cents: number; payout_reference: string } | { ok: false; reason: string }> {
    if (!Number.isInteger(token.amount_usd_cents) || !isVoucherDenomination(token.amount_usd_cents) || token.denomination_id !== `usd-${token.amount_usd_cents}`) return { ok: false, reason: 'invalid denomination' };
    const verified = verifyVoucherToken(await this.keyFor(token.amount_usd_cents), token);
    if (!verified.ok) return { ok: false, reason: verified.reason };
    const spent = await this.store.voucherSpends.record(voucherSpendKey(token));
    if (!spent) return { ok: false, reason: 'voucher already spent' };
    return { ok: true, amount_usd_cents: token.amount_usd_cents, payout_reference: `pay_${randomUUID()}` };
  }
}

/** Locks funds for an organisation under a commitment id (idempotent on the commitment). */
export async function depositEscrow(store: RelayStore, input: { commitment_id: string; org_id: string; amount_usd_cents: number }): Promise<void> {
  if (!/^[A-Za-z0-9_-]{6,80}$/.test(input.commitment_id)) throw new Error('commitment_id must be 6–80 characters [A-Za-z0-9_-]');
  if (!Number.isInteger(input.amount_usd_cents) || input.amount_usd_cents <= 0) throw new Error('amount_usd_cents must be a positive integer');
  const existing = await store.escrow.get(input.commitment_id);
  if (existing) {
    if (existing.org_id !== input.org_id) throw new Error('commitment belongs to another organisation');
    await store.escrow.update({ ...existing, locked_cents: existing.locked_cents + input.amount_usd_cents });
    return;
  }
  await store.escrow.upsert({ commitment_id: input.commitment_id, org_id: input.org_id, locked_cents: input.amount_usd_cents, created_at: new Date().toISOString() });
}

/** Pays a voucher out of the locked funds; false when the commitment cannot cover it. */
export async function reserveEscrow(store: RelayStore, commitmentId: string, orgId: string, amountCents: number): Promise<boolean> {
  const escrow = await store.escrow.get(commitmentId);
  if (!escrow || escrow.org_id !== orgId || escrow.locked_cents < amountCents) return false;
  await store.escrow.update({ ...escrow, locked_cents: escrow.locked_cents - amountCents });
  return true;
}

export const newReceiptToken = (): string => toBase64Url(new Uint8Array(randomBytes(32)));
