import {api,sse} from '../api.js';
import {badge,busy,button,fmt,h,notice} from '../ui.js';
import {errorNotice} from './common.js';
import {t} from '../language.js';

const note=(...children)=>h('p',{class:'lm-muted lm-small'},...children);
const model=event=>[event.provider,event.model].filter(Boolean).join(' · ')||t('尚未选择模型','No model selected');

// This is a record of filtering before a request. Never suggest that a provider received
// a message, or retain any of the text here for an after-the-fact "preview".
function entry(event) {
  const heading=event.alert?t('有一条提醒','Alert'):event.blocked?t('已阻止请求','Request blocked'):
    event.statementOnly?t('只使用本条问题','Current question only'):t('已检查模型请求','Model request checked');
  const changed=Number(event.entityCount||0);
  return h('section',{class:'lm-activity'},
    h('div',{class:'lm-row lm-row--between'},h('strong',{},heading),note(fmt.time(event.at))),
    event.alert?null:note(model(event)),
    event.blocked?note(t('检查未完成，请稍后重试。','Checks unavailable. Try again later.')):
    event.statementOnly?h('p',{},t('在对话内容中，只保留了你本次输入的文字。已排除之前的消息和附件，未开放工具。你写下的健康数值可能仍在问题中。',
      'Only the text you entered this turn was kept from the chat. Earlier messages, attachments and tools were excluded. Numbers you typed may still be in the question.')):
    event.alert?null:h('p',{},t('问题和对话上下文可能包含你提供的健康信息。','Your question and chat context may contain personal details.')),
    changed?note(t('已替换可能识别身份的内容 · ','Potential identifiers replaced · '),fmt.int(changed)):null,
    !event.statementOnly && event.withheldBlocks?note(t('已移除的内容片段 · ','Content blocks excluded · '),fmt.int(event.withheldBlocks)):null,
    event.degraded&&!event.blocked?note(t('部分检查服务不可用，仅使用基础识别。','Some checks were unavailable. Basic filtering was used.')):null);
}

export async function render(root,ctx) {
  if(!ctx.services.copilot || !ctx.services.firewall){
    root.append(notice([t('暂时无法查看模型访问记录。','Model activity is unavailable.'),busy(t('重试','Retry'),()=>ctx.regate())]));return;
  }
  const profile=ctx.profileId;
  const holder=h('div',{class:'lm-stack'});
  const log=h('div');
  const online=note();
  let close=null, events=[], disposed=false;
  const alive=()=>!disposed && holder.isConnected && profile===ctx.profileId;
  ctx.onCleanup(()=>{ disposed=true;close?.();events=[]; });
  const draw=()=>{
    const shown=events.slice(0,20);
    log.replaceChildren(...shown.map(entry));
    if(!shown.length)log.append(note(t('尚无可显示的检查记录。','No filtering events to display yet.')));
  };
  const add=event=>{
    if(!alive() || !event)return;
    events=[event,...events.filter(e=>e.at!==event.at || e.model!==event.model)].slice(0,20);
    draw();
  };
  root.append(h('h2',{},t('模型访问记录','Model activity')),holder);
  const load=async()=>{
    try{
      const {stats={},endpoint={}}=await api.get('/copilot/firewall');
      if(!alive())return;
      const connected=ctx.services?.modelSelected!==false;
      const remote=connected&&endpoint.isLocal===false;
      const disabled=stats.mode==='disabled';
      holder.replaceChildren(h('section',{},
        h('div',{class:'lm-row'},h('strong',{},connected?model(endpoint):t('未连接模型','No model connected')),
          !connected||endpoint.isLocal==null?null:badge(remote?t('远程','Remote'):t('本机','Local'))),
        disabled?notice([t('信息过滤已关闭。','Filtering is off. '),busy(t('恢复保护','Enable filtering'),async()=>{
          await api.post('/copilot/firewall',{enabled:true});await load();
        })],'warn'):remote?h('p',{},t('发送前请检查问题和引用内容。自动过滤无法识别所有个人信息。','Check your question and any references before sending. Filtering can miss personal details.')):null),
        h('section',{},h('h3',{},t('最近的检查','Recent checks')),
          note(t('显示这台设备上插件的部分处理记录，涵盖所有档案。这里不保存问题原文，也无法确认模型最终收到了什么。','This device shows selected checks across profiles. The question itself is not stored here. These events do not prove delivery.')),online,log),
        h('details',{},h('summary',{},t('本次启动后的统计','Since startup')),
          note(t('检查请求 · ','Requests checked · '),fmt.int(stats.requestsSeen),t('　阻止 · ','   Blocked · '),fmt.int(stats.blockedRequests??0)),
          button(t('清空当前列表','Clear displayed entries'),()=>{events=[];draw();},'sm')));
      events=stats.lastRedaction?[stats.lastRedaction]:[];
      draw();
      close?.();
      close=sse('/copilot/events',{
        ready:payload=>{if(alive()){online.textContent='';add(payload?.stats?.lastRedaction);}},
        firewall:add,
        alert:alert=>add({at:alert?.at,alert:true}),
        onerror:()=>{if(alive())online.textContent=t('实时更新已暂停，正在重新连接。','Reconnecting to live updates…');},
      });
    }catch(e){if(alive())holder.replaceChildren(errorNotice(e,busy(t('重试','Retry'),load)));}
  };
  await load();
}

