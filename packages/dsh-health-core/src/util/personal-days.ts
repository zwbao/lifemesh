import { z } from 'zod';
import type { PersonalChange, PersonalSheet, SidecarService } from '../contracts/index.ts';
import { describeRankDays, PAIR_MIN_DAYS } from './paired-history.ts';
import { quantile, validBand } from './history.ts';

const day=z.string().refine(s=>validBand({from:s,to:s}));
const label=z.string().normalize('NFKC').trim().min(1).max(48).regex(/^[^\u0000-\u001F\u007F]+$/);
const labels=z.array(label).min(2).max(8).refine(a=>new Set(a.map(v=>v.toLowerCase())).size===a.length);
const values=z.array(z.number().min(-1e12).max(1e12).nullable()).min(2).max(8).refine(a=>a.some(v=>v!==null));
const revision={id:z.uuid(),version:z.int().positive()};
export const personalChange:z.ZodType<PersonalChange>=z.discriminatedUnion('kind',[
  z.strictObject({kind:z.literal('create'),labels}),
  z.strictObject({kind:z.literal('extend'),...revision,labels:z.array(label).min(1).max(6)}),
  z.strictObject({kind:z.literal('save'),...revision,day,values}),
  z.strictObject({kind:z.literal('remove'),...revision,day}),
  z.strictObject({kind:z.literal('delete'),...revision}),
]);

const slot=z.int().min(0).max(7);
export const personalPair=z.strictObject({kind:z.literal('compare'),...revision,
  x:slot,y:slot,lag:z.int().min(0).max(7),split:z.number().min(-1e12).max(1e12),
  from:day.optional(),to:day.optional(),
}).refine(r=>r.x!==r.y && !(r.from&&r.to&&r.to<r.from));

/** A self-report date is the date entered by the person. No time-of-day,
 * device, source or equivalence to a clinical instrument is inferred. */
export async function comparePersonalDays(sheet:PersonalSheet,input:unknown,sidecar?:Pick<SidecarService,'call'>) {
  const r=personalPair.parse(input);
  if(r.id!==sheet.id || r.version!==sheet.version || !sheet.labels[r.x] || !sheet.labels[r.y])
    throw new Error('请重新选择当前记录里的两项。');
  const entries=Object.keys(sheet.days).sort().filter(d=>(!r.from||d>=r.from) && (!r.to||d<=r.to));
  const rows=entries.flatMap(date=>{
    const next=new Date(Date.parse(date)+r.lag*86400000).toISOString().slice(0,10);
    const x=sheet.days[date]?.[r.x],y=sheet.days[next]?.[r.y];
    if(x==null || y==null || (r.to && next>r.to))return [];
    return [{date,x,y}];
  });
  const describe=(vals:number[])=>({count:vals.length,
    median:vals.length?quantile(vals.sort((a,b)=>a-b),.5):null});
  const low=describe(rows.filter(p=>p.x<=r.split).map(p=>p.y));
  const high=describe(rows.filter(p=>p.x>r.split).map(p=>p.y));
  const ranks=await describeRankDays(rows,sidecar);
  return {days:rows.length,unpaired:entries.length-rows.length,low,high,minimum:PAIR_MIN_DAYS,
    rho:ranks.coefficient,reason:ranks.reason};
}
