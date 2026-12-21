/**
 * Ingestion state machine (docs/01 §5.1):
 *
 *   BlobEncrypt → ProvenanceCheck → LayoutOCR → StructuredExtract →
 *   CodeNormalize → ConfidenceGate → AutoCommit | HumanReview → IndexUpdate
 *
 * plus wearable import (Apple Health, CSV/CGM), omics hand-off, SMART on FHIR,
 * file- and metric-level deduplication (docs/01 §5.2) and the review queue.
 */
import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { open, readFile, readdir, stat } from 'node:fs/promises';
import path from 'node:path';
import { validateFhirResource, VaultError } from '@lifemesh/dsh-health-vault';
import type {
  BlobRecord,
  DocumentPreview,
  HealthIngestService,
  RecordedSleepInterval,
  HealthOmicsService,
  HealthVaultService,
  IngestHintType,
  IngestProgress,
  IngestResult,
  IngestionJobRecord,
  IngestionStatus,
  ProvenanceTier,
  SidecarService,
  WearableSampleInput,
  WearableWriteReceipt,
} from '@lifemesh/dsh-health-core/contracts';
import { canonicalJsonStringify, measurementTime, SYSTEMS, type FhirResource } from '@lifemesh/dsh-health-core/util';
import { detectHintType as detect, listZipEntries, streamZipEntry } from './hint.ts';
import { decodeDocument, extractionInput, MAX_TEXT_BYTES, type TextMetadata } from './text-document.ts';
import { isMethylationTable, readBetaTable, PROBE_ID, MAX_METHYLATION_BYTES, METHYLATION_FORMAT } from './methylation.ts';
import { parseAppleHealthStream, readAppleSleep } from './apple-health.ts';
import { parseWearableCsv } from './wearable-csv.ts';
import { confidenceGate, ruleBasedExtractor, type DraftExtractor, type FhirDraft } from './structured-extract.ts';
import { assessProvenance, assessVariantProvenance, type ProvenanceAssessment } from './provenance.ts';
import { verifySequencingManifest } from './shc.ts';
import { SmartOnFhirClient, smartResourcesForVault, type SmartImportResult, type SmartProvider } from './smart-on-fhir.ts';

export type { IngestHintType, IngestProgress, IngestResult, IngestionJobRecord };

export class IngestError extends Error {
  readonly code: string;
  constructor(message: string, code: string) {
    super(message);
    this.code = code;
    this.name = 'IngestError';
  }
}

export interface PendingReview {
  textDocument?: TextMetadata;
  drafts: FhirDraft[];
  autoCommitted: number;
  blobId?: string;
  attestationId: string;
  provenanceTier: ProvenanceTier;
  provenance: ProvenanceAssessment;
  sourceFilename: string;
  startedAt: string;
  /** The PRD's 5-second human check: the UI counts down from `startedAt`. */
  reviewWindowSeconds: number;
}

export interface IngestOptions {
  /** Basename displayed for an uploaded measurement table, never opened as a path. */
  sourceFilename?: string;
  /** Sequencing-lab signed manifest (JWS) listing the file digest; upgrades a VCF to Tier 1. */
  sequencingManifestJws?: string;
  /** SMART Health Card present alongside the document (shc:/ URI, JWS or VC JSON). */
  smartHealthCard?: string | string[];
}

export interface IngestServiceOptions {
  /** @deprecated Ignored. Only the local rules may process private documents. */
  extractor?: DraftExtractor;
  openBrowser?: (url: string) => void;
  smartRedirectPort?: number;
  /** Supplied by the trusted embedder only. No request, plugin config or CLI flag can issue this grant. */
  smartGrant?: SmartProvider & { profileId: string; session: object };
  reviewWindowSeconds?: number;
  fetchImpl?: typeof fetch;
  logger?: { info(message: string): void; warn(message: string): void; error(message: string): void };
}

const OMICS_HINTS = new Set<IngestHintType>(['vcf', 'cram', 'fastq', 'h5ad', 'mzml']);
const TIER_WEIGHT: Record<ProvenanceTier, number> = { Tier1: 3, Tier2: 2, Tier3: 1 };

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

/** Process the same bytes the vault retained. The parser cannot publish a
 * prefix: a failed stream, size change or digest mismatch throws before its
 * final result is returned. Do not decrypt the just-written blob again. */
async function* appleXmlFile(filePath: string, blob: BlobRecord, check: () => void) {
  const hash = createHash('sha256');
  let length = 0;
  for await (const bytes of createReadStream(filePath, { highWaterMark: 4 * 1024 ** 2 })) {
    check();
    length += bytes.length;
    hash.update(bytes);
    yield bytes;
  }
  if (length !== blob.plaintextSizeBytes || hash.digest('hex') !== blob.plaintextSha256) {
    throw new IngestError('文件在读取期间发生变化，请重试。', 'file_changed');
  }
}

function passiveDocument(filePath: string, sample: Buffer, detected: IngestHintType) {
  if (detected === 'apple_health' || OMICS_HINTS.has(detected)) return;
  const prefix = sample.toString('utf8').trimStart();
  if (/\.html?$/i.test(filePath) || /^<(?:!doctype\s+html|html[\s>])/i.test(prefix)) return { reason: 'html', mime: 'text/html' };
  if (/\.(json|jsonl|ndjson)$/i.test(filePath)) return { reason: 'json', mime: 'application/json' };
  if (/\.xml$/i.test(filePath) || prefix.startsWith('<?xml')) {
    return { reason: /<(?:\w+:)?ClinicalDocument\b/.test(prefix) ? 'cda' : 'xml', mime: 'application/xml' };
  }
  if (detected === 'auto' && !/\.(txt|md|text|pdf)$/i.test(filePath)) return { reason: 'unknown', mime: 'application/octet-stream' };
}

/** Avoid interpreting risk descriptions, variant tables or bacterial
 * abundance as clinical observations. No filename or user identity needed. */
export function isSpecialtyReport(text: string): boolean {
  const front = text.slice(0, 12_000).normalize('NFKC').replace(/\s/g, '');
  if (/体检报告|健康体检|检验报告单|laboratoryresults/i.test(front.slice(0, 800))) return false;
  return /甲基化|肠道菌群|微生物组|全基因组|基因(?:检测|报告|变异|型分析)|遗传.{0,24}基因|基因.{0,24}遗传|DNAme(?:thylation)?report|microbiome|genetic(?:test|report)|genom(?:e|ic)sequenc/i.test(front)
    || (front.match(/rs\d{3,}/gi)?.length ?? 0) >= 3;
}

export class IngestService implements HealthIngestService {
  private readonly listeners = new Set<(progress: IngestProgress) => void>();
  private readonly log: NonNullable<IngestServiceOptions['logger']>;
  private readonly reviewWindowSeconds: number;

  private readonly vault: HealthVaultService;
  private readonly omics: HealthOmicsService;
  private readonly sidecar: SidecarService;
  private readonly options: IngestServiceOptions;

  constructor(
    vault: HealthVaultService,
    omics: HealthOmicsService,
    sidecar: SidecarService,
    options: IngestServiceOptions = {},
  ) {
    this.vault = vault;
    this.omics = omics;
    this.sidecar = sidecar;
    this.options = options;
    this.log = options.logger ?? { info() {}, warn() {}, error() {} };
    if (options.extractor) this.log.warn('自定义文档提取已停用，文档仅在本机按规则提取。');
    this.reviewWindowSeconds = options.reviewWindowSeconds ?? 5;
  }

  // ---------------------------------------------------------------------------
  // Job bookkeeping
  // ---------------------------------------------------------------------------

  private requireUnlocked(): void {
    if (!this.vault.isUnlocked()) throw new VaultError('the vault is locked', 'locked');
  }

  onProgress(listener: (progress: IngestProgress) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  private async progress(jobId: string, status: IngestionStatus, progressPct: number, currentStep: string): Promise<void> {
    await this.vault.updateIngestionJob(jobId, { status, progressPct });
    for (const listener of this.listeners) {
      try {
        listener({ jobId, status, progressPct, currentStep });
      } catch {
        // a listener must never break the pipeline
      }
    }
  }

  private async fail(jobId: string, error: unknown): Promise<IngestResult> {
    const message = error instanceof Error ? error.message : String(error);
    await this.vault.updateIngestionJob(jobId, { status: 'failed', ...(isRecord(error) && error.code === 'insufficient_space' ? { pendingReview: { reason: 'space' } } : {}), errorMessage: message.slice(0, 2000), completedAt: new Date().toISOString() });
    for (const listener of this.listeners) {
      try {
        listener({ jobId, status: 'failed', progressPct: 100, currentStep: message });
      } catch {
        // ignore
      }
    }
    this.log.error(`ingest job ${jobId} failed: ${message}`);
    return { jobId, status: 'failed' };
  }

  async getJob(jobId: string): Promise<IngestionJobRecord | undefined> {
    return this.vault.getIngestionJob(jobId);
  }

  async listJobs(profileId: string, status?: IngestionStatus): Promise<IngestionJobRecord[]> {
    return this.vault.listIngestionJobs(profileId, status);
  }

  async listPendingReviews(profileId: string): Promise<IngestionJobRecord[]> {
    return this.vault.listIngestionJobs(profileId, 'awaiting_user_review');
  }

  async discardPendingReview(jobId: string): Promise<void> {
    const job = await this.vault.getIngestionJob(jobId);
    if (!job || job.status !== 'awaiting_user_review') throw new IngestError(`job ${jobId} is not awaiting review`, 'not_pending');
    await this.vault.updateIngestionJob(jobId, { status: 'committed', pendingReview: { ...(isRecord(job.pendingReview) ? job.pendingReview : {}), discarded: true }, completedAt: new Date().toISOString() });
    await this.vault.appendAuditEvent('INGEST_REVIEW_DISCARDED', 'user', { job_id: jobId }, job.profileId);
  }

  detectHintType(filePath: string, peekBytes?: Uint8Array): IngestHintType {
    return detect(filePath, peekBytes ?? new Uint8Array(0));
  }

  // ---------------------------------------------------------------------------
  // Entry points
  // ---------------------------------------------------------------------------

  async ingestLocalPath(profileId: string, filePath: string, hintType: IngestHintType = 'auto', ingest: IngestOptions = {}): Promise<IngestResult> {
    this.requireUnlocked();
    const info = await stat(filePath).catch(() => undefined);
    if (!info?.isFile()) throw new IngestError(`${filePath} is not a readable file`, 'not_a_file');
    const fd = await open(filePath, 'r');
    const head = Buffer.alloc(Math.min(64 * 1024, info.size));
    try { await fd.read(head); } finally { await fd.close(); }
    if (/\.(?:py|pyw|sh|js|mjs|cjs|command|exe|bat|ps1)$/i.test(filePath)) {
      throw new IngestError('脚本不能作为健康记录导入。', 'unsupported_executable');
    }
    const detected = detect(filePath, head);
    let hint = hintType === 'auto' || (hintType === 'wearable' && detected === 'apple_health') ? detected : hintType;
    // A word in a note is not a sensor export. Keep the wearable reader for
    // actual long/wide layouts, including tables whose rows fail validation.
    if (hintType === 'auto' && detected === 'wearable' && /\.txt$/i.test(filePath)) {
      const sample = head.toString('utf8');
      const complete = info.size > head.length ? sample.slice(0, sample.lastIndexOf('\n') + 1) : sample;
      if (parseWearableCsv(complete).detectedLayout === 'none') hint = 'auto';
    }
    const sourceFilename = ingest.sourceFilename ?? path.basename(filePath);
    const passive = passiveDocument(filePath, head, detected);
    if (passive && hintType !== 'measurement_table') {
      return this.ingestArchive(profileId, filePath, sourceFilename, passive);
    }
    if (hint === 'pdf' && info.size > 256 * 1024 ** 2) {
      return this.ingestArchive(profileId, filePath, sourceFilename, { reason: 'size', mime: 'application/pdf' });
    }
    // Structured tables with unknown fields belong in the encrypted queue.
    // Never pass them through OCR, an LLM or a remote format-discovery call.
    const tabular = /\.(csv|tsv)$/i.test(filePath);
    if (tabular && hintType === 'auto' && isMethylationTable(head)) {
      if (info.size > MAX_METHYLATION_BYTES) return this.ingestArchive(profileId, filePath, sourceFilename, { reason: 'size', mime: 'text/csv' });
      return this.ingestBetaTable(profileId, filePath, sourceFilename);
    }
    if (hint === 'measurement_table' && !tabular) {
      throw new IngestError('检测目录仅支持 CSV 或 TSV 表格，其他文件请从数据金库的对应页面导入。', 'not_a_table');
    }
    const candidate = hint === 'measurement_table' || (tabular && hintType === 'auto' && (hint === 'auto' || hint === 'wearable'));
    if (candidate && this.vault.measurements) {
      if (info.size <= 4 * 1024 * 1024) {
        const bytes = await readFile(filePath);
        if (hint !== 'wearable' || !parseWearableCsv(bytes.toString('utf8')).samples.length) {
          const result = this.vault.measurements.capture(profileId, ingest.sourceFilename ?? path.basename(filePath), bytes);
          return { jobId: result.jobId, status: result.status, duplicate: result.duplicate };
        }
      } else if (hint !== 'wearable') {
        throw new IngestError('检测目录支持单份不超过 4 MiB 的表格，请分批导入。', 'table_too_large');
      }
    } else if (candidate && hint !== 'wearable') {
      throw new IngestError('This vault does not have the measurement reader', 'reader_unavailable');
    }
    if (OMICS_HINTS.has(hint)) return this.ingestOmics(profileId, filePath, hint, ingest);
    if (hint === 'apple_health' || hint === 'wearable') return this.ingestWearable(profileId, filePath, hint, ingest, head[0] === 0x50 && head[1] === 0x4b);
    return this.ingestDocument(profileId, filePath, hint, ingest, head);
  }

  private async alreadyImported(profileId: string, blobId: string, pipelineType: string): Promise<IngestResult | undefined> {
    const prior = await this.vault.reuseIngestionJob?.(profileId, blobId, pipelineType);
    if (!prior || (prior.status !== 'awaiting_user_review' && prior.status !== 'committed')) return;
    return { jobId: prior.jobId, status: prior.status, duplicate: true, duplicateOfBlobId: blobId,
      ...(prior.pendingReview?.kind === 'archive' ? { archiveOnly: true } : {}) };
  }

  private async archiveResult(jobId: string, sourceFilename: string, reason: string, pages?: number, textDocument?: TextMetadata): Promise<IngestResult> {
    const pendingReview = { sourceFilename, kind: 'archive', reason, ...(pages !== undefined ? { pages } : {}), ...(textDocument ? { textDocument } : {}) };
    await this.vault.updateIngestionJob(jobId, { status: 'committed', progressPct: 100, pendingReview }, { records: 0, archive_only: true, reason });
    return { jobId, status: 'committed', archiveOnly: true };
  }

  private async ingestArchive(profileId: string, filePath: string, sourceFilename: string, spec: {reason: string; mime: string}): Promise<IngestResult> {
    const blob = await this.omics.storeEncryptedBlob({ profileId, filePath, originalFilename: sourceFilename, mimeType: spec.mime, category: 'research_artifact', backupTier: 'local_only' });
    const duplicate = await this.alreadyImported(profileId, blob.blobId, 'archive');
    if (duplicate) return { ...duplicate, archiveOnly: true };
    const job = await this.vault.createIngestionJob({ profileId, blobId: blob.blobId, pipelineType: 'archive' });
    return this.archiveResult(job.jobId, sourceFilename, spec.reason);
  }

  async ingestDirectory(profileId: string, dirPath: string, hintType: IngestHintType = 'auto'): Promise<IngestResult[]> {
    this.requireUnlocked();
    const results: IngestResult[] = [];
    const walk = async (dir: string, depth: number): Promise<void> => {
      if (depth > 6 || results.length >= 2_000) return;
      for (const entry of await readdir(dir, { withFileTypes: true }).catch(() => [])) {
        if (entry.name.startsWith('.')) continue;
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) await walk(full, depth + 1);
        else if (entry.isFile()) {
          try {
            results.push(await this.ingestLocalPath(profileId, full, hintType));
          } catch (error) {
            this.log.warn(`skipping ${full}: ${error instanceof Error ? error.message : String(error)}`);
          }
        }
      }
    };
    await walk(dirPath, 0);
    return results;
  }

  // ---------------------------------------------------------------------------
  // Omics hand-off: encrypted storage, authenticity QC, dataset + TileDB indexing
  // ---------------------------------------------------------------------------

  private async ingestBetaTable(profileId: string, filePath: string, sourceFilename: string): Promise<IngestResult> {
    const blob = await this.omics.storeEncryptedBlob({ profileId, filePath, originalFilename: sourceFilename, mimeType: 'text/csv', category: 'omics_raw', backupTier: 'nas_only' });
    const duplicate = await this.alreadyImported(profileId, blob.blobId, 'omics_bulk');
    if (duplicate) return duplicate;
    const job = await this.vault.createIngestionJob({ profileId, pipelineType: 'omics_bulk', blobId: blob.blobId });
    try {
      const { count } = readBetaTable(await this.omics.readBlobBytes(blob.blobId, MAX_METHYLATION_BYTES));
      const existing = (await this.vault.listOmicsDatasets(profileId, 'epigenetics_methylation')).find(d => d.primaryBlobId === blob.blobId);
      const dataset = existing ?? await this.vault.insertOmicsDataset({
        profileId, omicsModality: 'epigenetics_methylation', sampleType: 'unknown', rawFileFormat: METHYLATION_FORMAT,
        primaryBlobId: blob.blobId, provenanceTier: 'Tier3', qcMetrics: { validatedSites: count },
        attestationId: (await this.vault.createAttestation(profileId, { tier: 'Tier3', verificationMethod: 'self_reported_manual' })).attestationId,
      });
      await this.vault.updateOmicsDataset(dataset.datasetId, { indexedStatus: 'ready' });
      await this.vault.updateIngestionJob(job.jobId, { status: 'committed', progressPct: 100,
        pendingReview: { sourceFilename, kind: 'methylation', count } }, { dataset_id: dataset.datasetId, sites: count });
      return { jobId: job.jobId, status: 'committed' };
    } catch (error) {
      return this.fail(job.jobId, error);
    }
  }

  async lookupMethylation(profileId: string, datasetId: string, probeId: string): Promise<{ found: boolean; beta?: number }> {
    this.requireUnlocked();
    if (!PROBE_ID.test(probeId)) throw new IngestError('请输入完整的位点编号。', 'invalid_probe');
    const data = await this.vault.getOmicsDataset(datasetId);
    if (!data || data.profileId !== profileId || data.omicsModality !== 'epigenetics_methylation'
        || data.rawFileFormat !== METHYLATION_FORMAT || data.indexedStatus !== 'ready') {
      throw new IngestError('当前档案没有可读取的甲基化表格。', 'dataset_unavailable');
    }
    const blob = await this.vault.getBlobManifest(data.primaryBlobId);
    if (!blob || blob.profileId !== profileId) throw new IngestError('本机原件不可用。', 'dataset_unavailable');
    const { beta } = readBetaTable(await this.omics.readBlobBytes(data.primaryBlobId, MAX_METHYLATION_BYTES), probeId);
    this.requireUnlocked();
    return beta === undefined ? { found: false } : { found: true, beta };
  }

  private async ingestOmics(profileId: string, filePath: string, hint: IngestHintType, ingest: IngestOptions): Promise<IngestResult> {
    const job = await this.vault.createIngestionJob({ profileId, pipelineType: hint === 'h5ad' || hint === 'mzml' ? 'omics_bulk' : 'omics_variant' });
    try {
      await this.progress(job.jobId, 'parsing', 5, 'encrypting raw file');
      const modality = hint === 'h5ad' ? ('scrnaseq' as const) : hint === 'mzml' ? ('proteomics_ms' as const) : ('wgs' as const);
      const stored = await this.omics.encryptAndStoreRawFile(profileId, filePath, modality, { sampleType: 'unknown', referenceGenome: 'N/A' });
      await this.vault.updateIngestionJob(job.jobId, { blobId: stored.blobId, pendingReview: {
        sourceFilename: ingest.sourceFilename ?? path.basename(filePath), kind: 'omics', datasetId: stored.datasetId,
      } });
      await this.progress(job.jobId, 'parsing', 40, 'checking sequencing QC');
      let assessment: ProvenanceAssessment = { tier: 'Tier3', method: 'self_reported_manual', reasons: ['no QC evidence for this file type'] };
      if (hint !== 'fastq') {
        const handle = await this.omics.openLoopbackRangeUrl(profileId, stored.blobId);
        try {
          assessment = await assessVariantProvenance(this.sidecar, { url: handle.url, token: handle.bearerToken });
        } finally {
          handle.dispose();
        }
      }
      // A sequencing-lab manifest (JWS listing the digest) is the strongest evidence and wins.
      if (ingest.sequencingManifestJws) {
        const blob = await this.vault.getBlobManifest(stored.blobId);
        const manifest = await verifySequencingManifest(ingest.sequencingManifestJws, blob?.plaintextSha256 ?? '', { fetch: this.options.fetchImpl });
        if (manifest.ok) assessment = { tier: 'Tier1', method: 'sequencing_lab_signed_manifest', issuerName: manifest.issuerName ?? manifest.issuer, issuerDidOrUrl: manifest.issuer, rawProof: { type: 'sequencing_manifest', iss: manifest.issuer, files: manifest.files }, reasons: [`digest listed in a manifest signed by ${manifest.issuerName ?? manifest.issuer}`] };
        else assessment.reasons.push(...manifest.reasons);
      }
      const attestation = await this.vault.createAttestation(profileId, { tier: assessment.tier, verificationMethod: assessment.method, ...(assessment.issuerName ? { issuerName: assessment.issuerName } : {}), ...(assessment.issuerDidOrUrl ? { issuerDidOrUrl: assessment.issuerDidOrUrl } : {}), ...(assessment.rawProof ? { rawProof: assessment.rawProof } : {}) });
      await this.vault.updateOmicsDataset(stored.datasetId, { attestationId: attestation.attestationId, provenanceTier: assessment.tier, qcMetrics: { ...(assessment.rawProof ?? {}), qc_reasons: assessment.reasons } });
      await this.vault.updateIngestionJob(job.jobId, { blobId: stored.blobId, status: 'committed', progressPct: 100, completedAt: new Date().toISOString() }, { dataset_id: stored.datasetId, tier: assessment.tier, provenance_reasons: assessment.reasons });
      return { jobId: job.jobId, status: 'committed' };
    } catch (error) {
      return this.fail(job.jobId, error);
    }
  }

  // ---------------------------------------------------------------------------
  // Wearables: Apple Health export.xml or CSV/TSV exports (Tier 3)
  // ---------------------------------------------------------------------------

  private async ingestWearable(profileId: string, filePath: string, hint: IngestHintType, options: IngestOptions, zip: boolean): Promise<IngestResult> {
    const session = this.vault.localSession;
    const check = () => {
      if (!this.vault.isUnlocked() || this.vault.localSession !== session) throw new IngestError('档案已切换或上锁。', 'profile_changed');
    };
    const pipelineType = hint === 'apple_health' ? 'wearable_apple_health' : 'wearable_csv';
    const sourceFilename = options.sourceFilename ?? path.basename(filePath);
    const mimeType = hint === 'apple_health' ? (zip ? 'application/zip' : 'application/xml') : 'text/csv';
    const blob = await this.omics.storeEncryptedBlob({ profileId, filePath, originalFilename: sourceFilename, mimeType, category: 'wearable_export', backupTier: 'cloud_auto' });
    check();
    const duplicate = await this.alreadyImported(profileId, blob.blobId, pipelineType);
    if (duplicate) return duplicate;
    const job = await this.vault.createIngestionJob({ profileId, pipelineType, blobId: blob.blobId });
    try {
      await this.progress(job.jobId, 'parsing', 10, 'parsing wearable export');
      check();
      const bytes = hint === 'apple_health' && !zip ? undefined : await readFile(filePath);
      if (bytes && createSha256(bytes) !== blob.plaintextSha256) throw new IngestError('文件在读取期间发生变化，请重试。', 'file_changed');
      let parsed: { samples: WearableSampleInput[]; qc: { plausible: boolean; reasons: string[]; [key: string]: unknown } };
      let device: string;
      const sleep:RecordedSleepInterval[]=[];
      if (hint === 'apple_health') {
        if (bytes) {
          const entries = listZipEntries(bytes);
          const exportXml = entries.find((e) => /export\.xml$/i.test(e.name));
          if (!exportXml) throw new IngestError('the archive has no export.xml', 'not_apple_health');
          parsed = await parseAppleHealthStream(streamZipEntry(bytes, exportXml, check), { sleep });
        } else parsed = await parseAppleHealthStream(appleXmlFile(filePath, blob, check), { sleep });
        device = 'Apple Health';
      } else {
        device = 'CSV';
        parsed = parseWearableCsv(bytes!.toString('utf8'));
      }
      check();
      // A prefix cannot prove that a later record does not conflict with it.
      if (parsed.qc.truncated) throw new IngestError('wearable export exceeds the sample limit', 'too_large');
      if (!parsed.samples.length && !sleep.length) throw new IngestError(`no wearable samples recognised (${parsed.qc.reasons.join('; ') || 'empty export'})`, 'no_samples');
      await this.progress(job.jobId, 'parsing', 60, `validating ${parsed.samples.length.toLocaleString()} samples`);
      check();
      if (hint==='apple_health') this.vault.writeSleepIndex?.(profileId,blob.blobId,sleep);
      let receipt: WearableWriteReceipt | undefined;
      const reader = hint === 'apple_health' ? 'apple-health/2' : 'csv/2';
      const sourceSha256 = blob.plaintextSha256;
      const inserted = await this.vault.insertWearableSamples(profileId, parsed.samples, {
        countNew: true,
        source: { blobId: blob.blobId, jobId: job.jobId, sourceSha256, reader },
        onReceipt: result => { receipt = result; },
      });
      if (!receipt || receipt.added + receipt.merged + receipt.conflicted !== parsed.samples.length ||
          receipt.added !== inserted) throw new IngestError('incomplete wearable receipt', 'incomplete_receipt');
      const coverage = hint === 'apple_health' ? {
        records: parsed.qc.recordsSeen, unsupported: parsed.qc.unmapped, invalid: parsed.qc.rejected,
        duplicates: parsed.qc.duplicates, ...receipt,
        metrics: new Set(parsed.samples.map(s => s.metricType)).size, truncated: parsed.qc.truncated,
      } : undefined;
      await this.vault.createAttestation(profileId, { tier: 'Tier3', verificationMethod: 'self_reported_manual', rawProof: { type: 'wearable', samples: inserted, qc: parsed.qc, receipt } });
      // Retain a bounded, encrypted replay copy only for mixed exports. The
      // existing stream stays in the wearable pipeline, independent of the catalog.
      let catalogCopy: IngestResult['catalogCopy'];
      if (hint === 'wearable' && bytes && parsed.qc.hasUnmapped && this.vault.measurements && /\.(csv|tsv)$/i.test(filePath)) {
        if (bytes.length > 4 * 1024 * 1024) catalogCopy = 'too_large';
        else {
          try {
            this.vault.measurements.capture(profileId, options.sourceFilename ?? path.basename(filePath), bytes);
            catalogCopy = 'retained';
          } catch { catalogCopy = 'failed'; }
        }
      }
      await this.vault.updateIngestionJob(job.jobId, { blobId: blob.blobId, status: 'committed', progressPct: 100, pendingReview: { sourceFilename, reader, sourceSha256, ...receipt, ...(coverage ? { coverage } : {}) }, completedAt: new Date().toISOString() }, { samples: inserted, device, ...receipt, plausible: parsed.qc.plausible, qc_reasons: parsed.qc.reasons, catalogCopy });
      return { jobId: job.jobId, status: 'committed', ...(catalogCopy ? { catalogCopy } : {}) };
    } catch (error) {
      return this.fail(job.jobId, error);
    }
  }

  // ---------------------------------------------------------------------------
  // Documents (PDF / photo / text): the full 5.1 state machine
  // ---------------------------------------------------------------------------

  private async sleepSources(profileId:string) {
    const jobs = await this.vault.listIngestionJobs(profileId,'committed');
    const ids = new Set(jobs.flatMap(j => {
      if (j.profileId !== profileId || j.pipelineType !== 'wearable_apple_health' || !j.blobId) return [];
      if (isRecord(j.pendingReview) && (j.pendingReview.discarded || j.pendingReview.duplicateOfBlobId)) return [];
      return [j.blobId];
    }));
    return [...ids];
  }

  async missingSleepIndexes(profileId:string) {
    return (await this.sleepSources(profileId)).filter(id=>!this.vault.hasSleepIndex?.(profileId,id)).length;
  }

  async appleSleepIntervals(profileId:string) {
    // The sleep cache is per original. Reconcile across all committed
    // originals before duration aggregation, keeping staged and total
    // records separate. A disputed end time cannot be resolved by union.
    const groups = new Map<string, Map<number, RecordedSleepInterval | null>>();
    let seen = 0;
    for(const id of await this.sleepSources(profileId)){
      const index=this.vault.readSleepIndex?.(profileId,id);
      if(!index)throw new IngestError('请先在数据金库 → 穿戴时序点「补建睡眠索引」。','sleep_index_required');
      seen += index.length;
      if(seen>1_000_000)throw new IngestError('睡眠记录过多。','too_large');
      for (const row of index) {
        const key = Number(row.staged) + ':' + row.source;
        let group = groups.get(key);
        if (!group) groups.set(key, group = new Map());
        const current = group.get(row.start);
        if (current === undefined) group.set(row.start, row);
        else if (current && current.end !== row.end) group.set(row.start, null);
      }
    }
    const rows: RecordedSleepInterval[] = [];
    for (const group of groups.values()) for (const row of group.values()) if (row) rows.push(row);
    return rows.sort((a,b) => a.start - b.start || a.end - b.end || Number(a.staged) - Number(b.staged) || a.source.localeCompare(b.source));
  }

  /** This action is not a model tool. It can only be requested in the local UI. */
  async rebuildSleepIndex(profileId:string) {
    const check=()=>{
      if(!this.vault.isUnlocked() || profileId!==this.vault.getActiveProfileId())
        throw new IngestError('档案已切换或上锁。','profile_changed');
    };
    if(!this.vault.writeSleepIndex)throw new IngestError('请更新本机插件。','index_unavailable');
    check();
    let built=0;
    for(const id of await this.sleepSources(profileId)) {
      check();
      if(this.vault.hasSleepIndex?.(profileId,id)) continue;
      const blob = await this.vault.getBlobManifest(id);
      if (blob?.profileId!==profileId) throw new IngestError('原件不可用。', 'document_unavailable');
      let intervals: RecordedSleepInterval[];
      if (blob.mimeType==='application/zip') {
        const bytes=Buffer.from(await this.omics.readBlobBytes(id, 512*1024*1024));
        const entry=listZipEntries(bytes).find(e=>/export\.xml$/i.test(e.name));
        if (!entry) throw new IngestError('找不到 Apple 健康导出。', 'not_apple_health');
        intervals=await readAppleSleep(streamZipEntry(bytes,entry,check));
      } else intervals=await readAppleSleep(this.omics.readBlobStream(id));
      check();
      this.vault.writeSleepIndex(profileId,id,intervals);
      built++;
    }
    return built;
  }

  /** A quick lock/unlock must also invalidate an outstanding read, even if the
   * same profile is active again before decryption finishes. */
  private async withDocumentSession<T>(profileId: string, run: (check: () => void) => Promise<T>): Promise<T> {
    const session = this.vault.localSession;
    let expired = false;
    const stop = this.vault.on('lock', () => { expired = true; });
    const check = () => {
      if (!session || expired || !this.vault.isUnlocked() || this.vault.localSession !== session || this.vault.getActiveProfileId() !== profileId) {
        throw new IngestError('档案已切换或上锁。', 'profile_changed');
      }
    };
    try {
      check();
      const result = await run(check);
      check();
      return result;
    } finally {
      stop();
    }
  }

  private async original(profileId: string, jobId: string, check: () => void) {
    const job = await this.vault.getIngestionJob(jobId);
    check();
    const blob = job?.jobId === jobId && job.profileId === profileId && job.pipelineType === 'pdf_ocr_fhir' &&
      ['committed', 'awaiting_user_review', 'failed'].includes(job.status) &&
      job.blobId && (!job.pendingReview?.blobId || job.pendingReview.blobId === job.blobId)
      ? await this.vault.getBlobManifest(job.blobId) : undefined;
    check();
    if (!blob || blob.blobId !== job?.blobId || blob.profileId !== profileId || blob.category !== 'clinical_pdf' ||
        (blob.mimeType !== 'application/pdf' && blob.mimeType !== 'text/plain')) {
      throw new IngestError('当前档案中找不到这份原件。', 'document_unavailable');
    }
    return blob;
  }

  private async readText(blob: BlobRecord, check: () => void) {
    if (!Number.isSafeInteger(blob.plaintextSizeBytes) || blob.plaintextSizeBytes < 0 ||
        blob.plaintextSizeBytes > MAX_TEXT_BYTES) return;
    const bytes = await this.omics.readBlobBytes(blob.blobId, MAX_TEXT_BYTES);
    try {
      check();
      if (bytes.length !== blob.plaintextSizeBytes || createHash('sha256').update(bytes).digest('hex') !== blob.plaintextSha256) {
        throw new IngestError('无法核对原件。', 'document_unavailable');
      }
      return decodeDocument(bytes);
    } finally {
      bytes.fill(0);
    }
  }

  async locatePdf(profileId: string, jobId: string, term: string, start: number) {
    if (!Number.isSafeInteger(start) || start < 1 || !term.trim() || term.length > 64) throw new IngestError('请输入查找内容。', 'invalid_term');
    return this.withDocumentSession(profileId, async check => {
      const blob = await this.original(profileId, jobId, check);
      if (blob.mimeType !== 'application/pdf') throw new IngestError('无法核对原件。', 'document_unavailable');
      const handle = await this.omics.openLoopbackRangeUrl(profileId, blob.blobId);
      try {
        check();
        const { first, last, pages, matches, unreadable } = await this.sidecar.call('ocr.locate_pdf', {
          range_url: handle.url, token: handle.bearerToken, term, start,
        }, { timeoutMs: 45_000 });
        if (first !== start || ![last, pages, unreadable].every(Number.isSafeInteger) ||
            last < first || last > pages || last >= first + 160 || unreadable < 0 || unreadable > last - first + 1 ||
            !Array.isArray(matches) || matches.length > 24 || matches.some(n => !Number.isSafeInteger(n) || n < first || n > last))
          throw new IngestError('无法核对页码。', 'invalid_preview');
        return { first, last, pages, matches, unreadable };
      } finally {
        handle.dispose();
      }
    });
  }

  async previewPdf(profileId: string, jobId: string, page: number) {
    const result = await this.previewDocument(profileId, jobId, page, false);
    if (!('png' in result)) throw new IngestError('无法核对原件。', 'document_unavailable');
    return result;
  }

  async previewDocument(profileId: string, jobId: string, page: number, allowText = true): Promise<DocumentPreview> {
    if (!Number.isSafeInteger(page) || page < 1) throw new IngestError('请输入有效的页码。', 'invalid_page');
    return this.withDocumentSession(profileId, async check => {
      const blob = await this.original(profileId, jobId, check);
      if (blob.mimeType === 'text/plain') {
        if (!allowText) throw new IngestError('无法核对原件。', 'document_unavailable');
        const document = await this.readText(blob, check);
        const chunk = document?.chunks[page - 1];
        if (!document || !chunk) throw new IngestError('无法显示这一页。', 'invalid_preview');
        return { page, ...document.metadata, ...chunk };
      }
      const handle = await this.omics.openLoopbackRangeUrl(profileId, blob.blobId);
      try {
        check();
        const result = await this.sidecar.call('ocr.preview_pdf_page', {
          range_url: handle.url, token: handle.bearerToken, page,
        }, { timeoutMs: 60_000 });
        if (result.page !== page || !Number.isSafeInteger(result.pages) || result.pages < page ||
            typeof result.png !== 'string' || result.png.length > 9_000_000 || !result.png.startsWith('iVBORw0KGgo')) {
          throw new IngestError('无法显示这一页。', 'invalid_preview');
        }
        return { page, pages: result.pages, png: result.png };
      } finally {
        handle.dispose();
      }
    });
  }

  private async ingestDocument(profileId: string, filePath: string, hint: IngestHintType, ingest: IngestOptions, head: Uint8Array): Promise<IngestResult> {
    const pipelineType = 'pdf_ocr_fhir';
    const sourceFilename = ingest.sourceFilename ?? path.basename(filePath);
    const isText = /\.(?:txt|md|text)$/i.test(filePath) && !['pdf', 'image'].includes(detect(filePath, head));
    const mimeType = isText ? 'text/plain' : hint === 'image' ? sniffImageMime(head) : hint === 'pdf' ? 'application/pdf' : undefined;
    if (!mimeType) return this.ingestArchive(profileId, filePath, sourceFilename, { reason: 'unknown', mime: 'application/octet-stream' });
    return this.withDocumentSession<IngestResult>(profileId, async check => {
      const category = mimeType.startsWith('image/') ? 'clinical_image' : 'clinical_pdf';
      const blob = await this.omics.storeEncryptedBlob({
        profileId, filePath, originalFilename: sourceFilename, mimeType, category, backupTier: isText ? 'local_only' : 'cloud_auto',
      });
      check();
      // Content deduplication can return a manifest from another kind of import.
      // A matching digest alone does not turn an attachment into a document.
      if (blob.profileId !== profileId || blob.mimeType !== mimeType || blob.category !== category)
        throw new IngestError('这份原件的类型与导入记录不符。', 'document_unavailable');
      const duplicate = await this.alreadyImported(profileId, blob.blobId, pipelineType);
      if (duplicate) return duplicate;
      check();
      const job = await this.vault.createIngestionJob({ profileId, pipelineType, blobId: blob.blobId });
      try {
        check();
        await this.vault.updateIngestionJob(job.jobId, { pendingReview: { sourceFilename } });
        await this.progress(job.jobId, 'parsing', 25, isText ? 'decoding text' : 'reading document layout');
        check();
        let input: Pick<Parameters<DraftExtractor>[0], 'text' | 'tables' | 'blocks'>;
        let pages: number | undefined;
        let textDocument: TextMetadata | undefined;
        let provenance: ProvenanceAssessment;
        if (isText) {
          const bytes = blob.plaintextSizeBytes;
          if (bytes > MAX_TEXT_BYTES) return await this.archiveResult(job.jobId, sourceFilename, 'text_size', undefined, { bytes });
          const document = await this.readText(blob, check);
          if (!document) return await this.archiveResult(job.jobId, sourceFilename, 'text_encoding', undefined, { bytes });
          textDocument = document.metadata;
          const archive = (reason: string) => this.archiveResult(job.jobId, sourceFilename, reason, undefined, textDocument);
          if (!document.text.trim()) return await archive('text_empty');
          if (isSpecialtyReport(document.text)) return await archive('specialty');
          const local = extractionInput(document);
          if (!local) return await archive('text_parse_limit');
          input = local;
          // A letterhead or adjacent SMART credential cannot attest to the contents of a note.
          provenance = await assessProvenance({ hintType: 'auto', mimeType });
        } else {
          const handle = await this.omics.openLoopbackRangeUrl(profileId, blob.blobId);
          try {
            check();
            const ocr = await this.sidecar.call('ocr.parse_medical_document', { range_url: handle.url, token: handle.bearerToken, mime_type: mimeType, lang: 'auto', archive_above_pages: 500 }, { timeoutMs: 600_000, onProgress: (p) => void this.progress(job.jobId, 'parsing', 25 + Math.round((p.progress ?? 0) * 25), 'OCR') });
            check();
            pages = ocr.pages;
            if (ocr.archive_only) return await this.archiveResult(job.jobId, sourceFilename, 'pages', pages);
            if (hint === 'pdf' && isSpecialtyReport(ocr.text)) return await this.archiveResult(job.jobId, sourceFilename, 'specialty', pages);
            if (!ocr.text.trim()) throw new IngestError('the document contains no readable text', 'no_text');
            input = { text: ocr.text, tables: ocr.tables, blocks: ocr.blocks };
            await this.progress(job.jobId, 'parsing', 55, 'checking provenance');
            provenance = await assessProvenance({ hintType: hint, mimeType, ocr: { text: ocr.text, pages, blocks: ocr.blocks }, sidecar: this.sidecar, range: { url: handle.url, token: handle.bearerToken }, ...(ingest.smartHealthCard ? { shcPayload: ingest.smartHealthCard } : {}) });
          } finally {
            handle.dispose();
          }
        }
        check();
        const attestation = await this.vault.createAttestation(profileId, { tier: provenance.tier, verificationMethod: provenance.method, ...(provenance.issuerName ? { issuerName: provenance.issuerName } : {}), ...(provenance.issuerDidOrUrl ? { issuerDidOrUrl: provenance.issuerDidOrUrl } : {}), ...(provenance.rawProof ? { rawProof: { ...provenance.rawProof, reasons: provenance.reasons } } : {}) });
        // StructuredExtract → CodeNormalize → ConfidenceGate
        await this.progress(job.jobId, 'parsing', 70, 'extracting structured records');
        const patientId = String(this.vault.patientResource(profileId)?.['id'] ?? '');
        if (!patientId) throw new IngestError('the profile has no Patient resource yet', 'no_patient');
        const profile = (await this.vault.listProfiles()).find((p) => p.profileId === profileId);
        check();
        const drafts = await ruleBasedExtractor({ ...input, patientId, ...(profile?.biologicalSex === 'male' || profile?.biologicalSex === 'female' ? { sex: profile.biologicalSex } : {}), ...(profile?.birthYear ? { birthYear: profile.birthYear } : {}), lang: 'auto' });
        check();
        if (!drafts.length) return await this.archiveResult(job.jobId, sourceFilename, 'no_measurements', pages, textDocument);
        // Text has no independent source verification. Keep every candidate for local review.
        const { autoCommit, needsReview } = textDocument ? { autoCommit: [], needsReview: drafts } : confidenceGate(drafts);
        await this.progress(job.jobId, 'parsing', 85, 'writing to the vault');
        check();
        const autoCommitted = await this.commitDrafts(profileId, autoCommit, attestation.attestationId, provenance.tier, blob.blobId);
        check();
        if (needsReview.length) {
          const pending: PendingReview = { ...(textDocument ? { textDocument } : {}), drafts: needsReview, autoCommitted, blobId: blob.blobId, attestationId: attestation.attestationId, provenanceTier: provenance.tier, provenance, sourceFilename, startedAt: new Date().toISOString(), reviewWindowSeconds: this.reviewWindowSeconds };
          await this.vault.updateIngestionJob(job.jobId, { status: 'awaiting_user_review', progressPct: 95, pendingReview: pending as unknown as Record<string, unknown> });
          for (const listener of this.listeners) {
            try {
              listener({ jobId: job.jobId, status: 'awaiting_user_review', progressPct: 95, currentStep: `${needsReview.length} record(s) need your confirmation` });
            } catch {
              // ignore
            }
          }
          return { jobId: job.jobId, status: 'awaiting_user_review' };
        }
        await this.vault.updateIngestionJob(job.jobId, { status: 'committed', progressPct: 100, pendingReview: { sourceFilename, autoCommitted }, completedAt: new Date().toISOString() }, { records: autoCommitted, tier: provenance.tier, provenance_reasons: provenance.reasons });
        return { jobId: job.jobId, status: 'committed' };
      } catch (error) {
        check();
        // Never echo parser exceptions, document fragments or system paths.
        const message = error instanceof IngestError && error.code === 'no_text'
          ? 'the document contains no readable text' : '原件已保留，无法完成本机解析。';
        return this.fail(job.jobId, new IngestError(message, 'document_failed'));
      }
    });
  }

  /** IndexUpdate with metric-level deduplication (docs/01 §5.2). */
  private async commitDrafts(profileId: string, drafts: FhirDraft[], attestationId: string, tier: ProvenanceTier, blobId: string): Promise<number> {
    let written = 0;
    for (const draft of drafts) {
      const resource = draft.fhirJson as FhirResource;
      const duplicate = resource.resourceType === 'Observation' ? await this.findMetricDuplicate(profileId, resource, blobId) : undefined;
      if (duplicate) {
        if (TIER_WEIGHT[tier] <= TIER_WEIGHT[duplicate.provenanceTier]) continue; // same source and same complete observation
        // Same measurement, stronger provenance: a new version of the existing resource (history stays in the audit log).
        const merged = { ...resource, id: duplicate.fhirJson.id as string };
        await this.vault.upsertFhirResource(profileId, merged, attestationId, tier, blobId);
        written++;
        continue;
      }
      await this.vault.upsertFhirResource(profileId, resource, attestationId, tier, blobId);
      written++;
    }
    return written;
  }

  /** Deduplicate a complete repeated source record only. A different report
   * contributes independent evidence even when time and numeric value agree. */
  private async findMetricDuplicate(profileId: string, resource: FhirResource, blobId?: string): Promise<{ provenanceTier: ProvenanceTier; fhirJson: Record<string, unknown> } | undefined> {
    if (!blobId) return; // Server resources use the upstream id and revision in the vault.
    const code = (resource.code as { coding?: Array<{ system?: string; code?: string }> } | undefined)?.coding?.find(c => c.system === SYSTEMS.loinc)?.code;
    const time = measurementTime(resource.effectiveDateTime, true);
    if (!code || !time) return;
    const candidates = await this.vault.queryFhirResources({ profileId, resourceTypes: ['Observation'], codeSystem: SYSTEMS.loinc,
      codes: [code], effectiveFrom: time, effectiveTo: time });
    const key = canonicalJsonStringify({ ...resource, id: undefined });
    return candidates.find(c => c.sourceBlobId === blobId && canonicalJsonStringify({ ...c.fhirJson, id: undefined }) === key);
  }

  // ---------------------------------------------------------------------------
  // Human review (5-second queue)
  // ---------------------------------------------------------------------------

  async commitPendingReview(jobId: string, userEditedDrafts: Array<Record<string, unknown>>, options?: { keepRemaining?: boolean }): Promise<string[]> {
    const job = await this.vault.getIngestionJob(jobId);
    if (!job || job.status !== 'awaiting_user_review') throw new IngestError(`job ${jobId} is not awaiting review`, 'not_pending');
    const pending = job.pendingReview as unknown as PendingReview;
    const draftsById = new Map(pending.drafts.map((d) => [d.id, d]));
    const uids: string[] = [];
    const ids = new Set(userEditedDrafts.map(d => String(d['id'] ?? '')));
    if (!ids.size || ids.size !== userEditedDrafts.length || [...ids].some(id => !draftsById.has(id))) {
      throw new IngestError('请选择本次导入中的待核对项目，每项只能选择一次。', 'unknown_draft');
    }
    for (const edited of userEditedDrafts) {
      const original = draftsById.get(String(edited['id'] ?? ''));
      if (!original) throw new IngestError(`draft ${String(edited['id'])} is not part of job ${jobId}`, 'unknown_draft');
      // The user may only change the clinical content, never the provenance fields.
      const content = isRecord(edited['fhirJson']) ? edited['fhirJson'] : edited['resourceType'] === original.resourceType ? edited : original.fhirJson;
      const resource = { ...content, resourceType: original.resourceType, id: original.id, subject: original.fhirJson['subject'] } as FhirResource;
      await this.vault.upsertFhirResource(job.profileId, resource, pending.attestationId, pending.provenanceTier, pending.blobId, { userVerified: true });
      uids.push(original.id);
    }
    const remaining = pending.drafts.filter(d => !ids.has(d.id));
    const confirmed = Number(job.pendingReview?.confirmed ?? 0) + uids.length;
    if (options?.keepRemaining && remaining.length) {
      await this.vault.updateIngestionJob(jobId, { pendingReview: { ...pending, drafts: remaining, confirmed } });
      return uids;
    }
    await this.vault.updateIngestionJob(jobId, { status: 'committed', progressPct: 100, completedAt: new Date().toISOString(), pendingReview: { ...pending, confirmed } }, { records: pending.autoCommitted + confirmed, confirmed, skipped: remaining.length, tier: pending.provenanceTier, provenance_reasons: pending.provenance.reasons });
    return uids;
  }

  // ---------------------------------------------------------------------------
  // SMART on FHIR (Tier 1)
  // ---------------------------------------------------------------------------

  async beginSmartOnFhir(profileId: string, providerIssuerUrl: string, redirectPort = this.options.smartRedirectPort ?? 0): Promise<{ authorizationUrl: string; state: string; waitForCompletion: Promise<{ importedCount: number }> }> {
    this.requireUnlocked();
    const grant = this.options.smartGrant;
    const epoch = this.vault.localSession;
    const deadline = Date.now() + 5 * 60_000;
    if (!grant || !epoch || grant.profileId !== profileId || grant.session !== epoch || grant.issuer !== providerIssuerUrl) {
      throw new IngestError('当前档案尚未授权此 SMART 机构。', 'smart_not_authorized');
    }
    const check = () => {
      const status = this.vault.statusDetail();
      if (!this.vault.isUnlocked() || this.vault.localSession !== epoch || this.vault.getActiveProfileId() !== profileId ||
          status.mnemonicChallengePending || status.passphraseResetRequired || this.options.smartGrant !== grant || Date.now() >= deadline) {
        throw new IngestError('本次 SMART 授权已失效。如导入已开始，请在原档案核对已保存的记录。', 'smart_session_expired');
      }
    };
    check();
    const patient = this.vault.patientResource(profileId)?.id;
    if (typeof patient !== 'string' || !patient) throw new IngestError('档案缺少患者记录。', 'no_patient');
    const client = new SmartOnFhirClient(providerIssuerUrl, { provider: grant, check, redirectPort, fetchImpl: this.options.fetchImpl });
    const off = this.vault.on('lock', () => client.close());
    const dispose = () => { off(); client.close(); };
    try {
      const session = await client.beginAuthorization();
      check();
      this.options.openBrowser?.(session.authorizationUrl);
      const finish = async () => {
        const code = await client.waitForCallback(session);
        await client.exchangeCode(code, session);
        const result = await client.importPatient();
        check();
        if (this.vault.patientResource(profileId)?.id !== patient) throw new IngestError('患者记录已变化。', 'smart_session_expired');
        return this.importSmartBundle(profileId, result, patient, check);
      };
      const waitForCompletion = (this.vault.passive ? this.vault.passive(finish) : finish()).finally(dispose);
      // The browser may never poll after closing a tab or locking the vault.
      void waitForCompletion.catch(() => undefined);
      return { authorizationUrl: session.authorizationUrl, state: session.state, waitForCompletion };
    } catch (error) {
      dispose();
      throw error;
    }
  }

  async syncSmartOnFhirProvider(profileId: string, providerIssuerUrl: string): Promise<{ importedCount: number }> {
    if (!this.options.openBrowser) throw new IngestError('SMART 导入需要用户主动授权。', 'smart_not_authorized');
    return (await this.beginSmartOnFhir(profileId, providerIssuerUrl)).waitForCompletion;
  }

  private async importSmartBundle(profileId: string, result: SmartImportResult, patientId: string, check: () => void): Promise<{ importedCount: number }> {
    const { records, references } = smartResourcesForVault(result, patientId);
    // The vault also validates at write time. Check the entire projection
    // first so an invalid final row cannot leave an otherwise valid prefix.
    if (records.some(record => validateFhirResource(record).issues.some(issue => issue.severity === 'error'))) {
      throw new IngestError('SMART 记录结构不完整，本批未写入。', 'invalid_fhir');
    }
    const types = [...new Set(records.map(r => r.resourceType))];
    check();
    const before = new Set(types.length ? await this.vault.listFhirResourceUids(profileId, types) : []);
    check();
    const job = await this.vault.createIngestionJob({ profileId, pipelineType: 'smart_on_fhir' });
    let confirmed = 0;
    let existing = 0;
    // A switch or lock forbids even writing a failure to the old session.
    // Leave a conservative checkpoint until the final commit is recorded.
    const receipt = (complete = false) => ({
      complete, confirmedAtLeast: confirmed, existingAtStart: existing, resources_fetched: result.importedCount,
      duplicates: result.importedCount - records.length, unavailable: result.unavailable,
    });
    try {
      check();
      await this.vault.updateIngestionJob(job.jobId, { pendingReview: receipt() });
      check();
      await this.progress(job.jobId, 'parsing', 50, `importing ${records.length} FHIR resources`);
      check();
      const attestation = await this.vault.createAttestation(profileId, {
        tier: 'Tier1', verificationMethod: 'smart_on_fhir_oauth', issuerName: result.provenance.issuer,
        issuerDidOrUrl: result.provenance.issuer, rawProof: { ...result.provenance, references },
      });
      for (const record of records) {
        check();
        const uid = await this.vault.upsertFhirResource(profileId, record, attestation.attestationId, 'Tier1');
        confirmed++;
        if (before.has(uid)) existing++;
        if (confirmed % 100 === 0) {
          check();
          await this.vault.updateIngestionJob(job.jobId, { pendingReview: receipt() });
        }
      }
      check();
      const importedCount = confirmed - existing;
      await this.vault.updateIngestionJob(job.jobId,
        { status: 'committed', progressPct: 100, pendingReview: receipt(true), completedAt: new Date().toISOString() },
        { imported: importedCount, ...receipt(true) });
      check();
      return { importedCount };
    } catch {
      check();
      await this.vault.updateIngestionJob(job.jobId, { pendingReview: receipt() });
      check();
      const error = new IngestError('SMART 导入未完成，部分记录可能已保存。', 'smart_import_failed');
      await this.fail(job.jobId, error);
      throw error;
    }
  }
}

/** The real container type of a photo (the hint only says "image"). */
export function sniffImageMime(bytes: Uint8Array): string {
  if (bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47) return 'image/png';
  if (bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return 'image/jpeg';
  const ftyp = Buffer.from(bytes.subarray(4, 8)).toString('latin1');
  if (bytes[0] === 0x00 && bytes[1] === 0x00 && bytes[2] === 0x00 && ftyp === 'ftyp') return 'image/heic';
  if ((bytes[0] === 0x49 && bytes[1] === 0x49 && bytes[2] === 0x2a) || (bytes[0] === 0x4d && bytes[1] === 0x4d && bytes[2] === 0x00)) return 'image/tiff';
  if (Buffer.from(bytes.subarray(0, 4)).toString('latin1') === 'RIFF' && Buffer.from(bytes.subarray(8, 12)).toString('latin1') === 'WEBP') return 'image/webp';
  return 'image/*';
}

function createSha256(bytes: Uint8Array): string {
  return createHash('sha256').update(bytes).digest('hex');
}
