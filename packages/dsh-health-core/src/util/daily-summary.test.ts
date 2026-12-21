import {describe,expect,it} from 'vitest';
import {RECORDED_SLEEP,MAIN_SLEEP,sleepByEndDay} from './paired-history.ts';
import {readDailySeries,latestDailySummary,summarizeDays,validDaily,type DailySeries} from './daily-summary.ts';
const hour=3600_000;
const epoch=Date.parse('2026-03-07T23:00:00-05:00');
const interval=(a:number,b:number,source='private')=>({start:epoch+a*hour,end:epoch+b*hour,source,staged:true});
const base=[interval(0,2),interval(0,1),interval(1,3),interval(4,6),interval(13,14)];
const services={vault:{isUnlocked:()=>true,async queryWearableSeries(){return [];}},
  ingest:{async appleSleepIntervals(){return base;}}};
describe('local daily series',()=>{
  it('reports disjoint runs only on request, splitting at holes, threshold equality and boundaries',async()=>{
    const data=await readDailySeries(services,'subject',RECORDED_SLEEP,'UTC');
    const sample=[350,350,360,300,300,300,0,310,0,312,360,321,322,323,324];
    const series={...data,skipped:new Set(['2026-03-09']),rows:sample.flatMap((amount,i)=>amount?
      [{amount,date:'2026-03-'+String(i+1).padStart(2,'0'),source:'unknown-name'}]:[])};
    const q={metric:RECORDED_SLEEP,below:360,consecutive:true} as const;
    const periods=[{from:'2026-03-01',to:'2026-03-15'}];
    const r=summarizeDays(series,q,periods);
    expect(r.ranges[0]).toMatchObject({valid:13,excluded:1,unrecorded:1,stats:{matching:11,runs:[
      {days:1,count:2},{days:2,count:1},{days:3,count:1},{days:4,count:1},
    ]}});
    expect(JSON.stringify(r)).not.toMatch(/unknown-name|2026-03-0[23456789]/);
    expect(summarizeDays(series,{...q,consecutive:false},periods).ranges[0]!.stats?.runs).toBeUndefined();
    expect(summarizeDays(series,{...q,below:120},periods).ranges[0]!.stats?.runs).toEqual([]);
    expect(summarizeDays(series,q,[{from:'2026-03-02',to:'2026-03-06'}]).ranges[0]!.stats).toBeNull();
    expect(validDaily({metric:RECORDED_SLEEP,consecutive:true})).toBe(false);
    expect(validDaily({...q,consecutive:'yes' as never})).toBe(false);
    const high=summarizeDays(series,{metric:RECORDED_SLEEP,at_least:360,consecutive:true},periods);
    expect(high.ranges[0]!.stats?.runs).toEqual([{days:1,count:2}]);
    series.rows[0]!.source='other';
    expect(summarizeDays(series,q,periods).ranges[0]!.stats).toBeNull();
  });
  it('anchors an old archive at its last recorded date, including excluded days, without disclosing sources',async()=>{
    const data=await readDailySeries(services,'subject',RECORDED_SLEEP,'America/New_York');
    const base={...data,rows:[],skipped:new Set<string>()};
    expect(latestDailySummary(base)).toBeNull();
    const result=latestDailySummary({...base,skipped:new Set(['2024-03-01']),rows:Array.from({length:8},(_,k)=>({
      date:'2024-02-'+(k+22),amount:360+k,source:'sensitive label',
    }))},7);
    expect(result?.ranges).toMatchObject([
      {from:'2024-02-17',to:'2024-02-23',valid:2,unrecorded:5,stats:null},
      {from:'2024-02-24',to:'2024-03-01',valid:6,excluded:1,unrecorded:0,stats:null},
    ]);
    expect(JSON.stringify(result)).not.toContain('sensitive label');
    expect(()=>latestDailySummary(data,1)).toThrow();
  });
  it('keeps elapsed time through DST and midnight, deduplicates, excludes awake intervals and counts a separate nap',async()=>{
    const full=await readDailySeries(services,'subject',RECORDED_SLEEP,'America/New_York');
    const main=await readDailySeries(services,'subject',MAIN_SLEEP,'America/New_York');
    expect(full.rows).toMatchObject([{date:'2026-03-08',amount:360}]);
    expect(main.rows).toMatchObject([{date:'2026-03-08',amount:300}]);
    expect(sleepByEndDay([...base,interval(13,14,'other')],'America/New_York').skipped.has('2026-03-08')).toBe(true);
  });
  it('never counts missing days, conflicts or the equality boundary as below',async()=>{
    const full=await readDailySeries(services,'subject',RECORDED_SLEEP,'UTC');
    const days:DailySeries={...full,skipped:new Set(['2026-01-10']),
      rows:[359,360,360,360,360,361,800].map((amount,i)=>({date:'2026-01-0'+(i+1),amount,source:'private'}))};
    const f=(n:number)=>[{from:'2026-01-01',to:'2026-01-'+String(n).padStart(2,'0')}];
    const below={metric:RECORDED_SLEEP,below:360} as const;
    expect(summarizeDays(days,below,f(6)).ranges[0]!.stats).toBeNull();
    const receipt=summarizeDays(days,below,f(10));
    expect(receipt.ranges).toMatchObject([{valid:7,unrecorded:2,excluded:1,stats:{median:360,matching:1}}]);
    expect(JSON.stringify(receipt)).not.toMatch(/private|2026-01-0[234567]|359|361|800/);
    expect(summarizeDays(days,{metric:RECORDED_SLEEP,at_least:360},f(10)).ranges[0]!.stats?.matching).toBe(6);
    days.rows[0]!.source='other';
    expect(summarizeDays(days,below,f(10)).ranges[0]!.stats).toBeNull();
    expect(validDaily({...below,at_least:300})).toBe(false);
    expect(validDaily({...below,below:NaN})).toBe(false);
    expect(validDaily({...below,below:1441})).toBe(false);
  });
  it('applies the same threshold contract to non-sleep metrics',async()=>{
    const vault={isUnlocked:()=>true,async queryWearableSeries(){
      return Array.from({length:7},(_,i)=>({recordedAt:'2026-10-0'+(i+1)+'T03:30:00Z',unit:'/min',sourceDevice:'origin',valueNum:61+i}));
    }};
    const series=await readDailySeries({vault},'subject','resting_hr','UTC');
    expect(summarizeDays(series,{metric:'resting_hr',below:64},[{from:'2026-10-01',to:'2026-10-07'}]))
      .toMatchObject({ranges:[{valid:7,stats:{median:64,matching:3}}]});
  });
});
