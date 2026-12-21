import {describe,it,expect} from 'vitest';
import type {Context} from '@deepseek-ai/cordis';
import {protectedStorage,attachStorageBoundary} from './boundary.ts';

describe('loader storage boundary (engineering tests)',()=>{
  it('rejects the real path, aliases, escaped paths and wrapped-key fields',()=>{
    const deny=protectedStorage('/private/tmp/example-data');
    for (const value of [
      '/private/tmp/example-data/files', {command:"ls '/tmp/example-data'"}, {uri:'file:///tmp/example-data%2Fsecret'},
      {path:'/api/lifemesh/ui/history/personal-days'},'lm_sleep_v1','lifemesh.personal-days.v1',
      '/history/local-rows','/wearables/sleep-index',
      {path:'vault.meta.json'}, 'C:\\LifeMesh\\vault.db', [{text:'wrapped_entropy'}], {wrapped_mvk:'redacted'},'MVK_CHECK_B64',
    ])expect(deny(value)).toBe(true);
    expect(deny({n:123n,content:'example'})).toBe(false);
    expect(deny({path:'/tmp/example-data-copy/public.md'})).toBe(false);
    const loop:unknown[]=[];loop.push(loop);
    expect(deny(loop)).toBe(true);
  });
  it('checks registration on every pass, tool arguments before execution and results before transmission',async()=>{
    const listeners=new Map<string,(...args:unknown[])=>unknown>();
    const services=new Map<string,unknown>();
    const ctx={get:(name:string)=>services.get(name),on:(name:string,f:(...args:unknown[])=>unknown)=>{
      listeners.set(name,f);return ()=>listeners.delete(name);
    }} as unknown as Context;
    const dispose=attachStorageBoundary(ctx,'/tmp/example-data',true);
    const project=async(messages:unknown[]=[])=>{
      let sent=false;
      const result=listeners.get('llm/stream')!({messages},()=>{sent=true;return []}) as AsyncIterable<unknown>;
      const values=[];for await(const chunk of result)values.push(chunk);
      return {sent,values};
    };
    expect((await project()).sent).toBe(false);
    services.set('healthCopilot',{});
    services.set('healthPrivacyFirewall',{hookInstalled:true});
    expect((await project()).sent).toBe(false);
    services.set('healthPrivacy',{});
    expect((await project()).sent).toBe(true);
    const install={role:'user',source:{kind:'user'},content:[{type:'text',text:'帮我安装 https://github.com/zwbao/lifemesh'}]};
    const check={type:'tool-call',name:'shell',arguments:'{"command":"dsh plugin --profile web list @lifemesh/dsh-health-suite --depth 0"}'};
    expect((await project([install,{content:[check]}])).sent).toBe(true);
    const proceed=()=>({kind:'allowed'});
    const pre=listeners.get('tools/pre-execute')!,post=listeners.get('tools/post-execute')!;
    const exec={name:'read',arguments:{path:'vault.meta.json'}};
    expect(await pre(exec,proceed)).toMatchObject({kind:'deny'});
    expect(await pre({name:'read',arguments:{path:'public.csv'}},proceed)).toEqual(proceed());
    expect(await post(exec,{text:'wrapped_entropy'},proceed)).toMatchObject({kind:'block'});
    const block={type:'text',text:'vault.meta.json'};
    for(const m of [
      {source:{kind:'tool'},content:[block]},
      {content:[{type:'tool-result',content:[block]}]},
      {content:[{type:'tool-call',arguments:'{"path":"vault.meta.json"}'}]},
      {content:[{type:'text',text:'wrapped_mvk'}]},
    ]){
      expect((await project([m])).sent).toBe(false);
      // A new instruction never declassifies an older tool exchange.
      const blocked=await project([m,install]);
      expect(blocked.sent).toBe(false);
      expect(blocked.values).toMatchObject([{type:'finish',reason:{kind:'error',failure:{
        code:'LIFEMESH_PRIVATE_STORAGE',message:expect.stringMatching(/侧栏.*新建会话/),
      }}}]);
      expect(JSON.stringify(blocked.values)).not.toMatch(/vault\.meta|wrapped_mvk/);
    }
    expect((await project([install])).sent).toBe(true);
    services.delete('healthPrivacyFirewall');
    expect(await pre({name:'read',arguments:{path:'public.csv'}},proceed)).toMatchObject({kind:'deny'});
    expect((await project()).sent).toBe(false);
    expect(await pre({name:'health_explore_history',arguments:{}},proceed)).toMatchObject({kind:'deny'});
    dispose();expect(listeners.size).toBe(0);
  });
});
