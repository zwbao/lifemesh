/** One calculation for local reading and the model-facing aggregate.
 * The return type of summarizeDays deliberately has no per-day data. */
import type { HealthIngestService, HealthVaultService, WearableMetricType } from '../contracts/index.ts';
import { sameSourceComparison, adjacentThrough, dayClock, calendarSeries, timelineReader, historyZone, additiveMetric, validBand, quantile, type DateBand } from './history.ts';
import { MAIN_SLEEP, RECORDED_SLEEP, sleepByEndDay } from './paired-history.ts';
import { wearableByMetricType } from './terminology.ts';

export type DailyMetric=WearableMetricType|typeof RECORDED_SLEEP|typeof MAIN_SLEEP;
export interface DailyQuery {
  metric: DailyMetric;
  below?: number;
  at_least?: number;
  /** Only disclose a length histogram when specifically requested. */
  consecutive?: boolean;
}
type Services={
  vault: Pick<HealthVaultService,'isUnlocked'|'queryWearableSeries'>;
  ingest?: Pick<HealthIngestService,'appleSleepIntervals'>;
};

export function validDaily(q:DailyQuery) {
  if(!q || (q.metric!==RECORDED_SLEEP && q.metric!==MAIN_SLEEP && !wearableByMetricType(q.metric))
    || (q.below!==undefined && q.at_least!==undefined))return false;
  const bound=q.below!==undefined?q.below:q.at_least;
  if(q.consecutive!==undefined && typeof q.consecutive!=='boolean')return false;
  if(bound===undefined)return !q.consecutive;
  return Number.isFinite(bound) && (q.metric===MAIN_SLEEP || q.metric===RECORDED_SLEEP ?
    bound>=0 && bound<=1440 : Math.abs(bound)<=10_000_000);
}

/** Local-only. Aggregate days within a single source. Keep ambiguous days
 * distinct from unrecorded days. Never expose the source keys themselves. */
export async function readDailySeries(services:Services,profileId:string,metric:DailyMetric,zone=historyZone()){
  if (!services.vault.isUnlocked())throw new Error('金库已锁定。');
  if (metric===RECORDED_SLEEP || metric===MAIN_SLEEP) {
    if (!services.ingest?.appleSleepIntervals) throw new Error('本机睡眠区间暂不可用。');
    const intervals=await services.ingest.appleSleepIntervals(profileId);
    if (!services.vault.isUnlocked())throw new Error('金库已锁定。');
    const {rows,skipped}=sleepByEndDay(intervals,zone,metric===RECORDED_SLEEP);
    return {metric,zone,name:metric===MAIN_SLEEP?'主睡眠时长':'已记录睡眠时长（含补觉）',
      unit:'min',method:metric===MAIN_SLEEP?'longest':'all_sleep',rows,skipped} as const;
  }
  const def=wearableByMetricType(metric);
  if(!def)throw new Error('无法识别指标。');
  const raw=await timelineReader(services.vault,profileId)(metric);
  if (!services.vault.isUnlocked())throw new Error('金库已锁定。');
  const rows:{date:string;amount:number;source:string}[]=[];
  const skipped=new Set<string>();
  for(const day of calendarSeries(raw,metric,zone)){
    if(day.ambiguous || day.sources.size!==1){skipped.add(day.date);continue;}
    rows.push({date:day.date,amount:day.amount,source:[...day.sources][0]!});
  }
  return {metric,zone,name:def.zh,unit:def.unit,method:additiveMetric(metric)?'recorded_sum':'median',rows,skipped} as const;
}

export type DailySeries=Awaited<ReturnType<typeof readDailySeries>>;

// With strictly increasing local day labels, day number minus ordinal is
// constant within each uninterrupted run. Missing or excluded days break it.
function runHistogram(hits: {date:string}[]) {
  const runs=new Map<number,number>();
  const lengths=new Map<number,number>();
  hits.map(h=>h.date).sort().forEach((date,i)=>{
    const id=Date.parse(date)/86400000-i;
    runs.set(id,(runs.get(id)??0)+1);
  });
  for(const n of runs.values())lengths.set(n,(lengths.get(n)??0)+1);
  return [...lengths].sort(([a],[b])=>a-b).map(([days,count])=>({days,count}));
}

export function summarizeDays(series:DailySeries, query:DailyQuery, bands:DateBand[]) {
  if(!validDaily(query) || query.metric!==series.metric || !bands.length || bands.length>4 ||
     !bands.every(validBand) || bands.some((b,i)=>i>0 && b.from<=bands[i-1]!.to))throw new Error('日值范围不合法。');
  const {metric,unit,name,zone,method}=series;
  const seen=new Set<string>();
  const ranges=bands.map(({from,to})=>{
    const inRange=(s:string)=>s>=from && s<=to;
    const days=series.rows.filter(r=>inRange(r.date));
    const values=days.map(d=>d.amount).sort((a,b)=>a-b);
    const sources=new Set(days.map(d=>d.source));
    for(const s of sources)seen.add(s);
    const eligible=values.length>=7 && sources.size===1;
    const excluded=[...series.skipped].filter(inRange).length;
    const span=1+(Date.parse(to)-Date.parse(from))/86400000;
    const hits=query.below!==undefined?days.filter(v=>v.amount<query.below!):
      query.at_least!==undefined?days.filter(v=>v.amount>=query.at_least!):undefined;
    const runs=eligible && query.consecutive && hits ? runHistogram(hits) : undefined;
    return {from,to,span,valid:days.length,excluded,unrecorded:span-days.length-excluded,sourceCount:sources.size,
      stats:eligible ? {median:Number(quantile(values,.5).toFixed(3)),matching:hits?.length,runs} : null};
  });
  return {format:'lifemesh.daily.v1' as const,metric,unit,name,zone,method,
    below:query.below,atLeast:query.at_least,ranges,differentSources:seen.size>1,
    sameSource:seen.size>1 && query.below===undefined && query.at_least===undefined ?
      sameSourceComparison(series.rows,bands) : undefined};
}
export type DailySummary=ReturnType<typeof summarizeDays>;

/** A historical archive can end months before today. If the last day is
 * ambiguous it still anchors the window and is reported as excluded. */
export function latestDailySummary(series: DailySeries, days=30, query: DailyQuery={metric:series.metric}, now=new Date()) {
  const ceiling=dayClock(series.zone)(now.toISOString());
  let end='';
  for (const row of series.rows) if (row.date<=ceiling && row.date>end) end=row.date;
  for (const date of series.skipped) if (date<=ceiling && date>end) end=date;
  return end ? summarizeDays(series,query,adjacentThrough(days,end)) : null;
}
