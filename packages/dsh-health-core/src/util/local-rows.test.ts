import {describe,it,expect} from 'vitest';
import {localRows,validLocalRows} from './local-rows.ts';
import type {LocalRowsPlan,WearableSeriesQuery} from '../contracts/index.ts';

const plan:LocalRowsPlan={metrics:['resting_hr','heart_rate'],order:'highest',limit:2,periods:[
  {from:'2026-02-01',to:'2026-02-04'},{from:'2026-02-07',to:'2026-02-08'},
]};
const sample=(day:number,n:number,device='watch-a')=>({
  recordedAt:new Date(Date.UTC(2026,1,day,9)).toISOString(),sourceDevice:device,valueNum:n,unit:'/min',
});
const vault={isUnlocked:()=>true,async queryWearableSeries(q:WearableSeriesQuery){
  return q.metricType==='resting_hr'?
    [sample(1,75),sample(2,65),sample(2,85),sample(3,92),sample(3,93,'b'),sample(4,55),sample(5,90),sample(7,65)]:
    [sample(1,90),sample(3,80),sample(7,73),sample(7,75,'c')];
}};
describe('open a local daily view',()=>{
  it('ranks within each band, excludes mixed days, preserves ties in reverse date order and exact-day nulls',async()=>{
    const view=await localRows({vault},'p',plan,()=>true,'UTC');
    expect(view.periods).toMatchObject([
      {valid:3,skipped:1,rows:[{date:'2026-02-02',values:[75,null]},{date:'2026-02-01',values:[75,90]}]},
      {valid:1,skipped:0,rows:[{date:'2026-02-07',values:[65,null]}]},
    ]);
    expect(JSON.stringify(view)).not.toMatch(/watch-a|2026-02-05/);
    for (const order of ['lowest','latest'] as const) {
      const result=await localRows({vault},'p',{...plan,order,limit:1},()=>true,'UTC');
      expect(result.periods[0]?.rows).toEqual([{date:'2026-02-04',values:[55,null]}]);
    }
  });
  it('rejects invalid, unbounded and stale requests',async()=>{
    for(const bad of [{limit:0},{limit:21},{limit:2.5},{order:'random'},{metrics:[]},
      {metrics:['steps','steps']},{metrics:['date']},{periods:[]},{periods:[...plan.periods,...plan.periods]}]){
      expect(validLocalRows({...plan,...bad} as LocalRowsPlan)).toBe(false);
    }
    let valid=true;
    await expect(localRows({vault},'p',plan,()=>{const ok=valid;valid=false;return ok;})).rejects.toThrow('失效');
  });
});
