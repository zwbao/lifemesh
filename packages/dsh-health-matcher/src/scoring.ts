/**
 * The deterministic score and status formula (docs/03 §4.2). The model only produces per-criterion
 * verdicts with confidence; the verdict on the demand as a whole is arithmetic, so the same evidence
 * always yields the same status.
 */
import type { CriterionVerdict, MatchStatus, Stage2Criterion } from '@lifemesh/dsh-health-core/contracts';

/** A mandatory criterion only decides a NO_MATCH when the model is at least this sure. */
export const HARD_BAR = 0.75;
export const HIGH_MATCH_SCORE = 0.8;
export const PARTIAL_MATCH_SCORE = 0.6;
/** A partial match may leave at most this many "missing test" items to still be actionable. */
export const PARTIAL_MAX_UNKNOWN_MISSING = 2;

export interface ScoredCriterion {
  criterionId: string;
  type: Stage2Criterion['type'];
  weight: number;
  mandatory: boolean;
  verdict: CriterionVerdict;
  confidence: number;
}

export interface ScoreResult {
  status: MatchStatus;
  /** S, 0–1. */
  score: number;
  hardExclusion: boolean;
  hardInclusionMiss: boolean;
  unknownMissingTests: number;
  allMandatoryInclusionsMet: boolean;
  reasons: string[];
}

const isUnknown = (verdict: CriterionVerdict): boolean => verdict.startsWith('UNKNOWN');

/** The criterion is satisfied in the trial's sense: an inclusion that is met, an exclusion that is not. */
const satisfied = (criterion: ScoredCriterion): boolean => (criterion.type === 'inclusion' ? criterion.verdict === 'MET' : criterion.verdict === 'NOT_MET');

/**
 * S = (Σ w·c over satisfied + 0.5 · Σ w over unknown) / Σ w over all. An exclusion counts as satisfied
 * when it is NOT_MET — a patient the trial does not exclude — and unknown items get half credit.
 */
export function scoreCriteria(criteria: ScoredCriterion[]): ScoreResult {
  const reasons: string[] = [];
  const total = criteria.reduce((sum, criterion) => sum + criterion.weight, 0);
  if (!criteria.length || total <= 0) return { status: 'NO_MATCH', score: 0, hardExclusion: false, hardInclusionMiss: false, unknownMissingTests: 0, allMandatoryInclusionsMet: false, reasons: ['没有可评估的条款'] };

  const hardExclusions = criteria.filter((c) => c.mandatory && c.type === 'exclusion' && c.verdict === 'MET' && c.confidence >= HARD_BAR);
  const hardInclusions = criteria.filter((c) => c.mandatory && c.type === 'inclusion' && c.verdict === 'NOT_MET' && c.confidence >= HARD_BAR);
  for (const criterion of hardExclusions) reasons.push(`命中强制排除条款 ${criterion.criterionId}（置信度 ${criterion.confidence.toFixed(2)}）`);
  for (const criterion of hardInclusions) reasons.push(`未满足强制纳入条款 ${criterion.criterionId}（置信度 ${criterion.confidence.toFixed(2)}）`);

  const earned = criteria.filter(satisfied).reduce((sum, criterion) => sum + criterion.weight * criterion.confidence, 0);
  const half = criteria.filter((c) => isUnknown(c.verdict)).reduce((sum, criterion) => sum + 0.5 * criterion.weight, 0);
  const score = Math.round(((earned + half) / total) * 10_000) / 10_000;

  const unknownMissingTests = criteria.filter((c) => c.verdict === 'UNKNOWN_MISSING_TEST').length;
  const allMandatoryInclusionsMet = criteria.filter((c) => c.mandatory && c.type === 'inclusion').every((c) => c.verdict === 'MET');

  let status: MatchStatus;
  if (hardExclusions.length || hardInclusions.length) status = 'NO_MATCH';
  else if (allMandatoryInclusionsMet && score >= HIGH_MATCH_SCORE) status = 'HIGH_MATCH';
  else if (unknownMissingTests <= PARTIAL_MAX_UNKNOWN_MISSING && score >= PARTIAL_MATCH_SCORE) status = 'PARTIAL_MATCH_ACTIONABLE';
  else status = 'NO_MATCH';

  if (status === 'NO_MATCH' && !reasons.length) {
    if (!allMandatoryInclusionsMet && criteria.some((c) => c.mandatory && c.type === 'inclusion' && isUnknown(c.verdict))) reasons.push('仍有强制纳入条款未能确认');
    if (unknownMissingTests > PARTIAL_MAX_UNKNOWN_MISSING) reasons.push(`待补充的检查超过 ${PARTIAL_MAX_UNKNOWN_MISSING} 项（${unknownMissingTests} 项）`);
    if (score < PARTIAL_MATCH_SCORE) reasons.push(`匹配分 ${score.toFixed(2)} 低于 ${PARTIAL_MATCH_SCORE}`);
  }
  return { status, score, hardExclusion: hardExclusions.length > 0, hardInclusionMiss: hardInclusions.length > 0, unknownMissingTests, allMandatoryInclusionsMet, reasons };
}
