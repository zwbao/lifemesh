/**
 * Pipeline 1 — personal WGS/DTC: ACMG SF pathogenicity screen, PharmCAT-style
 * star alleles with CPIC guidance, ancestry-normalised PGS (docs/02 §3.3).
 *
 * Trusted sidecar runners do the calling; the sandboxed script turns their JSON
 * into the numbers the report cites, so every figure has a reproducible source.
 */
import type { IndexedVariantRecord } from '@lifemesh/dsh-health-core/contracts';
import type { OpencravatResult, PharmcatResult, PgsResult } from '@lifemesh/dsh-health-core/contracts';
import type { Grounding, Pipeline, PipelineServices } from './common.ts';
import type { TracedNumber } from '../types.ts';
import { SCRIPT_PRELUDE, buildFinding, fmt, sidecarRun, variantsToRows, writeInput } from './common.ts';
import { ACMG_SF_GENES } from '@lifemesh/dsh-health-core/util';
import type { Hypothesis, RunContext } from '../types.ts';

const STAR_GENE_OF: Record<string, string> = {
  rs4244285: 'CYP2C19', rs4986894: 'CYP2C19', rs28608440: 'CYP2C19', rs12248560: 'CYP2C19', rs3892097: 'CYP2D6', rs5030867: 'CYP2D6', rs5030655: 'CYP2D6', rs1065852: 'CYP2D6', rs28371725: 'CYP2D6', rs16947: 'CYP2D6',
  rs1799852: 'CYP2C9', rs1057910: 'CYP2C9', rs776746: 'CYP3A5', rs4149056: 'SLCO1B1', rs2306283: 'SLCO1B1', rs9923231: 'VKORC1', rs3918290: 'DPYD', rs55886062: 'DPYD', rs67376798: 'DPYD', rs75017182: 'DPYD',
  rs1800462: 'TPMT', rs1142345: 'TPMT', rs1800460: 'TPMT', rs116855232: 'NUDT15', rs887829: 'UGT1A1', rs4148323: 'UGT1A1', rs3745274: 'CYP2B6', rs28399499: 'CYP2B6', rs2108622: 'CYP4F2', rs35599367: 'CYP3A4',
  rs11572080: 'CYP2C8', rs10509681: 'CYP2C8', rs2231142: 'ABCG2', rs1050828: 'G6PD', rs1050829: 'G6PD', rs12979860: 'IFNL3/4',
};

export const PGX_CORE_GENES = ['CYP2C19', 'CYP2D6', 'CYP2C9', 'CYP3A5', 'CYP2C8', 'CYP2B6', 'CYP3A4', 'CYP4F2', 'SLCO1B1', 'VKORC1', 'DPYD', 'TPMT', 'NUDT15', 'UGT1A1', 'ABCG2', 'G6PD', 'IFNL3/4'];
const PGX_MARKER_RSIDS = [
  'rs4244285', 'rs4986894', 'rs28608440', 'rs12248560', 'rs3892097', 'rs5030867', 'rs5030655', 'rs1065852', 'rs28371725', 'rs16947', 'rs1799852', 'rs1057910', 'rs776746',
  'rs4149056', 'rs2306283', 'rs9923231', 'rs3918290', 'rs55886062', 'rs67376798', 'rs75017182', 'rs1800462', 'rs1142345', 'rs1800460', 'rs116855232', 'rs887829', 'rs4148323',
  'rs3745274', 'rs28399499', 'rs2108622', 'rs35599367', 'rs11572080', 'rs10509681', 'rs2231142', 'rs1050828', 'rs1050829', 'rs12979860',
];

interface GenomeView {
  variants: IndexedVariantRecord[];
  build?: string;
}

async function view(services: PipelineServices, run: RunContext, genes: string[]): Promise<GenomeView> {
  const target = genes.length ? genes : undefined;
  const variants: IndexedVariantRecord[] = [];
  for (const datasetId of run.spec.dataScope.omicsDatasets) {
    if (variants.length >= 50_000) break;
    const rows = await services.vault.queryVariantsIndex({ profileId: run.profileId, datasetId,
      ...(target ? { genes: target } : {}), limit: 50_000 - variants.length });
    variants.push(...rows);
  }
  const builds = [...new Set(variants.map((v) => v.referenceGenome).filter((b): b is string => !!b))];
  // Without a row to look at, the profile's declared build is the reference.
  const fallback = (await services.vault.getProfile(run.profileId))?.defaultReferenceGenome ?? 'GRCh38';
  return { variants, build: builds.length === 1 ? builds[0] : builds.length > 1 ? 'mixed' : fallback };
}

export const genomicPipeline: Pipeline = {
  preset: 'genomic_pgx_prs',

  async ground() {
    // This installation contains abridged lookup tables and synthetic scoring panels only.
    // Stop before reading the index. Such tables cannot support a personal finding.
    return { ok: false, sampleSizes: {}, notes: ['仅有演示面板和注释摘录，无法核实完整性。未生成个人基因、用药或评分结论。'] };
  },

  async hypotheses(services, run, grounding) {
    const out: Hypothesis[] = [];
    const all = await view(services, run, []);
    const target = run.spec.dataScope.targetGenes;
    const genes = new Set<string>(target);
    for (const v of all.variants) if (v.geneSymbol && (v.clinvarClnsig || target.includes(v.geneSymbol.toUpperCase()))) genes.add(v.geneSymbol.toUpperCase());
    if (!genes.size) genes.add('*');
    let i = 0;
    for (const gene of [...genes].sort()) {
      // Genes on the ACMG SF list come first; other target genes get the same screen but are labelled as outside the list.
      const onList = gene !== '*' && ACMG_SF_GENES.has(gene);
      out.push({ id: `h${++i}`, statement: gene === '*' ? '索引中的变异是否存在高置信致病/疑似致病（P/LP）位点' : `${onList ? 'ACMG SF 列表基因' : '目标基因'} ${gene} 的变异中是否存在通过质控（DP≥10、GQ≥20）的高置信致病/疑似致病位点`, kind: 'acmg_sf', priority: gene === '*' ? 10 : onList ? 55 : 50, selector: { gene, acmgSf: onList }, origin: 'template', status: 'pending' });
    }
    const present = new Set(all.variants.map((v) => v.rsid).filter(Boolean));
    for (const gene of PGX_CORE_GENES) {
      // Genes without a callable marker are only reported when the user explicitly targets them.
      if (!target.includes(gene) && !PGX_MARKER_RSIDS.some((r) => present.has(r))) continue;
      if (!target.includes(gene) && !PGX_MARKER_RSIDS.some((r) => present.has(r) && STAR_GENE_OF[r] === gene)) continue;
      out.push({ id: `h${++i}`, statement: `基因 ${gene} 的星号等位基因决定的表现型及对应 CPIC 用药提示（${gene === 'CYP2D6' ? '活性评分' : '功能等级'}）`, kind: 'pgx', priority: ['CYP2D6', 'CYP2C19', 'CYP2C9', 'VKORC1', 'DPYD', 'SLCO1B1', 'TPMT', 'NUDT15'].includes(gene) ? 60 : 40, selector: { gene, callable: PGX_MARKER_RSIDS.some((r) => present.has(r)) }, origin: 'template', status: 'pending' });
    }
    const traits = run.spec.dataScope.pgsTraits ?? [];
    for (const trait of traits) {
      out.push({ id: `h${++i}`, statement: `相对祖源校正参考分布，${trait} 多基因评分是否偏离（祖源归一化 Z 与百分位）`, kind: 'prs', priority: 30, selector: { trait }, origin: 'template', status: 'pending' });
    }
    return out;
  },

  async prepare(services, run, hypothesis, inputDir, grounding) {
    const selector = hypothesis.selector;
    if (hypothesis.kind === 'prs') {
      const all = await view(services, run, []);
      const { result, error } = await sidecarRun<PgsResult>(services, 'research.run_pgs', { variants: variantsToRows(all.variants), ref_genome: all.build ?? 'GRCh38', pgs_ids: [String(selector.trait)] });
      const data = { trait: selector.trait, note: 'weights and ancestry reference are built-in demo panels; replace with PGS Catalog scoring files for real interpretation' };
      await writeInput(inputDir, data, result ?? { error });
      return { ...data, sidecarError: error, variantCount: all.variants.length, build: all.build };
    }
    const gene = String(selector.gene);
    const all = await view(services, run, gene === '*' ? [] : [gene]);
    const rows = variantsToRows(all.variants);
    if (hypothesis.kind === 'acmg_sf') {
      const { result, error } = await sidecarRun<OpencravatResult>(services, 'research.run_opencravat', { variants: rows, ref_genome: all.build ?? 'GRCh38', ...(gene === '*' ? {} : { genes: [gene] }) });
      const data = { gene, acmgSfGene: !!selector.acmgSf, variants: rows };
      await writeInput(inputDir, data, result ?? { error });
      return { gene, variantCount: rows.length, sidecarError: error, build: all.build };
    }
    const markers = rows.filter((r) => typeof r.rsid === 'string' && PGX_MARKER_RSIDS.includes(r.rsid));
    const hla = (await services.vault.queryQuantitativeFeatures(run.profileId, 'hla_type')).filter(f => f.datasetId && run.spec.dataScope.omicsDatasets.includes(f.datasetId)).map((f) => ({ gene: f.featureId.split('*')[0] ?? f.featureId, allele: f.categoricalValue }));
    const hlaCalls: Record<string, string[]> = {};
    for (const h of hla) if (h.allele) (hlaCalls[h.gene] ??= []).push(h.allele.replace(/^\*/, ''));
    const { result, error } = await sidecarRun<PharmcatResult>(services, 'research.run_pharmcat', { variants: markers, ref_genome: all.build ?? 'GRCh38', genes: [gene], hla_calls: Object.keys(hlaCalls).length ? hlaCalls : undefined });
    const data = { gene, markers, markerRsids: PGX_MARKER_RSIDS, hlaCalls };
    await writeInput(inputDir, data, result ?? { error });
    return { gene, variantCount: markers.length, sidecarError: error, build: all.build };
  },

  async script(_services, _run, hypothesis) {
    return { script: SCRIPT_PRELUDE + (hypothesis.kind === 'acmg_sf' ? ACMG_SCRIPT : hypothesis.kind === 'pgx' ? PGX_SCRIPT : PRS_SCRIPT), origin: 'template' as const };
  },

  async extract(services, run, hypothesis, result, data, script) {
    const out = result.outputs as Record<string, unknown>;
    const o = out as { gene?: string; pathogenicOrLikely?: number; qcPass?: number; totalVariants?: number; phenotype?: string; activityScore?: number; strongCount?: number; moderateCount?: number; optionalCount?: number; trait?: string; ancestryNormalizedZ?: number; percentile?: number; ancestrySpread?: number; diplotype?: string[]; builds?: string[]; referencePopulation?: string };
    const gene = String(data['gene'] ?? o.gene ?? '');
    const selector = hypothesis.selector;
    const evidence = async (query: string) => {
      if (!services.evidence) return [];
      const found = await services.evidence.search(query).catch(() => []);
      for (const item of found) run.evidenceKeys.set(item.key, item);
      return found;
    };
    if (hypothesis.kind === 'acmg_sf') {
      const acmgSf = !!selector.acmgSf;
      const plp = typeof o.pathogenicOrLikely === 'number' ? o.pathogenicOrLikely : undefined;
      const top = (out['topHits'] as Array<{ rsid?: string; key: string; clinsig: string; stars: number; condition?: string }> | undefined)?.[0];
      const cites = await evidence(`${gene} ClinVar pathogenic variant classification`);
      const numbers = [plp !== undefined && { label: 'P/LP 位点数', value: plp, path: 'pathogenicOrLikely' }, typeof o.qcPass === 'number' && { label: '通过质控位点数', value: o.qcPass, path: 'qcPass' }, typeof o.totalVariants === 'number' && { label: '索引位点数', value: o.totalVariants, path: 'totalVariants' }].filter(Boolean) as NonNullable<Parameters<typeof buildFinding>[4]['numbers']>[number][];
      const summary = plp
        ? `在 ${gene} 的 ${o.qcPass} 个通过质控的位点中发现 ${plp} 个本地 ClinVar 快照标注为致病/疑似致病的位点（${top?.rsid ?? top?.key}：${top?.clinsig}${top ? `，ClinVar ${top.stars} 星` : ''}）。该结果来自本地快照，需以最新 ClinVar 与临床遗传咨询为准。`
        : `${gene} 的 ${o.qcPass ?? 0} 个通过质控的位点中未发现本地 ClinVar 快照标注为致病/疑似致病的位点（阴性结果）${acmgSf ? '' : `；${gene} 不在 ACMG SF v3.3 列表内，该筛查仅为目标基因的补充核查`}`;
      return buildFinding(hypothesis, script, result, data, {
        title: `${gene}：${acmgSf ? 'ACMG SF 范围致病性筛查' : '致病/疑似致病变异筛查（ACMG SF 列表外基因）'}`,
        summary,
        numbers,
        evidenceLevel: { acmg: plp ? 'Likely Pathogenic' : 'VUS', clinvarStars: top?.stars ?? 0, ocebmLevel: 4, nof1Confidence: 'Moderate' },
        negative: !plp,
        citations: cites.slice(0, 3).map((c) => ({ key: c.key, title: c.title, year: c.year })),
        limitations: ['本地 ClinVar 快照为摘录版（非完整发布），CADD/REVEL/SpliceAI 需完整 OpenCRAVAT；结论仅用于优先级排序'],
        sidecarRuns: ['research.run_opencravat'],
        referenceGenome: data['build'] as string | undefined,
      });
    }
    if (hypothesis.kind === 'pgx') {
      const cites = await evidence(`CPIC ${gene} drug guideline`);
      const numbers = [
        typeof o.activityScore === 'number' && { label: 'CYP2D6 活性评分', value: o.activityScore, path: 'activityScore' },
        typeof o.strongCount === 'number' && { label: '强证据(1A)用药提示数', value: o.strongCount, path: 'strongCount' },
        typeof o.moderateCount === 'number' && { label: '中等证据(2A)用药提示数', value: o.moderateCount, path: 'moderateCount' },
      ].filter(Boolean) as TracedNumber[];
      const actionable = (o.strongCount ?? 0) + (o.moderateCount ?? 0) > 0;
      const summary = o.phenotype
        ? `${gene} ${o.diplotype?.join('/') ?? ''} → ${o.phenotype}；CPIC 用药提示：强证据 ${o.strongCount ?? 0} 条、中等证据 ${o.moderateCount ?? 0} 条、可选 ${o.optionalCount ?? 0} 条。`
        : `${gene}：索引中没有可判读的药物基因组标记位点，无法推断星号等位基因（阴性/不可判读）。`;
      return buildFinding(hypothesis, script, result, data, {
        title: `${gene}：药物基因组星号等位基因与 CPIC 用药提示`,
        summary,
        numbers,
        evidenceLevel: { cpicLevel: o.strongCount ? '1A' : o.moderateCount ? '2A' : 'none', ocebmLevel: o.strongCount ? 1 : o.moderateCount ? 2 : 4, nof1Confidence: 'Moderate' },
        negative: !actionable,
        citations: cites.slice(0, 3).map((c) => ({ key: c.key, title: c.title, year: c.year })),
        limitations: ['星号等位基因基于 37 个标记位点的摘录表推断，CYP2D6 拷贝数变异与 hybrids 未覆盖；用药调整必须由处方医生决定'],
        sidecarRuns: ['research.run_pharmcat'],
        referenceGenome: data['build'] as string | undefined,
      });
    }
    // prs
    const cites = await evidence(`polygenic score ${o.trait ?? data['trait']} ancestry normalisation East Asian`);
    const z = typeof o.ancestryNormalizedZ === 'number' ? o.ancestryNormalizedZ : undefined;
    const numbers = [z !== undefined && { label: '祖源归一化 Z', value: z, path: 'ancestryNormalizedZ' }, typeof o.percentile === 'number' && { label: '百分位', value: o.percentile, unit: '%', path: 'percentile' }, typeof o.ancestrySpread === 'number' && { label: '跨祖源 Z 极差', value: o.ancestrySpread, unit: 'Z', path: 'ancestrySpread' }].filter(Boolean) as NonNullable<Parameters<typeof buildFinding>[4]['numbers']>[number][];
    // The report names the score by the id the user asked for; the sidecar's trait label reads as its subtitle.
    const trait = String(data['trait']);
    const label = typeof o.trait === 'string' && o.trait !== trait ? `（${o.trait}）` : '';
    const summary = z === undefined
      ? `${trait}：索引中缺少评分位点，无法计算多基因评分（阴性/不可计算）。`
      : `相对${o['referencePopulation'] ?? '最近祖源'}参考分布，${trait}${label} 的祖源归一化 Z=${fmt(z)}（第 ${o.percentile ?? 'n/a'} 百分位）；同一原始分在不同祖源参考下的 Z 相差 ${fmt(o.ancestrySpread)}，说明祖源校正不可省略。权重为演示面板。`;
    return buildFinding(hypothesis, script, result, data, {
      title: `${trait}：祖源校正多基因风险评分`,
      summary,
      numbers,
      evidenceLevel: { ocebmLevel: 4, nof1Confidence: 'Exploratory' },
      negative: z === undefined || Math.abs(z) < 1,
      citations: cites.slice(0, 3).map((c) => ({ key: c.key, title: c.title, year: c.year })),
      limitations: ['演示权重（非 PGS Catalog 验证评分）；祖源参考分布为 HWE 期望近似；仅作方法演示，不作风险判断'],
      sidecarRuns: ['research.run_pgs'],
      referenceGenome: data['build'] as string | undefined,
    });
  },
};

function builds(view: GenomeView): string[] {
  return [...new Set(view.variants.map((v) => v.referenceGenome).filter(Boolean) as string[])];
}

const ACMG_SCRIPT = `
from collections import Counter
gene = DATA['gene']
ann = SIDE.get('annotations') or [] if SIDE else []
variants = DATA['variants']
qc_pass = [a for a in ann if not a.get('qcFiltered')]
plp = [a for a in qc_pass if a.get('isPathogenicOrLikely')]
depths = [v['readDepth'] for v in variants if v.get('readDepth') is not None]
builds = sorted({v['referenceGenome'] for v in variants if v.get('referenceGenome')})
by_key = {f"{v['chrom']}:{v['pos']}:{v['ref']}>{v['alt']}": v for v in variants}
result = {
    'gene': gene, 'acmgSfGene': bool(DATA.get('acmgSfGene')),
    'totalVariants': len(variants), 'qcPass': len(qc_pass), 'qcFiltered': len(ann) - len(qc_pass),
    'pathogenicOrLikely': len(plp), 'meanDepth': float(np.mean(depths)) if depths else None,
    'builds': builds, 'clinvarSnapshot': (SIDE or {}).get('version'),
    'topHits': [{'key': a.get('rsid') or f"{a['chrom']}:{a['pos']}:{a['ref']}>{a['alt']}", 'rsid': a.get('rsid'), 'clinsig': a.get('clinvarClnsig'), 'stars': a.get('clinvarReviewStars') or 0, 'condition': a.get('condition')} for a in plp],
    'drugResponseMarkers': sum(1 for a in qc_pass if isinstance(a.get('clinvarClnsig'), str) and 'drug' in a['clinvarClnsig'].lower()),
    'variants': [dict(a, referenceGenome=by_key.get(f"{a['chrom']}:{a['pos']}:{a['ref']}>{a['alt']}", {}).get('referenceGenome')) for a in (plp + [a for a in qc_pass if a not in plp])[:50]],
}
emit(result)
`;

const PGX_SCRIPT = `
gene = DATA['gene']
markers = DATA['markers']
calls = [c for c in ((SIDE or {}).get('geneCalls') or []) if c.get('gene') == gene]
call = calls[0] if calls else {}
recs = call.get('recommendations') or []
result = {
    'gene': gene, 'markersFound': len(markers), 'diplotype': call.get('diplotype') or [], 'phenotype': call.get('phenotype'),
    'activityScore': call.get('activityScore'), 'cpicLevel': call.get('cpicLevel'),
    'strongCount': sum(1 for r in recs if r.get('classification') == 'Strong'), 'moderateCount': sum(1 for r in recs if r.get('classification') == 'Moderate'),
    'optionalCount': sum(1 for r in recs if r.get('classification') == 'Optional'), 'recommendations': [{'drug': r['drug'], 'classification': r.get('classification'), 'text': r.get('recommendation')} for r in recs],
    'markerAlleles': [{'rsid': m.get('rsid'), 'genotype': m.get('genotype'), 'depth': m.get('readDepth'), 'gq': m.get('genotypeQuality')} for m in markers],
    'limitations': (SIDE or {}).get('limitations') or [], 'version': (SIDE or {}).get('version'), 'sidecarError': (SIDE or {}).get('error'),
}
emit(result)
`;

const PRS_SCRIPT = `
from scipy import stats
score = ((SIDE or {}).get('scores') or [{}])[0]
z = score.get('ancestryNormalizedZ')
by_pop = score.get('zByPopulation') or {}
result = dict(score)
result.update({
    'trait': score.get('trait') or DATA.get('trait'), 'percentile': float(100 * stats.norm.cdf(z)) if z is not None else None,
    'ancestrySpread': float(max(by_pop.values()) - min(by_pop.values())) if by_pop else None,
    'referencePopulation': score.get('referencePopulation'), 'ancestry': (SIDE or {}).get('ancestry'), 'weightSource': score.get('weightSource'),
    'sidecarError': (SIDE or {}).get('error'),
})
emit(result)
`;
