/** This outer guard belongs to the Loader row. It must outlive a child
 * failure and must run BEFORE the first model request or tool dispatch. */
import type { Context } from '@deepseek-ai/cordis';
import type { GenerateOptions, StreamChunk } from '@deepseek-ai/dsh-llm';
import type {} from '@deepseek-ai/dsh-tools';
import { resolve } from 'node:path';
import { resolveDataDir } from '@lifemesh/dsh-health-core/host';
import type { Profile } from './upgrade.ts';
import { presenceNotice, presenceQuery } from './presence.ts';

const unavailable = 'LifeMesh 模型防护未就绪，已暂停此环境的模型请求。可继续在本机查看资料。请检查插件加载状态，重启或修复后新建会话。';
// This hook runs only in a profile that loaded the suite. Tool history can
// contain protected markers even when the latest request is entirely public.
const privateData = 'LifeMesh 已阻止可能涉及私人资料或密钥的操作。请勿搜索磁盘、改用其他路径或提升权限。检查安装只需查看 DSH 侧栏的 LifeMesh。';
const privateHistory = '当前会话可能包含受保护的资料或密钥信息，已停止向模型发送本次请求。LifeMesh 已在当前 DSH 加载。请从侧栏打开 LifeMesh 检查是否可用。如需继续对话，请新建会话，不要复制原对话。';

function normal(text:string) {
  return text.normalize('NFC').replaceAll('\\\\','/').replaceAll('\\','/').toLowerCase();
}

/** Recognise the configured vault root, plus independent metadata file
 * and field markers even if a tool returned relative or decorated paths.
 * The boundary is a second line of defence, not an OS sandbox. */
export function protectedStorage(directory?:string) {
  const root = normal(resolve(directory || resolveDataDir())).replace(/\/+$/,'');
  const paths = [root];
  if(root.startsWith('/private/'))paths.push(root.slice(8));
  const sensitive = (s:string) => /(?:lifemesh\.personal-days\.v1|\/history\/personal-days\b|\/wearables\/sleep-index\b|\/history\/local-rows|\/ui\/study\b|\blm_study_methods_v1\b|\blm_wearable_(?:sources|evidence|observations|conflicts)_v1\b\b|\blm_(?:sleep_v1|personal_days)\b|\bvault\.meta\.json\b|\b(?:wrapped_mvk|wrapped_entropy|mvk_check_b64)\b|\blifemesh\/vault\.db\b)/i.test(s) ||
      paths.some(path=>path && (s.includes(path+'/') || s.includes(path+'"') || s.includes(path+"'") || s.includes(path+' ') || s.endsWith(path)));
  return (value:unknown) => {
    let text:string;
    try {
      text=normal(typeof value==='string'?value:JSON.stringify(value,(_k,v)=>typeof v==='bigint'?String(v):v)??'');
    } catch {
      // A malformed or recursive result cannot be verified.
      return true;
    }
    if (sensitive(text)) return true;
    if (text.includes('%')) {
      try { return sensitive(normal(decodeURIComponent(text))); } catch { /* malformed escape in a normal text block */ }
    }
    return false;
  };
}

function refused(code:string,message:string) {
  return (async function* ():AsyncIterable<StreamChunk> {
    yield {type:'finish', reason:{kind:'error',failure:{code,message}}} as StreamChunk;
  })();
}

export function attachStorageBoundary(ctx:Context, directory:string|undefined, expectFirewall:boolean) {
  const protectedValue = protectedStorage(directory);
  const ready=()=>expectFirewall && !!ctx.get('healthPrivacy') && (!!ctx.get('healthCopilot') &&
    (ctx.get('healthPrivacyFirewall') as {hookInstalled?:boolean}|undefined)?.hookInstalled===true);
  const offRequest=ctx.on('llm/stream',function(options:GenerateOptions,next:()=>AsyncIterable<StreamChunk>){
    if (!ready()) return refused('LIFEMESH_NOT_READY',unavailable);
    if (options.messages.some(m=>m.content.some(part=>
        part.type==='tool-result' || part.type==='tool-call' || m.source?.kind==='tool' ?
          protectedValue(part) : part.type==='text' && /\b(?:wrapped_mvk|wrapped_entropy|mvk_check_b64)\b/i.test(part.text))))
      return refused('LIFEMESH_PRIVATE_STORAGE',privateHistory);
    // Check the running instance before the personal-health tool projection.
    // Native tool permissions never need to be widened for a status request.
    const query = presenceQuery(options);
    if (query) {
      const sessions=ctx.get('sessions') as {get(id:string):{header?:{origin?:string;parentSession?:string}}|undefined}|undefined;
      const header=sessions?.get(options.sessionId!)?.header;
      const profile=header && !header.origin && !header.parentSession
        ? ctx.get('profileContext') as Profile|undefined : undefined;
      return presenceNotice(query,!!ctx.get('healthUi'),profile,options.signal);
    }
    return next();
  });
  const offPre=ctx.on('tools/pre-execute',async(exec,next)=>{
    if (protectedValue(exec.arguments)) return {kind:'deny',reason:privateData};
    if (!ready()) return {kind:'deny',reason:unavailable};
    return next();
  });
  const offPost=ctx.on('tools/post-execute',async(_exec,result,next)=>{
    if (protectedValue(result)) return {kind:'block',feedback:[{type:'text',text:privateData}]};
    return next();
  });
  return ()=>{offPost();offPre();offRequest();};
}
