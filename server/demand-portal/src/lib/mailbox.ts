/**
 * The encrypted drop box (docs/05 §4.4, docs/04 §4.2): download the ciphertext
 * chunks, open them with the organisation's HPKE key *in the browser*, audit
 * the bundle for direct identifiers, then acknowledge — accept (which burns the
 * ciphertext on the relay and releases the user's blind voucher) or reject.
 * Return-of-results goes back through the same drop, sealed to the client's
 * `return_channel_pubkey`.
 */
import { fromBase64Url, openDrop, sealDrop, sha256, toBase64Url, toHex } from '@lifemesh/dsh-health-core/crypto';
import type { HpkeEnvelope, SealedDrop, SealedHeader } from '@lifemesh/dsh-health-core/crypto';
import type { DropListing } from './relay.ts';
import type { OrgWallet } from './wallet.ts';

export type PortalFetch = typeof fetch;

export async function downloadChunks(urls: string[], fetchImpl: PortalFetch = fetch, onProgress?: (done: number, total: number) => void): Promise<Uint8Array[]> {
  const chunks: Uint8Array[] = [];
  for (const [index, url] of urls.entries()) {
    const response = await fetchImpl(url, { headers: { accept: 'application/octet-stream' }, cache: 'no-store' });
    if (!response.ok) throw new Error(`分片 ${index + 1}/${urls.length} 下载失败：HTTP ${response.status}`);
    chunks.push(new Uint8Array(await response.arrayBuffer()));
    onProgress?.(index + 1, urls.length);
  }
  return chunks;
}

export interface BundleSummary {
  resourceType: string;
  bundleType?: string;
  entryCount: number;
  resourceTypes: Record<string, number>;
  /** `meta.tag` or a `provenance_tier` extension found on entries, counted. */
  provenanceTiers: Record<string, number>;
}

/** A direct identifier found where a de-identified bundle must not have one. */
export interface IdentifierFinding {
  path: string;
  identifier: string;
  resource: string;
}

export type OpenedKind = 'drop' | 'json' | 'text' | 'binary';

export interface OpenedDrop {
  dropId: string;
  demandId: string;
  kind: OpenedKind;
  bytes: number;
  /** SHA-256 of the plaintext — what the eConsent record must name. */
  payloadSha256: string;
  compression: SealedHeader['compression'];
  chunkCount: number;
  econsent?: Record<string, unknown>;
  bundle?: BundleSummary;
  /** Findings of the HIPAA Safe Harbor identifier check; empty means nothing obvious leaked. */
  identifierFindings: IdentifierFinding[];
  preview: string;
  plaintext: Uint8Array;
}

/** Decrypts and summarises a listing. Verifies every chunk hash and the payload hash before anything is shown. */
export async function openListing(wallet: OrgWallet, listing: DropListing, chunks: Uint8Array[]): Promise<OpenedDrop> {
  const envelope = listing.envelope;
  if (!envelope) throw new Error('该投递没有信封');
  const opened = await openDrop(envelope as HpkeEnvelope, chunks, fromBase64Url(wallet.hpkePrivateKey));
  const summarised = summarisePlaintext(opened.plaintext);
  return {
    dropId: listing.drop_id,
    demandId: listing.demand_id,
    kind: summarised.kind,
    bytes: opened.plaintext.length,
    payloadSha256: toHex(sha256(opened.plaintext)),
    compression: opened.header.compression,
    chunkCount: opened.header.chunk_count,
    ...summarised.fields,
    identifierFindings: summarised.findings,
    preview: summarised.preview,
    plaintext: opened.plaintext,
  };
}

export interface PlaintextSummary {
  kind: OpenedKind;
  fields: { econsent?: Record<string, unknown>; bundle?: BundleSummary };
  findings: IdentifierFinding[];
  preview: string;
}

const PREVIEW_BYTES = 4096;

export function summarisePlaintext(plaintext: Uint8Array): PlaintextSummary {
  // Strict UTF-8 first: ciphertext that failed to decrypt, or a binary payload, must not be shown as text.
  let text: string;
  try {
    text = new TextDecoder('utf-8', { fatal: true }).decode(plaintext);
  } catch {
    return { kind: 'binary', fields: {}, findings: [], preview: `（二进制内容，${plaintext.length} 字节）` };
  }
  let json: unknown;
  try {
    json = JSON.parse(text);
  } catch {
    json = undefined;
  }
  if (json !== undefined) {
    const root = json as Record<string, unknown>;
    const bundle = (root['bundle'] ?? (root['resourceType'] === 'Bundle' ? root : undefined)) as Record<string, unknown> | undefined;
    const summary = bundle ? summariseBundle(bundle) : undefined;
    return {
      kind: root['econsent'] && bundle ? 'drop' : 'json',
      fields: { ...(root['econsent'] && typeof root['econsent'] === 'object' ? { econsent: root['econsent'] as Record<string, unknown> } : {}), ...(summary ? { bundle: summary } : {}) },
      findings: bundle ? auditIdentifiers(bundle) : [],
      preview: JSON.stringify(json, null, 2).slice(0, PREVIEW_BYTES),
    };
  }
  const sample = text.slice(0, PREVIEW_BYTES);
  const control = [...sample].filter((char) => char.charCodeAt(0) < 0x20 && char !== '\t' && char !== '\n' && char !== '\r').length;
  const binary = sample.length > 0 && control / sample.length > 0.05;
  return { kind: binary ? 'binary' : 'text', fields: {}, findings: [], preview: binary ? `（二进制内容，${plaintext.length} 字节）` : sample };
}

export function summariseBundle(bundle: Record<string, unknown>): BundleSummary {
  const resourceTypes: Record<string, number> = {};
  const provenanceTiers: Record<string, number> = {};
  const entries = Array.isArray(bundle['entry']) ? (bundle['entry'] as Array<{ resource?: Record<string, unknown> }>) : [];
  for (const { resource } of entries) {
    if (!resource) continue;
    const type = String(resource['resourceType'] ?? 'Unknown');
    resourceTypes[type] = (resourceTypes[type] ?? 0) + 1;
    const meta = resource['meta'] as { tag?: Array<{ code?: string }> } | undefined;
    for (const tag of meta?.tag ?? []) if (tag.code && /^Tier[123]$/.test(tag.code)) provenanceTiers[tag.code] = (provenanceTiers[tag.code] ?? 0) + 1;
  }
  return {
    resourceType: String(bundle['resourceType'] ?? 'Bundle'),
    ...(typeof bundle['type'] === 'string' ? { bundleType: bundle['type'] } : {}),
    entryCount: entries.length,
    resourceTypes,
    provenanceTiers,
  };
}

/**
 * HIPAA Safe Harbor's identifier categories as they appear in FHIR resources. It
 * cannot prove a bundle is de-identified, but it catches the mistakes that matter:
 * a name, a contact, an address, a full birth date, a national id.
 */
export function auditIdentifiers(bundle: Record<string, unknown>): IdentifierFinding[] {
  const findings: IdentifierFinding[] = [];
  const entries = Array.isArray(bundle['entry']) ? (bundle['entry'] as Array<{ resource?: Record<string, unknown> }>) : [];
  const nonEmpty = (value: unknown): boolean => value !== undefined && value !== null && value !== '' && !(Array.isArray(value) && value.length === 0);
  entries.forEach(({ resource }, index) => {
    if (!resource) return;
    const type = String(resource['resourceType'] ?? 'Unknown');
    const at = `entry[${index}].${type}`;
    if (type === 'Patient') {
      if (nonEmpty(resource['name'])) findings.push({ path: `${at}.name`, identifier: '姓名', resource: type });
      if (nonEmpty(resource['telecom'])) findings.push({ path: `${at}.telecom`, identifier: '电话 / 邮箱', resource: type });
      if (nonEmpty(resource['address'])) findings.push({ path: `${at}.address`, identifier: '地址', resource: type });
      const photo = resource['photo'];
      if (Array.isArray(photo) ? photo.length > 0 : nonEmpty(photo)) findings.push({ path: `${at}.photo`, identifier: '面部照片', resource: type });
      const birth = resource['birthDate'];
      if (typeof birth === 'string' && /^\d{4}-\d{2}/.test(birth)) findings.push({ path: `${at}.birthDate`, identifier: `精确出生日期（${birth}）`, resource: type });
      // An identifier is fine only when it is the project's own pseudonymous id.
      for (const identifier of (resource['identifier'] as Array<{ system?: string; value?: unknown }> | undefined) ?? []) {
        if (nonEmpty(identifier.value) && !String(identifier.system ?? '').startsWith('urn:lifemesh:')) findings.push({ path: `${at}.identifier`, identifier: `外部编号（${identifier.system ?? '无 system'}）`, resource: type });
      }
    }
    // A de-identified bundle keeps years only; a month-or-finer date anywhere is a direct identifier.
    const dates = collectDates(resource, at, 6);
    for (const date of dates) findings.push({ path: date.path, identifier: `精确日期（${date.value}）`, resource: type });
  });
  return findings;
}

const DATE_KEYS_EXEMPT = new Set(['birthDate', 'meta']);

/** Full (year-month or finer) dates anywhere in a resource; a de-identified bundle keeps the year only. */
function collectDates(value: unknown, path: string, budget: number): Array<{ path: string; value: string }> {
  const out: Array<{ path: string; value: string }> = [];
  const walk = (node: unknown, at: string): void => {
    if (out.length >= budget || node === null || typeof node !== 'object') return;
    if (Array.isArray(node)) {
      node.forEach((item, index) => walk(item, `${at}[${index}]`));
      return;
    }
    for (const [key, child] of Object.entries(node as Record<string, unknown>)) {
      if (DATE_KEYS_EXEMPT.has(key)) continue;
      const childPath = `${at}.${key}`;
      if (typeof child === 'string' && /date|DateTime|Period|instant/i.test(key) && /^\d{4}-\d{2}/.test(child)) out.push({ path: childPath, value: child });
      else walk(child, childPath);
    }
  };
  walk(value, path);
  return out;
}

/** Seals an individual-level report to the drop's return channel. Only the client can open it. */
export async function sealReturnReport(listing: DropListing, plaintext: Uint8Array, now: Date = new Date()): Promise<SealedDrop> {
  const envelope = listing.envelope;
  if (!envelope) throw new Error('该投递没有信封');
  const returnKey = envelope.return_channel_pubkey;
  if (!returnKey) throw new Error('该投递没有回执通道公钥');
  return sealDrop(plaintext, fromBase64Url(returnKey), {
    demandId: listing.demand_id,
    dropId: listing.drop_id,
    returnChannelPubkey: toBase64Url(fromBase64Url(returnKey)),
    ttlExpiresAt: new Date(now.getTime() + 72 * 3_600_000).toISOString(),
  });
}
