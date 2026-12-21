/**
 * Compatibility vocabulary. A publisher may describe public names, instruments
 * and file layouts independently. No probe is installed as a measurement rule.
 * A feedback envelope is one combination, never a row, file or user id.
 */
import { createHash } from 'node:crypto';
import { z } from 'zod';
import { mappingSchema, publicColumn } from './adaptation.ts';
import {
  CatalogError, coding, source, signArtifact, verifyArtifact, type Definition, type SigningKey, type Source,
} from './index.ts';

export const VOCAB_TYPE = 'lifemesh.discovery-vocabulary+jws';
export const REPORT_TYPE = 'lifemesh.measurement-feedback.v2';
export const LOINC_SYSTEM = 'http://loinc.org';
const id = z.string().regex(/^[a-z][a-z0-9._-]{1,59}$/);
const label = z.string().min(1).max(120).refine(x => x === x.trim() && !/[\p{Cc}\p{Cf}]/u.test(x));
const version = z.number().int().positive().max(2147483647);
const symbol = z.string().min(1).max(32).regex(/^[A-Za-z0-9%()[\]{}.^+*/_'-]+$/);
// A checksum only filters accidental input. Existence still needs independent NLM confirmation.
export function loincShape(code: string): boolean {
  if (!/^[1-9]\d{0,6}-\d$/.test(code)) return false;
  const digits = [...code.replace('-', '')].reverse();
  return digits.reduce((sum, s, i) => {
    const n = Number(s) * (i % 2 ? 2 : 1);
    return sum + (n > 9 ? n - 9 : n);
  }, 0) % 10 === 0;
}
const loinc = z.string().refine(loincShape);
const marker = z.strictObject({
  id, labels: z.strictObject({ en: label, 'zh-Hans': label.optional() }),
  // Recombination is permitted only for the explicitly published families and units.
  reuse: z.array(z.strictObject({family:id, units:z.array(symbol).min(1).max(24)})).max(32).optional(),
  // Public metric synonyms are an allow-list, independent of file layout and language.
  valueColumns: z.array(publicColumn).max(32).optional(),
  query: label, loinc: loinc.optional(), units: z.array(symbol).min(1).max(24),
  // Come from public specifications, not from observations or AI suggestions.
  sources: z.array(source).min(1).max(24),
});
const context = z.strictObject({
  id, family:id.optional(), kind: z.enum(['lab', 'wearable', 'feature']), method: label,
  specimen: label.optional(), device: label.optional(), windowSeconds: version.max(86400).optional(),
  methodCoding: coding.optional(), specimenCoding: coding.optional(), deviceCoding: coding.optional(),
});
export const installationKey = z.string().regex(/^[A-Za-z0-9_-]{43}$/)
  .refine(x => Buffer.from(x,'base64url').toString('base64url') === x);
const vocabulary = z.strictObject({
  schema: z.literal(1), channel: id, version, issuedAt: z.iso.datetime(), expiresAt: z.iso.datetime(),
  units: z.array(symbol).min(1).max(96), markers: z.array(marker).max(1024), contexts: z.array(context).max(96),
  allowUnlistedLoinc: z.boolean(),
  publicColumns: z.array(publicColumn).max(1024).optional(),
  peers: z.strictObject({
    minimum: z.number().int().min(3).max(500),
    // Key admission is independent of vote signatures. Open enrollment is for the pilot channel only.
    installations: z.array(installationKey).max(10000).optional(),
  }).optional(),
});
export { vocabulary as vocabularySchema };
export type Vocabulary = z.infer<typeof vocabulary>;
export type Marker = z.infer<typeof marker>;
export type Context = z.infer<typeof context>;
export const layoutSchema = z.strictObject({
  delimiter: z.enum([',', ';', '\t']), decimal: z.enum(['.', ',']), mapping: mappingSchema,
});
export const signalSchema = z.strictObject({
  layout: layoutSchema.optional(),
  marker: id, context: id, unit: symbol, source: z.enum(['table', 'fhir', 'feature']),
});
export type Signal = z.infer<typeof signalSchema>;
export const digestSchema = z.string().regex(/^[0-9a-f]{64}$/);
export const reportSchema = z.strictObject({
  format: z.literal(REPORT_TYPE), vocabulary: digestSchema, nonce: z.uuidv4(), signal: signalSchema,
});
export type Report = z.infer<typeof reportSchema>;
export interface ReportChoice { title: string; detail: string; report: Report }
export interface ReportPreview { destination: string; choices: ReportChoice[]; limited: boolean; unmatched: boolean; sent: boolean }
export const fingerprint = (content: string) => createHash('sha256').update(content).digest('hex');
export const signalKey = (s: Signal) => JSON.stringify([s.marker, s.context, s.unit, s.source, s.layout ? layoutSchema.parse(s.layout) : null]);

export function parseVocabulary(input: unknown): Vocabulary {
  const result = vocabulary.safeParse(input);
  const fail = () => { throw new CatalogError('invalid', 'Invalid public vocabulary'); };
  if (!result.success) return fail();
  const v = result.data;
  const unique = (ids: string[]) => new Set(ids).size === ids.length;
  if (Date.parse(v.expiresAt) <= Date.parse(v.issuedAt) ||
      !unique(v.units) || !unique(v.markers.map(x => x.id)) || !unique(v.contexts.map(x => x.id)) ||
      v.markers.reduce((n, m) => n + m.sources.length, 0) * v.contexts.length > 8192) fail();
  if (v.peers && (!v.publicColumns?.length || (v.channel !== 'pilot' && (!v.peers.installations || v.peers.minimum < 10)) ||
    (v.peers.installations && (!unique(v.peers.installations) || v.peers.installations.length < v.peers.minimum)))) fail();
  const columns = (v.publicColumns ?? []).map(s => s.normalize('NFC').toLowerCase());
  if (!unique(columns)) fail();
  for (const ctx of v.contexts) {
    if (ctx.id === 'as-coded' || (ctx.kind === 'wearable' && (!ctx.device || !ctx.windowSeconds)) ||
        (ctx.specimenCoding && !ctx.specimen) || (ctx.deviceCoding && !ctx.device)) fail();
  }
  for (const m of v.markers) {
    if (m.id.startsWith('loinc.') || !unique(m.units) || m.units.some(u => !v.units.includes(u))) fail();
    if (m.reuse && (!unique(m.reuse.map(f=>f.family)) || m.reuse.some(f=>!unique(f.units) || f.units.some(u=>!m.units.includes(u))))) fail();
    if (m.valueColumns?.some(col => !v.publicColumns?.includes(col))) fail();
    for (const s of m.sources) {
      if (s.type === 'table' && (!s.unitColumn || s.unit || !s.methodColumn)) fail();
      if (s.type === 'fhir' && (s.methodCoding || s.specimenCoding || s.deviceCoding ||
          (s.coding.system === LOINC_SYSTEM && m.loinc !== s.coding.code))) fail();
    }
  }
  return v;
}

export function checkVocabulary(v: Vocabulary, channel: string, now: Date): void {
  if (v.channel !== channel) throw new CatalogError('channel');
  if (Date.parse(v.issuedAt) > now.getTime()) throw new CatalogError('future');
  if (Date.parse(v.expiresAt) <= now.getTime()) throw new CatalogError('expired');
}
export function signVocabulary(input: unknown, key: SigningKey): Promise<string> {
  return signArtifact(parseVocabulary(input), key, VOCAB_TYPE);
}
export async function verifyVocabulary(jws: string, publicKey: string, channel: string, now: Date): Promise<Vocabulary> {
  const v = parseVocabulary(await verifyArtifact(jws, publicKey, VOCAB_TYPE));
  checkVocabulary(v, channel, now);
  return v;
}

export function bindings(m: Marker, ctx: Context): Source[] {
  const result: Source[] = [];
  for (const src of m.sources) {
    if (src.type === 'table') {
      if (Boolean(src.specimenColumn) !== Boolean(ctx.specimen) || Boolean(src.deviceColumn) !== Boolean(ctx.device)) continue;
      result.push(src);
    } else if (src.type === 'feature') {
      if (ctx.kind === 'feature') result.push(src);
    } else if (ctx.methodCoding && Boolean(ctx.specimen) === Boolean(ctx.specimenCoding) && Boolean(ctx.device) === Boolean(ctx.deviceCoding)) {
      result.push({ ...src, methodCoding: ctx.methodCoding, ...(ctx.specimenCoding && { specimenCoding: ctx.specimenCoding }),
        ...(ctx.deviceCoding && { deviceCoding: ctx.deviceCoding }) });
    }
  }
  return result;
}

/** For public FHIR codes not yet named in the vocabulary. No text, version or local identifier is copied. */
export function unlisted(v: Vocabulary, code: string): Marker | undefined {
  if (!v.allowUnlistedLoinc || !loincShape(code) || v.markers.some(m => m.loinc === code)) return;
  return { id: 'loinc.' + code, query: code, loinc: code, units: v.units, labels: { en: 'LOINC ' + code },
    sources: [{ type: 'fhir', coding: { system: LOINC_SYSTEM, code } }] };
}
export const asCoded: Context = { id: 'as-coded', kind: 'lab', method: 'as-coded' };
export function describe(v: Vocabulary, s: Signal): { marker: Marker; context: Context; sources: Source[] } {
  const auto = s.marker.startsWith('loinc.');
  const m = auto ? unlisted(v, s.marker.slice(6)) : v.markers.find(m => m.id === s.marker);
  const ctx = auto && s.context === asCoded.id ? asCoded : v.contexts.find(c => c.id === s.context);
  if (!m || !ctx || (auto && ctx !== asCoded) || !m.units.includes(s.unit)) throw new CatalogError('invalid');
  if (s.layout) {
    const { delimiter, decimal, mapping } = layoutSchema.parse(s.layout);
    const fields = Object.values(mapping);
    if (!v.peers || auto || s.source !== 'table' || new Set(fields).size !== fields.length ||
        fields.some(name => !v.publicColumns?.includes(name)) || !m.valueColumns?.includes(mapping.column) ||
        Boolean(mapping.specimenColumn) !== Boolean(ctx.specimen) || Boolean(mapping.deviceColumn) !== Boolean(ctx.device)) {
      throw new CatalogError('invalid');
    }
    return { marker: m, context: ctx, sources: [{ type: 'table', delimiter, decimal, ...mapping }] };
  }
  const sources = (auto ? m.sources : bindings(m, ctx)).filter(b => b.type === s.source);
  if (!sources.length) throw new CatalogError('invalid');
  return { marker: m, context: ctx, sources };
}

export function canReuse(m: Marker, ctx: Context, unit: string):boolean {
  return !!ctx.family && !!m.reuse?.some(f => f.family===ctx.family && f.units.includes(unit));
}

/** Membership in the statistics vocabulary alone never authorizes publishing a rule. */
export function describePeer(v: Vocabulary, signal: Signal) {
  const allowed = describe(v,signal);
  if (!v.peers || !canReuse(allowed.marker,allowed.context,signal.unit)) throw new CatalogError('invalid');
  return allowed;
}

export function identityFields(ctx: Context) {
  const { kind, method, specimen, device, windowSeconds } = ctx;
  return { kind, method, ...(specimen && { specimen }), ...(device && { device }), ...(windowSeconds && { windowSeconds }) };
}

export function definitionFor(v: Vocabulary, s: Signal, key: string, name?: string): Definition {
  const { marker, context, sources } = describe(v, s);
  return { id: key, revision: 1, ...identityFields(context), labels: name ? { en: name } : marker.labels,
    value: { type: 'quantity', unit: s.unit, allowedUnits: [s.unit] }, sources };
}
