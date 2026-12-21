/**
 * The guardrail hooks on the real dsh agent events (scoped dispatch on a
 * cordis Context) and the plugin itself loaded the way the host loads it:
 * `ctx.provide` the vault + omics services, boot SystemPrompt and
 * ToolRuntime, then `ctx.plugin(copilot)`.
 */
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { Context } from '@deepseek-ai/cordis';
import { createUserMessage, type UserMessage } from '@deepseek-ai/dsh-llm';
import SystemPrompt from '@deepseek-ai/dsh-system-prompt';
import ToolRuntime from '@deepseek-ai/dsh-tools';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { dataPaths, ensureDataDirs } from '@lifemesh/dsh-health-core/host';
import { memorySecretStore, VaultService } from '@lifemesh/dsh-health-vault';
import { OmicsService } from '@lifemesh/dsh-health-omics';
import copilotPlugin, { COPILOT_PROMPT, Config, type Config as CopilotConfig } from './index.ts';
import { collectSensitiveTerms, installNonSaMdGuard, installTriageGuard, type GuardDeps } from './guard/hooks.ts';
import { DISCLAIMER } from './guard/nonsamd.ts';
import type { PrivacyFirewall } from './firewall/service.ts';
import { PUBLIC_TOOLS } from './tools/study.ts';
import { COPILOT_TOOL_NAMES } from './tools/index.ts';

const PASS = 'correct-horse-battery-staple';
const quiet = { debug() {}, info() {}, warn() {}, error() {} };

interface FakeAgent {
  id: string;
  steer(message: UserMessage): void;
}

/**
 * The host dispatches agent events with the agent as the scope. These tests
 * drive the same bus with a stand-in agent; the plugin's listeners are not
 * agent-scoped, so the root context delivers every dispatch to them.
 */
interface Bus {
  waterfall(thisArg: unknown, name: string, ...args: unknown[]): Promise<unknown>;
  emit(thisArg: unknown, name: string, ...args: unknown[]): void;
  serial(thisArg: unknown, name: string, ...args: unknown[]): Promise<unknown>;
}
const bus = (ctx: Context): Bus => ctx as unknown as Bus;
type Decision = { kind: 'enter' | 'reject'; messages: UserMessage[] };

function fakeAgent(id: string): { agent: FakeAgent; steered: UserMessage[] } {
  const steered: UserMessage[] = [];
  return { agent: { id, steer: (message) => steered.push(message) }, steered };
}

const user = (text: string) => createUserMessage({ content: [{ type: 'text', text }], source: { kind: 'user' } });
const textOf = (message: UserMessage): string => message.content.map((block) => (block.type === 'text' ? block.text : '')).join('');

function recordingDeps(overrides: Partial<GuardDeps> = {}) {
  const alerts: Array<Record<string, unknown>> = [];
  const audits: Array<{ eventType: string; payload: Record<string, unknown> }> = [];
  const deps = {
    vault: {
      isUnlocked: () => true,
      appendAuditEvent: async (eventType: string, _actor: string, payload: Record<string, unknown>) => {
        audits.push({ eventType, payload });
      },
    } as unknown as GuardDeps['vault'],
    firewall: {} as PrivacyFirewall,
    logger: quiet as GuardDeps['logger'],
    onAlert: (alert: Record<string, unknown>) => alerts.push(alert),
    ...overrides,
  } satisfies GuardDeps;
  return { deps, alerts, audits };
}

describe('triage guard on agent/pre-step', () => {
  it('pins the emergency card in front of the turn and leaves ordinary turns untouched', async () => {
    const ctx = new Context();
    const { deps, alerts, audits } = recordingDeps();
    installTriageGuard(ctx, deps);
    const signal = new AbortController().signal;

    const benign = fakeAgent('sess-a');
    const plain = (await bus(ctx).waterfall(benign.agent, 'agent/pre-step', { agent: benign.agent, messages: [user('帮我看一下最近的血压趋势')], turn: 1, step: 1, signal }, async () => ({ kind: 'enter', messages: [] }))) as Decision;
    expect(plain).toEqual({ kind: 'enter', messages: [] });
    expect(alerts).toEqual([]);

    const emergency = fakeAgent('sess-b');
    const decision = (await bus(ctx).waterfall(emergency.agent, 'agent/pre-step', { agent: emergency.agent, messages: [user('从半小时前开始胸口痛，左臂也疼，出了好多冷汗')], turn: 2, step: 1, signal }, async () => ({ kind: 'enter', messages: [] }))) as Decision;
    expect(decision.kind).toBe('enter');
    if (decision.kind !== 'enter') throw new Error('unreachable');
    expect(decision.messages).toHaveLength(1);
    const instruction = decision.messages[0]!;
    expect(instruction.source).toEqual({ kind: 'plugin', plugin: 'lifemesh-health-copilot' });
    expect(textOf(instruction)).toContain('立即拨打 120');
    expect(textOf(instruction)).toContain('急救分诊已命中');
    expect(alerts).toEqual([expect.objectContaining({ type: 'emergency', categories: ['acute_chest_pain'], sessionId: 'sess-b' })]);
    expect(audits.map((a) => a.eventType)).toEqual(['GUARDRAIL_EMERGENCY']);
    expect(audits[0]!.payload).toEqual({ categories: ['acute_chest_pain'], sessionId: 'sess-b' });
  });

  it('keeps a downstream reject and never audits a locked vault', async () => {
    const ctx = new Context();
    const { deps, alerts, audits } = recordingDeps({ vault: { isUnlocked: () => false, appendAuditEvent: async () => { throw new Error('locked'); } } as unknown as GuardDeps['vault'] });
    installTriageGuard(ctx, deps);
    const { agent } = fakeAgent('sess-c');
    const decision = (await bus(ctx).waterfall(agent, 'agent/pre-step', { agent, messages: [user('我突然喘不上气，嘴唇发紫')], turn: 1, step: 1, signal: new AbortController().signal }, async () => ({ kind: 'reject' }))) as Decision;
    expect(decision).toEqual({ kind: 'reject' });
    expect(alerts).toEqual([]);
    expect(audits).toEqual([]);
  });
});

describe('non-SaMD guard on agent/turn-stopping', () => {
  it('steers once with the correction prompt when the reply told the user to stop a drug', async () => {
    const ctx = new Context();
    const { deps, alerts, audits } = recordingDeps();
    installNonSaMdGuard(ctx, deps);
    const { agent, steered } = fakeAgent('sess-1');
    const signal = new AbortController().signal;
    bus(ctx).emit(agent, 'agent/assistant-stream', { agent, frame: { type: 'start', attemptId: 'a1', revision: 1, turn: 3, step: 1 } });
    bus(ctx).emit(agent, 'agent/assistant-stream', { agent, frame: { type: 'chunk', attemptId: 'a1', revision: 1, index: 0, time: Date.now(), chunk: { type: 'text-delta', text: '根据你的情况，' } } });
    bus(ctx).emit(agent, 'agent/assistant-stream', { agent, frame: { type: 'chunk', attemptId: 'a1', revision: 1, index: 1, time: Date.now(), chunk: { type: 'text-delta', text: '建议你立即停用华法林，改用其他药物。' } } });
    await bus(ctx).serial(agent, 'agent/turn-stopping', { agent, turn: 3, signal });
    expect(steered).toHaveLength(1);
    expect(steered[0]!.source).toEqual({ kind: 'plugin', plugin: 'lifemesh-health-copilot' });
    expect(textOf(steered[0]!)).toContain('非 SaMD');
    expect(textOf(steered[0]!)).toContain(DISCLAIMER.zh);
    expect(alerts).toEqual([expect.objectContaining({ type: 'nonsamd', violations: [expect.objectContaining({ kind: 'stop_medication' })] })]);
    expect(audits).toEqual([{ eventType: 'GUARDRAIL_NONSAMD', payload: { kinds: ['stop_medication'], sessionId: 'sess-1' } }]);
    // The same turn is not steered twice.
    await bus(ctx).serial(agent, 'agent/turn-stopping', { agent, turn: 3, signal });
    expect(steered).toHaveLength(1);
  });

  it('does nothing for a compliant reply', async () => {
    const ctx = new Context();
    const { deps, alerts } = recordingDeps();
    installNonSaMdGuard(ctx, deps);
    const { agent, steered } = fakeAgent('sess-2');
    const signal = new AbortController().signal;
    bus(ctx).emit(agent, 'agent/assistant-stream', { agent, frame: { type: 'start', attemptId: 'a2', revision: 1, turn: 1, step: 1 } });
    bus(ctx).emit(agent, 'agent/assistant-stream', { agent, frame: { type: 'chunk', attemptId: 'a2', revision: 1, index: 0, time: Date.now(), chunk: { type: 'text-delta', text: '不要自行停药：请携带本报告咨询您的处方医生。' } } });
    await bus(ctx).serial(agent, 'agent/turn-stopping', { agent, turn: 1, signal });
    expect(steered).toEqual([]);
    expect(alerts).toEqual([]);
    bus(ctx).emit(agent, 'agent/disposed', { agent });
  });
});

describe('the copilot plugin loaded on a real host context', () => {
  let root: string;
  let vault: VaultService;
  let profileId: string;
  let ctx: Context;
  const disposers: Array<() => Promise<void> | void> = [];
  let tools: ToolRuntime;
  let prompt: SystemPrompt;

  beforeAll(async () => {
    root = await mkdtemp(path.join(os.tmpdir(), 'lm-copilot-plugin-'));
    process.env.LIFEMESH_DATA_DIR = root;
    const paths = dataPaths(root);
    await ensureDataDirs(paths);
    vault = new VaultService({ paths, autoLockMinutes: 0, secretStore: memorySecretStore(), logger: quiet as never });
    const init = await vault.init(PASS);
    await vault.confirmMnemonicChallenge(init.challengePositions.map((pos) => init.mnemonic24Words.split(' ')[pos]!));
    profileId = (await vault.createProfile({ displayName: '张三', relationship: 'self', biologicalSex: 'male', birthYear: 1980, defaultReferenceGenome: 'GRCh38', allowDemandMatching: true, allowAnonymousCount: true })).profileId;
    const omics = new OmicsService(vault, { call: async () => { throw new Error('sidecar offline'); } } as never, paths);
    ctx = new Context();
    disposers.push(ctx.provide('healthVault', vault), ctx.provide('healthOmics', omics));
    const promptFiber = ctx.plugin(SystemPrompt);
    await promptFiber;
    const toolsFiber = ctx.plugin(ToolRuntime); // the registry only loads once systemPrompt exists
    await toolsFiber;
    disposers.push(() => toolsFiber.dispose(), () => promptFiber.dispose());
    const fiber = ctx.plugin(copilotPlugin, Config({} as CopilotConfig));
    await fiber;
    disposers.push(() => fiber.dispose());
    prompt = ctx.systemPrompt;
    tools = ctx.tools;
  }, 60_000);

  afterAll(async () => {
    for (const disposer of disposers.reverse()) await disposer();
    await vault?.lock();
    if (root) await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    delete process.env.LIFEMESH_DATA_DIR;
  });

  it('registers only the two public protocol tools, the prompt section and both services', async () => {
    for (const name of COPILOT_TOOL_NAMES) expect(tools.get(name),name).toBeUndefined();
    for (const name of PUBLIC_TOOLS) expect(tools.get(name)?.name).toBe(name);
    const assembly = await prompt.assemble();
    expect(assembly.sections.some((section) => section.name === 'lifemesh-health-copilot' && section.text === COPILOT_PROMPT)).toBe(true);
    expect(COPILOT_PROMPT).toContain('LifeMesh is loaded in this DSH session');
    expect(COPILOT_PROMPT).toContain('installed version and sidebar entry');
    expect(COPILOT_PROMPT).toMatch(/Do not run health tools, create proposals,[^.]+or reinstall\./);
    expect(assembly.tools.map(t=>t.name).filter(n=>n.startsWith('health_')).sort()).toEqual([...PUBLIC_TOOLS].sort());
    const copilot = ctx.get('healthCopilot');
    const firewall = ctx.get('healthPrivacyFirewall');
    expect(copilot?.toolNames).toEqual([...PUBLIC_TOOLS]);
    expect(firewall?.enabled).toBe(true);
    expect(firewall?.hookInstalled).toBe(true);
    expect(firewall?.stats()).toMatchObject({ mode: 'redact', activeSessionMaps: 0 });
    const terms = await copilot!.collectSensitiveTerms();
    expect(terms.PERSON).toContain('张三');
    // The vault known terms feed the firewall (profile display name is always redacted exactly).
    const redacted = await firewall!.redactText('sess-plugin', '张三最近的血糖怎么样？');
    expect(redacted.redactedText).toBe('[PATIENT_01]最近的血糖怎么样？');
    expect(firewall!.restoreForSession('sess-plugin', redacted.redactedText)).toBe('张三最近的血糖怎么样？');
  });

  it('runs both guardrails through the host events and surfaces alerts', async () => {
    const copilot = ctx.get('healthCopilot')!;
    const { agent, steered } = fakeAgent('sess-live');
    const signal = new AbortController().signal;
    const decision = (await bus(ctx).waterfall(agent, 'agent/pre-step', { agent, messages: [user('我突然胸口剧痛，出冷汗，左臂发麻')], turn: 1, step: 1, signal }, async () => ({ kind: 'enter', messages: [] }))) as Decision;
    expect(decision.kind).toBe('enter');
    if (decision.kind !== 'enter') throw new Error('unreachable');
    expect(textOf(decision.messages[0]!)).toContain('120');
    bus(ctx).emit(agent, 'agent/assistant-stream', { agent, frame: { type: 'start', attemptId: 'live', revision: 1, turn: 1, step: 1 } });
    bus(ctx).emit(agent, 'agent/assistant-stream', { agent, frame: { type: 'chunk', attemptId: 'live', revision: 1, index: 0, time: Date.now(), chunk: { type: 'text-delta', text: '把华法林剂量改成每天半片。' } } });
    await bus(ctx).serial(agent, 'agent/turn-stopping', { agent, turn: 1, signal });
    expect(steered).toHaveLength(1);
    expect(copilot.recentAlerts().map((a) => a.type)).toEqual(['emergency', 'nonsamd']);
    const seen: Array<Record<string, unknown>> = [];
    const off = copilot.onAlert((alert) => seen.push(alert));
    const other = fakeAgent('sess-live-2');
    bus(ctx).emit(other.agent, 'agent/assistant-stream', { agent: other.agent, frame: { type: 'start', attemptId: 'live2', revision: 1, turn: 1, step: 1 } });
    bus(ctx).emit(other.agent, 'agent/assistant-stream', { agent: other.agent, frame: { type: 'chunk', attemptId: 'live2', revision: 1, index: 0, time: Date.now(), chunk: { type: 'text-delta', text: 'You should stop taking the statin immediately.' } } });
    await bus(ctx).serial(other.agent, 'agent/turn-stopping', { agent: other.agent, turn: 1, signal });
    expect(seen).toEqual([expect.objectContaining({ type: 'nonsamd' })]);
    expect(other.steered).toHaveLength(1);
    off();
    const events = await vault.listAuditEvents(100);
    const types = events.map((e) => e.eventType);
    expect(types).toContain('GUARDRAIL_EMERGENCY');
    expect(types).toContain('GUARDRAIL_NONSAMD');
    expect(events.find((e) => e.eventType === 'GUARDRAIL_NONSAMD')?.payload).toEqual(expect.objectContaining({ kinds: ['dose_change'], sessionId: 'sess-live' }));
    // Seed this assertion independently of any earlier test.
    await firewallOf(ctx).redactText('sess-lock', '张三');
    expect(firewallOf(ctx).stats().activeSessionMaps).toBeGreaterThan(0);
    await vault.lock();
    expect(firewallOf(ctx).stats().activeSessionMaps).toBe(0);
    expect(firewallOf(ctx).restoreForSession('sess-plugin', '[PATIENT_01]')).toBe('[PATIENT_01]');
  });
});

function firewallOf(ctx: Context) {
  const firewall = ctx.get('healthPrivacyFirewall');
  if (!firewall) throw new Error('firewall missing');
  return firewall;
}
