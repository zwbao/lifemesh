/** One local review for a proposed calculation. No result travels back to DSH. */
import {conversationButton} from '../draft.js';
import {InputError,api,describeError} from '../api.js';
import {t,english} from '../language.js';
import {h,icon,button,busy,field,select,input,notice,confirmDialog,modal,table,toast,fmt} from '../ui.js';

const small=(...items)=>h('p',{class:'lm-small lm-muted'},...items);
const pretty=n=>Number.isFinite(n)?String(Number(n.toPrecision(9))):'—';
const day=ms=>new Date(ms).toISOString().slice(0,10);
const domain={lab:t('化验','Lab test'),catalog:t('其他检测','Other test'),wearable:t('穿戴记录','Wearable'),slot:t('本机表格','Local table')};
const fn={min:t('最小值','minimum'),max:t('最大值','maximum'),sum:t('合计','sum'),count:t('记录数','count'),median:t('中位数','median'),mean:t('均值','mean')};
const grain={day:t('日','day'),week:t('周','week'),month:t('月','month'),year:t('年','year')};
const goalName={
  inspect:t('查看资料覆盖的时段','Check dates and sources'),describe:t('汇总读数','Summarize readings'),
  correlate:t('比较两项记录的关联','Compare two sets of readings'),compare:t('比较两组均值','Compare two averages'),
  runs:t('查找连续记录','Find consecutive days'),
};
const goal=plan=>plan.inspect?'inspect':plan.steps.at(-1).op;
const unit=u=>u==='/min'?t('次/分','/min'):u==='{steps}'?t('步','steps'):u==='1'?'':u;
const labelsFor=p=>english?p.labelsEn??p.labels:p.labels;
const name=(s,labels={})=>s.domain==='slot'?t('表格 ','Table ')+s.key.toUpperCase():labels[s.key]||s.key;
const inputsOf=plan=>(plan.steps??[]).filter(s=>s.op==='input');
const subject=(plan,labels)=>[...new Set(inputsOf(plan).map(s=>name(s,labels)))].join(' · ');
function instructions(task,labels){
  if(task.inspect)return small(t('只检查可用指标、记录日期与来源。不读取原件正文。','Check available measures, dates and sources without interpreting the original documents.'));
  const ref=i=>t('第 '+(i+1)+' 步','Step '+(i+1));
  const details=h('details',{},h('summary',{},t('计算步骤与范围','Calculation and scope')));
  details.append(h('ol',{class:'lm-study-steps'},task.steps.map(s=>{
    const from=ref(s.of),a=ref(s.left),b=ref(s.right);
    const text={
      input:()=>[domain[s.domain],name(s,labels)].join(' · '),
      range:()=>from+t('，从 ',' from ')+s.from+t(' 到 ',' to ')+s.until+t(' 之前',' (end excluded)'),
      bucket:()=>from+t('，按',' per ')+grain[s.by]+t('取',' · ')+fn[s.fn],
      shift:()=>from+t('，日期移动 ',' · shift by ')+s.days+t(' 天',' days'),
      where:()=>from+t('，只取 ',' · keep values ')+({lt:'<',le:'≤',gt:'>',ge:'≥'})[s.test]+' '+s.value+' '+unit(s.unit),
      derive:()=>a+' '+({subtract:'−',add:'+',ratio:'÷'})[s.fn]+' '+b+t('，只保留相同时间',' · matching times only'),
      compare:()=>t(b+'的均值减去'+a+'的均值','Mean of '+b+' minus mean of '+a),
      correlate:()=>a+t(' 与 ',' and ')+b+t('，按相同时间配对计算皮尔逊相关系数',' · Pearson correlation for matching times'),
      runs:()=>from+t('的连续天数，缺一天就中断',' · consecutive days without gaps'),
      describe:()=>from+t('的范围、均值、中位数与首尾值',' · range, mean, median and endpoints'),
    }[s.op]();
    return h('li',{},text);
  })),small(t('带时间的记录按协调世界时计算。仅标日期的记录保留原日期。','Timestamps use UTC. Calendar dates keep their original day.')));
  return details;
}
function summary(plan,labels){
  const windows=(plan.steps??[]).filter(s=>s.op==='range').map(s=>s.from+' – '+day(Date.parse(s.until)-86400000));
  return h('div',{class:'lm-study-intent'},
    h('h3',{},goalName[goal(plan)]),
    plan.inspect?null:h('p',{},subject(plan,labels)),
    windows.length?small([...new Set(windows)].join('  /  ')):null,
    instructions(plan,labels));
}

function inventory({fields,coverage:c,partial},open) {
  const span=f=>!f.firstDay?'—':f.firstDay===f.lastDay?f.firstDay:f.firstDay+' – '+f.lastDay;
  const pending=[c.archives&&fmt.int(c.archives)+t(' 份仅保留原件',' originals only'),c.pending&&fmt.int(c.pending)+t(' 份待识别',' unrecognized'),
    c.review&&fmt.int(c.review)+t(' 份待核对',' to review'),c.running&&fmt.int(c.running)+t(' 份处理中',' in progress'),
    c.failures&&fmt.int(c.failures)+t(' 次未完成',' failed attempts')].filter(Boolean);
  return [
    fields.length?h('h3',{},t('可查看的记录','Available readings')):null,
    pending.length?small(pending.join(' · ')):null,
    partial?notice(t('只列出部分来源。可在「资料」核对其余文件。','Only some sources are shown. Check other files in Records.'),'warn'):null,
    fields.length?table([t('项目','Measure'),t('首末记录','Recorded span'),t('条数','Count')],fields,f=>[
      button((english?f.labelEn||f.label:f.label)+(unit(f.unit)?' · '+unit(f.unit):''),()=>open(f),'ghost sm'),
      span(f),fmt.int(f.count)+(f.groups>1?t(' · 分 '+f.groups+' 组',' · '+f.groups+' groups'):'')]):null,
    fields.length?small(t('日期按原始日历日或协调世界时显示，首末之间可能缺测。设备、单位或方法不同时需分别核对。',
      'Dates use the recorded day or UTC. There may be gaps. Check different devices, units or methods separately.')):
      h('p',{},t('目前没有可列出的读数。可先添加资料，或核对已保留的文件。','No eligible readings yet. Add records or review files you already saved.')),
    c.datasets?small(fmt.int(c.datasets),t(' 份专项检测可在「资料」中核对处理进度。',' specialized tests. See Records for progress.')):null,
  ];
}
// Explain a paired result in each variable's own scale without inventing
// direction for transformed columns, exposing individual pairs or fitting
// another model. Both groups come from the verified matched population.
function pairEvidence(plan,r,labels){
  const c=r.pairContext;
  if(!c)return null;
  const end=plan.steps.at(-1);
  function caption(index){
    const s=plan.steps[index];
    if(s.op==='input')return name(s,labels);
    if(s.op==='bucket')return caption(s.of)+' · '+grain[s.by]+' '+fn[s.fn];
    if(s.op==='range'||s.op==='where')return caption(s.of);
    if(s.op==='shift')return caption(s.of)+t(' · 移动 ',' · shifted ')+s.days+t(' 天',' d');
    return t('第 '+(index+1)+' 步的结果','Result of step '+(index+1));
  }
  const x=caption(end.left),y=caption(end.right);
  const split=pretty(c.split)+' '+unit(c.leftUnit);
  const ties=r.matched-c.below-c.above;
  const against=(c.meanAbove-c.meanBelow)*r.values.r < 0;
  const mean=val=>pretty(val)+' '+unit(c.rightUnit);
  return h('section',{class:'lm-pair-evidence'},
    table([x,t('配对数','Pairs'),y+t(' · 平均值',' · average')],[
      [t('低于 ','Below ')+split,fmt.int(c.below),mean(c.meanBelow)],
      [t('高于 ','Above ')+split,fmt.int(c.above),mean(c.meanAbove)],
    ],row=>row),
    small(t('按第一项的中位数分组。','Grouped by the median of the first measure. '),
      ties?t(ties+' 对等于中位数，仅参与相关计算。',ties+(ties===1?' pair at the median is':' pairs at the median are')+' included in the correlation only.'):''),
    against?small(t('分组均值和整体相关系数的方向不同，请核对分布及极端值。','The two group means point in a different direction from the overall correlation. Check the distribution and outliers.')):null);
}

function calculation(data,labels,open){
  const {result:r}=data;
  const v=r.values,u=unit(r.unit)?' '+unit(r.unit):'';
  const type=goal(data.plan);
  const calendar=data.inputs.some(s=>s.basis.time.zone==='calendar');
  const provisional=data.inputs.some(s=>s.basis.domain==='slot');
  let headline,detail;
  if(type==='describe'){
    headline=t('中位数 ','Median ')+pretty(v.median)+u;
    detail=t('均值 ','Mean ')+pretty(v.mean)+u+t('，范围 ',' · range ')+pretty(v.min)+' – '+pretty(v.max)+u+
      t('。首项 ',' · first ')+pretty(v.first)+t('，末项 ',' · last ')+pretty(v.last)+u+t('。首尾差异不能代表持续变化。','. Endpoints alone do not establish a trend.');
  }else if(type==='correlate'){
    headline=t('按时间对齐后有 '+fmt.int(r.matched)+' 对可比较的记录',fmt.int(r.matched)+' pairs matched in time');
    const direction=v.r>0?t('正相关','positive'):v.r<0?t('负相关','negative'):t('零相关','zero');
    detail=t('这组记录呈线性'+direction+'，相关系数为 '+pretty(v.r)+'。接近零时，线性关系很弱。共同趋势和其他因素都可能影响结果，不能据此判断因果。',
      'The linear correlation is '+direction+' (Pearson r = '+pretty(v.r)+'). Values near zero suggest little linear association. A shared trend or other factors may contribute. This does not establish cause.');
  }else if(type==='compare'){
    headline=t('均值变化 ','Mean difference ')+pretty(v.difference)+u;
    detail=t('第一组 ','First ')+pretty(v.leftMean)+u+' ('+v.leftN+')'+t('，第二组 ',' · second ')+pretty(v.rightMean)+u+' ('+v.rightN+')'+
      t('。以第二组减去第一组。两组读数未逐一配对。','. Second minus first. Readings are not individually paired.');
  }else{
    headline=t('最长连续 '+v.longest+' 天','Longest run · '+v.longest+' days');
    detail=t('符合条件的 '+r.matched+' 天分为 '+v.runs+' 段，缺测会中断连续性。',r.matched+' qualifying days in '+v.runs+' runs. A missing day ends a run.');
  }
  return [
    small(subject(data.plan,labels)),
    h('h3',{},headline),
    type==='correlate'?pairEvidence(data.plan,r,labels):null,
    h('p',{},detail),
    provisional?notice(t('按所选原始列试算。单位和方法未经独立核验，不能据此作医学判断。','Based on the selected columns. Units and methods are unverified. No clinical interpretation.'),'warn'):null,
    small(day(r.from),' – ',day(r.to),calendar?t(' · 原日期',' · calendar days'):' · UTC',
      type==='describe'?' · '+fmt.int(r.matched)+t(' 项',' readings'):'',t('。未将缺测当成零。','. Missing values were not counted as zero.')),
    h('details',{},h('summary',{},t('核对依据','Review evidence')),
      type==='correlate'?small(t('对齐前两组各有 '+v.leftN+' 和 '+v.rightN+' 项，仅用时间相同的记录计算。','Matched by time from '+v.leftN+' and '+v.rightN+' values.')):null,
      ...data.inputs.map(s=>h('section',{class:'lm-study-input'},
        button(name(s.basis,labels)+' · '+fmt.int(s.count)+t(' 条',' readings'),()=>open(s.basis),'sm'),
        small([domain[s.basis.domain],unit(s.basis.unit),s.basis.method,s.basis.device,s.basis.specimen].filter(Boolean).join(' · ')),
        s.excluded.conflict?small(fmt.int(s.excluded.conflict),t(' 组冲突记录未参与。',' conflicting groups excluded.')):null,
        s.basis.domain==='slot'&&s.excluded.missing?small(fmt.int(s.excluded.missing),t(' 行因缺项被排除。',' incomplete rows excluded.')):null)),
      small(t('两种算法的结果一致。原件或设备本身的准确性仍需核对。','Two calculations agree. This does not verify the source itself.')),
      instructions(data.plan,labels),
      h('details',{},h('summary',{},t('技术详情','Technical details')),small(data.engine,' · ',data.verifier),
        ...data.inputs.map(s=>small(s.basis.version,' · ',s.evidence,' · ',s.fingerprint)))),
  ];
}


function request(ctx){
  const profile=ctx.profileId;
  const check=()=>{if(!profile||ctx.profileId!==profile)throw new InputError(t('当前档案已变更。','Profile changed.'));};
  return async(action,id,extra={})=>{
    check();
    const result=await api.post('/ui/study',{action,profile_id:profile,id,...extra});
    check();
    return result;
  };
}

// Candidate labels and bindings are strictly local. Reading a table starts only
// after an explicit selection. A single compatible date/value pair can be prefilled.
function localInputs({preview,sources,partial},submit){
  const slots=[...new Set(inputsOf(preview.task).filter(s=>s.domain==='slot').map(s=>s.key))];
  if(!slots.length)return {body:[],read:()=>undefined};
  if(!sources.length)return {body:[notice(t('未找到待识别的表格。请先添加文件，或直接查看已识别的指标。','No unrecognized tables. Add a file or view the measures already identified.'),'warn')],read:null};
  const consent=h('input',{type:'checkbox'});
  const choices=slots.map((slot,i)=>{
    const file=select([['',t('选择表格','Select table')],...sources.map((source,n)=>[source.sourceId,(n+1)+' · '+source.label])]);
    const holder=h('div',{class:'lm-stack'});
    let generation=0,selection;
    file.addEventListener('change',async()=>{
      const sourceId=file.value,serial=++generation;
      selection=undefined;
      consent.checked=false;
      holder.replaceChildren();
      if(!sourceId)return;
      holder.append(small(t('正在核对各列…','Checking columns…')));
      try{
        const {rows,headers,pairs}=await submit('columns',preview.id,{slot,sourceId});
        if(serial!==generation||!holder.isConnected)return;
        if(!pairs.length){holder.replaceChildren(notice(t('找不到可用于计算的日期和数值列，请选择其他表格。','No usable dates and values. Select a different table.'),'warn'));return;}
        const columns=select([['',t('选择日期和数值列','Choose date and value')],...pairs.map(p=>[p.receipt,
          [headers[p.clock],headers[p.column]].join(' → ')+' · '+p.usable+'/'+rows+t(' 行',' rows')+' · '+(p.precision==='day'?t('日期','date'):'UTC')])],
          {'aria-label':t('日期和数值 ','Dates and values ')+(i+1)});
        const pick=()=>{
          consent.checked=false;
          selection=columns.value?{slot,sourceId,receipt:columns.value,confirmed:true}:undefined;
        };
        columns.addEventListener('change',pick);
        if(pairs.length===1){columns.value=pairs[0].receipt;pick();}
        holder.replaceChildren(columns,small(t('缺项的记录不参与。','Incomplete rows are excluded.')),
          h('details',{},h('summary',{},t('查看全部列名','Show column names')),small(headers.join(' · '))));
      }catch(e){
        if(serial===generation)holder.replaceChildren(notice(describeError(e),'warn'));
      }
    });
    return {node:h('div',{class:'lm-stack'},field(t('本机表格','Local table')+(slots.length>1?' '+slot.toUpperCase():''),file),holder),value:()=>selection};
  });
  return {body:[
    small(t('选择后在本机检查表格。列名和数值不会随计划传给模型。','The selected table is checked here. Its headers and values are not returned to the model.')),
    partial?small(t('仅列出最近 100 张表格中尚未识别的项目。','Only unresolved items from the latest 100 tables are listed.')):null,
    ...choices.map(c=>c.node),
    h('label',{class:'lm-check'},consent,t('我已核对每列的时间、单位和方法一致，没有其他需要排除的记录。',
      'I checked the timing, units and method for each column. No other rows need to be excluded.')),
  ],read(){
    const chosen=choices.map(c=>c.value());
    if(!chosen.every(Boolean))throw new InputError(t('请选择表格、日期和数值。','Select a table, date and value.'));
    if(!consent.checked)throw new InputError(t('请先核对列的含义。不确定时可稍后再试。','Check the selected columns first. You can return later.'));
    return chosen;
  }};
}

function showReport(ctx,result,labels,save){
  const isResult=result.kind==='calculation';
  const actions=[conversationButton()].filter(Boolean);
  const go=f=>{
    view.close();
    if(f?.domain==='wearable'){
      ctx.state.wearableMetric=f.key;ctx.state.wearableRange='all';
      delete ctx.state.wearableDates;
    }
    if(f?.domain==='lab')ctx.state.labFocus=f.key;
    const tab={lab:'labs',wearable:'wearables',catalog:'measurements',slot:'measurements'}[f?.domain];
    const next=f?.home?'overview':tab?'vault?tab='+tab:'vault';
    if(location.hash==='#'+next)ctx.rerender();else ctx.navigate(next);
  };
  if(isResult&&save)actions.push(busy(t('保存方法','Save method'),async()=>{
    await save();
    view.close();
    toast(t('已保存。可在「设置」中用新记录重新计算。','Saved. Recalculate from Settings with new records.'),'ok');
  }));
  if(!isResult){
    actions.push(button(t('查看资料','View records'),()=>go()));
    if(result.data.fields.length)actions.push(button(t('查看变化','See changes'),()=>go({home:true}),'primary'));
  }
  if(isResult)actions.push(button(t('完成','Done'),()=>view.close(),'primary'));
  const view=modal({wide:true,title:isResult?t('本机结果','Local result'):t('资料核对','Your records'),
    body:[...(isResult?calculation(result.data,labels,go):inventory(result.data,go)),
      small(t('结果只显示在这里，未传回模型。','Results are displayed here and have not been returned to the model.'))],actions});
}


async function review(ctx,id,refresh,reuse=false){
  const submit=request(ctx);
  const detail=await submit('review',id);
  const {preview}=detail;
  const labels=labelsFor(detail);
  const inputs=localInputs(detail,submit);
  const pass=input({type:'password',autocomplete:'current-password',required:true,maxLength:1024,'aria-label':t('本机密码','Local password')});
  const error=h('div',{role:'alert',hidden:true});
  const check=preview.task.inspect;
  const dismiss=busy(reuse?t('取消','Cancel'):t('放弃计划','Discard plan'),async()=>{
    await submit('dismiss',id);dialog.close();refresh();
  },'ghost');
  const run=busy(check?t('查看覆盖情况','Check coverage'):t('核对并运行','Run locally'),async()=>{
    error.hidden=true;
    dismiss.disabled=true;
    try{
      const bindings=inputs.read();
      if(!pass.reportValidity())return;
      const passphrase=pass.value;
      pass.value='';
      const {result}=await submit('run',id,{passphrase,bindings});
      if(!dialog.root.isConnected)return;
      dialog.close();
      refresh();
      showReport(ctx,result,labels,reuse?null:()=>submit('save',id));
    }catch(e){
      if(!dialog.root.isConnected)return;
      error.replaceChildren(document.createTextNode(describeError(e)));
      if(['study_unavailable','study_ambiguous','study_insufficient','study_incompatible','study_conflict'].includes(e.code))
        error.append(button(t('查看资料','View records'),()=>{dialog.close();ctx.navigate('vault');},'sm'));
      error.hidden=false;
      if(e.code==='study_permission')pass.focus();
    }finally{dismiss.disabled=false;}
  },'primary');
  pass.addEventListener('keydown',event=>{
    if(event.key==='Enter'&&!event.isComposing&&!run.disabled){event.preventDefault();run.click();}
  });
  const dialog=modal({title:t('本机核对','Local review'),body:[
    h('p',{class:'lm-muted lm-small'},ctx.state.activeProfile?.displayName,t(' · 仅本次使用',' · This request only')),
    summary(preview.task,labels),...inputs.body,
    small(reuse?t('重新计算当前档案，不调用模型。','Recalculate this profile without a model.'):
      t('对话中的核对码 ','Proposal code '),reuse?'':preview.proof),
    inputs.read?field(t('本机密码','Local password'),pass,t('结果留在本机，不会授予模型访问权限。','Results stay on this device. The model gets no access.')):null,error,
  ],onClose:()=>{pass.value='';},actions:[dismiss,...[conversationButton()].filter(Boolean),inputs.read?run:button(t('添加资料','Add records'),()=>{dialog.close();ctx.navigate('vault');},'primary')]});
}

export function showStudy(ctx,container,id){
  if(id&&document.querySelector('#lm-modal-root [role=dialog]'))return;
  const old=container.querySelector('[data-study]');
  if(old&&old.dataset.study===id)return;
  old?.remove();
  if(!id)return;
  const refresh=()=>{if(container.isConnected&&ctx.state.status.studyId===id){delete ctx.state.status.studyId;showStudy(ctx,container);}};
  const reviewBtn=busy(t('本机核对','Local review'),()=>review(ctx,id,refresh),'primary sm');
  container.prepend(h('section',{class:'lm-row lm-study',dataset:{study:id}},
    h('div',{role:'status'},h('strong',{},t('有一份待确认的分析计划','Review a proposed analysis')),
      small(t('尚未运行，结果只在本机显示。','Not run yet. Results stay on this device.'))),h('div',{class:'lm-row'},conversationButton(),reviewBtn)));
}

export function methodsButton(ctx,asRow=false){
  const label=t('已保存的方法','Saved methods');
  const node=busy(label,async()=>{
    const submit=request(ctx),{methods}=await submit('methods');
    if(!node.isConnected)return;
    const rows=methods.map(m=>h('section',{class:'lm-activity'},
      summary(m.task,labelsFor(m)),h('div',{class:'lm-row'},
        busy(t('重新核对','Run again'),async()=>{
          const {pending}=await submit('reuse',m.id);
          if(!dialog.root.isConnected)return;
          dialog.close();
          await review(ctx,pending,()=>{
            if(ctx.state.status.studyId===pending)delete ctx.state.status.studyId;
            ctx.rerender();
          },true);
        },'primary sm'),
        busy(t('移除','Remove'),async()=>{
          if(!await confirmDialog(t('移除方法','Remove method'),t('将删除保存的步骤，保留原始资料。','Removes the saved steps and keeps your records.'),{danger:true,confirmLabel:t('移除','Remove')}))return;
          await submit('forget',m.id);dialog.close();toast(t('已移除方法','Method removed'));
        },'ghost sm'))));
    const dialog=modal({title:label,body:rows.length?rows:[small(t('运行本机计算后可以保存方法。重新使用时，以最新记录计算，不调用模型。',
      'Save a method after running a calculation. Reuse it with current records without a model.'))]});
  },'ghost sm');
  if(asRow){
    node.className='lm-action-row';
    node.replaceChildren(h('span',{},label),h('span'),icon('next'));
  }
  return node;
}

