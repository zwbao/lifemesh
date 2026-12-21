/** A provisional, local-only binding of an unknown source to a numeric series.
 * No inference from header text. A selection does not install or publish a rule.
 */
import {createHash} from 'node:crypto';
import {parse} from 'csv-parse/sync';
import {normalizeHeader} from '@lifemesh/dsh-health-core/catalog';
import {measurementNumber,measurementTime} from '@lifemesh/dsh-health-core/util';
import {ensureStudy as check,StudyStop} from '@lifemesh/dsh-health-core/contracts';
import type {LocalTableOptions,LocalTableSelection,SourceSeries,StudyProposal} from '@lifemesh/dsh-health-core/contracts';
import {MAX_TABLE_BYTES,MAX_CELLS,MAX_POINTS} from '../catalog/readers.ts';
import type {Scope} from './snapshot.ts';

const version='local-table/1';
const hash=(s:string|Uint8Array)=>createHash('sha256').update(s).digest('hex');
const controls=/[\x00-\x1f\x7f-\x9f\u200b-\u200f\u202a-\u202e\u2066-\u2069\ufeff]/u;
const label=(name:string)=>controls.test(name)?'未显示名称':name;

function slots({task}:StudyProposal) {
  return new Set('steps' in task?task.steps.flatMap(s=>s.op==='input'&&s.domain==='slot'?[s.key]:[]):[]);
}

export function tableSources(scope:Scope,plan:StudyProposal) {
  if(!slots(plan).size)return {sources:[],partial:false};
  // Give priority to existing projections. A local binding must not bring
  // rejected or quarantined measurements back under a different name.
  const q=scope.catalog.query({profileId:scope.profile,points:1,series:1});
  check(!q.catalog.indexing&&!q.catalog.expired&&!q.catalog.problem,'unavailable');
  return {partial:q.totalSources>q.sources.length,
    sources:q.sources.filter(s=>s.status==='waiting'&&!s.points)
      .map(s=>({sourceId:s.sourceId,label:label(s.filename)}))};
}

/** Parse the entire bounded input. A clean seven-line preview says nothing
 * about a later row. Physical blank lines are excluded, blank cells are not.
 */
export function parseTable(bytes:Uint8Array){
  check(bytes.length<=MAX_TABLE_BYTES,'limit');
  let text:string;
  try{text=new TextDecoder('utf-8',{fatal:true}).decode(bytes)}catch{throw new StudyStop('table_shape')}
  check(!text.includes('\0'),'table_shape');
  const options:string[][][]=[];
  for(const delimiter of [',',';','\t']){
    const data:string[][]=[];
    try{
      parse(text,{delimiter,skip_empty_lines:true,max_record_size:65536,on_record(row:string[]){
        check(row.length<=256&&data.length<=MAX_POINTS&&row.length*data.length<=MAX_CELLS,'limit');
        data.push(row.map(cell=>cell.trim()));
        return null;
      }});
    }catch(e){
      if(e instanceof StudyStop)throw e;
      continue;
    }
    if(data.length>1&&data[0]!.length>=2)options.push(data);
  }
  check(options.length===1,'table_shape');
  const [headers,...records]=options[0]!;
  check(headers&&headers.every(h=>h.length>0&&h.length<=128&&!controls.test(h))&&
    new Set(headers.map(normalizeHeader)).size===headers.length,'table_shape');
  const clocks=new Map<number,(string|undefined)[]>();
  const values=new Map<number,(number|undefined)[]>();
  for(let c=0;c<headers.length;c++){
    const cells=records.map(row=>row[c]!);
    if(!cells.some(Boolean))continue;
    const dates=cells.map(v=>measurementTime(v,true));
    if(dates.every((d,i)=>d||!cells[i])&&new Set(dates.filter(Boolean).map(d=>d!.length)).size===1){
      clocks.set(c,dates);
      continue;
    }
    const numbers=cells.map(v=>measurementNumber(v));
    if(numbers.every((v,i)=>!cells[i]||(v!==undefined&&Math.abs(v)<=1e15)))values.set(c,numbers);
  }
  check(clocks.size*values.size>0,'table_shape');
  check(clocks.size*values.size<=256&&records.length*clocks.size*values.size<=2*MAX_CELLS,'limit');
  return {headers,clocks,values,rows:records.length};
}

type Table = ReturnType<typeof parseTable> & {id:string;digest:string;file:string;job:string;ordinal:number};
function read(scope:Scope,plan:StudyProposal,id:string):Table{
  check(typeof id==='string'&&id.length<=64&&tableSources(scope,plan).sources.some(s=>s.sourceId===id),'expired');
  const src=scope.db.prepare(`SELECT t.original,t.digest,t.filename,t.job_id,i.ordinal FROM lm_measurement_tables t
    JOIN lm_measurement_inputs i ON i.source_id=t.source_id AND i.profile_id=t.profile_id AND i.kind='table'
    JOIN ingestion_jobs j ON j.job_id=t.job_id AND j.profile_id=t.profile_id
    WHERE t.profile_id=? AND t.source_id=? AND length(t.original)<=? AND j.pipeline_type='measurement_table'`)
    .get(scope.profile,id,MAX_TABLE_BYTES) as
      {original:Buffer;digest:string;filename:string;job_id:string;ordinal:number}|undefined;
  check(src&&src.digest===hash(src.original),'unverified');
  return {...parseTable(src.original),id,digest:src.digest,file:label(src.filename),job:src.job_id,ordinal:src.ordinal};
}

function options(scope:Scope,plan:StudyProposal,slot:string,t:Table):LocalTableOptions {
  check(slots(plan).has(slot),'permission');
  const pairs:LocalTableOptions['pairs']=[];
  let repeated=false;
  for(const [clock,dates]of t.clocks)for(const [column,values]of t.values){
    const used=new Set<string>();
    for(const [row,d]of dates.entries()){
      if(!d||values[row]===undefined)continue;
      if(used.has(d)){repeated=true;used.clear();break}
      used.add(d);
    }
    if(!used.size)continue;
    const precision=dates.find(Boolean)!.length===10?'day':'instant';
    const receipt=hash(JSON.stringify([version,scope.profile,plan.id,slot,t.id,t.job,t.ordinal,t.digest,t.file,clock,column]));
    pairs.push({clock,column,usable:used.size,precision,receipt});
  }
  check(pairs.length,repeated?'conflict':'insufficient');
  return {rows:t.rows,headers:t.headers,pairs};
}

export function tableOptions(scope:Scope,plan:StudyProposal,slot:string,id:string){
  check(slots(plan).has(slot),'permission');
  return options(scope,plan,slot,read(scope,plan,id));
}

export function boundTables(scope:Scope,plan:StudyProposal,selections:LocalTableSelection[]=[]){
  const bindings=new Map<string,SourceSeries>();
  const expected=slots(plan);
  check(Array.isArray(selections)&&selections.length===expected.size,'permission');
  const cache=new Map<string,Table>();
  const selected=new Set<string>();
  for(const binding of selections){
    check(binding&&binding.confirmed===true&&Object.keys(binding).length===4&&expected.delete(binding.slot),'permission');
    const {sourceId:id,slot,receipt}=binding;
    const t=cache.get(id)??read(scope,plan,id);
    cache.set(id,t);
    const pair=options(scope,plan,slot,t).pairs.find(p=>p.receipt===receipt);
    check(pair,'expired');
    const {column,clock,precision}=pair;
    const source=JSON.stringify([id,t.digest,clock,column]);
    check(!selected.has(source),'incompatible');
    selected.add(source);
    const points:SourceSeries['points']=[];
    for(const [i,date]of t.clocks.get(clock)!.entries()){
      const value=t.values.get(column)![i];
      if(!date||value===undefined)continue;
      points.push({at:Date.parse(date),value,locator:JSON.stringify([t.job,i+1,clock,column])});
    }
    points.sort((a,b)=>a.at-b.at);
    const row=(i:number)=>JSON.parse(points.at(i)!.locator)[1] as number;
    bindings.set(slot,{
      basis:{domain:'slot',key:slot,concept:{system:'local-table',code:t.headers[column]!},unit:'原始刻度',
        acquisition:'user-selected',time:{anchor:'measured',precision,zone:precision==='day'?'calendar':'UTC'},
        comparable:'same-source-only',additive:false,version},
      source,points,excluded:{missing:t.rows-points.length},
      evidence:t.file+' · '+t.headers[clock]+' / '+t.headers[column]+' · #'+row(0)+' … #'+row(-1)+' · '+t.digest,
    });
  }
  return bindings;
}

