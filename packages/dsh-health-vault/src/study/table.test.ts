import {mkdtemp,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {beforeAll,afterAll,expect,it} from 'vitest';
import {parseStudy,type StudyPlan,type LocalTableSelection} from '@lifemesh/dsh-health-core/contracts';
import {dataPaths,ensureDataDirs} from '@lifemesh/dsh-health-core/host';
import {memorySecretStore} from '../keychain.ts';
import {VaultService} from '../service.ts';
import {parseTable} from './table.ts';

const pass='local test phrase 302';
let root:string,vault:VaultService,me:string,other:string;
const describe:StudyPlan={v:1,steps:[{op:'input',domain:'slot',key:'x'},{op:'describe',of:0}]};
const pair:StudyPlan={v:1,steps:[describe.steps[0]!,{op:'input',domain:'slot',key:'y'},{op:'correlate',left:0,right:1}]};
const read=(text:string)=>parseTable(Buffer.from(text));
const prepare=(plan:StudyPlan=describe)=>{
  vault.studies.propose('anonymous',plan);
  return vault.studies.pending(me)!.id;
};
const store=(s:string,p=me)=>vault.measurements.capture(p,'候选-一.tsv',Buffer.from(s)).sourceId;
const bind=(id:string,sourceId:string,slot='x',index=0):LocalTableSelection=>{
  const columns=vault.studies.columns(me,id,slot,sourceId);
  return {sourceId,slot,confirmed:true,receipt:columns.pairs[index]!.receipt};
};
const first='診断前\t時点\t"insight, nm"\nno\t2021-09-03\t3\nok\t2021-09-01\t-1\nno\t2021-09-02\t\nok\t2021-09-04\t7';
beforeAll(async()=>{
  root=await mkdtemp(join(tmpdir(),'study-bind-'));
  const paths=dataPaths(root);
  await ensureDataDirs(paths);
  vault=new VaultService({paths,autoLockMinutes:0,secretStore:memorySecretStore(),catalog:{autoUpdate:false}});
  const init=await vault.init(pass);
  await vault.confirmMnemonicChallenge(init.challengePositions.map(i=>init.mnemonic24Words.split(' ')[i]!));
  const profile=async(displayName:string)=>(await vault.createProfile({displayName,relationship:'other',biologicalSex:'unknown',
    defaultReferenceGenome:'GRCh38',allowAnonymousCount:false,allowDemandMatching:false})).profileId;
  me=await profile('A');other=await profile('B');
});
afterAll(async()=>{await vault?.lock();if(root)await rm(root,{force:true,recursive:true})});

it('recognises types through quoting, rejects ambiguous headers and validates beyond preview rows',()=>{
  const candidate=read('m;"débit;Q";a\n2020-02-29;3.21;✓\n2020-03-01;1e-3;x');
  expect(candidate.values.get(1)).toEqual([3.21,0.001]);
  for(const bad of [
    'day,time,TIME\n2021-01-01,2,3', 'day,É,E\u0301\n2021-01-01,2,3',
    'day,signal\u202e\n2021-01-01,2','day,signal\n2021-02-29,1','day,signal\n2021-01-01T02:00,1',
    'day,signal\n2021-02-28,1\n2021-03-01T00:00:00Z,2',
    't,v\n2021-01-01,5\n'.repeat(8),'day,val\n2021-01-01,2.300000000000000001',
    'day,val\n'+'2021-01-01,1\n'.repeat(10)+'2021-01-02,<20',
    'day,val\n'+'2021-01-01,1\n'.repeat(10)+'2021-01-02,2,mixed',
    'day,val\n2021-01-01,N/A','day,val\n2021-01-01,"1,23"',
  ])expect(()=>read(bad)).toThrow(/table_shape/);
  expect(()=>parseTable(Uint8Array.of(0xff))).toThrow(/table_shape/);
  expect(()=>read('day,val\n'+'2021-01-01,1\n'.repeat(25001))).toThrow(/limit/);
});
it('refuses uncalibrated threshold and arithmetic, paths, smuggled data and arbitrary key names',()=>{
  const src=describe.steps[0]!;
  for(const step of [{op:'where',of:0,test:'gt',value:0,unit:'mg'},{op:'bucket',of:0,by:'day',fn:'sum'},
    {op:'derive',left:0,right:0,fn:'ratio'}]) {
    expect(()=>parseStudy({v:1,steps:[src,step,{op:'describe',of:1}]})).toThrow(/incompatible/);
  }
  for(const extra of [{key:'a-file.csv'},{path:'file'},{unit:'1'},{profile:other},{confirmed:true}]){
    expect(()=>parseStudy({v:1,steps:[{...src,...extra},describe.steps[1]]})).toThrow(/invalid_plan/);
  }
});
it('keeps source selection local, commits to the full file and forgets bindings across reuse',async()=>{
  const table=store(first);
  const id=prepare(),desk=vault.studies;
  expect(desk.sources(me,id).sources.map(t=>t.sourceId)).toContain(table);
  expect(desk.columns(me,id,'x',table)).toMatchObject({rows:4,pairs:[{column:2,clock:1,usable:3,precision:'day'}]});
  const selected=bind(id,table);
  await expect(desk.run(me,id,pass)).rejects.toMatchObject({code:'permission'});
  await expect(desk.run(me,id,pass,[{...selected,receipt:'stale'}])).rejects.toMatchObject({code:'expired'});
  await expect(desk.run(me,id,'wrong',[selected])).rejects.toMatchObject({code:'permission'});
  const out=await desk.run(me,id,pass,[selected]);
  expect(out).toMatchObject({kind:'calculation',data:{result:{matched:3,values:{min:-1,first:-1,mean:3,median:3,last:7}},
    inputs:[{excluded:{missing:1},basis:{time:{zone:'calendar'},concept:{code:'insight, nm'}},evidence:expect.stringContaining('#2 … #4')}] }});
  desk.retain(me,id);
  const saved=desk.methods(me);
  expect(saved).toEqual([{id:expect.any(String),task:describe}]);
  expect(JSON.stringify((await vault.listAuditEvents(40)).filter(e=>e.eventType.startsWith('LOCAL_STUDY'))))
    .not.toMatch(/時点|候选|insight|診断前/);
  desk.reuse(me,saved[0]!.id);
  const current=desk.pending(me)!.id;
  await expect(desk.run(me,current,pass,[selected])).rejects.toMatchObject({code:'expired'});
  const next=store('v,source_day\n2,2019-02-28\n6,2019-03-01');
  expect(await desk.run(me,current,pass,[bind(current,next)])).toMatchObject({data:{result:{values:{mean:4}}}});
  desk.forget(me,saved[0]!.id);
});
it('refuses cross-profile, duplicate timestamps and mixed zones, supports new labels, offsets and shuffled columns',async()=>{
  vault.setActiveProfileId(other);
  const foreign=store('v,t\n33,2022-03-05',other);
  vault.setActiveProfileId(me);
  const dup=store('test,day\n12,2022-04-05\n13,2022-04-05');
  const times=Array.from({length:6},(_,i)=>'2023-03-0'+(i+1));
  const a=store('Zeit;Q\n'+times.map((t,i)=>t+'T08:00:00+02:00;'+(i+3)).join('\n'));
  const b=store('K,機,採取\n'+times.map((t,i)=>(13-i*3)+',F,'+t+'T06:00:00Z').join('\n'));
  const c=store('K,d\n'+times.map((t,i)=>i+','+t).join('\n'));
  const id=prepare(pair),desk=vault.studies;
  expect(()=>bind(id,foreign)).toThrow(/expired/);
  expect(()=>bind(id,dup)).toThrow(/conflict/);
  expect(()=>bind(id,b,'z')).toThrow(/permission/);
  const left=bind(id,a);
  await expect(desk.run(me,id,pass,[left,bind(id,c,'y')])).rejects.toMatchObject({code:'incompatible'});
  await expect(desk.run(me,id,pass,[left,bind(id,a,'y')])).rejects.toMatchObject({code:'incompatible'});
  const out=await desk.run(me,id,pass,[left,bind(id,b,'y')]);
  expect(out).toMatchObject({kind:'calculation',data:{result:{matched:6,values:{r:expect.closeTo(-1,10)}}}});
});

