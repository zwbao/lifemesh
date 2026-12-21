/**
 * The two halves of the `llm/stream` waterfall (docs/02 §1.2):
 *
 *  - outbound: a sanitised copy of the request — every text-bearing block is
 *    pseudonymised, images and files that cannot be redacted are withheld;
 *  - inbound: streamed placeholders are restored before the agent assembles
 *    them, with a sliding window so a token split across chunk boundaries
 *    (`[PATIENT_` + `01]`) still comes back whole.
 */
import type { ContentBlock, GenerateOptions, Message, StreamChunk, ToolCallId } from '@deepseek-ai/dsh-llm';
import { PUBLIC_CONTEXT } from '../public-context.ts';
import {publicAction} from '../tools/study.ts';
import { PseudonymBook, PLACEHOLDER_RE } from './book.ts';
import type { RedactionResult } from './redactor.ts';

export type BatchRedactor = (texts: string[], lang: 'zh' | 'en' | 'auto') => Promise<RedactionResult[]>;

const healthTopic = /lifemesh|体检|健康|穿戴|心率|心跳|血压|血糖|睡|补觉|入眠|熬夜|失眠|轮班|步数|体重|体脂|总胆固醇|静息|复诊|化验|甲基化|菌群|病历|病史|检验|运动量|计步|腕表|手表|化验单|血脂|基因检测|健康档案|\b(?:HRV|SDNN|RMSSD|health|heartrate|heart rate|sleep|asleep|slept|nap|wearable|BP|systolic|diastolic|blood pressure|blood test|medical record|biomarker)s?\b/i;
const personalRead = /我的|我有|我这|我那|我在|帮我|自己的|个人|最近|近\d+天|今年|去年|历年|每次|之前|金库|档案|三次|明天|复诊|检查结果|我积累|我想知道|我之前|我刚|我量|我测|\b(?:my|mine|me|last|recent|history)\b/i;
const aggregateOnly = /(?:仅|只|限于|限用|只能|限)[^。？！\n]{0,22}(?:汇总|聚合)|(?:不|别|禁止)[^。？！\n]{0,12}(?:明细|原始读数)|(?:aggregates?|summar(?:y|ies))[ -]only|only (?:use |send )?(?:aggregates?|summar(?:y|ies))/i;
const restrictRows = /(?:不|别|禁止|拒绝|不想)[^。？！\n]{0,24}(?:具体|细目|明细|每天|每小时|逐日|原始|单次)[^。？！\n]{0,12}(?:发|传|交|共享|上云|出境|给|看到|展示|读取)|(?:原始|原件|原文|明细|逐日|每天|每日|每小时|读数|记录|数据|资料)[^。？！\n]{0,15}(?:不|别|禁止|只在|留在|不要)[^。？！\n]{0,12}(?:发|传|给|交|离开|出|共享|上云|模型|本地|本机)|(?:不|别|禁止|拒绝|不想)[^。？！\n]{0,12}(?:发|传|交|共享|上云|出境|给模型)[^。？！\n]{0,12}(?:原始|原件|原文|明细|记录|逐日|读数|数据|资料)|(?:只|仅)[^。？！\n]{0,14}(?:说|给我|告诉我|返回|看|需要|要)(?:个|最后的|最终|计算|统计|分析)?(?:结果|结论|汇总|统计)|(?:在|留在|仅限|只用|仅用)(?:本机|本地)|\b(?:no raw|do not (?:upload|share|send)|don't (?:upload|share|send)|keep .{0,35}local|results? only|on device only)\b/i;
const noCloud = /(?:完全离线|离线处理|禁止联网|不(?:要|准|许)?联网|别联网|不要调用(?:远程|云端)?模型|(?:任何|所有)(?:健康|个人)?(?:数据|信息|内容|资料).{0,5}(?:不|别|禁止).{0,5}(?:出|发|传|给模型|上云)|(?:不|别|禁止).{0,6}(?:发|传|交|共享|发送).{0,8}任何(?:健康|个人)?(?:数据|信息|内容|资料)|(?:汇总|统计|摘要|结果)也(?:不|别).{0,5}(?:发|传|给|出|上云)|\boffline only\b|\bno data (?:may )?(?:leave|leaves)\b|\b(?:do not|don't|never) (?:contact (?:a |the )?(?:remote|cloud)|(?:share|send|upload) any (?:health |personal )?(?:data|information))\b)/i;
const dataScope=/(?:仅|只|限于|只能)(?:准|能|允许)?(?:读|用|使用|读取|提供|给|查看|访问|根据|发送|提交|采用|基于|参考|分析|看)[^。？！\n]{0,12}(?:汇总|摘要|聚合|脱敏|统计)(?:的)?(?:数据|信息|记录|结果|资料|数值)|(?:only (?:use|read|send)|limited to) (?:the )?(?:aggregates?|summary data|statistics)\b/i;

// Desktop starts an independent, pluggable request to generate a title.
// Let DSH use its local fallback. Never echo the health prompt for naming.
export function healthTitle(messages:GenerateOptions['messages']) {
  return messages.some(m=>{
    if(!/^(?:dsh-)?session-title-llm$/.test(String(m.source?.kind)))return false;
    const text=m.content.flatMap(b=>b.type==='text'?[b.text]:[]).join(' ');
    return healthTopic.test(text) || noCloud.test(text) || dataScope.test(text) || onlyDescription.test(text);
  });
}

export function requiresOffline(messages:GenerateOptions['messages']) {
  let health=false;
  for (const m of messages) {
    if (m.content.some(b=>b.type==='tool-call' && b.name.startsWith('health_'))) health=true;
    if (m.role!=='user' || m.source?.kind!=='user')continue;
    const text=m.content.flatMap(b=>b.type==='text'?[b.text]:[]).join(' ');
    health ||= healthTopic.test(text);
    if (health && noCloud.test(text))return true;
  }
  return false;
}

// "Use only what I tell you" is a restriction on *reading*, even for an
// on-device provider. Scope the actual call, not just the suggested prompt.
// Keep the original session intact. Do not send prior results, attachments or
// model text, including compressed tool summaries, with this question.
const onlyDescription = /(?:只|仅|单|唯)(?:能|可|需要|限)?(?:依|参考|基于|凭|按|据|用|看|根据|依据|从|靠|听).{0,8}(?:我(?:刚才|刚|自己|这里|上面|所|的|已经){0,3}(?:说|写|讲|描述|自述|告诉|输入|贴|提到|这段话)|(?:上面|这段|这些|当前)(?:的)?(?:描述|情况|文字|信息|话|自述|问题))|(?:不准|不要|不用|不许|禁止|别|无需|先不).{0,6}(?:调取|读取|访问|查询|调阅|查阅|翻看|翻|查看|打开|搜|查我|查档|读我|动我).{0,10}(?:档案|文件|病历|资料|备注|工具|金库|健康数据|数据库|我的记录)|(?:不调用|不要用|别用|禁用)(?:任何)?工具|\b(?:(?:only|solely) (?:use |from |on |based on )?(?:what I|my (?:description|message|words|text)|this (?:message|description|text))|(?:no|without) (?:tools?|lookups?)\b|(?:don't|do not|never) (?:access|read|open|query|look up|check|search) (?:my |the |any )?(?:records?|files?|profile|vault|notes?|data|chart))\b/i;
const followDescription=/^(?:那|还|继续|换个|同样|所以|再解释|为什么|what about\b|why\b|continue\b|and\b)/i;
export function selfReportOnly(options: GenerateOptions) {
  let health=false;
  let selected:Message|undefined;
  for(const m of options.messages) {
    if (m.content.some(b=>b.type==='tool-call' && b.name.startsWith('health_')))health=true;
    if(m.role!=='user'||m.source?.kind!=='user')continue;
    const text=m.content.flatMap(b=>b.type==='text'?[b.text]:[]).join(' ').trim();
    health ||= healthTopic.test(text);
    if(health && (onlyDescription.test(text) || (!!selected && followDescription.test(text))))
      selected={...m,content:m.content.filter(b=>b.type==='text')} as Message;
    else selected=undefined;
  }
  if(!selected)return undefined;
  const system=[options.system,options.system?.includes(PUBLIC_CONTEXT)?'':PUBLIC_CONTEXT,'LifeMesh 当前轮没有查档授权。只使用本条用户自述和公开产品规则。不能调用工具，不索取原件，不声称已查档。不展开无关能力。'].filter(Boolean).join('\n');
  const projected={...options,system,messages:[selected],tools:[]} as GenerateOptions & {toolHistory?:unknown};
  delete projected.toolHistory;
  return {options:projected,withheld:options.messages.length-1,scope:'description' as const};
}

// Language hints only WITHHOLD extra capabilities. They never release data.
// Retired records in a replay cannot be made safe by sanitising fields after the fact.
export function containsRetiredAction(messages:GenerateOptions['messages']) {
  return messages.some(m=>m.content.some(b=>b.type==='tool-call'&&b.name.startsWith('health_')&&!publicAction(b.name)));
}

export function projectStudy(options:GenerateOptions){
  let personal=false,accepted=false,active=false;
  const proposals=new Set<string>();
  // Only withhold further actions on a receipt from this user turn.
  // This never grants access. A rejected follow-up remains repairable.
  const receipt=(id:unknown,text:string)=>typeof id==='string'&&proposals.has(id)&&
    /^Proposal [0-9A-F]{8} pending local review in LifeMesh /.test(text);
  for(const m of options.messages){
    if(m.role==='user'&&m.source?.kind==='user'){
      const text=m.content.flatMap(b=>b.type==='text'?[b.text]:[]).join(' ');
      personal=dataScope.test(text)||aggregateOnly.test(text)||healthTopic.test(text)&&(personalRead.test(text)||restrictRows.test(text));
      proposals.clear();accepted=false;
    }
    for(const b of m.content){
      if(b.type==='tool-call'&&publicAction(b.name)){
        active=true;
        if(b.name==='health_compute'&&b.id)proposals.add(String(b.id));
      }else if(b.type==='tool-result'&&b.content.some(r=>r.type==='text'&&receipt(b.toolCallId,r.text))){
        accepted=true;
      }else if(b.type==='text'&&m.source?.kind==='tool'&&receipt(m.source.callId,b.text)){
        accepted=true;
      }
    }
  }
  // Native capabilities outside a personal exchange remain the host's to manage.
  // A new request cannot carry prior personal tool results to a native action.
  const confined=personal||active;
  const tools=options.tools?.filter(t=>publicAction(t.name)||!confined&&!t.name.startsWith('health_'));
  const stale=options.tools?.some(t=>t.name.startsWith('health_')&&!publicAction(t.name));
  if((!confined&&!stale)||(!options.tools&&!("toolHistory"in options)))return {options,scope:undefined,withheld:0};
  const projected={...options,...(tools?{tools}:{})} as GenerateOptions&{toolHistory?:unknown};
  delete projected.toolHistory;
  if(accepted)projected.tools=[];
  return {options:projected,scope:confined?'proposal' as const:'retired' as const,withheld:0};
}

export interface SanitisePolicy {
  /** Withhold image / file blocks on remote requests (they cannot be redacted). */
  remoteAttachments: 'block' | 'allow';
}

export interface SanitiseOutcome {
  options: GenerateOptions;
  redactedEntities: number;
  withheldBlocks: number;
  degraded: boolean;
  changed: boolean;
  /** Every detector label that fired, e.g. `KNOWN_PERSON`, `CN_ID`. */
  entityTypes: string[];
}

export const ATTACHMENT_NOTE = '[ATTACHMENT_WITHHELD: images and files are not sent to remote models — redaction cannot see inside them. Use a local model to analyse attachments.]';

/** A copy of `options` with pseudonymised text. The original (deep-frozen) request is never touched. */
export async function sanitiseRequest(options: GenerateOptions, redactTexts: BatchRedactor, policy: SanitisePolicy): Promise<SanitiseOutcome> {
  const texts: string[] = [];
  const apply: Array<(redacted: string) => void> = [];
  let withheldBlocks = 0;

  const messages = [...options.messages];
  const touchedMessages = new Set<number>();
  const message = (i: number): Message => {
    if (!touchedMessages.has(i)) {
      messages[i] = { ...messages[i]!, content: [...messages[i]!.content] } as Message;
      touchedMessages.add(i);
    }
    return messages[i]!;
  };
  const setBlock = (i: number, j: number, block: ContentBlock) => {
    message(i).content[j] = block;
  };
  const editText = (i: number, j: number, block: Extract<ContentBlock, { type: 'text' }>) => {
    texts.push(block.text);
    apply.push((redacted) => {
      if (redacted !== block.text) setBlock(i, j, { ...block, text: redacted });
    });
  };
  const replaceNested = (i: number, j: number, k: number, block: ContentBlock) => {
    const current = message(i).content[j] as Extract<ContentBlock, { type: 'tool-result' }>;
    const content = [...current.content];
    content[k] = block;
    setBlock(i, j, { ...current, content });
  };
  const withholds = (block: ContentBlock): boolean => policy.remoteAttachments === 'block' && (block.type === 'image' || block.type === 'file');

  messages.forEach((msg, i) => {
    msg.content.forEach((block, j) => {
      if (block.type === 'text') {
        editText(i, j, block);
      } else if (block.type === 'tool-result') {
        block.content.forEach((nested, k) => {
          if (nested.type === 'text') {
            texts.push(nested.text);
            apply.push((redacted) => {
              if (redacted === nested.text) return;
              replaceNested(i, j, k, { ...nested, text: redacted });
            });
          } else if (withholds(nested)) {
            replaceNested(i, j, k, { type: 'text', text: ATTACHMENT_NOTE });
            withheldBlocks += 1;
          }
        });
      } else if (block.type === 'tool-call') {
        texts.push(block.arguments);
        apply.push((redacted) => {
          if (redacted !== block.arguments) setBlock(i, j, { ...block, arguments: redacted });
        });
      } else if (withholds(block)) {
        setBlock(i, j, { type: 'text', text: ATTACHMENT_NOTE });
        withheldBlocks += 1;
      }
    });
  });

  let system = options.system;
  let systemIndex = -1;
  if (system) {
    systemIndex = texts.length;
    texts.push(system);
  }

  const results = texts.length ? await redactTexts(texts, 'auto') : [];
  results.forEach((result, index) => apply[index]?.(result.redactedText));
  if (systemIndex >= 0 && results[systemIndex]!.redactedText !== system) system = results[systemIndex]!.redactedText;

  const changed = texts.some((t, index) => results[index]?.redacted) || withheldBlocks > 0;
  const sanitised: GenerateOptions = changed
    ? { ...options, ...(system !== options.system ? { system } : {}), messages }
    : options;
  return {
    options: sanitised,
    redactedEntities: results.reduce((sum, r) => sum + r.entityCount, 0),
    withheldBlocks,
    degraded: results.some((r) => r.degraded),
    changed,
    entityTypes: [...new Set(results.flatMap((r) => r.entityTypesDetected))].sort(),
  };
}

/** Longest possible placeholder plus slack; anything longer than this cannot still become one. */
const MAX_TOKEN = 32;
const PREFIX_RE = /^\[[A-Z_0-9]{0,24}$/;

/** Split point after which the text might be the start of a placeholder that is still arriving. */
export function safeCut(held: string): number {
  const bracket = held.lastIndexOf('[');
  if (bracket < 0) return held.length;
  const tail = held.slice(bracket);
  if (tail.length > MAX_TOKEN || tail.includes(']')) return held.length;
  return PREFIX_RE.test(tail) ? bracket : held.length;
}

function restoreJson(argumentsText: string, book: PseudonymBook): string {
  if (!argumentsText.includes('[')) return argumentsText;
  return argumentsText.replace(PLACEHOLDER_RE, (token) => {
    const original = book.originalFor(token);
    return original === undefined ? token : JSON.stringify(original).slice(1, -1);
  });
}

/** Restore placeholders in the adapter's chunk stream before the agent loop assembles them. */
export async function* restoreChunks(source: AsyncIterable<StreamChunk>, book: PseudonymBook): AsyncIterable<StreamChunk> {
  const heldText = new Map<number, string>();
  const heldReasoning = new Map<number, string>();
  const heldArgs = new Map<ToolCallId, string>();

  const take = <K>(held: Map<K, string>, key: K, delta: string, restore: (text: string) => string): string => {
    const combined = `${held.get(key) ?? ''}${delta}`;
    const cut = safeCut(combined);
    held.set(key, combined.slice(cut));
    return restore(combined.slice(0, cut));
  };
  const drain = <K>(held: Map<K, string>, key: K, restore: (text: string) => string): string => {
    const tail = held.get(key) ?? '';
    held.delete(key);
    return restore(tail);
  };

  for await (const chunk of source) {
    if (chunk.type === 'text-delta') {
      const text = take(heldText, chunk.index, chunk.text, (t) => book.restore(t));
      if (text) yield { ...chunk, text };
    } else if (chunk.type === 'reasoning-delta') {
      const text = take(heldReasoning, chunk.index, chunk.text, (t) => book.restore(t));
      if (text) yield { ...chunk, text };
    } else if (chunk.type === 'tool-call-delta') {
      const argumentsDelta = take(heldArgs, chunk.id, chunk.argumentsDelta, (t) => restoreJson(t, book));
      yield argumentsDelta === chunk.argumentsDelta ? chunk : { ...chunk, argumentsDelta };
    } else if (chunk.type === 'block-end') {
      const block = chunk.block;
      if (block.type === 'text') {
        const tail = drain(heldText, chunk.index, (t) => book.restore(t));
        if (tail) yield { type: 'text-delta', index: chunk.index, text: tail };
        yield { ...chunk, block: { ...block, text: book.restore(block.text) } };
      } else if (block.type === 'tool-call') {
        const tail = drain(heldArgs, block.id, (t) => restoreJson(t, book));
        if (tail) yield { type: 'tool-call-delta', index: chunk.index, id: block.id, argumentsDelta: tail };
        yield { ...chunk, block: { ...block, arguments: restoreJson(block.arguments, book) } };
      } else {
        yield chunk;
      }
    } else {
      yield chunk;
    }
  }
  // A truncated answer can stop in the middle of a token; release whatever is held.
  for (const [index, tail] of heldText) if (tail) yield { type: 'text-delta', index, text: tail };
  for (const [index, tail] of heldReasoning) if (tail) yield { type: 'reasoning-delta', index, text: tail };
  for (const [id, tail] of heldArgs) if (tail) yield { type: 'tool-call-delta', index: 0, id, argumentsDelta: tail };
}

/** The pseudonym map never leaves the process: a one-shot text restore for plugin-side rendering. */
export function restoreText(text: string, book: PseudonymBook): string {
  return book.restore(text);
}
