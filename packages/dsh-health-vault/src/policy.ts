/**
 * The local policy gatekeeper (docs/03 §3). `policy.yaml` is the user's own document: which scenarios
 * this device takes part in, which organisations it refuses, how much an offer must pay, when it may
 * interrupt. The relay's review is the first layer; this is the second and final one — nothing is
 * evaluated, counted or shown unless the policy says so.
 *
 * The file is validated strictly: a misspelt key or a wrong type is an error, never a silent default.
 */
import { constants } from 'node:fs';
import { open } from 'node:fs/promises';
import { z } from 'zod';
import YAML from 'yaml';
import type { DemandManifest, DemandScenarioType, KybTrustGrade, LocalPolicy, OmicsSliceMode, PolicyScenarioGate, ProfileSummary } from '@lifemesh/dsh-health-core/contracts';

export class PolicyError extends Error {
  readonly issues: string[];
  constructor(
    message: string,
    issues: string[] = [],
  ) {
    super(message);
    this.issues = issues;
    this.name = 'PolicyError';
  }
}

const SCENARIOS = ['A_trial', 'B_rwd', 'C_longitudinal', 'D_compute'] as const;
const MAX_POLICY_BYTES = 256 * 1024;
const TRUST_GRADES: readonly KybTrustGrade[] = ['A+', 'A', 'B'];
const SLICE_MODES: readonly OmicsSliceMode[] = ['none', 'targeted_vcf_regions', 'quantitative_features_only', 'full_raw_omics_explicit'];

const scenarioGate = <T extends z.ZodTypeAny>(value: T) => z.strictObject({ A_trial: value, B_rwd: value, C_longitudinal: value, D_compute: value });
const incentiveSchema = z.strictObject({ A_trial: z.number().min(0).optional(), B_rwd: z.number().min(0).optional(), C_longitudinal: z.number().min(0).optional(), D_compute: z.number().min(0).optional() });
const hourRange = z.string().regex(/^([01]\d|2[0-3]):[0-5]\d-([01]\d|2[0-3]):[0-5]\d$/, 'expected "HH:MM-HH:MM" in local time, e.g. "22:30-08:00"');

const globalDefaultsSchema = z.strictObject({
  sync_enabled: z.boolean().default(false),
  sync_interval_minutes: z.number().int().min(1).max(60 * 24 * 30).default(360),
  participate_in_anonymous_counting: z.boolean().default(false),
  require_verified_transparency_log: z.boolean().default(true),
  min_org_trust_grade: z.enum(TRUST_GRADES).default('A'),
  allowed_scenarios: scenarioGate(z.boolean()).default(() => ({ A_trial: true, B_rwd: true, C_longitudinal: true, D_compute: true })),
  blocked_org_ids: z.array(z.string().min(1)).default([]),
  blocked_omics_export_modes: z.array(z.enum(SLICE_MODES)).default(['full_raw_omics_explicit']),
  // The PRD's floors: below them a research demand is ignored silently; trials are covered by the zero-pay rule.
  min_economic_incentive_usd: incentiveSchema.default(() => ({ B_rwd: 20, C_longitudinal: 50, D_compute: 5 })),
  always_allow_zero_pay_clinical_trials: z.boolean().default(true),
  quiet_hours_local: hourRange.default('22:30-08:00'),
  max_notifications_per_day: z.number().int().min(0).max(100).default(3),
  trusted_local_lan_hosts: z.array(z.string().min(1)).optional(),
});

const profileOverrideSchema = z.strictObject({
  allowed_scenarios: scenarioGate(z.boolean()).optional(),
  min_org_trust_grade: z.enum(TRUST_GRADES).optional(),
  min_economic_incentive_usd: incentiveSchema.optional(),
  preferred_match_score_threshold: z.number().min(0).max(1).optional(),
});

const policySchema = z.strictObject({
  policy_version: z.literal('1.0'),
  global_defaults: globalDefaultsSchema.default(() => globalDefaultsSchema.parse({})),
  profile_overrides: z.record(z.string().regex(/^prf_[a-zA-Z0-9_-]+$/, 'use a stable profile ID'), profileOverrideSchema).default({}),
});

/** Everything the gatekeeper needs for one profile, with defaults filled in and the override applied. */
export interface EffectivePolicy {
  sync_enabled: boolean;
  sync_interval_minutes: number;
  participate_in_anonymous_counting: boolean;
  require_verified_transparency_log: boolean;
  min_org_trust_grade: KybTrustGrade;
  allowed_scenarios: PolicyScenarioGate;
  blocked_org_ids: string[];
  blocked_omics_export_modes: OmicsSliceMode[];
  min_economic_incentive_usd: Partial<Record<DemandScenarioType, number>>;
  always_allow_zero_pay_clinical_trials: boolean;
  quiet_hours_local: string;
  max_notifications_per_day: number;
  trusted_local_lan_hosts?: string[];
  /** Only set by a profile override: the score an opportunity needs before it is surfaced. */
  preferred_match_score_threshold?: number;
  /** Which `profile_overrides` key applied, for the UI. */
  overrideKey?: string;
}

/** Missing permissions never enable sync or counting. */
export function defaultPolicy(): LocalPolicy {
  return policySchema.parse({ policy_version: '1.0' }) as LocalPolicy;
}

/** Parses and validates `policy.yaml`; every problem is listed so the user can fix the file in one pass. */
export function parsePolicyYaml(text: string): LocalPolicy {
  if (Buffer.byteLength(text) > MAX_POLICY_BYTES) throw new PolicyError('policy.yaml exceeds 256 KiB');
  let document: unknown;
  try {
    document = YAML.parse(text, { maxAliasCount: 0 });
  } catch {
    // A YAML parser diagnostic can include arbitrary parts of the user's file.
    throw new PolicyError('policy.yaml is not valid YAML', ['invalid YAML']);
  }
  return validatePolicy(document);
}

export function validatePolicy(document: unknown): LocalPolicy {
  if (!document || typeof document !== 'object' || Array.isArray(document)) throw new PolicyError('policy.yaml must contain a mapping with policy_version, global_defaults and profile_overrides', ['expected a YAML mapping at the top level']);
  const parsed = policySchema.safeParse(document);
  if (!parsed.success) {
    const issues = parsed.error.issues.map((issue) => {
      const field = issue.path.map((part, i) => i === 1 && issue.path[0] === 'profile_overrides' ? '*' : String(part)).join('.');
      if (issue.code === 'invalid_key') return 'profile_overrides requires stable profile IDs (prf_…)';
      return `${field || '(root)'}: ${issue.message}`;
    });
    throw new PolicyError(`invalid policy.yaml — ${issues.length} problem(s): ${issues.join('; ')}`, issues);
  }
  return parsed.data as unknown as LocalPolicy;
}

export async function readPolicyText(file: string): Promise<string | undefined> {
  try {
    const handle = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const stat = await handle.stat();
      if (!stat.isFile() || stat.size > MAX_POLICY_BYTES) throw new Error('invalid policy file');
      return await handle.readFile('utf8');
    } finally {
      await handle.close();
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return;
    throw new PolicyError('policy.yaml is unreadable', ['policy unavailable']);
  }
}

export async function readLocalPolicy(file: string, options: { required?: boolean } = {}): Promise<LocalPolicy> {
  const text = await readPolicyText(file);
  if (text !== undefined) return parsePolicyYaml(text);
  if (options.required) throw new PolicyError('policy.yaml is missing', ['policy unavailable']);
  return defaultPolicy();
}

export function formatPolicyYaml(policy: LocalPolicy): string {
  const text = YAML.stringify(policy);
  if (Buffer.byteLength(text) > MAX_POLICY_BYTES) throw new PolicyError('policy.yaml exceeds 256 KiB');
  return text;
}

/** A rename or relationship change must never select someone else's policy. */
export function overrideKeysFor(profile: Pick<ProfileSummary, 'profileId'> & Partial<Pick<ProfileSummary, 'displayName' | 'relationship'>>): string[] {
  return [profile.profileId];
}

export function effectivePolicy(policy: LocalPolicy, profile?: Pick<ProfileSummary, 'profileId'> & Partial<Pick<ProfileSummary, 'displayName' | 'relationship'>>): EffectivePolicy {
  const validated = validatePolicy(policy);
  const base = globalDefaultsSchema.parse(validated.global_defaults);
  const overrides = validated.profile_overrides ?? {};
  let key: string | undefined;
  let override: z.infer<typeof profileOverrideSchema> | undefined;
  if (profile) {
    key = overrideKeysFor(profile).find((candidate) => Object.prototype.hasOwnProperty.call(overrides, candidate));
    override = key ? profileOverrideSchema.parse(overrides[key]) : undefined;
  }
  const { preferred_match_score_threshold, ...rest } = override ?? {};
  return {
    ...base,
    min_economic_incentive_usd: { ...base.min_economic_incentive_usd, ...rest.min_economic_incentive_usd },
    allowed_scenarios: { ...base.allowed_scenarios, ...rest.allowed_scenarios },
    ...Object.fromEntries(Object.entries(rest).filter(([name]) => name !== 'min_economic_incentive_usd' && name !== 'allowed_scenarios')),
    ...(preferred_match_score_threshold !== undefined ? { preferred_match_score_threshold } : {}),
    ...(key ? { overrideKey: key } : {}),
  };
}

export interface PolicyDecision {
  allowed: boolean;
  /** Every rule that refused the demand, in the order they were checked. */
  reasons: string[];
}

export interface PolicyContext {
  /** The manifest's signature and Merkle proof verified against the pinned keys. */
  verified: boolean;
  now?: Date;
}

const GRADE_RANK: Record<KybTrustGrade, number> = { 'A+': 3, A: 2, B: 1 };

const usd = (cents: number): string => `$${(cents / 100).toFixed(cents % 100 ? 2 : 0)}`;

/**
 * The gatekeeper's verdict on one demand for one profile. A demand is allowed only when no rule
 * refuses it; every refusal is returned so the UI can explain exactly which line of the user's
 * policy did it.
 */
export function decidePolicy(policy: EffectivePolicy, manifest: DemandManifest, context: PolicyContext): PolicyDecision {
  const reasons: string[] = [];
  const refuse = (reason: string): void => void reasons.push(reason);
  const scenario = manifest.scenario_type;
  if (policy.sync_enabled !== true) refuse('策略已关闭需求同步（sync_enabled: false）');
  if (policy.require_verified_transparency_log !== false && context.verified !== true) refuse('需求未通过本地透明日志验证（平台签名或 Merkle 包含证明无效）');
  const now = (context.now ?? new Date()).getTime();
  if (!Number.isFinite(now) || !z.iso.datetime({ offset: true }).safeParse(manifest.expires_at).success) refuse('需求有效期无效');
  else if (Date.parse(manifest.expires_at) <= now) refuse(`需求已于 ${manifest.expires_at.slice(0, 10)} 过期`);
  if (!SCENARIOS.includes(scenario) || policy.allowed_scenarios[scenario] !== true) refuse(`策略不允许场景 ${scenario}`);
  const orgId = manifest.publisher?.org_id ?? '';
  if (typeof orgId !== 'string' || !orgId.trim() || orgId.trim() !== orgId) refuse('缺少有效机构标识');
  else if (policy.blocked_org_ids.includes(orgId)) refuse(`机构 ${orgId} 已被用户拉黑`);
  const grade = manifest.publisher?.kyb_trust_grade;
  if (!TRUST_GRADES.includes(grade) || GRADE_RANK[grade] < GRADE_RANK[policy.min_org_trust_grade]) refuse(`机构可信等级 ${grade ?? '未知'} 低于策略要求 ${policy.min_org_trust_grade}`);
  const mode = manifest.requested_data_schema?.omics_slice_spec?.mode;
  if (manifest.requested_data_schema?.omics_slice_spec !== undefined && (!mode || !SLICE_MODES.includes(mode))) refuse('组学导出模式无效');
  else if (mode && policy.blocked_omics_export_modes.includes(mode)) refuse(`策略禁止导出模式 ${mode}`);
  const minimum = policy.min_economic_incentive_usd[scenario];
  const incentive = manifest.value_proposition?.economic_incentive;
  if (typeof incentive?.enabled !== 'boolean' || (incentive.enabled && (!Number.isSafeInteger(incentive.per_participant_usd_cents) || incentive.per_participant_usd_cents! < 0))) {
    refuse('激励信息无效');
  } else if (minimum !== undefined) {
    const enabled = incentive.enabled;
    const offered = enabled ? (incentive?.per_participant_usd_cents ?? 0) / 100 : 0;
    if (offered < minimum) {
      if (!enabled && scenario === 'A_trial' && policy.always_allow_zero_pay_clinical_trials) {
        // A trial with no stipend is still allowed to reach the user; it never passes a paying floor by accident.
      } else refuse(`激励 ${usd(Math.round(offered * 100))} 低于策略底线 ${usd(minimum * 100)}（场景 ${scenario}）`);
    }
  }
  return { allowed: reasons.length === 0, reasons };
}

/** Local-time quiet hours, `"22:30-08:00"` style, including ranges that cross midnight. */
export function isQuietHours(range: string, now = new Date()): boolean {
  const match = /^([01]\d|2[0-3]):([0-5]\d)-([01]\d|2[0-3]):([0-5]\d)$/.exec(range);
  if (!match) return false;
  const minutes = Number(match[1]) * 60 + Number(match[2]);
  const until = Number(match[3]) * 60 + Number(match[4]);
  const current = now.getHours() * 60 + now.getMinutes();
  if (minutes === until) return false;
  return minutes < until ? current >= minutes && current < until : current >= minutes || current < until;
}

/** How many opportunities may still be surfaced today after the ones already shown. */
export function remainingNotifications(policy: EffectivePolicy, shownToday: number): number {
  return Math.max(0, policy.max_notifications_per_day - shownToday);
}

/** A short human-readable rendering for `dsh health policy show`. */
export function describePolicy(policy: EffectivePolicy): string[] {
  const lines = [
    `同步：${policy.sync_enabled ? `开启，每 ${policy.sync_interval_minutes} 分钟` : '关闭'}`,
    `匿名计数：${policy.participate_in_anonymous_counting ? '参与' : '不参与'} · 透明日志强制验证：${policy.require_verified_transparency_log ? '是' : '否'}`,
    `机构等级下限：${policy.min_org_trust_grade} · 允许场景：${SCENARIOS.filter((s) => policy.allowed_scenarios[s]).join(', ') || '（无）'}`,
    `激励底线：${SCENARIOS.filter((s) => policy.min_economic_incentive_usd[s] !== undefined).map((s) => `${s} ≥ $${policy.min_economic_incentive_usd[s]}`).join(', ') || '无'} · 零补贴临床试验：${policy.always_allow_zero_pay_clinical_trials ? '始终允许' : '按底线'}`,
    `禁止导出：${policy.blocked_omics_export_modes.join(', ') || '无'} · 拉黑机构：${policy.blocked_org_ids.length} 家`,
    `免打扰：${policy.quiet_hours_local}（本地时间） · 每日最多提醒：${policy.max_notifications_per_day}`,
  ];
  if (policy.preferred_match_score_threshold !== undefined) lines.push(`档案覆写（${policy.overrideKey ?? '?'}）：匹配分提醒门槛 ${policy.preferred_match_score_threshold}`);
  return lines;
}
