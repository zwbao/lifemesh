/**
 * The OpenDP privacy gateway (docs/03 §5.3 step 3, docs/05 OSS table: `opendp/opendp`, MIT).
 *
 * The raw six counts are never shown to anyone. Before a batch leaves the Leader they go through the
 * discrete Laplace mechanism that OpenDP builds — ε = 0.5 at sensitivity 1, the six buckets composing
 * in parallel because each device lands in exactly one — and are turned into a `FeasibilityEstimate`
 * with k-anonymity and 95% intervals. Every release charges the organisation's annual ε ledger; when
 * that is spent the gateway refuses rather than adding less noise.
 *
 * OpenDP is a Python library, so the noise is drawn by a short-lived Python process from the same
 * interpreter the LifeMesh sidecar uses. Without it the gateway falls back to the pure-TypeScript
 * mechanism of the same distribution and says so in the release.
 */
import { spawn } from 'node:child_process';
import { DP_DEFAULTS, EpsilonLedger, feasibilityEstimate, laplaceScale, laplaceSigma, sampleDiscreteLaplace, type DpRelease, type EpsilonLedgerView } from '@lifemesh/dsh-health-core/crypto/anonymous-count';
import type { FeasibilityEstimate } from '@lifemesh/dsh-health-core/contracts';
import type { LedgerEntryRecord } from './store.ts';

export interface NoiseSource {
  readonly mechanism: DpRelease['mechanism'];
  noise(counts: number[], epsilon: number): Promise<number[]>;
}

/** The fallback: OpenDP's discrete Laplace distribution, sampled in TypeScript. */
export class TypeScriptLaplaceNoise implements NoiseSource {
  readonly mechanism = 'ts-discrete-laplace' as const;

  async noise(counts: number[], epsilon: number): Promise<number[]> {
    const scale = laplaceScale(epsilon);
    return counts.map((count) => Math.max(0, Math.round(count) + sampleDiscreteLaplace(scale)));
  }
}

/** One OpenDP measurement per bucket: `make_laplace(atom_domain(i64), absolute_distance, scale)`. */
const OPEN_DP_SCRIPT = `
import json, sys
import opendp.prelude as dp
dp.enable_features("contrib")
request = json.load(sys.stdin)
scale = float(request["scale"])
measurement = dp.m.make_laplace(dp.atom_domain(T=dp.i64), dp.absolute_distance(T=dp.i64), scale=scale)
print(json.dumps({
    "noisy": [measurement(max(0, int(count))) for count in request["counts"]],
    "epsilon": measurement.map(1),
}))
`;

/** Draws the noise with OpenDP itself, through the sidecar's Python. */
export class OpenDpNoise implements NoiseSource {
  readonly mechanism = 'opendp-discrete-laplace' as const;
  private lastFailure: string | undefined;

  readonly python: string;
  private readonly timeoutMs: number;

  /**
   * @param python an interpreter with `opendp` installed (the LifeMesh sidecar venv).
   */
  constructor(python: string, timeoutMs = 20_000) {
    this.python = python;
    this.timeoutMs = timeoutMs;
  }

  /** Whether a probe measurement could be built; tests skip the OpenDP path when it could not. */
  async available(): Promise<boolean> {
    try {
      await this.run([0], 1);
      return true;
    } catch {
      return false;
    }
  }

  async noise(counts: number[], epsilon: number): Promise<number[]> {
    const scale = laplaceScale(epsilon);
    const answer = await this.run(counts, scale);
    return answer.noisy.map((count) => Math.max(0, count));
  }

  private async run(counts: number[], scale: number): Promise<{ noisy: number[]; epsilon: number }> {
    return new Promise((resolve, reject) => {
      const child = spawn(this.python, ['-I', '-c', OPEN_DP_SCRIPT], { stdio: ['pipe', 'pipe', 'pipe'], env: { PATH: process.env['PATH'] ?? '' } });
      const out: Buffer[] = [];
      const err: Buffer[] = [];
      const timer = setTimeout(() => {
        child.kill('SIGKILL');
        reject(new Error('OpenDP did not answer in time'));
      }, this.timeoutMs);
      child.stdout.on('data', (chunk: Buffer) => out.push(chunk));
      child.stderr.on('data', (chunk: Buffer) => err.push(chunk));
      child.on('error', (error) => {
        clearTimeout(timer);
        reject(error);
      });
      child.on('close', (code) => {
        clearTimeout(timer);
        if (code !== 0) {
          this.lastFailure = Buffer.concat(err).toString('utf8').trim().split('\n').at(-1) ?? `exit ${code}`;
          reject(new Error(`OpenDP failed: ${this.lastFailure}`));
          return;
        }
        try {
          resolve(JSON.parse(Buffer.concat(out).toString('utf8')) as { noisy: number[]; epsilon: number });
        } catch (error) {
          reject(error);
        }
      });
      child.stdin.end(JSON.stringify({ counts, scale }));
    });
  }
}

/** Uses OpenDP when it answers, otherwise the TypeScript mechanism — and records which one did. */
export class PrivacyGateway {
  private readonly ledger: EpsilonLedger;
  private readonly kThreshold: number;
  private readonly now: () => Date;
  private readonly logger: { warn(message: string, fields?: Record<string, unknown>): void } | undefined;

  private readonly store: { state(): Promise<{ ledger: LedgerEntryRecord[] }>; save(state: { ledger: LedgerEntryRecord[] }): Promise<void> };
  private readonly noise: NoiseSource;

  constructor(
    store: { state(): Promise<{ ledger: LedgerEntryRecord[] }>; save(state: { ledger: LedgerEntryRecord[] }): Promise<void> },
    noise: NoiseSource,
    options: { annualEpsilon?: number; kThreshold?: number; now?: () => Date; logger?: { warn(message: string, fields?: Record<string, unknown>): void } } = {},
  ) {
    this.store = store;
    this.noise = noise;
    this.ledger = new EpsilonLedger(options.annualEpsilon ?? DEFAULT_ANNUAL_EPSILON, options.now);
    this.kThreshold = options.kThreshold ?? DP_DEFAULTS.kThreshold;
    this.now = options.now ?? (() => new Date());
    this.logger = options.logger;
  }

  /** ε one organisation may spend on its demand cluster per calendar year. */
  get annualEpsilon(): number {
    return this.ledger.annualCap;
  }

  ledgerView(cluster: string): EpsilonLedgerView {
    return this.ledger.view(cluster);
  }

  /** Restores the ledger after a restart. */
  async load(): Promise<void> {
    const state = await this.store.state();
    this.ledger.restore(state.ledger);
  }

  /**
   * Noisy counts, k-anonymity and intervals for one finished batch. The ledger is charged only when
   * the release goes through; a refused release changes nothing.
   */
  async release(input: { demandId: string; cluster: string; batchTime: number; counts: number[] }): Promise<{ release: DpRelease; estimate: FeasibilityEstimate; ledger: EpsilonLedgerView }> {
    const epsilon = DP_DEFAULTS.epsilon;
    const year = this.now().getUTCFullYear();
    const refusal = this.ledger.refusal(input.cluster, epsilon, year);
    if (refusal) throw new Error(refusal);
    const noisyCounts = await this.noise.noise(input.counts, epsilon);
    const release: DpRelease = { noisyCounts, mechanism: this.noise.mechanism, scale: laplaceScale(epsilon), sigma: laplaceSigma(laplaceScale(epsilon)), epsilonSpent: epsilon };
    const batchCompletedAt = new Date(input.batchTime * 1000).toISOString();
    const estimate = feasibilityEstimate({ demandId: input.demandId, batchCompletedAt, release, kThreshold: this.kThreshold });
    const ledger = this.ledger.spend(input.cluster, epsilon, year);
    const state = await this.store.state();
    state.ledger = this.ledger.snapshot();
    await this.store.save(state);
    this.logger?.warn('released a batch', { demandId: input.demandId, batchTime: input.batchTime, mechanism: release.mechanism, epsilonSpent: epsilon, remaining: ledger.remaining });
    return { release, estimate, ledger };
  }
}

/** ε per organisation cluster per year: a 15-minute release cadence for one demand all year (96 × 365 × 0.5 = 17 520), rounded up. */
export const DEFAULT_ANNUAL_EPSILON = 18_000;
