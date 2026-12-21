import {localAdapters} from './local-regression.ts';
/**
 * The autoresearch plugin loaded the way the host loads it: `ctx.provide` the
 * vault + omics services, boot SystemPrompt and ToolRuntime, then
 * `ctx.plugin(autoresearch)`. The research tools are then driven through the
 * registered tool definitions — template → run → status → report — with the
 * real sandbox and vault behind them, and the locked-vault refusal is checked.
 */
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { Context } from '@deepseek-ai/cordis';
import SystemPrompt from '@deepseek-ai/dsh-system-prompt';
import ToolRuntime from '@deepseek-ai/dsh-tools';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { dataPaths, ensureDataDirs } from '@lifemesh/dsh-health-core/host';
import { SidecarManager } from '@lifemesh/dsh-health-core/sidecar';
import { memorySecretStore, VaultService } from '@lifemesh/dsh-health-vault';
import { OmicsService } from '@lifemesh/dsh-health-omics';
import autoresearchPlugin, { Config, type Config as AutoresearchConfig } from './index.ts';
import { PRESETS } from './spec.ts';

const PASS = 'correct-horse-battery-staple';
const quiet = { debug() {}, info() {}, warn() {}, error() {} };
const TOOL_NAMES = ['health_research_template', 'health_start_research_run', 'health_research_status', 'health_research_report', 'health_abort_research_run', 'health_create_nof1_experiment', 'health_evaluate_nof1_experiment', 'health_trigger_literature_radar'];

/** The research tools never touch the execution context beyond its signal. */
const exec = () => ({ signal: new AbortController().signal, deferContext() {}, concludeTurn() {} }) as never;

describe('the autoresearch plugin on a real host context', () => {
  let root: string;
  let vault: VaultService;
  let ctx: Context;
  const disposers: Array<() => Promise<void> | void> = [];
  let tools: ReturnType<typeof localAdapters>;
  let prompt: SystemPrompt;

  beforeAll(async () => {
    root = await mkdtemp(path.join(os.tmpdir(), 'lm-research-plugin-'));
    process.env.LIFEMESH_DATA_DIR = root;
    const paths = dataPaths(root);
    await ensureDataDirs(paths);
    vault = new VaultService({ paths, autoLockMinutes: 0, secretStore: memorySecretStore(), logger: quiet as never });
    const init = await vault.init(PASS);
    await vault.confirmMnemonicChallenge(init.challengePositions.map((pos) => init.mnemonic24Words.split(' ')[pos]!));
    const profileId = (await vault.createProfile({ displayName: '张三', relationship: 'self', biologicalSex: 'male', birthYear: 1980, defaultReferenceGenome: 'GRCh38', allowDemandMatching: true, allowAnonymousCount: true })).profileId;
    const patientId = String(vault.patientResource(profileId)?.id);
    const att = (await vault.createAttestation(profileId, { tier: 'Tier2', verificationMethod: 'original_scan_corroborated' })).attestationId;
    // 30 days of one lab series so the freeform pipeline has something to describe.
    for (let d = 0; d < 30; d++) {
      await vault.upsertFhirResource(profileId, { resourceType: 'Observation', id: `obs-${d}`, status: 'final', code: { coding: [{ system: 'http://loinc.org', code: '2085-9', display: 'HDL Cholesterol' }] }, subject: { reference: `Patient/${patientId}` }, effectiveDateTime: new Date(Date.parse('2026-02-01T07:00:00Z') + d * 86_400_000).toISOString(), valueQuantity: { value: Number((1.2 + d * 0.004).toFixed(3)), unit: 'mmol/L', system: 'http://unitsofmeasure.org', code: 'mmol/L' } }, att, 'Tier2');
    }
    const omics = new OmicsService(vault, { call: async () => { throw new Error('sidecar offline'); } } as never, paths);
    ctx = new Context();
    disposers.push(ctx.provide('healthVault', vault), ctx.provide('healthOmics', omics));
    if (process.env.LIFEMESH_SIDECAR_PYTHON) {
      const manager = new SidecarManager({paths, python:process.env.LIFEMESH_SIDECAR_PYTHON, idleShutdownMs:0, logger:quiet as never});
      disposers.push(() => manager.shutdown(), ctx.provide('healthSidecar', manager));
    }
    const promptFiber = ctx.plugin(SystemPrompt);
    await promptFiber;
    const toolsFiber = ctx.plugin(ToolRuntime); // the registry only loads once systemPrompt exists
    await toolsFiber;
    disposers.push(() => toolsFiber.dispose(), () => promptFiber.dispose());
    const fiber = ctx.plugin(autoresearchPlugin, Config({ useHostModel: false, scriptTimeoutSeconds: 120 } as AutoresearchConfig));
    await fiber;
    disposers.push(() => fiber.dispose());
    prompt = ctx.systemPrompt;
    tools = localAdapters(ctx);
  }, 60_000);

  afterAll(async () => {
    for (const disposer of disposers.reverse()) await disposer();
    await vault?.lock();
    if (root) await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    delete process.env.LIFEMESH_DATA_DIR;
  });

  it('registers only local services and routes, never the retired model tools or prompt', async () => {
    for(const name of TOOL_NAMES){
      expect(ctx.tools.get(name),name).toBeUndefined();
      expect(tools.get(name)?.name).toBe(name);
    }
    const assembly = await prompt.assemble();
    expect(assembly.sections.some((section) => section.name === 'lifemesh-health-autoresearch')).toBe(false);
    expect(assembly.tools.filter(tool=>tool.name.startsWith('health_'))).toEqual([]);
    // Without a model selection the service must fall back to its deterministic templates.
    expect(typeof ctx.get('healthResearch')?.startResearchRun).toBe('function');
    const template = (await tools.get('health_research_template')!.execute({ pipeline_preset: 'n_of_1_experiment' }, exec())) as { researchMd: string; note: string };
    expect(template.researchMd).toContain('pipeline_preset: "n_of_1_experiment"');
    for (const preset of PRESETS) expect((await tools.get('health_research_template')!.execute({ pipeline_preset: preset }, exec())) as { researchMd: string }).toMatchObject({ researchMd: expect.stringContaining(`pipeline_preset: "${preset}"`) });
  });

  it('runs a research through the tools — template → start → status → report — and refuses an invalid spec verbatim', async () => {
    const researchMd = `---
run_title: "host plugin run"
profile_id: "self"
pipeline_preset: "freeform_bioinformatics"
budget: {max_wall_minutes: 5, max_iterations: 1, max_llm_tokens: 0}
data_scope: {clinical_loinc: ["2085-9"], wearable_metrics: [], omics_datasets: [], target_genes: [], analysis_prompt: "Describe the series"}
rigor_constraints:
  min_sample_points_for_stats: 20
  require_literature_grounding: false
---
## 研究目标
1. 描述这条序列。
`;
    const started = (await tools.get('health_start_research_run')!.execute({ research_md: researchMd }, exec())) as { runId: string; warnings?: string[] };
    expect(started.runId).toMatch(/^run_/);
    const outcome = await ctx.get('healthResearch')!.wait(started.runId);
    if (!process.env.LIFEMESH_SIDECAR_PYTHON) { expect(outcome.status).toBe('failed'); return; }
    expect(outcome.status).toBe('completed');
    const status = (await tools.get('health_research_status')!.execute({ run_id: started.runId }, exec())) as { status: string; iterationsCompleted: number; phase: string };
    expect(status).toMatchObject({ status: 'completed', iterationsCompleted: 1 });
    const report = (await tools.get('health_research_report')!.execute({ run_id: started.runId }, exec())) as { report: string; accepted: number };
    expect(report.report.startsWith('# host plugin run')).toBe(true);
    expect(report.report).toContain('## 4. 通过门禁的发现');
    expect(report.accepted).toBe(outcome.accepted.length);
    // Validation problems come back as data, not as a thrown tool error, so the model can fix the file.
    const bad = (await tools.get('health_start_research_run')!.execute({ research_md: 'no front matter here' }, exec())) as { ok: false; errors: string[]; template: string };
    expect(bad.ok).toBe(false);
    expect(bad.errors.length).toBeGreaterThan(0);
    expect(bad.template).toContain('pipeline_preset:');
    const runs = (await ctx.get('healthResearch')!.listRuns(vault.getActiveProfileId())) as Array<{ runId: string; status: string }>;
    expect(runs.map((r) => r.runId)).toEqual([started.runId]);
  }, 180_000);

  it('refuses every research tool while the vault is locked', async () => {
    await vault.lock();
    for (const [name, args] of [['health_research_status', { run_id: 'run_x' }], ['health_start_research_run', { research_md: 'x' }], ['health_trigger_literature_radar', {}]] as const) {
      await expect(tools.get(name)!.execute(args, exec())).rejects.toThrow(/vault is locked/);
    }
    // The template tool is pure and stays available.
    expect((await tools.get('health_research_template')!.execute({ pipeline_preset: 'genomic_pgx_prs' }, exec())) as { researchMd: string }).toMatchObject({ researchMd: expect.stringContaining('target_genes') });
  });
});
