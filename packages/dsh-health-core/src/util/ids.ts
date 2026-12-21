/** Identifier helpers — UUIDv7 (time-ordered, used by every `vault.db` primary key) and the prefixed ids the wire protocol uses. */
import { randomBytes, toHex } from '../crypto/bytes.ts';

/** RFC 9562 UUIDv7: 48-bit millisecond timestamp, ver 7, 12 random bits, variant 10, 62 random bits. */
export function uuidv7(nowMs: number = Date.now()): string {
  const bytes = new Uint8Array(randomBytes(16));
  // timestamp_ms (48 bits), big endian
  bytes[0] = Math.floor(nowMs / 2 ** 40) & 0xff;
  bytes[1] = Math.floor(nowMs / 2 ** 32) & 0xff;
  bytes[2] = Math.floor(nowMs / 2 ** 24) & 0xff;
  bytes[3] = Math.floor(nowMs / 2 ** 16) & 0xff;
  bytes[4] = Math.floor(nowMs / 2 ** 8) & 0xff;
  bytes[5] = nowMs & 0xff;
  bytes[6] = (bytes[6]! & 0x0f) | 0x70; // version 7
  bytes[8] = (bytes[8]! & 0x3f) | 0x80; // RFC 9562 variant
  const hex = toHex(bytes);
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

/** `<prefix>_<uuid with underscores>`, e.g. `gnt_019b3f20_8c11_7a90_b12e_91204c81a002` (docs/04 §3). */
export function prefixedUuid(prefix: string): string {
  return `${prefix}_${uuidv7().replaceAll('-', '_')}`;
}

/** Resource ids follow the spec's `res_<uuidv7-with-underscores>` shape. */
export const newResourceUid = (): string => prefixedUuid('res');
export const newGrantId = (): string => prefixedUuid('gnt');
export const newDropId = (): string => prefixedUuid('drp');
export const newJobId = (): string => prefixedUuid('job');
export const newRunId = (): string => prefixedUuid('run');
export const newMatchUid = (): string => prefixedUuid('mch');
export const newVoucherId = (): string => prefixedUuid('vch');
export const newBlobId = (): string => prefixedUuid('blb');
export const newDatasetId = (): string => prefixedUuid('dts');
export const newAttestationId = (): string => prefixedUuid('att');
export const newEventId = (): string => prefixedUuid('evt');
export const newProfileId = (): string => prefixedUuid('prf');

/** Base36 slug of the given length (uniform, by rejection sampling). */
export function randomSlug(length = 10): string {
  const alphabet = 'abcdefghijklmnopqrstuvwxyz0123456789';
  let out = '';
  while (out.length < length) {
    for (const byte of randomBytes(length)) {
      if (byte! < 252) out += alphabet[byte! % 36]!;
      if (out.length >= length) break;
    }
  }
  return out;
}

/** `dmd_<year>_<slug>` matching `^dmd_[0-9]{4}_[a-z0-9_]{6,48}$` (docs/03 §1). */
export function demandId(slug: string, year = new Date().getUTCFullYear()): string {
  const clean = slug.toLowerCase().replace(/[^a-z0-9_]+/g, '_').replace(/^_+|_+$/g, '').slice(0, 48);
  const tail = clean.length >= 6 ? clean : `${clean}_${randomSlug(6 - clean.length)}`;
  return `dmd_${year}_${tail}`;
}

export function isUuid(value: unknown): value is string {
  return typeof value === 'string' && UUID_RE.test(value);
}

export function isPrefixedUuid(value: unknown, prefix: string): value is string {
  return typeof value === 'string' && value.startsWith(`${prefix}_`) && isUuid(value.slice(prefix.length + 1).replaceAll('_', '-'));
}
