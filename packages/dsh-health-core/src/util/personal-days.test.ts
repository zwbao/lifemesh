import {describe,it,expect} from 'vitest';
import type { PersonalSheet } from '../contracts/index.ts';
import {uuidv7} from './ids.ts';
import {personalChange,comparePersonalDays} from './personal-days.ts';

describe('numeric diary protocol',()=>{
  const sheet:PersonalSheet={format:'lifemesh.personal-days.v1',version:7,id:uuidv7(),labels:['X','Y'],days:{
    '2024-02-27':[0,1],'2024-02-28':[2,8],'2024-02-29':[1,null],'2024-03-01':[null,6],'2024-03-03':[0,5],
  }};
  const query={kind:'compare',id:sheet.id,version:sheet.version,x:0,y:1,lag:0,split:0};
  it('retains true zeroes, ignores missing values, never estimates rank from a short trial',async()=>{
    const r=await comparePersonalDays(sheet,query);
    expect(r).toMatchObject({days:3,unpaired:2,low:{count:2,median:3},high:{count:1,median:8},rho:null});
    expect(JSON.stringify(r)).not.toContain(sheet.id);
  });
  it('pairs by exact day, preserving leap days, gaps, intervals and revisions',async()=>{
    expect(await comparePersonalDays(sheet,{...query,lag:1})).toMatchObject({days:2,
      low:{count:1,median:8},high:{count:1,median:6}});
    expect(await comparePersonalDays(sheet,{...query,lag:1,to:'2024-02-29'})).toMatchObject({days:1});
    for(const invalid of [{y:0},{x:2},{lag:-1},{lag:8},{version:6},{from:'2023-02-29'},{to:'2024-02-01',from:'2024-02-02'}])
      await expect(comparePersonalDays(sheet,{...query,...invalid})).rejects.toThrow();
  });
  it('excludes invalid labels, nested payloads, non-numbers and empty entries',()=>{
    for(const labels of [['A'],['A','Ａ'],['a',' A '],[' X ',''],['a','x\nx'],['0','z'.repeat(50)]])
      expect(personalChange.safeParse({kind:'create',labels}).success).toBe(false);
    for(const values of [[undefined,0],[null,null],['1',0],[Infinity,4],[0,{a:1}],['',1]]) {
      expect(personalChange.safeParse({kind:'save',id:sheet.id,version:7,day:'2024-02-01',values}).success).toBe(false);
    }
  });
});
