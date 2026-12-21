/**
 * Tool 7 — `health_check_ddi_and_pgx`: candidate drugs × current medication
 * × allergies × the user's own genotype. High-risk findings always carry the
 * mandated non-SaMD wording (docs/02 §2.1 rule 2).
 */
import type { IndexedVariantRecord, QuantitativeFeatureRecord } from '@lifemesh/dsh-health-core/contracts';
import { defineTool } from '@lifemesh/dsh-health-core/host';
import { allergyWarnings, interactionsBetween, normalizeDrug, type NormalisedDrug, type Severity } from '../clinical/ddi.ts';
import { callPhenotypes, guidanceFor, PGX_RSID_SET, warfarinDose, type GeneCall } from '../clinical/pgx.ts';
import { HIGH_RISK_NOTICE } from '../guard/nonsamd.ts';
import { auditTool, codeText, json, profileResources, render, resolveProfile, type CopilotServices, type JsonValue } from './context.ts';

const SEVERITY_ORDER: Severity[] = ['contraindicated', 'major', 'moderate', 'minor'];

export function safetyTool(services: CopilotServices) {
  return defineTool({
    name: 'health_check_ddi_and_pgx',
    description:
      'Check one or more candidate drugs (brand or generic, Chinese or English) against: (1) the user\u2019s current medications for drug–drug interactions with severity, (2) the user\u2019s pharmacogenomic star alleles (CYP2C19, CYP2D6, CYP2C9/VKORC1, DPYD, TPMT/NUDT15, SLCO1B1, HLA-B, G6PD…) with CPIC guidance, and (3) recorded allergies with cross-reactivity. Output is decision support for the prescriber, never a prescription decision.',
    parameters: {
      profile_id: { type: 'string', description: 'Profile id. Omit for the active profile.' },
      candidate_drugs: { type: 'array', items: { type: 'string' }, required: true, description: 'Drugs to check, e.g. ["克拉霉素","氯吡格雷"] or ["clarithromycin 500mg"].' },
      include_current_pairs: { type: 'boolean', description: 'Also check interactions among the current medications themselves (default false).' },
    },
    output: { schema: { type: 'json' }, render },
    async execute(args): Promise<JsonValue> {
      const profile = await resolveProfile(services, args.profile_id);
      const candidates: NormalisedDrug[] = (args.candidate_drugs as string[]).map((d) => normalizeDrug(d));
      const unrecognised = candidates.filter((c) => !c.ingredient).map((c) => c.input);
      const resources = await profileResources(services, profile.profileId, ['MedicationStatement', 'MedicationRequest', 'AllergyIntolerance']);
      const current = resources
        .filter((r) => r.resourceType !== 'AllergyIntolerance' && !['stopped', 'cancelled', 'completed', 'entered-in-error'].includes(String(r.fhirJson.status ?? '')))
        .map((r) => normalizeDrug(codeText(r.fhirJson)))
        .filter((c) => c.ingredient);
      const allergies = resources.filter((r) => r.resourceType === 'AllergyIntolerance').map((r) => ({ text: codeText(r.fhirJson), reaction: ((r.fhirJson.reaction as Array<{ manifestation?: Array<{ text?: string }> }> | undefined) ?? []).flatMap((x) => (x.manifestation ?? []).map((m) => m.text ?? '')).join('/') }));

      // Drug–drug interactions.
      const candidateKeys = new Set(candidates.flatMap((c) => c.components));
      const currentKeys = new Set(current.flatMap((c) => c.components));
      const pairs: Array<{ a: string; b: string; severity: Severity; effect: string; mechanism: string; management: string; source: string; involves: 'candidate-candidate' | 'candidate-current' | 'current-current' }> = [];
      const seenPairs = new Set<string>();
      const check = (a: string, b: string, involves: 'candidate-candidate' | 'candidate-current' | 'current-current') => {
        const key = [a, b].sort().join('|');
        if (a === b || seenPairs.has(key)) return;
        for (const rule of interactionsBetween(a, b)) {
          seenPairs.add(key);
          pairs.push({ a, b, severity: rule.severity, effect: rule.effect, mechanism: rule.mechanism, management: rule.management, source: rule.source, involves });
          break; // the most severe rule per pair
        }
      };
      const candidateList = [...candidateKeys];
      for (let i = 0; i < candidateList.length; i++) {
        for (let j = i + 1; j < candidateList.length; j++) check(candidateList[i]!, candidateList[j]!, 'candidate-candidate');
        for (const currentKey of currentKeys) check(candidateList[i]!, currentKey, 'candidate-current');
      }
      if (args.include_current_pairs) {
        const currentList = [...currentKeys];
        for (let i = 0; i < currentList.length; i++) for (let j = i + 1; j < currentList.length; j++) check(currentList[i]!, currentList[j]!, 'current-current');
      }
      pairs.sort((x, y) => SEVERITY_ORDER.indexOf(x.severity) - SEVERITY_ORDER.indexOf(y.severity));

      // Pharmacogenomics.
      const markers = await services.vault.queryVariantsIndex({ profileId: profile.profileId, rsids: [...PGX_RSID_SET], limit: 500 });
      const features: QuantitativeFeatureRecord[] = [...(await services.vault.queryQuantitativeFeatures(profile.profileId, 'hla_type')), ...(await services.vault.queryQuantitativeFeatures(profile.profileId, 'pgx_star_allele'))];
      const calls: GeneCall[] = callPhenotypes(markers as IndexedVariantRecord[], features);
      const datasets = (await services.vault.listOmicsDatasets(profile.profileId)).filter((d) => d.indexedStatus === 'ready');
      const hasGenotype = datasets.some((d) => ['wgs', 'wes', 'targeted_panel', 'dtc_genotyping_array'].includes(d.omicsModality)) || markers.length > 0 || features.length > 0;
      const pgxAlerts = candidateKeys.size && hasGenotype
        ? [...candidateKeys].flatMap((key) => guidanceFor(key, calls).map((g) => ({ drug: key, ...g })))
        : [];
      const warfarin = candidateKeys.has('warfarin') ? warfarinDose(calls.find((c) => c.gene === 'CYP2C9'), calls.find((c) => c.gene === 'VKORC1')) : undefined;
      const allergy = allergyWarnings(candidates.filter((c) => c.ingredient), allergies);

      const highestSeverity = pairs[0]?.severity;
      const highRisk = highestSeverity === 'contraindicated' || highestSeverity === 'major' || pgxAlerts.some((a) => a.highRisk) || allergy.some((a) => a.severity === 'high');
      const lines: string[] = [];
      if (pairs.length) {
        lines.push(`药物相互作用（${pairs.length} 项）：`);
        for (const p of pairs) lines.push(`- ${p.a} × ${p.b}［${p.severity}］${p.effect} 处理：${p.management}（${p.source}）`);
      } else lines.push('未发现已知的药物相互作用。');
      if (hasGenotype) {
        if (pgxAlerts.length) {
          lines.push('药物基因组提示：');
          for (const a of pgxAlerts) lines.push(`- ${a.drug}：${a.gene} ${a.phenotype} → ${a.recommendation}（CPIC ${a.classification}${a.fdaLabel ? '，FDA 说明书' : ''}）`);
        } else lines.push('已评估的基因型对候选药无 CPIC 用药提示。');
        if (warfarin) lines.push(`- 华法林：按 CYP2C9/VKORC1 基因型预期日剂量约 ${warfarin}（CPIC 2017，仍以 INR 为准）。`);
      } else lines.push('该档案尚无基因型数据，未做药物基因组评估。');
      if (allergy.length) {
        lines.push('过敏交叉提示：');
        for (const a of allergy) lines.push(`- ${a.candidate}：${a.note}`);
      }
      if (unrecognised.length) lines.push(`未能识别的药名：${unrecognised.join('、')}（请用通用名）`);
      await auditTool(services, 'health_check_ddi_and_pgx', args, profile.profileId, { candidates: candidateList.length, interactions: pairs.length, pgxAlerts: pgxAlerts.length, highRisk });
      return json({
        profileId: profile.profileId,
        candidates: candidates.map((c) => ({ input: c.input, ingredient: c.ingredient?.name ?? null, matchedAs: c.matchedAlias ?? null, classes: c.ingredient?.classes ?? [] })),
        unrecognised,
        currentMedicationsChecked: current.map((c) => c.ingredient?.name ?? c.input),
        interactions: pairs.map((p) => ({ drugs: [p.a, p.b], severity: p.severity, effect: p.effect, mechanism: p.mechanism, management: p.management, source: p.source, involvesCandidate: p.involves !== 'current-current' })),
        highestSeverity: highestSeverity ?? 'none',
        pgx: { hasGenotype, alerts: pgxAlerts, phenotypes: calls.filter((c) => c.complete && c.category !== 'normal').map((c) => ({ gene: c.gene, diplotype: c.diplotype, phenotype: c.phenotype, limitations: c.limitations })), warfarinExpectedDailyDose: warfarin, source: 'built-in CPIC/PharmCAT snapshot' },
        allergyWarnings: allergy,
        highRisk,
        ...(highRisk ? { mandatedNotice: HIGH_RISK_NOTICE.zh } : {}),
        summary: lines.join('\n'),
        disclaimer: '本插件为个人健康数据管理与循证信息工具，不构成临床诊断或处方决定。',
      });
    },
  });
}
