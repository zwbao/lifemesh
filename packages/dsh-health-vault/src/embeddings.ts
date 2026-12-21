/**
 * Embedding providers for the `vault_embeddings` vec0 index.
 *
 * The PRD fixes the index at 1024 dimensions (BGE-M3 class). LifeMesh ships a
 * dependency-free default and lets a real model take over:
 *
 *   - `HashingEmbedder` — signed feature hashing of character n-grams and CJK
 *     bigrams. No model, no download, deterministic; it matches shared
 *     sub-strings, which is what most medical queries are.
 *   - `OpenAiCompatibleEmbedder` — any `/v1/embeddings` endpoint, typically a
 *     local Ollama (`bge-m3`, `nomic-embed-text`) or an internal gateway.
 *     Vectors of another width are zero-padded / truncated to 1024.
 */
import { createHash } from 'node:crypto';

export interface EmbeddingProvider {
  readonly id: string;
  readonly dimensions: number;
  embed(texts: string[]): Promise<Float32Array[]>;
}

export const VAULT_EMBEDDING_DIMENSIONS = 1024;

export function normalise(vector: Float32Array): Float32Array {
  let norm = 0;
  for (const v of vector) norm += v * v;
  norm = Math.sqrt(norm);
  if (norm === 0) return vector;
  const out = new Float32Array(vector.length);
  for (let i = 0; i < vector.length; i++) out[i] = vector[i]! / norm;
  return out;
}

export function resize(vector: Float32Array, dimensions = VAULT_EMBEDDING_DIMENSIONS): Float32Array {
  if (vector.length === dimensions) return vector;
  const out = new Float32Array(dimensions);
  out.set(vector.subarray(0, Math.min(vector.length, dimensions)));
  return out;
}

/** Serialise for sqlite-vec: little-endian float32 blob. */
export function toVectorBlob(vector: Float32Array): Buffer {
  return Buffer.from(new Float32Array(vector).buffer);
}

function features(text: string): string[] {
  const out: string[] = [];
  const lowered = text.toLowerCase();
  for (const word of lowered.match(/[\p{L}\p{N}]+/gu) ?? []) {
    if (/^[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]+$/u.test(word)) {
      // CJK: unigrams plus bigrams inside the run.
      const chars = [...word];
      chars.forEach((c) => out.push(`1:${c}`));
      for (let i = 0; i + 1 < chars.length; i++) out.push(`2:${chars[i]}${chars[i + 1]}`);
    } else {
      // Latin and mixed: the word itself plus character 3- and 4-grams.
      out.push(`w:${word}`);
      for (let n = 3; n <= 4; n++) {
        for (let i = 0; i + n <= word.length; i++) out.push(`${n}:${word.slice(i, i + n)}`);
      }
    }
  }
  return out;
}

export class HashingEmbedder implements EmbeddingProvider {
  readonly id = 'lifemesh:hashing-ngram-1024';
  readonly dimensions = VAULT_EMBEDDING_DIMENSIONS;

  vector(text: string): Float32Array {
    const counts = new Map<number, number>();
    for (const feature of features(text)) {
      const digest = createHash('sha256').update(feature).digest();
      const index = digest.readUInt32LE(0) % this.dimensions;
      const sign = digest[4]! & 1 ? 1 : -1;
      counts.set(index, (counts.get(index) ?? 0) + sign);
    }
    const vector = new Float32Array(this.dimensions);
    for (const [index, value] of counts) vector[index] = Math.sign(value) * (1 + Math.log(1 + Math.abs(value)));
    return normalise(vector);
  }

  embed(texts: string[]): Promise<Float32Array[]> {
    return Promise.resolve(texts.map((t) => this.vector(t)));
  }
}

export interface OpenAiCompatibleOptions {
  endpoint: string;
  model: string;
  apiKey?: string;
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
}

export class OpenAiCompatibleEmbedder implements EmbeddingProvider {
  readonly id: string;
  readonly dimensions = VAULT_EMBEDDING_DIMENSIONS;

  private readonly options: OpenAiCompatibleOptions;

  constructor(options: OpenAiCompatibleOptions) {
    this.options = options;
    this.id = `openai-compatible:${options.model}@${options.endpoint}`;
  }

  async embed(texts: string[]): Promise<Float32Array[]> {
    if (!texts.length) return [];
    const fetchImpl = this.options.fetchImpl ?? fetch;
    const response = await fetchImpl(`${this.options.endpoint.replace(/\/+$/, '')}/v1/embeddings`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...(this.options.apiKey ? { authorization: `Bearer ${this.options.apiKey}` } : {}) },
      body: JSON.stringify({ model: this.options.model, input: texts }),
      signal: AbortSignal.timeout(this.options.timeoutMs ?? 60_000),
    });
    if (!response.ok) throw new Error(`embedding endpoint answered ${response.status}: ${(await response.text()).slice(0, 200)}`);
    const body = (await response.json()) as { data?: Array<{ embedding: number[] }> };
    const data = body.data ?? [];
    if (data.length !== texts.length) throw new Error(`embedding endpoint returned ${data.length} vectors for ${texts.length} texts`);
    return data.map((item) => normalise(resize(Float32Array.from(item.embedding))));
  }
}
