/**
 * Pipeline 4 — continuous literature & variant reclassification radar
 * (docs/02 §3.3). Public knowledge is pulled *per gene* (never a multi-gene
 * fingerprint, never an rsID of the user's own variants): the ClinVar gene
 * record set, the CPIC guideline list and recent PubMed hits. The diff against
 * the local variant index happens inside the sandbox; only the result leaves it.
 */
import { createHash } from 'node:crypto';
import type { Grounding, Pipeline, PipelineServices } from './common.ts';
import { SCRIPT_PRELUDE, buildFinding, fmt, writeInput } from './common.ts';
import type { Hypothesis, RunContext, TracedNumber } from '../types.ts';

const EUTILS = 'https://eutils.ncbi.nlm.nih.gov/entrez/eutils';

interface ClinvarRecord {
  key: string;
  rsids: string[];
  clinsig: string;
  reviewStatus: string;
  lastEvaluated?: string;
}

interface GeneKnowledge {
  gene: string;
  clinvar: { count: number; hash: string; records: ClinvarRecord[]; fetchedAt: string };
  cpic: { count: number; hash: string; drugs: string[] };
  pubmed: { pmids: string[]; titles: Array<{ pmid: string; title: string; year?: number }> };
  errors: string[];
}

async function getJson<T>(fetchImpl: typeof fetch, url: string, timeoutMs = 25_000): Promise<T> {
  const response = await fetchImpl(url, { signal: AbortSignal.timeout(timeoutMs), headers: { 'user-agent': 'LifeMesh/1.0 (personal health research; literature radar)' } });
  if (!response.ok) throw new Error(`${response.status} ${url.split('?')[0]}`);
  return (await response.json()) as T;
}

/** One gene per request; the query terms carry no information beyond the gene symbol. */
export async function fetchGeneKnowledge(gene: string, fetchImpl: typeof fetch): Promise<GeneKnowledge> {
  const errors: string[] = [];
  const out: GeneKnowledge = { gene, clinvar: { count: 0, hash: '', records: [], fetchedAt: new Date().toISOString() }, cpic: { count: 0, hash: '', drugs: [] }, pubmed: { pmids: [], titles: [] }, errors };
  try {
    const search = await getJson<{ esearchresult: { idlist: string[]; count: string } }>(fetchImpl, `${EUTILS}/esearch.fcgi?db=clinvar&retmode=json&retmax=300&term=${encodeURIComponent(`${gene}[gene] AND (clinsig_pathogenic[prop] OR clinsig_likely_pathogenic[prop] OR clinsig_conflicting[prop] OR clinsig_vus[prop])`)}`);
    const ids = search.esearchresult.idlist;
    if (ids.length) {
      const summary = await getJson<{ result: { uids: string[]; [uid: string]: unknown } }>(fetchImpl, `${EUTILS}/esummary.fcgi?db=clinvar&retmode=json&id=${ids.join(',')}`);
      for (const uid of summary.result.uids) {
        const record = summary.result[uid] as { variation_set?: Array<{ variation_name?: string; rsids?: string[]; canonical_spdi?: string }>; germline_classification?: { description?: string; review_status?: string; last_evaluated?: string; date_last_updated?: string }; accession?: string };
        const variant = record.variation_set?.[0];
        out.clinvar.records.push({
          key: variant?.canonical_spdi || record.accession || uid,
          rsids: variant?.rsids ?? [],
          clinsig: record.germline_classification?.description ?? 'not provided',
          reviewStatus: record.germline_classification?.review_status ?? 'not provided',
          lastEvaluated: record.germline_classification?.last_evaluated ?? record.germline_classification?.date_last_updated,
        });
      }
    }
    out.clinvar.count = Number(search.esearchresult.count) || out.clinvar.records.length;
    out.clinvar.hash = createHash('sha256').update(out.clinvar.records.map((r) => `${r.key}:${r.clinsig}:${r.reviewStatus}`).sort().join('\n')).digest('hex');
  } catch (error) {
    errors.push(`clinvar: ${error instanceof Error ? error.message : String(error)}`);
  }
  try {
    const drugs = await getJson<Array<{ drug?: { name?: string }; guideline?: { name?: string; url?: string }; recommendation?: boolean }>>(fetchImpl, `https://api.cpicpgx.org/v1/drug?gene=${encodeURIComponent(gene)}`);
    out.cpic.drugs = [...new Set(drugs.map((d) => d.drug?.name).filter((n): n is string => !!n))].sort();
    out.cpic.count = out.cpic.drugs.length;
    out.cpic.hash = createHash('sha256').update(out.cpic.drugs.join('\n')).digest('hex');
  } catch (error) {
    errors.push(`cpic: ${error instanceof Error ? error.message : String(error)}`);
  }
  try {
    const search = await getJson<{ esearchresult: { idlist: string[] } }>(fetchImpl, `${EUTILS}/esearch.fcgi?db=pubmed&retmode=json&sort=date&retmax=5&term=${encodeURIComponent(`${gene}[gene] AND (classification OR reclassification OR variant interpretation OR pharmacogenomic) AND 2024:2026[dp]`)}`);
    out.pubmed.pmids = search.esearchresult.idlist;
    if (out.pubmed.pmids.length) {
      const summary = await getJson<{ result: { [uid: string]: { title?: string; pubdate?: string } } }>(fetchImpl, `${EUTILS}/esummary.fcgi?db=pubmed&retmode=json&id=${out.pubmed.pmids.join(',')}`);
      for (const pmid of out.pubmed.pmids) {
        const item = summary.result[pmid];
        if (item?.title) out.pubmed.titles.push({ pmid, title: item.title, year: Number((item.pubdate ?? '').slice(0, 4)) || undefined });
      }
    }
  } catch (error) {
    errors.push(`pubmed: ${error instanceof Error ? error.message : String(error)}`);
  }
  return out;
}

/** The subscription baseline: public ClinVar + CPIC state of one gene, independent of what the vault holds. */
export function stateHashOf(knowledge: GeneKnowledge): string {
  return `${knowledge.clinvar.hash}|${knowledge.cpic.hash}`;
}

/** Only clinically meaningful differences alert: the remote state is pathogenic/conflicting, or a previously recorded classification moved. Newly seen benign or drug-response records are not alerts. */
export function meaningfulChange(before: string | null | undefined, after: string): boolean {
  const had = !!before && before !== 'not in local snapshot';
  return had ? before.toLowerCase() !== after.toLowerCase() : ['pathogenic', 'conflicting'].some((word) => after.toLowerCase().includes(word));
}

function watchGenes(run: RunContext): string[] {
  return run.spec.dataScope.targetGenes.map((g) => g.toUpperCase());
}

export const radarPipeline: Pipeline = {
  preset: 'literature_radar_sweep',

  async ground() {
    return { ok: false, sampleSizes: {}, notes: ['未批准外部检索。未检查公开数据库或更新订阅。'] };
  },

  async hypotheses(_services, run) {
    return watchGenes(run).map((gene, i) => ({ id: `h${i + 1}`, statement: `基因 ${gene} 的 ClinVar 分类与 CPIC 指南自上次检查以来是否有变化，且是否影响到本地已索引的变异`, kind: 'radar' as const, priority: 50, selector: { gene }, origin: 'template' as const, status: 'pending' as const }));
  },

  async prepare(services, run, hypothesis, inputDir) {
    const gene = String(hypothesis.selector['gene']);
    const subs = await services.vault.listRadarSubscriptions(run.profileId);
    const lastHash = subs.find((s) => s.watchType === 'gene_pubmed' && s.watchKey === gene)?.lastKnownStateHash ?? null;
    const scope = run.spec.dataScope.omicsDatasets;
    const local = (await services.vault.queryVariantsIndex({ profileId: run.profileId, genes: [gene], limit: 5000 }))
      .filter(v => !scope.length || scope.includes(v.datasetId));
    if (!services.fetchImpl) throw new Error('未批准外部检索。');
    const knowledge = await fetchGeneKnowledge(gene, services.fetchImpl);
    if (knowledge.errors.length) throw new Error('检索不完整。');
    const data = { gene, lastStateHash: lastHash, localVariants: local.map((v) => ({ rsid: v.rsid, key: `${v.chrom.replace(/^chr/, '')}:${v.pos}:${v.refAllele}:${v.altAllele}`, clinvarClnsig: v.clinvarClnsig ?? null, clinvarStars: v.clinvarReviewStars ?? null, geneSymbol: v.geneSymbol })) };
    await writeInput(inputDir, data, { ...knowledge, fetchedAt: knowledge.clinvar.fetchedAt, stateHash: stateHashOf(knowledge) });
    return { gene, localCount: local.length, errors: knowledge.errors, pubmed: knowledge.pubmed, stateHash: stateHashOf(knowledge) };
  },

  async script() {
    return { script: SCRIPT_PRELUDE + RADAR_SCRIPT, origin: 'template' as const };
  },

  async extract(services, run, hypothesis, result, data, script) {
    const o = result.outputs as { changes?: Array<{ rsid?: string; key: string; before: string; after: string; reviewStatus?: string }>; newCpicDrugs?: string[]; clinvarCount?: number; cpicCount?: number; pubmedCount?: number; changed?: number; localMatched?: number };
    const gene = String(data['gene']);
    const numbers: TracedNumber[] = [];
    for (const [label, key] of [['分类变化数', 'changed'], ['ClinVar 记录数', 'clinvarCount'], ['CPIC 药物数', 'cpicCount'], ['本地匹配位点数', 'localMatched'], ['新增 PubMed 文献数', 'pubmedCount']] as const) {
      const n = o[key];
      if (typeof n === 'number') numbers.push({ label, value: n, path: key });
    }
    const pubmed = (data['pubmed'] as { pmids: string[]; titles: Array<{ pmid: string; title: string; year?: number }> } | undefined) ?? { pmids: [], titles: [] };
    const citations = pubmed.titles.map((t) => ({ key: `[PMID:${t.pmid}]`, title: t.title, year: t.year }));
    for (const c of citations) run.evidenceKeys.set(c.key, c);
    const changed = o.changed ?? 0;
    const summary = changed
      ? `基因 ${gene}：本地索引中的 ${o.localMatched} 个位点里，有 ${changed} 个在最新 ClinVar 中分类发生了变化（${o.changes?.map((c) => `${c.rsid ?? c.key}：${c.before} → ${c.after}`).join('；')}）；CPIC 收录药物 ${o.cpicCount} 种，近期相关文献 ${o.pubmedCount} 篇。请与临床遗传咨询确认后再解读。`
      : `基因 ${gene}：本地索引中的 ${o.localMatched ?? 0} 个位点分类与上次快照一致（阴性结果：无重分类）；ClinVar 记录 ${o.clinvarCount ?? 0} 条，CPIC 药物 ${o.cpicCount ?? 0} 种，近期文献 ${o.pubmedCount ?? 0} 篇。`;
    return buildFinding(hypothesis, script, result, data, {
      title: `${gene}：文献与变异重分类雷达`,
      summary,
      numbers,
      evidenceLevel: { ocebmLevel: 5, nof1Confidence: 'Exploratory' },
      negative: changed === 0,
      citations: citations.slice(0, 5),
      limitations: ['雷达只按基因名检索公共数据库；分类变化需以 ClinVar 原始记录与临床遗传咨询为准', ...(data['errors'] as string[] | undefined) ?? []],
      sidecarRuns: ['ncbi.eutils(clinvar,pubmed)', 'cpicpgx.org'],
    });
  },
};

const RADAR_SCRIPT = `
gene = DATA['gene']
local = DATA['localVariants']
side = SIDE or {}
records = side.get('clinvar', {}).get('records') or []
by_rsid = {}
for r in records:
    for rs in r.get('rsids') or []:
        by_rsid.setdefault(rs, r)
    by_rsid.setdefault(r.get('key'), r)
changes, matched = [], 0
for v in local:
    remote = (v.get('rsid') and by_rsid.get(v['rsid'])) or by_rsid.get(v.get('key'))
    if not remote: continue
    matched += 1
    before = v.get('clinvarClnsig') or 'not in local snapshot'
    after = str(remote['clinsig'])
    meaningful = (before.lower() != after.lower()) if before != 'not in local snapshot' else any(w in after.lower() for w in ('pathogenic', 'conflicting'))
    if meaningful:
        changes.append({'rsid': v.get('rsid'), 'key': v.get('key'), 'before': before, 'after': after, 'reviewStatus': remote.get('reviewStatus'), 'lastEvaluated': remote.get('lastEvaluated')})
pubmed = side.get('pubmed', {})
emit({
    'gene': gene, 'changed': len(changes), 'changes': changes, 'localMatched': matched, 'localTotal': len(local),
    'clinvarCount': side.get('clinvar', {}).get('count'), 'cpicCount': side.get('cpic', {}).get('count'), 'cpicDrugs': side.get('cpic', {}).get('drugs') or [],
    'pubmedCount': len(pubmed.get('pmids') or []), 'pubmedTitles': pubmed.get('titles') or [],
    'stateChanged': side.get('stateHash') != DATA.get('lastStateHash'), 'errors': side.get('errors') or [], 'association': {'robustToOutlier': True},
})
`;
