/**
 * The anonymous feasibility dashboard (docs/03 §2.4 step 3). The relay only
 * ever holds a noisy, k-anonymity-thresholded estimate; this module turns it
 * into what the operator sees — and makes sure a cohort under the threshold is
 * shown as hidden, never as a number.
 */
import type { FeasibilityEstimate } from '@lifemesh/dsh-health-core/contracts';
import type { FeasibilityAnswer } from './relay.ts';

export interface RangeBar {
  label: string;
  low: number;
  high: number;
  /** Share of the widest range, 0–1, for the bar width. */
  share: number;
}

export type FeasibilityView =
  | { state: 'pending'; headline: string; detail: string }
  | { state: 'below_threshold'; headline: string; detail: string; privacy: FeasibilityEstimate['privacy_guarantee']; batchCompletedAt: string; storedAt: string | null }
  | { state: 'estimate'; headline: string; detail: string; ranges: RangeBar[]; privacy: FeasibilityEstimate['privacy_guarantee']; batchCompletedAt: string; storedAt: string | null };

export function feasibilityView(answer: FeasibilityAnswer | undefined | null): FeasibilityView {
  if (!answer?.estimate) {
    return {
      state: 'pending',
      headline: '等待匿名计数',
      detail: '全球 DSH 插件在本地匹配这条需求，并通过 Privacy Pass → Prio3 分片上报命中位。第一个 15 分钟批次完成后这里会出现估值；在此之前中继和机构都拿不到任何数字。',
    };
  }
  const { estimate } = answer;
  const cohort = estimate.estimated_cohort;
  if (cohort.status === 'below_k_threshold') {
    return {
      state: 'below_threshold',
      headline: cohort.display,
      detail: `高匹配人数低于 k = ${estimate.privacy_guarantee.k_threshold}：按 k-匿名硬阈值，看板不显示任何具体估算。`,
      privacy: estimate.privacy_guarantee,
      batchCompletedAt: estimate.batch_completed_at,
      storedAt: answer.stored_at,
    };
  }
  const widest = Math.max(...[cohort.high_match_total_range, cohort.by_provenance_tier.tier1_verified_range, cohort.by_provenance_tier.tier2_corroborated_range, cohort.by_provenance_tier.tier3_self_reported_range, cohort.partial_match_actionable_range].map(([, high]) => high), 1);
  const bar = (label: string, [low, high]: [number, number]): RangeBar => ({ label, low, high, share: Math.max(0.02, high / widest) });
  return {
    state: 'estimate',
    headline: `${cohort.high_match_total_range[0]} ~ ${cohort.high_match_total_range[1]}`,
    detail: '全球潜在高匹配档案估值区间（95% 置信区间，已加噪）',
    ranges: [
      bar('高匹配合计', cohort.high_match_total_range),
      bar('Tier 1 · 金标准', cohort.by_provenance_tier.tier1_verified_range),
      bar('Tier 2 · 可信旁证', cohort.by_provenance_tier.tier2_corroborated_range),
      bar('Tier 3 · 自述', cohort.by_provenance_tier.tier3_self_reported_range),
      bar('部分匹配 · 可行动', cohort.partial_match_actionable_range),
    ],
    privacy: estimate.privacy_guarantee,
    batchCompletedAt: estimate.batch_completed_at,
    storedAt: answer.stored_at,
  };
}
