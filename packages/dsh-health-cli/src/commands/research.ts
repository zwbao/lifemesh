/**
 * Auto-Research commands (docs/02 §3, docs/PRD-Master §4.2): `research run|status|abort|list|report|log`,
 * the literature radar, the research.md templates and N-of-1 experiments.
 *
 * A run executes inside the command's own process, so `run` stays in the foreground until the research
 * question is answered or the budget is spent; the other sub-commands read what finished runs archived.
 */
import { readFile, writeFile } from 'node:fs/promises';
import { PRESETS, renderResearchMdTemplate } from '@lifemesh/dsh-health-autoresearch/spec';
import type { Nof1DesignType, ResearchPipelinePreset, ResearchRunStatus } from '@lifemesh/dsh-health-core/contracts';
import { flag } from '../args.ts';
import type { Parsed } from '../args.ts';
import { CliError, UsageError } from '../io.ts';
import { EXIT_FAILURE, EXIT_NOTHING, EXIT_OK, ensureUnlocked, kv, note, oneOf, resolveProfile, result, say, table, when } from './context.ts';
import { PASSPHRASE_FLAGS, type CommandSpec } from './spec.ts';

const DESIGNS: readonly Nof1DesignType[] = ['AB', 'ABA', 'ABAB', 'crossover', 'stepped_wedge'];

const positional = (args: Parsed, index: number, what: string): string => {
  const value = args.positionals[index];
  if (!value) throw new UsageError(`${what} is required`);
  return value;
};

const noExtras = (args: Parsed, allowed: number, usage: string): void => {
  if (args.positionals.length > allowed) throw new UsageError(`unexpected argument "${args.positionals[allowed]}" — usage: ${usage}`);
};

const flagsOf = (args: Parsed): Record<string, unknown> => args.flags;

const STATUS_EXIT: Record<ResearchRunStatus['status'], number> = { completed: EXIT_OK, running: EXIT_OK, aborted: EXIT_FAILURE, failed: EXIT_FAILURE };

/**
 * Apply `--budget-mins` / `--max-iters` / `--max-tokens` to a research.md: the front-matter `budget` block is
 * rewritten in place, and a document without front matter gets the default header.
 */
export function withBudget(markdown: string, overrides: { budgetMinutes?: number; maxIterations?: number; maxTokens?: number }): string {
  const hasAny = overrides.budgetMinutes !== undefined || overrides.maxIterations !== undefined || overrides.maxTokens !== undefined;
  const block = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/.exec(markdown);
  if (!block) {
    const header = ['---', 'run_title: "LifeMesh research run"', 'profile_id: "self"', 'pipeline_preset: "custom_research_md"', 'budget:', `  max_wall_minutes: ${overrides.budgetMinutes ?? 30}`, `  max_iterations: ${overrides.maxIterations ?? 15}`, `  max_llm_tokens: ${overrides.maxTokens ?? 250_000}`, '---', ''];
    return `${header.join('\n')}${markdown}`;
  }
  let front = block[1]!;
  const set = (key: string, value: number | undefined, fallback: number): void => {
    const line = new RegExp(`^(\\s*)${key}:.*$`, 'm');
    const replacement = `$1${key}: ${value ?? fallback}`;
    if (line.test(front)) front = front.replace(line, replacement);
    else if (/^budget:\s*$/m.test(front)) front = front.replace(/^budget:\s*$/m, `budget:\n  ${key}: ${value ?? fallback}`);
    else front += `\nbudget:\n  ${key}: ${value ?? fallback}`;
  };
  if (!hasAny) return markdown;
  // Only the keys that were overridden change; the others keep whatever the document says.
  const current = (key: string): number | undefined => {
    const hit = new RegExp(`^\\s*${key}:\\s*([0-9_.]+)\\s*$`, 'm').exec(front);
    return hit ? Number(hit[1]!.replace(/_/g, '')) : undefined;
  };
  for (const [key, value, fallback] of [
    ['max_wall_minutes', overrides.budgetMinutes, 30],
    ['max_iterations', overrides.maxIterations, 15],
    ['max_llm_tokens', overrides.maxTokens, 250_000],
  ] as const) {
    if (value !== undefined) set(key, value, current(key) ?? fallback);
  }
  return markdown.replace(block[0], `---\n${front}\n---\n`);
}

// ---- run ---------------------------------------------------------------------------------------------------------

const researchRun: CommandSpec = {
  path: ['research', 'run'],
  summary: 'Run a closed-loop research study from a research.md (stays in the foreground)',
  usage: 'dsh health research run <research.md> [--budget-mins 30] [--max-iters 20] [--max-tokens 250000] [--quiet]\n       dsh health research run --preset genomic_pgx_prs [--budget-mins 30]',
  flags: {
    ...PASSPHRASE_FLAGS,
    preset: flag('string', 'run a shipped template instead of a file', { value: `<${PRESETS.join('|')}>` }),
    'budget-mins': flag('number', 'wall-clock budget, overriding the front matter', { value: '<minutes>' }),
    'max-iters': flag('number', 'plan→code→critic iterations, overriding the front matter', { value: '<n>' }),
    'max-tokens': flag('number', 'model-token budget, overriding the front matter', { value: '<n>' }),
    quiet: flag('boolean', 'do not stream the run log to stderr'),
  },
  notes: ['The study runs inside this process: Ctrl-C aborts it and the run is archived as aborted. Without the dsh host model (the standalone binary) the planner, coder and critic use their deterministic templates; inside dsh they use the selected model behind the privacy firewall.'],
  run: async (ctx, args) => {
    if (args.positionals.length > 1) throw new UsageError(`unexpected argument "${args.positionals[1]}" — usage: ${researchRun.usage}`);
    const preset = typeof args.flags.preset === 'string' ? oneOf(args.flags.preset, PRESETS, 'preset') : undefined;
    if (!preset && !args.positionals[0]) throw new UsageError('research run needs a research.md file or --preset');
    await ensureUnlocked(ctx, 'research', flagsOf(args));
    const profile = await resolveProfile(ctx, args.flags.profile);
    const markdown = preset ? renderResearchMdTemplate(preset,'preset') : await readFile(positional(args, 0, 'a research.md file'), 'utf8').catch((error: unknown) => {
      throw new UsageError(`cannot read ${args.positionals[0]}: ${error instanceof Error ? error.message : String(error)}`);
    });
    const content = withBudget(markdown, { budgetMinutes: typeof args.flags.budgetMins === 'number' ? args.flags.budgetMins : undefined, maxIterations: typeof args.flags.maxIters === 'number' ? args.flags.maxIters : undefined, maxTokens: typeof args.flags.maxTokens === 'number' ? args.flags.maxTokens : undefined });
    const { research } = ctx.services;
    const off = research.onLog((event) => {
      if (ctx.json || args.flags.quiet === true) return;
      note(ctx, `[${event.at.slice(11, 19)}] ${event.phase}${event.iteration !== undefined ? ` #${event.iteration}` : ''}  ${event.message}`);
    });
    let started: string | undefined;
    ctx.interrupt(() => {
      if (started) void research.abortResearchRun(started).catch(() => undefined);
    });
    try {
      const { runId, warnings } = await research.startResearchRun(profile.profileId, content);
      started = runId;
      for (const warning of warnings ?? []) note(ctx, `warning: ${warning}`);
      if (!ctx.json) note(ctx, `research run ${runId} started (${preset ?? args.positionals[0]}). Ctrl-C aborts.`);
      const outcome = await research.wait(runId);
      const record = await research.getRun(runId);
      result(ctx, { runId, profileId: profile.profileId, status: outcome.status, iterations: outcome.iterations, accepted: outcome.accepted, rejected: outcome.rejected, reportMarkdown: outcome.reportMarkdown, record });
      if (outcome.reportMarkdown) say(ctx, outcome.reportMarkdown);
      else if (!ctx.json) note(ctx, `run ${runId} ended ${outcome.status} without a report.`);
      return STATUS_EXIT[outcome.status];
    } finally {
      off();
    }
  },
};

const researchStatus: CommandSpec = {
  path: ['research', 'status'],
  summary: 'State of one run (finished runs are read back from the vault)',
  usage: 'dsh health research status <run>',
  run: async (ctx, args) => {
    noExtras(args, 1, researchStatus.usage);
    await ensureUnlocked(ctx, 'reading a run', flagsOf(args));
    const status = await ctx.services.research.getResearchRunStatus(positional(args, 0, 'a run id')).catch((error: unknown) => {
      throw new CliError(error instanceof Error ? error.message : String(error), EXIT_FAILURE);
    });
    result(ctx, status);
    kv(ctx, [
      ['run', status.runId],
      ['profile', status.profileId],
      ['status', status.status],
      ['phase', status.currentPhase],
      ['iterations', String(status.iterationsCompleted)],
      ['findings', `${status.acceptedFindings} accepted, ${status.rejectedFindings} rejected`],
    ]);
    if (status.reportMarkdown && !ctx.json) {
      say(ctx, '');
      say(ctx, status.reportMarkdown);
    }
    return STATUS_EXIT[status.status];
  },
};

const researchAbort: CommandSpec = {
  path: ['research', 'abort'],
  summary: 'Abort a run (only meaningful for a run in this process; Ctrl-C does the same)',
  usage: 'dsh health research abort <run>',
  run: async (ctx, args) => {
    noExtras(args, 1, researchAbort.usage);
    await ensureUnlocked(ctx, 'aborting a run', flagsOf(args));
    const runId = positional(args, 0, 'a run id');
    const record = await ctx.services.research.getRun(runId);
    if (!record) throw new CliError(`no research run ${runId}`, EXIT_FAILURE);
    if (record.status !== 'running') throw new CliError(`run ${runId} is already ${record.status}`, EXIT_FAILURE);
    // A `running` record with no live state belongs to a process that went away: close it honestly.
    await ctx.services.vault.updateResearchRun(runId, { status: 'aborted', completedAt: new Date().toISOString() });
    result(ctx, { runId, status: 'aborted' });
    say(ctx, `Run ${runId} marked aborted (its process is gone).`);
  },
};

const researchList: CommandSpec = {
  path: ['research', 'list'],
  summary: 'Archived research runs of a profile',
  usage: 'dsh health research list',
  run: async (ctx, args) => {
    noExtras(args, 0, researchList.usage);
    await ensureUnlocked(ctx, 'listing runs', flagsOf(args));
    const profile = await resolveProfile(ctx, args.flags.profile);
    const runs = await ctx.services.research.listRuns(profile.profileId);
    result(ctx, { runs });
    if (!runs.length) {
      say(ctx, 'No research runs yet. Start one with: dsh health research run --preset genomic_pgx_prs');
      return EXIT_NOTHING;
    }
    table(ctx, ['run', 'title', 'preset', 'status', 'iters', 'accepted', 'created'], runs.map((run) => [run.runId, run.title, run.pipelinePreset, run.status, String(run.iterationsCompleted), String(run.acceptedFindingsCount), when(run.createdAt)]));
  },
};

const researchReport: CommandSpec = {
  path: ['research', 'report'],
  summary: 'Print the markdown report of a finished run',
  usage: 'dsh health research report <run>',
  run: async (ctx, args) => {
    noExtras(args, 1, researchReport.usage);
    await ensureUnlocked(ctx, 'reading a report', flagsOf(args));
    const record = await ctx.services.research.getRun(positional(args, 0, 'a run id'));
    if (!record) throw new CliError(`no research run ${args.positionals[0]}`, EXIT_FAILURE);
    result(ctx, record);
    if (!record.reportMarkdown) {
      say(ctx, `Run ${record.runId} is ${record.status} and has no report yet.`);
      return EXIT_NOTHING;
    }
    say(ctx, record.reportMarkdown);
  },
};

const researchLog: CommandSpec = {
  path: ['research', 'log'],
  summary: 'The structured log of a run (phases, iterations, critic decisions)',
  usage: 'dsh health research log <run>',
  run: async (ctx, args) => {
    noExtras(args, 1, researchLog.usage);
    await ensureUnlocked(ctx, 'reading a run log', flagsOf(args));
    const runId = positional(args, 0, 'a run id');
    const record = await ctx.services.research.getRun(runId);
    if (!record) throw new CliError(`no research run ${runId}`, EXIT_FAILURE);
    // The in-memory log exists only while the process that started the run is alive; what persists is the
    // notebook the run archived.
    const notebook = await ctx.services.research.getNotebook(runId).catch(() => undefined);
    result(ctx, { runId, status: record.status, notebook });
    kv(ctx, [
      ['run', runId],
      ['status', record.status],
      ['iterations', String(record.iterationsCompleted)],
    ]);
    if (notebook) {
      say(ctx, '');
      say(ctx, 'Notebook (JSON):');
      say(ctx, notebook);
    } else say(ctx, 'The step-by-step log streamed to stderr while the run was live; the notebook above is what was archived.');
  },
};

const researchRadar: CommandSpec = {
  path: ['research', 'radar'],
  summary: 'Sweep ClinVar, PubMed, ClinicalTrials.gov, CPIC and bioRxiv for changes on your watch list',
  usage: 'dsh health research radar sync',
  run: async (ctx, args) => {
    noExtras(args, 1, researchRadar.usage);
    if (args.positionals[0] !== 'sync') throw new UsageError(`unknown radar sub-command "${args.positionals[0]}" — usage: ${researchRadar.usage}`);
    await ensureUnlocked(ctx, 'the literature radar', flagsOf(args));
    const profile = await resolveProfile(ctx, args.flags.profile);
    const sweep = await ctx.services.research.triggerLiteratureRadarSweep(profile.profileId);
    const subs = await ctx.services.vault.listRadarSubscriptions(profile.profileId);
    result(ctx, { ...sweep, subscriptions: subs });
    kv(ctx, [
      ['watching', String(subs.length)],
      ['new alerts', String(sweep.alertsGenerated)],
    ]);
    if (subs.length) table(ctx, ['subscription', 'type', 'key', 'checked', 'unread'], subs.map((sub) => [sub.subId, sub.watchType, sub.watchKey, sub.lastCheckedAt ? when(sub.lastCheckedAt) : 'never', String(sub.unreadAlertsCount)]));
  },
};

const researchTemplate: CommandSpec = {
  path: ['research', 'template'],
  summary: 'Print a research.md skeleton to edit (or write it with --out)',
  usage: `dsh health research template [preset] [--out <file.md>]   presets: ${PRESETS.join(', ')}`,
  flags: { out: flag('string', 'write the template to this file instead of stdout', { value: '<file.md>' }) },
  run: async (ctx, args) => {
    noExtras(args, 1, researchTemplate.usage);
    const preset = args.positionals[0] ? (oneOf(args.positionals[0], PRESETS, 'preset') as ResearchPipelinePreset) : 'custom_research_md';
    const template = renderResearchMdTemplate(preset);
    if (typeof args.flags.out === 'string') {
      await writeFile(args.flags.out, template);
      result(ctx, { preset, file: args.flags.out });
      say(ctx, `Wrote ${args.flags.out}. Run it with: dsh health research run ${args.flags.out}`);
      return;
    }
    ctx.io.out(template);
  },
};

// ---- N-of-1 ------------------------------------------------------------------------------------------------------

const nof1Create: CommandSpec = {
  path: ['research', 'nof1', 'create'],
  summary: 'Design a single-subject (N-of-1) experiment over your own longitudinal data',
  usage: 'dsh health research nof1 create --title "Evening magnesium" --design ABAB --intervention \'{…}\' --endpoint loinc=2085-7 [--endpoint metric=hrv_rmssd] --mcid 3',
  flags: { title: flag('string', 'experiment title', { value: '<text>' }), design: flag('string', 'single-case design', { value: `<${DESIGNS.join('|')}>`, default: 'AB' }), intervention: flag('string', 'the intervention as JSON, e.g. \'{"name":"evening magnesium 300 mg"}\'', { value: '<json>' }), endpoint: flag('repeat', 'a primary endpoint: loinc=<code> or metric=<wearable metric>', { value: '<loinc=…|metric=…>' }), mcid: flag('number', 'minimal clinically important difference in the endpoint\'s unit', { value: '<n>' }) },
  run: async (ctx, args) => {
    noExtras(args, 0, nof1Create.usage);
    await ensureUnlocked(ctx, 'designing an experiment', flagsOf(args));
    const profile = await resolveProfile(ctx, args.flags.profile);
    const endpoints = (args.flags.endpoint as string[]).map((raw) => {
      const [kind, value] = raw.split('=');
      if (!value || (kind !== 'loinc' && kind !== 'metric')) throw new UsageError(`--endpoint must be loinc=<code> or metric=<metric> (got "${raw}")`);
      return kind === 'loinc' ? { loinc: value.trim() } : { metric: value.trim() };
    });
    let intervention: Record<string, unknown> = {};
    if (typeof args.flags.intervention === 'string') {
      try {
        intervention = JSON.parse(args.flags.intervention) as Record<string, unknown>;
      } catch (error) {
        throw new UsageError(`--intervention must be JSON: ${error instanceof Error ? error.message : String(error)}`);
      }
    }
    if (typeof args.flags.title === 'string') intervention = { ...intervention, name: args.flags.title };
    const created = await ctx.services.research.createNof1Experiment(profile.profileId, {
      ...(typeof args.flags.title === 'string' ? { title: args.flags.title } : {}),
      designType: oneOf(String(args.flags.design), DESIGNS, 'design'),
      intervention,
      primaryEndpoints: endpoints,
      ...(typeof args.flags.mcid === 'number' ? { mcid: args.flags.mcid } : {}),
    });
    const record = await ctx.services.research.getExperiment(created.experimentId);
    result(ctx, { ...created, experiment: record });
    kv(ctx, [
      ['experiment', created.experimentId],
      ['title', String(args.flags.title ?? '')],
      ['design', String(args.flags.design)],
      ['power', created.power ? JSON.stringify(created.power) : 'not estimated yet'],
    ].filter(([, value]) => value));
    say(ctx, 'Collect data across the phases, then evaluate: dsh health research nof1 evaluate ' + created.experimentId);
  },
};

const nof1Evaluate: CommandSpec = {
  path: ['research', 'nof1', 'evaluate'],
  summary: 'Bayesian analysis of an experiment (needs the Python sidecar)',
  usage: 'dsh health research nof1 evaluate <experiment>',
  run: async (ctx, args) => {
    noExtras(args, 1, nof1Evaluate.usage);
    await ensureUnlocked(ctx, 'evaluating an experiment', flagsOf(args));
    const experimentId = positional(args, 0, 'an experiment id');
    const summary = await ctx.services.research.evaluateNof1Experiment(experimentId);
    result(ctx, { experimentId, summary });
    say(ctx, JSON.stringify(summary, null, 2));
  },
};

const nof1List: CommandSpec = {
  path: ['research', 'nof1', 'list'],
  summary: 'The profile\'s experiments',
  usage: 'dsh health research nof1 list',
  run: async (ctx, args) => {
    noExtras(args, 0, nof1List.usage);
    await ensureUnlocked(ctx, 'listing experiments', flagsOf(args));
    const profile = await resolveProfile(ctx, args.flags.profile);
    const experiments = await ctx.services.research.listExperimentRecords(profile.profileId);
    result(ctx, { experiments });
    if (!experiments.length) {
      say(ctx, 'No experiments yet.');
      return EXIT_NOTHING;
    }
    table(ctx, ['experiment', 'title', 'design', 'status', 'started'], experiments.map((experiment) => [experiment.experimentId, experiment.title, experiment.designType, experiment.status, experiment.startedAt ? when(experiment.startedAt) : '—']));
  },
};


export const RESEARCH_COMMANDS: readonly CommandSpec[] = [researchRun, researchStatus, researchAbort, researchList, researchReport, researchLog, researchRadar, researchTemplate, nof1Create, nof1Evaluate, nof1List];
