/** Synthetic sources only. Exercise production triggers, projections and rollback in memory. */
import Database from 'better-sqlite3-multiple-ciphers';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { parseCatalog } from '@lifemesh/dsh-health-core/catalog';
import type { CatalogStatus, MeasurementQuery } from '@lifemesh/dsh-health-core/contracts';
import { SYSTEMS, type FhirResource } from '@lifemesh/dsh-health-core/util';
import type { VaultDatabase } from './database.ts';
import { VAULT_STATEMENTS } from './schema.ts';
import { installMeasurementSchema } from './catalog/schema.ts';
import { ProjectionWriter, projectionCurrent } from './catalog/projections.ts';
import { queryMeasurements } from './catalog/query.ts';
import { observationIndexRows } from './indexer.ts';
import { deleteFhirResource, queryFhirResources, upsertFhirResource } from './repos/fhir.ts';
import { labSnapshot } from './repos/lab-series.ts';

const profileId = 'fixture';
const start = '2028-02-29T06:45:17.032Z';
const later = '2028-02-29T06:45:17.033Z';
const coding = { system: SYSTEMS.loinc, code: '1751-7' };
const sampleCoding = { system: 'urn:fixture:type', code: 'fluid' };
const quantity = (value: number, code = 'g/L') => ({ value, system: SYSTEMS.ucum, code });
const subject = { reference: 'Patient/fixture' };
const obs = (id: string, value: number, patch: object = {}): FhirResource => ({
  resourceType: 'Observation', id, subject, status: 'final', code: { coding: [coding] },
  effectiveDateTime: start, valueQuantity: quantity(value), ...patch,
});
const release = parseCatalog({
  schema: 1, channel: 'synthetic', version: 9, minReader: 1, issuedAt: '2021-04-01T12:00:00Z', expiresAt: '2090-01-01T00:00:00Z',
  review: { reference: 'test', summary: 'Synthetic' }, withdrawn: [],
  definitions: [
    { id: 'lab.one', revision: 1, kind: 'lab', labels: { en: 'One' }, method: 'one',
      sources: [{ type: 'fhir', coding }, { type: 'table', delimiter: ';', column: 'sample', time: 'clock', unitColumn: 'scale', decimal: ',' }],
      value: { type: 'quantity', unit: 'g/L', allowedUnits: ['g/L', 'g/dL'] } },
    { id: 'lab.two', revision: 1, kind: 'lab', labels: { en: 'Two' }, method: 'two', specimen: 'fluid',
      sources: [{ type: 'fhir', coding, specimenCoding: sampleCoding }],
      value: { type: 'quantity', unit: 'g/L', allowedUnits: ['g/L'] } },
  ],
});
const status: CatalogStatus = { version: 9, channel: 'synthetic', configured: true, definitions: 2, reader: 1, autoUpdate: false, canToggle: false };
let db: VaultDatabase;
let writer: ProjectionWriter;
const project = () => db.transaction(() => writer.batch()).immediate();
const put = (resource: FhirResource, attestationId = 'a') =>
  upsertFhirResource(db, { resource, profileId, attestationId, tier: 'Tier3' });
const snapshot = () => db.transaction(() => labSnapshot(db, { profileId }))();
const catalog = (scope: Partial<MeasurementQuery> = {}) => queryMeasurements(db, { profileId, ...scope }, status, release);
const index = (patch: object) => observationIndexRows(obs('r', 52, patch), { profileId, resourceUid: 'r', sex: 'female' });

beforeEach(() => {
  db = new Database(':memory:');
  db.pragma('foreign_keys=ON');
  db.pragma('temp_store=MEMORY');
  for (const sql of VAULT_STATEMENTS) if (!/^PRAGMA\b|USING vec0\b/i.test(sql)) db.exec(sql);
  db.exec('CREATE TABLE IF NOT EXISTS vault_embeddings(chunk_uid TEXT PRIMARY KEY)');
  installMeasurementSchema(db);
  db.prepare("INSERT INTO profiles(profile_id,display_name,relationship,created_at,updated_at) VALUES(?,?,'other',?,?)")
    .run(profileId, 'Synthetic', start, start);
  for (const institution of ['a', 'b']) {
    db.prepare("INSERT INTO provenance_attestations(attestation_id,profile_id,provenance_tier,verification_method,issuer_name,verified_at) VALUES(?,?,'Tier3','self_reported_manual',?,?)")
      .run(institution, profileId, 'Lab ' + institution, start);
  }
  db.prepare("INSERT INTO lm_catalog_releases(version,digest,signed) VALUES(9,'test','test')").run();
  put({resourceType: 'Patient', id: 'fixture'});
  writer = new ProjectionWriter(db, release);
});
afterEach(() => db.close());

describe('clinical eligibility', () => {
  it('keeps observations without a shared source or a known unit out of a single trend', () => {
    db.exec("UPDATE provenance_attestations SET issuer_name=NULL");
    for (const [i,date] of [start,later].entries()) {
      put(obs('unattributed-'+i,12+i,{effectiveDateTime:date}),i?'b':'a');
      put(obs('unknown-'+i,3.2+i/10,{effectiveDateTime:date,meta:{source:'urn:fixture:lab'},
        code:{coding:[{system:'http://loinc.org',code:'13457-7'}]},valueQuantity:quantity(3.2+i/10,'mmol/L')}));
    }
    expect(snapshot().series.map(s=>s.points.length)).toEqual([1,1,1,1]);
    expect(snapshot().series.filter(s=>s.loincCode==='13457-7').every(s=>s.unitUnverified)).toBe(true);
  });

  it('keeps endpoints separate and checks applicability, invalid metadata and unsupported units', () => {
    const mixed = index({ referenceRange: [{ low: quantity(35000, 'mg/L'), high: { value: 5.5, unit: 'g/dL' } }] });
    expect(mixed[0]).toMatchObject({ refRangeLow: 35, refRangeHigh: 55, interpretationFlag: 'N' });
    for (const band of [
      { low: quantity(30), high: quantity(4) }, { high: quantity(4, 's') },
      { low: { value: 7 }, high: quantity(75) }, { high: { ...quantity(40), comparator: '<' } },
      { low: quantity(50), appliesTo: [{ text: 'Male' }] }, { low: quantity(50), age: { low: { value: 65 } } },
    ]) {
      const point = index({ referenceRange: [band] })[0]!;
      expect([point.refRangeLow, point.refRangeHigh, point.interpretationFlag]).toEqual([undefined, undefined, undefined]);
    }
    for (const patch of [
      { status: 'preliminary' }, { status: 'cancelled' }, { modifierExtension: [{}] }, { dataAbsentReason: {} },
      { valueRange: { low: quantity(17) } }, { code: { coding: [coding, { ...coding, code: '2885-2' }] } },
      { valueQuantity: { ...quantity(13), unit: 'mg/dL' } }, { valueQuantity: { ...quantity(13), comparator: '<=' } },
      { valueQuantity: quantity(13, 'Mg/L') }, { valueQuantity: undefined, valueString: '≤ 16 g/L' },
      { effectiveDateTime: undefined, issued: start, meta: { lastUpdated: start } },
      { effectiveDateTime: undefined, effectivePeriod: { start, end: later } }, { effectiveInstant: later },
    ]) expect(index(patch).filter(row => row.valueNumeric !== undefined)).toEqual([]);
  });

  it('replays originals over a stale rounded index and keeps calendar dates out of instant windows', () => {
    put(obs('early', 32.11));
    put(obs('late', 32.12, { effectiveDateTime: later }));
    put(obs('day', 28, { effectiveDateTime: '2028-02-29' }));
    db.exec("UPDATE clinical_observations_idx SET value_numeric=32, observed_at='2028-02-29T06:45:17.000Z'");
    const read = labSnapshot(db, { profileId, dateFrom: '2028-02-29T20:45:17.032+14:00', dateTo: later });
    expect(read.series[0]!.points.map(p => p.valueNumeric)).toEqual([32.11]);
    expect(snapshot().series.map(s => s.points.length).sort()).toEqual([1, 2]);
    expect(() => labSnapshot(db, { profileId, dateFrom: '2028-02-30' })).toThrow();
    expect(() => queryFhirResources(db, { profileId: '' })).toThrow();
  });

  it('an ambiguous external id stays out until a correction, even with a replay and a changed clock', () => {
    const one = obs('same', 35);
    const two = obs('same', 37, { effectiveDateTime: later });
    put(one);
    project();
    put(two);
    put(one);
    project();
    expect(snapshot().series).toEqual([]);
    expect(snapshot().conflicts).toHaveLength(1);
    expect(catalog().series).toEqual([]);
    expect(queryFhirResources(db, {profileId, resourceTypes: ['Observation']})).toHaveLength(2);
    put({ ...two, status: 'corrected' });
    put(one);
    project();
    expect(snapshot().series[0]?.points.map(p => p.valueNumeric)).toEqual([37]);
    expect(catalog().series[0]?.points.map(p => p.value)).toEqual([37]);
    put({ ...two, status: 'entered-in-error' });
    put(two);
    project();
    expect(snapshot().series).toEqual([]);
    expect(catalog().series).toEqual([]);
  });

  it('invalidates the remaining candidate when an ambiguous peer is deleted', () => {
    const removed = put(obs('id', 40));
    put(obs('id', 45));
    project();
    expect(catalog().series).toEqual([]);
    expect(deleteFhirResource(db, removed.resourceUid)).toBe(true);
    project();
    expect(catalog().series[0]?.points[0]?.value).toBe(45);
    expect(snapshot().series[0]?.points[0]?.valueNumeric).toBe(45);
    expect(db.prepare('SELECT value_numeric FROM clinical_observations_idx').get()).toMatchObject({value_numeric: 45});
  });

  it('separates institutions, method, version and device without disclosing context in series keys', () => {
    put(obs('shared', 41), 'a');
    put(obs('shared', 42), 'b');
    put(obs('method', 43, { method: { text: 'sensitive method' }, effectiveDateTime: later }));
    put(obs('device', 44, { device: { reference: 'Device/sensitive' }, effectiveDateTime: later }));
    put(obs('version', 45, { code: { coding: [{ ...coding, version: 'v2' }] }, effectiveDateTime: later }));
    const { series } = snapshot();
    expect(series).toHaveLength(5);
    expect(series.every(g => g.points.length === 1 && !g.key.includes('sensitive'))).toBe(true);
    put(obs('shared', 99, { status: 'cancelled' }), 'a');
    expect(snapshot().series.flatMap(s => s.points.map(p => p.valueNumeric)).sort()).toEqual([42, 43, 44, 45]);
  });

  it('keeps opaque revisions in upstream time order and isolates concurrent disagreements', () => {
    const old = obs('r', 40, { meta: { versionId: 'z', lastUpdated: start } });
    const latest = obs('r', 46, { meta: { versionId: 'a', lastUpdated: later } });
    put(latest);
    const archived = put(old);
    expect(put(old)).toMatchObject({ resourceUid: archived.resourceUid, unchanged: true });
    expect(snapshot().series[0]?.points[0]?.valueNumeric).toBe(46);
    put(obs('same-event', 47));
    put(obs('repeat', 46));
    project();
    expect(snapshot()).toMatchObject({ series: [], conflicts: [{ count: 1 }] });
    expect(catalog().issues).toContainEqual({reason: 'conflict', count: 1});
  });

  it('resolves late specimen arrival and retraction in both projections', () => {
    const specimen = { resourceType: 'Specimen', id: 's', status: 'available', subject, type: {coding: [sampleCoding]} };
    put(obs('dep', 44, {specimen: {reference: 'Specimen/s'}}));
    const count = () => db.prepare('SELECT count(*) AS n FROM clinical_observations_idx WHERE value_numeric IS NOT NULL').get();
    expect(count()).toMatchObject({n: 0});
    put(specimen, 'b'); // An identical relative reference from another issuer is not sufficient.
    project();
    expect(catalog().series).toEqual([]);
    expect(snapshot().series).toEqual([]);
    put(specimen);
    project();
    expect(count()).toMatchObject({n: 1});
    expect(catalog({definitionId: 'lab.two'}).series).toHaveLength(1);
    put({...specimen, status: 'entered-in-error'});
    project();
    expect(count()).toMatchObject({n: 0});
    expect(snapshot().series).toEqual([]);
    expect(catalog().series).toEqual([]);
  });
});

describe('derived catalog format', () => {
  it('restores the prior version on interruption, refusing stale values until replay commits', () => {
    put(obs('reading', 12.345));
    project();
    db.exec("UPDATE lm_projection_format SET format=1; UPDATE lm_measurement_points SET numeric_value=12");
    db.exec("CREATE TRIGGER stop_insert BEFORE INSERT ON lm_measurement_points BEGIN SELECT RAISE(ABORT,'injected failure'); END");
    expect(() => project()).toThrow('injected failure');
    expect(db.prepare('SELECT numeric_value FROM lm_measurement_points').get()).toMatchObject({ numeric_value: 12 });
    expect(projectionCurrent(db, 9)).toBe(false);
    expect(() => catalog()).toThrow('interrupted');
    db.exec('DROP TRIGGER stop_insert');
    expect(project().rebuilt).toBe(true);
    expect(catalog().series[0]?.points[0]?.value).toBe(12.345);
    expect(queryFhirResources(db, {profileId, resourceTypes: ['Observation']})).toHaveLength(1);
  });

  it('does not disclose unrelated filenames or conflicts through a scoped read', () => {
    db.prepare("INSERT INTO ingestion_jobs(job_id,profile_id,pipeline_type,status,created_at) VALUES('job',?,'test','queued',?)").run(profileId, start);
    db.prepare("INSERT INTO lm_measurement_tables(source_id,profile_id,digest,filename,original,job_id) VALUES('id',?,'x','PRIVATE.csv',?,'job')")
      .run(profileId, Buffer.from('sample;scale;clock\n1,40;g/L;' + start + '\n1,50;g/L;' + start));
    project();
    expect(catalog().issues).toContainEqual({reason: 'conflict', count: 1});
    expect(catalog({definitionId: 'lab.one'}).issues).toContainEqual({reason: 'conflict', count: 1});
    expect(catalog({definitionId: 'lab.two'})).toMatchObject({issues: [], sources: [], totalSources: 0});
    expect(catalog({from: later})).toMatchObject({issues: [], sources: [], totalSources: 0});
  });
});
