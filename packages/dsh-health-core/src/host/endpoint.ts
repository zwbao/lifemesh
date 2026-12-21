/**
 * Endpoint classification — the routing half of the privacy firewall.
 *
 * A model route is "local" only when its base URL provably points at this
 * machine. Everything else, including a route whose endpoint cannot be
 * determined, is treated as remote, so pseudonymisation fails closed.
 */
import type { Context } from '@deepseek-ai/cordis';
import { getPath, isRecord } from '../util/json.ts';
import type { LlmRuntime } from '@deepseek-ai/dsh-llm';
import type {} from './dsh-context.ts';

export interface EndpointInfo {
  provider: string;
  model: string;
  /** Base URL the provider sends requests to, when discoverable. */
  endpoint?: string;
  /** True only for loopback endpoints (see `classifyEndpoint`). */
  local: boolean;
  /** Why the decision was made — shown in the firewall status panel. */
  reason: string;
}

const LOOPBACK = /^(localhost|127(\.\d{1,3}){3}|\[::1\]|::1|0\.0\.0\.0|host\.docker\.internal|host\.internal)$/;

export function isLoopbackHost(host: string): boolean {
  const h = host.trim().toLowerCase().replace(/^\[|\]$/g, '');
  return LOOPBACK.test(h);
}

export function isPrivateNetworkHost(host: string): boolean {
  const h = host.trim().toLowerCase().replace(/^\[|\]$/g, '');
  if (isLoopbackHost(h)) return true;
  if (h.endsWith('.local') || h.endsWith('.localhost') || h.endsWith('.internal')) return true;
  if (/^10\./.test(h) || /^192\.168\./.test(h) || /^169\.254\./.test(h) || /^172\.(1[6-9]|2\d|3[01])\./.test(h)) return true;
  return /^f[cd][0-9a-f]{2}:/.test(h) || /^fe[89ab][0-9a-f]:/.test(h);
}

export interface LocalEndpointOptions {
  /** Also treat RFC 1918 / link-local / mDNS hosts as local (a home server the user runs). Default false. */
  trustPrivateNetwork?: boolean;
}

export function isLocalEndpoint(url: string | undefined, options: LocalEndpointOptions = {}): boolean {
  if (!url) return false;
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return false;
  }
  return options.trustPrivateNetwork ? isPrivateNetworkHost(parsed.hostname) : isLoopbackHost(parsed.hostname);
}

/** Local inference runtimes and their default base URLs. Everything not listed is remote by default. */
export const KNOWN_LOCAL_RUNTIMES: ReadonlyMap<string, string> = new Map([
  ['ollama', 'http://127.0.0.1:11434'],
  ['lmstudio', 'http://127.0.0.1:1234/v1'],
  ['lm-studio', 'http://127.0.0.1:1234/v1'],
  ['vllm', 'http://127.0.0.1:8000/v1'],
  ['llama.cpp', 'http://127.0.0.1:8080/v1'],
  ['llama-cpp', 'http://127.0.0.1:8080/v1'],
  ['llamacpp', 'http://127.0.0.1:8080/v1'],
  ['mlx-lm', 'http://127.0.0.1:8080/v1'],
  ['mlx', 'http://127.0.0.1:8080/v1'],
  ['localai', 'http://127.0.0.1:8080/v1'],
  ['text-generation-inference', 'http://127.0.0.1:8080/v1'],
  ['tgi', 'http://127.0.0.1:8080/v1'],
  ['oobabooga', 'http://127.0.0.1:5000/v1'],
  ['text-generation-webui', 'http://127.0.0.1:5000/v1'],
  ['koboldcpp', 'http://127.0.0.1:5001/v1'],
  ['jan', 'http://127.0.0.1:1337/v1'],
  ['gpt4all', 'http://127.0.0.1:4891/v1'],
]);

/** `llm-deepseek`, `pi-ai/ollama`, `Ollama` → `deepseek`, `ollama`, `ollama`. */
export function providerKey(provider: string): string {
  const last = provider.toLowerCase().split('/').pop() ?? provider.toLowerCase();
  return last.replace(/^llm-/, '').replace(/[^a-z0-9.+-]/g, '');
}

function baseUrlOf(profile: unknown): string | undefined {
  if (!isRecord(profile)) return undefined;
  for (const key of ['baseURL', 'baseUrl', 'url', 'endpoint', 'apiBase', 'base_url']) {
    const v = profile[key];
    if (typeof v === 'string' && /^https?:\/\//i.test(v.trim())) return v.trim();
  }
  return undefined;
}

/**
 * The host's LLM runtime, read through `ctx.get`: a property access needs `llm` in the caller's inject list,
 * which LifeMesh plugins do not declare (they must also load where no model service exists). `undefined`
 * when the host has none — the standalone CLI.
 */
export function llmOf(ctx: Context): LlmRuntime | undefined {
  return ctx.get('llm') as LlmRuntime | undefined;
}

/** Read through `ctx.get`: a property access would need `settings` in the caller's inject list. */
function settingsSection(ctx: Context, ns: string): unknown {
  try {
    const settings = ctx.get('settings') as { get(namespace: string): unknown } | undefined;
    return settings?.get(ns);
  } catch {
    return undefined;
  }
}

/** Base URL of a provider route, discovered from the adapter's declared settings (or dsh's own namespaces). */
export function endpointBaseUrl(ctx: Context, provider: string): string | undefined {
  // "pi-ai/ollama" is matched as a whole first, then by its last segment, so "openrouter/ollama" is not mistaken for "ollama".
  const candidates = [provider.toLowerCase(), providerKey(provider)];
  try {
    const configurable = llmOf(ctx)?.listConfigurableProviders() ?? [];
    for (const candidate of candidates) {
      const entry = configurable.find((cp) => cp.provider.toLowerCase() === candidate);
      if (!entry) continue;
      const section = settingsSection(ctx, entry.settingsNs);
      const profile = entry.settingsPath.length ? getPath(section, entry.settingsPath.join('.')) : section;
      const url = baseUrlOf(profile);
      if (url) return url;
    }
  } catch {
    // the directory is optional
  }
  if (candidates.includes('deepseek')) return baseUrlOf(settingsSection(ctx, 'llm-deepseek')) ?? 'https://api.deepseek.com';
  return undefined;
}

export function classifyEndpoint(ctx: Context, selection: { provider: string; model: string }, options: LocalEndpointOptions = {}): EndpointInfo {
  const base = { provider: selection.provider, model: selection.model };
  const url = endpointBaseUrl(ctx, selection.provider);
  if (url) {
    return isLocalEndpoint(url, options)
      ? { ...base, endpoint: url, local: true, reason: `endpoint ${url} is on this machine` }
      : { ...base, endpoint: url, local: false, reason: `endpoint ${url} leaves this device` };
  }
  const known = KNOWN_LOCAL_RUNTIMES.get(providerKey(selection.provider));
  if (known) return { ...base, endpoint: known, local: true, reason: `${selection.provider} is a local runtime with its default endpoint` };
  return { ...base, local: false, reason: 'endpoint unknown — treated as remote' };
}
