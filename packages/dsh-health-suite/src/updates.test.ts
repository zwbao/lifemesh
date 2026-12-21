import {afterEach,expect,it,vi} from 'vitest';
import {createHash} from 'node:crypto';
import {mkdirSync,mkdtempSync,rmSync,symlinkSync,writeFileSync,realpathSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import type {GenerateOptions} from '@deepseek-ai/dsh-llm';
import {presenceNotice,presenceQuery} from './presence.ts';
import {newestBuild,running,target} from './updates.ts';
import {download,registration,canUpgrade} from './upgrade.ts';

const ask=(text:string)=>presenceQuery({sessionId:'isolated',messages:[{role:'user',source:{kind:'user'},content:[{type:'text',text}]}]} as GenerateOptions);
const command='帮我安装 https://github.com/zwbao/lifemesh';
const reply=async(text:string)=>{
  let result='';
  for await(const event of presenceNotice(ask(text)!,true)) {
    if(event.type==='text-delta') result+=event.text;
    if(event.type==='block-end') expect(event.block).toEqual({type:'text',text:result});
    expect(event.type).not.toMatch(/usage|tool-call/);
  }
  return result;
};
const bytes=Buffer.from('public test package');
const sha=createHash('sha256').update(bytes).digest('hex');
const release=(n:number,name=target)=>({tag_name:'v1.0.0-ux'+n,draft:false,assets:[{
  name:'lifemesh-dsh-health-suite-1.0.0-'+name+'-'+sha.slice(0,12)+'.tgz',state:'uploaded',size:bytes.length,digest:'sha256:'+sha,
}]});
const newer=release(running+1);
const build=newestBuild([newer],target)!;
afterEach(()=>{vi.unstubAllGlobals();vi.unstubAllEnvs()});
it('selects compatible published packages by number and only accepts one exact digest',()=>{
  const draft={...release(45),draft:true};
  expect(newestBuild([release(9),release(17),draft,release(21,'other'),release(10)],target)?.build).toBe(17);
  expect(newestBuild([null,{},draft,{...release(44),assets:[]}],target)).toBeUndefined();
  expect(build.sha256).toBe(sha);
  for(const change of [{digest:undefined},{digest:'sha256:'+'0'.repeat(64)},{size:40_000_001}]) {
    const unsafe={...newer,assets:[{...newer.assets[0],...change}]};
    expect(newestBuild([release(running),unsafe],target)).toMatchObject({build:running+1,sha256:undefined});
  }
  expect(newestBuild([newer,newer],target)?.sha256).toBeUndefined();
});
it('keeps local status offline and never infers consent from mixed, negated or quoted requests',async()=>{
  const fetcher=vi.fn();vi.stubGlobal('fetch',fetcher);
  for(const q of ['LifeMesh 版本是多少？','check LifeMesh status','查看 LifeMesh 的安装状态','Is LifeMesh installed?']){
    expect(ask(q)?.action).toBe('status');
    expect(await reply(q)).not.toMatch(/github\.com|核对|抱歉/);
  }
  for(const q of ['不要更新 LifeMesh','安装 LifeMesh 后查看报告','帮我检查 LifeMesh 数据','帮我更新 https://github.com/x/lifemesh','解释“检查 LifeMesh 更新”','更新 #','install https://github.com/zwbao/lifemesh/foo','安装 https://github.com/zwbao/lifemesh?x=1'])expect(ask(q)).toBeUndefined();
  expect(fetcher).not.toHaveBeenCalled();
});
it('checks on repeated install, limits questions to a version check and keeps the feed anonymous',async()=>{
  vi.stubEnv('LIFEMESH_CHAT_DISABLED','0');vi.stubEnv('LIFEMESH_OFFLINE','0');
  const fetcher=vi.fn(async()=>Response.json([{...newer,html_url:'https://bad.invalid'}]));
  vi.stubGlobal('fetch',fetcher);
  for(const q of [command,'请帮我安装一下 LifeMesh 插件！','帮我更新 LifeMesh','upgrade LifeMesh','Install https://github.com/zwbao/lifemesh.git for me'])expect(ask(q)?.action).toBe('install');
  for(const q of ['检查 LifeMesh 更新','LifeMesh 有新版本吗？','安装 LifeMesh？','Check LifeMesh for updates'])expect(ask(q)?.action).toBe('check');
  const message=await reply('LifeMesh 需要更新吗？');
  expect(message).toContain('UX'+(running+1));expect(message).toContain('发送');expect(message).not.toMatch(/bad.invalid|tool-call|usage/);
  expect(fetcher).toHaveBeenCalledExactlyOnceWith('https://api.github.com/repos/zwbao/lifemesh/releases?per_page=100',expect.objectContaining({credentials:'omit',redirect:'error'}));
  expect(await reply(command)).toMatch(/发现新版本[\s\S]*当前环境无法自动更新/);
  fetcher.mockResolvedValueOnce(Response.json([release(running)]));
  expect(await reply(command)).toContain('已是本机可用的最新版本');
  fetcher.mockResolvedValueOnce(Response.json([release(running-1)]));
  expect(await reply(command)).toContain('未发现更高版本');
  vi.stubEnv('LIFEMESH_OFFLINE','1');
  expect(await reply(command)).toContain('无法确认');
  expect(await reply('检查 LifeMesh 更新')).toContain('无法确认');
  expect(fetcher).toHaveBeenCalledTimes(4);
});
const read=async()=>{
  const transfer=download(build,new AbortController().signal);
  let next=await transfer.next();
  while(!next.done) next=await transfer.next();
  return next.value;
};
const redirect=()=>Response.redirect('https://release-assets.githubusercontent.com/test');
const body=(data:Buffer)=>new Response(data,{headers:{'content-length':String(data.length)}});
it('ignores supplied links, rejects foreign redirects, truncated or corrupted bytes',async()=>{
  const fetcher=vi.fn().mockResolvedValueOnce(Response.redirect('https://other.invalid/'))
    .mockResolvedValueOnce(redirect()).mockResolvedValueOnce(body(bytes.subarray(1)))
    .mockResolvedValueOnce(redirect()).mockResolvedValueOnce(body(Buffer.alloc(bytes.length)))
    .mockResolvedValueOnce(redirect()).mockResolvedValueOnce(body(bytes));
  vi.stubGlobal('fetch',fetcher);
  for(let i=0;i<3;i++) await expect(read()).rejects.toThrow();
  expect(await read()).toEqual(bytes);
  expect(fetcher).toHaveBeenCalledTimes(7);
  expect(fetcher.mock.calls[0]![0]).toBe('https://github.com/zwbao/lifemesh/releases/download/'+newer.tag_name+'/'+build.name);
});
it('resumes only the exact missing suffix before hashing the entire file',async()=>{
  const fetcher=vi.fn().mockResolvedValueOnce(redirect())
    .mockResolvedValueOnce(new Response(bytes.subarray(0,3),{headers:{'content-length':String(bytes.length)}}))
    .mockResolvedValueOnce(new Response(bytes.subarray(3),{status:206,headers:{'content-length':String(bytes.length-3),'content-range':'bytes 3-'+(bytes.length-1)+'/'+bytes.length}}));
  vi.stubGlobal('fetch',fetcher);
  expect(await read()).toEqual(bytes);
  expect(fetcher.mock.calls[2]![1].headers).toEqual({range:'bytes=3-'});
});
it('only accepts the active installed layer and rejects read-only, linked and duplicate registrations',()=>{
  const home=realpathSync(mkdtempSync(join(tmpdir(),'lm-profile-')));
  try {
    vi.stubEnv('DSH_HOME',home);
    const profile={name:'test',dir:join(home,'profiles','test')};
    const id='@lifemesh/dsh-health-suite',layer=join(profile.dir,'node_modules',id);
    mkdirSync(layer,{recursive:true});
    const save=(bundles:string[],dep='file:'+join(home,build.name))=>writeFileSync(join(profile.dir,'package.json'),JSON.stringify({dsh:{profile:{bundles}},dependencies:{[id]:dep}}));
    save([id]);
    for(const f of ['index.js','client.js','cordis.patch.yml'])writeFileSync(join(layer,f),'');
    writeFileSync(join(layer,'package.json'),JSON.stringify({name:id,version:'1.0.0',lifemeshRelease:'UX'+running}));
    const current=registration(profile,layer);
    expect(current?.build).toBe(running);
    vi.stubEnv('DSH_PERMISSION_MODE','read-only');
    expect(canUpgrade(current,build)).toBe(false);
    expect(registration(profile)).toBeUndefined();
    expect(registration({...profile,name:'different'},layer)).toBeUndefined();
    save([id,id]);expect(registration(profile,layer)).toBeUndefined();
    save([id],'link:dev');expect(registration(profile,layer)).toBeUndefined();
    save([id]);rmSync(layer,{recursive:true});symlinkSync(home,layer);
    expect(registration(profile,layer)).toBeUndefined();
  } finally {rmSync(home,{recursive:true,force:true})}
});
