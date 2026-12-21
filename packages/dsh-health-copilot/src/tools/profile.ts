/**
 * Tool 1 — `health_profile_overview`: the zero-hallucination baseline every
 * clinical answer starts from (docs/02 §2).
 */
import { defineTool } from '@lifemesh/dsh-health-core/host';
import { auditTool, codeText, json, profileResources, referenceDisplay, render, resolveProfile, type CopilotServices, type JsonValue } from './context.ts';

export const DISCLAIMER_ZH = '本插件为个人健康数据管理与循证信息工具，不构成临床诊断或处方决定。';

export function profileOverviewTool(services: CopilotServices) {
  return defineTool({
    name: 'health_profile_overview',
    description:
      'Baseline facts about one LifeMesh health profile: demographics, active chronic conditions, current medications, allergies, provenance tiers and which omics data types exist. Contains individual details. Only for explicit clinical record questions. Never use for personal changes, history, coverage, discovery or summaries. Those use health_explore_history.',
    parameters: {
      profile_id: { type: 'string', description: 'Profile id (prf_…). Omit to use the active profile.' },
      include_recent_abnormal_labs: { type: 'boolean', description: 'Also list the most recent out-of-range lab results (default true).' },
    },
    output: { schema: { type: 'json' }, render },
    async execute(args): Promise<JsonValue> {
      const profile = await resolveProfile(services, args.profile_id);
      const resources = await profileResources(services, profile.profileId);
      const byType = (type: string) => resources.filter((r) => r.resourceType === type);
      const patient = services.vault.patientResource(profile.profileId);
      const birthYear = String(patient?.birthDate ?? '').slice(0, 4) || (profile.birthYear ? String(profile.birthYear) : '');
      const age = birthYear ? new Date().getFullYear() - Number(birthYear) : undefined;

      const conditions = byType('Condition')
        .filter((r) => ((r.fhirJson.clinicalStatus as Record<string, unknown> | undefined)?.coding as Array<{ code?: string }> | undefined)?.some((c) => ['active', 'recurrence', 'relapse'].includes(c.code ?? '')) ?? true)
        .map((r) => ({ name: codeText(r.fhirJson), onset: displayOnset(r.fhirJson), severity: (r.fhirJson.severity as { text?: string; coding?: Array<{ display?: string }> } | undefined)?.text ?? (r.fhirJson.severity as { coding?: Array<{ display?: string }> } | undefined)?.coding?.[0]?.display, provenanceTier: r.provenanceTier, resourceUid: r.resourceUid }));
      const medications = [...byType('MedicationStatement'), ...byType('MedicationRequest')]
        .filter((r) => !['stopped', 'cancelled', 'completed', 'entered-in-error'].includes(String(r.fhirJson.status ?? '')))
        .map((r) => ({ name: codeText(r.fhirJson), status: String(r.fhirJson.status ?? ''), dosage: ((r.fhirJson.dosage as Array<{ text?: string }> | undefined)?.[0]?.text) ?? ((r.fhirJson.dispenseRequest as { dosageInstruction?: Array<{ text?: string }> } | undefined)?.dosageInstruction?.[0]?.text), reason: referenceDisplay(r.fhirJson, 'reasonReference') || referenceDisplay(r.fhirJson, 'reasonCode'), provenanceTier: r.provenanceTier, resourceUid: r.resourceUid }));
      const allergies = byType('AllergyIntolerance').map((r) => ({ allergen: codeText(r.fhirJson), category: (r.fhirJson.category as string[] | undefined) ?? [], reaction: ((r.fhirJson.reaction as Array<{ manifestation?: Array<{ text?: string; coding?: Array<{ display?: string }> }>; severity?: string }> | undefined) ?? []).map((x) => `${(x.manifestation ?? []).map((m) => m.text ?? m.coding?.[0]?.display ?? '').filter(Boolean).join('/')}${x.severity ? ` (${x.severity})` : ''}`).filter(Boolean), provenanceTier: r.provenanceTier }));
      const datasets = await services.vault.listOmicsDatasets(profile.profileId);
      const tierCounts = { Tier1: 0, Tier2: 0, Tier3: 0 };
      for (const r of resources) tierCounts[r.provenanceTier] += 1;
      const counts = Object.fromEntries(['Condition', 'Observation', 'MedicationStatement', 'MedicationRequest', 'AllergyIntolerance', 'Immunization', 'Procedure', 'Encounter', 'DiagnosticReport', 'DocumentReference'].map((t) => [t, byType(t).length]));
      const recentAbnormal = args.include_recent_abnormal_labs === false ? [] : byType('Observation')
        .filter((r) => ((r.fhirJson.interpretation as Array<{ coding?: Array<{ code?: string }> }> | undefined) ?? [])[0]?.coding?.[0]?.code && !['N', ''].includes(String((r.fhirJson.interpretation as Array<{ coding?: Array<{ code?: string }> }> | undefined)?.[0]?.coding?.[0]?.code)))
        .sort((a, b) => (b.effectiveDate ?? '').localeCompare(a.effectiveDate ?? ''))
        .slice(0, 10)
        .map((r) => ({ analyte: codeText(r.fhirJson), value: (r.fhirJson.valueQuantity as { value?: number; unit?: string } | undefined)?.value ?? (r.fhirJson.valueString as string | undefined), unit: (r.fhirJson.valueQuantity as { unit?: string } | undefined)?.unit, flag: (r.fhirJson.interpretation as Array<{ coding?: Array<{ code?: string }> }> | undefined)?.[0]?.coding?.[0]?.code, date: r.effectiveDate?.slice(0, 10), provenanceTier: r.provenanceTier }));
      await auditTool(services, 'health_profile_overview', args, profile.profileId);
      return json({
        profile: { profileId: profile.profileId, displayName: profile.displayName, relationship: profile.relationship, biologicalSex: profile.biologicalSex, birthYear: birthYear || undefined, ...(age !== undefined ? { age } : {}), ...(profile.ancestrySelfReport ? { ancestrySelfReported: profile.ancestrySelfReport } : {}), defaultReferenceGenome: profile.defaultReferenceGenome },
        recordCounts: counts,
        provenance: { byTier: tierCounts, highest: (await services.vault.highestProvenanceTier(profile.profileId)) ?? null },
        activeConditions: conditions,
        currentMedications: medications,
        allergies,
        omics: datasets.map((d) => ({ datasetId: d.datasetId, modality: d.omicsModality, sampleType: d.sampleType, referenceGenome: d.referenceGenome, meanCoverageX: d.meanCoverageX, indexedStatus: d.indexedStatus, provenanceTier: d.provenanceTier, platform: d.sequencingPlatform })),
        recentAbnormalLabs: recentAbnormal,
        disclaimer: DISCLAIMER_ZH,
      });
    },
  });
}

function displayOnset(resource: Record<string, unknown>): string | undefined {
  for (const key of ['onsetDateTime', 'recordedDate', 'abatementDateTime']) {
    if (typeof resource[key] === 'string') return (resource[key] as string).slice(0, 10);
  }
  return undefined;
}
