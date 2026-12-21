/**
 * `HealthOmicsService` (docs/01 §4, docs/05 §2): raw-file storage in `.lmenc`,
 * the loopback range proxy, encrypted TileDB indexing through the Python
 * sidecar, GRCh38 region slicing and deterministic omics probes.
 */
import { createHash } from 'node:crypto';
import { mkdir, open, rename, rm, stat, statfs } from 'node:fs/promises';
import path from 'node:path';
import {
  LMENC_CIPHER_SUITE,
  LMENC_DEFAULT_CHUNK,
  LMENC_HEADER_BYTES,
  LMENC_UUID_BYTES,
  LMENC_NONCE_SEED_BYTES,
  LmencReader,
  chunkCipherOffset,
  chunkPlainLength,
  encryptChunk,
  encryptFile,
  packHeader,
  totalChunksFor,
  type LmencHeader,
} from '@lifemesh/dsh-health-core/crypto/lmenc';
import { randomBytes, toHex, utf8 } from '@lifemesh/dsh-health-core/crypto';
import { blobPath, type DataPaths } from '@lifemesh/dsh-health-core/host';
import { fileExists, mkdirp, newBlobId, writeFileAtomic } from '@lifemesh/dsh-health-core/util';
import type {
  BackupTier,
  BlobCategory,
  BlobRecord,
  HealthOmicsService,
  HealthVaultService,
  IndexedVariantInput,
  IndexVariantsInput,
  OmicsFileFormat,
  IndexVariantsResult,
  OmicsDatasetRecord,
  OmicsModality,
  OmicsRegionQuery,
  OmicsSliceResult,
  OmicsSliceVariant,
  OmicsStoreResult,
  ProbeVerdict,
  QuantitativeFeatureValue,
  RangeUrlHandle,
  ReferenceGenomeOrNA,
  SidecarService,
  SlicedVariant,
  StoreMetadata,
} from '@lifemesh/dsh-health-core/contracts';
import { VaultError } from '@lifemesh/dsh-health-vault';
import { LoopbackRangeProxy } from './range-proxy.ts';
import { detectOmicsFormat, isVariantModality, mimeTypeFor, VARIANT_FORMATS } from './format.ts';
import { evaluateProbes, validateProbeSpec, parseRegion, inRegion, isPathogenic, MAX_PROBE_VARIANTS, verifiedIndex, type ProbeSpec } from './probes.ts';

const MAX_IN_MEMORY_READ = 64 * 1024 * 1024;
/** Salt domain separating the TileDB sample name from demand pseudonyms. */
const SAMPLE_PSEUDONYM_DOMAIN = 'lifemesh:tiledb:sample:v1';

/** CPIC pharmacogenes: variants in them are flagged `pgx_gene_flag` in the index. */
export const CPIC_GENES: ReadonlySet<string> = new Set([
  'CYP2D6', 'CYP2C19', 'CYP2C9', 'CYP2C8', 'CYP3A5', 'CYP3A4', 'CYP2B6', 'CYP4F2', 'VKORC1', 'TPMT', 'NUDT15', 'DPYD', 'SLCO1B1', 'UGT1A1',
  'HLA-A', 'HLA-B', 'G6PD', 'ABCG2', 'ACE', 'CACNA1S', 'RYR1', 'CFTR', 'IFNL3', 'IFNL4', 'NUDT15', 'RB1', 'TMPT',
]);

export class OmicsError extends Error {
  readonly code: string;
  constructor(message: string, code: string) {
    super(message);
    this.code = code;
    this.name = 'OmicsError';
  }
}

export interface OmicsLogger {
  info(message: string): void;
  warn(message: string): void;
  error(message: string): void;
}

const quiet: OmicsLogger = { info() {}, warn() {}, error() {} };

async function sha256File(file: string): Promise<string> {
  const hash = createHash('sha256');
  const handle = await open(file, 'r');
  try {
    const buffer = Buffer.allocUnsafe(1024 * 1024);
    let position = 0;
    for (;;) {
      const { bytesRead } = await handle.read(buffer, 0, buffer.length, position);
      if (bytesRead === 0) break;
      hash.update(buffer.subarray(0, bytesRead));
      position += bytesRead;
    }
    return hash.digest('hex');
  } finally {
    await handle.close();
  }
}

async function readHead(file: string, bytes = 64 * 1024): Promise<Buffer> {
  const handle = await open(file, 'r');
  try {
    const buffer = Buffer.alloc(bytes);
    const { bytesRead } = await handle.read(buffer, 0, bytes, 0);
    return buffer.subarray(0, bytesRead);
  } finally {
    await handle.close();
  }
}

/** Encrypt an in-memory buffer into a `.lmenc` file without the plaintext ever touching disk. */
async function encryptBuffer(bytes: Uint8Array, destPath: string, fileDek: Uint8Array): Promise<{ plaintextSha256: string; totalChunks: bigint }> {
  await mkdirp(path.dirname(destPath));
  const chunkSize = LMENC_DEFAULT_CHUNK;
  const plaintextSize = BigInt(bytes.length);
  const totalChunks = totalChunksFor(plaintextSize, chunkSize);
  const header: LmencHeader = packHeader({
    chunkSize,
    plaintextSize,
    totalChunks,
    plaintextSha256: new Uint8Array(createHash('sha256').update(bytes).digest()),
    blobUuid: randomBytes(LMENC_UUID_BYTES),
    nonceSeed: randomBytes(LMENC_NONCE_SEED_BYTES),
  });
  const handle = await open(destPath, 'wx', 0o600);
  try {
    await handle.write(Buffer.from(header.raw), 0, LMENC_HEADER_BYTES, 0);
    for (let index = 0; index < Number(totalChunks); index++) {
      const start = index * chunkSize;
      const plain = bytes.subarray(start, start + chunkPlainLength(header, index));
      const cipher = encryptChunk(fileDek, header, index, new Uint8Array(plain));
      await handle.write(Buffer.from(cipher), 0, cipher.length, chunkCipherOffset(header, index));
    }
    await handle.sync();
    return { plaintextSha256: toHex(header.plaintextSha256), totalChunks };
  } finally {
    await handle.close();
  }
}

/** Emit one pseudonymous sample, retaining only variant columns, GT and optional DP. */
export function sanitizeVcf(vcfText: string, sampleName = 'SAMPLE'): string {
  if (!/^[A-Za-z0-9_.-]+$/.test(sampleName)) throw new OmicsError('invalid VCF pseudonym', 'invalid_sample');
  const out = ['##fileformat=VCFv4.2'];
  let header = false;
  for (const line of vcfText.split(/\r?\n/)) {
    if (!line) continue;
    if (line.startsWith('##')) {
      if (!header && (/^##contig=<ID=(?:chr)?(?:[1-9]|1\d|2[0-2]|X|Y|MT?)(?:,length=[1-9]\d*)?>$/i.test(line) ||
        /^##reference=(?:GRCh38|GRCh37|T2T-CHM13)$/.test(line))) out.push(line);
      continue;
    }
    const fields = line.split('\t');
    if (fields.length !== 10) throw new OmicsError('single-sample VCF required', 'invalid_sample');
    if (fields[0] === '#CHROM' && !header) {
      header = true;
      out.push('##FORMAT=<ID=GT,Number=1,Type=String,Description="Genotype">',
        '##FORMAT=<ID=DP,Number=1,Type=Integer,Description="Read depth">',
        '#CHROM\tPOS\tID\tREF\tALT\tQUAL\tFILTER\tINFO\tFORMAT\t' + sampleName);
      continue;
    }
    const [chrom, pos, id, ref, alt, qual, filter, , format, sample] = fields as [string,string,string,string,string,string,string,string,string,string];
    if (!header || !parseRegion(chrom + ':' + pos) || !/^\d+$/.test(pos) || !/^[ACGTN]+$/i.test(ref) || !/^[ACGTN]+$/i.test(alt)) {
      throw new OmicsError('unsupported VCF record for export', 'invalid_variant');
    }
    const keys = format.split(':'), values = sample.split(':');
    const gt = values[keys.indexOf('GT')] ?? '.', dp = values[keys.indexOf('DP')];
    if (!/^[01.]([/|][01.])?$/.test(gt)) throw new OmicsError('unsupported VCF genotype', 'invalid_variant');
    const depth = dp && /^\d+$/.test(dp) && Number.isSafeInteger(Number(dp)) ? dp : undefined;
    out.push([chrom, pos, /^rs\d+$/.test(id) ? id : '.', ref, alt, /^\d+(\.\d+)?$/.test(qual) ? qual : '.',
      filter === 'PASS' ? filter : '.', '.', depth ? 'GT:DP' : 'GT', depth ? gt + ':' + depth : gt].join('\t'));
  }
  if (!header) throw new OmicsError('missing VCF header', 'invalid_sample');
  return out.join('\n') + '\n';
}

/** Generate text from the exact filtered rows returned to the caller. No fabricated PASS or depth. */
function synthesiseVcf(variants: OmicsSliceVariant[]): string {
  const lines = ['##reference=GRCh38', '#CHROM\tPOS\tID\tREF\tALT\tQUAL\tFILTER\tINFO\tFORMAT\tSAMPLE'];
  for (const v of variants) {
    const depth = v.readDepth !== undefined;
    lines.push([v.chrom, v.pos, v.rsid ?? '.', v.ref, v.alt, '.', '.', '.', depth ? 'GT:DP' : 'GT',
      depth ? v.genotype + ':' + v.readDepth : v.genotype].join('\t'));
  }
  return sanitizeVcf(lines.join('\n'));
}

function toSliceVariant(v: SlicedVariant): OmicsSliceVariant {
  return {
    chrom: v.chrom,
    pos: v.pos,
    ref: v.ref,
    alt: v.alt,
    genotype: v.genotype,
    ...(v.geneSymbol ? { geneSymbol: v.geneSymbol } : {}),
    ...(v.rsid ? { rsid: v.rsid } : {}),
    ...(v.hgvsP ? { hgvsP: v.hgvsP } : {}),
    ...(v.clinvarClnsig ? { clinvarClnsig: v.clinvarClnsig } : {}),
    ...(Number.isSafeInteger(v.readDepth) && v.readDepth! >= 0 ? { readDepth: v.readDepth } : {}),
  };
}

export class OmicsService implements HealthOmicsService {
  readonly proxy: LoopbackRangeProxy;
  private readonly inFlight = new Map<string, Promise<IndexVariantsResult>>();
  private readonly logger: OmicsLogger;

  private readonly vault: HealthVaultService;
  private readonly sidecar: SidecarService;
  private readonly paths: DataPaths;

  constructor(
    vault: HealthVaultService,
    sidecar: SidecarService,
    paths: DataPaths,
    logger?: Partial<OmicsLogger>,
  ) {
    this.vault = vault;
    this.sidecar = sidecar;
    this.paths = paths;
    this.logger = { ...quiet, ...logger };
    this.proxy = new LoopbackRangeProxy({ logger: { warn: (m) => this.logger.warn(m) } });
  }

  // ---------------------------------------------------------------------------
  // Blob storage shared with the ingest plugin
  // ---------------------------------------------------------------------------

  private requireUnlocked(): void {
    if (!this.vault.isUnlocked()) throw new VaultError('the vault is locked', 'locked');
  }

  private async blobRecord(blobId: string): Promise<BlobRecord> {
    this.requireUnlocked();
    const record = await this.vault.getBlobManifest(blobId);
    if (!record) throw new OmicsError(`unknown blob ${blobId}`, 'unknown_blob');
    return record;
  }

  /** Opens the container; every caller closes the reader, whether it returns or throws. */
  private async openBlob(blobId: string): Promise<{ record: BlobRecord; reader: LmencReader; dek: Uint8Array }> {
    const record = await this.blobRecord(blobId);
    const reader = await LmencReader.open(path.join(this.paths.blobs, record.encryptedRelPath));
    return { record, reader, dek: this.vault.keys.fileDek(record.profileId, blobId) };
  }

  /** `blobs/xx/<sha>.lmenc`; the on-disk name also binds the profile so one plaintext stored for two family members never collides with the other's key. */
  private relPathFor(profileId: string, plaintextSha256: string): string {
    return blobPath(this.paths.blobs, createHash('sha256').update(plaintextSha256).update('\0').update(profileId).digest('hex'));
  }

  private async commitStaged(staging: string, dest: string): Promise<void> {
    await mkdirp(path.dirname(dest));
    if (await fileExists(dest)) await rm(staging, { force: true });
    else await rename(staging, dest);
  }

  async storeEncryptedBlob(input: { profileId: string; filePath: string; originalFilename?: string; mimeType: string; category: BlobCategory; backupTier?: BackupTier; plaintextSha256?: string }): Promise<BlobRecord> {
    this.requireUnlocked();
    const { profileId, filePath } = input;
    const info = await stat(filePath).catch(() => undefined);
    if (!info?.isFile()) throw new OmicsError(`${filePath} is not a readable file`, 'not_a_file');
    // Large raw files may be larger than all remaining disk space. Check
    // before scanning tens of GB, and reserve space for encrypted chunk tags.
    if (info.size >= 64 * 1024 ** 2) {
      const space = await statfs(this.paths.tmp);
      const available = space.bavail * space.bsize;
      const required = info.size + Math.ceil(info.size / LMENC_DEFAULT_CHUNK) * 64 + 1024 ** 2;
      if (required > available) {
        const known = input.plaintextSha256 && await this.vault.findBlobBySha256(profileId, input.plaintextSha256);
        if (known) return known;
        const gib = (bytes: number) => (bytes / 1024 ** 3).toFixed(1);
        throw new OmicsError(`本机空间不足，保存原件约需 ${gib(required)} GiB，可用 ${gib(available)} GiB。请先释放空间后再试。`, 'insufficient_space');
      }
    }
    const plaintextSha256 = input.plaintextSha256 ?? (await sha256File(filePath));
    const existing = await this.vault.findBlobBySha256(profileId, plaintextSha256);
    if (existing) return existing;
    const blobId = newBlobId();
    const dek = this.vault.keys.fileDek(profileId, blobId);
    const staging = path.join(this.paths.tmp, `${blobId}.lmenc.part`);
    try {
      const result = await encryptFile(filePath, staging, dek, { chunkSize: LMENC_DEFAULT_CHUNK });
      if (result.plaintextSize !== BigInt(info.size)) throw new OmicsError('the file changed while it was being encrypted', 'file_changed');
      const encryptedRelPath = this.relPathFor(profileId, result.plaintextSha256);
      await this.commitStaged(staging, path.join(this.paths.blobs, encryptedRelPath));
      return await this.vault.insertBlobManifest({
        blobId,
        profileId,
        originalFilename: input.originalFilename ?? path.basename(filePath),
        mimeType: input.mimeType,
        category: input.category,
        plaintextSha256: result.plaintextSha256,
        plaintextSizeBytes: Number(result.plaintextSize),
        encryptedRelPath,
        chunkSizeBytes: LMENC_DEFAULT_CHUNK,
        totalChunks: Number(result.totalChunks),
        cipherSuite: LMENC_CIPHER_SUITE,
        backupTier: input.backupTier ?? (input.category === 'omics_raw' ? 'nas_only' : 'cloud_auto'),
      });
    } finally {
      dek.fill(0);
      await rm(staging, { force: true });
    }
  }

  async storeBlobBytes(profileId: string, bytes: Uint8Array, meta: { originalFilename: string; mimeType: string; category: BlobCategory; backupTier?: BackupTier }): Promise<BlobRecord> {
    this.requireUnlocked();
    const plaintextSha256 = createHash('sha256').update(bytes).digest('hex');
    const existing = await this.vault.findBlobBySha256(profileId, plaintextSha256);
    if (existing) return existing;
    const blobId = newBlobId();
    const dek = this.vault.keys.fileDek(profileId, blobId);
    const staging = path.join(this.paths.tmp, `${blobId}.lmenc.part`);
    try {
      const result = await encryptBuffer(bytes, staging, dek);
      const encryptedRelPath = this.relPathFor(profileId, result.plaintextSha256);
      await this.commitStaged(staging, path.join(this.paths.blobs, encryptedRelPath));
      return await this.vault.insertBlobManifest({
        blobId,
        profileId,
        originalFilename: meta.originalFilename,
        mimeType: meta.mimeType,
        category: meta.category,
        plaintextSha256: result.plaintextSha256,
        plaintextSizeBytes: bytes.length,
        encryptedRelPath,
        chunkSizeBytes: LMENC_DEFAULT_CHUNK,
        totalChunks: Number(result.totalChunks),
        cipherSuite: LMENC_CIPHER_SUITE,
        backupTier: meta.backupTier ?? 'cloud_auto',
      });
    } finally {
      dek.fill(0);
      await rm(staging, { force: true });
    }
  }

  async *readBlobStream(blobId: string): AsyncIterable<Uint8Array> {
    const { reader, dek } = await this.openBlob(blobId);
    try {
      yield* reader.stream(dek);
    } finally {
      dek.fill(0);
      await reader.close();
    }
  }

  async readBlobBytes(blobId: string, maxBytes = MAX_IN_MEMORY_READ): Promise<Uint8Array> {
    const { reader, dek } = await this.openBlob(blobId);
    try {
      if (reader.plaintextSize > BigInt(maxBytes)) throw new OmicsError(`blob ${blobId} is larger than the ${maxBytes}-byte in-memory limit; stream it instead`, 'too_large');
      return await reader.readRange(dek, 0, reader.plaintextSize); // awaited: the finally below zeroes the key
    } finally {
      dek.fill(0);
      await reader.close();
    }
  }

  async verifyBlobIntegrity(blobId: string): Promise<{ ok: boolean; reason?: string }> {
    const { record, reader, dek } = await this.openBlob(blobId);
    try {
      const result = await reader.verify(dek);
      if (!result.ok) return result;
      if (toHex(reader.header.plaintextSha256) !== record.plaintextSha256.toLowerCase()) return { ok: false, reason: 'container digest differs from the manifest' };
      return { ok: true };
    } finally {
      dek.fill(0);
      await reader.close();
    }
  }

  // ---------------------------------------------------------------------------
  // Loopback range proxy
  // ---------------------------------------------------------------------------

  async openLoopbackRangeUrl(profileId: string, blobId: string): Promise<RangeUrlHandle> {
    const session = this.vault.localSession;
    const current = () => this.vault.isUnlocked() && session === this.vault.localSession;
    const { record, reader, dek } = await this.openBlob(blobId);
    if (!current() || record.profileId !== profileId) {
      dek.fill(0);
      await reader.close();
      throw new OmicsError('this blob belongs to another profile', 'profile_mismatch');
    }
    return this.proxy.issue(blobId, 'data', { reader, fileDek: dek, current });
  }

  /** Run `fn` with a live range URL; the token and keys are destroyed afterwards. */
  private async withRangeUrl<T>(profileId: string, blobId: string, fn: (handle: { rangeUrl: string; token: string }) => Promise<T>): Promise<T> {
    const session = this.vault.localSession;
    const handle = await this.openLoopbackRangeUrl(profileId, blobId);
    try {
      const value = await fn({ rangeUrl: handle.url, token: handle.bearerToken });
      if (!this.vault.isUnlocked() || session !== this.vault.localSession) throw new OmicsError('vault session changed', 'profile_changed');
      return value;
    } finally {
      handle.dispose();
    }
  }

  // ---------------------------------------------------------------------------
  // PRD surface
  // ---------------------------------------------------------------------------

  async encryptAndStoreRawFile(profileId: string, localFilePath: string, modality: OmicsModality, metadata: StoreMetadata & { attestationId?: string; provenanceTier?: 'Tier1' | 'Tier2' | 'Tier3' } = {} as StoreMetadata): Promise<OmicsStoreResult> {
    this.requireUnlocked();
    const filename = path.basename(localFilePath);
    const detected = detectOmicsFormat(filename, await readHead(localFilePath));
    const blob = await this.storeEncryptedBlob({ profileId, filePath: localFilePath, originalFilename: filename, mimeType: mimeTypeFor(detected.format, detected.gzip), category: 'omics_raw', backupTier: 'nas_only' });
    let pairedIndexBlobId: string | undefined;
    if (metadata.pairedIndexPath) {
      const index = await this.storeEncryptedBlob({ profileId, filePath: metadata.pairedIndexPath, mimeType: 'application/octet-stream', category: 'omics_index', backupTier: 'cloud_auto' });
      pairedIndexBlobId = index.blobId;
    }
    const attestationId = metadata.attestationId ?? (await this.vault.createAttestation(profileId, { tier: 'Tier3', verificationMethod: 'self_reported_manual' })).attestationId;
    const provenanceTier = metadata.provenanceTier ?? 'Tier3';
    const dataset = await this.vault.insertOmicsDataset({
      profileId,
      omicsModality: modality,
      sampleType: metadata.sampleType,
      ...(metadata.collectionDate ? { collectionDate: metadata.collectionDate } : {}),
      ...(metadata.sequencingPlatform ? { sequencingPlatform: metadata.sequencingPlatform } : {}),
      referenceGenome: metadata.referenceGenome === 'N/A' ? undefined : metadata.referenceGenome,
      rawFileFormat: metadata.rawFileFormat ?? detected.format.toUpperCase(),
      primaryBlobId: blob.blobId,
      ...(pairedIndexBlobId ? { supplementaryBlobIds: [pairedIndexBlobId] } : {}),
      attestationId,
      provenanceTier,
    });
    await this.vault.appendAuditEvent('OMICS_STORED', 'user', { dataset_id: dataset.datasetId, blob_id: blob.blobId, modality, format: detected.format, bytes: blob.plaintextSizeBytes }, profileId);
    // Indexing runs in the background: a 100 GB file must not block the caller.
    if (VARIANT_FORMATS.has(detected.format) && isVariantModality(modality)) {
      void this.indexVariants({ profileId, datasetId: dataset.datasetId, blobId: blob.blobId, indexBlobId: pairedIndexBlobId, referenceGenome: dataset.referenceGenome ?? 'unknown' }).catch((error: unknown) => {
        this.logger.error(`indexing dataset ${dataset.datasetId} failed: ${error instanceof Error ? error.message : String(error)}`);
      });
    } else {
      void this.extractMetadata(dataset.datasetId).catch((error: unknown) => {
        this.logger.warn(`metadata extraction for ${dataset.datasetId} failed: ${error instanceof Error ? error.message : String(error)}`);
      });
    }
    return { datasetId: dataset.datasetId, blobId: blob.blobId, provenanceTier };
  }

  private samplePseudonym(dataset: OmicsDatasetRecord): string {
    return this.vault.keys.studyPseudonym(dataset.profileId, dataset.datasetId, utf8(SAMPLE_PSEUDONYM_DOMAIN));
  }

  private tileDbUri(profileId: string): string {
    return path.join(this.paths.tiledb, profileId, 'variants.tdb');
  }

  async indexVariants(input: IndexVariantsInput): Promise<IndexVariantsResult> {
    this.requireUnlocked();
    const dataset = await this.vault.getOmicsDataset(input.datasetId);
    if (!dataset) throw new OmicsError(`unknown dataset ${input.datasetId}`, 'unknown_dataset');
    if (dataset.profileId !== input.profileId || dataset.primaryBlobId !== input.blobId ||
      (input.indexBlobId && !dataset.supplementaryBlobIds?.includes(input.indexBlobId)) ||
      (input.referenceGenome && !['unknown', 'N/A'].includes(input.referenceGenome) && dataset.referenceGenome &&
       dataset.referenceGenome !== 'N/A' && input.referenceGenome !== dataset.referenceGenome)) {
      throw new OmicsError('inconsistent dataset, blob or reference genome', 'dataset_mismatch');
    }
    const running = this.inFlight.get(input.datasetId);
    if (running) return running;
    const task = this.indexVariantsInner(dataset, input).finally(() => this.inFlight.delete(input.datasetId));
    this.inFlight.set(input.datasetId, task);
    return task;
  }

  async ensureIndexed(datasetId: string, timeoutMs: number): Promise<OmicsDatasetRecord> {
    this.requireUnlocked();
    const dataset = await this.vault.getOmicsDataset(datasetId);
    if (!dataset) throw new OmicsError(`unknown dataset ${datasetId}`, 'unknown_dataset');
    if (dataset.indexedStatus === 'ready') return dataset;
    if (!VARIANT_FORMATS.has(dataset.rawFileFormat.toLowerCase() as never) || !isVariantModality(dataset.omicsModality)) return dataset;
    // Join the build in flight, or start one: a dataset still marked `indexing` with nothing in flight was
    // abandoned by a process that exited mid-way (a one-shot command line, a crash). One attempt only — a
    // build that fails is reported as `failed`, not restarted forever.
    const running = this.inFlight.get(datasetId) ?? this.indexVariants({ profileId: dataset.profileId, datasetId, blobId: dataset.primaryBlobId, indexBlobId: dataset.supplementaryBlobIds?.[0], referenceGenome: dataset.referenceGenome === 'N/A' ? 'unknown' : (dataset.referenceGenome ?? 'unknown') });
    let timer: NodeJS.Timeout | undefined;
    const expired = new Promise<undefined>((resolve) => {
      timer = setTimeout(() => resolve(undefined), timeoutMs);
    });
    const settled = await Promise.race([running.then(() => true, () => false), expired]);
    clearTimeout(timer);
    if (settled === undefined) return dataset;
    return (await this.vault.getOmicsDataset(datasetId)) ?? dataset;
  }

  private async indexVariantsInner(dataset: OmicsDatasetRecord, input: IndexVariantsInput): Promise<IndexVariantsResult> {
    const { profileId, datasetId } = dataset;
    const session = this.vault.localSession;
    await this.vault.updateOmicsDataset(datasetId, { indexedStatus: 'indexing' });
    const tiledbUri = this.tileDbUri(profileId);
    try {
      await mkdirp(path.dirname(tiledbUri));
      const metadata = await this.withRangeUrl(profileId, input.blobId, ({ rangeUrl, token }) =>
        this.sidecar.call('omics.extract_metadata', { range_url: rangeUrl, token, format: dataset.rawFileFormat.toLowerCase() as OmicsFileFormat, filename: 'raw' }, undefined));
      const referenceGenome = metadata.reference_genome;
      if (metadata.qc_metrics.status || metadata.qc_metrics.sample_count !== 1 || referenceGenome !== 'GRCh38' ||
          [input.referenceGenome, dataset.referenceGenome].some((g) => g && !['GRCh38', 'unknown', 'N/A'].includes(g))) {
        throw new OmicsError('verified single-sample GRCh38 data required for indexing', 'unverified_source');
      }
      const result = await this.withRangeUrl(profileId, input.blobId, ({ rangeUrl, token }) => this.sidecar.call('omics.index_vcf_to_tiledb', {
        range_url: rangeUrl, token, tiledb_uri: tiledbUri, tiledb_key_hex: toHex(this.vault.keys.tileDbKey(profileId)),
        ref_genome: referenceGenome, sample_pseudonym: this.samplePseudonym(dataset),
      }, undefined));
      if (session !== this.vault.localSession || result.qc.source_genome !== referenceGenome || result.qc.sample_count !== 1 ||
          result.liftover_applied !== false || result.qc.indexed_into_tiledb !== result.variant_count) {
        throw new OmicsError('inconsistent index provenance', 'unverified_index');
      }
      const rows: IndexedVariantInput[] = result.high_value_variants.map((v) => ({
        profileId,
        datasetId,
        referenceGenome: 'GRCh38',
        chrom: v.chrom,
        pos: v.pos,
        refAllele: v.ref,
        altAllele: v.alt,
        genotype: v.genotype,
        ...(v.readDepth !== undefined ? { readDepth: v.readDepth } : {}),
        ...(v.rsid ? { rsid: v.rsid } : {}),
        ...(v.geneSymbol ? { geneSymbol: v.geneSymbol } : {}),
        ...(v.hgvsC ? { hgvsC: v.hgvsC } : {}),
        ...(v.hgvsP ? { hgvsP: v.hgvsP } : {}),
        ...(v.consequence ? { consequence: v.consequence } : {}),
        ...(v.clinvarClnsig ? { clinvarClnsig: v.clinvarClnsig } : {}),
        ...(v.clinvarReviewStars !== undefined ? { clinvarReviewStars: v.clinvarReviewStars } : {}),
        ...(v.clinvarVersionDate ? { clinvarVersionDate: v.clinvarVersionDate } : {}),
        ...(v.gnomadAfGlobal !== undefined ? { gnomadAfGlobal: v.gnomadAfGlobal } : {}),
        ...(v.gnomadAfPopmax !== undefined ? { gnomadAfPopmax: v.gnomadAfPopmax } : {}),
        ...(v.caddPhred !== undefined ? { caddPhred: v.caddPhred } : {}),
        isSomatic: v.isSomatic ?? false,
        pgxGeneFlag: !!v.geneSymbol && CPIC_GENES.has(v.geneSymbol.toUpperCase()),
      }));
      const highValueVariantCount = rows.length ? await this.vault.upsertVariantsIndex(rows) : 0;
      if (metadata.quantitative_features?.length) {
        await this.vault.upsertQuantitativeFeatures(metadata.quantitative_features.map((f) => ({ profileId, datasetId, featureDomain: f.feature_domain as never, featureId: f.feature_id, featureLabel: f.feature_label, ...(f.numeric_value !== undefined ? { numericValue: f.numeric_value } : {}), ...(f.categorical_value !== undefined ? { categoricalValue: f.categorical_value } : {}), ...(f.unit_or_scale ? { unitOrScale: f.unit_or_scale } : {}), ...(f.metadata ? { metadata: f.metadata } : {}) })));
      }
      await this.vault.updateOmicsDataset(datasetId, {
        indexedStatus: 'ready',
        tiledbArrayUri: tiledbUri,
        referenceGenome,
        ...(metadata.mean_coverage_x !== undefined ? { meanCoverageX: metadata.mean_coverage_x } : {}),
        ...(metadata.sequencing_platform ? { sequencingPlatform: metadata.sequencing_platform } : {}),
        qcMetrics: { ...result.qc, liftover_applied: result.liftover_applied, source_genome: referenceGenome },
      });
      await this.vault.appendAuditEvent('OMICS_INDEXED', 'system', { dataset_id: datasetId, variant_count: result.variant_count, high_value_variants: highValueVariantCount, liftover_applied: result.liftover_applied }, profileId);
      return { variantCount: result.variant_count, highValueVariantCount, qc: result.qc, tiledbArrayUri: tiledbUri };
    } catch (error) {
      if (session === this.vault.localSession && this.vault.isUnlocked()) await this.vault.updateOmicsDataset(datasetId, {
        indexedStatus: 'failed', qcMetrics: { error: error instanceof OmicsError ? error.code : 'index_failed' },
      });
      throw error;
    }
  }

  /** Header-level metadata and quantitative features for non-variant modalities (transcriptomics, proteomics, metabolomics, …). */
  async extractMetadata(datasetId: string): Promise<void> {
    this.requireUnlocked();
    const dataset = await this.vault.getOmicsDataset(datasetId);
    if (!dataset) throw new OmicsError(`unknown dataset ${datasetId}`, 'unknown_dataset');
    if (VARIANT_FORMATS.has(dataset.rawFileFormat.toLowerCase() as OmicsFileFormat) && isVariantModality(dataset.omicsModality)) {
      throw new OmicsError('variant data require verified indexing', 'unverified_index');
    }
    const metadata = await this.withRangeUrl(dataset.profileId, dataset.primaryBlobId, ({ rangeUrl, token }) =>
      this.sidecar.call('omics.extract_metadata', { range_url: rangeUrl, token, format: dataset.rawFileFormat.toLowerCase() as OmicsFileFormat, filename: dataset.rawFileFormat }, undefined));
    if (metadata.qc_metrics.status || metadata.qc_metrics.partial) {
      await this.vault.updateOmicsDataset(datasetId, { indexedStatus: 'failed', qcMetrics: metadata.qc_metrics });
      return;
    }
    if (metadata.quantitative_features?.length && !metadata.qc_metrics.candidate_only) {
      await this.vault.upsertQuantitativeFeatures(metadata.quantitative_features.map((f) => ({ profileId: dataset.profileId, datasetId, featureDomain: f.feature_domain as never, featureId: f.feature_id, featureLabel: f.feature_label, ...(f.numeric_value !== undefined ? { numericValue: f.numeric_value } : {}), ...(f.categorical_value !== undefined ? { categoricalValue: f.categorical_value } : {}), ...(f.unit_or_scale ? { unitOrScale: f.unit_or_scale } : {}), ...(f.metadata ? { metadata: f.metadata } : {}) })));
    }
    await this.vault.updateOmicsDataset(datasetId, {
      indexedStatus: 'ready',
      ...(metadata.sample_type && dataset.sampleType === 'unknown' ? { sampleType: metadata.sample_type } : {}),
      ...(metadata.reference_genome ? { referenceGenome: metadata.reference_genome as ReferenceGenomeOrNA } : {}),
      ...(metadata.mean_coverage_x !== undefined ? { meanCoverageX: metadata.mean_coverage_x } : {}),
      ...(metadata.sequencing_platform ? { sequencingPlatform: metadata.sequencing_platform } : {}),
      qcMetrics: metadata.qc_metrics,
    });
  }

  private async sliceDataset(dataset: OmicsDatasetRecord, regions: string[], minReadDepth?: number): Promise<{ variants: SlicedVariant[]; vcfText: string; sourceGenome: string; liftoverApplied: boolean }> {
    const indexBlobId = dataset.supplementaryBlobIds?.[0];
    return this.withRangeUrl(dataset.profileId, dataset.primaryBlobId, async ({ rangeUrl, token }) => {
      const indexHandle = indexBlobId ? await this.openLoopbackRangeUrl(dataset.profileId, indexBlobId) : undefined;
      try {
        const result = await this.sidecar.call(
          'omics.slice_regions',
          {
            range_url: rangeUrl,
            token,
            ...(indexHandle ? { index_url: indexHandle.url, index_token: indexHandle.bearerToken } : {}),
            regions,
            pseudonym: this.samplePseudonym(dataset),
            ...(minReadDepth !== undefined ? { min_read_depth: minReadDepth } : {}),
            ref_genome: !dataset.referenceGenome || dataset.referenceGenome === 'N/A' ? 'unknown' : dataset.referenceGenome,
          },
          { timeoutMs: 120_000 },
        );
        return { variants: result.variants, vcfText: result.vcf_text, sourceGenome: result.source_genome, liftoverApplied: result.liftover_applied };
      } finally {
        indexHandle?.dispose();
      }
    });
  }

  private async tileDbVariants(dataset: OmicsDatasetRecord, regions: string[], minReadDepth?: number): Promise<SlicedVariant[]> {
    if (!dataset.tiledbArrayUri || !verifiedIndex(dataset) || dataset.tiledbArrayUri !== this.tileDbUri(dataset.profileId)) {
      throw new OmicsError('unverified variant index', 'unverified_index');
    }
    const session = this.vault.localSession;
    const result = await this.sidecar.call('omics.query_tiledb', { tiledb_uri: dataset.tiledbArrayUri, tiledb_key_hex: toHex(this.vault.keys.tileDbKey(dataset.profileId)), regions, sample: this.samplePseudonym(dataset), ...(minReadDepth !== undefined ? { min_depth: minReadDepth } : {}) }, { timeoutMs: 60_000 });
    if (this.vault.localSession !== session || !this.vault.isUnlocked()) throw new OmicsError('vault session changed', 'profile_changed');
    return result.variants;
  }

  async queryVariantsByRegion(query: OmicsRegionQuery): Promise<OmicsSliceResult> {
    this.requireUnlocked();
    if (query.referenceGenome !== 'GRCh38' || !query.regions?.length) throw new OmicsError('a GRCh38 region is required', 'bad_region');
    const spans = query.regions.map((region) => {
      const span = parseRegion(region);
      if (!span) throw new OmicsError('invalid genomic interval', 'bad_region');
      return span;
    });
    if (query.minReadDepth !== undefined && (!Number.isSafeInteger(query.minReadDepth) || query.minReadDepth < 0)) {
      throw new OmicsError('read depth must be a nonnegative integer', 'bad_depth');
    }
    const regions = spans.map((s) => s.region);
    const datasets = (await this.vault.listOmicsDatasets(query.profileId)).filter((d) =>
      d.profileId === query.profileId && isVariantModality(d.omicsModality) && (!query.datasetId || d.datasetId === query.datasetId));
    const [dataset] = datasets;
    if (!dataset) throw new OmicsError('no matching variant dataset', 'no_dataset');
    if (datasets.length !== 1) throw new OmicsError('specify one dataset for this query', 'ambiguous_dataset');
    if (dataset.indexedStatus === 'failed' || (dataset.referenceGenome && !['GRCh38', 'N/A'].includes(dataset.referenceGenome))) {
      throw new OmicsError('a verified GRCh38 source is required', 'unverified_source');
    }
    let rows: SlicedVariant[];
    if (verifiedIndex(dataset) && dataset.tiledbArrayUri) {
      rows = await this.tileDbVariants(dataset, regions, query.minReadDepth);
    } else {
      const sliced = await this.sliceDataset(dataset, regions, query.minReadDepth);
      if (sliced.sourceGenome !== 'GRCh38' || sliced.liftoverApplied !== false) throw new OmicsError('unverified slice coordinates', 'unverified_source');
      rows = sliced.variants;
    }
    const variants = rows.map(toSliceVariant).filter((v) => spans.some((s) => inRegion(v.chrom, v.pos, s)) &&
      (query.minReadDepth === undefined || (v.readDepth !== undefined && v.readDepth >= query.minReadDepth)) &&
      (!query.includeClinvarOnly || isPathogenic(v.clinvarClnsig)));
    return { datasetId: dataset.datasetId, variantCount: variants.length, sanitizedVcfContent: synthesiseVcf(variants), variants };
  }

  async queryVariantAtCoordinate(profileId: string, region: string, ref?: string, alt?: string): Promise<OmicsSliceResult> {
    const result = await this.queryVariantsByRegion({ profileId, referenceGenome: 'GRCh38', regions: [region] });
    const variants = result.variants.filter((v) => (!ref || v.ref === ref) && (!alt || v.alt === alt));
    return { ...result, variantCount: variants.length, variants, sanitizedVcfContent: variants.length === result.variants.length ? result.sanitizedVcfContent : synthesiseVcf(variants) };
  }

  async evaluateOmicsProbes(profileId: string, probes: Record<string, unknown>): Promise<{ verdict: ProbeVerdict; evidence: Record<string, unknown> }> {
    this.requireUnlocked();
    const issues = validateProbeSpec(probes);
    if (issues.length) throw new OmicsError(`invalid omics probes: ${issues.join('; ')}`, 'invalid_probes');
    const spec = probes as unknown as ProbeSpec;
    const vault = this.vault;
    const session = vault.localSession;
    const result = await evaluateProbes(profileId, spec, {
      datasets: (pid, modality) => vault.listOmicsDatasets(pid, modality as OmicsModality | undefined),
      indexedVariants: (query) => vault.queryVariantsIndex({ profileId: query.profileId, ...(query.genes ? { genes: query.genes } : {}), ...(query.rsids ? { rsids: query.rsids } : {}), ...(query.regions ? { regions: query.regions } : {}), limit: MAX_PROBE_VARIANTS + 1 }),
      features: (pid, domain, ids) => vault.queryQuantitativeFeatures(pid, domain, ids),
      sliceVariants: async (pid, regions) => {
        const datasets = (await vault.listOmicsDatasets(pid)).filter((d) => d.profileId === pid && verifiedIndex(d) && d.tiledbArrayUri && isVariantModality(d.omicsModality));
        if (!datasets.length) return undefined;
        const out: Array<{ chrom: string; pos: number; ref: string; alt: string; genotype: string; readDepth?: number; rsid?: string }> = [];
        for (const dataset of datasets) out.push(...(await this.tileDbVariants(dataset, regions)));
        return out;
      },
    });
    if (vault.localSession !== session || !vault.isUnlocked()) throw new OmicsError('vault session changed', 'profile_changed');
    return { verdict: result.verdict, evidence: { logic_operator: spec.logic_operator, clauses: result.clauses, evaluated_at: new Date().toISOString() } };
  }

  async queryQuantitativeFeatures(profileId: string, domain: string, featureIds?: string[]): Promise<QuantitativeFeatureValue[]> {
    this.requireUnlocked();
    const rows = await this.vault.queryQuantitativeFeatures(profileId, domain, featureIds);
    return rows.map((r) => ({ featureId: r.featureId, label: r.featureLabel, ...(r.unitOrScale ? { unitOrScale: r.unitOrScale } : {}), ...(r.numericValue !== undefined ? { numericValue: r.numericValue } : {}), ...(r.categoricalValue !== undefined ? { categoricalValue: r.categoricalValue } : {}) }));
  }

  async detectReferenceGenome(blobId: string): Promise<{ referenceGenome: ReferenceGenomeOrNA; evidence: Record<string, unknown> }> {
    // Only the manifest is needed: the sidecar reads through the loopback range proxy, which opens the container itself.
    const record = await this.blobRecord(blobId);
    return this.withRangeUrl(record.profileId, blobId, async ({ rangeUrl, token }) => {
      const result = await this.sidecar.call('omics.detect_reference_genome', { range_url: rangeUrl, token }, undefined);
      return { referenceGenome: result.reference_genome === 'unknown' ? 'N/A' : result.reference_genome, evidence: result.evidence };
    });
  }

  /** Write the sanitized slice to a file for the user (explicit request only). */
  async exportSanitizedSlice(query: OmicsRegionQuery, destPath: string): Promise<string> {
    const slice = await this.queryVariantsByRegion(query);
    await writeFileAtomic(destPath, slice.sanitizedVcfContent);
    return destPath;
  }

  async dispose(): Promise<void> {
    await this.proxy.stop();
  }
}
