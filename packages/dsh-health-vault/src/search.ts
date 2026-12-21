/**
 * Hybrid search over `fhir_fts` (BM25) and `vault_embeddings` (cosine), fused
 * with reciprocal rank fusion. The FTS5 text is stored with CJK characters
 * spaced, so a Chinese query becomes a phrase of single-character tokens.
 */
import type { HybridSearchHit } from '@lifemesh/dsh-health-core/contracts';
import { despaceCjk } from './indexer.ts';
import { toVectorBlob, type EmbeddingProvider } from './embeddings.ts';
import type { VaultDatabase } from './database.ts';
import type { Row } from './repos/helpers.ts';

const CJK_RUN = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]+/gu;
const WORD = /[\p{L}\p{N}][\p{L}\p{N}\-_.]*|\d+(?:\.\d+)?/gu;

function quote(token: string): string {
  return `"${token.replace(/"/g, '""')}"`;
}

/** `HbA1c 糖化血红蛋白` → `"hba1c"* "糖 化 血 红 蛋 白"`: Latin words as prefix queries, one phrase per CJK run. */
export function ftsExpression(query: string, operator: 'AND' | 'OR' = 'AND'): string {
  const tokens: string[] = [];
  let rest = query;
  for (const run of query.match(CJK_RUN) ?? []) {
    tokens.push(quote([...run].join(' ')));
    rest = rest.replace(run, ' ');
  }
  for (const word of rest.match(WORD) ?? []) {
    if (word.length >= 2 || /\d/.test(word)) tokens.push(`${quote(word.toLowerCase())}*`);
  }
  return tokens.join(` ${operator} `);
}

export interface HybridSearchOptions {
  profileId: string;
  query: string;
  topK: number;
  embedder: EmbeddingProvider;
  /** Candidates taken from each retriever before fusion. Default 60. */
  pool?: number;
}

const RRF_K = 60;

export async function hybridSearch(db: VaultDatabase, options: HybridSearchOptions): Promise<HybridSearchHit[]> {
  const pool = Math.max(options.topK, options.pool ?? 60);
  const scores = new Map<string, number>();
  const snippets = new Map<string, string>();
  const fuse = (rows: Row[], snippetOf: (row: Row) => string | undefined): void => {
    rows.forEach((row, index) => {
      const uid = row.resource_uid as string;
      scores.set(uid, (scores.get(uid) ?? 0) + 1 / (RRF_K + index + 1));
      const snippet = snippetOf(row);
      if (snippet && !snippets.has(uid)) snippets.set(uid, snippet);
    });
  };

  const expression = ftsExpression(options.query);
  if (expression) {
    const sql = `SELECT resource_uid, snippet(fhir_fts, 3, '⟦', '⟧', '…', 16) AS snippet
                 FROM fhir_fts WHERE fhir_fts MATCH ? AND profile_id = ? ORDER BY rank LIMIT ?`;
    let rows = db.prepare(sql).all(expression, options.profileId, pool) as Row[];
    if (!rows.length) rows = db.prepare(sql).all(ftsExpression(options.query, 'OR'), options.profileId, pool) as Row[];
    fuse(rows, (row) => despaceCjk(row.snippet as string));
  }

  const [vector] = await options.embedder.embed([options.query]);
  let neighbours: ReturnType<typeof vectorNeighbours> = [];
  if (vector) {
    neighbours = vectorNeighbours(db, options.profileId, vector, pool);
    fuse(
      neighbours.map((n) => ({ resource_uid: n.resourceUid })),
      () => '',
    );
  }

  // Semantic-only hits get the start of the text instead of a bare similarity number.
  const excerpt = db.prepare('SELECT searchable_text FROM fhir_fts WHERE resource_uid = ?');
  const rankedHits = [...scores.entries()].sort((a, b) => b[1] - a[1]).slice(0, options.topK);
  return rankedHits.map(([resourceUid, score]) => {
    const existing = snippets.get(resourceUid);
    if (existing) return { resourceUid, score, snippet: existing };
    const row = excerpt.get(resourceUid) as Row | undefined;
    const text = row ? despaceCjk((row.searchable_text as string).replace(/\s+/g, ' ').slice(0, 220)) : '';
    const similarity = (1 - (neighbours.find((n) => n.resourceUid === resourceUid)?.distance ?? 1)).toFixed(2);
    return { resourceUid, score, snippet: `${text}${text ? ' — ' : ''}语义相似度 ${similarity}` };
  });
}

/** Keyword-only search (no embeddings needed). */
export function ftsOnly(db: VaultDatabase, profileId: string, query: string, limit: number): HybridSearchHit[] {
  const expression = ftsExpression(query);
  if (!expression) return [];
  const rows = db.prepare(
    `SELECT resource_uid, bm25(fhir_fts) AS rank, snippet(fhir_fts, 3, '⟦', '⟧', '…', 16) AS snippet
     FROM fhir_fts WHERE fhir_fts MATCH ? AND profile_id = ? ORDER BY rank LIMIT ?`,
  ).all(expression, profileId, limit) as Row[];
  return rows.map((row) => ({ resourceUid: row.resource_uid as string, score: 1 / (1 + Math.abs(Number(row.rank))), snippet: despaceCjk(row.snippet as string) }));
}

export function upsertEmbedding(db: VaultDatabase, resourceUid: string, profileId: string, sourceType: string, vector: Float32Array): void {
  db.prepare('DELETE FROM vault_embeddings WHERE chunk_uid = ?').run(resourceUid);
  db.prepare('INSERT INTO vault_embeddings (chunk_uid, profile_id, source_type, source_id, embedding) VALUES (?, ?, ?, ?, ?)').run(resourceUid, profileId, sourceType, resourceUid, toVectorBlob(vector));
}

export function vectorNeighbours(db: VaultDatabase, profileId: string, vector: Float32Array, k: number): Array<{ resourceUid: string; distance: number }> {
  const rows = db
    .prepare(`SELECT chunk_uid, distance FROM vault_embeddings WHERE profile_id = ? AND embedding MATCH ? AND k = ? ORDER BY distance`)
    .all(profileId, toVectorBlob(vector), k) as Row[];
  return rows.map((row) => ({ resourceUid: row.chunk_uid as string, distance: Number(row.distance) }));
}
