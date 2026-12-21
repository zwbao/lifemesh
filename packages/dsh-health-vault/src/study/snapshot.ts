/** All source lookups run synchronously inside one vault read transaction.
 * Never infer the time of a measurement from ingestion, nor a method from its display label.
 */
import {STUDY_LIMITS,ensureStudy as check} from '@lifemesh/dsh-health-core/contracts';
import type {InputRef,MeasurementService,SourceSeries,StudyInspection,StudyPlan} from '@lifemesh/dsh-health-core/contracts';
import {analyteByLoinc,wearableByMetricType} from '@lifemesh/dsh-health-core/util';
import type {VaultDatabase} from '../database.ts';
import {labSeries,labSnapshot} from '../repos/lab-series.ts';
import {importFacts} from '../repos/jobs.ts';

export type Scope={db:VaultDatabase; profile:string; catalog:MeasurementService};
const cap=STUDY_LIMITS.points;
const utc=(precision:'instant'|'day',anchor:'start'|'measured'='measured')=>({zone:precision==='day'?'calendar' as const:'UTC' as const,anchor,precision});
const view=(db:VaultDatabase)=>!!db.prepare("SELECT 1 FROM sqlite_master WHERE type='view' AND name='lm_wearable_observations_v1'").get();

function labs({db,profile}:Scope,key:string):SourceSeries {
  const read=labSnapshot(db,{profileId:profile,loincCodes:[key]});
  const matches=read.series.filter(s=>!s.unitUnverified&&s.loincCode===key);
  check(matches.length===1,matches.length?'ambiguous':read.conflicts.length?'conflict':'insufficient');
  const s=matches[0]!,unit=s.unitUcum;
  check(s.referenceSource!=='varying'&&unit && analyteByLoinc(key)?.siUnit===unit,'incompatible');
  check(s.points.length<=cap,'limit');
  const precision=s.points[0]!.observedAt.length===10?'day':'instant';
  return {
    basis:{domain:'lab',key,concept:{system:'http://loinc.org',code:key},unit,version:'FHIR-R4/observation-2',
      time:utc(precision),comparable:'same-source-only',acquisition:'FHIR Observation',additive:false},
    source:s.key,evidence:'FHIR Observation · '+s.points[0]!.resourceUid+' … '+s.points.at(-1)!.resourceUid,
    excluded:{conflict:read.conflicts.filter(c=>c.key===s.key).reduce((n,c)=>n+c.count,0)},
    points:s.points.map(p=>{
      check((p.observedAt.length===10)===(precision==='day')&&typeof p.valueNumeric==='number'&&p.unitUcum===unit,'incompatible');
      return {at:Date.parse(p.observedAt),value:p.valueNumeric,locator:JSON.stringify([p.resourceUid,p.obsIdxId,p.provenanceTier]),
        reference:[p.refRangeLow??null,p.refRangeHigh??null]};
    }),
  };
}

function catalog({catalog,profile}:Scope,key:string):SourceSeries {
  const q=catalog.query({profileId:profile,definitionId:key,points:5000,series:1});
  check(q.catalog.version&&!q.catalog.expired&&!q.catalog.indexing&&!q.catalog.problem,'unavailable');
  const s=q.series[0];
  check(s&&s.id===key&&s.points.length,'insufficient');
  check(s.points.length===s.total,'limit');
  check(s.unit&&s.method,'incompatible');
  const precision=s.points[0]!.observedAt.length===10?'day':'instant';
  const kind=s.points[0]!.source;
  return {
    basis:{domain:'catalog',key,concept:{system:'LifeMesh measurement',code:key,version:String(s.revision)},
      version:[q.catalog.channel,q.catalog.version,q.catalog.reader].join('/'),method:s.method,acquisition:kind,device:s.device,
      specimen:s.specimen,intervalSeconds:s.windowSeconds,unit:s.unit,dimension:s.kind,time:utc(precision),
      comparable:'same-source-only',additive:false},
    source:key,evidence:'v'+q.catalog.version+' · '+s.points[0]!.sourceId+' #'+s.points[0]!.row+' … '+s.points.at(-1)!.sourceId+' #'+s.points.at(-1)!.row,
    excluded:{conflict:q.issues.find(i=>i.reason==='conflict')?.count??0},
    points:s.points.map(p=>{
      check(p.source===kind&&(p.observedAt.length===10)===(precision==='day')&&typeof p.value==='number','incompatible');
      return {at:Date.parse(p.observedAt),value:p.value,locator:JSON.stringify([p.source,p.sourceId,p.row,p.matchedBy,p.tier]),quality:p.quality};
    }),
  };
}

// Restrict the source before materialising it when every direct child of
// this input requests a range. Never truncate a longer series to fit.
function bounds(plan:StudyPlan,input:number){
  const uses=plan.steps.filter(s=>'of'in s?s.of===input:'left'in s&&(s.left===input||s.right===input));
  if(uses.length&&uses.every(s=>s.op==='range'))return uses.map(s=>[s.from+'T00:00:00.000Z',s.until+'T00:00:00.000Z']);
  return [];
}
type Wear={series_id:number;recorded_at:string;value_num:number;window_seconds:number|null;quality_score:number|null;
  source_device:string;source_sha256:string;reader:string;time_precision:string;device_known:number;unit:string;
  blob_id:string;source_version:string;method:string;record_index:number;column_index:number};
function wearable({db,profile}:Scope,key:string,ranges:string[][]):SourceSeries {
  const metric=wearableByMetricType(key);
  check(metric&&view(db),'unavailable');
  const filter=ranges.length?' AND ('+ranges.map(()=>'(recorded_at>=? AND recorded_at<?)').join(' OR ')+')':'';
  const scan=db.prepare('SELECT * FROM lm_wearable_observations_v1 WHERE profile_id=? AND metric_type=?'+filter+
    ' ORDER BY recorded_at,series_id,source_sha256,record_index,column_index LIMIT ?');
  let first:Wear|undefined,prior:number|undefined,group='',duplicates=0,count=0,last='';
  const points:SourceSeries['points']=[];
  for(const row of scan.iterate(profile,key,...ranges.flat(),2*cap+1) as IterableIterator<Wear>){
    check(++count<=2*cap,'limit');
    check(row.unit===metric.unit&&row.source_sha256&&row.source_device,'unverified');
    const id=JSON.stringify([row.reader,row.source_device,row.method,row.time_precision,row.source_version,
      row.device_known?null:row.source_sha256]);
    if(!first){first=row;group=id}
    check(id===group,'ambiguous');
    if(row.series_id===prior){duplicates++;continue}
    prior=row.series_id;
    check(points.length<cap,'limit');
    last=row.blob_id+' #'+row.record_index;
    points.push({at:Date.parse(row.recorded_at),value:row.value_num,quality:row.quality_score??undefined,
      locator:JSON.stringify([row.blob_id,row.source_sha256,row.record_index,row.column_index,row.window_seconds])});
  }
  check(first,'insufficient');
  const durations=new Set(points.map(p=>JSON.parse(p.locator)[4] as number|null));
  const interval=durations.size===1?first.window_seconds??undefined:undefined;
  const conflicts=(db.prepare('SELECT count(*) AS n FROM (SELECT recorded_at FROM lm_wearable_conflicts_v1 WHERE profile_id=? AND metric_type=? AND source_device=?'+
    filter+' GROUP BY recorded_at)').get(profile,key,first.source_device,...ranges.flat()) as {n:number}).n;
  // Counts and interval totals must not be added across overlapping windows, or across unverified cumulative samples.
  return {basis:{domain:'wearable',key,concept:{system:'LifeMesh wearable',code:key},unit:metric.unit,
    version:[first.reader,first.source_version||'unspecified',first.time_precision].join('/'),
    ...(first.device_known?{device:first.source_device}:{}),method:first.method||undefined,acquisition:first.reader,
    intervalSeconds:interval,time:utc('instant','start'),additive:false,comparable:'same-source-only'},
    points,source:group,evidence:first.blob_id+' #'+first.record_index+' … '+last,
    excluded:{duplicate:duplicates,conflict:conflicts}};
}

export function snapshot(scope:Scope,plan:StudyPlan,slots:ReadonlyMap<string,SourceSeries>=new Map()):SourceSeries[]{
  const inputs:SourceSeries[]=[];
  let n=0;
  for(const [i,s]of plan.steps.entries())if(s.op==='input'){
    const src=s.domain==='slot'?slots.get(s.key):s.domain==='lab'?labs(scope,s.key):s.domain==='catalog'?catalog(scope,s.key):wearable(scope,s.key,bounds(plan,i));
    check(src,'permission');
    n+=src.points.length;
    check(n<=cap,'limit');
    inputs.push(src);
  }
  return inputs;
}

export function inspect(scope:Scope):StudyInspection{
  const {db,profile,catalog}=scope;
  const facts=importFacts(db,profile);
  const fields:StudyInspection['fields']=[];
  // Inspection discloses coverage only to the unlocked, approved local view.
  // Never merge counts across units or infer a recording date from an import.
  for(const s of labSeries(db,{profileId:profile})){
    if(!s.loincCode||s.unitUnverified||!s.points.length)continue;
    const prior=fields.find(f=>f.domain==='lab'&&f.key===s.loincCode&&f.unit===s.unitUcum);
    const firstDay=s.points[0]!.observedAt.slice(0,10);
    const lastDay=s.points.at(-1)!.observedAt.slice(0,10);
    if(prior){
      ++prior.groups;
      prior.count+=s.points.length;
      if(firstDay<prior.firstDay!)prior.firstDay=firstDay;
      if(lastDay>prior.lastDay!)prior.lastDay=lastDay;
    }else{
      const name=analyteByLoinc(s.loincCode);
      fields.push({domain:'lab',key:s.loincCode,label:name?.zh??s.analyteName,labelEn:name?.en??s.analyteName,
        unit:s.unitUcum,count:s.points.length,groups:1,firstDay,lastDay});
    }
  }
  if(view(db)){
    const summaries=db.prepare(`SELECT metric_type,unit,count(DISTINCT series_id) AS n,
      min(recorded_at) AS start_at,max(recorded_at) AS end_at,
      count(DISTINCT json_array(source_device,reader,method,source_version,time_precision,CASE WHEN device_known=0 THEN source_sha256 END)) AS groups_n
      FROM lm_wearable_observations_v1 WHERE profile_id=? GROUP BY metric_type,unit`).all(profile) as
      {metric_type:string;unit:string;n:number;groups_n:number;start_at:string;end_at:string}[];
    for(const row of summaries){
      const name=wearableByMetricType(row.metric_type);
      fields.push({domain:'wearable',key:row.metric_type,label:name?.zh??row.metric_type,labelEn:name?.en??row.metric_type,
        unit:row.unit,count:row.n,groups:row.groups_n,firstDay:row.start_at.slice(0,10),lastDay:row.end_at.slice(0,10)});
    }
  }
  const q=catalog.query({profileId:profile,points:1,series:60});
  const stale=!!q.catalog.expired||!!q.catalog.indexing||!!q.catalog.problem;
  if(!stale)for(const s of q.series)if(s.unit)fields.push({domain:'catalog',key:s.id,label:s.labels.zh??s.labels.en??s.id,labelEn:s.labels.en??s.labels.zh??s.id,unit:s.unit,count:s.total,groups:1});
  return {fields:fields.slice(0,120),coverage:{originals:facts.files.encryptedOriginals,archives:facts.files.archivedOnly,
    pending:facts.files.waitingForDefinition,review:facts.files.reviews,failures:facts.files.failedAttempts,
    running:facts.files.processing,tables:q.totalSources,datasets:facts.omics.datasets??0},
    partial:stale||q.totalSeries>q.series.length||fields.length>120||
      facts.wearables.stored>fields.filter(f=>f.domain==='wearable').reduce((n,f)=>n+f.count,0)};
}

