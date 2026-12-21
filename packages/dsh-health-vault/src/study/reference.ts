import {
  ensureStudy, StudyStop,
  type SourceSeries, type StudyOutput, type StudyPlan, type StudyStep, type StudyValue,
} from '@lifemesh/dsh-health-core/contracts';

type Series = { unit: string; points: StudyValue[] };
type Bucket = Extract<StudyStep, { op: 'bucket' }>;
type Pair = { at: number; x: number; y: number };
const DAY = 86_400_000;

// Check intermediate results too. A later filter must not hide an invalid value.
function series(unit: string, points: StudyValue[]): Series {
  ensureStudy(points.length, 'insufficient');
  ensureStudy(points.every(p => Number.isSafeInteger(p.at) && Number.isFinite(p.value)), 'unverified');
  return { unit, points };
}

function start(at: number, by: Bucket['by']): number {
  const day = Math.floor(at / DAY) * DAY;
  if (by === 'day') return day;
  const date = new Date(day);
  if (by === 'week') return day - ((date.getUTCDay() + 6) % 7) * DAY;
  date.setUTCDate(1);
  return by === 'month' ? date.getTime() : date.setUTCMonth(0);
}

// Compensated summation keeps the reference sensitive to cancellation errors.
function sum(values: number[]): number {
  let total = 0, correction = 0;
  for (const v of values) {
    const next = total + v;
    correction += Math.abs(total) >= Math.abs(v) ? (total - next) + v : (v - next) + total;
    total = next;
  }
  return total + correction;
}

function reduce(values: number[], fn: Bucket['fn']): number {
  switch (fn) {
    case 'count': return values.length;
    case 'sum': return sum(values);
    case 'mean': return sum(values) / values.length;
    case 'min': return values.reduce((a, b) => Math.min(a, b));
    case 'max': return values.reduce((a, b) => Math.max(a, b));
    case 'median': {
      const sorted = values.toSorted((a, b) => a - b);
      const mid = Math.floor(sorted.length / 2);
      return sorted.length % 2 ? sorted[mid]! : (sorted[mid - 1]! + sorted[mid]!) / 2;
    }
  }
}

function align(left: Series, right: Series): Pair[] {
  const lookup = new Map(right.points.map(p => [p.at, p.value]));
  const pairs: Pair[] = [];
  for (const { at, value } of left.points) {
    const y = lookup.get(at);
    if (y !== undefined) pairs.push({ at, x: value, y });
  }
  return pairs;
}

function pearson(pairs: Pair[]): number {
  ensureStudy(pairs.length >= 5, 'insufficient');
  // Translate before computing means to preserve small variations at a large offset.
  const origin = pairs[0]!;
  const mx = reduce(pairs.map(p => p.x - origin.x), 'mean');
  const my = reduce(pairs.map(p => p.y - origin.y), 'mean');
  let xx = 0, yy = 0, xy = 0;
  for (const p of pairs) {
    const dx = (p.x - origin.x) - mx, dy = (p.y - origin.y) - my;
    xx += dx * dx;
    yy += dy * dy;
    xy += dx * dy;
  }
  ensureStudy([xx, yy, xy].every(Number.isFinite), 'unverified');
  ensureStudy(xx > 0 && yy > 0, 'insufficient');
  const r = xy / Math.sqrt(xx) / Math.sqrt(yy);
  ensureStudy(Number.isFinite(r), 'unverified');
  return Math.max(-1, Math.min(1, r));
}

function report(unit: string, left: { at: number }[], values: StudyOutput['values'], right = left): StudyOutput {
  ensureStudy(Object.values(values).every(Number.isFinite), 'unverified');
  return {
    unit, matched: Math.min(left.length, right.length), values,
    from: Math.min(left[0]!.at, right[0]!.at),
    to: Math.max(left.at(-1)!.at, right.at(-1)!.at),
  };
}

/** Independent, in-memory check of a validated plan on ordered, unique UTC series. */
export function referenceStudy(plan: StudyPlan, inputs: SourceSeries[]): StudyOutput {
  const steps: Series[] = [];
  let input = 0;
  for (const s of plan.steps) {
    switch (s.op) {
      case 'input': {
        const source = inputs[input++];
        ensureStudy(source, 'insufficient');
        steps.push(series(source.basis.unit, source.points));
        break;
      }
      case 'range': {
        const { unit, points } = steps[s.of]!;
        const from = Date.parse(s.from), until = Date.parse(s.until);
        steps.push(series(unit, points.filter(p => p.at >= from && p.at < until)));
        break;
      }
      case 'bucket': {
        const { unit, points } = steps[s.of]!;
        const groups = Map.groupBy(points, p => start(p.at, s.by));
        steps.push(series(s.fn === 'count' ? '1' : unit, Array.from(groups, ([at, group]) => ({
          at, value: reduce(group.map(p => p.value), s.fn),
        }))));
        break;
      }
      case 'shift': {
        const { unit, points } = steps[s.of]!;
        steps.push(series(unit, points.map(p => ({ at: p.at + s.days * DAY, value: p.value }))));
        break;
      }
      case 'where': {
        const { unit, points } = steps[s.of]!;
        const v = s.value;
        steps.push(series(unit, points.filter(({ value }) => {
          switch (s.test) {
            case 'lt': return value < v;
            case 'le': return value <= v;
            case 'ge': return value >= v;
            case 'gt': return value > v;
          }
        })));
        break;
      }
      case 'derive': {
        const left = steps[s.left]!, right = steps[s.right]!;
        const points = align(left, right).map(({ at, x, y }) => {
          if (s.fn === 'ratio') ensureStudy(y !== 0, 'insufficient');
          return { at, value: s.fn === 'ratio' ? x / y : s.fn === 'subtract' ? x - y : x + y };
        });
        steps.push(series(s.fn === 'ratio' ? '1' : left.unit, points));
        break;
      }
      case 'describe': {
        const { unit, points } = steps[s.of]!;
        const v = points.map(p => p.value);
        return report(unit, points, {
          min: reduce(v, 'min'), max: reduce(v, 'max'), mean: reduce(v, 'mean'),
          median: reduce(v, 'median'), first: v[0]!, last: v.at(-1)!,
        });
      }
      case 'runs': {
        const { points } = steps[s.of]!;
        let runs = 0, longest = 0, length = 0, previous = -Infinity;
        for (const { at } of points) {
          if (at !== previous + DAY) { runs++; length = 0; }
          longest = Math.max(longest, ++length);
          previous = at;
        }
        return report('day', points, { runs, longest });
      }
      case 'compare':
      case 'correlate': {
        const left = steps[s.left]!, right = steps[s.right]!;
        const leftN = left.points.length, rightN = right.points.length;
        if (s.op === 'correlate') {
          const pairs = align(left, right);
          const out = report('1', pairs, { r: pearson(pairs), leftN, rightN });
          const split = reduce(pairs.map(p => p.x), 'median');
          const lo = pairs.filter(p => p.x < split).map(p => p.y);
          const hi = pairs.filter(p => p.x > split).map(p => p.y);
          if (lo.length >= 2 && hi.length >= 2) out.pairContext = {
            leftUnit: left.unit, rightUnit: right.unit, split, below: lo.length, above: hi.length,
            meanBelow: reduce(lo, 'mean'), meanAbove: reduce(hi, 'mean'),
          };
          return out;
        }
        const leftMean = reduce(left.points.map(p => p.value), 'mean');
        const rightMean = reduce(right.points.map(p => p.value), 'mean');
        return report(left.unit, left.points, {
          leftN, rightN, leftMean, rightMean, difference: rightMean - leftMean,
        }, right.points);
      }
    }
  }
  throw new StudyStop('invalid_order');
}
