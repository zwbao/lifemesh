/**
 * The six-bucket one-hot histogram of a match result (docs/03 §5.2), as an IETF VDAF `Prio3Histogram`
 * (draft-08) through `@divviup/prio3`.
 *
 * The client shards the measurement into two input shares; the Leader and the Helper each hold one,
 * which on its own is uniformly random. Only when both add their shares does the count vector
 * appear, and only for reports whose zero-knowledge proof checked out — so a client that sends 99999,
 * or two units, contributes nothing.
 *
 * This file fixes the bucket meaning for the client, the aggregator and the dashboard, and holds
 * the wire decoders the aggregators need (the library only ships encoders).
 */
import { Prio3Histogram } from '@divviup/prio3';
import type { MatchBucket, MatchStatus, ProvenanceTier } from '../contracts/types.ts';
import { concat } from './bytes.ts';

export const HISTOGRAM_BUCKETS = 6;

/** `Prio3Histogram(length = 6, chunk_length = 1)`, two aggregators — the instance every party shares. */
export function histogramVdaf(): Prio3Histogram {
  return new Prio3Histogram({ shares: 2, length: HISTOGRAM_BUCKETS, chunkLength: 1 });
}

/**
 * The bucket a finished evaluation falls into:
 *   0 Tier 1 + HIGH   1 Tier 2 + HIGH   2 Tier 3 + HIGH
 *   3 Tier 1 + PARTIAL   4 Tier 2 + PARTIAL
 *   5 NO_MATCH, or Tier 3 + PARTIAL — the padding bucket. A device that did not match reports too,
 *     so the existence of a report says nothing about the device.
 */
export function histogramBucket(result: { status: MatchStatus; bestTier?: ProvenanceTier | null }): MatchBucket {
  if (result.status === 'HIGH_MATCH') return result.bestTier === 'Tier1' ? 0 : result.bestTier === 'Tier2' ? 1 : 2;
  if (result.status === 'PARTIAL_MATCH_ACTIONABLE') return result.bestTier === 'Tier1' ? 3 : result.bestTier === 'Tier2' ? 4 : 5;
  return 5;
}

export type HistogramVdaf = Prio3Histogram;
export type HistogramPublicShare = Parameters<HistogramVdaf['prepareInit']>[4];
export type HistogramInputShare = Parameters<HistogramVdaf['prepareInit']>[5];
export type HistogramPreparationState = Awaited<ReturnType<HistogramVdaf['prepareInit']>>['preparationState'];
export type HistogramPreparationShare = Awaited<ReturnType<HistogramVdaf['prepareInit']>>['preparationShare'];
export type HistogramPreparationMessage = Parameters<HistogramVdaf['prepareNext']>[1];
export type HistogramAggregatorShare = ReturnType<HistogramVdaf['aggregate']>;
export type HistogramOutputShare = { outputShare: bigint[] } extends Awaited<ReturnType<HistogramVdaf['prepareNext']>> ? bigint[] : never;

/** VDAF usage numbers the shards are derived under (`@divviup/prio3` `Usage`). */
const USAGE_MEASUREMENT_SHARE = 1;
const USAGE_PROOF_SHARE = 2;

/** `PublicShare = joint_rand_part[aggregator] × shares`, one XOF seed each. */
export function decodePublicShare(vdaf: HistogramVdaf, bytes: Uint8Array): HistogramPublicShare {
  const seedSize = vdaf.xof.seedSize;
  if (bytes.length !== seedSize * vdaf.shares) throw new Error(`the public share must be ${seedSize * vdaf.shares} bytes, got ${bytes.length}`);
  return { jointRandParts: Array.from({ length: vdaf.shares }, (_, index) => Buffer.from(bytes.subarray(index * seedSize, (index + 1) * seedSize))) };
}

/**
 * An input share as its aggregator reads it. The Leader's measurement and proof shares travel in
 * the clear inside its HPKE ciphertext; the Helper's are seeds that the Helper expands itself, so
 * the Leader can never reconstruct the Helper's share even after decrypting its own. The seeds are
 * bound to the helper's ordinal among the helpers (the Leader is none), which is the aggregator id.
 */
export async function decodeInputShare(vdaf: HistogramVdaf, aggregatorId: number, bytes: Uint8Array): Promise<HistogramInputShare> {
  const { flp, proofs } = vdaf;
  const field = flp.field;
  const seedSize = vdaf.xof.seedSize;
  if (aggregatorId === 0) {
    const measurementBytes = field.encodedSize * flp.measurementLen;
    const proofBytes = field.encodedSize * flp.proofLen * proofs;
    const total = measurementBytes + proofBytes + seedSize;
    if (bytes.length !== total) throw new Error(`the leader input share must be ${total} bytes, got ${bytes.length}`);
    const wireMeasurementShare = Buffer.from(bytes.subarray(0, measurementBytes));
    const wireProofShare = Buffer.from(bytes.subarray(measurementBytes, measurementBytes + proofBytes));
    return {
      measurementShare: field.decode(wireMeasurementShare),
      proofsShare: field.decode(wireProofShare),
      wireMeasurementShare,
      wireProofShare,
      blind: Buffer.from(bytes.subarray(measurementBytes + proofBytes)),
    };
  }
  if (bytes.length !== 3 * seedSize) throw new Error(`the helper input share must be ${3 * seedSize} bytes, got ${bytes.length}`);
  const wireMeasurementShare = Buffer.from(bytes.subarray(0, seedSize));
  const wireProofShare = Buffer.from(bytes.subarray(seedSize, 2 * seedSize));
  const ordinal = Buffer.of(aggregatorId);
  return {
    measurementShare: await vdaf.xof.expandIntoVec(field, wireMeasurementShare, vdaf.domainSeparationTag(USAGE_MEASUREMENT_SHARE), ordinal, flp.measurementLen),
    proofsShare: await vdaf.xof.expandIntoVec(field, wireProofShare, vdaf.domainSeparationTag(USAGE_PROOF_SHARE), Buffer.from([proofs, aggregatorId]), flp.proofLen * proofs),
    wireMeasurementShare,
    wireProofShare,
    blind: Buffer.from(bytes.subarray(2 * seedSize)),
  };
}

/** The Leader's input share with its measurement vector swapped for another — what a lying client produces. */
export function encodeLeaderInputShare(vdaf: HistogramVdaf, leaderShare: Uint8Array, measurementShare: bigint[]): Uint8Array {
  const { flp, proofs } = vdaf;
  const field = flp.field;
  const measurementBytes = field.encodedSize * flp.measurementLen;
  const total = measurementBytes + field.encodedSize * flp.proofLen * proofs + vdaf.xof.seedSize;
  if (leaderShare.length !== total) throw new Error(`the leader input share must be ${total} bytes, got ${leaderShare.length}`);
  return concat(field.encode(measurementShare), leaderShare.subarray(measurementBytes));
}

/** `PreparationShare = field(verifier_share) || joint_randomness_part`. */
export function decodePreparationShare(vdaf: HistogramVdaf, bytes: Uint8Array): HistogramPreparationShare {
  const field = vdaf.flp.field;
  const verifierBytes = field.encodedSize * vdaf.flp.verifierLen * vdaf.proofs;
  const seedSize = vdaf.xof.seedSize;
  if (bytes.length !== verifierBytes + seedSize) throw new Error(`the preparation share must be ${verifierBytes + seedSize} bytes, got ${bytes.length}`);
  return { verifiersShare: field.decode(bytes.subarray(0, verifierBytes)), jointRandomnessPart: Buffer.from(bytes.subarray(verifierBytes)) };
}

/** `PreparationMessage = joint_randomness_seed`. */
export function decodePreparationMessage(vdaf: HistogramVdaf, bytes: Uint8Array): HistogramPreparationMessage {
  if (bytes.length !== vdaf.xof.seedSize) throw new Error(`the preparation message must be ${vdaf.xof.seedSize} bytes, got ${bytes.length}`);
  return { jointRand: Buffer.from(bytes) };
}

/** `AggregatorShare = field(aggregate_share)`, one field element per bucket. */
export function decodeAggregatorShare(vdaf: HistogramVdaf, bytes: Uint8Array): HistogramAggregatorShare {
  const field = vdaf.flp.field;
  const expected = field.encodedSize * vdaf.flp.outputLen;
  if (bytes.length !== expected) throw new Error(`the aggregate share must be ${expected} bytes, got ${bytes.length}`);
  return field.decode(bytes);
}
