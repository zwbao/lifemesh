/**
 * Omics metadata: `omics_datasets`, the high-value `omics_variants_index`
 * (the multi-million-variant truth lives in the encrypted TileDB array) and
 * `omics_quantitative_features`.
 */
import type { IndexedVariantInput, IndexedVariantRecord, OmicsModality, QuantitativeFeatureInput, QuantitativeFeatureRecord } from '@lifemesh/dsh-health-core/contracts';
import type { FeatureDomain, OmicsDatasetInput, OmicsDatasetRecord, ReferenceGenomeOrNA, VariantIndexQuery } from '@lifemesh/dsh-health-core/contracts';
import { newDatasetId } from '@lifemesh/dsh-health-core/util';
import type { VaultDatabase } from '../database.ts';
import { now, parseJson, toJson, toBool, type Row } from './helpers.ts';

const DATASET_COLUMNS =
  'dataset_id, profile_id, omics_modality, sample_type, collection_date, sequencing_platform, reference_genome, mean_coverage_x, raw_file_format, primary_blob_id, supplementary_blob_ids_json, tiledb_array_uri, qc_metrics_json, attestation_id, provenance_tier, indexed_status, created_at';

function toDataset(row: Row): OmicsDatasetRecord {
  return {
    datasetId: row.dataset_id as string,
    profileId: row.profile_id as string,
    omicsModality: row.omics_modality as OmicsModality,
    sampleType: row.sample_type as string,
    ...(row.collection_date ? { collectionDate: row.collection_date as string } : {}),
    ...(row.sequencing_platform ? { sequencingPlatform: row.sequencing_platform as string } : {}),
    ...(row.reference_genome ? { referenceGenome: row.reference_genome as ReferenceGenomeOrNA } : {}),
    ...(row.mean_coverage_x === null ? {} : { meanCoverageX: row.mean_coverage_x as number }),
    rawFileFormat: row.raw_file_format as string,
    primaryBlobId: row.primary_blob_id as string,
    ...(row.supplementary_blob_ids_json ? { supplementaryBlobIds: parseJson<string[]>(row.supplementary_blob_ids_json as string) } : {}),
    ...(row.tiledb_array_uri ? { tiledbArrayUri: row.tiledb_array_uri as string } : {}),
    ...(row.qc_metrics_json ? { qcMetrics: parseJson<Record<string, unknown>>(row.qc_metrics_json as string) } : {}),
    attestationId: row.attestation_id as string,
    provenanceTier: row.provenance_tier as OmicsDatasetRecord['provenanceTier'],
    indexedStatus: row.indexed_status as OmicsDatasetRecord['indexedStatus'],
    createdAt: row.created_at as string,
  };
}

export function insertOmicsDataset(db: VaultDatabase, input: OmicsDatasetInput, datasetId = newDatasetId()): OmicsDatasetRecord {
  db.prepare(`INSERT INTO omics_datasets (${DATASET_COLUMNS}) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(
    datasetId,
    input.profileId,
    input.omicsModality,
    input.sampleType,
    input.collectionDate ?? null,
    input.sequencingPlatform ?? null,
    input.referenceGenome ?? null,
    input.meanCoverageX ?? null,
    input.rawFileFormat,
    input.primaryBlobId,
    toJson(input.supplementaryBlobIds) ?? null,
    input.tiledbArrayUri ?? null,
    toJson(input.qcMetrics) ?? null,
    input.attestationId,
    input.provenanceTier,
    'pending',
    now(),
  );
  return getOmicsDataset(db, datasetId)!;
}

export function getOmicsDataset(db: VaultDatabase, datasetId: string): OmicsDatasetRecord | undefined {
  const row = db.prepare(`SELECT ${DATASET_COLUMNS} FROM omics_datasets WHERE dataset_id = ?`).get(datasetId) as Row | undefined;
  return row ? toDataset(row) : undefined;
}

export function listOmicsDatasets(db: VaultDatabase, profileId: string, modality?: OmicsModality): OmicsDatasetRecord[] {
  const rows = (
    modality
      ? db.prepare(`SELECT ${DATASET_COLUMNS} FROM omics_datasets WHERE profile_id = ? AND omics_modality = ? ORDER BY collection_date DESC`).all(profileId, modality)
      : db.prepare(`SELECT ${DATASET_COLUMNS} FROM omics_datasets WHERE profile_id = ? ORDER BY collection_date DESC, created_at DESC`).all(profileId)
  ) as Row[];
  return rows.map(toDataset);
}

const DATASET_PATCH: Record<string, string> = {
  tiledbArrayUri: 'tiledb_array_uri',
  indexedStatus: 'indexed_status',
  qcMetrics: 'qc_metrics_json',
  meanCoverageX: 'mean_coverage_x',
  referenceGenome: 'reference_genome',
  supplementaryBlobIds: 'supplementary_blob_ids_json',
};

export function updateOmicsDataset(db: VaultDatabase, datasetId: string, patch: Partial<OmicsDatasetRecord>): void {
  const sets: string[] = [];
  const values: unknown[] = [];
  for (const [key, column] of Object.entries(DATASET_PATCH)) {
    const value = patch[key as keyof OmicsDatasetRecord];
    if (value === undefined) continue;
    sets.push(`${column} = ?`);
    values.push(typeof value === 'object' ? toJson(value) : value);
  }
  if (!sets.length) return;
  values.push(datasetId);
  db.prepare(`UPDATE omics_datasets SET ${sets.join(', ')} WHERE dataset_id = ?`).run(...values);
}

// ---- variants index ----

const VARIANT_COLUMNS =
  'variant_uid, profile_id, dataset_id, reference_genome, chrom, pos, ref_allele, alt_allele, genotype, read_depth, allele_balance, rsid, gene_symbol, hgvs_c, hgvs_p, consequence, clinvar_clnsig, clinvar_review_stars, clinvar_version_date, gnomad_af_global, gnomad_af_popmax, cadd_phred, is_somatic, pgx_gene_flag, updated_at';

export function variantKey(row: Pick<IndexedVariantInput, 'profileId' | 'chrom' | 'pos' | 'refAllele' | 'altAllele' | 'referenceGenome'>): string {
  return `${row.referenceGenome}:${row.chrom}:${row.pos}:${row.refAllele}:${row.altAllele}`.toLowerCase();
}

function toVariant(row: Row): IndexedVariantRecord {
  return {
    variantUid: row.variant_uid as string,
    profileId: row.profile_id as string,
    datasetId: row.dataset_id as string,
    referenceGenome: row.reference_genome as string,
    chrom: row.chrom as string,
    pos: row.pos as number,
    refAllele: row.ref_allele as string,
    altAllele: row.alt_allele as string,
    genotype: row.genotype as string,
    ...(row.read_depth === null ? {} : { readDepth: row.read_depth as number }),
    ...(row.allele_balance === null ? {} : { alleleBalance: row.allele_balance as number }),
    ...(row.rsid ? { rsid: row.rsid as string } : {}),
    ...(row.gene_symbol ? { geneSymbol: row.gene_symbol as string } : {}),
    ...(row.hgvs_c ? { hgvsC: row.hgvs_c as string } : {}),
    ...(row.hgvs_p ? { hgvsP: row.hgvs_p as string } : {}),
    ...(row.consequence ? { consequence: row.consequence as string } : {}),
    ...(row.clinvar_clnsig ? { clinvarClnsig: row.clinvar_clnsig as string } : {}),
    ...(row.clinvar_review_stars === null ? {} : { clinvarReviewStars: row.clinvar_review_stars as number }),
    ...(row.clinvar_version_date ? { clinvarVersionDate: row.clinvar_version_date as string } : {}),
    ...(row.gnomad_af_global === null ? {} : { gnomadAfGlobal: row.gnomad_af_global as number }),
    ...(row.gnomad_af_popmax === null ? {} : { gnomadAfPopmax: row.gnomad_af_popmax as number }),
    ...(row.cadd_phred === null ? {} : { caddPhred: row.cadd_phred as number }),
    isSomatic: toBool(row.is_somatic),
    pgxGeneFlag: toBool(row.pgx_gene_flag),
    updatedAt: row.updated_at as string,
  };
}

/** Upsert by (profile, genome, chrom, pos, ref, alt); later annotations (a newer ClinVar release) win. */
export function upsertVariantsIndex(db: VaultDatabase, rows: IndexedVariantInput[]): number {
  const existing = db.prepare(`SELECT variant_uid FROM omics_variants_index WHERE profile_id = ? AND reference_genome = ? AND chrom = ? AND pos = ? AND ref_allele = ? AND alt_allele = ?`);
  // A re-index may carry only a few fields (e.g. a newer ClinVar release): values it omits stay as they were.
  const update = db.prepare(
    `UPDATE omics_variants_index SET dataset_id = COALESCE(?, dataset_id), genotype = COALESCE(?, genotype), read_depth = COALESCE(?, read_depth),
       allele_balance = COALESCE(?, allele_balance), rsid = COALESCE(?, rsid), gene_symbol = COALESCE(?, gene_symbol), hgvs_c = COALESCE(?, hgvs_c),
       hgvs_p = COALESCE(?, hgvs_p), consequence = COALESCE(?, consequence), clinvar_clnsig = COALESCE(?, clinvar_clnsig),
       clinvar_review_stars = COALESCE(?, clinvar_review_stars), clinvar_version_date = COALESCE(?, clinvar_version_date), gnomad_af_global = COALESCE(?, gnomad_af_global),
       gnomad_af_popmax = COALESCE(?, gnomad_af_popmax), cadd_phred = COALESCE(?, cadd_phred), is_somatic = COALESCE(?, is_somatic),
       pgx_gene_flag = COALESCE(?, pgx_gene_flag), updated_at = ? WHERE variant_uid = ?`,
  );
  const insert = db.prepare(`INSERT INTO omics_variants_index (${VARIANT_COLUMNS}) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`);
  let written = 0;
  const run = () => {
    const ts = now();
    for (const row of rows) {
      const found = existing.get(row.profileId, row.referenceGenome, row.chrom, row.pos, row.refAllele, row.altAllele) as Row | undefined;
      if (found) {
        update.run(
          row.datasetId, row.genotype, row.readDepth ?? null, row.alleleBalance ?? null, row.rsid ?? null, row.geneSymbol ?? null, row.hgvsC ?? null, row.hgvsP ?? null, row.consequence ?? null,
          row.clinvarClnsig ?? null, row.clinvarReviewStars ?? null, row.clinvarVersionDate ?? null, row.gnomadAfGlobal ?? null, row.gnomadAfPopmax ?? null, row.caddPhred ?? null,
          row.isSomatic === undefined ? null : row.isSomatic ? 1 : 0, row.pgxGeneFlag === undefined ? null : row.pgxGeneFlag ? 1 : 0, ts, found.variant_uid,
        );
      } else {
        insert.run(
          `${row.profileId}:${variantKey(row)}`, row.profileId, row.datasetId, row.referenceGenome, row.chrom, row.pos, row.refAllele, row.altAllele, row.genotype, row.readDepth ?? null,
          row.alleleBalance ?? null, row.rsid ?? null, row.geneSymbol ?? null, row.hgvsC ?? null, row.hgvsP ?? null, row.consequence ?? null, row.clinvarClnsig ?? null,
          row.clinvarReviewStars ?? null, row.clinvarVersionDate ?? null, row.gnomadAfGlobal ?? null, row.gnomadAfPopmax ?? null, row.caddPhred ?? null, row.isSomatic ? 1 : 0,
          row.pgxGeneFlag ? 1 : 0, ts,
        );
      }
      written++;
    }
  };
  if (rows.length) db.transaction(run)();
  return written;
}

/** `chr7:55019017-55211628` → `{ chrom, start, end }`; undefined when malformed. */
export function parseRegion(region: string): { chrom: string; start: number; end: number } | undefined {
  const m = /^(chr[\w.]+):(\d+)-(\d+)$/i.exec(region.trim());
  if (!m) return undefined;
  return { chrom: normaliseChrom(m[1]!), start: Number(m[2]), end: Number(m[3]) };
}

export function normaliseChrom(chrom: string): string {
  const c = chrom.replace(/^chr/i, '');
  const upper = c === 'm' || c === 'mt' ? 'M' : c;
  return `chr${upper}`;
}

export function queryVariantsIndex(db: VaultDatabase, query: VariantIndexQuery): IndexedVariantRecord[] {
  const where: string[] = ['profile_id = ?'];
  const values: unknown[] = [query.profileId];
  if (query.datasetId) {
    where.push('dataset_id = ?');
    values.push(query.datasetId);
  }
  if (query.genes?.length) {
    where.push(`upper(gene_symbol) IN (${query.genes.map(() => 'UPPER(?)').join(',')})`);
    values.push(...query.genes);
  }
  if (query.rsids?.length) {
    where.push(`rsid IN (${query.rsids.map(() => '?').join(',')})`);
    values.push(...query.rsids);
  }
  if (query.clinvarOnly) where.push("clinvar_clnsig IS NOT NULL AND clinvar_clnsig NOT IN ('Benign', 'Likely_benign')");
  const regions = (query.regions ?? []).map(parseRegion).filter((r): r is { chrom: string; start: number; end: number } => r !== undefined);
  if (regions.length) {
    where.push(`(${regions.map(() => '(chrom = ? AND pos BETWEEN ? AND ?)').join(' OR ')})`);
    for (const r of regions) values.push(r.chrom, r.start, r.end);
  }
  const limit = Math.min(query.limit ?? 1000, 20_000);
  const rows = db.prepare(`SELECT ${VARIANT_COLUMNS} FROM omics_variants_index WHERE ${where.join(' AND ')} ORDER BY chrom, pos LIMIT ?`).all(...values, limit) as Row[];
  return rows.map(toVariant);
}

// ---- quantitative features ----

const QF_COLUMNS = 'feature_uid, profile_id, dataset_id, feature_domain, feature_id, feature_label, numeric_value, categorical_value, unit_or_scale, metadata_json, computed_at';

function toFeature(row: Row): QuantitativeFeatureRecord {
  return {
    featureUid: row.feature_uid as string,
    profileId: row.profile_id as string,
    datasetId: row.dataset_id as string,
    featureDomain: row.feature_domain as FeatureDomain,
    featureId: row.feature_id as string,
    featureLabel: row.feature_label as string,
    ...(row.numeric_value === null ? {} : { numericValue: row.numeric_value as number }),
    ...(row.categorical_value ? { categoricalValue: row.categorical_value as string } : {}),
    ...(row.unit_or_scale ? { unitOrScale: row.unit_or_scale as string } : {}),
    ...(row.metadata_json ? { metadata: parseJson<Record<string, unknown>>(row.metadata_json as string) } : {}),
    computedAt: row.computed_at as string,
  };
}

export function upsertQuantitativeFeatures(db: VaultDatabase, rows: QuantitativeFeatureInput[]): number {
  const existing = db.prepare(`SELECT feature_uid FROM omics_quantitative_features WHERE profile_id = ? AND dataset_id = ? AND feature_domain = ? AND feature_id = ?`);
  const update = db.prepare(`UPDATE omics_quantitative_features SET feature_label = ?, numeric_value = ?, categorical_value = ?, unit_or_scale = ?, metadata_json = ?, computed_at = ? WHERE feature_uid = ?`);
  const insert = db.prepare(`INSERT INTO omics_quantitative_features (${QF_COLUMNS}) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`);
  const run = () => {
    for (const row of rows) {
      const ts = now();
      const found = existing.get(row.profileId, row.datasetId, row.featureDomain, row.featureId) as Row | undefined;
      if (found) {
        update.run(row.featureLabel, row.numericValue ?? null, row.categoricalValue ?? null, row.unitOrScale ?? null, toJson(row.metadata) ?? null, ts, found.feature_uid);
      } else {
        insert.run(`${row.profileId}:${row.datasetId}:${row.featureDomain}:${row.featureId}`, row.profileId, row.datasetId, row.featureDomain, row.featureId, row.featureLabel, row.numericValue ?? null, row.categoricalValue ?? null, row.unitOrScale ?? null, toJson(row.metadata) ?? null, ts);
      }
    }
  };
  if (rows.length) db.transaction(run)();
  return rows.length;
}

export function queryQuantitativeFeatures(db: VaultDatabase, profileId: string, domain?: string, featureIds?: string[]): QuantitativeFeatureRecord[] {
  const where: string[] = ['profile_id = ?'];
  const values: unknown[] = [profileId];
  if (domain) {
    where.push('feature_domain = ?');
    values.push(domain);
  }
  if (featureIds?.length) {
    where.push(`feature_id IN (${featureIds.map(() => '?').join(',')})`);
    values.push(...featureIds);
  }
  return (db.prepare(`SELECT ${QF_COLUMNS} FROM omics_quantitative_features WHERE ${where.join(' AND ')} ORDER BY feature_domain, feature_id`).all(...values) as Row[]).map(toFeature);
}
