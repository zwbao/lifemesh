// GENERATED FILE — do not edit. Source: docs/01-Vault-and-MultiOmics-Spec.md §3 (PRD), copied verbatim.
// Regenerate with: node scripts/gen-vault-schema.mjs
/** The PRD's complete SQLCipher DDL: 43 statements (pragmas, tables, indexes, FTS5, vec0). */
export const VAULT_DDL = `PRAGMA cipher_page_size = 4096;
PRAGMA kdf_iter = 256000;
PRAGMA cipher_hmac_algorithm = HMAC_SHA512;
PRAGMA cipher_kdf_algorithm = PBKDF2_HMAC_SHA512;
PRAGMA foreign_keys = ON;
PRAGMA journal_mode = WAL;

-- ============================================================================
-- 1. 家庭多成员档案主表（严格隔离本人、父母、子女等不同个体的数据与匹配策略）
-- ============================================================================
CREATE TABLE profiles (
    profile_id           TEXT PRIMARY KEY,              -- UUIDv7
    display_name         TEXT NOT NULL,                 -- 如 "本人"、"父亲"
    relationship         TEXT NOT NULL CHECK (relationship IN ('self', 'parent', 'spouse', 'child', 'other')),
    biological_sex       TEXT CHECK (biological_sex IN ('male', 'female', 'other', 'unknown')),
    birth_year           INTEGER,
    birth_month          INTEGER CHECK (birth_month BETWEEN 1 AND 12),
    birth_day            INTEGER CHECK (birth_day BETWEEN 1 AND 31),
    ancestry_self_report TEXT,                          -- 如 "EAS", "EUR", "SAS", "AFR", "AMR"
    ancestry_inferred_json TEXT,                        -- 基因 PCA 推断出的祖源比例 JSON
    default_reference_genome TEXT NOT NULL DEFAULT 'GRCh38' CHECK (default_reference_genome IN ('GRCh37', 'GRCh38', 'T2T-CHM13')),
    allow_demand_matching INTEGER NOT NULL DEFAULT 1,   -- 0=不参与全球需求匹配, 1=开启
    allow_anonymous_count INTEGER NOT NULL DEFAULT 1,   -- 0=不参与匿名人数统计, 1=开启
    created_at           TEXT NOT NULL,                 -- ISO-8601 UTC
    updated_at           TEXT NOT NULL
);

-- ============================================================================
-- 2. 原始二进制大文件分块加密清册（PDF、化验单照片、DICOM、FASTQ、BAM、CRAM、VCF、h5ad、mzML）
-- ============================================================================
CREATE TABLE raw_blob_manifests (
    blob_id              TEXT PRIMARY KEY,              -- UUIDv7
    profile_id           TEXT NOT NULL REFERENCES profiles(profile_id) ON DELETE CASCADE,
    original_filename    TEXT NOT NULL,
    mime_type            TEXT NOT NULL,
    category             TEXT NOT NULL CHECK (category IN (
                             'clinical_pdf', 'clinical_image', 'dicom_study',
                             'omics_raw', 'omics_index', 'wearable_export',
                             'research_artifact', 'consent_receipt'
                         )),
    plaintext_sha256     TEXT NOT NULL,                 -- 原始未加密文件完整性哈希
    plaintext_size_bytes INTEGER NOT NULL,
    encrypted_rel_path   TEXT NOT NULL,                 -- 相对于 blobs/ 的路径，如 "a3/a3f9...lmenc"
    chunk_size_bytes     INTEGER NOT NULL DEFAULT 4194304, -- 默认 4 MiB 分块
    total_chunks         INTEGER NOT NULL,
    cipher_suite         TEXT NOT NULL DEFAULT 'XChaCha20-Poly1305',
    paired_index_blob_id TEXT REFERENCES raw_blob_manifests(blob_id), -- 关联 .crai/.tbi/.csi 索引文件
    backup_tier          TEXT NOT NULL DEFAULT 'cloud_auto' CHECK (backup_tier IN ('cloud_auto', 'nas_only', 'local_only')),
    created_at           TEXT NOT NULL
);
CREATE INDEX idx_blobs_profile_cat ON raw_blob_manifests(profile_id, category);
CREATE INDEX idx_blobs_sha256 ON raw_blob_manifests(profile_id, plaintext_sha256);

-- ============================================================================
-- 3. 数据可信度与来源密码学证明表（Tier 1 / Tier 2 / Tier 3）
-- ============================================================================
CREATE TABLE provenance_attestations (
    attestation_id       TEXT PRIMARY KEY,              -- UUIDv7
    profile_id           TEXT NOT NULL REFERENCES profiles(profile_id) ON DELETE CASCADE,
    provenance_tier      TEXT NOT NULL CHECK (provenance_tier IN ('Tier1', 'Tier2', 'Tier3')),
    verification_method  TEXT NOT NULL CHECK (verification_method IN (
                             'smart_on_fhir_oauth', 'shc_jws_signature', 'pdf_ca_digital_signature',
                             'lab_qr_verified', 'sequencing_lab_signed_manifest',
                             'original_scan_corroborated', 'wearable_signed_api',
                             'self_reported_manual'
                         )),
    issuer_name          TEXT,                          -- 医院、检测所或测序中心名称
    issuer_did_or_url    TEXT,                          -- FHIR Issuer URL / CA 证书指纹 / DID
    raw_proof_json       TEXT,                          -- JWS 签名载荷 / PDF 证书链摘要 / OAuth 审计证据
    verified_at          TEXT NOT NULL
);

-- ============================================================================
-- 4. HL7 FHIR R4 核心临床资源表（兼容 IPS 与 FHIR Genomics Reporting IG）
-- ============================================================================
CREATE TABLE fhir_resources (
    resource_uid         TEXT PRIMARY KEY,              -- UUIDv7 本地唯一主键
    profile_id           TEXT NOT NULL REFERENCES profiles(profile_id) ON DELETE CASCADE,
    resource_type        TEXT NOT NULL CHECK (resource_type IN (
                             'Patient', 'Condition', 'Observation', 'MedicationStatement',
                             'MedicationRequest', 'Procedure', 'DiagnosticReport',
                             'AllergyIntolerance', 'Immunization', 'FamilyMemberHistory',
                             'Encounter', 'Specimen', 'DocumentReference', 'MolecularSequence'
                         )),
    fhir_id              TEXT NOT NULL,                 -- FHIR JSON 内 id
    version_id           INTEGER NOT NULL DEFAULT 1,
    is_deleted           INTEGER NOT NULL DEFAULT 0,    -- 软删除，保持 Append-Only 可追溯
    status               TEXT,                          -- 如 final / active / completed
    effective_date       TEXT,                          -- 临床发生/采样日期 ISO-8601
    primary_code_system  TEXT,                          -- LOINC / SNOMED-CT / ICD-10 / RxNorm / HGVS
    primary_code         TEXT,                          -- 如 "4548-4" (HbA1c), "C34.9" (NSCLC)
    primary_display      TEXT,                          -- 标准化显示名称
    fhir_json            TEXT NOT NULL,                 -- 完整合法的 FHIR R4 JSON
    source_blob_id       TEXT REFERENCES raw_blob_manifests(blob_id),
    attestation_id       TEXT NOT NULL REFERENCES provenance_attestations(attestation_id),
    provenance_tier      TEXT NOT NULL CHECK (provenance_tier IN ('Tier1', 'Tier2', 'Tier3')),
    extraction_confidence REAL DEFAULT 1.0,             -- OCR/LLM 抽取置信度 0.0~1.0
    user_verified        INTEGER NOT NULL DEFAULT 0,    -- 1=经用户确认卡片核验
    created_at           TEXT NOT NULL,
    updated_at           TEXT NOT NULL
);
CREATE INDEX idx_fhir_profile_type_date ON fhir_resources(profile_id, resource_type, effective_date DESC);
CREATE INDEX idx_fhir_profile_code ON fhir_resources(profile_id, primary_code_system, primary_code);
CREATE INDEX idx_fhir_tier ON fhir_resources(profile_id, provenance_tier);

-- 临床检验数值宽索引表（支撑跨年趋势图与 Stage 1 CQL 毫秒级范围查询）
CREATE TABLE clinical_observations_idx (
    obs_idx_id           TEXT PRIMARY KEY,
    resource_uid         TEXT NOT NULL REFERENCES fhir_resources(resource_uid) ON DELETE CASCADE,
    profile_id           TEXT NOT NULL REFERENCES profiles(profile_id) ON DELETE CASCADE,
    loinc_code           TEXT,
    analyte_name         TEXT NOT NULL,                 -- 标准化检测项名
    value_numeric        REAL,                          -- 归一化后的标准 SI 数值
    unit_ucum            TEXT,                          -- UCUM 国际标准单位（如 "mmol/L", "%"）
    raw_value_text       TEXT,                          -- 原始报告值（含定性结果如 "Positive", "3+"）
    ref_range_low        REAL,
    ref_range_high       REAL,
    interpretation_flag  TEXT CHECK (interpretation_flag IN ('L', 'LL', 'N', 'H', 'HH', 'A', 'POS', 'NEG', NULL)),
    observed_at          TEXT NOT NULL
);
CREATE INDEX idx_obs_trend ON clinical_observations_idx(profile_id, loinc_code, observed_at DESC);
CREATE INDEX idx_obs_name ON clinical_observations_idx(profile_id, analyte_name, observed_at DESC);

-- ============================================================================
-- 5. 穿戴设备与连续生理指标高频时序表（Open mHealth 兼容）
-- ============================================================================
CREATE TABLE wearable_timeseries (
    series_id            INTEGER PRIMARY KEY AUTOINCREMENT,
    profile_id           TEXT NOT NULL REFERENCES profiles(profile_id) ON DELETE CASCADE,
    metric_type          TEXT NOT NULL CHECK (metric_type IN (
                             'heart_rate', 'resting_hr', 'hrv_rmssd', 'hrv_sdnn', 'spo2',
                             'respiratory_rate', 'skin_temp_delta', 'blood_glucose_cgm',
                             'bp_systolic', 'bp_diastolic', 'steps', 'active_kcal',
                             'sleep_stage_deep_min', 'sleep_stage_rem_min', 'sleep_stage_light_min',
                             'sleep_stage_awake_min', 'vo2_max', 'body_weight_kg', 'body_fat_pct'
                         )),
    recorded_at          TEXT NOT NULL,                 -- ISO-8601 UTC 时间戳
    window_seconds       INTEGER NOT NULL DEFAULT 60,   -- 采样窗口长度（秒）
    value_num            REAL NOT NULL,
    unit                 TEXT NOT NULL,
    source_device        TEXT NOT NULL,                 -- 如 "apple_watch_ultra2", "oura_ring_gen4", "dexcom_g7"
    quality_score        REAL DEFAULT 1.0
);
CREATE UNIQUE INDEX idx_wearable_dedup ON wearable_timeseries(profile_id, metric_type, recorded_at, source_device);
CREATE INDEX idx_wearable_query ON wearable_timeseries(profile_id, metric_type, recorded_at DESC);

-- ============================================================================
-- 6. 全谱系生物组学数据集主表（管理 WGS/WES/DTC/RNA-seq/蛋白/代谢/表观/微生物/免疫组库）
-- ============================================================================
CREATE TABLE omics_datasets (
    dataset_id           TEXT PRIMARY KEY,              -- UUIDv7
    profile_id           TEXT NOT NULL REFERENCES profiles(profile_id) ON DELETE CASCADE,
    omics_modality       TEXT NOT NULL CHECK (omics_modality IN (
                             'wgs', 'wes', 'targeted_panel', 'dtc_genotyping_array',
                             'bulk_rnaseq', 'scrnaseq', 'spatial_transcriptomics',
                             'proteomics_ms', 'proteomics_affinity', 'metabolomics_ms',
                             'epigenetics_methylation', 'epigenetics_atac',
                             'microbiome_16s', 'microbiome_shotgun', 'immune_repertoire_airr'
                         )),
    sample_type          TEXT NOT NULL,                 -- 如 "whole_blood", "saliva", "tumor_ffpe", "stool", "plasma"
    collection_date      TEXT,
    sequencing_platform  TEXT,                          -- 如 "Illumina NovaSeq X", "BGI DNBSEQ-T7", "PacBio Revio", "ONT PromethION"
    reference_genome     TEXT CHECK (reference_genome IN ('GRCh37', 'GRCh38', 'T2T-CHM13', 'N/A')),
    mean_coverage_x      REAL,                          -- 测序平均深度（如 30.5x）
    raw_file_format      TEXT NOT NULL,                 -- 如 "CRAM", "BAM", "FASTQ.GZ", "VCF.GZ", "23ANDME_TXT", "H5AD", "ZARR", "MZML", "IDAT", "BIOM", "AIRR_TSV"
    primary_blob_id      TEXT NOT NULL REFERENCES raw_blob_manifests(blob_id),
    supplementary_blob_ids_json TEXT,                   -- 附加文件 JSON 数组（如 R1/R2 双端 FASTQ、配套 gVCF、QC 报告）
    tiledb_array_uri     TEXT,                          -- 对应本地加密 TileDB-VCF 或 Zarr 路径
    qc_metrics_json      TEXT,                          -- FastQC/samtools stats/call rate/contamination/RIN 等质控指标
    attestation_id       TEXT NOT NULL REFERENCES provenance_attestations(attestation_id),
    provenance_tier      TEXT NOT NULL CHECK (provenance_tier IN ('Tier1', 'Tier2', 'Tier3')),
    indexed_status       TEXT NOT NULL DEFAULT 'pending' CHECK (indexed_status IN ('pending', 'indexing', 'ready', 'failed')),
    created_at           TEXT NOT NULL
);
CREATE INDEX idx_omics_profile_mod ON omics_datasets(profile_id, omics_modality, collection_date DESC);

-- 高价值基因组变异加速索引表（存储临床显著/PGx/PGS/高影响变异，支撑毫秒级本地匹配与 ClinVar 雷达）
-- 注：全量 400~500 万条 WGS 变异主存于加密 TileDB-VCF，本表仅缓存已标注临床/药物/科研高价值位点（约 1万~5万行）
CREATE TABLE omics_variants_index (
    variant_uid          TEXT PRIMARY KEY,
    profile_id           TEXT NOT NULL REFERENCES profiles(profile_id) ON DELETE CASCADE,
    dataset_id           TEXT NOT NULL REFERENCES omics_datasets(dataset_id) ON DELETE CASCADE,
    reference_genome     TEXT NOT NULL,
    chrom                TEXT NOT NULL,                 -- "chr1".."chr22", "chrX", "chrY", "chrM"
    pos                  INTEGER NOT NULL,              -- 1-based genomic coordinate
    ref_allele           TEXT NOT NULL,
    alt_allele           TEXT NOT NULL,
    genotype             TEXT NOT NULL,                 -- 如 "0/1", "1/1", "0|1"
    read_depth           INTEGER,
    allele_balance       REAL,
    rsid                 TEXT,                          -- dbSNP rsID，如 "rs121434568"
    gene_symbol          TEXT,                          -- HGNC 基因名，如 "EGFR", "BRCA1", "SLCO1B1"
    hgvs_c               TEXT,                          -- 如 "c.2573T>G"
    hgvs_p               TEXT,                          -- 如 "p.Leu858Arg"
    consequence          TEXT,                          -- 如 "missense_variant", "frameshift_variant"
    clinvar_clnsig       TEXT,                          -- Pathogenic / Likely_pathogenic / VUS / Benign / Drug_response
    clinvar_review_stars INTEGER,                       -- 0~4 星级
    clinvar_version_date TEXT,                          -- 用于追踪未来 ClinVar 重分类变动！
    gnomad_af_global     REAL,
    gnomad_af_popmax     REAL,
    cadd_phred           REAL,
    is_somatic           INTEGER NOT NULL DEFAULT 0,    -- 0=胚系(germline), 1=体细胞(somatic肿瘤)
    pgx_gene_flag        INTEGER NOT NULL DEFAULT 0,    -- 1=CPIC 药物基因组相关位点
    updated_at           TEXT NOT NULL
);
CREATE INDEX idx_var_gene ON omics_variants_index(profile_id, gene_symbol, clinvar_clnsig);
CREATE INDEX idx_var_coord ON omics_variants_index(profile_id, reference_genome, chrom, pos);
CREATE INDEX idx_var_rsid ON omics_variants_index(profile_id, rsid);
CREATE INDEX idx_var_clinvar ON omics_variants_index(profile_id, clinvar_clnsig, clinvar_version_date);

-- 非基因组类多组学定量特征摘要表（蛋白组/代谢组/肠道菌群物种丰度/甲基化时钟/多基因风险评分 PGS）
CREATE TABLE omics_quantitative_features (
    feature_uid          TEXT PRIMARY KEY,
    profile_id           TEXT NOT NULL REFERENCES profiles(profile_id) ON DELETE CASCADE,
    dataset_id           TEXT NOT NULL REFERENCES omics_datasets(dataset_id) ON DELETE CASCADE,
    feature_domain       TEXT NOT NULL CHECK (feature_domain IN (
                             'pgs_score', 'pgx_star_allele', 'hla_type', 'epigenetic_clock',
                             'microbiome_taxon', 'metabolite', 'protein_abundance', 'rna_pathway_score'
                         )),
    feature_id           TEXT NOT NULL,                 -- 如 "PGS000018", "CYP2C19", "HMDB0000122", "k__Bacteria;...;s__Akkermansia_muciniphila"
    feature_label        TEXT NOT NULL,
    numeric_value        REAL,                          -- 分数、丰度、percentile 或生物年龄
    categorical_value    TEXT,                          -- 如 "*2/*17 Poor Metabolizer", "HLA-B*58:01"
    unit_or_scale        TEXT,                          -- 如 "percentile_eas", "relative_abundance", "z_score", "years"
    metadata_json        TEXT,
    computed_at          TEXT NOT NULL
);
CREATE INDEX idx_qfeat_query ON omics_quantitative_features(profile_id, feature_domain, feature_id);

-- ============================================================================
-- 7. 多模态导入任务与人工复核队列表
-- ============================================================================
CREATE TABLE ingestion_jobs (
    job_id               TEXT PRIMARY KEY,
    profile_id           TEXT NOT NULL REFERENCES profiles(profile_id) ON DELETE CASCADE,
    blob_id              TEXT REFERENCES raw_blob_manifests(blob_id),
    pipeline_type        TEXT NOT NULL,
    status               TEXT NOT NULL CHECK (status IN ('queued', 'parsing', 'awaiting_user_review', 'committed', 'failed')),
    progress_pct         REAL NOT NULL DEFAULT 0.0,
    pending_review_json  TEXT,                          -- 等待用户 5 秒校验的待入库 FHIR 候选草稿
    error_message        TEXT,
    created_at           TEXT NOT NULL,
    completed_at         TEXT
);

-- ============================================================================
-- 8. Auto-Research 研究任务、N-of-1 实验与持续文献雷达表
-- ============================================================================
CREATE TABLE research_runs (
    run_id               TEXT PRIMARY KEY,
    profile_id           TEXT NOT NULL REFERENCES profiles(profile_id) ON DELETE CASCADE,
    title                TEXT NOT NULL,
    research_md_content  TEXT NOT NULL,                 -- 极客输入的声明式研究指令
    pipeline_preset      TEXT NOT NULL CHECK (pipeline_preset IN (
                             'custom_research_md', 'genomic_pgx_prs', 'multiomics_cross_modal',
                             'n_of_1_experiment', 'literature_radar_sweep', 'freeform_bioinformatics'
                         )),
    status               TEXT NOT NULL CHECK (status IN ('running', 'completed', 'aborted', 'failed')),
    iterations_completed INTEGER NOT NULL DEFAULT 0,
    accepted_findings_count INTEGER NOT NULL DEFAULT 0,
    rejected_findings_count INTEGER NOT NULL DEFAULT 0,
    report_markdown      TEXT,                          -- 最终通过审稿的完整科研报告
    artifact_blob_id     TEXT REFERENCES raw_blob_manifests(blob_id), -- 打包的脚本、Notebook 与 PNG 图表
    created_at           TEXT NOT NULL,
    completed_at         TEXT
);

CREATE TABLE n_of_1_experiments (
    experiment_id        TEXT PRIMARY KEY,
    profile_id           TEXT NOT NULL REFERENCES profiles(profile_id) ON DELETE CASCADE,
    title                TEXT NOT NULL,                 -- 如 "镁剂+晚9点蓝光阻断对深度睡眠与HRV的ABAB实验"
    design_type          TEXT NOT NULL CHECK (design_type IN ('AB', 'ABA', 'ABAB', 'crossover', 'stepped_wedge')),
    intervention_json    TEXT NOT NULL,                 -- 干预方案、剂量与阶段切换日期
    primary_endpoints_json TEXT NOT NULL,               -- 目标结局指标（穿戴或血检 LOINC）
    status               TEXT NOT NULL CHECK (status IN ('draft', 'active', 'paused', 'completed')),
    latest_bayesian_summary_json TEXT,                  -- PyMC 后验效应量、95% HDI 与生效概率 P(delta > 0)
    started_at           TEXT,
    ended_at             TEXT
);

CREATE TABLE literature_radar_subscriptions (
    sub_id               TEXT PRIMARY KEY,
    profile_id           TEXT NOT NULL REFERENCES profiles(profile_id) ON DELETE CASCADE,
    watch_type           TEXT NOT NULL CHECK (watch_type IN ('variant_clinvar', 'gene_pubmed', 'condition_trial', 'drug_cpic', 'biomarker_biorxiv')),
    watch_key            TEXT NOT NULL,                 -- 如 "rs121434568", "EGFR", "HbA1c"
    last_known_state_hash TEXT,
    last_checked_at      TEXT,
    unread_alerts_count  INTEGER NOT NULL DEFAULT 0
);

-- ============================================================================
-- 9. 全球需求缓存、本地匹配结果、授权合约与盲化收益钱包表
-- ============================================================================
CREATE TABLE synced_demands (
    demand_id            TEXT PRIMARY KEY,
    manifest_json        TEXT NOT NULL,                 -- 完整签名 Demand Manifest JSON
    merkle_leaf_index    INTEGER NOT NULL,              -- 公开透明日志索引
    merkle_verified      INTEGER NOT NULL DEFAULT 0,    -- 1=本地已验证 Merkle Inclusion Proof 与 Ed25519 签名
    scenario_type        TEXT NOT NULL,
    expires_at           TEXT NOT NULL,
    synced_at            TEXT NOT NULL
);

CREATE TABLE local_match_results (
    match_uid            TEXT PRIMARY KEY,
    profile_id           TEXT NOT NULL REFERENCES profiles(profile_id) ON DELETE CASCADE,
    demand_id            TEXT NOT NULL REFERENCES synced_demands(demand_id) ON DELETE CASCADE,
    policy_verdict       TEXT NOT NULL CHECK (policy_verdict IN ('allowed', 'blocked_by_local_policy')),
    stage1_passed        INTEGER NOT NULL,              -- 0/1
    stage2_executed      INTEGER NOT NULL DEFAULT 0,
    match_status         TEXT NOT NULL CHECK (match_status IN ('NO_MATCH', 'PARTIAL_MATCH_ACTIONABLE', 'HIGH_MATCH')),
    match_score          REAL NOT NULL DEFAULT 0.0,     -- 0.0~1.0
    criteria_evidence_json TEXT,                        -- 逐条 MET/NOT_MET/UNKNOWN 及本地病历/变异证据
    dap_reported         INTEGER NOT NULL DEFAULT 0,    -- 1=已通过 Privacy Pass + Prio3 提交匿名计数（防重复上报）
    user_dismissed       INTEGER NOT NULL DEFAULT 0,
    evaluated_at         TEXT NOT NULL
);
CREATE UNIQUE INDEX idx_match_unique ON local_match_results(profile_id, demand_id);

CREATE TABLE consent_grants (
    grant_id             TEXT PRIMARY KEY,              -- UUIDv7
    profile_id           TEXT NOT NULL REFERENCES profiles(profile_id) ON DELETE CASCADE,
    demand_id            TEXT,                          -- 场景 E(个人就医)时为 NULL
    scenario_type        TEXT NOT NULL CHECK (scenario_type IN ('A_trial', 'B_rwd', 'C_longitudinal', 'D_compute', 'E_care_share')),
    recipient_org_id     TEXT,
    status               TEXT NOT NULL CHECK (status IN ('active', 'completed', 'expired', 'revoked')),
    econsent_json        TEXT NOT NULL,                 -- 完整电子知情同意书内容与数据范围
    econsent_signature   TEXT NOT NULL,                 -- 本地设备 Ed25519 签名
    payload_sha256       TEXT,                          -- 脱敏打包后发送密文的摘要哈希
    shl_manifest_id      TEXT,                          -- 若使用 SMART Health Link，记录服务端句柄以便一键吊销
    next_sync_at         TEXT,                          -- 场景 C 纵向订阅下次执行时间
    expires_at           TEXT,
    revoked_at           TEXT,
    created_at           TEXT NOT NULL
);
CREATE INDEX idx_grants_active ON consent_grants(profile_id, status, scenario_type);

CREATE TABLE blinded_vouchers (
    voucher_id           TEXT PRIMARY KEY,
    profile_id           TEXT NOT NULL REFERENCES profiles(profile_id) ON DELETE CASCADE,
    grant_id             TEXT REFERENCES consent_grants(grant_id), -- 仅存在于本地加密库，云端结算系统绝无此关联！
    blinded_token_secret TEXT NOT NULL,                 -- 匿名兑现凭证密文
    amount_usd_cents     INTEGER NOT NULL,
    status               TEXT NOT NULL CHECK (status IN ('unclaimed', 'ready', 'redeemed_fiat', 'redeemed_llm_credits', 'donated')),
    issued_at            TEXT NOT NULL,
    redeemed_at          TEXT
);

-- ============================================================================
-- 10. Append-Only 本地审计账本、全文索引与 sqlite-vec 语义向量索引
-- ============================================================================
CREATE TABLE audit_event_log (
    seq_id               INTEGER PRIMARY KEY AUTOINCREMENT,
    event_id             TEXT NOT NULL UNIQUE,
    profile_id           TEXT,
    event_type           TEXT NOT NULL,                 -- 如 VAULT_UNLOCK, INGEST_COMMIT, PII_REDACTED, CONSENT_SIGNED, KILL_SWITCH
    actor                TEXT NOT NULL,                 -- user / copilot / autoresearch / matcher / policy_engine
    payload_json         TEXT NOT NULL,
    prev_event_hash      TEXT NOT NULL,                 -- 哈希链防篡改
    event_hash           TEXT NOT NULL,
    created_at           TEXT NOT NULL
);

-- FTS5 临床与研究全文检索表（支持中文 bigram/unicode61 分词）
CREATE VIRTUAL TABLE fhir_fts USING fts5(
    resource_uid UNINDEXED,
    profile_id UNINDEXED,
    resource_type,
    searchable_text,
    tokenize = 'unicode61 remove_diacritics 2'
);

-- sqlite-vec 本地向量索引虚拟表（支持可配置嵌入维度，默认 1024 维如 BGE-M3 / text-embedding-3）
CREATE VIRTUAL TABLE vault_embeddings USING vec0(
    chunk_uid TEXT PRIMARY KEY,
    profile_id TEXT PARTITION KEY,
    source_type TEXT,                                   -- fhir / clinical_note / research_report / variant_summary
    source_id TEXT,
    embedding float[1024] distance_metric=cosine
);
`;

/** Statements with comments and blank lines removed. */
export const VAULT_STATEMENTS: readonly string[] = [
  "PRAGMA cipher_page_size = 4096",
  "PRAGMA kdf_iter = 256000",
  "PRAGMA cipher_hmac_algorithm = HMAC_SHA512",
  "PRAGMA cipher_kdf_algorithm = PBKDF2_HMAC_SHA512",
  "PRAGMA foreign_keys = ON",
  "PRAGMA journal_mode = WAL",
  "CREATE TABLE profiles (\n    profile_id           TEXT PRIMARY KEY,              \n    display_name         TEXT NOT NULL,                 \n    relationship         TEXT NOT NULL CHECK (relationship IN ('self', 'parent', 'spouse', 'child', 'other')),\n    biological_sex       TEXT CHECK (biological_sex IN ('male', 'female', 'other', 'unknown')),\n    birth_year           INTEGER,\n    birth_month          INTEGER CHECK (birth_month BETWEEN 1 AND 12),\n    birth_day            INTEGER CHECK (birth_day BETWEEN 1 AND 31),\n    ancestry_self_report TEXT,                          \n    ancestry_inferred_json TEXT,                        \n    default_reference_genome TEXT NOT NULL DEFAULT 'GRCh38' CHECK (default_reference_genome IN ('GRCh37', 'GRCh38', 'T2T-CHM13')),\n    allow_demand_matching INTEGER NOT NULL DEFAULT 1,   \n    allow_anonymous_count INTEGER NOT NULL DEFAULT 1,   \n    created_at           TEXT NOT NULL,                 \n    updated_at           TEXT NOT NULL\n)",
  "CREATE TABLE raw_blob_manifests (\n    blob_id              TEXT PRIMARY KEY,              \n    profile_id           TEXT NOT NULL REFERENCES profiles(profile_id) ON DELETE CASCADE,\n    original_filename    TEXT NOT NULL,\n    mime_type            TEXT NOT NULL,\n    category             TEXT NOT NULL CHECK (category IN (\n                             'clinical_pdf', 'clinical_image', 'dicom_study',\n                             'omics_raw', 'omics_index', 'wearable_export',\n                             'research_artifact', 'consent_receipt'\n                         )),\n    plaintext_sha256     TEXT NOT NULL,                 \n    plaintext_size_bytes INTEGER NOT NULL,\n    encrypted_rel_path   TEXT NOT NULL,                 \n    chunk_size_bytes     INTEGER NOT NULL DEFAULT 4194304, \n    total_chunks         INTEGER NOT NULL,\n    cipher_suite         TEXT NOT NULL DEFAULT 'XChaCha20-Poly1305',\n    paired_index_blob_id TEXT REFERENCES raw_blob_manifests(blob_id), \n    backup_tier          TEXT NOT NULL DEFAULT 'cloud_auto' CHECK (backup_tier IN ('cloud_auto', 'nas_only', 'local_only')),\n    created_at           TEXT NOT NULL\n)",
  "CREATE INDEX idx_blobs_profile_cat ON raw_blob_manifests(profile_id, category)",
  "CREATE INDEX idx_blobs_sha256 ON raw_blob_manifests(profile_id, plaintext_sha256)",
  "CREATE TABLE provenance_attestations (\n    attestation_id       TEXT PRIMARY KEY,              \n    profile_id           TEXT NOT NULL REFERENCES profiles(profile_id) ON DELETE CASCADE,\n    provenance_tier      TEXT NOT NULL CHECK (provenance_tier IN ('Tier1', 'Tier2', 'Tier3')),\n    verification_method  TEXT NOT NULL CHECK (verification_method IN (\n                             'smart_on_fhir_oauth', 'shc_jws_signature', 'pdf_ca_digital_signature',\n                             'lab_qr_verified', 'sequencing_lab_signed_manifest',\n                             'original_scan_corroborated', 'wearable_signed_api',\n                             'self_reported_manual'\n                         )),\n    issuer_name          TEXT,                          \n    issuer_did_or_url    TEXT,                          \n    raw_proof_json       TEXT,                          \n    verified_at          TEXT NOT NULL\n)",
  "CREATE TABLE fhir_resources (\n    resource_uid         TEXT PRIMARY KEY,              \n    profile_id           TEXT NOT NULL REFERENCES profiles(profile_id) ON DELETE CASCADE,\n    resource_type        TEXT NOT NULL CHECK (resource_type IN (\n                             'Patient', 'Condition', 'Observation', 'MedicationStatement',\n                             'MedicationRequest', 'Procedure', 'DiagnosticReport',\n                             'AllergyIntolerance', 'Immunization', 'FamilyMemberHistory',\n                             'Encounter', 'Specimen', 'DocumentReference', 'MolecularSequence'\n                         )),\n    fhir_id              TEXT NOT NULL,                 \n    version_id           INTEGER NOT NULL DEFAULT 1,\n    is_deleted           INTEGER NOT NULL DEFAULT 0,    \n    status               TEXT,                          \n    effective_date       TEXT,                          \n    primary_code_system  TEXT,                          \n    primary_code         TEXT,                          \n    primary_display      TEXT,                          \n    fhir_json            TEXT NOT NULL,                 \n    source_blob_id       TEXT REFERENCES raw_blob_manifests(blob_id),\n    attestation_id       TEXT NOT NULL REFERENCES provenance_attestations(attestation_id),\n    provenance_tier      TEXT NOT NULL CHECK (provenance_tier IN ('Tier1', 'Tier2', 'Tier3')),\n    extraction_confidence REAL DEFAULT 1.0,             \n    user_verified        INTEGER NOT NULL DEFAULT 0,    \n    created_at           TEXT NOT NULL,\n    updated_at           TEXT NOT NULL\n)",
  "CREATE INDEX idx_fhir_profile_type_date ON fhir_resources(profile_id, resource_type, effective_date DESC)",
  "CREATE INDEX idx_fhir_profile_code ON fhir_resources(profile_id, primary_code_system, primary_code)",
  "CREATE INDEX idx_fhir_tier ON fhir_resources(profile_id, provenance_tier)",
  "CREATE TABLE clinical_observations_idx (\n    obs_idx_id           TEXT PRIMARY KEY,\n    resource_uid         TEXT NOT NULL REFERENCES fhir_resources(resource_uid) ON DELETE CASCADE,\n    profile_id           TEXT NOT NULL REFERENCES profiles(profile_id) ON DELETE CASCADE,\n    loinc_code           TEXT,\n    analyte_name         TEXT NOT NULL,                 \n    value_numeric        REAL,                          \n    unit_ucum            TEXT,                          \n    raw_value_text       TEXT,                          \n    ref_range_low        REAL,\n    ref_range_high       REAL,\n    interpretation_flag  TEXT CHECK (interpretation_flag IN ('L', 'LL', 'N', 'H', 'HH', 'A', 'POS', 'NEG', NULL)),\n    observed_at          TEXT NOT NULL\n)",
  "CREATE INDEX idx_obs_trend ON clinical_observations_idx(profile_id, loinc_code, observed_at DESC)",
  "CREATE INDEX idx_obs_name ON clinical_observations_idx(profile_id, analyte_name, observed_at DESC)",
  "CREATE TABLE wearable_timeseries (\n    series_id            INTEGER PRIMARY KEY AUTOINCREMENT,\n    profile_id           TEXT NOT NULL REFERENCES profiles(profile_id) ON DELETE CASCADE,\n    metric_type          TEXT NOT NULL CHECK (metric_type IN (\n                             'heart_rate', 'resting_hr', 'hrv_rmssd', 'hrv_sdnn', 'spo2',\n                             'respiratory_rate', 'skin_temp_delta', 'blood_glucose_cgm',\n                             'bp_systolic', 'bp_diastolic', 'steps', 'active_kcal',\n                             'sleep_stage_deep_min', 'sleep_stage_rem_min', 'sleep_stage_light_min',\n                             'sleep_stage_awake_min', 'vo2_max', 'body_weight_kg', 'body_fat_pct'\n                         )),\n    recorded_at          TEXT NOT NULL,                 \n    window_seconds       INTEGER NOT NULL DEFAULT 60,   \n    value_num            REAL NOT NULL,\n    unit                 TEXT NOT NULL,\n    source_device        TEXT NOT NULL,                 \n    quality_score        REAL DEFAULT 1.0\n)",
  "CREATE UNIQUE INDEX idx_wearable_dedup ON wearable_timeseries(profile_id, metric_type, recorded_at, source_device)",
  "CREATE INDEX idx_wearable_query ON wearable_timeseries(profile_id, metric_type, recorded_at DESC)",
  "CREATE TABLE omics_datasets (\n    dataset_id           TEXT PRIMARY KEY,              \n    profile_id           TEXT NOT NULL REFERENCES profiles(profile_id) ON DELETE CASCADE,\n    omics_modality       TEXT NOT NULL CHECK (omics_modality IN (\n                             'wgs', 'wes', 'targeted_panel', 'dtc_genotyping_array',\n                             'bulk_rnaseq', 'scrnaseq', 'spatial_transcriptomics',\n                             'proteomics_ms', 'proteomics_affinity', 'metabolomics_ms',\n                             'epigenetics_methylation', 'epigenetics_atac',\n                             'microbiome_16s', 'microbiome_shotgun', 'immune_repertoire_airr'\n                         )),\n    sample_type          TEXT NOT NULL,                 \n    collection_date      TEXT,\n    sequencing_platform  TEXT,                          \n    reference_genome     TEXT CHECK (reference_genome IN ('GRCh37', 'GRCh38', 'T2T-CHM13', 'N/A')),\n    mean_coverage_x      REAL,                          \n    raw_file_format      TEXT NOT NULL,                 \n    primary_blob_id      TEXT NOT NULL REFERENCES raw_blob_manifests(blob_id),\n    supplementary_blob_ids_json TEXT,                   \n    tiledb_array_uri     TEXT,                          \n    qc_metrics_json      TEXT,                          \n    attestation_id       TEXT NOT NULL REFERENCES provenance_attestations(attestation_id),\n    provenance_tier      TEXT NOT NULL CHECK (provenance_tier IN ('Tier1', 'Tier2', 'Tier3')),\n    indexed_status       TEXT NOT NULL DEFAULT 'pending' CHECK (indexed_status IN ('pending', 'indexing', 'ready', 'failed')),\n    created_at           TEXT NOT NULL\n)",
  "CREATE INDEX idx_omics_profile_mod ON omics_datasets(profile_id, omics_modality, collection_date DESC)",
  "CREATE TABLE omics_variants_index (\n    variant_uid          TEXT PRIMARY KEY,\n    profile_id           TEXT NOT NULL REFERENCES profiles(profile_id) ON DELETE CASCADE,\n    dataset_id           TEXT NOT NULL REFERENCES omics_datasets(dataset_id) ON DELETE CASCADE,\n    reference_genome     TEXT NOT NULL,\n    chrom                TEXT NOT NULL,                 \n    pos                  INTEGER NOT NULL,              \n    ref_allele           TEXT NOT NULL,\n    alt_allele           TEXT NOT NULL,\n    genotype             TEXT NOT NULL,                 \n    read_depth           INTEGER,\n    allele_balance       REAL,\n    rsid                 TEXT,                          \n    gene_symbol          TEXT,                          \n    hgvs_c               TEXT,                          \n    hgvs_p               TEXT,                          \n    consequence          TEXT,                          \n    clinvar_clnsig       TEXT,                          \n    clinvar_review_stars INTEGER,                       \n    clinvar_version_date TEXT,                          \n    gnomad_af_global     REAL,\n    gnomad_af_popmax     REAL,\n    cadd_phred           REAL,\n    is_somatic           INTEGER NOT NULL DEFAULT 0,    \n    pgx_gene_flag        INTEGER NOT NULL DEFAULT 0,    \n    updated_at           TEXT NOT NULL\n)",
  "CREATE INDEX idx_var_gene ON omics_variants_index(profile_id, gene_symbol, clinvar_clnsig)",
  "CREATE INDEX idx_var_coord ON omics_variants_index(profile_id, reference_genome, chrom, pos)",
  "CREATE INDEX idx_var_rsid ON omics_variants_index(profile_id, rsid)",
  "CREATE INDEX idx_var_clinvar ON omics_variants_index(profile_id, clinvar_clnsig, clinvar_version_date)",
  "CREATE TABLE omics_quantitative_features (\n    feature_uid          TEXT PRIMARY KEY,\n    profile_id           TEXT NOT NULL REFERENCES profiles(profile_id) ON DELETE CASCADE,\n    dataset_id           TEXT NOT NULL REFERENCES omics_datasets(dataset_id) ON DELETE CASCADE,\n    feature_domain       TEXT NOT NULL CHECK (feature_domain IN (\n                             'pgs_score', 'pgx_star_allele', 'hla_type', 'epigenetic_clock',\n                             'microbiome_taxon', 'metabolite', 'protein_abundance', 'rna_pathway_score'\n                         )),\n    feature_id           TEXT NOT NULL,                 \n    feature_label        TEXT NOT NULL,\n    numeric_value        REAL,                          \n    categorical_value    TEXT,                          \n    unit_or_scale        TEXT,                          \n    metadata_json        TEXT,\n    computed_at          TEXT NOT NULL\n)",
  "CREATE INDEX idx_qfeat_query ON omics_quantitative_features(profile_id, feature_domain, feature_id)",
  "CREATE TABLE ingestion_jobs (\n    job_id               TEXT PRIMARY KEY,\n    profile_id           TEXT NOT NULL REFERENCES profiles(profile_id) ON DELETE CASCADE,\n    blob_id              TEXT REFERENCES raw_blob_manifests(blob_id),\n    pipeline_type        TEXT NOT NULL,\n    status               TEXT NOT NULL CHECK (status IN ('queued', 'parsing', 'awaiting_user_review', 'committed', 'failed')),\n    progress_pct         REAL NOT NULL DEFAULT 0.0,\n    pending_review_json  TEXT,                          \n    error_message        TEXT,\n    created_at           TEXT NOT NULL,\n    completed_at         TEXT\n)",
  "CREATE TABLE research_runs (\n    run_id               TEXT PRIMARY KEY,\n    profile_id           TEXT NOT NULL REFERENCES profiles(profile_id) ON DELETE CASCADE,\n    title                TEXT NOT NULL,\n    research_md_content  TEXT NOT NULL,                 \n    pipeline_preset      TEXT NOT NULL CHECK (pipeline_preset IN (\n                             'custom_research_md', 'genomic_pgx_prs', 'multiomics_cross_modal',\n                             'n_of_1_experiment', 'literature_radar_sweep', 'freeform_bioinformatics'\n                         )),\n    status               TEXT NOT NULL CHECK (status IN ('running', 'completed', 'aborted', 'failed')),\n    iterations_completed INTEGER NOT NULL DEFAULT 0,\n    accepted_findings_count INTEGER NOT NULL DEFAULT 0,\n    rejected_findings_count INTEGER NOT NULL DEFAULT 0,\n    report_markdown      TEXT,                          \n    artifact_blob_id     TEXT REFERENCES raw_blob_manifests(blob_id), \n    created_at           TEXT NOT NULL,\n    completed_at         TEXT\n)",
  "CREATE TABLE n_of_1_experiments (\n    experiment_id        TEXT PRIMARY KEY,\n    profile_id           TEXT NOT NULL REFERENCES profiles(profile_id) ON DELETE CASCADE,\n    title                TEXT NOT NULL,                 \n    design_type          TEXT NOT NULL CHECK (design_type IN ('AB', 'ABA', 'ABAB', 'crossover', 'stepped_wedge')),\n    intervention_json    TEXT NOT NULL,                 \n    primary_endpoints_json TEXT NOT NULL,               \n    status               TEXT NOT NULL CHECK (status IN ('draft', 'active', 'paused', 'completed')),\n    latest_bayesian_summary_json TEXT,                  \n    started_at           TEXT,\n    ended_at             TEXT\n)",
  "CREATE TABLE literature_radar_subscriptions (\n    sub_id               TEXT PRIMARY KEY,\n    profile_id           TEXT NOT NULL REFERENCES profiles(profile_id) ON DELETE CASCADE,\n    watch_type           TEXT NOT NULL CHECK (watch_type IN ('variant_clinvar', 'gene_pubmed', 'condition_trial', 'drug_cpic', 'biomarker_biorxiv')),\n    watch_key            TEXT NOT NULL,                 \n    last_known_state_hash TEXT,\n    last_checked_at      TEXT,\n    unread_alerts_count  INTEGER NOT NULL DEFAULT 0\n)",
  "CREATE TABLE synced_demands (\n    demand_id            TEXT PRIMARY KEY,\n    manifest_json        TEXT NOT NULL,                 \n    merkle_leaf_index    INTEGER NOT NULL,              \n    merkle_verified      INTEGER NOT NULL DEFAULT 0,    \n    scenario_type        TEXT NOT NULL,\n    expires_at           TEXT NOT NULL,\n    synced_at            TEXT NOT NULL\n)",
  "CREATE TABLE local_match_results (\n    match_uid            TEXT PRIMARY KEY,\n    profile_id           TEXT NOT NULL REFERENCES profiles(profile_id) ON DELETE CASCADE,\n    demand_id            TEXT NOT NULL REFERENCES synced_demands(demand_id) ON DELETE CASCADE,\n    policy_verdict       TEXT NOT NULL CHECK (policy_verdict IN ('allowed', 'blocked_by_local_policy')),\n    stage1_passed        INTEGER NOT NULL,              \n    stage2_executed      INTEGER NOT NULL DEFAULT 0,\n    match_status         TEXT NOT NULL CHECK (match_status IN ('NO_MATCH', 'PARTIAL_MATCH_ACTIONABLE', 'HIGH_MATCH')),\n    match_score          REAL NOT NULL DEFAULT 0.0,     \n    criteria_evidence_json TEXT,                        \n    dap_reported         INTEGER NOT NULL DEFAULT 0,    \n    user_dismissed       INTEGER NOT NULL DEFAULT 0,\n    evaluated_at         TEXT NOT NULL\n)",
  "CREATE UNIQUE INDEX idx_match_unique ON local_match_results(profile_id, demand_id)",
  "CREATE TABLE consent_grants (\n    grant_id             TEXT PRIMARY KEY,              \n    profile_id           TEXT NOT NULL REFERENCES profiles(profile_id) ON DELETE CASCADE,\n    demand_id            TEXT,                          \n    scenario_type        TEXT NOT NULL CHECK (scenario_type IN ('A_trial', 'B_rwd', 'C_longitudinal', 'D_compute', 'E_care_share')),\n    recipient_org_id     TEXT,\n    status               TEXT NOT NULL CHECK (status IN ('active', 'completed', 'expired', 'revoked')),\n    econsent_json        TEXT NOT NULL,                 \n    econsent_signature   TEXT NOT NULL,                 \n    payload_sha256       TEXT,                          \n    shl_manifest_id      TEXT,                          \n    next_sync_at         TEXT,                          \n    expires_at           TEXT,\n    revoked_at           TEXT,\n    created_at           TEXT NOT NULL\n)",
  "CREATE INDEX idx_grants_active ON consent_grants(profile_id, status, scenario_type)",
  "CREATE TABLE blinded_vouchers (\n    voucher_id           TEXT PRIMARY KEY,\n    profile_id           TEXT NOT NULL REFERENCES profiles(profile_id) ON DELETE CASCADE,\n    grant_id             TEXT REFERENCES consent_grants(grant_id), \n    blinded_token_secret TEXT NOT NULL,                 \n    amount_usd_cents     INTEGER NOT NULL,\n    status               TEXT NOT NULL CHECK (status IN ('unclaimed', 'ready', 'redeemed_fiat', 'redeemed_llm_credits', 'donated')),\n    issued_at            TEXT NOT NULL,\n    redeemed_at          TEXT\n)",
  "CREATE TABLE audit_event_log (\n    seq_id               INTEGER PRIMARY KEY AUTOINCREMENT,\n    event_id             TEXT NOT NULL UNIQUE,\n    profile_id           TEXT,\n    event_type           TEXT NOT NULL,                 \n    actor                TEXT NOT NULL,                 \n    payload_json         TEXT NOT NULL,\n    prev_event_hash      TEXT NOT NULL,                 \n    event_hash           TEXT NOT NULL,\n    created_at           TEXT NOT NULL\n)",
  "CREATE VIRTUAL TABLE fhir_fts USING fts5(\n    resource_uid UNINDEXED,\n    profile_id UNINDEXED,\n    resource_type,\n    searchable_text,\n    tokenize = 'unicode61 remove_diacritics 2'\n)",
  "CREATE VIRTUAL TABLE vault_embeddings USING vec0(\n    chunk_uid TEXT PRIMARY KEY,\n    profile_id TEXT PARTITION KEY,\n    source_type TEXT,                                   \n    source_id TEXT,\n    embedding float[1024] distance_metric=cosine\n)"
];
