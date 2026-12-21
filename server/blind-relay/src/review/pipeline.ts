/**
 * The admission pipeline (docs/03 §2.1): schema → organisation → R1 → R3 → R2
 * → R5 → R4 → R6 → verdict. Every rule contributes one decision; the verdict is
 * the most severe outcome, and anything a human must confirm is listed in
 * `manual_flags` even when no rule rejected the demand.
 */
import { canonicalJson } from '@lifemesh/dsh-health-core/crypto';
import type { DemandManifest } from '@lifemesh/dsh-health-core/contracts';
import type { RelayConfig } from '../config.ts';
import { verifyOrgSignature } from '../signing.ts';
import type { OrgRecord, RelayStore, ReviewDecision, ReviewReport, SubmissionEnvelope, SubmissionRecord } from '../store/types.ts';
import { reviewR1, type RegistryLookup } from './r1.ts';
import { reviewR2 } from './r2.ts';
import { reviewR3, type VariantFrequencyOracle } from './r3.ts';
import { reviewR5 } from './r5.ts';
import { reviewR6 } from './r6.ts';
import { validateManifestDraft } from './schema.ts';

export interface ReviewContext {
  config: RelayConfig;
  store: RelayStore;
  registry: RegistryLookup;
  frequencyOracle?: VariantFrequencyOracle;
  now: Date;
}

const notApplicable = (rule: ReviewDecision['rule'], why: string): ReviewDecision => ({ rule, outcome: 'not_applicable', reasons: [why] });

/** R4 — escrow coverage (docs/03 §2.1): locked funds must cover 1.25 × per-participant amount × funded participants. */
export async function reviewR4(manifest: DemandManifest, store: RelayStore): Promise<ReviewDecision> {
  const incentive = manifest.value_proposition.economic_incentive;
  if (!incentive.enabled) return { rule: 'R4', outcome: 'not_applicable', reasons: ['无经济激励'] };
  const reasons: string[] = [];
  if (manifest.publisher.org_type === 'public_trial_mirror') return { rule: 'R4', outcome: 'reject', reasons: ['公共试验镜像需求不得声明经济激励'] };
  const perParticipant = incentive.per_participant_usd_cents ?? 0;
  const participants = incentive.max_participants_funded ?? 0;
  if (perParticipant <= 0 || participants <= 0 || !incentive.escrow_commitment_id) {
    return { rule: 'R4', outcome: 'suspend', reasons: ['经济激励已启用，但缺少 per_participant_usd_cents / max_participants_funded / escrow_commitment_id：挂起，禁止广播'] };
  }
  const required = Math.ceil(perParticipant * participants * 1.25);
  const escrow = await store.escrow.get(incentive.escrow_commitment_id);
  const locked = escrow?.locked_cents ?? 0;
  const details = { required_cents: required, locked_cents: locked, escrow_commitment_id: incentive.escrow_commitment_id };
  if (!escrow) reasons.push(`托管承诺 ${incentive.escrow_commitment_id} 不存在`);
  else if (escrow.org_id !== manifest.publisher.org_id) reasons.push(`托管承诺 ${incentive.escrow_commitment_id} 属于其他机构`);
  else if (locked < required) reasons.push(`托管资金不足：已锁定 ${(locked / 100).toFixed(2)} USD，需要 ${(required / 100).toFixed(2)} USD（含 25% 平台服务费）`);
  return { rule: 'R4', outcome: reasons.length ? 'suspend' : 'pass', reasons, details };
}

const SEVERITY: Record<ReviewDecision['outcome'], number> = { reject: 5, freeze: 4, suspend: 3, return_for_edit: 2, manual: 1, pass: 0, not_applicable: 0 };

/**
 * Content identity of a demand, ignoring everything the relay or the clock fills in later (signatures, the
 * transparency proof, the creation / expiry timestamps). Two manifests with the same fingerprint and demand_id
 * are the same demand, so a re-submission is a replay rather than a new version.
 */
export function demandFingerprint(manifest: DemandManifest): string {
  const { created_at: _createdAt, expires_at: _expiresAt, transparency_proof: _proof, crypto, ...rest } = manifest;
  const { platform_ed25519_signature: _platformSignature, ...cryptoRest } = crypto ?? {};
  return Buffer.from(canonicalJson({ ...rest, crypto: cryptoRest })).toString('base64url');
}

/** Statuses under which the same demand_id may be submitted again (edited after a return, after topping up escrow, or after a rejection). */
export const RESUMABLE = new Set<SubmissionRecord['status']>(['returned', 'suspended', 'rejected']);
const PUBLISHED_STATUSES = new Set<SubmissionRecord['status']>(['published', 'revoked', 'expired']);

export function verdictOf(decisions: ReviewDecision[], manualFlags: string[]): ReviewReport['final'] {
  const worst = decisions.reduce<ReviewDecision['outcome']>((current, decision) => (SEVERITY[decision.outcome] > SEVERITY[current] ? decision.outcome : current), 'pass');
  switch (worst) {
    case 'reject':
      return 'rejected';
    case 'freeze':
      return 'frozen';
    case 'suspend':
      return 'suspended';
    case 'return_for_edit':
      return 'returned';
    default:
      return manualFlags.length ? 'pending_review' : 'publish';
  }
}

export async function reviewSubmission(envelope: SubmissionEnvelope, org: OrgRecord | undefined, ctx: ReviewContext): Promise<ReviewReport> {
  const { config, store, now } = ctx;
  const decisions: ReviewDecision[] = [];
  const manualFlags: string[] = [];
  let riskPoints = 0;
  const finish = (): ReviewReport => {
    decisions.splice(0, decisions.length, ...(['SCHEMA', 'R1', 'R3', 'R2', 'R5', 'R4', 'R6'] as const).map((rule) => decisions.find((d) => d.rule === rule) ?? notApplicable(rule, '未执行到')));
    return { submission_id: '', demand_id: envelope.manifest?.demand_id ?? '', org_id: envelope.manifest?.publisher?.org_id ?? org?.org_id ?? '', reviewed_at: now.toISOString(), decisions, final: verdictOf(decisions, manualFlags), manual_flags: manualFlags, risk_points_added: riskPoints };
  };

  const schemaIssues = validateManifestDraft(envelope.manifest);
  if (schemaIssues.length) {
    decisions.push({ rule: 'SCHEMA', outcome: 'reject', reasons: schemaIssues.map((issue) => `${issue.path} ${issue.message}`) });
    return finish();
  }
  decisions.push({ rule: 'SCHEMA', outcome: 'pass', reasons: [] });
  const manifest = envelope.manifest as DemandManifest;
  if (new Date(manifest.expires_at) <= now) {
    decisions.push({ rule: 'R1', outcome: 'reject', reasons: [`expires_at ${manifest.expires_at} 已过期`] });
    return finish();
  }
  if (!org) {
    decisions.push({ rule: 'R1', outcome: 'reject', reasons: [`机构 ${manifest.publisher.org_id} 尚未完成 KYB 认证`] });
    return finish();
  }
  if (org.status === 'pending') {
    decisions.push({ rule: 'R1', outcome: 'reject', reasons: ['机构 KYB 认证仍在人工审核中'] });
    return finish();
  }
  if (org.status === 'suspended') {
    decisions.push({ rule: 'R1', outcome: 'reject', reasons: ['机构已被暂停（suspended）'] });
    return finish();
  }
  const previous = await store.submissions.getByDemandId(manifest.demand_id);
  if (previous && !RESUMABLE.has(previous.status)) {
    decisions.push({ rule: 'R1', outcome: 'reject', reasons: [`demand_id ${manifest.demand_id} 已存在（当前状态 ${previous.status}）`] });
    return finish();
  }
  if (!verifyOrgSignature(org.org_id, canonicalJson(manifest), envelope.org_signature)) {
    decisions.push({ rule: 'R1', outcome: 'reject', reasons: ['机构 DID 签名无效：签名须覆盖 manifest 的规范 JSON（不含 org_signature 字段）'] });
    riskPoints += 5;
    return finish();
  }
  if (org.status === 'frozen') {
    decisions.push({ rule: 'R5', outcome: 'freeze', reasons: [`机构可行性查询额度处于冻结期（至 ${org.frozen_until ?? '人工解冻'}）`] });
    return finish();
  }

  const r1 = await reviewR1({ manifest, org, registry: ctx.registry });
  decisions.push(r1);
  manualFlags.push(...r1.manualFlags);

  const r3 = reviewR3({ manifest, frequencyOracle: ctx.frequencyOracle });
  decisions.push(r3);
  manualFlags.push(...r3.manualFlags);
  riskPoints += r3.riskPoints;
  if (r3.outcome === 'reject') return finish(); // a singling-out demand is not worth the remaining rules' time

  decisions.push(reviewR2(manifest));

  // docs/03 R5 compares against the org's *published* demands of the window. A public registry mirror (docs/03 §2.2)
  // republishes public trials by the thousand without probing anyone, so the similarity budget does not apply to it.
  const history = manifest.publisher.org_type === 'public_trial_mirror'
    ? []
    : (await store.submissions.listByOrgSince(org.org_id, new Date(now.getTime() - config.similarity.windowDays * 86_400_000).toISOString())).filter((record) => PUBLISHED_STATUSES.has(record.status));
  const r5 = reviewR5({ manifest, history, now, frozenUntil: org.frozen_until, windowDays: config.similarity.windowDays, semanticThreshold: config.similarity.semanticThreshold, maxSimilarSubmissions: config.similarity.maxSimilarSubmissions });
  if (manifest.publisher.org_type === 'public_trial_mirror') r5.details = { ...r5.details, budget_exempt: 'public_trial_mirror (docs/03 §2.2)' };
  decisions.push(r5);
  if (r5.freeze) {
    await store.orgs.setStatus(org.org_id, 'frozen', new Date(now.getTime() + config.similarity.freezeHours * 3_600_000).toISOString());
    riskPoints += 20;
  }

  decisions.push(await reviewR4(manifest, store));
  const r6 = await reviewR6(manifest, envelope, { pythonPath: config.pythonPath, sidecarSrcDir: config.sidecarSrcDir, sandboxDryRun: config.sandboxDryRun });
  decisions.push(r6);
  manualFlags.push(...r6.manualFlags);
  return finish();
}
