/**
 * JSON-RPC 2.0 method map for the Python sidecar (`sidecar/lifemesh-bio-sidecar`,
 * `src/lifemesh_sidecar/rpc_server.py`). Every file-consuming method receives a
 * loopback range-proxy URL plus its one-time bearer token rather than file bytes
 * (docs/05 §3): the sidecar streams the exact byte ranges it needs through the
 * proxy, which decrypts only those `.lmenc` chunks in memory.
 */

export interface SidecarCapabilities {
  python: string;
  version: string;
  /** Optional engines that are importable in the managed venv. */
  engines: {
    pdfplumber: boolean;
    docling: boolean;
    paddleocr: boolean;
    presidio: boolean;
    presidioZhModel: boolean;
    presidioEnModel: boolean;
    pysam: boolean;
    tiledb: boolean;
    tiledbvcf: boolean;
    pymc: boolean;
    opendp: boolean;
    anndata: boolean;
    pyopenms: boolean;
    scikitBio: boolean;
    openCravat: boolean;
    polarsBio: boolean;
    pyhanko: boolean;
    liftover: boolean;
  };
  /** External tools found on PATH. */
  tools: { bcftools: boolean; samtools: boolean; java: boolean; pharmcatJar?: string };
}

export interface PiiEntity {
  type: string;
  text: string;
  start: number;
  end: number;
  score: number;
  /** The placeholder this entity was replaced with, when pseudonymising. */
  placeholder?: string;
}

export interface PiiRedactionResult {
  redactedText: string;
  entities: PiiEntity[];
  entityCount: number;
  entityTypesDetected: string[];
}

export interface OcrTable {
  page: number;
  index: number;
  rows: string[][];
}

export interface OcrBlock {
  page: number;
  bbox: [number, number, number, number];
  text: string;
  kind: 'text' | 'table' | 'title' | 'header' | 'footer';
}

export type OmicsFileFormat =
  | 'vcf' | 'bcf' | 'cram' | 'bam' | 'fastq' | '23andme' | 'plink' | 'h5ad' | 'zarr'
  | 'mzml' | 'mztab' | 'idat' | 'biom' | 'kraken_tsv' | 'airr_tsv' | 'parquet' | 'csv' | 'bedgraph' | 'bigwig' | 'unknown';

export interface SlicedVariant {
  chrom: string;
  pos: number;
  ref: string;
  alt: string;
  genotype: string;
  readDepth?: number;
  genotypeQuality?: number;
  alleleFrequency?: number;
  rsid?: string;
  geneSymbol?: string;
  hgvsC?: string;
  hgvsP?: string;
  consequence?: string;
  clinvarClnsig?: string;
  clinvarReviewStars?: number;
  clinvarVersionDate?: string;
  gnomadAfGlobal?: number;
  gnomadAfPopmax?: number;
  caddPhred?: number;
  isSomatic?: boolean;
}

export interface QuantitativeFeatureExtract {
  feature_domain: string;
  feature_id: string;
  feature_label: string;
  numeric_value?: number;
  categorical_value?: string;
  unit_or_scale?: string;
  metadata?: Record<string, unknown>;
}

export interface PharmcatGeneCall {
  gene: string;
  diplotype: string[];
  phenotype: string;
  activityScore?: number;
  cpicLevel: '1A' | '1B' | '2A' | 'none';
  recommendations: Array<{ drug: string; guideline: string; recommendation: string; classification?: string }>;
  lookupKey?: string;
}

export interface PharmcatResult {
  status: 'ok' | 'unavailable' | 'error';
  geneCalls: PharmcatGeneCall[];
  phenotypes: Array<{ gene: string; phenotype: string; activityScore?: number }>;
  version?: string;
  reportHtmlPath?: string;
  message?: string;
  limitations?: string[];
}

/** Variants reach the research runners as rows, as VCF text, or through the loopback range proxy. */
export interface ResearchVariantInput {
  variants?: SlicedVariant[];
  vcf_text?: string;
  vcf_range_url?: string;
  token?: string;
  sample_index?: number;
}

export interface CravatAnnotation {
  chrom: string;
  pos: number;
  ref: string;
  alt: string;
  rsid?: string;
  geneSymbol?: string;
  condition?: string;
  clinvarReviewDate?: string;
  isPathogenicOrLikely?: boolean;
  qcFiltered?: string | null;
  snapshot?: string;
  hgvsC?: string;
  hgvsP?: string;
  consequence?: string;
  clinvarClnsig?: string;
  clinvarId?: string;
  clinvarReviewStars?: number;
  gnomadAfGlobal?: number;
  gnomadAfPopmax?: number;
  caddPhred?: number;
  revelScore?: number;
  spliceAiScore?: number;
  acmgSfGene: boolean;
}

export interface OpencravatResult {
  status: 'ok' | 'unavailable' | 'error';
  annotations: CravatAnnotation[];
  annotatorsRun: string[];
  acmgSfHits: string[];
  version?: string;
  message?: string;
  qcFilteredCount?: number;
}

export interface PgsScore {
  pgsId: string;
  trait: string;
  rawScore: number;
  matchedVariants: number;
  totalVariants: number;
  missingRate: number;
  ancestryNormalizedZ?: number;
  percentile?: number;
  referencePopulation?: string;
  zByPopulation?: Record<string, number>;
  unit?: string;
  weightSource?: string;
}

export interface PgsResult {
  status: 'ok' | 'unavailable' | 'error';
  ancestry: { projection?: number[] | null; nearestPopulation?: string | null; method: string; markersUsed?: number; confidence?: string };
  scores: PgsScore[];
  message?: string;
}

export interface Nof1SeriesPoint {
  t: string;
  y: number;
  /** Intervention indicator at this observation (1 = on treatment). */
  treat: number;
  confounders?: Record<string, number>;
}

export type BayesianNof1Result = { status: 'error'; nObs: number; message: string } | {
  status: 'ok';
  nObs: number;
  convergence: { rhatMax: number; essMin: number; divergences: number; converged: boolean; backend?: string };
  effect: {
    /** Posterior mean of the treatment effect δ in outcome units. */
    deltaMean: number;
    deltaSd: number;
    hdi95: [number, number];
    /** P(δ > 0) */
    probPositive: number;
    /** P(δ > MCID) */
    probExceedsMcid?: number;
    mcid?: number;
  };
  trend: { betaTrendMean: number; hdi95: [number, number] };
  noise: { sigmaMean: number; ar1PhiMean: number; hdi95Phi: [number, number] };
  confounders?: string[];
  confounderCoefficients?: Record<string, number>;
  design?: string;
  posteriorSamples: { delta: number[] };
  plotPngBase64?: string;
  message?: string;
}

export interface AssociationTest {
  seriesA: string;
  seriesB: string;
  lagDays: number;
  n: number;
  method: 'pearson' | 'spearman';
  coefficient: number;
  effectSize: number;
  ci95: [number, number];
  pValue: number;
  pAdjusted: number;
  significant: boolean;
  confoundersControlled: string[];
  robustToOutlier: boolean;
  outlierDroppedRate?: number;
  domains?: string[];
  /** n is below the run's min_sample_points_for_stats: exploratory only. */
  insufficientN?: boolean;
  /** Legacy responses only. Current estimates omit non-estimable pairs. */
  degenerate?: boolean;
}

export interface ScriptViolation {
  rule: string;
  line: number;
  col: number;
  snippet: string;
  severity: 'error' | 'warning';
}

export interface DpReleaseResult {
  noisyCounts: number[];
  belowK: boolean;
  epsilonSpent: number;
  budgetRemaining: number;
  intervals: Array<[number, number]>;
  suppressedBins: number[];
  scale: number;
  mechanism: string;
}

export interface SidecarMethodMap {
  'system.ping': { params: Record<string, never>; result: { pong: true; version: string; python: string } };
  'system.capabilities': { params: Record<string, never>; result: SidecarCapabilities };

  'ocr.locate_pdf': {
    params: { range_url:string; token:string; term:string; start:number };
    result: { first:number; last:number; pages:number; matches:number[]; unreadable:number };
  };
  'ocr.preview_pdf_page': {
    params: { range_url: string; token: string; page: number };
    result: { page: number; pages: number; png: string };
  };
  'ocr.parse_medical_document': {
    params: {
      range_url?: string;
      token?: string;
      text?: string;
      mime_type: string;
      lang?: 'zh' | 'en' | 'auto';
      max_pages?: number;
      archive_above_pages?: number;
    };
    result: {
      text: string;
      markdown: string;
      tables: OcrTable[];
      blocks: OcrBlock[];
      pages: number;
      archive_only?: boolean;
      engine: 'embedded-text' | 'docling' | 'paddleocr' | 'plain-text' | 'image-ocr';
    };
  };

  'pii.redact_batch': {
    params: { texts: string[]; lang?: 'zh' | 'en' | 'auto'; custom_medical_rules?: Record<string, string[]> };
    result: { results: PiiRedactionResult[] };
  };
  /** Detection only; `custom_medical_rules` maps a kind (PERSON, HOSPITAL, …) to terms the caller already knows. */
  'pii.analyze': {
    params: { texts: string[]; lang?: 'zh' | 'en' | 'auto'; custom_medical_rules?: Record<string, string[]>; threshold?: number };
    result: { results: Array<{ entities: PiiEntity[] }>; engine: 'presidio'; nerModel: string };
  };
  'pii.status': {
    params: Record<string, never>;
    result: { available: boolean; engine: 'presidio'; nerModel?: string; reason?: string; entities: string[] };
  };
  'pii.deidentify_text': {
    params: { texts: string[]; lang?: 'zh' | 'en' | 'auto'; custom_medical_rules?: Record<string, string[]> };
    result: {
      redacted: string[];
      replaced: Array<Array<{ start: number; end: number; placeholder: string; type: string }>>;
    };
  };

  /** IPS one-pager: Markdown → PDF inside the review directory (docs/02 tool 9). */
  'documents.render_markdown_pdf': {
    params: { markdown: string; review_dir: string; filename?: string; title?: string; passphrase?: string };
    result: { path: string; bytes: number; pages: number; sha256: string; encrypted: boolean };
  };

  'provenance.verify_pdf_signature': {
    params: { range_url: string; token?: string };
    result: {
      signed: boolean;
      valid: boolean;
      signatureCount: number;
      digestMatches?: boolean;
      signerCn?: string;
      issuerCn?: string;
      chainTrusted?: boolean;
      reason?: string;
    };
  };
  'provenance.vcf_authenticity': {
    params: { range_url: string; token?: string; index_url?: string; max_variants?: number };
    result: {
      plausible: boolean;
      qc: {
        tiTv: number;
        hetHomRatio: number;
        meanDepth: number;
        snpCount: number;
        indelCount: number;
        meanQual: number;
        reasons: string[];
      };
    };
  };

  'omics.detect_reference_genome': {
    params: { range_url: string; token?: string; index_url?: string };
    result: { reference_genome: 'GRCh37' | 'GRCh38' | 'T2T-CHM13' | 'unknown'; evidence: Record<string, unknown> };
  };
  'omics.detect_format': {
    params: { range_url: string; token?: string; filename: string };
    result: { format: OmicsFileFormat; modality: string; evidence: Record<string, unknown> };
  };
  'omics.index_vcf_to_tiledb': {
    params: {
      range_url: string;
      token?: string;
      index_url?: string;
      tiledb_uri: string;
      tiledb_key_hex: string;
      ref_genome: string;
      sample_pseudonym: string;
      max_variants?: number;
      cache_dir?: string;
    };
    result: { variant_count: number; high_value_variants: SlicedVariant[]; qc: Record<string, unknown>; liftover_applied: boolean };
  };
  'omics.slice_regions': {
    params: {
      range_url: string;
      token?: string;
      index_url?: string;
      index_token?: string;
      regions: string[];
      pseudonym?: string;
      min_read_depth?: number;
      ref_genome?: string;
    };
    result: { vcf_text: string; variants: SlicedVariant[]; source_genome: string; liftover_applied: boolean };
  };
  'omics.extract_metadata': {
    params: { range_url: string; token?: string; format: OmicsFileFormat; filename: string };
    result: {
      modality?: string;
      sample_type?: string;
      reference_genome?: string;
      mean_coverage_x?: number;
      sequencing_platform?: string;
      variant_count?: number;
      qc_metrics: Record<string, unknown>;
      quantitative_features: QuantitativeFeatureExtract[];
    };
  };
  'omics.query_tiledb': {
    params: { tiledb_uri: string; tiledb_key_hex: string; regions: string[]; sample?: string; min_depth?: number };
    result: { variants: SlicedVariant[] };
  };

  'research.run_pharmcat': {
    params: ResearchVariantInput & { ref_genome: string; genes?: string[]; hla_calls?: Record<string, string[]> };
    result: PharmcatResult;
  };
  'research.run_opencravat': {
    params: ResearchVariantInput & { ref_genome: string; genes?: string[] };
    result: OpencravatResult;
  };
  'research.run_pgs': {
    params: ResearchVariantInput & { ref_genome?: string; pgs_ids?: string[]; ancestry_self_report?: string; pgs_weights_path?: string };
    result: PgsResult;
  };
  'research.fit_bayesian_nof1': {
    params: {
      timeseries_records: Nof1SeriesPoint[];
      intervention_windows: Array<{ start: string; end: string; label?: string }>;
      confounders?: string[];
      mcid_threshold?: number;
      ar_order?: number;
      draws?: number;
      tune?: number;
      seed?: number;
    };
    result: BayesianNof1Result;
  };
  'research.power_analysis': {
    params: { baseline_mean: number; baseline_sd: number; mcid: number; design: 'AB' | 'ABA' | 'ABAB' | 'crossover'; alpha?: number; power?: number; washout_days?: number; intervention_half_life_days?: number; within_subject_correlation?: number };
    result: {
      effectSize: number;
      perPhaseDays: number;
      totalDays: number;
      washoutDays: number;
      plan: Array<{ phase: string; startOffsetDay: number; endOffsetDay: number }>;
      method?: string;
    };
  };
  'research.paired_ranks': {
    params:{x:number[];y:number[];controls:number[][]};
    result:{n:number;rho:number|null;partial?:number;aboveVsBelow?:{above:number;below:number;difference:number}};
  };
  'research.cross_modal_association': {
    params: {
      series: Array<{ name: string; domain: 'clinical' | 'wearable' | 'omics'; points: Array<{ t: string; v: number }> }>;
      lag_days_max?: number;
      correction?: 'benjamini_hochberg_fdr' | 'bonferroni' | 'none';
      confounders?: string[];
      fdr_alpha?: number;
      min_n?: number;
      match_tolerance_days?: number;
    };
    result: {
      tests: AssociationTest[];
      excluded?: Array<{ seriesA: string; seriesB: string; lagDays: number; n: number; reason: string }>;
      changePoints: Array<{ series: string; at: string; statistic: number; pValue: number }>;
      trends: Array<{ series: string; slopePerDay: number; slopePerYear: number; rSquared: number; pValue: number; nonStationary: boolean }>;
      autocorrelation: Array<{ series: string; acf1: number; autocorrelated: boolean }>;
      m: number;
      rejectedCount: number;
      fdrMethod: string;
      fdrAlpha: number;
      minN: number;
    };
  };
  'research.audit_script': {
    params: { code: string; language: 'python' };
    result: { ok: boolean; violations: ScriptViolation[]; imports: string[] };
  };

  'privacy.dp_release': {
    params: {
      counts: number[];
      epsilon: number;
      k_threshold: number;
      confidence?: number;
      budget_state?: { spent: number; cap: number };
    };
    result: DpReleaseResult;
  };
  /** The OpenDP privacy gateway's measurement itself (docs/03 §5.3 step 3): one (ε, 0)-DP release of the histogram. */
  'privacy.dp_histogram': {
    params: { counts: number[]; epsilon?: number };
    result: {
      noisyCounts: number[];
      /** Before clamping at zero. */
      rawNoisy: number[];
      epsilonSpent: number;
      /** Laplace scale b = Δ/ε. */
      scale: number;
      sigma: number;
      /** Half-width that holds with 95% probability for one noisy count. */
      accuracy95: number;
      mechanism: 'opendp-discrete-laplace';
    };
  };
  /**
   * Compute-to-Data local differential privacy (docs/04 §1.5 step 3): clip each value to ±clip_bound and
   * add Laplace noise at scale 1/ε — the continuous mechanism for floats, the discrete one for integers.
   */
  'privacy.dp_laplace': {
    params: { values: number[]; clip_bound?: number; epsilon?: number; integer?: boolean };
    result: {
      noisy: number[];
      clipBound: number;
      epsilon: number;
      scale: number;
      sigma: number;
      accuracy95: number;
      mechanism: 'opendp-laplace-f64' | 'opendp-discrete-laplace';
    };
  };
}

export type SidecarMethodName = keyof SidecarMethodMap;

export interface SidecarCallOptions {
  signal?: AbortSignal;
  /** Progress callback for long-running methods that stream `$/progress` notifications. */
  onProgress?: (info: { progress: number; message?: string }) => void;
  timeoutMs?: number;
}

/** JSON-RPC bridge to the local Python sidecar (provided by `dsh-health-omics`). */
export interface SidecarService {
  readonly dataDir: string;
  readonly pythonBin?: string;
  call<K extends SidecarMethodName>(
    method: K,
    params: SidecarMethodMap[K]['params'],
    options?: SidecarCallOptions,
  ): Promise<SidecarMethodMap[K]['result']>;
  /** Resolve once the venv exists and the process answers `system.ping`. */
  ready(): Promise<SidecarCapabilities>;
  capabilities(): Promise<SidecarCapabilities>;
  /** Interpreter path of the managed venv (for running scripts in the no-egress sandbox). */
  interpreterPath(): Promise<string>;
  isRunning(): boolean;
  shutdown(): Promise<void>;
}
