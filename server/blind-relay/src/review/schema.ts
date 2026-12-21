/**
 * Demand Manifest v1.0.0 JSON Schema (Draft 2020-12) — docs/03 §1, verbatim,
 * compiled with Ajv. `additionalProperties: false` at the top level is what
 * keeps the relay from forwarding fields the review never looked at.
 */
// Draft 2020-12 needs the `Ajv2020` class; the default `Ajv` only knows draft-07 and rejects the `$schema` keyword.
import Ajv2020 from 'ajv/dist/2020.js';
import type { ValidateFunction } from 'ajv';
import addFormats from 'ajv-formats';
import { WEARABLE_METRIC_TYPES, type DemandManifest } from '@lifemesh/dsh-health-core/contracts';

export const DEMAND_MANIFEST_SCHEMA = {
  $schema: 'https://json-schema.org/draft/2020-12/schema',
  $id: 'https://schema.lifemesh.org/demand-manifest/v1.json',
  title: 'LifeMeshDemandManifest',
  type: 'object',
  required: ['manifest_version', 'demand_id', 'created_at', 'expires_at', 'publisher', 'scenario_type', 'min_provenance_tier', 'eligibility', 'requested_data_schema', 'value_proposition', 'crypto', 'transparency_proof'],
  additionalProperties: false,
  properties: {
    manifest_version: { type: 'string', const: '1.0.0' },
    demand_id: { type: 'string', pattern: '^dmd_[0-9]{4}_[a-z0-9_]{6,48}$' },
    created_at: { type: 'string', format: 'date-time' },
    expires_at: { type: 'string', format: 'date-time' },
    publisher: {
      type: 'object',
      required: ['org_id', 'org_name', 'org_type', 'kyb_trust_grade', 'ethics_attestation'],
      properties: {
        org_id: { type: 'string', pattern: '^did:[a-z0-9]+:[a-zA-Z0-9._:-]+$' },
        org_name: { type: 'string', minLength: 2, maxLength: 200 },
        org_type: { type: 'string', enum: ['pharma', 'cro', 'academic_hospital', 'research_institute', 'biotech', 'public_health', 'public_trial_mirror'] },
        kyb_trust_grade: { type: 'string', enum: ['A+', 'A', 'B'] },
        registry_id: { type: 'string', pattern: '^(NCT[0-9]{8}|ChiCTR[0-9]{10}|EUCT-[0-9-]+|ISRCTN[0-9]+)$' },
        ethics_attestation: {
          type: 'object',
          required: ['irb_or_ec_id', 'issuing_board', 'dua_sha256', 'dua_url'],
          properties: {
            irb_or_ec_id: { type: 'string' },
            issuing_board: { type: 'string' },
            dua_sha256: { type: 'string', pattern: '^[a-f0-9]{64}$' },
            dua_url: { type: 'string', format: 'uri' },
          },
        },
      },
    },
    scenario_type: { type: 'string', enum: ['A_trial', 'B_rwd', 'C_longitudinal', 'D_compute'] },
    title: {
      type: 'object',
      required: ['en'],
      properties: { en: { type: 'string', maxLength: 160 }, zh: { type: 'string', maxLength: 160 } },
    },
    summary_markdown: {
      type: 'object',
      required: ['en'],
      properties: { en: { type: 'string', maxLength: 4000 }, zh: { type: 'string', maxLength: 4000 } },
    },
    location_preference: {
      type: 'object',
      description: '仅为物理就诊相关性提示，不构成任何协议层封锁或屏蔽',
      required: ['delivery_mode'],
      properties: {
        delivery_mode: { type: 'string', enum: ['fully_remote_global', 'hybrid_sites', 'onsite_preferred'] },
        preferred_sites: {
          type: 'array',
          items: {
            type: 'object',
            required: ['city', 'country_iso2'],
            properties: { city: { type: 'string' }, country_iso2: { type: 'string', pattern: '^[A-Z]{2}$' }, site_name: { type: 'string' } },
          },
        },
      },
    },
    min_provenance_tier: { type: 'string', enum: ['Tier1', 'Tier2', 'Tier3'] },
    eligibility: {
      type: 'object',
      required: ['stage1_cql_elm', 'stage1_omics_probes', 'stage2_llm_criteria'],
      properties: {
        stage1_cql_elm: { type: 'object', description: '标准 HL7 CQL 编译后的 ELM JSON AST，直接由 cqframework/cql-execution 在本地执行' },
        stage1_omics_probes: {
          type: 'object',
          required: ['logic_operator', 'clauses'],
          properties: {
            logic_operator: { type: 'string', enum: ['AND', 'OR'] },
            clauses: {
              type: 'array',
              items: {
                type: 'object',
                required: ['probe_id', 'probe_type'],
                properties: {
                  probe_id: { type: 'string' },
                  probe_type: { type: 'string', enum: ['modality_exists', 'variant_exact', 'gene_pathogenic', 'region_coverage', 'quantitative_feature_range', 'pgx_phenotype', 'hla_allele'] },
                  modality: { type: 'string' },
                  min_coverage_x: { type: 'number' },
                  reference_genome: { type: 'string', const: 'GRCh38' },
                  chrom: { type: 'string' },
                  pos_start: { type: 'integer' },
                  pos_end: { type: 'integer' },
                  gene_symbol: { type: 'string' },
                  rsid: { type: 'string' },
                  hgvs_p_list: { type: 'array', items: { type: 'string' } },
                  feature_domain: { type: 'string' },
                  feature_id: { type: 'string' },
                  min_value: { type: 'number' },
                  max_value: { type: 'number' },
                  allowed_categories: { type: 'array', items: { type: 'string' } },
                  negate: { type: 'boolean', default: false },
                },
              },
            },
          },
        },
        stage2_llm_criteria: {
          type: 'array',
          items: {
            type: 'object',
            required: ['criterion_id', 'type', 'text', 'weight'],
            properties: {
              criterion_id: { type: 'string' },
              type: { type: 'string', enum: ['inclusion', 'exclusion'] },
              text: { type: 'string' },
              weight: { type: 'number', minimum: 0.1, maximum: 1.0 },
              mandatory: { type: 'boolean', default: true },
            },
          },
        },
      },
    },
    requested_data_schema: {
      type: 'object',
      required: ['fhir_resource_types', 'deidentification_preset', 'retention_days'],
      properties: {
        fhir_resource_types: { type: 'array', items: { type: 'string' } },
        wearable_metrics: { type: 'array', uniqueItems: true, items: { type: 'string', enum: [...WEARABLE_METRIC_TYPES] } },
        omics_slice_spec: {
          type: 'object',
          description: '强制最小切片原则：需求方必须明确声明所需的精确基因/坐标区段或定量特征，除非专项科研理由极充分且标红警示，否则不得默认索要全量原始 WGS',
          properties: {
            mode: { type: 'string', enum: ['none', 'targeted_vcf_regions', 'quantitative_features_only', 'full_raw_omics_explicit'] },
            regions_grch38: { type: 'array', items: { type: 'string', pattern: '^chr([1-9]|1[0-9]|2[0-2]|X|Y|M):[0-9]+-[0-9]+$' } },
            feature_domains: { type: 'array', items: { type: 'string' } },
            strip_vcf_sample_headers: { type: 'boolean', const: true },
          },
        },
        deidentification_preset: { type: 'string', enum: ['hipaa_safe_harbor', 'strict_pseudonymized', 'patient_initiated_identifiable_trial'] },
        longitudinal_schedule: {
          type: 'object',
          properties: { interval_days: { type: 'integer', minimum: 1, maximum: 90 }, total_duration_days: { type: 'integer', minimum: 7, maximum: 1095 } },
        },
        compute_package: {
          type: 'object',
          description: '仅场景 D (Compute-to-Data) 必填',
          properties: {
            container_image_digest: { type: 'string' },
            script_sha256: { type: 'string' },
            script_ed25519_sig: { type: 'string' },
            max_output_bytes: { type: 'integer', maximum: 65536 },
          },
        },
        retention_days: { type: 'integer', minimum: 1, maximum: 3650 },
      },
    },
    value_proposition: {
      type: 'object',
      required: ['clinical_benefit_summary', 'economic_incentive', 'return_of_results'],
      properties: {
        clinical_benefit_summary: { type: 'string' },
        economic_incentive: {
          type: 'object',
          required: ['enabled'],
          properties: {
            enabled: { type: 'boolean' },
            per_participant_usd_cents: { type: 'integer', minimum: 0 },
            escrow_commitment_id: { type: 'string' },
            max_participants_funded: { type: 'integer', minimum: 1 },
          },
        },
        return_of_results: {
          type: 'object',
          required: ['promised'],
          properties: { promised: { type: 'boolean' }, description: { type: 'string' }, estimated_days: { type: 'integer' } },
        },
      },
    },
    crypto: {
      type: 'object',
      required: ['recipient_hpke_x25519_pubkey', 'dap_task_id', 'dap_leader_url', 'dap_helper_url', 'privacy_pass_issuer_key_id', 'platform_ed25519_signature'],
      properties: {
        recipient_hpke_x25519_pubkey: { type: 'string' },
        dap_task_id: { type: 'string' },
        dap_leader_url: { type: 'string', format: 'uri' },
        dap_helper_url: { type: 'string', format: 'uri' },
        privacy_pass_issuer_key_id: { type: 'string' },
        platform_ed25519_signature: { type: 'string' },
      },
    },
    transparency_proof: {
      type: 'object',
      required: ['log_id', 'leaf_index', 'tree_size', 'signed_tree_head', 'inclusion_audit_path'],
      properties: {
        log_id: { type: 'string' },
        leaf_index: { type: 'integer', minimum: 0 },
        tree_size: { type: 'integer', minimum: 1 },
        signed_tree_head: { type: 'string' },
        inclusion_audit_path: { type: 'array', items: { type: 'string' } },
      },
    },
  },
} as const;

let compiled: ValidateFunction | undefined;

export function manifestValidator(): ValidateFunction {
  if (!compiled) {
    const ajv = new Ajv2020({ strict: false, allErrors: true });
    addFormats(ajv);
    compiled = ajv.compile(DEMAND_MANIFEST_SCHEMA);
  }
  return compiled;
}

export interface SchemaIssue {
  path: string;
  message: string;
}

/** Human-readable list of everything wrong with a manifest draft; empty when it validates. */
export function validateManifestDraft(value: unknown): SchemaIssue[] {
  const validate = manifestValidator();
  if (validate(value)) return [];
  return (validate.errors ?? []).map((error) => ({ path: error.instancePath || '(root)', message: error.message ?? 'invalid' }));
}

export function assertManifest(value: unknown): DemandManifest {
  const issues = validateManifestDraft(value);
  if (issues.length) throw new Error(`manifest does not satisfy the schema: ${issues.map((i) => `${i.path} ${i.message}`).join('; ')}`);
  return value as DemandManifest;
}
