/** Public, data-independent plan language. No SQL, executable expressions, paths, grants or profile IDs. */
import { z } from 'zod';

export const STUDY_LIMITS = Object.freeze({sources:4, steps:12, points:65_536, bytes:4096});
const ref = z.int().min(0).max(STUDY_LIMITS.steps-1);
const day = z.iso.date().refine(d=>d >= '1800-01-01' && d < '2300-01-01');
const key = z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9_.:-]{0,95}$/);
const target = {domain:z.enum(['lab','wearable','catalog','slot']), key};
const pair = {left:ref, right:ref};
const reducers = ['mean','median','min','max','sum','count'] as const;
const step = z.discriminatedUnion('op',[
  z.strictObject({op:z.literal('input'),...target}),
  z.strictObject({op:z.literal('range'),of:ref,from:day,until:day}),
  z.strictObject({op:z.literal('bucket'),of:ref,by:z.enum(['day','week','month','year']),fn:z.enum(reducers)}),
  z.strictObject({op:z.literal('shift'),of:ref,days:z.int().min(-3660).max(3660)}),
  z.strictObject({op:z.literal('where'),of:ref,test:z.enum(['lt','le','ge','gt']),value:z.number().finite().min(-1e15).max(1e15),unit:z.string().min(1).max(32).regex(/^[a-zA-Z0-9%{}\[\]_.+\-^/*()]+$/)}),
  z.strictObject({op:z.literal('derive'),...pair,fn:z.enum(['subtract','add','ratio'])}),
  z.strictObject({op:z.literal('describe'),of:ref}),
  z.strictObject({op:z.literal('runs'),of:ref}),
  z.strictObject({op:z.literal('compare'),...pair}),
  z.strictObject({op:z.literal('correlate'),...pair}),
]);
const plan = z.strictObject({v:z.literal(1), steps:z.array(step).min(2).max(STUDY_LIMITS.steps)});
export type StudyStep = z.infer<typeof step>;
export type StudyPlan = z.infer<typeof plan>;
export type InputRef = Extract<StudyStep,{op:'input'}>;
export type StudyTask = StudyPlan | {v:1;inspect:true};
export type StopCode = 'invalid_plan'|'invalid_order'|'invalid_range'|'limit'|'incompatible'|'insufficient'|
  'table_shape'|'ambiguous'|'unavailable'|'unverified'|'expired'|'conflict'|'permission';
export class StudyStop extends Error {
  readonly code:StopCode;
  constructor(code:StopCode){super(code);this.name='StudyStop';this.code=code}
}
export function ensureStudy(test:unknown, code:StopCode):asserts test {
  if (!test) throw new StudyStop(code);
}

/** Strict round trip re-materialises inputs. No authority is encoded in a model-authored plan. */
export function parseStudy(raw:unknown):StudyTask {
  let value:unknown;
  try{
    const text=typeof raw==='string' ? raw : JSON.stringify(raw);
    ensureStudy(typeof text==='string' && Buffer.byteLength(text)<=STUDY_LIMITS.bytes,'limit');
    value=JSON.parse(text);
  }catch(e){throw e instanceof StudyStop?e:new StudyStop('invalid_plan')}
  const inspection=z.strictObject({v:z.literal(1),inspect:z.literal(true)}).safeParse(value);
  if(inspection.success)return inspection.data;
  const parsed=plan.safeParse(value);
  ensureStudy(parsed.success,'invalid_plan');
  const {steps}=parsed.data;
  const used=new Set<number>();
  let inputs=0;
  const unscaled=new Set<number>();
  for(const [i,s]of steps.entries()){
    const final=['describe','compare','correlate','runs'].includes(s.op);
    ensureStudy(final===(i===steps.length-1),'invalid_order');
    if(s.op==='input'){
      ensureStudy(++inputs<=STUDY_LIMITS.sources,'limit');
      if(s.domain==='slot'){
        ensureStudy(['x','y','z','w'].includes(s.key),'invalid_plan');
        unscaled.add(i);
      }
      continue;
    }
    if(s.op==='range')ensureStudy(s.from<s.until,'invalid_range');
    for(const j of 'of'in s?[s.of]:[s.left,s.right]){
      ensureStudy(j<i,'invalid_order');
      // A local binding is an uncalibrated, user-selected raw scale.
      // Don't infer a threshold, ratio basis or additive unit.
      if(unscaled.has(j)){
        ensureStudy(s.op!=='where'&&s.op!=='derive'&&!(s.op==='bucket'&&s.fn==='sum'),'incompatible');
        if(s.op!=='bucket'||s.fn!=='count')unscaled.add(i);
      }
      used.add(j);
    }
  }
  ensureStudy(used.size===steps.length-1,'invalid_order');
  return parsed.data;
}

/** The following data objects stay on the trusted side. Evidence locators are not bearer tokens. */
export interface MeasurementBasis {
  domain:InputRef['domain'];
  key:string;
  concept:{system:string; code:string; version?:string};
  unit:string;
  dimension?:string;
  method?:string;
  device?:string;
  institution?:string;
  specimen?:string;
  acquisition?:string;
  intervalSeconds?:number;
  time:{anchor:'measured'|'start'|'end';precision:'day'|'instant';zone:'UTC'|'calendar'};
  comparable:'verified'|'same-source-only'|'unknown';
  additive:boolean;
  version:string;
}
export interface SourceSeries {
  basis:MeasurementBasis;
  /** In the local vault. Source group is independent of import order. */
  source:string;
  evidence:string;
  points:{at:number;value:number;locator:string;quality?:number;reference?:[number|null,number|null]}[];
  excluded:Partial<Record<'missing'|'conflict'|'unverified'|'unsupported'|'incomplete'|'duplicate',number>>;
}
export type StudyValue = {at:number;value:number};
// Describes the same matched population in the recorded units. No individual
// pair, source locator or date is included in this optional explanation.
export type PairContext = {
  leftUnit:string;rightUnit:string;split:number;below:number;above:number;
  meanBelow:number;meanAbove:number;
};
export type StudyOutput = {unit:string; matched:number; values:Record<string,number>; omitted?:number; from:number; to:number;pairContext?:PairContext};
export type LocalCalculation = {
  version:'lifemesh.study/1'; plan:StudyPlan; engine:string; verifier:string;
  inputs:{basis:MeasurementBasis; source:string; evidence:string; count:number; fingerprint:string; excluded:SourceSeries['excluded']}[];
  result:StudyOutput;
};


export type StudyProposal={id:string; proof:string; task:StudyTask; expires:number};
export type StudyInspection={
  fields:{domain:InputRef['domain'];key:string;label:string;unit:string;count:number;groups:number;
    /** Local coverage only. No readings, identifiers, paths or conversation output. */
    firstDay?:string;lastDay?:string; labelEn?:string}[];
  coverage:Record<string,number>;
  partial:boolean;
};
export type LocalReport={kind:'inspection';data:StudyInspection}|{kind:'calculation';data:LocalCalculation};
/** Only the local authenticated UI sees input options. A receipt commits to
 * the exact evidence and plan. It never grants access or survives a new plan. */
export type LocalTableSource={sourceId:string;label:string};
export type LocalTableOptions={
  rows:number;
  headers:string[];
  pairs:{receipt:string;clock:number;column:number;usable:number;precision:'day'|'instant'}[];
};
export type LocalTableSelection={slot:string;sourceId:string;receipt:string;confirmed:true};
export interface StudyDesk {
  /** Write-only port for the Host. No session handle, history, approval or read path goes back. */
  propose(session:string,task:StudyTask):string;
  /** Private, on-device operations. */
  pending(profile:string):StudyProposal|undefined;
  dismiss(profile:string,id:string):void;
  sources(profile:string,id:string):{sources:LocalTableSource[];partial:boolean};
  columns(profile:string,id:string,slot:string,sourceId:string):LocalTableOptions;
  run(profile:string,id:string,passphrase:string,bindings?:LocalTableSelection[]):Promise<LocalReport>;
  methods(profile:string):{id:string;task:StudyPlan}[];
  retain(profile:string,id:string):void;
  forget(profile:string,method:string):void;
  reuse(profile:string,method:string):void;
}

