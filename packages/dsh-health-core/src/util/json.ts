/** JSON helpers for model output and stable hashing. */

export function tryParseJson<T = unknown>(text: string): T | undefined {
  try {
    return JSON.parse(text) as T;
  } catch {
    return undefined;
  }
}

/** Sort object keys recursively and drop `undefined` — the canonical form LifeMesh signs and hashes. */
export function canonicalize(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonicalize);
  if (value && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const key of Object.keys(value as Record<string, unknown>).sort()) {
      const v = (value as Record<string, unknown>)[key];
      if (v !== undefined) out[key] = canonicalize(v);
    }
    return out;
  }
  return value;
}

export function canonicalJsonStringify(value: unknown): string {
  return JSON.stringify(canonicalize(value));
}

/**
 * Extract the first balanced JSON value from text that may be wrapped in
 * prose or a Markdown fence. Returns undefined when nothing parses.
 */
export function extractJson<T = unknown>(text: string): T | undefined {
  const direct = tryParseJson<T>(text);
  if (direct !== undefined) return direct;
  const fenced = /```(?:json|JSON)?\s*([\s\S]*?)```/.exec(text);
  for (const candidate of fenced ? [fenced[1]!] : []) {
    const parsed = tryParseJson<T>(candidate);
    if (parsed !== undefined) return parsed;
  }
  for (const opener of ['{', '[']) {
    const start = text.indexOf(opener);
    if (start < 0) continue;
    const closer = opener === '{' ? '}' : ']';
    let depth = 0;
    let inString = false;
    let escaped = false;
    for (let i = start; i < text.length; i++) {
      const ch = text[i]!;
      if (inString) {
        if (escaped) escaped = false;
        else if (ch === '\\') escaped = true;
        else if (ch === '"') inString = false;
        continue;
      }
      if (ch === '"') inString = true;
      else if (ch === opener) depth++;
      else if (ch === closer) {
        depth--;
        if (depth === 0) {
          const parsed = tryParseJson<T>(text.slice(start, i + 1));
          if (parsed !== undefined) return parsed;
          break;
        }
      }
    }
  }
  return undefined;
}

/** Type guard for a plain record. */
export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function asString(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() ? value : undefined;
}

export function asNumber(value: unknown): number | undefined {
  if (typeof value === 'number') return Number.isFinite(value) ? value : undefined;
  if (typeof value === 'string') {
    const n = Number(value.replace(/[<>≤≥,，\s]/g, ''));
    return Number.isFinite(n) ? n : undefined;
  }
  return undefined;
}

/** Read a dotted path (`a.b.0.c`) from a nested structure. */
export function getPath(value: unknown, path: string): unknown {
  return path.split('.').reduce<unknown>((node, key) => (isRecord(node) ? node[key] : Array.isArray(node) ? node[Number(key)] : undefined), value);
}
