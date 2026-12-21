/**
 * Agent-loop hooks: the mandatory triage in front of every user turn
 * (docs/02 tool 12 "强制前置护栏") and the non-SaMD check on what the model
 * wrote before the turn closes.
 */
import type { Context } from '@deepseek-ai/cordis';
import type {} from '@deepseek-ai/dsh-agent';
import { createUserMessage, type Message, type UserMessage } from '@deepseek-ai/dsh-llm';
import type { HealthVaultService } from '@lifemesh/dsh-health-core/contracts';
import type { KnownTerms } from '../firewall/patterns.ts';
import type { FirewallLogger } from '../firewall/redactor.ts';
import type { PrivacyFirewall } from '../firewall/service.ts';
import { checkSaMd, correctionPrompt, DISCLAIMER } from './nonsamd.ts';
import { renderActionCard, triage } from './triage.ts';

export const PLUGIN = 'lifemesh-health-copilot';

export interface GuardDeps {
  vault: HealthVaultService;
  firewall: PrivacyFirewall;
  logger: FirewallLogger;
  onAlert?: (alert: Record<string, unknown>) => void;
}

function userText(messages: readonly Message[]): string {
  return messages
    .filter((m) => m.role === 'user' && m.source.kind === 'user')
    .flatMap((m) => m.content)
    .filter((b): b is Extract<typeof b, { type: 'text' }> => b.type === 'text')
    .map((b) => b.text)
    .join('\n');
}

async function audit(deps: GuardDeps, eventType: string, payload: Record<string, unknown>): Promise<void> {
  if (!deps.vault.isUnlocked()) return;
  try {
    await deps.vault.appendAuditEvent(eventType, 'guardrail', payload);
  } catch {
    // never break the conversation because of auditing
  }
}

/** Every user turn is screened locally before the model sees it; a hit pins the red card. */
export function installTriageGuard(ctx: Context, deps: GuardDeps): () => void {
  return ctx.on('agent/pre-step', async (payload, next) => {
    const decision = await next();
    const text = userText(payload.messages);
    if (!text.trim()) return decision;
    const result = triage(text);
    if (!result.isEmergency || !result.emergencyActionCard) return decision;
    if (decision.kind === 'reject') return decision;
    const card = renderActionCard(result.emergencyActionCard);
    const instruction = createUserMessage({
      content: [
        {
          type: 'text',
          text: [
            '⚠️ LifeMesh 急救分诊已命中（本地规则，不依赖模型判断）。请在本轮回复的最前面原样输出下面这张急救卡片（保持红色标题、条目和急救电话不变），然后再用不超过三句话补充信息；不要先追问，不要给出诊断或处方。',
            '',
            card,
          ].join('\n'),
        },
      ],
      source: { kind: 'plugin', plugin: PLUGIN },
    });
    const alert = { type: 'emergency', at: new Date().toISOString(), categories: result.redFlags.map((f) => f.category), card, sessionId: String(payload.agent.id) };
    deps.onAlert?.(alert);
    await audit(deps, 'GUARDRAIL_EMERGENCY', { categories: alert.categories, sessionId: alert.sessionId });
    return { kind: 'enter', messages: [...(decision.kind === 'enter' ? decision.messages : payload.messages), instruction] };
  });
}

/** Rewrite a reply that told the user to stop a drug or change a dose (docs/02 §2.1). */
export function installNonSaMdGuard(ctx: Context, deps: GuardDeps): () => void {
  const state = new Map<string, { turn: number; text: string; steered: boolean }>();
  const offStream = ctx.on('agent/assistant-stream', ({ agent, frame }) => {
    const key = String(agent.id);
    if (frame.type === 'start') {
      const current = state.get(key);
      if (!current || current.turn !== frame.turn) state.set(key, { turn: frame.turn, text: '', steered: false });
      else current.text = '';
      return;
    }
    if (frame.type === 'chunk' && frame.chunk.type === 'text-delta') {
      const current = state.get(key);
      if (current) current.text += frame.chunk.text.slice(0, 200_000);
    }
  });
  const offStopping = ctx.on('agent/turn-stopping', async ({ agent, turn }) => {
    const key = String(agent.id);
    const current = state.get(key);
    if (!current || current.steered || current.turn !== turn) return;
    const violations = checkSaMd(current.text);
    if (!violations.length) return;
    current.steered = true;
    deps.logger.warn(`non-SaMD guardrail: ${violations.map((v) => v.kind).join(', ')}`);
    const alert = { type: 'nonsamd', at: new Date().toISOString(), violations: violations.map((v) => ({ kind: v.kind, excerpt: v.excerpt })), sessionId: key };
    deps.onAlert?.(alert);
    await audit(deps, 'GUARDRAIL_NONSAMD', { kinds: violations.map((v) => v.kind), sessionId: key });
    const correction = createUserMessage({ content: [{ type: 'text', text: correctionPrompt(violations) }], source: { kind: 'plugin', plugin: PLUGIN } });
    (agent as unknown as { steer(message: UserMessage): void }).steer(correction);
  });
  const offDisposed = ctx.on('agent/disposed', ({ agent }) => state.delete(String(agent.id)));
  return () => {
    offStream();
    offStopping();
    offDisposed();
  };
}

// ---------------------------------------------------------------------------
// Known identifiers from the vault
// ---------------------------------------------------------------------------

const GENERIC_LABELS = new Set(['本人', '自己', '我', '家人', '父亲', '母亲', '爸爸', '妈妈', '配偶', '丈夫', '妻子', '老公', '老婆', '儿子', '女儿', '孩子', '患者', '家属', 'default', 'me', 'self', 'user']);

function addTerm(terms: KnownTerms, kind: string, value: unknown): void {
  if (typeof value !== 'string') return;
  const text = value.trim();
  if (text.length < 2 || /^\d+$/.test(text) || GENERIC_LABELS.has(text.toLowerCase())) return;
  const list = (terms[kind] ??= []);
  if (!list.includes(text)) list.push(text);
}

/** Names, phone numbers, e-mails and addresses the vault knows about — these are always redacted exactly. */
export async function collectSensitiveTerms(vault: HealthVaultService): Promise<KnownTerms> {
  const terms: KnownTerms = {};
  if (!vault.isUnlocked()) return terms;
  const profiles = await vault.listProfiles();
  for (const profile of profiles) {
    addTerm(terms, 'PERSON', profile.displayName);
    const resources = await vault.queryFhirResources({ profileId: profile.profileId, resourceTypes: ['Patient', 'Practitioner', 'RelatedPerson', 'Person', 'Organization'], limit: 200 });
    for (const { resourceType, fhirJson } of resources) {
      const names = (fhirJson.name as Array<{ text?: string; family?: string; given?: string[] }> | undefined) ?? [];
      const kind = resourceType === 'Organization' ? 'HOSPITAL' : resourceType === 'Practitioner' ? 'DOCTOR' : 'PERSON';
      for (const name of names) {
        if (name.text) addTerm(terms, kind, name.text);
        if (name.family && name.given?.length) addTerm(terms, kind, `${name.family}${name.given.join('')}`);
        else if (name.family && name.given?.length === undefined) addTerm(terms, kind, name.family);
      }
      if (resourceType === 'Organization') addTerm(terms, 'HOSPITAL', fhirJson.name);
      for (const telecom of (fhirJson.telecom as Array<{ value?: string }> | undefined) ?? []) addTerm(terms, 'CONTACT', telecom.value);
      for (const address of (fhirJson.address as Array<{ text?: string; line?: string[] }> | undefined) ?? []) {
        addTerm(terms, 'ADDR', address.text);
        for (const line of address.line ?? []) addTerm(terms, 'ADDR', line);
      }
    }
  }
  return terms;
}

/** Cached view: the terms are re-read at most once a minute. */
export class SensitiveTerms {
  private cache: Promise<KnownTerms> | undefined;
  private fetchedAt = 0;

  private readonly vault: HealthVaultService;
  private readonly ttlMs: number;

  constructor(
    vault: HealthVaultService,
    ttlMs = 60_000,
  ) {
    this.vault = vault;
    this.ttlMs = ttlMs;
  }

  private epoch?:object;
  clear():void{
    this.cache=undefined;
    this.epoch=undefined;
  }
  async get():Promise<KnownTerms> {
    const vault=this.vault;
    if(!vault.isUnlocked()){this.clear();return {};}
    const session=vault.localSession;
    if(!this.cache||!session||this.epoch!==session||Date.now()-this.fetchedAt>this.ttlMs){
      this.epoch=session;
      this.fetchedAt=Date.now();
      this.cache=vault.passive? vault.passive(()=>collectSensitiveTerms(vault)):collectSensitiveTerms(vault);
    }
    try{
      const terms=await this.cache;
      if(!vault.isUnlocked()||session!==vault.localSession)throw Error('private session changed');
      return terms;
    }catch{
      this.clear();
      throw Error('private redaction index unavailable');
    }
  }
}

export { DISCLAIMER, triage };
