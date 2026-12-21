/**
 * Registry record → Demand Manifest (docs/03 §2.2). Every field is derived
 * from the public ClinicalTrials.gov record, deterministically, so the same
 * record always yields the same manifest and a re-run is idempotent:
 *   • stage 1 (CQL/ELM + omics probes) from the eligibility prose through the
 *     relay's analyser, with age bounds and sex taken from the registry's
 *     structured fields when it has them;
 *   • stage 2 criteria = the registry's own inclusion / exclusion sentences;
 *   • `publisher.registry_id` = NCT id, so R1 re-checks the trial live;
 *   • `ethics_attestation.dua_sha256` = SHA-256 of the mirrored record, which
 *     makes the provenance of every compiled number checkable.
 */
import { createHash } from 'node:crypto';
import { canonicalJson, toHex } from '@lifemesh/dsh-health-core/crypto';
import type { DemandManifest, OmicsProbeClause, Stage2Criterion } from '@lifemesh/dsh-health-core/contracts';
import { buildElmLibrary } from '@lifemesh/dsh-health-core/util';
import { analyzeEligibility, type EligibilityAnalysis } from '@lifemesh/blind-relay/compile';
import { validateManifestDraft } from '@lifemesh/blind-relay/review/schema';
import { ageInYears, countryIso2, dateOf, isOpen, type CtGovStudy } from './ctgov.ts';

export interface MirrorIdentity {
  /** did:key of the mirror organisation. */
  orgId: string;
  orgName: string;
  /** Highest KYB grade the relay has verified for the mirror. */
  kybTrustGrade: 'A+' | 'A' | 'B';
  /** base64url X25519 public key that drops for the mirror are sealed to. */
  hpkePublicKey: string;
  /** Anonymous counting endpoints named in every mirrored manifest. */
  dapLeaderUrl: string;
  dapHelperUrl: string;
  privacyPassIssuerKeyId: string;
}

export interface CompiledTrial {
  manifest: DemandManifest;
  /** What the analyser did and did not understand, for the run report. */
  analysis: { conditions: number; excludedConditions: number; probes: number; labs: number; unparsed: number; criteria: number; ageBand?: [number, number]; sex?: string; stage1Empty: boolean; warnings: string[] };
}

export const MIRROR_ORG_TYPE = 'public_trial_mirror' as const;

/** `dmd_<year>_<nct>_<8 hex of the record's last update>` — a new record version gets a new id, so updates never collide. */
export function demandIdFor(study: CtGovStudy): string {
  const nct = study.protocolSection.identificationModule.nctId.toLowerCase();
  const updated = dateOf(study.protocolSection.statusModule.lastUpdatePostDateStruct) ?? '1970-01-01';
  const version = createHash('sha256').update(updated).digest('hex').slice(0, 8);
  return `dmd_${updated.slice(0, 4)}_${nct}_${version}`;
}

export const registryUrl = (nctId: string): string => `https://clinicaltrials.gov/study/${nctId}`;

/** `overrides` lets the relay's (optionally LLM-refined) compiler supply the stage-2 criteria and the omics probes; stage 1 stays local and deterministic. */
export function compileTrial(study: CtGovStudy, mirror: MirrorIdentity, overrides: { stage2?: Stage2Criterion[]; probes?: OmicsProbeClause[] } = {}): CompiledTrial {
  const section = study.protocolSection;
  const identification = section.identificationModule;
  const status = section.statusModule;
  const nctId = identification.nctId;
  const eligibility = section.eligibilityModule ?? {};
  const prose = eligibility.eligibilityCriteria ?? '';
  const analysed: EligibilityAnalysis = analyzeEligibility(prose);

  // The registry's structured age and sex are authoritative when present; the prose fills the gaps.
  const registryMin = ageInYears(eligibility.minimumAge);
  const registryMax = ageInYears(eligibility.maximumAge);
  const ageMin = registryMin ?? analysed.ageMin;
  const ageMax = registryMax ?? analysed.ageMax;
  // `ALL` is the registry saying the trial enrols both sexes: that outranks anything the prose suggests.
  const sex = eligibility.sex === 'FEMALE' ? 'female' : eligibility.sex === 'MALE' ? 'male' : eligibility.sex === 'ALL' ? undefined : analysed.sex;
  const elm = buildElmLibrary({ id: nctId, conditions: analysed.conditions, excludeConditions: analysed.excludeConditions, ageMinYears: ageMin, ageMaxYears: ageMax, sex, labs: analysed.labs });

  const sponsor = section.sponsorCollaboratorsModule?.leadSponsor?.name ?? 'Unknown sponsor';
  const collaborators = (section.sponsorCollaboratorsModule?.collaborators ?? []).map((c) => c.name).filter((n): n is string => !!n);
  const conditions = section.conditionsModule?.conditions ?? [];
  const interventions = (section.armsInterventionsModule?.interventions ?? []).map((i) => i.name).filter((n): n is string => !!n);
  const phases = section.designModule?.phases ?? [];
  const enrollment = section.designModule?.enrollmentInfo?.count;
  const locations = section.contactsLocationsModule?.locations ?? [];
  const countries = [...new Set(locations.map((l) => countryIso2(l.country)).filter((c): c is string => !!c))];

  const title = identification.briefTitle.trim() || identification.officialTitle || nctId;
  const summaryLines = [
    (section.descriptionModule?.briefSummary ?? '').trim(),
    '',
    `- Registry: ClinicalTrials.gov ${nctId}${identification.orgStudyIdInfo?.id ? ` (sponsor id ${identification.orgStudyIdInfo.id})` : ''}`,
    `- Status: ${status.overallStatus}${status.whyStopped ? ` — ${status.whyStopped}` : ''}`,
    `- Sponsor: ${sponsor}${collaborators.length ? `; collaborators: ${collaborators.slice(0, 5).join(', ')}` : ''}`,
    `- Conditions: ${conditions.join(', ') || 'not listed'}`,
    interventions.length ? `- Interventions: ${interventions.slice(0, 6).join(', ')}` : '',
    phases.length ? `- Phase: ${phases.join('/')}` : '',
    enrollment ? `- Planned enrolment: ${enrollment}` : '',
    locations.length ? `- Sites: ${locations.length} in ${countries.length ? countries.join(', ') : 'unspecified countries'}` : '- Sites: none listed (contact the sponsor)',
    `- Record last updated: ${dateOf(status.lastUpdatePostDateStruct) ?? 'unknown'}`,
    '',
    `This demand was compiled automatically from the public registry record. No payment is offered; participation is decided by the trial site, not by LifeMesh.`,
  ].filter((line, index, all) => line !== '' || all[index - 1] !== '');
  const summary = summaryLines.join('\n').slice(0, 4000);

  const criteria = (overrides.stage2?.length ? overrides.stage2 : analysed.criteria.map((criterion) => ({ criterion_id: '', type: criterion.type, text: criterion.text, weight: 1, mandatory: true })))
    .filter((criterion) => criterion.text?.trim())
    .slice(0, 80)
    .map((criterion, index) => ({ criterion_id: `${criterion.type === 'inclusion' ? 'inc' : 'exc'}_${String(index + 1).padStart(2, '0')}`, type: criterion.type === 'exclusion' ? ('exclusion' as const) : ('inclusion' as const), text: criterion.text.trim().slice(0, 500), weight: typeof criterion.weight === 'number' && criterion.weight >= 0.1 && criterion.weight <= 1 ? criterion.weight : 1, mandatory: criterion.mandatory ?? true }));
  const probes = (overrides.probes?.length ? overrides.probes : analysed.clauses).slice(0, 50).map((probe, index) => ({ ...probe, probe_id: `probe_${index + 1}` }));

  const sites = locations
    .filter((location) => location.status !== false && countryIso2(location.country))
    .slice(0, 20)
    .map((location) => ({ city: location.city ?? '', country_iso2: countryIso2(location.country)!, ...(location.facility ? { site_name: location.facility.slice(0, 120) } : {}) }));

  const manifest: DemandManifest = {
    manifest_version: '1.0.0',
    demand_id: demandIdFor(study),
    created_at: new Date(`${dateOf(status.lastUpdatePostDateStruct) ?? '1970-01-01'}T00:00:00Z`).toISOString(),
    expires_at: new Date(Date.now() + 90 * 86_400_000).toISOString(),
    publisher: {
      org_id: mirror.orgId,
      org_name: mirror.orgName,
      org_type: MIRROR_ORG_TYPE,
      kyb_trust_grade: mirror.kybTrustGrade,
      registry_id: nctId,
      ethics_attestation: {
        irb_or_ec_id: `${nctId}@clinicaltrials.gov`,
        issuing_board: 'ClinicalTrials.gov public registry record (mirrored, not reviewed by LifeMesh)',
        dua_sha256: toHex(createHash('sha256').update(canonicalJson(section)).digest()),
        dua_url: registryUrl(nctId),
      },
    },
    scenario_type: 'A_trial',
    title: { en: title.slice(0, 160) },
    summary_markdown: { en: summary },
    location_preference: sites.length ? { delivery_mode: 'hybrid_sites', preferred_sites: sites } : { delivery_mode: 'fully_remote_global' },
    min_provenance_tier: 'Tier2',
    eligibility: { stage1_cql_elm: elm, stage1_omics_probes: { logic_operator: 'AND', clauses: probes }, stage2_llm_criteria: criteria },
    requested_data_schema: { fhir_resource_types: ['Condition', 'Observation', 'Patient', 'MedicationStatement'], deidentification_preset: 'hipaa_safe_harbor', retention_days: 30 },
    value_proposition: {
      clinical_benefit_summary: `Trial opportunity: ${title.slice(0, 200)}`,
      economic_incentive: { enabled: false },
      return_of_results: { promised: false },
    },
    crypto: {
      recipient_hpke_x25519_pubkey: mirror.hpkePublicKey,
      dap_task_id: `trial_${nctId.toLowerCase()}`,
      dap_leader_url: mirror.dapLeaderUrl,
      dap_helper_url: mirror.dapHelperUrl,
      privacy_pass_issuer_key_id: mirror.privacyPassIssuerKeyId,
      platform_ed25519_signature: '',
    },
    transparency_proof: { log_id: '', leaf_index: 0, tree_size: 1, signed_tree_head: '', inclusion_audit_path: [] },
  };

  const stage1Empty = !analysed.conditions.length && !analysed.excludeConditions.length && !analysed.clauses.length && !analysed.labs.length && ageMin === undefined && ageMax === undefined && !sex;
  return {
    manifest,
    analysis: {
      conditions: analysed.conditions.length,
      excludedConditions: analysed.excludeConditions.length,
      probes: probes.length,
      labs: analysed.labs.length,
      unparsed: analysed.unparsed.length,
      criteria: criteria.length,
      ...(ageMin !== undefined || ageMax !== undefined ? { ageBand: [ageMin ?? 0, ageMax ?? 130] } : {}),
      ...(sex ? { sex } : {}),
      stage1Empty,
      warnings: analysed.warnings,
    },
  };
}

export interface TrialIssue {
  nctId: string;
  reason: string;
}

/** Everything that keeps a record from being mirrored at all (as opposed to being rejected by the relay's review). */
export function blockingIssues(study: CtGovStudy): TrialIssue[] {
  const issues: TrialIssue[] = [];
  const section = study.protocolSection;
  const nctId = section?.identificationModule?.nctId ?? '?';
  if (!section?.identificationModule?.nctId) return [{ nctId, reason: 'record has no NCT id' }];
  if (!isOpen(section.statusModule?.overallStatus)) issues.push({ nctId, reason: `status ${section.statusModule?.overallStatus ?? 'unknown'} is not open for recruitment` });
  try {
    const compiled = compileTrial(study, { orgId: 'did:key:z6Mkplaceholder', orgName: 'placeholder', kybTrustGrade: 'B', hpkePublicKey: 'A'.repeat(43), dapLeaderUrl: 'https://dap-leader.lifemesh.org', dapHelperUrl: 'https://dap-helper.lifemesh.org', privacyPassIssuerKeyId: 'issuer_2026' });
    for (const issue of validateManifestDraft(compiled.manifest)) issues.push({ nctId, reason: `compiled manifest fails the schema: ${issue.path} ${issue.message}` });
  } catch (error) {
    issues.push({ nctId, reason: `record cannot be compiled: ${error instanceof Error ? error.message : String(error)}` });
  }
  return issues;
}
