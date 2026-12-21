/**
 * Public, data-only measurement catalog. A release is a complete, signed snapshot.
 * No parser, formula, executable, endpoint, sharing rule or clinical threshold
 * can be supplied by a publisher. A new reader is a separate plugin release.
 */
import { CompactSign, compactVerify, importJWK } from 'jose';
import { z } from 'zod';
import { tryConvertUnit } from '../util/units.ts';

export const READER_VERSION = 1;
export const MAX_CATALOG_BYTES = 2 * 1024 * 1024;
export const CATALOG_TYPE = 'lifemesh.measurements+jws';
const text = z.string().min(1).max(160).refine(s => s.trim() === s && !/[\u0000-\u001F\u007F\u202A-\u202E\u2066-\u2069]/u.test(s));
const token = z.string().regex(/^[a-z][a-z0-9._-]{1,95}$/);
const unit = text.refine(s => s.length <= 48);
const positive = z.number().int().positive().max(2_147_483_647);
export const coding = z.strictObject({ system: text, code: text, version: text.optional() });
export const source = z.discriminatedUnion('type', [
  z.strictObject({
    type: z.literal('table'), delimiter: z.enum([',', ';', '\t']), decimal: z.enum(['.', ',']),
    time: text, column: text, unitColumn: text.optional(), unit: unit.optional(),
    where: z.strictObject({ column: text, equals: text }).optional(),
    methodColumn: text.optional(), specimenColumn: text.optional(), deviceColumn: text.optional(),
    qualityColumn: text.optional(),
  }),
  z.strictObject({
    type: z.literal('fhir'), coding,
    methodCoding: coding.optional(), specimenCoding: coding.optional(), deviceCoding: coding.optional(),
  }),
  z.strictObject({ type: z.literal('feature'), domain: token, featureId: text }),
]);
export const definitionSchema = z.strictObject({
  id: token, revision: positive, kind: z.enum(['lab', 'wearable', 'feature']),
  labels: z.record(z.string().regex(/^[a-z]{2,3}(?:-[A-Za-z0-9]{2,8})*$/), text)
    .refine(labels => Boolean(labels.en) && Object.keys(labels).length <= 32),
  aliases: z.array(text).max(40).optional(),
  method: text, specimen: text.optional(), device: text.optional(),
  windowSeconds: positive.max(86_400).optional(),
  value: z.discriminatedUnion('type', [
    z.strictObject({ type: z.literal('quantity'), unit, allowedUnits: z.array(unit).min(1).max(24) }),
    z.strictObject({ type: z.literal('category'), choices: z.array(text).min(2).max(64) }),
  ]),
  sources: z.array(source).min(1).max(40),
});

export const releaseSchema = z.strictObject({
  schema: z.literal(1), version: positive, minReader: positive,
  channel: token, issuedAt: z.iso.datetime(), expiresAt: z.iso.datetime(),
  review: z.strictObject({ reference: text, summary: text }),
  definitions: z.array(definitionSchema).max(2048),
  withdrawn: z.array(token).max(4096),
});

export type Definition = z.infer<typeof definitionSchema>;
export type Source = Definition['sources'][number];
export type TableSource = Extract<Source, { type: 'table' }>;
export type FhirSource = Extract<Source, { type: 'fhir' }>;
export type Coding = FhirSource['coding'];
export type Catalog = z.infer<typeof releaseSchema>;

export type CatalogErrorCode = 'invalid' | 'signature' | 'channel' | 'expired' | 'future' | 'upgrade_required' |
  'downgrade' | 'conflict' | 'too_large' | 'unconfigured' | 'network' | 'paused' | 'interrupted' | 'storage';
export class CatalogError extends Error {
  readonly code: CatalogErrorCode;
  constructor(code: CatalogErrorCode, message?: string) {
    super(message ?? code);
    this.name = 'CatalogError';
    this.code = code;
  }
}

export function normalizeHeader(s: string): string {
  return s.trim().normalize('NFC').toLowerCase();
}

function check(valid: unknown, reason: string): asserts valid {
  if (!valid) throw new CatalogError('invalid', reason);
}

/** Revisions may amend labels and mappings. A change in meaning needs a new ID. */
export function semantics(def: Definition): string {
  return JSON.stringify([def.kind, def.method, def.specimen, def.device, def.windowSeconds, def.value.type,
    def.value.type === 'quantity' ? def.value.unit : [...def.value.choices].sort()]);
}

export function parseCatalog(input: unknown): Catalog {
  if (input && typeof input === 'object' && ('schema' in input && Number(input.schema) > 1 ||
      'minReader' in input && Number(input.minReader) > READER_VERSION)) throw new CatalogError('upgrade_required');
  const parsed = releaseSchema.safeParse(input);
  if (!parsed.success) throw new CatalogError('invalid', 'Invalid catalog at ' + parsed.error.issues[0]?.path.join('.'));
  const result = parsed.data;
  const ids = new Set(result.withdrawn);
  check(ids.size === result.withdrawn.length, 'Duplicate withdrawal');
  check(Date.parse(result.expiresAt) > Date.parse(result.issuedAt), 'Invalid validity period');
  const bindings = new Set<string>();
  let rules = 0;
  for (const def of result.definitions) {
    check(!ids.has(def.id), 'Duplicate or withdrawn definition ' + def.id);
    ids.add(def.id);
    if (def.kind === 'wearable') check(def.windowSeconds && def.device, 'Wearables need a device and window');
    if (def.value.type === 'quantity') {
      const { unit, allowedUnits } = def.value;
      check(allowedUnits.includes(unit) && new Set(allowedUnits).size === allowedUnits.length, 'Check allowed units for ' + def.id);
      for (const from of allowedUnits) {
        // An exact vendor scale can be preserved, never implicitly rescaled.
        if (from !== unit) check(tryConvertUnit(1, from, unit) !== undefined, 'Unsupported unit conversion for ' + def.id);
      }
    } else {
      check(new Set(def.value.choices).size === def.value.choices.length, 'Duplicate category');
    }
    for (const src of def.sources) {
      check(++rules <= 4096, 'Too many source mappings');
      let key: string;
      if (src.type === 'table') {
        check(def.value.type === 'quantity' ? Boolean(src.unit) !== Boolean(src.unitColumn) : !src.unit && !src.unitColumn,
          'Specify exactly one unit source for a quantity and none for a category');
        if (src.unit && def.value.type === 'quantity') check(def.value.allowedUnits.includes(src.unit), 'Fixed unit is not approved');
        const columns = [src.time, src.column, src.unitColumn, src.methodColumn, src.specimenColumn, src.deviceColumn, src.qualityColumn]
          .filter((s): s is string => s !== undefined).map(normalizeHeader);
        check(columns.length === new Set(columns).size, 'A column has conflicting roles');
        check(!src.specimenColumn || def.specimen, 'Missing specimen constraint');
        check(!src.deviceColumn || def.device, 'Missing device constraint');
        check(src.where || !['value', 'result', 'measurement', '数值', '结果', '测量值'].includes(normalizeHeader(src.column)),
          'Generic column needs a discriminator');
        key = JSON.stringify(['table', src.delimiter, normalizeHeader(src.column), normalizeHeader(src.time),
          src.where && [normalizeHeader(src.where.column), src.where.equals], src.methodColumn && def.method,
          src.specimenColumn && def.specimen, src.deviceColumn && def.device]);
      } else if (src.type === 'feature') {
        check(def.kind === 'feature', 'Only feature definitions may match quantitative feature records');
        key = JSON.stringify(['feature', src.domain, src.featureId, def.method, def.specimen, def.device]);
      } else {
        check(!src.specimenCoding || def.specimen, 'Missing specimen constraint');
        check(!src.deviceCoding || def.device, 'Missing device constraint');
        key = JSON.stringify(['fhir', src.coding, src.methodCoding, src.specimenCoding, src.deviceCoding]);
      }
      check(!bindings.has(key), 'Ambiguous source in ' + def.id);
      bindings.add(key);
    }
  }
  return result;
}

export function checkValidity(release: Catalog, channel: string, now: Date): void {
  if (release.channel !== channel) throw new CatalogError('channel');
  if (Date.parse(release.issuedAt) > now.getTime()) throw new CatalogError('future');
  if (Date.parse(release.expiresAt) <= now.getTime()) throw new CatalogError('expired');
}

/** Publisher and client use the same schema. The application never receives a private key. */
export type SigningKey = Parameters<CompactSign['sign']>[0];
export async function signCatalog(input: unknown, key: SigningKey): Promise<string> {
  return signArtifact(parseCatalog(input), key, CATALOG_TYPE);
}

/** Each consumer fixes a distinct protected type before decoding the payload. */
export async function signArtifact(input: unknown, key: SigningKey, type: string): Promise<string> {
  const bytes = new TextEncoder().encode(JSON.stringify(input));
  const token = await new CompactSign(bytes).setProtectedHeader({ alg: 'EdDSA', typ: type }).sign(key);
  if (token.length > MAX_CATALOG_BYTES) throw new CatalogError('too_large');
  return token;
}

export async function verifyCatalog(token: string, publicKey: string): Promise<Catalog> {
  return parseCatalog(await verifyArtifact(token, publicKey, CATALOG_TYPE));
}

export async function verifyArtifact(token: string, publicKey: string, type: string): Promise<unknown> {
  if (token.length > MAX_CATALOG_BYTES) throw new CatalogError('too_large');
  let payload: Uint8Array;
  try {
    if (!/^[A-Za-z0-9_-]{43}$/.test(publicKey)) throw new Error();
    const key = await importJWK({ kty: 'OKP', crv: 'Ed25519', x: publicKey }, 'EdDSA');
    const verified = await compactVerify(token, key, { algorithms: ['EdDSA'] });
    if (verified.protectedHeader.typ !== type || Object.keys(verified.protectedHeader).some(k => k !== 'alg' && k !== 'typ')) throw new Error();
    payload = verified.payload;
  } catch {
    throw new CatalogError('signature');
  }
  let json: unknown;
  try { json = JSON.parse(new TextDecoder('utf8', { fatal: true }).decode(payload)); }
  catch { throw new CatalogError('invalid'); }
  return json;
}

/** Full releases carry tombstones forward so clients can safely skip releases. */
export interface DefinitionHistory {
  id: string; definition: string; retired: number; revision: number;
}
export function checkHistory(catalog: Catalog, history: DefinitionHistory[]): void {
  const current = new Map(catalog.definitions.map(d => [d.id, d]));
  const withdrawn = new Set(catalog.withdrawn);
  for (const prev of history) {
    const def = current.get(prev.id);
    if (!def) {
      if (!withdrawn.has(prev.id)) throw new CatalogError('conflict', 'Withdrawal must be explicit');
      continue;
    }
    if (prev.retired || def.revision < prev.revision) throw new CatalogError('downgrade');
    if (def.revision === prev.revision && JSON.stringify(def) !== prev.definition) throw new CatalogError('conflict');
    if (semantics(def) !== semantics(JSON.parse(prev.definition))) throw new CatalogError('conflict', 'New measurement identity required');
  }
}

/** Offline publication guard. Each channel has its own increasing version sequence. */
export function checkSuccessor(previous: Catalog, next: Catalog): void {
  if (previous.channel !== next.channel) throw new CatalogError('channel');
  if (previous.version >= next.version || Date.parse(previous.issuedAt) > Date.parse(next.issuedAt)) throw new CatalogError('downgrade');
  checkHistory(next, [
    ...previous.definitions.map(def => ({ id: def.id, definition: JSON.stringify(def), revision: def.revision, retired: 0 })),
    ...previous.withdrawn.map(id => ({ id, definition: '{}', revision: 0, retired: 1 })),
  ]);
}
