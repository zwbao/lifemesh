/**
 * The vault service (docs/01 §2, docs/05 §2): everything LifeMesh persists goes
 * through here, and nothing is readable while the vault is locked.
 *
 * Lock = the SQLCipher handle is closed, the MVK and every derived key are
 * zeroised, and a 30-minute idle timer re-locks automatically. High-sensitivity
 * actions (mnemonic, outbound consent, key export) need a fresh passphrase
 * within a short window on top of the unlocked state.
 */
import { AsyncLocalStorage } from 'node:async_hooks';
import { isDeepStrictEqual } from 'node:util';
import * as personalDays from './repos/personal-days.ts';
import * as sleepIndex from './repos/sleep-index.ts';
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { defaultPolicy, formatPolicyYaml, readLocalPolicy, validatePolicy } from './policy.ts';
import type {
  LocalComparison,
  PersonalChange,
  LocalRowsPlan,
  RecordedSleepInterval,
  AttestationInput,
  AttestationRecord,
  AuditEventRecord,
  BackupTier,
  BlindedVoucherRecord,
  BlobCategory,
  BlobRecord,
  ConsentGrantInput,
  ConsentGrantRecord,
  FhirQueryFilter,
  FhirStoredResource,
  GrantScenario,
  HealthVaultService,
  HybridSearchHit,
  ImportFacts,
  IngestionJobRecord,
  IngestionStatus,
  IndexedVariantInput,
  IndexedVariantRecord,
  LabTrendPoint,
  LabTrendQuery,
  LabTrendSeries,
  LocalPolicy,
  MatchResultRecord,
  Nof1ExperimentRecord,
  OmicsDatasetInput,
  OmicsDatasetRecord,
  OmicsModality,
  ProfileRecord,
  ProfileSummary,
  ProvenanceTier,
  QuantitativeFeatureInput,
  QuantitativeFeatureRecord,
  RadarSubscriptionRecord,
  ResearchRunRecord,
  SyncedDemandRecord,
  UpsertFhirOptions,
  VaultInitResult,
  VaultKeyRing,
  VaultStatus,
  VaultStatusDetail,
  BackupPeek,
  VariantIndexQuery,
  WearableAggregate,
  WearableQuery,
  WearableSampleInput,
  WearableWriteOptions,
  WearableSeriesPoint,
  WearableSeriesQuery,
} from '@lifemesh/dsh-health-core/contracts';
import { type WrappedKey, KeyRing, checkMnemonicChallenge, deriveKek, mnemonicChallenge, mnemonicFromEntropy, mvkFromEntropy, mvkFromMnemonic, scrub, unwrapKey, wrapKey } from '@lifemesh/dsh-health-core/crypto';
import { createPatient, newAttestationId, tryConvertUnit, uuidv7, wearableByMetricType, writeFileAtomic, type FhirResource } from '@lifemesh/dsh-health-core/util';
import type { DataPaths } from '@lifemesh/dsh-health-core/host';
import { Measurements } from './catalog/service.ts';
import type { CatalogOptions } from './catalog/updates.ts';
import { searchableTextOf } from './indexer.ts';
import {LocalStudies} from './study/desk.ts';
import { labSeries } from './repos/lab-series.ts';
import { createVaultFiles, inspectVault, VaultMetaSchema, writeVaultMeta, type VaultMeta } from './meta.ts';
import { closeVaultDatabase, openVaultDatabase, VaultKeyError, type VaultDatabase } from './database.ts';
import { validateFhirResource } from './validate.ts';
import { HashingEmbedder, OpenAiCompatibleEmbedder, type EmbeddingProvider } from './embeddings.ts';
import { hybridSearch, upsertEmbedding } from './search.ts';
import * as profilesRepo from './repos/profiles.ts';
import * as fhirRepo from './repos/fhir.ts';
import * as wearablesRepo from './repos/wearables.ts';
import * as blobsRepo from './repos/blobs.ts';
import * as omicsRepo from './repos/omics.ts';
import * as jobsRepo from './repos/jobs.ts';
import * as researchRepo from './repos/research.ts';
import * as demandsRepo from './repos/demands.ts';
import * as consentRepo from './repos/consent.ts';
import * as auditRepo from './repos/audit.ts';
import { now, parseJson } from './repos/helpers.ts';
import { KEYCHAIN_ACCOUNT, KEYCHAIN_SERVICE, osSecretStore, type SecretStore } from './keychain.ts';
import { commitRestoredDatabase, decryptManifest, exportBackup, latestManifest, openBackupTarget, requireIdleDestination, restoreBackup, type BackupManifest } from './backup.ts';

export type { VaultStatusDetail, BackupPeek };

export class VaultError extends Error {
  readonly code: string;
  constructor(
    message: string,
    code: string = 'vault_error',
  ) {
    super(message);
    this.code = code;
    this.name = 'VaultError';
  }
}

export interface VaultServiceOptions {
  catalog?: CatalogOptions;
  paths: DataPaths;
  /** Idle minutes before the MVK is cleared. Default 30. */
  autoLockMinutes?: number;
  /** Minutes a re-authentication stays valid for sensitive actions. Default 5. */
  sensitiveAuthMinutes?: number;
  secretStore?: SecretStore;
  /** `hash` (default, offline) or an OpenAI-compatible `/v1/embeddings` endpoint. */
  embedding?: { endpoint: string; model: string; apiKey?: string } | 'hash';
  logger?: Pick<Console, 'info' | 'warn' | 'error'>;
  now?: () => Date;
}

const MVK_AAD = new TextEncoder().encode('lifemesh:mvk:v1');
const MNEMONIC_AAD = new TextEncoder().encode('lifemesh:mnemonic:v1');
const MVK_CHECK_DOMAIN = 'lifemesh:mvk:check';
const TIERS: readonly ProvenanceTier[] = ['Tier1', 'Tier2', 'Tier3'];

function toB64(bytes: Uint8Array): string {
  return Buffer.from(bytes).toString('base64');
}

function fromB64(text: string): Uint8Array {
  return new Uint8Array(Buffer.from(text, 'base64'));
}

function mvkCheck(mvk: Uint8Array): string {
  return createHash('sha256').update(MVK_CHECK_DOMAIN).update(Buffer.from(mvk)).digest('base64');
}

/** Verify the encrypted recovery envelope without ever rendering a phrase. */
function checkRecoveryEnvelope(meta: VaultMeta, key: Uint8Array): void {
  let entropy: Uint8Array | undefined;
  let recovered: Uint8Array | undefined;
  try {
    entropy = unwrapKey(key, meta.wrapped_entropy, MNEMONIC_AAD);
    recovered = mvkFromEntropy(entropy);
    if (timingSafeEqual(recovered, key) && mvkCheck(key) === meta.mvk_check_b64) return;
  } catch {
    // Return the same error for an unreadable or inconsistent envelope.
  } finally {
    if (entropy) scrub(entropy);
    if (recovered) scrub(recovered);
  }
  throw new VaultError('recovery information is damaged', 'vault_incomplete');
}

function toSummary({ birthMonth: _birthMonth, birthDay: _birthDay, ancestrySelfReport: _ancestry, ancestryInferredJson: _inferred, createdAt: _createdAt, updatedAt: _updatedAt, ...summary }: ProfileRecord): ProfileSummary {
  return summary;
}

function toAttestation(row: Record<string, unknown>): AttestationRecord {
  return {
    attestationId: row.attestation_id as string,
    profileId: row.profile_id as string,
    provenanceTier: row.provenance_tier as ProvenanceTier,
    verificationMethod: row.verification_method as AttestationRecord['verificationMethod'],
    ...(row.issuer_name ? { issuerName: row.issuer_name as string } : {}),
    ...(row.issuer_did_or_url ? { issuerDidOrUrl: row.issuer_did_or_url as string } : {}),
    ...(row.raw_proof_json ? { rawProof: parseJson<Record<string, unknown>>(row.raw_proof_json as string) } : {}),
    verifiedAt: row.verified_at as string,
  };
}

/** Least-squares slope of value per 365.25 days (the secant when there are only two points). */
function slopePerYear(points: LabTrendPoint[]): number | undefined {
  if (points.length < 2) return undefined;
  const origin = Date.parse(points[0]!.observedAt);
  const t = points.map((p) => (Date.parse(p.observedAt) - origin) / (365.25 * 86_400_000));
  const y = points.map((p) => p.valueNumeric ?? Number.NaN);
  if (y.some(Number.isNaN)) return undefined;
  const meanT = t.reduce((a, b) => a + b, 0) / t.length;
  const meanY = y.reduce((a, b) => a + b, 0) / y.length;
  let num = 0;
  let den = 0;
  for (let i = 0; i < t.length; i++) {
    num += (t[i]! - meanT) * (y[i]! - meanY);
    den += (t[i]! - meanT) ** 2;
  }
  return den === 0 ? undefined : num / den;
}

function changeRatio(points: LabTrendPoint[]): number | undefined {
  if (points.length < 2) return undefined;
  const first = points[0]!.valueNumeric;
  const last = points.at(-1)!.valueNumeric;
  if (first === undefined || last === undefined || first === 0) return undefined;
  return (last - first) / Math.abs(first);
}

const passiveVault=new AsyncLocalStorage<VaultService>();
export class VaultService implements HealthVaultService {
  passive<T>(callback:()=>T):T { return passiveVault.run(this,callback); }
  #session:object=Object.freeze({});
  get localSession():object{return this.#session}
  readonly studies: LocalStudies;
  readonly measurements: Measurements;
  readonly dataDir: string;
  readonly paths: DataPaths;
  private readonly autoLockMs: number;
  private readonly sensitiveMs: number;
  private readonly secretStore: SecretStore;
  private readonly embedder: EmbeddingProvider;
  private readonly log: Pick<Console, 'info' | 'warn' | 'error'>;
  private readonly clock: () => Date;

  private meta?: VaultMeta;
  private recoveryIssue?: VaultStatusDetail['recoveryIssue'];
  private keyRing?: KeyRing;
  private vaultDb?: VaultDatabase;
  private activeProfileId?: string;
  private lockTimer?: NodeJS.Timeout;
  private lastActivity = 0;
  private sensitiveUntil = 0;
  private passphraseResetRequired = false;
  private challenge?: [number, number, number];
  private readonly lockListeners = new Set<() => void>();
  private readonly unlockListeners = new Set<() => void>();

  constructor(options: VaultServiceOptions) {
    this.paths = options.paths;
    this.dataDir = options.paths.root;
    this.autoLockMs = Math.max(0, (options.autoLockMinutes ?? 30) * 60_000);
    this.sensitiveMs = Math.max(0, (options.sensitiveAuthMinutes ?? 5) * 60_000);
    this.secretStore = options.secretStore ?? osSecretStore();
    this.embedder = options.embedding && options.embedding !== 'hash' ? new OpenAiCompatibleEmbedder(options.embedding) : new HashingEmbedder();
    this.log = options.logger ?? { info: () => undefined, warn: () => undefined, error: () => undefined };
    this.clock = options.now ?? (() => new Date());
    this.measurements = new Measurements(() => this.db(), options.catalog, this.clock, () => this.activeProfileId, pass => this.reauthenticate(pass));
    this.studies=new LocalStudies({
      scope:profile=>{
        if (!profile||profile!==this.activeProfileId||this.challenge||this.passphraseResetRequired||!this.vaultDb)
          throw new VaultError('Local study unavailable','profile_mismatch');
        return this.vaultDb;
      },
      // Verifying a study must never unlock the general reauthentication window.
      authenticate:async pass=>{
        this.requireUnlocked();
        const key=await this.unwrapMvk(pass);
        if(!key)return false;
        scrub(key);
        return true;
      },
      catalog:this.measurements,
      audit:(type,profile,fields)=>this.appendAudit(type,'user',fields,profile),
    });
  }

  // ------------------------------------------------------------------
  // State
  // ------------------------------------------------------------------

  get status(): VaultStatus {
    if (this.isUnlocked()) return 'unlocked';
    this.refreshLockedState();
    return this.meta || this.recoveryIssue ? 'locked' : 'uninitialized';
  }

  isUnlocked(): boolean {
    return Boolean(this.keyRing && this.vaultDb);
  }

  get keys(): VaultKeyRing {
    if (!this.keyRing) throw new VaultError('the vault is locked', 'vault_locked');
    return this.keyRing;
  }

  statusDetail(): VaultStatusDetail {
    const secondsLeft = (deadline: number): number => Math.max(0, Math.ceil((deadline - this.clock().getTime()) / 1000));
    return {
      status: this.status,
      ...(this.recoveryIssue ? { recoveryIssue: this.recoveryIssue } : {}),
      dataDir: this.dataDir,
      ...(this.activeProfileId ? { activeProfileId: this.activeProfileId } : {}),
      autoLockMinutes: this.autoLockMs / 60_000,
      ...(this.isUnlocked() && this.autoLockMs > 0 ? { secondsUntilLock: secondsLeft(this.lastActivity + this.autoLockMs) } : {}),
      keychainUnlockEnabled: this.meta?.keychain?.enabled ?? false,
      passphraseResetRequired: this.passphraseResetRequired,
      mnemonicChallengePending: Boolean(this.meta && !this.meta.mnemonic_challenge_confirmed && !this.meta.mnemonic_challenge_deferred),
      ...(this.meta?.mnemonic_challenge_deferred && !this.meta.mnemonic_challenge_confirmed ? { mnemonicChallengeDeferred: true } : {}),
      ...(this.challenge ? { mnemonicChallengePositions: this.challenge } : {}),
      sensitiveAuthSecondsLeft: secondsLeft(this.sensitiveUntil),
      embedder: this.embedder.id,
    };
  }

  on(event: 'lock' | 'unlock', listener: () => void): () => void {
    const set = event === 'lock' ? this.lockListeners : this.unlockListeners;
    set.add(listener);
    return () => set.delete(listener);
  }

  /** Only active work restarts the idle timer. */
  touch(): void {
    if (passiveVault.getStore()===this || !this.isUnlocked() || this.autoLockMs === 0) return;
    this.lastActivity = this.clock().getTime();
    if (this.lockTimer) clearTimeout(this.lockTimer);
    this.lockTimer = setTimeout(() => void this.lock('auto'), this.autoLockMs);
    this.lockTimer.unref();
  }

  private refreshLockedState(): void {
    const state = inspectVault(this.paths);
    this.recoveryIssue = state.issue;
    this.meta = state.meta;
    this.activeProfileId = state.meta?.active_profile_id;
  }

  private loadMeta(): VaultMeta | undefined {
    if (!this.isUnlocked()) this.refreshLockedState();
    if (this.recoveryIssue) throw new VaultError('Vault files are incomplete. Keep this directory intact and recover from a complete copy.', 'vault_incomplete');
    return this.meta;
  }

  private async saveMeta(patch: Partial<VaultMeta>): Promise<void> {
    const current = this.loadMeta();
    if (!current) throw new VaultError('vault is not initialised', 'vault_uninitialized');
    const disk = inspectVault(this.paths);
    if (disk.issue) throw new VaultError('vault files are incomplete', 'vault_incomplete');
    if (!isDeepStrictEqual(disk.meta, current)) throw new VaultError('vault settings changed. Lock and reopen to continue.', 'vault_changed');
    const next = { ...current, ...patch };
    writeVaultMeta(this.paths.vaultMeta, next);
    this.meta = next;
    this.activeProfileId = next.active_profile_id;
  }

  private db(): VaultDatabase {
    if (!this.vaultDb || !this.keyRing) throw new VaultError('the vault is locked', 'vault_locked');
    return this.vaultDb;
  }

  private requireUnlocked(): void {
    if (!this.isUnlocked()) throw new VaultError('the vault is locked', 'vault_locked');
    this.touch();
  }

  private requireSensitiveAuth(): void {
    this.requireUnlocked();
    if (this.clock().getTime() > this.sensitiveUntil) throw new VaultError('this action needs a fresh passphrase (re-authenticate first)', 'sensitive_reauth_required');
  }

  private appendAudit(eventType: string, actor: string, payload: Record<string, unknown>, profileId?: string): string {
    return auditRepo.appendAuditEvent(this.db(), { eventType, actor, payload, profileId }).eventId;
  }

  private profileSex(profileId: string): 'male' | 'female' | undefined {
    const profile = profilesRepo.getProfile(this.db(), profileId);
    return profile?.biologicalSex === 'male' || profile?.biologicalSex === 'female' ? profile.biologicalSex : undefined;
  }

  private requireProfile(profileId: string): void {
    if (!profilesRepo.getProfile(this.db(), profileId)) throw new VaultError(`profile ${profileId} does not exist`, 'profile_not_found');
  }

  // ------------------------------------------------------------------
  // Lifecycle & keys
  // ------------------------------------------------------------------

  async init(passphrase: string): Promise<VaultInitResult> {
    await this.initialize(passphrase, false);
    return { mnemonic24Words: this.mnemonicInternal(), challengePositions: this.challenge! };
  }

  async initLocal(passphrase: string, locale?: 'en' | 'zh'): Promise<ProfileSummary> {
    await this.initialize(passphrase, true);
    return this.finishLocalSetup(locale);
  }

  private async initialize(passphrase: string, deferChallenge: boolean): Promise<void> {
    if (this.loadMeta()) throw new VaultError('a vault already exists in this data directory', 'vault_exists');
    if (typeof passphrase !== 'string' || passphrase.length < 8) throw new VaultError('the passphrase must be at least 8 characters', 'weak_passphrase');
    // The same 256-bit BIP39 entropy works for both flows. The local flow never renders the words.
    const entropy = randomBytes(32);
    const mvk = mvkFromEntropy(entropy);
    const salt = new Uint8Array(randomBytes(32));
    let kek: Uint8Array | undefined;
    try {
      kek = await deriveKek(passphrase, salt);
      const meta: VaultMeta = {
        version: 1,
        created_at: now(),
        schema_version: 1,
        kdf: { algorithm: 'argon2id', memory_kib: 65536, iterations: 3, parallelism: 4, salt_b64: toB64(salt) },
        wrapped_mvk: wrapKey(kek, mvk, MVK_AAD),
        wrapped_entropy: wrapKey(mvk, entropy, MNEMONIC_AAD),
        mvk_check_b64: mvkCheck(mvk),
        mnemonic_wordlist: 'english',
        mnemonic_challenge_confirmed: false,
        ...(deferChallenge ? { mnemonic_challenge_deferred: true } : {}),
      };
      if (this.loadMeta()) throw new VaultError('a vault already exists in this data directory', 'vault_exists');
      try {
        createVaultFiles(this.paths, meta);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'EEXIST') throw new VaultError('a vault already exists in this data directory', 'vault_exists');
        throw error;
      }
      this.meta = meta;
      this.openWith(new KeyRing(mvk), true);
    } finally {
      if (kek) scrub(kek);
      scrub(entropy, mvk);
    }
    this.challenge = deferChallenge ? undefined : mnemonicChallenge();
    this.passphraseResetRequired = false;
    this.touch();
    this.appendAudit('VAULT_INIT', 'user', { kdf: 'argon2id', auto_lock_minutes: this.autoLockMs / 60_000 });
  }

  private async finishLocalSetup(locale?: 'en' | 'zh'): Promise<ProfileSummary> {
    this.appendAudit('MNEMONIC_CHALLENGE_DEFERRED', 'user', {});
    const first = profilesRepo.listProfiles(this.db())[0];
    const profile = first ? toSummary(first) : await this.addProfile({
      displayName: locale==='en'?'Me':'本人', relationship: 'self', biologicalSex: 'unknown', defaultReferenceGenome: 'GRCh38',
      allowDemandMatching: false, allowAnonymousCount: false,
    }, new HashingEmbedder());
    this.measurements.start();
    return profile;
  }

  async deferMnemonicChallenge(passphrase: string): Promise<void> {
    this.requireUnlocked();
    const session = this.localSession;
    const pending = this.challenge;
    if (!pending || this.passphraseResetRequired) throw new VaultError('no recovery check can be deferred now', 'challenge_unavailable');
    // Authenticate only this decision. Do not grant access to other sensitive actions.
    const key = await this.unwrapMvk(passphrase);
    if (!key) throw new VaultError('wrong passphrase', 'wrong_passphrase');
    try {
      if (session !== this.localSession || pending !== this.challenge) throw new VaultError('vault session changed', 'profile_changed');
      checkRecoveryEnvelope(this.meta!, key);
    } finally {
      scrub(key);
    }
    await this.saveMeta({ mnemonic_challenge_deferred: true });
    if (session !== this.localSession) throw new VaultError('vault session changed', 'profile_changed');
    this.challenge = undefined;
    await this.finishLocalSetup();
  }

  /** The three words the init wizard asks for; the wrong positions are returned (empty = passed). */
  async confirmMnemonicChallenge(answers: string[]): Promise<{ ok: boolean; wrongPositions: number[] }> {
    this.requireUnlocked();
    if (!this.challenge) return { ok: this.meta?.mnemonic_challenge_confirmed ?? false, wrongPositions: [] };
    const wrongPositions = checkMnemonicChallenge(this.mnemonicInternal(), this.challenge, answers);
    if (wrongPositions.length === 0) {
      await this.saveMeta({ mnemonic_challenge_confirmed: true });
      this.challenge = undefined;
      this.appendAudit('MNEMONIC_CHALLENGE_PASSED', 'user', {});
      this.measurements.start();
    }
    return { ok: wrongPositions.length === 0, wrongPositions };
  }

  /** Unwrap the MVK with the passphrase (or read it from the OS keychain) and open the database. */
  async unlock(passphrase?: string): Promise<void> {
    if (!this.loadMeta()) throw new VaultError('the vault is not initialised', 'vault_uninitialized');
    if (this.isUnlocked()) return;
    const method = passphrase === undefined ? 'keychain' : 'passphrase';
    const mvk = passphrase === undefined ? await this.mvkFromSecretStore() : await this.unwrapMvk(passphrase);
    if (!mvk) {
      throw new VaultError(method === 'keychain' ? 'the vault key is not in the OS keychain; unlock with your passphrase' : 'wrong passphrase', method === 'keychain' ? 'keychain_empty' : 'wrong_passphrase');
    }
    this.openUnlocked(mvk, method, false);
  }

  async unlockWithMnemonic(mnemonic24Words: string, passphrase?: string): Promise<void> {
    if (!this.loadMeta()) throw new VaultError('the vault is not initialised', 'vault_uninitialized');
    if (passphrase && passphrase.length < 8) throw new VaultError('the new passphrase must be at least 8 characters', 'weak_passphrase');
    let mvk: Uint8Array;
    try {
      mvk = mvkFromMnemonic(mnemonic24Words).mvk;
    } catch (error) {
      throw new VaultError(error instanceof Error ? error.message : 'invalid recovery mnemonic', 'invalid_mnemonic');
    }
    if (mvkCheck(mvk) !== this.meta!.mvk_check_b64) {
      scrub(mvk);
      throw new VaultError('this recovery phrase belongs to a different vault', 'mnemonic_mismatch');
    }
    this.openUnlocked(mvk, 'mnemonic', !passphrase);
    if (passphrase) await this.setPassphrase(passphrase);
  }

  private openUnlocked(mvk: Uint8Array, method: 'keychain' | 'passphrase' | 'mnemonic', passphraseReset: boolean): void {
    const keyRing = new KeyRing(mvk);
    scrub(mvk);
    try {
      this.openWith(keyRing);
    } catch (error) {
      if (error instanceof VaultKeyError) throw new VaultError('the database does not match this key (was vault.db replaced?)', 'key_mismatch');
      throw error;
    }
    this.passphraseResetRequired = passphraseReset;
    this.challenge = this.meta?.mnemonic_challenge_confirmed || this.meta?.mnemonic_challenge_deferred ? undefined : mnemonicChallenge();
    this.lastActivity = this.clock().getTime();
    this.touch();
    this.appendAudit('VAULT_UNLOCK', 'user', { method, passphrase_reset_required: passphraseReset });
    if (!this.challenge) this.measurements.start();
    for (const listener of this.unlockListeners) listener();
  }

  private openWith(keyRing: KeyRing, initialize = false): void {
    this.measurements.stop();
    if (this.vaultDb) closeVaultDatabase(this.vaultDb);
    this.#session=Object.freeze({});
    if(this.keyRing)this.studies.clear();
    this.sensitiveUntil=0;
    this.keyRing?.destroy();
    this.keyRing = keyRing;
    try {
      this.vaultDb = openVaultDatabase(this.paths.vaultDb, keyRing, { initialize });
    } catch (error) {
      this.keyRing = undefined;
      this.vaultDb = undefined;
      keyRing.destroy();
      throw error;
    }
    this.activeProfileId = this.meta?.active_profile_id ?? profilesRepo.listProfiles(this.vaultDb)[0]?.profileId;
  }

  private localView?:{id:string;profileId:string;plan:LocalRowsPlan};
  private transientComparisons:LocalComparison[]=[];

  async lock(reason: 'manual' | 'auto' = 'manual'): Promise<void> {
    if (!this.isUnlocked()) return;
    this.#session=Object.freeze({});
    this.studies.clear();
    this.transientComparisons=[];
    this.localView=undefined;
    this.appendAudit(reason === 'auto' ? 'VAULT_AUTO_LOCK' : 'VAULT_LOCK', 'system', {});
    if (this.lockTimer) clearTimeout(this.lockTimer);
    this.lockTimer = undefined;
    this.sensitiveUntil = 0;
    this.challenge = undefined;
    this.passphraseResetRequired = false;
    this.measurements.stop();
    const db = this.vaultDb!;
    this.vaultDb = undefined;
    closeVaultDatabase(db);
    this.keyRing?.destroy();
    this.keyRing = undefined;
    for (const listener of this.lockListeners) listener();
  }

  /** Fresh passphrase check; valid for `sensitiveAuthMinutes`. */
  async reauthenticate(passphrase: string): Promise<void> {
    this.requireUnlocked();
    const session=this.localSession;
    const mvk = await this.unwrapMvk(passphrase);
    if (!mvk) throw new VaultError('wrong passphrase', 'wrong_passphrase');
    scrub(mvk);
    if(session!==this.localSession)throw new VaultError('the profile changed','profile_changed');
    this.sensitiveUntil = this.clock().getTime() + this.sensitiveMs;
    this.appendAudit('REAUTHENTICATED', 'user', { valid_for_seconds: this.sensitiveMs / 1000 });
  }

  /** Whether a sensitive action may proceed right now (throws otherwise). */
  assertSensitiveAuth(): void {
    this.requireSensitiveAuth();
  }

  async revealMnemonic(passphrase: string): Promise<string> {
    await this.reauthenticate(passphrase);
    this.appendAudit('MNEMONIC_REVEALED', 'user', {});
    return this.mnemonicInternal();
  }

  /** The mnemonic in the Chinese word list, for display next to the English recovery form. */
  mnemonicChinese(passphrase: string): Promise<string> {
    return this.reauthenticate(passphrase).then(() => this.mnemonicInternal('chinese_simplified'));
  }

  private mnemonicInternal(language: VaultMeta['mnemonic_wordlist'] = 'english'): string {
    const entropy = unwrapKey(this.keys.mvk, this.loadMeta()!.wrapped_entropy, MNEMONIC_AAD);
    try {
      return mnemonicFromEntropy(entropy, language);
    } finally {
      scrub(entropy);
    }
  }

  async changePassphrase(oldPassphrase: string, newPassphrase: string): Promise<void> {
    this.requireUnlocked();
    const current = await this.unwrapMvk(oldPassphrase);
    if (!current) throw new VaultError('wrong passphrase', 'wrong_passphrase');
    scrub(current);
    await this.setPassphrase(newPassphrase);
  }

  /** After a mnemonic-only unlock (the passphrase was forgotten): choose a new one without knowing the old. */
  async resetPassphrase(newPassphrase: string): Promise<void> {
    this.requireUnlocked();
    if (!this.passphraseResetRequired) throw new VaultError('the current passphrase is still valid; use changePassphrase', 'passphrase_not_reset');
    await this.setPassphrase(newPassphrase);
  }

  /** Re-wrap the MVK under a new passphrase and salt; no data is re-encrypted. */
  private async setPassphrase(passphrase: string): Promise<void> {
    if (typeof passphrase !== 'string' || passphrase.length < 8) throw new VaultError('the new passphrase must be at least 8 characters', 'weak_passphrase');
    const salt = new Uint8Array(randomBytes(32));
    const kek = await deriveKek(passphrase, salt);
    let wrapped: WrappedKey;
    try {
      wrapped = wrapKey(kek, this.keys.mvk, MVK_AAD);
    } finally {
      scrub(kek);
    }
    await this.saveMeta({ kdf: { algorithm: 'argon2id', memory_kib: 65536, iterations: 3, parallelism: 4, salt_b64: toB64(salt) }, wrapped_mvk: wrapped });
    this.passphraseResetRequired = false;
    this.appendAudit('PASSPHRASE_CHANGED', 'user', {});
  }

  private async unwrapMvk(passphrase: string): Promise<Uint8Array | undefined> {
    const meta = this.loadMeta();
    if (!meta || typeof passphrase !== 'string' || !passphrase) return undefined;
    const { memory_kib, iterations, parallelism } = meta.kdf;
    const kek = await deriveKek(passphrase, fromB64(meta.kdf.salt_b64), { memorySize: memory_kib, iterations, parallelism, hashLength: 32 });
    try {
      return unwrapKey(kek, meta.wrapped_mvk, MVK_AAD);
    } catch {
      return undefined;
    } finally {
      scrub(kek);
    }
  }

  private async mvkFromSecretStore(): Promise<Uint8Array | undefined> {
    const meta = this.loadMeta();
    if (!meta?.keychain?.enabled) return undefined;
    const stored = await this.secretStore.get().catch(() => undefined);
    if (!stored) return undefined;
    const mvk = fromB64(stored);
    if (mvk.length !== 32 || mvkCheck(mvk) !== meta.mvk_check_b64) {
      scrub(mvk);
      this.log.warn('the keychain entry does not match vault.meta.json; ignoring it');
      return undefined;
    }
    return mvk;
  }

  async enableKeychainUnlock(passphrase: string): Promise<void> {
    this.requireUnlocked();
    const check = await this.unwrapMvk(passphrase);
    if (!check) throw new VaultError('wrong passphrase', 'wrong_passphrase');
    scrub(check);
    if (!(await this.secretStore.available())) throw new VaultError('no OS keychain is available on this machine', 'keychain_unavailable');
    await this.secretStore.set(toB64(this.keys.mvk));
    await this.saveMeta({ keychain: { enabled: true, service: KEYCHAIN_SERVICE, account: KEYCHAIN_ACCOUNT } });
    this.appendAudit('KEYCHAIN_UNLOCK_ENABLED', 'user', { platform: this.secretStore.platform });
  }

  async disableKeychainUnlock(): Promise<void> {
    this.requireUnlocked();
    if (!this.meta?.keychain?.enabled) return;
    await this.secretStore.delete();
    await this.saveMeta({ keychain: { enabled: false, service: KEYCHAIN_SERVICE, account: KEYCHAIN_ACCOUNT } });
    this.appendAudit('KEYCHAIN_UNLOCK_DISABLED', 'user', {});
  }

  keychainUnlockEnabled(): boolean {
    if (!this.isUnlocked()) this.refreshLockedState();
    return this.meta?.keychain?.enabled ?? false;
  }

  // ------------------------------------------------------------------
  // Profiles
  // ------------------------------------------------------------------

  async listProfiles(): Promise<ProfileSummary[]> {
    this.requireUnlocked();
    return profilesRepo.listProfiles(this.db()).map(toSummary);
  }

  async createProfile(input: Omit<ProfileSummary, 'profileId'>): Promise<ProfileSummary> {
    return this.addProfile(input, this.embedder);
  }

  private async addProfile(input: Omit<ProfileSummary, 'profileId'>, embedder: EmbeddingProvider): Promise<ProfileSummary> {
    this.requireUnlocked();
    if (this.challenge) throw new VaultError('confirm the three recovery words before adding profiles', 'mnemonic_challenge_pending');
    const record = profilesRepo.insertProfile(this.db(), input);
    // Every profile owns exactly one Patient resource; clinical resources reference it.
    const birthDate = [record.birthYear, record.birthMonth, record.birthDay].every((v) => v !== undefined) ? `${record.birthYear}-${String(record.birthMonth).padStart(2, '0')}-${String(record.birthDay).padStart(2, '0')}` : record.birthYear !== undefined ? String(record.birthYear) : undefined;
    const patient = createPatient({
      id: `pat-${uuidv7()}`,
      ...(record.biologicalSex !== 'unknown' ? { gender: record.biologicalSex } : {}),
      ...(birthDate ? { birthDate } : {}),
      name: [{ text: record.displayName }],
      active: true,
    });
    const attestation = await this.createAttestation(record.profileId, { tier: 'Tier3', verificationMethod: 'self_reported_manual' });
    await this.storeFhirResource(embedder, record.profileId, patient, attestation.attestationId, 'Tier3');
    if (!this.activeProfileId) this.setActiveProfileId(record.profileId);
    this.appendAudit('PROFILE_CREATED', 'user', { relationship: record.relationship }, record.profileId);
    return toSummary(record);
  }

  async getProfile(profileId: string): Promise<ProfileRecord | undefined> {
    this.requireUnlocked();
    return profilesRepo.getProfile(this.db(), profileId);
  }

  async updateProfile(profileId: string, patch: profilesRepo.ProfilePatch): Promise<ProfileRecord> {
    this.requireUnlocked();
    return profilesRepo.updateProfile(this.db(), profileId, patch);
  }

  getActiveProfileId(): string {
    if (!this.activeProfileId) throw new VaultError('no profile is active — create one first', 'no_active_profile');
    return this.activeProfileId;
  }

  /** Switches the active profile immediately and persists it before a later lock or password change. */
  setActiveProfileId(profileId: string): void {
    this.requireUnlocked();
    this.requireProfile(profileId);
    if (profileId !== this.activeProfileId) {
      this.#session=Object.freeze({});
      this.studies.clear();
      this.sensitiveUntil=0;
      this.transientComparisons=[];
      this.localView=undefined;
      this.measurements.feedback.cancel();
      this.measurements.adaptation.cancel();
    }
    this.activeProfileId = profileId;
    void this.saveMeta({ active_profile_id: profileId }).catch((error) => this.log.error(`could not persist the active profile: ${String(error)}`));
  }

  // ------------------------------------------------------------------
  // Provenance
  // ------------------------------------------------------------------

  async createAttestation(profileId: string, input: AttestationInput): Promise<AttestationRecord> {
    this.requireUnlocked();
    this.requireProfile(profileId);
    if ((input.verificationMethod === 'self_reported_manual' && input.tier !== 'Tier3') ||
        (input.verificationMethod === 'original_scan_corroborated' && input.tier === 'Tier1')) {
      throw new VaultError('来源证明不能支持所选等级。', 'provenance_mismatch');
    }
    const attestationId = newAttestationId();
    const verifiedAt = now();
    this.db()
      .prepare(
        `INSERT INTO provenance_attestations (attestation_id, profile_id, provenance_tier, verification_method, issuer_name, issuer_did_or_url, raw_proof_json, verified_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(attestationId, profileId, input.tier, input.verificationMethod, input.issuerName ?? null, input.issuerDidOrUrl ?? null, input.rawProof ? JSON.stringify(input.rawProof) : null, verifiedAt);
    return {
      attestationId,
      profileId,
      provenanceTier: input.tier,
      verificationMethod: input.verificationMethod,
      ...(input.issuerName ? { issuerName: input.issuerName } : {}),
      ...(input.issuerDidOrUrl ? { issuerDidOrUrl: input.issuerDidOrUrl } : {}),
      ...(input.rawProof ? { rawProof: input.rawProof } : {}),
      verifiedAt,
    };
  }

  async getAttestation(attestationId: string): Promise<AttestationRecord | undefined> {
    this.requireUnlocked();
    const row = this.db()
      .prepare('SELECT attestation_id, profile_id, provenance_tier, verification_method, issuer_name, issuer_did_or_url, raw_proof_json, verified_at FROM provenance_attestations WHERE attestation_id = ?')
      .get(attestationId) as Record<string, unknown> | undefined;
    return row ? toAttestation(row) : undefined;
  }

  async highestProvenanceTier(profileId: string): Promise<ProvenanceTier | undefined> {
    this.requireUnlocked();
    const row = this.db()
      .prepare(
        `SELECT min(t) AS t FROM (
           SELECT CASE provenance_tier WHEN 'Tier1' THEN 1 WHEN 'Tier2' THEN 2 ELSE 3 END AS t
             FROM fhir_resources WHERE profile_id = ? AND is_deleted = 0 AND resource_type <> 'Patient'
           UNION ALL
           SELECT CASE provenance_tier WHEN 'Tier1' THEN 1 WHEN 'Tier2' THEN 2 ELSE 3 END
             FROM omics_datasets WHERE profile_id = ?
         )`,
      )
      .get(profileId, profileId) as { t: number | null };
    return row.t === null ? undefined : TIERS[row.t - 1];
  }

  // ------------------------------------------------------------------
  // FHIR & labs
  // ------------------------------------------------------------------

  async upsertFhirResource(profileId: string, fhirJson: Record<string, unknown>, attestationId: string, tier: ProvenanceTier, sourceBlobId?: string, options?: UpsertFhirOptions): Promise<string> {
    return this.storeFhirResource(this.embedder, profileId, fhirJson, attestationId, tier, sourceBlobId, options);
  }

  private async storeFhirResource(embedder: EmbeddingProvider, profileId: string, fhirJson: Record<string, unknown>, attestationId: string, tier: ProvenanceTier, sourceBlobId?: string, options?: UpsertFhirOptions): Promise<string> {
    this.requireUnlocked();
    const validation = validateFhirResource(fhirJson);
    const errors = validation.issues.filter((issue) => issue.severity === 'error');
    if (!validation.resource || errors.length) {
      throw new VaultError(`invalid FHIR ${String((fhirJson as { resourceType?: string }).resourceType ?? 'resource')}: ${errors.map((e) => `${e.path || '(root)'} ${e.message}`).join('; ')}`, 'invalid_fhir');
    }
    this.requireProfile(profileId);
    const resource = validation.resource;
    if (resource.resourceType !== 'Patient' && !this.subjectIsProfilePatient(profileId, resource)) {
      throw new VaultError(`${resource.resourceType}/${resource.id} does not reference the Patient of profile ${profileId}`, 'subject_mismatch');
    }
    const result = fhirRepo.upsertFhirResource(this.db(), {
      profileId,
      resource,
      attestationId,
      tier,
      sourceBlobId,
      extractionConfidence: options?.extractionConfidence,
      userVerified: options?.userVerified,
      effectiveDate: options?.effectiveDate,
      sex: this.profileSex(profileId),
    });
    if (!result.unchanged) {
      const [vector] = await embedder.embed([searchableTextOf(resource)]);
      if (vector) upsertEmbedding(this.db(), result.resourceUid, profileId, resource.resourceType, vector);
      this.appendAudit('FHIR_UPSERT', 'ingest', { resourceType: resource.resourceType, resourceUid: result.resourceUid, version: result.versionId, tier }, profileId);
    }
    return result.resourceUid;
  }

  /** The profile's own Patient is the only subject another resource may point at. */
  private subjectIsProfilePatient(profileId: string, resource: FhirResource): boolean {
    // validateFhirResource rejects malformed or conflicting dual references.
    const subject = ((resource.subject ?? resource.patient) as { reference?: string } | undefined)?.reference;
    if (!subject) return false;
    const [type, id] = subject.split('/');
    if (type !== 'Patient' || !id) return false;
    return Boolean(this.db().prepare(`SELECT 1 FROM fhir_resources WHERE profile_id = ? AND resource_type = 'Patient' AND fhir_id = ? AND is_deleted = 0`).get(profileId, id));
  }

  async queryFhirResources(filter: FhirQueryFilter): Promise<FhirStoredResource[]> {
    this.requireUnlocked();
    return fhirRepo.queryFhirResources(this.db(), filter);
  }

  async hybridSearch(profileId: string, query: string, topK: number): Promise<HybridSearchHit[]> {
    this.requireUnlocked();
    return hybridSearch(this.db(), { profileId, query, topK: Math.min(Math.max(topK, 1), 100), embedder: this.embedder });
  }

  async getFhirResource(resourceUid: string): Promise<FhirStoredResource | undefined> {
    this.requireUnlocked();
    return fhirRepo.getFhirResource(this.db(), resourceUid);
  }

  async listFhirResourceUids(profileId: string, resourceTypes?: string[]): Promise<string[]> {
    this.requireUnlocked();
    return fhirRepo.listFhirResourceUids(this.db(), profileId, resourceTypes);
  }

  async deleteFhirResource(resourceUid: string): Promise<void> {
    this.requireUnlocked();
    const before = fhirRepo.getFhirRow(this.db(), resourceUid);
    if (!before || before.profile_id !== this.getActiveProfileId() || before.resource_type === 'Patient') {
      throw new VaultError('找不到当前档案中的临床记录。', 'resource_not_found');
    }
    if (fhirRepo.deleteFhirResource(this.db(), resourceUid)) {
      this.appendAudit('FHIR_DELETED', 'user', { resourceUid, resourceType: before.resource_type }, before.profile_id);
    }
  }

  async countFhirResources(profileId: string, resourceTypes?: string[]): Promise<number> {
    this.requireUnlocked();
    return fhirRepo.countFhirResources(this.db(), profileId, resourceTypes);
  }

  /** Every live resource of the profile as plain FHIR JSON — the data source for Stage 1 CQL. */
  listFhirJson(profileId: string, resourceTypes?: readonly string[]): Array<{ resourceUid: string; resource: FhirResource; tier: ProvenanceTier }> {
    this.requireUnlocked();
    return fhirRepo.listFhirJson(this.db(), profileId, resourceTypes);
  }

  /** The Patient resource of a profile, the subject every clinical resource references. */
  patientResource(profileId: string): FhirResource | undefined {
    this.requireUnlocked();
    return fhirRepo.listFhirJson(this.db(), profileId, ['Patient'])[0]?.resource;
  }

  async queryLabsTrend(query: LabTrendQuery): Promise<LabTrendSeries[]> {
    this.requireUnlocked();
    const db = this.db();
    const series = db.transaction(() => labSeries(db, query, this.profileSex(query.profileId)))();
    for (const item of series) {
      if (item.unitUnverified || item.referenceSource === 'varying') continue;
      const slope = slopePerYear(item.points);
      const change = changeRatio(item.points);
      if (slope !== undefined && Number.isFinite(slope)) item.slopePerYear = slope;
      if (change !== undefined && Number.isFinite(change)) item.changeRatio = change;
    }
    return series;
  }

  // ------------------------------------------------------------------
  // Wearables
  // ------------------------------------------------------------------

  async insertWearableSamples(profileId: string, samples: WearableSampleInput[], options?: WearableWriteOptions): Promise<number> {
    this.requireUnlocked();
    this.requireProfile(profileId);
    // Every metric is stored in its canonical unit (CGM mg/dL → mmol/L, lb → kg, °F → °C, kJ → kcal …).
    const normalised = samples.map((sample) => {
      const metric = wearableByMetricType(sample.metricType);
      if (!metric) throw new VaultError(`unknown wearable metric "${String(sample.metricType)}"`, 'unknown_metric');
      const unit = sample.unit?.trim();
      if (!unit) throw new VaultError('missing wearable unit', 'unit_conversion');
      if (sample.unit === metric.unit) return sample;
      const value = tryConvertUnit(sample.valueNum, unit, metric.unit, {
        analyte: sample.metricType === 'blood_glucose_cgm' ? 'glu' : undefined,
        temperature: sample.metricType === 'skin_temp_delta' ? 'difference' : undefined,
      });
      if (value === undefined) throw new VaultError(`cannot convert ${unit} to ${metric.unit} for ${sample.metricType}`, 'unit_conversion');
      return { ...sample, valueNum: value, unit: metric.unit };
    });
    return wearablesRepo.insertWearableSamples(this.db(), profileId, normalised, options);
  }

  writeSleepIndex(profileId:string,blobId:string,rows:RecordedSleepInterval[]) {
    return sleepIndex.writeSleepIndex(this.db(),profileId,blobId,rows);
  }

  hasSleepIndex(profileId:string,blobId:string) {
    return sleepIndex.hasSleepIndex(this.db(),profileId,blobId);
  }

  readSleepIndex(profileId:string,blobId:string) {
    return sleepIndex.readSleepIndex(this.db(),profileId,blobId);
  }

  async queryWearables(query: WearableQuery): Promise<WearableAggregate[]> {
    this.requireUnlocked();
    return wearablesRepo.queryWearables(this.db(), query);
  }

  async queryWearableSeries(query: WearableSeriesQuery): Promise<WearableSeriesPoint[]> {
    this.requireUnlocked();
    return wearablesRepo.queryWearableSeries(this.db(), query);
  }

  // ------------------------------------------------------------------
  // Blob manifest
  // ------------------------------------------------------------------

  async insertBlobManifest(input: Omit<BlobRecord, 'blobId' | 'createdAt'> & { blobId?: string }): Promise<BlobRecord> {
    this.requireUnlocked();
    this.requireProfile(input.profileId);
    // A caller that derived the file key from a blob id it chose passes it in; the id must not already exist.
    if (input.blobId && (await this.getBlobManifest(input.blobId))) throw new VaultError(`blob ${input.blobId} already exists`, 'duplicate_blob');
    return blobsRepo.insertBlobManifest(this.db(), input, input.blobId);
  }

  async getBlobManifest(blobId: string): Promise<BlobRecord | undefined> {
    this.requireUnlocked();
    return blobsRepo.getBlobManifest(this.db(), blobId);
  }

  async findBlobBySha256(profileId: string, plaintextSha256: string): Promise<BlobRecord | undefined> {
    this.requireUnlocked();
    return blobsRepo.findBlobBySha256(this.db(), profileId, plaintextSha256);
  }

  async listBlobs(profileId: string, category?: BlobCategory): Promise<BlobRecord[]> {
    this.requireUnlocked();
    return blobsRepo.listBlobs(this.db(), profileId, category);
  }

  async updateBlobBackupTier(blobId: string, tier: BackupTier): Promise<void> {
    this.requireUnlocked();
    blobsRepo.updateBlobBackupTier(this.db(), blobId, tier);
  }

  async deleteBlobManifest(blobId: string): Promise<void> {
    this.requireUnlocked();
    blobsRepo.deleteBlobManifest(this.db(), blobId);
  }

  // ------------------------------------------------------------------
  // Omics metadata
  // ------------------------------------------------------------------

  async insertOmicsDataset(input: OmicsDatasetInput): Promise<OmicsDatasetRecord> {
    this.requireUnlocked();
    this.requireProfile(input.profileId);
    return omicsRepo.insertOmicsDataset(this.db(), input);
  }

  async updateOmicsDataset(datasetId: string, patch: Partial<OmicsDatasetRecord>): Promise<void> {
    this.requireUnlocked();
    omicsRepo.updateOmicsDataset(this.db(), datasetId, patch);
  }

  async getOmicsDataset(datasetId: string): Promise<OmicsDatasetRecord | undefined> {
    this.requireUnlocked();
    return omicsRepo.getOmicsDataset(this.db(), datasetId);
  }

  async listOmicsDatasets(profileId: string, modality?: OmicsModality): Promise<OmicsDatasetRecord[]> {
    this.requireUnlocked();
    return omicsRepo.listOmicsDatasets(this.db(), profileId, modality);
  }

  async upsertVariantsIndex(rows: IndexedVariantInput[]): Promise<number> {
    this.requireUnlocked();
    if (!rows.length) return 0;
    return omicsRepo.upsertVariantsIndex(this.db(), rows);
  }

  async queryVariantsIndex(query: VariantIndexQuery): Promise<IndexedVariantRecord[]> {
    this.requireUnlocked();
    return omicsRepo.queryVariantsIndex(this.db(), query);
  }

  async upsertQuantitativeFeatures(rows: QuantitativeFeatureInput[]): Promise<number> {
    this.requireUnlocked();
    if (!rows.length) return 0;
    return omicsRepo.upsertQuantitativeFeatures(this.db(), rows);
  }

  async queryQuantitativeFeatures(profileId: string, domain?: string, featureIds?: string[]): Promise<QuantitativeFeatureRecord[]> {
    this.requireUnlocked();
    return omicsRepo.queryQuantitativeFeatures(this.db(), profileId, domain, featureIds);
  }

  // ------------------------------------------------------------------
  // Ingestion jobs
  // ------------------------------------------------------------------

  async createIngestionJob(input: { profileId: string; blobId?: string; pipelineType: string }): Promise<IngestionJobRecord> {
    this.requireUnlocked();
    this.requireProfile(input.profileId);
    return jobsRepo.createIngestionJob(this.db(), input);
  }

  async updateIngestionJob(jobId: string, patch: Partial<IngestionJobRecord>, audit?: Record<string, unknown>): Promise<void> {
    this.requireUnlocked();
    jobsRepo.updateIngestionJob(this.db(), jobId, patch);
    if (patch.status === 'committed') {
      const job = jobsRepo.getIngestionJob(this.db(), jobId);
      if (job) this.appendAudit('INGEST_COMMIT', 'ingest', { jobId, pipeline: job.pipelineType, blobId: job.blobId, ...(audit ?? {}) }, job.profileId);
    }
  }

  async importFacts(profileId: string): Promise<ImportFacts> {
    this.requireUnlocked();
    this.requireProfile(profileId);
    return jobsRepo.importFacts(this.db(), profileId);
  }

  async wearableInventory(profileId: string) {
    this.requireUnlocked();
    this.requireProfile(profileId);
    return wearablesRepo.inventory(this.db(), profileId);
  }

  async reuseIngestionJob(profileId: string, blobId: string, pipelineType: string): Promise<IngestionJobRecord | undefined> {
    this.requireUnlocked();
    return jobsRepo.reuseIngestionJob(this.db(), profileId, blobId, pipelineType);
  }

  async getIngestionJob(jobId: string): Promise<IngestionJobRecord | undefined> {
    this.requireUnlocked();
    return jobsRepo.getIngestionJob(this.db(), jobId);
  }

  async listIngestionJobs(profileId: string, status?: IngestionStatus): Promise<IngestionJobRecord[]> {
    this.requireUnlocked();
    return jobsRepo.listIngestionJobs(this.db(), profileId, status);
  }

  // ------------------------------------------------------------------
  // Research
  // ------------------------------------------------------------------

  /** Current unlock session only. Persist a receipt in the encrypted DB
   * only on a separate save action. Neither raw rows nor the prompt are stored. */
  private comparisonStore(profileId:string) {
    this.requireUnlocked();
    if (profileId!==this.getActiveProfileId()) throw new VaultError('档案已切换。','profile_mismatch');
    this.requireProfile(profileId);
    const db=this.db();
    db.exec(`CREATE TABLE IF NOT EXISTS lm_saved_comparisons (
      id TEXT PRIMARY KEY, profile_id TEXT NOT NULL REFERENCES profiles(profile_id) ON DELETE CASCADE,
      created_at TEXT NOT NULL, summary_json TEXT NOT NULL
    )`);
    return db;
  }

  private personalDb(profileId:string) {
    this.requireUnlocked();
    if (profileId!==this.activeProfileId) throw new VaultError('档案已切换。','profile_mismatch');
    return this.db();
  }

  personalSheets(profileId:string) { return personalDays.list(this.personalDb(profileId),profileId); }
  personalSheet(profileId:string,id:string) { return personalDays.read(this.personalDb(profileId),profileId,id); }
  changePersonalSheet(profileId:string,change:PersonalChange) {
    return personalDays.change(this.personalDb(profileId),profileId,change);
  }

  prepareLocalRows(profileId:string,plan:LocalRowsPlan) {
    this.requireUnlocked();
    if (profileId!==this.activeProfileId) throw new VaultError('档案已切换。','profile_mismatch');
    this.localView={id:uuidv7(),profileId,plan:structuredClone(plan)};
  }

  // Passive status polling must not open the database or defer auto-lock.
  pendingLocalRows(profileId:string) {
    const current=this.localView;
    if (!current || !this.isUnlocked() || profileId!==this.activeProfileId || profileId!==current.profileId) return;
    return {id:current.id,plan:structuredClone(current.plan)};
  }

  clearLocalRows(profileId:string,id:string) {
    if (this.pendingLocalRows(profileId)?.id===id) this.localView=undefined;
  }

  noteComparison(profileId:string, summary:LocalComparison['summary']) {
    this.comparisonStore(profileId);
    const item={id:uuidv7(), createdAt:now(),saved:false,summary};
    this.transientComparisons=[item,...this.transientComparisons].slice(0,20);
    return item;
  }

  comparisons(profileId:string): LocalComparison[] {
    const db=this.comparisonStore(profileId);
    const rows=db.prepare(`SELECT id,created_at,summary_json FROM lm_saved_comparisons
      WHERE profile_id=? ORDER BY created_at DESC`).all(profileId) as Array<{id:string;created_at:string;summary_json:string}>;
    return [...this.transientComparisons,...rows.flatMap(row=>{
      const summary=parseJson<LocalComparison['summary']>(row.summary_json);
      return summary?.format==='lifemesh.paired.v1' ? [{id:row.id,createdAt:row.created_at,saved:true,summary}] : [];
    })];
  }

  keepComparison(profileId:string,id:string,keep:boolean) {
    const db=this.comparisonStore(profileId);
    const item=this.transientComparisons.find(x=>x.id===id);
    if (keep) {
      if (!item) throw new VaultError('本次比较已失效。','receipt_expired');
      db.prepare('INSERT INTO lm_saved_comparisons(id,profile_id,created_at,summary_json) VALUES(?,?,?,?)')
        .run(id,profileId,item.createdAt,JSON.stringify(item.summary));
    } else if(!item) {
      db.prepare('DELETE FROM lm_saved_comparisons WHERE profile_id=? AND id=?').run(profileId,id);
    }
    this.transientComparisons=this.transientComparisons.filter(x=>x.id!==id);
  }

  async insertResearchRun(input: Omit<ResearchRunRecord, 'runId' | 'createdAt' | 'iterationsCompleted' | 'acceptedFindingsCount' | 'rejectedFindingsCount' | 'status'>): Promise<ResearchRunRecord> {
    this.requireUnlocked();
    this.requireProfile(input.profileId);
    const { currentPhase: _phase, ...stored } = input;
    return researchRepo.insertResearchRun(this.db(), stored);
  }

  async updateResearchRun(runId: string, patch: Partial<ResearchRunRecord>): Promise<void> {
    this.requireUnlocked();
    const { currentPhase: _phase, ...stored } = patch;
    researchRepo.updateResearchRun(this.db(), runId, stored);
  }

  async getResearchRun(runId: string): Promise<ResearchRunRecord | undefined> {
    this.requireUnlocked();
    return researchRepo.getResearchRun(this.db(), runId);
  }

  async listResearchRuns(profileId: string): Promise<ResearchRunRecord[]> {
    this.requireUnlocked();
    return researchRepo.listResearchRuns(this.db(), profileId);
  }

  async insertNof1Experiment(input: Omit<Nof1ExperimentRecord, 'experimentId' | 'status'>): Promise<Nof1ExperimentRecord> {
    this.requireUnlocked();
    this.requireProfile(input.profileId);
    return researchRepo.insertNof1Experiment(this.db(), input);
  }

  async updateNof1Experiment(experimentId: string, patch: Partial<Nof1ExperimentRecord>): Promise<void> {
    this.requireUnlocked();
    researchRepo.updateNof1Experiment(this.db(), experimentId, patch);
  }

  async getNof1Experiment(experimentId: string): Promise<Nof1ExperimentRecord | undefined> {
    this.requireUnlocked();
    return researchRepo.getNof1Experiment(this.db(), experimentId);
  }

  async listNof1Experiments(profileId: string): Promise<Nof1ExperimentRecord[]> {
    this.requireUnlocked();
    return researchRepo.listNof1Experiments(this.db(), profileId);
  }

  async upsertRadarSubscription(profileId: string, watchType: RadarSubscriptionRecord['watchType'], watchKey: string): Promise<void> {
    this.requireUnlocked();
    researchRepo.upsertRadarSubscription(this.db(), profileId, watchType, watchKey);
  }

  async listRadarSubscriptions(profileId: string): Promise<RadarSubscriptionRecord[]> {
    this.requireUnlocked();
    return researchRepo.listRadarSubscriptions(this.db(), profileId);
  }

  async updateRadarSubscription(subId: string, patch: Partial<RadarSubscriptionRecord>): Promise<void> {
    this.requireUnlocked();
    researchRepo.updateRadarSubscription(this.db(), subId, patch);
  }

  async deleteRadarSubscription(subId: string): Promise<void> {
    this.requireUnlocked();
    researchRepo.deleteRadarSubscription(this.db(), subId);
  }

  // ------------------------------------------------------------------
  // Demands, matches, policy
  // ------------------------------------------------------------------

  async upsertSyncedDemand(input: Omit<SyncedDemandRecord, 'syncedAt'>): Promise<void> {
    this.requireUnlocked();
    demandsRepo.upsertSyncedDemand(this.db(), input);
  }

  async getSyncedDemand(demandId: string): Promise<SyncedDemandRecord | undefined> {
    this.requireUnlocked();
    return demandsRepo.getSyncedDemand(this.db(), demandId);
  }

  async listSyncedDemands(includeExpired = false): Promise<SyncedDemandRecord[]> {
    this.requireUnlocked();
    return demandsRepo.listSyncedDemands(this.db(), includeExpired);
  }

  async deleteSyncedDemand(demandId: string): Promise<void> {
    this.requireUnlocked();
    demandsRepo.deleteSyncedDemand(this.db(), demandId);
  }

  async upsertMatchResult(input: Omit<MatchResultRecord, 'matchUid' | 'evaluatedAt'>): Promise<MatchResultRecord> {
    this.requireUnlocked();
    return demandsRepo.upsertMatchResult(this.db(), input);
  }

  async markMatchReported(matchUid: string): Promise<void> {
    this.db().prepare('UPDATE local_match_results SET dap_reported=1 WHERE match_uid=?').run(matchUid);
  }

  async getMatchResult(profileId: string, demandId: string): Promise<MatchResultRecord | undefined> {
    this.requireUnlocked();
    return demandsRepo.getMatchResult(this.db(), profileId, demandId);
  }

  async deleteMatchResultsForDemand(demandId: string): Promise<number> {
    this.requireUnlocked();
    return demandsRepo.deleteMatchResultsForDemand(this.db(), demandId);
  }

  async listMatchResults(profileId?: string): Promise<MatchResultRecord[]> {
    this.requireUnlocked();
    return demandsRepo.listMatchResults(this.db(), profileId);
  }

  static defaultPolicy(): LocalPolicy {
    return defaultPolicy();
  }

  async readPolicy(): Promise<LocalPolicy> {
    this.requireUnlocked();
    const session = this.localSession;
    const policy = await readLocalPolicy(this.paths.policy);
    if (this.localSession !== session) throw new VaultError('档案已切换', 'profile_changed');
    return policy;
  }

  async writePolicy(policy: LocalPolicy, passphrase?: string): Promise<void> {
    this.requireUnlocked();
    const approved = validatePolicy(policy);
    const yaml = formatPolicyYaml(approved);
    if (typeof passphrase !== 'string' || !passphrase) throw new VaultError('修改研究策略需要本次口令确认', 'sensitive_reauth_required');
    const session = this.localSession;
    await this.reauthenticate(passphrase);
    if (this.localSession !== session) throw new VaultError('档案已切换', 'profile_changed');
    await writeFileAtomic(this.paths.policy, yaml);
    this.appendAudit('POLICY_UPDATED', 'user', { policy_version: approved.policy_version });
  }

  // ------------------------------------------------------------------
  // Consent grants & vouchers
  // ------------------------------------------------------------------

  async insertConsentGrant(input: ConsentGrantInput, grantId?: string): Promise<ConsentGrantRecord> {
    this.requireUnlocked();
    this.requireSensitiveAuth();
    this.requireProfile(input.profileId);
    // The id is fixed before signing when the eConsent (already signed and sealed) names it.
    const record = consentRepo.insertConsentGrant(this.db(), input, grantId);
    this.appendAudit('CONSENT_SIGNED', 'user', { grantId: record.grantId, scenario: record.scenarioType, demandId: record.demandId, recipient: record.recipientOrgId }, record.profileId);
    return record;
  }

  async updateConsentGrant(grantId: string, patch: Partial<ConsentGrantRecord>): Promise<void> {
    this.requireUnlocked();
    const before = consentRepo.getConsentGrant(this.db(), grantId);
    consentRepo.updateConsentGrant(this.db(), grantId, patch);
    if (patch.status && patch.status !== before?.status) {
      this.appendAudit(patch.status === 'revoked' ? 'CONSENT_REVOKED' : 'CONSENT_STATUS_CHANGED', 'user', { grantId, from: before?.status, to: patch.status }, before?.profileId);
    }
  }

  async getConsentGrant(grantId: string): Promise<ConsentGrantRecord | undefined> {
    this.requireUnlocked();
    return consentRepo.getConsentGrant(this.db(), grantId);
  }

  async listConsentGrants(profileId?: string, status?: ConsentGrantRecord['status'], scenarioType?: GrantScenario): Promise<ConsentGrantRecord[]> {
    this.requireUnlocked();
    return consentRepo.listConsentGrants(this.db(), profileId, status, scenarioType);
  }

  async insertVoucher(input: Omit<BlindedVoucherRecord, 'voucherId' | 'issuedAt'>): Promise<BlindedVoucherRecord> {
    this.requireUnlocked();
    return consentRepo.insertVoucher(this.db(), input);
  }

  async updateVoucher(voucherId: string, patch: Partial<BlindedVoucherRecord>): Promise<void> {
    this.requireUnlocked();
    consentRepo.updateVoucher(this.db(), voucherId, patch);
  }

  async listVouchers(profileId?: string): Promise<BlindedVoucherRecord[]> {
    this.requireUnlocked();
    return consentRepo.listVouchers(this.db(), profileId);
  }

  async voucherBalance(profileId?: string): Promise<{ unclaimedCents: number; readyCents: number; redeemedCents: number; donatedCents: number }> {
    this.requireUnlocked();
    return consentRepo.voucherBalance(this.db(), profileId);
  }

  // ------------------------------------------------------------------
  // Audit
  // ------------------------------------------------------------------

  async appendAuditEvent(eventType: string, actor: string, payload: Record<string, unknown>, profileId?: string): Promise<string> {
    this.requireUnlocked();
    return this.appendAudit(eventType, actor, payload, profileId);
  }

  async listAuditEvents(limit: number, profileId?: string): Promise<AuditEventRecord[]> {
    this.requireUnlocked();
    return auditRepo.listAuditEvents(this.db(), limit, profileId);
  }

  async verifyAuditChain(): Promise<{ ok: boolean; events: number; firstBrokenSeq?: number }> {
    this.requireUnlocked();
    return auditRepo.verifyAuditChain(this.db());
  }

  // ------------------------------------------------------------------
  // Backup & restore
  // ------------------------------------------------------------------

  /**
   * Snapshot the database, deduplicate into 4 MiB blocks and upload what the
   * target lacks. `cloud_auto` blobs always go along; `nas_only` raw omics
   * only when the target is S3 or `LIFEMESH_BACKUP_INCLUDE_NAS=1`; `local_only` never.
   */
  async exportEncryptedBackup(targetUri: string): Promise<{ snapshotSha256: string; uploadedChunks: number }> {
    this.requireSensitiveAuth();
    const target = openBackupTarget(targetUri);
    const includeNasOnly = targetUri.startsWith('s3://') || process.env.LIFEMESH_BACKUP_INCLUDE_NAS === '1';
    const rows = this.db()
      .prepare(`SELECT blob_id, encrypted_rel_path, backup_tier FROM raw_blob_manifests WHERE backup_tier <> 'local_only'`)
      .all() as Array<{ blob_id: string; encrypted_rel_path: string; backup_tier: string }>;
    const blobEntries = rows
      .filter((row) => row.backup_tier === 'cloud_auto' || (includeNasOnly && row.backup_tier === 'nas_only'))
      .map((row) => ({ blob_id: row.blob_id, rel_path: row.encrypted_rel_path }));
    const result = await exportBackup(this.db(), this.keyRing!, target, this.meta!, this.paths.tmp, { blobEntries, blobsDir: this.paths.blobs });
    await this.saveMeta({ last_sync_at: now() });
    this.appendAudit('BACKUP_EXPORTED', 'user', { target: redactUri(targetUri), snapshot_sha256: result.manifest.snapshot_sha256, uploaded_chunks: result.uploadedChunks, blobs: blobEntries.length });
    return { snapshotSha256: result.manifest.snapshot_sha256, uploadedChunks: result.uploadedChunks };
  }

  /** Latest backup on the target, without restoring anything. Manifests are sealed, so the vault must be unlocked. */
  async peekBackup(sourceUri: string): Promise<{ createdAt: string; snapshotSha256: string; blobs: number } | undefined> {
    this.requireUnlocked();
    const target = openBackupTarget(sourceUri);
    const manifest = await latestManifest(target, this.keyRing!);
    return manifest ? { createdAt: manifest.created_at, snapshotSha256: manifest.snapshot_sha256, blobs: manifest.blobs.length } : undefined;
  }

  /** Rebuild the device from a backup: the 24 words are the only secret needed. */
  async restoreFromMnemonic(mnemonic24Words: string, sourceUri: string): Promise<void> {
    if (this.isUnlocked()) await this.lock();
    const localMeta = this.loadMeta();
    let mvk: Uint8Array;
    try {
      mvk = mvkFromMnemonic(mnemonic24Words).mvk;
    } catch (error) {
      throw new VaultError(error instanceof Error ? error.message : 'invalid recovery mnemonic', 'invalid_mnemonic');
    }
    const keys = new KeyRing(mvk);
    scrub(mvk);
    let manifest: BackupManifest | undefined;
    try {
      const check = mvkCheck(keys.mvk);
      if (localMeta && localMeta.mvk_check_b64 !== check) throw new VaultError('this device already holds a different vault', 'mnemonic_mismatch');
      if (localMeta) {
        // A copied descriptor alone does not prove the existing database belongs to this backup.
        requireIdleDestination(this.paths.vaultDb);
        try {
          openVaultDatabase(this.paths.vaultDb, keys, { verifyExisting: true }).close();
        } catch {
          throw new VaultError('the existing database could not be verified. Restore in a separate directory.', 'key_mismatch');
        }
      }
      const named = sourceUri.match(/\/(manifests\/(?:[0-9a-f]{64}|latest)\.lmenc)$/)?.[1];
      const target = openBackupTarget(named ? sourceUri.slice(0, -named.length) : sourceUri);
      try {
        if (named) {
          const stored = await target.getObject(named);
          if (stored) manifest = decryptManifest(stored, keys);
        } else {
          manifest = await latestManifest(target, keys);
        }
      } catch {
        throw new VaultError('the backup could not be read. Check the location and recovery words.', 'backup_unreadable');
      }
      if (!manifest) throw new VaultError('no matching LifeMesh backup was found', 'backup_not_found');
      const parsed = VaultMetaSchema.safeParse(manifest.vault_meta);
      if (manifest.version !== 1 || !parsed.success) throw new VaultError('unsupported backup descriptor', 'backup_unreadable');
      if (parsed.data.mvk_check_b64 !== check) throw new VaultError('these recovery words do not match the backup', 'mnemonic_mismatch');
      checkRecoveryEnvelope(parsed.data, keys.mvk);
      const restoredMeta = { ...parsed.data, mnemonic_challenge_confirmed: !parsed.data.mnemonic_challenge_deferred };
      delete restoredMeta.keychain;
      const restored = await restoreBackup(target, manifest, keys, { dbPath: this.paths.vaultDb, blobsDir: this.paths.blobs, workDir: this.paths.tmp }, async (stagedDb, stagedKeys) => {
        const db = openVaultDatabase(stagedDb, stagedKeys, { readonly: true });
        try {
          db.prepare('SELECT profile_id FROM profiles LIMIT 1').get();
          db.prepare('SELECT event_hash FROM audit_event_log LIMIT 1').get();
        } finally {
          db.close();
        }
      });
      try {
        if (this.isUnlocked() || !isDeepStrictEqual(localMeta, this.loadMeta())) throw new VaultError('the recovery destination changed', 'vault_changed');
        await commitRestoredDatabase(restored.stagedDb, this.paths.vaultDb, Boolean(localMeta));
        writeVaultMeta(this.paths.vaultMeta, restoredMeta, !localMeta);
        this.meta = restoredMeta;
      } finally {
        await restored.cleanup();
      }
    } finally {
      keys.destroy();
    }
    await this.unlockWithMnemonic(mnemonic24Words);
    this.appendAudit('BACKUP_RESTORED', 'user', { snapshot_sha256: manifest.snapshot_sha256, source: redactUri(sourceUri), blobs: manifest.blobs.length });
  }
}

/** Strip credentials and query strings from a backup URI before it reaches the audit log. */
function redactUri(uri: string): string {
  return uri.replace(/^([a-z][a-z0-9+.-]*:\/\/)([^@/]+)@/i, '$1***@').replace(/\?.*$/, '');
}
