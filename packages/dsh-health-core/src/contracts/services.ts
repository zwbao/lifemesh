/**
 * The eight Cordis sub-plugins talk to each other only through these service
 * interfaces. The method blocks marked "PRD" reproduce docs/05 §2 verbatim; the
 * remaining members are what the detailed specs (docs/01–04) require of the same
 * services and are grouped by the table family they own in `vault.db`.
 */
import type {
  ConsentExecutionReceipt,
  CriterionEvidence,
  DeidentifiedPreview,
  FhirQueryFilter,
  FhirStoredResource,
  LocalPolicy,
  MatchEvaluationResult,
  OmicsModality,
  OmicsRegionQuery,
  OmicsSliceResult,
  ProfileSummary,
  ProvenanceTier,
  RedactionContext,
  Relationship,
  ResearchRunStatus,
  ScenarioType,
  SignedTreeHead,
  WearableMetricType,
} from './types.ts';
import type { Context } from '@deepseek-ai/cordis';
import type { SidecarService } from './sidecar.ts';

export interface HybridSearchHit {
  resourceUid: string;
  score: number;
  snippet: string;
}

export type VaultStatus = 'uninitialized' | 'locked' | 'unlocked';

/** Lock state, keychain flag, timers and the active profile — what the UI gate and the CLI show. */
export interface VaultStatusDetail {
  status: VaultStatus;
  dataDir: string;
  activeProfileId?: string;
  autoLockMinutes: number;
  secondsUntilLock?: number;
  keychainUnlockEnabled: boolean;
  /** Existing vault files are incomplete. Keep them intact and offer recovery. */
  recoveryIssue?: 'missing_metadata' | 'missing_database' | 'invalid_metadata';
  /** A mnemonic-only unlock happened; the user should set a new passphrase. */
  passphraseResetRequired: boolean;
  /** Only the legacy recovery wizard requires a three-word check. */
  mnemonicChallengePending: boolean;
  /** The local flow deliberately left the mnemonic unverified. */
  mnemonicChallengeDeferred?: boolean;
  /** Zero-based positions of the three words to type back while a challenge is pending. */
  mnemonicChallengePositions?: [number, number, number];
  sensitiveAuthSecondsLeft: number;
  embedder: string;
}

/** Voucher cents by state (docs/04 §6). */
export interface VoucherBalance {
  unclaimedCents: number;
  readyCents: number;
  redeemedCents: number;
  donatedCents: number;
}

/** The newest sealed backup manifest on a target, without restoring anything. */
export interface BackupPeek {
  createdAt: string;
  snapshotSha256: string;
  blobs: number;
}

export type IngestHintType = 'auto' | 'pdf' | 'image' | 'vcf' | 'cram' | 'fastq' | 'h5ad' | 'mzml' | 'apple_health' | 'wearable' | 'measurement_table';

// ---------------------------------------------------------------------------
// Vault (docs/01): profiles, FHIR, labs index, wearables, omics metadata,
// ingestion jobs, research tables, demands/matches, consent grants, vouchers,
// audit hash-chain, FTS5 + sqlite-vec hybrid search, encrypted backup.
// ---------------------------------------------------------------------------

export interface ProfileRecord extends ProfileSummary {
  birthMonth?: number;
  birthDay?: number;
  ancestrySelfReport?: string;
  ancestryInferredJson?: string;
  createdAt: string;
  updatedAt: string;
}

export interface AttestationInput {
  tier: ProvenanceTier;
  verificationMethod:
    | 'smart_on_fhir_oauth'
    | 'shc_jws_signature'
    | 'pdf_ca_digital_signature'
    | 'lab_qr_verified'
    | 'sequencing_lab_signed_manifest'
    | 'original_scan_corroborated'
    | 'wearable_signed_api'
    | 'self_reported_manual';
  issuerName?: string;
  issuerDidOrUrl?: string;
  rawProof?: Record<string, unknown>;
}

export interface AttestationRecord {
  attestationId: string;
  profileId: string;
  provenanceTier: ProvenanceTier;
  verificationMethod: AttestationInput['verificationMethod'];
  issuerName?: string;
  issuerDidOrUrl?: string;
  rawProof?: Record<string, unknown>;
  verifiedAt: string;
}

export interface UpsertFhirOptions {
  extractionConfidence?: number;
  userVerified?: boolean;
  effectiveDate?: string;
}

export interface LabTrendPoint {
  /** UI-only link to a verified same-profile PDF job. Not returned to model tools. */
  localJobId?: string;
  obsIdxId: string;
  resourceUid: string;
  loincCode?: string;
  analyteName: string;
  valueNumeric?: number;
  unitUcum?: string;
  rawValueText?: string;
  refRangeLow?: number;
  refRangeHigh?: number;
  interpretationFlag?: 'L' | 'LL' | 'N' | 'H' | 'HH' | 'A' | 'POS' | 'NEG';
  observedAt: string;
  provenanceTier: ProvenanceTier;
}

export interface LabTrendQuery {
  includeSource?: boolean;
  profileId: string;
  loincCodes?: string[];
  analyteNames?: string[];
  dateFrom?: string;
  dateTo?: string;
}

export interface LabTrendSeries {
  key: string;
  /** A common chart band is valid only if the same interval was printed for each point. */
  referenceSource?: 'printed'|'varying'|'dictionary';
  /** A single observation with missing or incompatible units, excluded from automatic comparison. */
  unitUnverified?: boolean;
  loincCode?: string;
  analyteName: string;
  unitUcum: string;
  points: LabTrendPoint[];
  /** Least-squares slope of value per 365.25 days on the SI-normalised series. */
  slopePerYear?: number;
  /** Relative change between the first and last point, when both are defined. */
  changeRatio?: number;
  refRangeLow?: number;
  refRangeHigh?: number;
}

export interface WearableSampleInput {
  metricType: WearableMetricType;
  recordedAt: string;
  windowSeconds?: number;
  valueNum: number;
  unit: string;
  sourceDevice: string;
  qualityScore?: number;
  /** Local provenance only. Copies retain their distinct source locations. */
  evidence?: WearableEvidence[];
}

export interface WearableEvidence {
  /** One-based logical record and column. XML has no column (0). */
  recordIndex: number;
  columnIndex: number;
  timePrecision: 'minute' | 'second' | 'millisecond';
  utcOffset: string;
  deviceKnown: boolean;
  sourceVersion?: string;
  method?: string;
}

export interface WearableWriteReceipt {
  added: number;
  merged: number;
  /** Incoming records in an ambiguous group, excluded from all projections. */
  conflicted: number;
  /** Previously visible records withdrawn by this batch. */
  withdrawn: number;
}

export interface WearableWriteOptions {
  countNew?: boolean;
  source?: { blobId: string; jobId: string; sourceSha256: string; reader: 'apple-health/2' | 'csv/2' };
  onReceipt?: (receipt: WearableWriteReceipt) => void;
}

export type WearableGranularity = 'hourly' | 'daily' | 'weekly';

export interface WearableQuery {
  profileId: string;
  metrics: WearableMetricType[];
  granularity: WearableGranularity;
  dateFrom?: string;
  dateTo?: string;
  sourceDevice?: string;
}

export interface WearableAggregate {
  metricType: WearableMetricType;
  sourceDevice?: string;
  bucketStart: string;
  bucketEnd: string;
  unit: string;
  count: number;
  mean: number;
  stdDev: number;
  p10: number;
  p50: number;
  p90: number;
  /** Share of expected samples in the bucket that are missing (0–1). */
  missingRate: number;
}

export type WearableSeriesGranularity = 'raw' | 'daily';

export interface WearableSeriesQuery {
  profileId: string;
  metricType: WearableMetricType;
  dateFrom?: string;
  dateTo?: string;
  granularity?: WearableSeriesGranularity;
}

export interface WearableSeriesPoint {
  recordedAt: string;
  /** Duration of a raw interval. Absent on already aggregated observations. */
  windowSeconds?: number;
  valueNum: number;
  unit: string;
  sourceDevice: string;
}

export type BlobCategory =
  | 'clinical_pdf'
  | 'clinical_image'
  | 'dicom_study'
  | 'omics_raw'
  | 'omics_index'
  | 'wearable_export'
  | 'research_artifact'
  | 'consent_receipt';

export type BackupTier = 'cloud_auto' | 'nas_only' | 'local_only';

export interface BlobRecord {
  blobId: string;
  profileId: string;
  originalFilename: string;
  mimeType: string;
  category: BlobCategory;
  plaintextSha256: string;
  plaintextSizeBytes: number;
  encryptedRelPath: string;
  chunkSizeBytes: number;
  totalChunks: number;
  cipherSuite: string;
  pairedIndexBlobId?: string;
  backupTier: BackupTier;
  createdAt: string;
}

export interface OmicsDatasetRecord {
  datasetId: string;
  profileId: string;
  omicsModality: OmicsModality;
  sampleType: string;
  collectionDate?: string;
  sequencingPlatform?: string;
  referenceGenome?: ReferenceGenomeOrNA;
  meanCoverageX?: number;
  rawFileFormat: string;
  primaryBlobId: string;
  supplementaryBlobIds?: string[];
  tiledbArrayUri?: string;
  qcMetrics?: Record<string, unknown>;
  attestationId: string;
  provenanceTier: ProvenanceTier;
  indexedStatus: 'pending' | 'indexing' | 'ready' | 'failed';
  createdAt: string;
}

export type ReferenceGenomeOrNA = 'GRCh37' | 'GRCh38' | 'T2T-CHM13' | 'N/A';

export interface OmicsDatasetInput {
  profileId: string;
  omicsModality: OmicsModality;
  sampleType: string;
  collectionDate?: string;
  sequencingPlatform?: string;
  referenceGenome?: ReferenceGenomeOrNA;
  meanCoverageX?: number;
  rawFileFormat: string;
  primaryBlobId: string;
  supplementaryBlobIds?: string[];
  tiledbArrayUri?: string;
  qcMetrics?: Record<string, unknown>;
  attestationId: string;
  provenanceTier: ProvenanceTier;
}

export type FeatureDomain =
  | 'pgs_score'
  | 'pgx_star_allele'
  | 'hla_type'
  | 'epigenetic_clock'
  | 'microbiome_taxon'
  | 'metabolite'
  | 'protein_abundance'
  | 'rna_pathway_score';

export interface QuantitativeFeatureInput {
  profileId: string;
  datasetId: string;
  featureDomain: FeatureDomain;
  featureId: string;
  featureLabel: string;
  numericValue?: number;
  categoricalValue?: string;
  unitOrScale?: string;
  metadata?: Record<string, unknown>;
}

export interface QuantitativeFeatureRecord extends QuantitativeFeatureInput {
  featureUid: string;
  metadata?: Record<string, unknown>;
  computedAt: string;
}

export type IndexedVariantInput = {
  profileId: string;
  datasetId: string;
  referenceGenome: string;
  chrom: string;
  pos: number;
  refAllele: string;
  altAllele: string;
  genotype: string;
  readDepth?: number;
  alleleBalance?: number;
  rsid?: string;
  geneSymbol?: string;
  hgvsC?: string;
  hgvsP?: string;
  consequence?: string;
  clinvarClnsig?: string;
  clinvarReviewStars?: number;
  clinvarVersionDate?: string;
  gnomadAfGlobal?: number;
  gnomadAfPopmax?: number;
  caddPhred?: number;
  isSomatic?: boolean;
  pgxGeneFlag?: boolean;
};

export type IndexedVariantRecord = IndexedVariantInput & { variantUid: string; updatedAt: string };

export interface VariantIndexQuery {
  profileId: string;
  genes?: string[];
  rsids?: string[];
  /** GRCh38 regions such as `chr7:55019017-55211628`. */
  regions?: string[];
  datasetId?: string;
  clinvarOnly?: boolean;
  limit?: number;
}

export type IngestionStatus = 'queued' | 'parsing' | 'awaiting_user_review' | 'committed' | 'failed';

export interface AppleImportCounts {
  records: number;
  unsupported: number;
  invalid: number;
  duplicates: number;
  merged: number;
  conflicted?: number;
  withdrawn?: number;
  added: number;
  metrics: number;
  truncated: boolean;
}

/** Counts only. Do not put names, timestamps, file paths, user text, lab
 * values, variant identifiers or raw diagnostic errors in this contract. */
export interface ImportFacts {
  files: {
    encryptedOriginals: number; archivedOnly: number; repeatsSkipped: number;
    reviews: number; reviewItems: number; failedAttempts: number;
    insufficientSpace: number; processing: number; waitingForDefinition: number;
  };
  labs: { indexed: number; last730Days: number; months?: string[] };
  wearables: { stored: number; metrics: number; last30Days: number; latestAppleImport?: AppleImportCounts };
  omics: {
    datasets?: number;
    collectionYears?: string[];
    undated?: number;
    features?: { total: number; microbial: number; clocks: number };
    variantIndexes: { ready: number; failed: number; pending: number; missingCoordinateMap: number };
    methylation: { tables: number; queryableSites: number };
  };
}

export interface IngestionJobRecord {
  jobId: string;
  profileId: string;
  blobId?: string;
  pipelineType: string;
  status: IngestionStatus;
  progressPct: number;
  pendingReview?: Record<string, unknown>;
  errorMessage?: string;
  createdAt: string;
  completedAt?: string;
}

export type ResearchPipelinePreset =
  | 'custom_research_md'
  | 'genomic_pgx_prs'
  | 'multiomics_cross_modal'
  | 'n_of_1_experiment'
  | 'literature_radar_sweep'
  | 'freeform_bioinformatics';

export type ResearchStatus = 'running' | 'completed' | 'aborted' | 'failed';

export interface PersonalSheet {
  format:'lifemesh.personal-days.v1';
  id:string;
  version:number;
  labels:string[];
  days:Record<string,(number|null)[]>;
}

export type PersonalChange =
  | {kind:'create';labels:string[]}
  | {kind:'extend';id:string;version:number;labels:string[]}
  | {kind:'save';id:string;version:number;day:string;values:(number|null)[]}
  | {kind:'remove';id:string;version:number;day:string}
  | {kind:'delete';id:string;version:number};

export interface LocalRowsPlan {
  metrics: WearableMetricType[];
  periods: Array<{from:string;to:string}>;
  order:'highest'|'lowest'|'latest';
  limit:number;
}

export interface LocalComparison {
  id:string;
  createdAt:string;
  saved:boolean;
  summary:import('../util/paired-history.ts').PairSummary;
}

export interface ResearchRunRecord {
  runId: string;
  profileId: string;
  title: string;
  researchMdContent: string;
  pipelinePreset: ResearchPipelinePreset;
  status: ResearchStatus;
  currentPhase?: string;
  iterationsCompleted: number;
  acceptedFindingsCount: number;
  rejectedFindingsCount: number;
  reportMarkdown?: string;
  artifactBlobId?: string;
  createdAt: string;
  completedAt?: string;
}

export type Nof1DesignType = 'AB' | 'ABA' | 'ABAB' | 'crossover' | 'stepped_wedge';
export type Nof1Status = 'draft' | 'active' | 'paused' | 'completed';

export interface Nof1ExperimentRecord {
  experimentId: string;
  profileId: string;
  title: string;
  designType: Nof1DesignType;
  intervention: Record<string, unknown>;
  primaryEndpoints: unknown[];
  status: Nof1Status;
  latestBayesianSummary?: Record<string, unknown>;
  startedAt?: string;
  endedAt?: string;
}

export type RadarWatchType = 'variant_clinvar' | 'gene_pubmed' | 'condition_trial' | 'drug_cpic' | 'biomarker_biorxiv';

export interface RadarSubscriptionRecord {
  subId: string;
  profileId: string;
  watchType: RadarWatchType;
  watchKey: string;
  lastKnownStateHash?: string;
  lastCheckedAt?: string;
  unreadAlertsCount: number;
}

export interface SyncedDemandRecord {
  demandId: string;
  manifest: Record<string, unknown>;
  merkleLeafIndex: number;
  merkleVerified: boolean;
  scenarioType: string;
  expiresAt: string;
  syncedAt: string;
}

export type PolicyVerdict = 'allowed' | 'blocked_by_local_policy';

export interface MatchResultRecord {
  /** Local-only input version, saved alongside the verdict for incremental reevaluation. */
  inputFingerprint?: string;
  matchUid: string;
  profileId: string;
  demandId: string;
  policyVerdict: PolicyVerdict;
  stage1Passed: boolean;
  stage2Executed: boolean;
  matchStatus: 'NO_MATCH' | 'PARTIAL_MATCH_ACTIONABLE' | 'HIGH_MATCH';
  matchScore: number;
  criteriaEvidence?: CriterionEvidence[];
  dapReported: boolean;
  userDismissed: boolean;
  evaluatedAt: string;
}

export type GrantScenario = ScenarioType;

export interface ConsentGrantInput {
  profileId: string;
  demandId?: string;
  scenarioType: GrantScenario;
  recipientOrgId?: string;
  status: 'active' | 'completed';
  econsent: Record<string, unknown>;
  econsentSignature: string;
  payloadSha256?: string;
  shlManifestId?: string;
  nextSyncAt?: string;
  expiresAt?: string;
}

export interface ConsentGrantRecord extends Omit<ConsentGrantInput, 'status'> {
  grantId: string;
  status: 'active' | 'completed' | 'expired' | 'revoked';
  revokedAt?: string;
  createdAt: string;
}

export type VoucherStatus = 'unclaimed' | 'ready' | 'redeemed_fiat' | 'redeemed_llm_credits' | 'donated';

export interface BlindedVoucherRecord {
  voucherId: string;
  profileId: string;
  grantId?: string;
  /** Blinded token, sealed under the vault key before it touches `vault.db`. */
  tokenCiphertext: string;
  amountUsdCents: number;
  status: VoucherStatus;
  issuedAt: string;
  redeemedAt?: string;
}

export interface AuditEventRecord {
  seqId: number;
  eventId: string;
  profileId?: string;
  eventType: string;
  actor: string;
  payload: Record<string, unknown>;
  prevEventHash: string;
  eventHash: string;
  createdAt: string;
}

export interface VaultInitResult {
  mnemonic24Words: string;
  /** Zero-based positions of the three words the UI must ask the user to type back. */
  challengePositions: [number, number, number];
}

export interface VaultKeyRing {
  /** 32-byte Master Vault Key while the vault is unlocked. */
  readonly mvk: Uint8Array;
  profileDek(profileId: string): Uint8Array;
  fileDek(profileId: string, blobId: string): Uint8Array;
  tileDbKey(profileId: string): Uint8Array;
  /** PKCS#8 DER for the vault's long-term Ed25519 signing key (eConsent at-rest provenance). */
  identitySigningKeyPkcs8(): Uint8Array;
  backupKey(): Uint8Array;
  /** Stable per-(profile, demand) pseudonym under a caller-chosen salt; never reveals the profile. */
  studyPseudonym(profileId: string, demandId: string, salt: Uint8Array): string;
}

export interface HealthVaultService {
  /** Optional on hosts predating the signed catalog reader. */
  readonly measurements?: import('./measurements.ts').MeasurementService;
  // ---- PRD ----
  unlock(passphrase?: string): Promise<void>;
  lock(): Promise<void>;
  isUnlocked(): boolean;
  listProfiles(): Promise<ProfileSummary[]>;
  createProfile(input: Omit<ProfileSummary, 'profileId'>): Promise<ProfileSummary>;
  getActiveProfileId(): string;
  setActiveProfileId(profileId: string): void;
  upsertFhirResource(
    profileId: string,
    fhirJson: Record<string, unknown>,
    attestationId: string,
    tier: ProvenanceTier,
    sourceBlobId?: string,
    options?: UpsertFhirOptions,
  ): Promise<string>;
  queryFhirResources(filter: FhirQueryFilter): Promise<FhirStoredResource[]>;
  /** The vault-owned Patient resource of a profile (ids are `pat-<uuidv7>`). */
  patientResource(profileId: string): Record<string, unknown> | undefined;
  /** Every live resource of the profile as plain FHIR JSON, with its provenance tier — the data Stage 1 runs on. */
  listFhirJson(profileId: string, resourceTypes?: readonly string[]): Array<{ resourceUid: string; resource: Record<string, unknown>; tier: ProvenanceTier }>;
  hybridSearch(profileId: string, query: string, topK: number): Promise<HybridSearchHit[]>;
  appendAuditEvent(eventType: string, actor: string, payload: Record<string, unknown>, profileId?: string): Promise<string>;
  exportEncryptedBackup(targetUri: string): Promise<{ snapshotSha256: string; uploadedChunks: number }>;
  /** The newest manifest on the target; needs the unlocked vault because manifests are sealed. */
  peekBackup(sourceUri: string): Promise<BackupPeek | undefined>;
  restoreFromMnemonic(mnemonic24Words: string, sourceUri: string): Promise<void>;

  // ---- lifecycle & keys ----
  readonly status: VaultStatus;
  readonly dataDir: string;
  statusDetail(): VaultStatusDetail;
  /** Legacy setup only. Never treat a deferred check as a successful one. */
  confirmMnemonicChallenge(answers: string[]): Promise<{ ok: boolean; wrongPositions: number[] }>;
  readonly keys: VaultKeyRing;
  init(passphrase: string): Promise<VaultInitResult>;
  /** Local UI setup. Creates a private self profile without exporting a phrase or enabling keychain unlock. */
  initLocal(passphrase: string, locale?: 'en' | 'zh'): Promise<ProfileSummary>;
  /** Explicitly postpone an unfinished legacy check after authenticating the current password. */
  deferMnemonicChallenge(passphrase: string): Promise<void>;
  unlockWithMnemonic(mnemonic24Words: string, passphrase?: string): Promise<void>;
  /** Re-authenticate for a high-sensitivity action (mnemonic view, outbound consent, key export). */
  reauthenticate(passphrase: string): Promise<void>;
  revealMnemonic(passphrase: string): Promise<string>;
  changePassphrase(oldPassphrase: string, newPassphrase: string): Promise<void>;
  /** After a mnemonic-only unlock: choose a new passphrase without knowing the old one. */
  resetPassphrase(newPassphrase: string): Promise<void>;
  /** Store the MVK in the OS keychain so day-to-day unlock needs no passphrase. */
  enableKeychainUnlock(passphrase: string): Promise<void>;
  disableKeychainUnlock(): Promise<void>;
  keychainUnlockEnabled(): boolean;
  /** Explicitly passive work may never renew the idle timer. */
  passive?<T>(callback:()=>T):T;
  touch(): void;
  on(event: 'lock' | 'unlock', listener: () => void): () => void;

  // ---- profiles ----
  getProfile(profileId: string): Promise<ProfileRecord | undefined>;
  updateProfile(profileId: string, patch: Partial<Omit<ProfileRecord, 'profileId' | 'createdAt' | 'updatedAt'>>): Promise<ProfileRecord>;

  // ---- provenance ----
  createAttestation(profileId: string, input: AttestationInput): Promise<AttestationRecord>;
  getAttestation(attestationId: string): Promise<AttestationRecord | undefined>;
  /** Highest provenance tier present for a profile's FHIR resources and omics datasets. */
  highestProvenanceTier(profileId: string): Promise<ProvenanceTier | undefined>;

  // ---- FHIR & labs ----
  getFhirResource(resourceUid: string): Promise<FhirStoredResource | undefined>;
  listFhirResourceUids(profileId: string, resourceTypes?: string[]): Promise<string[]>;
  deleteFhirResource(resourceUid: string): Promise<void>;
  countFhirResources(profileId: string, resourceTypes?: string[]): Promise<number>;
  queryLabsTrend(query: LabTrendQuery): Promise<LabTrendSeries[]>;

  // ---- wearables ----
  writeSleepIndex?(profileId:string,blobId:string,rows:RecordedSleepInterval[]):void;
  hasSleepIndex?(profileId:string,blobId:string):boolean;
  readSleepIndex?(profileId:string,blobId:string):RecordedSleepInterval[]|undefined;
  insertWearableSamples(profileId: string, samples: WearableSampleInput[], options?: WearableWriteOptions): Promise<number>;
  queryWearables(query: WearableQuery): Promise<WearableAggregate[]>;
  queryWearableSeries(query: WearableSeriesQuery): Promise<WearableSeriesPoint[]>;

  // ---- blob manifest ----
  insertBlobManifest(input: Omit<BlobRecord, 'blobId' | 'createdAt'> & { blobId?: string }): Promise<BlobRecord>;
  getBlobManifest(blobId: string): Promise<BlobRecord | undefined>;
  findBlobBySha256(profileId: string, plaintextSha256: string): Promise<BlobRecord | undefined>;
  listBlobs(profileId: string, category?: BlobCategory): Promise<BlobRecord[]>;

  // ---- omics metadata ----
  insertOmicsDataset(input: OmicsDatasetInput): Promise<OmicsDatasetRecord>;
  updateOmicsDataset(datasetId: string, patch: Partial<OmicsDatasetRecord>): Promise<void>;
  getOmicsDataset(datasetId: string): Promise<OmicsDatasetRecord | undefined>;
  listOmicsDatasets(profileId: string, modality?: OmicsModality): Promise<OmicsDatasetRecord[]>;
  upsertVariantsIndex(rows: IndexedVariantInput[]): Promise<number>;
  queryVariantsIndex(query: VariantIndexQuery): Promise<IndexedVariantRecord[]>;
  upsertQuantitativeFeatures(rows: QuantitativeFeatureInput[]): Promise<number>;
  queryQuantitativeFeatures(profileId: string, domain?: string, featureIds?: string[]): Promise<QuantitativeFeatureRecord[]>;

  // ---- ingestion jobs ----
  createIngestionJob(input: { profileId: string; blobId?: string; pipelineType: string }): Promise<IngestionJobRecord>;
  /** `audit` is merged into the single `INGEST_COMMIT` event the vault writes when a job becomes `committed`. */
  updateIngestionJob(jobId: string, patch: Partial<IngestionJobRecord>, audit?: Record<string, unknown>): Promise<void>;
  getIngestionJob(jobId: string): Promise<IngestionJobRecord | undefined>;
  importFacts?(profileId: string): Promise<ImportFacts>;
  wearableInventory?(profileId: string): Promise<Array<{ metric: WearableMetricType; count: number; latest: string }>>;
  /** Count a repeat only when that pipeline completed or has a live review. */
  reuseIngestionJob?(profileId: string, blobId: string, pipelineType: string): Promise<IngestionJobRecord | undefined>;
  listIngestionJobs(profileId: string, status?: IngestionStatus): Promise<IngestionJobRecord[]>;

  // Local comparison receipts never go through the model-facing research runs.
  /** Local UI only. No FHIR search, transferable rule, or assistant read path. */
  personalSheets?(profileId:string):Array<Omit<PersonalSheet,'days'>>;
  personalSheet?(profileId:string,id:string):PersonalSheet|undefined;
  changePersonalSheet?(profileId:string,change:PersonalChange):PersonalSheet|undefined;
  /** Opaque in-process epoch. Invalidated by unlock, lock, or any profile switch. Never serialize. */
  readonly localSession?:object;
  readonly studies?: import('./study.ts').StudyDesk;
  prepareLocalRows?(profileId:string,plan:LocalRowsPlan):void;
  pendingLocalRows?(profileId:string):{id:string;plan:LocalRowsPlan}|undefined;
  clearLocalRows?(profileId:string,id:string):void;
  noteComparison?(profileId:string, summary:LocalComparison['summary']):LocalComparison;
  comparisons?(profileId:string): LocalComparison[];
  keepComparison?(profileId:string,id:string,keep:boolean): void;

  // ---- research ----
  insertResearchRun(input: Omit<ResearchRunRecord, 'runId' | 'createdAt' | 'iterationsCompleted' | 'acceptedFindingsCount' | 'rejectedFindingsCount' | 'status'>): Promise<ResearchRunRecord>;
  updateResearchRun(runId: string, patch: Partial<ResearchRunRecord>): Promise<void>;
  getResearchRun(runId: string): Promise<ResearchRunRecord | undefined>;
  listResearchRuns(profileId: string): Promise<ResearchRunRecord[]>;
  insertNof1Experiment(input: Omit<Nof1ExperimentRecord, 'experimentId' | 'status'>): Promise<Nof1ExperimentRecord>;
  updateNof1Experiment(experimentId: string, patch: Partial<Nof1ExperimentRecord>): Promise<void>;
  getNof1Experiment(experimentId: string): Promise<Nof1ExperimentRecord | undefined>;
  listNof1Experiments(profileId: string): Promise<Nof1ExperimentRecord[]>;
  upsertRadarSubscription(profileId: string, watchType: RadarWatchType, watchKey: string): Promise<void>;
  listRadarSubscriptions(profileId: string): Promise<RadarSubscriptionRecord[]>;
  updateRadarSubscription(subId: string, patch: Partial<RadarSubscriptionRecord>): Promise<void>;
  deleteRadarSubscription(subId: string): Promise<void>;

  // ---- demands, matches, policy ----
  upsertSyncedDemand(input: Omit<SyncedDemandRecord, 'syncedAt'>): Promise<void>;
  getSyncedDemand(demandId: string): Promise<SyncedDemandRecord | undefined>;
  listSyncedDemands(includeExpired?: boolean): Promise<SyncedDemandRecord[]>;
  deleteSyncedDemand(demandId: string): Promise<void>;
  upsertMatchResult(input: Omit<MatchResultRecord, 'matchUid' | 'evaluatedAt'>): Promise<MatchResultRecord>;
  markMatchReported?(matchUid: string): Promise<void>;
  getMatchResult(profileId: string, demandId: string): Promise<MatchResultRecord | undefined>;
  listMatchResults(profileId?: string): Promise<MatchResultRecord[]>;
  /** Forget every result of one demand (it was revoked); returns how many rows went. */
  deleteMatchResultsForDemand(demandId: string): Promise<number>;
  readPolicy(): Promise<LocalPolicy>;
  writePolicy(policy: LocalPolicy, passphrase?: string): Promise<void>;

  // ---- consent grants & vouchers ----
  /** `grantId` is fixed in advance when a signed eConsent already names it; generated otherwise. */
  insertConsentGrant(input: ConsentGrantInput, grantId?: string): Promise<ConsentGrantRecord>;
  updateConsentGrant(grantId: string, patch: Partial<ConsentGrantRecord>): Promise<void>;
  getConsentGrant(grantId: string): Promise<ConsentGrantRecord | undefined>;
  listConsentGrants(profileId?: string, status?: ConsentGrantRecord['status'], scenarioType?: GrantScenario): Promise<ConsentGrantRecord[]>;
  insertVoucher(input: Omit<BlindedVoucherRecord, 'voucherId' | 'issuedAt'>): Promise<BlindedVoucherRecord>;
  updateVoucher(voucherId: string, patch: Partial<BlindedVoucherRecord>): Promise<void>;
  listVouchers(profileId?: string): Promise<BlindedVoucherRecord[]>;
  voucherBalance(profileId?: string): Promise<VoucherBalance>;

  // ---- audit ----
  listAuditEvents(limit: number, profileId?: string): Promise<AuditEventRecord[]>;
  verifyAuditChain(): Promise<{ ok: boolean; events: number; firstBrokenSeq?: number }>;
}

// ---------------------------------------------------------------------------
// Omics (docs/01 §4): .lmenc chunked AEAD, loopback range proxy, encrypted
// TileDB variant store, region slicing, omics probes, quantitative features.
// ---------------------------------------------------------------------------

export interface OmicsStoreResult {
  datasetId: string;
  blobId: string;
  provenanceTier: ProvenanceTier;
}

export interface StoreMetadata {
  sampleType: string;
  referenceGenome: ReferenceGenomeOrNA;
  pairedIndexPath?: string;
  collectionDate?: string;
  sequencingPlatform?: string;
  rawFileFormat?: string;
}

export interface RangeUrlHandle {
  url: string;
  bearerToken: string;
  dispose: () => void;
}

export type ProbeVerdict = 'PASS' | 'FAIL' | 'INDETERMINATE';

export interface QuantitativeFeatureValue {
  unitOrScale?: string;
  featureId: string;
  label: string;
  numericValue?: number;
  categoricalValue?: string;
}

export interface IndexVariantsInput {
  profileId: string;
  datasetId: string;
  blobId: string;
  indexBlobId?: string;
  referenceGenome: string;
}

export interface IndexVariantsResult {
  variantCount: number;
  highValueVariantCount: number;
  qc: Record<string, unknown>;
  tiledbArrayUri?: string;
}

export interface HealthOmicsService {
  // ---- PRD ----
  encryptAndStoreRawFile(
    profileId: string,
    localFilePath: string,
    modality: OmicsModality,
    metadata: StoreMetadata,
  ): Promise<OmicsStoreResult>;
  openLoopbackRangeUrl(profileId: string, blobId: string): Promise<RangeUrlHandle>;
  queryVariantsByRegion(query: OmicsRegionQuery): Promise<OmicsSliceResult>;
  evaluateOmicsProbes(
    profileId: string,
    probes: Record<string, unknown>,
  ): Promise<{ verdict: ProbeVerdict; evidence: Record<string, unknown> }>;
  queryQuantitativeFeatures(
    profileId: string,
    domain: string,
    featureIds?: string[],
  ): Promise<QuantitativeFeatureValue[]>;

  // ---- blob storage shared with the ingest plugin ----
  storeEncryptedBlob(input: {
    profileId: string;
    filePath: string;
    originalFilename?: string;
    mimeType: string;
    category: BlobCategory;
    backupTier?: BackupTier;
    plaintextSha256?: string;
  }): Promise<BlobRecord>;
  /** Stream a blob's plaintext in chunks; nothing is ever written to disk in the clear. */
  readBlobStream(blobId: string): AsyncIterable<Uint8Array>;
  readBlobBytes(blobId: string, maxBytes?: number): Promise<Uint8Array>;
  storeBlobBytes(profileId: string, bytes: Uint8Array, meta: { originalFilename: string; mimeType: string; category: BlobCategory }): Promise<BlobRecord>;

  // ---- variant indexing ----
  indexVariants(input: IndexVariantsInput): Promise<IndexVariantsResult>;
  /**
   * Bring a variant dataset's index up to date and wait for it (bounded by `timeoutMs`): joins a build in
   * flight, restarts one that failed or that a dead process left behind, returns at once when the index is
   * ready. Resolves with the dataset record and its final `indexedStatus`; never throws for a failed build.
   */
  ensureIndexed(datasetId: string, timeoutMs: number): Promise<OmicsDatasetRecord>;
  detectReferenceGenome(blobId: string): Promise<{ referenceGenome: ReferenceGenomeOrNA; evidence: Record<string, unknown> }>;
  /** Stage 2 of the pipeline: genotype + depth for one coordinate straight from the encrypted file. */
  queryVariantAtCoordinate(profileId: string, region: string, ref?: string, alt?: string): Promise<OmicsSliceResult>;

  // ---- integrity ----
  verifyBlobIntegrity(blobId: string): Promise<{ ok: boolean; reason?: string }>;
}

// ---------------------------------------------------------------------------
// Ingest (docs/01 §5): OCR → FHIR, wearables, SMART on FHIR, natural-language
// entry, provenance tiers, the 5-second human review queue.
// ---------------------------------------------------------------------------

export interface IngestResult {
  archiveOnly?: boolean;
  duplicate?: boolean;
  /** A mixed wearable export can include new channels alongside recognized metrics. */
  catalogCopy?: 'retained' | 'too_large' | 'failed';
  jobId: string;
  status: 'queued' | 'awaiting_user_review' | 'committed' | 'failed';
  /** Set when the file was skipped because an identical file already exists. */
  duplicateOfBlobId?: string;
}

export type IngestPipelineType =
  | 'archive'
  | 'pdf_ocr_fhir'
  | 'smart_on_fhir'
  | 'wearable_apple_health'
  | 'measurement_table'
  | 'wearable_csv'
  | 'wearable_cgm'
  | 'omics_variant'
  | 'omics_bulk'
  | 'natural_language_entry'
  | 'batch_directory';

export interface PendingReviewDraft {
  draftId: string;
  resourceType: string;
  fhirJson: Record<string, unknown>;
  /** Fields whose extraction confidence is below the 0.95 auto-commit gate or that look like outliers. */
  flaggedFields: Array<{ path: string; value: unknown; confidence: number; reason: string }>;
}

export interface IngestProgress {
  jobId: string;
  status: IngestionStatus;
  progressPct: number;
  currentStep?: string;
}

export interface RecordedSleepInterval { start:number; end:number; source:string; staged:boolean }
/** One page of an original, only for the authenticated local viewer. Character
 * positions in a text file count Unicode code points, excluding the BOM. */
export type DocumentPreview =
  | { page: number; pages: number; png: string }
  | { page: number; pages: number; text: string; encoding: 'utf-8' | 'utf-16le' | 'utf-16be';
      bytes: number; characters: number; firstCharacter: number; lastCharacter: number };
export interface HealthIngestService {
  /** In-process use only. Not a model-facing or HTTP response. */
  /** Index-only. Only explicit on-device rebuild actions may read originals. */
  missingSleepIndexes?(profileId:string):Promise<number>;
  rebuildSleepIndex?(profileId:string):Promise<number>;
  appleSleepIntervals?(profileId: string): Promise<RecordedSleepInterval[]>;
  /** Local UI only. No OCR text, share URL, decrypted file or model tool. */
  locatePdf?(profileId:string, jobId:string, term:string, start:number): Promise<{first:number;last:number;pages:number;matches:number[];unreadable:number}>;
  previewPdf?(profileId: string, jobId: string, page: number): Promise<{ page:number; pages:number; png:string }>;
  previewDocument?(profileId: string, jobId: string, page: number): Promise<DocumentPreview>;
  lookupMethylation?(profileId: string, datasetId: string, probeId: string): Promise<{ found: boolean; beta?: number }>;
  // ---- PRD ----
  ingestLocalPath(profileId: string, filePath: string, hintType: IngestHintType, options?: {sourceFilename?: string}): Promise<IngestResult>;
  commitPendingReview(jobId: string, userEditedDrafts: Array<Record<string, unknown>>, options?: { keepRemaining?: boolean }): Promise<string[]>;
  syncSmartOnFhirProvider(profileId: string, providerIssuerUrl: string): Promise<{ importedCount: number }>;

  // ---- extensions ----
  ingestDirectory(profileId: string, dirPath: string, hintType: IngestHintType): Promise<IngestResult[]>;
  getJob(jobId: string): Promise<IngestionJobRecord | undefined>;
  listJobs(profileId: string, status?: IngestionStatus): Promise<IngestionJobRecord[]>;
  listPendingReviews(profileId: string): Promise<IngestionJobRecord[]>;
  discardPendingReview(jobId: string): Promise<void>;
  onProgress(listener: (progress: IngestProgress) => void): () => void;
  /** SMART on FHIR: build the PKCE-authorisation URL the user opens in a browser. */
  beginSmartOnFhir(profileId: string, providerIssuerUrl: string, redirectPort?: number): Promise<{ authorizationUrl: string; state: string; waitForCompletion: Promise<{ importedCount: number }> }>;
  detectHintType(filePath: string, peekBytes?: Uint8Array): IngestHintType;
}

// ---------------------------------------------------------------------------
// Copilot privacy firewall (docs/02 §1.2): bidirectional pseudonymisation for
// every model call routed to a non-loopback endpoint.
// ---------------------------------------------------------------------------

export type FirewallMode = 'disabled' | 'bypass' | 'redact';

export interface FirewallStats {
  mode: FirewallMode;
  /** Requests seen since the plugin loaded. */
  requestsSeen: number;
  requestsRedacted: number;
  entitiesRedacted: number;
  activeSessionMaps: number;
  /** Requests that went out with local detectors only (Presidio sidecar unreachable). */
  degradedRequests?: number;
  /** Requests refused because redaction was unavailable and the policy is `block`. */
  blockedRequests?: number;
  /** The most recent redacted request, for the sidebar indicator. */
  lastRedaction?: {
    at: string;
    sessionId: string;
    provider: string;
    model: string;
    entityCount: number;
    entityTypes: string[];
    withheldBlocks: number;
    degraded: boolean;
  };
}

export interface ActiveModelEndpoint {
  provider: string;
  model: string;
  endpointUrl?: string;
  isLocal: boolean;
}

export interface HealthPrivacyFirewallService {
  // ---- PRD ----
  isRemoteModelEndpoint(endpointUrl: string): boolean;
  redactForSession(sessionId: string, rawText: string): Promise<RedactionContext>;
  restoreForSession(sessionId: string, modelOutputText: string): string;
  purgeSessionMap(sessionId: string): void;

  // ---- extensions ----
  readonly enabled: boolean;
  setEnabled(enabled: boolean): void;
  mode(): FirewallMode;
  stats(): FirewallStats;
  classifyActiveModel(): Promise<ActiveModelEndpoint>;
  /** Pseudonymise an arbitrary structured payload (one-shot calls, research prompts). */
  redactTexts(sessionId: string, texts: string[]): Promise<RedactionContext[]>;
  /** Hard boundary used by the `llm/stream` waterfall: throws if un-redacted text would reach a remote adapter. */
  assertRequestPassedFirewall(options: { provider?: string; sessionId?: unknown }): void;
  /** De-identify a FHIR bundle for scenario B/C delivery (HIPAA Safe Harbor + date shifting + free-text Presidio). */
  deidentifyBundle(profileId: string, resources: Record<string, unknown>[], options: { dateShiftDays?: number; studyPseudonym: string }): Promise<{
    resources: Record<string, unknown>[];
    removedIdentifierCount: number;
    replacedFreeTextSpans: Array<{ resourceIndex: number; path: string; placeholder: string }>;
  }>;
}

// ---------------------------------------------------------------------------
// Auto-Research (docs/02 §3)
// ---------------------------------------------------------------------------

export interface ResearchLogEvent {
  runId: string;
  at: string;
  phase: ResearchRunStatus['currentPhase'];
  level: 'debug' | 'info' | 'warn' | 'error';
  message: string;
  iteration?: number;
  detail?: Record<string, unknown>;
}

export interface HealthAutoResearchService {
  // ---- PRD ----
  startResearchRun(profileId: string, researchMdContent: string): Promise<{ runId: string }>;
  getResearchRunStatus(runId: string): Promise<ResearchRunStatus>;
  abortResearchRun(runId: string): Promise<void>;
  triggerLiteratureRadarSweep(profileId: string): Promise<{ alertsGenerated: number }>;
  createNof1Experiment(profileId: string, config: Record<string, unknown>): Promise<{ experimentId: string }>;
  evaluateNof1Experiment(experimentId: string): Promise<Record<string, unknown>>;

  // ---- extensions ----
  listRuns(profileId: string): Promise<ResearchRunRecord[]>;
  getRun(runId: string): Promise<ResearchRunRecord | undefined>;
  listExperimentRecords(profileId: string): Promise<Nof1ExperimentRecord[]>;
  /** Resolves when a run finishes (CLI / UI); finished runs resolve immediately. */
  wait(runId: string): Promise<{ status: ResearchRunStatus['status']; iterations: number; accepted: readonly { title: string; negative: boolean }[]; rejected: readonly unknown[] }>;
  parseResearchMd<T extends object = Record<string, unknown>>(researchMdContent: string): { ok: true; spec: T; warnings?: string[] } | { ok: false; errors: string[] };
  onLog(listener: (event: ResearchLogEvent) => void): () => void;
}

// ---------------------------------------------------------------------------
// Matcher (docs/03): demand sync + transparency-log verification, local policy
// gatekeeper, Stage 1 CQL/omics probes, Stage 2 TrialGPT semantic matching.
// ---------------------------------------------------------------------------

export interface DemandSyncStats {
  newDemands: number;
  verifiedCount: number;
  rejectedInvalidProofs: number;
  revokedRemoved: number;
}

export interface TransparencyLogCheck {
  consistent: boolean;
  treeSize: number;
  rootHash: string;
  witnessAgreements: number;
  witnessDisagreements: number;
  problems: string[];
}

export interface Opportunity {
  match: MatchResultRecord;
  manifest: Record<string, unknown>;
  shownAt?: string;
}

export interface HealthMatcherService {
  // ---- PRD ----
  syncGlobalDemands(): Promise<DemandSyncStats>;
  evaluateAllPending(profileId?: string): Promise<MatchEvaluationResult[]>;
  reloadLocalPolicy(): Promise<void>;

  // ---- extensions ----
  evaluateDemand(profileId: string, demandId: string): Promise<MatchEvaluationResult>;
  inspectDemand(demandId: string): Promise<Record<string, unknown> | undefined>;
  getPolicy(): Promise<LocalPolicy>;
  /** Verify the relay's signed tree head against third-party witnesses (split-view defence). */
  verifyLog(): Promise<TransparencyLogCheck>;
  /** Verify one manifest's Ed25519 signature and Merkle inclusion proof against a trusted STH. */
  verifyManifestProof(manifest: Record<string, unknown>, sth: SignedTreeHead, logPublicKey: Uint8Array): { ok: boolean; reason?: string };
  listOpportunities(profileId: string): Promise<Opportunity[]>;
  dismissOpportunity(profileId: string, demandId: string): Promise<void>;
  configure(relay: { baseUrl: string; ed25519PublicKey: string; witnessUrls?: string[] }): void;
}

// ---------------------------------------------------------------------------
// Privacy exchange (docs/03 §5, docs/04): anonymous counting, scenarios A–E,
// HPKE envelope delivery, SMART Health Links, blind chat, Compute-to-Data,
// blinded voucher wallet, Kill Switch.
// ---------------------------------------------------------------------------

export interface CareShlInput {
  profileId: string;
  resourceUids: string[];
  expiresHours: number;
  requirePasscode: boolean;
  label?: string;
}

export interface BlindChatRoom {
  roomToken: string;
  nickname: string;
  relayWsUrl: string;
  /** Close the local half of the session and forget its keys. */
  dispose(): void;
}

export interface WalletBalance {
  readyUsdCents: number;
  pendingUsdCents: number;
  redeemedUsdCents: number;
  voucherCount: number;
}

export interface ComputeToDataResult {
  status: 'preview_ready' | 'sent';
  preview: Array<Record<string, unknown>>;
  outputBytes: number;
  grantId?: string;
  dropId?: string;
}

export interface HealthPrivacyExchangeService {
  /** Current local consent switch. No network request and no model round trip. */
  status?(): { outboundPaused: boolean };
  // ---- PRD ----
  submitAnonymousDapCount(profileId: string, demandId: string, matchResult: MatchEvaluationResult): Promise<void>;
  buildDeidentifiedPreview(profileId: string, demandId: string): Promise<DeidentifiedPreview>;
  executeConsentGrant(profileId: string, demandId: string | null, scenarioType: ScenarioType, previewId: string): Promise<ConsentExecutionReceipt>;
  revokeConsentGrant(grantId: string): Promise<void>;
  killAllActiveGrants(profileId?: string): Promise<{ revokedCount: number }>;
  redeemBlindedVoucher(voucherId: string, payoutDestination: Record<string, unknown>): Promise<{ status: string; receiptId: string }>;

  // ---- extensions ----
  configure(network: { relayBaseUrl: string; privacyPassIssuerUrl: string; redemptionBaseUrl?: string }): void;
  /** Scenario E — a 24h (default) revocable SMART Health Link over selected resources. */
  createCareShl(input: CareShlInput): Promise<ConsentExecutionReceipt>;
  /** Scenario A — open a double-blind E2EE pre-screening chat with the trial's CRC. */
  openBlindChat(profileId: string, demandId: string): Promise<BlindChatRoom>;
  walletBalance(profileId: string): Promise<WalletBalance>;
  /** Scenario D — audit the script, run it in the no-egress sandbox, clip + noise the output locally. */
  prepareComputeToData(profileId: string, demandId: string): Promise<ComputeToDataResult>;
  sendComputeToDataResult(profileId: string, demandId: string, preview: Array<Record<string, unknown>>): Promise<ConsentExecutionReceipt>;
  /** Poll the relay for delivery acknowledgements, blinded voucher signatures and returned results. */
  reconcileDeliveries(profileId?: string): Promise<{ vouchersUnblinded: number; resultsReceived: number }>;
}

/** JSON-RPC bridge to the local Python sidecar, provided together with `healthOmics`. */
export type { SidecarService };

declare module '@deepseek-ai/cordis' {
  interface Context {
    // The eight LifeMesh services (docs/05 §2), provided by the sub-plugins.
    healthVault: HealthVaultService;
    healthOmics: HealthOmicsService;
    healthSidecar: SidecarService;
    healthIngest: HealthIngestService;
    healthFirewall: HealthPrivacyFirewallService;
    healthResearch: HealthAutoResearchService;
    healthMatcher: HealthMatcherService;
    healthPrivacy: HealthPrivacyExchangeService;
  }
}
