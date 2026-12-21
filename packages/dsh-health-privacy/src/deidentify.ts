/**
 * The local de-identification pipeline every scenario B/C delivery and Compute-to-Data view goes
 * through (docs/04 §2), and the data payload it produces:
 *
 *   1. FHIR — only the resource types the demand asked for, at or above its provenance floor, then
 *      HIPAA Safe Harbor through the privacy firewall (identifier removal, one random date shift for
 *      the whole grant, study pseudonyms, Presidio over every free-text field that remains);
 *   2. omics — a minimal slice: only the declared GRCh38 regions (or quantitative features), with the
 *      VCF/CRAM header rewritten so nothing identifies the sample, the sequencer or the machine;
 *   3. wearables — only the whitelisted metrics, dates shifted with the same Δd, devices dropped.
 *
 * What this module returns is exactly what `sealDrop` encrypts and the preview shows: what you see is
 * what you share.
 */
import { sha256 } from '@noble/hashes/sha2.js';
import { ToolFailure } from '@lifemesh/dsh-health-core/host';
import type { DemandManifest, HealthOmicsService, HealthPrivacyFirewallService, HealthVaultService, OmicsSliceMode } from '@lifemesh/dsh-health-core/contracts';
import { measurementTime, measurementWindow } from '@lifemesh/dsh-health-core/util';
import { tierMeets, WEARABLE_METRIC_TYPES } from '@lifemesh/dsh-health-core/contracts';
import { toHex } from '@lifemesh/dsh-health-core/crypto';

export const DELIVERY_FORMAT = 'lifemesh.delivery.v1' as const;
export const PROVENANCE_TAG_SYSTEM = 'https://lifemesh.org/fhir/provenance';

export interface FhirEntry {
  resource: Record<string, unknown>;
}

export interface FhirBundle {
  resourceType: 'Bundle';
  type: 'collection';
  entry: FhirEntry[];
}

export interface OmicsSlice {
  mode: OmicsSliceMode;
  regions_grch38?: string[];
  feature_domains?: string[];
  variant_count: number;
  /** The cleaned, study-renamed VCF text (targeted regions). */
  vcf?: string;
  features?: Array<Record<string, unknown>>;
  /** Full raw omics, only when the user passed the genomic-risk confirmation. */
  raw?: { file_name: string; mime_type: string; byte_length: number; sha256: string; content_base64: string };
  /** Why the slice is empty (no dataset, not indexed, …). */
  note?: string;
}

export interface WearableSeries {
  metric_type: string;
  unit: string;
  granularity: 'daily';
  window: { from: string; to: string };
  points: Array<{ date: string; value: number }>;
}

export interface DeliveryPayload {
  format: typeof DELIVERY_FORMAT;
  study_pseudonym: string;
  generated_at: string;
  fhir: FhirBundle | null;
  omics: OmicsSlice | null;
  wearables: WearableSeries[] | null;
}

export interface PayloadDeps {
  vault: HealthVaultService;
  omics: Pick<HealthOmicsService, 'queryVariantsByRegion' | 'queryQuantitativeFeatures' | 'readBlobBytes'>;
  firewall: Pick<HealthPrivacyFirewallService, 'deidentifyBundle'>;
}

export interface BuildPayloadOptions {
  dateShiftDays: number;
  studyPseudonym: string;
  now: Date;
  /** Scenario C: the window of wearable data this push covers. */
  window?: { from: string; to: string };
  /** Upper bound on a full raw omics attachment. */
  maxRawOmicsBytes: number;
}

export interface BuildPayloadResult {
  payload: DeliveryPayload;
  removedIdentifierCount: { fhir: number; omics: number };
  replacedFreeTextSpans: Array<{ resourceIndex: number; path: string; placeholder: string }>;
}

/** A random per-grant date shift in [−180, +180] days (docs/04 §2.1 rule 2). */
export function randomDateShift(): number {
  const buffer = new Uint8Array(2);
  globalThis.crypto.getRandomValues(buffer);
  const day = (buffer[0]! | (buffer[1]! << 8)) % 360 - 180;
  return day < 0 ? day : day + 1;
}

/** The sample name a study sees: nothing but a function of the study pseudonym. */
export function sampleAlias(studyPseudonym: string): string {
  return `SM_${toHex(sha256(new TextEncoder().encode(studyPseudonym))).slice(0, 8).toUpperCase()}`;
}

/** The vault owns the row. Its embedded patient and secondary resources must
 * also agree with the selected subject, even for identifiable sharing. */
export function checkResource(profileId: string, resource: Record<string, unknown>, vault: HealthVaultService): void {
  const patient = vault.patientResource(profileId)?.id;
  const fail = (): never => { throw new ToolFailure('记录归属或附件范围无法核对。', 'resource_scope'); };
  if (!patient || (resource.resourceType === 'Patient' && resource.id !== patient) ||
      ['Binary', 'Bundle'].includes(String(resource.resourceType))) fail();
  for (const field of ['subject', 'patient']) {
    const ref = resource[field] as { reference?: unknown } | undefined;
    if (ref !== undefined && ref?.reference !== 'Patient/' + patient) fail();
  }
  const inspect = (node: unknown) => {
    if (!node || typeof node !== 'object') return;
    for (const [key, value] of Object.entries(node)) {
      if (key === 'contained' || key === 'data' || /attachment$/i.test(key) ||
          (key === 'reference' && typeof value === 'string' && /(?:^|\/)Patient\//.test(value) && value !== 'Patient/' + patient)) fail();
      inspect(value);
    }
  };
  inspect(resource);
}

export async function buildDeliveryPayload(profileId: string, manifest: DemandManifest, deps: PayloadDeps, options: BuildPayloadOptions): Promise<BuildPayloadResult> {
  const schema = manifest.requested_data_schema;
  const result: BuildPayloadResult = {
    payload: { format: DELIVERY_FORMAT, study_pseudonym: options.studyPseudonym, generated_at: options.now.toISOString(), fhir: null, omics: null, wearables: null },
    removedIdentifierCount: { fhir: 0, omics: 0 },
    replacedFreeTextSpans: [],
  };

  // ---- FHIR: requested types, provenance floor, Safe Harbor ----
  const types = Array.from(new Set(schema.fhir_resource_types ?? []));
  if (types.length) {
    const stored = await deps.vault.listFhirJson(profileId, types);
    const eligible = stored.filter((item) => types.includes(String(item.resource.resourceType)) && tierMeets(item.tier, manifest.min_provenance_tier));
    // Inline attachments and nested resources need a separate, explicit
    // selection. A resource type is not permission to send a file.
    for (const item of eligible) checkResource(profileId, item.resource, deps.vault);
    const deidentified = await deps.firewall.deidentifyBundle(
      profileId,
      eligible.map((item) => item.resource),
      { dateShiftDays: options.dateShiftDays, studyPseudonym: options.studyPseudonym },
    );
    if (deidentified.resources.length !== eligible.length) throw new ToolFailure('脱敏结果不完整。', 'preview_mismatch');
    const entry = deidentified.resources.map((resource, index) => {
      if (resource.resourceType !== eligible[index]!.resource.resourceType) throw new ToolFailure('脱敏结果类型不一致。', 'preview_mismatch');
      const tier = eligible[index]!.tier;
      const meta = resource.meta && typeof resource.meta === 'object' ? (resource.meta as Record<string, unknown>) : {};
      const tag = Array.isArray(meta.tag) ? (meta.tag as unknown[]) : [];
      return { resource: { ...resource, meta: { ...meta, tag: [...tag, { system: PROVENANCE_TAG_SYSTEM, code: tier }] } } };
    });
    result.payload.fhir = { resourceType: 'Bundle', type: 'collection', entry };
    result.removedIdentifierCount.fhir = deidentified.removedIdentifierCount;
    result.replacedFreeTextSpans = deidentified.replacedFreeTextSpans;
  }

  // ---- omics: the minimal slice the demand declared ----
  const sliceSpec = schema.omics_slice_spec;
  if (sliceSpec && sliceSpec.mode !== 'none') {
    result.payload.omics = await buildOmicsSlice(profileId, manifest, deps, options, result);
  }

  // ---- wearables: whitelisted metrics only ----
  const metrics = schema.wearable_metrics ?? [];
  if (metrics.length) {
    const series: WearableSeries[] = [];
    const window = options.window;
    if (!window || !window.from || !window.to) throw new ToolFailure('缺少明确的穿戴授权区间。', 'missing_window');
    measurementWindow(window.from, window.to);
    for (const metric of new Set(metrics)) {
      if (!WEARABLE_METRIC_TYPES.includes(metric as never)) throw new ToolFailure('穿戴指标未登记。', 'invalid_metric');
      const points = await deps.vault.queryWearableSeries({ profileId, metricType: metric as never,
        dateFrom: window.from, dateTo: window.to, granularity: 'daily' });
      // Keep devices distinct even when they report the same unit, without
      // including the device name or a persistent device identifier.
      const groups = new Map<string, WearableSeries>();
      for (const point of points) {
        const at = measurementTime(point.recordedAt);
        const day = at?.slice(0, 10);
        if (!day || at !== day + 'T00:00:00.000Z' || day < window.from || day >= window.to ||
            !point.unit?.trim() || !point.sourceDevice || !Number.isFinite(point.valueNum)) {
          throw new ToolFailure('穿戴数据无法核对授权范围。', 'preview_mismatch');
        }
        const key = JSON.stringify([point.sourceDevice, point.unit]);
        let group = groups.get(key);
        if (!group) {
          group = { metric_type: metric, unit: point.unit, granularity: 'daily',
            window: { from: shiftIsoDate(window.from, options.dateShiftDays)!, to: shiftIsoDate(window.to, options.dateShiftDays)! }, points: [] };
          groups.set(key, group);
        }
        const date = shiftIsoDate(day, options.dateShiftDays)!;
        if (date < group.window.from || date >= group.window.to || (group.points.at(-1)?.date ?? '') >= date) {
          throw new ToolFailure('穿戴每日汇总的日期不一致。', 'preview_mismatch');
        }
        group.points.push({ date, value: point.valueNum });
      }
      series.push(...groups.values());
    }
    result.payload.wearables = series;
  }

  return result;
}

async function buildOmicsSlice(profileId: string, manifest: DemandManifest, deps: PayloadDeps, options: BuildPayloadOptions, result: BuildPayloadResult): Promise<OmicsSlice> {
  const spec = manifest.requested_data_schema.omics_slice_spec!;
  const mode = spec.mode;
  if (mode === 'targeted_vcf_regions') {
    const regions = spec.regions_grch38 ?? [];
    const slice: OmicsSlice = { mode, regions_grch38: regions, variant_count: 0 };
    if (!regions.length) {
      slice.note = 'the demand declares no GRCh38 region';
      return slice;
    }
    const candidates = (await deps.vault.listOmicsDatasets(profileId)).filter(d => d.profileId === profileId &&
      tierMeets(d.provenanceTier, manifest.min_provenance_tier) && d.referenceGenome === 'GRCh38' &&
      ['wgs', 'wes', 'targeted_panel', 'dtc_genotyping_array'].includes(d.omicsModality));
    if (candidates.length !== 1) return { ...slice, note: 'no omics slice: dataset unavailable or ambiguous' };
    const datasetId = candidates[0]!.datasetId;
    try {
      const queried = await deps.omics.queryVariantsByRegion({ profileId, datasetId, referenceGenome: 'GRCh38', regions });
      const cleaned = cleanVcfForStudy(queried.sanitizedVcfContent, sampleAlias(options.studyPseudonym));
      const records = cleaned.text.trim().split('\n').filter(line => line && !line.startsWith('#'));
      if (queried.datasetId !== datasetId || !cleaned.text || records.length !== queried.variantCount ||
          records.some(line => line.split('\t').length > 10) ||
          records.some(line => {
            const [chrom, pos] = line.split('\t');
            return !regions.some(region => {
              const bounds = /^(?:chr)?(\d+|X|Y|M|MT):(\d+)(?:-(\d+))?$/i.exec(region);
              return bounds && bounds[1] === chrom?.replace(/^chr/i, '') && Number(pos) >= Number(bounds[2]) && Number(pos) <= Number(bounds[3] ?? bounds[2]);
            });
          })) throw new ToolFailure('组学切片范围不一致。', 'preview_mismatch');
      slice.vcf = cleaned.text;
      slice.variant_count = records.length;
      result.removedIdentifierCount.omics = cleaned.removed;
    } catch {
      slice.note = 'no omics slice: unavailable or outside scope';
    }
    return slice;
  }
  if (mode === 'quantitative_features_only') {
    const features: Array<Record<string, unknown>> = [];
    const datasets = await deps.vault.listOmicsDatasets(profileId);
    const approved = new Set(datasets.filter(d => d.profileId === profileId && tierMeets(d.provenanceTier, manifest.min_provenance_tier)).map(d => d.datasetId));
    for (const domain of new Set(spec.feature_domains ?? [])) {
      for (const v of await deps.vault.queryQuantitativeFeatures(profileId, domain)) {
        if (v.profileId !== profileId || v.featureDomain !== domain || !approved.has(v.datasetId)) continue;
        // Whitelist, never spread internal dataset IDs, metadata or future fields.
        features.push({ feature_domain: domain, featureId: v.featureId, label: v.featureLabel,
          ...(v.unitOrScale ? { unitOrScale: v.unitOrScale } : {}),
          ...(v.numericValue !== undefined ? { numericValue: v.numericValue } : {}),
          ...(v.categoricalValue !== undefined ? { categoricalValue: v.categoricalValue } : {}) });
      }
    }
    return { mode, feature_domains: spec.feature_domains ?? [], variant_count: 0, features };
  }
  if (mode === 'full_raw_omics_explicit') {
    const wanted = new Set(manifest.eligibility.stage1_omics_probes.clauses.map((clause) => clause.modality).filter(Boolean));
    const datasets = (await deps.vault.listOmicsDatasets(profileId)).filter(item => item.profileId === profileId &&
      tierMeets(item.provenanceTier, manifest.min_provenance_tier) && wanted.has(item.omicsModality));
    if (wanted.size !== 1 || datasets.length !== 1 || manifest.scenario_type !== 'B_rwd') {
      throw new ToolFailure('未指定唯一且符合要求的原始组学数据集。', 'ambiguous_dataset');
    }
    const dataset = datasets[0]!;
    const blob = await deps.vault.getBlobManifest(dataset.primaryBlobId);
    if (blob?.blobId !== dataset.primaryBlobId || blob.profileId !== profileId || blob.category !== 'omics_raw') {
      throw new ToolFailure('原始组学文件归属无法核实。', 'preview_mismatch');
    }
    let bytes: Uint8Array;
    try {
      bytes = await deps.omics.readBlobBytes(dataset.primaryBlobId, options.maxRawOmicsBytes);
    } catch (error) {
      throw new ToolFailure(`The raw ${dataset.omicsModality} file is larger than the ${Math.floor(options.maxRawOmicsBytes / 1024 / 1024)} MiB limit for a single delivery; use targeted_vcf_regions instead.`, 'raw_omics_too_large');
    }
    const extension = 'bin'; // Source file names and format labels can contain sample IDs.
    const raw = { file_name: `omics-${sampleAlias(options.studyPseudonym)}.${extension}`, mime_type: 'application/octet-stream', byte_length: bytes.byteLength, sha256: toHex(sha256(bytes)), content_base64: toBase64(bytes) };
    if (raw.byte_length === 0 || raw.byte_length > options.maxRawOmicsBytes || raw.byte_length !== blob.plaintextSizeBytes || raw.sha256 !== blob.plaintextSha256) throw new ToolFailure('文件内容已更新。', 'preview_mismatch');
    // The bytes are unredacted and potentially identifying. No removal claim.
    return { mode, variant_count: 0, raw };
  }
  return { mode, variant_count: 0 };
}

// ---- VCF header and record cleaning (docs/04 §2.2) --------------------------------------------------------

// Never forward source descriptions, population labels, FILTER names or
// arbitrary string values simply because their parent field is permitted.
const KEEP_INFO = /^(DP|AF|AC|AN)$/;
const CHROM = /^(?:chr)?(?:[1-9]|1[0-9]|2[0-2]|X|Y|M|MT)$/;
const NUMBER = /^(?:\.|[0-9]+(?:\.[0-9]+)?(?:[Ee][+-]?\d+)?)$/;
/** Per-sample fields kept: genotype and the quality summary — depth and genotype quality. */
const KEEP_FORMAT = /^(GT|DP|GQ)$/;

export interface CleanVcfResult {
  text: string;
  /** Header lines plus INFO/FORMAT fields that did not survive the rewrite. */
  removed: number;
}

/**
 * Rewrites a VCF for one study: only the file format, contig, FILTER and kept INFO/FORMAT definitions
 * survive the header (no command lines, sources, dates, read groups, centres or paths), every record
 * keeps only depth / genotype quality / allele frequency, and every sample column is renamed.
 */
export function cleanVcfForStudy(vcf: string, alias: string): CleanVcfResult {
  const lines = vcf.split(/\r?\n/);
  const keptHeader: string[] = ['##fileformat=VCFv4.2'];
  const keptDefs: string[] = [];
  let removed = 0;
  let columnLine: string[] | undefined;
  const records: string[][] = [];
  for (const line of lines) {
    if (!line.trim()) continue;
    if (line.startsWith('##')) {
      const contig = /^##contig=<ID=([^,>]+)(?:,length=(\d+))?/.exec(line);
      const def = /^##(INFO|FORMAT)=<ID=([^,>]+)/.exec(line);
      if (contig && CHROM.test(contig[1]!)) {
        keptDefs.push('##contig=<ID=' + contig[1] + (contig[2] ? ',length=' + contig[2] : '') + '>');
      } else if (def && (def[1] === 'INFO' ? KEEP_INFO : KEEP_FORMAT).test(def[2]!)) {
        const id = def[2]!;
        const count = id === 'AF' || id === 'AC' ? 'A' : '1';
        const type = id === 'AF' ? 'Float' : id === 'GT' ? 'String' : 'Integer';
        keptDefs.push('##' + def[1] + '=<ID=' + id + ',Number=' + count + ',Type=' + type + ',Description="' + id + '">');
      } else if (/^##FILTER=<ID=PASS[,>]/.test(line)) {
        keptDefs.push('##FILTER=<ID=PASS,Description="All filters passed">');
      } else removed += 1;
      continue;
    }
    if (line.startsWith('#CHROM')) {
      if (columnLine) return { text: '', removed };
      columnLine = line.split('\t');
      const expected = '#CHROM\tPOS\tID\tREF\tALT\tQUAL\tFILTER\tINFO' + (columnLine.length > 8 ? '\tFORMAT' : '');
      if (columnLine.slice(0, 9).join('\t') !== expected) return { text: '', removed };
      continue;
    }
    records.push(line.split('\t'));
  }
  if (!columnLine) return { text: '', removed };
  const sampleCount = Math.max(0, columnLine.length - 9);
  const out = [...keptHeader, ...keptDefs, [...columnLine.slice(0, 9), ...Array.from({ length: sampleCount }, (_, index) => (index === 0 ? alias : `${alias}_${index + 1}`))].join('\t')];
  let droppedInfoFields = 0;
  let droppedFormatFields = 0;
  for (const fields of records) {
    if (fields.length !== columnLine.length || !CHROM.test(fields[0]!) || !/^[1-9]\d*$/.test(fields[1]!) ||
        !/^[ACGTN]+$/.test(fields[3]!) || !/^[ACGTN]+(?:,[ACGTN]+)*$/.test(fields[4]!) || !NUMBER.test(fields[5]!)) {
      return { text: '', removed };
    }
    if (!/^(?:\.|rs\d+)$/.test(fields[2]!)) { fields[2] = '.'; removed++; }
    if (!/^(?:\.|PASS)$/.test(fields[6]!)) { fields[6] = '.'; removed++; }
    const info = (fields[7] ?? '').split(';').filter(pair => {
      const [key, values, ...extra] = pair.split('=');
      return !extra.length && KEEP_INFO.test(key!) && values?.split(',').every(value => NUMBER.test(value));
    });
    droppedInfoFields += Math.max(0, (fields[7] ?? '').split(';').filter(Boolean).length - info.length);
    const formatKeys = fields.length > 8 ? (fields[8] ?? '').split(':').filter(Boolean) : [];
    const keepIndexes = formatKeys.map((key, index) => (KEEP_FORMAT.test(key) ? index : -1)).filter((index) => index >= 0);
    droppedFormatFields += formatKeys.length - keepIndexes.length;
    const sampleColumns = fields.slice(9, 9 + sampleCount).map((column) => {
      const values = column.split(':');
      return keepIndexes.map(index => {
        const value = values[index] ?? '.';
        if ((formatKeys[index] === 'GT' ? /^(?:\d+|\.)(?:[\/|](?:\d+|\.))*$/ : /^(?:\d+|\.)$/).test(value)) return value;
        removed++;
        return '.';
      }).join(':') || '.';
    });
    out.push([...fields.slice(0, 7), info.join(';') || '.', ...(sampleColumns.length ? [keepIndexes.map((index) => formatKeys[index]!).join(':') || '.', ...sampleColumns] : [])].join('\t'));
  }
  return { text: `${out.join('\n')}\n`, removed: removed + droppedInfoFields + droppedFormatFields };
}

/** Shifts a calendar date (YYYY-MM-DD, optionally with a time) by whole days; unparseable input is returned as is. */
export function shiftIsoDate(value: string, days: number): string | undefined {
  if (!days || !/^\d{4}-\d{2}-\d{2}(?:T[\d:.]+(?:Z|[+-]\d{2}:\d{2})?)?$/.test(value)) return value || undefined;
  const shifted = new Date(new Date(value).getTime() + days * 86_400_000);
  if (Number.isNaN(shifted.getTime())) return value;
  return value.length === 10 ? shifted.toISOString().slice(0, 10) : shifted.toISOString();
}

function toBase64(bytes: Uint8Array): string {
  return Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString('base64');
}
