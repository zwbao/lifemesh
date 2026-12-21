/**
 * End-to-end: lab-report PDF and a photographed report → encrypted blob →
 * loopback range proxy → Python sidecar OCR (PyMuPDF / RapidOCR) → provenance
 * tier → FHIR drafts → confidence gate → review queue → vault. Needs the
 * sidecar venv; set LIFEMESH_SIDECAR_PYTHON to its interpreter to run.
 */
import { execFile } from 'node:child_process';
import { mkdtemp, readdir, readFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { dataPaths, ensureDataDirs } from '@lifemesh/dsh-health-core/host';
import { SidecarManager } from '@lifemesh/dsh-health-core/sidecar';
import { memorySecretStore, VaultService } from '@lifemesh/dsh-health-vault';
import { OmicsService } from '@lifemesh/dsh-health-omics';
import { IngestService } from './service.ts';

const PYTHON = process.env.LIFEMESH_SIDECAR_PYTHON;
const run = promisify(execFile);
const PASS = 'correct-horse-battery-staple';
const quiet = { debug() {}, info() {}, warn() {}, error() {} } as never;

// Renders a one-page laboratory report with a ruled result table (embedded text)
// and a 200 dpi photo of the same page, the two ways reports reach the vault.
const RENDER = `
import sys, pymupdf
pdf, png = sys.argv[1], sys.argv[2]
doc = pymupdf.open()
page = doc.new_page(width=595, height=842)
y = 60
def line(text, size=10, font="helv"):
    global y
    page.insert_text((50, y), text, fontname=font, fontsize=size)
    y += size + 8
line("Peking Union Medical College Hospital  Laboratory Report", 16)
line("报告单号: 2026012000123   Name: Zhang San   Sex: Male", 10, "china-s")
line("采样时间: 2026-01-18 07:32", 10, "china-s")
line("Department: Clinical Chemistry   Specimen: Serum   Referring Physician: Dr. Li")
y += 10
cols = [50, 240, 310, 390, 495]
headers = ["Item", "Result", "Unit", "Reference Range", "Flag"]
rows = [["Glucose GLU", "6.4", "mmol/L", "3.9-6.1", "H"],
        ["Creatinine Cr", "1.3", "mg/dL", "0.7-1.3", ""],
        ["Potassium K", "640", "mmol/L", "3.5-5.2", "H"],
        ["Total Cholesterol CHOL", "215", "mg/dL", "<5.2 mmol/L", ""]]
top = y - 8
page.draw_line((50, top), (545, top))
for i, h in enumerate(headers): page.insert_text((cols[i] + 4, y), h, fontname="helv", fontsize=10)
y += 16
page.draw_line((50, y - 6), (545, y - 6))
for r in rows:
    for i, c in enumerate(r): page.insert_text((cols[i] + 4, y), c, fontname="helv", fontsize=10)
    y += 16
    page.draw_line((50, y - 6), (545, y - 6))
for cx in cols + [545]: page.draw_line((cx, top), (cx, y - 6))
line("Tested by: Wang Wu   Reviewed by: Zhao Liu (MD)")
doc.save(pdf)
doc[0].get_pixmap(dpi=200).save(png)
scanned = pymupdf.open()
sheet = scanned.new_page(width=595, height=842)
sheet.insert_image(sheet.rect, filename=png)
assert not sheet.get_text()
scanned.save(pdf + '.scan.pdf')
`;

type Pending = { drafts: Array<{ id: string; label: string; fhirJson: Record<string, unknown> }>; provenanceTier: string; autoCommitted: number };

async function walkFiles(dir: string): Promise<string[]> {
  const out: string[] = [];
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...(await walkFiles(full)));
    else out.push(full);
  }
  return out;
}

describe.skipIf(!PYTHON)('ingest sidecar integration', () => {
  let root: string;
  let paths: ReturnType<typeof dataPaths>;
  let vault: VaultService;
  let manager: SidecarManager;
  let omics: OmicsService;
  let ingest: IngestService;
  let self: string;
  let spouse: string;
  let pdf: string;
  let photo: string;

  beforeAll(async () => {
    root = await mkdtemp(path.join(os.tmpdir(), 'lm-ingest-sidecar-'));
    paths = dataPaths(root);
    await ensureDataDirs(paths);
    vault = new VaultService({ paths, autoLockMinutes: 0, secretStore: memorySecretStore(), logger: quiet });
    const init = await vault.init(PASS);
    await vault.confirmMnemonicChallenge(init.challengePositions.map((pos) => init.mnemonic24Words.split(' ')[pos]!));
    self = (await vault.createProfile({ displayName: '本人', relationship: 'self', biologicalSex: 'male', birthYear: 1980, defaultReferenceGenome: 'GRCh38', allowDemandMatching: true, allowAnonymousCount: true })).profileId;
    spouse = (await vault.createProfile({ displayName: '配偶', relationship: 'spouse', biologicalSex: 'female', birthYear: 1982, defaultReferenceGenome: 'GRCh38', allowDemandMatching: false, allowAnonymousCount: true })).profileId;
    manager = new SidecarManager({ paths, python: PYTHON!, idleShutdownMs: 0, logger: quiet });
    omics = new OmicsService(vault, manager, paths);
    ingest = new IngestService(vault, omics, manager);
    pdf = path.join(root, 'lab-report.pdf');
    photo = path.join(root, 'lab-report.jpg');
    await run(PYTHON!, ['-I', '-W', 'ignore', '-c', RENDER, pdf, photo], { timeout: 120_000 });
  }, 180_000);

  afterAll(async () => {
    await omics?.dispose();
    await manager?.shutdown();
    await vault?.lock();
    if (root) await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  });

  it('runs a PDF lab report through OCR, provenance, the confidence gate and the review queue', async () => {
    const result = await ingest.ingestLocalPath(self, pdf, 'pdf');
    expect(result.status).toBe('awaiting_user_review');
    const job = (await ingest.getJob(result.jobId))!;
    const pending = job.pendingReview as unknown as Pending;
    // Locate against the encrypted original, without returning text or stable ids.
    expect(await ingest.locatePdf(self,result.jobId,'gluc ose',1)).toEqual({first:1,last:1,pages:1,matches:[1],unreadable:0});
    expect((await ingest.locatePdf(self,result.jobId,'采样时间',1)).matches).toEqual([1]);
    expect((await ingest.locatePdf(self,result.jobId,'absent phrase',1)).matches).toEqual([]);
    await expect(ingest.locatePdf(spouse,result.jobId,'glucose',1)).rejects.toThrow();
    await expect(ingest.locatePdf(self,result.jobId,' ',1)).rejects.toThrow();
    // Letterhead + report number + laboratory structure: corroborated original (Tier 2).
    expect(pending.provenanceTier).toBe('Tier2');
    // Three rows pass the 0.95 gate; potassium 640 mmol/L is an implausible extreme and waits for the user.
    expect(pending.autoCommitted).toBe(3);
    expect(pending.drafts.map((d) => d.label)).toEqual(['钾 Potassium']);
    expect(pending.drafts[0]!.fhirJson['valueQuantity']).toMatchObject({ value: 640 });
    const glucose = await vault.queryLabsTrend({ profileId: self, loincCodes: ['2345-7'] });
    expect(glucose[0]!.points[0]!.valueNumeric).toBe(6.4);
    expect(glucose[0]!.points[0]!.provenanceTier).toBe('Tier2');

    // Everything on disk is ciphertext: no plaintext report content anywhere under the data dir.
    for (const file of await walkFiles(paths.blobs)) {
      const content = await readFile(file);
      expect(content.includes('Glucose')).toBe(false);
      expect(content.includes('Peking Union')).toBe(false);
    }

    // HumanReview5s: the user corrects the potassium value and confirms.
    const confirmed = await ingest.commitPendingReview(result.jobId, [
      { id: pending.drafts[0]!.id, fhirJson: { ...pending.drafts[0]!.fhirJson, valueQuantity: { value: 4.1, unit: 'mmol/L', system: 'http://unitsofmeasure.org', code: 'mmol/L' } } },
    ]);
    expect(confirmed).toHaveLength(1);
    expect((await ingest.getJob(result.jobId))!.status).toBe('committed');
    const potassium = await vault.queryLabsTrend({ profileId: self, loincCodes: ['2823-3'] });
    expect(potassium[0]!.points[0]!.valueNumeric).toBe(4.1);
    const commits = (await vault.listAuditEvents(100, self)).filter((e) => e.eventType === 'INGEST_COMMIT');
    expect(commits).toHaveLength(1);
    expect(commits[0]!.payload).toMatchObject({ pipeline: 'pdf_ocr_fhir', tier: 'Tier2', confirmed: 1, records: 4 });

    // Ingesting the same file again is a no-op (file-level dedup on the plaintext digest).
    const again = await ingest.ingestLocalPath(self, pdf, 'pdf');
    expect(again.status).toBe('committed');
    expect(again.duplicateOfBlobId).toBe(job.blobId);
    expect(await vault.countFhirResources(self, ['Observation'])).toBe(4);
  }, 180_000);

  it('keeps columns together on an image-only PDF and does not approve unreviewed readings', async () => {
    const profile = await vault.createProfile({ displayName: 'Scan', relationship: 'other', biologicalSex: 'unknown',
      defaultReferenceGenome: 'GRCh38', allowDemandMatching: false, allowAnonymousCount: false });
    vault.setActiveProfileId(profile.profileId);
    try {
      const upload = await ingest.ingestLocalPath(profile.profileId, pdf + '.scan.pdf', 'pdf');
      const job = (await ingest.getJob(upload.jobId))!;
      expect(job.status, job.errorMessage).toBe('awaiting_user_review');
      const pending = job.pendingReview as unknown as Pending;
      const item = pending.drafts.find(d => d.label.startsWith('葡萄糖'));
      expect(item?.fhirJson.valueQuantity).toMatchObject({ value: 6.4 });
      expect(pending.drafts.length).toBeGreaterThan(1);
      expect(await vault.queryLabsTrend({profileId:profile.profileId,loincCodes:['2345-7']})).toEqual([]);
    } finally {
      vault.setActiveProfileId(self);
    }
  }, 180_000);

  it('uses RapidOCR, holds uncertain photo units for explicit review and commits only the verified value', async () => {
    expect(vault.getActiveProfileId()).toBe(self);
    await expect(ingest.ingestLocalPath(spouse,photo,'image')).rejects.toMatchObject({code:'profile_changed'});
    vault.setActiveProfileId(spouse);
    const result = await ingest.ingestLocalPath(spouse, photo, 'image');
    const job = (await ingest.getJob(result.jobId))!;
    expect(job.status, job.errorMessage).toMatch(/^(committed|awaiting_user_review)$/);
    expect(job.status).not.toBe('failed');
    if (job.status === 'awaiting_user_review') {
      const pending = job.pendingReview as unknown as Pending;
      expect(pending.provenanceTier).toBe('Tier2');
      // OCR misreads (units like "7p/6w") are exactly what the gate holds back; confirm only glucose.
      const glucoseDraft = pending.drafts.find((d) => d.label.startsWith('葡萄糖'))!;
      const q=glucoseDraft.fhirJson.valueQuantity as {value:number;unit?:string};
      expect(q.value).toBe(6.4);
      // This version of OCR reads a cropped unit as "m". Never infer a
      // replacement. Here a human checks the rendered *synthetic* source.
      if(q.unit!==undefined) expect(q.unit).toBe('mmol/L');
      expect(await vault.queryLabsTrend({profileId:spouse,loincCodes:['2345-7']})).toEqual([]);
      const corrected={...glucoseDraft.fhirJson,
        valueQuantity:{value:6.4,system:'http://unitsofmeasure.org',unit:'mmol/L',code:'mmol/L'}};
      await ingest.commitPendingReview(result.jobId,[{id:glucoseDraft.id,fhirJson:corrected}]);
    }
    const glucose = await vault.queryLabsTrend({ profileId: spouse, loincCodes: ['2345-7'] });
    expect(glucose[0]!.points[0]!.valueNumeric).toBe(6.4);
    const stored = await vault.queryFhirResources({ profileId: spouse, resourceTypes: ['Observation'] });
    expect(stored.length).toBeGreaterThanOrEqual(1);
    expect(stored.every((r) => r.sourceBlobId === job.blobId)).toBe(true);
  }, 180_000);
});
