/**
 * Tool 9 — `health_generate_ips_summary`: the HL7 IPS "one-pager" as
 * structured FHIR + Markdown + a printable PDF in the review directory
 * (docs/02 §2).
 */
import type { IndexedVariantRecord, QuantitativeFeatureRecord } from '@lifemesh/dsh-health-core/contracts';
import { defineTool } from '@lifemesh/dsh-health-core/host';
import { buildIps, type FocusSpecialty, type IpsLanguage } from '../clinical/ips.ts';
import { callPhenotypes, PGX_RSID_SET } from '../clinical/pgx.ts';
import { auditTool, json, render, resolveProfile, type CopilotServices, type JsonValue } from './context.ts';

export function ipsSummaryTool(services: CopilotServices) {
  return defineTool({
    name: 'health_generate_ips_summary',
    description:
      'Generate the International Patient Summary for a clinic visit: chief complaint, active diagnoses, medication, allergies, key lab results and positive PGx findings, in Chinese, English or both, optionally focused on a specialty. Returns the IPS FHIR Bundle, Markdown and (when the sidecar is running) a PDF path for printing.',
    parameters: {
      profile_id: { type: 'string', description: 'Profile id. Omit for the active profile.' },
      language: { type: 'string', enum: ['zh', 'en', 'bilingual'], description: 'Output language (default zh).' },
      focus_specialty: { type: 'string', description: 'Specialty to emphasise: cardiology, endocrinology, nephrology, hepatology, oncology, neurology, psychiatry, respiratory, rheumatology, obstetrics, pediatrics, surgery, ophthalmology, dermatology.' },
      lookback_months: { type: 'integer', description: 'Only include results/history from the last N months (default 24; active diagnoses and medication are always kept).' },
      chief_complaint: { type: 'string', description: 'The reason for this visit, in the patient\u2019s words.' },
      passcode: { type: 'string', description: 'Optional passphrase; the PDF is then AES-256 encrypted.' },
      include_pdf: { type: 'boolean', description: 'Render the PDF (default true).' },
    },
    output: { schema: { type: 'json' }, render },
    async execute(args): Promise<JsonValue> {
      const profile = await resolveProfile(services, args.profile_id);
      const resources = await services.vault.queryFhirResources({ profileId: profile.profileId, limit: 5000 });
      const markers = await services.vault.queryVariantsIndex({ profileId: profile.profileId, rsids: [...PGX_RSID_SET], limit: 500 });
      const features: QuantitativeFeatureRecord[] = [...(await services.vault.queryQuantitativeFeatures(profile.profileId, 'hla_type')), ...(await services.vault.queryQuantitativeFeatures(profile.profileId, 'pgx_star_allele'))];
      const calls = callPhenotypes(markers as IndexedVariantRecord[], features);
      const geneticFindings = calls
        .filter((c) => c.complete && c.category !== 'unknown' && !['NM', 'normal', 'EM'].includes(c.category))
        .map((c) => ({ gene: c.gene, diplotype: c.diplotype, phenotype: c.phenotype, note: c.limitations.join('；') || undefined }));
      const ips = buildIps(profile, services.vault.patientResource(profile.profileId), resources, {
        language: (args.language ?? 'zh') as IpsLanguage,
        focusSpecialty: (args.focus_specialty ?? 'general') as FocusSpecialty,
        lookbackMonths: args.lookback_months ?? 24,
        ...(args.chief_complaint ? { chiefComplaint: args.chief_complaint } : {}),
        geneticFindings,
        highestProvenanceTier: (await services.vault.highestProvenanceTier(profile.profileId)) ?? undefined,
        ...(services.now ? { now: services.now() } : {}),
      });
      let pdf: Record<string, unknown> | undefined;
      let pdfError: string | undefined;
      if (args.include_pdf !== false) {
        if (!services.sidecar) pdfError = 'sidecar not configured';
        else {
          try {
            const rendered = await services.sidecar.call('documents.render_markdown_pdf', {
              markdown: ips.markdown,
              review_dir: services.reviewDir,
              filename: `ips-${profile.profileId}-${new Date().toISOString().slice(0, 10)}.pdf`,
              title: `IPS — ${profile.displayName}`,
              ...(args.passcode ? { passphrase: args.passcode } : {}),
            }, { timeoutMs: 60_000 });
            pdf = { path: rendered.path, pages: rendered.pages, bytes: rendered.bytes, sha256: rendered.sha256, encrypted: rendered.encrypted };
          } catch (error) {
            pdfError = error instanceof Error ? error.message : String(error);
          }
        }
      }
      await auditTool(services, 'health_generate_ips_summary', args, profile.profileId, { sections: ips.counts, pdf: !!pdf, encrypted: !!args.passcode });
      return json({
        profileId: profile.profileId,
        title: String(ips.composition.title),
        bundle: ips.bundle,
        markdown: ips.markdown,
        counts: ips.counts,
        geneticFindings,
        ...(pdf ? { pdf } : {}),
        ...(pdfError && args.include_pdf !== false ? { pdfError } : {}),
        note: 'The PDF is a plaintext export kept in the LifeMesh review folder; share it deliberately.',
      });
    },
  });
}
