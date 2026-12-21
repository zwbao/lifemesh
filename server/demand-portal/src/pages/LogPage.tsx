import { useEffect, useState } from 'react';
import { fetchKeys, fetchSync, verifyPublishedManifest, type RelayKeyInfo } from '@lifemesh/blind-relay/client';
import { verifySignedTreeHead, fromBase64Url, type SignedTreeHead } from '@lifemesh/dsh-health-core/crypto';
import { useLoaded, usePortal } from '../hooks.tsx';
import { formatDateTime, shortDid } from '../lib/formats.ts';
import { Badge, Button, Card, Empty, ErrorBox, KeyGrid, Mono, Notice } from '../components/ui.tsx';

/** The public transparency log as this browser sees it — verified, not trusted. */
export function LogPage() {
  const { portal, state } = usePortal();
  const [cursor, setCursor] = useState(0);
  const keys = useLoaded(async (): Promise<RelayKeyInfo> => portal.snapshot.settings.pinnedKeys ?? (await portal.checkRelay(), portal.snapshot.settings.pinnedKeys!), [portal]);
  const page = useLoaded(async () => {
    const pinned = keys.value ?? (portal.snapshot.settings.pinnedKeys as RelayKeyInfo | undefined);
    if (!pinned) throw new Error('尚未固定中继公钥');
    const result = await fetchSync(portal.relayUrl, { cursor, limit: 50 });
    const verified = result.items.map((manifest) => ({ manifest, ok: verifyPublishedManifest(manifest, pinned).ok }));
    const latest = result.latest_sth;
    return { ...result, latestVerified: verifySignedTreeHead(latest, fromBase64Url(pinned.log_key)), verified };
  }, [portal, cursor, keys.value]);
  useEffect(() => {
    const timer = setInterval(() => page.reload(), 60_000);
    return () => clearInterval(timer);
  }, [page.reload]);

  const mine = Object.values(state.submissions).filter((entry) => entry.status === 'published');
  return (
    <div className="stack">
      <div className="page-head">
        <div>
          <h1>透明日志</h1>
          <p>每条已发布需求都由平台签名并写入这棵 RFC 6962 Merkle 树。这里的每一条都先用本浏览器固定的公钥验证过——验证不过的会标红。</p>
        </div>
        <Button onClick={page.reload}>刷新</Button>
      </div>
      <ErrorBox error={keys.error} />
      <ErrorBox error={page.error} />
      {state.settings.pinnedKeys && (
        <Card title="固定的工作区公钥" subtitle="首次连接时记录；之后中继换钥会被视为分叉">
          <KeyGrid
            entries={[
              ['日志 ID', state.settings.pinnedKeys.log_id],
              ['日志公钥', <Mono>{state.settings.pinnedKeys.log_key}</Mono>],
              ['平台公钥', <Mono>{state.settings.pinnedKeys.platform_key}</Mono>],
            ]}
          />
        </Card>
      )}
      {page.value && (
        <Card title="最新签名树头" subtitle={page.value.latestVerified ? '树头签名已用固定的日志公钥验证' : '树头签名验证失败'}>
          <Notice tone={page.value.latestVerified ? 'ok' : 'bad'}>
            {page.value.latestVerified ? '签名有效' : '签名无效——中继可能被冒充或分叉，请停止使用并核对公钥。'}
          </Notice>
          <KeyGrid
            entries={[
              ['树大小', String(page.value.latest_sth.tree_size)],
              ['根哈希', <Mono>{page.value.latest_sth.root_hash}</Mono>],
              ['签名时间', formatDateTime(page.value.latest_sth.timestamp)],
            ]}
          />
        </Card>
      )}
      <Card title="本机构的已发布需求" subtitle={`${mine.length} 条`} flush>
        {mine.length === 0 && <Empty>本机构还没有已发布的需求。</Empty>}
        {mine.map((entry) => {
          const shown = page.value?.verified.find((item) => item.manifest.demand_id === entry.demandId);
          return (
            <div key={entry.demandId} className="row">
              <div className="row__main">
                <div className="row__title">
                  {entry.title || entry.demandId}
                  {shown ? (shown.ok ? <Badge tone="ok">日志中已验证</Badge> : <Badge tone="bad">验证失败</Badge>) : <Badge tone="neutral">不在当前页</Badge>}
                </div>
                <div className="row__meta">
                  <Mono>{entry.demandId}</Mono>
                </div>
              </div>
            </div>
          );
        })}
      </Card>
      <Card title="公开日志中的需求" subtitle={`从第 ${cursor} 条起，每页 50 条`} flush actions={<Button onClick={() => setCursor((value) => Math.max(0, value - 50))} disabled={cursor === 0}>上一页</Button>}>
        {page.value && page.value.verified.length === 0 && <Empty>这一页没有需求。</Empty>}
        {page.value?.verified.map(({ manifest, ok }) => (
          <div key={manifest.demand_id} className="row">
            <div className="row__main">
              <div className="row__title">
                {manifest.title.en}
                {ok ? <Badge tone="ok">签名与包含证明有效</Badge> : <Badge tone="bad">验证失败</Badge>}
                <Badge tone="neutral">{manifest.scenario_type}</Badge>
              </div>
              <div className="row__meta">
                <Mono>{manifest.demand_id}</Mono> · {manifest.publisher.org_name}（{shortDid(manifest.publisher.org_id)}）· 叶子 {manifest.transparency_proof?.leaf_index} ·{' '}
                {formatDateTime(manifest.created_at)}
              </div>
            </div>
          </div>
        ))}
        <div className="row" style={{ justifyContent: 'flex-end' }}>
          {page.value && page.value.revoked_demand_ids.length > 0 && <Badge tone="neutral">已撤销 {page.value.revoked_demand_ids.length} 条</Badge>}
          <Button onClick={() => setCursor(page.value?.next_cursor ?? cursor)} disabled={!page.value || page.value.verified.length === 0}>
            下一页
          </Button>
        </div>
      </Card>
    </div>
  );
}
