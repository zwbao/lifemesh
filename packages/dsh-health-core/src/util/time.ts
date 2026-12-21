/** UTC instants and calendar dates have distinct precision. */

export function nowIso(now: Date = new Date()): string {
  return now.toISOString();
}

/** A measurement is either a valid civil date (when allowed) or an instant
 * with an explicit offset. Never guess a zone or round away sub-ms events. */
export function measurementTime(raw: unknown, allowDay = false): string | undefined {
  if (typeof raw !== 'string') return;
  const day = raw.slice(0, 10);
  if (!/^\d{4}-\d\d-\d\d$/.test(day) || day.startsWith('0000') ||
      !Number.isFinite(Date.parse(day)) || new Date(day).toISOString().slice(0, 10) !== day) return;
  if (allowDay && raw === day) return day;
  if (!/^T(?:[01]\d|2[0-3]):[0-5]\d(?::[0-5]\d(?:\.\d{1,3}0*)?)?(?:Z|[+-](?:(?:0\d|1[0-3]):[0-5]\d|14:00))$/.test(raw.slice(10)) ||
      raw.endsWith('-00:00')) return;
  const ms = Date.parse(raw);
  if (!Number.isFinite(ms)) return;
  const iso = new Date(ms).toISOString();
  return iso.length === 24 && !iso.startsWith('0000') ? iso : undefined;
}

/** Half-open, with both bounds expressed at the same precision. Reject invalid
 * supplied bounds instead of silently widening a query. */
export function measurementWindow(from?: string, to?: string): { from?: string; to?: string } {
  const start = measurementTime(from, true);
  const end = measurementTime(to, true);
  if ((from !== undefined && !start) || (to !== undefined && !end) ||
      (start && end && (start.length !== end.length || start >= end))) {
    throw new RangeError('Invalid measurement window');
  }
  return { from: start, to: end };
}

/** Legacy local report formats. Measurement readers use measurementTime. */
export function toIsoUtc(value: string | Date | number | undefined | null): string | undefined {
  if (value === undefined || value === null || value === '') return undefined;
  if (value instanceof Date || typeof value === 'number') {
    const date = new Date(value);
    return Number.isFinite(date.getTime()) ? date.toISOString() : undefined;
  }
  const text = value.trim();
  // 2026-03-05, 2026/03/05, 2026年3月5日 14:30, with an optional time part.
  const m = /^(\d{4})\s*[\/\-年.]\s*(\d{1,2})\s*[\/\-月.]\s*(\d{1,2})\s*日?(?:(?:\s+|T)(\d{1,2}):(\d{2})(?::(\d{2})(\.\d+)?)?)?\s*(Z|[+-]\d{2}:?\d{2})?$/.exec(text);
  if (!m) return;
  const [, y, mo, d, h = '00', mi = '00', s = '00', fraction = '', zone] = m;
  const wall = `${y}-${mo!.padStart(2, '0')}-${d!.padStart(2, '0')}T${h.padStart(2, '0')}:${mi}:${s}${fraction}`;
  if (zone) return m[4] ? measurementTime(wall + zone.replace(/^([+-]\d\d)(\d\d)$/, '$1:$2')) : undefined;
  if (!measurementTime(wall + 'Z')) return;
  const date = new Date(wall);
  if (date.getHours() !== Number(h) || date.getMinutes() !== Number(mi) || date.getDate() !== Number(d)) return;
  return date.toISOString();
}

export function isoToDate(value: string): Date {
  const d = new Date(value);
  if (Number.isNaN(d.getTime())) throw new Error(`invalid ISO-8601 timestamp: ${value}`);
  return d;
}

export function addDays(iso: string, days: number): string {
  return new Date(isoToDate(iso).getTime() + days * 86_400_000).toISOString();
}

export function addHours(iso: string, hours: number): string {
  return new Date(isoToDate(iso).getTime() + hours * 3_600_000).toISOString();
}

export function daysBetween(fromIso: string, toIso: string): number {
  return (isoToDate(toIso).getTime() - isoToDate(fromIso).getTime()) / 86_400_000;
}

export function isExpired(iso: string | undefined, now: Date = new Date()): boolean {
  if (!iso) return false;
  return isoToDate(iso).getTime() <= now.getTime();
}

/** Parse "HH:MM-HH:MM"; returns false on a malformed string. */
export function parseQuietHours(spec: string): { startMinutes: number; endMinutes: number } | undefined {
  const m = /^\s*(\d{1,2}):(\d{2})\s*-\s*(\d{1,2}):(\d{2})\s*$/.exec(spec);
  if (!m) return undefined;
  const [h1, m1, h2, m2] = [Number(m[1]), Number(m[2]), Number(m[3]), Number(m[4])];
  if ([h1, h2].some((h) => h > 23) || [m1, m2].some((x) => x > 59)) return undefined;
  return { startMinutes: h1! * 60 + m1!, endMinutes: h2! * 60 + m2! };
}

/** True when the local clock is inside the quiet window (which may wrap past midnight). */
export function isInQuietHours(spec: string | undefined, now: Date = new Date()): boolean {
  if (!spec) return false;
  const window = parseQuietHours(spec);
  if (!window) return false;
  const minutes = now.getHours() * 60 + now.getMinutes();
  const { startMinutes, endMinutes } = window;
  if (startMinutes === endMinutes) return false;
  return startMinutes < endMinutes ? minutes >= startMinutes && minutes < endMinutes : minutes >= startMinutes || minutes < endMinutes;
}

/** Day resolution for `date_from` / `date_to` filters expressed as YYYY-MM-DD. */
export function dateBound(value: string | undefined, endOfDay: boolean): string | undefined {
  if (!value) return undefined;
  const iso = toIsoUtc(value);
  if (!iso) return undefined;
  if (endOfDay && /^\d{4}-\d{2}-\d{2}$/.test(value.trim())) {
    const date = new Date(iso);
    date.setDate(date.getDate() + 1);
    return date.toISOString();
  }
  return iso;
}
