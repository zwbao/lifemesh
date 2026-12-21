/** Fixed SQLite operators over an already-authorized, bounded projection.
 * This module never receives a vault connection, path, SQL text or host context.
 */
import { createHash } from 'node:crypto';
import Database from 'better-sqlite3-multiple-ciphers';
import { ensureStudy as requireThat, parseStudy, STUDY_LIMITS, StudyStop } from '@lifemesh/dsh-health-core/contracts';
import type { LocalCalculation, SourceSeries, StudyOutput, StudyPlan, StudyStep, StudyValue } from '@lifemesh/dsh-health-core/contracts';
import { referenceStudy } from './reference.ts';

const DAY=86_400_000;
const bins={
  day:"'start of day'",week:"'start of day','weekday 0','-6 days'",month:"'start of month'",year:"'start of year'",
};
const aggregate={mean:'avg',median:'median',min:'min',max:'max',sum:'sum',count:'count'};
const compare={lt:'<',le:'<=',ge:'>=',gt:'>'};
const arithmetic={subtract:'-',add:'+',ratio:'*1.0/'};
const projection=(name:'a'|'b')=>`${name} AS MATERIALIZED (SELECT value->>'at' AS t,value->>'value' AS v FROM json_each(?))`;
const a=projection('a'),b=projection('b');
const aligned='p AS MATERIALIZED (SELECT a.t,a.v AS x,b.v AS y FROM a JOIN b USING(t))';
type Column = {
  unit:string; grain:'instant'|keyof typeof bins; basis:string; additive:boolean; points:StudyValue[];
};
const encode=(col:Column)=>JSON.stringify(col.points);
const origin=(s:SourceSeries)=>createHash('sha256').update(JSON.stringify([s.basis,s.source])).digest('hex');
const finite=(v:unknown)=>typeof v==='number' && Number.isFinite(v);
const validTime=(t:number)=>Number.isSafeInteger(t)&&t>=Date.UTC(1800,0,1)&&t<Date.UTC(2300,0,1);

function checkInput(plan:StudyPlan,inputs:SourceSeries[]) {
  const sources=plan.steps.filter(s=>s.op==='input');
  requireThat(inputs.length===sources.length,'unverified');
  // A civil day has no implied midnight or offset. Never join it to a
  // day derived from UTC, even when the encoded day numbers coincide.
  requireThat(new Set(inputs.map(s=>s.basis.time.zone)).size===1,'incompatible');
  let n=0;
  for (const [i,src]of inputs.entries()) {
    const spec=sources[i]!, def=src.basis;
    requireThat(def.domain===spec.domain && def.key===spec.key && src.source && src.evidence &&
      def.unit && def.version && (def.time.zone==='UTC'||(def.time.zone==='calendar'&&def.time.precision==='day')) && def.concept.system && def.concept.code,'unverified');
    requireThat(def.comparable==='verified'||def.comparable==='same-source-only','incompatible');
    requireThat(src.points.length>0,'insufficient');
    n+=src.points.length;
    requireThat(n<=STUDY_LIMITS.points,'limit');
    let prev=-Infinity;
    for(const p of src.points) {
      requireThat(validTime(p.at)&&finite(p.value)&&Math.abs(p.value)<=1e15&&p.locator,'unverified');
      requireThat(p.quality===undefined || (finite(p.quality)&&p.quality>=0&&p.quality<=1),'unverified');
      requireThat(p.at>prev,'conflict');
      if(def.time.precision==='day') requireThat(p.at%DAY===0,'incompatible');
      prev=p.at;
    }
  }
}

type Unary=Extract<StudyStep,{of:number}>;
function transform(db:Database.Database,s:Unary,c:Column):Column {
  const run=(sql:string,...params:(string|number)[])=>db.prepare(`WITH ${a} ${sql} ORDER BY at`).all(encode(c),...params) as StudyValue[];
  if(s.op==='range')return {...c,points:run('SELECT t AS at,v AS value FROM a WHERE t>=? AND t<?',Date.parse(s.from),Date.parse(s.until))};
  if(s.op==='where'){
    requireThat(c.unit===s.unit,'incompatible');
    return {...c,points:run(`SELECT t AS at,v AS value FROM a WHERE v ${compare[s.test]} ?`,s.value)};
  }
  if(s.op==='shift'){
    requireThat(c.grain==='instant'||c.grain==='day','incompatible');
    return {...c,points:run('SELECT t+? AS at,v AS value FROM a',s.days*DAY)};
  }
  requireThat(s.op==='bucket','invalid_order');
  requireThat(c.grain==='instant'||c.grain==='day','incompatible');
  requireThat(s.fn!=='sum'||c.additive,'incompatible');
  const points=run(`SELECT unixepoch(t/1000.0,'unixepoch',${bins[s.by]})*1000 AS at,
    ${aggregate[s.fn]}(v) AS value FROM a GROUP BY 1`);
  return {points,grain:s.by,unit:s.fn==='count'?'1':c.unit,additive:['sum','count'].includes(s.fn),
    basis:JSON.stringify([c.basis,s.by,s.fn])};
}

function reduce(db:Database.Database,step:StudyStep,cols:Column[]):StudyOutput {
  requireThat(step.op==='describe'||step.op==='runs'||step.op==='compare'||step.op==='correlate','invalid_plan');
  const c=cols['of'in step?step.of:step.left]!;
  const from=c.points[0]!.at,to=c.points.at(-1)!.at,matched=c.points.length,unit=c.unit;
  if(step.op==='describe'){
    const values=db.prepare(`WITH ${a} SELECT min(v) AS min,max(v) AS max,avg(v) AS mean,median(v) AS median,
      (SELECT v FROM a ORDER BY t LIMIT 1) AS first,(SELECT v FROM a ORDER BY t DESC LIMIT 1) AS last FROM a`)
      .get(encode(c)) as Record<string,number>;
    return {unit,matched,from,to,values};
  }
  if(step.op==='runs'){
    requireThat(c.grain==='day','incompatible');
    const values=db.prepare(`WITH ${a}, n AS (SELECT t/?-row_number() OVER (ORDER BY t) AS streak FROM a),
      g AS (SELECT count(*) AS days FROM n GROUP BY streak) SELECT count(*) AS runs,max(days) AS longest FROM g`)
      .get(encode(c),DAY) as Record<string,number>;
    return {unit:'day',matched,from,to,values};
  }
  const d=cols[step.right]!;
  requireThat(c.grain===d.grain,'incompatible');
  const leftN=matched,rightN=d.points.length;
  if(step.op==='compare'){
    requireThat(c.basis===d.basis&&c.unit===d.unit,'incompatible');
    const means=db.prepare(`WITH ${a},${b} SELECT (SELECT avg(v) FROM a) AS leftMean,(SELECT avg(v) FROM b) AS rightMean`)
      .get(encode(c),encode(d)) as {leftMean:number;rightMean:number};
    return {unit,matched:Math.min(leftN,rightN),from:Math.min(from,d.points[0]!.at),to:Math.max(to,d.points.at(-1)!.at),
      values:{leftN,rightN,...means,difference:means.rightMean-means.leftMean}};
  }
  // Descriptive Pearson r. Centre before multiplying. No interpolation, p-value or causal claim.
  const pair=db.prepare(`WITH ${a},${b},${aligned},means AS (SELECT avg(x) AS mx,avg(y) AS my,median(x) AS mid FROM p)
    SELECT count(*) AS n,min(t) AS first,max(t) AS last,min(x)<max(x) AND min(y)<max(y) AS varying,
    mid AS split,count(*) FILTER(WHERE x<mid) AS below,count(*) FILTER(WHERE x>mid) AS above,
    avg(y) FILTER(WHERE x<mid) AS meanBelow,avg(y) FILTER(WHERE x>mid) AS meanAbove,
    sum((x-mx)*(y-my))/sqrt(sum((x-mx)*(x-mx))*sum((y-my)*(y-my))) AS r FROM p,means`)
    .get(encode(c),encode(d)) as {n:number;first:number;last:number;varying:number;r:number|null;
      split:number;below:number;above:number;meanBelow:number|null;meanAbove:number|null};
  requireThat(pair.n>=5&&pair.varying&&pair.r!==null&&Number.isFinite(pair.r)&&Math.abs(pair.r)<=1.000000001,'insufficient');
  // Do not convert one observation into a purported group comparison.
  // Values equal to the split stay in Pearson r but not in either group.
  const {split,below,above,meanBelow,meanAbove}=pair;
  const extra=below>=2 && above>=2 && meanBelow!==null && meanAbove!==null
    ? {pairContext:{leftUnit:unit,rightUnit:d.unit,split,below,above,meanBelow,meanAbove}} : {};
  return {unit:'1',matched:pair.n,from:pair.first,to:pair.last,values:{r:Math.max(-1,Math.min(1,pair.r)),leftN,rightN},...extra};
}

function evaluate(db:Database.Database,plan:StudyPlan,inputs:SourceSeries[]) {
  const cols:Column[]=[];
  let next=0,cells=0;
  for (const s of plan.steps.slice(0,-1)){
    let col:Column;
    if(s.op==='input'){
      const source=inputs[next++]!;
      col={unit:source.basis.unit,grain:source.basis.time.precision,additive:source.basis.additive,basis:origin(source),
        points:source.points.map(({at,value})=>({at,value}))};
    }else if(s.op==='derive'){
      const left=cols[s.left]!,right=cols[s.right]!;
      requireThat(left.grain===right.grain&&left.basis===right.basis&&left.unit===right.unit,'incompatible');
      const points=db.prepare(`WITH ${a},${b},${aligned}
        SELECT t AS at,x ${arithmetic[s.fn]} y AS value FROM p ORDER BY t`)
        .all(encode(left),encode(right)) as StudyValue[];
      if(s.fn==='ratio')requireThat(!points.some(p=>p.value==null),'insufficient');
      col={...left,points,basis:JSON.stringify([left.basis,s.fn]),unit:s.fn==='ratio'?'1':left.unit,additive:false};
    }else{
      requireThat('of'in s,'invalid_order');
      col=transform(db,s,cols[s.of]!);
    }
    cells+=col.points.length;
    requireThat(cells<=4*STUDY_LIMITS.points,'limit');
    requireThat(col.points.length,'insufficient');
    requireThat(col.points.every(p=>validTime(p.at)&&finite(p.value)&&Math.abs(p.value)<=1e18),'unverified');
    cols.push(col);
  }
  return reduce(db,plan.steps.at(-1)!,cols);
}

const agree=(x:number,y:number)=>finite(x)&&finite(y)&&Math.abs(x-y)<=1e-10*Math.max(1,Math.abs(x),Math.abs(y));

// This view is secondary. Numerical ambiguity at the median hides just the
// explanation. It never rescues a failed calculation or changes the estimate.
function agreeOnContext({pairContext:x}:StudyOutput,{pairContext:y}:StudyOutput) {
  return x&&y&&x.leftUnit===y.leftUnit&&x.rightUnit===y.rightUnit&&x.above===y.above&&x.below===y.below&&
    agree(x.split,y.split)&&agree(x.meanAbove,y.meanAbove)&&agree(x.meanBelow,y.meanBelow);
}
export function verifyStudyOutput(actual:StudyOutput,expected:StudyOutput) {
  requireThat(actual.unit===expected.unit&&actual.matched===expected.matched&&actual.from===expected.from&&actual.to===expected.to,'unverified');
  requireThat(Object.keys(actual.values).length===Object.keys(expected.values).length,'unverified');
  for(const [k,x]of Object.entries(expected.values)){
    const y=actual.values[k]!;
    requireThat(agree(x,y),'unverified');
  }
}

/** In-memory scratch only. The sole data parameters are arrays of (time,value) and typed numbers. */
export function computeStudy(request:StudyPlan,inputs:SourceSeries[]):LocalCalculation {
  const plan=parseStudy(request);
  requireThat('steps'in plan,'invalid_plan');
  checkInput(plan,inputs);
  const db=new Database(':memory:');
  try {
    db.pragma('temp_store=MEMORY');
    db.pragma('trusted_schema=OFF');
    db.pragma('query_only=ON');
    requireThat(db.pragma('query_only',{simple:true})===1&&db.pragma('temp_store',{simple:true})===2,'unavailable');
    const result=evaluate(db,plan,inputs);
    const independent=referenceStudy(plan,inputs);
    verifyStudyOutput(result,independent);
    if(!agreeOnContext(result,independent))delete result.pairContext;
    const engine=(db.prepare('SELECT sqlite_version() AS version').get() as {version:string}).version;
    return {version:'lifemesh.study/1',plan,engine:'sqlite/'+engine,verifier:'independent-js/1',result,
      inputs:inputs.map(s=>({basis:s.basis,source:s.source,evidence:s.evidence,count:s.points.length,
        fingerprint:createHash('sha256').update(JSON.stringify(s)).digest('hex'),excluded:s.excluded}))};
  } catch (error) {
    if(error instanceof StudyStop)throw error;
    throw new StudyStop('unavailable');
  } finally {db.close()}
}

