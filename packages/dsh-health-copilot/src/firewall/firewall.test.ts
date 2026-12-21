/**
 * The firewall against the real host services: a cordis `Context` with the
 * real `LlmRuntime` and a scripted adapter standing in for a cloud provider.
 * This is where the `llm/stream` waterfall semantics are proven — nested
 * re-entry, deep-frozen loop requests, chunk-boundary restoration.
 */
import { Context } from '@deepseek-ai/cordis';
import { BlockAssembler, createUserMessage, LlmAdapter, LlmRuntime, type GenerateOptions, type Message, type StreamChunk } from '@deepseek-ai/dsh-llm';
import { afterEach, describe, expect, it } from 'vitest';
import { PseudonymLibrary } from './book.ts';
import { installFirewallHook } from './hook.ts';
import { birthDateEntities, genomicEntities, knownEntities, regexEntities } from './patterns.ts';
import { selectEntities } from './redactor.ts';
import { PrivacyFirewall, type FirewallEvent } from './service.ts';
import { limitSummaryExchange } from './legacy-projection.ts';
import { projectStudy, restoreChunks, safeCut, sanitiseRequest } from './stream.ts';

/**
 * A provider standing in for a cloud endpoint. Its script is the answer text,
 * or `tool:<json>` to stream a tool call whose arguments are `<json>`.
 * Everything is emitted in two-character pieces so placeholders are split.
 */
class ScriptedAdapter extends LlmAdapter {
  readonly seen: GenerateOptions[] = [];
  private readonly script: (options: GenerateOptions) => string;

  constructor(script: (options: GenerateOptions) => string) {
    super();
    this.script = script;
  }
  override async *stream(options: GenerateOptions): AsyncIterable<StreamChunk> {
    this.seen.push(options);
    const text = this.script(options);
    if (text.startsWith('tool:')) {
      const args = text.slice('tool:'.length);
      const name=args==='study'?'health_compute':'health_record_quick_entry';
      yield { type: 'block-start', index: 0, blockType: 'tool-call' };
      yield { type: 'tool-call-delta', index: 0, id: 'call-1' as never, name, argumentsDelta: '' };
      for (let i = 0; i < args.length; i += 3) yield { type: 'tool-call-delta', index: 0, id: 'call-1' as never, argumentsDelta: args.slice(i, i + 3) };
      yield { type: 'block-end', index: 0, block: { type: 'tool-call', id: 'call-1' as never, name, arguments: args } };
      yield { type: 'usage', usage: { inputTokens: 1, outputTokens: 1 } };
      yield { type: 'finish', reason: { kind: 'tool-calls' } };
      return;
    }
    yield { type: 'block-start', index: 0, blockType: 'text' };
    for (let i = 0; i < text.length; i += 2) {
      const piece = text.slice(i, i + 2);
      if (piece) yield { type: 'text-delta', index: 0, text: piece };
    }
    yield { type: 'block-end', index: 0, block: { type: 'text', text } };
    yield { type: 'usage', usage: { inputTokens: 1, outputTokens: 1 } };
    yield { type: 'finish', reason: { kind: 'stop' } };
  }
}

describe('privacy firewall detectors', () => {
  it('finds the identifiers hospitals print, in Chinese and English', () => {
    const zh = '患者张三，身份证 110101198005121234，电话 13812345678，邮箱 zhangsan@example.com，住北京市朝阳区建国门外大街1号。就诊于北京协和医院，王大夫开药，病历号：Z2026001234，由李四医生复诊';
    const types = selectEntities([...knownEntities(zh, { PERSON: ['张三'] }), ...regexEntities(zh)]).map((e) => `${e.type}:${e.text}`);
    expect(types).toEqual(expect.arrayContaining(['KNOWN_PERSON:张三', 'CN_ID:110101198005121234', 'PHONE_NUMBER:13812345678', 'EMAIL_ADDRESS:zhangsan@example.com', 'ADDRESS:北京市朝阳区建国门外大街1号', 'HOSPITAL:北京协和医院', 'DOCTOR:王', 'MEDICAL_RECORD_NUMBER:Z2026001234', 'DOCTOR:李四']));
    const en = 'Patient Jane Doe, seen at Massachusetts General Hospital by Dr. John Smith; MRN: A12345678; 12 Elm Street, Boston.';
    const titleFirst = selectEntities(regexEntities('确诊于市第一医院呼吸科，主管医生王主任建议复查，主治医师李明。医生开的华法林；电话 13800138000。')).map((e) => `${e.type}:${e.text}`);
    expect(titleFirst).toEqual(expect.arrayContaining(['DOCTOR:王主任', 'DOCTOR:李明', 'PHONE_NUMBER:13800138000']));
    expect(titleFirst.some((entry) => entry.endsWith('市第一医院'))).toBe(true);
    expect(titleFirst).not.toEqual(expect.arrayContaining(['DOCTOR:主管', 'DOCTOR:开的', 'DOCTOR:医生']));
    expect(titleFirst.filter((entry) => entry.startsWith('DOCTOR:'))).toHaveLength(2);
    const enTypes = selectEntities([...knownEntities(en, {}), ...regexEntities(en)]).map((e) => `${e.type}:${e.text}`);
    expect(enTypes).toEqual(expect.arrayContaining(['PATIENT_NAME:Jane Doe', 'HOSPITAL:Massachusetts General Hospital', 'DOCTOR:John Smith', 'MEDICAL_RECORD_NUMBER:A12345678', 'ADDRESS:12 Elm Street']));
    // Clinical content is left alone.
    const labs = '葡萄糖 6.4 mmol/L，糖化血红蛋白 7.0%，2026-01-18 复查，建议内分泌科随访。无发热，无胸痛。';
    expect(selectEntities([...regexEntities(labs), ...knownEntities(labs, { PERSON: ['Ann'] })])).toEqual([]);
    const annual = 'Ann went to the annual checkup with Anna-Lise.';
    expect(selectEntities(knownEntities(annual, { PERSON: ['Ann', 'Anna-Lise'] })).map((e) => e.text).sort()).toEqual(['Ann', 'Anna-Lise']);
  });

  it('generalises exact birth dates into an age bracket', () => {
    const now = new Date('2026-12-20T00:00:00Z');
    const found = birthDateEntities('出生日期：1980-05-12，电话 13812345678', now);
    expect(found.map((e) => [e.text, e.placeholder])).toEqual([['1980-05-12', '[AGE_46_YRS]']]);
    expect(birthDateEntities('采样时间 2026-01-18', now)).toEqual([]);
    expect(birthDateEntities('DOB 1990/3/4', now)[0]!.placeholder).toBe('[AGE_36_YRS]');
  });

  it('withholds raw sequence, VCF rows and bulk genotype tables', () => {
    const sequence = `primer ACGTACGTACGTACGTACGTACGTACGTACGTACGTACGTACGTACGTACGTACGTACGTACGTACGTACGTACGT done`;
    expect(genomicEntities(sequence).map((e) => e.type)).toEqual(['GENOMIC_SEQUENCE']);
    const vcf = ['#CHROM\tPOS\tID\tREF\tALT', 'chr1\t10108\t.\tC\tT\t60.1\tPASS\t.\tGT:DP\t0/1:29', 'chr1\t10177\t.\tA\tG\t55.2\tPASS\t.\tGT:DP\t0/1:27', 'chr2\t10015\t.\tA\tT\t59.0\tPASS\t.\tGT:DP\t1/1:25'].join('\n');
    expect(genomicEntities(vcf).map((e) => e.type)).toEqual(['GENOMIC_VARIANT_TABLE']);
    const table = 'rs4244285=0/1\nrs4988235=1/1\nrs776746=0/1';
    expect(genomicEntities(table).map((e) => e.type)).toEqual(['GENOMIC_VARIANT_TABLE']);
    // A single annotated gene call is exactly what may go out.
    expect(genomicEntities('CYP2C19 *2/*2 (rs4244285), Decreased Function')).toEqual([]);
    expect(genomicEntities('ACGT ACGT')).toEqual([]);
  });

  it('holds back only text that could still become a placeholder', () => {
    expect(safeCut('hello [PATIENT_01] world')).toBe('hello [PATIENT_01] world'.length);
    expect(safeCut('hello [PATIENT_')).toBe('hello '.length);
    expect(safeCut('hello [')).toBe('hello '.length);
    expect(safeCut('see [1] reference')).toBe('see [1] reference'.length);
    expect(safeCut('[' + 'A'.repeat(40))).toBe(41);
    expect(safeCut('no brackets')).toBe('no brackets'.length);
  });
});

describe('privacy firewall on the real LlmRuntime waterfall', () => {
  let ctx: Context;
  let adapter: ScriptedAdapter;
  let firewall: PrivacyFirewall;
  let uninstall: () => void;
  const events: FirewallEvent[] = [];

  async function boot(script: (options: GenerateOptions) => string, paused = false): Promise<void> {
    ctx = new Context();
    await ctx.plugin(LlmRuntime);
    adapter = new ScriptedAdapter(script);
    ctx.llm.registerAdapter(['cloud', 'ollama'], adapter);
    firewall = new PrivacyFirewall(
      {
        logger: console,
        outboundPaused: () => paused,
        classify: (selection) => ({ ...selection, local: selection.provider === 'ollama', endpoint: selection.provider === 'ollama' ? 'http://127.0.0.1:11434' : 'https://api.example.com', reason: 'test' }),
        knownTerms: async () => ({ PERSON: ['张三', '张小雅'] }),
        now: () => new Date('2026-12-20T00:00:00Z'),
      },
      { audit: false },
    );
    firewall.onEvent((event) => events.push(event));
    uninstall = installFirewallHook(ctx, firewall);
  }

  afterEach(() => {
    uninstall?.();
    events.length = 0;
    firewall?.library.zeroizeAll();
  });

  function user(text: string): Message {
    return createUserMessage({ content: [{ type: 'text', text }], source: { kind: 'user' } }) as Message;
  }

  /** Streams through the runtime and returns the assembled blocks (what the agent loop would receive). */
  async function run(options: GenerateOptions): Promise<ReturnType<BlockAssembler['blocks']>> {
    const assembler = new BlockAssembler();
    for await (const chunk of ctx.llm.stream(options)) assembler.push(chunk);
    return assembler.blocks();
  }
  const textOf = (blocks: ReturnType<BlockAssembler['blocks']>): string => blocks.map((b) => (b.type === 'text' ? b.text : '')).join('');

  it('ties public actions to an actual model call, session, name and single direct use',async()=>{
    await boot(()=>'tool:study');
    const tools=['read','health_compute','health_discover','health_record_quick_entry'].map(name=>({name,parameters:{},description:''}));
    const opts={sessionId:'one' as never,provider:'cloud',model:'m',messages:[user('我的心率最近有哪些变化？')],tools};
    await run(opts);
    expect(adapter.seen[0]?.tools?.map(t=>t.name)).toEqual(['health_compute','health_discover']);
    expect(firewall.allowsCall('','read',undefined,'one')).toBe(false);
    expect(firewall.allowsCall('other','read','missing-root','one')).toBe(false);
    expect(firewall.allowsCall('other','read','call-1','two')).toBe(false);
    expect(firewall.allowsCall('native','read',undefined,'two')).toBe(true);
    expect(firewall.allowsCall('call-1','health_compute',undefined,'two')).toBe(false);
    expect(firewall.allowsCall('other','health_compute','call-1','one')).toBe(false);
    expect(firewall.allowsCall('call-1','health_discover',undefined,'one')).toBe(false);
    expect(firewall.allowsCall('call-1','health_compute',undefined,'one')).toBe(true);
    expect(firewall.allowsCall('call-1','health_compute',undefined,'one')).toBe(false);
    await run(opts);
    expect(firewall.allowsCall('call-1','health_compute',undefined,'one')).toBe(false);
    firewall.purgeSessionMap('one');
    expect(firewall.allowsCall('call-1','health_compute',undefined,'one')).toBe(false);
  });

  it('stops after the current proposal only and allows repair on the next request',()=>{
    const tools=['health_discover','health_compute','read'].map(name=>({name,parameters:{},description:''}));
    const call=(id:string)=>createUserMessage({source:{kind:'plugin',plugin:'test'},content:[{type:'tool-call',id:id as never,name:'health_compute',arguments:'{}'}]}) as Message;
    const output=(id:string,text:string)=>createUserMessage({source:{kind:'tool',callId:id as never},content:[{type:'tool-result',toolCallId:id as never,content:[{type:'text',text}]}]}) as Message;
    const names=(messages:Message[])=>projectStudy({provider:'cloud',model:'m',messages,tools}).options.tools?.map(t=>t.name);
    const ack='Proposal F0123ABC pending local review in LifeMesh → 本机核对';
    const history=[user('A'),call('a'),output('a',ack)];
    expect(names(history)).toEqual([]);
    const again=[...history,user('B'),call('b')];
    for(const last of [output('b','Plan refused: invalid_range.'),output('a',ack),user(ack)]) {
      expect(names([...again,last])).toEqual(['health_discover','health_compute']);
    }
    expect(names([...again,output('b',ack)])).toEqual([]);
    expect(names([user('编写一份产品公告')])).toContain('read');
  });

  it('pseudonymises the request to a remote endpoint and restores the streamed answer', async () => {
    await boot(() => '你好 [PATIENT_01]，我是 [DOCTOR_01] 医生，[HOSPITAL_01] 的报告已收到。');
    const answer = textOf(await run({ provider: 'cloud', model: 'm', messages: [user('我叫张三，电话 13812345678，去北京协和医院看的王医生，出生日期 1980-05-12')] }));
    // The provider saw placeholders only.
    const sent = adapter.seen[0]!.messages[0]!.content[0] as { type: 'text'; text: string };
    expect(sent.text).toBe('我叫[PATIENT_01]，电话 [CONTACT_01]，去[HOSPITAL_01]看的[DOCTOR_01]医生，出生日期 [AGE_46_YRS]');
    expect(JSON.stringify(adapter.seen[0])).not.toMatch(/张三|13812345678|协和|1980-05-12/);
    // The user sees the real names, although every placeholder was split across chunk boundaries.
    expect(answer).toBe('你好 张三，我是 王 医生，北京协和医院 的报告已收到。');
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({ mode: 'redact', entityCount: 5, provider: 'cloud' });
    expect(events[0]!.entityTypes).toEqual(expect.arrayContaining(['KNOWN_PERSON', 'PHONE_NUMBER', 'HOSPITAL', 'DOCTOR', 'BIRTH_DATE']));
    expect(firewall.stats()).toMatchObject({ requestsSeen: 1, requestsRedacted: 1, entitiesRedacted: 5, mode: 'redact' });
  });

  it('bypasses a local endpoint untouched', async () => {
    await boot(() => 'ok');
    const answer = textOf(await run({ provider: 'ollama', model: 'qwen', messages: [user('我叫张三，电话 13812345678')] }));
    expect(answer).toBe('ok');
    expect((adapter.seen[0]!.messages[0]!.content[0] as { text: string }).text).toBe('我叫张三，电话 13812345678');
    expect(events).toEqual([]);
    expect(firewall.stats()).toMatchObject({ mode: 'bypass', requestsRedacted: 0 });
  });

  it('keeps one consistent mapping across turns and never leaks the book to the provider', async () => {
    await boot(() => '已记录 [PATIENT_01] 与 [PATIENT_02]。');
    const session = 'sess-1' as GenerateOptions['sessionId'];
    await run({ provider: 'cloud', model: 'm', sessionId: session, messages: [user('张三')] });
    await run({ provider: 'cloud', model: 'm', sessionId: session, messages: [user('张小雅')] });
    const second = (adapter.seen[1]!.messages[0]!.content[0] as { text: string }).text;
    expect(second).toBe('[PATIENT_02]'); // same session book: 张小雅 keeps her own token
    expect((adapter.seen[0]!.messages[0]!.content[0] as { text: string }).text).toBe('[PATIENT_01]');
    expect(firewall.restoreForSession('sess-1', '[PATIENT_02]')).toBe('张小雅');
    expect(firewall.restoreForSession('sess-1', '[PATIENT_01]')).toBe('张三');
    firewall.purgeSessionMap('sess-1');
    expect(firewall.stats().activeSessionMaps).toBe(0);
  });

  it('removes parallel detail results on summary turns even with optional PII detection disabled', async () => {
    await boot(()=>'ok');
    firewall.setEnabled(false);
    const call = (id: string, name:string) => createUserMessage({source:{kind:'plugin',plugin:'test'},
      content:[{type:'tool-call',id:id as never,name,arguments:'{}'}]}) as Message;
    const result = (id:string, text:string) => createUserMessage({source:{kind:'tool',callId:id as never},
      content:[{type:'tool-result',toolCallId:id as never,content:[{type:'text',text}]}]}) as Message;
    const messages = [user('有哪些变化'), call('d','health_profile_overview'),call('s','health_explore_history'),
      result('d','PRIVATE_MARKER'),result('s','SAFE_SUMMARY')];
    const tools = ['health_profile_overview','health_explore_history','other'].map(name=>({name,description:'',parameters:{type:'object'}}));
    await run({provider:'cloud',model:'m',messages,tools});
    expect(adapter.seen).toHaveLength(0);
    expect(JSON.stringify(messages)).toContain('PRIVATE_MARKER');
    await run({provider:'cloud',model:'m',messages:[...messages,user('查看明细'),call('d2','health_profile_overview'),result('d2','EXPLICIT')],tools});
    expect(adapter.seen).toHaveLength(0);
    await run({provider:'ollama',model:'m',messages,tools});
    expect(JSON.stringify(adapter.seen[0])).toContain('PRIVATE_MARKER');
  });

  it('narrows an explicit health summary request before the first tool choice without disabling normal coding',()=>{
    const tools=['health_explore_history','health_import_status','read','bash','glob','other'].map(name=>({name,description:'',parameters:{}}));
    const project=(s:string)=>limitSummaryExchange({provider:'x',model:'test',messages:[user(s)],tools} as unknown as GenerateOptions).options;
    expect(project('只使用本机算出的汇总，不要读逐日明细。我的心率与 SDNN 有关系吗？').tools?.map(t=>t.name)).toEqual(['health_explore_history','health_import_status']);
    expect(project('只汇总这个项目的代码变更').tools).toHaveLength(6);
    expect(regexEntities('去年换过体检中心，今年换了医院')).toEqual([]);
    expect(regexEntities('血压偏高要不要去医院，还是明天去？').some(t=>t.text==='要不要去医院')).toBe(false);
    expect(regexEntities('要不要赶紧去医院，还是过几天再查')).toEqual([]);
    expect(regexEntities('需要去北京协和医院吗').some(t=>t.family==='HOSPITAL')).toBe(true);
    expect(regexEntities('就诊于北京协和医院').some(t=>t.family==='HOSPITAL')).toBe(true);
    expect(regexEntities('{"profileId":"prf_01234_abcdef"}').some(t=>t.family==='ID')).toBe(true);
  });

  it('limits remote personal queries before and during reads, later coding stays available',()=>{
    const tools=['health_explore_history','health_query_wearables','bash','read'].map(name=>({name,parameters:{}}));
    const project=(messages:unknown[])=>limitSummaryExchange({provider:'cloud',model:'test',tools,messages} as unknown as GenerateOptions).options;
    expect(project([user('帮我看看以往体检的结果')]).tools?.map(t=>t.name)).toEqual(['health_explore_history']);
    const messages=[user('给我表格'),{role:'assistant',content:[
      {type:'tool-call',id:'a',name:'health_query_wearables',arguments:'{}'},
      {type:'tool-call',id:'b',name:'bash',arguments:'PRIVATE_ARG'}]},
      {role:'tool',source:{kind:'tool',callId:'b'},content:[{type:'text',text:'PRIVATE_RESULT'}]}];
    expect(project(messages).tools).toHaveLength(1);
    const later=project([...messages,user('用创造模式试试公开合成样例的转换脚本')]);
    expect(later.tools?.map(t=>t.name)).toEqual(['health_explore_history','bash','read']);
    expect(project([user('Please check my recent BP and diastolic readings')]).tools?.map(t=>t.name)).toEqual(['health_explore_history']);
    const unknown=limitSummaryExchange({provider:'cloud',model:'m',tools,toolHistory:{tools,updates:[]},messages:[user('別の質問')]} as unknown as GenerateOptions);
    expect(unknown.scope).toBe('device');
    expect(unknown.options).not.toHaveProperty('toolHistory');
    expect(unknown.options.tools?.map(t=>t.name)).toEqual(['health_explore_history','bash','read']);
    expect(JSON.stringify(later)).not.toContain('PRIVATE');
  });

  it('binds a guessed undeclared tool and its child dispatches to the summary permission before execution',async()=>{
    await boot(()=> 'tool:{}');
    const tools=['health_explore_history','health_query_wearables','health_record_quick_entry','bash'].map(name=>({name,description:'',parameters:{type:'object'}}));
    await run({provider:'cloud',model:'m',sessionId:'subject' as never,tools,messages:[user('我的健康，仅限汇总，不要外发原始记录')]});
    expect(firewall.allowsCall('call-1','health_record_quick_entry')).toBe(false);
    expect(firewall.allowsCall('child','bash','call-1')).toBe(false);
    expect(firewall.allowsCall('call-1','health_explore_history')).toBe(false);
    expect(firewall.allowsCall('other','bash')).toBe(true);
    firewall.purgeSessionMap('subject');
    expect(firewall.allowsCall('call-1','bash')).toBe(true);
  });

  it('keeps device buckets on device, including in multi-turn and flattened replays',()=>{
    const tools=['health_query_wearables','health_query_labs_trend','health_explore_history','health_import_status','bash'].map(name=>({name,parameters:{}}));
    const filter=(messages:unknown[])=>limitSummaryExchange({provider:'cloud',model:'m',messages,tools} as unknown as GenerateOptions).options;
    const raw={role:'assistant',content:[{type:'tool-call',name:'health_query_wearables',id:'w',arguments:'PRIVATE_INPUT'}]};
    const flat={role:'tool',source:{kind:'tool',callId:'w'},content:[{type:'text',text:'PRIVATE_BUCKETS'}]};
    const nested={role:'user',content:[{type:'tool-result',toolCallId:'w',content:flat.content}]};
    const base=[user('最近睡得如何'),{role:'assistant',content:[{type:'tool-call',id:'a',name:'health_explore_history',arguments:'{}'}]}];
    for(const ask of ['那你直接在本机查下逐日睡眠明细。原始记录别发出去，告诉我结果就行。','以前的读数留在本地，给我个结论','Do not upload raw data. Sleep results only.','帮我看步数变化，我不想把每天的细目给模型。','不希望单次血压读数发到云端。']) {
      const turn=[...base,user(ask)];
      expect(filter(turn).tools?.map(t=>t.name)).toEqual(['health_explore_history','health_import_status']);
      for(const result of [flat,nested]){
        const history=[...turn,raw,result];
        expect(JSON.stringify(filter(history))).not.toContain('PRIVATE_');
        expect(JSON.stringify(filter([...history,user('现在写一个公开样例')]))).not.toContain('PRIVATE_');
        expect(filter([...history,user('我的体检也一样')]).tools).toHaveLength(2);
        expect(filter([...history,user('继续算')]).tools).toHaveLength(2);
        for(const ask of ['能从本机汇总里看出重复出现的次数吗？','有连续三天都那么短吗？','How many days in a row?']){
          expect(filter([...history,user(ask)]).tools).toHaveLength(2);
        }
        expect(filter([...history,user('写个独立的游戏')]).tools).toHaveLength(4);
      }
    }
    expect(JSON.stringify(filter([user('帮忙算一下'),raw,flat]))).not.toContain('PRIVATE_');
    expect(filter([user('只在本机看睡眠，任何数据都不准发出')]).tools).toHaveLength(0);
  });

  it('uses a complete active-turn inventory to narrow only existing enum choices, without mutating subsequent conversations',()=>{
    const list=['steps','hrv_sdnn','hrv_rmssd','bp_systolic'];
    const fields={metrics:{items:{type:'string',enum:list}},pair_by:{enum:[...list,'sleep_main_min']},adjust_for:{enum:list},scope:{enum:['labs','all']}};
    const tools=[{name:'health_explore_history',description:'full',parameters:{properties:fields}}];
    const call={role:'assistant',content:[{type:'tool-call',id:'a',name:tools[0]!.name,arguments:'{}'}]};
    const result=[{type:'text',text:'lifemesh.history.v1 · example\n[D] channels=[steps,hrv_sdnn,not_allowed]'}];
    const flat={role:'tool',source:{kind:'tool',callId:'a'},content:result};
    const nested={role:'user',content:[{type:'tool-result',toolCallId:'a',content:result}]};
    const project=(messages:unknown[])=>limitSummaryExchange({provider:'cloud',model:'test',messages,tools} as unknown as GenerateOptions).options;
    for(const row of [flat,nested]){
      const seq=[user('以前的体检'),call,row];
      expect(project(seq).tools?.[0]?.parameters).toMatchObject({properties:{
        metrics:{items:{enum:['steps','hrv_sdnn']}},pair_by:{enum:['steps','hrv_sdnn','sleep_main_min']},adjust_for:{enum:['steps','hrv_sdnn']},scope:fields.scope,
      }});
      expect(project([...seq,user('新的档案')]).tools).toEqual(tools);
    }
    expect(project([user(result[0]!.text),call,{...flat,source:{kind:'tool',callId:'missing'}}]).tools).toEqual(tools);
    expect(list).toHaveLength(4);
  });

  it('handles the flat DSH 0.3 tool role and its independently projected tool history', () => {
    const tools = ['health_explore_history','health_query_omics_features','other'].map(name=>({name,description:'',parameters:{}}));
    const original = {provider:'cloud',model:'test',tools,toolHistory:{tools,updates:[]},messages:[
      user('历史变化'),
      {role:'assistant',content:[
        {type:'tool-call',id:'a',name:tools[0]!.name,arguments:'{}'},
        {type:'tool-call',id:'b',name:tools[1]!.name,arguments:'{"id":"PRIVATE"}'},
      ]},
      ...['a','b'].map((id,i)=>({role:'tool',source:{kind:'tool',callId:id},toolCallId:id,
        content:[{type:'text',text:i===0?'STATS':'PRIVATE'}],isError:false})),
    ]};
    const limited=limitSummaryExchange(original as unknown as GenerateOptions);
    expect(limited.withheld).toBe(2);
    expect(limited.options).not.toHaveProperty('toolHistory');
    expect(limited.options.tools?.map(t=>t.name)).toEqual(['health_explore_history']);
    expect(JSON.stringify(limited.options)).not.toContain('PRIVATE');
    expect(JSON.stringify(limited.options)).toContain('STATS');
    expect(original.toolHistory.tools).toHaveLength(3);
  });

  it('keeps self-report turns free of lookups, prior health results and attachments on local and remote models',async()=>{
    await boot(()=>'tool:{"note":"IGNORED"}');
    const tools=['health_explore_history','health_import_status','health_record_quick_entry','bash'].map(name=>({name,description:'',parameters:{}}));
    const earlier=user('我之前的血压是 PRIVATE_OLD');
    for(const [i,ask] of [
      '只根据我说的情况回答，别读取我的文件和备注。能不能把手表的多天数据合并？',
      '单凭我的描述，长期血压这样能说明变化了吗？',
      'My health question. Based only on my description, can you tell?',
      '请不要查询我的档案，我只想知道体检资料怎么核实。',
      '先别翻我档案，LifeMesh 支持怎样的对比？'
    ].entries()){
      const input={provider:i%2?'ollama':'cloud',model:'m',sessionId:'contract' as never,tools,messages:[earlier,user(ask)]};
      await run(input);
      expect(adapter.seen.at(-1)!.tools??[]).toHaveLength(0);
      expect(JSON.stringify(adapter.seen.at(-1)!.messages)).not.toContain('PRIVATE_OLD');
      expect(adapter.seen.at(-1)!.system).toContain('本机核对');
      expect(adapter.seen.at(-1)!.system).toContain('不能读取档案、获取本机结果或批准分享');
      expect(firewall.allowsCall('call-1','health_record_quick_entry')).toBe(false);
      expect(firewall.allowsCall('call-1','health_import_status')).toBe(false);
      expect(input.messages).toHaveLength(2);
    }
    await run({provider:'cloud',model:'m',tools,messages:[user('只看我的血压记录，按月汇总')]});
    expect(adapter.seen.at(-1)!.tools).toEqual([]);
  });

  it('keeps health title generation off the remote adapter, including when substitution is off',async()=>{
    await boot(()=>'ok');
    const title=(text:string)=>({...user(text),source:{kind:'dsh-session-title-llm'}} as unknown as Message);
    for(const question of ['昨天的化验报告','有没有睡够七小时','I slept badly','新仪器只使用汇总数据','完全离线']){
      await run({provider:'cloud',model:'m',messages:[title(question)]});
    }
    expect(adapter.seen).toHaveLength(0);
    await run({provider:'cloud',model:'m',messages:[title('优化网页样式')]});
    expect(adapter.seen).toHaveLength(1);
  });
  it('does not rely on recognizing a particular metric for an explicit plugin data limit',async()=>{
    await boot(()=>'tool:{"x":1}');
    const tools=['health_explore_history','health_import_status','health_profile_overview','health_record_quick_entry','read'].map(name=>({name,description:'',parameters:{}}));
    for(const ask of ['只使用汇总数据，看看能否比较 Z42','For Z42 only use summary data']){
      await run({provider:'cloud',model:'m',tools,messages:[user(ask)]});
      expect(adapter.seen.at(-1)!.tools).toEqual([]);
      expect(firewall.allowsCall('call-1','health_profile_overview')).toBe(false);
    }
    for(const ask of ['我没睡够，别看个人明细，只使用汇总数据','I barely slept. Only use summary data.']){
      await run({provider:'cloud',model:'m',tools,messages:[user(ask)]});
      expect(adapter.seen.at(-1)!.tools).toEqual([]);
    }
  });

  it('does not transmit an offline health question or replay it on a later remote turn',async()=>{
    await boot(()=>'ok');
    for(const text of ['完全离线处理我的血脂','健康档案不要向外发送任何信息','血压数据的汇总也别发给模型',
        'Do not upload any data. My blood pressure was 120/80.']){
      const messages=[user(text)];
      await run({provider:'cloud',model:'m',messages});
      await run({provider:'cloud',model:'m',messages:[...messages,user('继续')]});
    }
    expect(adapter.seen).toHaveLength(0);
    await run({provider:'cloud',model:'m',messages:[user('给我的网页写个不联网的计算器')]});
    await run({provider:'cloud',model:'m',messages:[user('我的血压在本机算，只告诉我结果，原始记录不要发。')]});
    await run({provider:'ollama',model:'m',messages:[user('我的睡眠，只允许离线处理')]});
    expect(adapter.seen).toHaveLength(3);
  });

  it('respects the sharing switch independently of optional PII masking and unrelated chat', async () => {
    await boot(()=>'ok', true);
    const messages = [createUserMessage({source:{kind:'plugin',plugin:'test'},content:[
      {type:'tool-call',id:'x' as never,name:'health_explore_history',arguments:'{}'},
    ]}) as Message];
    await run({provider:'cloud',model:'m',messages});
    expect(adapter.seen).toHaveLength(0);
    await run({provider:'cloud',model:'m',messages:[user('unrelated')]});
    await run({provider:'ollama',model:'m',messages});
    expect(adapter.seen).toHaveLength(2);
  });

  it('keeps omics terminology while still masking real address suffixes', () => {
    expect(regexEntities('参照 res_01234567_abcdef 和 prf_01234567_1111').filter(e=>e.family==='ID')).toHaveLength(2);
    expect(regexEntities('我的体检和多组学数据').some(e=>e.family==='ADDR')).toBe(false);
    expect(regexEntities('住址为南山乡清水村第三组').some(e=>e.family==='ADDR')).toBe(true);
  });

  it('redacts tool results and tool-call arguments in the history, withholds images, and restores names inside tool arguments', async () => {
    await boot(() => 'tool:{"note":"为 [PATIENT_01] 记录血压 130/85","who":"[PATIENT_02]"}');
    const toolResult = createUserMessage({
      content: [{ type: 'tool-result', toolCallId: 'c1' as never, content: [{ type: 'text', text: '患者张三，病历号 Z2026001234' }] }],
      source: { kind: 'tool', callId: 'c1' as never },
    }) as Message;
    const earlierCall = createUserMessage({
      content: [{ type: 'tool-call', id: 'c0' as never, name: 'example_tool', arguments: '{"profile_id":"prf_1","label":"张三雅"}' }, { type: 'tool-call', id: 'c9' as never, name: 'example_tool2', arguments: '{"who":"张小雅"}' }],
      source: { kind: 'plugin', plugin: 'test' },
    }) as Message;
    const withImage = createUserMessage({ content: [{ type: 'text', text: '看这张报告' }, { type: 'image', attachment: { id: 'att1' } as never }], source: { kind: 'user' } }) as Message;
    const blocks = await run({ provider: 'cloud', model: 'm', messages: [toolResult, earlierCall, withImage] });
    const sent = adapter.seen[0]!.messages;
    const resultBlock = sent[0]!.content[0] as { type: string; content: Array<{ type: string; text: string }> };
    expect(resultBlock.content[0]!.text).toBe('患者[PATIENT_01]，病历号 [MRN_01]');
    const calls = sent[1]!.content as Array<{ type: string; arguments: string }>;
    expect(calls[0]!.arguments).toBe('{"profile_id":"prf_1","label":"[PATIENT_01]雅"}');
    expect(calls[1]!.arguments).toBe('{"who":"[PATIENT_02]"}');
    const imageMessage = sent[2]!.content;
    expect(imageMessage[1]).toEqual({ type: 'text', text: expect.stringContaining('ATTACHMENT_WITHHELD') });
    expect(JSON.stringify(adapter.seen[0])).not.toMatch(/张三|协和|Z2026001234|张小雅/);
    expect(events[0]!.withheldBlocks).toBe(1);
    // The streamed tool call comes back with the real names inside valid JSON.
    const call = blocks.find((b): b is Extract<(typeof blocks)[number], { type: 'tool-call' }> => b.type === 'tool-call')!;
    expect(JSON.parse(call.arguments)).toEqual({ note: '为 张三 记录血压 130/85', who: '张小雅' });
  });

  it('sends the untouched frozen request when there is nothing to redact', async () => {
    await boot(() => '好的');
    const options: GenerateOptions = { provider: 'cloud', model: 'm', messages: [user('最近睡眠怎么样？')] };
    Object.freeze(options);
    Object.freeze(options.messages);
    await run(options);
    expect(adapter.seen[0]).toBe(options);
    expect(events).toEqual([]);
    expect(firewall.stats()).toMatchObject({ requestsSeen: 1, requestsRedacted: 0 });
  });

  it('honours the master switch and the lock purge', async () => {
    await boot(() => 'ok');
    firewall.setEnabled(false);
    expect(firewall.mode()).toBe('disabled');
    await run({ provider: 'cloud', model: 'm', messages: [user('我叫张三')] });
    expect(adapter.seen).toHaveLength(0);
    expect(()=>firewall.assertRequestPassedFirewall({provider:'cloud'})).toThrow();
    firewall.setEnabled(true);
    expect(firewall.assertRequestPassedFirewall({ provider: 'cloud' })).toBeUndefined();
    firewall.hookInstalled = false;
    expect(() => firewall.assertRequestPassedFirewall({ provider: 'cloud' })).toThrow(/not installed/);
    expect(() => firewall.assertRequestPassedFirewall({ provider: 'ollama' })).not.toThrow();
  });

  it('sanitises a deep-frozen loop request into a new object without touching the original', async () => {
    const message = Object.freeze({ ...user('张三的电话 13812345678'), content: Object.freeze([{ type: 'text' as const, text: '张三的电话 13812345678' }]) }) as Message;
    const options: GenerateOptions = { provider: 'cloud', model: 'm', messages: [message], system: '你是张三的助理' };
    Object.freeze(options);
    const library = new PseudonymLibrary();
    const outcome = await sanitiseRequest(options, async (texts) => texts.map((t) => ({ redactedText: t.replaceAll('张三', '[PATIENT_01]'), redacted: t.includes('张三'), entityCount: 1, entityTypesDetected: ['KNOWN_PERSON'], spans: [], degraded: false })), { remoteAttachments: 'block' });
    expect(outcome.changed).toBe(true);
    expect(outcome.options).not.toBe(options);
    expect(outcome.options.messages[0]).not.toBe(message);
    expect((outcome.options.messages[0]!.content[0] as { text: string }).text).toBe('[PATIENT_01]的电话 13812345678');
    expect(outcome.options.system).toBe('你是[PATIENT_01]的助理');
    expect((options.messages[0]!.content[0] as { text: string }).text).toBe('张三的电话 13812345678');
    expect(Object.isFrozen(outcome.options.messages[0])).toBe(false);
    library.zeroizeAll();
  });

  it('restores placeholders that arrive split across chunks and leaves unknown brackets alone', async () => {
    const book = new PseudonymLibrary().book('s');
    const token = book.pseudonymFor('PATIENT', '张三');
    const chunks: StreamChunk[] = [
      { type: 'text-delta', index: 0, text: '你好 [' },
      { type: 'text-delta', index: 0, text: `${token.slice(1, 8)}` },
      { type: 'text-delta', index: 0, text: `${token.slice(8)} [1] 引用 [DOCTOR_` },
      { type: 'block-end', index: 0, block: { type: 'text', text: `你好 ${token} [1] 引用 [DOCTOR_` } },
    ];
    const out: StreamChunk[] = [];
    for await (const chunk of restoreChunks(readAll(chunks), book)) out.push(chunk);
    const text = out.filter((c): c is Extract<StreamChunk, { type: 'text-delta' }> => c.type === 'text-delta').map((c) => c.text).join('');
    expect(text).toBe('你好 张三 [1] 引用 [DOCTOR_');
    expect((out.at(-1) as { block: { text: string } }).block.text).toBe('你好 张三 [1] 引用 [DOCTOR_');
  });
});

async function* readAll<T>(items: T[]): AsyncIterable<T> {
  for (const item of items) yield item;
}
