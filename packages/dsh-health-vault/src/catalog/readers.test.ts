import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { parseCatalog } from '@lifemesh/dsh-health-core/catalog';
import { Readers } from './readers.ts';

const fixture = (name: string) => readFileSync(new URL('../../../../examples/measurements/' + name, import.meta.url));
const input = JSON.parse(fixture('catalog.json').toString());
const catalog = parseCatalog(input);
const reader = new Readers(catalog);
const parse = (s: string) => reader.table(Buffer.from(s));
const time = '2026-04-01T04:00:00Z';

describe('reviewed measurement readers', () => {
  it('separates methods, translates reviewed columns, decimal conventions, units and clocks', () => {
    const en = reader.table(fixture('lab.csv'));
    expect(en.points.map(p => [p.definitionId, p.value])).toEqual([
      ['example.lab.qz-a', 12.5], ['example.lab.qz-a', 15], ['example.lab.qz-b', 8.2],
    ]);
    expect(en.points[1]).toMatchObject({ raw: '0.15', rawUnit: 'g/L', recordedAs: '2026-04-02T12:00:00+08:00' });
    expect(reader.table(fixture('lab-de.csv')).points[0]).toMatchObject({ raw: '12,75', value: 12.75 });
    expect(parse('采集时间,示例甲,单位,方法,样本\n2026-04-01T12:00:00+08:00,12.5,mg/dL,assay-a,fixture-sample').points[0])
      .toMatchObject({ definitionId: 'example.lab.qz-a', value: 12.5, observedAt: '2026-04-01T04:00:00.000Z' });
  });
  it('retains categorical results as categories, not numeric trends', () => {
    const data = parse('at,fixture_grade\n2026-03-01,alpha\n2026-03-02,1\n2026-03-03,beta');
    expect(data.points.map(p => p.value)).toEqual(['alpha', 'beta']);
    expect(data.issues).toEqual({ invalid_value: 1 });
  });
  it('rejects mismatched units, formats, methods and specimens without guessing', () => {
    const rows = parse('at,QZ_A,unit,method,specimen\n' + [
      '12,s,assay-a,fixture-sample', '"1,234",mg/dL,assay-a,fixture-sample',
      '0.2,g/L,assay-c,fixture-sample', '1,g/L,assay-a,unknown',
      '=2+2,g/L,assay-a,fixture-sample', '3,,assay-a,fixture-sample',
    ].map(v => time + ',' + v).join('\n'));
    expect(rows.points).toEqual([]);
    expect(rows.issues).toMatchObject({ unit: 2, invalid_value: 2, method: 1, specimen: 1 });
    expect(parse('at,QZ_A,qz_a\nx,y,z').issues).toEqual({ ambiguous: 1 });
    expect(parse('at,QZ_A,unit\n1,2').issues).toEqual({ invalid_table: 1 });
    expect(parse('at,unrecognized\nx,12').issues).toEqual({ waiting: 1 });
  });
  it('resolves the DST fold only with supplied offsets and declines missing or invalid quality', () => {
    const dst = reader.table(fixture('sensor.csv'));
    expect(dst.points.map(p => p.observedAt)).toEqual(['2026-11-01T05:30:00.000Z', '2026-11-01T06:30:00.000Z']);
    const bad = parse('at,balance_pct,unit,device,quality\n' + [
      '2026-11-01T01:30,82,%,device-a,1', '2026-02-30T01:30Z,82,%,device-a,1',
      time + ',82,%,device-b,1', time + ',82,%,device-a,0', time + ',82,%,device-a,',
    ].join('\n'));
    expect(bad.points).toHaveLength(0);
    expect(bad.issues).toEqual({ invalid_time: 2, device: 1, quality: 2 });
  });
  it('handles all codings, exact versions and method evidence, not a similar name', () => {
    const coding = { system: 'https://fixture.invalid/tests', code: 'QZ', version: '2026' };
    const local = { system: 'urn:local', code: 'QZ', display: 'Fixture QZ' };
    const obs = {
      status: 'final', effectiveDateTime: time, code: { coding: [local, coding] },
      method: { coding: [{ system: 'https://fixture.invalid/method', code: 'A' }] },
      valueQuantity: { value: 0.25, code: 'g/L' },
    };
    const read = (patch = {}) => reader.observation({ ...obs, ...patch }, 'Tier2');
    const result = read();
    expect(result.points[0]).toMatchObject({ value: 25, tier: 'Tier2', definitionId: 'example.lab.qz-a' });
    expect(read({ code: { coding: [coding, local] } })).toEqual(result);
    expect(read({ code: { coding: [local] } }).points).toHaveLength(0);
    expect(read({ code: { coding: [{ ...coding, version: '2027' }] } }).issues.version).toBe(1);
    expect(read({ method: undefined }).issues.method).toBe(1);
    expect(read({ status: 'entered-in-error' }).issues.source_status).toBe(1);
    expect(read({ specimen: { display: 'other' } }).issues.specimen).toBe(1);
    expect(read({ valueQuantity: { ...obs.valueQuantity, comparator: '>' } }).points).toHaveLength(0);
  });
  it('requires a matching feature domain, method, sample and scale', () => {
    const feature = {
      feature_domain: 'protein_abundance', feature_id: 'FixtureQZ', sample_type: 'fixture-sample',
      numeric_value: 9, unit_or_scale: 'a.u.', metadata_json: '{"method":"platform-a"}',
      collection_date: '2026-05-06', provenance_tier: 'Tier2',
    };
    expect(reader.feature(feature).points[0]).toMatchObject({ value: 9, rawUnit: 'a.u.', tier: 'Tier2' });
    expect(reader.feature({ ...feature, unit_or_scale: 'mg' }).issues.unit).toBe(1);
    expect(reader.feature({ ...feature, metadata_json: '{}' }).issues.method).toBe(1);
  });
  it('accepts only data with unambiguous bindings and compatible unit transformations', () => {
    expect(() => parseCatalog({ ...input, runtime: 'python' })).toThrow();
    expect(() => parseCatalog({ ...input, schema: 2 })).toThrow('upgrade_required');
    const def = input.definitions[0];
    const modified = (extra: object) => parseCatalog({ ...input, definitions: [...input.definitions, { ...def, ...extra }] });
    expect(() => modified({ id: 'different' })).toThrow(/Ambiguous/);
    expect(() => modified({ id: 'different', value: { ...def.value, allowedUnits: ['s', 'mg/dL'] } })).toThrow(/conversion/);
  });
});
