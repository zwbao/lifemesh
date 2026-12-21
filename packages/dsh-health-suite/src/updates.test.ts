import { afterEach, expect, it, vi } from 'vitest';
import type { GenerateOptions } from '@deepseek-ai/dsh-llm';
import { LIFEMESH_RELEASE } from '@lifemesh/dsh-health-core/host';
import { presenceNotice, presenceQuery } from './presence.ts';
import { newestBuild, updateMessage } from './updates.ts';

const ask=(text:string)=>presenceQuery({sessionId:'isolated',messages:[{role:'user',source:{kind:'user'},content:[{type:'text',text}]}]} as GenerateOptions);
const reply=async(text:string)=>{
  const messages=[];
  for await(const event of presenceNotice(ask(text)!,true)) messages.push(event);
  return JSON.stringify(messages);
};
const target=process.platform+'-'+process.arch;
const release=(n:number,name=target)=>({tag_name:'v1.0.0-ux'+n,draft:false,assets:[{
  name:'lifemesh-dsh-health-suite-1.0.0-'+name+'-0123456789ab.tgz',state:'uploaded',size:50,
}]});
afterEach(()=>{vi.unstubAllGlobals();vi.unstubAllEnvs()});
it('selects only compatible published packages by build number, without trusting API order',()=>{
  const newer={...release(45),draft:true};
  expect(newestBuild([release(9),release(17),newer,release(21,'other'),release(10)],target)).toBe(17);
  expect(newestBuild([null,{},newer,{...release(44),assets:[]}],target)).toBeUndefined();
  expect(updateMessage('zh',Number(LIFEMESH_RELEASE.slice(2)))).toContain('未发现');
  expect(updateMessage('zh')).toContain('无法确认');
});
it('keeps local status offline and does not mistake mixed or unrelated requests for update consent',async()=>{
  const fetcher=vi.fn();vi.stubGlobal('fetch',fetcher);
  for(const q of ['帮我安装 https://github.com/zwbao/lifemesh','请帮我安装一下 LifeMesh 插件！','LifeMesh 版本是多少？','check LifeMesh status']){
    expect(ask(q)?.updates).toBe(false);
    expect(await reply(q)).not.toMatch(/tool-call|usage|github\.com|核对|抱歉/);
  }
  for(const q of ['升级 LifeMesh 然后读取报告','帮我检查 LifeMesh 数据','帮我更新 https://github.com/x/lifemesh','解释“检查 LifeMesh 更新”','更新 #'])expect(ask(q)).toBeUndefined();
  expect(fetcher).not.toHaveBeenCalled();
});
it('only contacts the fixed public endpoint on explicit request and never passes through feed links',async()=>{
  vi.stubEnv('LIFEMESH_CHAT_DISABLED','0');vi.stubEnv('LIFEMESH_OFFLINE','0');
  const fetcher=vi.fn(async()=>Response.json([{...release(99),html_url:'https://bad.invalid'}]));
  vi.stubGlobal('fetch',fetcher);
  for(const q of ['检查 LifeMesh 更新','LifeMesh 有新版本吗？','帮我更新 LifeMesh','Check LifeMesh for updates'])expect(ask(q)?.updates).toBe(true);
  const message=await reply('LifeMesh 需要更新吗？');
  expect(message).toContain('UX99');expect(message).not.toMatch(/bad.invalid|tool-call|usage/);
  expect(fetcher).toHaveBeenCalledExactlyOnceWith('https://api.github.com/repos/zwbao/lifemesh/releases?per_page=100',expect.objectContaining({credentials:'omit',redirect:'error'}));
  vi.stubEnv('LIFEMESH_OFFLINE','1');
  expect(await reply('检查 LifeMesh 更新')).toContain('无法确认');
  expect(fetcher).toHaveBeenCalledTimes(1);
});
