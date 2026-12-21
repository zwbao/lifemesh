/**
 * The research state machine with a scripted pipeline, a scripted sandbox and a
 * scripted model: phases, self-debug cap, ratchet decisions, budget and abort.
 */
import { mkdtemp, rm, stat } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { dataPaths } from '@lifemesh/dsh-health-core/host';
import { executeRun, newState } from './engine.ts';
import { ScriptSandbox } from './sandbox.ts';
import { buildFinding, writeInput, type Pipeline, type PipelineServices } from './pipelines/common.ts';
import type { Hypothesis, RunContext } from './types.ts';
import type { ResearchSpec } from './spec.ts';
import { parseResearchMd } from './spec.ts';

const SPEC = (maxIterations: number): ResearchSpec => {
  const parsed = parseResearchMd(`---\nrun_title: "engine test"\nprofile_id: "self"\npipeline_preset: "freeform_bioinformatics"\nbudget:\n  max_wall_minutes: 5\n  max_iterations: ${maxIterations}\n  max_llm_tokens: 50000\ndata_scope:\n  clinical_loinc: ["2085-9"]\n  analysis_prompt: "test"\nrigor_constraints:\n  min_sample_points_for_stats: 20\n  require_literature_grounding: true\n  enable_adversarial_critic: true\n---\n## 研究目标\n1. test`);
  if (!parsed.ok) throw new Error(parsed.errors.join('\n'));
  return parsed.spec;
};

// Unit double only. OS enforcement is exercised independently in sandbox.test.ts.
function fakeSandbox() {
  const seen: string[] = [];
  const sandbox = new ScriptSandbox();
  sandbox.run = async ({ script }) => {
    seen.push(script);
    const ok = !script.includes('# FAIL');
    return { ok, outputs: { value:42 }, audit:{ok:true, violations:[], imports:[]}, exitCode:ok ? 0 : 1, durationMs:1,
      stderr:'', stdout:'', timedOut:false, memoryExceeded:false, isolation:{ backend:'seatbelt', prefix:[], detail:'test' }, fileEnforcement:'partial' };
  };
  return { seen, sandbox };
}

function fakePipeline(only?: string): Pipeline {
  return {
    preset: 'freeform_bioinformatics',
    ground: async () => ({ ok: true, sampleSizes: { 'LOINC 2085-9': 40 }, notes: ['one note'] }),
    hypotheses: async () => (only ? [{ id: only, statement: 'needs a fix', kind: 'freeform' as const, priority: 50, selector: {}, origin: 'template' as const, status: 'pending' as const }] : [
      { id: 'h1', statement: 'good hypothesis', kind: 'freeform', priority: 60, selector: {}, origin: 'template', status: 'pending' },
      { id: 'h2', statement: 'needs a fix', kind: 'freeform', priority: 50, selector: {}, origin: 'template', status: 'pending' },
      { id: 'h3', statement: 'fabricates a number', kind: 'freeform', priority: 40, selector: {}, origin: 'template', status: 'pending' },
      { id: 'h4', statement: 'never reached', kind: 'freeform', priority: 10, selector: {}, origin: 'template', status: 'pending' },
    ]),
    prepare: async (_services: PipelineServices, _run: RunContext, h: Hypothesis, inputDir: string) => {
      await writeInput(inputDir, { question: h.statement });
      return { question: h.statement };
    },
    script: async (_services: PipelineServices, _run: RunContext, h: Hypothesis) => ({ script: `# ${h.id}${h.id.endsWith('h2') ? '\n# FAIL' : ''}\nprint('x')`, origin: h.id.endsWith('h2')?'model':'template' }),
    extract: async (services: PipelineServices, run: RunContext, h: Hypothesis, result, data, script) => {
      const found = await services.evidence!.search(`${h.id} evidence`);
      for (const item of found) run.evidenceKeys.set(item.key, item);
      const fabricated = h.id.endsWith('h3');
      return buildFinding(h, script, result, data, {
        title: `${h.id} finding`,
        summary: fabricated ? '数值为 99。' : '数值为 42。',
        numbers: [{ label: 'value', value: 42, path: 'value' }],
        evidenceLevel: { ocebmLevel: 5, nof1Confidence: 'Exploratory' },
        negative: false,
        citations: found.map((c) => ({ key: c.key, title: c.title, year: c.year })),
      });
    },
  };
}

describe('research loop with a scripted unit double', () => {
  let root: string;
  afterEach(async () => { if (root) await rm(root, { recursive: true, force: true }); });
  const evidence = { localOnly:true as const, search:async () => [{key:'[PMID:1]', title:'synthetic', source:'offline'}] };
  const services = { vault:{} as never, omics:{} as never, evidence };

  it('runs only fixed scripts, preserves budgets and gate decisions, and leaves no plaintext outputs', async () => {
    root = await mkdtemp(path.join(os.tmpdir(),'lm-engine-'));
    const { seen, sandbox } = fakeSandbox();
    const runDir = path.join(dataPaths(root).researchRuns,'run-1');
    let modelCalls = 0;
    const model = { complete:async () => { modelCalls++; return { text:'[]' }; } };
    const state = newState('run-1','p',SPEC(3));
    const phases: string[] = [];
    const result = await executeRun({services:{...services, model}, sandbox, runDir, onPhase: phase => { phases.push(phase); }},
      state,new AbortController().signal,[fakePipeline()]);
    expect(result.status).toBe('completed');
    expect(result.accepted.map(f => f.hypothesisId)).toEqual(['p1-h1']);
    expect(result.rejected.map(f => f.finding.hypothesisId)).toEqual(['p1-h3']);
    expect(result.rejected[0]?.gates.find(g => g.id === 'G1')?.passed).toBe(false);
    expect(result.reportMarkdown).not.toContain('数值为 99');
    expect(result.reportMarkdown).toContain('模型审稿未运行');
    expect(seen).toHaveLength(2);
    expect(seen.join(' ')).not.toContain('FAIL');
    expect(modelCalls).toBe(0);
    expect(state.llmTokens).toBe(0);
    expect(state.stopReason).toContain('达到最大迭代次数 3');
    expect(state.hypotheses.map(h => h.status)).toEqual(['accepted','pruned','rejected','pending']);
    expect(phases.slice(0,6)).toEqual(['data_grounding','ideate','sandbox_exec','stat_audit','lit_grounding','adversarial_critic']);
    expect(JSON.parse(result.notebook).cells.filter((c: { cell_type: string }) => c.cell_type === 'code')).toHaveLength(1);
    for (const file of ['iterations/1','iterations/2','iterations/3','report.md','log.json','notebook.ipynb'])
      await expect(stat(path.join(runDir,file))).rejects.toMatchObject({code:'ENOENT'});
  });

  it('refuses generated code and ungranted model and literature clients even with a positive budget', async () => {
    root = await mkdtemp(path.join(os.tmpdir(),'lm-engine-'));
    const { sandbox, seen } = fakeSandbox();
    const state = newState('r','p',SPEC(1));
    const pipeline = fakePipeline('h2');
    pipeline.script = async services => {
      expect(services.model).toBeUndefined();
      expect(services.evidence).toBeUndefined();
      expect(services.fetchImpl).toBeUndefined();
      return {origin:'model', script:'print(1)'};
    };
    let calls = 0;
    const clients = { model:{ complete:async () => { calls++; return {text:'ok'}; } },
      evidence:{ search:async () => { calls++; return []; } }, fetchImpl:async () => { calls++; throw new Error('no network'); } };
    const result = await executeRun({ services:{ ...services, ...clients }, sandbox,runDir:root },state,new AbortController().signal,[pipeline]);
    expect(result.status).toBe('failed');
    expect(result.accepted).toEqual([]);
    expect(calls).toBe(0);
    expect(seen).toEqual([]);
  });

  it('preserves aborts and refuses data or script failures without fabricating negative findings', async () => {
    root = await mkdtemp(path.join(os.tmpdir(),'lm-engine-'));
    for (const scenario of ['aborted','no_data','execution_failed']) {
      const { sandbox, seen } = fakeSandbox();
      const pipeline = fakePipeline('h1');
      const abort = new AbortController();
      if (scenario === 'aborted') abort.abort();
      if (scenario === 'no_data') pipeline.ground = async () => ({ok:false,sampleSizes:{},notes:['no usable observations']});
      pipeline.script = async () => ({origin:'template',script:'# FAIL'});
      const result = await executeRun({services,sandbox,runDir:root},newState('r','p',SPEC(1)),abort.signal,[pipeline]);
      expect(result.status).toBe(scenario === 'aborted' ? 'aborted' : 'failed');
      expect(result.accepted).toEqual([]);
      expect(seen).toHaveLength(scenario === 'execution_failed' ? 1 : 0);
    }
  });
});
