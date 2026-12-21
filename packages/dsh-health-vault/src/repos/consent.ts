/** `consent_grants` and the local-only `blinded_vouchers` wallet (docs/04). */
import type { BlindedVoucherRecord, ConsentGrantInput, ConsentGrantRecord, GrantScenario } from '@lifemesh/dsh-health-core/contracts';
import { newGrantId, newVoucherId } from '@lifemesh/dsh-health-core/util';
import type { VaultDatabase } from '../database.ts';
import { now, parseJson, type Row } from './helpers.ts';

const GRANT_COLUMNS = 'grant_id, profile_id, demand_id, scenario_type, recipient_org_id, status, econsent_json, econsent_signature, payload_sha256, shl_manifest_id, next_sync_at, expires_at, revoked_at, created_at';

function toGrant(row: Row): ConsentGrantRecord {
  return {
    grantId: row.grant_id as string,
    profileId: row.profile_id as string,
    ...(row.demand_id ? { demandId: row.demand_id as string } : {}),
    scenarioType: row.scenario_type as GrantScenario,
    ...(row.recipient_org_id ? { recipientOrgId: row.recipient_org_id as string } : {}),
    status: row.status as ConsentGrantRecord['status'],
    econsent: parseJson<Record<string, unknown>>(row.econsent_json as string)!,
    econsentSignature: row.econsent_signature as string,
    ...(row.payload_sha256 ? { payloadSha256: row.payload_sha256 as string } : {}),
    ...(row.shl_manifest_id ? { shlManifestId: row.shl_manifest_id as string } : {}),
    ...(row.next_sync_at ? { nextSyncAt: row.next_sync_at as string } : {}),
    ...(row.expires_at ? { expiresAt: row.expires_at as string } : {}),
    ...(row.revoked_at ? { revokedAt: row.revoked_at as string } : {}),
    createdAt: row.created_at as string,
  };
}

export function insertConsentGrant(db: VaultDatabase, input: ConsentGrantInput, grantId = newGrantId()): ConsentGrantRecord {
  db.prepare(`INSERT INTO consent_grants (${GRANT_COLUMNS}) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(
    grantId,
    input.profileId,
    input.demandId ?? null,
    input.scenarioType,
    input.recipientOrgId ?? null,
    input.status,
    JSON.stringify(input.econsent),
    input.econsentSignature,
    input.payloadSha256 ?? null,
    input.shlManifestId ?? null,
    input.nextSyncAt ?? null,
    input.expiresAt ?? null,
    null,
    now(),
  );
  return getConsentGrant(db, grantId)!;
}

const GRANT_PATCH: Record<string, string> = {
  status: 'status',
  payloadSha256: 'payload_sha256',
  shlManifestId: 'shl_manifest_id',
  nextSyncAt: 'next_sync_at',
  expiresAt: 'expires_at',
  revokedAt: 'revoked_at',
  econsent: 'econsent_json',
};

export function updateConsentGrant(db: VaultDatabase, grantId: string, patch: Partial<ConsentGrantRecord>): void {
  const sets: string[] = [];
  const values: unknown[] = [];
  for (const [key, column] of Object.entries(GRANT_PATCH)) {
    const value = patch[key as keyof ConsentGrantRecord];
    if (value === undefined) continue;
    sets.push(`${column} = ?`);
    values.push(typeof value === 'object' ? JSON.stringify(value) : value);
  }
  if (patch.status === 'revoked' && patch.revokedAt === undefined) {
    sets.push('revoked_at = ?');
    values.push(now());
  }
  if (!sets.length) return;
  values.push(grantId);
  db.prepare(`UPDATE consent_grants SET ${sets.join(', ')} WHERE grant_id = ?`).run(...values);
}

export function getConsentGrant(db: VaultDatabase, grantId: string): ConsentGrantRecord | undefined {
  const row = db.prepare(`SELECT ${GRANT_COLUMNS} FROM consent_grants WHERE grant_id = ?`).get(grantId) as Row | undefined;
  return row ? toGrant(row) : undefined;
}

export function listConsentGrants(db: VaultDatabase, profileId?: string, status?: ConsentGrantRecord['status'], scenarioType?: GrantScenario): ConsentGrantRecord[] {
  const where: string[] = [];
  const values: unknown[] = [];
  if (profileId) {
    where.push('profile_id = ?');
    values.push(profileId);
  }
  if (status) {
    where.push('status = ?');
    values.push(status);
  }
  if (scenarioType) {
    where.push('scenario_type = ?');
    values.push(scenarioType);
  }
  const rows = db.prepare(`SELECT ${GRANT_COLUMNS} FROM consent_grants ${where.length ? `WHERE ${where.join(' AND ')}` : ''} ORDER BY created_at DESC`).all(...values) as Row[];
  return rows.map(toGrant);
}

// ---- vouchers ----

const VOUCHER_COLUMNS = 'voucher_id, profile_id, grant_id, blinded_token_secret, amount_usd_cents, status, issued_at, redeemed_at';

function toVoucher(row: Row): BlindedVoucherRecord {
  return {
    voucherId: row.voucher_id as string,
    profileId: row.profile_id as string,
    ...(row.grant_id ? { grantId: row.grant_id as string } : {}),
    tokenCiphertext: row.blinded_token_secret as string,
    amountUsdCents: row.amount_usd_cents as number,
    status: row.status as BlindedVoucherRecord['status'],
    issuedAt: row.issued_at as string,
    ...(row.redeemed_at ? { redeemedAt: row.redeemed_at as string } : {}),
  };
}

export function insertVoucher(db: VaultDatabase, input: Omit<BlindedVoucherRecord, 'voucherId' | 'issuedAt'>): BlindedVoucherRecord {
  const voucherId = newVoucherId();
  db.prepare(`INSERT INTO blinded_vouchers (${VOUCHER_COLUMNS}) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`).run(voucherId, input.profileId, input.grantId ?? null, input.tokenCiphertext, input.amountUsdCents, input.status, now(), input.redeemedAt ?? null);
  return toVoucher(db.prepare(`SELECT ${VOUCHER_COLUMNS} FROM blinded_vouchers WHERE voucher_id = ?`).get(voucherId) as Row);
}

export function updateVoucher(db: VaultDatabase, voucherId: string, patch: Partial<BlindedVoucherRecord>): void {
  const sets: string[] = [];
  const values: unknown[] = [];
  if (patch.status !== undefined) {
    sets.push('status = ?');
    values.push(patch.status);
  }
  if (patch.redeemedAt !== undefined) {
    sets.push('redeemed_at = ?');
    values.push(patch.redeemedAt);
  } else if (patch.status !== undefined && patch.status.startsWith('redeemed') && !patch.redeemedAt) {
    sets.push('redeemed_at = ?');
    values.push(now());
  }
  if (patch.tokenCiphertext !== undefined) {
    sets.push('blinded_token_secret = ?');
    values.push(patch.tokenCiphertext);
  }
  if (!sets.length) return;
  values.push(voucherId);
  db.prepare(`UPDATE blinded_vouchers SET ${sets.join(', ')} WHERE voucher_id = ?`).run(...values);
}

export function listVouchers(db: VaultDatabase, profileId?: string): BlindedVoucherRecord[] {
  const rows = (
    profileId ? db.prepare(`SELECT ${VOUCHER_COLUMNS} FROM blinded_vouchers WHERE profile_id = ? ORDER BY issued_at DESC`).all(profileId) : db.prepare(`SELECT ${VOUCHER_COLUMNS} FROM blinded_vouchers ORDER BY issued_at DESC`).all()
  ) as Row[];
  return rows.map(toVoucher);
}

export function voucherBalance(db: VaultDatabase, profileId?: string): { unclaimedCents: number; readyCents: number; redeemedCents: number; donatedCents: number } {
  const rows = (
    profileId
      ? db.prepare(`SELECT status, sum(amount_usd_cents) AS cents FROM blinded_vouchers WHERE profile_id = ? GROUP BY status`).all(profileId)
      : db.prepare(`SELECT status, sum(amount_usd_cents) AS cents FROM blinded_vouchers GROUP BY status`).all()
  ) as Row[];
  const balance = { unclaimedCents: 0, readyCents: 0, redeemedCents: 0, donatedCents: 0 };
  for (const row of rows) {
    const cents = Number(row.cents ?? 0);
    if (row.status === 'unclaimed') balance.unclaimedCents = cents;
    else if (row.status === 'ready') balance.readyCents = cents;
    else if (String(row.status).startsWith('redeemed')) balance.redeemedCents += cents;
    else if (row.status === 'donated') balance.donatedCents = cents;
  }
  return balance;
}
