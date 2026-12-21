/**
 * The privacy plugin's own state (docs/04): the bookkeeping the consent scenarios need between
 * sessions — which demand epochs this device already voted in and what still waits to be counted —
 * and every secret that must survive a restart but never touch disk in the clear: the device key
 * behind the liveness proofs, drop receipt tokens, return-channel private keys, pending voucher
 * blinding factors, SMART Health Link management tokens, the previews awaiting consent.
 *
 * Secrets live in `sealed`, each value sealed on its own with XChaCha20-Poly1305 under a key derived
 * from the vault's master key, so the file is useless without the open vault and a sealed value cannot
 * be moved from one slot to another (the slot id is the AAD). The MVK is asked for on every use and
 * never cached: locking the vault locks this store too.
 */
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { xchacha20poly1305 } from '@noble/ciphers/chacha.js';
import { ToolFailure } from '@lifemesh/dsh-health-core/host';
import type { MatchBucket, MatchStatus, ScenarioType } from '@lifemesh/dsh-health-core/contracts';
import { concat, fromBase64Url, hkdfSha256, randomBytes, toBase64Url, utf8 } from '@lifemesh/dsh-health-core/crypto';

export type { MatchBucket, MatchStatus, ScenarioType };

/** A match result waiting for its turn in the anonymous count (one report per device per demand epoch). */
export interface CountingQueueEntry {
  profileId: string;
  demandId: string;
  bucket: MatchBucket;
  /** Never restored as a release permission on another unlock. */
  scopeDigest?: string;
  matchStatus: MatchStatus;
  enqueuedEpoch: number;
  enqueuedAt: string;
  /** Monotonic: the most recent evaluation of any demand goes out first. */
  seq: number;
  attempts: number;
}

export interface PrivacyState {
  version: 1;
  /** Set by the Kill Switch: nothing leaves the device until the user resumes outbound sharing. */
  outboundPaused: boolean;
  damaged?: true;
  killedAt?: string;
  counting: {
    /** The demand epochs this device already reported in (the most recent ones). */
    usedEpochs: number[];
    queue: CountingQueueEntry[];
    /** The next `seq` handed to a queue entry. */
    nextSeq: number;
    submitted: number;
    failed: number;
  };
  /** grant id → the drop ids delivered under it (plain bookkeeping, so a revoke finds what to terminate). */
  grantDrops: Record<string, string[]>;
  /** grant id → the incentive in cents its eConsent carried (the signed document itself is left untouched). */
  grantIncentives: Record<string, number>;
  /** Revocations the relay could not be told about yet; retried on every reconcile with the token still in its own slot. */
  pendingRevokes: Array<{ kind: 'shl' | 'drop'; id: string; since: string }>;
  /** base64url(nonce ‖ ciphertext) per slot id; see the record types below for what each slot holds. */
  sealed: Record<string, string>;
}

// ---- sealed records ------------------------------------------------------------------------------------------

/** The device's Ed25519 key: signs liveness declarations for Privacy Pass tickets. One per vault. */
export interface DeviceKeyRecord {
  seed: string;
  publicKey: string;
  createdAt: string;
}

/** An X25519 pair (raw bytes, base64url). */
export interface KeyPairRecord {
  privateKey: string;
  publicKey: string;
}

/** One delivery to the relay, tracked until its voucher is banked and any returned report is fetched. */
export interface DropRecord {
  relay?: string;
  pending?: boolean;
  dropId: string;
  grantId: string;
  profileId: string;
  demandId: string;
  scenarioType: ScenarioType;
  /** Authorises status polls, return-of-results reads and the burn after reading (hash held by the relay). */
  receiptToken: string;
  /** The pair behind `return_channel_pubkey`; the organisation seals its report to the public half. */
  returnKey: KeyPairRecord;
  createdAt: string;
  voucherPending: boolean;
  voucherBanked: boolean;
  returnReceived: boolean;
  closed: boolean;
}

/** What unblinding needs later; the blinding factor must never leave the device. */
export interface PendingVoucherRecord {
  grantId: string;
  dropId: string;
  profileId: string;
  amountUsdCents: number;
  denominationId: string;
  vSecret: string;
  blindedMsg: string;
  /** The blinding factor and the modulus, as hex. */
  r: string;
  n: string;
  createdAt: string;
}

export interface ShlRecord {
  relay?: string;
  grantId: string;
  profileId: string;
  manifestId: string;
  managementToken: string;
  /** The `shlink:/…` link (it carries the content key). */
  shl: string;
  keyB64Url: string;
  passcode?: string;
  createdAt: string;
  expiresAt: string;
}

/** A preview the user has not yet consented to: exactly what would be sent, kept sealed until then. */
export interface PreviewRecord {
  /** B/C check the source revision. A/E re-read their exact selected rows. */
  sourceRevision?: number;
  /** Pins the recipient, field whitelist, use, terms and version shown at approval. */
  manifestDigest: string;
  policyDigest: string;
  sessionId: string;
  previewId: string;
  profileId: string;
  demandId: string;
  scenarioType: ScenarioType;
  createdAt: string;
  expiresAt: string;
  dateShiftDays: number;
  studyPseudonym: string;
  /** The data payload exactly as it will be sealed (canonical JSON). */
  payloadJson: string;
  /** Scenario A: the vault uids of the records the referral will carry. */
  resourceUids?: string[];
  care?: { expiresHours: number; requirePasscode: boolean; label: string };
}

/** Everything a later push of a scenario C subscription needs to stay the same study participant. */
export interface SubscriptionRecord {
  /** Renewable dimensions are the explicitly listed wearable metrics only. */
  fixedPayloadDigest: string;
  /** Pins the recipient, field whitelist, use, terms and version shown at approval. */
  manifestDigest: string;
  policyDigest: string;
  sessionId: string;
  grantId: string;
  profileId: string;
  demandId: string;
  dateShiftDays: number;
  studyPseudonym: string;
  /** ISO date of the last day already pushed. */
  windowEnd: string;
  pushes: number;
}

/** A Compute-to-Data run awaiting the user's confirmation of the noisy preview. */
export interface C2dRecord {
  sourceRevision: number;
  previewId: string;
  /** Pins the recipient, field whitelist, use, terms and version shown at approval. */
  manifestDigest: string;
  policyDigest: string;
  sessionId: string;
  profileId: string;
  demandId: string;
  createdAt: string;
  expiresAt: string;
  script: string;
  scriptSha256: string;
  /** The rows the user saw, canonical JSON; a confirmation must hand back exactly these. */
  previewJson: string;
}

export type SealedRecord = DeviceKeyRecord | KeyPairRecord | DropRecord | PendingVoucherRecord | ShlRecord | PreviewRecord | C2dRecord | SubscriptionRecord;

export const SEALED_IDS = {
  deviceKey: 'device-key',
  returnKey: (grantId: string) => `return-key:${grantId}`,
  drop: (dropId: string) => `drop:${dropId}`,
  voucher: (dropId: string) => `voucher:${dropId}`,
  shl: (manifestId: string) => `shl:${manifestId}`,
  preview: (previewId: string) => `preview:${previewId}`,
  c2d: (profileId: string, demandId: string) => `c2d:${profileId}:${demandId}`,
  subscription: (grantId: string) => `subscription:${grantId}`,
} as const;

// ---- the store -----------------------------------------------------------------------------------------------

const STATE_KEY_INFO = 'lifemesh:privacy-state:v1';
const SEAL_DOMAIN = 'lifemesh:privacy-sealed:v1:';

export const blankState = (): PrivacyState => ({ version: 1, outboundPaused: false, counting: { usedEpochs: [], queue: [], nextSeq: 1, submitted: 0, failed: 0 }, grantDrops: {}, grantIncentives: {}, pendingRevokes: [], sealed: {} });

/** Parses the on-disk document, dropping anything malformed rather than failing the whole plugin. */
export function parseState(text: string): PrivacyState {
  const damaged: PrivacyState = { ...blankState(), outboundPaused: true, damaged: true };
  let parsed: Partial<PrivacyState>;
  try {
    parsed = JSON.parse(text) as Partial<PrivacyState>;
  } catch {
    return damaged;
  }
  if (!parsed || typeof parsed !== 'object') return damaged;
  const counting: Partial<PrivacyState['counting']> = parsed.counting ?? {};
  const valid = parsed.version === 1 && typeof parsed.outboundPaused === 'boolean' &&
    (parsed.outboundPaused || !parsed.killedAt) && Array.isArray(counting.queue) &&
    Array.isArray(counting.usedEpochs) && counting.usedEpochs.every(Number.isSafeInteger) &&
    [counting.submitted, counting.failed, counting.nextSeq].every(Number.isSafeInteger) &&
    Array.isArray(parsed.pendingRevokes) && parsed.pendingRevokes.every(item => item && ['drop','shl'].includes(item.kind) && !!item.id) &&
    [parsed.grantDrops, parsed.grantIncentives, parsed.sealed].every(v => v && typeof v === 'object' && !Array.isArray(v)) &&
    Object.values(parsed.sealed!).every(v => typeof v === 'string') &&
    Object.values(parsed.grantDrops!).every(ids => Array.isArray(ids) && ids.every(id => typeof id === 'string')) &&
    Object.values(parsed.grantIncentives!).every(Number.isFinite);
  return {
    version: 1,
    outboundPaused: !valid || parsed.outboundPaused === true,
    ...(!valid ? { damaged: true as const } : {}),
    ...(parsed.killedAt ? { killedAt: parsed.killedAt } : {}),
    counting: {
      usedEpochs: Array.isArray(counting.usedEpochs) ? counting.usedEpochs.filter((epoch): epoch is number => Number.isSafeInteger(epoch)).slice(-16) : [],
      queue: Array.isArray(counting.queue) ? counting.queue.filter((entry) => entry && typeof entry.demandId === 'string' && typeof entry.profileId === 'string' && Number.isInteger(entry.bucket) && entry.bucket >= 0 && entry.bucket <= 5).map((entry) => ({ ...entry, seq: Number.isSafeInteger(entry.seq) ? entry.seq : 0, attempts: Number.isSafeInteger(entry.attempts) ? entry.attempts : 0 })) : [],
      nextSeq: Number.isSafeInteger(counting.nextSeq) ? counting.nextSeq! : 1,
      submitted: Number.isSafeInteger(counting.submitted) ? counting.submitted! : 0,
      failed: Number.isSafeInteger(counting.failed) ? counting.failed! : 0,
    },
    grantDrops: parsed.grantDrops && typeof parsed.grantDrops === 'object' ? Object.fromEntries(Object.entries(parsed.grantDrops).filter(([, value]) => Array.isArray(value) && value.every((id) => typeof id === 'string'))) : {},
    grantIncentives: parsed.grantIncentives && typeof parsed.grantIncentives === 'object' ? Object.fromEntries(Object.entries(parsed.grantIncentives).filter(([, value]) => typeof value === 'number' && Number.isFinite(value))) : {},
    pendingRevokes: Array.isArray(parsed.pendingRevokes) ? parsed.pendingRevokes.filter((item) => item && (item.kind === 'shl' || item.kind === 'drop') && typeof item.id === 'string') : [],
    sealed: parsed.sealed && typeof parsed.sealed === 'object' ? Object.fromEntries(Object.entries(parsed.sealed).filter(([, value]) => typeof value === 'string')) : {},
  };
}

export class PrivacyStateStore {
  private state: PrivacyState = blankState();
  private writes: Promise<void> = Promise.resolve();
  private journal?: string;

  private readonly file: string;
  private readonly mvk: () => Uint8Array | undefined;

  constructor(
    file: string,
    /** The vault's master key while it is unlocked; undefined once it is locked. */
    mvk: () => Uint8Array | undefined,
  ) {
    this.file = file;
    this.mvk = mvk;
  }

  get current(): PrivacyState {
    // A locked plugin may start before the vault is opened. Never grant
    // outbound access from unauthenticated plaintext state in the meantime.
    if (this.journal && this.mvk()) {
      const journal = this.journal;
      this.journal = undefined;
      try {
        const metadata = this.unseal<PrivacyState>('journal', journal);
        this.state = parseState(JSON.stringify({ ...metadata, sealed: this.state.sealed }));
      } catch {
        this.state.damaged = true;
        this.state.outboundPaused = true;
      }
    }
    return this.state;
  }

  async load(): Promise<PrivacyState> {
    let text: string;
    try {
      text = await readFile(this.file, 'utf8');
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return this.state;
      throw error;
    }
    this.state = parseState(text);
    this.state.counting.queue = []; // an old session cannot authorize a new report
    // Older, unsealed indexes remain readable for revocation and local
    // inspection. A plaintext flag is never sufficient to resume transfers.
    this.state.outboundPaused = true;
    if (this.state.sealed.journal && !this.state.damaged) {
      this.journal = this.state.sealed.journal;
      delete this.state.sealed.journal;
    }
    return this.current;
  }

  async save(state: PrivacyState = this.current): Promise<void> {
    if (state.damaged || this.journal) throw new ToolFailure('交换账本不可用，已停止外发。', 'privacy_state_unavailable');
    this.state = state;
    // Preserve existing slot encryption and seal the grant index and pending
    // revocations too. Never persist a launchable queue from another session.
    const persist = async () => {
      const { sealed, ...index } = state;
      const journal = await this.seal('journal', { ...index, counting: { ...state.counting, queue: [] } });
      const disk = { ...blankState(), outboundPaused: true, sealed: { ...sealed, journal } };
      await mkdir(path.dirname(this.file), { recursive: true, mode: 0o700 });
      const temporary = this.file + '.' + process.pid + '.' + crypto.randomUUID() + '.tmp';
      await writeFile(temporary, JSON.stringify(disk) + '\n', { mode: 0o600, flag: 'wx' });
      await rename(temporary, this.file);
    };
    const result = this.writes.then(persist);
    this.writes = result.catch(() => { state.outboundPaused = true; });
    return result;
  }

  /** Seals `value` for slot `id`. The result belongs in `state.sealed[id]` and is saved by the caller. */
  async seal(id: string, value: unknown): Promise<string> {
    const key = this.stateKey();
    const nonce = new Uint8Array(randomBytes(24));
    const ciphertext = xchacha20poly1305(key, nonce, utf8(SEAL_DOMAIN + id)).encrypt(utf8(JSON.stringify(value)));
    return toBase64Url(concat(nonce, new Uint8Array(ciphertext)));
  }

  async open<T = SealedRecord>(id: string, sealed: string | undefined): Promise<T> {
    return this.unseal<T>(id, sealed);
  }

  private unseal<T>(id: string, sealed: string | undefined): T {
    if (!sealed) throw new ToolFailure(`The privacy store has no record for ${id}.`, 'record_not_found');
    const key = this.stateKey();
    const blob = fromBase64Url(sealed);
    if (blob.length < 24) throw new ToolFailure(`The sealed record ${id} is truncated.`, 'record_corrupt');
    let plaintext: Uint8Array;
    try {
      plaintext = new Uint8Array(xchacha20poly1305(key, blob.subarray(0, 24), utf8(SEAL_DOMAIN + id)).decrypt(blob.subarray(24)));
    } catch {
      throw new ToolFailure(`The sealed record ${id} failed authentication.`, 'record_corrupt');
    }
    return JSON.parse(new TextDecoder().decode(plaintext)) as T;
  }

  async put(id: string, value: unknown): Promise<void> {
    this.state.sealed[id] = await this.seal(id, value);
    await this.save();
  }

  remove(id: string): void {
    delete this.state.sealed[id];
  }

  private stateKey(): Uint8Array {
    const mvk = this.mvk();
    if (!mvk) throw new ToolFailure('The LifeMesh vault is locked. Unlock it before using the privacy exchange.', 'vault_locked');
    return hkdfSha256(mvk, STATE_KEY_INFO);
  }
}
