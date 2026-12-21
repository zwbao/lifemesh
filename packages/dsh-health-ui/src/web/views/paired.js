/** An editable local projection of the same pairing query used by the host.
 * Dictionary matches only prefill controls. No LLM, free text, or file
 * contents are sent to this endpoint. */
import { t } from '../language.js';
import { personalDaysButton } from './personal-days.js';
import { api, query } from '../api.js';
import { busy, button, confirmDialog, field, fmt, h, input, notice, select } from '../ui.js';

const sleep='sleep_main_min';
export function dateHints(text,now=new Date()) {
  // Explicit recent periods use complete days ending yesterday. Leave dates editable.
  const recent=/(?:近|过去|最近)\s*(一|两|三|六|\d{1,3})\s*个?(天|周|月|年)/.exec(text);
  if(recent && !/(?:19|20)\d\d[年./-]/.test(text)){
    const n=({一:1,两:2,三:3,六:6})[recent[1]]??Number(recent[1]);
    if(!n||n>365)return [];
    const end=Date.UTC(now.getFullYear(),now.getMonth(),now.getDate());
    const day=86400000;
    let start=end-n*(recent[2]==='周'?7:1)*day;
    if(recent[2]==='月'||recent[2]==='年'){
      const m=now.getMonth()-n*(recent[2]==='年'?12:1);
      start=Date.UTC(now.getFullYear(),m,Math.min(now.getDate(),new Date(Date.UTC(now.getFullYear(),m+1,0)).getUTCDate()));
    }
    return [start,end-day].map(d=>new Date(d).toISOString().slice(0,10));
  }
  const dates=[...text.matchAll(/(?<!\d)((?:19|20)\d\d)\s*(?:年|[-/.])\s*(\d{1,2})(?:\s*(?:月|[-/.])\s*(\d{1,2})(?:日|号)?|月)?(?!\d)/g)];
  if (!dates.length) return [];
  const bound=([,y,m,d],last)=>{
    const end=new Date(Date.UTC(+y,+m,0)).getUTCDate();
    if (+m<1 || +m>12 || (d && (+d<1 || +d>end))) return null;
    return [y,m.padStart(2,'0'),String(d||(last?end:1)).padStart(2,'0')].join('-');
  };
  if (dates.length===2) return [bound(dates[0],false),bound(dates[1],true)];
  if (dates.length>2) return [null,null];
  const token=dates[0];
  const left=text.slice(0,token.index).trimEnd(), right=text.slice(token.index+token[0].length).trimStart();
  const offset=(s,n)=>s && new Date(Date.parse(s)+n*86400000).toISOString().slice(0,10);
  if (/(?:截至|截止到?|不晚于|到|直至|through|until|as of)$/i.test(left) || /^(?:为止|及以前|含当日及之前)/.test(right)) return ['',bound(token,true)];
  if (/^(?:之前|以前)/.test(right) || /before$/i.test(left)) return ['',offset(bound(token,false),-1)];
  if (/^(?:之后|以后)/.test(right) || /after$/i.test(left)) return [offset(bound(token,true),1),''];
  if (/(?:自从|从|自|始于|since|from)$/i.test(left) || /^(?:起|开始|以来|及以后)/.test(right)) return [bound(token,false),''];
  return [null,null];
}

export function metricHints(text,vocabulary) {
  const clean = text.normalize('NFKC').toLowerCase().replace(/心率变异(?:性)?|heart rate variability/g,'hrv');
  const found=[];
  for (const v of vocabulary) {
    const terms = v.key.startsWith('hrv_') ? [v.key.slice(4)] : v.terms;
    for (const word of terms) {
      const term=word.toLowerCase();
      if (term.length<2 || /^[a-z]{1,2}$/.test(term)) continue;
      let at=clean.indexOf(term);
      while(at>=0){
        const before=clean.slice(Math.max(0,at-16),at);
        const excluded=/(?:不用|不使用|不要用|不包括|不含|而非|不是|排除掉|忽略|without|not|exclude)\s*(?:hrv\s*)?$/.test(before);
        if(!excluded){found.push({key:v.key,at,length:term.length});break;}
        at=clean.indexOf(term,at+term.length);
      }
    }
  }
  // Longest labelling wins, e.g. resting heart rate vs heart rate.
  const chosen=found.filter(a=>!found.some(b=>b.length>a.length && b.at<=a.at && b.at+b.length>=a.at+a.length));
  const picks=[...new Set(chosen.sort((a,b)=>a.at-b.at).map(p=>p.key))];
  return picks;
}

// Hints are optional. When "activity" or "HRV" is ambiguous, leave the
// metric for the user and explain the missing choice instead of guessing.
export function pairHints(text,catalog) {
  const keys=metricHints(text,catalog);
  const parts=text.split(/(?:控制|校正|调整|考虑|剔除|排除|adjust(?:ed)? for|control(?:ling)? for)/i);
  const controls=parts.length>1 ? parts.slice(1).join(' ').split(/[。？！?！；]/)[0] : '';
  const factors=metricHints(controls,catalog).filter(k=>k!==sleep);
  const adjustFor=factors.length===1 && keys.length>=3 ? factors[0] : '';
  const adjustTime=/(时间|长期|日期|线性)趋势|日历时间|time trend/i.test(controls);
  const prior=/(?:前一[天日]|前一天的|昨日|前日|previous day)/i.exec(text);
  const base=prior?metricHints(text.slice(prior.index),catalog)[0]:undefined;
  const anchor=keys.includes(sleep)?sleep:base||keys.find(k=>k!==adjustFor)||'';
  const targets=keys.filter(k=>k!==anchor && k!==adjustFor);
  const lagMatch=text.match(/(?:间隔|滞后|隔|相差)\s*([1-7])\s*[天日]|([1-7])\s*[天日]后/);
  const lagDays=lagMatch?Number(lagMatch[1]||lagMatch[2]):prior?1:anchor!==sleep && /次[日天]|第二天|翌日|隔天|后一天|next day/i.test(text)?1:0;
  const afterSleep=anchor===sleep && !lagDays && /(?:醒来|醒|起床|睡眠结束)(?:之|以)?后|after waking/i.test(text);
  const unresolved=!!controls && ((!adjustFor && (!adjustTime || /活动|运动|步数|activity/i.test(controls))) || factors.length>1);
  return {anchor,targets,lagDays,afterSleep,adjustFor,adjustTime,unresolved};
}

const lagName = n => n ? n+t(' 天后', n===1?' day later':' days later') : t('同一天', 'Same day');
function show(result) {
  const bySleep=result.anchor===sleep;
  if(!result.stageCalendar && [result.anchor,result.adjustFor,...result.results.map(r=>r.metric)].some(s=>s?.startsWith('sleep_stage_')))
    return notice(t('旧版摘要按分期开始日归组，跨午夜的睡眠可能被分错日期。请重新对照。原始记录未改变。', 'Older summaries grouped sleep stages by their start date and may split overnight sleep. Run the comparison again. Original records are unchanged.'),'warn');
  const notes=bySleep
    ? t('按睡眠结束的本机日期对照。合并已睡区间，不计清醒和仅在床时间。间隔超过 90 分钟另算一段，每天取最长一段。记录结束时间可能与实际起床时间不同，整晚也可能漏记。', 'Sleep is grouped by the local end date. Asleep periods are combined, excluding awake and in-bed-only periods. A gap over 90 minutes starts a new session. Only the longest session per day is used. The recorded end may differ from waking time and whole nights may be missing.')
    : t('参照指标按本机自然日汇总。', 'The reference measure is grouped by local calendar day.');
  const controls=[result.controlName,result.adjustTime?t('日期趋势', 'Date trend'):''].filter(Boolean).join(t('、', ', '));
  const fmtR=n=>n==null?'—':n.toFixed(3);
  return h('div',{class:'lm-stack lm-pair-output'},
    h('strong',{},result.label+' · '+result.anchorDays+t(' 个有效日 · ', ' valid days · ')+(result.afterSleep?t('仅睡眠结束后', 'After sleep only'):lagName(result.lagDays))),
    result.period?h('div',{class:'lm-small lm-muted'},(result.period.from||t('最早可用日', 'First available day'))+t(' 至 ', ' to ')+(result.period.to||t('最近可用日', 'Last available day'))+t('，两项日期均在此范围内', '. Both dates must be within this range.')):null,
    ...result.results.map(r=>{
      const issues=[r.conflicts?t('多来源、区间重叠或单位冲突 ', 'Multiple sources, overlapping periods or incompatible units on ')+r.conflicts+t(' 天', ' days'):'',r.missingControl?t('调整项缺失或不可用 ', 'Adjustment missing or unavailable on ')+r.missingControl+t(' 天', ' days'):'',
        r.otherSources?t('其他来源组合 ', 'Other source combinations on ')+r.otherSources+t(' 天', ' days'):''].filter(Boolean);
      const c=r.contrast;
      const gap=r.interruption;
      const side=part=>part.days+t(' 天，ρ ', ' days, ρ ')+fmtR(part.coefficient)+(controls?t('，调整后 ', ', adjusted ')+fmtR(part.adjusted):'')+(part.reason?' · '+part.reason:'');
      return h('div',{class:'lm-pair-reading'},
        h('div',{},h('strong',{},r.name),
          h('p',{class:'lm-small lm-muted'},r.days?r.first+t(' 至 ', ' to ')+r.last+' · '+r.days+t(' 个可对照日', ' matched days'):
              issues.length?t('没有可对照的记录', 'No valid comparisons'):t('所选日期内没有相符的记录', 'No matching records in this range'),
            issues.length?t('，排除 ', '. Excluded ')+issues.join(t('、', ', ')):'',r.reason?' · '+r.reason:''),
          c?h('p',{class:'lm-small'},t('参照值高于中位数的 ', 'Reference above median on ')+c.above+t(' 天，相比低于中位数的 ', ' days versus below median on ')+c.below+t(' 天，这项指标的中位数差为 ', ' days. Difference in this measure’s medians: ')+
            (c.difference>0?'+':'')+fmt.num(c.difference,4)+' '+r.unit+t('（未调整，略去相等日）。', ' (unadjusted, ties excluded).')):null,
          gap?h('div',{class:'lm-small'},
            h('strong',{},t('两项均无可用日值的最长间隔为 ', 'Longest gap without usable daily values for either measure: ')+gap.days+t(' 天', ' days')),
            h('div',{},t('截至 ', 'Through ')+gap.left+' · '+side(gap.before)),
            h('div',{},t('从 ', 'From ')+gap.right+t(' 起 · ', ' · ')+side(gap.after)),
            h('p',{class:'lm-muted'},t('按同一来源组合分段。系数接近零时，符号不同不足以说明关系发生反转。', 'Segments use the same sources. When correlations are close to zero, opposite signs alone do not establish a reversal.'))):null),
        h('strong',{},'ρ = '+fmtR(r.coefficient),controls?t(' → 调整后 ', ' → adjusted ')+fmtR(r.adjusted):''));
    }),
    result.stageCalendar?h('div',{class:'lm-small'},t('分期按同一来源的睡眠记录结束日汇总。分期间隔超过 90 分钟另计，未记录不补零。', 'Stages are grouped by the sleep end date for each source. Gaps over 90 minutes separate sessions. Missing values are not set to zero.')):null,
    controls?h('div',{class:'lm-small'},t('按', 'Adjusted for ')+controls+t('调整。前后使用相同的对照日期，调整项取参照日的值。若变化不足或完全重合，无法计算偏相关。', '. Both estimates use the same days. Adjustments use reference-day values. Too little variation or exact overlap prevents partial correlation.')):null,
    h('p',{class:'lm-small'},t('秩相关系数在 −1 和 1 之间。正值表示两项通常同向变化，负值表示反向，接近零表示未见明显的单调关系。不能据此推断因果。', 'Rank correlation ranges from −1 to 1. Positive values suggest the measures tend to move together, negative values suggest opposite directions. Near zero means no clear monotonic relationship. This does not establish causation.')),
    h('details',{},h('summary',{},t('日期和计算依据', 'Dates and calculation details')),
      h('p',{class:'lm-small'},notes,bySleep?t(' 其中 ', ' Main sleep had no stage data on ')+result.unstagedDays+t(' 天的主睡眠没有分期。', ' days.'):''),
      h('p',{class:'lm-small'},result.zone+t(' · 读数取日中位数，累计量仅合计记录到的区间。', ' · Daily medians are used for readings. Totals include recorded intervals only.'),result.afterSleep?t('只取最终睡眠区间结束后至当日结束前开始的对照记录。', ' Only comparison records starting after the last sleep interval and before the end of that day are included.'):bySleep && !result.lagDays?t('全天数据可包含睡眠期间的测量。', ' All-day values can include measurements taken during sleep.'):'',
        t('去重，不填补缺失值，不跨日匹配。每组保留可对照天数最多的固定来源组合，少于 20 天不计算系数。Spearman 相关只作描述，偏相关对变量排名做线性调整，未处理连续日期间的自相关。', 'Duplicates are excluded. Missing values are not filled or matched to nearby dates. Each comparison uses the fixed source combination with the most matches. At least 20 matched days are required. Spearman correlation is descriptive. Partial correlation adjusts ranks linearly and does not account for serial correlation.'))));
}

const recording=t('最近 20 次对照暂存至锁定、切换档案或退出。手动保存的摘要在本机加密保留，不含原问题和逐日明细。', 'The last 20 comparisons are temporary until you lock, switch profiles or exit. Saved summaries stay encrypted on this device and omit questions and daily details.');
async function editComparison(profile,id,action) {
  return api.post('/ui/history/records',{profile_id:profile,id,action});
}
export async function comparisonList(ctx) {
  const profile=ctx.profileId;
  const block=h('div',{class:'lm-stack lm-pair-records'});
  function render({items}) {
    if(profile!==ctx.profileId)return;
    block.replaceChildren(h('h3',{},t('对照不同记录', 'Compare records')),h('div',{class:'lm-small lm-muted'},recording),
      ...(items.length?[]:[h('div',{class:'lm-small'},t('当前档案还没有对照记录。', 'No comparisons for this profile yet.'))]),
      ...items.map(({summary:s,id,createdAt,saved})=>{
        const change=async action=>{
          if(profile===ctx.profileId)render(await editComparison(profile,id,action));
        };
        const remove=busy(t('移除', 'Remove'),async()=>{
          if(!saved || await confirmDialog(t('移除对照摘要', 'Remove comparison summary'),t('只移除这条已保存的摘要，不影响原始资料。', 'Only this summary is removed. Original records are unchanged.'),{danger:true}))await change('remove');
        },'ghost sm');
        return h('details',{},h('summary',{},s.label+' × '+s.results.map(r=>r.name).join(t('、', ', '))+' · '+(saved?t('已保存', 'Saved'):t('临时', 'Temporary'))+' · '+fmt.time(createdAt)),
          show(s),h('div',{class:'lm-row'},button(t('沿用设置', 'Reuse settings'),event=>{
            if(profile!==ctx.profileId)return;
            const holder=h('div',{});
            event.currentTarget.closest('details').append(holder);
            event.currentTarget.disabled=true;
            void localPairs(holder,ctx,'',{initial:{
              anchor:s.anchor,targets:s.results.map(v=>v.metric),period:s.period,
              lagDays:s.lagDays,afterSleep:s.afterSleep,adjustTime:s.adjustTime,adjustFor:s.adjustFor,
            }});
          },'sm'),saved?null:busy(t('保存在本机', 'Save on device'),()=>change('save'),'sm'),remove));
      }));
  }
  try { render(await api.get(query('/ui/history/records',{profile_id:profile}))); }
  catch(e){ block.replaceChildren(notice(e.message,'warn')); }
  return block;
}

function recordActions(ctx,profile,result) {
  if (!result.receiptId) return null;
  const box=h('div',{class:'lm-stack'});
  const status=h('div',{class:'lm-small lm-muted','aria-live':'polite'},recording);
  const save=busy(t('保存在本机', 'Save on device'),async()=>{
    if(ctx.profileId!==profile)return;
    await editComparison(profile,result.receiptId,'save');
    save.remove();
    status.textContent=t('摘要已保存，可在“分析记录”中查看和移除。', 'Summary saved. View or remove it in Saved analyses.');
  },'sm');
  box.append(status,h('div',{class:'lm-row'},save,h('a',{href:'#research?tab=runs'},t('查看分析记录 →', 'View saved analyses →'))));
  return box;
}


export async function localPairs(root,ctx,text='',{initial,onEdit}={}) {
  const profile=ctx.profileId;
  let epoch=0;
  const live=()=>root.isConnected && profile===ctx.profileId;
  root.replaceChildren(t('正在核对本机资料…', 'Checking local records…'));
  try {
    const {channels,vocabulary=[]}=await api.get(query('/ui/wearables/inventory',{profile_id:profile}));
    if(!live())return;
    const available=new Set(channels.map(c=>c.metric));
    const catalog=[{key:sleep,name:t('主睡眠时长（按结束日）', 'Main sleep duration (end date)'),terms:['主睡眠','睡眠','睡眠时长','睡了','睡得','总睡眠','睡多久','sleep duration','total sleep']},...vocabulary];
    const intent=initial??pairHints(text,catalog);
    const hints=initial?[intent.anchor,...intent.targets,intent.adjustFor].filter(Boolean):metricHints(text,catalog);
    const names=catalog.filter(v=>v.key===sleep || available.has(v.key) || hints.includes(v.key));
    const choices=names.map(v=>[v.key,v.name+(v.key===sleep||available.has(v.key)?'':t(' · 暂无记录', ' · No records'))]);
    const anchor=select([['',t('选择指标', 'Choose a measure')],...choices],{value:intent.anchor,'aria-label':t('参照指标', 'Reference measure')});
    const from=input({type:'date','aria-label':t('对照开始日期', 'Comparison start date')}),to=input({type:'date','aria-label':t('对照结束日期', 'Comparison end date')});
    const range=initial?[initial.period?.from,initial.period?.to]:dateHints(text);
    let checkRange=range.includes(null)||!!initial?.checkRange;
    from.value=range[0]||'';to.value=range[1]||'';
    const results=h('div',{'aria-live':'polite'});
    const controls=choices.filter(([key])=>key!==sleep).map(([key,label])=>{
      const check=h('input',{type:'checkbox',value:key,checked:intent.targets.includes(key)});
      return {check,label:h('label',{},check,label)};
    });
    if (!controls.length) {
      root.replaceChildren(h('div',{class:'lm-stack lm-pair-editor'},
        h('strong',{},t('暂无可对照的穿戴指标', 'No wearable measures to compare yet')),
        h('div',{class:'lm-row'},h('a',{href:'#vault?tab=wearables'},t('查看或补充穿戴记录', 'View or add wearable data')),
          personalDaysButton(ctx))));
      return;
    }
    const lag=select(Array.from({length:8},(_,n)=>[String(n),lagName(n)]),{value:String(intent.lagDays),'aria-label':t('对照日期', 'Comparison date')});
    const control=select([['',t('不指定', 'None')],...choices.filter(([key])=>key!==sleep)],{value:intent.adjustFor||'','aria-label':t('调整指标', 'Adjustment measure')});
    const time=h('input',{type:'checkbox',checked:intent.adjustTime});
    const after=h('input',{type:'checkbox',checked:intent.afterSleep});
    const wake=h('label',{},after,t('只用睡眠结束后的读数', 'Use readings after sleep only'));
    const scope=h('span',{class:'lm-small lm-muted'});
    const extras=h('details',{open:!!(intent.adjustFor||intent.adjustTime||intent.unresolved)},
      h('summary',{},t('调整其他因素', 'Adjust for other factors')),
      intent.unresolved?h('p',{class:'lm-small'},t('有些调整条件未识别。请选择已有记录中的一项，未选中的条件不计入计算。', 'Some conditions were not recognized. Only selected adjustments will be applied.')):null,
      h('div',{class:'lm-pair-metrics'},field(t('参照日的调整指标', 'Reference-day adjustment'),control),h('label',{},time,t('调整日期趋势', 'Adjust for date trend'))));

    const dateNote=h('div',{class:'lm-small lm-muted',role:'status'});
    function values() {
      return {anchor:anchor.value,targets:controls.filter(c=>c.check.checked).map(c=>c.check.value),
        lagDays:Number(lag.value),afterSleep:after.checked,adjustFor:control.value||undefined,adjustTime:time.checked,
        ...((from.value||to.value)?{period:{from:from.value||undefined,to:to.value||undefined}}:{})};
    }

    function update(event) {
      epoch++;
      results.replaceChildren();
      for (const {check,label} of controls) {
        label.hidden=check.value===anchor.value;
        if(label.hidden)check.checked=false;
      }
      wake.hidden=anchor.value!==sleep || lag.value!=='0';
      if (wake.hidden) after.checked=false;
      if (event?.target===from || event?.target===to) checkRange=false;
      dateNote.textContent=checkRange?t('无法确定日期，请填写起止日期，或明确选择全部历史。', 'Enter a date range or choose all available dates.'):
        from.value && !to.value?t('从所填日期到最近可用日。', 'From the selected date to the latest available day.'):to.value && !from.value?t('从最早可用日到所填日期。', 'From the first available day to the selected date.'):'';
      if(checkRange)dateNote.append(button(t('使用全部历史', 'Use all dates'),()=>{from.value=to.value='';checkRange=false;update();},'ghost sm'));
      if (live()) onEdit?.({...values(),checkRange});
      scope.textContent=(anchor.value===sleep?t('读取本机 Apple 睡眠记录，每天取当日结束的最长一段。', 'Apple sleep is read locally. The longest session ending on each day is used. '):'')+
        (after.checked?t('只用睡眠结束后到当天结束的对照记录。', 'Compare readings after sleep and before the day ends.'):lag.value==='0'?t('对照同一自然日的记录。', 'Compare records from the same calendar day.'):t('与 ', 'Compare records ')+lag.value+t(' 天后的记录对照。', lag.value==='1'?' day later.':' days later.'));
    }
    const run=busy(t('在本机计算', 'Calculate on device'),async()=>{
      if(!live())return;
      const targets=controls.filter(c=>c.check.checked).map(c=>c.check.value);
      if(!anchor.value || targets.length<1 || targets.length>4) {
        results.replaceChildren(t('请选择参照和 1 至 4 项不同的对照指标。', 'Choose a reference and 1–4 different measures to compare.'));return;
      }
      if(checkRange || from.validity.badInput || to.validity.badInput || (from.value && to.value && from.value>to.value)){
        results.replaceChildren(t('请检查起止日期，开始日期不能晚于结束日期。', 'Check that the start date is on or before the end date.'));return;
      }
      if(control.value && (control.value===anchor.value || (lag.value==='0' && targets.includes(control.value)))){
        results.replaceChildren(t('不能用当天的同一读数调整自身。比较次日时，可以用参照日的对照指标作为基线。', 'A reading cannot adjust for itself. For later dates, the reference-day comparison measure can be used as a baseline.'));return;
      }
      const id=++epoch;
      results.replaceChildren(t('正在本机对照…', 'Comparing on this device…'));
      try {
        const result=await api.post('/ui/history/pairs',{profile_id:profile,...values()});
        if(id===epoch && live())results.replaceChildren(show(result),...(result.receiptId?[recordActions(ctx,profile,result)]:[]));
      } catch (e) { if(id===epoch && live())results.replaceChildren(notice(e.message,'warn')); }
    },'primary sm');
    for (const inputField of [anchor,from,to,lag,time,control,after,...controls.map(c=>c.check)]) inputField.addEventListener('change',update);
    root.replaceChildren(h('div',{class:'lm-stack lm-pair-editor'},
      h('div',{class:'lm-row lm-row--between'},h('strong',{},t('对照不同记录', 'Compare records')),h('span',{class:'lm-small lm-muted'},t('不调用模型 · 不联网检索', 'Local only · No model'))),
      personalDaysButton(ctx),
      h('div',{class:'lm-small'},t('只按下方指标和日期计算。起止日期可只填一项，都留空则使用全部记录。', 'Only the measures and dates below are used. Leave dates blank for all records or choose either date.'),range.length && /(?:近|过去|最近)/.test(text)?t('相对日期按截至昨天的完整自然日预填，可改动。', ' Relative dates use complete days through yesterday and can be edited.'):''),
      hints.some(k=>k!==sleep && !available.has(k))?notice(t('部分指标没有对应记录。请先核对测量方法，再选择实际可用的对照。', 'Some measures have no records. Check the method, then choose an available measure.'),'warn'):null,
      h('div',{class:'lm-pair-dates'},field(t('参照', 'Reference'),anchor),field(t('开始', 'Start'),from),field(t('结束', 'End'),to)),dateNote,
      h('div',{class:'lm-pair-metrics'},field(t('对照日期', 'Comparison date'),lag),wake),scope,
      h('strong',{},t('对照指标（选 1 至 4 项）', 'Measures to compare (choose 1–4)')),
      h('div',{class:'lm-pair-metrics'},...controls.map(c=>c.label)),extras,h('div',{},run),results));
    update();
  } catch(e) { if(live())root.replaceChildren(notice(e.message,'warn')); }
}
