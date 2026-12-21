/**
 * Retrieval is isolated from the collector. Only approved public terms go to Clinical Tables
 * and PubMed. No counts, nonce, profile, files or rows are searched.
 */
import { z } from 'zod';
import { Hold } from '@lifemesh/dsh-health-core/catalog/compile';
import { setTimeout as delay } from 'node:timers/promises';
import { searchEvidence } from '@lifemesh/dsh-health-copilot/evidence';
import { loincShape, type Marker } from '@lifemesh/dsh-health-core/catalog/discovery';

const nlm = 'https://clinicaltables.nlm.nih.gov/api/loinc_items/v3/search';
const label = z.string().trim().min(1).max(320).refine(s => !/[\p{Cc}\p{Cf}]/u.test(s));
const code = z.string().refine(loincShape);
const pmid = z.string().regex(/^[1-9]\d{0,9}$/);
const paper = z.strictObject({ pmid, title: label });
const term = z.strictObject({ loinc: code, title: label });
export const evidenceSchema = z.strictObject({
  fetchedAt: z.iso.datetime(), standardsQuery: label, papersQuery: label,
  standards: z.array(term).max(6), papers: z.array(paper).max(6),
});
export type Evidence = z.infer<typeof evidenceSchema>;
export interface RetrievalOptions { email?: string; fetchImpl?: typeof fetch; now?: () => Date }

export const loincUrl = (id: string) => 'https://loinc.org/' + code.parse(id) + '/';
export const paperUrl = (id: string) => 'https://pubmed.ncbi.nlm.nih.gov/' + pmid.parse(id) + '/';
const title = (s: unknown) => typeof s === 'string' ? s.replace(/[\p{Cc}\p{Cf}]+/gu, ' ').trim().slice(0, 320) : '';


async function bounded(res: Response, limit: number): Promise<Response> {
  if (!res.ok || !res.body || Number(res.headers.get('content-length')) > limit) {
    await res.body?.cancel();
    throw new Error('Upstream unavailable');
  }
  const chunks: Uint8Array[] = [];
  let size = 0;
  const reader = res.body.getReader();
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if ((size += value.length) > limit) { await reader.cancel(); throw new Error('Response too large'); }
      chunks.push(value);
    }
  } finally { reader.releaseLock(); }
  return new Response(Buffer.concat(chunks));
}

function papersQuery(marker: Marker, terms: Evidence['standards']) {
  if (!marker.id.startsWith('loinc.')) return marker.query;
  const term = terms.find(t => t.loinc === marker.loinc);
  if (!term) throw new Hold('standard_not_confirmed');
  return term.title.replace(/[^\p{L}\p{N} ]+/gu, ' ').replace(/\s+/g, ' ').trim().slice(0, 150) + ' measurement';
}

let nextPubMed = 0;
async function pace() {
  const now = Date.now();
  const at = Math.max(now, nextPubMed);
  nextPubMed = at + 360;
  if (at > now) await delay(at - now);
}

/** Limit NCBI traffic in the single worker. Abstracts and author data are never persisted. */
export async function retrieve(marker: Marker, options: RetrievalOptions = {}): Promise<Evidence> {
  const http = options.fetchImpl ?? fetch;
  const standardsQuery = marker.loinc ?? marker.query;
  const url = new URL(nlm);
  url.search = new URLSearchParams({ type: 'question', terms: standardsQuery, df: 'LOINC_NUM,text',
    excludeCopyrighted: 'true', maxList: '6' }).toString();
  const standards: Evidence['standards'] = [];
  try {
    const result = await (await bounded(await http(url, { signal: AbortSignal.timeout(15000), credentials: 'omit',
      redirect: 'error', headers: { accept: 'application/json' } }), 65536)).json();
    if (!Array.isArray(result) || !Array.isArray(result[1]) || !Array.isArray(result[3])) throw new Error();
    for (const [i, row] of result[3].slice(0, 6).entries()) {
      if (!Array.isArray(row) || row[0] !== result[1][i]) throw new Error();
      const parsed = term.safeParse({ loinc: row[0], title: title(row[1]) });
      if (parsed.success && (!marker.loinc || parsed.data.loinc === marker.loinc)) standards.push(parsed.data);
    }
  } catch { throw new Hold('standards_unavailable'); }
  if (!standards.length) throw new Hold('standard_not_confirmed');
  const query = papersQuery(marker, standards);
  const result = await searchEvidence({ query, sources: ['pubmed'], maxResults: 6, email: options.email,
    timeoutMs: 18000, fetchImpl: async (input, init) => {
      const u = new URL(String(input));
      if (u.origin !== 'https://eutils.ncbi.nlm.nih.gov' || !u.pathname.startsWith('/entrez/eutils/')) throw new Error();
      if (!options.fetchImpl) await pace();
      return bounded(await http(u, { ...init, redirect: 'error', credentials: 'omit' }), 2_000_000);
    } });
  if (result.errors.length) throw new Hold('papers_unavailable');
  const papers = result.items.flatMap(item => {
    const parsed = paper.safeParse({ pmid: item.id, title: title(item.title) });
    return parsed.success ? [parsed.data] : [];
  });
  if (!papers.length) throw new Hold('no_papers');
  return evidenceSchema.parse({ fetchedAt: (options.now?.() ?? new Date()).toISOString(), standardsQuery, papersQuery: query, standards, papers });
}

