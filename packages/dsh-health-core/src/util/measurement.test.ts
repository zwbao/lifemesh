import { describe, expect, it } from 'vitest';
import { measurementTime, measurementWindow, toIsoUtc } from './time.ts';
import { convertUnit, hba1cIfccToNgsp, hba1cNgspToIfcc, measurementNumber, tryConvertUnit } from './units.ts';

describe('measurement clocks', () => {
  it('round-trips valid local calendar days and normalizes explicit offsets without dropping fractional seconds', () => {
    const expected = '2040-02-28T10:00:31.052Z';
    expect(measurementTime('2040-02-29T00:00:31.052+14:00')).toBe(expected);
    expect(measurementTime('2040-02-28T08:00:31.052000-02:00')).toBe(expected);
    expect(toIsoUtc('2040年2月29日 00:00:31.052 +1400')).toBe(expected);
    expect(measurementTime('2040-02-29', true)).toBe('2040-02-29');
    expect(measurementTime('2040-02-29')).toBeUndefined();
    expect(measurementWindow(undefined, '2040-02-28T10:00:31Z').to).toBe('2040-02-28T10:00:31.000Z');
  });
  it('refuses imprecise, unzoned, ambiguous and impossible input rather than widening an interval', () => {
    for (const s of ['2028', '2028-03', '2028-02-29T04:25', '2029-02-29', '2028-00-01', '2028-04-31',
      '2028-03-01T24:00Z', '2028-03-01T20:00-00:00', '2028-03-01T12:34:56.1234Z', '2028-03-01T22:00+14:05', '']) {
      expect(measurementTime(s, true)).toBeUndefined();
      expect(() => measurementWindow(s)).toThrow(RangeError);
    }
    expect(toIsoUtc('2041-02-29T10:00:00Z')).toBeUndefined();
    expect(() => measurementWindow('2025-04-02', '2025-04-02')).toThrow();
    expect(() => measurementWindow('2025-04-02', '2025-04-03T00:00Z')).toThrow();
    expect(() => measurementWindow('2025-04-02T01:00-02:00', '2025-04-02T02:00Z')).toThrow();
  });
});

describe('measurement scales', () => {
  it('uses an exact decimal shift for SI prefixes without a blanket tolerance', () => {
    expect(convertUnit(0.07, 'g/dL', 'g/L')).toBe(0.7);
    expect(convertUnit(0.0700001, 'g/dL', 'g/L')).not.toBe(0.7);
    expect(convertUnit(0.0000007, 'mg/L', 'ng/L')).toBe(0.7);
    expect(measurementNumber('012,2300', ',')).toBe(12.23);
    expect(measurementNumber('-1.25E-2')).toBe(-0.0125);
    for (const value of ['1,000', '1.00000000000000001', '9e-700', '3e999', '0x10', '', '<1', 'NaN']) {
      expect(measurementNumber(value)).toBeUndefined();
    }
  });
  it('requires evidence for assay bridges and distinguishes relative and absolute temperature', () => {
    expect(tryConvertUnit(48, 'mmol/mol', '%')).toBeUndefined();
    expect(tryConvertUnit(48, 'mg/g', '%')).toBeUndefined();
    expect(hba1cIfccToNgsp(48)).toBeCloseTo(6.54304, 12);
    expect(hba1cNgspToIfcc(6.54304)).toBeCloseTo(48, 12);
    expect(convertUnit(100, 'mg/g', 'mg/mmol', {analyte: 'u_acr'})).toBeCloseTo(11.312, 10);
    expect(convertUnit(11.312, 'mg/mmol', 'mg/g', {analyte: 'u_acr'})).toBeCloseTo(100, 10);
    expect(tryConvertUnit(1, 'mg/g', 'mg/mmol')).toBeUndefined();
    expect(convertUnit(32, '[degF]', 'Cel')).toBe(0);
    expect(convertUnit(1.8, '[degF]', 'Cel', {temperature: 'difference'})).toBe(1);
    expect(tryConvertUnit(50, 'mg/dL', 'mmol/L', {molarMass: -1})).toBeUndefined();
  });
});
