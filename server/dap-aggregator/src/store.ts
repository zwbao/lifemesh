/**
 * What a DAP aggregator remembers. Both roles keep as little as the protocol allows:
 *
 *   Leader — registered tasks, the tickets it has already spent (by nonce only), the reports of the
 *     batch in progress as the client sealed them (its own share encrypted, the Helper's sealed to
 *     the Helper), one aggregate share per finished batch, and the released estimates.
 *   Helper — registered tasks, the shares of the batch in progress, and one aggregate share per
 *     finished batch. A report's per-client state is deleted the moment its share is folded in.
 *
 * Neither side ever stores a match result, a bucket or anything that identifies a device next to a
 * report. The stores are interchangeable (memory for tests, a JSON file for a node) and clone on
 * every read so callers cannot mutate state by accident.
 */
import { randomBytes, toBase64Url, toHex } from '@lifemesh/dsh-health-core/crypto';
import { mkdir, open, readFile, rename, rm } from 'node:fs/promises';
import { dirname } from 'node:path';
import type { FeasibilityEstimate } from '@lifemesh/dsh-health-core/contracts';
import type { DpRelease, DapHpkeConfig } from '@lifemesh/dsh-health-core/crypto/anonymous-count';

export interface TaskRecord {
  /** Base64url of the 32-byte task id, as the demand manifest names it. */
  taskId: string;
  /** The demand the task counts for, as the relay knows it. */
  demandId: string;
  /** The organisation behind the demand: the cluster its ε is charged to. */
  orgId: string;
  timePrecisionSeconds: number;
  /** Base64url of the per-task VDAF verify key the two aggregators share. */
  verifyKey: string;
  createdAt: string;
}

export interface StoredCiphertext {
  configId: number;
  /** Base64url encapsulated key. */
  enc: string;
  /** Base64url ciphertext. */
  ciphertext: string;
}

export interface LeaderReportRecord {
  taskId: string;
  /** Base64url report id. */
  reportId: string;
  time: number;
  publicShare: string;
  leaderCiphertext: StoredCiphertext;
  helperCiphertext: StoredCiphertext;
  receivedAt: string;
}

export interface SpentNonceRecord {
  /** Hex of the ticket nonce. */
  nonce: string;
  taskId: string;
  time: number;
}

export interface BatchAggregateRecord {
  taskId: string;
  batchTime: number;
  /** Base64url of this aggregator's aggregate share — a random-looking vector on its own. */
  aggregateShare: string;
  /** Reports whose proof verified and were folded in. */
  count: number;
  /** Reports dropped because the zero-knowledge proof failed. */
  rejected: number;
  aggregatedAt: string;
}

export interface CollectionRecord {
  taskId: string;
  batchTime: number;
  release: DpRelease;
  estimate: FeasibilityEstimate;
  collectedAt: string;
}

export interface HelperReportRecord {
  taskId: string;
  reportId: string;
  time: number;
  publicShare: string;
  /** Still sealed: the Helper opens it when the Leader starts the batch. */
  helperCiphertext: StoredCiphertext;
  receivedAt: string;
}

/** Transient, between `prep_init` and `prep_finish` of one aggregation job. */
export interface HelperPreparedRecord {
  taskId: string;
  reportId: string;
  outputShare: string[];
  correctedJointRandSeed: string;
}

export interface LedgerEntryRecord {
  cluster: string;
  year: number;
  spent: number;
  releases: number;
}

export interface AggregatorState {
  version: 1;
  /** `privateKeyRaw` and public key, both base64url, for the aggregator's one HPKE config. */
  hpke: { privateKeyRaw: string; publicKey: string; config: Omit<DapHpkeConfig, 'publicKey'> } | null;
  tasks: TaskRecord[];
  leaderReports: LeaderReportRecord[];
  spentNonces: SpentNonceRecord[];
  batches: BatchAggregateRecord[];
  collections: CollectionRecord[];
  helperReports: HelperReportRecord[];
  helperPrepared: HelperPreparedRecord[];
  ledger: LedgerEntryRecord[];
}

export const emptyState = (): AggregatorState => ({
  version: 1,
  hpke: null,
  tasks: [],
  leaderReports: [],
  spentNonces: [],
  batches: [],
  collections: [],
  helperReports: [],
  helperPrepared: [],
  ledger: [],
});

export interface AggregatorStore {
  state(): Promise<AggregatorState>;
  /** Replaces the whole state; called after every mutation. */
  save(state: AggregatorState): Promise<void>;
}

const clone = <T>(value: T): T => structuredClone(value);

export class MemoryAggregatorStore implements AggregatorStore {
  private current: AggregatorState;
  constructor(current: AggregatorState = emptyState()) {
    this.current = current;
  }

  async state(): Promise<AggregatorState> {
    return clone(this.current);
  }

  async save(state: AggregatorState): Promise<void> {
    this.current = clone(state);
  }
}

/** One JSON file, written atomically and readable by the owner only. */
export class FileAggregatorStore implements AggregatorStore {
  readonly file: string;
  constructor(file: string) {
    this.file = file;
  }

  async state(): Promise<AggregatorState> {
    let text: string;
    try {
      text = await readFile(this.file, 'utf8');
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return emptyState();
      throw error;
    }
    const parsed = JSON.parse(text) as AggregatorState;
    return { ...emptyState(), ...parsed };
  }

  async save(state: AggregatorState): Promise<void> {
    await mkdir(dirname(this.file), { recursive: true, mode: 0o700 });
    const temporary = `${this.file}.${toHex(randomBytes(4))}.tmp`;
    const handle = await open(temporary, 'w', 0o600);
    try {
      await handle.writeFile(JSON.stringify(state));
    } finally {
      await handle.close();
    }
    await rename(temporary, this.file).catch(async (error: unknown) => {
      await rm(temporary, { force: true });
      throw error;
    });
  }
}

/** Small helpers shared by both roles over a state snapshot. */
export const b64url = (bytes: Uint8Array): string => toBase64Url(bytes);
