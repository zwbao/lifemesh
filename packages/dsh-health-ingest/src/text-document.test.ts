import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { dataPaths, ensureDataDirs } from '@lifemesh/dsh-health-core/host';
import { memorySecretStore, VaultService } from '@lifemesh/dsh-health-vault';
import { OmicsService } from '@lifemesh/dsh-health-omics';
import { IngestService, type PendingReview } from './service.ts';
import { decodeDocument, extractionInput, MAX_TEXT_BYTES } from './text-document.ts';

const pass = 'only-for-this-disposable-vault';
const profile = { displayName: 'Synthetic', relationship: 'self', biologicalSex: 'male', birthYear: 1982,
  defaultReferenceGenome: 'GRCh38', allowDemandMatching: false, allowAnonymousCount: false } as const;

describe('offline text evidence', () => {
  let root: string;
  let vault: VaultService;
  let omics: OmicsService;
  let ingest: IngestService;
  let id: string;
  const sidecar = { call: vi.fn().mockRejectedValue(new Error('no sidecar')) };
  const model = vi.fn().mockRejectedValue(new Error('no model'));
  const log = vi.fn();
  const importFile = async (name: string, data: string | Buffer) => {
    const file = path.join(root, name);
    await writeFile(file, data);
    try {
      return await ingest.ingestLocalPath(id, file);
    } finally {
      await rm(file);
    }
  };

  beforeEach(async () => {
    vi.clearAllMocks();
    vi.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('no network'));
    root = await mkdtemp(path.join(tmpdir(), 'lm-plain-'));
    const paths = dataPaths(root);
    await ensureDataDirs(paths);
    vault = new VaultService({ paths, autoLockMinutes: 0, secretStore: memorySecretStore() });
    const init = await vault.init(pass);
    await vault.confirmMnemonicChallenge(init.challengePositions.map(i => init.mnemonic24Words.split(' ')[i]!));
    id = (await vault.createProfile(profile)).profileId;
    omics = new OmicsService(vault, sidecar as never, paths);
    vi.spyOn(omics, 'openLoopbackRangeUrl').mockRejectedValue(new Error('no sockets'));
    ingest = new IngestService(vault, omics, sidecar as never, { extractor: model, logger: { warn: log, info: log, error: log } });
  });

  afterEach(async () => {
    try {
      expect(fetch).not.toHaveBeenCalled();
      expect(model).not.toHaveBeenCalled();
    } finally {
      vi.restoreAllMocks();
      try {
        await omics?.dispose();
        await vault?.lock();
      } finally {
        if (root) await rm(root, { recursive: true, force: true, maxRetries: 5 });
      }
    }
  });

  it('keeps narrative originals independently of indexing and pages from vault bytes only', async () => {
    const raw = 'a'.repeat(8191) + '🌿\r\n睡眠 · <script>private-marker</script>\r\n' + 'б'.repeat(9900);
    const variants = [
      ['one.txt', 'utf-8', Buffer.from('\ufeff' + raw)],
      ['two.md', 'utf-16le', Buffer.from('\ufeff' + raw, 'utf16le')],
      ['three.text', 'utf-16be', Buffer.from('\ufeff' + raw, 'utf16le').swap16()],
    ] as const;
    for (const [name, encoding, data] of variants) {
      const result = await importFile(name, data);
      expect(result).toMatchObject({ status: 'committed', archiveOnly: true });
      const job = (await ingest.getJob(result.jobId))!;
      const manifest = await vault.getBlobManifest(job.blobId!);
      expect(manifest).toMatchObject({ originalFilename: name, mimeType: 'text/plain', profileId: id, backupTier: 'local_only' });
      expect(job.pendingReview).toMatchObject({ kind: 'archive', reason: 'no_measurements', textDocument: { encoding, bytes: data.length } });
      expect(JSON.stringify(job)).not.toContain('private-marker');
      let combined = '';
      let pages = 1;
      for (let i = 1; i <= pages; i++) {
        const part = await ingest.previewDocument(id, job.jobId, i);
        if (!('text' in part)) throw new Error('expected a text page');
        expect(part).toMatchObject({ encoding, page: i, firstCharacter: [...combined].length + 1, characters: [...raw].length });
        expect(part.text.length).toBeLessThanOrEqual(8192);
        expect(part.text.isWellFormed()).toBe(true);
        combined += part.text;
        expect(part.lastCharacter).toBe([...combined].length);
        pages = part.pages;
      }
      expect(pages).toBeGreaterThan(1);
      expect(combined).toBe(raw);
      await expect(ingest.previewDocument(id, job.jobId, pages + 1)).rejects.toMatchObject({ code: 'invalid_preview' });
      await expect(ingest.previewPdf(id, job.jobId, 1)).rejects.toMatchObject({ code: 'document_unavailable' });
      await expect(ingest.locatePdf(id, job.jobId, 'private', 1)).rejects.toMatchObject({ code: 'document_unavailable' });
      expect(Buffer.from(await omics.readBlobBytes(job.blobId!))).toEqual(data);
      expect(await importFile(name, data)).toMatchObject({ jobId: job.jobId, archiveOnly: true, duplicate: true });
    }
    expect(omics.openLoopbackRangeUrl).not.toHaveBeenCalled();
    expect(sidecar.call).not.toHaveBeenCalled();
    expect(JSON.stringify(log.mock.calls)).not.toContain('private-marker');
    expect(await vault.countFhirResources(id, ['Observation'])).toBe(0);
    expect(await vault.importFacts(id)).toMatchObject({ files: { encryptedOriginals: 3, archivedOnly: 3 } });
  });

  it('routes sensor words in a note to human review with a verifiable source, without institutional trust', async () => {
    const raw = 'Synthetic Hospital · sleep\nReport number: ABCD\n'.padEnd(8191, 'z') + '\nCollected: 2024-06-14\nGlucose 5.1 mmol/L\nDiagnosis: synthetic\n';
    const result = await importFile('note.txt', raw);
    expect(result.status).toBe('awaiting_user_review');
    const job = (await ingest.getJob(result.jobId))!;
    const pending = job.pendingReview as unknown as PendingReview;
    expect(pending).toMatchObject({ autoCommitted: 0, provenanceTier: 'Tier3', textDocument: { pages: 2 } });
    const observation = pending.drafts.find(d => d.resourceType === 'Observation')!;
    expect(observation.fields[0]?.page).toBe(2);
    expect(await ingest.previewDocument(id, job.jobId, 2)).toMatchObject({ text: expect.stringContaining('Glucose 5.1') });
    expect(await vault.countFhirResources(id, ['Observation'])).toBe(0);
    expect(await importFile('copy.md', raw)).toMatchObject({ duplicate: true, jobId: job.jobId });
    await ingest.commitPendingReview(job.jobId, [{ id: observation.id }]);
    const points = (await vault.queryLabsTrend({ profileId: id, includeSource: true })).flatMap(s => s.points);
    expect(points).toMatchObject([{ valueNumeric: 5.1, localJobId: job.jobId, provenanceTier: 'Tier3' }]);
    const ordinary = await vault.queryLabsTrend({ profileId: id });
    expect(ordinary[0]?.points[0]).not.toHaveProperty('localJobId');
    expect(omics.openLoopbackRangeUrl).not.toHaveBeenCalled();
    expect(sidecar.call).not.toHaveBeenCalled();
  });

  it('keeps malformed, binary, empty, and over-budget files without a partial parse', async () => {
    const read = vi.spyOn(omics, 'readBlobBytes');
    const bad = [
      ['bad.txt', Buffer.from([0x61, 0xC3]), 'text_encoding'],
      ['odd.md', Buffer.from([0xFF, 0xFE, 0x61]), 'text_encoding'],
      ['binary.text', Buffer.from('A\0B'), 'text_encoding'],
      ['blank.md', Buffer.from(' \r\n'), 'text_empty'],
      ['large.txt', Buffer.alloc(MAX_TEXT_BYTES + 1, 65), 'text_size'],
      ['many.txt', Buffer.from('Diagnosis: skip\n' + 'line\n'.repeat(5000)), 'text_parse_limit'],
    ] as const;
    for (const [name, data, reason] of bad) {
      const result = await importFile(name, data);
      expect(result.archiveOnly).toBe(true);
      const job = (await ingest.getJob(result.jobId))!;
      expect(job.pendingReview).toMatchObject({ kind: 'archive', reason, textDocument: { bytes: data.length } });
      if (reason === 'text_encoding' || reason === 'text_size') {
        await expect(ingest.previewDocument(id, job.jobId, 1)).rejects.toMatchObject({ code: 'invalid_preview' });
      }
      if (reason === 'text_size') expect(read.mock.calls.some(([blob]) => blob === job.blobId)).toBe(false);
      if (reason === 'text_parse_limit') expect(await ingest.previewDocument(id, job.jobId, 1)).toHaveProperty('text');
    }
    expect(sidecar.call).not.toHaveBeenCalled();
    expect(omics.openLoopbackRangeUrl).not.toHaveBeenCalled();
    expect(await ingest.listPendingReviews(id)).toHaveLength(0);
  });

  it('rejects mismatched jobs, attachments, manifests and stale unlock sessions', async () => {
    const { jobId } = await importFile('note.md', 'local evidence');
    const other = (await vault.createProfile({ ...profile, relationship: 'spouse' })).profileId;
    const job = (await ingest.getJob(jobId))!;
    const blob = (await vault.getBlobManifest(job.blobId!))!;
    const read = omics.readBlobBytes.bind(omics);
    const calls = vi.spyOn(omics, 'readBlobBytes');
    const view = () => ingest.previewDocument(id, jobId, 1);
    await expect(ingest.previewDocument(other, jobId, 1)).rejects.toThrow();
    vault.setActiveProfileId(other);
    await expect(ingest.previewDocument(other, jobId, 1)).rejects.toThrow();
    vault.setActiveProfileId(id);
    for (const attrs of [{ profileId: other }, { category: 'research_artifact' as const }, { blobId: 'unrelated' }]) {
      vi.spyOn(vault, 'getBlobManifest').mockResolvedValueOnce({ ...blob, ...attrs });
      await expect(view()).rejects.toMatchObject({ code: 'document_unavailable' });
    }
    const attachment = await vault.createIngestionJob({ profileId: id, pipelineType: 'archive', blobId: job.blobId });
    await expect(ingest.previewDocument(id, attachment.jobId, 1)).rejects.toThrow();
    const unready = await vault.createIngestionJob({ profileId: id, pipelineType: 'pdf_ocr_fhir', blobId: job.blobId });
    await expect(ingest.previewDocument(id, unready.jobId, 1)).rejects.toThrow();
    expect(calls).not.toHaveBeenCalled();
    calls.mockResolvedValueOnce(Buffer.from('other evidence'));
    await expect(view()).rejects.toMatchObject({ code: 'document_unavailable' });
    calls.mockImplementationOnce(async (...args) => {
      const value = await read(...args);
      vault.setActiveProfileId(other);
      return value;
    });
    await expect(view()).rejects.toMatchObject({ code: 'profile_changed' });
    vault.setActiveProfileId(id);
    calls.mockImplementationOnce(async (...args) => {
      const value = await read(...args);
      vault.setActiveProfileId(other);
      vault.setActiveProfileId(id);
      return value;
    });
    await expect(view()).rejects.toMatchObject({ code: 'profile_changed' });
    calls.mockImplementationOnce(async (...args) => {
      const value = await read(...args);
      await vault.lock();
      await vault.unlock(pass);
      return value;
    });
    await expect(view()).rejects.toMatchObject({ code: 'profile_changed' });
    await vault.lock();
    await expect(view()).rejects.toThrow();
  });

  it('suppresses untrusted parser errors in the job, progress and log', async () => {
    vi.spyOn(omics, 'readBlobBytes').mockRejectedValueOnce(new Error('SYNTHETIC_PRIVATE_MARKER'));
    const progress = vi.fn();
    ingest.onProgress(progress);
    const result = await importFile('failed.txt', 'SYNTHETIC_PRIVATE_MARKER');
    expect(result.status).toBe('failed');
    const job = await ingest.getJob(result.jobId);
    expect(JSON.stringify([job, progress.mock.calls, log.mock.calls])).not.toContain('SYNTHETIC_PRIVATE_MARKER');
    expect(await ingest.previewDocument(id, result.jobId, 1)).toMatchObject({ text: 'SYNTHETIC_PRIVATE_MARKER' });
  });

  it('uses the existing PDF flow with a synthetic sidecar and disposes both handles', async () => {
    const dispose = vi.fn();
    vi.mocked(omics.openLoopbackRangeUrl).mockResolvedValue({ url: 'unused', bearerToken: 'unused', dispose });
    sidecar.call.mockResolvedValueOnce({ text: 'unstructured', blocks: [], tables: [], pages: 1 })
      .mockResolvedValueOnce({ signed: false })
      .mockResolvedValueOnce({ page: 1, pages: 1, png: 'iVBORw0KGgo', extra: 'ignored' });
    const result = await importFile('file.pdf', '%PDF-1.7\n');
    expect(await ingest.previewDocument(id, result.jobId, 1)).toEqual({ page: 1, pages: 1, png: 'iVBORw0KGgo' });
    expect(dispose).toHaveBeenCalledTimes(2);
  });
});

it('never treats fragments of overlong lines as observations', () => {
  const raw = 'x'.repeat(8192) + 'Glucose 5.1 mmol/L\n';
  const body = extractionInput(decodeDocument(Buffer.from(raw))!)!;
  expect(body.blocks.every(block => !block.text.includes('Glucose'))).toBe(true);
  expect(body.text).toBe(raw);
});
