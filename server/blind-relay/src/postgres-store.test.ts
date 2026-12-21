/**
 * Store contract: the in-process store and the PostgreSQL store must behave
 * identically for every operation the relay performs. The same script runs
 * against both and their observations are compared. The PostgreSQL run uses a
 * throwaway cluster (`initdb`) under a temp directory and is skipped when the
 * server binaries are not installed.
 */
import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { RelayStore } from './store/types.ts';
import { MemoryRelayStore } from './store/memory-store.ts';
import { PostgresRelayStore, SCHEMA_SQL } from './store/postgres-store.ts';

const BIN = process.env.LIFEMESH_PG_BIN ?? '/opt/homebrew/bin';
const hasPostgres = ['initdb', 'pg_ctl'].every((tool) => existsSync(path.join(BIN, tool)));

/** Fixed clock for the fixture records, so both stores are exercised with byte-identical data. */
const iso = (minutesFromBase: number) => new Date(Date.UTC(2026, 5, 1, 12, 0, 0) + minutesFromBase * 60_000).toISOString();
/** Nonce expiry is judged against the real clock by the stores, so these two track `Date.now()`. */
const realIso = (minutesFromNow: number) => new Date(Date.now() + minutesFromNow * 60_000).toISOString();
const org = (id: string, name: string) => ({ org_id: `did:key:z6Mk${id}`, org_name: name, org_type: 'research_institute' as const, kyb_trust_grade: 'A' as const, did_public_key: 'pk', hpke_x25519_pubkey: 'hpke', ethics_attestation: { irb_or_ec_id: 'IRB-1', issuing_board: 'Board', dua_sha256: 'a'.repeat(64), dua_url: 'https://example.org/dua' }, status: 'verified' as const, risk_points: 0, created_at: iso(-100) });
const submission = (id: string, demandId: string, orgId: string, status: 'published' | 'rejected' | 'returned' | 'revoked', leaf: number, createdMinutesAgo: number) => ({ submission_id: id, demand_id: demandId, org_id: orgId, manifest: { demand_id: demandId, publisher: { org_id: orgId }, expires_at: iso(60 * 24) } as never, envelope: { org_signature: 'sig' }, status, review: null, created_at: iso(-createdMinutesAgo), updated_at: iso(0), ...(status === 'published' || status === 'revoked' ? { leaf_index: leaf, signed_manifest: { demand_id: demandId } as never } : {}) });
const drop = (id: string, demandId: string) => ({ drop_id: id, demand_id: demandId, org_id: 'did:key:z6Mkalpha', chunk_count: 2, total_ciphertext_bytes: 100, status: 'initialized' as const, receipt_token_hash: 'h', created_at: iso(0) });
const shl = (id: string) => ({ manifest_id: id, blob_key: `shl/${id}.jwe`, content_type: 'application/fhir+json', management_token_hash: 'm', wrong_passcodes: 0, max_reads: 3, reads: 0, expires_at: iso(60), created_at: iso(0) });

/** Runs every store operation once and returns what the store answered, in order. */
async function exercise(store: RelayStore): Promise<Record<string, unknown>> {
  const seen: Record<string, unknown> = {};
  const A = org('alpha', 'Alpha Institute');
  const B = org('bravo', 'Bravo Hospital');
  await store.orgs.upsert(A);
  await store.orgs.upsert(B);
  seen.orgGet = (await store.orgs.get(A.org_id))?.org_name;
  seen.orgMissing = await store.orgs.get('did:key:z6Mknone');
  await store.orgs.setStatus(A.org_id, 'frozen', iso(72));
  seen.orgFrozen = await store.orgs.get(A.org_id);
  await store.orgs.setStatus(A.org_id, 'verified');
  await store.orgs.addRiskPoints(A.org_id, 7);
  seen.orgAfter = await store.orgs.get(A.org_id);
  seen.orgList = (await store.orgs.list()).map((o) => o.org_id).sort();

  const s1 = submission('sub_1', 'dmd_2026_aaaaaa_01', A.org_id, 'published', 0, 40);
  const s2 = submission('sub_2', 'dmd_2026_bbbbbb_01', B.org_id, 'rejected', 0, 30);
  const s3 = submission('sub_3', 'dmd_2026_cccccc_01', A.org_id, 'published', 5, 20);
  const s4 = submission('sub_4', 'dmd_2026_dddddd_01', A.org_id, 'returned', 0, 10);
  for (const record of [s1, s2, s3, s4]) await store.submissions.insert(record);
  await store.submissions.update({ ...s2, status: 'published', leaf_index: 2, signed_manifest: { demand_id: s2.demand_id } as never });
  seen.submissionGet = (await store.submissions.get('sub_2'))?.status;
  seen.byDemand = (await store.submissions.getByDemandId('dmd_2026_cccccc_01'))?.submission_id;
  seen.list = (await store.submissions.list()).map((s) => s.submission_id).sort();
  seen.byOrgSince = (await store.submissions.listByOrgSince(A.org_id, iso(-25))).map((s) => s.demand_id);
  seen.byOrgSinceAll = (await store.submissions.listByOrgSince(A.org_id, iso(-1000))).map((s) => s.demand_id);
  seen.publishedSince = (await store.submissions.listPublishedSince(1, 10)).map((s) => s.leaf_index);
  seen.publishedSincePage = (await store.submissions.listPublishedSince(0, 2)).map((s) => s.leaf_index);
  await store.submissions.update({ ...s1, status: 'revoked' });
  seen.revoked = (await store.submissions.listRevoked()).map((s) => s.demand_id);

  seen.leafIndexes = [await store.tlog.appendLeaf('a'.repeat(64), 'dmd_2026_aaaaaa_01'), await store.tlog.appendLeaf('b'.repeat(64), 'dmd_2026_bbbbbb_01'), await store.tlog.appendLeaf('c'.repeat(64), 'dmd_2026_cccccc_01')];
  seen.leaves = await store.tlog.leaves();

  const d1 = drop('drp_1', 'dmd_2026_aaaaaa_01');
  const d2 = drop('drp_2', 'dmd_2026_aaaaaa_01');
  await store.drops.insert(d1);
  await store.drops.insert(d2);
  await store.drops.update({ ...d2, status: 'accepted_burned', blinded_voucher_sig: 'sig' });
  seen.dropGet = (await store.drops.get('drp_2'))?.status;
  seen.dropByDemand = (await store.drops.listByDemand('dmd_2026_aaaaaa_01')).map((d) => d.drop_id).sort();
  seen.dropByStatus = (await store.drops.listByStatus('accepted_burned')).map((d) => d.drop_id);

  await store.shl.insert(shl('shl_1'));
  await store.shl.insert(shl('shl_2'));
  await store.shl.update({ ...shl('shl_1'), reads: 2 });
  seen.shlGet = (await store.shl.get('shl_1'))?.reads;
  seen.shlList = (await store.shl.list()).map((s) => s.manifest_id).sort();
  await store.shl.delete('shl_1');
  seen.shlDeleted = await store.shl.get('shl_1');

  await store.escrow.upsert({ commitment_id: 'esc_1', org_id: A.org_id, locked_cents: 100, created_at: iso(0) });
  await store.escrow.update({ commitment_id: 'esc_1', org_id: A.org_id, locked_cents: 60, created_at: iso(0) });
  seen.escrow = await store.escrow.get('esc_1');

  await store.voucherKeys.put('usd-20000', { private_pem: 'PRIVATE', public_pem: 'PUBLIC' });
  seen.voucherKeys = await store.voucherKeys.get('usd-20000');
  seen.spendFirst = await store.voucherSpends.record('spend-key');
  seen.spendAgain = await store.voucherSpends.record('spend-key');

  seen.nonceFirst = await store.nonces.putOnce('did:key:z6Mkalpha:nonce1', realIso(10));
  seen.nonceReplay = await store.nonces.putOnce('did:key:z6Mkalpha:nonce1', realIso(10));
  seen.nonceExpired = await store.nonces.putOnce('did:key:z6Mkalpha:stale', realIso(-1));
  seen.nonceOtherOrg = await store.nonces.putOnce('did:key:z6Mkbravo:nonce1', realIso(10));

  await store.feasibility.put({ demand_id: 'dmd_2026_aaaaaa_01', estimate: { low: 10, high: 20 } as never, stored_at: iso(0) });
  seen.feasibility = (await store.feasibility.get('dmd_2026_aaaaaa_01'))?.estimate;

  await store.witnesses.append({ witness: 'https://w.example', tree_size: 3, root_hash: 'r1', signature: 's1', received_at: iso(0) });
  await store.witnesses.append({ witness: 'https://w.example', tree_size: 3, root_hash: 'r2', signature: 's2', received_at: iso(1) });
  await store.witnesses.append({ witness: 'https://w.example', tree_size: 4, root_hash: 'r3', signature: 's3', received_at: iso(2) });
  seen.witnesses3 = await store.witnesses.list(3);
  seen.witnesses4 = (await store.witnesses.list(4)).map((w) => w.signature);
  seen.witnesses99 = await store.witnesses.list(99);
  // Privacy Pass issuer: keys per epoch, one ticket per device per epoch, per-origin counts.
  await store.privacyPass.putKeys({ epoch: 5, private_jwk: '{"kty":"RSA","d":"a"}', public_jwk: '{"kty":"RSA","n":"b"}', created_at: iso(1) });
  await store.privacyPass.putKeys({ epoch: 7, private_jwk: '{"kty":"RSA","d":"c"}', public_jwk: '{"kty":"RSA","n":"e"}', created_at: iso(2) });
  seen.ppKeys = (await store.privacyPass.keys()).map((record) => [record.epoch, record.created_at]);
  seen.ppFirst = await store.privacyPass.issueOnce(7, 'device-a', '203.0.113.1');
  seen.ppAgain = await store.privacyPass.issueOnce(7, 'device-a', '203.0.113.1');
  seen.ppOther = await store.privacyPass.issueOnce(7, 'device-b', '203.0.113.1');
  seen.ppNextEpoch = await store.privacyPass.issueOnce(8, 'device-a', '203.0.113.1');
  seen.ppCount = await store.privacyPass.countOrigin(7, '203.0.113.1');
  seen.ppCountOtherOrigin = await store.privacyPass.countOrigin(7, '198.51.100.1');
  return seen;
}

describe('relay store contract', () => {
  it('memory store: every operation behaves as the relay expects', async () => {
    const seen = await exercise(new MemoryRelayStore());
    expect(seen.orgGet).toBe('Alpha Institute');
    expect(seen.orgMissing).toBeUndefined();
    expect(seen.orgFrozen).toMatchObject({ status: 'frozen', frozen_until: expect.any(String) });
    expect(seen.orgAfter).toMatchObject({ status: 'verified', risk_points: 7 });
    expect(seen.orgAfter).not.toHaveProperty('frozen_until');
    expect(seen.submissionGet).toBe('published');
    expect(seen.byDemand).toBe('sub_3');
    expect(seen.list).toEqual(['sub_1', 'sub_2', 'sub_3', 'sub_4']);
    expect(seen.byOrgSince).toEqual(['dmd_2026_cccccc_01', 'dmd_2026_dddddd_01']);
    expect(seen.byOrgSinceAll).toEqual(['dmd_2026_aaaaaa_01', 'dmd_2026_cccccc_01', 'dmd_2026_dddddd_01']);
    expect(seen.publishedSince).toEqual([2, 5]);
    expect(seen.publishedSincePage).toEqual([0, 2]);
    expect(seen.revoked).toEqual(['dmd_2026_aaaaaa_01']);
    expect(seen.leafIndexes).toEqual([0, 1, 2]);
    expect((seen.leaves as unknown[]).length).toBe(3);
    expect(seen.dropGet).toBe('accepted_burned');
    expect(seen.dropByDemand).toEqual(['drp_1', 'drp_2']);
    expect(seen.dropByStatus).toEqual(['drp_2']);
    expect(seen.shlGet).toBe(2);
    expect(seen.shlList).toEqual(['shl_1', 'shl_2']);
    expect(seen.shlDeleted).toBeUndefined();
    expect(seen.escrow).toMatchObject({ commitment_id: 'esc_1', locked_cents: 60 });
    expect(seen.voucherKeys).toEqual({ private_pem: 'PRIVATE', public_pem: 'PUBLIC' });
    expect(seen.spendFirst).toBe(true);
    expect(seen.spendAgain).toBe(false);
    expect(seen.nonceFirst).toBe(true);
    expect(seen.nonceReplay).toBe(false);
    expect(seen.nonceExpired).toBe(false);
    expect(seen.nonceOtherOrg).toBe(true); // the same nonce string under another organisation is a different nonce
    expect(seen.feasibility).toEqual({ low: 10, high: 20 });
    // One receipt per witness and tree size: a re-notification replaces the earlier receipt.
    expect(seen.witnesses3).toEqual([expect.objectContaining({ signature: 's2' })]);
    expect(seen.witnesses4).toEqual(['s3']);
    expect(seen.witnesses99).toEqual([]);
    expect(seen.ppKeys).toEqual([[5, iso(1)], [7, iso(2)]]);
    expect([seen.ppFirst, seen.ppAgain, seen.ppOther, seen.ppNextEpoch]).toEqual([true, false, true, true]);
    expect([seen.ppCount, seen.ppCountOtherOrigin]).toEqual([2, 0]);
  });

  describe.skipIf(!hasPostgres)('PostgreSQL store', () => {
    let dir: string;
    let store: PostgresRelayStore;

    beforeAll(async () => {
      dir = await mkdtemp(path.join(tmpdir(), 'lm-pg-'));
      const data = path.join(dir, 'data');
      const port = 54_000 + Math.floor(Math.random() * 900);
      execFileSync(path.join(BIN, 'initdb'), ['-D', data, '-U', 'postgres', '-A', 'trust', '--no-locale', '-E', 'UTF8'], { stdio: 'ignore' });
      execFileSync(path.join(BIN, 'pg_ctl'), ['-D', data, '-l', path.join(dir, 'postgres.log'), '-o', `-p ${port} -k ${dir} -c listen_addresses=`, '-w', 'start'], { stdio: 'ignore' });
      store = new PostgresRelayStore(`postgresql://postgres@/postgres?host=${encodeURIComponent(dir)}&port=${port}`);
      await store.migrate();
    }, 120_000);

    afterAll(async () => {
      await store?.close().catch(() => undefined);
      if (existsSync(path.join(dir, 'data'))) execFileSync(path.join(BIN, 'pg_ctl'), ['-D', path.join(dir, 'data'), '-m', 'immediate', 'stop'], { stdio: 'ignore' });
      if (dir) await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    }, 120_000);

    it('is idempotent to migrate and matches the in-process store operation for operation', async () => {
      await store.migrate(); // IF NOT EXISTS everywhere
      expect(SCHEMA_SQL).toMatch(/CREATE TABLE IF NOT EXISTS tlog_leaves \(\s*leaf_index bigint PRIMARY KEY/);
      const postgres = await exercise(store);
      const memory = await exercise(new MemoryRelayStore());
      expect(postgres).toEqual(memory);
      // Money and replay protection live in dedicated tables, leaves are gap-free under concurrency.
      const client = await store.pool.connect();
      try {
        const leaves = await client.query('SELECT leaf_index, demand_id FROM tlog_leaves ORDER BY leaf_index');
        expect(leaves.rows.map((row) => Number(row['leaf_index']))).toEqual([0, 1, 2]);
        const spent = await client.query('SELECT spend_key FROM voucher_spends');
        expect(spent.rows).toEqual([{ spend_key: 'spend-key' }]);
        const nonces = await client.query('SELECT nonce FROM nonces');
        expect(nonces.rows.map((row) => row['nonce']).sort()).toEqual(['did:key:z6Mkalpha:nonce1', 'did:key:z6Mkbravo:nonce1']); // the stale one was never stored
        const escrow = await client.query('SELECT locked_cents FROM escrow WHERE commitment_id = $1', ['esc_1']);
        expect(escrow.rows).toEqual([{ locked_cents: '60' }]);
        // Concurrent leaf appends stay gap-free because one pinned client serialises them.
        const indexes = await Promise.all(Array.from({ length: 12 }, (_, i) => store.tlog.appendLeaf((i + 10).toString(16).padStart(64, '0'), `dmd_2026_concur_${i}`)));
        expect(indexes.sort((a, b) => a - b)).toEqual(Array.from({ length: 12 }, (_, i) => i + 3));
      } finally {
        client.release();
      }
    }, 120_000);
  });
});
