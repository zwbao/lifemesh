/**
 * Identify an omics file from its name and first bytes, locally and without the
 * sidecar, so a file can be classified *before* it is encrypted (docs/01 §4.1).
 */
import { inflateRawSync } from 'node:zlib';
import type { OmicsFileFormat } from '@lifemesh/dsh-health-core/contracts';
import type { OmicsModality } from '@lifemesh/dsh-health-core/contracts';

export type DetectedFormat = {
  format: OmicsFileFormat;
  modality: string;
  gzip: boolean;
  bgzf: boolean;
  evidence: Record<string, unknown>;
};

const MAGIC_HDF5 = Buffer.from([0x89, 0x48, 0x44, 0x46, 0x0d, 0x0a, 0x1a, 0x0a]);
const MAGIC_PARQUET = Buffer.from('PAR1', 'latin1');
const MAGIC_PLINK_BED = Buffer.from([0x6c, 0x1b, 0x01]);

function startsWith(head: Buffer, prefix: string | Buffer): boolean {
  const bytes = typeof prefix === 'string' ? Buffer.from(prefix, 'latin1') : prefix;
  return head.length >= bytes.length && head.subarray(0, bytes.length).equals(bytes);
}

function inflateFirstBlock(bgzf: Buffer): string {
  // Only the first BGZF block is needed for a magic string (BAM, compressed VCF).
  try {
    const bsize = bgzf.readUInt16LE(16) + 1;
    const block = bgzf.subarray(0, Math.min(bsize, bgzf.length));
    const deflate = block.subarray(18, block.length - 8);
    return inflateRawSync(deflate, { finishFlush: 1 }).toString('latin1');
  } catch {
    return '';
  }
}

export function detectOmicsFormat(filename: string, head: Buffer): DetectedFormat {
  const lower = filename.toLowerCase();
  const gzip = head.length > 2 && head[0] === 0x1f && head[1] === 0x8b;
  const bgzf = gzip && (head[3]! & 4) !== 0 && head[12] === 0x42 && head[13] === 0x43;
  const text = head.subarray(0, 4096).toString('latin1');
  const inflated = bgzf ? inflateFirstBlock(head) : '';
  const evidence: Record<string, unknown> = { gzip, bgzf, suffix: lower.slice(lower.lastIndexOf('.')) };
  const pick = (format: OmicsFileFormat, modality: string): DetectedFormat => ({ format, modality, gzip, bgzf, evidence });

  if (startsWith(head, 'BCF\x02\x02')) return pick('bcf', 'wgs');
  if (startsWith(head, 'CRAM')) return pick('cram', 'wgs');
  if (startsWith(head, MAGIC_PLINK_BED) || lower.endsWith('.bed')) return pick('plink', 'dtc_genotyping_array');
  if (lower.endsWith('.bim') || lower.endsWith('.fam') || lower.endsWith('.pgen') || lower.endsWith('.pvar') || lower.endsWith('.psam')) {
    return pick('plink', 'dtc_genotyping_array');
  }
  if (startsWith(head, MAGIC_HDF5) || lower.endsWith('.h5ad')) return pick(lower.endsWith('.h5ad') ? 'h5ad' : 'idat', lower.endsWith('.h5ad') ? 'scrnaseq' : 'epigenetics_methylation');
  if (lower.endsWith('.zarr') || lower.includes('.zarr/')) return pick('zarr', 'spatial_transcriptomics');
  if (startsWith(head, MAGIC_PARQUET) || lower.endsWith('.parquet')) return pick('parquet', lower.includes('beta') || lower.includes('methyl') ? 'epigenetics_methylation' : 'proteomics_affinity');
  if (bgzf && (inflated.startsWith('BAM\x01') || lower.endsWith('.bam'))) return pick('bam', 'wgs');
  if (inflated.startsWith('##fileformat=VCF') || startsWith(head, '##fileformat=VCF') || /\.vcf(\.gz)?$/.test(lower) || lower.endsWith('.gvcf') || lower.endsWith('.gvcf.gz')) {
    const isJoint = /joint|cohort|panel_of_normals/.test(lower);
    return pick('vcf', isJoint ? 'targeted_panel' : /\.wes|exome/.test(lower) ? 'wes' : 'wgs');
  }
  if (/\.(fq|fastq)(\.gz)?$/.test(lower)) return pick('fastq', 'wgs');
  if (/# This data file is provided by 23andMe|rsid\tchromosome\tposition genotype|AncestryDNA/i.test(text) || /23andme|ancestry|wegene|microdot|ftdna/i.test(lower)) {
    return pick('23andme', 'dtc_genotyping_array');
  }
  if (lower.endsWith('.mzml') || lower.endsWith('.mzxml') || lower.endsWith('.raw')) return pick('mzml', lower.includes('olink') ? 'proteomics_affinity' : 'proteomics_ms');
  if (lower.endsWith('.mztab')) return pick('mztab', 'proteomics_ms');
  if (lower.endsWith('.idat')) return pick('idat', 'epigenetics_methylation');
  if (lower.endsWith('.biom')) return pick('biom', 'microbiome_metagenomics');
  if (/kraken|bracken|metaphlan|humann|species_abundance/.test(lower)) return pick('kraken_tsv', 'microbiome_metagenomics');
  if (lower.endsWith('.bw') || lower.endsWith('.bigwig')) return pick('bigwig', 'epigenetics_atac');
  if (lower.endsWith('.bedgraph') || lower.endsWith('.bdg')) return pick('bedgraph', 'epigenetics_methylation');
  if (/airr|tcr|bcr|clonotype|vdj/.test(lower) || /sequence_id\t.*v_call/.test(text)) return pick('airr_tsv', 'immune_repertoire');
  if (lower.endsWith('.tsv') || lower.endsWith('.txt') || lower.endsWith('.csv')) return pick('csv', 'unknown');
  if (lower.endsWith('.loom')) return pick('h5ad', 'scrnaseq');
  if (lower.endsWith('.cdf') || lower.endsWith('.nmrml')) return pick('mzml', 'metabolomics_ms');
  return pick('unknown', 'unknown');
}

/** Modalities whose raw files carry variants and are therefore indexed into TileDB + `omics_variants_index`. */
export const VARIANT_MODALITIES: ReadonlySet<string> = new Set(['wgs', 'wes', 'targeted_panel', 'dtc_genotyping_array']);

export const VARIANT_FORMATS: ReadonlySet<OmicsFileFormat> = new Set(['vcf', 'bcf', '23andme', 'plink']);

export function mimeTypeFor(format: OmicsFileFormat, gzip: boolean): string {
  switch (format) {
    case 'vcf':
      return gzip ? 'application/gzip' : 'text/plain';
    case 'bcf':
      return 'application/x-bcf';
    case 'cram':
      return 'application/x-cram';
    case 'bam':
      return 'application/x-bam';
    case 'fastq':
      return gzip ? 'application/gzip' : 'text/plain';
    case 'h5ad':
    case 'idat':
      return 'application/x-hdf5';
    case 'parquet':
      return 'application/vnd.apache.parquet';
    case 'mzml':
      return 'application/xml';
    default:
      return 'application/octet-stream';
  }
}

export function isVariantModality(modality: OmicsModality): boolean {
  return VARIANT_MODALITIES.has(modality);
}
