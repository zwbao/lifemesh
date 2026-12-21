import Database from 'better-sqlite3-multiple-ciphers';
import { afterEach, describe, expect, it } from 'vitest';
import type { WearableSampleInput, WearableWriteReceipt } from '@lifemesh/dsh-health-core/contracts';
import { VAULT_STATEMENTS } from '../schema.ts';
import type { VaultDatabase } from '../database.ts';
import { insertWearableSamples, inventory, queryWearables, queryWearableSeries } from './wearables.ts';

const open: VaultDatabase[] = [];
afterEach(() => { for (const db of open.splice(0)) db.close(); });

const source = { blobId: 'b', jobId: 'j', sourceSha256: 'a'.repeat(64), reader: 'csv/2' } as const;
const time = '2023-11-02T05:32:04.125Z';
const metricType = 'heart_rate';
const query = { profileId: 'p', metricType } as const;

function fixture() {
  const db = new Database(':memory:');
  open.push(db);
  db.pragma('foreign_keys=ON');
  db.pragma('temp_store=MEMORY');
  for (const statement of VAULT_STATEMENTS) if (!/^PRAGMA\b|USING vec0\b/i.test(statement)) db.exec(statement);
  db.exec(`INSERT INTO profiles(profile_id,display_name,relationship,created_at,updated_at)
    VALUES('p','P','self','',''), ('q','Q','other','','')`);
  db.prepare(`INSERT INTO raw_blob_manifests
    (blob_id,profile_id,original_filename,mime_type,category,plaintext_sha256,plaintext_size_bytes,
     encrypted_rel_path,total_chunks,cipher_suite,created_at)
    VALUES('b','p','sensor.csv','text/csv','wearable_export',?,120,'fake',1,'XChaCha20-Poly1305','')`).run(source.sourceSha256);
  db.exec(`INSERT INTO ingestion_jobs(job_id,profile_id,blob_id,pipeline_type,status,created_at)
    VALUES('j','p','b','wearable_csv','parsing','')`);
  return db;
}

function commit(db: VaultDatabase) {
  db.prepare("UPDATE ingestion_jobs SET status='committed', completed_at='2024-01-01', pending_review_json=? WHERE job_id='j'")
    .run(JSON.stringify({ reader: source.reader, sourceSha256: source.sourceSha256 }));
}

function sample(recordIndex: number, overrides: Partial<WearableSampleInput> = {}): WearableSampleInput {
  return {
    metricType, recordedAt: time, sourceDevice: 'sensor', unit: '/min', valueNum: 73, windowSeconds: 0.125,
    evidence: [{ recordIndex, columnIndex: 2, deviceKnown: true, timePrecision: 'millisecond', utcOffset: 'Z' }],
    ...overrides,
  };
}

function write(db: VaultDatabase, rows: WearableSampleInput[]) {
  let result: WearableWriteReceipt | undefined;
  const added = insertWearableSamples(db, 'p', rows, { countNew: true, source, onReceipt: r => { result = r; } });
  expect(added).toBe(result?.added);
  expect(result!.added + result!.merged + result!.conflicted).toBe(rows.length);
  return result;
}

describe('wearable evidence projection', () => {
  const rows = [
    sample(1), sample(2, { recordedAt: '2023-11-02T13:32:04.125+08:00' }),
    sample(3, { valueNum: 74 }), sample(4, { windowSeconds: 1.625 }),
    sample(5, { qualityScore: 0.25 }), sample(6, { sourceDevice: 'other' }),
  ];
  for (const order of [rows, [...rows].reverse(), [...rows.slice(2), ...rows.slice(0, 2)]]) {
    it('conserves variants and evidence in order ' + order.map(r => r.evidence![0]!.recordIndex).join(','), () => {
      const db = fixture();
      expect(write(db, order)).toEqual({ added: 1, merged: 0, conflicted: 5, withdrawn: 0 });
      expect(write(db, [...order].reverse())).toEqual({ added: 0, merged: 1, conflicted: 5, withdrawn: 0 });
      commit(db);
      expect(db.prepare('SELECT count(*) AS n FROM lm_wearable_conflicts_v1').get()).toEqual({ n: 4 });
      expect(db.prepare(`SELECT e.record_index AS row, c.value_num AS v, c.window_seconds AS w, c.quality_score AS q
        FROM lm_wearable_evidence_v1 e JOIN lm_wearable_conflicts_v1 c USING(conflict_id) ORDER BY 1`).all()).toEqual([
          { row: 1, v: 73, w: 0.125, q: null }, { row: 2, v: 73, w: 0.125, q: null },
          { row: 3, v: 74, w: 0.125, q: null }, { row: 4, v: 73, w: 1.625, q: null },
          { row: 5, v: 73, w: 0.125, q: 0.25 },
        ]);
      expect(db.prepare('SELECT record_index, time_precision, quality_score FROM lm_wearable_observations_v1').all())
        .toEqual([{ record_index: 6, time_precision: 'millisecond', quality_score: null }]);
      expect(queryWearableSeries(db, query)).toMatchObject([{ sourceDevice: 'other', valueNum: 73 }]);
      expect(queryWearables(db, { profileId: 'p', metrics: [metricType], granularity: 'daily' }))
        .toMatchObject([{ sourceDevice: 'other', count: 1, mean: 73 }]);
      expect(inventory(db, 'p')).toEqual([{ metric: metricType, count: 1, latest: time }]);
      expect(db.pragma('foreign_key_check')).toEqual([]);
    });
  }

  it('handles an exact copy followed by conflict in another batch, and refuses older overwriting writers', () => {
    const db = fixture();
    expect(write(db, rows.slice(0, 1))).toMatchObject({ added: 1 });
    expect(() => db.exec('UPDATE wearable_timeseries SET value_num = 48')).toThrow(/compatible writer/);
    expect(write(db, rows.slice(1, 3))).toEqual({ added: 0, merged: 0, conflicted: 2, withdrawn: 1 });
    expect(() => db.prepare(`INSERT INTO wearable_timeseries(profile_id,metric_type,recorded_at,source_device,value_num,unit)
      VALUES('p','heart_rate',?,'sensor',73,'/min')`).run(time)).toThrow(/compatible writer/);
    expect(queryWearableSeries(db, query)).toEqual([]);
    expect(db.prepare('SELECT count(*) AS n FROM lm_wearable_evidence_v1 WHERE conflict_id IS NOT NULL').get()).toEqual({ n: 3 });
    expect(insertWearableSamples(db, 'q', [sample(20)])).toBe(1);
    expect(queryWearableSeries(db, { ...query, profileId: 'q' })).toHaveLength(1);
  });

  it('preserves unproven legacy values on collision and rolls back the entire batch on invalid input', () => {
    const db = fixture();
    db.prepare(`INSERT INTO wearable_timeseries(profile_id,metric_type,recorded_at,source_device,value_num,unit)
      VALUES('p','heart_rate',?,'sensor',58,'/min')`).run(time);
    expect(() => write(db, [sample(1), sample(2, { recordedAt: '2000-01-01' })])).toThrow();
    expect(queryWearableSeries(db, query)).toMatchObject([{ valueNum: 58 }]);
    expect(write(db, [sample(1)])).toMatchObject({ added: 0, conflicted: 1, withdrawn: 1 });
    expect(db.prepare('SELECT value_num FROM lm_wearable_conflicts_v1 ORDER BY 1').all()).toEqual([{ value_num: 58 }, { value_num: 73 }]);
    expect(inventory(db, 'p')).toEqual([]);
    expect(db.prepare('SELECT * FROM lm_wearable_observations_v1').all()).toEqual([]);
  });

  it('fails closed on cross-profile, missing, changed, uncommitted, discarded or superseded source evidence', () => {
    const db = fixture();
    expect(() => insertWearableSamples(db, 'q', [sample(1)], { source })).toThrow(/invalid wearable source/);
    expect(() => write(db, [sample(1, { evidence: [] })])).toThrow(/missing wearable evidence/);
    write(db, [sample(1), sample(2)]);
    expect(() => write(db, [sample(1, { valueNum: 79 })])).toThrow(/changed on replay/);
    const read = () => db.prepare('SELECT record_index, source_sha256 FROM lm_wearable_observations_v1 ORDER BY 1').all();
    expect(read()).toEqual([]);
    db.exec("UPDATE ingestion_jobs SET status='failed'");
    expect(read()).toEqual([]);
    commit(db);
    expect(read()).toEqual([1, 2].map(record_index => ({ record_index, source_sha256: source.sourceSha256 })));
    expect(queryWearableSeries(db, query)).toHaveLength(1);
    db.exec("UPDATE ingestion_jobs SET pending_review_json=json_set(pending_review_json,'$.discarded',1)");
    expect(read()).toEqual([]);
    commit(db);
    db.exec("UPDATE raw_blob_manifests SET plaintext_sha256='wrong'");
    expect(read()).toEqual([]);
    db.prepare('UPDATE raw_blob_manifests SET plaintext_sha256=?').run(source.sourceSha256);
    expect(read()).toHaveLength(2);
    db.exec('DELETE FROM ingestion_jobs; DELETE FROM raw_blob_manifests');
    expect(read()).toEqual([]);
    expect(db.pragma('foreign_key_check')).toEqual([]);
  });

  it('normalizes bounds, intersects alternate scopes, and keeps devices separate in a shared bucket', () => {
    const db = fixture();
    insertWearableSamples(db, 'p', [
      sample(1), sample(2, { sourceDevice: 'other', valueNum: 59 }),
      sample(3, { recordedAt: '2023-11-02T05:32:04.126Z' }),
    ]);
    const range = { dateFrom: '2023-11-02T13:32:04.125+08:00', dateTo: '2023-11-02T05:32:04.126Z' };
    const day = queryWearables(db, { ...range, profileId: 'p', metrics: [metricType], granularity: 'daily' });
    expect(day.map(g => [g.sourceDevice, g.mean])).toEqual([['other', 59], ['sensor', 73]]);
    expect(queryWearableSeries(db, { ...query, ...range })).toHaveLength(2);
    const overlapping = { ...query, dateFrom: range.dateFrom, from: '2023-11-02T05:32:04Z', to: range.dateTo };
    expect(queryWearableSeries(db, overlapping)).toHaveLength(2);
    expect(() => queryWearableSeries(db, { ...query, dateTo: 'bad' })).toThrow(RangeError);
    expect(() => queryWearableSeries(db, { ...query, dateFrom: time, dateTo: time })).toThrow(RangeError);
  });
});
