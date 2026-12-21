/** In-process store: one Map per table. Used by tests, the single-node dev server and the mirror worker. */
import type { RelayStore } from './types.ts';
import type {
  DropRecord,
  EscrowRecord,
  FeasibilityRecord,
  PrivacyPassKeyRecord,
  OrgRecord,
  ShlRecord,
  SubmissionRecord,
  WitnessReceipt,
} from './types.ts';

const clone = <T>(value: T): T => structuredClone(value);

export class MemoryRelayStore implements RelayStore {
  readonly orgTable = new Map<string, OrgRecord>();
  readonly submissionTable = new Map<string, SubmissionRecord>();
  readonly dropTable = new Map<string, DropRecord>();
  readonly shlTable = new Map<string, ShlRecord>();
  readonly escrowTable = new Map<string, EscrowRecord>();
  readonly feasibilityTable = new Map<string, FeasibilityRecord>();
  readonly witnessTable: WitnessReceipt[] = [];
  readonly leafTable: Array<{ leaf_index: number; leaf_hash: string; demand_id: string }> = [];
  readonly voucherKeyTable = new Map<string, { private_pem: string; public_pem: string }>();
  readonly spendTable = new Set<string>();
  readonly nonceTable = new Map<string, string>();
  readonly privacyPassKeyTable = new Map<number, PrivacyPassKeyRecord>();
  readonly privacyPassIssueTable = new Map<string, string>();

  readonly orgs = {
    upsert: async (org: OrgRecord) => { this.orgTable.set(org.org_id, clone(org)); },
    get: async (orgId: string) => clone(this.orgTable.get(orgId)),
    list: async () => [...this.orgTable.values()].map(clone),
    setStatus: async (orgId: string, status: OrgRecord['status'], frozenUntil?: string) => {
      const org = this.orgTable.get(orgId);
      if (!org) throw new Error(`org ${orgId} not found`);
      org.status = status;
      if (frozenUntil !== undefined) org.frozen_until = frozenUntil;
      else delete org.frozen_until;
    },
    addRiskPoints: async (orgId: string, points: number) => {
      const org = this.orgTable.get(orgId);
      if (org) org.risk_points += points;
    },
  };

  readonly submissions = {
    insert: async (record: SubmissionRecord) => { this.submissionTable.set(record.submission_id, clone(record)); },
    get: async (submissionId: string) => clone(this.submissionTable.get(submissionId)),
    getByDemandId: async (demandId: string) => clone([...this.submissionTable.values()].find((s) => s.demand_id === demandId)),
    update: async (record: SubmissionRecord) => { this.submissionTable.set(record.submission_id, clone(record)); },
    list: async () => [...this.submissionTable.values()].map(clone),
    listByOrgSince: async (orgId: string, sinceIso: string) => [...this.submissionTable.values()].filter((s) => s.org_id === orgId && s.created_at >= sinceIso).map(clone),
    listPublishedSince: async (sinceLeaf: number, limit: number) =>
      [...this.submissionTable.values()]
        .filter((s) => s.status === 'published' && (s.leaf_index ?? -1) >= sinceLeaf)
        .sort((a, b) => a.leaf_index! - b.leaf_index!)
        .slice(0, limit)
        .map(clone),
    listRevoked: async () => [...this.submissionTable.values()].filter((s) => s.status === 'revoked').map(clone),
  };

  readonly tlog = {
    appendLeaf: async (leafHashHex: string, demandId: string) => {
      const index = this.leafTable.length;
      this.leafTable.push({ leaf_index: index, leaf_hash: leafHashHex, demand_id: demandId });
      return index;
    },
    leaves: async () => [...this.leafTable],
  };

  readonly drops = {
    insert: async (record: DropRecord) => { this.dropTable.set(record.drop_id, clone(record)); },
    get: async (dropId: string) => clone(this.dropTable.get(dropId)),
    update: async (record: DropRecord) => { this.dropTable.set(record.drop_id, clone(record)); },
    listByDemand: async (demandId: string) => [...this.dropTable.values()].filter((d) => d.demand_id === demandId).map(clone),
    listByStatus: async (status: DropRecord['status']) => [...this.dropTable.values()].filter((d) => d.status === status).map(clone),
  };

  readonly shl = {
    insert: async (record: ShlRecord) => { this.shlTable.set(record.manifest_id, clone(record)); },
    get: async (manifestId: string) => clone(this.shlTable.get(manifestId)),
    update: async (record: ShlRecord) => { this.shlTable.set(record.manifest_id, clone(record)); },
    delete: async (manifestId: string) => { this.shlTable.delete(manifestId); },
    list: async () => [...this.shlTable.values()].map(clone),
  };

  readonly escrow = {
    upsert: async (record: EscrowRecord) => { this.escrowTable.set(record.commitment_id, clone(record)); },
    get: async (commitmentId: string) => clone(this.escrowTable.get(commitmentId)),
    update: async (record: EscrowRecord) => { this.escrowTable.set(record.commitment_id, clone(record)); },
  };

  readonly voucherKeys = {
    get: async (denominationId: string) => this.voucherKeyTable.get(denominationId),
    put: async (denominationId: string, keys: { private_pem: string; public_pem: string }) => void this.voucherKeyTable.set(denominationId, { ...keys }),
  };

  readonly voucherSpends = {
    record: async (spendKey: string) => {
      if (this.spendTable.has(spendKey)) return false;
      this.spendTable.add(spendKey);
      return true;
    },
  };

  readonly nonces = {
    putOnce: async (nonce: string, expiresAt: string) => {
      if (Date.parse(expiresAt) <= Date.now()) return false; // a nonce that is already expired cannot prove freshness
      if (this.nonceTable.has(nonce)) return false;
      for (const [key, expiry] of this.nonceTable) if (Date.parse(expiry) <= Date.now()) this.nonceTable.delete(key);
      this.nonceTable.set(nonce, expiresAt);
      return true;
    },
  };

  readonly privacyPass = {
    putKeys: async (record: PrivacyPassKeyRecord) => void this.privacyPassKeyTable.set(record.epoch, { ...record }),
    keys: async () => [...this.privacyPassKeyTable.values()].map((record) => ({ ...record })).sort((a, b) => a.epoch - b.epoch),
    issueOnce: async (epoch: number, deviceKey: string, origin: string) => {
      const key = `${epoch}\u0000${deviceKey}`;
      if (this.privacyPassIssueTable.has(key)) return false;
      this.privacyPassIssueTable.set(key, origin);
      return true;
    },
    countOrigin: (epoch: number, origin: string) =>
      Promise.resolve([...this.privacyPassIssueTable.entries()].filter(([key, issuedFrom]) => key.startsWith(`${epoch}\u0000`) && issuedFrom === origin).length),
  };

  readonly feasibility = {
    put: async (record: FeasibilityRecord) => { this.feasibilityTable.set(record.demand_id, clone(record)); },
    get: async (demandId: string) => clone(this.feasibilityTable.get(demandId)),
  };

  readonly witnesses = {
    // One receipt per witness and tree size, like the `(namespace, key)` primary key of the PostgreSQL store.
    append: async (receipt: WitnessReceipt) => {
      const at = this.witnessTable.findIndex((w) => w.witness === receipt.witness && w.tree_size === receipt.tree_size);
      if (at >= 0) this.witnessTable[at] = clone(receipt);
      else this.witnessTable.push(clone(receipt));
    },
    list: async (treeSize: number) => this.witnessTable.filter((w) => w.tree_size === treeSize).map(clone),
  };

  async close(): Promise<void> {}
}
