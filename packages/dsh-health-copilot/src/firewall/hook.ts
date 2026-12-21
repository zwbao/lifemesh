/**
 * Host wiring of the firewall (docs/02 §1.2). The PRD names the hooks
 * `llm/before-request` and `llm/after-response`; dsh 0.1.5 exposes one
 * waterfall, `llm/stream`, around every model call, which plays both roles.
 */
import type { Context } from '@deepseek-ai/cordis';
import type {} from '@deepseek-ai/dsh-agent';
import type {} from '@deepseek-ai/dsh-tools';
import type { GenerateOptions, LlmRuntime, StreamChunk } from '@deepseek-ai/dsh-llm';
import type { PrivacyFirewall } from './service.ts';

export function installFirewallHook(ctx: Context, firewall: PrivacyFirewall): () => void {
  const alreadySanitised = new WeakSet<object>();

  const offStream = ctx.on('llm/stream', function (this: LlmRuntime | undefined, options: GenerateOptions, next: () => AsyncIterable<StreamChunk>) {
    // The runtime is the `thisArg` of the waterfall; fall back to the service proxy if a host dispatches without it.
    // `ctx.get`, never `ctx.llm`: the plugin does not declare the inject and Cordis enforces it.
    const runtime: LlmRuntime | undefined = this ?? (ctx.get('llm') as LlmRuntime | undefined);
    if (!runtime) return (async function*(){
      yield {type:'finish',reason:{kind:'error',failure:{code:'LIFEMESH_NO_RUNTIME',message:'模型防护运行时不可用。'}}} as StreamChunk;
    })();
    return firewall.intercept(options, next, (sanitised) => runtime.stream(sanitised), alreadySanitised);
  });
  const offTools=ctx.on('tools/pre-execute',async(exec,next)=>{
    if (!firewall.allowsCall(exec.callId,exec.name,exec.rootCallId,exec.agent?.session?.id ? String(exec.agent.session.id):undefined))
      return {kind:'deny',reason:'本次请求未开放该工具，已在本机阻止执行。只依据已核实的信息回答，不再尝试其他路径。'};
    return next();
  });
  // Session over: its pseudonym book is overwritten and dropped.
  const offDisposed = ctx.on('agent/disposed', ({ agent }) => firewall.purgeSessionMap(String(agent.session?.id??agent.id)));
  firewall.hookInstalled = true;

  return () => {
    offTools();
    offStream();
    offDisposed();
    firewall.hookInstalled = false;
  };
}
