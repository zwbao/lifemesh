import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { expect, it, vi } from 'vitest';
import type { RecordedSleepInterval } from '@lifemesh/dsh-health-core/contracts';
import { parseAppleHealthExport, parseAppleHealthStream, readAppleSleep } from './apple-health.ts';
import { listZipEntries, streamZipEntry } from './hint.ts';
import { IngestService } from './service.ts';

const hr = '<Record type="HKQuantityTypeIdentifierHeartRate" sourceName="合成 &amp; 表" unit="count/min" startDate="2026-01-19 08:00:00 +0800" value="72"/>';
const sleep = '<Record type="HKCategoryTypeIdentifierSleepAnalysis" sourceName="钟" startDate="2026-01-18 23:30:00 +0800" endDate="2026-01-19 00:30:00 +0800" value="HKCategoryValueSleepAnalysisAsleepCore"/>';
const fixture = (padding = '') => Buffer.from(['<HealthData>', hr, padding, sleep, '<Record type="unmapped"/>', hr, hr.replace('72', '999'), '</HealthData>'].join('\n'));
const now = new Date('2026-01-20T00:00:00Z');

it('retains order, per-record evidence, sleep, duplicate and truncation semantics at arbitrary UTF-8/tag splits', async () => {
  const xml = fixture();
  for (const maxSamples of [2, 100]) {
    const referenceSleep: RecordedSleepInterval[] = [];
    const reference = parseAppleHealthExport(xml, { now, maxSamples, sleep: referenceSleep });
    expect(reference.qc).toMatchObject({ recordsSeen: 5, unmapped: 1, truncated: maxSamples === 2 });
    if (maxSamples === 100) {
      expect(reference.qc).toMatchObject({ rejected: 1, duplicates: 1 });
      expect(reference.samples.find(s => s.metricType === 'heart_rate')?.evidence?.map(e => e.recordIndex)).toEqual([1, 4]);
    }
    expect(referenceSleep).toHaveLength(1);
    for (const size of [1, 7, 52, 257, 4096]) {
      function* chunks() {
        for (let i = 0; i < xml.length; i += size) yield xml.subarray(i, i + size);
      }
      const intervals: RecordedSleepInterval[] = [];
      expect(await parseAppleHealthStream(chunks(), { now, maxSamples, sleep: intervals })).toEqual(reference);
      expect(intervals).toEqual(referenceSleep);
    }
  }
  async function* interrupted() {
    yield xml;
    throw new Error('incomplete stream');
  }
  await expect(parseAppleHealthStream(interrupted())).rejects.toThrow('incomplete stream');
});

it('streams both stored and deflated exports and rejects size, CRC and session changes before publication', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'lm-apple-zip-'));
  try {
    const xml = fixture(' '.repeat(5 * 1024 ** 2));
    await writeFile(path.join(root, 'export.xml'), xml);
    for (const level of ['0', '6']) {
      await promisify(execFile)('zip', ['-q', '-' + level, level + '.zip', 'export.xml'], { cwd: root });
      const data = await readFile(path.join(root, level + '.zip'));
      const entry = listZipEntries(data)[0]!;
      const chunks = () => streamZipEntry(data, entry, () => {});
      const sizes: number[] = [];
      for await (const part of chunks()) sizes.push(part.byteLength);
      expect(Math.max(...sizes)).toBeLessThan(1024 ** 2);
      expect(await parseAppleHealthStream(chunks(), { now })).toEqual(parseAppleHealthExport(xml, { now }));
      expect(await readAppleSleep(chunks(), now.getTime())).toHaveLength(1);
      for (const bad of [{ crc32: entry.crc32! ^ 1 }, { uncompressedSize: xml.byteLength - 1 }, { uncompressedSize: xml.byteLength + 1 }]) {
        await expect(parseAppleHealthStream(streamZipEntry(data, { ...entry, ...bad }, () => {}))).rejects.toThrow();
      }
      await expect(parseAppleHealthStream(streamZipEntry(data, entry, () => { throw new Error('locked'); }))).rejects.toThrow('locked');
    }
  } finally { await rm(root, { recursive: true, force: true }); }
});

it('never writes sleep or wearable samples when the source digest or vault epoch changes', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'lm-apple-fail-'));
  try {
    const xml = fixture();
    const input = path.join(root, 'export.xml');
    await writeFile(input, xml);
    const vault = {
      isUnlocked: () => true, localSession: {},
      createIngestionJob: async () => ({ jobId: 'attempt' }), updateIngestionJob: vi.fn(),
      writeSleepIndex: vi.fn(), insertWearableSamples: vi.fn(),
    };
    let digest = '0'.repeat(64);
    const omics = { storeEncryptedBlob: async () => ({ blobId: 'stored', plaintextSha256: digest, plaintextSizeBytes: xml.length }) };
    const ingest = new IngestService(vault as never, omics as never, {} as never);
    expect(await ingest.ingestLocalPath('test', input, 'auto')).toMatchObject({ status: 'failed' });
    expect(vault.updateIngestionJob).toHaveBeenCalledWith('attempt', expect.objectContaining({ errorMessage: expect.stringContaining('文件在读取期间发生变化') }));
    digest = createHash('sha256').update(xml).digest('hex');
    ingest.onProgress(p => { if (p.progressPct === 60) vault.localSession = {}; });
    expect(await ingest.ingestLocalPath('test', input, 'auto')).toMatchObject({ status: 'failed' });
    expect(vault.updateIngestionJob).toHaveBeenCalledWith('attempt', expect.objectContaining({ errorMessage: expect.stringContaining('档案已切换') }));
    expect(vault.writeSleepIndex).not.toHaveBeenCalled();
    expect(vault.insertWearableSamples).not.toHaveBeenCalled();
  } finally { await rm(root, { recursive: true, force: true }); }
});
