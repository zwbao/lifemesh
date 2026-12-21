// Existing local results come first. Planning, running and opening a record are separate actions.
import { t } from '../language.js';
import { api, query, sse } from '../api.js';
import { badge, busy, button, card, empty, field, fmt, h, input, kv, markdown, notice, select, table, tabs, textarea, toast } from '../ui.js';
import { personalDaysButton } from './personal-days.js';
import { comparisonList, localPairs, metricHints } from './paired.js';
import { errorNotice } from './common.js';

const PRESETS = [
  ['genomic_pgx_prs', t('用药相关基因与多基因评分', 'Medication-related genes and polygenic scores')],
  ['multiomics_cross_modal', t('多指标关联分析', 'Associations between measures')],
  ['n_of_1_experiment', t('个人对照实验', 'Personal experiment')],
  ['literature_radar_sweep', t('离线文献核对', 'Offline literature review')],
  ['freeform_bioinformatics', t('自定义生物信息分析', 'Custom bioinformatics analysis')],
  ['custom_research_md', t('自定义计划', 'Custom plan')],
];
const PHASE_LABEL = { parse_spec: t('检查计划', 'Check plan'), data_grounding: t('核对资料', 'Checking records'), ideate: t('整理问题', 'Organizing question'), sandbox_exec: t('本机计算', 'Calculating on device'), stat_audit: t('核对统计结果', 'Checking statistics'), lit_grounding: t('核对本机文献', 'Checking local literature'), adversarial_critic: t('复核', 'Review'), synthesize_report: t('整理报告', 'Preparing report') };
const method = key => PRESETS.find(([id]) => id === key)?.[1] ?? key;
const RUN_STATUS = { running: [t('运行中', 'Running'), 'warn'], completed: [t('计算结束', 'Finished'), 'ok'], aborted: [t('已中止', 'Stopped'), 'muted'], failed: [t('失败', 'Failed'), 'bad'] };
const DESIGN = ['AB', 'ABA', 'ABAB', 'crossover', 'stepped_wedge'];

function runPanel(ctx, runId, onFinished) {
  const profile = ctx.profileId;
  const statusBox = h('div', {}, t('正在读取记录…', 'Reading record…'));
  const log = h('div', { class: 'lm-log lm-pre' });
  const report = h('div', {});
  const details = h('details', { hidden: true }, h('summary', {}, t('本次运行日志', 'Run log')), log);
  const holder = h('div', { class: 'lm-stack' }, statusBox, report, details);
  let timer, close;
  let observedRunning = false;
  const live = () => holder.isConnected && profile === ctx.profileId;
  const stop = () => { clearTimeout(timer); close?.(); close = null; };
  const poll = async () => {
    if (!live()) return;
    try {
      const status = await api.get(query('/research/run', { run_id: runId }));
      if (!live() || status.profileId !== profile || status.runId !== runId) return;
      const running = status.status === 'running';
      const abort = busy(t('中止', 'Stop'), async () => {
        if (!live()) return;
        await api.del(query('/research/run', { run_id: status.runId }));
        if (live()) toast(t('已提交中止请求。', 'Stop requested.'), 'ok');
      }, 'danger sm');
      statusBox.replaceChildren(h('div', { class: 'lm-row lm-row--between' },
        h('div', { class: 'lm-row' }, badge(...(RUN_STATUS[status.status] ?? [status.status, 'muted'])),
          running ? PHASE_LABEL[status.currentPhase] : null,
          h('span', { class: 'lm-small lm-muted' }, t('已完成 ', 'Completed ') + fmt.int(status.iterationsCompleted) + t(' 轮，保留 ', ' rounds. Retained ') + fmt.int(status.acceptedFindings) + t(' 条，排除 ', ', excluded ') + fmt.int(status.rejectedFindings) + t(' 条', ' items'))),
        running ? abort : null));
      if (running) {
        observedRunning = true;
        if (!close) close = sse('/research/events', { log: event => {
          if (!live() || event.runId !== runId) return;
          details.hidden = false;
          log.append(h('div', { class: 'lm-log-row' }, fmt.time(event.at), ' ', PHASE_LABEL[event.phase] ?? event.phase, ' ', event.message));
          log.scrollTop = log.scrollHeight;
        } });
        timer = setTimeout(poll, 1500);
        return;
      }
      stop();
      const record = status.reportMarkdown ? status : (await api.get(query('/research/runs', { profile_id: profile }))).runs.find(x => x.runId === runId);
      if (!live()) return;
      report.replaceChildren(record?.reportMarkdown
        ? card({ title: t('分析报告', 'Analysis report'), body: markdown(record.reportMarkdown) })
        : notice(t('这次分析没有生成报告。', 'No report was generated for this analysis.'), 'warn'));
      onFinished?.(observedRunning);
    } catch (error) {
      stop();
      if (live()) statusBox.replaceChildren(errorNotice(error, busy(t('重试', 'Retry'), poll, 'sm')));
    }
  };
  return { holder, poll, stop };
}

async function newResearch(ctx, onStart) {
  const profile = ctx.profileId;
  // Plain form values for this unlocked profile only. Never keep a live
  // start callback, a consent decision, a reading or an old result here.
  if(ctx.state.researchDraft?.profile!==profile) ctx.state.researchDraft={profile,drafts:new Map(),manual:new Set()};
  const memory=ctx.state.researchDraft;
  const preset = select(PRESETS, { value: memory.preset??'multiomics_cross_modal', 'aria-label': t('分析类型', 'Analysis type') });
  const question = textarea({ rows: 3, 'aria-label': t('分析问题', 'Question'), placeholder: t('例如，最近几个月的活动量与静息心率是否一起变化？', 'For example, did activity and resting heart rate change together in recent months?') });
  const editor = textarea({ rows: 13, 'aria-label': 'research.md' });
  const help=h('p',{class:'lm-small lm-muted'});
  const advanced = h('details', { class: 'lm-research-advanced' },
    h('summary', {}, t('高级设置 · 编辑完整计划', 'Advanced · Edit full plan')),help,editor);
  const preview = h('div', { class: 'lm-research-preview', 'aria-live': 'polite' });
  const name = ctx.state.activeProfile?.displayName ?? t('当前档案', 'Current profile');
  const drafts=memory.drafts;
  const multi='multiomics_cross_modal';
  function explain() {
    help.hidden=current!==multi;
    help.textContent=(memory.manual.has(current)?t('已手动指定数据范围。', 'You set the data range manually.'):
      t('按指标名称预填，请核对数据范围。', 'Check the data range prefilled from measure names.'))+
      t('日期与调整设置只在“对照不同记录”中生效。', ' Dates and adjustments apply only to Compare records.');
  }
  function syncScope(front) {
    if(current!==multi || memory.manual.has(current))return front;
    const keys=metricHints(question.value,memory.vocabulary??[]);
    const labs=keys.filter(k=>/^\d+-\d$/.test(k));
    // Rewrite only the two slots in the factory-generated draft. No free
    // text goes into metadata, and a hand-edited plan always wins.
    return front.replace(/^  clinical_loinc: .*$/m,'  clinical_loinc: '+JSON.stringify(labs))
      .replace(/^  wearable_metrics: .*$/m,'  wearable_metrics: '+JSON.stringify(keys.filter(k=>!labs.includes(k))));
  }
  let current = '';
  let generation = 0;
  const live = () => preview.isConnected && profile === ctx.profileId;
  const invalidate = () => {
    generation++;
    preview.replaceChildren();
  };
  const splitPlan = text => /^([\s\S]*?\n---[ \t]*\r?\n)([\s\S]*)$/.exec(text);
  const readPlan = () => {
    const parts = splitPlan(editor.value);
    question.disabled = !parts;
    question.value = parts ? parts[2].replace(/^\s*## 研究目标\s*/, '').trim() : '';
  };
  question.addEventListener('input', () => {
    const parts = splitPlan(editor.value);
    if (parts) editor.value = syncScope(parts[1]) + '\n## 研究目标\n' + question.value;
    drafts.set(current,editor.value);
    delete memory.pair;
    invalidate();
  });
  editor.addEventListener('input', () => {
    memory.manual.add(current);
    drafts.set(current,editor.value);
    delete memory.pair;
    readPlan(); explain(); invalidate();
  });
  async function loadTemplate() {
    invalidate();
    if (current && !editor.disabled) drafts.set(current, editor.value);
    current = preset.value;
    memory.preset=current;
    editor.disabled = question.disabled = true;
    const key = generation;
    try {
      let md = drafts.get(current);
      if (md === undefined) {
        const loaded = await api.get(query('/research/template', { preset: current, mode: 'draft' }));
        if (key !== generation) return;
        md = loaded.researchMd;
        if(loaded.vocabulary)memory.vocabulary=loaded.vocabulary;
        drafts.set(current,md);
      }
      explain();
      editor.value = md;
      editor.disabled = false;
      advanced.open = false;
      readPlan();
    } catch (error) {
      if (key !== generation) return;
      current = '';
      editor.value = question.value = '';
      preview.replaceChildren(errorNotice(error), button(t('重新载入模板', 'Reload template'), loadTemplate, 'sm'));
    }
  }

  function openPairs(local) {
    const initial=memory.pair?.preset===current && memory.pair?.text===question.value?memory.pair.settings:undefined;
    return localPairs(local,ctx,question.value,{initial,onEdit:settings=>{
      if (live() && memory===ctx.state.researchDraft) memory.pair={preset:current,text:question.value,settings};
    }});
  }
  function manualPair() {
    invalidate();
    const local=h('div',{});
    preview.replaceChildren(local);
    void openPairs(local);
  }
  const inspectPlan = async () => {
    if (editor.disabled || !live()) return;
    invalidate();
    const key = generation;
    const plan = { profile_id: profile, research_md: editor.value };
    const result = await api.post('/research/preview', plan);
    if (!live() || key !== generation) return;
    if (!result.ok) {
      const missingGoal = result.errors.some(m=>m.includes('at least one goal'));
      const messages = missingGoal ? [t('先写下你想研究的问题。', 'Enter your question first.')] :
        result.errors.map(message => message.includes('clinical_loinc and/or wearable_metrics') ?
          t('未确认要用的指标。请在问题中写出指标名称，或在完整计划中编辑数据范围。', 'Enter the measure names in your question or edit the data range in the full plan.') : message);
      preview.replaceChildren(...messages.map(message => notice(message, 'warn')));
      if (missingGoal) question.focus();
      else { advanced.open = true; editor.focus(); }
      return;
    }
    if (result.profileId !== profile) return;
    const { readings, budget, scope, minPoints } = result;
    if (budget.maxLlmTokens>0) {
      advanced.open = true;
      preview.replaceChildren(notice(t('本机分析不调用模型。请将完整计划里的 max_llm_tokens 改为 0。', 'On-device analysis uses no model. Set max_llm_tokens to 0 in the full plan.'),'warn'));
      return;
    }
    const present = readings.filter(r => r.count >= minPoints).length;
    const notEnough = result.preset === 'multiomics_cross_modal' && !result.remaining && present < 2;
    const start = busy(t('确认运行', 'Confirm and run'), async () => {
      if (!live() || key !== generation || plan.research_md !== editor.value) return;
      try {
        const started = await api.post('/research/run', plan);
        if (live()) {
          invalidate();
          toast(t('已开始本机分析', 'On-device analysis started'), 'ok');
          onStart(started.runId);
        }
      } catch (error) {
        if (live() && key === generation) preview.append(errorNotice(error));
      }
    }, 'primary');
    const lines = [
      [t('分析方法', 'Method'), method(result.preset)],
      [t('计划上限', 'Limits'), budget.maxWallMinutes + t(' 分钟 · ', ' min · ') + budget.maxIterations + t(' 轮', ' rounds')],
      [t('记录要求', 'Required records'), readings.length ? t('每项至少 ', 'At least ') + minPoints + t(' 条记录，已达标 ', ' records per measure. Eligible measures: ') + present + t(' 项', ' measures') : null],
      [t('指定数据集', 'Selected datasets'), scope.omicsDatasets.join(t('、', ', ')) || (result.preset === 'literature_radar_sweep' ? t('按目标基因核对本档案的已索引记录', 'Check indexed records for target genes in this profile') : null)], [t('关注目标', 'Targets'), scope.targetGenes.join(t('、', ', '))],
      [t('控制变量', 'Control variables'), scope.confounders?.join(t('、', ', '))], [t('额外指令', 'Extra instructions'), scope.analysisPrompt],
    ];
    preview.replaceChildren(h('div', { class: 'lm-stack' },
      h('strong', {}, name + t(' · 已在本机检查，尚未运行', ' · Checked locally, ready for review')),
      kv(lines),
      readings.length ? h('details', {}, h('summary', {}, t('核对 ', 'Check ') + readings.length + t(' 项指标', ' measures') + (result.remaining ? t('，另有 ', ', plus ') + result.remaining + t(' 项未统计', ' not counted') : '')),
        kv(readings.map(r => [r.name, r.count + t(' 条', ' items')]))) : null,
      result.unresolved.length ? notice(t('未找到数据集 ', 'Dataset not found: ') + result.unresolved.join(t('、', ', ')) + t('，请核对完整计划中的数据范围。', '. Check the data range in the full plan.'), 'warn') : null,
      ...result.warnings.map(message => notice(message, 'warn')),
      notEnough ? notice([t('需要至少两项达标的指标。“其他检测”中的新增读数仅供本机查看。', 'At least two measures must meet the minimum. Additional readings under Other tests are for local review only.'), h('a', { href: '#vault' }, t('核对资料', 'Check records'))], 'warn') : null,
      result.preset === multi ? h('p', { class: 'lm-small' }, t('每隔 7 天比较一次时差，允许匹配相差 3 天以内的记录。要指定日期，请用“对照不同记录”。', 'Time lags are tested in 7-day steps. Dates up to 3 days apart may match. Use Compare records for specific days.')) : null,
      !notEnough && !result.unresolved.length ? h('div', {}, start) : null));
  };
  const inspect=busy(t('检查计划', 'Check plan'),()=>inspectPlan(),'primary');
  await loadTemplate();
  preset.addEventListener('change', loadTemplate);
  const section=h('section', { class: 'lm-task-research lm-stack' },
    h('div', { class: 'lm-row lm-row--between' }, h('h3', {}, t('新建分析 · ', 'New analysis · ') + name), preset),
    question, h('div', {class:'lm-row'},
      button(t('对照不同记录', 'Compare records'),manualPair,'sm'),
      h('span', {class:'lm-small lm-muted'},t('比较同一天或之后 1–7 天的记录。', 'Compare the same day or 1–7 days later.'))),
    advanced,
    h('div', { class: 'lm-row lm-row--between' }, h('span', { class: 'lm-small lm-muted' }, t('仅使用本机资料，确认后运行。锁定或切换档案后会清除草稿。', 'Uses local data after confirmation. Locking or switching profiles clears this draft.')), inspect), preview);
  // Restore only the editable controls after mount. The user decides when
  // to re-run. A stale template preview can never start a new task.
  if(memory.pair?.preset===current && memory.pair.text===question.value)
    requestAnimationFrame(()=>{if(live() && !preview.childElementCount && !editor.disabled && memory.pair?.text===question.value)manualPair();});
  return section;
}

async function runsList(ctx, onOpen) {
  const profile = ctx.profileId;
  const holder = h('div', {class:'lm-stack'}, await comparisonList(ctx));
  const running = new Set();
  if (profile !== ctx.profileId) return {holder, running};
  try {
    const { runs } = await api.get(query('/research/runs', { profile_id: profile }));
    for (const run of runs) if (run.status === 'running') running.add(run.runId);
    holder.append(
      card({
        title: t('分析任务', 'Analysis runs'),
        flush: true,
        body: runs.length
          ? table([t('标题', 'Title'), t('方法', 'Method'), t('状态', 'Status'), t('创建时间', 'Created'), ''], [...runs].reverse(), (run) => [
              run.title,
              method(run.pipelinePreset),
              badge(...(RUN_STATUS[run.status] ?? [run.status, 'muted'])),
              fmt.time(run.createdAt),
              button(t('查看', 'View'), () => onOpen(run.runId), 'sm'),
            ])
          : empty(t('当前档案还没有运行过分析。', 'No analysis runs for this profile yet.')),
      }),
    );
  } catch (error) {
    holder.append(errorNotice(error));
  }
  return {holder, running};
}

async function pgxPanel(ctx) {
  const holder = h('div', { class: 'lm-stack' });
  try {
    if (!ctx.services.omics) {
      holder.append(notice(t('当前无法读取基因与评分记录。', 'Genes and scores are currently unavailable.'), 'warn'));
      return holder;
    }
    const data = await api.get(query('/ui/omics/pgx', { profile_id: ctx.profileId }));
    const byGene = new Map();
    for (const v of data.variants) {
      const gene = v.geneSymbol || t('未知基因', 'Unknown gene');
      if (!byGene.has(gene)) byGene.set(gene, []);
      byGene.get(gene).push(v);
    }
    holder.append(
      card({
        title: t('用药相关基因', 'Medication-related genes'),
        sub: t(`${byGene.size} 个基因 · ${data.variants.length} 条已索引变异`, `${byGene.size} genes · ${data.variants.length} indexed variants`),
        body: byGene.size
          ? h('div', { class: 'lm-grid lm-grid--2' }, ...[...byGene].map(([gene, variants]) =>
              h('div', { class: 'lm-card' },
                h('div', { class: 'lm-card-head' }, h('h3', {}, gene), h('span', { class: 'lm-sub' }, t(`${variants.length} 条`, `${variants.length} variants`))),
                h('div', { class: 'lm-card-body lm-small' },
                  table([t('变异', 'Variant'), t('基因型', 'Genotype'), 'ClinVar', 'gnomAD AF', 'CADD'], variants.slice(0, 8), (v) => [v.rsid ?? `${v.chrom}:${v.pos} ${v.ref}>${v.alt}`, v.genotype, v.clinvarClnsig ?? '—', v.gnomadAfGlobal !== undefined && v.gnomadAfGlobal !== null ? fmt.num(v.gnomadAfGlobal, 4) : '—', v.caddPhred !== undefined && v.caddPhred !== null ? fmt.num(v.caddPhred, 1) : '—']),
                  variants[0]?.hgvsP ? h('div', { class: 'lm-muted' }, v0Hgvs(variants)) : null,
                ),
              ),
            ))
          : empty(t('当前档案没有这些基因的变异索引。', 'No indexed variants for these genes in this profile.')),
      }),
      card({
        title: t('多基因风险评分（PRS）', 'Polygenic risk scores (PRS)'),
        body: data.prs.length
          ? table([t('性状', 'Trait'), t('评分', 'Score'), t('量表 / 单位', 'Scale / unit')], data.prs, (p) => [p.featureLabel, p.numericValue !== undefined && p.numericValue !== null ? fmt.num(p.numericValue) : (p.categoricalValue ?? '—'), p.unitOrScale ?? '—'])
          : empty(t('当前档案没有评分记录。', 'No scores recorded for this profile.')),
      }),
      ...(data.starAlleles.length
        ? [card({
            title: t('星等位基因', 'Star alleles'),
            body: table([t('基因', 'Gene'), t('表型', 'Phenotype'), ''], data.starAlleles, (a) => [a.featureLabel, a.categoricalValue ?? fmt.num(a.numericValue), a.metadata?.phenotype ?? '—']),
          })]
        : []),
    );
  } catch (error) {
    holder.append(errorNotice(error));
  }
  return holder;
}

function v0Hgvs(variants) {
  return variants.map((v) => v.hgvsP).filter(Boolean).slice(0, 4).join(' · ');
}

async function nof1Panel(ctx) {
  const holder = h('div', { class: 'lm-stack' });
  const profile=ctx.profileId;
  const records=h('div');
  const title = input({ placeholder:t('实验标题', 'Experiment title'), 'aria-label':t('实验标题', 'Experiment title') });
  const phases=textarea({rows:2,'aria-label':t('干预日期区间', 'Intervention dates'),placeholder:'YYYY-MM-DD / YYYY-MM-DD'});
  const design = select(DESIGN.map((d) => [d, d]));
  const endpoints=select([['',t('请选择已记录的穿戴指标', 'Choose a recorded wearable measure')]],{'aria-label':t('实验穿戴指标', 'Wearable measure for the experiment')});
  const lab=input({placeholder:t('如 4548-4', 'e.g. 4548-4'),'aria-label':t('化验 LOINC', 'Lab LOINC')});
  const inventory=await api.get(query('/ui/wearables/inventory',{profile_id:profile})).catch(()=>null);
  for(const item of inventory?.channels??[]) {
    const label=inventory.vocabulary.find(m=>m.key===item.metric)?.name??item.metric;
    endpoints.append(h('option',{value:item.metric},label));
  }
  const draw = async () => {
    try {
      const { experiments } = await api.get(query('/research/experiments', { profile_id: ctx.profileId }));
      if(ctx.profileId!==profile)return;
      records.replaceChildren(
        card({
          title: t('个人对照实验', 'Personal experiment'),
          sub: t('按记录日期比较干预期与基线期', 'Compare intervention and baseline periods by date'),
          flush: true,
          body: experiments.length
            ? table([t('标题', 'Title'), t('设计', 'Design'), t('状态', 'Status'), t('主要终点', 'Primary outcome'), t('最近评估', 'Last assessment'), ''], [...experiments].reverse(), (e) => [
                e.title,
                e.designType,
                badge(e.status, e.status === 'active' ? 'ok' : 'muted'),
                Array.isArray(e.primaryEndpoints) ? e.primaryEndpoints.map((x) => (typeof x === 'object' ? (x.loinc ?? x.metric ?? JSON.stringify(x)) : String(x))).join(t('、', ', ')) : '—',
                e.latestBayesianSummary && (e.latestBayesianSummary.status==='error'||!e.latestBayesianSummary.convergence?.converged)
                  ? t('数据不足或未收敛', 'Insufficient data or no convergence') : e.latestBayesianSummary ? kv([[t('效应 Δ', 'Effect Δ'), fmt.num(e.latestBayesianSummary.effect?.deltaMean)], [t('P(效应>0)', 'P(effect>0)'), fmt.pct(e.latestBayesianSummary.effect?.probPositive, 1)], [t('收敛', 'Converged'), e.latestBayesianSummary.convergence?.converged ? t('是', 'Yes') : t('否', 'No')]]) : '—',
                h('div', { class: 'lm-row' }, busy(t('评估', 'Assess'), async () => {
                  try {
                    if(ctx.profileId!==profile)return;
                    const result=await api.post('/research/experiment',{experiment_id:e.experimentId});
                    toast(result.convergence?.converged?t('评估完成', 'Assessment complete'):t('估计尚未收敛，请勿解释效应。', 'Estimates have not converged. Do not interpret this effect.'),result.convergence?.converged?'ok':'warn');
                    draw();
                  } catch (error) {
                    toast(error.message, 'bad');
                  }
                }, 'sm')),
              ])
            : empty(t('还没有实验。', 'No experiments yet.')),
        }),
      );
    } catch (error) {
      records.replaceChildren(errorNotice(error));
    }
  };
  const create=busy(t('创建实验', 'Create experiment'),async()=>{
    if(ctx.profileId!==profile)return;
    const code=lab.value.trim();
    if(Boolean(code)===Boolean(endpoints.value))throw Error(t('请选择一个穿戴指标，或填写一项化验编码。', 'Choose one wearable measure or enter one lab code.'));
    if(code && !/^\d{1,7}-\d$/.test(code))throw Error(t('请检查化验 LOINC 编码。', 'Check the lab LOINC code.'));
    const windows=phases.value.split(/\r?\n/).map(s=>s.trim()).filter(Boolean).map(s=>{
      const m=/^(\d{4}-\d{2}-\d{2})\s*\/\s*(\d{4}-\d{2}-\d{2})$/.exec(s);
      if(!m)throw Error(t('每行用斜杠分开开始和结束日期。', 'Separate start and end dates with a slash on each line.'));
      return {start:m[1],end:m[2]};
    });
    if(!windows.length)throw Error(t('请填写实际干预日期。日常观察可用“手动记录”。', 'Enter actual intervention dates. Use Manual entries for everyday observations.'));
    const result=await api.post(query('/research/experiments',{profile_id:profile}),{
      title:title.value.trim()||'N-of-1',designType:design.value,primaryEndpoints:[code?{loinc:code}:{metric:endpoints.value}],intervention:{windows},
    });
    toast(t('已创建实验', 'Experiment created')+(result.power?t('，已完成设计估计。', '. Design estimate complete.'):''),'ok');
    title.value='';phases.value='';lab.value='';endpoints.value='';
    await draw();
  },'primary');
  holder.append(
    h('div',{class:'lm-row'},personalDaysButton(ctx),
      h('span',{class:'lm-small lm-muted'},t('记录自选指标、比较日常变化，无需设计实验。', 'Record your own values and compare daily changes without designing an experiment.'))),
    records,
    h('details',{class:'lm-history-evidence'},h('summary',{},t('新建个人对照实验', 'New personal experiment')),
      h('div',{class:'lm-stack'},
        field(t('标题', 'Title'),title),field(t('设计', 'Design'),design),
        h('div',{class:'lm-personal-fields'},field(t('穿戴指标', 'Wearable measure'),endpoints),field(t('或填写化验 LOINC', 'Or enter a lab LOINC'),lab)),
        field(t('干预日期区间', 'Intervention dates'),phases,t('每行一个时段，包含首尾，依次填写。所选指标其余的记录将作为基线。', 'Enter one period per line in order, including both dates. Other records for the same measure form the baseline.')),
        h('div',{},create))),
  );
  await draw();
  return holder;
}

async function radarPanel(ctx) {
  const { subscriptions } = await api.get(query('/ui/radar', { profile_id: ctx.profileId }));
  return card({
    title: t('文献订阅', 'Literature subscriptions'), sub: t('仅显示已有记录，尚未开放联网检索。', 'Existing records only. Online search is unavailable.'),
    body: subscriptions.length
      ? table([t('类型', 'Type'), t('关注对象', 'Target'), t('未读', 'Unread'), t('上次检查', 'Last checked')], subscriptions, s => [
          s.watchType, s.watchKey, s.unreadAlertsCount ? badge(String(s.unreadAlertsCount), 'warn') : '0', fmt.time(s.lastCheckedAt),
        ])
      : empty(t('当前档案没有文献订阅。', 'No literature subscriptions for this profile.')),
  });
}

export async function render(root, ctx) {
  root.append(h('h2', { class: 'lm-vault-title' }, t('分析记录', 'Saved analyses')));
  if (!ctx.services.research) {
    root.append(await comparisonList(ctx), notice(t('目前只能查看本机的对照记录。', 'Only local comparisons are available.'), 'warn'));
    return;
  }
  const params = new URLSearchParams(location.hash.split('?')[1] ?? '');
  const profile = ctx.profileId;
  const work = h('div', {});
  const lists = h('div', { class: 'lm-stack' });
  const history = h('div', { class: 'lm-stack' }, work, lists);
  const bodies = new Map();
  const sections = [
    ['runs', t('已有记录', 'History'), async () => { await refresh(); return history; }],
    ['plan', t('新建分析', 'New analysis'), () => newResearch(ctx, open)],
    ['self', t('个人实验', 'Experiments'), () => nof1Panel(ctx)],
    ['radar', t('文献订阅', 'Literature subscriptions'), () => radarPanel(ctx)],
    ['genes', t('基因与评分', 'Genes and scores'), () => pgxPanel(ctx)],
  ];
  const initial = params.get('run') ? 'runs' : sections.some(([id]) => id === params.get('tab')) ? params.get('tab') : 'runs';
  const strip = tabs(sections.map(([id, label]) => [id, label]), show, initial);
  const panels = h('div', { class: 'lm-research-panels' });
  root.append(h('section', { class: 'lm-data-tabs' }, strip.root, panels));
  let activeRun;
  ctx.onCleanup(() => activeRun?.stop());
  let revision = 0;
  let running = new Set();
  async function refresh() {
    const id = ++revision;
    const result = await runsList(ctx, open);
    if (id !== revision || !root.isConnected || profile !== ctx.profileId) return;
    running = result.running;
    lists.replaceChildren(result.holder);
  }
  async function show(active) {
    strip.set(active);
    for (const [id, body] of bodies) body.hidden = id !== active;
    if (bodies.has(active)) { if(active==='runs')await refresh(); return; }
    const panel = h('div', { role: 'tabpanel' }, t('正在载入…', 'Loading…'));
    bodies.set(active, panel);
    panels.append(panel);
    try {
      const content = await sections.find(([id]) => id === active)[2]();
      if (profile === ctx.profileId && root.isConnected) panel.replaceChildren(content);
    } catch (error) { panel.replaceChildren(errorNotice(error)); }
  }
  async function open(runId) {
    if (!root.isConnected || profile !== ctx.profileId) return;
    activeRun?.stop();
    // A run may finish between the list read and its first status check.
    const panel = activeRun = runPanel(ctx, runId, observedRunning => {
      if (observedRunning || running.has(runId)) void refresh();
    });
    if (!history.isConnected || history.parentElement.hidden) await show('runs');
    if (activeRun === panel && profile === ctx.profileId && work.isConnected) {
      work.replaceChildren(panel.holder);
      panel.poll();
      work.scrollIntoView({ block: 'start' });
    }
  }
  await show(initial);
  if (params.get('run') && root.isConnected) open(params.get('run'));
}
