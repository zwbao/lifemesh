/**
 * Model access through the dsh host. LifeMesh ships no adapter of its own: it
 * inherits whichever provider the user configured in dsh (DeepSeek cloud, a
 * local Ollama / LM Studio route, …) and only decides, per request, whether the
 * payload must be pseudonymised before it leaves the device.
 */
import type { Context } from '@deepseek-ai/cordis';
import { BlockAssembler, createUserMessage } from '@deepseek-ai/dsh-llm';
import type { ContentBlock, GenerateOptions, Message, TokenUsage } from '@deepseek-ai/dsh-llm';
import { classifyEndpoint, llmOf, type EndpointInfo } from './endpoint.ts';

export interface ModelSelectionLike {
  provider: string;
  model: string;
  reasoningEffort?: string;
}

/** The model the user currently has selected in dsh, if the default-model plugin is loaded. */
export function activeModelSelection(ctx: Context): ModelSelectionLike | undefined {
  const service = ctx.get('agentDefaultModel') as { currentSelection?: () => ModelSelectionLike } | undefined;
  const selection = service?.currentSelection?.();
  return selection?.provider && selection?.model ? selection : undefined;
}

/** The same selection plus where it physically sends data — the firewall's routing input. */
export function activeEndpoint(ctx: Context): (EndpointInfo & ModelSelectionLike) | undefined {
  const selection = activeModelSelection(ctx);
  return selection ? { ...selection, ...classifyEndpoint(ctx, selection) } : undefined;
}

/** A plugin-sourced user message, the shape every one-shot call takes. */
export function userTextMessage(text: string, plugin: string): Message {
  return createUserMessage({ content: [{ type: 'text', text }], source: { kind: 'plugin', plugin } });
}

export interface StreamTextResult {
  text: string;
  reasoning: string;
  blocks: ContentBlock[];
  usage?: TokenUsage;
  finishKind: string;
}

/** Drain one `ctx.llm.stream` call into assembled blocks. */
export async function streamText(ctx: Context, options: GenerateOptions): Promise<StreamTextResult> {
  const llm = llmOf(ctx);
  if (!llm) throw new LlmCallError('no model service is available in this host (a dsh profile with an LLM provider is needed)', 'NO_SERVICE');
  const assembler = new BlockAssembler();
  for await (const chunk of llm.stream(options)) assembler.push(chunk);
  const blocks = assembler.blocks();
  const text = blocks
    .filter((b): b is Extract<ContentBlock, { type: 'text' }> => b.type === 'text')
    .map((b) => b.text)
    .join('');
  const reasoning = blocks
    .filter((b): b is Extract<ContentBlock, { type: 'reasoning' }> => b.type === 'reasoning')
    .map((b) => b.text)
    .join('');
  return { text, reasoning, blocks, usage: assembler.usage, finishKind: assembler.finish.kind };
}

export interface OneShotOptions {
  system?: string;
  prompt: string | Message[];
  maxTokens?: number;
  temperature?: number;
  signal?: AbortSignal;
  /** Model override; defaults to the user's current dsh selection. */
  model?: ModelSelectionLike;
  sessionId?: GenerateOptions['sessionId'];
  /** Ask for JSON and parse it; one repair round is attempted on invalid output. */
  json?: boolean;
}

export class LlmCallError extends Error {
  readonly finishKind?: string;
  readonly usageTokens?: number;
  constructor(
    message: string,
    finishKind?: string,
    usage?: TokenUsage,
  ) {
    super(message);
    this.finishKind = finishKind;
    this.usageTokens = usage && (usage.totalTokens ?? usage.inputTokens + usage.outputTokens);
    this.name = 'LlmCallError';
  }
}

/**
 * One request / one response. `json` mode instructs the model to answer with a
 * single JSON value and parses it, retrying once with the invalid output quoted.
 */
export async function oneShot<T = string>(ctx: Context, options: OneShotOptions): Promise<{ value: T; text: string; usage?: TokenUsage; endpoint?: EndpointInfo }> {
  const selection = options.model ?? activeModelSelection(ctx);
  if (!selection) throw new LlmCallError('no model selected: configure a provider in dsh first');
  const messages = typeof options.prompt === 'string' ? [userTextMessage(options.prompt, 'lifemesh')] : options.prompt;
  const base: GenerateOptions = {
    provider: selection.provider,
    model: selection.model,
    ...(selection.reasoningEffort ? { reasoningEffort: selection.reasoningEffort as GenerateOptions['reasoningEffort'] } : {}),
    messages,
    ...(options.system ? { system: options.system } : {}),
    ...(options.maxTokens ? { maxTokens: options.maxTokens } : {}),
    ...(options.temperature !== undefined ? { temperature: options.temperature } : {}),
    ...(options.signal ? { signal: options.signal } : {}),
    ...(options.sessionId ? { sessionId: options.sessionId } : {}),
  };
  let result = await streamText(ctx, base);
  if (!result.text.trim()) throw new LlmCallError('the model returned an empty response', result.finishKind, result.usage);
  if (!options.json) return { value: result.text as T, text: result.text, usage: result.usage, endpoint: classifyEndpoint(ctx, selection) };

  const parsed = parseJsonLenient<T>(result.text);
  if (parsed !== undefined) return { value: parsed, text: result.text, usage: result.usage, endpoint: classifyEndpoint(ctx, selection) };
  const repair = await streamText(ctx, {
    ...base,
    system: `${options.system ?? ''}\n\nOutput exactly one JSON value and nothing else — no prose, no code fence.`.trim(),
    messages: [...messages, userTextMessage(`Your previous answer was not valid JSON:\n\n${result.text.slice(0, 4000)}\n\nReturn the same content as a single valid JSON value.`, 'lifemesh')],
  });
  const repaired = parseJsonLenient<T>(repair.text);
  if (repaired === undefined) throw new LlmCallError('the model did not return valid JSON', repair.finishKind);
  return { value: repaired, text: repair.text, usage: repair.usage, endpoint: classifyEndpoint(ctx, selection) };
}

function parseJsonLenient<T>(text: string): T | undefined {
  try {
    return JSON.parse(text) as T;
  } catch {
    // fall through to a fenced / embedded object
  }
  const fenced = /```(?:json)?\s*([\s\S]*?)```/.exec(text);
  if (fenced?.[1]) {
    try {
      return JSON.parse(fenced[1]) as T;
    } catch {
      /* not JSON either */
    }
  }
  const start = text.search(/[[{]/);
  const end = Math.max(text.lastIndexOf('}'), text.lastIndexOf(']'));
  if (start >= 0 && end > start) {
    try {
      return JSON.parse(text.slice(start, end + 1)) as T;
    } catch {
      /* give up */
    }
  }
  return undefined;
}

/** Models the configured provider exposes, for pickers in the UI. */
export async function listModels(ctx: Context, provider?: string): Promise<Array<{ provider: string; model: string }>> {
  const llm = llmOf(ctx);
  if (!llm) return [];
  const providers = provider ? [provider] : llm.listProviders().map((p) => p.id);
  const out: Array<{ provider: string; model: string }> = [];
  for (const p of providers) {
    try {
      for (const m of await llm.listModels(p)) out.push({ provider: p, model: m.id });
    } catch {
      // a provider that is not reachable right now must not hide the others
    }
  }
  return out;
}
