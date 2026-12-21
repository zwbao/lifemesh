/** Protocol projection. compute in the vault process, disclose only the finite
 * vocabulary below. Neither tool returns nor audit fields include input rows. */
import { channelMarker } from '../channel-scope.ts';
import { omicsCoverage } from './imports.ts';
import { WEARABLE_METRIC_TYPES, type LocalRowsPlan, type ImportFacts, type WearableMetricType } from '@lifemesh/dsh-health-core/contracts';
import { validLocalRows, RECORDED_SLEEP, readDailySeries, summarizeDays, latestDailySummary, latestDeviceWindows, validDaily, type DailySummary, type DailyQuery, MAIN_SLEEP, pairedHistory, validPair, type PairSummary, type PairQuery, exploreHistory, adjacentWindows, validBand, type DateBand, type HistorySummary } from '@lifemesh/dsh-health-core/util';
import { defineTool, textBlocks } from '@lifemesh/dsh-health-core/host';
import { auditTool, fail, json, resolveProfile, type CopilotServices, type JsonValue } from './context.ts';

const month = (date?: string) => date?.slice(0, 7) ?? '—';

// Keep the support count visibly separate from each computed statistic.
// A bare decimal adjacent to '(28天)' can be parsed as a phone number.
// Use only for aggregated numeric fields. The full receipt still goes through Presidio.
const windowEstimate = (median: number, days: number) => `${median}（${days} 个有效日）`;

const scopeNote='仅查询档案索引，不重开原件。称为去标识汇总，避免承诺匿名。本次返回的是本机计算的去标识统计，仍是敏感信息。使用远程模型时这些统计和问题会传给提供方。不要说“未上传个人信息”。汇总没有展示的内容不能说档案中不存在。';
const sameSourceNote=(p:{valid:number;median:number}[],unit:string)=>
  '仅取两个时段都有足够记录的同一个来源再核对（各至少 14 天且覆盖至少一半，唯一符合者）：'+
  p.map(x=>x.valid+' 个有效日，中位数 '+x.median+' '+unit).join(' → ')+
  '。这是有记录日子集，不是全段。来源标签不保证相同设备或测量条件。';

// An anchor chosen from private records is not a date supplied by the
// person. Return relative bands and the final month, never the exact cut-off.
const archiveNote = (last: string) =>
  '截至所选指标中任一项最后有记录的那天（'+month(last)+'），向前取等长相邻两段。各项有效日数可不同。具体日期只在本机，不猜日期，不再按日查找。两段差异不能证明持续变化。';
const intervalLabel = (p:DateBand, i:number, latest:boolean) => latest
  ? i===0?'前一段':'最近一段'
  : p.from+' 至 '+p.to;

export function historyReceipt(result: HistorySummary, scope: string, facts?: ImportFacts, latest=false) {
  const explicit=result.grouping==='custom';
  const lines = [
    'lifemesh.history.v1 · 仅当前档案，本机统计。日期按设备时区。指明的区间标出边界，其余以月份标记，天数含首尾。没有记录不代表没有佩戴或读数为零。',
    '方法：普通指标每天取中位数。累计量只合计记录到的区间，舍弃重叠或混源日，不能当作完整日总量。每段按有效日再取中位数，IQR 为四分位距。不足 7 天不披露数值。日覆盖=有有效记录的天数/该段日历天数，不能代表全天覆盖。',
    explicit ? '下列日历区间包括首尾，区间边界并非真实采样时间。不同指标各自汇总，不能拼成同一天或同一次测量。来源数不标明地点（如家或医院），用户自述的地点没有核实，不能声称已依地点过滤。零天表示在给定时段没有有效记录，不代表没有测量。' :
    '自动分段在相邻采样日相距超过 31 天处断开。头尾比较仅在最新连续段内取首末各 28 天，不能外推。每项起止月和间隔各自独立。头尾两窗间的日期未展示，不代表中间没数据。差值=后段减前段。来源、季节、缺测均可影响结果，无法确定空窗内发生了什么。不要把时段差异说成持续趋势、病因或好坏。',
  ];
  if (scope === 'all' && facts) {
    const f = facts.files;
    lines.push(`[A] 加密原件 ${f.encryptedOriginals} 份，其中仅归档 ${f.archivedOnly} 份。还有 ${f.reviewItems} 项待核对。仅归档的内容、年份未知，不能排除有更多资料。已保留的 PDF 可在数据金库的导入记录本机查阅。`,
      '[O] 组学单独计数，和体检记录不相加。' + omicsCoverage(facts.omics).join(''));
  }
  if (scope !== 'wearables') {
    const labs = result.labs;
    lines.push(`[L] 体检/化验记录 ${labs.series} 项，${labs.days} 个记录日，月份（至多最近 12 个）${labs.months.join('、') || '无'}。同一项目可比较差值${labs.changes.length}项（上限12）。不能据此推断机构和测量条件相同。`);
    labs.changes.forEach(c=>lines.push(`[L] ${c.name} LOINC ${c.code}，${c.days}个记录日，${c.first}至${c.last} 首末差${c.change} ${c.unit}` +
      (c.pattern?'，按实际各次顺序'+c.pattern:'')+
      (c.flagCount?'，记录中有'+c.flagCount+'次异常标记':'')+
      (c.lastFlag?'，最后一次标记 '+c.lastFlag:'')+
      (c.printedRanges?'，有参考界限的记录 '+c.printedRanges+' 次':'')+
      (c.referenceSource==='varying'?'。参考区间不同或缺失，需核对原件':'')));
    labs.latestOnly.forEach(c=>lines.push(`[L] ${c.name} ${c.code} 只有一个记录日（${c.last}）标记 ${c.lastFlag}，不能比较趋势`));
    lines.push('化验摘要覆盖全部历史。日期参数只用于穿戴，不会展开单次读数或参考范围。摘要未传不代表档案没有。无需再用不同日期重复调用。');
    if(labs.changes.length)lines.push('各次读数未发出。不能据首末差反推原值或补写未标出的中间结果。未确认空腹、实验室、测量方法是否一致，不能把记录差值认作真实生理变化。');
  }
  if (scope !== 'labs') {
    if (!result.measures.length) lines.push('无可用穿戴时序。');
    const last=result.measures[0]?.periods.at(-1)?.to;
    if(latest && last)lines.push(archiveNote(last));
    if(result.measures.some(m=>m.method==='recorded_sum'))
      lines.push('累计指标只代表记录到的量。不能确认其中包含哪些活动或是否完整计入，不能说成总消耗。没有独立分项则明确无法确认该分项是否计入。');
    if(result.allChannels) lines.push(channelMarker(result.measures.map(m=>m.metric))+
      ' 当前已解析的全部穿戴通道。未列通道没有可配对的时序，不要用其他窗口或配对试查。化验不算连续监测。另可用 daily 按 Apple 原始区间算睡眠时长，含补觉用 sleep_recorded_min。');
    if(result.indexEvent) {
      const aligned=result.measures.filter(m=>m.prior);
      lines.push(`[E] 围绕 ${result.indexEvent.month} 最近一个所选化验记录日（当日可核对的编码 ${result.indexEvent.codes.join('、')}）向前对齐。不含当日和此后的数据。前 56–29 天 → 前 28–1 天，每窗至少 20 个有效日，两个时段仅有同一来源。记录日不一定是采样日。仅一次事件不能验证相关或因果。${aligned.length?'':'没有满足覆盖条件的指标。'}`);
      for (const m of aligned) lines.push(`[E] ${m.name} ${m.unit} ${m.prior!.map(p=>windowEstimate(p.median,p.n)).join(' → ')}`);
    } else if(result.requestedIndex) lines.push('[E] 没有该编码可用的化验记录日，不用其他日期替代。');
    if (result.measures.some(m=>m.byTime)) lines.push('按设备本地时间分层。早间 05:00–11:59，晚间 17:00–23:59，其余时间另计。各层先按日取中位数，再取各日中位数。记录时刻不能证明测量场景、空腹、起床或用药时间，缺测不填补。');
    if(result.measures.some(m=>m.metric==='sleep_stage_awake_min')) lines.push('清醒是设备标记的 Awake 区间累计，未经核实不能视为入睡后清醒时长或觉醒次数。零记录不能说明没有醒来。');
    const aligned=result.measures.filter(m=>m.aligned);
    if (aligned.length) {
      const periods=aligned[0]!.aligned!.windows;
      lines.push(`[C] 优先比较同一日历的4个连续28天窗口（${month(periods[0]!.from)} 至 ${month(periods[3]!.to)}）。每项从头至尾仅有一个来源标记，每窗至少23个有效日。按时间先后列出中位数和有效日数。笼统询问最近变化时只解释这一组，无需另选日期重查。更换基线可能改变方向，不能据此断定趋势。`);
      for (const m of aligned) {
        const a=m.aligned!;
        lines.push(`[C] ${m.name} ${m.unit} ${a.windows.map(w=>windowEstimate(w.stats!.median,w.observedDays)).join(' → ')}，末减首 ${a.long}，末减前一窗 ${a.short}${a.reversed?'，方向反转':''}`);
      }
    }
    for (const [i,m] of result.measures.entries()) {
      const label = m.edgeWindow ? '最近连续段头尾各28天' :
        result.grouping === 'custom' ? '指定区间' : result.grouping === 'years' ? '按日历年' : '实际分段';
      const dates = m.periods.map((p,k) => {
        const range=explicit ? intervalLabel(p,k,latest) : month(p.from)+'~'+month(p.to);
        const prefix = `${k+1})${range} 有效 ${p.observedDays} 天，共 ${p.span} 天`;
        if (m.limited) return prefix;
        return p.stats ? `${prefix} 中位${p.stats.median} IQR ${p.stats.iqr} 来源数${p.sources}` : `${prefix} 数据不足`;
      });
      const d=m.difference;
      lines.push(`[W${i+1}] ${m.name} (${m.metric}) ${m.unit}，${m.method==='recorded_sum'?'记录合计':'每天中位'}，${label}${m.partial?'（仅列部分）':''}。${dates.join('；') || '无可用分段'}。` +
        (d ? `第${d.toIndex+1}段−第${d.fromIndex+1}段=${d.delta}，两段之间${d.betweenDays}天中本项另有${d.betweenRecorded}个有效日，${d.sharedSources===0?'两段无共同记录来源，不能区分设备和身体变化':d.sourceSetChanged?'来源集合不同，限描述':'不能证明测量条件相同'}` : m.mixed ? '累计量来源不同，不能比较差值' : m.limited ? '覆盖太少或排除过多，不比较方向和幅度' : '不可计算跨段差值') +
        (m.excludedDays ? `。全历史因重叠、来源或单位冲突剔除${m.excludedDays}天` : ''));
      if(m.sameSource)lines.push(`[W${i+1}] ${m.name} · `+sameSourceNote(m.sameSource,m.unit));
      for (const part of m.byTime??[]) {
        const when={morning:'早间',evening:'晚间',other:'其他时间'}[part.key];
        const values=part.periods.map((p,k)=>`${k+1})有效 ${p.observedDays} 天，共 ${p.span} 天`+
          (p.stats?` 中位${p.stats.median} 来源数${p.sources}`:p.observedDays?' 样本不足':' 无有效记录'));
        lines.push(`[W${i+1}] ${m.name} · ${when} ${values.join('；')}`);
      }
      if (m.recentCheck?.difference) {
        const r=m.recentCheck;
        lines.push(`[W${i+1}b] ${m.name} 最新连续段首尾各 28 天，${r.periods.map(p=>month(p.from)+'~'+month(p.to)+' 有效'+p.observedDays+'天 中位'+p.stats!.median).join(' 与 ')}，差${r.difference!.delta}，两窗间另有${r.difference!.betweenRecorded}个有效日，${r.difference!.sourceSetChanged?'来源构成改变，':'测量条件未知，'}只能比较这两个窗口。`);
      }
    }
  }
  for(const p of result.pairs)lines.push(`[X] ${p.metric} 同编码 ${p.loinc}，穿戴有记录${p.wearableDays}天，临床有记录${p.labDates}天（${p.firstLabMonth}至${p.lastLabMonth}）。来源分列，没有合并数值；测量场景可能不同。`);
  lines.push(scopeNote);
  lines.push('直接用不超过三小段回答用户最想知道的变化。只选最重要的两三处比较和限制，明确每个时间段。用户要求细节时才展开。涉及化验前的变化时用 [E]，不可用包含之后日期的 [C] 或其他窗口替代。优先同源窗口，来源变更时不猜转折点。不写内部标签。无需重复查资料覆盖。睡眠分期按同源记录结束日汇总，各期中位数不可相加，记录合计不代表完整日量。健康总览的本机比较只看汇总。逐日核对去数据金库 → 穿戴时序。没有覆盖的资料说明未知。');
  return lines.join('\n');
}

// Expose verified arithmetic in positive terms. A list of exact lengths
// otherwise invites the model to confuse the maximum with an exclusive bound.
function runFacts(runs: {days:number;count:number}[]) {
  if (!runs.length) return '没有符合条件的日子，没有连续段。';
  const max=runs.at(-1)!;
  const segments=runs.reduce((n,r)=>n+r.count,0);
  const multi=runs.filter(r=>r.days>=2);
  const repeated=multi.reduce((n,r)=>n+r.count,0);
  const recorded=multi.reduce((n,r)=>n+r.days*r.count,0);
  return '按窗口内日历日计数，遇到缺测、排除、不符合条件或区间边界即断开。每段只计一次。'+
    '共 '+segments+' 段，其中至少两天的有 '+repeated+' 段，合计 '+recorded+' 个符合日。'+
    '已观察到的最长段为 '+max.days+' 天，恰好这一长度有 '+max.count+' 段。'+
    '按确切长度分布：'+runs.map(r=>r.days+' 天 × '+r.count+' 段').join('，')+
    '。直接引用段长和次数，不另作不存在某个长度的断言。';
}

export function dailyReceipt(data: DailySummary, latest=false) {
  const sleep=data.method==='longest' || data.method==='all_sleep';
  const condition=data.below!==undefined?'严格小于 '+data.below:data.atLeast!==undefined?'至少 '+data.atLeast:'';
  const facts=[
    'lifemesh.daily.v1 · '+data.name+'，本机自然日统计，仅发送时段统计，不含逐日数据。区间包含首尾两天。',
    sleep?(data.method==='longest'?'每个结束日仅计主睡眠。':'每个结束日合计睡眠，包括有记录的白天补觉。')+
      '真实睡眠记录合并重叠区间，不计仅在床、清醒和间隙。间隔超过 90 分钟另起一段。按每一段的结束日期计，不在午夜拆开，可能漏记。时长不能代表睡眠质量，资料可能不完整。':
      data.method==='median'?'每个自然日取读数中位数。':'每个自然日只合计已记录的区间，可能不完整。',
    ...(latest?[archiveNote(data.ranges.at(-1)!.to)]:[]),
    ...data.ranges.map((p,i)=>intervalLabel(p,i,latest)+'，'+p.span+' 天中有记录可用 '+p.valid+' 天，无记录 '+p.unrecorded+' 天，另排除冲突或异常 '+p.excluded+' 天。'+
      (p.stats?'日值中位数 '+p.stats.median+' '+data.unit+'。'+
       (sleep?'约 '+Math.round(p.stats.median/60*100)/100+' 小时。':'')+
       (condition?condition+' '+data.unit+' 的记录有 '+p.stats.matching+' 天（仅以 '+p.valid+' 个有效日为分母）。':'')+
       (p.stats.runs?runFacts(p.stats.runs):''):
       p.sourceCount>1?'来源混杂，不能合并判断。':'有效日不足 7 天，不返回统计数值。')),
    ...(data.sameSource ? [sameSourceNote(data.sameSource,data.unit)] : []),
    scopeNote,
    data.differentSources?'时段间有不同来源，不能区分设备与身体变化。':'可用日没有发现多种来源标记。不能据此断言设备没有变过。',
    '缺测不补零，不将缺测日计入阈值天数。不能把记录天数或时长当成完整覆盖。已在本机逐日计算。仅说明已记录日期的结果，比较时给出两段有效日数。无需再查询明细。本人可在数据金库的穿戴时序核对。',
  ];
  return facts.join('\n');
}

export function pairReceipt(data: PairSummary) {
  const lines=[
    'lifemesh.paired.v1 · 本机按设备时区自然日精确配对，去重，缺失不补。固定来源配对，以共同天数最多的一对来源计算 Spearman 秩相关，不尝试其他滞后。只作描述，未校正自相关，不能推断因果或预测个人健康。',
    `参照 ${data.label}，共 ${data.anchorDays} 个有效日。`,
  ];
  if(data.stageCalendar)lines.push('每个来源的分期按睡眠结束日汇总。分期间隔超过90分钟则分开，未测量不作零处理。');
  if(data.anchor===MAIN_SLEEP) lines.push(`主睡眠按结束日计。使用 Apple 健康的实际睡眠区间并集，不含在床、清醒和间隙。相隔超过90分钟拆分，取每个结束日最长一段。${data.unstagedDays} 个主睡眠日没有分期。不是整日睡眠总量，也不保证代表真实起床时刻。`);
  const controls=[data.controlName,data.adjustTime?'日期秩（时间趋势）':undefined].filter(Boolean);
  lines.push(`对照为参照${data.lagDays?'后第'+data.lagDays+'天':'同日'}的日中位数，累计量取无冲突的记录合计。${data.afterSleep?'只取标记在睡眠结束后的读数，不代表实际测量时刻。':'可能包括睡眠期间读数。'}`);
  if (controls.length) lines.push('偏秩相关仅在共同完整日期上调整参照日的 '+controls.join('、')+'。同样本同时列出未调整值，其他变量未控制。');
  for(const [i,r] of data.results.entries()){
    lines.push(`[P${i+1}] ${r.name}，可配对 ${r.overlap} 天，使用 ${r.days} 天。`+
      (r.conflicts?`另有${r.conflicts}天因多来源、重叠或单位冲突排除，不能说没有记录。`:'')+
      (r.missingControl?`调整变量不可用${r.missingControl}天。`:'')+
      (r.otherSources?`另排除其他来源组合${r.otherSources}天。`:'')+
      (r.coefficient===null? r.reason:`记录从 ${month(r.first)} 至 ${month(r.last)}，未调整ρ=${r.coefficient}`)+
      (controls.length?`，偏秩相关=${r.adjusted??'未能估计'}`:'')+
      (r.coefficient!==null && r.reason?'。'+r.reason:'')+
      (r.contrast?`。参照高于自身中位数${r.contrast.above}天与低于中位数${r.contrast.below}天的未调整对照中位数之差（高减低）${r.contrast.difference} ${r.unit}。没有按单位时长估算。`:''));
    if (r.interruption) {
      const {days,left,right,before,after}=r.interruption;
      const summarize=(part:typeof before)=>part.coefficient===null?`${part.days}天，${part.reason}`:
        `${part.days}天，ρ=${part.coefficient}`+(controls.length?`，调整后 ${part.adjusted??'未定义'}`:'');
      lines.push(`[P${i+1}] 两项均无可用日值的最长间隔 ${days} 天（${month(left)} 至 ${month(right)} 之间），固定使用原来选取的来源。间隔前 ${summarize(before)}，间隔后 ${summarize(after)}。仅作分段描述，微弱系数符号相反不等于效应反转。`);
    }
  }
  return lines.join('\n');
}

export function historyTool(services: CopilotServices) {
  return defineTool({
    name:'health_explore_history',
    description: 'To find dates or daily extremes, prepare one local_rows view in LifeMesh. Threshold and/or runs of consecutive days: ONE daily query, with below or at_least and consecutive=true for run counts. For sleep use sleep_recorded_min, never also fetch main sleep unless asked. Do not sum sleep-stage medians. Use ONCE for longitudinal change, adjacent periods, time of day and cross-source comparisons. For last N days vs previous N use window_days=N. Add window_end=latest for last recorded day, never search for the date. Use split_day=true for time of day. With labs AND wearables use scope=all. Default includes both historical and recent windows, lab, archival and omics coverage. Do not supplement with individual tools. Read-only on this device, active profile, all available history. Returns only minimized aggregate statistics, month bands, known gaps and comparable sources. Never returns raw samples, names, file paths, IDs, daily rows or genotype. Suppresses wearable values below seven days per band. Not anonymous. For capability questions or when user requests local viewing only, do not query.',
    parameters: {
      local_rows:{type:'object',properties:{
        order:{type:'string',enum:['highest','lowest','latest'],required:true},
        limit:{type:'integer',required:true,description:'How many days in each period, 1 to 20.'},
      },additionalProperties:false,description:'Device-only ranked days. At the TOP level supply metrics (rank key then up to 3 same-day columns), periods or window_days, and local_rows. INSIDE local_rows put ONLY order and limit. No daily or pair_by. User opens LifeMesh → 查看本机结果. No readings returned to you.'},
      daily:{type:'object',properties:{
        metric:{type:'string',enum:[RECORDED_SLEEP,MAIN_SLEEP,...WEARABLE_METRIC_TYPES],required:true,description:'sleep_recorded_min sums all asleep intervals including naps by end date. sleep_main_min uses longest only. Both are in minutes.'},
        consecutive:{type:'boolean',description:'Set true only for requested streaks or consecutive days. Requires below or at_least. Returns a histogram of disjoint run lengths only. Missing days end a run.'},
        below:{type:'number',description:'Only if asked: count recorded days strictly below the user threshold, in the metric unit. Sleep hours × 60.'},
        at_least:{type:'number',description:'Only if asked: count recorded days at or above the threshold, in the metric unit. Do not also supply below.'},
      },additionalProperties:false,description:'One daily measure, computed locally. Already includes count, coverage, median, and optional consecutive-run histogram. Never repeat without a threshold. For total sleep (including naps) use {metric:"sleep_recorded_min"}. Use with window_days or periods. No pair_by, grouping, metrics or lab fields.'},
      pair_by:{type:'string',enum:[MAIN_SLEEP,...WEARABLE_METRIC_TYPES],description:'Only when asked for an association. Anchor daily series. sleep_main_min uses indexed sleep intervals only, never opens an original, pairs by sleep end date. Supply metrics as 1-4 outcomes. Derived sleep_main_min is an anchor only, never an outcome. Optional periods: one inclusive date range. Returns aggregate counts, rank correlations, and (if sufficient data) a group median difference. Includes comparison either side of the longest shared gap of 31+ days without a second call.'},
      lag_days:{type:'integer',description:'Only with pair_by (0 to 7). Outcome exactly N local days after anchor. Zero is same day. Do not search for a best lag.'},
      adjust_for:{type:'string',enum:[...WEARABLE_METRIC_TYPES],description:'Only if requested with pair_by: adjust for one reference-day covariate. With positive lag this may be the prior value of the outcome. Do not silently substitute one activity measure for another.'},
      adjust_time:{type:'boolean',description:'Only with pair_by: control for monotone calendar trend using date ranks.'},
      after_sleep:{type:'boolean',description:'Only with sleep_main_min and zero lag: filter timestamps to those after the sleep episode ends, until local midnight.'},
      scope:{ type:'string', enum:['all','labs','wearables'], description:'Omit for a combined overview. Limit to the requested domain when possible.' },
      metrics:{ type:'array',items:{type:'string',enum:[...WEARABLE_METRIC_TYPES]},description:'Specific channels only if known. Omit for discovery. HRV methods SDNN and RMSSD are distinct.' },
      before_lab:{type:'string',description:'Optional recognized LOINC code of a specific lab. Compare two 28-day windows strictly BEFORE its latest record. Omit all parameters for a general question, which already includes the last lab date and prior device data. No pair_by, periods, window_days or grouping.'},
      window_end:{type:'string',enum:['today','latest'],description:'With window_days and metrics or daily. Default today. For a window ending at the last available record use latest. Device selects a common cut-off for the selected metrics, showing only month and relative periods. Never probe for the exact date.'},
      window_days:{type:'integer',description:'Compare the latest N local calendar days through window_end with the immediately preceding N days (7–366). No periods, grouping or pair_by. Use the local rolling-window presets when no exact dates/days were given: 30 for a month, 90 for three months, 183 for half a year, 365 for a year. State N and the supplied time labels.'},
      split_day:{type:'boolean',description:'With window_days or periods and metrics, also show local morning, evening and other time separately. For discrete measurements, never interval totals.'},
      grouping:{type:'string',enum:['segments','years','edges'],description:'Default segments split at long gaps. years uses full calendar years. edges compares first vs last four weeks in the latest continuous block.'},
      periods:{type:'array',items:{type:'object',properties:{from:{type:'string',required:true},to:{type:'string',required:true}},additionalProperties:false},description:'Only for explicit user dates: one to four disjoint ordered inclusive YYYY-MM-DD calendar ranges. Minimum 7 days per aggregate; never probe for recorded dates. Wearables only, labs always cover the entire history. Overrides grouping.'},
    },
    output:{schema:{type:'json'}, render:(_a,value)=>textBlocks((value as {receipt:string}).receipt)},
    async execute(args): Promise<JsonValue> {
      const profile=await resolveProfile(services,undefined);
      if(services.privacy?.()?.status?.().outboundPaused) fail('外发已暂停。请用健康总览的本机比较。','sharing_paused');
      const scope=args.scope??(args.metrics?.length && !args.before_lab?'wearables':'all');
      if(args.before_lab!==undefined && (!/^\d{1,7}-\d$/.test(args.before_lab) || scope!=='all' || args.periods ||
         args.window_days!==undefined || args.pair_by || args.grouping))fail('Use a LOINC code with scope all and no other date or pairing options.','invalid_lab');
      if (args.window_days!==undefined && (!Number.isInteger(args.window_days) || args.window_days<7 || args.window_days>366 ||
          args.periods || args.grouping || args.pair_by || scope==='labs')) fail('Use window_days of 7–366 without periods, grouping or pair_by.','invalid_range');
      const latest=args.window_end==='latest';
      if (args.window_end!==undefined && (args.window_days===undefined || args.local_rows ||
          (!latest && args.window_end!=='today') || (!args.daily && !args.metrics?.length)))
        fail('Use window_end only with window_days and either metrics or daily.','invalid_range');
      let periods=args.window_days!==undefined?adjacentWindows(args.window_days,undefined,services.now?.()):args.periods as DateBand[]|undefined;
      if (args.split_day && (!periods || args.pair_by || !args.metrics?.length || scope==='labs'))
        fail('Specify discrete metrics and one or more periods or window_days for time of day.','invalid_range');
      if(periods && (!Array.isArray(periods) || !periods.length || periods.length>4 || !periods.every(validBand)
        || periods.some((p,i,list)=> i>0 && p.from<=list[i-1]!.to))) fail('Use one to four ordered disjoint ranges (YYYY-MM-DD).','invalid_range');
      // Even a count of 0 or 1 reveals whether a specific day is present.
      // A local-only view prepares a plan and never returns counts or rows.
      if (args.local_rows===undefined && periods?.some(p=>Date.parse(p.to)-Date.parse(p.from)<6*86_400_000))
        fail('Each aggregate range must span at least 7 days. Do not search individual dates. To compare through the last record use window_days with window_end=latest.','invalid_range');
      if (args.local_rows!==undefined) {
        const order=args.local_rows as Pick<LocalRowsPlan,'limit'|'order'>;
        const allowed=new Set(['metrics','periods','scope','window_days','local_rows']);
        if (!periods || scope!=='wearables' || !order || !args.metrics ||
            Object.entries(args).some(([k,v])=>v!==undefined && !allowed.has(k)) ||
            Object.keys(order).some(k=>k!=='order' && k!=='limit') ||
            periods.some(p=>Object.keys(p).some(k=>k!=='from' && k!=='to')))
          fail('Use local_rows with metrics, period(s) or window_days and only the wearables scope.','invalid_local_rows');
        const plan:LocalRowsPlan={order:order.order,limit:order.limit,
          metrics:args.metrics as WearableMetricType[],periods:periods.map(({from,to})=>({from,to}))};
        if(!validLocalRows(plan)) fail('Choose 1–4 distinct metrics and 1–20 days per range.','invalid_local_rows');
        if(!services.vault.prepareLocalRows) fail('This host cannot prepare a local view.','local_unavailable');
        services.vault.prepareLocalRows(profile.profileId,plan);
        await auditTool(services,'health_explore_history',args,profile.profileId,{scope:'local_view',aggregateOnly:true});
        return json({receipt:'Prepared a local query only. No records were read. Tell the user to open LifeMesh → 查看本机结果 (View local results) now, before locking or switching profiles. Individual dates and readings stay there. Do not invent them or try another tool to fetch them. Location is unavailable: state explicitly that no setting/source filter was applied. Use separate labels for each daily median or recorded total, never combine two values as one observation. Same-day does not imply simultaneous.'});
      }
      if(args.daily!==undefined) {
        const daily=args.daily as DailyQuery;
        if(!validDaily(daily) || args.pair_by || args.grouping || args.metrics || scope==='labs' || args.before_lab ||
          args.lag_days!==undefined || args.adjust_for || args.adjust_time || args.after_sleep || args.split_day)
          fail('Choose a single daily metric with optional threshold and date windows. Omit metrics, pairing and lab fields.','invalid_daily');
        const data=await readDailySeries(services,profile.profileId,daily.metric).catch(()=>
          fail('未读取原件。日值暂不可用，请到数据金库 → 穿戴时序核对是否有可用指标。旧版档案如提示缺少睡眠索引，由本人决定是否在本机补建。','daily_unavailable'));
        if((await resolveProfile(services,undefined)).profileId!==profile.profileId || !services.vault.isUnlocked())
          fail('档案已切换或上锁，请重试。','profile_changed');
        const result=latest?latestDailySummary(data,args.window_days,daily,services.now?.()):
          summarizeDays(data,daily,periods??adjacentWindows(30,data.zone,services.now?.()));
        await auditTool(services,'health_explore_history',args,profile.profileId,{scope:'daily',aggregateOnly:true});
        return json({receipt:result?dailyReceipt(result,latest):'所选指标无可用记录，无法按末次记录比较。请勿改用今日或逐日探查。'});
      }
      if(!args.pair_by && (args.lag_days || args.adjust_for || args.adjust_time || args.after_sleep))
        fail('Pair settings require pair_by.','invalid_pair');
      if(args.pair_by!==undefined) {
        const query={anchor:args.pair_by,targets:args.metrics,period:periods?.[0],lagDays:args.lag_days,
          adjustFor:args.adjust_for,adjustTime:args.adjust_time,afterSleep:args.after_sleep} as PairQuery;
        if(!validPair(query) || scope==='labs' || args.grouping || (periods?.length??0)>1)
          fail('Choose one anchor and 1–4 other wearables without grouping. Only one date range may be specified.','invalid_pair');
        const pair=await pairedHistory(services,profile.profileId,query).catch(()=>
          fail('本机配对未完成。请核对金库、数据来源和统计服务。若用到睡眠，在数据金库 → 穿戴时序查看索引状态。','paired_unavailable'));
        await auditTool(services,'health_explore_history',args,profile.profileId,{scope:'paired',aggregateOnly:true});
        return json({receipt:pairReceipt(pair)});
      }
      if(latest) {
        const bands=await latestDeviceWindows(services.vault,profile.profileId,args.metrics as WearableMetricType[],args.window_days!,undefined,services.now?.());
        if(!bands){
          await auditTool(services,'health_explore_history',args,profile.profileId,{scope,aggregateOnly:true});
          return json({receipt:'所选指标无可用记录，无法按末次记录比较。请勿改用今日或逐日探查。'});
        }
        periods=bands;
      }
      const data=await exploreHistory(services.vault,profile.profileId,{
        includeLabs:scope!=='wearables',includeWearables:scope!=='labs',metrics:args.metrics as WearableMetricType[]|undefined,
        grouping:args.grouping as 'years'|'segments'|'edges'|undefined,periods,splitDay:args.split_day,beforeLab:args.before_lab,
      });
      await auditTool(services,'health_explore_history',args,profile.profileId,{scope,aggregateOnly:true});
      const facts = scope === 'all' && !periods && !args.before_lab ? await services.vault.importFacts?.(profile.profileId) : undefined;
      if((await resolveProfile(services,undefined)).profileId!==profile.profileId || !services.vault.isUnlocked())
        fail('档案已切换或上锁，请重试。','profile_changed');
      return json({receipt:historyReceipt(data,scope,facts,latest)});
    }
  });
}
