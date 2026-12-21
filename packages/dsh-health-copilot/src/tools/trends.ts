/**
 * Tools 2–4 — labs trends (SI units, slope, Vega-Lite spec), wearable
 * aggregates (mean / sd / percentiles / missing rate) and hybrid semantic
 * search with clickable provenance (docs/02 §2).
 */
import { WEARABLE_METRIC_TYPES, type LabTrendSeries, type WearableAggregate, type WearableMetricType } from '@lifemesh/dsh-health-core/contracts';
import { findAnalyte, validBand } from '@lifemesh/dsh-health-core/util';
import { defineTool } from '@lifemesh/dsh-health-core/host';
import { auditTool, codeText, fail, json, render, resolveProfile, type CopilotServices, type JsonValue } from './context.ts';

// These tools promise inclusive input, while vault reads have an
// exclusive upper bound. Lab-only dates follow the date on the report.
// Wearable-only dates use local calendar midnights, also across DST.
export function toolRange(from?:string,to?:string,wearable=false) {
  function bound(value:string,end:boolean) {
    const plain=/^\d{4}-\d\d-\d\d$/.test(value);
    const parsed=Date.parse(value);
    if (!Number.isFinite(parsed) || (plain && !new Date(parsed).toISOString().startsWith(value)))
      fail('Use valid ISO dates.','invalid_range');
    if (plain && wearable) {
      const start=new Date(value+'T00:00:00');
      if(end)start.setDate(start.getDate()+1);
      return start.toISOString();
    }
    if(plain)return new Date(parsed+(end?86400000:0)).toISOString().slice(0,10);
    return new Date(parsed+(end?1:0)).toISOString();
  }
  const dateFrom=from?bound(from,false):undefined, dateTo=to?bound(to,true):undefined;
  if(dateFrom && dateTo && dateFrom>=dateTo)fail('Start must not be later than end.','invalid_range');
  return {...(dateFrom?{dateFrom}:{}),...(dateTo?{dateTo}:{})};
}

function labsVega(series: LabTrendSeries[]): Record<string, unknown> {
  const values = series.flatMap((s) => s.points.map((p) => ({ date: p.observedAt.slice(0, 10), analyte: s.analyteName, unit: s.unitUcum, value: p.valueNumeric ?? null, flag: p.interpretationFlag ?? 'N', provenance: p.provenanceTier })));
  const single = series.length === 1 ? series[0]! : undefined;
  const encoding = {
    x: { field: 'date', type: 'temporal', title: 'date', scale: { utc: true } },
    y: { field: 'value', type: 'quantitative', title: single?.unitUcum ?? 'value (SI)', scale: { zero: false } },
    color: series.length > 1 ? { field: 'analyte', type: 'nominal' } : undefined,
    tooltip: [
      { field: 'analyte', type: 'nominal' },
      { field: 'date', type: 'temporal' },
      { field: 'value', type: 'quantitative' },
      { field: 'unit', type: 'nominal' },
      { field: 'flag', type: 'nominal' },
      { field: 'provenance', type: 'nominal' },
    ],
  };
  const spec: Record<string, unknown> = {
    $schema: 'https://vega.github.io/schema/vega-lite/v5.json',
    description: 'Laboratory trend (SI units)',
    data: { values },
    width: 520,
    height: 260,
  };
  if (series.length > 1) {
    spec.facet = { column: { field: 'analyte', type: 'nominal', header: { labelFontSize: 11 } } };
    spec.spec = { mark: { type: 'line', point: true }, encoding };
    spec.resolve = { scale: { y: 'independent' } };
    return spec;
  }
  const layer: unknown[] = [{ mark: { type: 'line', point: true }, encoding }];
  spec.layer = layer;
  if (single && (single.refRangeLow !== undefined || single.refRangeHigh !== undefined)) {
    layer.push({
      data: { values: [{ low: single.refRangeLow ?? Math.min(...values.map((v) => v.value ?? 0)), high: single.refRangeHigh ?? Math.max(...values.map((v) => v.value ?? 0)) }] },
      mark: { type: 'area', opacity: 0.12, color: '#4c9be8' },
      encoding: { y: { field: 'low', type: 'quantitative', title: single.unitUcum, scale: { zero: false } }, y2: { field: 'high', type: 'quantitative' } },
    });
  }
  return spec;
}

function labsMarkdown(series: LabTrendSeries[]): string {
  return series
    .map((s) => {
      const rows = s.points.slice(-12).map((p) => `| ${p.observedAt.slice(0, 10)} | ${p.valueNumeric ?? p.rawValueText ?? ''} ${p.unitUcum} | ${p.interpretationFlag && p.interpretationFlag !== 'N' ? p.interpretationFlag : ''} | ${p.provenanceTier} |`);
      return `### ${s.analyteName}${s.loincCode ? ` (${s.loincCode})` : ''} — ${s.unitUcum}${s.refRangeLow !== undefined || s.refRangeHigh !== undefined ? `，参考 ${s.refRangeLow ?? ''}–${s.refRangeHigh ?? ''}` : ''}\n| 日期 | 值 | 标记 | 来源 |\n|---|---|---|---|\n${rows.join('\n')}`;
    })
    .join('\n\n');
}

export function labsTrendTool(services: CopilotServices) {
  return defineTool({
    name: 'health_query_labs_trend',
    description:
      'Time series of laboratory results in unified SI units with reference ranges, abnormal flags, least-squares slope per year and relative change, plus a Vega-Lite chart spec. Requires one or more LOINC codes or analyte names. For import counts or an empty page use health_import_status instead.',
    parameters: {
      profile_id: { type: 'string', description: 'Profile id. Omit for the active profile.' },
      loinc_codes: { type: 'array', items: { type: 'string' }, description: 'LOINC codes, e.g. ["2345-7"] (glucose), ["4548-4"] (HbA1c), ["2160-0"] (creatinine).' },
      analyte_names: { type: 'array', items: { type: 'string' }, description: 'Analyte names (Chinese or English) when the LOINC code is unknown, e.g. ["葡萄糖","HbA1c"].' },
      date_from: { type: 'string', description: 'ISO date or datetime, inclusive.' },
      date_to: { type: 'string', description: 'ISO date or datetime, inclusive.' },
      include_chart: { type: 'boolean', description: 'Include the Vega-Lite spec (default true).' },
    },
    output: { schema: { type: 'json' }, render },
    async execute(args): Promise<JsonValue> {
      const profile = await resolveProfile(services, args.profile_id);
      if (!args.loinc_codes?.length && !args.analyte_names?.length) fail('Give loinc_codes or analyte_names; the tool does not dump every lab at once.', 'missing_argument');
      const series = await services.vault.queryLabsTrend({ profileId: profile.profileId, ...(args.loinc_codes?.length ? { loincCodes: args.loinc_codes } : {}), ...(args.analyte_names?.length ? { analyteNames: args.analyte_names } : {}), ...toolRange(args.date_from,args.date_to) });
      await auditTool(services, 'health_query_labs_trend', args, profile.profileId, { series: series.length, points: series.reduce((n, s) => n + s.points.length, 0) });
      if (!series.length) return json({ profileId: profile.profileId, series: [], markdown: '没有匹配的化验记录。', note: 'No observations matched the filters for this profile.' });
      return json({
        profileId: profile.profileId,
        series: series.map((s) => ({
          analyte: s.analyteName,
          loincCode: s.loincCode,
          unitUcum: s.unitUcum,
          refRange: { low: s.refRangeLow, high: s.refRangeHigh, source: s.referenceSource },
          ...(s.referenceSource==='varying'?{note:'参考区间不同或缺失，只按各行所列区间核对。'}:{}),
          slopePerYear: s.slopePerYear,
          changeRatio: s.changeRatio,
          pointCount: s.points.length,
          lowestTier: s.points.reduce((best, p) => (p.provenanceTier < best ? p.provenanceTier : best), 'Tier3' as string),
          points: s.points.map((p) => ({ date: p.observedAt, value: p.valueNumeric, raw: p.rawValueText, unit: p.unitUcum, flag: p.interpretationFlag, refLow: p.refRangeLow, refHigh: p.refRangeHigh, provenance: p.provenanceTier, resourceUid: p.resourceUid })),
        })),
        ...(args.include_chart === false ? {} : { vegaLite: labsVega(series) }),
        markdown: labsMarkdown(series),
      });
    },
  });
}

function wearablesVega(aggregates: WearableAggregate[]): Record<string, unknown> {
  return {
    $schema: 'https://vega.github.io/schema/vega-lite/v5.json',
    description: 'Wearable aggregates: mean with 10–90 percentile band',
    data: { values: aggregates.map((a) => ({ bucket: a.bucketStart.slice(0, 16), metric: a.metricType, mean: a.mean, p10: a.p10, p50: a.p50, p90: a.p90, missing: a.missingRate })) },
    width: 520,
    height: 220,
    facet: { row: { field: 'metric', type: 'nominal', header: { labelFontSize: 11 } } },
    spec: {
      layer: [
        { mark: { type: 'area', opacity: 0.15 }, encoding: { x: { field: 'bucket', type: 'temporal' }, y: { field: 'p10', type: 'quantitative', title: 'value' }, y2: { field: 'p90', type: 'quantitative' }, color: { field: 'metric', type: 'nominal', legend: null } } },
        { mark: { type: 'line', point: true }, encoding: { x: { field: 'bucket', type: 'temporal' }, y: { field: 'mean', type: 'quantitative', title: 'value' }, color: { field: 'metric', type: 'nominal', legend: null }, tooltip: [{ field: 'bucket', type: 'temporal' }, { field: 'mean', type: 'quantitative' }, { field: 'p50', type: 'quantitative' }, { field: 'missing', type: 'quantitative' }] } },
      ],
    },
    resolve: { scale: { y: 'independent' } },
  };
}

export function wearablesTool(services: CopilotServices) {
  return defineTool({
    name: 'health_query_wearables',
    description:
      'Only for an explicit request for detailed buckets. For comparisons, morning vs evening or associations use health_explore_history, never request hourly rows to compute a summary. Aggregated wearable data (heart rate, HRV, SpO2, CGM glucose, sleep stages, steps, weight…) with mean, standard deviation, P10/P50/P90 and missing-rate per bucket, plus overall summaries and a chart spec. Supports hourly, daily and weekly granularity.',
    parameters: {
      profile_id: { type: 'string', description: 'Profile id. Omit for the active profile.' },
      metrics: { type: 'array', items: { type: 'string', enum: [...WEARABLE_METRIC_TYPES] }, description: `Specific metric types. SDNN and RMSSD are different HRV measures. Omit for the all-history catalog. For private summaries use health_explore_history instead.` },
      granularity: { type: 'string', enum: ['hourly', 'daily', 'weekly'], description: 'Bucket size (default daily).' },
      date_range: { type: 'object', properties: { from: { type: 'string', description: 'ISO date/time' }, to: { type: 'string', description: 'ISO date/time' } }, additionalProperties: false, description: 'Inclusive date range.' },
      include_chart: { type: 'boolean', description: 'Include the Vega-Lite spec (default true).' },
    },
    output: { schema: { type: 'json' }, render },
    async execute(args): Promise<JsonValue> {
      const profile = await resolveProfile(services, args.profile_id);
      const metrics = (args.metrics ?? []) as WearableMetricType[];
      if (!metrics.length) {
        const catalog = await services.vault.wearableInventory?.(profile.profileId) ?? [];
        await auditTool(services, 'health_query_wearables', {}, profile.profileId, { catalog: true });
        return json({ availableMetrics: catalog.map(c=>({metric:c.metric, samples:c.count, latestMonth:c.latest.slice(0,7)})),
          scope:'全部历史，只列指标、样本数和最近月份。缺测并非零值。请按目录使用实际测量方法。' });
      }
      const granularity = args.granularity ?? 'daily';
      const aggregates = await services.vault.queryWearables({ profileId: profile.profileId, metrics, granularity, ...toolRange(args.date_range?.from,args.date_range?.to,true) });
      await auditTool(services, 'health_query_wearables', args, profile.profileId, { buckets: aggregates.length, metrics });
      const summary = metrics.map((metric) => {
        const rows = aggregates.filter((a) => a.metricType === metric);
        const means = rows.map((a) => a.mean);
        const mean = means.length ? means.reduce((s, v) => s + v, 0) / means.length : undefined;
        const sd = mean !== undefined && means.length > 1 ? Math.sqrt(means.reduce((s, v) => s + (v - mean) ** 2, 0) / (means.length - 1)) : undefined;
        const first = rows[0]?.mean;
        const last = rows.at(-1)?.mean;
        return { metric, unit: rows[0]?.unit ?? '', buckets: rows.length, mean, sdBetweenBuckets: sd, avgMissingRate: rows.length ? rows.reduce((s, a) => s + a.missingRate, 0) / rows.length : undefined, changeFirstToLast: first !== undefined && last !== undefined && first !== 0 ? (last - first) / Math.abs(first) : undefined };
      });
      return json({
        profileId: profile.profileId,
        granularity,
        summary,
        buckets: aggregates.map((a) => ({ metric: a.metricType, start: a.bucketStart, end: a.bucketEnd, unit: a.unit, count: a.count, mean: a.mean, stdDev: a.stdDev, p10: a.p10, p50: a.p50, p90: a.p90, missingRate: a.missingRate })),
        ...(args.include_chart === false ? {} : { vegaLite: wearablesVega(aggregates) }),
        markdown: summary.map((s) => `- ${s.metric}: ${s.buckets} 个${granularity === 'hourly' ? '小时' : granularity === 'weekly' ? '周' : '天'}桶，均值 ${s.mean?.toFixed(2) ?? '—'} ${s.unit}，桶间标准差 ${s.sdBetweenBuckets?.toFixed(2) ?? '—'}，缺失率 ${(100 * (s.avgMissingRate ?? 0)).toFixed(0)}%`).join('\n'),
      });
    },
  });
}

export function semanticSearchTool(services: CopilotServices) {
  return defineTool({
    name: 'health_semantic_search',
    description:
      'Search the structured health index, never original PDF text or pages. Use on_date to locate a specific dated report locally. General queries return ranked FHIR snippets, not verbatim report content. Missing or normalized fields never establish what an original says.',
    parameters: {
      profile_id: { type: 'string', description: 'Profile id. Omit for the active profile.' },
      query: { type: 'string', required: true, description: 'Natural-language query in Chinese or English.' },
      on_date: {type:'string',description:'When checking a particular report, use its YYYY-MM-DD record date. Returns only index provenance on this date and the local verification path. Do not retry unrestricted search for PDF wording.'},
      top_k: { type: 'integer', description: 'Maximum hits (default 8, max 50).' },
      source_types: { type: 'array', items: { type: 'string', enum: ['Condition', 'Observation', 'MedicationStatement', 'MedicationRequest', 'AllergyIntolerance', 'Immunization', 'Procedure', 'Encounter', 'DiagnosticReport', 'DocumentReference', 'FamilyMemberHistory'] }, description: 'Restrict to these FHIR resource types.' },
    },
    output: { schema: { type: 'json' }, render },
    async execute(args): Promise<JsonValue> {
      const profile = await resolveProfile(services, args.profile_id);
      const limit=Math.min(Math.max(args.top_k ?? 8, 1), 50);
      if (args.on_date !== undefined) {
        // Date and normalized analyte constrain the SQL query before a result
        // limit. An approximate nearest neighbour is not a document match.
        const day=args.on_date;
        if (!validBand({from:day,to:day}))fail('Use YYYY-MM-DD for on_date.', 'invalid_range');
        const analyte=findAnalyte(args.query);
        const types=args.source_types?.length ? args.source_types : ['Observation','DiagnosticReport','DocumentReference'];
        const filter=analyte?.loinc && types.includes('Observation') ? {codes:[analyte.loinc],codeSystem:'http://loinc.org'} : {};
        const matches=await services.vault.queryFhirResources({profileId:profile.profileId,resourceTypes:types,
          effectiveFrom:day,effectiveTo:day,...filter,limit:limit+1});
        const rows=matches.filter(r=>r.profileId===profile.profileId && r.effectiveDate?.slice(0,10)===day);
        const hits=rows.slice(0,limit).map(r=>({resourceType:r.resourceType,provenanceTier:r.provenanceTier,
          hasSource:!!r.sourceBlobId,userVerified:!!r.userVerified}));
        await auditTool(services,'health_semantic_search',args,profile.profileId,{hits:hits.length});
        return json({format:'lifemesh.index.v1',date:day,
          ...(filter.codes && analyte ? {term:analyte.zh,loinc:analyte.loinc} : {}),hits,more:rows.length>limit,
          evidence:'只查了该记录日的结构化索引，未读取原件。仅按日期、资源类型和可识别的单项编码定位，其他查询文字没有在原件中搜索。规范名不证明原文、采样条件或建议，索引缺项不代表原件没有。请如实告知无法确认，不要用其他近似条目代替。本人可在 LifeMesh 的化验指标点日期旁的「原件」，或在「原件」列表核对 PDF。'});
      }
      const hits = await services.vault.hybridSearch(profile.profileId, args.query, limit);
      const enriched = [];
      for (const hit of hits) {
        const resource = await services.vault.getFhirResource(hit.resourceUid);
        if (!resource || resource.profileId!==profile.profileId || (args.source_types?.length && !args.source_types.includes(resource.resourceType as never))) continue;
        enriched.push({ resourceUid: hit.resourceUid, resourceType: resource.resourceType, title: resource.resourceType === 'Observation' || resource.resourceType === 'Condition' ? codeText(resource.fhirJson) : resource.resourceType, score: Number(hit.score.toFixed(4)), date: resource.effectiveDate?.slice(0, 10), provenanceTier: resource.provenanceTier, userVerified: resource.userVerified, snippet: hit.snippet });
      }
      await auditTool(services, 'health_semantic_search', args, profile.profileId, { hits: enriched.length });
      return json({ profileId: profile.profileId, query: args.query, evidence:'仅为索引相关项，可能含其他日期和无关记录。未读取 PDF 原件，不能断言原件写了什么或遗漏了什么。', hits: enriched, markdown: enriched.map((h) => `- [${h.resourceType} ${h.date ?? ''} · ${h.provenanceTier}] ${h.title} — ${h.snippet} (${h.resourceUid})`).join('\n') || '没有找到相关记录。' });
    },
  });
}
