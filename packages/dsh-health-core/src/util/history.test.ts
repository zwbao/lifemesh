import {describe,expect,it} from 'vitest';
import {calendarGaps,latestDeviceWindows,sameSourceComparison,timelineReader,adjacentWindows,calendarSeries,describeMetric,validBand} from './history.ts';
import {mainSleepByWakeDay,pairedHistory,validPair} from './paired-history.ts';

const day=86_400_000;
const point=(i:number,v:number,source='example')=>({
  recordedAt:new Date(Date.UTC(2021,0,1)+day*i).toISOString(),sourceDevice:source,unit:'/min',valueNum:v,
});
const days=(n:number)=>Array.from({length:n},(_,i)=>i);
describe('calendar comparisons',()=>{
  it('limits local plots to 56 unambiguous dates, omits sources and keeps the default response coarse',()=>{
    const input=[...days(65).map(i=>point(i,70)),point(64,90,'different')];
    expect(describeMetric('steps',input,{zone:'UTC'})).not.toHaveProperty('trace');
    const {trace}=describeMetric('steps',input,{zone:'UTC',localTrace:true});
    expect(trace).toHaveLength(56);
    expect(trace?.[0]).toEqual({date:'2021-01-09',amount:70});
    expect(trace?.at(-1)).toEqual({date:'2021-03-05',amount:70});
  });
  it('shows actual local days across years, omits gaps and conflicts and never adds a timeline to the default view',()=>{
    const input=[point(0,12),point(30,14),point(31,80),point(31,90,'other'),point(365,17),point(732,15)].map(p=>({...p,unit:'{steps}'}));
    expect(describeMetric('steps',input,{zone:'UTC'})).not.toHaveProperty('monthlyReadings');
    const {monthlyReadings}=describeMetric('steps',input,{zone:'UTC',localTrace:true});
    expect(monthlyReadings).toEqual([{date:'2021-01-31',amount:14},{date:'2022-01-01',amount:17},{date:'2023-01-03',amount:15}]);
  });
  it('anchors to the end of a sleep episode and skips an unrelated or future last sample', async()=>{
    const at=new Date('2026-02-08T21:00:00Z');
    const vault={
      wearableInventory: async()=>[
        {metric:'sleep_stage_deep_min' as const,count:1,latest:'2026-02-03T23:40:00Z'},
        {metric:'steps' as const,count:2,latest:'2027-02-06T00:00:00Z'},
        {metric:'resting_hr' as const,count:1,latest:'2026-02-07T00:00:00Z'},
      ],
      queryWearableSeries:async({metricType}:{metricType:string})=>
        metricType==='sleep_stage_deep_min'?[{...point(0,45),recordedAt:'2026-02-03T23:40:00Z',windowSeconds:2700}]:
        metricType==='steps'?['2026-02-01','2027-02-06'].map(t=>({...point(0,5000),recordedAt:t+'T09:00:00Z'})):[],
    };
    expect(await latestDeviceWindows(vault,'p',['sleep_stage_deep_min','steps'],8,'UTC',at))
      .toEqual([{from:'2026-01-20',to:'2026-01-27'},{from:'2026-01-28',to:'2026-02-04'}]);
    expect((await latestDeviceWindows(vault,'p',['steps'],8,'UTC',at))?.at(-1)?.to).toBe('2026-02-01');
    expect(await latestDeviceWindows(vault,'p',['active_kcal'],8,'UTC',at)).toBeNull();
  });

  it('counts leading, internal and trailing days in a finite window, including leap day',()=>{
    const dates=['2024-02-28','2024-03-01','2024-03-02'].map(date=>({date}));
    const selected=calendarGaps(dates,'2024-02-26','2024-03-06');
    expect(selected).toMatchObject([
      {from:null,first:'2024-02-26',last:'2024-02-27',missing:2},
      {first:'2024-02-29',last:'2024-02-29',missing:1},
      {to:null,first:'2024-03-03',last:'2024-03-05',missing:3},
    ]);
    expect(calendarGaps(dates)).toHaveLength(1);
    expect(calendarGaps([],'2024-03-01','2024-03-04')).toMatchObject([{missing:3}]);
    expect(calendarGaps([])).toEqual([]);
    for(let size=1;size<=31;size++){
      const points=days(size).filter(i=>i%4===2).map(i=>({date:new Date(Date.UTC(2024,2,1+i)).toISOString().slice(0,10)}));
      const gaps=calendarGaps(points,'2024-03-01',new Date(Date.UTC(2024,2,size+1)).toISOString().slice(0,10));
      expect(points.length+gaps.reduce((n,g)=>n+g.missing,0)).toBe(size);
    }
  });
  it('uses only a well-covered unique source without exposing its label',()=>{
    const periods=adjacentWindows(28,'UTC',new Date('2021-02-25T12:00:00Z'));
    const sample=days(56).map(i=>point(i,i<5?999:i<28?4:9,i<5?'device-private':'device-secret'));
    const result=describeMetric('resting_hr',sample,{zone:'UTC',periods});
    expect(result.sameSource).toEqual([{valid:23,median:4},{valid:28,median:9}]);
    expect(JSON.stringify(result)).not.toContain('device-');
    const grouped=sample.map((s,i)=>({date:s.recordedAt.slice(0,10),amount:s.valueNum,source:i%2?'a':'b'}));
    expect(sameSourceComparison(grouped,periods)).toBeUndefined();
    expect(sameSourceComparison(grouped.filter((_,i)=>i<12||i>=28),periods)).toBeUndefined();
    expect(sameSourceComparison(grouped.map((r,i)=>({...r,source:i<5?'named':'unknown'})),periods)).toBeUndefined();
  });
  it('keeps an open endpoint without normalizing bad input to all history',async()=>{
    const q={anchor:'resting_hr' as const,targets:['hrv_sdnn' as const],lagDays:1,zone:'UTC'};
    for (const period of [{},{from:''},{from:'2026-02-29'},{to:'bad'},{from:'2026-03-01',to:'2026-02-28'}])
      expect(validPair({...q,period})).toBe(false);
    const services={vault:{isUnlocked:()=>true,async queryWearableSeries(){return days(10).map(i=>point(i,i));}}};
    const before=await pairedHistory(services,'subject',{...q,period:{to:'2021-01-04'}});
    const after=await pairedHistory(services,'subject',{...q,period:{from:'2021-01-05'}});
    expect(before.results[0]).toMatchObject({days:3,last:'2021-01-04'});
    expect(after.results[0]).toMatchObject({days:5,first:'2021-01-06'});
  });
  it('splits the same source across a long shared absence, never a mere loss of pairing',async()=>{
    const opts={anchor:'resting_hr' as const,targets:['hrv_sdnn' as const],lagDays:1,zone:'UTC'};
    const fixture=(missing:number,onlyTarget=false)=>pairedHistory({vault:{
      isUnlocked:()=>true,
      async queryWearableSeries(q) {
        return days(46+missing).filter(i=>i<24 || i>=24+missing || (onlyTarget && q.metricType==='resting_hr')).map(i=>point(i,i));
      },
    },sidecar:{call:async (_name:string,args:any)=>({n:args.x.length,rho:1} as never)}},'subject',opts);
    const one=await fixture(31);
    expect(one.results[0]).toMatchObject({days:44,interruption:{days:31,left:'2021-01-24',right:'2021-02-25',
      before:{days:23,coefficient:1},after:{days:21,coefficient:1}}});
    for(const other of [await fixture(30),await fixture(41,true)])expect(other.results[0]!.interruption).toBeUndefined();
  });
  it('uses a wall-clock end even if records stop early, across leap days and DST',()=>{
    expect(adjacentWindows(7,'Asia/Shanghai',new Date('2024-03-09T17:00:00Z'))).toEqual([
      {from:'2024-02-26',to:'2024-03-03'},{from:'2024-03-04',to:'2024-03-10'}]);
    expect(adjacentWindows(28,'America/New_York',new Date('2024-03-11T02:00:00Z')).at(-1)).toEqual({from:'2024-02-12',to:'2024-03-10'});
    for (const n of [0,6,7.5,367,NaN])expect(()=>adjacentWindows(n)).toThrow();
  });
  it('uses separate daily medians, never recovers a small group or bins interval totals',()=>{
    const rows=days(7).flatMap(i=>[point(i,60),point(i+.01,66),point(i+.20,2),...(i===0?[]:[point(i+.375,9)])]);
    const query={zone:'Asia/Shanghai',periods:[{from:'2021-01-01',to:'2021-01-07'}],splitDay:true};
    const split=describeMetric('resting_hr',rows,query).byTime!;
    expect(split).toMatchObject([
      {key:'morning',periods:[{observedDays:7,stats:{median:63}}]},
      {key:'evening',periods:[{observedDays:6,stats:null}]},
      {key:'other',periods:[{observedDays:7,stats:{median:2}}]},
    ]);
    expect(describeMetric('steps',rows,query).byTime).toBeUndefined();
  });
  it('keeps a night together across midnight, rejects overlaps across stages and retains the raw dates',async()=>{
    const part=(s:string,min:number)=>({recordedAt:'2026-09-'+s+':00Z',valueNum:min,unit:'min',windowSeconds:min*60,sourceDevice:'fixture'});
    const deep=[part('10T23:40',63),part('12T00:05',63),part('12T23:00',63)];
    const series=timelineReader({queryWearableSeries:async q=>q.metricType==='sleep_stage_deep_min'?deep:
      q.metricType==='sleep_stage_light_min'?[part('11T00:43',240),part('12T01:08',230),part('12T23:59',202)]:[]},'demo');
    const rows=await series('sleep_stage_deep_min');
    expect(calendarSeries(rows,'sleep_stage_deep_min','UTC').map(d=>[d.date,d.amount,d.ambiguous]))
      .toEqual([['2026-09-11',63,false],['2026-09-12',63,false],['2026-09-13',63,true]]);
    expect(rows[0]!.recordedAt).toBe('2026-09-10T23:40:00Z');
    expect(deep[0]).not.toHaveProperty('calendarAt');
  });
  it('allows an earlier measurement of an outcome as a covariate only with a positive lag',()=>{
    const q={anchor:'active_kcal',targets:['hrv_sdnn'],adjustFor:'hrv_sdnn'} as const;
    expect(validPair({...q,targets:[...q.targets],lagDays:1})).toBe(true);
    expect(validPair({...q,targets:[...q.targets],lagDays:0})).toBe(false);
  });
  it('uses the local date, daily median and flagging of overlapping recorded amounts',()=>{
    const readings=[point(0.75,17),point(0.80,1),point(0.90,2)];
    expect(calendarSeries(readings,'resting_hr','Asia/Shanghai')).toMatchObject([{date:'2021-01-02',amount:2}]);
    const collide=readings.map(r=>({...r,windowSeconds:6*3600,unit:'{steps}'}));
    expect(calendarSeries(collide,'steps','UTC')[0]?.ambiguous).toBe(true);
    expect(calendarSeries([point(0,1),point(.5,2,'other')],'steps','UTC')[0]?.ambiguous).toBe(true);
    expect(calendarSeries([point(0,4),point(.5,5)],'steps','UTC')[0]?.amount).toBe(9);
  });
  it('uses two strictly pre-event windows and rejects inadequate coverage or a source switch',()=>{
    const index='2021-02-26';
    const rows=days(72).map(i=>point(i,i<28?8:i<56?9:900));
    const read=(data:typeof rows)=>describeMetric('resting_hr',data,{zone:'UTC'},undefined,index).prior;
    expect(read(rows)).toEqual([{n:28,median:8},{n:28,median:9}]);
    expect(read(rows.slice(9))).toBeUndefined();
    expect(read(rows.map((r,i)=>i<28?{...r,sourceDevice:'another'}:r))).toBeUndefined();
  });
  it('separates a true break from days between two selected windows',()=>{
    const rows=days(64).map(i=>point(i,70));
    const [a,b]=[describeMetric('resting_hr',rows,{zone:'UTC'}),describeMetric('resting_hr',
      [...rows,...days(64).map(i=>point(i+115,74,'new'))],{zone:'UTC'})];
    expect(a.difference).toMatchObject({betweenDays:8,betweenRecorded:8});
    expect(b.difference).toMatchObject({betweenDays:51,betweenRecorded:0,delta:4,sharedSources:0});
    expect(b.recentCheck?.difference).toMatchObject({delta:0});
    expect(JSON.stringify(b)).not.toContain('example');
    expect(describeMetric('steps',[...rows,...days(64).map(i=>point(i+115,74,'new'))],{zone:'UTC'}).difference).toBeNull();
  });
  it('fixes common dates without optimizing the outcome or highlighting sparse data',()=>{
    const rows=days(112).map(i=>point(i,[50,54,59,56][Math.floor(i/28)]!));
    const end=rows.at(-1)!.recordedAt.slice(0,10);
    const summary=describeMetric('resting_hr',rows,{zone:'UTC'},end);
    expect(summary.aligned).toMatchObject({long:6,short:-3,reversed:true});
    expect(describeMetric('resting_hr',rows.slice(6),{zone:'UTC'},end).aligned).toBeUndefined();
    expect(describeMetric('resting_hr',[point(0,2,'extra'),...rows],{zone:'UTC'},end).aligned).toBeUndefined();
    expect(describeMetric('resting_hr',rows.slice(0,6),{zone:'UTC'}).periods[0]?.stats).toBeNull();
    expect(validBand({from:'2026-02-29',to:'2026-03-01'})).toBe(false);
  });
});
describe('same-day joins',()=>{
  it('unions sleep spans, ignores awake gaps and chooses the longest episode by its local end day',()=>{
    const a=Date.UTC(2020,5,1,14);
    const night=(from:number,to:number,source='local')=>({start:a+from*3600000,end:a+to*3600000,source,staged:true});
    const sessions=[night(0,3),night(0,3),night(2,4),night(5,9),night(16,17)];
    expect(mainSleepByWakeDay(sessions,'Asia/Shanghai')).toMatchObject([{date:'2020-06-02',amount:480}]);
    expect(mainSleepByWakeDay([night(0,2),night(1,4,'mixed')],'Asia/Shanghai')).toEqual([]);
  });
  it('does not compare different days by nearest neighbor, pool sources or send daily evidence',async()=>{
    const query={anchor:'resting_hr',targets:['hrv_sdnn'],zone:'UTC'} as const;
    const result=await pairedHistory({vault:{isUnlocked:()=>true,async queryWearableSeries(q){
      return q.metricType==='resting_hr'?days(40).map(i=>point(i,i+1)):days(40).map(i=>point(i+1,i,i>18?'second':'first'));
    }},sidecar:{call:async (name:string,input:any)=>{
      expect(name).toBe('research.paired_ranks');
      expect(input.x).toHaveLength(20);
      expect(input.controls).toEqual([]);
      return {n:20,rho:1} as never;
    }}},'profile-internal',{...query,targets:[...query.targets]});
    expect(result.results[0]).toMatchObject({overlap:39,days:20,sourceGroups:2,coefficient:1});
    for(const label of ['second','profile-internal','sourceDevice','points']) expect(JSON.stringify(result)).not.toContain(label);
    expect(validPair({anchor:'hrv_sdnn',targets:['hrv_sdnn']})).toBe(false);
  });
});
