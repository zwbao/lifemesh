import { h, icon, button, fmt, sparkline } from '../ui.js';
import { api, query, describeError } from '../api.js';
import { compareMeasurements } from './measurements.js';
import { personalDaysButton } from './personal-days.js';
import { localPairs } from './paired.js';
import { labDate, labFlag } from './lab-context.js';
import { deviceLimit, labHighlight, sleepNote, reading, recordDate } from './history-notes.js';
import { watchProcessing, variants, progressLabel } from '../progress.js';
import { t, english } from '../language.js';
import { ingestPanel } from './common.js';

const link=(name,href,act)=>h('a',{href,onclick:act},name,icon('next',14));
const unitLabel=u=>u==='{steps}'?t('步','steps'):u==='/min'?t('次/分','/min'):u??'';
const span=p=>p.from===p.to?p.from:p.from+' – '+p.to;
function navigateToMetric(ctx,metric){
  ctx.state.wearableMetric=metric;
  ctx.state.wearableRange='all';
  delete ctx.state.wearableDates;
}

// Show evidence as recorded, before interpretation. No clinical ranking.
function labRows(data,ctx){
  const rows=data.keyLabs.filter(l=>Number.isFinite(l.latest?.value)&&!l.unitUnverified)
    .sort((a,b)=>Date.parse(b.latest.observedAt)-Date.parse(a.latest.observedAt)).slice(0,4);
  if(!rows.length)return null;
  return h('section',{class:'lm-readings'},h('div',{class:'lm-row lm-row--between'},
    h('h3',{},t('最近的化验','Recent tests')),link(t('全部化验','All tests'),'#vault?tab=labs')),
    ...rows.map(lab=>{
      const points=lab.points.filter(p=>Number.isFinite(p.valueNumeric));
      const last=points.at(-1);
      const previous=points.at(-2);
      const comparable=last && previous && last.unitUcum && last.unitUcum===previous.unitUcum &&
        last.observedAt.slice(0,10)>previous.observedAt.slice(0,10) && lab.latest.observedAt===last.observedAt;
      return h('div',{class:'lm-reading'},
        h('div',{},h('a',{href:'#vault?tab=labs',onclick:()=>{ctx.state.labFocus=lab.key;}},english?lab.originalName||lab.analyteName:lab.analyteName),
          last?h('div',{class:'lm-small lm-muted'},labDate(ctx,last)):null),
        comparable?h('span',{class:'lm-muted lm-small'},recordDate(previous.observedAt)+' · '+reading(previous.valueNumeric)+' '+unitLabel(previous.unitUcum)):h('span'),
        comparable&&lab.referenceSource!=='varying' && points.length>2 && points.every((p,i)=>p.unitUcum===last.unitUcum &&
          (!i || p.observedAt.slice(0,10)>points[i-1].observedAt.slice(0,10))) ? sparkline(points.map(p=>({y:p.valueNumeric,t:Date.parse(p.observedAt)})),{dots:true}) : h('span'),
        h('div',{class:'lm-value'},h('strong',{},reading(lab.latest.value)), ' ',unitLabel(lab.unitUcum), lab.latest.flag&&lab.latest.flag!=='N'?labFlag(lab.latest.flag):null));
    }),
    data.history?.labDays===1?h('p',{class:'lm-small lm-muted'},t('目前只有一个检查日，可核对数值和原件。再次检查后可比较变化。','One test date so far. Compare changes after your next test.')):
      h('p',{class:'lm-small lm-muted'},t('列出同一单位下的记录。采样条件和检测方法可能不同。','Values use matching units. Testing methods and conditions can differ.')));
}

function feature(ctx,m,data){
  const d=m.difference;
  const recent=m.periods.findLast(p=>Number.isFinite(p.stats?.median));
  const channel=data.channels?.find(c=>c.key===m.metric);
  const label=english?channel?.english||m.name:m.name;
  const unit=unitLabel(m.unit);
  const changed=m.mixed||d?.sourceSetChanged||d?.sharedSources===0;
  const pair=d&&!changed;
  const prev=pair?m.periods[d.fromIndex]:null;
  const next=pair?m.periods[d.toIndex]:null;
  const recorded=m.method==='recorded_sum';
  const trace=m.trace??[],latest=trace.at(-1);
  const visual=trace.length>2&&!changed&&m.segmentCount===1&&!m.excludedDays;
  const value=pair?fmt.num(prev.stats.median)+' → '+fmt.num(next.stats.median):recent?fmt.num(recent.stats.median):
    latest?fmt.num(latest.amount):'';
  const range=[...new Set([m.first,m.last].filter(Boolean))].join(' – ');
  const scope=recent?(recorded?t('每日记录合计的中位数','Median daily total'):t('日读数中位数','Daily median')):
    latest?latest.date+(recorded?t(' · 当日记录合计',' · recorded total'):t(' · 当日中位数',' · daily median')):'';
  const values=trace.map(p=>p.amount);
  const extent=visual?fmt.num(Math.min(...values))+' – '+fmt.num(Math.max(...values))+' '+unit:'';
  const caption=visual?(trace.length<m.days?t('近 '+trace.length+' 个记录日 · ','Last '+trace.length+' recorded days · '):t('范围 ','Range '))+extent:'';
  const mode=pair?scope+' · '+span(prev)+' / '+span(next):
    !recent||recent.from===m.first&&recent.to===m.last?scope:scope+' · '+span(recent);
  const problem=changed?t('来源有变化，请按来源分别核对。','Sources changed. Check them separately.'):
    m.excludedDays?t('有 '+fmt.int(m.excludedDays)+' 天的记录存在冲突，未纳入比较。',fmt.int(m.excludedDays)+' conflicting days excluded.'):
      m.limited?t('记录较少或缺测较多，暂不比较差值。','Too few recorded days for a comparison.'):
        pair&&d.betweenDays>d.betweenRecorded?t('两段之间有 '+fmt.int(d.betweenDays-d.betweenRecorded)+' 天没有记录，无法判断变化发生的时间。',
          fmt.int(d.betweenDays-d.betweenRecorded)+' days missing between periods. The timing of the change is unknown.'):'';
  const plot=visual?h('figure',{class:'lm-trace'},
    sparkline(trace.map(p=>({y:p.amount,t:Date.parse(p.date),title:p.date+' · '+fmt.num(p.amount)+' '+unit})),
      {width:164,height:43,maxGap:86400000,label:label+' · '+caption}),
    h('figcaption',{},caption)):null;
  return h('article',{class:'lm-finding'+(plot?' has-trace':'')},
    h('div',{},h('h3',{},label),h('p',{class:'lm-small lm-muted'},range,range?' · ':'',
      fmt.int(m.days),t(' 个记录日',m.days===1?' recorded day':' recorded days'))),
    h('div',{class:'lm-finding-value'},value?h('strong',{},value,' ',h('small',{},unit)):null,
      h('p',{class:'lm-small lm-muted',title:recent&&!recorded?t('先取每天的中位数，再取这些日值的中位数。','Median of the daily medians.'):undefined},value?mode:t('还没有可比较的读数','No comparable readings'))),
    plot,link(t('核对记录','Check readings'),'#vault?tab=wearables',()=>navigateToMetric(ctx,m.metric)),
    problem?h('p',{class:'lm-small lm-muted lm-note'},problem):null);
}

function firstReadings(ctx,data,timeline){
  const id=ctx.profileId;
  const area=h('div',{class:'lm-first-reading','aria-live':'polite'});
  async function read(){
    try{
      const result=await api.get(query('/ui/history',{profile_id:id,grouping:'segments',view:'brief'}));
      if(!area.isConnected||id!==ctx.profileId)return;
      const measures=result.measures.toSorted((a,b)=>
        Number(!!b.difference)-Number(!!a.difference)||Number(!!a.excludedDays)-Number(!!b.excludedDays)||b.days-a.days);
      recordTimeline(timeline,ctx,data,measures);
      const limits=measures.some(m=>m.difference?.sourceSetChanged||m.mixed||m.aligned?.reversed) && !english ? deviceLimit(measures) : '';
      const lab=labHighlight(data.keyLabs,result.labs.changes);
      const links=result.pairs.filter(r=>r.labDates>0&&r.wearableDays>0);
      const shown=measures.slice(0,3);
      area.replaceChildren(...[
        ...shown.map(m=>feature(ctx,m,data)),
        measures.length>3?link(t('另有 ','More metrics · ')+(measures.length-3)+t(' 项穿戴指标',''),'#vault?tab=wearables'):null,
        !measures.length&&data.channels?.length?link(t('查看已保存的穿戴读数','View saved readings'),'#vault?tab=wearables'):null,
        limits?h('p',{class:'lm-muted lm-small'},limits):null,
        lab?h('p',{},h('a',{href:'#vault?tab=labs',onclick:()=>{ctx.state.labFocus=lab.key;}},lab.name),' ',lab.text):null,
        links.length?h('p',{class:'lm-muted lm-small'},t('可按日期对照化验和穿戴记录。日期重合不能说明因果关系。','Lab and wearable records overlap in time. This does not establish cause.')):null].filter(Boolean));
    }catch(error){
      if(area.isConnected&&id===ctx.profileId)area.replaceChildren(h('p',{},describeError(error),' ',button(t('重试','Retry'),read,'sm')));
    }
  }
  area.append(h('p',{class:'lm-muted lm-small'},t('正在核对日期和来源…','Checking dates and sources…')));
  void read();
  return area;
}

function omicsRows(data) {
  const stats=data.history?.omics;

  const datasets=data.omics?.datasets??[];
  if(!datasets.length && !stats?.features?.total)return null;
  const genetic=datasets.filter(variants);
  const sites=stats?.methylation?.queryableSites??0;
  const features=stats?.features?.total??0;
  const messages=[
    ...genetic.slice(0,3).map(progressLabel),
    genetic.some(d=>d.indexedStatus==='ready')&&t('记录数不代表健康风险。','Record count does not indicate health risk.'),
    sites&&t('可按编号查阅甲基化位点，共 ','Methylation sites available by ID · ')+fmt.int(sites)+t(' 个。',''),
    features&&t('已整理检测项目 ','Measurements available · ')+fmt.int(features)+t(' 项。',''),

  ].filter(Boolean);
  return h('section',{class:'lm-special'},
    h('div',{class:'lm-row lm-row--between'},h('h3',{},t('专项检测','Specialized tests')),link(t('查看详情','Details'),'#vault?tab=omics')),
    ...messages.map(text=>h('p',{},text)),!messages.length?h('p',{},t('已保存资料，尚无可核对的读数。','Files saved. No readings available yet.')):null);
}

// Keep the introduction out of the record view. The banner is a local asset.
function introduction(added) {
  return h('div',{class:'lm-home lm-home--new'},
    h('img',{class:'lm-banner',src:'./lifemesh-banner.png',width:2700,height:900,
      alt:t('LifeMesh · 面向生命建模的开放协议','LifeMesh · An Open Protocol for Modeling Life')}),
    h('section',{class:'lm-welcome'},
      h('h2',{},t('用多年的记录，看见身体的变化','See how your health changes over time')),
      h('p',{},t('体检报告记录一个时点，日常监测补上两次体检之间的变化。结合基因、甲基化与肠道菌群检测，探索不同记录之间的联系，逐步建立自己的健康模型。',
        'A checkup captures one day. Daily readings fill in the time between visits. Explore them alongside genetic, methylation or microbiome reports to build a personal model of your health.'))),
    added,
    h('div',{class:'lm-principles'},
      h('div',{},icon('trend',20),h('div',{},
        h('h3',{},t('让新记录检验过去的发现','Revisit findings as your records grow')),
        h('p',{},t('在 DSH 对话中探索自己的记录，回到原件核对依据。下次添加资料后，可以用保存的方法再次验证。','Explore your records in DSH chat and check the original evidence here. Rerun saved analyses when new records arrive.')))),
      h('div',{},icon('shield',20),h('div',{},
        h('h3',{},t('由你决定资料的用途','You decide how your data is used')),
        h('p',{},t('资料在本机整理。是否参与开放科学研究、向谁分享哪些资料，都由你选择。','Records are organized on this device. You choose whether to take part in open science, what to share and with whom.'))))));
}

// Only dated observations belong here. Import time belongs in Recent updates.
// Reuse the same local summaries as the findings and link back to the measurements.
function recordTimeline(node,ctx,data,measures=[]) {
  const dates=new Map();
  function add(date,label,tab,focus) {
    if(!/^\d{4}(-\d{2}-\d{2})?$/.test(date))return;
    if(!dates.has(date))dates.set(date,[]);
    dates.get(date).push(()=>link(label,'#vault?tab='+tab,focus));
  }
  for(const lab of data.keyLabs){
    const name=english?lab.originalName||lab.analyteName:lab.analyteName;
    for(const p of lab.points){
      if(!Number.isFinite(p.valueNumeric)||lab.unitUnverified)continue;
      add(recordDate(p.observedAt),name+' '+reading(p.valueNumeric)+' '+unitLabel(p.unitUcum||lab.unitUcum),
        'labs',()=>{ctx.state.labFocus=lab.key;});
    }
  }
  for(const m of measures){
    const name=english?data.channels?.find(c=>c.key===m.metric)?.english||m.name:m.name;
    for(const p of m.monthlyReadings??[]){
      if(!Number.isFinite(p.amount))continue;
      const how=m.method==='recorded_sum'?t('合计',' total'):t('中位数',' median');
      add(p.date,name+how+' '+fmt.num(p.amount)+' '+unitLabel(m.unit),'wearables',()=>{
        navigateToMetric(ctx,m.metric);
        ctx.state.wearableRange='period0';
        ctx.state.wearableDates={metric:m.metric,bands:[{from:p.date,to:p.date}]};
      });
    }
  }
  for(const year of data.history?.omics?.collectionYears??[])add(year,t('专项检测采样','Specialized test collected'),'omics');
  if(!dates.size)return;
  const rows=[...dates.keys()].sort().reverse();
  const list=h('ol');
  let pos=0;
  const more=button(t('更早的记录','Earlier records'),append,'ghost sm');
  function append(){
    const end=Math.min(pos+5,rows.length);
    for(;pos<end;pos++){
      const date=rows[pos];
      list.append(h('li',{},h('time',{datetime:date},date),h('div',{},...dates.get(date).map(render=>render()))));
    }
    more.hidden=pos===rows.length;
  }
  append();
  const wearable=measures.some(m=>m.monthlyReadings?.length);
  node.replaceChildren(h('div',{class:'lm-row lm-row--between'},h('h3',{},t('记录时间轴','Health timeline')),
    h('small',{},wearable?t('穿戴记录按月选取最后一个可用日','Wearables show the last available day of each month'):
      t('部分记录，按测量日期排列','Selected records by measurement date'))),list,more);
}

export function brief(data,ctx){
  const history=data.history??{},files=history.files??{},measure=data.measurements;
  const hasFiles=!!(files.encryptedOriginals||history.wearableMetrics||history.labSeries||measure?.totalSources||
    data.omics?.datasets?.length||Object.keys(data.byType??{}).length||files.reviews||files.processing);
  const active=hasFiles || !!(files.failedAttempts||files.waitingForDefinition);
  const updates=h('div',{class:'lm-records lm-updates'});
  const added=ingestPanel(ctx,{home:true,data,empty:!active,updates:active?updates:null});
  if(!active)return introduction(added);
  const timeline=h('section',{class:'lm-chronology'});
  recordTimeline(timeline,ctx,data);
  const pending=files.reviews||ctx.state.status?.pendingReviews;
  const waiting=measure?.waiting||measure?.review||files.waitingForDefinition;
  const lab=labRows(data,ctx);
  const item=(title,n,url)=>n>0?link(fmt.int(n)+title,url):null;
  const summary=h('div',{class:'lm-summary'},
    item(t(' 份已保存原件',files.encryptedOriginals===1?' original on file':' originals on file'),files.encryptedOriginals,'#vault'),
    item(t(' 张检测表',measure?.totalSources===1?' test table':' test tables'),measure?.totalSources,'#vault?tab=measurements'),
    item(t(' 项化验',' lab series'),history.labSeries,'#vault?tab=labs'),
    item(t(' 条穿戴记录',history.wearableReadings===1?' wearable reading':' wearable readings'),history.wearableReadings,'#vault?tab=wearables'),
    item(t(' 份专项检测',data.omics?.datasets?.length===1?' specialized test':' specialized tests'),data.omics?.datasets?.length,'#vault?tab=omics'),
    item(t(' 项其他检测',measure?.totalSeries===1?' other measure':' other measures'),measure?.totalSeries,'#vault?tab=measurements'));
  let special=omicsRows(data);
  watchProcessing(ctx,data.omics?.datasets??[],()=>{
    const updated=omicsRows(data);
    if(special?.isConnected&&updated){special.replaceWith(updated);special=updated;}
    added.dispatchEvent(new Event('refresh-availability'));
  });
  const local=h('section',{class:'lm-local-compare',hidden:true});
  const open=run=>{
    local.hidden=false;
    const content=h('div',{class:'lm-history-compare'});
    local.replaceChildren(h('div',{class:'lm-row lm-row--between'},h('h3',{},t('记录对照','Compare readings')),
      button(t('收起','Close'),()=>{local.hidden=true;local.replaceChildren();},'ghost sm')),content);
    void run(content);
    local.scrollIntoView({block:'nearest'});
  };
  const compare=()=>open(body=>compareLocalHistory(body,ctx,data));
  if(ctx.state.localPreview===ctx.profileId){
    delete ctx.state.localPreview;queueMicrotask(()=>{if(local.isConnected && history.wearableMetrics)compare();});
  }
  const actions=h('div',{class:'lm-next-actions'},
    history.wearableMetrics?button(t('比较时段','Compare periods'),compare,'sm'):null,
    history.wearableMetrics?button(t('对照不同记录','Compare sources'),()=>open(body=>localPairs(body,ctx,'')),'sm ghost'):null,
    measure?.totalSeries?button(t('比较检测结果','Compare tests'),()=>open(body=>compareMeasurements(body,ctx)),'sm ghost'):null,
    history.hasApple?link(t('查看睡眠','View sleep'),'#vault?tab=wearables',()=>navigateToMetric(ctx,'sleep_recorded_min')):null);
  return h('div',{class:'lm-home'},
    h('div',{class:'lm-home-head'},h('h2',{},t('个人健康记录','Your health records')),summary),
    added,
    h('div',{class:'lm-availability'},
      pending?link(fmt.int(pending)+t(' 份资料待核对',pending===1?' document to review':' documents to review'),'#vault'):null,
      waiting?link(t('有表格需要确认列名或单位','Check table columns or units'),'#vault?tab=measurements'):null,
      data.unverifiedUnits?link(t('部分化验单位待核对，暂不比较','Some lab units need review'),'#vault?tab=labs'):null,
      files.archivedOnly?link(fmt.int(files.archivedOnly)+t(' 份仅保存原件，未纳入计算', files.archivedOnly===1?' file saved without readings':' files saved without readings'),'#vault'):null,
      !ctx.state.imports?.items.length&&files.failedAttempts?link(t('查看未完成的资料','Check unfinished files'),'#vault'):null,
      !ctx.state.imports?.items.length&&files.processing?link(t('查看处理进度','Check progress'),'#vault'):null,
      measure?.totalSeries?link(t('查看其他检测结果与来源','View other tests and sources'),'#vault?tab=measurements'):null),
    history.wearableMetrics || history.labDays>1 ? firstReadings(ctx,data,timeline):null,
    lab,special,actions,local,timeline,updates);
}

// A projection of the same local evidence the agent can request. This does
// not parse a user's question, create a chat, or send records to a model.
function compareLocalHistory(body,ctx,data) {
  const profileId=ctx.profileId;
  const channels=new Map(data.channels?.map(c=>[c.key,c]));
  const channel=m=>channels.get(m.metric);
  const name=m=>english?channel(m)?.english||m.name:m.name;
  const unit=m=>unitLabel(m.unit);
  const unitOK=m=>{
    const entry=channel(m);
    return !!m.unit?.trim() && !m.unitUnverified && !entry?.unitUnverified && (!entry?.unit || entry.unit===m.unit);
  };
  const changed=m=>m.mixed||m.difference?.sourceSetChanged||m.difference?.sharedSources===0;
  const comparable=m=>!!m.difference && !m.limited && !changed(m) && unitOK(m);
  const signed=n=>(n>0?'+':'')+fmt.num(n);
  const note=(...text)=>h('p',{class:'lm-small lm-muted'},...text);
  const days=n=>fmt.int(n)+t(' 天',n===1?' day':' days');
  const coverage=p=>fmt.int(p.observedDays)+'/'+days(p.span);
  const mode=h('select',{'aria-label':t('比较方式','Compare periods by')}, ...[
    ['segments',t('自动分段','Automatic periods')],['edges',t('最近一段的首尾四周','First and last 4 weeks of latest period')],
    ['years',t('按年','Calendar years')],['custom',t('自选两个时段','Choose two periods')],
  ].map(([value,label])=>h('option',{value},label)));
  const dates=[t('第一段开始','Period 1 start'),t('第一段结束','Period 1 end'),
    t('第二段开始','Period 2 start'),t('第二段结束','Period 2 end')].map(label=>h('input',{type:'date','aria-label':label}));
  const results=h('div',{'aria-live':'polite'});
  let request=0;
  const current=i=>i===request && body.isConnected && ctx.profileId===profileId;
  const clear=()=>{++request;results.replaceChildren();};
  const ranges=h('form',{class:'lm-local-ranges',hidden:true,oninput:clear,onsubmit:e=>{e.preventDefault();void load();}},
    ...dates.map(el=>h('label',{},el.getAttribute('aria-label'),el)),
    h('button',{type:'submit',class:'lm-btn lm-btn--sm lm-btn--primary'},t('比较时段','Compare periods')));

  let sleepResult;
  function sleepEvidence() {
    const review=()=>link(t('查看睡眠记录','View sleep records'),'#vault?tab=wearables',()=>navigateToMetric(ctx,'sleep_recorded_min'));
    const row=note(t('正在核对睡眠记录…','Checking sleep records…'));
    sleepResult??=api.get(query('/ui/history',{profile_id:profileId,daily:'sleep_recorded_min'}));
    sleepResult.then(({summary})=>{
      if(!row.isConnected || ctx.profileId!==profileId)return;
      const text=summary?.differentSources?t('两段的睡眠记录来源不同，请分别查看。','Sleep records come from different sources. Review each period separately.'):sleepNote(summary);
      row.replaceChildren(text?text+' ':'',review());
    }).catch(()=>{
      sleepResult=undefined;
      if(row.isConnected && ctx.profileId===profileId)row.replaceChildren(t('暂时无法核对睡眠。','Sleep comparison unavailable.'),' ',review());
    });
    return row;
  }

  function show(m) {
    const rows=m.periods, d=m.difference;
    const pair=comparable(m);
    const label=!unitOK(m)?t('核对单位','Check units'):changed(m)?t('来源不同','Sources differ'):
      pair?signed(d.delta)+' '+unit(m):rows.length===1?t('仅一段','One period'):
        rows.some(p=>p.stats)?t('仅列读数','Readings only'):t('记录不足','Too few days');
    const summary=pair?span(rows[d.fromIndex])+' → '+span(rows[d.toIndex]):
      rows.length===2?rows.map(coverage).join(' · '):rows.length===1?span(rows[0]):fmt.int(m.days)+t(' 个记录日',' recorded days');
    const content=rows.map((p,i)=>h('div',{class:'lm-window'},
      h('span',{},(rows.length>1?(i+1)+' · ':'')+span(p)),
      h('span',{class:'lm-muted'},t('可用 ','Available ')+coverage(p)+' ('+fmt.num(p.coveragePct,1)+'%)'),
      h('span',{},!unitOK(m)?'—':p.stats?[t('中位数 ','Median '),h('strong',{},fmt.num(p.stats.median)+' '+unit(m)),
        h('small',{},' · IQR '+fmt.num(p.stats.iqr))]:t('不足 7 天','Under 7 days'))));
    const reason=!unitOK(m)?t('请先核对记录的单位。','Verify the units in the original readings.'):
      changed(m)?t('各段记录来源不一致，设备差异也会影响读数。','Sources differ. Devices can affect the readings.'):
      m.limited && rows.filter(p=>p.observedDays>=14).length<2?t('每段至少需要 14 天可用记录才能计算差值。',
        'Each period needs at least 14 usable days to calculate a difference.'):
      m.limited?t('计算差值需每段至少有 14 天可用，覆盖至少一半日期，且排除天数不超过可用天数。',
        'Each period needs at least 14 usable days covering at least half the dates, with no more excluded days than usable days.'):
      !pair && mode.value==='edges' && rows.length===1?t('最近一段需跨至少 56 天才能比较首尾四周。','The latest period needs to span 56 days to compare the first and last four weeks.'):
      !pair?t('需有两个时段各至少 14 天可用才能比较差值。','A comparison needs two periods with at least 14 usable days each.'):'';
    const recent=m.recentCheck;
    return h('details',{class:'lm-window-series'},
      h('summary',{},h('span',{},name(m)),h('span',{},summary),h('strong',{},label)),
      reason?note(reason):null,
      content,
      note(m.method==='recorded_sum'?t('先按天合计已记录的数值，再取中位数。每日记录可能不完整。','Median of recorded daily totals. Some days may be incomplete.'):
        t('先取每天的中位数，再取这段时间的中位数。','Median of the daily medians.'),
        pair?t(' 第 '+(d.toIndex+1)+' 段减第 '+(d.fromIndex+1)+' 段。',' Period '+(d.toIndex+1)+' minus period '+(d.fromIndex+1)+'.'):''),
      d?note(t('两段分别有 '+rows[d.fromIndex].sources+' 和 '+rows[d.toIndex].sources+' 个来源，共有 '+d.sharedSources+' 个。',
        'Source counts by period · '+rows[d.fromIndex].sources+' and '+rows[d.toIndex].sources+' ('+d.sharedSources+' shared).'),
        d.betweenDays?t(' 两段间隔 '+days(d.betweenDays)+'，其中 '+days(d.betweenRecorded)+' 有可用记录。',
          ' Between periods, '+fmt.int(d.betweenRecorded)+' of '+days(d.betweenDays)+' have usable readings.'):''):null,
      unitOK(m)&&m.sameSource?.length===2?note(t('仅看同一个来源的中位数','Medians from one shared source'),' · ',
        m.sameSource.map(p=>fmt.num(p.median)+' '+unit(m)+' ('+days(p.valid)+')').join(' → ')):null,
      unitOK(m)&&recent?.difference&&!changed(recent)?note(t('最近一段首尾四周的中位数','First and last four weeks of the latest period, medians'),' · ',
        recent.periods.map(p=>fmt.num(p.stats.median)+' '+unit(m)+' ('+coverage(p)+')').join(' → ')):null,
      m.excludedDays?note(t('全部记录中有 '+days(m.excludedDays)+' 因时段重叠、来源冲突或单位不一致而排除。',
        'Across all dates, '+days(m.excludedDays)+' excluded for overlapping times, conflicting sources or inconsistent units.')):null,
      m.partial?note(t('只列出部分时段，可自选日期核对。','Only some periods are shown. Choose dates to check others.')):null,
      h('a',{class:'lm-small',href:'#vault?tab=wearables',onclick:()=>{
        navigateToMetric(ctx,m.metric);
        if(rows.length){
          ctx.state.wearableDates={metric:m.metric,bands:rows.map(({from,to})=>({from,to}))};
          ctx.state.wearableRange='period'+(d?.toIndex??rows.length-1);
        }
      }},t('核对读数和缺失日期','Review readings and missing dates'),icon('next',14)));
  }

  function fixedPeriods(sorted) {
    const aligned=sorted.filter(m=>m.aligned&&unitOK(m));
    if(!aligned.length)return null;
    const windows=aligned[0].aligned.windows;
    return h('details',{class:'lm-window-series lm-fixed'},
      h('summary',{},h('span',{},t('按相同日期比较','Same dates across measures')),
        h('span',{},windows[0].from+' – '+windows.at(-1).to),h('strong',{},aligned.length+t(' 项',aligned.length===1?' measure':' measures'))),
      note(t('连续四段，每段 28 天，至少 23 天可用。每项只用同一个来源。末段中位数分别与第一段、第三段比较。',
        'Four consecutive 28-day periods, each with at least 23 usable days. Each measure uses one source. The last median is compared with the first and third.')),
      ...aligned.map(m=>h('div',{class:'lm-fixed-line'},
        h('strong',{},name(m)),h('span',{},m.aligned.windows.map(w=>fmt.num(w.stats.median)).join(' → ')+' '+unit(m)),
        h('span',{class:'lm-small'},t('比第一段 ','vs first ')+signed(m.aligned.long)+t(' · 比第三段 ',' · vs third ')+signed(m.aligned.short)+
          (m.aligned.reversed?t(' · 起点不同，变化方向相反',' · Direction depends on the starting period'):'')))));
  }

  function related(evidence,sorted) {
    const {labs,pairs}=evidence;
    const initial=mode.value==='segments';
    const lab=initial?labHighlight(data.keyLabs,labs.changes):null;
    const links=pairs.map(p=>{
      const m=sorted.find(item=>item.metric===p.metric);
      if(!m || !unitOK(m))return null;
      return link(name(m)+' · '+t('化验 '+days(p.labDates)+'，穿戴 '+days(p.wearableDays),
        'Labs '+days(p.labDates)+' · Wearables '+days(p.wearableDays)),'#vault?tab=wearables',()=>navigateToMetric(ctx,p.metric));
    }).filter(Boolean);
    if(!labs.series && !links.length && !(initial&&data.history?.hasApple))return null;
    return h('div',{class:'lm-history-notes'},
      h('h4',{},t('相关记录 · 全部日期','Related records · All dates')),
      labs.series?note(link(t('查看化验','View lab tests'),'#vault?tab=labs'),' · ',
        fmt.int(labs.series)+t(' 项',labs.series===1?' test':' tests')+' · '+days(labs.days),
        labs.days===1?t('，只有一个检查日，无法比较变化。',' · Only one test date, so no change can be shown.'):''):null,
      lab?note(h('a',{href:'#vault?tab=labs',onclick:()=>{ctx.state.labFocus=lab.key;}},
        english?data.keyLabs.find(l=>l.key===lab.key)?.originalName||lab.name:lab.name),' ',lab.text,' ',
        t('采样条件和检测方法可能不同。','Sampling conditions and methods can differ.')):null,
      links.length?h('div',{class:'lm-sources'},links):null,
      initial&&data.history?.hasApple?sleepEvidence():null);
  }

  async function load() {
    const n=++request;
    let endpoint=query('/ui/history',{profile_id:profileId,grouping:mode.value});
    if(mode.value==='custom'){
      const [a,b,c,d]=dates.map(x=>x.value);
      if(!(a&&b&&c&&d&&a<=b&&b<c&&c<=d)){
        results.replaceChildren(t('请填全起止日期，第二段需在第一段结束后开始。','Enter both date ranges in order. The second must start after the first ends.'));
        return;
      }
      endpoint+='&period='+a+'/'+b+'&period='+c+'/'+d;
    }
    results.replaceChildren(t('正在本机计算…','Comparing on this device…'));
    try{
      const evidence=await api.get(endpoint);
      if(!current(n))return;
      const sorted=evidence.measures.toSorted((a,b)=>
        Number(comparable(b))-Number(comparable(a)) ||
        Number(!!a.excludedDays)-Number(!!b.excludedDays) || b.days-a.days);
      const count=sorted.filter(comparable).length;
      const detail=sorted.map(show);
      if(detail.length===1 || (mode.value!=='segments'&&detail.length))detail[0].open=true;
      const method=h('details',{class:'lm-small lm-muted'},
        h('summary',{},t('如何比较','How periods are compared')),
        mode.value==='segments'?note(t('相邻记录日相隔超过 31 天时分段。只有一段较长记录时，比较首尾各四周。',
          'A gap of more than 31 days between readings starts a new period. For one long period, the first and last four weeks are compared.')):null,
        note(evidence.zone,' · ',t('每项按自己的日期计算，缺失天数不计为零。至少 7 天可用才显示中位数。IQR 是中间一半日值的跨度。',
          'Dates can vary by measure. Missing days are excluded. Medians need 7 usable days. IQR is the spread of the middle half of daily values.')),
        note(t('比较最早和最晚符合条件的时段，显示后段减前段的差值。设备或软件改名也可能改变来源标记。',
          'The difference is the last eligible median minus the first. Renaming a device or app can change its source label.')));
      const header=detail.length?h('div',{class:'lm-row lm-row--between'},
        h('span',{class:'lm-small'},t('可比较差值 '+count+' / '+sorted.length+' 项','Measures with comparable medians · '+count+' / '+sorted.length)),method):
        note(t('没有可比较的穿戴记录。','No wearable readings to compare.'),' ',link(t('核对已导入的资料','Check imported records'),'#vault'));
      results.replaceChildren(...[header,...detail,fixedPeriods(sorted),related(evidence,sorted)].filter(Boolean));
    }catch(error){
      if(current(n))results.replaceChildren(describeError(error),' ',button(t('重试','Retry'),load,'sm'));
    }
  }
  mode.onchange=()=>{clear();ranges.hidden=mode.value!=='custom';if(ranges.hidden)void load();};
  body.append(h('div',{class:'lm-row lm-row--between'},mode,
    h('span',{class:'lm-small'},t('仅在本机计算','Calculated on this device')),personalDaysButton(ctx)),ranges,results);
  void load();
}
