/** A small vault-only join. No raw observations, patient identifiers, source
 * names or sample timestamps cross the receipt boundary. */
import type { HealthIngestService, HealthVaultService, RecordedSleepInterval, SidecarService, WearableMetricType } from '../contracts/index.ts';
import { calendarSeries, timelineReader, dayClock, historyZone, SEGMENT_BREAK, validBand, type DateBand } from './history.ts';
import { wearableByMetricType } from './terminology.ts';

export const MAIN_SLEEP = 'sleep_main_min';
export const RECORDED_SLEEP = 'sleep_recorded_min';
export const PAIR_MIN_DAYS = 20;
export type PairMetric = WearableMetricType | typeof MAIN_SLEEP;
export interface PairQuery {
  anchor: PairMetric;
  targets: WearableMetricType[];
  period?: Partial<DateBand>;
  lagDays?: number;
  adjustFor?: WearableMetricType;
  adjustTime?: boolean;
  afterSleep?: boolean;
  zone?: string;
}
type Row = { date:string; amount:number; source:string; staged?:boolean; wake?:number };
type JoinedDay = {date:string; x:number; y:number; z?:number};
type PairedServices = {
  vault: Pick<HealthVaultService,'queryWearableSeries'|'isUnlocked'>;
  ingest?: Pick<HealthIngestService,'appleSleepIntervals'>;
  sidecar?: Pick<SidecarService,'call'>;
};

export function pairLabel(key:PairMetric) {
  return key===MAIN_SLEEP ? '主睡眠记录时长' : wearableByMetricType(key)?.zh;
}

// A single boundary is useful when a report or a gap supplies one date.
// Reject empty or malformed bounds instead of widening the request.
function validPeriod(period: Partial<DateBand>) {
  if (!period || typeof period!=='object' || Array.isArray(period)) return false;
  const {from,to} = period;
  if (from===undefined && to===undefined || from===null || to===null) return false;
  return validBand({from:from??to!, to:to??from!});
}

export function validPair(q: PairQuery) {
  return !!q && !!pairLabel(q.anchor) && Array.isArray(q.targets) && q.targets.length>=1 && q.targets.length<=4 &&
    q.targets.every(key=>!!wearableByMetricType(key) && key!==q.anchor) &&
    (q.lagDays===undefined || (Number.isSafeInteger(q.lagDays) && q.lagDays>=0 && q.lagDays<=7)) &&
    (q.adjustTime===undefined || typeof q.adjustTime==='boolean') &&
    (q.afterSleep===undefined || (typeof q.afterSleep==='boolean' && (!q.afterSleep || (q.anchor===MAIN_SLEEP && !q.lagDays)))) &&
    (q.adjustFor===undefined || (!!wearableByMetricType(q.adjustFor) && q.anchor!==q.adjustFor && ((q.lagDays??0)>0 || !q.targets.includes(q.adjustFor)))) &&
    new Set(q.targets).size===q.targets.length && (q.period===undefined || validPeriod(q.period));
}

/** Group intervals by time, never by the outcome being tested. Total recorded
 * sleep is the union of asleep intervals, excluding awake gaps and InBed.
 * Resolve the local calendar date at the END of the episode. */
export function mainSleepByWakeDay(intervals: RecordedSleepInterval[], zone=historyZone()) {
  return sleepByEndDay(intervals,zone,false).rows;
}

/** A nap and the main sleep may end on the same local date. Keep the
 * episode union intact across midnight and DST. An archive is not proof
 * of complete actigraphy, so we report recorded sleep only. */
export function sleepByEndDay(intervals: RecordedSleepInterval[],zone=historyZone(),includeNaps=true) {
  const dayOf=dayClock(zone);
  type Episode = {end:number; asleep:number; sources:Set<string>; staged:boolean};
  const grouped = new Map<string,Episode>();
  let episode: Episode | undefined;
  const close = (e:Episode) => {
    const date=dayOf(new Date(e.end).toISOString());
    const prev=grouped.get(date);
    if(prev && includeNaps) {
      prev.asleep+=e.asleep;
      prev.end=e.end;
      prev.staged ||= e.staged;
      for(const source of e.sources)prev.sources.add(source);
    } else if(!prev || e.asleep>prev.asleep)grouped.set(date,e);
  };
  for (const {start,end,source,staged} of intervals.slice().sort((a,b)=>a.start-b.start || a.end-b.end)) {
    if (!Number.isFinite(start) || !Number.isFinite(end) || start>=end || end-start>86_400_000) continue;
    if (!episode || start-episode.end>90*60_000) {
      if (episode) close(episode);
      episode={end:start,asleep:0,sources:new Set(),staged:false};
    }
    episode.asleep+=Math.max(0,end-Math.max(episode.end,start));
    episode.end=Math.max(episode.end,end);
    episode.sources.add(source);
    episode.staged ||= staged;
  }
  if (episode) close(episode);
  const rows:Row[]=[];
  const skipped=new Set<string>();
  for (const [date,e] of grouped) {
    if (e.sources.size!==1 || e.asleep>86_400_000) {skipped.add(date);continue;}
    rows.push({date,amount:e.asleep/60_000,source:[...e.sources][0]!,staged:e.staged,wake:e.end});
  }
  return {rows,skipped};
}

/** Shared local estimator for already aligned pairs. Never feed personal
 * column labels, dates or identifiers into the numeric sidecar. */
export async function describeRankDays(rows: JoinedDay[],sidecar:PairedServices['sidecar'],
  query:Pick<PairQuery,'adjustFor'|'adjustTime'>={}) {
  const n=rows.length;
  let coefficient:number|null=null;
  let adjusted:number|undefined;
  let contrast:{above:number;below:number;difference:number}|undefined;
  let reason:string|undefined;
  if (n<PAIR_MIN_DAYS) reason='同一来源组合下配对日不足 '+PAIR_MIN_DAYS+' 天';
  else if (new Set(rows.map(r=>r.x)).size<2 || new Set(rows.map(r=>r.y)).size<2) reason='有一个指标没有变化，相关系数无定义';
  else {
    if (!sidecar?.call) throw new Error('本机统计服务尚未就绪。');
    const controls:number[][]=[];
    if (query.adjustFor) controls.push(rows.map(r=>r.z!));
    if (query.adjustTime) controls.push(rows.map(r=>Date.parse(r.date)/86_400_000));
    const constant=!!query.adjustFor && new Set(rows.map(r=>r.z)).size<2;
    const stats=await sidecar.call('research.paired_ranks',{
      x:rows.map(r=>r.x),y:rows.map(r=>r.y),controls,
    },{timeoutMs:180_000});
    if (stats.n!==n || !Number.isFinite(stats.rho) || Math.abs(stats.rho!)>1) throw new Error('本机配对结果无法核对。');
    coefficient=stats.rho;
    if (constant) reason='参照日的调整指标没有变化，无法计算所请求的偏相关';
    else if(controls.length && stats.partial===undefined)reason='调整条件存在完全重合或有效变化不足，无法计算偏相关';
    else adjusted=stats.partial;
    contrast=stats.aboveVsBelow;
  }
  if (adjusted!==undefined && (!Number.isFinite(adjusted) || Math.abs(adjusted)>1))
    throw new Error('本机偏相关结果无法核对。');
  return {days:n,first:rows[0]?.date,last:rows.at(-1)?.date,coefficient,adjusted,contrast,reason};
}

export async function pairedHistory(services:PairedServices, profileId:string, query:PairQuery) {
  if (!validPair(query)) throw new Error('请选择一个参照和一至四个不同的比较指标，检查日期范围。');
  const {vault,sidecar,ingest}=services;
  if (!vault.isUnlocked()) throw new Error('金库已锁定。');
  const zone=query.zone??historyZone();
  const inRange=(r:Row)=>!query.period || ((!query.period.from || r.date>=query.period.from) && (!query.period.to || r.date<=query.period.to));
  const lagDays=query.lagDays??0;
  const clock=dayClock(zone);
  const timeline=timelineReader(vault,profileId);
  const shifted=(date:string)=>new Date(Date.parse(date)+lagDays*86_400_000).toISOString().slice(0,10);
  async function read(metric: PairMetric, after?:Map<string,number>) {
    if (metric===MAIN_SLEEP) {
      if (!ingest?.appleSleepIntervals) throw new Error('当前环境不能读取 Apple 健康的睡眠区间。');
      const rows=mainSleepByWakeDay(await ingest.appleSleepIntervals(profileId),zone).filter(inRange);
      return {rows,skipped:new Set<string>()};
    }
    let samples=await timeline(metric);
    if (after) samples=samples.filter(s=>Date.parse(s.recordedAt)>=(after.get(clock(s.recordedAt))??Infinity));
    const rows:Row[]=[];
    const skipped=new Set<string>();
    for(const d of calendarSeries(samples,metric,zone)) {
      if (d.ambiguous || d.sources.size!==1) { skipped.add(d.date); continue; }
      const row={date:d.date,amount:d.amount,source:[...d.sources][0]!};
      if(inRange(row))rows.push(row);
    }
    return {rows,skipped};
  }
  const anchor=await read(query.anchor);
  const wakes=query.afterSleep?new Map(anchor.rows.map(a=>[a.date,a.wake!])):undefined;
  const control=query.adjustFor?await read(query.adjustFor):undefined;
  const adjust=control?new Map(control.rows.map(r=>[r.date,r])):undefined;
  const describe=(rows:JoinedDay[])=>describeRankDays(rows,sidecar,query);
  const results=[];
  for (const metric of query.targets) {
    const independent=control && metric===query.adjustFor && !wakes ? control : await read(metric,wakes);
    const byDate=new Map(independent.rows.map(r=>[r.date,r]));
    const groups=new Map<string,JoinedDay[]>();
    let overlap=0,conflicts=0,missingControl=0;
    for (const a of anchor.rows) {
      const date=shifted(a.date);
      if (query.period?.to && date>query.period.to) continue;
      if(independent.skipped.has(date)) conflicts++;
      const b=byDate.get(date);
      if (!b) continue;
      overlap++;
      const z=adjust?.get(a.date);
      if(adjust && !z){missingControl++;continue;}
      const key=JSON.stringify([a.source,b.source,z?.source]);
      const pair=groups.get(key)??[];
      pair.push({date,x:a.amount,y:b.amount,z:z?.amount});
      groups.set(key,pair);
    }
    const rows=([...groups.values()].sort((a,b)=>b.length-a.length)[0]??[]).sort((a,b)=>a.date.localeCompare(b.date));
    const combined = await describe(rows);
    // Choose the split on timing only. A gap in both series is different
    // from an unpaired day or an excluded control. Never tune on rho.
    const dates = [...new Set([...anchor.rows, ...independent.rows].map(r=>r.date))].sort();
    let gap: {left:string;right:string;days:number} | undefined;
    for (let i=1;i<dates.length;i++) {
      const left=dates[i-1]!, right=dates[i]!;
      const days=(Date.parse(right)-Date.parse(left))/86_400_000-1;
      if (days>=SEGMENT_BREAK && (!gap || days>gap.days)) gap={left,right,days};
    }
    const interruption=gap && rows.length ? {
      ...gap,
      // The gap spans at least 31 days. Even a 7-day lag cannot cross it.
      before:await describe(rows.filter(r=>r.date<=gap!.left)),
      after:await describe(rows.filter(r=>r.date>=gap!.right)),
    } : undefined;
    results.push({metric,name:pairLabel(metric),unit:wearableByMetricType(metric)?.unit,targetDays:independent.rows.length,
      conflicts,overlap,missingControl,otherSources:overlap-missingControl-rows.length,sourceGroups:groups.size,
      ...combined,interruption});
  }
  if (!vault.isUnlocked()) throw new Error('金库已锁定。');
  const stages=[query.anchor,...query.targets,query.adjustFor].some(v=>v?.startsWith('sleep_stage_'));
  return {format:'lifemesh.paired.v1' as const,zone,...(stages?{stageCalendar:'episode_end' as const}:{}),anchor:query.anchor,label:pairLabel(query.anchor),
    period:query.period?{from:query.period.from,to:query.period.to}:undefined,lagDays,afterSleep:!!query.afterSleep,
    adjustTime:!!query.adjustTime,adjustFor:query.adjustFor,controlName:query.adjustFor?pairLabel(query.adjustFor):undefined,
    anchorDays:anchor.rows.length,unstagedDays:anchor.rows.filter(r=>r.staged===false).length,results};
}
export type PairSummary=Awaited<ReturnType<typeof pairedHistory>>;
