import {describe,it,expect} from 'vitest';
import {parseStudy,StudyStop} from '@lifemesh/dsh-health-core/contracts';
import type { SourceSeries, StudyPlan, StudyStep } from '@lifemesh/dsh-health-core/contracts';
import {computeStudy,verifyStudyOutput} from './compute.ts';

const t=Date.UTC(2019,11,29), DAY=86_400_000;
const a={op:'input',domain:'catalog',key:'synthetic.a'} as const;
const b={...a,key:'synthetic.b'} as const;
const src=(rows:[number,number][],key='synthetic.a'):SourceSeries=>({
  basis:{domain:'catalog',key,concept:{system:'test',code:key},unit:'u',time:{zone:'UTC',anchor:'measured',precision:'instant'},
    method:'method-a',version:'1',comparable:'verified',additive:false},
  points:rows.map(([day,value],i)=>({at:t+day*DAY,value,locator:String(i)})),source:'source',excluded:{},evidence:'local',
});
const plan=(...steps:StudyStep[]):StudyPlan=>({v:1,steps});
const x=src([[0,4],[0.5,8],[1,0],[2,3],[4,10],[6,30],[7,5],[8,15]]);
const daily={op:'bucket',of:0,by:'day',fn:'mean'} as const;
const show={op:'describe',of:1} as const;
const other=src([[0,777],[1,31],[2,1],[3,16],[4,99],[5,51],[7,151],[8,26],[9,76]],b.key);
describe('finite analytical plan, independent verification over a bounded projection',()=>{
  it('accepts unrelated signed definition keys and excludes unpaired missing dates',()=>{
    const out=computeStudy(plan(a,daily,{op:'shift',of:1,days:1},b,{...daily,of:3},{op:'correlate',left:2,right:4}),[x,other]);
    // Shifted X values in the matched set are 6,0,3,10,30,5,15.
    // Y values below the X median are 1,16,26. Above it they are 51,151,76.
    expect(out.result).toEqual({unit:'1',matched:7,from:t+DAY,to:t+9*DAY,values:{r:expect.closeTo(1,14),leftN:7,rightN:9},
      pairContext:{leftUnit:'u',rightUnit:'u',split:6,below:3,above:3,meanBelow:expect.closeTo(43/3,10),meanAbove:expect.closeTo(278/3,10)}});
    expect(out.inputs).toHaveLength(2);
    expect(JSON.stringify(out)).not.toContain('"points"');
    expect(out.inputs[0]?.fingerprint).toMatch(/^[0-9a-f]{64}$/);
  });
  it('explains only matched values, excludes ties from the split and hides one-reading groups',()=>{
    const ys=src([[0,200],[1,9],[2,11],[3,97],[4,98],[5,2],[6,6],[7,-42]],b.key);
    const run=(values:number[])=>computeStudy(plan(a,b,{op:'correlate',left:0,right:1}),
      [src(values.map((x,i)=>[i+1,x])),ys]).result;
    const grouped=run([1,2,4,4,7,10]);
    expect(grouped.matched).toBe(6);
    expect(grouped.pairContext).toEqual({leftUnit:'u',rightUnit:'u',split:4,below:2,above:2,meanBelow:10,meanAbove:4});
    expect(run([1,4,4,4,7,10])).not.toHaveProperty('pairContext');
  });
  it('does not confuse a missing day with an adjacent observation',()=>{
    const runs=computeStudy(plan(a,daily,{op:'where',of:1,test:'gt',value:0,unit:'u'},{op:'runs',of:2}),[x]);
    expect(runs.result).toMatchObject({unit:'day',matched:6,values:{runs:4,longest:3}});
    const change=computeStudy(plan(a,daily,{op:'shift',of:1,days:1},{op:'derive',left:1,right:2,fn:'subtract'},{...show,of:3}),[x]);
    expect(change.result).toMatchObject({matched:4,unit:'u',values:{first:-6,last:10,min:-25,max:10}});
  });
  it('never mixes unequal methods, unknown eligibility, dimensions, or implicit summation',()=>{
    const wrong=structuredClone(x);wrong.basis.method='method-b';
    expect(()=>computeStudy(plan(a,a,{op:'compare',left:0,right:1}),[x,wrong])).toThrow('incompatible');
    expect(()=>computeStudy(plan(a,{...daily,fn:'sum'},show),[x])).toThrow('incompatible');
    expect(()=>computeStudy(plan(a,{op:'where',of:0,test:'le',value:4,unit:'s'},show),[x])).toThrow('incompatible');
    wrong.basis.comparable='unknown';
    expect(()=>computeStudy(plan(a,{...show,of:0}),[wrong])).toThrow('incompatible');
    const tie=src([[0,2],[0,3]]);
    expect(()=>computeStudy(plan(a,{...show,of:0}),[tie])).toThrow('conflict');
  });
  it('preserves calendar anchors across the ISO week-year and half-open boundaries',()=>{
    const week=computeStudy(plan(a,{...daily,by:'week',fn:'count'},show),[x]);
    expect(week.result).toMatchObject({matched:3,unit:'1',from:Date.UTC(2019,11,23),values:{median:2,first:2,last:1}});
    const c=computeStudy(plan(a,{op:'range',of:0,from:'2019-12-29',until:'2019-12-30'},
      {op:'range',of:0,from:'2019-12-30',until:'2020-01-01'},{op:'compare',left:1,right:2}),[x]);
    expect(c.result.values).toMatchObject({leftN:2,rightN:2,difference:-4.5});
  });
  it('rejects missing scope, unsupported or unused nodes before reaching a data source',()=>{
    for(const raw of [
      {v:2,inspect:true},{v:1,inspect:true,consent:true},{v:1,steps:[a,{...show,of:0,sql:'not a plan'}]},
      plan(a,show),plan(a,a,show),plan(a,daily),plan(a,{op:'range',of:0,from:'2025-02-29',until:'2025-03-02'},show),
      'x'.repeat(4097),{v:1,steps:[{...a,key:'../private'},show]},
    ])expect(()=>parseStudy(raw)).toThrow(StudyStop);
  });
  it('fails on division by zero, time mismatch, constant series and failed recomputation',()=>{
    const div=plan(a,daily,{op:'derive',left:1,right:1,fn:'ratio'},{...show,of:2});
    expect(()=>computeStudy(div,[x])).toThrow('insufficient');
    const constant=structuredClone(other);constant.points.forEach(p=>{p.value=5});
    expect(()=>computeStudy(plan(a,b,{op:'correlate',left:0,right:1}),[x,constant])).toThrow('insufficient');
    expect(()=>computeStudy(plan(a,daily,b,{op:'correlate',left:1,right:2}),[x,other])).toThrow('incompatible');
    const out=computeStudy(plan(a,daily,show),[x]).result;
    for(const wrong of [{unit:'other'},{matched:0},{to:0},{values:{...out.values,median:999}}])
      expect(()=>verifyStudyOutput(out,{...out,...wrong})).toThrow('unverified');
  });
});

