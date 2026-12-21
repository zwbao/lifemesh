/**
 * Public append-only Merkle transparency log (docs/03 §2.3, RFC 6962).
 *
 * Every signed Demand Manifest becomes a leaf. Tree heads are signed every
 * `sthIntervalMs` and pushed to read-only witnesses, and clients can verify
 * inclusion and consistency proofs — the relay therefore cannot quietly hand
 * one user a demand that it never showed everyone else.
 */
import { fromHex, toHex } from '@lifemesh/dsh-health-core/crypto';
import { leafHash, MerkleTree, signTreeHead, type MerkleHash } from '@lifemesh/dsh-health-core/crypto';
import type { DemandManifest, SignedTreeHead } from '@lifemesh/dsh-health-core/contracts';
import type { RelayConfig } from './config.ts';
import { RelayKeys } from './signing.ts';
import type { RelayStore } from './store/types.ts';

export interface InclusionProof {
  log_id: string;
  leaf_index: number;
  tree_size: number;
  signed_tree_head: string;
  inclusion_audit_path: string[];
}

export class TransparencyLog {
  private _tree = new MerkleTree();
  private sth: SignedTreeHead | undefined;
  private sthSignedAt = 0;
  private lastWitnessedSize = 0;

  private readonly store: RelayStore;
  private readonly keys: RelayKeys;
  private readonly config: RelayConfig;

  constructor(
    store: RelayStore,
    keys: RelayKeys,
    config: RelayConfig,
  ) {
    this.store = store;
    this.keys = keys;
    this.config = config;
  }

  /** Rebuilds the tree from the persisted leaves; call once at start. */
  async load(): Promise<number> {
    const leaves = await this.store.tlog.leaves();
    this._tree = new MerkleTree();
    for (const leaf of leaves) this._tree.appendHash(fromHex(leaf.leaf_hash));
    if (leaves.length) this.sth = signTreeHead(this._tree, this.config.now!(), this.keys.logKeyPair.seed);
    this.sthSignedAt = this.config.now!().getTime();
    return leaves.length;
  }

  /** The store is the source of truth: pick up leaves this process has not seen (another writer, or a crash between the two appends). */
  private async resync(): Promise<void> {
    await this.load();
  }

  get tree(): MerkleTree {
    return this._tree;
  }

  get size(): number {
    return this._tree.size;
  }

  /** The newest signed head; re-signed once the interval elapsed so silence itself is observable. */
  currentSth(): SignedTreeHead {
    const now = this.config.now!().getTime();
    if (!this.sth || this.sth.tree_size !== this.size || now - this.sthSignedAt >= this.config.sthIntervalMs) {
      this.sth = signTreeHead(this.tree, this.config.now!(), this.keys.logKeyPair.seed);
      this.sthSignedAt = now;
    }
    return { ...this.sth };
  }

  leafHashOf(signedManifest: DemandManifest): MerkleHash {
    return leafHash(RelayKeys.leafBytes(signedManifest));
  }

  /** Appends a signed manifest and returns the proof the manifest carries. */
  async append(signedManifest: DemandManifest): Promise<InclusionProof> {
    const hash = this.leafHashOf(signedManifest);
    const leafIndex = await this.store.tlog.appendLeaf(toHex(hash), signedManifest.demand_id);
    if (leafIndex === this._tree.size) this._tree.appendHash(hash);
    else await this.resync();
    this.sth = signTreeHead(this._tree, this.config.now!(), this.keys.logKeyPair.seed);
    this.sthSignedAt = this.config.now!().getTime();
    return { log_id: this.config.logId, leaf_index: leafIndex, tree_size: this.sth.tree_size, signed_tree_head: JSON.stringify(this.sth), inclusion_audit_path: this._tree.inclusionProof(leafIndex).map(toHex) };
  }

  consistencyProof(first: number, second: number): string[] {
    if (first < 0 || second < first || second > this.size) throw new Error(`invalid consistency range ${first}..${second} for tree size ${this.size}`);
    return this._tree.consistencyProof(first, second).map(toHex);
  }

  inclusionProof(index: number, treeSize = this.size): string[] {
    if (index < 0 || index >= treeSize || treeSize > this.size) throw new Error(`invalid inclusion request ${index} in ${treeSize} (tree size ${this.size})`);
    return this._tree.inclusionProof(index, treeSize).map(toHex);
  }

  /** Pushes the current head to every witness; returns the receipts (best effort, each with a timeout). */
  async notifyWitnesses(): Promise<Array<{ witness: string; ok: boolean; signature?: string; error?: string }>> {
    const sth = this.currentSth();
    const results: Array<{ witness: string; ok: boolean; signature?: string; error?: string }> = [];
    for (const witness of this.config.witnesses) {
      try {
        const body = { sth, consistency: this.lastWitnessedSize && this.lastWitnessedSize <= sth.tree_size ? this.consistencyProof(this.lastWitnessedSize, sth.tree_size) : [] };
        const response = await (this.config.registry.fetchImpl ?? fetch)(witness, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body), signal: AbortSignal.timeout(10_000) });
        if (!response.ok) throw new Error(`witness responded ${response.status}`);
        const receipt = (await response.json()) as { signature?: string };
        if (!receipt.signature) throw new Error('witness returned no signature');
        await this.store.witnesses.append({ witness, tree_size: sth.tree_size, root_hash: sth.root_hash, signature: receipt.signature, received_at: this.config.now!().toISOString() });
        this.lastWitnessedSize = sth.tree_size;
        results.push({ witness, ok: true, signature: receipt.signature });
      } catch (error) {
        results.push({ witness, ok: false, error: error instanceof Error ? error.message : String(error) });
      }
    }
    return results;
  }
}

/** Signs a reviewed manifest with the platform key and writes it to the log; the returned manifest carries both. */
export async function publishManifest(manifest: DemandManifest, log: TransparencyLog, keys: RelayKeys): Promise<DemandManifest> {
  const signed: DemandManifest = { ...manifest, crypto: { ...manifest.crypto, platform_ed25519_signature: keys.signManifest(manifest) } };
  const proof = await log.append(signed);
  return { ...signed, transparency_proof: proof };
}
