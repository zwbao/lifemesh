import { describe, expect, it } from 'vitest';
import { findWearableMetric } from '@lifemesh/dsh-health-core/util';
import { parseTimestamp, parseWearableCsv } from './wearable-csv.ts';
import { parseAppleHealthExport } from './apple-health.ts';

const start = '2022-02-22T08:11:44.041+01:00';
const instant = '2022-02-22T07:11:44.041Z';

describe('wearable measurement identity', () => {
  it('keeps parenthesized and separate method codes, independently of units and table layout', () => {
    for (const method of ['RMSSD', 'SDNN']) {
      const concept = 'hrv_' + method.toLowerCase();
      for (const label of ['HRV (' + method + ')', 'Heart rate variability (' + method + ')', '心率变异性（' + method + '）', concept]) {
        expect(findWearableMetric(label)?.metricType).toBe(concept);
        const cases = [
          'timestamp,' + label + ' (ms)\n' + start + ',34',
          'timestamp,' + label + ',unit\n' + start + ',34,ms',
          'timestamp,metric,value,unit\n' + start + ',' + label + ',34,ms',
          'timestamp,HRV (s),method\n' + start + ',0.034,' + method,
          'timestamp,metric,value,unit,method\n' + start + ',HRV,34,ms,' + method,
        ];
        for (const text of cases) {
          expect(parseWearableCsv(text).samples).toMatchObject([{
            metricType: concept, recordedAt: instant, valueNum: 34, unit: 'ms',
            evidence: [{ method, timePrecision: 'millisecond', utcOffset: '+01:00', deviceKnown: false }],
          }]);
        }
      }
    }
  });

  it('keeps ambiguous methods, missing or contradictory units and undeclared decimal conventions out of the index', () => {
    for (const label of ['HRV', 'HRV (ms)', 'heart rate variability (ms)', '心率变异性', 'HRV SDNN RMSSD', 'glucose', 'skin temperature']) {
      expect(findWearableMetric(label)).toBeUndefined();
    }
    for (const input of [
      'Date,Heart Rate (bpm),HRV (ms)\n2026-01-19 08:00:00,72,48',
      'timestamp,HRV (ms)\n' + start + ',45',
      'timestamp,metric,value,unit\n' + start + ',HRV,45,ms',
      'timestamp,metric,value,unit\n' + start + ',glucose,126,mg/dL',
      'timestamp,SDNN\n' + start + ',45',
      'timestamp,metric,value\n' + start + ',heart_rate,72',
      'timestamp,RMSSD (ms),method\n' + start + ',45,SDNN',
      'timestamp,SDNN (ms),unit\n' + start + ',0.045,s',
      'timestamp,weight (kg),unit\n' + start + ',72,lb',
      'timestamp,weight (kg)\n' + start + ',"72,123"',
      'timestamp,weight (kg),device,device_id\n' + start + ',72,x,y',
      'timestamp,weight (kg),duration_seconds\n' + start + ',72,-1',
      'timestamp,weight (kg),quality\n' + start + ',72,unknown',
    ]) expect(parseWearableCsv(input).samples, input).toEqual([]);
    const valid = parseWearableCsv('timestamp,HRV (ms),heart rate (bpm)\n' + start + ',42,72');
    expect(valid.samples.map(s => s.metricType)).toEqual(['heart_rate']);
    expect(valid.qc.hasUnmapped).toBe(true);
    expect(valid.qc.rejected).toBe(1);
  });

  it('does not derive an instant from a day, an unzoned wall time, conflicting offsets or an invalid calendar date', () => {
    expect(parseTimestamp('2022/02/22 08:11:44.041', '+0100')).toBe(instant);
    expect(parseTimestamp(start, '+0100')).toBe(instant);
    expect(parseTimestamp(start, '-0100')).toBeUndefined();
    expect(parseTimestamp('1645513904.041')).toBe(new Date(1645513904041).toISOString());
    for (const bad of [
      '2022-02-22', '2022-02-22T08:11:44', '2022-02-29T08:11:44Z',
      '2022-02-22T25:11:44Z', '2022-02-22T08:11:44.0411Z', '2022-02-22T08:11:44-00:00',
    ]) expect(parseTimestamp(bad)).toBeUndefined();
    expect(parseTimestamp('2022-02-22', 'Z')).toBeUndefined();
    expect(parseTimestamp('2022-02-22 08:11:44', 'unresolved zone')).toBeUndefined();
    expect(parseWearableCsv('timezone,timestamp,weight (kg)\n+0100,2022-02-22 08:11:44.041,72').samples)
      .toMatchObject([{ recordedAt: instant }]);
  });

  it('captures declared source, quality, fractional intervals and stable row coordinates in both layouts', () => {
    for (const csv of [
      'timestamp,weight (kg),end_time,device,quality\n' + start + ',72,2022-02-22T08:11:44.069+01:00,b,0.87',
      'timestamp,metric,value,unit,window_seconds,device,quality\n' + start + ',weight,72,kg,0.028,b,0.87',
    ]) {
      const data = parseWearableCsv(csv, { sourceDevice: 'file' });
      expect(data.samples).toMatchObject([{ sourceDevice: 'b', qualityScore: 0.87, windowSeconds: 0.028,
        evidence: [{ recordIndex: 1, deviceKnown: true }] }]);
    }
    expect(parseWearableCsv('timestamp,skin_temp_delta (°F)\n' + start + ',1.8').samples)
      .toMatchObject([{ valueNum: 1, unit: 'Cel' }]);
    expect(parseWearableCsv('timestamp,Body weight (kg)\n' + start + ',72').samples)
      .toMatchObject([{ metricType: 'body_weight_kg', valueNum: 72, unit: 'kg' }]);
  });

  it('preserves independent Apple device and interval variants, including exact copies as evidence', () => {
    const record = (device: string, end: string, unit = 'ms') =>
      '<Record type="HKQuantityTypeIdentifierHeartRateVariabilitySDNN" sourceName="same" device="' + device +
      '" startDate="2022-02-22 08:11:44.041 +0100" endDate="2022-02-22 08:11:44.' + end +
      ' +0100" unit="' + unit + '" value="45"/>';
    const xml = '<HealthData>' + record('a', '041') + record('a', '041') + record('a', '043') +
      record('b', '041') + record('b', '042', '') + '</HealthData>';
    const result = parseAppleHealthExport(Buffer.from(xml));
    expect(result.qc).toMatchObject({ recordsSeen: 5, rejected: 1, duplicates: 1, truncated: false });
    expect(result.samples.map(p => p.windowSeconds)).toEqual([0, 0.002, 0]);
    expect(result.samples[0]?.evidence?.map(e => e.recordIndex)).toEqual([1, 2]);
    expect(result.samples.every(p => p.metricType === 'hrv_sdnn' && p.recordedAt === instant)).toBe(true);
    expect(new Set(result.samples.map(p => p.sourceDevice)).size).toBe(2);
    expect(parseAppleHealthExport(Buffer.from(xml), { maxSamples: 1 }).qc.truncated).toBe(true);
  });

  it('never turns a transient HKDevice address, name, model or software into an identity', () => {
    const record = (address: string, software: string, id = '') =>
      '<Record type="HKQuantityTypeIdentifierHeartRate" sourceName="sensor" sourceVersion="2" unit="count/min" value="64" ' +
      'device="&lt;HKDevice: 0x' + address + ', name:private, model:Watch, hardware:Watch6,18, software:' +
      software + (id ? ', localIdentifier:' + id : '') + '&gt;" startDate="2022-02-22 08:11:44 +0100"/>';
    const xml = '<HealthData>' + record('abcd', '1.0') + record('cdef', '2.0') +
      record('1234', '2.0', 'test-local-id') + record('5678', '3.0', 'test-local-id') + '</HealthData>';
    const result = parseAppleHealthExport(Buffer.from(xml));
    expect(result.qc.duplicates).toBe(2);
    expect(result.samples).toHaveLength(2);
    const [unknown, claimed] = result.samples;
    expect(unknown?.sourceDevice).toBe('sensor');
    expect(unknown?.evidence?.map(e => [e.deviceKnown, e.sourceVersion])).toEqual([
      [false, '["2","1.0",null]'], [false, '["2","2.0",null]'],
    ]);
    expect(claimed?.sourceDevice).toMatch(/^sensor#[0-9a-f]{64}$/);
    expect(claimed?.evidence?.every(e => e.deviceKnown)).toBe(true);
    expect(JSON.stringify(result)).not.toMatch(/test-local-id|private|0x(?:abcd|cdef)/);
  });
});
