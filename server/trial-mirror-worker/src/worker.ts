/**
 * The mirror worker (docs/03 §2.2): every run pulls the registry records
 * updated since the last scan, compiles each recruiting trial into a Demand
 * Manifest, signs it with the mirror organisation's did:key and submits it to
 * the relay — where it goes through the same R1–R6 review as everyone else.
 * Trials that stopped recruiting have their demand revoked. The mirror never
 * pays anyone (`economic_incentive.enabled = false`) and never holds user data.
 */
import { createHash } from 'node:crypto';
import { canonicalJson, didKeyFromEd25519, ed25519KeyPairFromSeed, ed25519Sign, fromBase64Url, generateHpkeKeyPair, hpkePublicKeyFromPrivateKey, hpkePublicKeyToBase64Url, toBase64Url, toHex } from '@lifemesh/dsh-health-core/crypto';
import type { OmicsProbeClause, Stage2Criterion } from '@lifemesh/dsh-health-core/contracts';
import { portalHeaders } from '@lifemesh/blind-relay/client';
import { CtGovStudyClient, dateOf, isOpen, type CtGovStudy, type CtGovStudyClientOptions } from './ctgov.ts';
import { MIRROR_ORG_TYPE, blockingIssues, compileTrial, type MirrorIdentity } from './compile.ts';
import { StateStore } from './state.ts';

export interface MirrorWorkerConfig {
  relayUrl: string;
  /** The mirror organisation: did:key and the Ed25519 seed behind it. */
  identity: { did: string; seed: string };
  orgName: string;
  kybTrustGrade?: 'A+' | 'A' | 'B';
  /** base64url X25519 private key; generated per process when omitted (drops sent to an ephemeral key are lost on restart). */
  hpkePrivateKey?: string;
  dapLeaderUrl?: string;
  dapHelperUrl?: string;
  privacyPassIssuerKeyId?: string;
  ctgov?: CtGovStudyClientOptions;
  statePath?: string;
  sync?: { sinceDays?: number; maxPages?: number };
  /** `relay`: ask the relay's compile-cql endpoint (optionally LLM-refined) for stage-2 criteria and probes. */
  compiler?: 'local' | 'relay';
  /** Compile and report, but sign nothing, send nothing and write no state. */
  dryRun?: boolean;
  logger?: (event: string, fields: Record<string, unknown>) => void;
  now?: () => Date;
  /** Transport for the relay calls (tests point it at an in-process server); defaults to the global fetch. */
  relayFetch?: typeof fetch;
}

export interface MirrorFailure {
  nctId: string;
  demandId?: string;
  reason: string;
}

export interface MirrorRunReport {
  startedAt: string;
  finishedAt: string;
  /** Registry update days scanned, inclusive. */
  window: { from: string; to: string };
  pages: number;
  totalCount?: number;
  scanned: number;
  /** NCT ids published for the first time. */
  published: string[];
  /** NCT ids whose record changed and were re-published under a new id (the previous demand was revoked). */
  updated: string[];
  /** NCT ids for which a demand was revoked in this run: the trial stopped recruiting, a new registry version superseded it, or the new version failed. */
  revoked: string[];
  /** Records already tracked at the same registry version. */
  unchanged: number;
  /** NCT ids the relay already holds under the same demand id (an earlier run of this mirror whose state file was lost); re-attached, not re-published. */
  reconciled: string[];
  /** Records skipped before submission (not open any more, malformed, schema failures). */
  skipped: MirrorFailure[];
  /** Records the relay did not publish. */
  rejected: MirrorFailure[];
  kyb: { status: string; ephemeralHpkeKey: boolean };
}

interface RelayAnswer<T = Record<string, unknown>> {
  ok: boolean;
  status: number;
  body: T;
}

const quiet = (): void => undefined;
const dayIso = (date: Date): string => date.toISOString().slice(0, 10);
const TRACKED_STATUSES = new Set(['published', 'pending_review']);

/** What one record is processed with: the run's report, the publishing identity and its clocks. */
interface StudyRun {
  report: MirrorRunReport;
  identity: MirrorIdentity;
  dryRun: boolean;
  now: () => Date;
}

export class TrialMirrorWorker {
  readonly state: StateStore;
  readonly client: CtGovStudyClient;
  private readonly log: (event: string, fields: Record<string, unknown>) => void;
  private hpkeKeys: Promise<{ publicKeyRaw: Uint8Array }> | undefined;
  private timer: NodeJS.Timeout | undefined;

  readonly config: MirrorWorkerConfig;

  constructor(config: MirrorWorkerConfig) {
    this.config = config;
    if (!/^did:key:z6Mk[A-HJ-NP-Za-km-z1-9]{44}$/.test(config.identity.did)) throw new Error('mirror identity: org id must be an Ed25519 did:key');
    if (config.identity.did !== didKeyFromEd25519(ed25519KeyPairFromSeed(fromBase64Url(config.identity.seed)).publicKeyBytes)) throw new Error('mirror identity: the did does not match the seed');
    this.state = new StateStore(config.statePath ?? 'mirror-state.json');
    this.client = new CtGovStudyClient(config.ctgov);
    this.log = config.logger ?? quiet;
  }

  private async keys(): Promise<{ publicKeyRaw: Uint8Array }> {
    this.hpkeKeys ??= (async () => {
      if (!this.config.hpkePrivateKey) {
        this.log('ephemeral_hpke_key', { note: 'no hpkePrivateKey configured: drops sent to this mirror cannot be read after a restart' });
        return generateHpkeKeyPair();
      }
      const privateKeyRaw = fromBase64Url(this.config.hpkePrivateKey);
      if (privateKeyRaw.length !== 32) throw new Error('hpkePrivateKey must be a 32-byte X25519 private key in base64url');
      return { publicKeyRaw: await hpkePublicKeyFromPrivateKey(privateKeyRaw), privateKeyRaw };
    })();
    return this.hpkeKeys;
  }

  /** The identity every compiled manifest is published under. */
  async identity(): Promise<MirrorIdentity> {
    const keys = await this.keys();
    return {
      orgId: this.config.identity.did,
      orgName: this.config.orgName,
      kybTrustGrade: this.config.kybTrustGrade ?? 'B',
      hpkePublicKey: hpkePublicKeyToBase64Url(keys.publicKeyRaw),
      dapLeaderUrl: this.config.dapLeaderUrl ?? 'https://dap-leader.lifemesh.org',
      dapHelperUrl: this.config.dapHelperUrl ?? 'https://dap-helper.lifemesh.org',
      privacyPassIssuerKeyId: this.config.privacyPassIssuerKeyId ?? 'issuer_2026',
    };
  }

  private async relay<T = Record<string, unknown>>(method: string, route: string, body?: unknown, signed = true): Promise<RelayAnswer<T>> {
    const raw = body === undefined ? '' : JSON.stringify(body);
    const headers: Record<string, string> = { 'content-type': 'application/json', ...(signed ? portalHeaders(this.config.identity, method, route, raw) : {}) };
    const response = await (this.config.relayFetch ?? fetch)(`${this.config.relayUrl.replace(/\/+$/, '')}${route}`, { method, headers, ...(body === undefined ? {} : { body: raw }) });
    const text = await response.text();
    let parsed: unknown = text;
    try {
      parsed = JSON.parse(text);
    } catch {
      parsed = text;
    }
    return { ok: response.ok, status: response.status, body: parsed as T };
  }

  /** Registers (or refreshes) the mirror organisation with the relay; idempotent. */
  async register(): Promise<{ status: string; ephemeralHpkeKey: boolean }> {
    const identity = await this.identity();
    const org = {
      org_id: identity.orgId,
      org_name: identity.orgName,
      org_type: MIRROR_ORG_TYPE,
      kyb_trust_grade: identity.kybTrustGrade,
      hpke_x25519_pubkey: identity.hpkePublicKey,
      ethics_attestation: {
        irb_or_ec_id: 'LIFEMESH-PUBLIC-TRIAL-MIRROR',
        issuing_board: 'LifeMesh public trial mirror — conducts no human-subjects research; every demand cites its registry record',
        dua_sha256: toHex(createHash('sha256').update('lifemesh-public-trial-mirror-v1').digest()),
        dua_url: 'https://lifemesh.org/public-trial-mirror',
      },
      contact: 'mirror@lifemesh.org',
    };
    const answer = await this.relay<{ status?: string }>('POST', '/v1/portal/orgs/kyb', { org, kyb_signature: toBase64Url(ed25519Sign(fromBase64Url(this.config.identity.seed), canonicalJson(org))) }, false);
    if (!answer.ok) throw new Error(`KYB failed: HTTP ${answer.status} ${JSON.stringify(answer.body)}`);
    return { status: answer.body.status ?? 'unknown', ephemeralHpkeKey: !this.config.hpkePrivateKey };
  }

  /** One incremental scan. */
  async runOnce(options: { since?: string } = {}): Promise<MirrorRunReport> {
    const now = this.config.now ?? (() => new Date());
    const sinceDays = this.config.sync?.sinceDays ?? 7;
    const from = options.since ?? this.state.lastSync ?? dayIso(new Date(now().getTime() - sinceDays * 86_400_000));
    const to = dayIso(now());
    const dryRun = !!this.config.dryRun;
    const report: MirrorRunReport = {
      startedAt: now().toISOString(),
      finishedAt: '',
      window: { from, to },
      pages: 0,
      scanned: 0,
      published: [],
      updated: [],
      revoked: [],
      unchanged: 0,
      reconciled: [],
      skipped: [],
      rejected: [],
      kyb: { status: dryRun ? 'skipped (dry run)' : 'pending', ephemeralHpkeKey: !this.config.hpkePrivateKey },
    };
    const identity = await this.identity();
    if (!dryRun) report.kyb = await this.register();

    const iterator = this.client.search({ updatedSince: from }, { maxPages: this.config.sync?.maxPages ?? 50 });
    const run: StudyRun = { report, identity, dryRun, now };
    let step = await iterator.next();
    while (!step.done) {
      await this.processStudy(step.value, run);
      step = await iterator.next();
    }
    const info = step.value;
    report.pages = info.pages;
    report.totalCount = info.totalCount;
    if (!dryRun) this.state.lastSync = to;
    report.finishedAt = now().toISOString();
    this.log('run', { ...report, published: report.published.length, updated: report.updated.length, reconciled: report.reconciled.length, revoked: report.revoked.length });
    return report;
  }

  /** One registry record: revoke, skip, or compile-and-submit. Every failure is recorded in the report, never thrown. */
  private async processStudy(study: CtGovStudy, run: StudyRun): Promise<void> {
    const { report, dryRun, now } = run;
    const section = study.protocolSection;
    const nctId = section?.identificationModule?.nctId;
    if (!nctId) {
      report.skipped.push({ nctId: '?', reason: 'record has no NCT id' });
      return;
    }
    report.scanned += 1;
    const status = section.statusModule?.overallStatus ?? 'UNKNOWN';
    const updated = dateOf(section.statusModule?.lastUpdatePostDateStruct) ?? '';
    const tracked = this.state.tracked(nctId);
    try {
      if (!isOpen(status)) {
        if (tracked) {
          await this.revoke(tracked.demandId, `registry status is ${status}`, dryRun);
          report.revoked.push(nctId);
        } else report.skipped.push({ nctId, reason: `status ${status} is not open for recruitment` });
        return;
      }
      if (tracked && tracked.lastUpdatePostDate === updated) {
        report.unchanged += 1;
        return;
      }
      const issues = blockingIssues(study);
      if (issues.length) {
        report.skipped.push(...issues);
        if (tracked) {
          await this.revoke(tracked.demandId, 'the new registry version cannot be compiled', dryRun);
          report.revoked.push(nctId);
        }
        return;
      }
      const overrides = await this.compilerOverrides(study);
      const { manifest, analysis } = compileTrial(study, run.identity, overrides);
      if (dryRun) {
        (tracked ? report.updated : report.published).push(nctId);
        this.log('dry_run', { nctId, demandId: manifest.demand_id, ...analysis });
        return;
      }
      const answer = await this.relay<{ status?: string; idempotent?: boolean; review?: { decisions?: Array<{ rule: string; outcome: string; reasons: string[] }> } }>(
        'POST',
        '/v1/portal/demands',
        { manifest, org_signature: toBase64Url(ed25519Sign(fromBase64Url(this.config.identity.seed), canonicalJson(manifest))) },
      );
      if (answer.ok && answer.body.status && TRACKED_STATUSES.has(answer.body.status)) {
        if (tracked && tracked.demandId !== manifest.demand_id) await this.revoke(tracked.demandId, 'superseded by a newer registry version', dryRun);
        if (tracked && tracked.demandId !== manifest.demand_id) report.revoked.push(nctId);
        this.state.track(nctId, { demandId: manifest.demand_id, lastUpdatePostDate: updated, status, publishedAt: now().toISOString() });
        if (answer.body.idempotent) {
          report.reconciled.push(nctId);
          this.log('reconciled', { nctId, demandId: manifest.demand_id, note: 'already published by an earlier run; state file re-attached' });
        } else {
          (tracked ? report.updated : report.published).push(nctId);
          this.log('published', { nctId, demandId: manifest.demand_id, relayStatus: answer.body.status, ...analysis });
        }
      } else {
        const reasons = (answer.body.review?.decisions ?? []).filter((d) => d.outcome !== 'pass' && d.outcome !== 'not_applicable').flatMap((d) => d.reasons.map((r) => `${d.rule}: ${r}`));
        report.rejected.push({ nctId, demandId: manifest.demand_id, reason: `${answer.body.status ?? `HTTP ${answer.status}`}: ${reasons.join(' | ') || JSON.stringify(answer.body).slice(0, 300)}` });
        // Never leave a stale version of a trial on the relay once the registry record moved on.
        if (tracked) {
          await this.revoke(tracked.demandId, 'the newer registry version was rejected by the relay', dryRun);
          report.revoked.push(nctId);
        }
        this.log('rejected', { nctId, demandId: manifest.demand_id, reason: report.rejected.at(-1)!.reason });
      }
    } catch (error) {
      report.rejected.push({ nctId, demandId: tracked?.demandId, reason: error instanceof Error ? error.message : String(error) });
      this.log('error', { nctId, error: String(error) });
    }
  }

  /** Stage-2 criteria and probes from the relay's compiler when configured; an unavailable relay compiler is not fatal. */
  private async compilerOverrides(study: CtGovStudy): Promise<{ stage2?: Stage2Criterion[]; probes?: OmicsProbeClause[] }> {
    if ((this.config.compiler ?? 'local') !== 'relay') return {};
    const answer = await this.relay<{ stage1_omics_probes?: { clauses: OmicsProbeClause[] }; stage2_llm_criteria?: Stage2Criterion[] }>(
      'POST',
      '/v1/portal/demands/compile-cql',
      { natural_language: study.protocolSection.eligibilityModule?.eligibilityCriteria ?? '', scenario_type: 'A_trial', id: study.protocolSection.identificationModule.nctId },
    );
    if (!answer.ok) {
      this.log('relay_compiler_unavailable', { status: answer.status });
      return {};
    }
    return { stage2: answer.body.stage2_llm_criteria, probes: answer.body.stage1_omics_probes?.clauses };
  }

  private async revoke(demandId: string, reason: string, dryRun: boolean): Promise<void> {
    if (dryRun) return;
    const answer = await this.relay<{ status?: string; error?: { code?: string } }>('POST', `/v1/portal/demands/${encodeURIComponent(demandId)}/revoke`);
    // 404 / 409 mean the demand is already gone (revoked earlier, or never published); either way nothing stale remains.
    if (!answer.ok && answer.status !== 404 && answer.status !== 409) throw new Error(`revoke ${demandId} failed: HTTP ${answer.status} ${JSON.stringify(answer.body)}`);
    const nctId = Object.entries(this.state.current.studies).find(([, entry]) => entry.demandId === demandId)?.[0];
    if (nctId) this.state.forget(nctId);
    this.log('revoked', { demandId, reason });
  }

  /** Runs once, then every `intervalMs`; the returned function stops the schedule and waits for a run in flight. */
  start(intervalMs: number): () => Promise<void> {
    let running: Promise<MirrorRunReport> | undefined;
    const tick = (): void => {
      running = this.runOnce().catch((error: unknown) => {
        this.log('run_failed', { error: error instanceof Error ? error.stack ?? error.message : String(error) });
        return undefined;
      }) as Promise<MirrorRunReport>;
    };
    tick();
    this.timer = setInterval(tick, intervalMs);
    return async () => {
      if (this.timer) clearInterval(this.timer);
      await running;
    };
  }
}
