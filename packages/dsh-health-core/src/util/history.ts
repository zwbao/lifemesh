/** Local descriptive statistics. Model-facing projections contain no raw rows or source names. */
import type { HealthVaultService, WearableMetricType, WearableSeriesPoint, LabTrendSeries } from '../contracts/index.ts';
import { analyteByLoinc, wearableByMetricType } from './terminology.ts';

export function quantile(sorted: number[], q: number): number {
  if (!sorted.length) return Number.NaN;
  const position = (sorted.length - 1) * q;
  const low = Math.floor(position);
  const high = Math.ceil(position);
  return sorted[low]! + (sorted[high]! - sorted[low]!) * (position - low);
}

export interface DateBand { from: string; to: string }
export interface HistoryQuery {
  /** Only the authenticated records view requests daily plotting points. Never part of a model response. */
  localTrace?: boolean;
  metrics?: WearableMetricType[];
  periods?: DateBand[];
  grouping?: 'segments' | 'years' | 'edges';
  zone?: string;
  /** Only for discrete measurements with requested comparison periods. */
  splitDay?: boolean;
  /** Select the last verified result of this LOINC code as the index date. */
  beforeLab?:string;
  includeLabs?: boolean;
  includeWearables?: boolean;
}
interface Day {
  date: string;
  amount: number;
  count: number;
  sources: Set<string>;
  ambiguous: boolean;
}
const dayMs = 86_400_000;
export const SEGMENT_BREAK = 31;
const daysApart = (a: string, b: string) => Math.round((Date.parse(b) - Date.parse(a)) / dayMs);
const rounded = (n: number) => Number(n.toFixed(3));
export const historyZone = () => Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC';

export function validBand(band: DateBand): boolean {
  const date = (s: string) => typeof s === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(s)
    && Number.isFinite(Date.parse(s)) && new Date(s).toISOString().startsWith(s);
  return !!band && date(band.from) && date(band.to) && band.from <= band.to;
}

/** Calendar of the viewing device (or an explicit IANA zone), independent of SQL's UTC dates. */
export function dayClock(timeZone: string) {
  const fmt = new Intl.DateTimeFormat('sv-SE', { timeZone, year: 'numeric', month: '2-digit', day: '2-digit' });
  return (iso: string) => fmt.format(Date.parse(iso));
}
export function additiveMetric(metric: WearableMetricType) {
  return metric === 'steps' || metric === 'active_kcal' || metric.startsWith('sleep_stage_');
}

const sleepStages:WearableMetricType[]=['sleep_stage_deep_min','sleep_stage_light_min','sleep_stage_rem_min','sleep_stage_awake_min'];
type DailySample=WearableSeriesPoint & {calendarAt?:string;conflict?:boolean};

/** Preserve actual timestamps. Assign contiguous recorded sleep stages from
 * the same source to the local day their episode ended. Otherwise the same
 * duration recorded on opposite sides of midnight can become a double and
 * a missing night. No assumption of zero when a stage was not reported. */
export function timelineReader(vault:Pick<HealthVaultService,'queryWearableSeries'>,profileId:string) {
  type Interval={start:number;end:number;sample:DailySample;metric:WearableMetricType};
  let stages:Promise<Map<WearableMetricType,DailySample[]>>|undefined;
  async function load() {
    const grouped=new Map<string,Interval[]>();
    const aligned=new Map<WearableMetricType,DailySample[]>();
    for(const metric of sleepStages) {
      const series:DailySample[]=[];
      aligned.set(metric,series);
      for(const raw of await vault.queryWearableSeries({profileId,metricType:metric,granularity:'raw'})){
        const sample:DailySample={...raw};
        series.push(sample);
        if (!sample.windowSeconds || sample.windowSeconds<=0) continue;
        const start=Date.parse(raw.recordedAt),end=start+sample.windowSeconds*1000;
        const rows=grouped.get(raw.sourceDevice)??[];
        rows.push({start,end,sample,metric});
        grouped.set(raw.sourceDevice,rows);
      }
    }
    for(const intervals of grouped.values()) {
      intervals.sort((a,b)=>a.start-b.start || a.end-b.end);
      let group:Interval[]=[],until=-Infinity,conflict=false;
      const assign=()=>{
        if (!group.length)return;
        const stamp=new Date(until).toISOString();
        for(const part of group){
          part.sample.calendarAt=stamp;
          if(conflict || until-group[0]!.start>dayMs)part.sample.conflict=true;
        }
      };
      for(const row of intervals) {
        if(row.start-until>90*60000) {assign();group=[];conflict=false;}
        if(row.start<until)conflict=true;
        group.push(row);until=Math.max(until,row.end);
      }
      assign();
    }
    return aligned;
  }
  return async(metric:WearableMetricType,range?:{dateFrom?:string;dateTo?:string}):Promise<DailySample[]>=>{
    if(!sleepStages.includes(metric))return vault.queryWearableSeries({profileId,metricType:metric,granularity:'raw',...range});
    const rows=(await (stages??=load())).get(metric)??[];
    if(!range)return rows;
    return rows.filter(s=>{
      const t=s.calendarAt??s.recordedAt;
      return (!range.dateFrom||t>=range.dateFrom) && (!range.dateTo||t<range.dateTo);
    });
  };
}

/** Read chronologically sorted, de-duplicated vault samples. A sum is never a sample mean.
 * Conflicting/overlapping intervals and multi-source sums are set aside, not filled with zero.
 * Interval sums use the start day except for aligned sleep stages. Recorded amounts do not establish complete wear time. */
export function calendarSeries(samples: DailySample[], metric: WearableMetricType, zone = historyZone()) {
  const dayOf = dayClock(zone);
  const sum = additiveMetric(metric);
  const unit = samples[0]?.unit;
  const grouped = new Map<string, { values: number[]; sources: Set<string>; ambiguous: boolean }>();
  let until = -Infinity;
  let previous = '';
  for (const r of samples) {
    if (!Number.isFinite(r.valueNum)) continue;
    const date = dayOf(r.calendarAt??r.recordedAt);
    let d = grouped.get(date);
    if (!d) {
      d = { values: [], sources: new Set(), ambiguous: false };
      grouped.set(date, d);
    }
    d.sources.add(r.sourceDevice);
    d.values.push(r.valueNum);
    if (r.conflict || r.unit !== unit) d.ambiguous = true;
    if (sum) {
      const start = Date.parse(r.recordedAt);
      if (d.sources.size > 1) d.ambiguous = true;
      if (start < until) {
        d.ambiguous = true;
        if (previous) grouped.get(previous)!.ambiguous = true;
      }
      const end = start + Math.max(0, r.windowSeconds ?? 0) * 1000;
      if (end >= until) { until = end; previous = date; }
    }
  }
  const days: Day[] = [];
  for (const [date,d] of grouped) {
    const amount = sum ? d.values.reduce((a,b) => a + b, 0) : quantile(d.values.sort((a,b) => a-b), .5);
    days.push({ date, amount, count: d.values.length, sources: d.sources, ambiguous: d.ambiguous });
  }
  return metric.startsWith('sleep_stage_')?days.sort((a,b)=>a.date.localeCompare(b.date)):days;
}

function bands(days: Day[], grouping: HistoryQuery['grouping']) {
  if (grouping === 'years') return [...new Set(days.map(d => d.date.slice(0,4)))]
    .map(y => ({ from:y+'-01-01', to:y+'-12-31' }));
  const spans: DateBand[] = [];
  for (const {date} of days) {
    const tail = spans.at(-1);
    if (!tail || daysApart(tail.to, date) > SEGMENT_BREAK) spans.push({from: date, to: date});
    else tail.to = date;
  }
  return spans;
}
function summarize(days: Day[], band: DateBand, minDays: number) {
  const window = days.filter(d => d.date >= band.from && d.date <= band.to);
  const ok = window.filter(d => !d.ambiguous);
  const values = ok.map(d => d.amount).sort((a,b) => a-b);
  const n = ok.length;
  const span = daysApart(band.from, band.to) + 1;
  const basic = { ...band, observedDays:n, span, coveragePct:rounded(100*n/span), excludedDays:window.length - n,
    first:ok[0]?.date, last:ok.at(-1)?.date, sources:new Set(ok.flatMap(d => [...d.sources])).size };
  if (n < minDays) return { ...basic, stats: null };
  const [q1, q2, q3] = [.25,.5,.75].map(q => quantile(values, q)) as [number,number,number];
  return {...basic, stats:{median:rounded(q2),q1:rounded(q1),q3:rounded(q3),iqr:rounded(q3-q1)}};
}
type WindowStats = ReturnType<typeof summarize>;

function compare(days: Day[], ranges: DateBand[], minDays: number) {
  const periods = ranges.map(b => summarize(days,b,minDays));
  const qualifying = periods.filter(x => x.stats && x.observedDays >= minDays);
  const a = qualifying[0], b = qualifying.at(-1);
  // Index both operands; a missing period can never be read as a zero.
  const comparable = !!a?.stats && !!b?.stats && a !== b && a.to < b.from;
  let difference: {fromIndex:number;toIndex:number;delta:number;sourceSetChanged:boolean;sharedSources:number;betweenDays:number;betweenRecorded:number} | null = null;
  if (comparable && a?.stats && b?.stats) {
    const keys=(p: WindowStats)=>new Set(days.filter(d=>!d.ambiguous && d.date>=p.from && d.date<=p.to).flatMap(d=>[...d.sources]));
    const x=keys(a), y=keys(b);
    difference={fromIndex:periods.indexOf(a),toIndex:periods.indexOf(b),delta:rounded(b.stats.median-a.stats.median),
      sharedSources:[...x].filter(k=>y.has(k)).length,sourceSetChanged:x.size!==y.size || [...x].some(k=>!y.has(k)),
      betweenRecorded:days.filter(d=>!d.ambiguous && d.date>a.to && d.date<b.from).length, betweenDays:daysApart(a.to,b.from)-1};
  }
  return {periods, difference};
}

const shift = (date: string, n: number) => new Date(Date.parse(date)+n*dayMs).toISOString().slice(0,10);
/**
 * Gaps over inclusive day labels. The query's upper bound is exclusive.
 * The first/last observations bound an open-ended archive. No inference
 * is made about coverage outside those observations in that case.
 */
export function calendarGaps(points: readonly { date:string }[], start?:string, until?:string) {
  const dates=points.map(p=>p.date).filter(day=>(!start||day>=start)&&(!until||day<until));
  const from=start??dates[0];
  const end=until??(dates.length?shift(dates.at(-1)!,1):undefined);
  const gaps:{ from:string|null; to:string|null; first:string; last:string; missing:number }[]=[];
  if(!from || !end || from>=end)return gaps;
  let current=from;
  let previous:string|null=null;
  for (const day of [...dates,end]) {
    if(day>current)gaps.push({from:previous,to:day===end?null:day,first:current,last:shift(day,-1),missing:daysApart(current,day)});
    current=shift(day,1);
    previous=day;
  }
  return gaps;
}

/**
 * Sensitivity check only for two specified periods. Use one unambiguous
 * source label that covers at least half of each range, not a source picked
 * by looking at the magnitude or direction of the change. Never emit keys.
 */
export function sameSourceComparison(rows: readonly {date:string;amount:number;source:string}[], ranges:DateBand[]) {
  if(ranges.length!==2)return undefined;
  const sets=ranges.map(({from,to})=>{
    const buckets=new Map<string,number[]>();
    for(const row of rows)if(row.date>=from && row.date<=to){
      let values=buckets.get(row.source);
      if(!values)buckets.set(row.source,values=[]);
      values.push(row.amount);
    }
    return {buckets,min:Math.max(14,Math.ceil((daysApart(from,to)+1)/2))};
  });
  const labels=new Set(sets.flatMap(s=>[...s.buckets.keys()]));
  if(labels.size<=1)return undefined;
  const eligible=[...labels].filter(source=>source.trim() && !/^(?:unknown|unspecified|未标注|未知)$/i.test(source)
    && sets.every(({buckets,min})=>(buckets.get(source)?.length??0)>=min));
  if(eligible.length!==1)return undefined;
  return sets.map(({buckets})=>{
    const values=buckets.get(eligible[0]!)!.sort((a,b)=>a-b);
    return {valid:values.length,median:rounded(quantile(values,.5))};
  });
}

/** A common anchor for a set of requested channels, never for a different
 * channel merely because it was imported later. Keep excluded dates in
 * the time base. A sleep stage belongs to the end day of its episode.
 * The inventory covers ordinary channels without a second series scan. */
export async function latestDeviceWindows(
  vault: Pick<HealthVaultService, 'wearableInventory'|'queryWearableSeries'>,
  profileId: string, metrics: WearableMetricType[], days: number,
  zone=historyZone(), now=new Date(),
) {
  const day = dayClock(zone);
  const ceiling = day(now.toISOString());
  const read = timelineReader(vault, profileId);
  let end = '';
  for (const entry of await vault.wearableInventory?.(profileId) ?? []) {
    if (!metrics.includes(entry.metric) || !Number.isFinite(Date.parse(entry.latest))) continue;
    const date = day(entry.latest);
    if (sleepStages.includes(entry.metric) || date>ceiling) {
      for (const point of await read(entry.metric)) {
        const recorded = day(point.calendarAt ?? point.recordedAt);
        if (recorded<=ceiling && recorded>end) end = recorded;
      }
    } else if (date>end) end = date;
  }
  return end ? adjacentThrough(days, end) : null;
}

export function adjacentWindows(n: number, zone=historyZone(), today=new Date()) {
  return adjacentThrough(n,dayClock(zone)(today.toISOString()));
}

export function adjacentThrough(n: number, end: string) {
  if (!Number.isInteger(n) || n<7 || n>366 || !validBand({from:end,to:end})) throw new RangeError('Choose 7 to 366 calendar days and an end date.');
  return [{from:shift(end,1-2*n),to:shift(end,-n)}, {from:shift(end,1-n),to:end}];
}

/** Divide by local wall-clock time, including the two occurrences of a
 * repeated hour. Never apportion an interval sum by its start time. */
function byTimeOfDay(samples: WearableSeriesPoint[], metric: WearableMetricType, ranges: DateBand[], zone=historyZone()) {
  if (additiveMetric(metric)) return;
  const clock=new Intl.DateTimeFormat('en-GB',{timeZone:zone,hourCycle:'h23',hour:'2-digit'});
  const parts:Record<'morning'|'evening'|'other',WearableSeriesPoint[]>={morning:[],evening:[],other:[]};
  for (const row of samples) {
    const hour=Number(clock.format(Date.parse(row.recordedAt)));
    const key=hour>=17?'evening':hour>=5 && hour<12?'morning':'other';
    parts[key].push(row);
  }
  return (['morning','evening','other'] as const).map(key=>{
    const days=calendarSeries(parts[key],metric,zone);
    return {key,periods:ranges.map(r=>summarize(days,r,7))};
  });
}

// A pre-specified comparison on the same calendar for every channel.
// Compare the last block against both the first and the adjacent block.
// Neither the date cut nor the eligibility check uses the observed values.
function alignedCheck(days: Day[], end: string) {
  const start=shift(end,-111);
  const seen=new Set(days.filter(d=>!d.ambiguous && d.date>=start && d.date<=end).flatMap(d=>[...d.sources]));
  if (seen.size!==1 || ![...seen][0]?.trim()) return;
  const windows=[0,1,2,3].map(i=>summarize(days,{from:shift(start,28*i),to:shift(start,28*i+27)},23));
  if (windows.some(w=>!w.stats)) return;
  const values=windows.map(w=>w.stats!.median);
  const long=rounded(values[3]!-values[0]!);
  const short=rounded(values[3]!-values[2]!);
  return {windows,long,short,reversed:long*short<0};
}

// Two fixed, fully pre-event windows. Exclude the event day, all
// post-event data and mixed-source comparisons. Only coarse dates leave
// the device. A single index date is not a correlation experiment.
function preceding(days:Day[],date:string) {
  const start=shift(date,-56);
  const seen=new Set(days.filter(d=>!d.ambiguous && d.date>=start && d.date<date).flatMap(d=>[...d.sources]));
  if(seen.size!==1 || ![...seen][0]?.trim())return;
  const periods=[0,1].map(i=>summarize(days,{from:shift(start,28*i),to:shift(start,28*i+27)},20));
  if(periods.some(p=>!p.stats))return;
  return periods.map(p=>({n:p.observedDays,median:p.stats!.median}));
}

// Both views use the same ordered, conflict-free days. Keep actual dates, not
// synthetic month ends or monthly averages, so the user can open the source day.
function localReadings(days: Day[]) {
  const point = ({date, amount}: Day) => ({date, amount});
  const months = new Map<string, Day>();
  for (const day of days) months.set(day.date.slice(0, 7), day);
  return {trace: days.slice(-56).map(point), monthlyReadings: [...months.values()].slice(-120).map(point)};
}

export function describeMetric(metric: WearableMetricType, samples: WearableSeriesPoint[], query: HistoryQuery, alignedEnd?: string, indexDay?:string) {
  const def = wearableByMetricType(metric)!;
  const days = calendarSeries(samples,metric,query.zone);
  const usable = days.filter(d=>!d.ambiguous);
  const segments = bands(usable, query.grouping);
  const tooMany = segments.length > 6;
  const candidates = segments.filter(s=>daysApart(s.from,s.to) >= 6);
  const focus = candidates.length > 6 ? [candidates[0]!, ...candidates.slice(-5)] : candidates;
  let selected = query.periods ?? (tooMany ? focus : segments);
  let edgeWindow = false;
  // Use the latest continuous block for a within-period check. Do not
  // search for the cut point that gives the largest change.
  const tail = segments.at(-1);
  const edgeBands = tail && daysApart(tail.from,tail.to) >= 55
    ? [{from:tail.from,to:shift(tail.from,27)}, {from:shift(tail.to,-27),to:tail.to}] : undefined;
  if (!query.periods && tail && (query.grouping === 'edges' ||
      (query.grouping !== 'years' && candidates.length === 1)) && daysApart(tail.from,tail.to)>=55) {
    selected=edgeBands!;
    edgeWindow = true;
  } else if (!query.periods && query.grouping === 'edges') {
    selected = tail ? [tail] : [];
  }
  const {periods,difference} = compare(days,selected,7);
  const sparse = (p: WindowStats) => p.coveragePct<50 || p.excludedDays>p.observedDays || p.observedDays<14;
  const limited = !!difference && [difference.fromIndex,difference.toIndex].some(i=>sparse(periods[i]!));
  const conflicts = additiveMetric(metric) && (query.periods
    ? periods.some(p=>p.excludedDays>p.observedDays)
    : days.length - usable.length > usable.length);
  const mixedSum = (d:typeof difference) => !!d && additiveMetric(metric) && (d.sourceSetChanged || d.sharedSources!==1);
  const mixed = mixedSum(difference);
  // Provide a local within-segment comparison without a second raw scan.
  const recent = !edgeWindow && !query.periods && query.grouping !== 'years' && edgeBands && !conflicts
    ? compare(days,edgeBands,7) : undefined;
  const recentCheck = recent?.difference && !mixedSum(recent.difference) && !recent.periods.some(sparse) ? recent : undefined;
  const aligned = alignedEnd && !query.periods && (!query.grouping || query.grouping==='segments') ? alignedCheck(days,alignedEnd) : undefined;
  // An apparent large change after exclusions can be a sampling artifact.
  // Show the source coverage but do not promote its difference as a trend.
  return {
    ...(query.localTrace ? localReadings(usable) : {}),
    metric, name:def.zh, unit:def.unit, method:additiveMetric(metric)?'recorded_sum':'daily_median',
    first:days[0]?.date, last:days.at(-1)?.date, sampleCount:samples.length, days:days.length, excludedDays:days.length-usable.length,
    segmentCount:segments.length, partial:!query.periods && tooMany && selected.length<segments.length,
    edgeWindow, periods, recentCheck, aligned, mixed,
    sameSource:query.periods && !conflicts && !limited && difference?.sourceSetChanged
      ? sameSourceComparison(usable.filter(d=>d.sources.size===1).map(d=>({
          date:d.date,amount:d.amount,source:[...d.sources][0]!,
        })),query.periods) : undefined,
    prior:indexDay?preceding(days,indexDay):undefined,
    byTime:query.splitDay && query.periods ? byTimeOfDay(samples,metric,selected,query.zone) : undefined,
    limited:limited || conflicts || mixed,
    difference:limited || conflicts || mixed ? null : difference,
  };
}

export type MetricSummary = ReturnType<typeof describeMetric>;
function describeLab(s: LabTrendSeries) {
  const verified = !s.unitUnverified && !!s.loincCode && analyteByLoinc(s.loincCode)?.siUnit === s.unitUcum;
  const dates = new Set(s.points.map(p => p.observedAt.slice(0,10)));
  const points = s.points.filter(p=>Number.isFinite(p.valueNumeric) && p.unitUcum===s.unitUcum)
    .sort((a,b)=>a.observedAt.localeCompare(b.observedAt));
  const first=points[0], last=points.at(-1);
  const eligible = !!(verified && first && last && first.observedAt.slice(0,10) < last.observedAt.slice(0,10));
  const ordered = eligible && points.length===dates.size;
  const direction=ordered && points.length>=3 ? points.slice(1).map((p,i)=>Math.sign(p.valueNumeric!-points[i]!.valueNumeric!)) : [];
  const pattern=!direction.length ? undefined :
    direction.every(n=>n===1)?'逐次升高':direction.every(n=>n===-1)?'逐次降低':
    direction.every(n=>!n)?'未变化':direction.includes(1)&&direction.includes(-1)?'有升有降':'部分相同';
  const flagged=ordered?points.filter(p=>p.interpretationFlag && !['N','NEG'].includes(p.interpretationFlag)):null;
  return { code: verified?s.loincCode:undefined, name:verified?analyteByLoinc(s.loincCode)?.zh:undefined,
    pattern,referenceSource:s.referenceSource,
    printedRanges:points.filter(p=>p.refRangeLow!=null || p.refRangeHigh!=null).length,
    flagCount:flagged?.length, lastFlag:ordered?last?.interpretationFlag:undefined,
    days:dates.size, first:first?.observedAt.slice(0,7), last:last?.observedAt.slice(0,7),
    ...(eligible?{change:rounded(last!.valueNumeric!-first!.valueNumeric!),unit:analyteByLoinc(s.loincCode)!.siUnit}:{}),
  };
}

export async function exploreHistory(vault: Pick<HealthVaultService,'wearableInventory'|'queryWearableSeries'|'queryLabsTrend'>, profileId: string, q: HistoryQuery = {}) {
  const zone = q.zone ?? historyZone();
  dayClock(zone);
  if(q.periods && (!q.periods.length || q.periods.length>4 || !q.periods.every(validBand)
    || q.periods.some((p,i)=> i>0 && p.from<=q.periods![i-1]!.to))) throw new Error('Choose 1–4 ordered non-overlapping calendar ranges (YYYY-MM-DD, inclusive).');
  if (q.splitDay && !q.periods) throw new Error('Time of day requires explicit comparison bands.');
  const inventory = q.includeWearables===false ? [] : (await vault.wearableInventory?.(profileId) ?? []);
  const types = q.includeWearables===false ? [] : q.metrics?.length ? [...new Set(q.metrics)] : inventory.map(s=>s.metric);
  const local=dayClock(zone);
  const alignedEnd=inventory.filter(x=>types.includes(x.metric) && Number.isFinite(Date.parse(x.latest))).map(x=>local(x.latest)).sort().at(-1);
  const series = q.includeLabs===false?[]:await vault.queryLabsTrend({profileId});
  const labs = series.map(describeLab);
  const anchors=!q.periods && !q.grouping && types.length?series.flatMap((s,i)=>
    labs[i]?.code && (!q.beforeLab || labs[i]?.code===q.beforeLab)?s.points.flatMap(p=>{
      const date=p.observedAt.slice(0,10);
      return Number.isFinite(p.valueNumeric) && validBand({from:date,to:date})?[{date,code:labs[i]!.code}]:[];
    }):[]):[];
  const indexDay=anchors.map(a=>a.date).sort().at(-1);
  const indexEvent=indexDay?{month:indexDay.slice(0,7),
    codes:[...new Set(anchors.filter(a=>a.date===indexDay).map(a=>a.code!))].slice(0,12)}:undefined;
  const measures: MetricSummary[] = [];
  const read=timelineReader(vault,profileId);
  for(const metric of types) {
    if (!wearableByMetricType(metric)) throw new Error('Unknown wearable metric');
    const rows = await read(metric);
    measures.push(describeMetric(metric,rows,{...q,zone},alignedEnd,indexDay));
  }
  const pairs = measures.flatMap(m=>{
    const def=wearableByMetricType(m.metric);
    if(!def?.loinc || !m.days)return [];
    const lab=series.find(s=>!s.unitUnverified && s.loincCode===def.loinc && s.unitUcum===def.unit);
    if(!lab)return [];
    const months=[...new Set(lab.points.map(p=>p.observedAt.slice(0,7)))].sort();
    return [{metric:m.metric,loinc:def.loinc,labDates:new Set(lab.points.map(p=>p.observedAt.slice(0,10))).size,firstLabMonth:months[0],lastLabMonth:months.at(-1),wearableDays:m.days}];
  });
  return {format:'lifemesh.history.v1',zone,indexEvent,requestedIndex:!!q.beforeLab,allChannels:!q.metrics?.length,grouping:q.periods?'custom':q.grouping??'segments',measures,pairs,
    labs:{series:series.length,days:new Set(series.flatMap(s=>s.points.map(p=>p.observedAt.slice(0,10)))).size,
      months:[...new Set(series.flatMap(s=>s.points.map(p=>p.observedAt.slice(0,7))))].sort().slice(-12),
      latestOnly:labs.filter(l=>l.code && l.days===1 && l.lastFlag && l.flagCount).slice(0,8),
      changes:labs.filter(l=>l.change!==undefined).slice(0,12)}};
}
export type HistorySummary = Awaited<ReturnType<typeof exploreHistory>>;
