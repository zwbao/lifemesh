import { useEffect, useState } from 'react';
import { link, navigate, useAction, useLoaded, usePortal } from '../hooks.tsx';
import { FINAL_LABEL, SUBMISSION_STATUS, formatDateTime, formatUsd, shortDid } from '../lib/formats.ts';
import { ReviewCard } from '../components/review.tsx';
import { Badge, Button, Card, Collapsible, Empty, ErrorBox, Field, JsonView, KeyGrid, Markdown, Mono, Notice, Tabs, TextInput } from '../components/ui.tsx';
import type { FeasibilityView } from '../lib/feasibility.ts';

export function DemandDetailPage({ demandId }: { demandId: string }) {
  const { portal, state } = usePortal();
  const entry = state.submissions[demandId];
  const [tab, setTab] = useState('overview');
  const refresh = useAction(() => portal.refreshSubmission(demandId));
  const revoke = useAction(async () => portal.revoke(demandId));
  const [depositUsd, setDepositUsd] = useState('');
  const deposit = useAction(async () => {
    const manifest = entry?.manifest ?? portal.snapshot.submissions[demandId]?.manifest;
    const incentive = manifest?.value_proposition.economic_incentive;
    const commitment = incentive?.escrow_commitment_id ?? '';
    if (!commitment) throw new Error('这条需求没有托管承诺 ID');
    const cents = Math.round(Number(depositUsd) * 100);
    if (!(cents > 0)) throw new Error('请输入入金金额');
    return portal.client.depositEscrow(commitment, cents);
  });
  useEffect(() => {
    if (!entry) void refresh.run();
  }, [entry, refresh.run]);

  if (!entry) {
    return (
      <Notice tone="bad">
        本地没有这条需求的记录。<a href={link('/demands')}>返回</a>
      </Notice>
    );
  }
  const manifest = entry.manifest;
  const status = SUBMISSION_STATUS[entry.status];
  const draft = entry.draftId ? state.drafts[entry.draftId] : undefined;
  const incentive = manifest?.value_proposition.economic_incentive;

  return (
    <div className="stack">
      <div className="page-head">
        <div>
          <h1>{entry.title || demandId}</h1>
          <p>
            <Mono>{demandId}</Mono> · <Badge tone={entry.status === 'error' ? 'bad' : (status?.tone ?? 'neutral')}>{entry.status === 'error' ? '提交失败' : (status?.label ?? entry.status)}</Badge> · 更新于 {formatDateTime(entry.updatedAt)}
          </p>
        </div>
        <div className="page-head__actions">
          <Button onClick={() => void refresh.run()} busy={refresh.running}>
            刷新
          </Button>
          {draft && entry.status !== 'published' && (
            <Button onClick={() => navigate(`/draft/${draft.id}`)} kind="primary">
              编辑并重新提交
            </Button>
          )}
          {entry.status === 'published' && (
            <>
              <a className="btn btn--secondary" href={link(`/mailbox/${encodeURIComponent(demandId)}`)}>
                密信箱
              </a>
              <Button kind="danger" onClick={() => void revoke.run()} busy={revoke.running}>
                撤销
              </Button>
            </>
          )}
        </div>
      </div>
      <ErrorBox error={refresh.error} />
      <ErrorBox error={revoke.error} />
      {entry.error && <Notice tone="bad">提交失败：{entry.error}</Notice>}

      <Tabs
        tabs={[
          { id: 'overview', label: '概览' },
          { id: 'review', label: '风控报告' },
          { id: 'feasibility', label: '可行性看板' },
          { id: 'manifest', label: '清单' },
          { id: 'log', label: '日志验证' },
        ]}
        active={tab}
        onChange={setTab}
      />

      {tab === 'overview' && (
        <div className="grid-2">
          <Card title="需求">
            {manifest ? (
              <>
                <KeyGrid
                  entries={[
                    ['场景', manifest.scenario_type],
                    ['发布者', `${manifest.publisher.org_name}（${shortDid(manifest.publisher.org_id)}）`],
                    ['注册号', manifest.publisher.registry_id ?? '—'],
                    ['有效期至', formatDateTime(manifest.expires_at)],
                    ['最低可信等级', manifest.min_provenance_tier],
                    ['交付方式', manifest.location_preference?.delivery_mode ?? '—'],
                    ['FHIR 资源', manifest.requested_data_schema.fhir_resource_types.join(', ')],
                    ['脱敏预设', manifest.requested_data_schema.deidentification_preset],
                    ['组学切片', manifest.requested_data_schema.omics_slice_spec?.mode ?? 'none'],
                    ['经济激励', manifest.value_proposition.economic_incentive.enabled ? `${formatUsd(manifest.value_proposition.economic_incentive.per_participant_usd_cents)} / 人 × ${manifest.value_proposition.economic_incentive.max_participants_funded ?? '?'} 人` : '不提供'],
                    ['回流报告', manifest.value_proposition.return_of_results.promised ? `承诺（约 ${manifest.value_proposition.return_of_results.estimated_days ?? '?'} 天）` : '不承诺'],
                  ]}
                />
                <div style={{ marginTop: 12 }}>
                  <Markdown>{manifest.summary_markdown.en}</Markdown>
                </div>
              </>
            ) : (
              <Notice tone="info">清单在发布后由中继签名返回；被拒 / 退回的需求可在「编辑并重新提交」里查看草稿。</Notice>
            )}
          </Card>
          <Card title="状态" subtitle={entry.review ? FINAL_LABEL[entry.review.final] ?? entry.review.final : ''}>
            {entry.status === 'suspended' && (
              <>
                <Notice tone="warn">托管资金不足：中继挂起了这条需求，在托管补足前不会向任何插件广播。</Notice>
                <Field label="入金金额（美元）" hint={`需要 ≥ ${formatUsd(incentive?.per_participant_usd_cents)} × ${incentive?.max_participants_funded ?? '?'} × 1.25 = ${formatUsd((incentive?.per_participant_usd_cents ?? 0) * (incentive?.max_participants_funded ?? 0) * 1.25)}`}>
                  <TextInput type="number" min={1} value={depositUsd} onChange={(event) => setDepositUsd(event.target.value)} />
                </Field>
                <ErrorBox error={deposit.error} />
                <Button kind="primary" onClick={() => void deposit.run()} busy={deposit.running}>
                  锁定托管
                </Button>
              </>
            )}
            {entry.status === 'pending_review' && <Notice tone="info">全部自动审查已通过（或仅需人工确认）。{state.settings.kybStatus === 'pending' ? '机构 KYB 尚在人工审核。' : '等待中继管理员复核；通过后进入签名与透明日志。'}</Notice>}
            {entry.status === 'published' && (
              <>
                <Notice tone="ok">已签名写入透明日志，全球插件可通过增量同步拿到这条需求。</Notice>
                <a className="btn btn--primary" href={link(`/mailbox/${encodeURIComponent(demandId)}`)}>
                  打开密信箱
                </a>
              </>
            )}
            {(entry.status === 'rejected' || entry.status === 'returned' || entry.status === 'frozen') && draft && (
              <Notice tone="bad">
                这条需求没有发布。按「风控报告」里的理由修改后，可以用同一个需求 ID 重新提交，历次审查记录都会保留。
              </Notice>
            )}
          </Card>
        </div>
      )}
      {tab === 'review' && <ReviewCard review={entry.review} />}
      {tab === 'feasibility' && entry.status === 'published' && <FeasibilityPanel demandId={demandId} />}
      {tab === 'feasibility' && entry.status !== 'published' && <Notice tone="info">只有已发布的需求才会收到匿名计数。</Notice>}
      {tab === 'manifest' && (
        <Card title="Demand Manifest" subtitle={manifest ? '中继签名后的版本：含透明日志包含证明与平台签名' : '草稿版本（未签名）'} flush>
          <JsonView value={manifest ?? (draft ? portal.manifestOf(draft) : null)} />
        </Card>
      )}
      {tab === 'log' && entry.status === 'published' && manifest && <LogProof demandId={demandId} />}
      {tab === 'log' && entry.status !== 'published' && <Notice tone="info">发布后这里会显示包含证明与一致性证明的验证结果。</Notice>}
    </div>
  );
}

function FeasibilityPanel({ demandId }: { demandId: string }) {
  const { portal } = usePortal();
  const { value, error, loading, reload } = useLoaded(() => portal.feasibility(demandId), [portal, demandId]);
  useEffect(() => {
    const timer = setInterval(() => reload(), 60_000);
    return () => clearInterval(timer);
  }, [reload]);
  const view: FeasibilityView | undefined = value;
  return (
    <Card
      title="匿名可行性看板"
      subtitle="每 60 秒刷新。数字来自 Prio3 聚合 + OpenDP 加噪，再经 k-匿名硬阈值；中继和机构都拿不到个体命中位"
      actions={<Button onClick={reload}>立即刷新</Button>}
    >
      <ErrorBox error={error} />
      {loading && !view && <Empty>读取中…</Empty>}
      {view && (
        <>
          <div className="hero">
            <div className={view.state === 'estimate' ? 'hero__number' : 'hero__caption'} style={view.state === 'pending' ? { fontSize: 20, fontWeight: 600 } : undefined}>
              {view.headline}
            </div>
            <div className="hero__caption">{view.detail}</div>
          </div>
          {view.state === 'estimate' && (
            <div className="ranges">
              {view.ranges.map((range, index) => (
                <div key={range.label} className={`range${index === 0 ? ' range--total' : ''}`}>
                  <span className="range__label">{range.label}</span>
                  <span className="range__track">
                    <span className="range__bar" style={{ width: `${range.share * 100}%` }} />
                  </span>
                  <span className="range__value">
                    {range.low} ~ {range.high}
                  </span>
                </div>
              ))}
            </div>
          )}
          {view.state !== 'pending' && (
            <p style={{ color: 'var(--muted)', fontSize: 13, marginTop: 16 }}>
              隐私保证：{view.privacy.protocol} · ε = {view.privacy.epsilon} · k = {view.privacy.k_threshold} · 批次 {formatDateTime(view.batchCompletedAt)}
              {view.storedAt ? ` · 写入 ${formatDateTime(view.storedAt)}` : ''}
            </p>
          )}
        </>
      )}
    </Card>
  );
}

function LogProof({ demandId }: { demandId: string }) {
  const { portal } = usePortal();
  const { value, error, loading, reload } = useLoaded(() => portal.verifyInLog(demandId), [portal, demandId]);
  const manifest = portal.snapshot.submissions[demandId]?.manifest;
  const proof = manifest?.transparency_proof;
  return (
    <Card title="透明日志验证" subtitle="在本浏览器里用固定的中继公钥重新验证：平台签名、包含证明、树头签名，以及到最新树头的一致性证明" actions={<Button onClick={reload}>重新验证</Button>}>
      <ErrorBox error={error} />
      {loading && !value && <Empty>验证中…</Empty>}
      {value && (
        <>
          <Notice tone={value.ok ? 'ok' : 'bad'}>{value.ok ? `已验证：这条需求确实在透明日志里（叶子 ${proof?.leaf_index}，当前树大小 ${value.latestTreeSize}）。` : `验证失败：${value.reasons.join('；')}`}</Notice>
          {proof && (
            <KeyGrid
              entries={[
                ['日志 ID', proof.log_id],
                ['叶子序号', String(proof.leaf_index)],
                ['发布时树大小', String(proof.tree_size)],
                ['当前树大小', String(value.latestTreeSize)],
                ['签名树头', <Mono>{proof.signed_tree_head}</Mono>],
                ['包含证明', `${proof.inclusion_audit_path.length} 个节点哈希`],
              ]}
            />
          )}
        </>
      )}
    </Card>
  );
}
