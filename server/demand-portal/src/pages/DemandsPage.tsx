import { useState } from 'react';
import { link, navigate, useAction, usePortal } from '../hooks.tsx';
import { SCENARIOS } from '../lib/demands.ts';
import { FINAL_LABEL, SUBMISSION_STATUS, formatDateTime, shortDid } from '../lib/formats.ts';
import { Badge, Button, Card, Empty, ErrorBox, Notice, Select } from '../components/ui.tsx';

export function DemandsPage() {
  const { portal, state } = usePortal();
  const [scenario, setScenario] = useState('B_rwd');
  const create = useAction(async () => navigate(`/draft/${(await portal.createDraft(scenario as never)).id}`));
  const refresh = useAction(() => portal.refreshAll());
  const submissions = Object.values(state.submissions).sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  const drafts = Object.values(state.drafts)
    .filter((draft) => !submissions.some((entry) => entry.draftId === draft.id))
    .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));

  return (
    <div className="stack">
      <div className="page-head">
        <div>
          <h1>需求</h1>
          <p>发布经过六项自动风控审查的需求清单；发布后写入公开透明日志，全球 DSH 插件在本地匹配，只有匿名计数回流。</p>
        </div>
        <div className="page-head__actions">
          <Button onClick={() => void refresh.run()} busy={refresh.running}>
            刷新状态
          </Button>
          <Select value={scenario} onChange={(event) => setScenario(event.target.value)} style={{ width: 'auto' }} aria-label="场景">
            {SCENARIOS.map((item) => (
              <option key={item.value} value={item.value}>
                {item.label}
              </option>
            ))}
          </Select>
          <Button kind="primary" onClick={() => void create.run()} busy={create.running} disabled={!state.settings.kybStatus}>
            新建需求
          </Button>
        </div>
      </div>
      <ErrorBox error={create.error} />
      {!state.settings.kybStatus && <Notice tone="warn">请先在「机构与设置」提交 KYB 认证，然后才能编译与提交需求。</Notice>}
      {state.settings.kybStatus === 'pending' && <Notice tone="info">KYB 待人工审核：可以编辑草稿，中继通过后即可提交。</Notice>}

      <Card title="已提交" subtitle={`${submissions.length} 条`} flush>
        {submissions.length === 0 ? (
          <Empty>还没有提交过需求。</Empty>
        ) : (
          submissions.map((entry) => (
            <div key={entry.demandId} className="row">
              <div className="row__main">
                <div className="row__title">
                  <a href={link(`/demand/${encodeURIComponent(entry.demandId)}`)}>{entry.title || entry.demandId}</a>
                  <Badge tone={entry.status === 'error' ? 'bad' : (SUBMISSION_STATUS[entry.status]?.tone ?? 'neutral')}>{entry.status === 'error' ? '提交失败' : (SUBMISSION_STATUS[entry.status]?.label ?? entry.status)}</Badge>
                  <Badge tone="neutral">{SCENARIOS.find((item) => item.value === entry.scenarioType)?.label ?? entry.scenarioType}</Badge>
                  {entry.idempotent && <Badge tone="info">幂等重放</Badge>}
                </div>
                <div className="row__meta">
                  <code>{entry.demandId}</code> · {formatDateTime(entry.updatedAt)}
                  {entry.status === 'error' && entry.error ? ` · ${entry.error}` : ''}
                  {entry.review && entry.review.final !== 'publish' && entry.status !== 'published' ? ` · ${FINAL_LABEL[entry.review.final] ?? entry.review.final}` : ''}
                  {entry.status === 'published' && entry.manifest ? ` · 发布者 ${shortDid(entry.manifest.publisher.org_id)}` : ''}
                </div>
              </div>
              <div className="card__actions">
                {entry.status === 'published' && (
                  <a className="btn btn--ghost" href={link(`/mailbox/${encodeURIComponent(entry.demandId)}`)}>
                    密信箱
                  </a>
                )}
                <a className="btn btn--ghost" href={link(`/demand/${encodeURIComponent(entry.demandId)}`)}>
                  查看
                </a>
              </div>
            </div>
          ))
        )}
      </Card>

      <Card title="草稿" subtitle={`${drafts.length} 份未提交`} flush>
        {drafts.length === 0 ? (
          <Empty>没有未提交的草稿。</Empty>
        ) : (
          drafts.map((draft) => (
            <div key={draft.id} className="row">
              <div className="row__main">
                <div className="row__title">
                  <a href={link(`/draft/${draft.id}`)}>{draft.titleEn.trim() || '（未命名草稿）'}</a>
                  <Badge tone="neutral">{SCENARIOS.find((item) => item.value === draft.scenarioType)?.label ?? draft.scenarioType}</Badge>
                  {draft.compiled ? <Badge tone="ok">已编译</Badge> : <Badge tone="warn">未编译</Badge>}
                </div>
                <div className="row__meta">
                  dmd_{new Date(draft.createdAt).getUTCFullYear()}_{draft.slug} · {formatDateTime(draft.updatedAt)}
                </div>
              </div>
              <a className="btn btn--ghost" href={link(`/draft/${draft.id}`)}>
                继续编辑
              </a>
            </div>
          ))
        )}
      </Card>
    </div>
  );
}
