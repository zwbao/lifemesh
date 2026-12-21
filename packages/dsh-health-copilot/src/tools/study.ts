/** Public schemas and a single write-only port. No vault, file system, HTTP or user-profile dependency. */
import {parseStudy, StudyStop} from '@lifemesh/dsh-health-core/contracts';
import type {StudyDesk,StudyTask} from '@lifemesh/dsh-health-core/contracts';
import {defineTool,renderText,sessionKeyOf} from '@lifemesh/dsh-health-core/host';
import {ANALYTES,WEARABLE_METRICS} from '@lifemesh/dsh-health-core/util';

export const PUBLIC_TOOLS=['health_discover','health_compute'] as const;
export const publicAction=(name:string):boolean=>PUBLIC_TOOLS.some(x=>x===name);
const lab=ANALYTES.filter(x=>x.loinc).map(x=>[x.loinc!,x.en,x.siUnit]);
const wearable=WEARABLE_METRICS.map(x=>[x.metricType,x.en,x.unit]);
const schema=[
  'Public capability manifest only. Never evidence of personal records. No raw SQL/code, paths, access grants, remote results or inventory. User reviews and runs locally in LifeMesh.',
  'health_compute takes plan as JSON string. {"v":1,"inspect":true} proposes local inventory with coverage and unrecognised sources. Or {"v":1,"steps":[...]} with 2–12 steps, up to 4 inputs and 65536 points total. Use zero-based backward references. Every step used. One final operation.',
  'A local inspection is a standalone inventory, never an intermediate model query. It cannot answer an analysis question or feed a later tool call. Prefer a complete plan when the question specifies measures and an operation. Field availability, overlap and unit compatibility are checked locally. Do not ask the user to transcribe an inventory. For material ambiguities ask only what changes the calculation.',
  'Fields after op are required. Input {"op":"input","domain":"wearable","key":"<public key>"} or domain lab (LOINC) or catalog (a defined public measurement ID). Never assume a source exists. Discover topic wearable or lab for public keys.',
  'For an unknown numeric table, a slot input {"op":"input","domain":"slot","key":"x"} lets the user bind an unmapped local table and select columns during review. Use x,y,z,w as distinct placeholders. Never send headers. Requires one consistent date or timestamp column and a numeric series in a single scale. Descriptive or correlation only. No raw thresholds, sums or arithmetic on slots. Reuse known fields first.',
  'Transform: range(of,from,until) YYYY-MM-DD inclusive to exclusive (UTC instants or civil dates, never mixed). bucket(of,by:day|week|month|year,fn:mean|median|min|max|count|sum) Monday weeks, observed values only, sum requires additive data. where(of,test:lt|le|ge|gt,value:number,unit). shift(of,days:integer) shifts timestamps forward or back. derive(left,right,fn:subtract|add|ratio) exact matching time, same series and units.',
  'End with {"op":"describe","of":0} for counts/range/mean/median/endpoints, runs(of) for consecutive days after filtering, compare(left,right) right minus left mean of compatible windows, or correlate(left,right) descriptive Pearson on ≥5 varying exact pairs at the same grain. Correlation shows r and pair count. When eligible, local results also compare mean right values below and above the left median. No raw pairs, scatterplot, imputation, significance, causal claim or mixing devices.',
  'LifeMesh → 资料 (Records) for local import and evidence. A saved file may be unparsed. Unbound tables stay local in 其他检测 (Other tests). Unsupported formats require a verified reader. Do not inspect disk or ask for personal files in chat.',
].join('\n');

export function preflight(raw:unknown):StudyTask{
  const plan=parseStudy(raw);
  if('steps'in plan)for(const s of plan.steps) {
    if(s.op!=='input'||s.domain==='catalog'||s.domain==='slot')continue;
    if(!(s.domain==='lab'?lab:wearable).some(row=>row[0]===s.key))throw new StudyStop('incompatible');
  }
  return plan;
}

export function createStudyTools(propose:StudyDesk['propose']){
  return [
    defineTool({
      name:PUBLIC_TOOLS[0],description:'Discover public LifeMesh capabilities, plan grammar and field vocabulary. No personal data or filesystem access.',
      parameters:{topic:{type:'string',enum:['protocol','wearable','lab'],description:'Default protocol. Other topics list public [key, name, unit], not the user’s records.'}},
      output:{schema:{type:'string'},render:renderText},
      async execute({topic}){
        return topic==='lab'||topic==='wearable'
          ? JSON.stringify({domain:topic,publicOnly:true,fields:topic==='lab'?lab:wearable})
          : schema;
      },
    }),
    defineTool({
      name:PUBLIC_TOOLS[1],description:'Propose a LifeMesh inspection or calculation for local user review. Checks syntax only. Never reads records, reveals results, authorizes or runs code. Stop after acceptance.',
      parameters:{plan:{type:'string',required:true,description:'JSON text {"v":1,"inspect":true} for local discovery or {"v":1,"steps":[...]} using the health_discover protocol. No private data.'}},
      output:{schema:{type:'string'},render:renderText},
      async execute({plan},exec){
        try{
          const task=preflight(plan);
          const session=sessionKeyOf(exec);
          if(!session || exec.signal.aborted)return 'Unavailable session. Stop. No records read.';
          const proof=propose(session,task);
          return 'Proposal '+proof+' pending local review in LifeMesh → Local review / 本机核对 (at the top, 15 minutes). No readings accessed. In the user’s language use only the matching label. Explain the proposed scope and any limits in plain words. Results stay in LifeMesh. No code entry. Stop. Do not poll or request results.';
        }catch(error){
          if(error instanceof StudyStop && ['incompatible','invalid_plan','invalid_range','invalid_order','limit'].includes(error.code))
            return 'Plan refused: '+error.code+'. Check public schema, field key, reference order and limits. No records read.';
          return 'Proposal unavailable. Stop. No records read.';
        }
      },
    }),
  ] as const;
}

