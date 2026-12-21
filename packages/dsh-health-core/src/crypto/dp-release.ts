/**
 * The OpenDP privacy gateway's release step (docs/03 §5.3 step 3): noise on the six counts, the
 * k-anonymity rule, the 95% intervals the B-end dashboard shows, and the ε ledger that is charged
 * for every release.
 *
 * Each device contributes exactly one unit to exactly one bucket, so the six counts are neighbouring
 * databases under add/remove of one device at sensitivity Δ = 1. The per-bucket discrete Laplace
 * mechanisms therefore run on disjoint data and compose in parallel: the whole histogram is one
 * (ε, 0)-differentially private release at ε = 0.5, with scale b = Δ/ε = 2 and standard deviation
 * σ = √2·b ≈ 2.83 — the figure the PRD quotes.
 *
 * Noise comes from OpenDP through the Python sidecar when it is available; `sampleDiscreteLaplace`
 * is a pure-TypeScript mechanism of the same distribution for when it is not, and a release made
 * with it says so.
 */
import { randomBytes } from './bytes.ts';
import type { FeasibilityEstimate } from '../contracts/types.ts';

export const DP_DEFAULTS = { epsilon: 0.5, kThreshold: 20, confidence: 0.95 } as const;

/** Laplace scale for unit sensitivity: b = Δ/ε. */
export const laplaceScale = (epsilon: number = DP_DEFAULTS.epsilon): number => {
  if (!(epsilon > 0)) throw new Error('epsilon must be positive');
  return 1 / epsilon;
};

/** Standard deviation of a Laplace mechanism: σ = √2·b. */
export const laplaceSigma = (scale: number): number => Math.SQRT2 * scale;

/** Half-width that holds with probability `1 − alpha` for one noisy count: a = −b·ln(alpha). */
export const laplaceAccuracy = (scale: number, alpha = 1 - DP_DEFAULTS.confidence): number => -scale * Math.log(alpha);

/**
 * Half-width that holds with probability `1 − alpha` for the sum of `n` independent noisy counts,
 * from the exact distribution (convolution of the pmfs), not the union bound.
 */
export function laplaceSumAccuracy(scale: number, n: number, alpha = 1 - DP_DEFAULTS.confidence): number {
  if (n <= 0) return 0;
  const decay = Math.exp(-1 / scale);
  const zero = (1 - decay) / (1 + decay);
  const add = (into: Map<number, number>, at: number, mass: number): void => void into.set(at, (into.get(at) ?? 0) + mass);
  let pmf = new Map<number, number>([[0, 1]]);
  for (let sum = 0; sum < n; sum++) {
    const next = new Map<number, number>();
    for (const [value, mass] of pmf) {
      add(next, value, mass * zero);
      for (let k = 1; k < 400; k++) {
        // P(|X| = k) = 2·zero·p^k, split evenly between the two sides.
        const side = mass * zero * Math.pow(decay, k);
        if (side < 1e-15) break;
        add(next, value + k, side);
        add(next, value - k, side);
      }
    }
    pmf = next;
  }
  const total = [...pmf.values()].reduce((a, b) => a + b, 0);
  // Central interval of the symmetric pmf: the smallest |x| ≤ w whose outside mass is at most alpha.
  for (let width = 0; width < 400 * n; width++) {
    let outside = 0;
    for (const [value, mass] of pmf) if (Math.abs(value) > width) outside += mass;
    if (outside / total <= alpha) return width;
  }
  return 400 * n;
}

/** Uniform in [0, 1) with 53 bits from the CSPRNG. */
function randomUnit(): number {
  const bytes = randomBytes(8);
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  return Number(view.getBigUint64(0) >> 11n) / 2 ** 53;
}

/**
 * Discrete Laplace DLap(b) by inverse-CDF sampling: P(X = 0) = (1−p)/(1+p), P(|X| = k) = 2·(1−p)/(1+p)·p^k
 * with p = exp(−1/b), each side equally likely.
 */
export function sampleDiscreteLaplace(scale: number): number {
  if (!(scale > 0)) throw new Error('scale must be positive');
  const decay = Math.exp(-1 / scale);
  const zero = (1 - decay) / (1 + decay);
  const u = randomUnit();
  if (u < zero) return 0;
  let cumulative = zero;
  let mass = zero;
  for (let k = 1; k < 10_000; k++) {
    mass *= decay;
    cumulative += 2 * mass;
    if (u < cumulative) return randomBytes(1)[0]! & 1 ? k : -k;
  }
  return 0;
}

export interface DpRelease {
  /** The six counts after noise and clamping at zero. */
  noisyCounts: number[];
  /** `opendp-discrete-laplace` when the sidecar produced the noise, `ts-discrete-laplace` for the fallback. */
  mechanism: 'opendp-discrete-laplace' | 'ts-discrete-laplace';
  /** Laplace scale b = Δ/ε. */
  scale: number;
  sigma: number;
  /** ε charged to the ledger for this release (parallel composition over the buckets). */
  epsilonSpent: number;
}

/** The fallback release: same distribution as OpenDP's mechanism, drawn in TypeScript. */
export function laplacianRelease(counts: number[], epsilon: number = DP_DEFAULTS.epsilon): DpRelease {
  const scale = laplaceScale(epsilon);
  return {
    noisyCounts: counts.map((count) => Math.max(0, Math.round(count) + sampleDiscreteLaplace(scale))),
    mechanism: 'ts-discrete-laplace',
    scale,
    sigma: laplaceSigma(scale),
    epsilonSpent: epsilon,
  };
}

/** A 95% interval as whole people, never below zero. */
const range = (value: number, halfWidth: number): [number, number] => [Math.max(0, Math.round(value - halfWidth)), Math.round(value + halfWidth)];

/**
 * The dashboard answer for one completed batch (docs/03 §5.3 step 3): below k, only the fact that
 * the cohort is small is told; otherwise every figure is a 95% interval, never a point.
 */
export function feasibilityEstimate(input: { demandId: string; batchCompletedAt: string; release: DpRelease; kThreshold?: number; confidence?: number }): FeasibilityEstimate {
  const k = input.kThreshold ?? DP_DEFAULTS.kThreshold;
  const alpha = 1 - (input.confidence ?? DP_DEFAULTS.confidence);
  const counts = input.release.noisyCounts.map((count) => Math.max(0, Math.round(count)));
  while (counts.length < 6) counts.push(0);
  const [tier1, tier2, tier3, partial1, partial2] = counts as [number, number, number, number, number];
  const high = tier1 + tier2 + tier3;
  const partial = partial1 + partial2;
  const privacy_guarantee = {
    protocol: input.release.mechanism === 'opendp-discrete-laplace' ? 'IETF-DAP-Prio3+OpenDP' : 'IETF-DAP-Prio3+Laplace',
    epsilon: input.release.epsilonSpent,
    k_threshold: k,
  };
  if (high < k) {
    return {
      demand_id: input.demandId,
      batch_completed_at: input.batchCompletedAt,
      privacy_guarantee,
      estimated_cohort: { status: 'below_k_threshold', display: `< ${k} (受 k-匿名隐私保护)` },
    };
  }
  const one = laplaceAccuracy(input.release.scale, alpha);
  const highWidth = laplaceSumAccuracy(input.release.scale, 3, alpha);
  const partialWidth = laplaceSumAccuracy(input.release.scale, 2, alpha);
  return {
    demand_id: input.demandId,
    batch_completed_at: input.batchCompletedAt,
    privacy_guarantee,
    estimated_cohort: {
      status: 'ok',
      high_match_total_range: range(high, highWidth),
      by_provenance_tier: {
        tier1_verified_range: range(tier1, one),
        tier2_corroborated_range: range(tier2, one),
        tier3_self_reported_range: range(tier3, one),
      },
      partial_match_actionable_range: range(partial, partialWidth),
    },
  };
}

// ---------------------------------------------------------------------------
// The ε ledger: an organisation's annual budget for its demand cluster
// ---------------------------------------------------------------------------

export interface EpsilonLedgerView {
  cluster: string;
  year: number;
  spent: number;
  cap: number;
  remaining: number;
  releases: number;
}

/**
 * "扣除该机构对应需求聚类簇的年度隐私预算": every release of a batch charges ε to the organisation's
 * cluster for the calendar year. When the budget is spent, the gateway refuses further releases for
 * that cluster until the next year, and says so instead of quietly weakening the noise.
 */
export class EpsilonLedger {
  private readonly entries = new Map<string, { spent: number; releases: number }>();

  readonly annualCap: number;
  private readonly now: () => Date;

  constructor(
    /** ε a cluster may spend per calendar year. */
    annualCap: number,
    now: () => Date = () => new Date(),
  ) {
    this.annualCap = annualCap;
    this.now = now;
    if (!(annualCap > 0)) throw new Error('the annual ε cap must be positive');
  }

  private key(cluster: string, year: number): string {
    return `${year}\u0000${cluster}`;
  }

  view(cluster: string, year = this.now().getUTCFullYear()): EpsilonLedgerView {
    const entry = this.entries.get(this.key(cluster, year));
    const spent = entry?.spent ?? 0;
    return { cluster, year, spent, cap: this.annualCap, remaining: Math.max(0, this.annualCap - spent), releases: entry?.releases ?? 0 };
  }

  /** Why a release would be refused, or undefined when it fits. */
  refusal(cluster: string, epsilon: number, year = this.now().getUTCFullYear()): string | undefined {
    const view = this.view(cluster, year);
    return view.spent + epsilon > this.annualCap + 1e-9 ? `annual privacy budget exhausted for cluster ${cluster} in ${year}: spent ${view.spent.toFixed(2)} of ${view.cap}` : undefined;
  }

  /** Charges the ledger; throws rather than overshoot. */
  spend(cluster: string, epsilon: number, year = this.now().getUTCFullYear()): EpsilonLedgerView {
    const refusal = this.refusal(cluster, epsilon, year);
    if (refusal) throw new Error(refusal);
    const key = this.key(cluster, year);
    const entry = this.entries.get(key) ?? { spent: 0, releases: 0 };
    this.entries.set(key, { spent: entry.spent + epsilon, releases: entry.releases + 1 });
    return this.view(cluster, year);
  }

  /** Restores the ledger after a restart. */
  restore(entries: Array<{ cluster: string; year: number; spent: number; releases: number }>): void {
    for (const entry of entries) this.entries.set(this.key(entry.cluster, entry.year), { spent: entry.spent, releases: entry.releases });
  }

  snapshot(): Array<{ cluster: string; year: number; spent: number; releases: number }> {
    return [...this.entries.entries()].map(([key, entry]) => {
      const [year, cluster] = key.split('\u0000');
      return { cluster: cluster!, year: Number(year), spent: entry.spent, releases: entry.releases };
    });
  }
}
