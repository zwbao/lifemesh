/**
 * A validation receipt binds one public data mapping to a reader, vocabulary and prior release.
 * A recipient must re-run its own checks. No reporter-authored checks, scripts, URLs or labels.
 */
import { z } from 'zod';
import { checkValidity, READER_VERSION, signArtifact, verifyArtifact, type Catalog, type SigningKey } from './index.ts';
import { checkVocabulary, describePeer, installationKey, digestSchema, fingerprint, signalSchema, signalKey, type Signal, type Vocabulary } from './discovery.ts';
import { Hold } from './compile.ts';

const TYPE = 'lifemesh.peer-check+jws';
export { TYPE as PEER_CHECK_TYPE };
export const PASS_WINDOW = 30 * 86400000;
export interface PeerBase { catalog: Catalog; digest: string }
export interface PublicTerms { body: Vocabulary; digest: string }
export const receiptSchema = z.strictObject({
  schema: z.literal(1), reader: z.literal(READER_VERSION), base: digestSchema, vocabulary: digestSchema,
  signal: signalSchema, verdict: z.enum(['pass','fail']), day: z.number().int().nonnegative(),
});
export const envelopeSchema = z.strictObject({
  installation: installationKey, proof: z.string().max(4096).regex(/^[A-Za-z0-9_.-]+$/),
});
export const poolSchema = z.strictObject({
  schema: z.literal(1), base: digestSchema, vocabulary: digestSchema,
  candidates: z.array(signalSchema).max(512),
  blocked: z.array(digestSchema).max(2048),
});
export type Pool = z.infer<typeof poolSchema>;
export type Receipt = z.infer<typeof receiptSchema>;
export type Envelope = z.infer<typeof envelopeSchema>;

// Competing assignments for the same public metric and method share a conflict domain.
export function problemKey(s: Signal, delimiter: string, fields: string[]) {
  return fingerprint(JSON.stringify([s.marker, s.context, s.unit, s.source, delimiter, [...fields].sort()]));
}
export function demandKey(s: Signal) {
  if (!s.layout) return fingerprint(JSON.stringify(['public',s.marker,s.context,s.source,s.unit]));
  return problemKey(s, s.layout.delimiter, Object.values(s.layout.mapping));
}
export const recipeKey = (s: Signal) => fingerprint(signalKey(s));
export const utcDay = (now: Date) => Math.floor(now.getTime() / 86400000);

export function checkPeerInputs(v: PublicTerms, base: PeerBase, now: Date) {
  checkVocabulary(v.body, base.catalog.channel, now);
  checkValidity(base.catalog, v.body.channel, now);
  if (!v.body.peers) throw new Hold('peers_disabled');
  return v.body.peers;
}

export async function attest(input: Receipt, key: SigningKey) {
  return signArtifact(receiptSchema.parse(input), key, TYPE);
}

export async function checkReceipt(raw: unknown, v: PublicTerms, base: PeerBase, now: Date) {
  const envelope = envelopeSchema.parse(raw);
  const policy = checkPeerInputs(v, base, now);
  if (policy.installations && !policy.installations.includes(envelope.installation)) throw new Hold('unregistered_installation');
  const receipt = receiptSchema.parse(await verifyArtifact(envelope.proof, envelope.installation, TYPE));
  if (receipt.base !== base.digest || receipt.vocabulary !== v.digest || receipt.day > utcDay(now) ||
      receipt.day <= utcDay(now) - PASS_WINDOW / 86400000) throw new Hold('stale_receipt');
  describePeer(v.body, receipt.signal);
  const demand = demandKey(receipt.signal);
  const recipe = recipeKey(receipt.signal);
  return { envelope, receipt, demand, recipe };
}
