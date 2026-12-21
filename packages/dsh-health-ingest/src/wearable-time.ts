import { measurementTime } from '@lifemesh/dsh-health-core/util';
import type { WearableEvidence } from '@lifemesh/dsh-health-core/contracts';

type WearableInstant = Pick<WearableEvidence, 'timePrecision' | 'utcOffset'> & { recordedAt: string };

function offset(text: string) {
  const value = text.trim().toUpperCase().replace(/^([+-]\d\d)(\d\d)$/, '$1:$2');
  return value === 'UTC' || value === '+00:00' ? 'Z' : value;
}

/** Resolve a wall time only with explicit, consistent offset evidence.
 * Bare dates, local clocks and Excel serial dates have no instant semantics. */
export function wearableInstant(text: string, zone = ''): WearableInstant | undefined {
  const value = text.trim();
  const column = offset(zone);
  const epoch = /^(\d{10})(?:\.(\d{1,3})0*)?$/.exec(value);
  if (epoch || /^\d{13}$/.test(value)) {
    if (column && column !== 'Z') return;
    const ms = epoch ? Number(epoch[1]) * 1000 + Number((epoch[2] ?? '').padEnd(3, '0')) : Number(value);
    return { recordedAt: new Date(ms).toISOString(), timePrecision: epoch && !epoch[2] ? 'second' : 'millisecond', utcOffset: 'Z' };
  }
  const match = /^(\d{4}[-/]\d\d[-/]\d\d)[T ](\d\d:\d\d)(:\d\d)?(\.\d+)?\s*(Z|[+-]\d\d:?\d\d)?$/i.exec(value);
  if (!match) return;
  const inline = offset(match[5] ?? '');
  if (inline && column && inline !== column) return;
  const utcOffset = inline || column;
  if (!/^(?:Z|[+-]\d\d:\d\d)$/.test(utcOffset)) return;
  const wall = match[1]!.replaceAll('/', '-') + 'T' + match[2] + (match[3] ?? '') + (match[4] ?? '');
  const recordedAt = measurementTime(wall + utcOffset);
  if (!recordedAt) return;
  return { recordedAt, utcOffset, timePrecision: match[4] ? 'millisecond' : match[3] ? 'second' : 'minute' };
}
