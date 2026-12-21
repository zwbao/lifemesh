import {progressLabel,watchProcessing} from '../progress.js';
import {t} from '../language.js';
import {InputError, api, query } from '../api.js';
import { busy, button, card, confirmDialog, empty, field, fmt, h, input, kv, lineChart, modal, notice, pre, select, table, toast } from '../ui.js';
import { renderMeasurements } from './measurements.js';
import { errorNotice, ingestPanel, tierBadge } from './common.js';
import { labDate, labFlag, labValue, resumeQuestion } from './lab-context.js';
import { duration, reading, recordDate } from './history-notes.js';
import { WEARABLE_LABEL } from './overview.js';

const sleepLabels={
  sleep_recorded_min:t('睡眠时长（含补觉）','Recorded sleep including naps'),
  sleep_main_min:t('主睡眠时长','Main sleep'),
};
const recordsCount=n=>fmt.int(n)+t(' 条',n===1?' record':' records');
const unitLabel=unit=>unit==='{steps}'?t('步','steps'):unit;
// The chart already contains these device-day values. A lookup must not
// read other devices, load the user's files, or imply minute-level coverage.
function dayLookup(result,unit) {
  const day=input({type:'date','aria-label':t('核对穿戴日期','Check wearable date')});
  const resultText=h('span',{role:'status'});
  const read=()=>{
    const point=result.points.find(p=>p.date===day.value);
    resultText.textContent=!day.value?'':point?
      day.value+' · '+String(point.amount)+' '+unit+' · '+fmt.int(point.count)+t(' 条样本',' readings'):
      t('当前图表没有这一天的可用数值。请核对日期范围、缺测或记录冲突。','No usable value on this date. Check the range, gaps and conflicting records.');
  };
  day.addEventListener('input',read);
  const order=select([['high',t('最高','Highest')],['low',t('最低','Lowest')],['latest',t('最近','Latest')]],{'aria-label':t('日值排序','Sort daily values')});
  const preview=h('div');
  const show=()=>{
    const points=[...result.points].sort((a,b)=>
      (order.value==='high'?b.amount-a.amount:order.value==='low'?a.amount-b.amount:0) || b.date.localeCompare(a.date));
    preview.replaceChildren(table([t('日期','Date'),t('日值 · ','Daily value · ')+unit,t('样本数','Readings')],points.slice(0,10),p=>[p.date,String(p.amount),p.count]));
  };
  order.addEventListener('change',show);
  const details=h('details',{class:'lm-history-evidence'},
    h('summary',{},t('按日期核对日值','Check daily values')),
    h('div',{class:'lm-row'},field(t('核对日期','Check date'),day),field(t('排序','Sort'),order),resultText),
    h('p',{class:'lm-small lm-muted'},t('最多列出 10 天，数值相同则优先显示最近日期。','Up to 10 days, with newer dates first for ties.')),preview,
    h('p',{class:'lm-small lm-muted'},t('仅核对图表范围内的日值，无法确认每分钟是否有记录。试用读数不参与计算。','Only charted daily values are included. They cannot confirm minute-by-minute coverage. Trial readings are excluded.')));
  details.addEventListener('toggle',()=>{if(details.open)show();});
  return details;
}
function sleepReadings(ctx,result,span){
  const rows=result.points;
  const bound=input({type:'number',min:0,max:24,step:'any','aria-label':t('睡眠时长上限（小时）','Sleep threshold (hours)'),placeholder:t('小时','Hours')});
  const tally=h('span',{role:'status'});
  const count=()=>{
    const hours=bound.valueAsNumber;
    const valid=Number.isFinite(hours) && bound.validity.valid;
    const hits=valid?rows.filter(d=>d.amount<hours*60):[];
    tally.textContent=valid?t('记录少于 '+hours+' 小时的有 '+hits.length+' 天，共 '+rows.length+' 个有效日。',
      hits.length+' of '+rows.length+' recorded days were under '+hours+' hours. '):
      bound.value?t('请填写 0 到 24 之间的小时数。','Enter a number of hours from 0 to 24.'):'';
    if(hits.length && result.origins.length===1) {
      // A change of the calendar day minus its ordinal starts a new run.
      // This uses only the already displayed chart, no second archive scan.
      const groups=Object.values(Object.groupBy(hits,(d,i)=>Date.parse(d.date)/86400000-i));
      const sizes=Object.entries(Object.groupBy(groups,g=>g.length));
      tally.textContent+=sizes.map(([days,r])=>days==='1'?t('单日 '+r.length+' 次',r.length+' isolated days'):
        t('连续 '+days+' 天 '+r.length+' 段',r.length+' runs of '+days+' days')).join(t('，',', '))+
        t('。仅统计所选范围，缺测日断开。','. Missing days break runs within this range.');
    } else if(valid && result.origins.length>1)tally.textContent+=t('多个来源之间不统计连续天数。','Consecutive days are not counted across sources.');
    ctx.state.sleepBound=valid?hours:undefined;
  };
  if(ctx.state.sleepBound!=null)bound.value=String(ctx.state.sleepBound);
  bound.addEventListener('input',count);count();
  const format=duration;
  const values=rows.map(r=>r.amount).sort((a,b)=>a-b);
  const median=(values[Math.floor(values.length/2)]+values[Math.floor((values.length-1)/2)])/2;
  const days=span?t(span+' 天中 '+rows.length+' 天可用，另有 '+(span-rows.length)+' 天无可用值。',rows.length+' of '+span+' days available, '+(span-rows.length)+' missing. '):
    t(rows.length+' 个有效日。',rows.length+' recorded days. ');
  const details=h('details',{class:'lm-history-evidence'},h('summary',{},t('查看每天的记录','View daily records')));
  // Avoid allocating thousands of hidden table rows during ordinary browsing.
  details.addEventListener('toggle',()=>{
    if(details.open && details.childElementCount===1)
      details.append(table([t('睡眠结束日','Sleep end date'),t('已记录时长','Recorded duration'),t('分钟数','Minutes')],
        [...rows].reverse(),r=>[r.date,format(r.amount),reading(r.amount)]));
  });
  return h('div',{class:'lm-stack'},
    h('strong',{},days+(values.length && result.origins.length===1?t('中位数约 ','Approximate median ')+format(median):'')),
    h('p',{class:'lm-small lm-muted'},result.metric==='sleep_main_min'?
      t('按睡眠结束日取每天最长一段。','Longest session by sleep end date. '):
      t('按睡眠结束日合计，含补觉。','Total by sleep end date, including naps. '),
      t('重叠只算一次，排除仅在床、清醒和间隙。缺失值不算零。来源变化或漏记可能影响比较。',
        'Overlaps count once. Awake periods, gaps and time only in bed are excluded. Missing values are not zero. Different sources or gaps may affect comparisons.')),
    h('div',{class:'lm-row'},field(t('少于几小时','Under how many hours'),bound),tally),details);
}

const CLINICAL_TYPES = ['DocumentReference', 'Encounter', 'DiagnosticReport', 'Condition', 'Procedure', 'Immunization', 'CarePlan'];
const MED_TYPES = ['MedicationRequest', 'MedicationStatement', 'Medication', 'AllergyIntolerance', 'Condition'];
const TABS = [
  ['all', t('全部文件','All files')], ['labs',t('化验指标','Lab tests')], ['wearables',t('穿戴记录','Wearables')],
  ['omics',t('专项检测','Specialized tests')], ['measurements',t('其他检测','Other tests')],
  ['clinical', t('就诊记录','Visits')], ['meds',t('用药与过敏','Medication and allergies')],
];

const recordTypes = {
  DocumentReference:t('文档','Document'), Encounter:t('就诊','Visit'), DiagnosticReport:t('检查报告','Report'),
  Condition:t('诊断','Condition'), Procedure:t('诊疗操作','Procedure'), Immunization:t('疫苗接种','Immunization'),
  CarePlan:t('照护计划','Care plan'), MedicationRequest:t('处方','Prescription'),
  MedicationStatement:t('用药记录','Medication history'), Medication:t('药物','Medication'),
  AllergyIntolerance:t('过敏或不耐受','Allergy or intolerance'), Observation:t('检测记录','Measurement'),
};
const recordType=row=>recordTypes[row.resourceType] ?? t('记录','Record');
const current=(ctx,profile,node)=>profile===ctx.profileId && node.isConnected;

function resourceTable(ctx, rows, {allowDelete=false, emptyText}={}) {
  const profile=ctx.profileId;
  const headers=[t('类型','Type'),t('内容','Details'),t('日期','Date'),t('来源','Source'),t('操作','Actions')];
  return table(headers,rows,row=>{
    const open=busy(t('查看','View'),async event=>{
      const target=event.currentTarget;
      if(!current(ctx,profile,target))return;
      const resource=row.fhirJson?row:await api.get(query('/ui/resource',{profile_id:profile,uid:row.resourceUid}));
      if(!current(ctx,profile,target)||(!row.fhirJson && resource.profileId!==profile))return;
      const original=resource.fhirJson;
      const view=modal({title:recordType(row),wide:true,body:[
        kv([[t('内容','Details'),row.summary],
          [t('记录日期','Record date'),recordDate(resource.effectiveDate ?? row.effectiveDate,true)],
          [t('来源','Source'),original?.meta?.source==='urn:lifemesh:manual'?t('手动添加','Manual entry'):tierBadge(resource.provenanceTier ?? row.tier)],
          [t('本人核对','Personal review'),resource.userVerified?t('已确认','Confirmed'):t('未确认','Unconfirmed')]]),
        h('details',{},h('summary',{},t('查看完整记录','Full record')),pre(original)),
      ],actions:[button(t('完成','Done'),()=>view.close(),'primary')]});
      ctx.onCleanup(view.close);
    },'sm');
    const caption=recordType(row)+' '+recordDate(row.effectiveDate)+' '+(row.summary||'');
    open.setAttribute('aria-label',t('查看 ','View ')+caption);
    const remove=allowDelete?busy(t('删除','Delete'),async event=>{
      const target=event.currentTarget;
      if(!current(ctx,profile,target))return;
      const subject=ctx.state.activeProfile?.displayName ?? t('当前档案','Current profile');
      const ok=await confirmDialog(t('从当前档案删除记录？','Delete this record from the current profile?'),[
        h('strong',{},subject),h('p',{},caption),
        h('p',{},t('仅删除当前档案的这条记录，不能在这里撤销。','This removes only this record from the current profile. You cannot undo it here.')),
        row.resourceType==='Observation'?h('p',{},t('这条记录中的各项读数将一并移除，相关趋势可能发生变化。','All readings in this record will be removed and related trends may change.')):null,
      ],{danger:true,confirmLabel:t('删除','Delete')});
      if(!ok||!current(ctx,profile,target))return;
      await api.del('/ui/resources',{resource_uid:row.resourceUid,profile_id:profile});
      if(!current(ctx,profile,target))return;
      toast(t('已从当前档案删除','Removed from this profile'),'ok');
      ctx.rerender();
    },'sm danger'):null;
    remove?.setAttribute('aria-label',t('删除 ','Delete ')+caption);
    return [recordType(row),row.summary||'—',recordDate(row.effectiveDate,true),
      h('div',{},tierBadge(row.tier),row.userVerified?h('div',{class:'lm-small lm-muted'},t('本人已确认','Confirmed by you')):null),
      h('div',{class:'lm-row'},open,remove)];
  },{emptyMessage:emptyText});
}

function savedObservations(ctx) {
  const profile=ctx.profileId;
  const body=h('div',{role:'status'});
  const panel=h('details',{class:'lm-history-evidence'},
    h('summary',{},t('已保存的原始记录','Saved source records')),
    h('p',{class:'lm-small lm-muted'},t('含未进入化验趋势的检测记录。可查看原始数值和日期。','Includes saved measurements outside lab trends. Check their original values and dates here.')),body);
  async function load() {
    body.textContent=t('正在读取…','Loading…');
    try {
      const {resources}=await api.get(query('/ui/resources',{profile_id:profile,types:'Observation'}));
      if(!current(ctx,profile,panel))return;
      body.replaceChildren(resourceTable(ctx,resources,{allowDelete:true,emptyText:t('当前档案没有检测记录。','No measurements for this profile.')}));
      if(resources.length===2000)body.prepend(t('最多列出 2,000 条记录。','Showing up to 2,000 records.'));
    } catch(error) {
      if(current(ctx,profile,panel))body.replaceChildren(errorNotice(error,busy(t('重试','Retry'),load,'sm')));
    }
  }
  panel.addEventListener('toggle',()=>{if(panel.open && !body.childNodes.length)void load();});
  return panel;
}

// A day-only Observation is valid. Only convert a supplied wall clock, and
// reject times normalized across a daylight-saving gap before any write.
function localInstant(day,time) {
  const date=new Date(day+'T'+time);
  if(!Number.isFinite(date.getTime()) || [date.getFullYear(),date.getMonth()+1,date.getDate(),date.getHours(),date.getMinutes()]
    .some((v,i)=>v!==Number((day+'-'+time).split(/[-:]/)[i]))) {
    throw new InputError(t('该时间在本机时区不存在，请核对。','That time does not exist in the local time zone. Check the date and time.'));
  }
  return date.toISOString();
}

function manualForm(ctx, fields, save) {
  const profile=ctx.profileId;
  const message=h('div',{role:'alert',class:'lm-small'});
  const form=h('form',{class:'lm-form lm-form--2',onsubmit:event=>event.preventDefault()},...fields);
  const submit=busy(t('保存记录','Save record'),async event=>{
    event.preventDefault();
    message.replaceChildren();
    if(!current(ctx,profile,form)||!form.reportValidity())return;
    try {
      const result=await save(profile);
      if(!current(ctx,profile,form))return;
      toast(result?.text ?? t('已保存到当前档案','Saved to the current profile'),result?.kind ?? 'ok');
      ctx.rerender();
    } catch(error) {
      if(current(ctx,profile,form))message.replaceChildren(notice(error.message,'warn'));
    }
  },'primary');
  submit.type='submit';
  form.append(h('div',{class:'lm-row lm-span-2'},submit,message));
  return form;
}

function manualLab(ctx,patientId) {
  const name=input({placeholder:t('例如，低密度脂蛋白胆固醇','e.g. LDL cholesterol'),required:true});
  const loinc=input({placeholder:'13457-7'});
  const code=h('details',{},h('summary',{},t('填写标准编码（选填）','Standard code (optional)')),
    field(t('报告上的 LOINC 编码','LOINC code on report'),loinc,t('只填写报告注明的编码。','Use only the code printed on the report.')));
  const value=input({type:'number',step:'any',placeholder:'5.4',required:true});
  const unit=input({placeholder:'mmol/L'});
  const day=input({type:'date',max:'9999-12-31',required:true});
  const clock=input({type:'time'});
  const form=manualForm(ctx,[
    field(t('指标名称','Test name'),name),code,
    field(t('数值','Value'),value),field(t('单位','Unit'),unit),
    field(t('测量日期','Measurement date'),day),
    field(t('测量时间（选填）','Time (optional)'),clock,Intl.DateTimeFormat().resolvedOptions().timeZone+t(' · 留空只保存日期',' · Leave blank to save only the date')),
  ],async profile=>{
    const text=name.value.trim(), coding=loinc.value.trim(), units=unit.value.trim();
    if(!text||!Number.isFinite(value.valueAsNumber))throw new InputError(t('请核对指标名称和数值。','Check the test name and value.'));
    if(coding && !/^\d{1,7}-\d$/.test(coding)) {
      code.open=true;
      loinc.focus();
      throw new InputError(t('请核对报告上的标准编码，或将此项留空。','Check the code on the report or leave it blank.'));
    }
    const observation={
      resourceType:'Observation', status:'final',
      code:{text,...(coding?{coding:[{system:'http://loinc.org',code:coding,display:text}]}:{})},
      subject:{reference:'Patient/'+patientId},
      effectiveDateTime:clock.value?localInstant(day.value,clock.value):day.value,
      valueQuantity:{value:value.valueAsNumber,...(units?{unit:units,system:'http://unitsofmeasure.org',code:units}:{})},
    };
    await api.post('/ui/resources',{profile_id:profile,fhir_json:observation,tier:'Tier3'});
    return {text:t('化验已保存，可在原始记录中核对。','Lab result saved. Review it under Saved source records.')};
  });
  form.setAttribute('aria-label',t('手动添加化验记录','Add a lab result'));
  return form;
}

function manualWearable(ctx,vocabulary) {
  const metric=select(Object.entries(WEARABLE_LABEL),{value:'resting_hr'});
  const unit=input({required:true});
  const preferred=()=>vocabulary.find(v=>v.key===metric.value)?.unit;
  const setUnit=()=>{unit.value=unitLabel(preferred())??'';};
  setUnit();
  metric.addEventListener('change',setUnit);
  const day=input({type:'date',max:'9999-12-31',required:true});
  const clock=input({type:'time',required:true});
  const value=input({type:'number',step:'any',required:true});
  const form=manualForm(ctx,[
    field(t('指标','Measure'),metric),field(t('测量日期','Measurement date'),day),
    field(t('测量时间','Measurement time'),clock,Intl.DateTimeFormat().resolvedOptions().timeZone),
    field(t('数值','Value'),value),field(t('单位','Unit'),unit),
  ],async profile=>{
    if(!unit.value.trim()||!Number.isFinite(value.valueAsNumber))throw new InputError(t('请核对数值与单位。','Check the value and unit.'));
    const sample={metric_type:metric.value,recorded_at:localInstant(day.value,clock.value),
      value:value.valueAsNumber,unit:unit.value.trim()===unitLabel(preferred())?preferred():unit.value.trim(),source_device:'manual'};
    const result=await api.post('/ui/wearables',{profile_id:profile,samples:[sample]});
    if(current(ctx,profile,metric)) {
      ctx.state.wearableMetric=sample.metric_type;
      ctx.state.wearableRange='all';
    }
    if(result.conflicted)return {text:t('同一时刻有不同读数，已保留两条记录，均未计入统计。','Conflicting readings at the same time. Both are kept and excluded from statistics.'),kind:'warn'};
    if(result.merged)return {text:t('这条记录已保存，无需重复添加。','Already saved. No duplicate was added.')};
  });
  form.setAttribute('aria-label',t('手动添加穿戴记录','Add a wearable reading'));
  return form;
}

async function renderTab(holder, tab, ctx) {
  const profileId = ctx.profileId;
  holder.replaceChildren(h('div', { class: 'lm-muted' }, t('加载中…','Loading…')));
  const loaders = {
    measurements: () => renderMeasurements(holder, ctx),
    async clinical() {
      const [rows,detail]=await Promise.all([
        api.get(query('/ui/resources',{profile_id:profileId,types:CLINICAL_TYPES.join(',')})),
        api.get(query('/ui/profiles/detail',{profile_id:profileId})).catch(()=>null),
      ]);
      if(!current(ctx,profileId,holder))return;
      holder.replaceChildren(card({title:t('就诊记录','Visits'),sub:recordsCount(rows.resources.length),
        body:resourceTable(ctx,rows.resources,{allowDelete:true,emptyText:t('当前档案暂无就诊或诊断记录。','No visit or diagnosis records for this profile.')})}));
      if(!rows.resources.length)holder.append(h('div',{class:'lm-inline-choices'},
        h('a',{href:'#vault?tab=labs'},t('查看化验指标','View lab results')),
        h('a',{href:'#vault?tab=wearables'},t('查看穿戴记录','View wearable records'))));
      if(detail?.patientId)holder.append(h('details',{class:'lm-history-evidence'},
        h('summary',{},t('手动添加化验记录','Add a lab result')),manualLab(ctx,detail.patientId)));
    },
    async labs() {
      const [history,detail]=await Promise.all([
        api.get(query('/ui/labs',{profile_id:profileId,history:'all'})),
        api.get(query('/ui/profiles/detail',{profile_id:profileId})).catch(()=>null),
      ]);
      if(!current(ctx,profileId,holder))return;
      const add=detail?.patientId?h('details',{class:'lm-history-evidence'},
        h('summary',{},t('手动添加记录','Add a reading')),manualLab(ctx,detail.patientId)):
        notice([t('暂时无法读取当前档案，手动添加不可用。','Profile unavailable. Manual entry is temporarily unavailable. '),
          busy(t('重试','Retry'),()=>renderTab(holder,'labs',ctx),'sm')],'warn');
      let recent;
      let series=history.series;
      if(!series.length) {
        holder.replaceChildren(card({title:t('化验指标','Lab tests'),body:empty(t('还没有可绘制的化验趋势。请查看原始记录，或在全部文件中核对待确认的项目。','No lab trend yet. Check saved records or review pending items in All files.'))}),add,savedObservations(ctx));
        return;
      }
      const range=select([['recent',t('近 730 天','Last 730 days')],['all',t('全部历史','All dates')]],{value:'all','aria-label':t('化验时间范围','Lab date range')});
      const selector=select([],{'aria-label':t('化验项目','Lab test')});
      const chart=h('div');
      const points=h('div');
      const explanation=h('div',{class:'lm-small lm-muted',role:'status'});
      const warning=h('div',{role:'alert'});
      const reference=p=>{
        const low=Number.isFinite(p.refRangeLow),high=Number.isFinite(p.refRangeHigh);
        if(low&&high)return reading(p.refRangeLow)+'–'+reading(p.refRangeHigh);
        if(low)return t('下限 ','Lower bound ')+reading(p.refRangeLow);
        if(high)return t('上限 ','Upper bound ')+reading(p.refRangeHigh);
        return '—';
      };
      const draw=()=>{
        const s=series[Number(selector.value)];
        if(!s) {
          explanation.textContent=t('这段时间没有化验结果。切换到“全部历史”可查看更早记录。','No results in this period. Select All dates for older records.');
          points.replaceChildren();chart.replaceChildren();return;
        }
        const values=s.points.filter(p=>Number.isFinite(p.valueNumeric)&&Number.isFinite(Date.parse(p.observedAt)));
        const timed=s.points.some(p=>p.observedAt?.includes('T'));
        const dayOnly=values.some(p=>!p.observedAt.includes('T'));
        const shared=!s.unitUnverified && s.referenceSource!=='varying';
        const last=s.points.at(-1);
        const message=s.unitUnverified?t('单位未确认，仅列出记录值，不用于自动比较。','Unit unverified. These values are excluded from automatic comparisons.'):
          s.referenceSource==='varying'?t('各次参考区间不同或不完整，请逐条核对。','Reference intervals differ or are incomplete. Check each result.'):
          s.referenceSource==='dictionary'?t('图中使用通用参考区间，原始记录未提供统一区间。','The chart uses a general reference interval. The records do not share a reported interval.'):'';
        const more=s.pointCount>s.points.length;
        explanation.replaceChildren(h('div',{},
          last?h('div',{class:'lm-row'},h('strong',{},recordDate(last.observedAt,true)+' · '+labValue(last,s)),
            last.interpretationFlag?labFlag(last.interpretationFlag):null):null,
          h('div',{},recordsCount(s.pointCount??s.points.length),
            more?t('，显示最近 '+s.points.length+' 条','. Showing the latest '+s.points.length):'',
            s.points.length===1?t(' · 仅一次，尚不能比较变化',' · One result only'):'',
            timed?' · '+Intl.DateTimeFormat().resolvedOptions().timeZone:''),
          message?h('div',{},message):null));
        chart.replaceChildren(...(values.length?[lineChart({
          dayOnly, width:Math.max(300,Math.min(chart.clientWidth||760,880)),yLabel:s.analyteName+' · '+(s.unitUcum||t('记录值','Result')),
          low:shared?s.refRangeLow:undefined,high:shared?s.refRangeHigh:undefined,
          series:[{name:s.analyteName,unit:s.unitUcum,points:values.map(p=>({
            t:Date.parse(dayOnly?recordDate(p.observedAt):p.observedAt),y:p.valueNumeric,flag:p.interpretationFlag,
            title:[s.analyteName,recordDate(p.observedAt,true),labValue(p,s),p.interpretationFlag].filter(Boolean).join(' · '),
          }))}],
        })]:[]));
        const showRaw=s.points.some(p=>p.rawValueText && p.rawValueText.replace(/\s/g,'')!==labValue(p,s).replace(/\s/g,''));
        const reversed=[...s.points].reverse();
        // In a narrow pane, keep source, flag and reference interval next to the value.
        const compact=points.clientWidth>0 && points.clientWidth<560;
        const entries=compact?table([t('日期与来源','Date and source'),t('记录值与标记','Result and flag')],reversed,p=>[
          h('div',{},labDate(ctx,p),h('div',{class:'lm-small'},tierBadge(p.provenanceTier))),
          h('div',{},h('strong',{},labValue(p,s)),p.interpretationFlag?[' ',labFlag(p.interpretationFlag)]:null,
            h('div',{class:'lm-small lm-muted'},t('参考区间 ','Reference '),reference(p)),
            showRaw && p.rawValueText?h('div',{class:'lm-small'},t('原始值 ','Original '),p.rawValueText):null),
        ]):table([t('日期','Date'),t('记录值','Result'),t('标记','Flag'),t('参考区间','Reference interval'),t('来源','Source'),
          ...(showRaw?[t('原始值','Original value')]:[])],reversed,p=>[
            labDate(ctx,p),labValue(p,s),labFlag(p.interpretationFlag),reference(p),tierBadge(p.provenanceTier),
            ...(showRaw?[p.rawValueText||'—']:[]),
          ]);
        points.replaceChildren(entries);
        if(s.loincCode||s.originalName)points.append(h('details',{class:'lm-history-evidence'},
          h('summary',{},t('项目说明','Test details')),
          kv([[t('记录名称','Recorded name'),s.originalName],[t('标准编码','Standard code'),s.loincCode]]),
          h('p',{class:'lm-small lm-muted'},t('来源、方法、单位或时间精度不同的记录可能分组显示。标记来自记录或对应的参考区间。','Sources, methods, units and time precision can split results into separate groups. Flags come from records or their reference intervals.'))));
      };
      const fill=()=>{
        let index=series.findIndex(s=>s.key===ctx.state.labFocus);
        if(index<0 && ctx.state.labFocus)index=series.findIndex(s=>s.loincCode===ctx.state.labFocus);
        const names=new Map();
        series.forEach(s=>names.set(s.analyteName,(names.get(s.analyteName)||0)+1));
        const seen=new Map();
        selector.replaceChildren(...series.map((s,i)=>{
          const duplicate=names.get(s.analyteName)>1;
          const n=(seen.get(s.analyteName)||0)+1;
          seen.set(s.analyteName,n);
          const suffix=duplicate?[s.unitUcum,recordDate(s.points.at(-1)?.observedAt),t('第 '+n+' 组','Group '+n)]:[];
          return h('option',{value:String(i)},[s.analyteName,...suffix].filter(Boolean).join(' · '));
        }));
        const marked=series.findIndex(s=>s.latest?.flag && !['N','NEG'].includes(s.latest.flag));
        if(index!==-1)selector.value=String(index);
        else if(marked!==-1)selector.value=String(marked);
        selector.hidden=!series.length;
        draw();
      };
      selector.addEventListener('change',()=>{ctx.state.labFocus=series[Number(selector.value)]?.key;draw();});
      const update=async()=>{
        range.disabled=true;
        warning.replaceChildren();
        try {
          if(range.value==='recent'&&!recent)recent=await api.get(query('/ui/labs',{profile_id:profileId,days:730}));
          if(!current(ctx,profileId,holder))return;
          series=(range.value==='all'?history:recent).series;
          fill();
        } catch(error) {
          if(!current(ctx,profileId,holder))return;
          const retry=range.value;
          range.value=series===recent?.series?'recent':'all';
          warning.replaceChildren(errorNotice(error,busy(t('重试','Retry'),()=>{range.value=retry;return update();},'sm')));
        } finally {range.disabled=false;}
      };
      range.addEventListener('change',update);
      holder.replaceChildren(card({title:t('化验趋势','Lab trends'),head:h('div',{class:'lm-timeline-controls'},selector,range),body:[warning,explanation,chart,points]}),
        ...[resumeQuestion(ctx)].filter(Boolean),add,savedObservations(ctx));
      fill();
    },
    async meds() {
      const {resources}=await api.get(query('/ui/meds',{profile_id:profileId}));
      if(!current(ctx,profileId,holder))return;
      holder.replaceChildren(card({
        title:t('用药与过敏','Medication and allergies'),sub:recordsCount(resources.length),
        body:resourceTable(ctx,resources,{emptyText:t('当前档案暂无用药、过敏或诊断记录。','No medication, allergy or diagnosis records for this profile.')}),
      }));
    },
    async wearables() {
      const {channels,canReadSleep,missingSleep,vocabulary}=await api.get(query('/ui/wearables/inventory',{profile_id:profileId}));
      if(!current(ctx,profileId,holder))return;
      const available = new Map(channels.map(c=>[c.metric,c]));
      const extra=canReadSleep?Object.entries(sleepLabels):[];
      const chosen = available.has(ctx.state.wearableMetric) || extra.some(([k])=>k===ctx.state.wearableMetric) ? ctx.state.wearableMetric :
        available.has('resting_hr') ? 'resting_hr' : channels[0]?.metric ?? extra[0]?.[0] ?? 'resting_hr';
      const metric = select(channels.length || extra.length ? [...extra,...channels.map(c=>[c.metric,WEARABLE_LABEL[c.metric]??c.metric])] : Object.entries(WEARABLE_LABEL),
        { value:chosen,'aria-label':t('穿戴指标','Wearable measure') });
      const options=new Set([7,14,30,90,183,365]);
      const hint=Number(ctx.state.wearableRange);
      if(Number.isInteger(hint)&&hint>0&&hint<=366)options.add(hint);
      const windows=[...options].sort((a,b)=>a-b).map(n=>[String(n),t('近 '+n+' 天','Last '+n+' days')]);
      const saved=ctx.state.wearableDates;
      const bands=(saved?.metric===chosen?saved.bands:[])??[];
      const presets=bands.map(({from,to},i)=>['period'+i,from+t(' 至 ',' to ')+to]);
      const range=select([...presets,...windows,['all',t('全部历史','All dates')],['custom',t('自选日期','Custom dates')]],{'aria-label':t('穿戴时间范围','Wearable date range')});
      const start=input({type:'date','aria-label':t('穿戴开始日期','Wearable start date')});
      const last=input({type:'date','aria-label':t('穿戴结束日期','Wearable end date')});
      const custom=h('div',{class:'lm-row',hidden:true},
        field(t('开始日期','Start date'),start),field(t('结束日期','End date'),last),
        button(t('应用日期','Apply dates'),()=>load(),'sm'));
      if(saved?.manual){start.value=saved.manual.from;last.value=saved.manual.to;}
      const chart = h('div', {'aria-live':'polite'});
      const summary = h('div', {class:'lm-small lm-muted', role:'status'});
      let request=0;
      const load = async (chooseDefault=false) => {
        const seq = ++request;
        const selected=metric.value;
        const latest=available.get(selected)?.latest;
        const older=latest && Date.parse(latest)<Date.now()-90*86400000;
        if (chooseDefault) {
          const preset=ctx.state.wearableRange;
          range.value=preset && [...range.options].some(o=>o.value===preset)?preset:(older?'all':'90');
        }
        custom.hidden=range.value!=='custom';
        const all=range.value==='all';
        chart.replaceChildren(h('div', { class: 'lm-muted' }, t('加载中…','Loading…')));
        summary.replaceChildren();
        ctx.state.wearableMetric=selected;
        try {
          const band=range.value==='custom'?{from:start.value,to:last.value}:
            range.value.startsWith('period')?bands[Number(range.value.slice(6))]:null;
          if(band && (!band.from || !band.to || band.from>band.to || (range.value==='custom' && (!start.validity.valid || !last.validity.valid)))) {
            chart.replaceChildren(t('请选择开始和结束日期，再应用日期。','Choose valid start and end dates, then apply.'));return;
          }
          const span=band?1+(Date.parse(band.to)-Date.parse(band.from))/86400000:all?0:Number(range.value);
          if (!Number.isSafeInteger(span) || span>36525) {chart.replaceChildren(t('请选择有效的日历区间。','Choose a valid date range.'));return;}
          const end=band?new Date(band.to+'T00:00:00'):new Date();
          end.setHours(0,0,0,0);end.setDate(end.getDate()+1);
          const begin=new Date(end);begin.setDate(begin.getDate()-span);
          if (range.value==='custom')ctx.state.wearableDates={metric:selected,bands,manual:band};
          const result = await api.get(query('/ui/wearables',{profile_id:profileId,metric:selected,granularity:'raw',view:'chart',
            ...(all?{}:{from:begin.toISOString(),to:end.toISOString()})}));
          if(request!==seq || !current(ctx,profileId,holder))return;
          const unit=unitLabel(result.unit);
          const name=sleepLabels[selected]??WEARABLE_LABEL[selected]??result.name??selected;
          const asPoint=p=>({t:Date.parse(p.date),y:p.amount,title:p.date+' · '+reading(p.amount)+' '+unit});
          const series=[{name,unit,points:result.points.map(asPoint),maxGapDays:1.1}];
          if(result.otherSources.length)series.push({name:t('体检与化验','Exams and lab results'),unit,maxGapDays:0,points:result.otherSources.map(asPoint)});
          chart.replaceChildren(...(series.some(s=>s.points.length)?[lineChart({
            series,dayOnly:true,width:Math.max(300,Math.min(chart.clientWidth||760,880)),yLabel:name+' · '+unit,
          })]:[]));
          const latestPoint=result.points.at(-1);
          const method=selected.startsWith('sleep_stage_')?t('按睡眠结束日合计分期，可能不完整','Stages by sleep end date, possibly incomplete'):
            result.sum?t('按日合计有记录的区间，可能不完整','Daily totals for recorded intervals, possibly incomplete'):t('每日中位数','Daily median');
          if(!result.samples)summary.textContent=latest?t('所选时段没有穿戴记录。可切换到“全部历史”。','No wearable records in this period. Select All dates.'):t('尚未导入穿戴记录。','No wearable records imported yet.');
          else summary.replaceChildren(h('div',{},
            latestPoint?h('strong',{},latestPoint.date+' · '+reading(latestPoint.amount)+' '+unit):null,
            h('div',{},[fmt.int(result.samples)+t(' 条样本',' readings'),
              fmt.int(result.points.length)+(all?'':' / '+span)+t(' 天可用',' days available'),method,result.zone].join(' · ')),
            result.excluded?notice(t('有 '+fmt.int(result.excluded)+' 天存在来源冲突、区间重叠或单位不一致，未计入统计。',
              fmt.int(result.excluded)+(result.excluded===1?' day':' days')+' excluded due to conflicting sources, overlapping periods or different units.'),'warn'):null));
          if (sleepLabels[selected]) {
            summary.textContent=result.points.length?t('按本机日期统计 · ','Local calendar · ')+result.zone:
              t('所选时段没有可用睡眠时长。可切换到全部历史核对。','No recorded sleep duration for this period. Check All dates.');
            if(result.excluded)summary.textContent+=t(' · 另排除 '+result.excluded+' 天多来源或异常记录',' · '+result.excluded+' days excluded for mixed or invalid records');
            if(result.points.length)chart.prepend(sleepReadings(ctx,result,span));
          }
          if (result.points.length && !sleepLabels[selected])chart.append(dayLookup(result,unit));
          if(result.origins.length)chart.append(h('details',{class:'lm-history-evidence'},
            h('summary',{},t('记录来源','Sources')+' · '+result.origins.length),
            h('p',{class:'lm-small lm-muted'},t('同一设备改名也可能被分为不同来源，不能据此判断是否更换了设备。','A renamed device may appear as another source. This does not confirm a device change.')),
            table([t('来源','Source'),t('首日','First day'),t('末日','Last day'),sleepLabels[selected]?t('天数','Days'):t('样本数','Readings')],
              result.origins,r=>[t('来源 ','Source ')+r.number,r.from,r.to,fmt.int(r.count)])));
          if(result.otherSources.length) {
            const rows=[...result.points.map(p=>({...p,origin:t('穿戴或手动记录','Wearable or manual entry')})),
              ...result.otherSources.map(p=>({...p,origin:t('体检与化验','Exams and labs')}))].sort((a,b)=>b.date.localeCompare(a.date));
            chart.append(h('details',{class:'lm-history-evidence'},h('summary',{},t('核对其他来源的体检与化验记录','Check other exam and lab results')+' · '+result.otherSources.length),
              h('p',{class:'lm-muted lm-small'},t('单位一致，但测量条件可能不同。各来源分开显示。','Units match, but measurement conditions may differ. Sources are shown separately.'),
                rows.length>240?t('仅列出最近 240 条。',' Showing the latest 240 records.'):''),
              table([t('日期','Date'),t('来源','Source'),t('数值','Value')],rows.slice(0,240),r=>[
                r.date,h('span',{},r.origin,r.tier?[' ',tierBadge(r.tier)]:null),reading(r.amount)+' '+unit])));
          }
          if(result.gaps.length) {
            const gaps=result.gaps.toSorted((a,b)=>b.missing-a.missing);
            const days=gaps.reduce((n,g)=>n+g.missing,0);
            chart.append(h('details',{class:'lm-history-evidence'},
              h('summary',{},t(gaps.length+' 段缺测，最长 '+gaps[0].missing+' 天',gaps.length+(gaps.length===1?' gap':' gaps')+' · Longest gap '+gaps[0].missing+(gaps[0].missing===1?' day':' days'))),
              h('p',{class:'lm-small lm-muted'},all?t('按首末记录之间计算。','Between the first and last record. '):t('按选定范围计算，含首尾。','Across the full selected range. '),
                t('共 '+days+' 天无可用日值，可能包括冲突或漏记。',days+' days without usable values, including possible conflicts or missing entries. '),
                gaps.length>30?t('列出最长的 30 段。','Showing the 30 longest gaps.'):''),
              table([t('起日','Start'),t('末日','End'),t('无可用日值','Days without a value')],gaps.slice(0,30),g=>[g.first,g.last,g.missing+t(' 天',' days')])));
          }
        } catch(error) {
          if(request===seq && current(ctx,profileId,holder)){
            chart.replaceChildren(errorNotice(error,busy(t('重试','Retry'),()=>load(),'sm')));
            summary.replaceChildren();
          }
        }
      };
      metric.addEventListener('change',()=>{ctx.state.wearableRange=range.value;void load();});
      range.addEventListener('change',()=>{ctx.state.wearableRange=range.value;void load();});
      holder.replaceChildren(
        ...(missingSleep?[h('div',{class:'lm-stack'},
          notice(t('有 '+missingSleep+' 份 Apple 健康资料尚未整理睡眠记录。',missingSleep+' Apple Health files still need sleep processing.')),
          busy(t('整理睡眠记录','Process sleep records'),async()=>{
            if(!current(ctx,profileId,holder))return;
            const result=await api.post('/ui/wearables/sleep-index',{profile_id:profileId,action:'rebuild'});
            if(!current(ctx,profileId,holder))return;
            toast(t('已整理 '+result.built+' 份睡眠记录。','Processed '+result.built+' sleep files.'),'ok');
            ctx.state.wearableMetric='sleep_recorded_min';
            await renderTab(holder,'wearables',ctx);
          },'sm'))]:[]),
        card({title:t('穿戴记录','Wearables'),sub:channels.length?t(channels.length+' 项指标',channels.length+(channels.length===1?' measure':' measures')):extra.length?'':t('尚无记录','No records yet'),
          head:h('div',{class:'lm-timeline-controls'},metric,range),body:[custom,summary,chart]}),
        ...[resumeQuestion(ctx)].filter(Boolean),
        h('details',{},h('summary',{},t('手动添加记录','Add a reading')),manualWearable(ctx,vocabulary)),
      );
      await load(true);
    },
    async omics() {
      const data=await api.get(query('/ui/omics',{profile_id:profileId}));
      if(!current(ctx,profileId,holder))return;
      const region = input({ placeholder: 'chr7:55019000-55200000', 'aria-label':t('基因组区间','Genomic region'),required:true });
      const result = h('div', {role:'status'});
      region.addEventListener('input',()=>result.replaceChildren());
      const lookup = busy(t('查询变异','Find variants'), async () => {
        if(!region.value.trim()){region.reportValidity();return;}
        const requested=region.value.trim();
        result.replaceChildren(h('div', { class: 'lm-muted' }, t('查询中…','Searching…')));
        try {
          const slice=await api.get(query('/ui/omics/region',{profile_id:profileId,region:requested}));
          if(!current(ctx,profileId,region)||region.value.trim()!==requested)return;
          if (!slice.variantCount) {
            result.replaceChildren(empty(t('该区间没有达到最低深度的变异。','No variants meet the minimum depth in this region.')));
            return;
          }
          result.replaceChildren(
            table([t('位置','Position'), 'Ref → Alt', t('基因型','Genotype'), t('基因','Gene'), 'rsID', 'ClinVar', t('深度','Depth')], slice.variants, (v) => [
              `${v.chrom}:${v.pos}`,
              `${v.ref} → ${v.alt}`,
              v.genotype,
              v.geneSymbol ?? '—',
              v.rsid ?? '—',
              v.clinvarClnsig ?? '—',
              v.readDepth == null ? '—' : String(v.readDepth),
            ]),
            h('details',{},h('summary',{class:'lm-small lm-muted'},t('前 20 条查询结果详情','Details of the first 20 results')),pre(slice.variants.slice(0,20))),
          );
        } catch (error) {
          if(current(ctx,profileId,region)&&region.value.trim()===requested)result.replaceChildren(errorNotice(error,button(t('重试','Retry'),()=>lookup.click(),'sm')));
        }
      });
      const methylation = data.datasets.filter(d=>d.rawFileFormat==='CPG_BETA_CSV' && d.indexedStatus==='ready');
      const variants = data.datasets.filter(d=>/^(?:VCF(?:\.GZ)?|BCF|23ANDME|PLINK)$/i.test(d.rawFileFormat));
      const available = variants.some(d=>d.indexedStatus==='ready');
      const name=d=>data.blobs.find(b=>b.blobId===d.primaryBlobId)?.originalFilename??d.rawFileFormat;
      const tablePicker=select(methylation.map(d=>[d.datasetId,name(d)+' · '+fmt.int(d.qcMetrics?.validatedSites)+t(' 个位点',' sites')]),
        {'aria-label':t('甲基化表格','Methylation file')});
      const site=input({placeholder:t('输入完整的 CpG 位点编号','Enter a complete CpG site ID'),maxLength:96,'aria-label':t('位点编号','Site ID'),required:true});
      const hit = h('div',{class:'lm-small',role:'status'});
      const check = busy(t('本机查询','Look up locally'), async()=>{
        const id=site.value.trim();
        if(!id){site.value='';site.reportValidity();return;}
        const dataset=tablePicker.value;
        hit.textContent=t('正在读取本机原件…','Reading local file…');
        try {
          const response=await api.post('/ui/omics/methylation',{profile_id:profileId,dataset_id:dataset,probe_id:id});
          if (hit.isConnected && ctx.profileId===profileId && site.value.trim()===id && tablePicker.value===dataset)
            hit.textContent=response.found ? t('Beta 值  ','Beta value  ')+String(response.beta) : t('这份表中没有完全匹配的编号。','No exact site ID match in this file.');
        } catch(error){
          if(current(ctx,profileId,hit)&&site.value.trim()===id&&tablePicker.value===dataset)
            hit.replaceChildren(errorNotice(error,button(t('重试','Retry'),()=>check.click(),'sm')));
        }
      },'primary');
      site.addEventListener('input',()=>{hit.textContent='';});
      tablePicker.addEventListener('change',()=>{hit.textContent='';});
      const list=h('section',{class:'lm-special'});
      const regionSearch=h('details',{hidden:!available},h('summary',{},t('按位置查询变异','Search variants by position')),
        h('p',{class:'lm-small lm-muted'},t('使用 GRCh38 坐标。查询结果不代表疾病风险。','Use GRCh38 coordinates. Results do not establish disease risk.')),
        h('div',{class:'lm-lookup'},region,lookup),result);
      function renderList(){
        const unavailable=variants.filter(d=>d.indexedStatus==='failed');
        regionSearch.hidden=!data.regionQuery || !variants.some(d=>d.indexedStatus==='ready');
        list.replaceChildren(h('h3',{},t('专项检测','Specialized tests')),
          data.datasets.length?table([t('文件','File'),t('可用情况','Availability'),t('大小','Size')],data.datasets,d=>[
            name(d),progressLabel(d),fmt.bytes(d.blobBytes)]):empty(t('尚未添加专项检测。','No specialized tests yet.')),
          ...(unavailable.length?[notice(t('部分文件暂时无法按位置查询，不能据此判断是否存在变异。','Some files cannot be searched. This does not mean variants are absent.'))]:[]));
      }
      renderList();
      watchProcessing(ctx,data.datasets,renderList);
      const records=h('details',{},h('summary',{},t('查看文件信息','File information')),
        table([t('文件','File'),t('格式','Format'),t('参考基因组','Reference genome'),t('资料来源','Source')],data.datasets,d=>[
          name(d),d.rawFileFormat,d.referenceGenome==='N/A'?'—':d.referenceGenome??'—',tierBadge(d.provenanceTier)]));
      holder.replaceChildren(list,
        ...(methylation.length?[h('details',{},h('summary',{},t('查询甲基化位点','Look up a methylation site')),
          h('p',{class:'lm-muted lm-small'},t('仅核对原始数值。位点数量无法说明生物年龄。','Site counts do not establish biological age.')),
          h('div',{class:'lm-lookup'},tablePicker,site,check),hit)]:[]),
        regionSearch,...(data.datasets.length?[records]:[]),
        h('a',{href:'#vault'},t('查看全部文件','All files')));
    },
  };
  try {
    await loaders[tab]();
  } catch (error) {
    if(current(ctx,profileId,holder))holder.replaceChildren(errorNotice(error,busy(t('重试','Retry'),()=>renderTab(holder,tab,ctx))));
  }
}

export async function render(root,ctx) {
  const params=new URLSearchParams(location.hash.split('?')[1]??'');
  const active=TABS.find(([id])=>id===params.get('tab'))?.[0]??'all';
  const mode=select(TABS,{value:active,'aria-label':t('资料类别','Record type')});
  mode.onchange=()=>ctx.navigate(mode.value==='all'?'vault':'vault?tab='+mode.value);
  const title=h('div',{class:'lm-row lm-row--between lm-records-head'},
    h('h2',{},t('资料','Records')),h('div',{class:'lm-row'},mode));
  root.append(title);
  if(active==='all'){
    const panel=ingestPanel(ctx);
    root.append(panel);
    if(!ctx.state.imports?.running)root.append(h('div',{class:'lm-inline-choices'},
      h('a',{href:'#vault?tab=labs'},t('查看或补充化验','View or add lab tests')),
      h('a',{href:'#vault?tab=wearables'},t('查看或补充穿戴记录','View or add wearable data'))));
    return;
  }
  const holder=h('section',{class:'lm-detail-view','aria-label':mode.selectedOptions[0].textContent});
  root.append(holder);
  await renderTab(holder,active,ctx);
}
