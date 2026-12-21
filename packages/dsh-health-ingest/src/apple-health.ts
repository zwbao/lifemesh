/**
 * Apple Health `export.xml` → wearable samples (docs/01 §6 Tier 3).
 *
 * Streams the XML in chunks (exports reach hundreds of MB), maps HealthKit
 * identifiers onto the vault's canonical metrics and units, and applies the
 * anti-forgery checks the PRD requires for self-reported/wearable data:
 * timestamp monotonicity, physiological plausibility, duplicate removal.
 */
import { createHash } from 'node:crypto';
import { analyteByKey, tryConvertUnit, wearableByMetricType, WEARABLE_METRICS } from '@lifemesh/dsh-health-core/util';
import type { RecordedSleepInterval, WearableEvidence, WearableSampleInput } from '@lifemesh/dsh-health-core/contracts';
import { PLAUSIBLE_RANGES } from './plausibility.ts';
import { wearableInstant } from './wearable-time.ts';

const RECORD_OPEN = /<Record\s+([^>]*?)\/?>(?!>)/g;
const ATTRIBUTE = /([\w:]+)="([^"]*)"/g;

/** HealthKit identifier → canonical metric type. */
const APPLE_METRICS = new Map<string, string>();
for (const metric of WEARABLE_METRICS) {
  const apple = metric.appleHealth;
  if (apple) APPLE_METRICS.set(apple, metric.metricType);
}
APPLE_METRICS.set('HKCategoryValueSleepAnalysisAsleepCore', 'sleep_stage_light_min');
APPLE_METRICS.set('HKCategoryValueSleepAnalysisAsleepDeep', 'sleep_stage_deep_min');
APPLE_METRICS.set('HKCategoryValueSleepAnalysisDeepSleep', 'sleep_stage_deep_min');
APPLE_METRICS.set('HKCategoryValueSleepAnalysisREM', 'sleep_stage_rem_min');
APPLE_METRICS.set('HKCategoryValueSleepAnalysisAwake', 'sleep_stage_awake_min');
APPLE_METRICS.set('HKCategoryValueSleepAnalysisAsleepAWAKE', 'sleep_stage_awake_min');
// InBed overlaps sleep stages. No stage can be inferred for InBed or AsleepUnspecified.
APPLE_METRICS.set('HKCategoryValueSleepAnalysisAsleepREM', 'sleep_stage_rem_min');

/** Apple unit spelling → something the unit engine resolves. */
const APPLE_UNITS: Record<string, string> = { 'count/min': '/min', 'count/dst': '{steps}', count: '{steps}', 'mL/kg/min': 'mL/kg/min', min: 'min', 'degF': '[degF]' };

/** `2026-01-20 08:12:33 +0800` → ISO instant. */
export function parseAppleDate(text: string): string | undefined {
  return wearableInstant(text)?.recordedAt;
}

function appleSource(attrs: Record<string, string>) {
  const source = attrs.sourceName?.trim() || 'Apple Health';
  const raw = attrs.device?.trim() ?? '';
  // An HKDevice description includes an object address and may include a
  // model, name and software. None identifies a particular physical device.
  // Accept an explicit localIdentifier or a plain source-declared label.
  const descriptor = /^<?HKDevice\b/i.test(raw);
  const local = descriptor ? /,\s*localIdentifier:\s*([^,>]*)/i.exec(raw)?.[1]?.trim() : raw;
  const identity = local && !/^(?:0x[\da-f]+|\(null\))$/i.test(local) && !/[<>]/.test(local) ? local : undefined;
  const software = descriptor ? /,\s*software:\s*([^,>]*)/i.exec(raw)?.[1]?.trim() : undefined;
  const firmware = descriptor ? /,\s*firmware:\s*([^,>]*)/i.exec(raw)?.[1]?.trim() : undefined;
  return {
    sourceDevice: identity ? source + '#' + createHash('sha256').update(identity).digest('hex') : source,
    deviceKnown: !!identity,
    sourceVersion: software || firmware ? JSON.stringify([attrs.sourceVersion, software, firmware]) : attrs.sourceVersion || undefined,
  };
}

// Each decoder owns its carry, so detectors can read a stored export in
// bounded chunks without a new unencrypted file or a second XML parser.
function appleRecords() {
  const decoder = new TextDecoder('utf-8');
  let carry = '';
  return function* read(bytes: Uint8Array, last: boolean, contains?: string) {
    const piece = carry + decoder.decode(bytes, { stream: !last });
    // Keep the last (possibly incomplete) tag for the next round.
    const lastTag = piece.lastIndexOf('<');
    const incomplete = !last && lastTag >= 0 && piece.indexOf('>', lastTag) === -1;
    const text = incomplete ? piece.slice(0, lastTag) : piece;
    carry = incomplete ? piece.slice(lastTag) : '';
    if (carry.length > 1024 * 1024) throw new Error('Apple Health XML tag exceeds 1 MiB');
    for (const record of text.matchAll(RECORD_OPEN)) {
      const attrText = record[1]!;
      if (contains && !attrText.includes(contains)) continue;
      const attrs: Record<string,string> = Object.create(null);
      for (const pair of attrText.matchAll(ATTRIBUTE)) attrs[pair[1]!] = decodeEntities(pair[2]!);
      yield attrs;
    }
  };
}

function collectSleep(rows:RecordedSleepInterval[],attrs:Record<string,string>,now:number) {
  if (attrs.type!=='HKCategoryTypeIdentifierSleepAnalysis' ||
    !/^HKCategoryValueSleepAnalysis(?:Asleep(?:Unspecified|REM|Core|Deep)?|REM|DeepSleep)$/.test(attrs.value??'')) return;
  const a=parseAppleDate(attrs.startDate??''), b=parseAppleDate(attrs.endDate??'');
  if (!a || !b) return;
  const start=Date.parse(a), end=Date.parse(b);
  if (!(start<end && end<=now && end-start<=86_400_000)) return;
  if (rows.length>=500_000) throw new Error('睡眠记录过多，请按年份分开导入。');
  rows.push({start,end,source:appleSource(attrs).sourceDevice,
    staged:!/(?:Asleep|Unspecified)$/.test(attrs.value!)});
}

/** Actual asleep intervals (including ASLEEP without a stage), never InBed or Awake. */
export async function readAppleSleep(chunks: AsyncIterable<Uint8Array> | Iterable<Uint8Array>, now=Date.now()) {
  const read=appleRecords();
  const rows: RecordedSleepInterval[] = [];
  const consume = (bytes:Uint8Array,last=false) => {
    for(const attrs of read(bytes,last,'HKCategoryTypeIdentifierSleepAnalysis')) {
      collectSleep(rows,attrs,now);
    }
  };
  for await (const chunk of chunks) consume(chunk);
  consume(new Uint8Array(),true);
  return rows;
}

export interface WearableImportResult {
  samples: WearableSampleInput[];
  qc: {
    plausible: boolean;
    reasons: string[];
    recordsSeen: number;
    unmapped: number;
    rejected: number;
    duplicates: number;
    truncated: boolean;
    perMetric: Record<string, { kept: number; dropped: number; unit: string; sourceDevices: string[] }>;
    firstSampleAt?: string;
    lastSampleAt?: string;
  };
}

function decodeEntities(text: string): string {
  return text.replace(/&amp;/g, '&').replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&#(\d+);/g, (_, n) => String.fromCharCode(Number(n)));
}

type AppleOptions = { maxSamples?: number; now?: Date; sleep?: RecordedSleepInterval[] };

/** One collector for both buffers and streams. Deduplication, evidence
 * positions and the sample cap span the entire document, never one chunk. */
function appleCollector(options: AppleOptions) {
  const maxSamples = options.maxSamples ?? 2_000_000;
  const now = (options.now ?? new Date()).getTime();
  const read=appleRecords();
  const samples: WearableSampleInput[] = [];
  const reasons: string[] = [];
  const perMetric: WearableImportResult['qc']['perMetric'] = {};
  const seen = new Map<string, WearableSampleInput>();
  let recordsSeen = 0;
  let futureDates = 0;
  let badIntervals = 0;
  let lastStart = 0;
  let outOfOrder = 0;
  let unmapped = 0;
  let duplicates = 0;
  let truncated = false;
  function push(bytes: Uint8Array, last = false) {
    for (const attrs of read(bytes, last)) {
      recordsSeen++;
      if(options.sleep && attrs.type==='HKCategoryTypeIdentifierSleepAnalysis') collectSleep(options.sleep,attrs,now);
      const type = attrs.value && attrs.type === 'HKCategoryTypeIdentifierSleepAnalysis' ? attrs.value : (attrs.type ?? '');
      const metricType = APPLE_METRICS.get(type);
      const metric = metricType && wearableByMetricType(metricType);
      if (!metricType || !metric) { unmapped++; continue; }
      const stat = (perMetric[metricType] ??= { kept: 0, dropped: 0, unit: metric.unit, sourceDevices: [] });
      const instant = wearableInstant(attrs.startDate ?? '');
      const end = parseAppleDate(attrs.endDate ?? '');
      if (!instant || (attrs.endDate && !end)) { stat.dropped++; continue; }
      const { recordedAt: start, ...clock } = instant;
      if (end && Date.parse(end) < Date.parse(start)) {
        stat.dropped++;
        badIntervals++;
        continue;
      }
      const raw = (attrs.value ?? '').trim();
      let value = /^[+-]?(?:\d+(?:\.\d+)?|\.\d+)(?:e[+-]?\d+)?$/i.test(raw) ? Number(raw) : NaN;
      let unit = attrs.unit ?? '';
      if (metricType.startsWith('sleep_stage')) {
        if (!end || end <= start) { stat.dropped++; continue; }
        value = (Date.parse(end) - Date.parse(start)) / 60_000;
        unit = 'min';
      }
      // A unit in another record's metadata cannot override this record.
      if (!Number.isFinite(value) || !unit) {
        stat.dropped++;
        continue;
      }
      const canonicalUnit = Object.hasOwn(APPLE_UNITS, unit) ? APPLE_UNITS[unit]! : unit;
      // HealthKit HKUnit.percent() represents fractions. Only those known
      // quantities use that convention, not an arbitrary CSV percent column.
      let canonical = (metricType === 'spo2' || metricType === 'body_fat_pct') && unit === '%' && value >= 0 && value <= 1
        ? Number((value * 100).toPrecision(14)) : value;
      if (canonicalUnit && canonicalUnit !== metric.unit) {
        // Mass ↔ molar conversions (glucose mg/dL → mmol/L) need the analyte's molar mass.
        const glucose = metricType === 'blood_glucose_cgm' ? analyteByKey('glu') : undefined;
        const converted = tryConvertUnit(value, canonicalUnit, metric.unit, glucose ? { molarMass: glucose.molarMass, analyte: glucose } : {});
        if (converted !== undefined) canonical = converted;
        else {
          stat.dropped++;
          continue;
        }
      }
      const window = PLAUSIBLE_RANGES[metricType];
      if (window && (canonical < window[0] || canonical > window[1])) {
        stat.dropped++;
        continue;
      }
      const startMs = Date.parse(start);
      if (startMs > now + 86_400_000) {
        futureDates++;
        stat.dropped++;
        continue;
      }
      if (startMs < lastStart - 86_400_000) outOfOrder++;
      lastStart = Math.max(lastStart, startMs);
      const { sourceDevice, deviceKnown, sourceVersion } = appleSource(attrs);
      const key = JSON.stringify([metricType, start, end, canonical, sourceDevice]);
      const evidence: WearableEvidence = {
        recordIndex: recordsSeen, columnIndex: 0, ...clock, deviceKnown, sourceVersion,
        method: metricType.startsWith('hrv_') ? metricType.slice(4).toUpperCase() : undefined,
      };
      // Duplicate locators also consume memory. Bound the set of retained
      // records, not just the number of distinct values.
      if (samples.length + duplicates >= maxSamples) {
        truncated = true;
        stat.dropped++;
        continue;
      }
      const earlier = seen.get(key);
      if (earlier) {
        earlier.evidence!.push(evidence);
        duplicates++;
        stat.dropped++;
        continue;
      }
      if (!stat.sourceDevices.includes(sourceDevice)) stat.sourceDevices.push(sourceDevice);
      const sample: WearableSampleInput = {
        metricType: metricType as WearableSampleInput['metricType'], recordedAt: start,
        ...(end ? { windowSeconds: (Date.parse(end) - startMs) / 1000 } : {}),
        valueNum: canonical, unit: metric.unit, sourceDevice, evidence: [evidence],
      };
      seen.set(key, sample);
      samples.push(sample);
      stat.kept++;
    }
  }
  return { push, finish };

  function finish(): WearableImportResult {
    if (futureDates > 0) reasons.push(`${futureDates} record(s) dated in the future`);
    if (badIntervals > 0) reasons.push(`${badIntervals} record(s) end before they start`);
    if (outOfOrder > 0) reasons.push(`${outOfOrder} record(s) out of chronological order`);
    if (truncated) reasons.push(`sample limit reached (${maxSamples})`);
    const sorted = samples.sort((x, y) => x.recordedAt < y.recordedAt ? -1 : x.recordedAt > y.recordedAt ? 1 : 0);
    return {
      samples: sorted,
      qc: {
        plausible: futureDates === 0 && badIntervals === 0 && (samples.length > 0),
        reasons,
        recordsSeen,
        unmapped,
        duplicates,
        rejected: recordsSeen - unmapped - duplicates - samples.length,
        truncated,
        perMetric,
        ...(sorted.length ? { firstSampleAt: sorted[0]!.recordedAt, lastSampleAt: sorted.at(-1)!.recordedAt } : {}),
      },
    };
  }
}

export function parseAppleHealthExport(xml: Uint8Array, options: AppleOptions = {}): WearableImportResult {
  const reader = appleCollector(options);
  const chunk = 4 * 1024 * 1024;
  for (let offset = 0; offset < xml.length; offset += chunk) {
    reader.push(xml.subarray(offset, offset + chunk), offset + chunk >= xml.length);
  }
  return reader.finish();
}

export async function parseAppleHealthStream(chunks: AsyncIterable<Uint8Array> | Iterable<Uint8Array>, options: AppleOptions = {}) {
  const reader = appleCollector(options);
  for await (const bytes of chunks) reader.push(bytes);
  reader.push(new Uint8Array(), true);
  return reader.finish();
}
