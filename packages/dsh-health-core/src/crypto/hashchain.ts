/**
 * Append-only audit hash chain for `audit_event_log` (docs/01 §10).
 *
 *   event_hash = SHA-256( prev_event_hash || event_id || profile_id || event_type
 *                        || actor || created_at || SHA-256(canonical(payload)) )
 *
 * The genesis event chains onto 64 zero bytes. Any deletion, reordering or edit
 * of a stored event breaks the chain at that point.
 */
import { sha256 } from '@noble/hashes/sha2.js';
import { canonicalJson } from './ed25519.ts';
import { concat, fromHex, toHex, utf8 } from './bytes.ts';

export const GENESIS_PREV_HASH = '0'.repeat(64);

export interface AuditEventInput {
  eventId: string;
  profileId?: string;
  eventType: string;
  actor: string;
  payload: Record<string, unknown>;
  createdAt: string;
}

export function payloadDigest(payload: Record<string, unknown>): Uint8Array {
  return sha256(canonicalJson(payload));
}

/** The bytes an event's hash is taken over. */
export function eventHashInput(prevEventHash: string, event: AuditEventInput): Uint8Array {
  return concat(
    fromHex(prevEventHash),
    utf8(`${event.eventId}\x1f${event.profileId ?? ''}\x1f${event.eventType}\x1f${event.actor}\x1f${event.createdAt}\x1f`),
    payloadDigest(event.payload),
  );
}

export function computeEventHash(prevEventHash: string, event: AuditEventInput): string {
  return toHex(sha256(eventHashInput(prevEventHash, event)));
}

export interface ChainCheck {
  ok: boolean;
  events: number;
  /** Sequence id of the first event whose recorded hash does not match. */
  firstBrokenSeq?: number;
}

export function verifyChain(events: ReadonlyArray<{ seqId: number; eventId: string; profileId?: string; eventType: string; actor: string; payload: Record<string, unknown>; createdAt: string; prevEventHash: string; eventHash: string }>): ChainCheck {
  let prev = GENESIS_PREV_HASH;
  for (const event of events) {
    if (event.prevEventHash !== prev) return { ok: false, events: events.length, firstBrokenSeq: event.seqId };
    const computed = computeEventHash(prev, event);
    if (computed !== event.eventHash) return { ok: false, events: events.length, firstBrokenSeq: event.seqId };
    prev = event.eventHash;
  }
  return { ok: true, events: events.length };
}
