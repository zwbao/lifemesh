/**
 * `/api/lifemesh/ui/*` — the data facade the LifeMesh workspaces consume (PRD docs/PRD-Master §4.1).
 *
 * The vault, ingest and omics plugins expose services but no HTTP routes, so the UI plugin
 * gives the browser one authenticated, fenced surface over them: vault lifecycle, profiles,
 * resources, lab trends, wearables, omics, ingestion, backups and the audit chain.
 * Everything that already has routes (matcher, privacy, research, copilot) is consumed
 * directly by the front-end and is not duplicated here.
 *
 * Secrets never travel further than the request: the passphrase is used once and dropped;
 * the mnemonic is returned only on explicit reveal.
 */
import { transferRoute } from './transfer.ts';
import { measurementTime, personalChange, personalPair, comparePersonalDays, localRows, calendarGaps, RECORDED_SLEEP, MAIN_SLEEP, readDailySeries, latestDailySummary, analyteByLoinc, pairedHistory, validPair, type PairQuery, calendarSeries, timelineReader, dayClock, exploreHistory, historyZone, additiveMetric, wearableByMetricType, validBand, type DateBand } from '@lifemesh/dsh-health-core/util';
import { randomUUID } from 'node:crypto';
import {studyRoute,studyPending} from './study.ts';
import { isLocalRequest, requireLocalRequest } from '@lifemesh/dsh-health-core/host';
import { mkdir, readdir, rm, stat, unlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { CatalogError } from '@lifemesh/dsh-health-core/catalog';
import { HttpError, requireUnlocked } from '@lifemesh/dsh-health-core/host';
import type { JsonRoute, JsonRouteRequest } from '@lifemesh/dsh-health-core/host';
import { WEARABLE_METRIC_TYPES } from '@lifemesh/dsh-health-core/contracts';
import type {
  AuditEventRecord,
  FirewallMode,
  FirewallStats,
  HealthIngestService,
  HealthPrivacyExchangeService,
  VoucherBalance,
  SidecarService,
  HealthOmicsService,
  HealthVaultService,
  IngestHintType,
  LabTrendPoint,
  LabTrendSeries,
  OmicsDatasetRecord,
  Opportunity,
  ProfileRecord,
  RadarSubscriptionRecord,
  ResearchRunRecord,
  WearableMetricType,
  WearableSampleInput,
} from '@lifemesh/dsh-health-core/contracts';

const PREFIX = '/api/lifemesh/ui';
const UPLOAD_MAX_BYTES = 64 * 1024 * 1024;
/** Files dragged into the Vault workspace wait here until the pipeline has copied them into the encrypted blob store. */
const UPLOAD_SUBDIR = 'ui-uploads';

/** LOINC codes the Overview cards and the Vault labs tab chart by default. */
export const KEY_LOINC = ['4548-4', '13457-7', '2089-1', '2085-9', '2571-8', '2345-7', '2160-0', '1742-6', '1920-8', '1988-3', '718-7', '3016-0', '1989-3', '33914-3', '3084-1', '6690-2'] as const;

export const WEARABLE_METRICS: readonly WearableMetricType[] = WEARABLE_METRIC_TYPES;

/** Resource groups the Vault workspace tabs and the completeness score are built from. */
const RESOURCE_GROUPS = {
  clinical: ['DocumentReference', 'Encounter', 'DiagnosticReport', 'Condition', 'Procedure', 'Immunization', 'CarePlan'],
  labs: ['Observation'],
  meds: ['MedicationRequest', 'MedicationStatement', 'Medication', 'AllergyIntolerance'],
} as const;

/** How many records make a domain "complete" for the data asset score (a completeness heuristic, not a valuation). */
const DOMAIN_TARGETS: Array<{ key: string; weight: number; full: number }> = [
  { key: 'clinical', weight: 20, full: 5 },
  { key: 'labs', weight: 25, full: 40 },
  { key: 'meds', weight: 15, full: 3 },
  { key: 'wearables', weight: 20, full: 30 },
  { key: 'omics', weight: 20, full: 2 },
];

const HINTS: readonly IngestHintType[] = ['auto', 'pdf', 'image', 'vcf', 'cram', 'fastq', 'h5ad', 'mzml', 'apple_health', 'wearable', 'measurement_table'];

/** Genes the Research workspace's PGx cards look at (CPIC level-A and common pre-emptive panels). */
export const PGX_GENES = ['CYP2C19', 'CYP2D6', 'CYP2C9', 'CYP3A5', 'CYP4F2', 'DPYD', 'TPMT', 'NUDT15', 'SLCO1B1', 'VKORC1', 'HLA-A', 'HLA-B', 'G6PD', 'UGT1A1'] as const;

export interface UiDeps {
  adapterHost?: import('@lifemesh/dsh-health-core/contracts').HostAdapter;
  vault: HealthVaultService;
  ingest?: HealthIngestService;
  privacy?: Pick<HealthPrivacyExchangeService, 'revokeConsentGrant'>;
  omics?: Pick<HealthOmicsService, 'queryVariantsByRegion'>;
  /** The matcher's opportunity cards carry the notification flag and the criterion evidence next to the contract fields. */
  matcher?: { listOpportunities(profileId: string): Promise<OpportunityCard[]> };
  sidecar?: { isRunning(): boolean; call?: SidecarService["call"] };
  firewall?: { mode(): FirewallMode; stats(): FirewallStats };
  /** Which sibling plugins are loaded; the app hides or degrades the workspaces they back. */
  available?: Record<'copilot' | 'privacy' | 'research', boolean> & {modelSelected?:boolean};
  /** Data directory the vault lives in (`DataPaths.root`): uploads go to `<root>/tmp/ui-uploads`. */
  dataDir: string;
  /** Mounted version of the standalone app, reported by `GET /api/lifemesh/ui/manifest`. */
  appVersion: string;
  mountPath?: string;
}

type Body = Record<string, unknown>;

type OpportunityCard = Opportunity & { notify?: boolean; criteria?: unknown };

// The renderer uses the same counts on the home page and source view.
// Do not return platform paths, diagnostics or genotype rows as progress.
const compactDataset = (d: OmicsDatasetRecord) => {
  const count = d.qcMetrics?.indexed_into_tiledb;
  return {
    datasetId: d.datasetId, omicsModality: d.omicsModality, format:d.rawFileFormat, referenceGenome: d.referenceGenome,
    meanCoverageX: d.meanCoverageX, indexedStatus: d.indexedStatus, provenanceTier: d.provenanceTier,
    ...(d.indexedStatus === 'ready' && typeof count==='number' && Number.isSafeInteger(count) && count>=0 ? { variantRecords:count } : {}),
  };
};

const str = (value: unknown): string | undefined => (typeof value === 'string' && value.trim() ? value.trim() : undefined);
const int = (value: unknown): number | undefined => {
  if (value === undefined || value === null || value === '') return undefined;
  const n = Number(value);
  return Number.isFinite(n) ? Math.trunc(n) : undefined;
};
/** Throw a 400. Declared as a function so TypeScript narrows after `x ?? bad(…)` guards. */
// The UI promises a folder on the machine running DSH. A remote target requires a
// separate client with its own destination review. Do not interpret a pasted URL as consent.
function backupDirectory(raw: unknown): string {
  const value = str(raw);
  if(value && !/[\x00-\x1f]/.test(value)){
    try{
      const source=value.startsWith('file://') ? fileURLToPath(value) : value;
      if(path.isAbsolute(source) && !/^[/\\]{2}/.test(source) && source !== path.parse(source).root &&
         (!value.startsWith('file://') || !new URL(value).host)) return source;
    }catch { /* Invalid location, including non-local file URLs. */ }
  }
  return bad('请填写这台设备上的备份目录。','backup_folder');
}

function bad(message: string, code = 'invalid_body'): never {
  throw new HttpError(400, message, code);
}

function summarizeSeries(series: LabTrendSeries, keep = 12) {
  const points = [...series.points].sort((a, b) => a.observedAt.localeCompare(b.observedAt));
  const numeric = points.filter((p) => p.valueNumeric !== undefined);
  const latest = points.at(-1);
  const previous = numeric.at(-2);
  return {
    key: series.key,
    ...(series.unitUnverified ? { unitUnverified: true } : {}),
    analyteName: analyteByLoinc(series.loincCode)?.zh ?? series.analyteName,
    originalName: series.analyteName,
    terms: analyteByLoinc(series.loincCode)?.aliases ?? [],
    referenceSource: series.referenceSource,
    loincCode: series.loincCode,
    unitUcum: series.unitUcum,
    refRangeLow: series.refRangeLow,
    refRangeHigh: series.refRangeHigh,
    pointCount: points.length,
    latest: latest ? { value: latest.valueNumeric, raw: latest.rawValueText, observedAt: latest.observedAt, flag: latest.interpretationFlag ?? null, refRangeLow: latest.refRangeLow, refRangeHigh: latest.refRangeHigh, tier: latest.provenanceTier } : null,
    previous: previous ? { value: previous.valueNumeric, observedAt: previous.observedAt } : null,
    slopePerYear: series.slopePerYear,
    changeRatio: series.changeRatio,
    points: points.slice(-keep),
  };
}

function resourceSummary(resource: Record<string, unknown>): string {
  const code = resource.code as { coding?: Array<{ display?: string; code?: string }>; text?: string } | undefined;
  const coding = code?.coding?.[0];
  const text = code?.text ?? coding?.display ?? coding?.code;
  const value = (resource as { valueQuantity?: { value?: number; unit?: string } }).valueQuantity;
  const parts = [text];
  if (value) parts.push(`${value.value}${value.unit ? ` ${value.unit}` : ''}`);
  const when = (resource.effectiveDateTime as string | undefined) ?? (resource.issued as string | undefined) ?? (resource.date as string | undefined) ?? (resource.recordedDate as string | undefined);
  if (when) parts.push(String(when).slice(0, 10));
  const status = resource.status as string | undefined;
  if (status && status !== 'final') parts.push(status);
  return parts.filter(Boolean).join(' · ');
}

function shortDate(iso: string | undefined): string | null {
  return iso ? iso.slice(0, 10) : null;
}

export function buildUiRoutes(deps: UiDeps): JsonRoute[] {
  const { vault } = deps;
  const smartOnFhir = new Map<string, { session: object; profileId: string; result: Promise<{ importedCount: number }> }>();
  const uploadDir = path.join(deps.dataDir, 'tmp', UPLOAD_SUBDIR);

  const unlocked = (what: string) => requireUnlocked(!vault.isUnlocked(), what);
  /** The active profile id, or undefined while locked or before the first profile exists. */
  const activeProfile = (): string | undefined => {
    try {
      return vault.isUnlocked() ? vault.getActiveProfileId() : undefined;
    } catch {
      return undefined;
    }
  };
  const requestedProfile = (req: JsonRouteRequest, body?: Body): string => {
    const id = str(body?.profile_id) ?? str(req.query.get('profile_id')) ?? activeProfile();
    if (!id) bad('profile_id is required (no active profile)', 'missing_profile');
    return id;
  };
  const profileId = (req: JsonRouteRequest, body?: Body): string => {
    const target = requestedProfile(req, body);
    if (target !== activeProfile() || req.query.getAll('profile_id').some(key => key !== target) ||
        (body?.profile_id !== undefined && body.profile_id !== target)) {
      throw new HttpError(409, '请先切换到目标档案。', 'profile_changed');
    }
    return target;
  };
  const service = <T>(value: T | undefined, name: string): T => {
    if (!value) throw new HttpError(503, `the ${name} plugin is not loaded`, 'service_unavailable');
    return value;
  };
  const profileRecord = async (id: string): Promise<ProfileRecord> => {
    const profile = await vault.getProfile(id);
    if (!profile) throw new HttpError(404, `profile ${id} does not exist`, 'profile_not_found');
    return profile;
  };
  /** The passphrase of a request body; used once by the handler and never stored. */
  function pass(body: Body): string {
    const value = str(body.passphrase);
    if (!value) bad('body must include a non-empty passphrase', 'passphrase_required');
    return value;
  }

  /** Expire yesterday's abandoned uploads so a dropped request never leaks disk. */
  const sweepUploads = async (): Promise<void> => {
    const cutoff = Date.now() - 24 * 3600_000;
    for (const name of await readdir(uploadDir).catch(() => [] as string[])) {
      const file = path.join(uploadDir, name);
      const info = await stat(file).catch(() => undefined);
      if (info && info.mtimeMs < cutoff) await rm(file, { force: true }).catch(() => undefined);
    }
  };

  const ledgerScope = (req: JsonRouteRequest, body?: Body) => {
    requireLocalRequest(req);
    const id = profileId(req, body);
    const session = vault.localSession;
    const check = () => {
      if (!session || vault.localSession !== session || id !== activeProfile()) {
        throw new HttpError(409, '档案已切换，请重新打开。', 'profile_changed');
      }
    };
    check();
    return { id, check };
  };
  const balanceView = ({ readyCents, unclaimedCents, redeemedCents, donatedCents }: VoucherBalance) =>
    ({ readyCents, unclaimedCents, redeemedCents, donatedCents });

  const overview = async (req: JsonRouteRequest): Promise<unknown> => {
    unlocked('the overview');
    const { id, check } = ledgerScope(req);
    const profile = await profileRecord(id);
    const since = new Date(Date.now() - 365 * 86_400_000).toISOString();
    const [resources, series, datasets, radar, opportunities, grants, wallet, audit, imports] = await Promise.all([
      vault.queryFhirResources({ profileId: id, limit: 5000 }),
      vault.queryLabsTrend({ profileId: id, includeSource:true }),
      vault.listOmicsDatasets(id),
      vault.listRadarSubscriptions(id),
      deps.matcher ? deps.matcher.listOpportunities(id).catch(() => [] as OpportunityCard[]) : Promise.resolve([] as OpportunityCard[]),
      vault.listConsentGrants(id),
      vault.voucherBalance(id),
      vault.listAuditEvents(1000).catch(() => [] as AuditEventRecord[]),
      vault.importFacts?.(id).catch(() => undefined),
    ]);
    const wearables = await vault.queryWearables({ profileId: id, metrics: [...WEARABLE_METRICS], granularity: 'daily', dateFrom: since }).catch(() => []);
    // The profile's own Patient record is scaffolding every profile has; it is not clinical data.
    const clinical = resources.filter((r) => r.resourceType !== 'Patient');
    const count = (types: readonly string[]) => clinical.filter((r) => types.includes(r.resourceType)).length;
    const byType: Record<string, number> = {};
    for (const r of clinical) byType[r.resourceType] = (byType[r.resourceType] ?? 0) + 1;
    const counts: Record<string, number> = { clinical: count(RESOURCE_GROUPS.clinical), labs: count(RESOURCE_GROUPS.labs), meds: count(RESOURCE_GROUPS.meds), wearables: wearables.length, omics: datasets.filter((d) => d.indexedStatus === 'ready').length };
    const domains = DOMAIN_TARGETS.map((d) => ({ key: d.key, weight: d.weight, records: counts[d.key] ?? 0, coverage: Math.min(1, (counts[d.key] ?? 0) / d.full) }));
    const assetScore = Math.round(domains.reduce((sum, d) => sum + d.weight * d.coverage, 0));
    const summarized = series.map((s) => summarizeSeries(s));
    const comparable = summarized.filter((s) => !s.unitUnverified);
    const preferredLabs = KEY_LOINC.map((code) => comparable.find((s) => s.loincCode === code) ?? comparable.find((s) => s.key === code || (code === '4548-4' && s.key === 'hba1c'))).filter((s): s is NonNullable<typeof s> => Boolean(s));
    const keyLabs = [...new Set([...preferredLabs,...comparable])].slice(0,Math.max(6,preferredLabs.length));
    const channels = await vault.wearableInventory?.(id) ?? [];
    const flagWeight: Record<string, number> = { HH: 3, LL: 3, H: 2, L: 2, A: 2, POS: 2 };
    const abnormal = series
      .flatMap((s) => s.points.filter((p) => p.interpretationFlag && p.interpretationFlag !== 'N' && p.interpretationFlag !== 'NEG').map((p) => ({ ...p, analyteName: s.analyteName, unitUcum: s.unitUcum })))
      .filter((p) => p.observedAt >= since)
      .sort((a, b) => b.observedAt.localeCompare(a.observedAt))
      .slice(0, 12);
    const lastBackup = audit.filter((e) => e.eventType === 'BACKUP_EXPORTED').sort((a, b) => b.seqId - a.seqId)[0];
    const recent = vault.measurements?.query({ profileId: id, points: 1, series: 1 });
    const unread = opportunities.filter((o) => o.notify === true && !o.match.userDismissed).length;
    const highestTier = await vault.highestProvenanceTier(id);
    check();
    return {
      profile,
      domains,
      assetScore,
      counts,
      byType,
      keyLabs,
      measurements: recent && {
        version: recent.catalog.version, totalSeries: recent.totalSeries, totalSources: recent.totalSources,
        waiting: recent.issues.find(i => i.reason === 'waiting')?.count ?? 0,
        review: recent.issues.filter(i => i.reason !== 'waiting').reduce((n, i) => n + i.count, 0),
        upgrade: recent.catalog.problem === 'upgrade_required',
      },
      unverifiedUnits: summarized.length - comparable.length,
      abnormal,
      history: { files:imports?.files, omics:imports?.omics, wearableReadings:imports?.wearables.stored, labSeries: series.length, labDays: new Set(series.flatMap(s=>s.points.map(p=>p.observedAt.slice(0,10)))).size, wearableMetrics:channels.length,hasApple:!!(imports?.wearables.latestAppleImport && deps.ingest?.appleSleepIntervals) },
      channels: channels.flatMap(c=>{
        const term=wearableByMetricType(c.metric);
        return term?[{key:c.metric,name:term.zh,english:term.en,readings:c.count,terms:[term.zh,term.en,...term.aliases,...(term.metricType.startsWith('bp_')?['血压','blood pressure']:[])],last:c.latest.slice(0,7)}]:[];
      }),
      wearables: { days: new Set(wearables.map(w=>w.bucketStart.slice(0,10))).size, metrics: [...new Set(wearables.map((w) => w.metricType))] },
      omics: { datasets: datasets.filter(d=>d.profileId===id).map(compactDataset) },
      radar: { subscriptions: radar.length, unreadAlerts: radar.reduce((sum, r) => sum + r.unreadAlertsCount, 0) },
      opportunities: { total: opportunities.length, unread, highMatch: opportunities.filter((o) => o.match.matchStatus === 'HIGH_MATCH').length },
      grants: { active: grants.filter((g) => g.profileId === id && g.status === 'active').length, revoked: grants.filter((g) => g.profileId === id && g.status === 'revoked').length },
      wallet: balanceView(wallet),
      highestTier,
      lastBackupAt: lastBackup?.createdAt ?? null,
      generatedAt: new Date().toISOString(),
    };
  };

  // Local forms create new self-reports only. A clinician's id, issuer,
  // source or revision clock can never be assigned by a manual request.
  async function writeResource(req: JsonRouteRequest): Promise<unknown> {
    const body = (req.body ?? {}) as Body;
    const { id, check } = ledgerScope(req, body);
    if (req.method === 'DELETE') {
      const uid = str(body.resource_uid) ?? bad('body must include resource_uid');
      const row = await vault.getFhirResource(uid);
      check();
      if (!row || row.profileId !== id || row.resourceType === 'Patient') {
        throw new HttpError(404, '找不到当前档案中的临床记录。', 'resource_not_found');
      }
      await vault.deleteFhirResource(uid);
      check();
      return { deleted: uid };
    }
    const fhir = body.fhir_json;
    if (!fhir || typeof fhir !== 'object' || Array.isArray(fhir)) bad('body must include fhir_json (a FHIR resource)');
    const input = fhir as Record<string, unknown>;
    if (typeof input.resourceType !== 'string' || !input.resourceType || input.resourceType === 'Patient') bad('请录入当前档案的临床记录。');
    if (body.tier !== undefined && body.tier !== 'Tier3') bad('手动添加只能标记为本人提供。');
    const resource = { ...input, resourceType: input.resourceType, id: `res-${randomUUID()}`, meta: { source: 'urn:lifemesh:manual' } };
    const tier = 'Tier3';
    const attestation = await vault.createAttestation(id, { tier, verificationMethod: 'self_reported_manual' });
    check();
    const resourceUid = await vault.upsertFhirResource(id, resource, attestation.attestationId, tier, undefined, { userVerified: true });
    check();
    return { resourceUid, resourceType: resource.resourceType, tier };
  }

  // Import responses can contain review drafts. Bind both the work and the
  // response to the same unlocked profile for the whole request.
  const duringImport = (run: (req: JsonRouteRequest, id: string, check: () => void) => Promise<unknown>) =>
    async (req: JsonRouteRequest) => {
      requireLocalRequest(req);
      unlocked('ingestion');
      const body = (req.body ?? {}) as Body;
      const id = requestedProfile(req, body);
      const session = vault.localSession;
      let expired = false;
      const stop = vault.on('lock', () => { expired = true; });
      const check = () => {
        unlocked('ingestion');
        const status = vault.statusDetail();
        if (!session || expired || vault.localSession !== session || activeProfile() !== id || status.mnemonicChallengePending || status.passphraseResetRequired ||
            (body.profile_id !== undefined && body.profile_id !== id) || req.query.getAll('profile_id').some(value => value !== id)) {
          throw new HttpError(403, '请在当前档案中重新操作。', 'profile_changed');
        }
      };
      try {
        check();
        const result = await run(req, id, check);
        check();
        return result;
      } catch (error) {
        check();
        throw error;
      } finally {
        stop();
      }
    };
  const importJob = async (id: string, jobId: string) => {
    const job = await vault.getIngestionJob(jobId);
    if (!job || job.jobId !== jobId || job.profileId !== id) throw new HttpError(404, '找不到这条导入记录。', 'job_not_found');
    return job;
  };

  const routes: JsonRoute[] = [
    studyRoute(vault),
    transferRoute(deps, HINTS, duringImport, importJob),
    // ---- lifecycle -----------------------------------------------------------------------------------------
    {
      path: `${PREFIX}/manifest`,
      methods: ['GET'],
      handler: async () => ({
        version: deps.appVersion,
        icon: `${deps.mountPath ?? '/lifemesh'}/lifemesh.svg`,
        keyLabs: KEY_LOINC,
        wearableMetrics: WEARABLE_METRICS,
        ingestHints: HINTS,
        services: { ingest: Boolean(deps.ingest), omics: Boolean(deps.omics), matcher: Boolean(deps.matcher), sidecar: Boolean(deps.sidecar), firewall: Boolean(deps.firewall), ...(deps.available ?? { copilot: false, privacy: false, research: false }) },
        uploadMaxBytes: UPLOAD_MAX_BYTES,
      }),
    },
    {
      path: `${PREFIX}/status`,
      methods: ['GET'],
      handler: async (req) => {
        const detail = vault.statusDetail();
        const studyId=studyPending(req,vault,detail.activeProfileId);
        const localViewId=detail.activeProfileId && vault.pendingLocalRows?.(detail.activeProfileId)?.id;
        if (req.query.get('passive') === '1') {
          // Calling listProfiles or listIngestionJobs here resets the inactivity
          // timer, preventing a vault left open in a browser from locking.
          const c = vault.isUnlocked() && !detail.mnemonicChallengePending ? vault.measurements?.status() : undefined;
          return {
            status: detail.status, activeProfileId: detail.activeProfileId, localViewId, studyId,
            catalog: c && { version: c.version, indexing: c.indexing, problem: c.problem, expired: c.expired, autoUpdate: c.autoUpdate, checkedAt: c.checkedAt },
          };
        }
        const profiles = vault.isUnlocked() ? await vault.listProfiles() : [];
        return {
          ...detail,
          localViewId,studyId,
          profiles,
          sidecarRunning: deps.sidecar?.isRunning() ?? false,
          firewall: deps.firewall ? { mode: deps.firewall.mode() } : null,
          pendingReviews: vault.isUnlocked() && detail.activeProfileId ? (await vault.listIngestionJobs(detail.activeProfileId, 'awaiting_user_review').catch(() => [])).length : 0,
        };
      },
    },
    {
      path: `${PREFIX}/init/local`,
      methods: ['POST'],
      handler: async (req) => {
        if (vault.status !== 'uninitialized') throw new HttpError(409, '这台设备已有资料，请解锁。', 'vault_initialized');
        const body=(req.body??{}) as Body;
        await vault.initLocal(pass(body),body.locale==='en'?'en':'zh');
        return { status: vault.status };
      },
    },
    {
      path: `${PREFIX}/init/defer`,
      methods: ['POST'],
      handler: async (req) => {
        await vault.deferMnemonicChallenge(pass(req.body as Body));
        return { status: vault.status };
      },
    },
    {
      path: `${PREFIX}/init`,
      methods: ['POST'],
      handler: async (req) => {
        const body = req.body as Body;
        if (vault.status !== 'uninitialized') throw new HttpError(409, `the vault is already ${vault.status}`, 'vault_initialized');
        const init = await vault.init(pass(body));
        return { status: vault.status, challengePositions: init.challengePositions, mnemonic24Words: init.mnemonic24Words };
      },
    },
    {
      path: `${PREFIX}/init/confirm`,
      methods: ['POST'],
      handler: async (req) => {
        const body = req.body as Body;
        if (!Array.isArray(body.words)) bad('body must be {"words": string[]} — the three challenge words in order');
        const result = await vault.confirmMnemonicChallenge((body.words as unknown[]).map((w) => String(w ?? '').trim().toLowerCase()));
        return { ...result, status: vault.status };
      },
    },
    {
      path: `${PREFIX}/unlock`,
      methods: ['POST'],
      handler: async (req) => {
        const body = req.body as Body;
        if (vault.status === 'uninitialized') throw new HttpError(409, 'the vault has not been initialised', 'vault_uninitialized');
        const mnemonic = str(body.mnemonic);
        if (mnemonic) await vault.unlockWithMnemonic(mnemonic, str(body.passphrase));
        else {
          const passphrase = str(body.passphrase);
          // With keychain unlock enabled an empty passphrase lets the OS keychain answer instead.
          if (passphrase) await vault.unlock(passphrase);
          else if (vault.keychainUnlockEnabled()) await vault.unlock();
          else bad('body must include passphrase or mnemonic', 'passphrase_required');
        }
        return vault.statusDetail();
      },
    },
    {
      path: `${PREFIX}/lock`,
      methods: ['POST'],
      handler: async () => {
        if (vault.isUnlocked()) await vault.lock();
        return { status: vault.status };
      },
    },
    {
      path: `${PREFIX}/keychain`,
      methods: ['POST'],
      handler: async (req) => {
        const body = req.body as Body;
        unlocked('keychain settings');
        if (body.enabled === true) await vault.enableKeychainUnlock(pass(body));
        else if (body.enabled === false) await vault.disableKeychainUnlock();
        else bad('body must be {"enabled": boolean, "passphrase"?: string}');
        return { keychainUnlockEnabled: vault.keychainUnlockEnabled() };
      },
    },
    {
      path: `${PREFIX}/passphrase`,
      methods: ['POST'],
      handler: async (req) => {
        const body = req.body as Body;
        unlocked('changing the passphrase');
        const next = str(body.new_passphrase);
        if (!next || next.length < 8) bad('new_passphrase must be at least 8 characters', 'passphrase_required');
        // After a mnemonic-only unlock there is no current passphrase to present: the vault itself insists on a new one.
        if (!str(body.passphrase) && vault.statusDetail().passphraseResetRequired) await vault.resetPassphrase(next);
        else await vault.changePassphrase(pass(body), next);
        return { ok: true };
      },
    },
    {
      path: `${PREFIX}/mnemonic/reveal`,
      methods: ['POST'],
      handler: async (req) => vault.revealMnemonic(pass(req.body as Body)),
    },
    {
      path: `${PREFIX}/mnemonic/verify`,
      methods: ['POST'],
      handler: async (req) => {
        const body = req.body as Body;
        const positions = body.positions;
        const words = body.words;
        if (!Array.isArray(positions) || !Array.isArray(words) || positions.length !== words.length || positions.length === 0) bad('body must be {"positions": number[], "words": string[]} of equal length');
        const mnemonic = (await vault.revealMnemonic(pass(body))).split(' ');
        const wrongPositions: number[] = [];
        (positions as unknown[]).forEach((pos, i) => {
          const p = int(pos);
          if (p === undefined || p < 0 || p >= mnemonic.length || mnemonic[p] !== String((words as unknown[])[i] ?? '').trim().toLowerCase()) wrongPositions.push(p ?? -1);
        });
        return { ok: wrongPositions.length === 0, wrongPositions };
      },
    },

    // ---- profiles ------------------------------------------------------------------------------------------
    {
      path: `${PREFIX}/profiles`,
      methods: ['GET', 'POST'],
      handler: async (req) => {
        unlocked('profiles');
        if (req.method === 'POST') {
          const body = req.body as Body;
          const displayName = str(body.display_name);
          const relationship = str(body.relationship);
          const biologicalSex = str(body.biological_sex);
          const genome = str(body.default_reference_genome) ?? 'GRCh38';
          if (!displayName) bad('display_name is required');
          if (relationship !== 'self' && relationship !== 'parent' && relationship !== 'spouse' && relationship !== 'child' && relationship !== 'other') bad('relationship must be self | parent | spouse | child | other');
          if (biologicalSex !== 'male' && biologicalSex !== 'female' && biologicalSex !== 'other' && biologicalSex !== 'unknown') bad('biological_sex must be male | female | other | unknown');
          if (genome !== 'GRCh37' && genome !== 'GRCh38' && genome !== 'T2T-CHM13') bad('default_reference_genome must be GRCh37 | GRCh38 | T2T-CHM13');
          // An emptied form field arrives as "" — treat it as "not given".
          const birthYear = int(body.birth_year);
          if (str(body.birth_year) !== undefined && birthYear === undefined) bad('birth_year must be a number');
          if (body.allow_demand_matching === true) {
            requireLocalRequest(req);
            const session = vault.localSession;
            await vault.reauthenticate(pass(body));
            if (!session || session !== vault.localSession) throw new HttpError(409, '档案已切换', 'profile_changed');
          }
          const created = await vault.createProfile({ displayName, relationship: relationship as ProfileRecord['relationship'], biologicalSex: biologicalSex as ProfileRecord['biologicalSex'], ...(birthYear !== undefined ? { birthYear } : {}), defaultReferenceGenome: genome as ProfileRecord['defaultReferenceGenome'], allowDemandMatching: body.allow_demand_matching === true, allowAnonymousCount: body.allow_demand_matching === true && body.allow_anonymous_count === true });
          if (body.activate === true) vault.setActiveProfileId(created.profileId);
          return { profile: created, activeProfileId: vault.getActiveProfileId() };
        }
        const profiles = await vault.listProfiles();
        return { profiles, activeProfileId: activeProfile() };
      },
    },
    {
      path: `${PREFIX}/profiles/switch`,
      methods: ['POST'],
      handler: async (req) => {
        const id = requestedProfile(req, req.body as Body);
        unlocked('switching profiles');
        await profileRecord(id);
        vault.setActiveProfileId(id);
        vault.touch();
        return { activeProfileId: vault.getActiveProfileId() };
      },
    },
    {
      path: `${PREFIX}/profiles/update`,
      methods: ['POST'],
      handler: async (req) => {
        const body = req.body as Body;
        unlocked('updating the profile');
        const id = profileId(req, body);
        const patch: Record<string, unknown> = {};
        if (str(body.display_name)) patch.displayName = str(body.display_name);
        if (str(body.relationship)) patch.relationship = str(body.relationship);
        if (str(body.biological_sex)) patch.biologicalSex = str(body.biological_sex);
        if (int(body.birth_year)) patch.birthYear = int(body.birth_year);
        if (str(body.default_reference_genome)) patch.defaultReferenceGenome = str(body.default_reference_genome);
        if (typeof body.allow_demand_matching === 'boolean') patch.allowDemandMatching = body.allow_demand_matching;
        if (typeof body.allow_anonymous_count === 'boolean') patch.allowAnonymousCount = body.allow_anonymous_count;
        if (patch.allowDemandMatching === false) patch.allowAnonymousCount = false;
        if (patch.allowDemandMatching !== undefined || patch.allowAnonymousCount !== undefined) {
          const session = vault.localSession;
          if (activeProfile() !== id) throw new HttpError(409, '档案已切换', 'profile_changed');
          const current = await profileRecord(id);
          if (patch.allowAnonymousCount === true && !(patch.allowDemandMatching ?? current.allowDemandMatching)) bad('请先允许本机研究匹配');
          // A stale form must never restore a permission the user just disabled.
          if (patch.allowDemandMatching === true && current.allowDemandMatching) delete patch.allowDemandMatching;
          if (patch.allowAnonymousCount === true && current.allowAnonymousCount) delete patch.allowAnonymousCount;
          if (patch.allowDemandMatching === true || patch.allowAnonymousCount === true) {
            requireLocalRequest(req);
            if (!session || body.profile_id !== id) throw new HttpError(409, '请确认当前档案', 'profile_changed');
            await vault.reauthenticate(pass(body));
          }
          if (session !== vault.localSession || activeProfile() !== id) throw new HttpError(409, '档案已切换', 'profile_changed');
        }
        if (str(body.ancestry_self_report)) patch.ancestrySelfReport = str(body.ancestry_self_report);
        return { profile: await vault.updateProfile(id, patch as never) };
      },
    },
    {
      path: `${PREFIX}/profiles/detail`,
      methods: ['GET'],
      handler: async (req) => {
        unlocked('the profile');
        const id = profileId(req);
    // The FHIR Patient id the profile's resources point at (manual entry builds `subject.reference` from it);
        // the Patient record itself is scaffolding, not clinical data, so it is not counted.
        const [profile, tier, counts, patients] = await Promise.all([profileRecord(id), vault.highestProvenanceTier(id), vault.countFhirResources(id), vault.countFhirResources(id, ['Patient'])]);
        return { profile, ...(tier ? { highestTier: tier } : {}), resourceCount: Math.max(0, counts - patients), patientId: String(vault.patientResource(id)?.id ?? '') };
      },
    },

    // ---- data -------------------------------------------------------------------------------------------------
    // One route for list / create / delete: the dsh web server refuses a second registration of the same path.
    {
      path: `${PREFIX}/resources`,
      methods: ['GET', 'POST', 'DELETE'],
      handler: async (req) => {
        unlocked('resources');
        if (req.method !== 'GET') return writeResource(req);
        const { id, check } = ledgerScope(req);
        const types = (req.query.get('types') ?? '').split(',').map((t) => t.trim()).filter(Boolean);
        const rows = await vault.queryFhirResources({ profileId: id, resourceTypes: types.length ? types : undefined, limit: Math.min(int(req.query.get('limit')) ?? 2000, 5000) });
        check();
        return {
          profileId: id,
          resources: rows.filter((r) => r.resourceType !== 'Patient').map((r) => ({ resourceUid: r.resourceUid, resourceType: r.resourceType, id: String(r.fhirJson.id ?? ''), effectiveDate: r.effectiveDate ?? shortDate(r.fhirJson.effectiveDateTime as string | undefined), tier: r.provenanceTier, userVerified: r.userVerified, summary: resourceSummary(r.fhirJson) })),
        };
      },
    },
    {
      path: `${PREFIX}/resource`,
      methods: ['GET'],
      handler: async (req) => {
        unlocked('the resource');
        const { id, check } = ledgerScope(req);
        const uid = req.query.get('uid') ?? '';
        const row = await vault.getFhirResource(uid);
        check();
        if (!row || row.profileId !== id || row.resourceType === 'Patient') {
          throw new HttpError(404, '找不到当前档案中的临床记录。', 'resource_not_found');
        }
        return row;
      },
    },
    {
      // Search terms and measurement identifiers stay out of URLs and HTTP access logs.
      path: `${PREFIX}/measurements`,
      methods: ['POST'],
      handler: async (req) => {
        unlocked('measurements');
        const body = (req.body ?? {}) as Body;
        const id = profileId(req, body);
        if (body.passive === true) {
          if (id !== activeProfile()) throw new HttpError(409, '档案已切换', 'profile_changed');
        } else await profileRecord(id);
        try {
          return service(vault.measurements, 'measurement catalog').query({
            profileId: id, definitionId: str(body.definition_id),
            search: str(body.search)?.slice(0, 160), offset: int(body.offset), series: int(body.series),
            points: int(body.points), from: str(body.from), to: str(body.to),
          });
        } catch (error) {
          if (error instanceof RangeError) bad('Invalid time window');
          throw error;
        }
      },
    },
    {
      path: `${PREFIX}/measurements/preview`,
      methods: ['POST'],
      handler: async (req) => {
        unlocked('private table preview');
        const body=(req.body??{}) as Body;
        const id=str(body.profile_id),source=str(body.source_id);
        if(!id || id!==activeProfile() || !source)throw new HttpError(409,'请返回当前档案选择原表。','profile_changed');
        const catalog=service(vault.measurements,'measurement catalog');
        try{
          if(catalog.previewTable)return catalog.previewTable(id,source);
        }catch{ /* parser diagnostics can contain cell contents */ }
        throw new HttpError(422,'无法安全分列。请在原文件中核对编码、引号和分隔符。','preview_unavailable');
      },
    },
    {
      path: `${PREFIX}/measurements/adapt`,
      methods: ['POST'],
      handler: async (req) => {
        unlocked('local adaptation');
        const body = (req.body ?? {}) as Body;
        const id = str(body.profile_id);
        if (!id || id !== activeProfile()) throw new HttpError(409, '档案已切换，请重新打开试算。', 'profile_changed');
        const adapt = service(vault.measurements?.adaptation, 'local adaptation');
        const only = (...keys:string[]) => Object.keys(body).every(k => k==='action' || k==='profile_id' || keys.includes(k));
        try {
          if (body.action==='cancel' && only()) { adapt.cancel(); return { cancelled:true }; }
          if (body.action==='consent' && typeof body.enabled==='boolean' && only('enabled','passphrase')) {
            return await adapt.consent(id,body.enabled,body.enabled ? pass(body) : undefined);
          }
          if (body.action==='prepare' && only()) return await adapt.prepare(id,deps.adapterHost?.selection());
          if (body.action==='solve' && body.consent===true && typeof body.token==='string' && only('consent','token')) {
            return await adapt.solve(id,body.token,service(deps.adapterHost, 'DSH model'));
          }
          if (body.action==='use' && typeof body.token==='string' && only('token')) {
            adapt.use(id,body.token);
            return { applied:true };
          }
          if (body.action==='undo' && typeof body.demand==='string' && only('demand')) {
            adapt.undo(id,body.demand);
            return { removed:true };
          }
          bad('请先获取本机预览。调用模型需主动选择。','adaptation_request');
        } catch (error) {
          unlocked('local adaptation');
          if (error instanceof HttpError) throw error;
          if (error instanceof CatalogError) {
            if (error.code === 'interrupted' || error.code === 'conflict') throw new HttpError(409, '档案、模型或规则已变化，请重新试算。', error.code);
            if (error.code === 'network') throw new HttpError(503, '暂时无法获取共享规则，本机数据已保留。', error.code);
            throw new HttpError(409, '无法验证公开规则，请先检查目录更新和发布来源。', error.code);
          }
          if (body.action==='consent') throw new HttpError(403, '未能更改互验设置，请核对保险库口令。','adaptation_consent');
          throw new HttpError(422, body.action==='solve' ? '本次 DSH 请求未完成，没有自动重试。' : '当前格式暂时无法试算。','adaptation_failed');
        }
      },
    },
    {
      path: `${PREFIX}/measurements/feedback`,
      methods: ['POST'],
      handler: async (req) => {
        unlocked('compatibility feedback');
        const body = (req.body ?? {}) as Body;
        const id = str(body.profile_id);
        if (!id || id !== activeProfile()) throw new HttpError(409, '档案已切换，请重新核对。', 'profile_changed');
        const feedback = service(vault.measurements?.feedback, 'compatibility feedback');
        try {
          if (body.action === 'cancel') { feedback.cancel(); return { cancelled: true }; }
          if (body.action === 'preview') return await feedback.preview(id);
          if (body.action === 'send' && body.consent === true && typeof body.nonce === 'string' &&
              Object.keys(body).every(k => ['action', 'nonce', 'profile_id', 'consent', 'passphrase'].includes(k))) {
            await feedback.send(id, body.nonce, pass(body));
            return { sent: true };
          }
          bad('请先预览并同意发送这一项。', 'feedback_consent');
        } catch (e) {
          unlocked('compatibility feedback');
          if (e instanceof CatalogError) {
            if (e.code === 'interrupted' || e.code === 'conflict') throw new HttpError(409, '预览已失效，请重新核对后发送。', e.code);
            if (e.code === 'network') throw new HttpError(503, body.action === 'send'
              ? '未收到回执。可以重新预览并重试，重复提交不会重复计数。' : '暂时无法获取公开词表，请稍后再试。', e.code);
            throw new HttpError(400, '无法验证公开词表，已停止反馈。请检查来源、公钥和有效期。', e.code);
          }
          throw e;
        }
      },
    },
    {
      path: `${PREFIX}/measurements/check`,
      methods: ['POST'],
      handler: async () => {
        unlocked('catalog updates');
        const catalog = service(vault.measurements, 'measurement catalog');
        try { return await catalog.checkForUpdates(); }
        catch (error) {
          unlocked('catalog updates');
          if (error instanceof CatalogError) return { ...catalog.status(), problem: error.code };
          throw error;
        }
      },
    },
    {
      path: `${PREFIX}/measurements/automatic`,
      methods: ['POST'],
      handler: async (req) => {
        unlocked('catalog settings');
        const enabled = (req.body as Body)?.enabled;
        if (typeof enabled !== 'boolean') bad('enabled must be boolean');
        const catalog = service(vault.measurements, 'measurement catalog');
        if (!catalog.status().canToggle) throw new HttpError(409, 'Automatic updates disabled by host', 'catalog_unconfigured');
        return catalog.setAutomatic(enabled);
      },
    },
    {
      path: `${PREFIX}/measurements/export`,
      methods: ['POST'],
      handler: async (req) => {
        unlocked('measurement export');
        const body = (req.body ?? {}) as Body;
        const id = profileId(req, body);
        const definitionId = str(body.definition_id) ?? bad('Missing definition');
        await vault.reauthenticate(pass(body));
        if (id !== activeProfile()) throw new HttpError(409, '档案已切换，请重新核对。', 'profile_changed');
        const data = service(vault.measurements, 'measurement catalog').query({ profileId: id, definitionId, points: 60 });
        const item = data.series[0];
        if (!item || data.catalog.version !== body.version) throw new HttpError(409, '检测目录已更新，请重新核对。', 'catalog_changed');
        await vault.appendAuditEvent('MEASUREMENT_EXPORT_PREPARED', 'user', { catalog: data.catalog.version }, id);
        return { version: data.catalog.version, reader: data.catalog.reader, series: item };
      },
    },
    {
      path: `${PREFIX}/measurements/remove`,
      methods: ['POST'],
      handler: async (req) => {
        unlocked('measurement deletion');
        const body = (req.body ?? {}) as Body;
        const id = profileId(req, body);
        const source = str(body.source_id) ?? bad('Missing source');
        await vault.reauthenticate(pass(body));
        const removed = service(vault.measurements, 'measurement catalog').remove(id, source);
        if (!removed) throw new HttpError(404, 'Measurement table not found', 'source_not_found');
        return { removed };
      },
    },
    {
      path: `${PREFIX}/labs`,
      methods: ['GET'],
      handler: async (req) => {
        unlocked('lab trends');
        const id = profileId(req);
        const days = Math.min(int(req.query.get('days')) ?? 365, 3650);
        const codes = (req.query.get('loinc') ?? '').split(',').map((c) => c.trim()).filter(Boolean);
        const series = await vault.queryLabsTrend({ profileId: id, includeSource:true, ...(codes.length ? { loincCodes: codes } : {}),
          // The UI requests calendar days. An instant window would intentionally exclude day-only reports.
          ...(req.query.get('history') === 'all' ? {} : { dateFrom: new Date(Date.now() - (Math.max(days,1) - 1) * 86_400_000).toISOString().slice(0,10) }) });
        return { profileId: id, series: series.map((s) => summarizeSeries(s, 1000)) };
      },
    },
    {
      path: `${PREFIX}/meds`,
      methods: ['GET'],
      handler: async (req) => {
        unlocked('medications and allergies');
        const id = profileId(req);
        const rows = await vault.queryFhirResources({ profileId: id, resourceTypes: [...RESOURCE_GROUPS.meds, 'Condition'], limit: 5000 });
        return { profileId: id, resources: rows.map((r) => ({ resourceUid: r.resourceUid, resourceType: r.resourceType, tier: r.provenanceTier, userVerified: r.userVerified, effectiveDate: r.effectiveDate ?? shortDate(r.fhirJson.effectiveDateTime as string | undefined), summary: resourceSummary(r.fhirJson), fhirJson: r.fhirJson })) };
      },
    },
    {
      // Private numeric diary. It has no agent tool, search index or
      // publication endpoint. Keep dates and labels out of access URLs.
      path: `${PREFIX}/history/personal-days`,
      methods:['POST'],
      handler: async req=>{
        unlocked('personal days');
        const body=req.body as Body;
        if (!body || typeof body.profile_id!=='string' || body.profile_id!==activeProfile())
          throw new HttpError(409,'当前档案已变更。','profile_mismatch');
        const id=body.profile_id;
        if (!vault.personalSheets || !vault.personalSheet || !vault.changePersonalSheet)
          throw new HttpError(503,'当前金库不支持本机自记。','not_available');
        const command=body.command as Body;
        if (command?.kind==='list') return {sheets:vault.personalSheets(id)};
        if (command?.kind==='open' && typeof command.id==='string') {
          const sheet=vault.personalSheet(id,command.id);
          if (!sheet) return bad('当前记录表不可用。');
          return {sheet};
        }
        if (command?.kind==='compare') {
          const parsed=personalPair.safeParse(command);
          if (!parsed.success) return bad('请选不同的两列，并检查日期与分界值。');
          const sheet=vault.personalSheet(id,parsed.data.id);
          if (!sheet || sheet.version!==parsed.data.version) return bad('记录已更新，请重新打开。');
          const sidecar=deps.sidecar?.call?{call:deps.sidecar.call.bind(deps.sidecar)}:undefined;
          const comparison=await comparePersonalDays(sheet,parsed.data,sidecar)
            .catch(()=>bad('计算未完成，请核对所选指标与本机统计服务。'));
          if (activeProfile()!==id || vault.personalSheet(id,sheet.id)?.version!==sheet.version)
            throw new HttpError(409,'档案或记录已变更，请重新打开。','profile_mismatch');
          return {comparison};
        }
        const change=personalChange.safeParse(command);
        if (!change.success) return bad('请使用 2 至 8 个不同的指标名、正确日期和有效数字。');
        try {return {sheet:vault.changePersonalSheet(id,change.data)??null};}
        catch {return bad('未保存。请核对列数或重新打开最新版本，避免覆盖其他窗口的修改。');}
      },
    },
    {
      path: `${PREFIX}/history/local-rows`,
      methods: ['POST'],
      handler: async req => {
        unlocked('device-only daily view');
        const body=req.body as Body;
        const id=profileId(req,body);
        const view=vault.pendingLocalRows?.(id);
        if (!view || !body || body.id!==view.id || id!==activeProfile())
          throw new HttpError(409,'当前查询已变更，请重新打开。','stale_view');
        if (body.action==='clear') {
          vault.clearLocalRows?.(id,view.id);
          return {cleared:true};
        }
        if (body.action!=='open') return bad('请选择查看或清除。');
        const current=()=>id===activeProfile() && vault.pendingLocalRows?.(id)?.id===view.id;
        return localRows({vault,ingest:deps.ingest},id,view.plan,current).catch(()=>{
          throw new HttpError(409,'本机查询未完成，请核对档案、指标和锁定状态。','view_unavailable');
        });
      },
    },
    {
      path: `${PREFIX}/history/records`,
      methods: ['GET','POST'],
      handler: async (req) => {
        unlocked('local comparisons');
        const body = req.body as Body | undefined;
        const id=profileId(req,body);
        if (id!==activeProfile()) throw new HttpError(409,'档案已切换。','profile_mismatch');
        if (req.method==='POST') {
          if (!vault.keepComparison || !body || typeof body.id!=='string' || !['save','remove'].includes(String(body.action)))
            return bad('请选择当前档案中的一条本机记录。');
          vault.keepComparison(id,body.id,body.action==='save');
        }
        return {items:vault.comparisons?.(id)??[]};
      },
    },
    {
      path: `${PREFIX}/history/pairs`,
      methods: ['POST'],
      handler: async (req) => {
        unlocked('paired history');
        const body = req.body as Body;
        const id=profileId(req, body);
        if (id!==activeProfile()) throw new HttpError(409,'档案已切换。','profile_mismatch');
        const requested = {anchor:body.anchor,targets:body.targets,period:body.period,lagDays:body.lagDays,
          adjustFor:body.adjustFor,adjustTime:body.adjustTime,afterSleep:body.afterSleep} as PairQuery;
        if (!validPair(requested)) return bad('请检查配对指标和日期。');
        if (!deps.sidecar?.call) throw new HttpError(503,'本机统计服务尚未就绪。','stats_unavailable');
        const sidecar={call:deps.sidecar.call.bind(deps.sidecar)};
        try {
          const result=await pairedHistory({vault,ingest:deps.ingest,sidecar},id,requested);
          unlocked('paired history');
          if (id!==activeProfile()) throw new Error('profile changed');
          const receipt=vault.noteComparison?.(id,result);
          return {...result,receiptId:receipt?.id};
        } catch {
          throw new HttpError(422,'本机配对没有完成。请检查档案、原件和本机统计服务。','paired_unavailable');
        }
      },
    },
    {
      path: `${PREFIX}/history`,
      methods: ['GET'],
      handler: async (req) => {
        unlocked('history comparison');
        const id = profileId(req);
        if (req.query.has('daily')) {
          const metric=req.query.get('daily');
          if (metric!==RECORDED_SLEEP && metric!==MAIN_SLEEP && !WEARABLE_METRICS.includes(metric as WearableMetricType)) bad('Unknown daily metric');
          const series=await readDailySeries({vault,ingest:deps.ingest},id,metric as Parameters<typeof readDailySeries>[2]);
          unlocked('daily history');
          return {summary:latestDailySummary(series)};
        }
        const grouping = req.query.get('grouping');
        const metric = req.query.get('metric') as WearableMetricType | null;
        if (metric && !WEARABLE_METRICS.includes(metric)) bad('Unknown metric');
        const periods = req.query.getAll('period').map(pair => {
          const [from,to,...unused] = pair.split('/');
          const result={from,to} as DateBand;
          if(unused.length || !validBand(result)) bad('请选择有效的起止日期。');
          return result;
        });
        if (periods.length > 4 || periods.some((p,k)=>k>0 && p.from<=periods[k-1]!.to)) bad('请按先后顺序填写不重叠的时段。');
        return exploreHistory(vault, id, {localTrace:req.query.get('view')==='brief',grouping:grouping==='years'||grouping==='edges'?grouping:'segments',
          periods:periods.length?periods:undefined, metrics:metric?[metric]:undefined});
      },
    },
    {
      path: `${PREFIX}/wearables/sleep-index`,
      methods:['POST'],
      handler:async req=>{
        unlocked('local sleep index');
        const body=req.body as Body;
        const id=profileId(req,body);
        if (id!==activeProfile() || body?.action!=='rebuild' || !deps.ingest?.rebuildSleepIndex)
          return bad('请在当前档案中选择补建睡眠索引。');
        return {built:await deps.ingest.rebuildSleepIndex(id)};
      },
    },
    {
      path: `${PREFIX}/wearables/inventory`,
      methods: ['GET'],
      handler: async (req) => {
        unlocked('wearable channels');
        const id=profileId(req);
        const channels=await vault.wearableInventory?.(id) ?? [];
        const canReadSleep=!!deps.ingest?.appleSleepIntervals &&
          (await vault.listIngestionJobs(id,'committed')).some(j=>j.profileId===id && j.pipelineType==='wearable_apple_health' && j.blobId);
        const vocabulary=WEARABLE_METRICS.map(type=>{
          const entry=wearableByMetricType(type)!;
          return {key:type,name:entry.zh,unit:entry.unit,terms:[entry.zh,entry.en,...entry.aliases]};
        });
        const missingSleep=canReadSleep?await deps.ingest?.missingSleepIndexes?.(id)??0:0;
        return {channels,vocabulary,canReadSleep:canReadSleep&&!missingSleep,missingSleep};
      },
    },
    {
      path: `${PREFIX}/wearables`,
      methods: ['GET', 'POST'],
      handler: async (req) => {
        unlocked('wearables');
        const body = req.body as Body;
        const id = profileId(req, body);
        if (req.method === 'POST') {
          if (!Array.isArray(body.samples) || body.samples.length === 0) bad('body must include samples: [{metric_type, recorded_at, value, unit, source_device?}]');
          const samples: WearableSampleInput[] = [];
          for (const raw of body.samples as Body[]) {
            const metricType = str(raw.metric_type);
            if (!metricType || !WEARABLE_METRICS.includes(metricType as WearableMetricType)) bad('未知测量指标。');
            const recordedAt=measurementTime(raw.recorded_at)??bad('测量时间必须包含有效日期、时间及时区。');
            if (typeof raw.value!=='number'||!Number.isFinite(raw.value)) bad('请填写有效数值。');
            const unit=str(raw.unit)?.trim()||bad('请确认测量单位。');
            if (raw.window_seconds!==undefined&&(typeof raw.window_seconds!=='number'||!Number.isFinite(raw.window_seconds)||raw.window_seconds<0)) bad('无效的观测时间。');
            samples.push({metricType:metricType as WearableMetricType, recordedAt, valueNum:raw.value as number, unit,
              sourceDevice:str(raw.source_device)??'manual',
              ...(raw.window_seconds===undefined?{}:{windowSeconds:raw.window_seconds as number})});
          }
          let receipt:import('@lifemesh/dsh-health-core/contracts').WearableWriteReceipt|undefined;
          const inserted=await vault.insertWearableSamples(id,samples,{countNew:true,onReceipt:r=>{receipt=r}});
          return {inserted,...receipt};
        }
        const metric = str(req.query.get('metric')) ?? 'resting_hr';
        const from = str(req.query.get('from'));
        const to = str(req.query.get('to'));
        const granularity = req.query.get('granularity') === 'raw' ? 'raw' : 'daily';
        if(req.query.get('view')==='chart' && (metric===RECORDED_SLEEP || metric===MAIN_SLEEP)) {
          if (id!==activeProfile()) throw new HttpError(409,'档案已切换。','profile_mismatch');
          const {zone,rows,skipped,name}=await readDailySeries({vault,ingest:deps.ingest},id,metric);
          unlocked('sleep chart');
          if (id!==activeProfile()) throw new HttpError(409,'档案已切换。','profile_mismatch');
          const date=dayClock(zone);
          const begin=from?date(from):undefined, end=to?date(to):undefined;
          const inside=(v:string)=>(!begin || v>=begin) && (!end || v<end);
          const kept=rows.filter(d=>inside(d.date));
          const names=new Map<string,{from:string;to:string;count:number}>();
          for(const r of kept){
            const item=names.get(r.source);
            if(item){item.to=r.date;item.count++;}
            else names.set(r.source,{from:r.date,to:r.date,count:1});
          }
          const origins=[...names.values()].map((s,i)=>({...s,number:i+1}));
          const points=kept.map(d=>({date:d.date,amount:Number(d.amount.toFixed(4)),count:1}));
          const excluded=[...skipped].filter(inside).length;
          const gaps=calendarGaps(points,begin,end);
          return {metric,name,zone,unit:'min',sum:true,samples:kept.length,observed:kept.length,origins,excluded,points,otherSources:[],gaps};
        }
        if (!WEARABLE_METRICS.includes(metric as WearableMetricType)) bad(`metric must be one of ${WEARABLE_METRICS.join(', ')}`);
        if (req.query.get('view') === 'chart') {
          const key = metric as WearableMetricType;
          const def = wearableByMetricType(key)!;
          const samples = await timelineReader(vault,id)(key,{
            ...(from ? { dateFrom:from } : {}), ...(to ? { dateTo:to } : {})});
          const zone = historyZone();
          const days = calendarSeries(samples,key,zone);
          const localDay=dayClock(zone);
          const clinical = def.loinc ? await vault.queryLabsTrend({profileId:id,loincCodes:[def.loinc]}) : [];
          const otherSources = clinical.filter(s=>!s.unitUnverified && s.loincCode===def.loinc && s.unitUcum===def.unit)
            .flatMap(s=>s.points.flatMap(p=>{
              const time=p.observedAt;
              const dayOnly=time.length===10;
              // An observation without a clock belongs to its original civil day. Never synthesize a midnight.
              if(p.valueNumeric==null || (from && time < (dayOnly ? localDay(from) : from)) ||
                 (to && time >= (dayOnly ? localDay(to) : to)))return [];
              return [{date:dayOnly ? time : localDay(time),amount:p.valueNumeric,tier:p.provenanceTier}];
            }));
          const points = days.filter(d=>!d.ambiguous).map(d=>({date:d.date,amount:d.amount,count:d.count}));
          const gaps=calendarGaps(points,from?localDay(from):undefined,to?localDay(to):undefined);
          const names = new Map<string,{first:string;last:string;count:number}>();
          for(const sample of samples) {
            const s=names.get(sample.sourceDevice);
            if(s) { s.last=sample.recordedAt; ++s.count; }
            else names.set(sample.sourceDevice,{first:sample.recordedAt,last:sample.recordedAt,count:1});
          }
          // A source label may contain its owner's name. Only share ordinals with the view.
          const origins=[...names.values()].map(({first,last,count},i)=>({number:i+1,from:localDay(first),to:localDay(last),count}));
          return {metric,zone,unit:def.unit,sum:additiveMetric(key),samples:samples.length,observed:days.length,origins,
            excluded:days.length-points.length,points,otherSources,gaps};
        }
        const daily = await vault.queryWearables({ profileId:id, metrics:[metric as WearableMetricType],granularity:'daily',
          ...(from?{dateFrom:from}:{}),...(to?{dateTo:to}:{}) });
        const points = await vault.queryWearableSeries({ profileId: id, metricType: metric as WearableMetricType, granularity, ...(from ? { dateFrom: from } : {}), ...(to ? { dateTo: to } : {}), });
        return { profileId: id, metric, points, daily };
      },
    },
    {
      path: `${PREFIX}/omics`,
      methods: ['GET'],
      handler: async (req) => {
        unlocked('omics datasets');
        const id = profileId(req);
        if(req.query.get('progress')==='1'){
          if(!vault.passive || !id || id!==activeProfile())throw new HttpError(409,'请重新打开当前档案。','profile_changed');
          const session=vault.localSession;
          const items=await vault.passive(()=>vault.listOmicsDatasets(id));
          if(!session || !vault.isUnlocked() || vault.localSession!==session || activeProfile()!==id)
            throw new HttpError(409,'档案已切换，请重新打开。','profile_changed');
          return {profileId:id,datasets:items.filter(d=>d.profileId===id).map(compactDataset)};
        }
        const datasets = await vault.listOmicsDatasets(id);
        // Staging directories have deliberately generic names. Restore only
        // the display basename held in an encrypted job of this profile.
        const names = new Map<string,string>();
        for(const job of await vault.listIngestionJobs(id)){
          const label=job.pendingReview?.sourceFilename;
          if (job.profileId===id && job.blobId && typeof label==='string' && label && !/[\\/]/.test(label)) names.set(job.blobId,label);
        }
        const blobs = await vault.listBlobs(id).catch(() => []);
        return {
          profileId: id,
          datasets: datasets.map((d) => ({ ...d, blobBytes: blobs.filter((b) => b.blobId === d.primaryBlobId || d.supplementaryBlobIds?.includes(b.blobId)).reduce((sum, b) => sum + b.plaintextSizeBytes, 0) })),
          blobs: blobs.filter(b => b.profileId===id).map((b) => ({ blobId: b.blobId, originalFilename: names.get(b.blobId) ?? b.originalFilename, mimeType: b.mimeType, sizeBytes: b.plaintextSizeBytes, category: b.category, backupTier: b.backupTier, createdAt: b.createdAt })),
          regionQuery: Boolean(deps.omics),
        };
      },
    },
    {
      path: `${PREFIX}/omics/methylation`,
      methods: ['POST'],
      handler: async (req) => {
        unlocked('local methylation lookup');
        const body = req.body as Body;
        const id = profileId(req, body);
        const datasetId = str(body.dataset_id) ?? bad('dataset_id is required');
        const probe = str(body.probe_id) ?? bad('probe_id is required');
        const ingest = service(deps.ingest, 'ingest');
        if (!ingest.lookupMethylation) throw new HttpError(503, '未安装本地表格读取器。', 'reader_unavailable');
        return ingest.lookupMethylation(id, datasetId, probe);
      },
    },
    {
      path: `${PREFIX}/omics/region`,
      methods: ['GET'],
      handler: async (req) => {
        unlocked('variant queries');
        const id = profileId(req);
        const region = str(req.query.get('region')) ?? bad('region is required, e.g. chr7:55019000-55200000');
        const slice = await service(deps.omics, 'omics').queryVariantsByRegion({ profileId: id, referenceGenome: 'GRCh38', regions: [region], minReadDepth: int(req.query.get('min_dp')) ?? 0 });
        return { profileId: id, region, datasetId: slice.datasetId, variantCount: slice.variantCount, variants: slice.variants.slice(0, 500) };
      },
    },
    {
      path: `${PREFIX}/omics/pgx`,
      methods: ['GET'],
      handler: async (req) => {
        unlocked('pharmacogenomics');
        const id = profileId(req);
        // What the Research workspace's PGx cards and PRS panel are built from: indexed variants in the PGx genes,
        // star alleles and polygenic scores that the genomic pipelines stored as quantitative features.
        const [variants, starAlleles, prs] = await Promise.all([vault.queryVariantsIndex({ profileId: id, genes: [...PGX_GENES], limit: 300 }), vault.queryQuantitativeFeatures(id, 'pgx_star_allele'), vault.queryQuantitativeFeatures(id, 'pgs_score')]);
        return { profileId: id, genes: PGX_GENES, variants, starAlleles, prs };
      },
    },
    {
      path: `${PREFIX}/overview`,
      methods: ['GET'],
      handler: overview,
    },

    // ---- ingestion ------------------------------------------------------------------------------------------
    {
      path: `${PREFIX}/ingest/path`,
      methods: ['POST'],
      handler: duringImport(async (req, id, check) => {
        const ingest = service(deps.ingest, 'ingest');
        requireLocalRequest(req);
        const body = req.body as Body;
        const filePath = str(body.path) ?? bad('body must include path');
        const info = await stat(filePath).catch(() => undefined);
        if (!info?.isFile()) throw new HttpError(422, '无法读取指定文件。', 'not_a_file');
        const hint = (str(body.hint) as IngestHintType | undefined) ?? 'auto';
        if (!HINTS.includes(hint)) bad(`hint must be one of ${HINTS.join(', ')}`);
        check();
        const result = await ingest.ingestLocalPath(id, filePath, hint);
        check();
        return { ...result, job: await importJob(id, result.jobId) };
      }),
    },
    {
      path: `${PREFIX}/ingest/upload`,
      methods: ['POST'],
      handler: duringImport(async (req, id, check) => {
        const body = req.body as Body;
        const filename = path.basename(str(body.filename) ?? '').replace(/[^\w.\- ()\[\]]+/g, '_').slice(0, 120);
        if (!filename) bad('body must include filename');
        const content = str(body.content_base64) ?? bad('body must include content_base64');
        const bytes = Buffer.from(content, 'base64');
        if (bytes.length === 0) bad('content_base64 is empty');
        if (bytes.length > UPLOAD_MAX_BYTES) throw new HttpError(413, `upload exceeds ${UPLOAD_MAX_BYTES} bytes; use ingest/path for large files`, 'upload_too_large');
        const hint = (str(body.hint) as IngestHintType | undefined) ?? 'auto';
        if (!HINTS.includes(hint)) bad(`hint must be one of ${HINTS.join(', ')}`);
        await mkdir(uploadDir, { recursive: true, mode: 0o700 });
        await sweepUploads();
        const target = path.join(uploadDir, `${randomUUID()}-${filename}`);
        await writeFile(target, bytes, { mode: 0o600 });
        try {
          const sourceFilename = path.basename(str(body.filename) ?? filename).replace(/[\\/\u0000-\u001f\u007f\u202a-\u202e\u2066-\u2069]/gu, '_').slice(0, 180);
          check();
          const result = await service(deps.ingest, 'ingest').ingestLocalPath(id, target, hint, { sourceFilename });
          check();
          return { ...result, job: await importJob(id, result.jobId), filename };
        } finally {
          // The pipeline has copied the bytes into the encrypted blob store; the plaintext copy must not linger.
          await unlink(target).catch(() => undefined);
        }
      }),
      maxBodyBytes: Math.ceil(UPLOAD_MAX_BYTES * 4 / 3) + 64 * 1024,
    },
    {
      path: `${PREFIX}/ingest/summary`,
      methods: ['GET'],
      handler: async (req) => {
        unlocked('import summary');
        if (!vault.importFacts) throw new HttpError(503, '导入概览暂不可用。', 'summary_unavailable');
        return vault.importFacts(profileId(req));
      },
    },
    {
      path: `${PREFIX}/ingest/jobs`,
      methods: ['GET'],
      handler: duringImport(async (req, id) => {
        const status = str(req.query.get('status'));
        const jobs = (await vault.listIngestionJobs(id, status as never)).filter(job => job.profileId === id);
        return { profileId: id, jobs: req.query.get('view') === 'recent' ? jobs.slice(0, 3) : jobs };
      }),
    },
    {
      path: `${PREFIX}/ingest/locate`,
      methods: ['POST'],
      handler: duringImport(async (req, id) => {
        requireLocalRequest(req);
        const body=req.body as Body;
        const ingest=service(deps.ingest,'ingest');
        if(!ingest.locatePdf)throw new HttpError(503,'暂时无法查找原件。','preview_unavailable');
        const job=str(body.job_id)??bad('需要选择一份报告。');
        const term=str(body.term)??bad('请输入查找内容。');
        if(!term.trim() || term.length>64 || typeof body.start!=='number' || !Number.isSafeInteger(body.start) || body.start<1)
          return bad('请检查查找内容和起始页。');
        try {
          return await ingest.locatePdf(id,job,term,body.start);
        } catch {
          throw new HttpError(404,'原件文字查找未完成，请直接查看页面。','preview_unavailable');
        }
      }),
    },
    {
      path: `${PREFIX}/ingest/preview`,
      methods: ['POST'],
      handler: duringImport(async (req, id) => {
        requireLocalRequest(req);
        const body = req.body as Body;
        const ingest = service(deps.ingest, 'ingest');
        const preview = ingest.previewDocument ?? ingest.previewPdf;
        if (!preview) throw new HttpError(503, '暂时无法查看原件。', 'preview_unavailable');
        const jobId = str(body.job_id) ?? bad('需要选择一份报告。');
        if (typeof body.page !== 'number' || !Number.isSafeInteger(body.page) || body.page < 1) return bad('请输入有效的页码。');
        try {
          return await preview.call(ingest, id, jobId, body.page);
        } catch {
          throw new HttpError(404, '此页无法显示。请检查页码、档案和金库状态。', 'preview_unavailable');
        }
      }),
    },
    {
      path: `${PREFIX}/ingest/review`,
      methods: ['POST'],
      handler: duringImport(async (req, id, check) => {
        const body = req.body as Body;
        const jobId = str(body.job_id) ?? bad('body must include job_id');
        const action = str(body.action);
        if (action !== 'commit' && action !== 'discard') bad('action must be commit or discard');
        const job = await importJob(id, jobId);
        check();
        if (job.status !== 'awaiting_user_review') throw new HttpError(409, '此记录不在待复核列表中。', 'not_pending_review');
        if (action === 'discard') {
          await service(deps.ingest, 'ingest').discardPendingReview(jobId);
          return { jobId, status: 'discarded' };
        }
        const drafts = body.drafts;
        if (!Array.isArray(drafts) || drafts.length === 0) bad('body must include drafts (the reviewed FHIR resources)');
        const reviewed = drafts as Array<Record<string, unknown>>;
        const committed = await service(deps.ingest, 'ingest').commitPendingReview(jobId, reviewed, { keepRemaining: body.keep_remaining === true });
        check();
        const updated = await importJob(id, jobId);
        return { jobId, status: updated?.status, resourceUids: committed, job: updated };
      }),
    },
    {
      path: `${PREFIX}/ingest/smart-on-fhir`,
      methods: ['POST', 'GET'],
      handler: duringImport(async (req, id, check) => {
        const session = vault.localSession!;
        if (req.method === 'GET') {
          const state = req.query.get('state') ?? '';
          const pending = isLocalRequest(req) && req.query.getAll('state').length === 1 && smartOnFhir.get(state);
          if (!pending || pending.session !== session || pending.profileId !== id) {
            throw new HttpError(404, '未找到本次 SMART 授权。', 'unknown_state');
          }
          const settled = await Promise.race([
            pending.result.then(r => ({ done: true as const, importedCount: r.importedCount })),
            new Promise<{ done: false }>(resolve => setTimeout(() => resolve({ done: false }), 25)),
          ]).catch(() => {
            smartOnFhir.delete(state);
            throw new HttpError(409, 'SMART 授权或导入未完成。', 'smart_import_failed');
          });
          if (settled.done) smartOnFhir.delete(state);
          return { state, ...settled };
        }
        const ingest = service(deps.ingest, 'ingest');
        requireLocalRequest(req);
        const body = (req.body ?? {}) as Body;
        const issuer = str(body.issuer) ?? bad('需要提供已获授权的 FHIR 服务地址。');
        await vault.reauthenticate(pass(body));
        check();
        const begun = await ingest.beginSmartOnFhir(id, issuer).catch(() => {
          throw new HttpError(403, '无法确认此档案与 SMART 机构的授权。', 'smart_not_authorized');
        });
        check();
        smartOnFhir.set(begun.state, { session, profileId: id, result: begun.waitForCompletion });
        void begun.waitForCompletion.catch(() => undefined).finally(() => {
          setTimeout(() => smartOnFhir.delete(begun.state), 60_000).unref();
        });
        return { authorizationUrl: begun.authorizationUrl, state: begun.state };
      }),
    },

    // ---- backup & audit --------------------------------------------------------------------------------------
    {
      path: `${PREFIX}/backup`,
      methods: ['POST'],
      handler: async (req) => {
        const body = req.body as Body;
        unlocked('backups');
        const target = backupDirectory(body.target_uri);
        // Exporting the whole vault is a sensitive action: re-authenticate even inside the unlocked window.
        await vault.reauthenticate(pass(body));
        return await vault.exportEncryptedBackup(target);
      },
    },
    {
      path: `${PREFIX}/backup/peek`,
      methods: ['GET'],
      handler: async (req) => {
        unlocked('backups');
        const source = backupDirectory(req.query.get('source_uri'));
        return { latest: (await vault.peekBackup(source)) ?? null };
      },
    },
    {
      path: `${PREFIX}/restore`,
      methods: ['POST'],
      handler: async (req) => {
        const body = req.body as Body;
        const source = backupDirectory(body.source_uri);
        if (body.empty_only===true && vault.status!=='uninitialized') {
          throw new HttpError(409,'这里已有资料，请重新打开。','vault_initialized');
        }
        const mnemonic = str(body.mnemonic) ?? bad('body must include the 24-word mnemonic');
        await vault.restoreFromMnemonic(mnemonic, source);
        return { status: vault.status };
      },
    },
    {
      path: `${PREFIX}/audit`,
      methods: ['GET'],
      handler: async (req) => {
        unlocked('the audit chain');
        const limit = Math.min(int(req.query.get('limit')) ?? 200, 2000);
        const profile = str(req.query.get('profile_id'));
        const type = str(req.query.get('type'));
        const events = (await vault.listAuditEvents(limit * (type ? 5 : 1), profile)).filter((e) => !type || e.eventType === type).slice(0, limit);
        return { events, chain: await vault.verifyAuditChain() };
      },
    },
    {
      path: `${PREFIX}/grants`,
      methods: ['GET'],
      handler: async (req) => {
        unlocked('consent grants');
        const { id, check } = ledgerScope(req);
        const [grants, vouchers, balance] = await Promise.all([vault.listConsentGrants(id), vault.listVouchers(id), vault.voucherBalance(id)]);
        check();
        return {
          profileId: id,
          grants: grants.filter(g => g.profileId === id).map(({ grantId, demandId, scenarioType, status, createdAt, nextSyncAt, expiresAt, revokedAt }) =>
            ({ grantId, demandId, scenarioType, status, createdAt, nextSyncAt, expiresAt, revokedAt })),
          vouchers: vouchers.filter(v => v.profileId === id).map(({ voucherId, grantId, amountUsdCents, status, issuedAt, redeemedAt }) =>
            ({ voucherId, grantId, amountUsdCents, status, issuedAt, redeemedAt })),
          balance: balanceView(balance),
        };
      },
    },
    {
      path: `${PREFIX}/grants/revoke`,
      methods: ['POST'],
      handler: async (req) => {
        unlocked('revocation');
        const body = (req.body ?? {}) as Body;
        const { id, check } = ledgerScope(req, body);
        const grantId = str(body.grant_id) ?? bad('body must include grant_id');
        const grant = await vault.getConsentGrant(grantId);
        check();
        if (!grant || grant.profileId !== id) throw new HttpError(404, '当前档案无此授权。', 'grant_not_found');
        if (grant.status !== 'active' && grant.status !== 'completed') throw new HttpError(409, '授权已到期或已撤销。', 'grant_not_active');
        const privacy = deps.privacy;
        if (privacy) await privacy.revokeConsentGrant(grantId);
        else await vault.updateConsentGrant(grantId, { status: 'revoked', revokedAt: new Date().toISOString() });
        check();
        return { revoked: grantId, localOnly: !privacy };
      },
    },
    {
      path: `${PREFIX}/radar`,
      methods: ['GET'],
      handler: async (req) => {
        unlocked('the literature radar');
        const id = profileId(req);
        const subs: RadarSubscriptionRecord[] = await vault.listRadarSubscriptions(id);
        return { profileId: id, subscriptions: subs };
      },
    },
  ];
  return routes;
}

export { summarizeSeries, resourceSummary };
