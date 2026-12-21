/** `audit_event_log` — the append-only hash chain (docs/01 §10). */
import type { AuditEventRecord } from '@lifemesh/dsh-health-core/contracts';
import { computeEventHash, GENESIS_PREV_HASH, verifyChain } from '@lifemesh/dsh-health-core/crypto';
import { newEventId } from '@lifemesh/dsh-health-core/util';
import type { VaultDatabase } from '../database.ts';
import { now, parseJson, type Row } from './helpers.ts';

const COLUMNS = 'seq_id, event_id, profile_id, event_type, actor, payload_json, prev_event_hash, event_hash, created_at';

function toEvent(row: Row): AuditEventRecord {
  return {
    seqId: row.seq_id as number,
    eventId: row.event_id as string,
    ...(row.profile_id ? { profileId: row.profile_id as string } : {}),
    eventType: row.event_type as string,
    actor: row.actor as string,
    payload: parseJson<Record<string, unknown>>(row.payload_json as string) ?? {},
    prevEventHash: row.prev_event_hash as string,
    eventHash: row.event_hash as string,
    createdAt: row.created_at as string,
  };
}

export interface AuditEventInput {
  profileId?: string;
  eventType: string;
  actor: string;
  payload: Record<string, unknown>;
  eventId?: string;
}

/** Append one event, chained onto the previous event's hash (genesis = 64 zeros). */
export function appendAuditEvent(db: VaultDatabase, input: AuditEventInput): AuditEventRecord {
  const append = () => {
    const last = db.prepare('SELECT event_hash FROM audit_event_log ORDER BY seq_id DESC LIMIT 1').get() as Row | undefined;
    const prev = (last?.event_hash as string | undefined) ?? GENESIS_PREV_HASH;
    const event = { eventId: input.eventId ?? newEventId(), profileId: input.profileId, eventType: input.eventType, actor: input.actor, payload: input.payload, createdAt: now() };
    const eventHash = computeEventHash(prev, event);
    const info = db
      .prepare('INSERT INTO audit_event_log (event_id, profile_id, event_type, actor, payload_json, prev_event_hash, event_hash, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
      .run(event.eventId, event.profileId ?? null, event.eventType, event.actor, JSON.stringify(event.payload), prev, eventHash, event.createdAt);
    return toEvent(db.prepare(`SELECT ${COLUMNS} FROM audit_event_log WHERE seq_id = ?`).get(info.lastInsertRowid as number) as Row);
  };
  return db.transaction(append)();
}

export function listAuditEvents(db: VaultDatabase, limit: number, profileId?: string): AuditEventRecord[] {
  const safe = Math.min(Math.max(limit, 1), 10_000);
  const rows = (
    profileId
      ? db.prepare(`SELECT ${COLUMNS} FROM audit_event_log WHERE profile_id = ? ORDER BY seq_id DESC LIMIT ?`).all(profileId, safe)
      : db.prepare(`SELECT ${COLUMNS} FROM audit_event_log ORDER BY seq_id DESC LIMIT ?`).all(safe)
  ) as Row[];
  return rows.map(toEvent).reverse();
}

/** Recompute the whole chain; the first mismatch is where a tamper (or a bug) sits. */
export function verifyAuditChain(db: VaultDatabase): { ok: boolean; events: number; firstBrokenSeq?: number } {
  const rows = db.prepare(`SELECT ${COLUMNS} FROM audit_event_log ORDER BY seq_id ASC`).all() as Row[];
  return verifyChain(rows.map(toEvent));
}
