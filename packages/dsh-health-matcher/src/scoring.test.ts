import { describe, expect, it } from 'vitest';
import { HARD_BAR, scoreCriteria, type ScoredCriterion } from './scoring.ts';

const inclusion = (index: number, verdict: ScoredCriterion['verdict'] = 'MET', confidence = 0.9, weight = 1, mandatory = true): ScoredCriterion => ({ criterionId: `inc_${index}`, type: 'inclusion', weight, mandatory, verdict, confidence });
const exclusion = (index: number, verdict: ScoredCriterion['verdict'] = 'NOT_MET', confidence = 0.9, weight = 1, mandatory = true): ScoredCriterion => ({ criterionId: `exc_${index}`, type: 'exclusion', weight, mandatory, verdict, confidence });

describe('deterministic score and status', () => {
  it('scores the PRD journey: 6 of 7 conditions met, one to confirm, is a partial match', () => {
    // 6 MET (conf 0.9) + 1 UNKNOWN_MISSING_TEST, equal weights: S = (6·0.9 + 0.5) / 7 = 0.843, but a mandatory inclusion is unconfirmed.
    const result = scoreCriteria([...Array.from({ length: 6 }, (_, i) => inclusion(i)), inclusion(6, 'UNKNOWN_MISSING_TEST', 0.8)]);
    expect(result.score).toBeCloseTo(0.8429, 3);
    expect(result.status).toBe('PARTIAL_MATCH_ACTIONABLE');
    expect(result.unknownMissingTests).toBe(1);
    expect(result.allMandatoryInclusionsMet).toBe(false);
    // Everything confirmed: HIGH_MATCH.
    expect(scoreCriteria([...Array.from({ length: 7 }, (_, i) => inclusion(i))]).status).toBe('HIGH_MATCH');
  });

  it('lets a confident mandatory exclusion or an unmet mandatory inclusion decide NO_MATCH', () => {
    const excluded = scoreCriteria([inclusion(0), exclusion(0, 'MET', HARD_BAR)]);
    expect(excluded).toMatchObject({ status: 'NO_MATCH', hardExclusion: true, score: 0.45 });
    expect(excluded.reasons[0]).toContain('强制排除条款 exc_0');
    expect(scoreCriteria([inclusion(0), exclusion(0, 'MET', HARD_BAR - 0.01)]).hardExclusion).toBe(false);
    const missing = scoreCriteria([inclusion(0), inclusion(1, 'NOT_MET', 0.9)]);
    expect(missing).toMatchObject({ status: 'NO_MATCH', hardInclusionMiss: true });
    expect(scoreCriteria([inclusion(0), inclusion(1, 'NOT_MET', 0.74)]).hardInclusionMiss).toBe(false);
  });

  it('an exclusion is satisfied when it is NOT_MET, so satisfied exclusions do not drag the score down', () => {
    const result = scoreCriteria([inclusion(0), inclusion(1), inclusion(2), exclusion(0), exclusion(1)]);
    expect(result.score).toBe(0.9);
    expect(result.status).toBe('HIGH_MATCH');
    // An exclusion the record shows (but below the hard bar) earns nothing.
    expect(scoreCriteria([inclusion(0), exclusion(0, 'MET', 0.5)]).score).toBeCloseTo(0.45, 3);
    expect(scoreCriteria([inclusion(0), exclusion(0, 'UNKNOWN_AMBIGUOUS')]).score).toBeCloseTo(0.7, 3);
  });

  it('keeps a partial match actionable only with at most two missing tests and S ≥ 0.60', () => {
    const two = scoreCriteria([inclusion(0), inclusion(1), inclusion(2), inclusion(3, 'UNKNOWN_MISSING_TEST'), inclusion(4, 'UNKNOWN_MISSING_TEST')]);
    expect(two.status).toBe('PARTIAL_MATCH_ACTIONABLE');
    const three = scoreCriteria([inclusion(0), inclusion(1), inclusion(2), inclusion(3, 'UNKNOWN_MISSING_TEST'), inclusion(4, 'UNKNOWN_MISSING_TEST'), inclusion(5, 'UNKNOWN_MISSING_TEST')]);
    expect(three.score).toBeGreaterThanOrEqual(0.6);
    expect(three.status).toBe('NO_MATCH');
    expect(three.reasons.join(' ')).toContain('待补充的检查超过 2 项');
    const low = scoreCriteria([inclusion(0), inclusion(1, 'NOT_MET', 0.5), inclusion(2, 'NOT_MET', 0.5), inclusion(3, 'NOT_MET', 0.5)]);
    expect(low.score).toBeLessThan(0.6);
    expect(low.status).toBe('NO_MATCH');
    expect(low.reasons.join(' ')).toContain('低于 0.6');
    // Ambiguous items are not "missing tests": they only cost half their weight.
    const ambiguous = scoreCriteria([inclusion(0), inclusion(1, 'UNKNOWN_AMBIGUOUS'), inclusion(2, 'UNKNOWN_AMBIGUOUS'), inclusion(3, 'UNKNOWN_AMBIGUOUS')]);
    expect(ambiguous).toMatchObject({ status: 'PARTIAL_MATCH_ACTIONABLE', unknownMissingTests: 0 });
  });

  it('honours weights and optional criteria', () => {
    const weighted = scoreCriteria([inclusion(0, 'MET', 1, 3), inclusion(1, 'NOT_MET', 1, 1)]);
    expect(weighted.score).toBe(0.75);
    // Optional (mandatory: false) criteria never decide NO_MATCH on their own.
    expect(weighted.hardInclusionMiss).toBe(true);
    const optional = scoreCriteria([inclusion(0, 'MET', 1, 1, false), inclusion(1, 'NOT_MET', 0.9, 1, false)]);
    expect(optional.hardInclusionMiss).toBe(false);
    expect(optional.allMandatoryInclusionsMet).toBe(true);
    expect(optional.status).toBe('NO_MATCH');
    expect(scoreCriteria([])).toMatchObject({ status: 'NO_MATCH', score: 0 });
  });
});
