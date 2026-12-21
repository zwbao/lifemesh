/**
 * Tools 5–6 — variant lookup ("do I carry a BRCA1 / APOE4 / MTHFR variant?")
 * and quantitative omics features (PGS, PGx star alleles, HLA, clocks,
 * microbiome, metabolites, proteins). Answers come from the local index and
 * the encrypted TileDB store; nothing leaves the device (docs/02 §2).
 */
import type { IndexedVariantRecord, QuantitativeFeatureRecord } from '@lifemesh/dsh-health-core/contracts';
import { ACMG_SF_GENES } from '@lifemesh/dsh-health-core/util';
import { defineTool } from '@lifemesh/dsh-health-core/host';
import { PGX_MARKERS } from '../clinical/pgx.ts';
import { auditTool, fail, json, render, resolveProfile, type CopilotServices, type JsonValue } from './context.ts';


/** Approximate GRCh38 spans, used only when the variant index carries no gene symbols. */
const GENE_REGIONS: Record<string, string> = {
  BRCA1: 'chr17:43044295-43125483', BRCA2: 'chr13:32315574-32400350', APOE: 'chr19:44905791-44909393', MTHFR: 'chr1:11785723-11794412',
  CYP2D6: 'chr22:42125791-42131405', CYP2C19: 'chr10:94762684-94809416', CYP2C9: 'chr10:94938101-94986473', CYP3A5: 'chr7:99649684-99727653', CYP3A4: 'chr7:99769000-99916000',
  VKORC1: 'chr16:3110202-3113373', SLCO1B1: 'chr12:21226423-21269347', TPMT: 'chr6:18128643-18143640', DPYD: 'chr1:97542885-97653119', NUDT15: 'chr13:102482496-102511638',
  CFTR: 'chr7:117480025-117668665', HBB: 'chr11:5225464-5229395', LDLR: 'chr19:11120485-11138489', PCSK9: 'chr1:55039448-55064825', TP53: 'chr17:7668402-7687550',
  SERPINA1: 'chr14:94378612-94394719', HFE: 'chr6:26087895-26108051', F5: 'chr1:169480000-169580000', F2: 'chr11:46730000-46750000', ACE: 'chr17:61590650-61652500',
  EGFR: 'chr7:55019001-55211628', KRAS: 'chr12:25205246-25250929', IDH1: 'chr2:208248388-208266011', PIK3CA: 'chr3:179148114-179240093', PTEN: 'chr10:87863438-87971930',
  RB1: 'chr13:48303748-48481890', CDH1: 'chr16:68743923-68796628', PALB2: 'chr16:23603370-23641372', CHEK2: 'chr22:28624428-28672932', ATM: 'chr11:108222484-108369102',
  MLH1: 'chr3:37025065-37091252', MSH2: 'chr2:47406839-47473721', RYR1: 'chr19:38433274-38580343', CACNA1S: 'chr1:201070895-201157639', KCNH2: 'chr7:150944943-150978083', SCN5A: 'chr3:38548056-38608110',
};

const PATHOGENIC = /pathogenic/i;

const PGX_BY_RSID = new Map(PGX_MARKERS.map((m) => [m.rsid, m]));

function builtinAnnotation(variant: IndexedVariantRecord): Record<string, unknown> {
  const gene = variant.geneSymbol?.toUpperCase() ?? '';
  const pgx = variant.rsid ? PGX_BY_RSID.get(variant.rsid) : undefined;
  return {
    ...(pgx ? { pgx: { gene: pgx.gene, allele: pgx.allele, hgvs: pgx.hgvs, function: pgx.function } } : {}),
    ...(gene && ACMG_SF_GENES.has(gene) ? { acmgSecondaryFinding: true } : {}),
  };
}

function priorityScore(variant: IndexedVariantRecord): number {
  const clnsig = variant.clinvarClnsig ?? '';
  let score = 0;
  if (PATHOGENIC.test(clnsig)) score += 100;
  if (variant.pgxGeneFlag || (variant.rsid && PGX_BY_RSID.has(variant.rsid))) score += 50;
  if (variant.geneSymbol && ACMG_SF_GENES.has(variant.geneSymbol.toUpperCase())) score += 30;
  if (variant.consequence && /frameshift|stop_gained|splice_acceptor|splice_donor|start_lost|stop_lost/.test(variant.consequence)) score += 20;
  else if (variant.consequence && /missense|inframe/.test(variant.consequence)) score += 10;
  if ((variant.gnomadAfGlobal ?? 1) < 0.01) score += 5;
  if ((variant.caddPhred ?? 0) >= 20) score += 5;
  return score;
}

export function variantTool(services: CopilotServices) {
  return defineTool({
    name: 'health_query_omics_variant',
    description:
      'Look up the user\u2019s own genetic variants by gene symbol (BRCA1, APOE, MTHFR, CYP2C19…), rsID or GRCh38 region. Returns genotype, read depth, allele balance and annotations (ClinVar/gnomAD/CADD when the dataset carries them, plus built-in PGx star-allele and ACMG secondary-finding flags). Milliseconds; runs entirely on the encrypted local store.',
    parameters: {
      profile_id: { type: 'string', description: 'Profile id. Omit for the active profile.' },
      genes: { type: 'array', items: { type: 'string' }, description: 'Gene symbols, e.g. ["BRCA1","APOE"].' },
      rsids: { type: 'array', items: { type: 'string' }, description: 'dbSNP rsIDs, e.g. ["rs429358","rs4244285"].' },
      regions: { type: 'array', items: { type: 'string' }, description: 'GRCh38 regions, e.g. ["chr17:43044295-43125483"].' },
      min_read_depth: { type: 'integer', description: 'Ignore calls below this depth (default 10).' },
      max_results: { type: 'integer', description: 'Cap on variants listed (default 25, max 200).' },
    },
    output: { schema: { type: 'json' }, render },
    async execute(args): Promise<JsonValue> {
      const profile = await resolveProfile(services, args.profile_id);
      if (!args.genes?.length && !args.rsids?.length && !args.regions?.length) fail('Give genes, rsids or regions.', 'missing_argument');
      const minDepth = args.min_read_depth ?? 10;
      const datasets = await services.vault.listOmicsDatasets(profile.profileId);
      const variantDatasets = datasets.filter((d) => ['wgs', 'wes', 'targeted_panel', 'dtc_genotyping_array'].includes(d.omicsModality));
      const indexed = variantDatasets.filter((d) => d.indexedStatus === 'ready');
      if (!indexed.length) {
        await auditTool(services, 'health_query_omics_variant', args, profile.profileId, { indexedDatasets: 0 });
        return json({ profileId: profile.profileId, found: false, reason: variantDatasets.length ? 'Raw data exist, but no variant index is ready. Check health_import_status (omics). This does not establish a negative result.' : 'No variant dataset is registered in this profile.', datasets: datasets.map((d) => ({ datasetId: d.datasetId, modality: d.omicsModality, indexedStatus: d.indexedStatus })) });
      }
      const rows = new Map<string, IndexedVariantRecord>();
      const regions = [...(args.regions ?? [])];
      const unannotatedGenes: string[] = [];
      if (args.genes?.length) {
        const bySymbol = await services.vault.queryVariantsIndex({ profileId: profile.profileId, genes: args.genes, limit: 500 });
        for (const row of bySymbol) rows.set(`${row.chrom}:${row.pos}:${row.refAllele}:${row.altAllele}`, row);
        for (const gene of args.genes) {
          const symbol = gene.toUpperCase();
          if (![...rows.values()].some((r) => r.geneSymbol?.toUpperCase() === symbol)) {
            const region = GENE_REGIONS[symbol];
            if (region) regions.push(region);
            else unannotatedGenes.push(symbol);
          }
        }
      }
      if (args.rsids?.length) for (const row of await services.vault.queryVariantsIndex({ profileId: profile.profileId, rsids: args.rsids, limit: 500 })) rows.set(`${row.chrom}:${row.pos}:${row.refAllele}:${row.altAllele}`, row);
      let fromRegion = false;
      let regionError: string | undefined;
      if (regions.length) {
        try {
          for (const dataset of indexed) {
            const slice = await services.omics.queryVariantsByRegion({ profileId: profile.profileId, datasetId: dataset.datasetId, referenceGenome: 'GRCh38', regions, minReadDepth: minDepth });
            fromRegion = true;
            for (const v of slice.variants) {
              const key = `${v.chrom}:${v.pos}:${v.ref}:${v.alt}`;
              const existing = rows.get(key);
              rows.set(key, existing ?? { variantUid: `slice-${key}`, updatedAt: new Date().toISOString(), profileId: profile.profileId, datasetId: dataset.datasetId, referenceGenome: 'GRCh38', chrom: v.chrom, pos: v.pos, refAllele: v.ref, altAllele: v.alt, genotype: v.genotype, ...(v.readDepth !== undefined ? { readDepth: v.readDepth } : {}), ...(v.rsid ? { rsid: v.rsid } : {}), ...(v.geneSymbol ? { geneSymbol: v.geneSymbol } : {}), ...(v.hgvsP ? { hgvsP: v.hgvsP } : {}), ...(v.clinvarClnsig ? { clinvarClnsig: v.clinvarClnsig } : {}) });
            }
          }
        } catch (error) {
          regionError = error instanceof Error ? error.message : String(error);
        }
      }
      const list = [...rows.values()].filter((v) => v.readDepth !== undefined && Number.isSafeInteger(v.readDepth) && v.readDepth >= minDepth).sort((a, b) => priorityScore(b) - priorityScore(a));
      const cap = Math.min(Math.max(args.max_results ?? 25, 1), 200);
      const shown = list.slice(0, cap);
      const genesHit = new Set(shown.map((v) => v.geneSymbol?.toUpperCase()).filter((g): g is string => !!g));
      const genesWithoutVariants = (args.genes ?? []).map((g) => g.toUpperCase()).filter((g) => !genesHit.has(g));
      await auditTool(services, 'health_query_omics_variant', args, profile.profileId, { variants: list.length, regions: regions.length });
      return json({
        profileId: profile.profileId,
        datasets: indexed.map((d) => ({ datasetId: d.datasetId, modality: d.omicsModality, coverage: d.meanCoverageX, provenanceTier: d.provenanceTier })),
        found: list.length > 0,
        variantCount: list.length,
        truncated: list.length > cap,
        pathogenicLike: shown.filter((v) => PATHOGENIC.test(v.clinvarClnsig ?? '')).length,
        pgxMarkers: shown.filter((v) => v.rsid && PGX_BY_RSID.has(v.rsid)).length,
        genesHit: [...genesHit],
        ...(genesWithoutVariants.length ? { genesWithoutVariants } : {}),
        ...(unannotatedGenes.length ? { genesNeedingRegions: unannotatedGenes } : {}),
        ...(fromRegion ? {} : { note: `region slices unavailable (${regionError ?? 'no region queried'}); index rows only — absence is not evidence of reference` }),
        variants: shown.map((v) => ({
          chrom: v.chrom, pos: v.pos, ref: v.refAllele, alt: v.altAllele, genotype: v.genotype, readDepth: v.readDepth, alleleBalance: v.alleleBalance,
          rsid: v.rsid, gene: v.geneSymbol, hgvsC: v.hgvsC, hgvsP: v.hgvsP, consequence: v.consequence,
          clinvar: { significance: v.clinvarClnsig, reviewStars: v.clinvarReviewStars, version: v.clinvarVersionDate },
          gnomad: { afGlobal: v.gnomadAfGlobal, afPopmax: v.gnomadAfPopmax },
          caddPhred: v.caddPhred,
          somatic: v.isSomatic ?? false,
          builtin: builtinAnnotation(v),
        })),
        annotationNote: 'ClinVar/gnomAD/CADD fields come from the imported dataset when it carries them; otherwise only built-in PGx and ACMG-SF flags are available offline.',
        absenceNote: genesWithoutVariants.length ? 'No variant rows were found for some genes. With a whole-genome dataset this usually means homozygous reference; with a panel or array it means the gene was not covered. Check the dataset modality before concluding.' : undefined,
      });
    },
  });
}

const DOMAIN_NOTES: Record<string, string> = {
  pgs_score: 'Polygenic score. Compare only within the same score version and ancestry; a percentile is relative to the score\u2019s reference population, not a diagnosis.',
  pgx_star_allele: 'Star alleles / phenotypes feed the CPIC guidance used by health_check_ddi_and_pgx.',
  hla_type: 'HLA type relevant to HLA-B*15:02 (carbamazepine), HLA-B*58:01 (allopurinol), HLA-B*57:01 (abacavir) warnings.',
  epigenetic_clock: 'Epigenetic age; the difference from chronological age (age acceleration) is an association, not a diagnosis.',
  microbiome_taxon: 'Relative abundance of a taxon; reference ranges vary strongly by kit and population.',
  metabolite: 'Standardised concentration (usually z-score or µmol/L); interpret against the assay\u2019s reference range.',
  protein_abundance: 'Standardised protein abundance (NPX or z-score); interpret against the assay\u2019s reference range.',
  rna_pathway_score: 'Pathway activity score (z-score relative to the cohort).',
};

export function featuresTool(services: CopilotServices) {
  return defineTool({
    name: 'health_query_omics_features',
    description:
      'Individual omics data. Never use for discovery, coverage or counts (health_import_status already covers those). Explicit detail requests only. Results for the profile: polygenic scores, PGx star alleles, HLA types, epigenetic clock, microbiome taxa, metabolites and protein abundance, with population percentile and phenotype category where available.',
    parameters: {
      profile_id: { type: 'string', description: 'Profile id. Omit for the active profile.' },
      domain: { type: 'string', enum: ['pgs_score', 'pgx_star_allele', 'hla_type', 'epigenetic_clock', 'microbiome_taxon', 'metabolite', 'protein_abundance', 'rna_pathway_score'], required: true, description: 'Feature domain.' },
      feature_ids: { type: 'array', items: { type: 'string' }, description: 'Restrict to these feature ids (e.g. score names, gene symbols, metabolite ids).' },
    },
    output: { schema: { type: 'json' }, render },
    async execute(args): Promise<JsonValue> {
      const profile = await resolveProfile(services, args.profile_id);
      const rows: QuantitativeFeatureRecord[] = await services.vault.queryQuantitativeFeatures(profile.profileId, args.domain, args.feature_ids?.length ? args.feature_ids : undefined);
      await auditTool(services, 'health_query_omics_features', args, profile.profileId, { features: rows.length, domain: args.domain });
      const datasets = await services.vault.listOmicsDatasets(profile.profileId);
      return json({
        domain: args.domain,
        note: DOMAIN_NOTES[args.domain],
        features: rows.map((r) => ({
          featureId: r.featureId,
          label: r.featureLabel,
          ...(r.numericValue !== undefined ? { value: r.numericValue } : {}),
          ...(r.categoricalValue !== undefined ? { category: r.categoricalValue } : {}),
          unitOrScale: r.unitOrScale ?? null,
          populationPercentile: typeof r.metadata?.population_percentile === 'number' ? r.metadata.population_percentile : typeof r.metadata?.percentile === 'number' ? r.metadata.percentile : null,
          metadata: r.metadata ?? null,
          dataset: datasets.find((d) => d.datasetId === r.datasetId) ? { modality: datasets.find((d) => d.datasetId === r.datasetId)!.omicsModality, provenanceTier: datasets.find((d) => d.datasetId === r.datasetId)!.provenanceTier } : null,
        })),
        ...(rows.length ? {} : { hint: `No ${args.domain} features stored for this profile yet.` }),
      });
    },
  });
}
