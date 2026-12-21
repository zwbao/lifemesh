/** An optional numeric table, always between the current viewer and their
 * unlocked vault. No drafts, model bridge, query string or web storage. */
import { t } from '../language.js';
import { api } from '../api.js';
import { busy,button,confirmDialog,field,fmt,h,input,modal,notice,select,table,textarea,toast } from '../ui.js';

const today=()=>new Intl.DateTimeFormat('sv-SE').format(new Date());
const row=(...items)=>h('div',{class:'lm-row'},...items);
const note=text=>h('p',{class:'lm-small lm-muted'},text);
const number=label=>input({type:'number',step:'any','aria-label':label,autocomplete:'off'});
const value=x=>x==null?'—':fmt.num(x);
const dateField=label=>input({type:'date','aria-label':label,autocomplete:'off'});

export function personalDaysButton(ctx) {
  return button(t('手动记录', 'Manual entries'),()=>openDiary(ctx),'sm');
}

function openDiary(ctx) {
  const profile=ctx.profileId;
  const holder=h('div',{class:'lm-stack'});
  const panel=modal({title:t('手动记录', 'Manual entries'),wide:true,body:holder});
  const live=()=>panel.root.isConnected && ctx.profileId===profile;
  const submit=async command=>{
    if(!live())throw Error(t('已退出当前档案。', 'This profile is no longer open.'));
    const response=await api.post('/ui/history/personal-days',{profile_id:profile,command});
    if(!live())throw Error(t('档案已切换或上锁。', 'The profile changed or was locked.'));
    return response;
  };
  async function choose(){
    const {sheets}=await submit({kind:'list'});
    if (!sheets.length) {create(false);return;}
    holder.replaceChildren(
      note(t('记录表在本机加密保存，不会作为对话工具的输入。', 'These tables are encrypted locally and are not used by chat tools.')),
      ...sheets.map(s=>busy(s.labels.join(' · '),async()=>{
        const {sheet}=await submit({kind:'open',id:s.id});
        edit(sheet,today());
      })),button(t('新建记录表', 'New table'),()=>create(true),'ghost'));
  }
  function create(hasSheets) {
    const names=textarea({rows:4,'aria-label':t('手动记录的指标', 'Measures'),placeholder:t('每天想记录什么？可写上单位。', 'One measure per line, including units if needed.'),autocomplete:'off'});
    holder.replaceChildren(
      field(t('记录哪些指标', 'Measures to track'),names,t('每行一个名称，共 2 至 8 项。', 'Enter 2–8 names, one per line.')),
      note(t('记录表在本机加密保存，可按日期对照。不发给模型，也不计入穿戴记录或化验结果。', 'Saved locally with encryption. Entries can be compared here and are kept separate from model input, wearable records and lab results.')),
      row(busy(t('创建记录表', 'Create table'),async()=>{
        const labels=names.value.split(/\r?\n/).map(s=>s.trim()).filter(Boolean);
        const {sheet}=await submit({kind:'create',labels});
        edit(sheet,today());
      },'primary'),hasSheets?busy(t('返回', 'Back'),choose,'ghost'):null));
    names.focus();
  }
  function edit(sheet,current) {
    const {id,version,labels,days}=sheet;
    const dates=Object.keys(days).sort().reverse();
    const day=dateField(t('记录日期', 'Entry date'));
    day.value=current;
    const fields=labels.map(number);
    const get=()=>fields.map(x=>x.value===''?null:x.valueAsNumber);
    const previous=d=>days[d]??fields.map(()=>null);
    const dirty=()=>fields.some((el,i)=>!el.validity.valid || get()[i]!==previous(current)[i]);
    const allow=async()=>!dirty() || await confirmDialog(t('离开这一天？', 'Leave this date?'),t('还没有保存的数字会丢失。', 'Unsaved values will be lost.'),{confirmLabel:t('放弃改动', 'Discard changes')});
    const remove=busy(t('删除这一天', 'Remove day'),async()=>{
      if(!await confirmDialog(t('删除这一天？', 'Delete entries for this date?'),current+t(' 的手动记录将全部删除。', ' — all manual entries for this day will be deleted.'),{danger:true,confirmLabel:t('删除', 'Delete')}))return;
      const {sheet:updated}=await submit({kind:'remove',id,version,day:current});
      edit(updated,current);
    },'ghost sm');
    const load=()=>{
      day.value=current;
      previous(current).forEach((v,i)=>{fields[i].value=v??'';});
      remove.hidden=!days[current];
    };
    const change=async date=>{
      if(!date || date===current || !await allow()){day.value=current;return;}
      current=date;load();
    };
    day.onchange=()=>change(day.value);
    load();
    const save=busy(t('保存当天记录', 'Save day'),async()=>{
      if(day.value!==current || !day.validity.valid)throw Error(t('请先选择记录日期。', 'Choose a date first.'));
      if(!fields.every(x=>x.validity.valid) || get().every(v=>v===null))throw Error(t('请至少填写一个有效数字。', 'Enter at least one valid number.'));
      const {sheet:updated}=await submit({kind:'save',id,version,day:current,values:get()});
      edit(updated,current);
      toast(t('已在本机保存 ', 'Saved on this device for ')+current,'ok');
    },'primary');
    const heading=row(busy(t('全部记录表', 'All tables'),async()=>{if(await allow())await choose();},'ghost sm'),note(dates.length+t(' 个记录日 · 仅本机', ' days recorded · Local only')));
    const grid=h('div',{class:'lm-personal-fields'},field(t('记录日期', 'Entry date'),day),...fields.map((x,i)=>field(labels[i],x)));
    const recent=table([t('日期', 'Date'),...labels],dates.slice(0,30),
      d=>[button(d,()=>change(d),'ghost sm'),...days[d].map(value)],{emptyMessage:t('还没有保存的记录。', 'No entries saved yet.')});
    const compare=pairing(sheet,submit,dirty);
    const extend=button(t('增加指标', 'Add measures'),()=>{
      if(dirty()){toast(t('请先保存当天记录。', 'Save this day first.'),'warn');return;}
      const names=textarea({rows:3,'aria-label':t('新增指标', 'New measures'),autocomplete:'off'});
      const extra=modal({title:t('增加指标', 'Add measures'),body:[
        field(t('每行一个新名称', 'One new name per line'),names,t('还可增加 ', 'You can add up to ')+(8-labels.length)+t(' 项。旧记录的新列保持空白。', ' more. New columns start blank for past dates.')),
        note(t('已保存的日期、列名和数字不会改动。', 'Saved dates, column names and values are unchanged.'))],
        actions:[busy(t('加入这张表', 'Add to table'),async()=>{
          const added=names.value.split(/\r?\n/).map(s=>s.trim()).filter(Boolean);
          if(!added.length || added.length+labels.length>8)throw Error(t('请检查新增指标的数量。', 'Check the number of new measures.'));
          if(new Set([...labels,...added].map(s=>s.normalize('NFKC').toLowerCase())).size!==labels.length+added.length)
            throw Error(t('同一张表里的指标名不能重复。', 'Names must be unique within this table.'));
          const {sheet:updated}=await submit({kind:'extend',id,version,labels:added});
          extra.close();edit(updated,current);
        },'primary')],
      });
      names.focus();
    },'ghost sm');
    const erase=busy(t('删除整张表', 'Delete table'),async()=>{
      if (!await confirmDialog(t('删除整张表？', 'Delete this table?'),t('将删除这张表和已有的 ', 'This deletes the table and ')+dates.length+t(' 个记录日。此操作无法撤回。', ' days of records. This cannot be undone.'),{danger:true,confirmLabel:t('删除整张表', 'Delete table')}))return;
      await submit({kind:'delete',id,version});
      await choose();
    },'ghost sm');
    if(labels.length<8)heading.append(extend);
    holder.replaceChildren(heading,grid,note(t('缺失值留空，实际为零才填 0。保存后可按日期修改。', 'Leave missing values blank. Enter 0 only for a measured zero. Choose a date to edit it.')),
      row(save,remove),compare,recent,...(dates.length>30?[note(t('展示最近 30 个记录日。更早日期可在上方选择。', 'Showing the latest 30 days with entries. Choose an earlier date above.'))]:[]),
      row(erase));
  }
  choose().catch(()=>{if(live())holder.replaceChildren(notice(t('记录暂时不可用，请核对档案。', 'Entries unavailable. Check your profile.'),'warn'));});
}

function pairing(sheet,submit,dirty) {
  const options=sheet.labels.map((name,i)=>[String(i),name]);
  const a=select(options,{'aria-label':t('参照指标', 'Reference measure'),value:'0'});
  const b=select(options,{'aria-label':t('对照指标', 'Comparison measure'),value:'1'});
  const split=number(t('分界值', 'Threshold'));split.value='0';
  const lag=select(Array.from({length:8},(_,i)=>[String(i),i?i+t(' 天后', i===1?' day later':' days later'):t('同一天', 'Same day')]),{'aria-label':t('对照日期', 'Comparison date')});
  const from=dateField(t('开始日期', 'Start date')),to=dateField(t('结束日期', 'End date'));
  const result=h('div',{role:'status',class:'lm-stack'});
  let revision=0;
  for (const node of [a,b,split,lag,from,to])node.oninput=()=>{revision++;result.replaceChildren();};
  const run=busy(t('对照已保存的记录', 'Compare saved entries'),async()=>{
    if(dirty()) throw Error(t('请先保存当天记录。', 'Save this day first.'));
    if(a.value===b.value || !Number.isFinite(split.valueAsNumber))throw Error(t('请选择不同指标并填写分界值。', 'Choose different measures and enter a threshold.'));
    const request=++revision;
    const {comparison:c}=await submit({kind:'compare',id:sheet.id,version:sheet.version,
      x:+a.value,y:+b.value,split:split.valueAsNumber,lag:+lag.value,from:from.value||undefined,to:to.value||undefined});
    if(request!==revision || !result.isConnected)return;
    const group=(op,sample)=>[op+' '+split.value,sample.count+t(' 天', ' days'),value(sample.median)];
    result.replaceChildren(h('strong',{},t('已对照 ', 'Matched ')+c.days+t(' 天，另有 ', ' days. Unmatched days: ')+c.unpaired+t(' 天无法对照', '.')),
      table([sheet.labels[+a.value],t('可对照天数', 'Matched days'),sheet.labels[+b.value]+t(' · 中位数', ' · Median')],[group('≤',c.low),group('>',c.high)],v=>v),
      note((c.rho==null?(c.days<c.minimum?t('不足 ', 'Fewer than ')+c.minimum+t(' 个可对照日，仅列描述统计', ' matched days. Descriptive statistics only'):c.reason):t('Spearman 秩相关 ', 'Spearman correlation ')+value(c.rho))+
        t('。按参照日的数值分组，缺失值不补。组间差异也可能来自其他因素，不能证明因果。', '. Groups use the reference-day threshold. Missing values are omitted. Differences may reflect other factors and do not establish causation.')));
  });
  return h('details',{class:'lm-history-evidence'},h('summary',{},t('按日期对照', 'Compare by date')),
    h('div',{class:'lm-stack'},h('div',{class:'lm-personal-fields'},
      field(t('参照', 'Reference'),a),field(t('分界值', 'Threshold'),split),field(t('对照', 'Comparison'),b),field(t('对照日期', 'Comparison date'),lag),field(t('开始', 'Start'),from),field(t('结束', 'End'),to)),
      note(t('只用这张表中所选日期范围内的记录。起止日期留空则使用全部记录。', 'Only entries in this table and date range are used. Leave both dates blank for all entries.')),row(run),result));
}
