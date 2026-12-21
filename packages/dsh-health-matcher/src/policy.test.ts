import { describe, expect, it } from 'vitest';
import type { DemandManifest } from '@lifemesh/dsh-health-core/contracts';
import { decidePolicy, defaultPolicy, describePolicy, effectivePolicy, formatPolicyYaml, isQuietHours, overrideKeysFor, parsePolicyYaml, PolicyError, remainingNotifications } from './policy.ts';

const NOW = new Date('2026-12-20T09:00:00Z');

/** A complete, valid Demand Manifest as the relay broadcasts it. */
export function manifestFixture(overrides: Partial<DemandManifest> = {}): DemandManifest {
  return {
    manifest_version: '1.0.0',
    demand_id: 'dmd_2026_nsclc_cohort_01',
    created_at: '2026-12-01T00:00:00.000Z',
    expires_at: '2027-01-01T00:00:00.000Z',
    publisher: {
      org_id: 'did:key:z6Mkf5rGMsV4B2sXBpq9kDqMw8mzgTfL4QZd3XhBvFJ9dKcM',
      org_name: 'Global Oncology Research Consortium',
      org_type: 'research_institute',
      kyb_trust_grade: 'A',
      ethics_attestation: { irb_or_ec_id: 'IRB-2026-0412', issuing_board: 'Central Ethics Committee', dua_sha256: 'a'.repeat(64), dua_url: 'https://example.org/dua.pdf' },
    },
    scenario_type: 'B_rwd',
    title: { en: 'Multi-centre EGFR-mutant metabolic cohort' },
    summary_markdown: { en: 'Retrospective study of EGFR-mutant type 2 diabetes patients.' },
    min_provenance_tier: 'Tier2',
    eligibility: {
      stage1_cql_elm: { library: { identifier: { id: 'LifeMesh_x', version: '1.0.0' } } },
      stage1_omics_probes: { logic_operator: 'AND', clauses: [{ probe_id: 'p1', probe_type: 'gene_pathogenic', gene_symbol: 'EGFR' }] },
      stage2_llm_criteria: [
        { criterion_id: 'inc_01', type: 'inclusion', text: 'Age 18 to 60 years', weight: 1, mandatory: true },
        { criterion_id: 'inc_02', type: 'inclusion', text: 'EGFR exon 19 del or L858R mutation', weight: 1, mandatory: true },
        { criterion_id: 'exc_01', type: 'exclusion', text: 'Prior EGFR inhibitor therapy', weight: 0.5, mandatory: true },
      ],
    },
    requested_data_schema: { fhir_resource_types: ['Condition', 'Observation'], deidentification_preset: 'hipaa_safe_harbor', retention_days: 90, omics_slice_spec: { mode: 'targeted_vcf_regions', regions_grch38: ['chr7:55019017-55211628'], strip_vcf_sample_headers: true } },
    value_proposition: { clinical_benefit_summary: 'Feasibility of a real-world EGFR-mutant metabolic cohort', economic_incentive: { enabled: true, per_participant_usd_cents: 20000, max_participants_funded: 500, escrow_commitment_id: 'esc_1' }, return_of_results: { promised: true, description: 'Individual variant annotation report', estimated_days: 60 } },
    crypto: { recipient_hpke_x25519_pubkey: 'pk', dap_task_id: 'task_1', dap_leader_url: 'https://dap-leader.example.org', dap_helper_url: 'https://dap-helper.example.org', privacy_pass_issuer_key_id: 'issuer_1', platform_ed25519_signature: 'sig' },
    transparency_proof: { log_id: 'log_1', leaf_index: 7, tree_size: 8, signed_tree_head: 'sth', inclusion_audit_path: [] },
    ...overrides,
  };
}

const POLICY_YAML = `
policy_version: "1.0"
global_defaults:
  sync_enabled: true
  sync_interval_minutes: 360
  participate_in_anonymous_counting: true
  require_verified_transparency_log: true
  min_org_trust_grade: "A"
  allowed_scenarios:
    A_trial: true
    B_rwd: true
    C_longitudinal: true
    D_compute: true
  blocked_org_ids: []
  blocked_omics_export_modes:
    - "full_raw_omics_explicit"
  min_economic_incentive_usd:
    B_rwd: 20
    C_longitudinal: 50
    D_compute: 5
  always_allow_zero_pay_clinical_trials: true
  quiet_hours_local: "22:30-08:00"
  max_notifications_per_day: 3

profile_overrides:
  prf_2:
    allowed_scenarios:
      A_trial: true
      B_rwd: false
      C_longitudinal: false
      D_compute: false
    min_org_trust_grade: "A"
    preferred_match_score_threshold: 0.70
  prf_self:
    allowed_scenarios:
      A_trial: true
      B_rwd: true
      C_longitudinal: true
      D_compute: true
    min_economic_incentive_usd:
      B_rwd: 50
`;

describe('policy gatekeeper DSL', () => {
  it('accepts a policy with explicitly bound profile overrides and fills defaults', () => {
    const policy = parsePolicyYaml(POLICY_YAML);
    expect(policy.policy_version).toBe('1.0');
    expect(policy.global_defaults).toMatchObject({ sync_interval_minutes: 360, min_org_trust_grade: 'A', quiet_hours_local: '22:30-08:00', max_notifications_per_day: 3, min_economic_incentive_usd: { B_rwd: 20, C_longitudinal: 50, D_compute: 5 } });
    expect(policy.profile_overrides?.['prf_2']).toMatchObject({ min_org_trust_grade: 'A', preferred_match_score_threshold: 0.7 });
    const self = effectivePolicy(policy, { profileId: 'prf_self', displayName: '本人', relationship: 'self' });
    expect(self.overrideKey).toBe('prf_self');
    expect(self.min_economic_incentive_usd).toEqual({ B_rwd: 50, C_longitudinal: 50, D_compute: 5 });
    expect(self.allowed_scenarios).toEqual({ A_trial: true, B_rwd: true, C_longitudinal: true, D_compute: true });
    // Renaming someone cannot change the applicable override.
    expect(effectivePolicy(policy, { profileId: 'prf_2', displayName: 'Father', relationship: 'parent' }).overrideKey).toBe('prf_2');
    const father = effectivePolicy(policy, { profileId: 'prf_2', displayName: 'Father', relationship: 'parent' });
    expect(father.allowed_scenarios).toEqual({ A_trial: true, B_rwd: false, C_longitudinal: false, D_compute: false });
    expect(father.preferred_match_score_threshold).toBe(0.7);
    // A profile nothing names gets the global defaults untouched.
    expect(effectivePolicy(policy, { profileId: 'prf_3', displayName: '母亲', relationship: 'parent' }).overrideKey).toBeUndefined();
    const keyedById = parsePolicyYaml(`${POLICY_YAML}  prf_9:
    min_org_trust_grade: "B"
`);
    expect(effectivePolicy(keyedById, { profileId: 'prf_9', displayName: '孩子', relationship: 'child' })).toMatchObject({ overrideKey: 'prf_9', min_org_trust_grade: 'B' });
  });

  it('never binds by a name or relationship and refuses ambiguous legacy keys', () => {
    expect(overrideKeysFor({ profileId: 'prf_abc', displayName: 'Father Wang', relationship: 'parent' })).toEqual(['prf_abc']);
    expect(overrideKeysFor({ profileId: 'prf_abc', displayName: '本人', relationship: 'self' })).toEqual(['prf_abc']);
    const named = { profileId: 'prf_abc', displayName: 'prf_2', relationship: 'self' as const };
    expect(effectivePolicy(parsePolicyYaml(POLICY_YAML), named).overrideKey).toBeUndefined();
    expect(() => parsePolicyYaml(POLICY_YAML.replace('prf_self:', 'self:'))).toThrow(/stable profile IDs/);
    expect(() => parsePolicyYaml(POLICY_YAML.replace('prf_2:', 'parent_father:'))).toThrow(/stable profile IDs/);
  });

  it('requires explicit sync and counting, with valid expiry and publisher metadata', () => {
    const offline = effectivePolicy(defaultPolicy());
    expect(offline).toMatchObject({ sync_enabled: false, participate_in_anonymous_counting: false });
    expect(decidePolicy(offline, manifestFixture(), { verified: true, now: NOW }).allowed).toBe(false);
    const opted = effectivePolicy(parsePolicyYaml(POLICY_YAML));
    expect(opted).toMatchObject({ sync_enabled: true, participate_in_anonymous_counting: true });
    const org = manifestFixture().publisher;
    for (const manifest of [
      manifestFixture({ expires_at: 'not-a-date' }),
      manifestFixture({ publisher: { ...org, org_id: '' } }),
      manifestFixture({ publisher: { ...org, kyb_trust_grade: 'unknown' as never } }),
    ]) expect(decidePolicy(opted, manifest, { verified: true, now: NOW }).allowed).toBe(false);
  });

  it('refuses a misspelt key, a wrong type or a malformed document, and lists every problem', () => {
    expect(() => parsePolicyYaml('policy_version: "1.0"\nglobal_defaults:\n  sync_enable: true\n  min_org_trust_grade: "C"\n')).toThrow(PolicyError);
    try {
      parsePolicyYaml('policy_version: "2.0"\nglobal_defaults:\n  max_notifications_per_day: "three"\n  quiet_hours_local: "9pm-8am"\n');
      throw new Error('should have thrown');
    } catch (error) {
      expect(error).toBeInstanceOf(PolicyError);
      const issues = (error as PolicyError).issues.join(' | ');
      expect(issues).toContain('policy_version');
      expect(issues).toContain('global_defaults.max_notifications_per_day');
      expect(issues).toContain('global_defaults.quiet_hours_local');
    }
    expect(() => parsePolicyYaml('')).toThrow(/must contain a mapping/);
    expect(() => parsePolicyYaml('- a\n- b')).toThrow(/must contain a mapping/);
    expect(() => parsePolicyYaml('policy_version: "1.0"\nglobal_defaults: [1, 2')).toThrow(/not valid YAML/);
    expect(() => parsePolicyYaml('policy_version: "1.0"\nprofile_overrides:\n  prf_self:\n    preferred_match_score_threshold: 1.5')).toThrow(/preferred_match_score_threshold/);
  });

  it('round-trips through YAML', () => {
    const text = formatPolicyYaml(defaultPolicy());
    expect(parsePolicyYaml(text)).toEqual(defaultPolicy());
    expect(text).toContain('policy_version: "1.0"');
    const oversized = 'a'.repeat(256 * 1024);
    expect(() => parsePolicyYaml(text + '#' + oversized)).toThrow(PolicyError);
    expect(() => formatPolicyYaml({ policy_version: '1.0', global_defaults: { blocked_org_ids: [oversized] } })).toThrow(PolicyError);
  });

  it('applies the global rules in order and explains each refusal', () => {
    const base = effectivePolicy(parsePolicyYaml(POLICY_YAML));
    const ok = decidePolicy(base, manifestFixture(), { verified: true, now: NOW });
    expect(ok).toEqual({ allowed: true, reasons: [] });

    const unverified = decidePolicy(base, manifestFixture(), { verified: false, now: NOW });
    expect(unverified.allowed).toBe(false);
    expect(unverified.reasons[0]).toContain('透明日志');

    const org = manifestFixture().publisher;
    const many = decidePolicy(
      { ...base, allowed_scenarios: { A_trial: false, B_rwd: false, C_longitudinal: false, D_compute: false }, blocked_org_ids: [org.org_id], min_org_trust_grade: 'A+', blocked_omics_export_modes: ['targeted_vcf_regions', 'full_raw_omics_explicit'] },
      manifestFixture({ publisher: { ...org, kyb_trust_grade: 'B' }, expires_at: '2026-12-01T00:00:00.000Z' }),
      { verified: true, now: NOW },
    );
    expect(many.allowed).toBe(false);
    expect(many.reasons).toEqual([expect.stringContaining('过期'), expect.stringContaining('场景 B_rwd'), expect.stringContaining('拉黑'), expect.stringContaining('B 低于策略要求 A+'), expect.stringContaining('targeted_vcf_regions')]);
    expect(decidePolicy({ ...base, sync_enabled: false }, manifestFixture(), { verified: true, now: NOW }).reasons[0]).toContain('sync_enabled');
  });

  it('enforces the incentive floor per scenario but lets zero-pay trials through', () => {
    const base = effectivePolicy(parsePolicyYaml(POLICY_YAML));
    const paid = manifestFixture();
    expect(decidePolicy(base, paid, { verified: true, now: NOW }).allowed).toBe(true);
    expect(decidePolicy(base, manifestFixture({ value_proposition: { ...paid.value_proposition, economic_incentive: { enabled: true, per_participant_usd_cents: 1000, max_participants_funded: 10 } } }), { verified: true, now: NOW }).reasons).toEqual([expect.stringContaining('$10 低于策略底线 $20')]);
    const unpaid = manifestFixture({ scenario_type: 'D_compute', value_proposition: { ...paid.value_proposition, economic_incentive: { enabled: false } } });
    expect(decidePolicy(base, unpaid, { verified: true, now: NOW }).reasons).toEqual([expect.stringContaining('$0 低于策略底线 $5')]);
    const trial = manifestFixture({ scenario_type: 'A_trial', value_proposition: { ...paid.value_proposition, economic_incentive: { enabled: false } } });
    expect(decidePolicy(base, trial, { verified: true, now: NOW }).allowed).toBe(true);
    expect(decidePolicy({ ...base, always_allow_zero_pay_clinical_trials: false, min_economic_incentive_usd: { A_trial: 10 } }, trial, { verified: true, now: NOW }).reasons).toEqual([expect.stringContaining('$0 低于策略底线 $10')]);
    // No floor for a scenario means any offer is fine.
    expect(decidePolicy({ ...base, min_economic_incentive_usd: {} }, unpaid, { verified: true, now: NOW }).allowed).toBe(true);
  });

  it('knows quiet hours, including ranges that cross midnight', () => {
    const at = (hour: number, minute: number): Date => new Date(2026, 11, 20, hour, minute);
    expect(isQuietHours('22:30-08:00', at(23, 0))).toBe(true);
    expect(isQuietHours('22:30-08:00', at(3, 0))).toBe(true);
    expect(isQuietHours('22:30-08:00', at(8, 0))).toBe(false);
    expect(isQuietHours('22:30-08:00', at(12, 0))).toBe(false);
    expect(isQuietHours('22:30-08:00', at(22, 29))).toBe(false);
    expect(isQuietHours('12:00-13:00', at(12, 30))).toBe(true);
    expect(isQuietHours('12:00-13:00', at(13, 0))).toBe(false);
    expect(isQuietHours('00:00-00:00', at(0, 0))).toBe(false);
    expect(isQuietHours('nonsense', at(0, 0))).toBe(false);
  });

  it('counts the daily notification budget and describes the policy', () => {
    const base = effectivePolicy(parsePolicyYaml(POLICY_YAML));
    expect(remainingNotifications(base, 1)).toBe(2);
    expect(remainingNotifications(base, 5)).toBe(0);
    expect(remainingNotifications({ ...base, max_notifications_per_day: 0 }, 0)).toBe(0);
    const lines = describePolicy(effectivePolicy(parsePolicyYaml(POLICY_YAML), { profileId: 'prf_2', displayName: 'Father', relationship: 'parent' }));
    expect(lines.join('\n')).toContain('允许场景：A_trial');
    expect(lines.join('\n')).toContain('prf_2');
  });
});
