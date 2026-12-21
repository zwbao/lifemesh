/** Prior projection kept exclusively for replay regressions. No live model registration. */
import type {ContentBlock, GenerateOptions,Message} from '@deepseek-ai/dsh-llm';
import { scopeHistoryChannels } from '../channel-scope.ts';
const summaries = new Set(['health_explore_history', 'health_import_status']);
// A summary boundary also excludes shell, code execution, external search,
// file reads and delegated calls. Restrict only the projection for a bounded
// personal-data exchange. Do not remove capabilities from the host registry.
const detail = (name: string) => !summaries.has(name);
const healthTopic = /lifemesh|体检|健康|穿戴|心率|心跳|血压|血糖|睡|补觉|入眠|熬夜|失眠|轮班|步数|体重|体脂|总胆固醇|静息|复诊|化验|甲基化|菌群|病历|病史|检验|运动量|计步|腕表|手表|化验单|血脂|基因检测|健康档案|\b(?:HRV|SDNN|RMSSD|health|heartrate|heart rate|sleep|asleep|slept|nap|wearable|BP|systolic|diastolic|blood pressure|blood test|medical record|biomarker)s?\b/i;
// Limit the remote projection only for personal-record reading. Public
// creation and unrelated DSH work retain native capabilities. After a
// personal read we must not let a model pass the rows to a shell or to
// another agent just to compute a statistic.
const personalRead = /我的|我有|我这|我那|我在|帮我|自己的|个人|最近|近\d+天|今年|去年|历年|每次|之前|金库|档案|三次|明天|复诊|检查结果|我积累|我想知道|我之前|我刚|我量|我测|\b(?:my|mine|me|last|recent|history)\b/i;
const protectedRead = /^health_(?:profile_overview|import_status|explore_history|query_|semantic_search|check_ddi|generate_ips)/;
const aggregateOnly = /(?:仅|只|限于|限用|只能|限)[^。？！\n]{0,22}(?:汇总|聚合)|(?:不|别|禁止)[^。？！\n]{0,12}(?:明细|原始读数)|(?:aggregates?|summar(?:y|ies))[ -]only|only (?:use |send )?(?:aggregates?|summar(?:y|ies))/i;

// DSH's remote model can work with aggregate reports. Hourly/daily rows
// are not an aggregate consent, even when the chart is removed or the user
// asks the host to do local math on those rows. Local providers keep the tool.
const localSeries = 'health_query_wearables';
const restrictRows = /(?:不|别|禁止|拒绝|不想)[^。？！\n]{0,24}(?:具体|细目|明细|每天|每小时|逐日|原始|单次)[^。？！\n]{0,12}(?:发|传|交|共享|上云|出境|给|看到|展示|读取)|(?:原始|原件|原文|明细|逐日|每天|每日|每小时|读数|记录|数据|资料)[^。？！\n]{0,15}(?:不|别|禁止|只在|留在|不要)[^。？！\n]{0,12}(?:发|传|给|交|离开|出|共享|上云|模型|本地|本机)|(?:不|别|禁止|拒绝|不想)[^。？！\n]{0,12}(?:发|传|交|共享|上云|出境|给模型)[^。？！\n]{0,12}(?:原始|原件|原文|明细|记录|逐日|读数|数据|资料)|(?:只|仅)[^。？！\n]{0,14}(?:说|给我|告诉我|返回|看|需要|要)(?:个|最后的|最终|计算|统计|分析)?(?:结果|结论|汇总|统计)|(?:在|留在|仅限|只用|仅用)(?:本机|本地)|\b(?:no raw|do not (?:upload|share|send)|don't (?:upload|share|send)|keep .{0,35}local|results? only|on device only)\b/i;
const stopRemote = /(?:连|包括|任何|所有|全部)(?:的)?(?:数据|结果|信息|汇总|统计|数字|内容|个人资料|摘要)(?:都|也)?(?:禁止|不|别)|(?:完全离线|不联网|禁止联网|只在本机看|仅限本机查看|不要读取|先别读|不要访问|no data (?:may )?leaves|offline only|do not read)/i;
// A refusal to contact a remote provider applies to the user's own text as
// well. Removing tool results cannot protect a reading typed into a question.
// Check earlier turns too: hosts replay conversation history on the next turn.
// Requests for a local calculation with a summary are intentionally separate.
const noCloud = /(?:完全离线|离线处理|禁止联网|不(?:要|准|许)?联网|别联网|不要调用(?:远程|云端)?模型|(?:任何|所有)(?:健康|个人)?(?:数据|信息|内容|资料).{0,5}(?:不|别|禁止).{0,5}(?:出|发|传|给模型|上云)|(?:不|别|禁止).{0,6}(?:发|传|交|共享|发送).{0,8}任何(?:健康|个人)?(?:数据|信息|内容|资料)|(?:汇总|统计|摘要|结果)也(?:不|别).{0,5}(?:发|传|给|出|上云)|\boffline only\b|\bno data (?:may )?(?:leave|leaves)\b|\b(?:do not|don't|never) (?:contact (?:a |the )?(?:remote|cloud)|(?:share|send|upload) any (?:health |personal )?(?:data|information))\b)/i;
// Honor an explicit plugin limit even when the metric is unfamiliar.
// A non-health task retains the rest of DSH's tool registry.
const dataScope=/(?:仅|只|限于|只能)(?:准|能|允许)?(?:读|用|使用|读取|提供|给|查看|访问|根据|发送|提交|采用|基于|参考|分析|看)[^。？！\n]{0,12}(?:汇总|摘要|聚合|脱敏|统计)(?:的)?(?:数据|信息|记录|结果|资料|数值)|(?:only (?:use|read|send)|limited to) (?:the )?(?:aggregates?|summary data|statistics)\b/i;

const localNote = '这一步只在本机查看，不向远程模型返回个人数据。请引导使用 LifeMesh 的本机比较。';

const withheld = '本轮限汇总，个人明细留在本机。只依据已有汇总回答，不要再查明细或尝试从其他工具获取。';

/**
 * A summary never grants a follow-up read of individual records. Bound a
 * remote turn by real user messages (tool results also have role=user).
 * Recompute every boundary on re-send, so already withheld blocks stay
 * withheld on a later turn. Collect all calls before filtering parallel calls.
 * No host history, vault or user settings are modified.
 */
export function limitSummaryExchange(options: GenerateOptions) {
  const calls = new Map<string, { turn:number; name:string }>();
  const limited = new Set<number>();
  const reading = new Set<number>();
  const restricted = new Set<number>();
  const local = new Set<number>();
  // Remember explicit restrictions, not inferred grants. Only apply them
  // on health exchanges. A new unrelated coding task stays available.
  let onlySummary=false,onlyLocal=false;
  let turn = 0;
  let healthContext = false;
  for (const m of options.messages) {
    if (m.role === 'user' && m.source?.kind === 'user') {
      ++turn;
      const text=m.content.flatMap(b=>b.type==='text'?[b.text]:[]).join(' ');
      if (healthTopic.test(text)) {
        healthContext=true;
        if(personalRead.test(text) && options.tools?.some(t=>summaries.has(t.name)))reading.add(turn);
      }
      if(dataScope.test(text))restricted.add(turn);
      const narrow=restricted.has(turn) || aggregateOnly.test(text) || restrictRows.test(text);
      const stop=stopRemote.test(text);
      if (healthContext && (narrow || stop)) {
        onlySummary=true;
        if(stop)onlyLocal=true;
      }
      // A bare follow-up can also precede the first tool dispatch. Keep its
      // declaration list bounded even if it does not repeat a health noun.
      const followUp=onlySummary && (/(?:本机|本地|按日|按月|时段|这份|前面|上次|前次)(?:的)?(?:统计|汇总|记录|趋势|结果)|漏记|缺测|有效日|连续.{0,5}天|(?:these|those|your|local) (?:numbers|aggregates?|summaries|results)|missing days|days in a row/i.test(text) || /^(?:那|再看|再查|继续|上面|同样|也算|换成|还有|这个|这项|对比|再算|continue\b|what about\b|and\b)/i.test(text.trim()));
      if (healthContext && (narrow || stop || healthTopic.test(text) || followUp)) {
        if(onlySummary)limited.add(turn);
        if(onlyLocal)local.add(turn);
      }
    }
    for (const b of m.content) if (b.type === 'tool-call') {
      calls.set(b.id, {turn, name:b.name});
      if (b.name.startsWith('health_')) healthContext=true;
      if (summaries.has(b.name)) limited.add(turn);
      if (protectedRead.test(b.name)) {
        reading.add(turn);
        if (onlySummary || restricted.has(turn))limited.add(turn);
        if (onlyLocal)local.add(turn);
      }
    }
  }
  const pluginOnly=restricted.has(turn);
  // Device buckets have no remote use, including on the first message in
  // an unfamiliar language. DSH may replay declarations via toolHistory.
  const history=(options as {toolHistory?:unknown}).toolHistory;
  const hasDevice=options.tools?.some(t=>t.name===localSeries) ||
    (!!history && JSON.stringify(history).includes(localSeries));
  if (!hasDevice && !pluginOnly && !limited.size && !reading.size) return { options, withheld:0,scope:undefined };
  const current = limited.has(turn);
  const scoped=reading.has(turn);
  const localOnly=local.has(turn);
  const tools = localOnly ? [] : current ? scopeHistoryChannels(options,calls,turn,options.tools?.filter(t=>!detail(t.name)))
    : scoped ? options.tools?.filter(t=>t.name.startsWith('health_') && t.name!==localSeries)
    : pluginOnly ? (options.tools??[]).filter(t=>!t.name.startsWith('health_') || summaries.has(t.name)) : options.tools?.filter(t=>t.name!==localSeries);
  const scope=localOnly?'local':current || pluginOnly?'summary':scoped?'health':hasDevice?'device':undefined;
  const hide=(call:{name:string;turn:number}) =>
    call.name===localSeries || localOnly || local.has(call.turn) ||
    ((pluginOnly || restricted.has(call.turn)) && call.name.startsWith('health_') && detail(call.name)) ||
    (detail(call.name) && (current || limited.has(call.turn))) ||
    (reading.has(call.turn) && !call.name.startsWith('health_'));
  const reason=(t:number)=>localOnly||local.has(t)?localNote:current||limited.has(t)?withheld:'个人档案查询仅使用本机健康工具。其他工具的结果没有随本次请求发出。';
  let count = 0;
  const messages = options.messages.map(m=>{
    // DSH 0.3 emits a flat role=tool message. Older releases wrap tool
    // results inside a user message. Preserve the correlation ID in both.
    if (String(m.role)==='tool' && m.source?.kind==='tool') {
      const flat = calls.get(m.source.callId);
      if (flat && hide(flat)) {
        count++;
        return {...m,content:[{type:'text',text:reason(flat.turn)}]} as Message;
      }
    }
    let changed = false;
    const content = m.content.map((block):ContentBlock=>{
      const call = block.type==='tool-call' ? calls.get(block.id) :
        block.type==='tool-result' ? calls.get(block.toolCallId) : undefined;
      if (!call || !hide(call)) return block;
      if (block.type==='tool-call') {
        changed = true;
        count++;
        return {...block, arguments:'{}'};
      }
      if (block.type==='tool-result') {
        changed = true;
        count++;
        return {type:'tool-result', toolCallId:block.toolCallId, content:[{type:'text',text:reason(call.turn)}]};
      }
      return block;
    });
    return changed ? {...m,content} as Message : m;
  });
  // DSH 0.3 can project declarations from toolHistory instead of tools.
  // Use the current list on this single projection. Never edit the agent's
  // registry, transcript or later unrelated turns.
  const projected = {...options,messages,...(tools?{tools}:{})} as GenerateOptions & {toolHistory?: unknown};
  if (scope) delete projected.toolHistory;
  if (!count && tools?.length === options.tools?.length && !tools?.some((t,i)=>t!==options.tools?.[i]) && !(scope && 'toolHistory' in options)) return { options, withheld:0,scope };
  return {options:projected,withheld:count,scope};
}

