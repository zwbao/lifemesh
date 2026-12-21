/**
 * `PrivacyExchangeService` — the device side of the five consent scenarios (docs/04) behind the
 * `healthPrivacy` contract (docs/05 §2).
 *
 * Nothing leaves the device without a local decision the user can see: a de-identified preview that
 * is sealed byte-for-byte as shown, a re-authenticated eConsent, a SMART Health Link the user asked
 * for, a Compute-to-Data preview the user confirmed, or one of the six anonymous counting buckets.
 * The Kill Switch revokes every grant, tells the relay, and pauses all outbound traffic.
 */
import { randomUUID } from 'node:crypto';
import { mkdir, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { xchacha20poly1305 } from '@noble/ciphers/chacha.js';
import { sha256 } from '@noble/hashes/sha2.js';
import { tierMeets } from '@lifemesh/dsh-health-core/contracts';
import { activeSession, authorizeDemand, digestOf, rehearsalFor, type LocalRehearsal } from './access.ts';
import { ToolFailure } from '@lifemesh/dsh-health-core/host';
import type { DataPaths } from '@lifemesh/dsh-health-core/host';
import type {
  BlindChatRoom,
  CareShlInput,
  ComputeToDataResult,
  ConsentExecutionReceipt,
  DeidentifiedPreview,
  DemandManifest,
  HealthOmicsService,
  HealthPrivacyExchangeService,
  HealthPrivacyFirewallService,
  HealthVaultService,
  MatchEvaluationResult,
  RequestedDataSchema,
  ScenarioType,
  SidecarService,
  WalletBalance,
} from '@lifemesh/dsh-health-core/contracts';
import { newGrantId, prefixedUuid } from '@lifemesh/dsh-health-core/util';
import { createShlLink, encryptShlFile, fromBase64Url, generateHpkeKeyPair, generateShlKey, generateShlPasscode, hkdfSha256, openDrop, sealDrop, shlViewerUrl, toBase64Url, toHex, utf8, zeroize, type HpkeEnvelope } from '@lifemesh/dsh-health-core/crypto';
import { blindVoucherSecret, isVoucherDenomination, newVoucherSecret, unblindVoucher, voucherKeyPairFromPublic, type BlindedVoucherRequest, type BlindedVoucherToken } from '@lifemesh/dsh-health-core/crypto/blind-voucher';
import { DELIVERY_FORMAT, buildDeliveryPayload, checkResource, randomDateShift, type DeliveryPayload, type PayloadDeps } from './deidentify.ts';
import { CountingScheduler, silentLogger, type PrivacyLogger } from './counting.ts';
import { openBlindChat, type BlindChatSession } from './chat.ts';
import { C2D_DEFAULT_EPSILON, C2D_MAX_OUTPUT_BYTES, checkOutputBoundary, laplaceSample, privatizeRows, verifyComputePackage } from './c2d.ts';
import { ECONSENT_VERSION, econsentSignerPublicKey, econsentSignerSeed, signEconsent, stableJson, type ConsentedScope, type EConsentDocument, type UnsignedEConsent } from './econsent.ts';
import { RelayClient, RelayClientError } from './relay-client.ts';
import { SEALED_IDS, type C2dRecord, type DropRecord, type PendingVoucherRecord, type PreviewRecord, type PrivacyStateStore, type ShlRecord, type SubscriptionRecord } from './store.ts';

export const GENOMIC_RISK_PHRASE = 'I UNDERSTAND GENOMIC RISK';
/** docs/04 §4.2: ciphertext that is not collected is burned after 48 hours. */
const DROP_TTL_HOURS = 48;
const VOUCHER_TOKEN_INFO = 'lifemesh:voucher-token:v1';
/** Salt of the study pseudonym: fixed per (profile, demand), so every push of one subscription is the same participant. */
const PSEUDONYM_SALT = new Uint8Array([0x4c, 0x4d]);
/** A drop record that long after delivery is housekeeping only: returns are burned on the relay after 48 h. */
const DROP_RECORD_RETENTION_MS = 7 * 86_400_000;

export interface PrivacyOptions {
  previewTtlMinutes: number;
  requireReauth: boolean;
  reauthWindowSeconds: number;
  shlTrialHours: number;
  shlTrialMaxReads: number;
  shlCareHours: number;
  shlCareMaxReads: number;
  c2dEpsilon: number;
  maxRawOmicsBytes: number;
  c2dTimeoutMs: number;
  c2dMemoryBytes: number;
}

export const DEFAULT_PRIVACY_OPTIONS: PrivacyOptions = {
  previewTtlMinutes: 30,
  requireReauth: true,
  reauthWindowSeconds: 300,
  shlTrialHours: 14 * 24,
  shlTrialMaxReads: 5,
  shlCareHours: 24,
  shlCareMaxReads: 3,
  c2dEpsilon: C2D_DEFAULT_EPSILON,
  maxRawOmicsBytes: 192 * 1024 * 1024,
  c2dTimeoutMs: 300_000,
  c2dMemoryBytes: 2 * 1024 ** 3,
};

export interface PrivacyNetwork {
  relayBaseUrl: string;
  privacyPassIssuerUrl: string;
  redemptionBaseUrl?: string;
  dapLeaderUrl?: string;
  dapHelperUrl?: string;
}

/** What the zero-egress sandbox returns for one script run (the autoresearch `ScriptSandbox` shape). */
export interface SandboxRun {
  ok: boolean;
  audit: { ok: boolean; violations: Array<{ rule: string }> };
  exitCode: number | null;
  outputs: Record<string, unknown>;
  isolation: { backend: string };
  fileEnforcement: string;
  error?: string;
  stderr?: string;
}

export interface PrivacyServiceDeps {
  vault: HealthVaultService;
  rehearsal?: LocalRehearsal;
  omics: PayloadDeps['omics'];
  /** Safe Harbor + Presidio; required for scenario B/C previews, deliveries and the Compute-to-Data view. */
  firewall: PayloadDeps['firewall'] | undefined;
  store: PrivacyStateStore;
  paths: DataPaths;
  logger?: PrivacyLogger;
  now?: () => Date;
  fetchImpl?: typeof fetch;
  sidecar?: Pick<SidecarService, 'call' | 'interpreterPath' | 'isRunning'>;
  /** The sandbox runner; defaults to the autoresearch `ScriptSandbox`. Tests inject a fake. */
  sandbox?: { run(request: { script: string; runDir: string; signal?: AbortSignal }): Promise<SandboxRun> };
}

export interface ConsentExtras {
  /** Required when the preview flagged `requiresGenomicRiskConfirmation`. */
  genomicRiskConfirmation?: string;
  /** Scenario A: contact details the user chose to attach. */
  contact?: { phone?: string; email?: string };
  /** An explicit nonempty selection for the final referral preview. */
  resourceUids?: string[];
}

/** The local UI reviews the final object before opening one single-use confirmation. */
export interface Approval {
  action: 'consent' | 'compute' | 'care' | 'show' | 'redeem' | 'resume';
  target: string;
  payout?: { type: string; target: string };
}

export interface ReplacedSpan {
  resourceIndex: number;
  path: string;
  placeholder: string;
}

export interface DeidentifiedPreviewDetail extends DeidentifiedPreview {
  followUp?: { metrics: string[]; everyDays: number; totalDays: number; retentionDays: number };
  scenarioType: ScenarioType;
  demandId: string;
  profileId: string;
  dateShiftDays: number;
  studyPseudonym: string;
  replacedFreeTextSpans: ReplacedSpan[];
  incentiveUsdCents: number;
  orgName: string;
  /** Scenario A shares identifiable records by the patient's own choice. */
  identifiable: boolean;
  resourceUids: string[];
  expiresAt: string;
  /** `presidio` when the sidecar's NER ran over free text; `local-detectors` when it could not (review every highlighted span). */
  redactionEngine: 'presidio' | 'local-detectors' | 'unverified' | 'none';
}

export interface GrantDetail {
  grantId: string;
  profileId: string;
  demandId: string | null;
  scenarioType: ScenarioType;
  status: string;
  recipientOrgId?: string;
  createdAt: string;
  expiresAt?: string;
  nextSyncAt?: string;
  revokedAt?: string;
  shlManifestId?: string;
  payloadSha256?: string;
  dropIds: string[];
  incentiveUsdCents: number;
}

export interface VoucherDetail {
  voucherId: string;
  grantId?: string;
  amountUsdCents: number;
  status: string;
  issuedAt: string;
  redeemedAt?: string;
}

export interface ChatEvent {
  roomToken: string;
  text: string;
  at: string;
  self: boolean;
}

export interface ReconcileReport {
  vouchersUnblinded: number;
  resultsReceived: number;
  subscriptionsPushed: number;
  revokesDelivered: number;
  problems: string[];
}

export interface CountingStatusView {
  queueLength: number;
  usedEpochs: number[];
  submitted: number;
  failed: number;
  lastError: string | null;
  epoch: number;
  epochSeconds: number;
  epochStartedAt: string;
  nextEpochAt: string;
  reportedThisEpoch: boolean;
  paused: boolean;
}

// These commitments stay in the local sealed consent record. They are not identifiers sent to the relay.
const fixedPayloadDigest = (payload: DeliveryPayload) => digestOf([payload.fhir, payload.omics]);
function samePreview(stored: { manifestDigest?: string }, manifest: DemandManifest): void {
  if (stored.manifestDigest !== digestOf(manifest)) throw new ToolFailure('研究范围或接收方发生变化，需重新预览并授权。', 'preview_mismatch');
}

type GrantRecord = Awaited<ReturnType<HealthVaultService['getConsentGrant']>> & { grantId: string; profileId: string };

export class PrivacyExchangeService implements HealthPrivacyExchangeService {
  private readonly now: () => Date;
  private readonly logger: PrivacyLogger;
  private readonly fetchImpl: typeof fetch;
  private network: PrivacyNetwork;
  private client: RelayClient;
  private readonly counting: CountingScheduler;
  private readonly chats = new Map<string, BlindChatSession>();
  private readonly rehearsal?: LocalRehearsal;
  private session?: object;
  private sessionId = randomUUID() as string;
  private auth?: { sessionId: string; approvalDigest: string; until: number };
  private killing = false;
  private readonly revoking = new Set<string>();
  private reconcileInflight?: { sessionId: string; result: Promise<ReconcileReport> };
  private readonly transferring = new Set<string>();
  options: PrivacyOptions;

  readonly deps: PrivacyServiceDeps;

  constructor(
    deps: PrivacyServiceDeps,
    network: PrivacyNetwork,
    options: Partial<PrivacyOptions> = {},
  ) {
    this.deps = deps;
    this.now = deps.now ?? (() => new Date());
    this.logger = deps.logger ?? silentLogger;
    this.fetchImpl = deps.fetchImpl ?? fetch;
    this.options = { ...DEFAULT_PRIVACY_OPTIONS, ...options, requireReauth: true };
    this.rehearsal = rehearsalFor(deps.vault, deps.rehearsal);
    this.network = { ...network, privacyPassIssuerUrl: network.privacyPassIssuerUrl || network.relayBaseUrl };
    this.client = new RelayClient(this.network.relayBaseUrl, this.fetchImpl);
    this.counting = new CountingScheduler({ vault: deps.vault, rehearsal: this.rehearsal, store: deps.store, issuerUrl: this.network.privacyPassIssuerUrl, logger: this.logger, now: this.now, fetchImpl: this.fetchImpl, leaderUrl: network.dapLeaderUrl, helperUrl: network.dapHelperUrl });
  }

  // ---- configuration & state -------------------------------------------------------------------------------

  configure(network: PrivacyNetwork): void {
    this.invalidateSession();
    this.network = { ...this.network, ...network, privacyPassIssuerUrl: network.privacyPassIssuerUrl || this.network.privacyPassIssuerUrl };
    this.client = new RelayClient(this.network.relayBaseUrl, this.fetchImpl);
    this.counting.configure({ issuerUrl: this.network.privacyPassIssuerUrl, leaderUrl: this.network.dapLeaderUrl, helperUrl: this.network.dapHelperUrl });
  }

  get relayUrl(): string {
    return this.network.relayBaseUrl;
  }

  status(): { rehearsal: boolean; pendingRevokes: number; relayUrl: string; unlocked: boolean; outboundPaused: boolean; killedAt: string | null; reauthRequired: boolean; reauthWindowOpen: boolean; firewallReady: boolean; counting: CountingStatusView; openChats: number } {
    return {
      relayUrl: this.network.relayBaseUrl,
      rehearsal: !!this.rehearsal && this.rehearsal.relay === this.relayUrl,
      pendingRevokes: this.deps.vault.isUnlocked() ? this.store.current.pendingRevokes.length : 0,
      unlocked: this.deps.vault.isUnlocked(),
      outboundPaused: this.store.current.outboundPaused,
      killedAt: this.deps.vault.isUnlocked() ? this.store.current.killedAt ?? null : null,
      reauthRequired: true,
      reauthWindowOpen: this.reauthOpen(),
      firewallReady: !!this.deps.firewall,
      counting: this.counting.status(),
      openChats: this.chatSessions().length,
    };
  }

  async authorizeConsent(passphrase: string, approval?: Approval): Promise<{ ok: true; validUntil: string }> {
    this.forgetReauth();
    this.requireVault();
    const profileId = this.deps.vault.getActiveProfileId();
    const sessionId = this.capture(profileId);
    if (!approval?.target || typeof approval.target !== 'string' ||
        !['consent', 'compute', 'care', 'show', 'redeem', 'resume'].includes(approval.action)) {
      throw new ToolFailure('请先选择待确认的操作。', 'missing_approval');
    }
    if (approval.action !== 'resume') this.assertOutboundAllowed();
    const approvalDigest = digestOf(approval);
    await this.deps.vault.reauthenticate(passphrase);
    this.assertCurrent(profileId, sessionId);
    const until = this.now().getTime() + Math.min(300, this.options.reauthWindowSeconds) * 1000;
    this.auth = { sessionId, approvalDigest, until };
    return { ok: true, validUntil: new Date(until).toISOString() };
  }

  /** Replace the zero-egress runner (tests inject a fake; a deployment may hand in a container runtime). */
  setSandbox(sandbox: PrivacyServiceDeps['sandbox']): void {
    this.deps.sandbox = sandbox;
  }

  forgetReauth(): void {
    this.auth = undefined;
  }

  // ---- anonymous counting (docs/03 §5) ----------------------------------------------------------------------

  async submitAnonymousDapCount(profileId: string, demandId: string, matchResult: MatchEvaluationResult): Promise<void> {
    if (!await this.counting.enqueue(profileId, demandId, matchResult)) return;
    const result = await this.counting.pump();
    if (result.error) this.logger.warn('counting deferred', { error: result.error });
  }

  async pumpCounting(): Promise<CountingStatusView> {
    await this.counting.pump();
    return this.counting.status();
  }

  countingStatus(): CountingStatusView {
    return this.counting.status();
  }

  // ---- previews (docs/04 §1.3, §2) --------------------------------------------------------------------------

  async buildDeidentifiedPreview(profileId: string, demandId: string, selection: ConsentExtras = {}): Promise<DeidentifiedPreviewDetail> {
    const sessionId = this.capture(profileId);
    selection = structuredClone(selection);
    const { manifest, policyDigest } = await this.demand(profileId, demandId);
    const scenario = manifest.scenario_type as ScenarioType;
    if (scenario === 'D_compute') throw new ToolFailure('A Compute-to-Data demand sends no records; use prepareComputeToData to audit and run the script instead.', 'wrong_scenario');
    const schema = manifest.requested_data_schema;
    const identifiable = schema.deidentification_preset === 'patient_initiated_identifiable_trial';
    if (identifiable !== (scenario === 'A_trial')) throw new ToolFailure('Identifiable delivery is only available for scenario A (patient-initiated trial contact).', 'wrong_scenario');

    const now = this.now();
    const previewId = prefixedUuid('prv');
    if (scenario === 'C_longitudinal') {
      const schedule = schema.longitudinal_schedule;
      if (!schema.wearable_metrics?.length || !Number.isSafeInteger(schedule?.interval_days) || !Number.isSafeInteger(schedule?.total_duration_days) ||
          !(schedule!.interval_days! > 0) || !(schedule!.total_duration_days! > 0)) throw new ToolFailure('随访需要明确的指标、周期和总时长。', 'missing_window');
    }
    const dateShiftDays = randomDateShift();
    const studyPseudonym = this.studyPseudonym(profileId, demandId);
    let record: PreviewRecord;
    let removed = { fhir: 0, omics: 0 };
    let spans: ReplacedSpan[] = [];
    let payload: DeliveryPayload;
    let resourceUids: string[] = [];
    let omicsSlicePreview: string | undefined;
    let redactionEngine: DeidentifiedPreviewDetail['redactionEngine'] = 'none';
    const sourceRevision = identifiable ? undefined : this.deps.vault.measurements?.inputRevision(profileId);
    if (identifiable) {
      const types = schema.fhir_resource_types;
      if (!types?.length) throw new ToolFailure('试验未指定可分享的病历类型。', 'nothing_to_share');
      const requested = this.deps.vault.listFhirJson(profileId, types).filter(item => types.includes(String(item.resource.resourceType)) &&
        tierMeets(item.tier, manifest.min_provenance_tier));
      resourceUids = selection.resourceUids ?? requested.map(item => item.resourceUid);
      const entry = await this.chosenRecords(profileId, resourceUids, manifest);
      const { phone, email } = selection.contact ?? {};
      if (phone || email) {
        if ((phone && typeof phone !== 'string') || (email && typeof email !== 'string')) throw new ToolFailure('联系方式无效。', 'invalid_body');
        entry.push({ resource: { resourceType: 'RelatedPerson', id: 'contact-' + randomUUID().slice(0, 8),
          patient: { reference: 'Patient/' + String(this.deps.vault.patientResource(profileId)?.id) },
          relationship: [{ text: '患者本人（自愿提供的联系方式）' }],
          telecom: [...(phone ? [{ system: 'phone', value: phone, use: 'mobile' }] : []), ...(email ? [{ system: 'email', value: email }] : [])] } });
      }
      payload = { format: DELIVERY_FORMAT, study_pseudonym: studyPseudonym, generated_at: now.toISOString(),
        fhir: { resourceType: 'Bundle', type: 'collection', entry }, omics: null, wearables: null };
    } else {
      if (!this.deps.firewall) throw new ToolFailure('The privacy firewall (dsh-health-copilot) is required to de-identify a delivery.', 'firewall_unavailable');
      const built = await buildDeliveryPayload(profileId, manifest, { vault: this.deps.vault, omics: this.deps.omics, firewall: this.deps.firewall }, { dateShiftDays, studyPseudonym, now, ...(scenario === 'C_longitudinal' ? { window: this.subscriptionWindow(schema.longitudinal_schedule?.interval_days ?? 7, now) } : {}), maxRawOmicsBytes: this.options.maxRawOmicsBytes });
      payload = built.payload;
      // Engine availability alone cannot attest which detector processed each field.
      redactionEngine = this.deps.sidecar ? 'unverified' : 'local-detectors';
      removed = built.removedIdentifierCount;
      spans = built.replacedFreeTextSpans;
      omicsSlicePreview = payload.omics?.vcf ?? (payload.omics?.features ? stableJson(payload.omics.features) : undefined);
    }
    this.assertCurrent(profileId, sessionId);
    record = { sessionId, sourceRevision, policyDigest, manifestDigest: digestOf(manifest), previewId, profileId, demandId, scenarioType: scenario, createdAt: now.toISOString(), expiresAt: new Date(now.getTime() + this.options.previewTtlMinutes * 60_000).toISOString(), dateShiftDays, studyPseudonym, payloadJson: stableJson(payload), resourceUids };
    await this.store.put(SEALED_IDS.preview(previewId), record);
    await this.sweepPreviews();
    this.assertCurrent(profileId, sessionId);
    const incentive = manifest.value_proposition.economic_incentive;
    return {
      previewId,
      humanSummary: this.humanSummary(payload, removed, dateShiftDays, identifiable, redactionEngine),
      ...(scenario === 'C_longitudinal' ? { followUp: {
        metrics: schema.wearable_metrics ?? [], everyDays: schema.longitudinal_schedule?.interval_days ?? 7,
        totalDays: Math.min(schema.retention_days, schema.longitudinal_schedule?.total_duration_days ?? schema.retention_days),
        retentionDays: schema.retention_days,
      } } : {}),
      exactPayloadJson: record.payloadJson,
      ...(omicsSlicePreview ? { omicsSlicePreview } : {}),
      removedIdentifierCount: removed,
      requiresGenomicRiskConfirmation: schema.omics_slice_spec?.mode === 'full_raw_omics_explicit',
      scenarioType: scenario,
      demandId,
      profileId,
      dateShiftDays,
      studyPseudonym,
      replacedFreeTextSpans: spans,
      incentiveUsdCents: incentive.enabled ? (incentive.per_participant_usd_cents ?? 0) : 0,
      orgName: manifest.publisher.org_name,
      identifiable: identifiable || !!payload.omics?.raw,
      resourceUids,
      expiresAt: record.expiresAt,
      redactionEngine,
    };
  }

  // ---- consent execution ------------------------------------------------------------------------------------

  async executeConsentGrant(profileId: string, demandId: string | null, scenarioType: ScenarioType, previewId: string, extras: ConsentExtras = {}): Promise<ConsentExecutionReceipt> {
    this.assertOutboundAllowed();
    this.capture(profileId);
    extras = structuredClone(extras);
    if (!demandId) throw new ToolFailure('需要已核实的研究需求。', 'missing_demand');
    if (!previewId || scenarioType === 'D_compute' || scenarioType === 'E_care_share') throw new ToolFailure('请先确认此操作的完整预览。', 'wrong_scenario');
    const record = await this.preview(previewId, profileId, demandId);
    const { manifest } = await this.demand(profileId, demandId, record);
    if (scenarioType !== manifest.scenario_type || record.scenarioType !== scenarioType ||
        extras.contact || (extras.resourceUids !== undefined && stableJson(extras.resourceUids) !== stableJson(record.resourceUids))) {
      throw new ToolFailure('选择或联系方式变化后需重新预览。', 'preview_mismatch');
    }
    if (manifest.requested_data_schema.omics_slice_spec?.mode === 'full_raw_omics_explicit' && extras.genomicRiskConfirmation !== GENOMIC_RISK_PHRASE) {
      throw new ToolFailure('缺少全量基因组披露确认。', 'genomic_risk_confirmation_required');
    }
    if (scenarioType === 'A_trial') {
      if (!extras.resourceUids?.length) throw new ToolFailure('请明确勾选转介病历。', 'empty_shl');
      return this.#createShlForResources(record, manifest);
    }
    await this.spendPreview(SEALED_IDS.preview(previewId), { action: 'consent', target: previewId });
    return this.#executeDelivery(profileId, manifest, record, extras);
  }

  private queueRevoke(kind: 'shl' | 'drop', id: string): void {
    const queue = this.store.current.pendingRevokes;
    if (!queue.some(item => item.kind === kind && item.id === id)) queue.push({ kind, id, since: this.now().toISOString() });
  }

  private async stopGrant(grant: GrantRecord): Promise<void> {
    const { grantId } = grant;
    this.store.remove(SEALED_IDS.subscription(grantId));
    if (grant.shlManifestId) this.queueRevoke('shl', grant.shlManifestId);
    for (const id of this.store.current.grantDrops[grantId] ?? []) this.queueRevoke('drop', id);
    if (grant.status !== 'revoked') {
      await this.deps.vault.updateConsentGrant(grantId, { status: 'revoked', revokedAt: this.now().toISOString() });
    }
  }

  private async notifyStoppedGrant(grant: GrantRecord): Promise<void> {
    const { grantId } = grant;
    const problems = [];
    if (grant.shlManifestId) problems.push(...await this.remoteRevoke('shl', grant.shlManifestId));
    const ids = this.store.current.grantDrops[grantId] ?? [];
    for (const id of ids) problems.push(...await this.remoteRevoke('drop', id));
    const relayNotified = (!!grant.shlManifestId || ids.length > 0) && !problems.length;
    await this.deps.vault.appendAuditEvent('CONSENT_REVOCATION_SYNCED', 'privacy', { grantId, relayNotified }, grant.profileId);
  }

  async revokeConsentGrant(grantId: string): Promise<void> {
    this.requireVault();
    const profileId = this.deps.vault.getActiveProfileId();
    const session = this.deps.vault.localSession;
    this.revoking.add(grantId);
    try {
      const grant = await this.deps.vault.getConsentGrant(grantId);
      if (!grant || grant.profileId !== profileId || session !== this.deps.vault.localSession || this.deps.vault.getActiveProfileId() !== profileId) {
        throw new ToolFailure('当前档案没有此授权。', 'grant_not_found');
      }
      this.invalidateSession();
      await this.stopGrant(grant);
      await this.store.save();
      await this.notifyStoppedGrant(grant);
      await this.store.save();
    } finally {
      this.revoking.delete(grantId);
    }
  }

  async killAllActiveGrants(profileId?: string): Promise<{ revokedCount: number }> {
    this.requireVault();
    if (profileId && this.deps.vault.getActiveProfileId() !== profileId) throw new ToolFailure('档案已切换。', 'profile_changed');
    if (this.killing) throw new ToolFailure('正在暂停外发。', 'outbound_paused');
    this.killing = true;
    const state = this.store.current;
    state.outboundPaused = true;
    state.killedAt = this.now().toISOString();
    const chatsClosed = this.chats.size;
    const cleared = state.counting.queue.length;
    state.counting.queue = [];
    this.invalidateSession();
    try {
      // Persist pause before the first relay request. Even a failed state
      // write must not prevent local revocation in the vault.
      let failed = false;
      await this.store.save().catch(() => { failed = true; });
      const stopped = [];
      const grants = await this.deps.vault.listConsentGrants(profileId);
      for (const grant of grants) {
        if (grant.status !== 'active' && !(grant.status === 'completed' && state.grantDrops[grant.grantId]?.length)) continue;
        try {
          await this.stopGrant(grant);
          stopped.push(grant);
        } catch {
          failed = true;
        }
      }
      await this.store.save().catch(() => { failed = true; });
      await this.deps.vault.appendAuditEvent('KILL_SWITCH', 'privacy', { revokedCount: stopped.length, queueCleared: cleared, chatsClosed, failed }, profileId);
      for (const grant of stopped) await this.notifyStoppedGrant(grant);
      await this.store.save();
      if (failed) throw new ToolFailure('外发已暂停，部分撤销尚未确认。', 'revocation_incomplete');
      return { revokedCount: stopped.length };
    } finally {
      this.killing = false;
    }
  }

  async resumeOutbound(): Promise<void> {
    this.requireVault();
    const state = this.store.current;
    if (!state.outboundPaused) return;
    if (this.killing || state.damaged) throw new ToolFailure('交换账本不可用，保持暂停。', 'outbound_paused');
    this.consume({ action: 'resume', target: 'outbound' });
    this.invalidateSession();
    state.outboundPaused = false;
    delete state.killedAt;
    await this.store.save();
    await this.deps.vault.appendAuditEvent('OUTBOUND_RESUMED', 'privacy', {});
  }

  async listGrants(profileId?: string): Promise<GrantDetail[]> {
    this.requireVault();
    profileId ??= this.deps.vault.getActiveProfileId();
    const session = this.capture(profileId);
    const grants = await this.deps.vault.listConsentGrants(profileId);
    this.assertCurrent(profileId, session);
    return grants.filter(grant => grant.profileId === profileId).map((grant) => {
      const amount = this.store.current.grantIncentives[grant.grantId] ?? 0;
      return {
        grantId: grant.grantId,
        profileId: grant.profileId,
        demandId: grant.demandId ?? null,
        scenarioType: grant.scenarioType,
        status: grant.status,
        ...(grant.recipientOrgId ? { recipientOrgId: grant.recipientOrgId } : {}),
        createdAt: grant.createdAt,
        ...(grant.expiresAt ? { expiresAt: grant.expiresAt } : {}),
        ...(grant.nextSyncAt ? { nextSyncAt: grant.nextSyncAt } : {}),
        ...(grant.revokedAt ? { revokedAt: grant.revokedAt } : {}),
        ...(grant.shlManifestId ? { shlManifestId: grant.shlManifestId } : {}),
        ...(grant.payloadSha256 ? { payloadSha256: grant.payloadSha256 } : {}),
        dropIds: [...(this.store.current.grantDrops[grant.grantId] ?? [])],
        incentiveUsdCents: amount,
      };
    });
  }

  // ---- wallet (docs/04 §6.2) --------------------------------------------------------------------------------

  async walletBalance(profileId: string): Promise<WalletBalance> {
    this.requireVault();
    profileId ??= this.deps.vault.getActiveProfileId();
    const session = this.capture(profileId);
    const vouchers = (await this.deps.vault.listVouchers(profileId)).filter(item => item.profileId === profileId);
    let pendingUsdCents = 0;
    for (const detail of await this.pendingVouchers(profileId)) pendingUsdCents += detail.amountUsdCents;
    this.assertCurrent(profileId, session);
    const sum = (statuses: string[]): number => vouchers.filter((voucher) => statuses.includes(voucher.status)).reduce((total, voucher) => total + voucher.amountUsdCents, 0);
    return { readyUsdCents: sum(['ready']), pendingUsdCents, redeemedUsdCents: sum(['redeemed_fiat', 'redeemed_llm_credits', 'donated']), voucherCount: vouchers.filter((voucher) => voucher.status === 'ready').length };
  }

  async listVouchers(profileId?: string): Promise<VoucherDetail[]> {
    this.requireVault();
    profileId ??= this.deps.vault.getActiveProfileId();
    const session = this.capture(profileId);
    const vouchers = (await this.deps.vault.listVouchers(profileId)).filter(item => item.profileId === profileId);
    const pending = await this.pendingVouchers(profileId);
    this.assertCurrent(profileId, session);
    return [...vouchers.map((voucher) => ({ voucherId: voucher.voucherId, ...(voucher.grantId ? { grantId: voucher.grantId } : {}), amountUsdCents: voucher.amountUsdCents, status: voucher.status, issuedAt: voucher.issuedAt, ...(voucher.redeemedAt ? { redeemedAt: voucher.redeemedAt } : {}) })), ...pending];
  }

  async redeemBlindedVoucher(voucherId: string, payoutDestination: Record<string, unknown>): Promise<{ status: string; receiptId: string }> {
    this.requireVault();
    this.assertOutboundAllowed();
    const profileId = this.deps.vault.getActiveProfileId();
    const session = this.capture(profileId);
    const voucher = (await this.deps.vault.listVouchers(profileId)).find(item => item.voucherId === voucherId && item.profileId === profileId);
    if (!voucher) throw new ToolFailure(`No voucher ${voucherId}.`, 'voucher_not_found');
    if (voucher.status !== 'ready') throw new ToolFailure(`Voucher ${voucherId} is already ${voucher.status}.`, 'voucher_not_redeemable');
    const kind = String(payoutDestination.type ?? '');
    if (!['fiat', 'llm_credits', 'donation'].includes(kind)) throw new ToolFailure('payout_destination.type must be fiat, llm_credits or donation.', 'bad_payout_destination');
    const target = typeof payoutDestination.target === 'string' ? payoutDestination.target.trim() : '';
    if (!target) throw new ToolFailure('payout_destination.target is required.', 'bad_payout_destination');
    let token: BlindedVoucherToken;
    try {
      token = this.openJson(hkdfSha256(this.deps.vault.keys.profileDek(voucher.profileId), VOUCHER_TOKEN_INFO), voucher.tokenCiphertext) as BlindedVoucherToken;
    } catch {
      throw new ToolFailure(`Voucher ${voucherId} could not be opened.`, 'voucher_corrupt');
    }
    // The settlement exit may sit on another origin; the call carries the token and nothing about the study.
    this.assertCurrent(profileId, session);
    this.assertOutboundAllowed();
    if (this.network.redemptionBaseUrl && this.network.redemptionBaseUrl !== this.relayUrl) throw new ToolFailure('未确认结算地址。', 'invalid_destination');
    this.consume({ action: 'redeem', target: voucherId, payout: { type: kind, target } });
    const result = await this.client.redeemVoucher(token, JSON.stringify({ type: kind, target }), this.network.redemptionBaseUrl);
    const status = kind === 'fiat' ? 'redeemed_fiat' : kind === 'llm_credits' ? 'redeemed_llm_credits' : 'donated';
    await this.deps.vault.updateVoucher(voucherId, { status: status as never, redeemedAt: this.now().toISOString() });
    await this.deps.vault.appendAuditEvent('VOUCHER_REDEEMED', 'privacy', { voucherId, amountUsdCents: voucher.amountUsdCents, kind, payoutReference: result.payout_reference }, voucher.profileId);
    this.assertCurrent(profileId, session);
    return { status: result.status, receiptId: result.payout_reference };
  }

  // ---- SMART Health Links (docs/04 §1.2 stage 2, §1.6, §5) ---------------------------------------------------

  private async chosenRecords(profileId: string, uids: string[], manifest?: DemandManifest) {
    if (!Array.isArray(uids) || uids.length === 0 || new Set(uids).size !== uids.length ||
        uids.some(id => typeof id !== 'string' || !id.trim())) throw new ToolFailure('至少选择一条有效且不重复的病历。', 'empty_shl');
    const entries = [];
    for (const uid of uids) {
      const stored = await this.deps.vault.getFhirResource(uid);
      if (!stored || stored.profileId !== profileId || stored.resourceUid !== uid ||
          stored.fhirJson.resourceType !== stored.resourceType || !tierMeets(stored.provenanceTier, manifest?.min_provenance_tier ?? 'Tier3') ||
          (manifest && !manifest.requested_data_schema.fhir_resource_types.includes(stored.resourceType))) {
        throw new ToolFailure('所选记录不在当前可分享范围内。', 'resource_not_found');
      }
      checkResource(profileId, stored.fhirJson, this.deps.vault);
      entries.push({ resource: structuredClone(stored.fhirJson) });
    }
    return entries;
  }

  async buildCarePreview(input: CareShlInput): Promise<{ previewId: string; exactPayloadJson: string }> {
    input = structuredClone(input);
    const { profileId, resourceUids, expiresHours, requirePasscode } = input;
    const sessionId = this.capture(profileId);
    if (!Number.isSafeInteger(expiresHours) || expiresHours < 1 || expiresHours > 336 || typeof requirePasscode !== 'boolean') {
      throw new ToolFailure('请确认有效期和口令设置。', 'invalid_body');
    }
    const now = this.now();
    const previewId = prefixedUuid('prv');
    const entry = await this.chosenRecords(profileId, resourceUids);
    const care = { expiresHours, requirePasscode, label: input.label ?? 'LifeMesh 就医分享' };
    const payloadJson = stableJson({ resourceType: 'Bundle', type: 'collection', entry });
    this.assertCurrent(profileId, sessionId);
    await this.store.put(SEALED_IDS.preview(previewId), {
      previewId, sessionId, profileId, resourceUids, care, payloadJson, manifestDigest: '', policyDigest: '', demandId: '',
      scenarioType: 'E_care_share', createdAt: now.toISOString(), expiresAt: new Date(now.getTime() + this.options.previewTtlMinutes * 60_000).toISOString(),
      dateShiftDays: 0, studyPseudonym: '',
    } satisfies PreviewRecord);
    await this.sweepPreviews();
    this.assertCurrent(profileId, sessionId);
    return { previewId, exactPayloadJson: payloadJson };
  }

  async createCareShl(input: CareShlInput, previewId?: string): Promise<ConsentExecutionReceipt> {
    this.assertOutboundAllowed();
    input = structuredClone(input);
    this.capture(input.profileId);
    if (!input.resourceUids?.length) throw new ToolFailure('请先勾选病历。', 'empty_shl');
    if (!previewId) throw new ToolFailure('请先预览所选病历。', 'missing_preview');
    const record = await this.preview(previewId, input.profileId, '');
    if (record.scenarioType !== 'E_care_share' || !record.care ||
        stableJson(record.resourceUids) !== stableJson(input.resourceUids) || record.care.requirePasscode !== input.requirePasscode ||
        record.care.expiresHours !== input.expiresHours || record.care.label !== (input.label ?? 'LifeMesh 就医分享')) {
      throw new ToolFailure('就医分享设置已变更，请重新预览。', 'preview_mismatch');
    }
    return this.#createShlForResources(record);
  }

  async #createShlForResources(record: PreviewRecord, manifest?: DemandManifest): Promise<ConsentExecutionReceipt> {
    const { profileId, scenarioType, sessionId, previewId, care } = record;
    const ttlHours = care?.expiresHours ?? Math.min(this.options.shlTrialHours, manifest!.requested_data_schema.retention_days * 24);
    const maxReads = care ? this.options.shlCareMaxReads : this.options.shlTrialMaxReads;
    const requirePasscode = care?.requirePasscode ?? true;
    const label = care?.label ?? 'LifeMesh 预筛转介';
    const bundle = (care ? JSON.parse(record.payloadJson) : JSON.parse(record.payloadJson).fhir) as NonNullable<DeliveryPayload['fhir']>;
    const ensureCurrent = async () => {
      if (manifest) await this.demand(profileId, manifest.demand_id, record);
      const live = await this.chosenRecords(profileId, record.resourceUids ?? [], manifest);
      if (stableJson(live) !== stableJson(bundle.entry.slice(0, live.length)) ||
          !(Date.parse(record.expiresAt) > this.now().getTime())) throw new ToolFailure('记录已变更，请重新预览。', 'preview_mismatch');
      this.assertCurrent(profileId, sessionId);
      this.assertOutboundAllowed();
    };
    await ensureCurrent();
    await this.spendPreview(SEALED_IDS.preview(previewId), { action: care ? 'care' : 'consent', target: previewId });
    const grantId = newGrantId();
    const now = this.now();
    const plaintext = utf8(stableJson(bundle));
    const payloadSha256 = toHex(sha256(plaintext));
    const shlKey = generateShlKey();
    const passcode = requirePasscode ? generateShlPasscode() : undefined;
    const jwe = await encryptShlFile(plaintext, 'application/fhir+json', shlKey.key, true);
    await ensureCurrent();
    const client = this.client;
    const created = await client.createShl({ jwe, content_type: 'application/fhir+json', ttl_hours: ttlHours, max_reads: maxReads,
      ...(passcode ? { passcode } : {}), label: label.slice(0, 80) });
    const { manifest_id: manifestId, management_token: managementToken } = created;
    try {
      if (!manifestId || !managementToken || created.manifest_url !== client.url('/v1/shl/' + encodeURIComponent(manifestId) + '/manifest') ||
          !(created.exp * 1000 > now.getTime()) || (created.exp * 1000 - this.now().getTime()) > ttlHours * 3_600_000) {
        throw new ToolFailure('无法核对分享链接的服务地址或有效期。', 'invalid_destination');
      }
      await ensureCurrent();
      const expiresAt = new Date(created.exp * 1000).toISOString();
      const link = createShlLink({ manifestUrl: created.manifest_url, expiresAt: new Date(expiresAt), requirePasscode, label: label.slice(0, 80), key: shlKey });
      const scope: ConsentedScope = { fhir_resource_count: bundle.entry.length,
        fhir_resource_types: [...new Set(bundle.entry.map(entry => String(entry.resource.resourceType)))], omics_slice_mode: 'none',
        deidentification_preset: 'patient_initiated_identifiable_trial', retention_days: manifest?.requested_data_schema.retention_days ?? Math.ceil(ttlHours / 24) };
      const document = await this.#signConsent({ grantId, profileId, demandId: manifest?.demand_id ?? null,
        merkleLeaf: manifest?.transparency_proof.leaf_index ?? null, studyPseudonym: record.studyPseudonym || this.studyPseudonym(profileId, 'care_' + grantId),
        scenarioType, scope, duaSha256: manifest?.publisher.ethics_attestation.dua_sha256 ?? null, payloadSha256, signedAt: now, revocableUntil: expiresAt });
      const shl: ShlRecord = { grantId, profileId, manifestId, relay: client.baseUrl, managementToken,
        shl: link.shl, keyB64Url: shlKey.keyB64Url, ...(passcode ? { passcode } : {}), createdAt: now.toISOString(), expiresAt };
      await this.store.put(SEALED_IDS.shl(manifestId), shl);
      await ensureCurrent();
      await this.deps.vault.insertConsentGrant({ profileId, demandId: manifest?.demand_id, scenarioType, recipientOrgId: manifest?.publisher.org_id,
        status: 'active', econsent: { ...document }, econsentSignature: document.signature_ed25519, payloadSha256, shlManifestId: manifestId, expiresAt }, grantId);
      await this.deps.vault.appendAuditEvent('SHL_CREATED', 'privacy', { grantId, scenarioType, manifestId, resourceCount: bundle.entry.length,
        ttlHours, maxReads, passcode: !!passcode }, profileId);
      this.assertCurrent(profileId, sessionId);
      this.assertOutboundAllowed();
      return { grantId, scenarioType, shlUrl: shlViewerUrl(client.baseUrl + '/shl', link.shl), ...(passcode ? { shlPasscode: passcode } : {}),
        econsentSignature: document.signature_ed25519, payloadSha256, createdAt: now.toISOString() };
    } catch (error) {
      if (manifestId && managementToken) {
        await client.revokeShl(manifestId, managementToken).catch(async () => {
          // Only retain the revocation capability, never the failed link's
          // content key. Keep the original destination pinned for retries.
          this.queueRevoke('shl', manifestId);
          await this.store.put(SEALED_IDS.shl(manifestId), { manifestId, managementToken, grantId, profileId, relay: client.baseUrl })
            .catch(() => { this.store.current.outboundPaused = true; });
        });
      }
      throw error;
    }
  }

  async shlLink(grantId: string): Promise<{ shlUrl: string; shlPasscode?: string; expiresAt: string } | null> {
    this.requireVault();
    const profileId = this.deps.vault.getActiveProfileId();
    const sessionId = this.capture(profileId);
    const grant = await this.deps.vault.getConsentGrant(grantId);
    if (!grant?.shlManifestId || grant.profileId !== profileId || grant.status !== 'active' || !grant.expiresAt ||
        !(Date.parse(grant.expiresAt) > this.now().getTime()) || this.store.current.outboundPaused || this.revoking.has(grantId)) return null;
    const slot = SEALED_IDS.shl(grant.shlManifestId);
    const record = await this.store.open<ShlRecord>(slot, this.store.current.sealed[slot]);
    this.assertCurrent(profileId, sessionId);
    if (!record.shl || record.grantId !== grantId || record.profileId !== profileId || record.relay !== this.relayUrl ||
        record.manifestId !== grant.shlManifestId || record.expiresAt !== grant.expiresAt || this.store.current.outboundPaused) return null;
    this.consume({ action: 'show', target: grantId });
    return { shlUrl: shlViewerUrl(this.relayUrl + '/shl', record.shl), ...(record.passcode ? { shlPasscode: record.passcode } : {}), expiresAt: record.expiresAt };
  }

  // ---- blind chat (docs/04 §1.2 stage 1) --------------------------------------------------------------------

  async openBlindChat(profileId: string, demandId: string): Promise<BlindChatRoom & BlindChatSession> {
    this.requireVault();
    this.assertOutboundAllowed();
    const sessionId = this.capture(profileId);
    const { manifest, policyDigest } = await this.demand(profileId, demandId);
    if (manifest.scenario_type !== 'A_trial') throw new ToolFailure('仅试验转介允许开聊。', 'wrong_scenario');
    const binding = { sessionId, policyDigest, manifestDigest: digestOf(manifest) };
    let expiresAt: number | undefined;
    const assertLive = async () => {
      await this.demand(profileId, demandId, binding);
      this.assertOutboundAllowed();
      if (expiresAt !== undefined && !(expiresAt > this.now().getTime())) throw new ToolFailure('会话已到期。', 'chat_closed');
    };
    const session = await openBlindChat(this.network.relayBaseUrl, { fetchImpl: this.fetchImpl, now: this.now, logger: this.logger, assertLive });
    expiresAt = Date.parse(session.expiresAt);
    try { await assertLive(); } catch (error) { session.dispose(); throw error; }
    this.chats.set(session.roomToken, session);
    await this.deps.vault.appendAuditEvent('BLIND_CHAT_OPENED', 'privacy', { demandId, nickname: session.nickname, roomExpiresAt: session.expiresAt }, profileId);
    return session;
  }

  /** The open session of a room, if any. */
  chat(roomToken: string): (BlindChatRoom & BlindChatSession) | undefined {
    if (!this.deps.vault.isUnlocked() || this.session !== this.deps.vault.localSession || this.store.current.outboundPaused) {
      this.invalidateSession();
      return;
    }
    return this.chats.get(roomToken);
  }

  chatSessions(): Array<{ roomToken: string; nickname: string; connected: boolean; boundPeerKey: string | null; offeredPeerKey: string | null; expiresAt: string }> {
    if (!this.deps.vault.isUnlocked() || this.session !== this.deps.vault.localSession || this.store.current.outboundPaused) {
      if (this.chats.size) this.invalidateSession();
      return [];
    }
    return [...this.chats.values()].map((session) => ({ roomToken: session.roomToken, nickname: session.nickname, connected: session.connected, boundPeerKey: session.boundPeerKey, offeredPeerKey: session.offeredPeerKey, expiresAt: session.expiresAt }));
  }

  async sendChatMessage(roomToken: string, text: string): Promise<{ seq: number }> {
    const session = this.chat(roomToken);
    if (!session) throw new ToolFailure('That chat session is not open.', 'chat_not_found');
    this.assertOutboundAllowed();
    return { seq: await session.send(text) };
  }

  async bindChatPeer(roomToken: string, inviteCode: string): Promise<{ bound: true; offeredPeerKey: string | null }> {
    const session = this.chat(roomToken);
    if (!session) throw new ToolFailure('That chat session is not open.', 'chat_not_found');
    await session.bindPeer(inviteCode);
    return { bound: true, offeredPeerKey: session.offeredPeerKey };
  }

  closeChat(roomToken: string): void {
    this.chats.get(roomToken)?.dispose();
    this.chats.delete(roomToken);
  }

  onChatMessage(roomToken: string, listener: (event: ChatEvent) => void): () => void {
    const session = this.chat(roomToken);
    if (!session) throw new ToolFailure('That chat session is not open.', 'chat_not_found');
    return session.onMessage((message) => listener({ roomToken, text: message.text, at: message.at, self: message.self }));
  }

  // ---- Compute-to-Data (docs/04 §1.5) -----------------------------------------------------------------------

  async prepareComputeToData(profileId: string, demandId: string): Promise<ComputeToDataResult & { previewId: string; audit: Record<string, unknown> }> {
    this.assertOutboundAllowed();
    const sessionId = this.capture(profileId);
    const { manifest, policyDigest } = await this.demand(profileId, demandId);
    if (manifest.scenario_type !== 'D_compute') throw new ToolFailure('This demand is not a Compute-to-Data demand.', 'wrong_scenario');
    const pkg = manifest.requested_data_schema.compute_package;
    if (!pkg?.script_sha256) throw new ToolFailure('The demand declares no compute_package.script_sha256.', 'no_compute_package');
    if (!this.deps.firewall) throw new ToolFailure('The privacy firewall (dsh-health-copilot) is required to build the de-identified data view.', 'firewall_unavailable');

    // 1. Verify the script exactly as the platform audited it (docs/04 §1.5 step 1).
    const binding = { sessionId, policyDigest, manifestDigest: digestOf(manifest), sourceRevision: this.sourceRevision(profileId) };
    const ensureCurrent = async () => {
      await this.demand(profileId, demandId, binding);
      this.assertOutboundAllowed();
    };
    await ensureCurrent();
    const fetched = await this.client.computeScript(demandId);
    if (fetched.demand_id !== demandId) throw new ToolFailure('计算请求不一致。', 'script_not_verified');
    await ensureCurrent();
    const platformKey = (await this.client.keys()).platform_key;
    const verified = verifyComputePackage(manifest, { script: fetched.script, script_sha256: fetched.script_sha256, platform_ed25519_sig: fetched.platform_ed25519_sig }, platformKey);
    if (!verified.ok) throw new ToolFailure(`The analysis script did not pass verification: ${verified.problems.join('; ')}`, 'script_not_verified');

    // 2. A read-only, de-identified view of exactly the declared data — never the vault itself.
    const now = this.now();
    const view = await buildDeliveryPayload(profileId, manifest, { vault: this.deps.vault, omics: this.deps.omics, firewall: this.deps.firewall }, { dateShiftDays: randomDateShift(), studyPseudonym: this.studyPseudonym(profileId, demandId), now, maxRawOmicsBytes: this.options.maxRawOmicsBytes });
    const runDir = path.join(this.deps.paths.tmp, 'c2d', prefixedUuid('run').replaceAll('_', ''));
    const maxOutputBytes = Math.min(pkg.max_output_bytes ?? C2D_MAX_OUTPUT_BYTES, C2D_MAX_OUTPUT_BYTES);
    const sandbox = this.deps.sandbox ?? (await this.sandbox());
    let run: SandboxRun;
    await ensureCurrent();
    try {
      await mkdir(path.join(runDir, 'input'), { recursive: true, mode: 0o700 });
      await mkdir(path.join(runDir, 'out'), { recursive: true, mode: 0o700 });
      const { study_pseudonym: _pseudonym, ...viewRest } = view.payload;
      void _pseudonym;
      await writeFile(path.join(runDir, 'input', 'data.json'), stableJson({ ...viewRest, format: 'lifemesh.c2d-view.v1' }), { mode: 0o400 });

      await ensureCurrent();
      run = await sandbox.run({ script: fetched.script, runDir });
    } finally {
      await rm(runDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    }
    if (!run.ok || !run.audit?.ok || run.exitCode !== 0) {
      throw new ToolFailure('脚本运行或隔离核查失败。', 'script_failed');
    }
    await ensureCurrent();

    // 4. Hard boundary, then local clip + noise (docs/04 §1.5 step 3).
    const boundary = checkOutputBoundary(run.outputs, maxOutputBytes);
    if (!boundary.ok) throw new ToolFailure('脚本输出未通过范围核查。', 'output_refused');
    if (!['seatbelt', 'bwrap'].includes(run.isolation?.backend) || !['partial', 'full'].includes(run.fileEnforcement)) {
      throw new ToolFailure('脚本隔离保障不足。', 'script_failed');
    }
    const privatized = await privatizeRows(boundary.rows, { clipBound: fetched.dp_clip_bound ?? 1, epsilon: this.options.c2dEpsilon, noise: (scale) => this.noise(scale) });
    const previewJson = stableJson(privatized.rows);
    const previewId = prefixedUuid('prv');
    const record: C2dRecord = { ...binding, previewId, profileId, demandId, createdAt: now.toISOString(), expiresAt: new Date(now.getTime() + this.options.previewTtlMinutes * 60_000).toISOString(), script: fetched.script, scriptSha256: verified.sha256, previewJson };
    await this.store.put(SEALED_IDS.c2d(profileId, demandId), record);
    const audit = { scriptSha256: verified.sha256, clipBound: privatized.clipBound, epsilon: privatized.epsilon, scale: privatized.scale, outputBytes: boundary.bytes, isolation: { backend: run.isolation.backend }, fileEnforcement: run.fileEnforcement, values: privatized.numericValues, staticAuditOk: run.audit.ok };
    await this.deps.vault.appendAuditEvent('C2D_PREPARED', 'privacy', { demandId, ...audit }, profileId);
    await ensureCurrent();
    return { previewId, status: 'preview_ready', preview: privatized.rows, outputBytes: boundary.bytes, audit };
  }

  async sendComputeToDataResult(profileId: string, demandId: string, preview: Array<Record<string, unknown>>): Promise<ConsentExecutionReceipt & { status: 'sent'; preview: Array<Record<string, unknown>>; outputBytes: number }> {
    this.requireVault();
    this.assertOutboundAllowed();
    this.capture(profileId);
    const id = SEALED_IDS.c2d(profileId, demandId);
    const record = await this.store.open<C2dRecord>(id, this.store.current.sealed[id]);
    if (!(Date.parse(record.expiresAt) > this.now().getTime())) throw new ToolFailure('The Compute-to-Data preview expired; run the preparation again.', 'preview_expired');
    // What was shown is what is sent: the confirmation must hand back exactly the rows the user saw.
    if (stableJson(preview) !== record.previewJson) throw new ToolFailure('The confirmed rows differ from the preview; nothing was sent.', 'preview_mismatch');
    const { manifest } = await this.demand(profileId, demandId, record);
    if (!preview.length || record.profileId !== profileId || record.demandId !== demandId || manifest.scenario_type !== 'D_compute') {
      throw new ToolFailure('缺少可确认的计算结果。', 'preview_mismatch');
    }
    await this.spendPreview(id, { action: 'compute', target: record.previewId });
    const now = this.now();
    const grantId = newGrantId();
    const rows = JSON.parse(record.previewJson) as Array<Record<string, unknown>>;
    const schema = manifest.requested_data_schema;
    const payload: DeliveryPayload = { format: DELIVERY_FORMAT, study_pseudonym: this.studyPseudonym(profileId, demandId), generated_at: now.toISOString(), fhir: null, omics: { mode: schema.omics_slice_spec?.mode ?? 'none', variant_count: 0, features: rows }, wearables: null };
    const receipt = await this.#deliver({
      binding: record, profileId,
      manifest,
      grantId,
      existing: false,
      payload,
      scope: { fhir_resource_count: 0, fhir_resource_types: [], omics_slice_mode: schema.omics_slice_spec?.mode ?? 'none', deidentification_preset: schema.deidentification_preset, retention_days: schema.retention_days },
      retentionDays: schema.retention_days,
      grantStatus: 'completed',
      now,
    });
    await this.deps.vault.appendAuditEvent('C2D_SENT', 'privacy', { grantId, demandId, dropId: receipt.dropId, rows: rows.length }, profileId);
    return { ...receipt, status: 'sent', preview: rows, outputBytes: new TextEncoder().encode(record.previewJson).byteLength };
  }

  /** The rows the user saw, until the preview expires. */
  async c2dPreview(profileId: string, demandId: string): Promise<Array<Record<string, unknown>>> {
    const id = SEALED_IDS.c2d(profileId, demandId);
    const record = await this.store.open<C2dRecord>(id, this.store.current.sealed[id]);
    if (!(Date.parse(record.expiresAt) > this.now().getTime())) throw new ToolFailure('The Compute-to-Data preview expired; run the preparation again.', 'preview_expired');
    await this.demand(profileId, demandId, record);
    return JSON.parse(record.previewJson) as Array<Record<string, unknown>>;
  }

  // ---- reconciliation (docs/04 §6.2 step 3, §6.3, §1.4) -----------------------------------------------------

  async reconcileDeliveries(profileId?: string): Promise<{ vouchersUnblinded: number; resultsReceived: number }> {
    const report = await this.reconcile(profileId);
    return { vouchersUnblinded: report.vouchersUnblinded, resultsReceived: report.resultsReceived };
  }

  async reconcile(profileId?: string): Promise<ReconcileReport> {
    const idle: ReconcileReport = { vouchersUnblinded: 0, resultsReceived: 0, subscriptionsPushed: 0, revokesDelivered: 0, problems: [] };
    if (!this.deps.vault.isUnlocked()) return { ...idle, problems: ['vault locked'] };
    const active = profileId ?? this.deps.vault.getActiveProfileId();
    const sessionId = this.capture(active);
    if (this.reconcileInflight && this.reconcileInflight.sessionId !== sessionId) return { ...idle, problems: ['正在结束上一会话。'] };
    if (!this.reconcileInflight) {
      const result = this.runReconcile(active, sessionId, !profileId).finally(() => { this.reconcileInflight = undefined; });
      this.reconcileInflight = { sessionId, result };
    }
    const report = await this.reconcileInflight.result;
    this.assertCurrent(active, sessionId);
    return report;
  }

  // ---- internals --------------------------------------------------------------------------------------------

  private get store(): PrivacyStateStore {
    return this.deps.store;
  }

  private requireVault(): void {
    if (!this.deps.vault.isUnlocked()) throw new ToolFailure('The LifeMesh vault is locked. Unlock it before using the privacy exchange.', 'vault_locked');
  }

  private invalidateSession(): void {
    this.sessionId = randomUUID();
    this.forgetReauth();
    for (const room of this.chats.values()) room.dispose();
    this.chats.clear();
  }

  private capture(profileId: string): string {
    const session = activeSession(this.deps.vault, profileId);
    if (session !== this.session) {
      this.invalidateSession();
      this.session = session;
    }
    return this.sessionId;
  }

  private assertCurrent(profileId: string, sessionId: string): void {
    if (this.capture(profileId) !== sessionId) throw new ToolFailure('授权环境已变化，请重新预览。', 'preview_mismatch');
  }

  private assertOutboundAllowed(): void {
    this.requireVault();
    if (this.killing || this.store.current.outboundPaused !== false) throw new ToolFailure('本机已暂停外发。', 'outbound_paused');
    if (!this.rehearsal || this.rehearsal.relay !== this.relayUrl) throw new ToolFailure('外发仅开放给独立的本机合成演练。', 'exchange_disabled');
  }

  private consume(approval: Approval): void {
    if (!this.reauthOpen() || this.auth?.approvalDigest !== digestOf(approval)) {
      throw new ToolFailure('请用口令确认本次操作。', 'sensitive_reauth_required');
    }
    this.forgetReauth();
  }

  private reauthOpen(): boolean {
    return !!this.auth && this.deps.vault.isUnlocked() && this.session === this.deps.vault.localSession &&
      this.auth.sessionId === this.sessionId && this.auth.until > this.now().getTime();
  }

  private sourceRevision(profileId: string): number {
    const revision = this.deps.vault.measurements?.inputRevision(profileId);
    if (revision === undefined || !Number.isSafeInteger(revision)) throw new ToolFailure('无法核对当前记录。', 'preview_mismatch');
    return revision;
  }

  private async demand(profileId: string, demandId: string, binding?: { manifestDigest: string; policyDigest: string; sessionId: string; sourceRevision?: number }) {
    const current = await authorizeDemand(this.deps.vault, profileId, demandId, this.now());
    if (binding) {
      this.assertCurrent(profileId, binding.sessionId);
      samePreview(binding, current.manifest);
      if (binding.sourceRevision !== undefined && binding.sourceRevision !== this.sourceRevision(profileId)) {
        throw new ToolFailure('档案记录已变化，请重新核对预览。', 'preview_mismatch');
      }
      if (binding.policyDigest !== current.policyDigest) throw new ToolFailure('本机策略已改变，请重新预览并授权。', 'preview_mismatch');
    }
    return current;
  }

  private async spendPreview(id: string, approval: Approval): Promise<void> {
    if (!this.store.current.sealed[id]) throw new ToolFailure('预览已使用或不存在。', 'record_not_found');
    this.consume(approval);
    this.store.remove(id);
    await this.store.save();
  }

  private studyPseudonym(profileId: string, demandId: string): string {
    return `psn_${this.deps.vault.keys.studyPseudonym(profileId, demandId, PSEUDONYM_SALT)}`;
  }

  private async preview(previewId: string, profileId: string, demandId: string): Promise<PreviewRecord> {
    const id = SEALED_IDS.preview(previewId);
    const record = await this.store.open<PreviewRecord>(id, this.store.current.sealed[id]);
    this.assertCurrent(profileId, record.sessionId);
    if (record.previewId !== previewId || record.profileId !== profileId || record.demandId !== demandId) throw new ToolFailure('The preview belongs to another profile or demand.', 'preview_mismatch');
    if (!(Date.parse(record.expiresAt) > this.now().getTime())) throw new ToolFailure('The preview expired; build a new one and review it again.', 'preview_expired');
    return record;
  }

  /** Forgets previews and Compute-to-Data results nobody consented to in time. */
  private async sweepPreviews(): Promise<void> {
    const now = this.now().getTime();
    let changed = false;
    for (const [id, sealed] of Object.entries(this.store.current.sealed)) {
      if (!id.startsWith('preview:') && !id.startsWith('c2d:')) continue;
      const record = await this.store.open<{ expiresAt: string }>(id, sealed).catch(() => undefined);
      if (record && Date.parse(record.expiresAt) <= now && this.store.current.sealed[id] === sealed) {
        delete this.store.current.sealed[id];
        changed = true;
      }
    }
    if (changed) await this.store.save();
  }

  private humanSummary(payload: DeliveryPayload, removed: { fhir: number; omics: number }, dateShiftDays: number, identifiable: boolean, redactionEngine: DeidentifiedPreviewDetail['redactionEngine']): string {
    const lines: string[] = [];
    if (payload.fhir) {
      const counts = new Map<string, number>();
      for (const entry of payload.fhir.entry) {
        const type = String(entry.resource.resourceType ?? '');
        counts.set(type, (counts.get(type) ?? 0) + 1);
      }
      const breakdown = [...counts].map(([type, count]) => `${type} ×${count}`).join(', ');
      lines.push(identifiable ? `临床 FHIR 切片：${payload.fhir.entry.length} 条记录（${breakdown || '无'}），按您的选择以可识别形式转介给试验中心` : `临床 FHIR 切片：${payload.fhir.entry.length} 条记录（${breakdown || '无'}）`);
      if (!identifiable) lines.push(`已剔除 ${removed.fhir} 项直接标识符（姓名 / 证件 / 手机号 / 医院名 / 精确住院日），全部临床日期整体平移 ${dateShiftDays >= 0 ? '+' : ''}${dateShiftDays} 天，相对间隔保持不变`);
    }
    const omics = payload.omics;
    if (omics?.mode === 'targeted_vcf_regions') lines.push(`生物组学最小切片：仅提取 ${(omics.regions_grch38 ?? []).join(', ') || '—'}（${omics.variant_count} 个变异），已剥离样本名 / 测序仪编号 / 原始路径，仅保留 DP / GQ / AF${omics.note ? `；${omics.note}` : ''}`);
    else if (omics?.mode === 'quantitative_features_only') lines.push(`生物组学定量特征：${(omics.feature_domains ?? []).join(', ') || '—'}，共 ${omics.features?.length ?? 0} 项`);
    else if (omics?.mode === 'full_raw_omics_explicit') lines.push(`⚠ 全量原始组学：${omics.raw?.byte_length ?? 0} 字节的原始文件将整体外发；全基因组具有终身唯一可识别性，并涉及直系亲属的遗传隐私`);
    else if (omics?.note) lines.push(omics.note);
    if (payload.wearables?.length) lines.push(`穿戴随访：${payload.wearables.map((series) => series.metric_type).join(', ')}（白名单字段，日聚合，${payload.wearables.reduce((n, series) => n + series.points.length, 0)} 个数据点）`);
    if (!lines.length) lines.push('该需求请求的数据类型在档案中没有可分享的记录');
    if (redactionEngine === 'unverified') lines.push('未能核实每段自由文本的清洗结果，请逐条复核。');
    if (redactionEngine === 'local-detectors') lines.push('⚠ 本地 Presidio 未运行，自由文本仅经内置规则清洗，请逐条复核下方高亮位置');
    return lines.join('；') + '。';
  }

  private subscriptionWindow(intervalDays: number, now: Date): { from: string; to: string } {
    const from = new Date(now.getTime() - Math.max(1, intervalDays) * 86_400_000);
    return { from: from.toISOString().slice(0, 10), to: now.toISOString().slice(0, 10) };
  }

  private nextSync(now: Date, intervalDays: number): string {
    return new Date(now.getTime() + Math.max(1, intervalDays) * 86_400_000).toISOString();
  }

  private openJson(key: Uint8Array, sealed: string): unknown {
    const [version, blob] = sealed.split(':');
    if (version !== 'v1' || !blob) throw new Error('unknown sealed format');
    const bytes = fromBase64Url(blob);
    return JSON.parse(new TextDecoder().decode(xchacha20poly1305(key, bytes.subarray(0, 24), utf8('lifemesh:voucher')).decrypt(bytes.subarray(24))));
  }

  private sealJson(key: Uint8Array, value: unknown): string {
    const nonce = new Uint8Array(24);
    globalThis.crypto.getRandomValues(nonce);
    const ciphertext = new Uint8Array(xchacha20poly1305(key, nonce, utf8('lifemesh:voucher')).encrypt(utf8(JSON.stringify(value))));
    return `v1:${toBase64Url(new Uint8Array([...nonce, ...ciphertext]))}`;
  }

  /** The eConsent, signed with this grant's own key (docs/04 §3). */
  async #signConsent(input: { grantId: string; profileId: string; demandId: string | null; merkleLeaf: number | null; studyPseudonym: string; scenarioType: ScenarioType; scope: ConsentedScope; duaSha256: string | null; payloadSha256: string; signedAt: Date; revocableUntil: string | null }): Promise<EConsentDocument> {
    const seed = econsentSignerSeed(this.deps.vault.keys.profileDek(input.profileId), input.grantId);
    try {
      const unsigned: UnsignedEConsent = {
        econsent_version: ECONSENT_VERSION,
        grant_id: input.grantId,
        demand_id: input.demandId,
        demand_merkle_leaf_index: input.merkleLeaf,
        study_pseudonym: input.studyPseudonym,
        scenario_type: input.scenarioType,
        consented_scope: input.scope,
        dua_sha256_accepted: input.duaSha256,
        payload_plaintext_sha256: input.payloadSha256,
        signed_at: input.signedAt.toISOString(),
        revocable_until: input.revocableUntil,
        signer_ephemeral_ed25519_pubkey: econsentSignerPublicKey(seed),
      };
      return signEconsent(unsigned, seed);
    } finally {
      zeroize(seed);
    }
  }

  /** Scenario B (one delivery) and the first delivery of scenario C; later pushes go through `pushSubscription`. */
  async #executeDelivery(profileId: string, manifest: DemandManifest, record: PreviewRecord, extras: ConsentExtras, options: { existingGrant?: GrantRecord; window?: { from: string; to: string } } = {}): Promise<ConsentExecutionReceipt> {
    const now = this.now();
    const schema = manifest.requested_data_schema;
    const scenario = manifest.scenario_type as ScenarioType;
    samePreview(record, manifest);
    if (record.scenarioType !== scenario) throw new ToolFailure('The preview was built for another demand.', 'preview_mismatch');
    const payload = JSON.parse(record.payloadJson) as DeliveryPayload;
    if (!payload.fhir?.entry.length && !payload.omics?.features?.length && !payload.omics?.variant_count &&
        !payload.omics?.raw && !payload.wearables?.some(series => series.points.length)) {
      throw new ToolFailure('没有符合所选范围的可交付数据。', 'nothing_to_share');
    }
    if (!options.existingGrant && schema.omics_slice_spec?.mode === 'full_raw_omics_explicit' && extras.genomicRiskConfirmation !== GENOMIC_RISK_PHRASE) throw new ToolFailure(`Full raw omics needs the typed confirmation "${GENOMIC_RISK_PHRASE}".`, 'genomic_risk_confirmation_required');
    const schedule = schema.longitudinal_schedule;
    const retentionDays = scenario === 'C_longitudinal' ? Math.min(schema.retention_days, schedule?.total_duration_days ?? schema.retention_days) : schema.retention_days;
    const grantId = options.existingGrant?.grantId ?? newGrantId();
    const receipt = await this.#deliver({
      binding: record, profileId,
      manifest,
      grantId,
      existing: !!options.existingGrant,
      payload,
      scope: {
        fhir_resource_count: payload.fhir?.entry.length ?? 0,
        fhir_resource_types: Array.from(new Set(schema.fhir_resource_types ?? [])),
        omics_slice_mode: schema.omics_slice_spec?.mode ?? 'none',
        ...(schema.omics_slice_spec?.regions_grch38?.length ? { omics_regions_grch38: schema.omics_slice_spec.regions_grch38 } : {}),
        ...(schema.omics_slice_spec?.feature_domains?.length ? { omics_feature_domains: schema.omics_slice_spec.feature_domains } : {}),
        ...(schema.wearable_metrics?.length ? { wearable_metrics: schema.wearable_metrics } : {}),
        deidentification_preset: schema.deidentification_preset,
        retention_days: retentionDays,
        ...(schedule?.interval_days ? { interval_days: schedule.interval_days } : {}),
        ...(scenario === 'C_longitudinal' && schedule?.total_duration_days ? { total_duration_days: schedule.total_duration_days } : {}),
      },
      retentionDays,
      grantStatus: scenario === 'C_longitudinal' ? 'active' : 'completed',
      nextSyncAt: scenario === 'C_longitudinal' ? this.nextSync(now, schedule?.interval_days ?? 7) : undefined,
      now,
    });
    if (scenario === 'C_longitudinal' && !options.existingGrant) {
      this.assertCurrent(profileId, record.sessionId);
      this.assertOutboundAllowed();
      const window = options.window ?? this.subscriptionWindow(schedule!.interval_days!, new Date(record.createdAt));
      await this.store.put(SEALED_IDS.subscription(grantId), { sessionId: record.sessionId, policyDigest: record.policyDigest, manifestDigest: record.manifestDigest, fixedPayloadDigest: fixedPayloadDigest(payload), grantId, profileId, demandId: manifest.demand_id, dateShiftDays: record.dateShiftDays, studyPseudonym: record.studyPseudonym, windowEnd: window.to, pushes: 1 } satisfies SubscriptionRecord);
    }
    return receipt;
  }

  /** The wire-level delivery shared by scenarios B, C and D (docs/04 §4.2). */
  async #deliver(input: { binding: PreviewRecord | C2dRecord; profileId: string; manifest: DemandManifest; grantId: string; existing: boolean; payload: DeliveryPayload; scope: ConsentedScope; retentionDays: number; grantStatus: 'active' | 'completed'; nextSyncAt?: string; now: Date }): Promise<ConsentExecutionReceipt> {
    const { manifest, grantId, now } = input;
    const scenario = manifest.scenario_type as ScenarioType;
    const client = this.client;
    const ensureCurrent = async () => {
      this.assertOutboundAllowed();
      await this.demand(input.profileId, manifest.demand_id, input.binding);
      if (input.binding.sourceRevision === undefined) throw new ToolFailure('无法核对数据版本。', 'preview_mismatch');
      if (input.existing) {
        const grant = await this.deps.vault.getConsentGrant(grantId);
        if (!grant || grant.status !== 'active' || grant.profileId !== input.profileId || this.revoking.has(grantId) ||
            grant.demandId !== manifest.demand_id || grant.recipientOrgId !== manifest.publisher.org_id || grant.scenarioType !== scenario ||
            !grant.expiresAt || !(Date.parse(grant.expiresAt) > this.now().getTime())) {
          throw new ToolFailure('订阅已到期或被撤销。', 'grant_inactive');
        }
      } else if (!(Date.parse(input.binding.expiresAt) > this.now().getTime())) {
        throw new ToolFailure('预览已过期。', 'preview_expired');
      }
      this.assertCurrent(input.profileId, input.binding.sessionId);
      this.assertOutboundAllowed();
    };
    await ensureCurrent();
    const returnPair = await generateHpkeKeyPair();
    const returnKey = { privateKey: toBase64Url(returnPair.privateKeyRaw), publicKey: toBase64Url(returnPair.publicKeyRaw) };
    zeroize(returnPair.privateKeyRaw);
    // WYSIWYS: the organisation's eConsent binds the data payload it will decrypt, byte for byte.
    const dataPayloadSha256 = toHex(sha256(utf8(stableJson(input.payload))));
    await ensureCurrent();
    const document = await this.#signConsent({ grantId, profileId: input.profileId, demandId: manifest.demand_id, merkleLeaf: manifest.transparency_proof.leaf_index, studyPseudonym: input.payload.study_pseudonym, scenarioType: scenario, scope: input.scope, duaSha256: manifest.publisher.ethics_attestation.dua_sha256, payloadSha256: dataPayloadSha256, signedAt: now, revocableUntil: new Date(now.getTime() + input.retentionDays * 86_400_000).toISOString() });

    // docs/04 §6.2 step 1: the blinded voucher commitment travels with the ciphertext, no payout account attached.
    let voucher: { request: BlindedVoucherRequest; vSecret: Uint8Array; blinding: { r: bigint; n: bigint }; amountUsdCents: number; denominationId: string } | undefined;
    const incentive = manifest.value_proposition.economic_incentive;
    const amount = incentive.per_participant_usd_cents ?? 0;
    if (incentive.enabled && amount && isVoucherDenomination(amount) && incentive.escrow_commitment_id) {
      await ensureCurrent();
      const info = await client.voucherKey(amount);
      const vSecret = newVoucherSecret();
      const blinded = blindVoucherSecret(info.denomination_id, amount, vSecret, voucherKeyPairFromPublic(info));
      voucher = { request: blinded.request, vSecret, blinding: blinded.blinding, amountUsdCents: amount, denominationId: info.denomination_id };
    }

    const dropId = `drp_${randomUUID().replaceAll('-', '')}`;
    const sealed = await sealDrop(utf8(stableJson({ ...input.payload, econsent: document })), fromBase64Url(manifest.crypto.recipient_hpke_x25519_pubkey), { demandId: manifest.demand_id, dropId, returnChannelPubkey: returnKey.publicKey, ttlExpiresAt: new Date(now.getTime() + DROP_TTL_HOURS * 3_600_000).toISOString() });
    await ensureCurrent();
    const init = await client.initDrop({ demand_id: manifest.demand_id, drop_id: dropId, chunk_count: sealed.chunks.length, total_ciphertext_bytes: sealed.envelope.total_ciphertext_bytes, ...(voucher ? { blinded_voucher_req: voucher.request } : {}) });
    if (init.drop_id !== dropId || !init.drop_receipt_token) throw new ToolFailure('中继未返回对应的撤销凭据。', 'invalid_destination');
    // Everything that must survive is copied into sealed storage before the key material in memory is wiped.
    const pendingVoucher: PendingVoucherRecord | undefined = voucher
      ? { grantId, dropId, profileId: input.profileId, amountUsdCents: voucher.amountUsdCents, denominationId: voucher.denominationId, vSecret: toBase64Url(voucher.vSecret), blindedMsg: voucher.request.blinded_msg, r: voucher.blinding.r.toString(16), n: voucher.blinding.n.toString(16), createdAt: now.toISOString() }
      : undefined;
    const drop: DropRecord = { relay: client.baseUrl, pending: true, dropId, grantId, profileId: input.profileId, demandId: manifest.demand_id, scenarioType: scenario, receiptToken: init.drop_receipt_token, returnKey, createdAt: now.toISOString(), voucherPending: !!pendingVoucher, voucherBanked: false, returnReceived: false, closed: false };
    const state = this.store.current;
    this.transferring.add(dropId);
    try {
      // Persist a recoverable handle before any ciphertext can be committed.
      state.grantDrops[grantId] = [...new Set([...(state.grantDrops[grantId] ?? []), dropId])];
      await this.store.put(SEALED_IDS.drop(dropId), drop);
      await client.putChunks(init.upload_urls, sealed.chunks, dropId, ensureCurrent);
      await ensureCurrent();
      await client.commitDrop(dropId, init.drop_receipt_token, sealed.envelope);
      await ensureCurrent();
      if (pendingVoucher) await this.store.put(SEALED_IDS.voucher(dropId), pendingVoucher);
      state.grantIncentives[grantId] = (state.grantIncentives[grantId] ?? 0) + (voucher?.amountUsdCents ?? 0);
      await ensureCurrent();
      // The vault holds the signed document exactly as sealed into the payload, so both sides verify the same bytes.
      const econsent = { ...document };
      if (input.existing) await this.deps.vault.updateConsentGrant(grantId, { econsent, payloadSha256: sealed.payloadPlaintextSha256 });
      else {
        const expiresAt = input.grantStatus === 'active' ? document.revocable_until ?? undefined : undefined;
        await this.deps.vault.insertConsentGrant({ profileId: input.profileId, demandId: manifest.demand_id, scenarioType: scenario, recipientOrgId: manifest.publisher.org_id, status: input.grantStatus, econsent, econsentSignature: document.signature_ed25519, payloadSha256: sealed.payloadPlaintextSha256, ...(input.nextSyncAt ? { nextSyncAt: input.nextSyncAt } : {}), ...(expiresAt ? { expiresAt } : {}) }, grantId);
      }
      await this.deps.vault.appendAuditEvent(input.existing ? 'SUBSCRIPTION_PUSHED' : 'CONSENT_GRANTED', 'privacy', { grantId, demandId: manifest.demand_id, scenarioType: scenario, dropId, payloadSha256: sealed.payloadPlaintextSha256, resourceCount: input.scope.fhir_resource_count, omicsMode: input.scope.omics_slice_mode, incentiveUsdCents: voucher?.amountUsdCents ?? 0, retentionDays: input.retentionDays }, input.profileId);
      await this.store.put(SEALED_IDS.drop(dropId), { ...drop, pending: false });
      await ensureCurrent();
    } catch (error) {
      // A lost acknowledgement is not authorization for a retry.
      this.queueRevoke('drop', dropId);
      this.store.remove(SEALED_IDS.voucher(dropId));
      await this.store.save().catch(() => undefined);
      await this.remoteRevoke('drop', dropId);
      await this.store.save().catch(() => undefined);
      throw error;
    } finally {
      this.transferring.delete(dropId);
      for (const chunk of sealed.chunks) zeroize(chunk);
      if (voucher) zeroize(voucher.vSecret);
    }
    this.logger.info('delivery committed');
    return { grantId, scenarioType: scenario, dropId, econsentSignature: document.signature_ed25519, payloadSha256: sealed.payloadPlaintextSha256, createdAt: now.toISOString() };
  }

  private async runReconcile(profileId: string, sessionId: string, push: boolean): Promise<ReconcileReport> {
    const report: ReconcileReport = { vouchersUnblinded: 0, resultsReceived: 0, subscriptionsPushed: 0, revokesDelivered: 0, problems: [] };
    // 1. Revocations the relay could not be told about earlier.
    for (const pending of [...this.store.current.pendingRevokes]) {
      const problems = await this.remoteRevoke(pending.kind, pending.id);
      if (!problems.length) {
        this.store.current.pendingRevokes = this.store.current.pendingRevokes.filter((item) => item !== pending);
        report.revokesDelivered += 1;
      } else report.problems.push(...problems);
    }
    if (report.revokesDelivered) await this.store.save();
    if (this.store.current.outboundPaused || !this.rehearsal || this.relayUrl !== this.rehearsal.relay) return report;
    // 2. Voucher signatures (docs/04 §6.2 step 3) and returned reports (docs/04 §6.3).
    const now = this.now().getTime();
    for (const [id, sealed] of Object.entries(this.store.current.sealed)) {
      if (!id.startsWith('drop:')) continue;
      const drop = await this.store.open<DropRecord>(id, sealed).catch(() => undefined);
      if (!drop || drop.profileId !== profileId || drop.relay !== this.relayUrl || drop.closed || this.transferring.has(drop.dropId)) continue;
      if (drop.pending) {
        report.problems.push(...await this.remoteRevoke('drop', drop.dropId));
        continue;
      }
      const ensureCurrent = async () => {
        const grant = await this.deps.vault.getConsentGrant(drop.grantId);
        this.assertCurrent(profileId, sessionId);
        this.assertOutboundAllowed();
        if (!grant || grant.profileId !== profileId || !['active', 'completed'].includes(grant.status) || grant.demandId !== drop.demandId || grant.scenarioType !== drop.scenarioType ||
            this.revoking.has(drop.grantId)) throw new ToolFailure('授权已失效。', 'grant_inactive');
      };
      try {
        await ensureCurrent();
        const status = await this.client.dropStatus(drop.dropId, drop.receiptToken);
        await ensureCurrent();
        if (status.blinded_voucher_sig && drop.voucherPending && !drop.voucherBanked && await this.bankVoucher(drop, status.blinded_voucher_sig)) report.vouchersUnblinded += 1;
        if (status.return_of_results_hpke_envelope && status.return_of_results_download_urls?.length && !drop.returnReceived && (await this.receiveReturn(drop, status.return_of_results_hpke_envelope, status.return_of_results_download_urls, ensureCurrent))) report.resultsReceived += 1;
        if (now - Date.parse(drop.createdAt) > DROP_RECORD_RETENTION_MS) this.closeDrop(drop);
      } catch (error) {
        report.problems.push('未能核对交付状态。');
      }
    }
    // 3. Scenario C subscriptions due for their next push (docs/04 §1.4).
    if (push) {
      for (const grant of (await this.deps.vault.listConsentGrants(profileId, 'active', 'C_longitudinal')) as GrantRecord[]) {
        if (!grant.nextSyncAt || !(Date.parse(grant.nextSyncAt) <= now)) continue;
        this.assertCurrent(profileId, sessionId);
        try {
          await this.pushSubscription(grant);
          report.subscriptionsPushed += 1;
        } catch (error) {
          report.problems.push(error instanceof ToolFailure ? error.message : '随访条件不满足。');
        }
      }
    }
    await this.store.save();
    return report;
  }

  private closeDrop(drop: DropRecord): void {
    this.store.remove(SEALED_IDS.drop(drop.dropId));
    this.store.remove(SEALED_IDS.voucher(drop.dropId));
    this.store.current.grantDrops[drop.grantId] = (this.store.current.grantDrops[drop.grantId] ?? []).filter((id) => id !== drop.dropId);
  }

  private async bankVoucher(drop: DropRecord, blindSignature: string): Promise<boolean> {
    const voucherSlot = SEALED_IDS.voucher(drop.dropId);
    const pending = await this.store.open<PendingVoucherRecord>(voucherSlot, this.store.current.sealed[voucherSlot]);
    const token = unblindVoucher({ denomination_id: pending.denominationId, amount_usd_cents: pending.amountUsdCents, blinded_msg: pending.blindedMsg }, blindSignature, { r: BigInt(`0x${pending.r}`), n: BigInt(`0x${pending.n}`) }, fromBase64Url(pending.vSecret));
    await this.deps.vault.insertVoucher({ profileId: drop.profileId, grantId: drop.grantId, tokenCiphertext: this.sealJson(hkdfSha256(this.deps.vault.keys.profileDek(drop.profileId), VOUCHER_TOKEN_INFO), token), amountUsdCents: pending.amountUsdCents, status: 'ready' });
    this.store.remove(voucherSlot);
    await this.store.put(SEALED_IDS.drop(drop.dropId), { ...drop, voucherBanked: true });
    await this.deps.vault.appendAuditEvent('VOUCHER_BANKED', 'privacy', { grantId: drop.grantId, dropId: drop.dropId, amountUsdCents: pending.amountUsdCents }, drop.profileId);
    this.logger.info('voucher unblinded and banked');
    return true;
  }

  private async receiveReturn(drop: DropRecord, envelope: HpkeEnvelope, urls: string[], ensureCurrent: () => Promise<void>): Promise<boolean> {
    const chunks = await this.client.fetchChunks(urls, drop.dropId, ensureCurrent);
    const privateKey = fromBase64Url(drop.returnKey.privateKey);
    let plaintext: Uint8Array;
    try {
      plaintext = (await openDrop(envelope, chunks, privateKey)).plaintext;
    } catch (error) {
      throw new ToolFailure(`The returned report failed authentication: ${(error as Error).message}`, 'return_not_authentic');
    } finally {
      zeroize(privateKey);
    }
    const report = JSON.parse(new TextDecoder().decode(plaintext)) as { title?: unknown; markdown?: unknown; summary?: unknown };
    const title = typeof report.title === 'string' && report.title.trim() ? report.title.trim() : '科研机构回流报告';
    const markdown = typeof report.markdown === 'string' ? report.markdown : typeof report.summary === 'string' ? report.summary : stableJson(report);
    const orgName = String(((await this.deps.vault.getSyncedDemand(drop.demandId))?.manifest as { publisher?: { org_name?: string } } | undefined)?.publisher?.org_name ?? '研究机构');
    const patientId = String(this.deps.vault.patientResource(drop.profileId)?.id ?? '');
    // Tier 3: an external research interpretation delivered over an authenticated channel, not a clinical record.
    await ensureCurrent();
    const attestationId = (await this.deps.vault.createAttestation(drop.profileId, { tier: 'Tier3', verificationMethod: 'self_reported_manual', issuerName: orgName, issuerDidOrUrl: drop.demandId, rawProof: { demand_id: drop.demandId, drop_id: drop.dropId, channel: 'hpke-return-channel' } })).attestationId;
    const escape = (text: string): string => text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
    const div = `<div xmlns="http://www.w3.org/1999/xhtml">${markdown.split(/\n{2,}/).map((paragraph) => `<p>${escape(paragraph).replace(/\n/g, '<br/>')}</p>`).join('')}</div>`;
    const resource = {
      resourceType: 'DocumentReference',
      id: `ror-${randomUUID()}`,
      status: 'current',
      docStatus: 'final',
      type: { text: 'Research return of results' },
      category: [{ text: '科研机构回流报告' }],
      ...(patientId ? { subject: { reference: `Patient/${patientId}` } } : {}),
      date: this.now().toISOString(),
      author: [{ display: orgName }],
      description: title,
      content: [{ attachment: { contentType: 'text/markdown', data: Buffer.from(utf8(markdown)).toString('base64'), title } }],
      text: { status: 'generated', div },
    };
    await ensureCurrent();
    await this.deps.vault.upsertFhirResource(drop.profileId, resource, attestationId, 'Tier3');
    await ensureCurrent();
    await this.client.burnReturn(drop.dropId, drop.receiptToken).catch(() => undefined);
    await this.store.put(SEALED_IDS.drop(drop.dropId), { ...drop, returnReceived: true });
    await this.deps.vault.appendAuditEvent('RETURN_OF_RESULTS_RECEIVED', 'privacy', { grantId: drop.grantId, demandId: drop.demandId, dropId: drop.dropId, bytes: plaintext.byteLength }, drop.profileId);
    this.logger.info('return of results archived');
    return true;
  }

  /** Scenario C: the next periodic push — same participant identity, same field whitelist, new window. */
  private async pushSubscription(grant: GrantRecord): Promise<void> {
    if (!grant.demandId) throw new Error('subscription grant without a demand');
    const slot = SEALED_IDS.subscription(grant.grantId);
    const subscription = await this.store.open<SubscriptionRecord>(slot, this.store.current.sealed[slot]);
    const { manifest } = await this.demand(grant.profileId, grant.demandId, subscription);
    if (subscription.profileId !== grant.profileId || subscription.grantId !== grant.grantId || subscription.demandId !== grant.demandId ||
        grant.recipientOrgId !== manifest.publisher.org_id || manifest.scenario_type !== 'C_longitudinal') {
      throw new ToolFailure('订阅身份与原授权不一致。', 'preview_mismatch');
    }
    if (!this.deps.firewall) throw new ToolFailure('The privacy firewall (dsh-health-copilot) is required for subscription pushes.', 'firewall_unavailable');
    const interval = manifest.requested_data_schema.longitudinal_schedule?.interval_days ?? 7;
    const now = this.now();
    const window = this.subscriptionWindow(interval, now);
    if (window.from < subscription.windowEnd || !grant.expiresAt || !(Date.parse(grant.expiresAt) > now.getTime())) {
      throw new ToolFailure('未到下一次已授权的随访窗口或期限已过。', 'grant_inactive');
    }
    const sourceRevision = this.sourceRevision(grant.profileId);
    const view = await buildDeliveryPayload(grant.profileId, manifest, { vault: this.deps.vault, omics: this.deps.omics, firewall: this.deps.firewall }, { dateShiftDays: subscription.dateShiftDays, studyPseudonym: subscription.studyPseudonym, now, window, maxRawOmicsBytes: this.options.maxRawOmicsBytes });
    // A resource type or omics domain is not a blanket consent for new fields.
    if (subscription.fixedPayloadDigest !== fixedPayloadDigest(view.payload)) {
      throw new ToolFailure('非穿戴记录已变化，需重新预览并授权。', 'preview_mismatch');
    }
    const record: PreviewRecord = { sourceRevision, policyDigest: subscription.policyDigest, sessionId: subscription.sessionId, manifestDigest: subscription.manifestDigest, previewId: '', profileId: grant.profileId, demandId: grant.demandId, scenarioType: 'C_longitudinal', createdAt: now.toISOString(), expiresAt: now.toISOString(), dateShiftDays: subscription.dateShiftDays, studyPseudonym: subscription.studyPseudonym, payloadJson: stableJson(view.payload) };
    await this.#executeDelivery(grant.profileId, manifest, record, {}, { existingGrant: grant, window });
    this.assertCurrent(grant.profileId, subscription.sessionId);
    this.assertOutboundAllowed();
    subscription.windowEnd = window.to;
    subscription.pushes += 1;
    const next = this.nextSync(now, interval);
    const expired = grant.expiresAt ? Date.parse(next) > Date.parse(grant.expiresAt) : false;
    if (expired) {
      await this.deps.vault.updateConsentGrant(grant.grantId, { status: 'completed' });
      this.store.remove(slot);
    } else {
      await this.store.put(slot, subscription);
      await this.deps.vault.updateConsentGrant(grant.grantId, { nextSyncAt: next });
    }
  }

  /** A missing management token is unknown, never a successful remote revoke. */
  private async remoteRevoke(kind: 'shl' | 'drop', id: string): Promise<string[]> {
    const slot = kind === 'shl' ? SEALED_IDS.shl(id) : SEALED_IDS.drop(id);
    const state = this.store.current;
    this.queueRevoke(kind, id);
    try {
      const record = await this.store.open<ShlRecord | DropRecord>(slot, state.sealed[slot]);
      if (!this.rehearsal || record.relay !== this.rehearsal.relay || record.relay !== this.relayUrl) return ['原中继尚未核实，远端撤销待确认。'];
      if (kind === 'shl' && 'manifestId' in record && record.manifestId === id && record.managementToken) {
        await this.client.revokeShl(id, record.managementToken);
        await this.deps.vault.appendAuditEvent('SHL_REVOKED', 'privacy', { grantId: record.grantId, manifestId: id }, record.profileId);
      } else if (kind === 'drop' && 'dropId' in record && record.dropId === id && record.receiptToken) {
        if (!record.closed) {
          await this.client.terminateDrop(id, record.receiptToken);
          await this.store.put(slot, { ...record, closed: true });
        }
      } else return ['缺少撤销凭据，远端撤销待确认。'];
    } catch (error) {
      if (!(error instanceof RelayClientError && (error.status === 404 || error.status === 410))) return ['远端撤销待确认。'];
    }
    state.pendingRevokes = state.pendingRevokes.filter(item => item.kind !== kind || item.id !== id);
    return [];
  }

  private async pendingVouchers(profileId?: string): Promise<VoucherDetail[]> {
    const out: VoucherDetail[] = [];
    for (const [id, sealed] of Object.entries(this.store.current.sealed)) {
      if (!id.startsWith('voucher:')) continue;
      const record = await this.store.open<PendingVoucherRecord>(id, sealed).catch(() => undefined);
      if (record && (!profileId || record.profileId === profileId)) out.push({ voucherId: `pending:${record.dropId}`, grantId: record.grantId, amountUsdCents: record.amountUsdCents, status: 'unclaimed', issuedAt: record.createdAt });
    }
    return out;
  }

  private async sandbox(): Promise<{ run(request: { script: string; runDir: string; signal?: AbortSignal }): Promise<SandboxRun> }> {
    const { ScriptSandbox } = await import('@lifemesh/dsh-health-autoresearch/sandbox');
    const sandbox = new ScriptSandbox({ timeoutMs: this.options.c2dTimeoutMs, memoryBytes: this.options.c2dMemoryBytes, maxOutputBytes: C2D_MAX_OUTPUT_BYTES }, this.deps.sidecar, { dataDir: this.deps.paths.root, researchRoot: this.deps.paths.researchRuns });
    return sandbox as never;
  }

  /** OpenDP through the sidecar when it is up; the same distribution from the core sampler otherwise. */
  private async noise(_scale: number): Promise<number> {
    // One noise draw per value: OpenDP's Laplace at scale 1/ε through the sidecar, else the inverse-CDF sampler.
    const scale = _scale;
    if (this.deps.sidecar) {
      try {
        const result = await this.deps.sidecar.call('privacy.dp_laplace', { values: [0], epsilon: 1 / scale, clip_bound: 1 }, { timeoutMs: 30_000 });
        return Number(result.noisy[0]);
      } catch {
        // fall through to the local sampler
      }
    }
    return laplaceSample(scale);
  }
}
