import { describe,expect,it } from 'vitest';
import { summarizeDays, type DailySeries } from '@lifemesh/dsh-health-core/util';
import { dailyReceipt } from './history.ts';

describe('threshold statements sent to the host',()=>{
  const series:DailySeries={name:'test',zone:'UTC',method:'median',metric:'resting_hr',unit:'/min',skipped:new Set(),
    rows:[52,52,47,47,54,47,55,55,55,47,52,52,52].map((amount,i)=>({
      date:'2025-08-'+String(i+1).padStart(2,'0'),source:'secret-device',amount,
    }))};
  const band=[{from:'2025-08-01',to:'2025-08-13'}];
  const text=(n:number,runs:boolean)=>dailyReceipt(summarizeDays(series,{metric:'resting_hr',at_least:n,consecutive:runs},band));
  it('gives the actual longest length, its count and a complete disjoint distribution',()=>{
    const x=text(52,true);
    expect(x).toContain('共 4 段，其中至少两天的有 3 段，合计 8 个符合日');
    expect(x).toContain('最长段为 3 天，恰好这一长度有 2 段');
    expect(x).toContain('1 天 × 1 段，2 天 × 1 段，3 天 × 2 段');
    expect(x).not.toMatch(/secret-device|2025-08-0[2-9]/);
  });
  it('omits runs unless requested and keeps missing separate from zero',()=>{
    expect(text(100,true)).toContain('没有符合条件的日子');
    expect(text(52,false)).not.toContain('最长段');
    const small={...series,rows:series.rows.slice(0,6)};
    const x=dailyReceipt(summarizeDays(small,{metric:'resting_hr',at_least:52,consecutive:true},band));
    expect(x).not.toMatch(/最长段|没有符合条件的日子/);
  });
});
