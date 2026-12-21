import { WEARABLE_METRICS } from '@lifemesh/dsh-health-core/util/terminology';
import { useEffect, useState } from 'react';
import { link, useAction, usePortal } from '../hooks.tsx';
import { newDraft, DEIDENTIFICATION_PRESETS, FHIR_RESOURCE_TYPES, OMICS_SLICE_MODES, PROVENANCE_TIERS, SCENARIOS, demandIdOf, splitLines, type DemandDraft, type DraftHint } from '../lib/demands.ts';
import type { OmicsProbeClause, Stage2Criterion } from '@lifemesh/dsh-health-core/contracts';
import { Badge, Button, Card, Empty, ErrorBox, Field, JsonView, Notice, Select, Tabs, TextArea, TextInput, Toggle } from '../components/ui.tsx';

type Patch = Partial<DemandDraft>;

export function DraftPage({ draftId }: { draftId: string }) {
  const { portal, state } = usePortal();
  const stored = state.drafts[draftId];
  const [draft, setDraft] = useState<DemandDraft | undefined>(stored);
  const [tab, setTab] = useState('basic');
  useEffect(() => setDraft(stored), [stored]);
  const save = useAction(async (value: DemandDraft) => portal.saveDraft(value));
  const compile = useAction(async () => {
    if (!draft) return undefined;
    await portal.saveDraft(draft);
    return portal.compile(draft.id);
  });
  const submit = useAction(async () => {
    if (!draft) return undefined;
    await portal.saveDraft(draft);
    return portal.submitDraft(draft.id);
  });

  if (!draft) {
    return (
      <Notice tone="bad">
        草稿不存在。<a href={link('/demands')}>返回需求列表</a>
      </Notice>
    );
  }
  const scenario = SCENARIOS.find((item) => item.value === draft.scenarioType)!;
  const change = (partial: Patch): void => {
    const scenario = partial.scenarioType;
    if (scenario && scenario !== draft.scenarioType) {
      // A previous scenario's preset must not silently become the next data request.
      const defaults = newDraft(scenario);
      const switchScope = window.confirm('切换场景会重置所请求的数据范围和同步周期。标题与入排标准将保留。继续切换吗？');
      if (!switchScope) return;
      partial = { ...partial, fhirResourceTypes: defaults.fhirResourceTypes, wearableMetrics: [],
        omicsSliceMode: defaults.omicsSliceMode, omicsRegions: '', omicsFeatureDomains: '',
        deidentificationPreset: defaults.deidentificationPreset, retentionDays: defaults.retentionDays,
        longitudinalIntervalDays: defaults.longitudinalIntervalDays, longitudinalTotalDays: defaults.longitudinalTotalDays };
    }
    setDraft((current) => (current ? { ...current, ...partial } : current));
  };
  const hints = portal.hintsOf(draft);
  const errors = hints.filter((hint) => hint.level === 'error');
  const manifest = portal.manifestOf(draft);
  const submission = state.submissions[manifest.demand_id];

  return (
    <div className="stack">
      <div className="page-head">
        <div>
          <h1>{draft.titleEn.trim() || '新需求'}</h1>
          <p>
            {scenario.label} · <code>{manifest.demand_id}</code> · {submission ? `已提交（${submission.status}）` : '尚未提交'}
          </p>
        </div>
        <div className="page-head__actions">
          <Button onClick={() => void save.run(draft)} busy={save.running}>
            保存草稿
          </Button>
          {errors.length > 0 && tab !== 'review' && (
            <Button kind="ghost" onClick={() => setTab('review')}>{errors.length} 项待完善</Button>
          )}
          <Button kind="primary" onClick={() => void submit.run()} busy={submit.running} disabled={errors.length > 0}>
            提交审查
          </Button>
        </div>
      </div>
      <ErrorBox error={save.error} />
      <ErrorBox error={submit.error} />
      {submission && (
        <Notice tone={submission.status === 'published' ? 'ok' : 'info'}>
          这条需求已提交，当前状态：{submission.status}
          {submission.idempotent ? '（中继已有相同内容，幂等重放）' : ''}。<a href={link(`/demand/${encodeURIComponent(submission.demandId)}`)}>查看风控报告与看板</a>
        </Notice>
      )}

      <Tabs
        tabs={[
          { id: 'basic', label: '基本信息' },
          { id: 'eligibility', label: '入排标准与编译器' },
          { id: 'data', label: '数据范围' },
          { id: 'value', label: '价值与激励' },
          { id: 'review', label: `检查并提交${errors.length ? `（${errors.length} 项待修正）` : ''}` },
        ]}
        active={tab}
        onChange={setTab}
      />

      {tab === 'basic' && <BasicTab draft={draft} change={change} />}
      {tab === 'eligibility' && <EligibilityTab draft={draft} change={change} compile={compile} />}
      {tab === 'data' && <DataTab draft={draft} change={change} />}
      {tab === 'value' && <ValueTab draft={draft} change={change} />}
      {tab === 'review' && (
        <div className="stack">
          <Card title="提交前检查" subtitle="与中继的 SCHEMA / R1 / R2 / R4 规则同源；标红的项会阻止提交">
            <Hints hints={hints} />
            {errors.length === 0 && <Notice tone="ok">没有阻止提交的问题。提交后中继会依次运行 SCHEMA → R1 → R3 → R2 → R5 → R4 → R6。</Notice>}
          </Card>
          <Card title="将要签名的 Demand Manifest" subtitle="机构 did:key 签名覆盖这份清单的规范化 JSON">
            <JsonView value={manifest} />
          </Card>
        </div>
      )}
    </div>
  );
}

function Hints({ hints }: { hints: DraftHint[] }) {
  if (!hints.length) return <Empty>没有任何提示。</Empty>;
  return (
    <div className="stack" style={{ gap: 8 }}>
      {hints.map((hint, index) => (
        <Notice key={index} tone={hint.level === 'error' ? 'bad' : 'warn'}>
          <strong>{hint.level === 'error' ? '需修正' : '提示'}</strong>：{hint.text}
        </Notice>
      ))}
    </div>
  );
}

function BasicTab({ draft, change }: { draft: DemandDraft; change: (patch: Patch) => void }) {
  return (
    <Card title="基本信息">
      <div className="grid-2">
        <Field label="场景" hint={SCENARIOS.find((item) => item.value === draft.scenarioType)?.description}>
          <Select value={draft.scenarioType} onChange={(event) => change({ scenarioType: event.target.value as DemandDraft['scenarioType'] })}>
            {SCENARIOS.map((item) => (
              <option key={item.value} value={item.value}>
                {item.label}
              </option>
            ))}
          </Select>
        </Field>
        <Field label="需求 ID 片段" hint={`完整 ID：${demandIdOf(draft.slug, new Date().getUTCFullYear())}`}>
          <TextInput className="input--mono" value={draft.slug} onChange={(event) => change({ slug: event.target.value })} />
        </Field>
        <Field label="标题（英文）">
          <TextInput value={draft.titleEn} onChange={(event) => change({ titleEn: event.target.value })} placeholder="Multi-centre EGFR cohort multi-omics study" />
        </Field>
        <Field label="标题（中文，可选）">
          <TextInput value={draft.titleZh} onChange={(event) => change({ titleZh: event.target.value })} placeholder="多中心 EGFR 队列多组学研究" />
        </Field>
        <Field label="注册号" hint={draft.scenarioType === 'A_trial' ? '场景 A 必填；中继会在线核对招募状态' : '仅机构自己开展的试验需要'}>
          <TextInput value={draft.registryId} onChange={(event) => change({ registryId: event.target.value })} placeholder="NCT04966663 / ChiCTR2000123456" />
        </Field>
        <Field label="有效期至" hint="到期后不再向插件广播">
          <TextInput type="date" value={draft.expiresOn} onChange={(event) => change({ expiresOn: event.target.value })} />
        </Field>
      </div>
      <Field label="摘要（Markdown）" hint="写给插件用户看：研究目的、数据用途、对参与者的价值">
        <TextArea value={draft.summary} onChange={(event) => change({ summary: event.target.value })} />
      </Field>
      <Field label="最低来源可信等级" hint="低于此等级的档案不会进入匹配">
        <Select value={draft.minProvenanceTier} onChange={(event) => change({ minProvenanceTier: event.target.value as DemandDraft['minProvenanceTier'] })}>
          {PROVENANCE_TIERS.map((tier) => (
            <option key={tier.value} value={tier.value}>
              {tier.label}
            </option>
          ))}
        </Select>
      </Field>
      <Field label="交付方式">
        <Select value={draft.deliveryMode} onChange={(event) => change({ deliveryMode: event.target.value as DemandDraft['deliveryMode'] })}>
          <option value="fully_remote_global">完全远程 · 全球</option>
          <option value="hybrid_sites">混合：远程 + 指定站点</option>
          <option value="onsite_preferred">优先线下站点</option>
        </Select>
      </Field>
      {(draft.deliveryMode === 'hybrid_sites' || draft.deliveryMode === 'onsite_preferred') && (
        <Field label="站点" hint="每行一个：城市,国家代码（ISO 3166-1 alpha-2），例如 Shanghai,CN">
          <TextArea className="input--short" value={draft.sites.map((site) => `${site.city},${site.country_iso2}`).join('\n')} onChange={(event) => change({ sites: splitLines(event.target.value).map((line) => { const [city = '', country = ''] = line.split(',').map((part) => part.trim()); return { city, country_iso2: country.toUpperCase() }; }) })} />
        </Field>
      )}
    </Card>
  );
}

function EligibilityTab({ draft, change, compile }: { draft: DemandDraft; change: (patch: Patch) => void; compile: { run: () => Promise<unknown>; running: boolean; error?: string } }) {
  const compiled = draft.compiled;
  const stage2 = draft.stage2.length ? draft.stage2 : (compiled?.answer.stage2_llm_criteria ?? []);
  const probes = draft.probes.length ? draft.probes : ((compiled?.answer.stage1_omics_probes.clauses ?? []) as unknown as OmicsProbeClause[]);
  const statementNames = compiled ? (((compiled.answer.stage1_cql_elm as { library?: { statements?: { def?: Array<{ name: string }> } } }).library?.statements?.def ?? []).map((statement) => statement.name)) : [];
  return (
    <div className="stack">
      <Card
        title="入排标准 → HL7 CQL/ELM + 多组学探针"
        subtitle="中继的编译器是确定性的（词典驱动，无模型参与），所以同一段文字总是编译出同一份 ELM；它的审计结果会原样显示"
        actions={
          <>
            <Button onClick={() => void compile.run()} busy={compile.running}>编译</Button>
          </>
        }
      >
        <Field label="入排标准（自然语言）" hint="用「纳入标准 / Inclusion Criteria」「排除标准 / Exclusion Criteria」分段，每条一行">
          <TextArea value={draft.eligibilityText} onChange={(event) => change({ eligibilityText: event.target.value })} className="input--tall" />
        </Field>
        <ErrorBox error={compile.error} />
        {compiled && (
          <>
            <Notice tone={compiled.sourceText !== draft.eligibilityText ? 'warn' : 'info'}>
              {compiled.sourceText !== draft.eligibilityText ? '文本在编译后又改过：请重新编译，否则提交的是上一版编译结果。' : `编译于 ${new Date(compiled.compiledAt).toLocaleString('zh-CN', { hour12: false })}`}
            </Notice>
            <KeyGridLike
              entries={[
                ['第一阶段 CQL 语句', statementNames.join(' · ') || '（无）'],
                ['审计 · 拒绝', compiled.answer.audit.rejected.length ? compiled.answer.audit.rejected.join('；') : '无'],
                ['审计 · 人工确认', compiled.answer.audit.manual.length ? compiled.answer.audit.manual.join('；') : '无'],
                ['编译器警告', compiled.answer.warnings.length ? compiled.answer.warnings.join('；') : '无'],
                ['未结构化的句子', compiled.answer.unparsed.length ? `${compiled.answer.unparsed.length} 句（只保留在第二阶段语义条款里）` : '无'],
              ]}
            />
          </>
        )}
      </Card>

      <Card title="第一阶段 · 多组学探针" subtitle="在本地对组学切片求值；R3 会拒绝 3 个以上非连锁罕见位点的组合">
        <ProbeTable probes={probes} onChange={(next) => change({ probes: next })} />
      </Card>
      <Card title="第二阶段 · 语义条款" subtitle="由插件的 LLM 在本地对照病历逐条判定；weight 0.1–1">
        <CriteriaTable criteria={stage2} onChange={(next) => change({ stage2: next })} />
      </Card>
    </div>
  );
}

function KeyGridLike({ entries }: { entries: Array<[string, string]> }) {
  return (
    <dl className="keygrid">
      {entries.map(([key, value]) => (
        <div key={key} className="keygrid__row">
          <dt>{key}</dt>
          <dd>{value}</dd>
        </div>
      ))}
    </dl>
  );
}

const PROBE_TYPES: OmicsProbeClause['probe_type'][] = ['modality_exists', 'variant_exact', 'gene_pathogenic', 'region_coverage', 'quantitative_feature_range', 'pgx_phenotype', 'hla_allele'];

function ProbeTable({ probes, onChange }: { probes: OmicsProbeClause[]; onChange: (next: OmicsProbeClause[]) => void }) {
  const patch = (index: number, partial: Partial<OmicsProbeClause>) => onChange(probes.map((probe, at) => (at === index ? { ...probe, ...partial } : probe)));
  return (
    <>
      {probes.length === 0 && <Empty>没有探针。编译器识别到基因 / 位点条件时会自动添加。</Empty>}
      {probes.map((probe, index) => (
        <div key={index} className="row" style={{ alignItems: 'flex-start' }}>
          <div className="row__main" style={{ display: 'grid', gridTemplateColumns: '170px 1fr 1fr', gap: 8 }}>
            <Select value={probe.probe_type} onChange={(event) => patch(index, { probe_type: event.target.value as OmicsProbeClause['probe_type'] })} aria-label="探针类型">
              {PROBE_TYPES.map((type) => (
                <option key={type} value={type}>
                  {type}
                </option>
              ))}
            </Select>
            <TextInput value={probe.gene_symbol ?? ''} onChange={(event) => patch(index, { gene_symbol: event.target.value || undefined })} placeholder="gene_symbol，如 EGFR" aria-label="基因" />
            <TextInput value={probe.rsid ?? probe.hgvs_p_list?.join(',') ?? probe.feature_id ?? ''} onChange={(event) => patch(index, probe.probe_type === 'variant_exact' ? { hgvs_p_list: splitLines(event.target.value) } : { rsid: event.target.value || undefined })} placeholder="rsid 或 HGVS.p" aria-label="位点" />
          </div>
          <Button kind="ghost" onClick={() => onChange(probes.filter((_, at) => at !== index))}>
            删除
          </Button>
        </div>
      ))}
      <Button onClick={() => onChange([...probes, { probe_id: '', probe_type: 'gene_pathogenic', gene_symbol: '' }])}>添加探针</Button>
    </>
  );
}

function CriteriaTable({ criteria, onChange }: { criteria: Stage2Criterion[]; onChange: (next: Stage2Criterion[]) => void }) {
  const patch = (index: number, partial: Partial<Stage2Criterion>) => onChange(criteria.map((criterion, at) => (at === index ? { ...criterion, ...partial } : criterion)));
  return (
    <>
      {criteria.length === 0 && <Empty>没有条款。先在上方编译，或手动添加。</Empty>}
      {criteria.map((criterion, index) => (
        <div key={index} className="row" style={{ alignItems: 'flex-start' }}>
          <div className="row__main" style={{ display: 'grid', gridTemplateColumns: '100px 1fr 70px', gap: 8 }}>
            <Select value={criterion.type} onChange={(event) => patch(index, { type: event.target.value as Stage2Criterion['type'] })} aria-label="条款类型">
              <option value="inclusion">纳入</option>
              <option value="exclusion">排除</option>
            </Select>
            <TextInput value={criterion.text} onChange={(event) => patch(index, { text: event.target.value })} aria-label="条款文本" />
            <TextInput type="number" min={0.1} max={1} step={0.1} value={criterion.weight} onChange={(event) => patch(index, { weight: Number(event.target.value) })} aria-label="权重" />
          </div>
          <Button kind="ghost" onClick={() => onChange(criteria.filter((_, at) => at !== index))}>
            删除
          </Button>
        </div>
      ))}
      <Button onClick={() => onChange([...criteria, { criterion_id: '', type: 'inclusion', text: '', weight: 1, mandatory: true }])}>添加条款</Button>
    </>
  );
}

function DataTab({ draft, change }: { draft: DemandDraft; change: (patch: Patch) => void }) {
  const metrics = draft.wearableMetrics ?? [];
  const toggleType = (type: string, on: boolean) => change({ fhirResourceTypes: on ? [...draft.fhirResourceTypes, type] : draft.fhirResourceTypes.filter((item) => item !== type) });
  return (
    <Card title="请求的数据范围" subtitle="R2 数据最小化：只索要研究真正需要的">
      {draft.scenarioType === 'C_longitudinal' && (
        <div className="scope-picker">
          <h3>穿戴指标 · 已选 {metrics.length} 项</h3>
          <p>只请求勾选的每日汇总。新增检测定义不会自动加入授权，修改申请范围需要参与者重新确认。</p>
          <div className="checks">
            {WEARABLE_METRICS.map(({ metricType, zh }) => (
              <label key={metricType}>
                <input type="checkbox" checked={metrics.includes(metricType)}
                  onChange={(event) => change({ wearableMetrics: event.target.checked ? [...metrics, metricType] : metrics.filter(id => id !== metricType) })} />
                {zh}
              </label>
            ))}
          </div>
          <p role="status">{metrics.length ? '所选指标为' + WEARABLE_METRICS.filter(m => metrics.includes(m.metricType)).map(m => m.zh).join('、') : '尚未选择穿戴指标'}
            {draft.fhirResourceTypes.length === 0 ? '，不附带病历。' : '，另请求 ' + draft.fhirResourceTypes.length + ' 类病历。'}</p>
        </div>
      )}
      <Field label="FHIR 资源类型">
        <div className="checks">
          {FHIR_RESOURCE_TYPES.map((type) => (
            <label key={type}>
              <input type="checkbox" checked={draft.fhirResourceTypes.includes(type)} onChange={(event) => toggleType(type, event.target.checked)} />
              {type}
            </label>
          ))}
        </div>
      </Field>
      <div className="grid-2">
        <Field label="脱敏预设">
          <Select value={draft.deidentificationPreset} onChange={(event) => change({ deidentificationPreset: event.target.value as DemandDraft['deidentificationPreset'] })}>
            {DEIDENTIFICATION_PRESETS.filter((preset) => preset.scenarios.includes(draft.scenarioType)).map((preset) => (
              <option key={preset.value} value={preset.value}>
                {preset.label}
              </option>
            ))}
          </Select>
        </Field>
        <Field label="保留天数">
          <TextInput type="number" min={1} max={3650} value={draft.retentionDays} onChange={(event) => change({ retentionDays: Number(event.target.value) })} />
        </Field>
        <Field label="组学切片模式">
          <Select value={draft.omicsSliceMode} onChange={(event) => change({ omicsSliceMode: event.target.value as DemandDraft['omicsSliceMode'] })}>
            {OMICS_SLICE_MODES.map((mode) => (
              <option key={mode.value} value={mode.value}>
                {mode.label}
              </option>
            ))}
          </Select>
        </Field>
      </div>
      {draft.omicsSliceMode === 'targeted_vcf_regions' && (
        <Field label="GRCh38 区段" hint="每行一个 chrN:start-end；总跨度 ≤ 50 Mb">
          <TextArea className="input--short input--mono" value={draft.omicsRegions} onChange={(event) => change({ omicsRegions: event.target.value })} placeholder="chr7:55019017-55211628" />
        </Field>
      )}
      {draft.omicsSliceMode === 'quantitative_features_only' && (
        <Field label="特征域" hint="每行一个，如 rna_expression、protein_abundance、rna_pathway_score">
          <TextArea className="input--short input--mono" value={draft.omicsFeatureDomains} onChange={(event) => change({ omicsFeatureDomains: event.target.value })} />
        </Field>
      )}
      {draft.scenarioType === 'C_longitudinal' && (
        <div className="grid-2">
          <Field label="同步周期（天）">
            <TextInput type="number" min={1} value={draft.longitudinalIntervalDays ?? ''} onChange={(event) => change({ longitudinalIntervalDays: Number(event.target.value) || undefined })} />
          </Field>
          <Field label="总时长（天）">
            <TextInput type="number" min={1} value={draft.longitudinalTotalDays ?? ''} onChange={(event) => change({ longitudinalTotalDays: Number(event.target.value) || undefined })} />
          </Field>
        </div>
      )}
      {draft.scenarioType === 'D_compute' && (
        <>
          <Field label="分析脚本（Python）" hint="在用户设备的数据旁运行：禁止网络、进程、动态代码；输出 ≤ 上限且只含数值与短标签">
            <TextArea className="input--mono input--tall" value={draft.computeScript} onChange={(event) => change({ computeScript: event.target.value })} placeholder={'import pandas as pd\ndef run(ctx):\n    df = ctx.observations()\n    return {"mean": float(df["value"].mean())}\n'} />
          </Field>
          <div className="grid-2">
            <Field label="最大输出字节数" hint="≤ 65536">
              <TextInput type="number" min={1} max={65536} value={draft.computeMaxOutputBytes} onChange={(event) => change({ computeMaxOutputBytes: Number(event.target.value) })} />
            </Field>
            <Field label="差分隐私裁剪界" hint="单条记录的变化引起的输出移动上限">
              <TextInput type="number" min={0} step={0.1} value={draft.dpClipBound} onChange={(event) => change({ dpClipBound: Number(event.target.value) })} />
            </Field>
          </div>
        </>
      )}
    </Card>
  );
}

function ValueTab({ draft, change }: { draft: DemandDraft; change: (patch: Patch) => void }) {
  return (
    <>
      <Card title="价值主张">
        <Field label="临床 / 科研价值摘要">
          <TextArea className="input--short" value={draft.clinicalBenefit} onChange={(event) => change({ clinicalBenefit: event.target.value })} placeholder="Feasibility of a real-world EGFR cohort; participants receive a free third-phase trial green channel" />
        </Field>
        <div style={{ marginBottom: 14 }}>
          <Toggle checked={draft.incentiveEnabled} onChange={(checked) => change({ incentiveEnabled: checked })} label="提供经济激励（需要先在中继锁定托管资金）" />
        </div>
        {draft.incentiveEnabled && (
          <div className="grid-2">
            <Field label="单人金额（美元）">
              <TextInput type="number" min={1} value={draft.perParticipantUsdCents === undefined ? '' : draft.perParticipantUsdCents / 100} onChange={(event) => change({ perParticipantUsdCents: Math.round(Number(event.target.value) * 100) })} />
            </Field>
            <Field label="资助人数">
              <TextInput type="number" min={1} value={draft.maxParticipantsFunded ?? ''} onChange={(event) => change({ maxParticipantsFunded: Number(event.target.value) || undefined })} />
            </Field>
            <Field label="托管承诺 ID" hint="在需求详情页「锁定托管」后由中继生成；需覆盖 1.25 × 单人金额 × 人数（含 25% 平台服务费）">
              <TextInput className="input--mono" value={draft.escrowCommitmentId} onChange={(event) => change({ escrowCommitmentId: event.target.value })} placeholder="esc_2026_…" />
            </Field>
          </div>
        )}
        <div style={{ marginBottom: 14 }}>
          <Toggle checked={draft.returnPromised} onChange={(checked) => change({ returnPromised: checked })} label="承诺回流个体化科研报告（通过同一密信箱、用客户端回执公钥加密）" />
        </div>
        {draft.returnPromised && (
          <div className="grid-2">
            <Field label="回流报告说明">
              <TextInput value={draft.returnDescription} onChange={(event) => change({ returnDescription: event.target.value })} />
            </Field>
            <Field label="预计天数">
              <TextInput type="number" min={1} value={draft.returnEstimatedDays ?? ''} onChange={(event) => change({ returnEstimatedDays: Number(event.target.value) || undefined })} />
            </Field>
          </div>
        )}
      </Card>
      <Card title="匿名计数端点" subtitle="命中位经 Privacy Pass → Prio3 分片 → DAP 聚合 → OpenDP 加噪后才回到看板">
        <div className="grid-2">
          <Field label="DAP 任务 ID">
            <TextInput className="input--mono" value={draft.dapTaskId} onChange={(event) => change({ dapTaskId: event.target.value })} />
          </Field>
          <Field label="Privacy Pass 签发者 key id">
            <TextInput className="input--mono" value={draft.privacyPassIssuerKeyId} onChange={(event) => change({ privacyPassIssuerKeyId: event.target.value })} />
          </Field>
          <Field label="DAP Leader">
            <TextInput className="input--mono" value={draft.dapLeaderUrl} onChange={(event) => change({ dapLeaderUrl: event.target.value })} />
          </Field>
          <Field label="DAP Helper">
            <TextInput className="input--mono" value={draft.dapHelperUrl} onChange={(event) => change({ dapHelperUrl: event.target.value })} />
          </Field>
        </div>
      </Card>
    </>
  );
}
