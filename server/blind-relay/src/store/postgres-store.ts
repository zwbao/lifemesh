/**
 * PostgreSQL store (docs/05 §1). Records live in one JSONB table keyed by
 * `(namespace, key)`; money, leaves, spent vouchers and nonces get their own
 * exact tables. The leaves table's identity column is the log's append counter.
 */
import { Pool, type PoolClient, type QueryResult } from 'pg';
import type { RelayStore } from './types.ts';
import type {
  DropRecord,
  EscrowRecord,
  FeasibilityRecord,
  OrgRecord,
  PrivacyPassKeyRecord,
  ShlRecord,
  SubmissionRecord,
  WitnessReceipt,
} from './types.ts';

export const SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS relay_records (
  namespace text NOT NULL,
  key text NOT NULL,
  value jsonb NOT NULL,
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (namespace, key)
);
CREATE INDEX IF NOT EXISTS relay_records_org_idx ON relay_records (namespace, (value->>'org_id'));
CREATE INDEX IF NOT EXISTS relay_records_status_idx ON relay_records (namespace, (value->>'status'));
CREATE TABLE IF NOT EXISTS tlog_leaves (
  leaf_index bigint PRIMARY KEY,
  leaf_hash text NOT NULL,
  demand_id text NOT NULL,
  appended_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE IF NOT EXISTS voucher_spends (
  spend_key text PRIMARY KEY,
  spent_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE IF NOT EXISTS nonces (
  nonce text PRIMARY KEY,
  expires_at timestamptz NOT NULL
);
CREATE TABLE IF NOT EXISTS privacy_pass_issues (
  epoch bigint NOT NULL,
  device_key text NOT NULL,
  origin text NOT NULL,
  issued_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (epoch, device_key)
);
CREATE INDEX IF NOT EXISTS privacy_pass_issues_origin_idx ON privacy_pass_issues (epoch, origin);
CREATE TABLE IF NOT EXISTS escrow (
  commitment_id text PRIMARY KEY,
  org_id text NOT NULL,
  locked_cents bigint NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);
`;

type Row = Record<string, unknown>;

export class PostgresRelayStore implements RelayStore {
  readonly pool: Pool;
  private readonly client: Promise<PoolClient>;
  /** Serialises statements on the pinned client (`pg` no longer queues concurrent queries on one client). */
  private queue: Promise<unknown> = Promise.resolve();

  constructor(databaseUrl: string) {
    this.pool = new Pool({ connectionString: databaseUrl, max: 8 });
    this.client = this.pool.connect();
  }

  /** Applies the schema; call once before serving. */
  async migrate(): Promise<void> {
    await this.query(SCHEMA_SQL);
  }

  /** One statement at a time on the pinned client: this is what keeps `MAX + 1` leaf indexes gap-free. */
  private async query(text: string, params?: unknown[]): Promise<QueryResult> {
    const run = this.queue.then(async () => (await this.client).query(text, params));
    this.queue = run.catch(() => undefined);
    return run;
  }

  private async getRecord<T>(namespace: string, key: string): Promise<T | undefined> {
    const result = await this.query('SELECT value FROM relay_records WHERE namespace = $1 AND key = $2', [namespace, key]);
    return (result.rows[0]?.['value'] as T | undefined) ?? undefined;
  }

  private async putRecord(namespace: string, key: string, value: unknown): Promise<void> {
    await this.query(
      'INSERT INTO relay_records (namespace, key, value, updated_at) VALUES ($1, $2, $3::jsonb, now()) ON CONFLICT (namespace, key) DO UPDATE SET value = EXCLUDED.value, updated_at = now()',
      [namespace, key, JSON.stringify(value)],
    );
  }

  private async listRecords<T>(namespace: string, where: string, params: unknown[]): Promise<T[]> {
    const result = await this.query(`SELECT value FROM relay_records WHERE namespace = $1 ${where}`, [namespace, ...params]);
    return result.rows.map((row) => row['value'] as T);
  }

  readonly orgs = {
    upsert: async (org: OrgRecord) => void (await this.putRecord('orgs', org.org_id, org)),
    get: async (orgId: string) => this.getRecord<OrgRecord>('orgs', orgId),
    list: async () => this.listRecords<OrgRecord>('orgs', 'ORDER BY key', []),
    setStatus: async (orgId: string, status: OrgRecord['status'], frozenUntil?: string) => {
      const org = await this.getRecord<OrgRecord>('orgs', orgId);
      if (!org) throw new Error(`org ${orgId} not found`);
      org.status = status;
      if (frozenUntil !== undefined) org.frozen_until = frozenUntil;
      else delete org.frozen_until;
      await this.putRecord('orgs', orgId, org);
    },
    addRiskPoints: async (orgId: string, points: number) => {
      const org = await this.getRecord<OrgRecord>('orgs', orgId);
      if (org) {
        org.risk_points += points;
        await this.putRecord('orgs', orgId, org);
      }
    },
  };

  readonly submissions = {
    insert: async (record: SubmissionRecord) => void (await this.putRecord('submissions', record.submission_id, record)),
    get: async (submissionId: string) => this.getRecord<SubmissionRecord>('submissions', submissionId),
    getByDemandId: async (demandId: string) => (await this.listRecords<SubmissionRecord>('submissions', "AND value->>'demand_id' = $2 LIMIT 1", [demandId]))[0],
    update: async (record: SubmissionRecord) => void (await this.putRecord('submissions', record.submission_id, record)),
    list: async () => this.listRecords<SubmissionRecord>('submissions', 'ORDER BY key', []),
    listByOrgSince: async (orgId: string, sinceIso: string) =>
      this.listRecords<SubmissionRecord>('submissions', "AND value->>'org_id' = $2 AND (value->>'created_at')::timestamptz >= $3::timestamptz ORDER BY value->>'created_at'", [orgId, sinceIso]),
    listPublishedSince: async (sinceLeaf: number, limit: number) =>
      this.listRecords<SubmissionRecord>('submissions', "AND value->>'status' = 'published' AND (value->>'leaf_index')::bigint >= $2 ORDER BY (value->>'leaf_index')::bigint LIMIT $3", [sinceLeaf, limit]),
    listRevoked: async () => this.listRecords<SubmissionRecord>('submissions', "AND value->>'status' = 'revoked' ORDER BY key", []),
  };

  readonly tlog = {
    appendLeaf: async (leafHashHex: string, demandId: string) => {
      // One pinned client serialises statements, so MAX + 1 is gap-free (an identity column would skip values on rollback).
      const result = await this.query('INSERT INTO tlog_leaves (leaf_index, leaf_hash, demand_id) SELECT COALESCE(MAX(leaf_index), -1) + 1, $1, $2 FROM tlog_leaves RETURNING leaf_index', [leafHashHex, demandId]);
      return Number((result.rows[0] as Row)['leaf_index']);
    },
    leaves: async () => {
      const result = await this.query('SELECT leaf_index, leaf_hash, demand_id FROM tlog_leaves ORDER BY leaf_index');
      return result.rows.map((row) => ({ leaf_index: Number(row['leaf_index']), leaf_hash: String(row['leaf_hash']), demand_id: String(row['demand_id']) }));
    },
  };

  readonly drops = {
    insert: async (record: DropRecord) => void (await this.putRecord('drops', record.drop_id, record)),
    get: async (dropId: string) => this.getRecord<DropRecord>('drops', dropId),
    update: async (record: DropRecord) => void (await this.putRecord('drops', record.drop_id, record)),
    listByDemand: async (demandId: string) => this.listRecords<DropRecord>('drops', "AND value->>'demand_id' = $2 ORDER BY key", [demandId]),
    listByStatus: async (status: DropRecord['status']) => this.listRecords<DropRecord>('drops', "AND value->>'status' = $2 ORDER BY key", [status]),
  };

  readonly shl = {
    insert: async (record: ShlRecord) => void (await this.putRecord('shl', record.manifest_id, record)),
    get: async (manifestId: string) => this.getRecord<ShlRecord>('shl', manifestId),
    update: async (record: ShlRecord) => void (await this.putRecord('shl', record.manifest_id, record)),
    delete: async (manifestId: string) => {
      await this.query("DELETE FROM relay_records WHERE namespace = 'shl' AND key = $1", [manifestId]);
    },
    list: async () => this.listRecords<ShlRecord>('shl', 'ORDER BY key', []),
  };

  readonly escrow = {
    upsert: async (record: EscrowRecord) => {
      await this.query(
        'INSERT INTO escrow (commitment_id, org_id, locked_cents, created_at) VALUES ($1, $2, $3, $4::timestamptz) ON CONFLICT (commitment_id) DO UPDATE SET locked_cents = EXCLUDED.locked_cents',
        [record.commitment_id, record.org_id, record.locked_cents, record.created_at],
      );
    },
    get: async (commitmentId: string) => {
      const result = await this.query('SELECT commitment_id, org_id, locked_cents, created_at FROM escrow WHERE commitment_id = $1', [commitmentId]);
      const row = result.rows[0];
      return row ? { commitment_id: String(row['commitment_id']), org_id: String(row['org_id']), locked_cents: Number(row['locked_cents']), created_at: new Date(row['created_at'] as Date).toISOString() } : undefined;
    },
    update: async (record: EscrowRecord) => {
      await this.query('UPDATE escrow SET locked_cents = $2, org_id = $3 WHERE commitment_id = $1', [record.commitment_id, record.locked_cents, record.org_id]);
    },
  };

  readonly voucherKeys = {
    get: async (denominationId: string) => this.getRecord<{ private_pem: string; public_pem: string }>('voucher_keys', denominationId),
    put: async (denominationId: string, keys: { private_pem: string; public_pem: string }) => void (await this.putRecord('voucher_keys', denominationId, keys)),
  };

  readonly voucherSpends = {
    record: async (spendKey: string) => {
      const result = await this.query('INSERT INTO voucher_spends (spend_key) VALUES ($1) ON CONFLICT (spend_key) DO NOTHING', [spendKey]);
      return (result.rowCount ?? 0) > 0;
    },
  };

  readonly privacyPass = {
    putKeys: async (record: PrivacyPassKeyRecord) => void (await this.putRecord('privacy_pass_keys', String(record.epoch), record)),
    keys: async () => this.listRecords<PrivacyPassKeyRecord>('privacy_pass_keys', 'ORDER BY key', []),
    issueOnce: async (epoch: number, deviceKey: string, origin: string) => {
      await this.query('DELETE FROM privacy_pass_issues WHERE epoch < $1', [epoch - 2]);
      const result = await this.query('INSERT INTO privacy_pass_issues (epoch, device_key, origin) VALUES ($1, $2, $3) ON CONFLICT (epoch, device_key) DO NOTHING', [epoch, deviceKey, origin]);
      return (result.rowCount ?? 0) > 0;
    },
    countOrigin: async (epoch: number, origin: string) => {
      const result = await this.query('SELECT count(*)::int AS n FROM privacy_pass_issues WHERE epoch = $1 AND origin = $2', [epoch, origin]);
      return Number(result.rows[0]?.['n'] ?? 0);
    },
  };

  readonly nonces = {
    putOnce: async (nonce: string, expiresAt: string) => {
      if (Date.parse(expiresAt) <= Date.now()) return false; // a nonce that is already expired cannot prove freshness
      await this.query('DELETE FROM nonces WHERE expires_at <= now()');
      const result = await this.query('INSERT INTO nonces (nonce, expires_at) VALUES ($1, $2::timestamptz) ON CONFLICT (nonce) DO NOTHING', [nonce, expiresAt]);
      return (result.rowCount ?? 0) > 0;
    },
  };

  readonly feasibility = {
    put: async (record: FeasibilityRecord) => void (await this.putRecord('feasibility', record.demand_id, record)),
    get: async (demandId: string) => this.getRecord<FeasibilityRecord>('feasibility', demandId),
  };

  readonly witnesses = {
    append: async (receipt: WitnessReceipt) => void (await this.putRecord('witnesses', `${receipt.witness}:${receipt.tree_size}`, receipt)),
    list: async (treeSize: number) => this.listRecords<WitnessReceipt>('witnesses', "AND (value->>'tree_size')::bigint = $2 ORDER BY key", [treeSize]),
  };

  async close(): Promise<void> {
    (await this.client).release();
    await this.pool.end();
  }
}
