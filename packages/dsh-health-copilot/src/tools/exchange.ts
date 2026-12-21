/**
 * Tools 10–12 — SMART Health Link (scenario E, served by the privacy plugin),
 * medical evidence search with citation keys, and the emergency triage guard
 * (docs/02 §2).
 */
import { defineTool } from '@lifemesh/dsh-health-core/host';
import { searchEvidence, ALL_SOURCES, type EvidenceSource } from '../evidence/search.ts';
import { triage, renderActionCard } from '../guard/triage.ts';
import { auditTool, fail, json, render, resolveProfile, type CopilotServices, type JsonValue } from './context.ts';

export function careShlTool(services: CopilotServices) {
  return defineTool({
    name: 'health_create_care_shl',
    description:
      'Create a time-limited, encrypted SMART Health Link sharing selected records of a profile with a clinician (scenario E). Returns the SHL URL, the access passcode and a QR-code SVG. The link can be revoked any time.',
    parameters: {
      profile_id: { type: 'string', description: 'Profile id. Omit for the active profile.' },
      resource_uids: { type: 'array', items: { type: 'string' }, required: true, description: 'Resource uids to include (from health_profile_overview / health_semantic_search).' },
      expires_hours: { type: 'integer', description: 'Validity in hours (default 24, max 168).' },
      require_passcode: { type: 'boolean', description: 'Require the recipient to type a passcode (default true).' },
      label: { type: 'string', description: 'Recipient label shown in the audit log, e.g. "Dr. Li, cardiology".' },
    },
    output: { schema: { type: 'json' }, render },
    async execute(args): Promise<JsonValue> {
      const profile = await resolveProfile(services, args.profile_id);
      const privacy = services.privacy?.();
      if (!privacy) fail('The LifeMesh privacy exchange plugin is not loaded; enable dsh-health-privacy to create SMART Health Links.', 'privacy_plugin_missing');
      const receipt = await privacy.createCareShl({ profileId: profile.profileId, resourceUids: args.resource_uids, expiresHours: Math.min(Math.max(args.expires_hours ?? 24, 1), 168), requirePasscode: args.require_passcode !== false, ...(args.label ? { label: args.label } : {}) });
      await auditTool(services, 'health_create_care_shl', args, profile.profileId, { grantId: (receipt as unknown as Record<string, unknown>).grantId, resources: args.resource_uids.length });
      return json({ profileId: profile.profileId, receipt, reminder: '分享链接即授权对方在有效期内读取所选记录；可随时在"隐私授权"中撤回。' });
    },
  });
}

export function evidenceTool(services: CopilotServices) {
  return defineTool({
    name: 'health_search_medical_evidence',
    description:
      'Search PubMed, bioRxiv/medRxiv preprints, ClinicalTrials.gov, FDA drug labels and CPIC guidelines. Returns structured items with PMID / DOI / NCT id, year, journal and abstract. Cite every claim with the returned citation key such as [PMID:12345678]. Never put personal identifiers in the query.',
    parameters: {
      query: { type: 'string', required: true, description: 'Literature search string (no personal data). Use generic drug/disease terms.' },
      sources: { type: 'array', items: { type: 'string', enum: ALL_SOURCES }, description: `Sources to search (default all: ${ALL_SOURCES.join(', ')}).` },
      max_results: { type: 'integer', description: 'Maximum results per source (default 5, max 20).' },
    },
    output: { schema: { type: 'json' }, render },
    async execute(args): Promise<JsonValue> {
      const sessionId = 'evidence-search';
      // A query with identifiers is refused outright: placeholders would wreck the search.
      const screened = await services.firewall.redactText(sessionId, args.query);
      if (screened.entityCount > 0) {
        fail(`The search query contains personal identifiers (${screened.entityTypesDetected.join(', ')}). Remove them and search with generic medical terms only.`, 'pii_in_query');
      }
      services.firewall.purgeSessionMap(sessionId);
      const result = await searchEvidence({ query: args.query, sources: (args.sources as EvidenceSource[] | undefined)?.length ? (args.sources as EvidenceSource[]) : undefined, maxResults: Math.min(Math.max(args.max_results ?? 5, 1), 20), ...(services.fetchImpl ? { fetchImpl: services.fetchImpl } : {}), ...(services.evidenceEmail ? { email: services.evidenceEmail } : {}) });
      await auditTool(services, 'health_search_medical_evidence', args, undefined, { sources: (args.sources ?? ALL_SOURCES).length, results: result.items.length });
      return json({ query: result.query, count: result.items.length, items: result.items, errors: result.errors, instruction: 'Cite as [PMID:…], [DOI:…], [NCT:…], [FDA:…] or [CPIC:…] in the answer.' });
    },
  });
}

export function triageTool(services: CopilotServices) {
  return defineTool({
    name: 'health_emergency_triage_guard',
    description:
      'Local emergency triage of a symptom description (acute coronary syndrome, stroke FAST, severe dyspnoea, major bleeding, anaphylaxis, self-harm, loss of consciousness, overdose, obstetric emergency). When is_emergency is true, lead the reply with the emergency_action_card verbatim, tell the user to call 120 now, and do not ask follow-up questions first.',
    parameters: {
      symptom_text: { type: 'string', required: true, description: 'What the user reported, verbatim.' },
    },
    output: { schema: { type: 'json' }, render },
    async execute(args): Promise<JsonValue> {
      const result = triage(args.symptom_text);
      if (result.isEmergency) {
        await auditTool(services, 'health_emergency_triage_guard', args, undefined, { categories: result.redFlags.map((f) => f.category) });
        services.onAlert?.({ type: 'emergency', at: new Date().toISOString(), categories: result.redFlags.map((f) => f.category), card: renderActionCard(result.emergencyActionCard!) });
      }
      return json({ ...result, ...(result.emergencyActionCard ? { actionCardText: renderActionCard(result.emergencyActionCard) } : {}) });
    },
  });
}
