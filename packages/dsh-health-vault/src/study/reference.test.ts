import { describe, expect, it } from 'vitest';
import { StudyStop, type SourceSeries, type StudyStep } from '@lifemesh/dsh-health-core/contracts';
import { referenceStudy } from './reference.ts';

const start = Date.parse('2019-12-29T00:00:00Z'); // Sunday
const day = (offset: number) => start + offset * 86_400_000;
const a = { op: 'input', domain: 'catalog', key: 'a' } as const;
const b = { ...a, key: 'b' } as const;
const summary = (of: number): StudyStep => ({ op: 'describe', of });
const correlation: StudyStep = { op: 'correlate', left: 0, right: 1 };

function sample(values: number[], offsets = values.map((_, i) => i), key = 'a'): SourceSeries {
  return {
    basis: {
      key, domain: 'catalog', concept: { system: 'synthetic', code: 'x' }, unit: 'm',
      time: { anchor: 'measured', precision: 'instant', zone: 'UTC' },
      version: '1', comparable: 'verified', additive: true,
    },
    source: key, evidence: key, excluded: {},
    points: values.map((value, i) => ({ at: day(offsets[i]!), value, locator: String(i) })),
  };
}

function run(steps: StudyStep[], ...inputs: SourceSeries[]) {
  return referenceStudy({ v: 1, steps }, inputs);
}

describe('independent study reference', () => {
  it('uses a half-open UTC range and retains chronological first and last', () => {
    const input = sample([99, 6, 12, -4, 2, 56], [2, 3, 3.5, 4, 4.5, 5]);
    const before = structuredClone(input);
    expect(run([a, { op: 'range', of: 0, from: '2020-01-01', until: '2020-01-03' }, summary(1)], input))
      .toEqual({
        unit: 'm', matched: 4, from: day(3), to: day(4.5),
        values: { min: -4, max: 12, mean: 4, median: 4, first: 6, last: 2 },
      });
    expect(input).toEqual(before);
  });

  it.each([
    ['mean', 4, 9], ['median', 3, 9], ['min', -2, 6],
    ['max', 11, 12], ['sum', 12, 18], ['count', 3, 2],
  ] as const)('reduces observed days using %s without filling gaps', (fn, first, last) => {
    const input = sample([3, -2, 11, 12, 6], [0, 0.5, 0.75, 2, 2.5]);
    expect(run([a, { op: 'bucket', of: 0, by: 'day', fn }, summary(1)], input))
      .toMatchObject({ unit: fn === 'count' ? '1' : 'm', matched: 2, from: day(0), to: day(2), values: { first, last } });
  });

  it.each([
    ['week', '2019-12-23', '2020-01-06', 3, 1, 8],
    ['month', '2019-12-01', '2020-01-01', 2, 3, 12],
    ['year', '2019-01-01', '2020-01-01', 2, 3, 12],
  ] as const)('anchors UTC %s across a year boundary', (by, from, to, matched, first, last) => {
    const input = sample([1, 2, 4, 8], [0.75, 1, 3, 8]);
    expect(run([a, { op: 'bucket', of: 0, by, fn: 'sum' }, summary(1)], input))
      .toMatchObject({ from: Date.parse(from), to: Date.parse(to), matched, values: { first, last } });
  });

  it('floors a pre-epoch instant to the previous UTC midnight', () => {
    const input = sample([9]);
    input.points[0]!.at = -1;
    expect(run([a, { op: 'bucket', of: 0, by: 'day', fn: 'sum' }, summary(1)], input).from).toBe(-86_400_000);
  });

  it.each([['lt', 1, 0, 0], ['le', 2, 0, 1], ['ge', 2, 1, 2], ['gt', 1, 2, 2]] as const)
    ('applies %s exactly at a threshold', (test, matched, lo, hi) => {
      const result = run([a, { op: 'where', of: 0, test, value: 0, unit: 'm' }, summary(1)], sample([-1, 0, 1]));
      expect(result).toMatchObject({ matched, from: day(lo), to: day(hi) });
    });

  it('breaks runs at both an excluded day and a missing day', () => {
    expect(run([
      a, { op: 'bucket', of: 0, by: 'day', fn: 'mean' },
      { op: 'where', of: 1, test: 'ge', value: 2, unit: 'm' }, { op: 'runs', of: 2 },
    ], sample([2, 2, 0, 2, 2, 2, 2], [0, 1, 2, 3, 4, 5, 7]))).toEqual({
      unit: 'day', matched: 6, from: day(0), to: day(7), values: { runs: 3, longest: 3 },
    });
  });

  it.each([['subtract', 4, 6], ['add', 8, 12], ['ratio', 3, 3]] as const)
    ('uses only exact time matches for %s', (fn, first, last) => {
      const left = sample([99, 6, 9, -2], [0, 1, 2, 2.5]);
      const right = sample([2, 3, 55, 0], [1, 2, 2.5, 3], 'b');
      right.points[2]!.at += 1;
      expect(run([a, b, { op: 'derive', fn, left: 0, right: 1 }, summary(2)], left, right))
        .toMatchObject({ unit: fn === 'ratio' ? '1' : 'm', matched: 2, from: day(1), to: day(2), values: { first, last } });
    });

  it('shifts timestamps and can reuse the original series as a separate branch', () => {
    expect(run([
      a, { op: 'shift', of: 0, days: 1 }, { op: 'derive', fn: 'subtract', left: 0, right: 1 },
      { op: 'shift', of: 2, days: -2 }, summary(3),
    ], sample([3, 5, 4], [0.5, 1.5, 2.5]))).toMatchObject({
      matched: 2, from: day(-0.5), to: day(0.5), values: { first: 2, last: -1 },
    });
  });

  it('compares disjoint series using both independent means and the union span', () => {
    expect(run([a, b, { op: 'compare', left: 0, right: 1 }], sample([1, 2, 3], [4, 5, 6]), sample([0, 12], [1, 2], 'b')))
      .toEqual({
        unit: 'm', matched: 2, from: day(1), to: day(6),
        values: { leftN: 3, rightN: 2, leftMean: 2, rightMean: 6, difference: 4 },
      });
  });

  it('correlates exactly five matched pairs while retaining original sample counts', () => {
    const left = sample([999, 1, 2, 3, 4, 5]);
    const right = sample([4, 1, 3, 0, 2, 999, 888], [1, 2, 3, 4, 5, 6, 7], 'b');
    const out = run([a, b, correlation], left, right);
    expect(out).toEqual({
      unit: '1', matched: 5, from: day(1), to: day(5),
      values: { leftN: 6, rightN: 7, r: expect.closeTo(-0.5, 12) },
      pairContext: {leftUnit:'m',rightUnit:'m',split:3,below:2,above:2,meanBelow:2.5,meanAbove:1},
    });
  });

  it('preserves a small signal on a large constant baseline', () => {
    const left = sample([0, 1, 2, 3, 4].map(i => 1e15 + i * 0.125));
    const right = sample([4, 3, 2, 1, 0], undefined, 'b');
    expect(run([a, b, correlation], left, right).values.r).toBeCloseTo(-1, 12);
    expect(run([a, summary(0)], sample([1e16, 1, -1e16])).values.mean).toBe(1 / 3);
  });

  it('stops on too few matched pairs or either constant matched column', () => {
    const x = sample([1, 2, 3, 4, 5]);
    const constant = sample([0.1, 0.1, 0.1, 0.1, 0.1, 7]);
    for (const [left, right] of [[x, sample([1, 2, 3, 4, 5], [1, 2, 3, 4, 5])], [x, constant], [constant, x]] as const) {
      expect(() => run([a, b, correlation], left, right)).toThrow(new StudyStop('insufficient'));
    }
  });

  it('stops on empty input, empty selections, missing matches and division by zero', () => {
    const ratio: StudyStep[] = [a, b, { op: 'derive', fn: 'ratio', left: 0, right: 1 }, summary(2)];
    const stop = new StudyStop('insufficient');
    expect(() => run([a, summary(0)], sample([]))).toThrow(stop);
    expect(() => run([a, { op: 'where', of: 0, test: 'gt', value: 1, unit: 'm' }, summary(1)], sample([1]))).toThrow(stop);
    expect(() => run(ratio, sample([1]), sample([2], [1], 'b'))).toThrow(stop);
    expect(() => run(ratio, sample([1, 2]), sample([1, -0], [0, 1], 'b'))).toThrow(stop);
  });

  it('rejects non-finite inputs, intermediate values and terminal statistics', () => {
    const stop = new StudyStop('unverified');
    const max = Number.MAX_VALUE;
    expect(() => run([a, summary(0)], sample([NaN]))).toThrow(stop);
    expect(() => run([a, summary(0)], sample([1], [Infinity]))).toThrow(stop);
    expect(() => run([
      a, { op: 'derive', fn: 'add', left: 0, right: 0 },
      { op: 'where', of: 1, test: 'lt', value: 10, unit: 'm' }, summary(2),
    ], sample([1, max]))).toThrow(stop);
    expect(() => run([a, summary(0)], sample([max, max]))).toThrow(stop);
  });
});
