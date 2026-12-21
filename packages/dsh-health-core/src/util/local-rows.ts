/** An ephemeral device-only view. Preparing it never queries the archive.
 * All values, including dates of individual events, stay on the local UI path. */
import type { LocalRowsPlan } from '../contracts/services.ts';
import { readDailySeries } from './daily-summary.ts';
import { historyZone, validBand } from './history.ts';
import { wearableByMetricType } from './terminology.ts';

export function validLocalRows(plan:LocalRowsPlan):boolean {
  return !!plan && Array.isArray(plan.metrics) && plan.metrics.length>=1 && plan.metrics.length<=4 &&
    new Set(plan.metrics).size===plan.metrics.length &&
    plan.metrics.every(m=>typeof m==='string' && !!wearableByMetricType(m)) &&
    ['highest','lowest','latest'].includes(plan.order) &&
    Number.isInteger(plan.limit) && plan.limit>=1 && plan.limit<=20 &&
    Array.isArray(plan.periods) && plan.periods.length>=1 && plan.periods.length<=4 &&
    plan.periods.every((p,i)=>validBand(p) && (!i || p.from>plan.periods[i-1]!.to));
}

/** Only the local facade calls this, after a user gesture. Do not export
 * via a model tool. Missing or ambiguous companion days are never imputed. */
export async function localRows(
  services:Parameters<typeof readDailySeries>[0], profileId:string, plan:LocalRowsPlan,
  stillCurrent:()=>boolean, zone=historyZone(),
) {
  if (!validLocalRows(plan)) throw new Error('请检查指标、排序和日期。');
  const check=()=>{
    if (!services.vault.isUnlocked() || !stillCurrent()) throw new Error('当前查询已失效。');
  };
  const series=[];
  for (const metric of plan.metrics) {
    check();
    const data=await readDailySeries(services,profileId,metric,zone);
    check();
    series.push(data);
  }
  const main=series[0]!;
  const lookup=series.map(d=>new Map(d.rows.map(r=>[r.date,r.amount])));
  return {
    zone,order:plan.order,limit:plan.limit,
    columns:series.map(({metric,name,unit,method})=>({metric,name,unit,method})),
    periods:plan.periods.map(({from,to})=>{
      const within=(date:string)=>date>=from && date<=to;
      const candidates=main.rows.filter(r=>within(r.date));
      const rows=candidates.sort((a,b)=>
        (plan.order==='latest'?0:plan.order==='highest'?b.amount-a.amount:a.amount-b.amount)
        || b.date.localeCompare(a.date)).slice(0,plan.limit).map(({date})=>({
          date,values:lookup.map(column=>column.get(date)??null),
        }));
      return {from,to,valid:candidates.length,skipped:[...main.skipped].filter(within).length,rows};
    }),
  };
}
