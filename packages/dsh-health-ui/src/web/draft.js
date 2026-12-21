import { h, button, toast } from './ui.js';
import { t } from './language.js';

// Only the text shown in the editor crosses the frame and only on a click.
// The host decides how to present that draft. Never send it on the user's behalf.
function requestHost(message) {
  return new Promise((resolve) => {
    const { port1, port2 } = new MessageChannel();
    function finish(status) {
      clearTimeout(timer);
      port1.close();
      resolve(status);
    }
    const timer = setTimeout(() => finish('unavailable'), 6000);
    port1.onmessage = event => finish(event.data);
    try { window.parent.postMessage(message, location.origin, [port2]); }
    catch { finish('unavailable'); }
  });
}
const note=()=>t('只带入问题文字。DSH 可能保存草稿，发送后由所选模型处理。','Only your question is copied. DSH may store the draft. Sending it uses the selected model.');
export function questionDraft(text) {
  return h('div',{class:'lm-stack'},h('p',{class:'lm-small lm-muted'},note()),draftActions(text));
}

export function draftActions(text) {
  const read=typeof text==='function'?text:()=>text;
  const status=h('span',{role:'status',class:'lm-small lm-muted'});
  const target=h('select',{class:'lm-select','aria-label':t('DSH 工作区','DSH workspace'),hidden:true});
  const copy=button(t('复制问题','Copy question'),async()=>{
    const body=read();if(!body)return;
    try{await navigator.clipboard.writeText(body);toast(t('已复制','Copied'));}
    catch{status.textContent=t('请选择问题文字后复制。','Select and copy your question.');}
  },'sm');
  const send=button(t('带到 DSH 草稿','Draft in DSH'),async()=>{
    const value=read();
    if(!value || send.disabled || !send.isConnected)return;
    send.disabled=true;
    try {
      const result=await requestHost({type:'lifemesh:draft',target:target.value,text:value});
      if(result==='ready')status.textContent=t('已带入 DSH，尚未发送。','Added to DSH. Not sent.');
      else{
        copy.hidden=false;
        status.textContent=result==='busy'?t('已保留原对话内容。可复制问题到新对话。','Existing draft kept. Copy your question to a new chat.'):
          t('暂时无法打开对话，可先复制问题。','No chat available. Copy your question instead.');
      }
    }finally{send.disabled=false;}
  },'primary sm');
  copy.hidden=send.hidden=true;
  if(window.parent!==window){
    requestHost({type:'lifemesh:targets'}).then(items=>{
      if(!Array.isArray(items)||!items.length){copy.hidden=false;return;}
      for(const item of items)target.append(h('option',{value:item.id},item.label));
      target.hidden=items.length===1;send.hidden=false;
    });
  }else copy.hidden=false;
  return h('div',{class:'lm-draft-controls'},status,target,send,copy);
}

// Returning only switches panels. This path cannot supply text to a draft.
export function conversationButton() {
  if(window.parent===window)return null;
  const node=button(t('返回 DSH 对话','Return to DSH chat'),async()=>{
    node.disabled=true;
    const status=await requestHost({type:'lifemesh:navigate',panel:'conversation'});
    if(!node.isConnected)return;
    node.disabled=false;
    if(status!=='ready')toast(t('请在 DSH 侧栏打开原对话。','Open the previous chat in the DSH sidebar.'),'warn');
  },'ghost');
  return node;
}

export function questionBox(ctx) {
  const field=h('textarea',{rows:2,maxlength:2000,'aria-label':t('健康问题','Health question'),
    placeholder:t('例如，这几年的记录有哪些变化？','What has changed over the years?')});
  const tools=draftActions(()=>field.value.trim());
  const hint=h('div',{class:'lm-question-footer',hidden:true},h('p',{class:'lm-muted lm-small'},note()),tools);
  if(ctx.state.question?.profile===ctx.profileId)field.value=ctx.state.question.text;
  const update=()=>{
    const text=field.value.trim();
    if(text)ctx.state.question={text,profile:ctx.profileId};
    else delete ctx.state.question;
    hint.hidden=!text;
  };
  field.addEventListener('input',update);update();
  return h('div',{class:'lm-question'},field,hint);
}

