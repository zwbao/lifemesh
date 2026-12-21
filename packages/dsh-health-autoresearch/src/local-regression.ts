/** Frozen local regression adapter. Never imported or registered by a plugin. */
import type {Context} from '@deepseek-ai/cordis';
import type {HealthVaultService,ScenarioType} from '@lifemesh/dsh-health-core/contracts';
import {defineTool,renderJson,requireUnlocked,HttpError} from '@lifemesh/dsh-health-core/host';
import { json } from '@lifemesh/dsh-health-copilot/tools/context';
import { DISCLAIMER } from '@lifemesh/dsh-health-copilot/guard/nonsamd';
import { AutoResearchService, ResearchSpecError } from './service.ts';
import { renderResearchMdTemplate, PRESETS } from './spec.ts';

export function localAdapters(ctx:Context){
  const vault=ctx.get('healthVault') as HealthVaultService;
  const service=ctx.get('healthResearch') as AutoResearchService;
  // The seven research tools, registered through dsh's own tool DSL.
  const profileArg: { type: 'string'; description: string } = { type: 'string', description: 'Profile id; defaults to the active profile.' };
  const runArg: { type: 'string'; required: true; description: string } = { type: 'string', required: true, description: 'Research run id.' };
  const str = (value: unknown): string => String(value ?? '');
  const locked = (what: string): void => requireUnlocked(!vault.isUnlocked(), what);
  const tools = [
    defineTool({
      name: 'health_research_template',
      description: `Return a ready-to-edit research.md template for a pipeline preset (${PRESETS.join(', ')}). Give it to the user before starting a run.`,
      parameters: { pipeline_preset: { type: 'string', enum: [...PRESETS], required: true, description: 'Pipeline preset.' } },
      output: { schema: { type: 'json' }, render: renderJson },
      async execute(args) {
        const preset=str(args.pipeline_preset);
        return { researchMd: renderResearchMdTemplate(preset as never,preset==='multiomics_cross_modal'?'draft':'template'),
          note: 'Template only. Do not infer available data from examples. Use health_explore_history for a specific daily pairing. For an explicit run, confirm actual fields, goals, network access and budget first.' };
      },
    }),
    defineTool({
      name: 'health_start_research_run',
      description: 'Validate a research.md and start the autonomous research loop in the local sandbox. Returns the run id and any spec warnings. Validation errors come back verbatim so the user can fix the file.',
      parameters: { research_md: { type: 'string', required: true, description: 'Full research.md content (front matter + goals).' }, profile_id: profileArg },
      output: { schema: { type: 'json' }, render: renderJson },
      async execute(args) {
        locked('research runs');
        try {
          return json(await service.startResearchRun(args.profile_id ? String(args.profile_id) : vault.getActiveProfileId(), str(args.research_md)));
        } catch (error) {
          if (error instanceof ResearchSpecError) return { ok: false, errors: error.errors, template: renderResearchMdTemplate('multiomics_cross_modal') };
          throw error;
        }
      },
    }),
    defineTool({
      name: 'health_research_status',
      description: 'Phase, iteration count and finding counts of a research run; includes the report when finished.',
      parameters: { run_id: runArg },
      output: { schema: { type: 'json' }, render: renderJson },
      async execute(args) {
        locked('research runs');
        return json(await service.getResearchRunStatus(str(args.run_id)));
      },
    }),
    defineTool({
      name: 'health_research_report',
      description: 'The finished report of a research run (Markdown): accepted findings with evidence levels, rejected candidates with gate reasons, reproducibility appendix and negative results.',
      parameters: { run_id: runArg },
      output: { schema: { type: 'json' }, render: renderJson },
      async execute(args) {
        locked('research runs');
        const run = await service.getRun(str(args.run_id));
        if (!run) throw new Error(`research run ${args.run_id} not found`);
        return { status: run.status, iterations: run.iterationsCompleted, accepted: run.acceptedFindingsCount, rejected: run.rejectedFindingsCount, report: run.reportMarkdown ?? '(not finished yet)' };
      },
    }),
    defineTool({
      name: 'health_abort_research_run',
      description: 'Abort a running research run; the partial report is still archived.',
      parameters: { run_id: runArg },
      output: { schema: { type: 'json' }, render: renderJson },
      async execute(args) {
        locked('research runs');
        await service.abortResearchRun(str(args.run_id));
        return { aborted: str(args.run_id) };
      },
    }),
    defineTool({
      name: 'health_create_nof1_experiment',
      description: 'Design an N-of-1 self-experiment: choose the primary endpoint (one LOINC code or wearable metric), the design (AB / ABA / ABAB / crossover) and the MCID; returns the power plan (days per phase, washout).',
      parameters: {
        title: { type: 'string', description: 'Experiment title.' },
        design: { type: 'string', enum: ['AB', 'ABA', 'ABAB', 'crossover'], description: 'Design; default ABAB.' },
        intervention: { type: 'object', additionalProperties: true, description: 'What is tested: {name, windows: [{start, end}], mcid?}.' },
        primary_endpoints: { type: 'array', items: { type: 'object', additionalProperties: true }, required: true, description: '[{loinc: "2085-9"}] or [{metric: "hrv_rmssd"}]' },
        mcid: { type: 'number', description: 'Minimum clinically important difference in endpoint units.' },
        profile_id: profileArg,
      },
      output: { schema: { type: 'json' }, render: renderJson },
      async execute(args) {
        locked('N-of-1 experiments');
        return json(await service.createNof1Experiment(args.profile_id ? String(args.profile_id) : vault.getActiveProfileId(), { ...(typeof args.title === 'string' ? { title: args.title } : {}), ...(typeof args.design === 'string' ? { designType: args.design } : {}), ...(args.intervention && typeof args.intervention === 'object' ? { intervention: args.intervention } : {}), primaryEndpoints: Array.isArray(args.primary_endpoints) ? args.primary_endpoints : [], ...(typeof args.mcid === 'number' ? { mcid: args.mcid } : {}) }));
      },
    }),
    defineTool({
      name: 'health_evaluate_nof1_experiment',
      description: 'Fit the Bayesian interrupted time-series model (AR(1) errors) for an experiment and return the posterior of the intervention effect: mean, 95% HDI, P(δ>0), P(δ>MCID), convergence diagnostics.',
      parameters: { experiment_id: { type: 'string', required: true, description: 'Experiment id.' } },
      output: { schema: { type: 'json' }, render: renderJson },
      async execute(args) {
        locked('N-of-1 experiments');
        return json(await service.evaluateNof1Experiment(str(args.experiment_id)));
      },
    }),
    defineTool({
      name: 'health_trigger_literature_radar',
      description: 'Sweep public ClinVar / CPIC / PubMed (gene names only) for reclassifications affecting the vault; returns how many alert cards were generated.',
      parameters: { profile_id: profileArg },
      output: { schema: { type: 'json' }, render: renderJson },
      async execute(args) {
        locked('the literature radar');
        return json(await service.triggerLiteratureRadarSweep(args.profile_id ? String(args.profile_id) : vault.getActiveProfileId()));
      },
    }),
  ];
  return new Map(tools.map(tool=>[String(tool.name),tool]));
}
