import { useEffect, useState, type ReactNode } from 'react';
import { link, useAction, useLoaded, usePortal } from '../hooks.tsx';
import { DROP_STATUS, formatBytes, formatDateTime } from '../lib/formats.ts';
import type { OpenedDrop } from '../lib/mailbox.ts';
import type { DropListing } from '../lib/relay.ts';
import { Badge, Button, Card, Empty, ErrorBox, Field, KeyGrid, Mono, Notice, ProgressBar, Select, TextArea } from '../components/ui.tsx';

/**
 * The encrypted drop box. Nothing here is readable by the relay: chunks are
 * fetched as ciphertext and opened with the organisation's HPKE key in this
 * page. The plaintext lives in component state only and is zeroed as soon as
 * the drop is acknowledged or the panel closes.
 */
export function MailboxPage({ dropDemandId }: { dropDemandId?: string }) {
  const { portal, state } = usePortal();
  const published = Object.values(state.submissions).filter((entry) => entry.status === 'published');
  const [demandId, setDemandId] = useState(dropDemandId ?? published[0]?.demandId ?? '');
  const selected = demandId || published[0]?.demandId || '';
  const drops = useLoaded(() => (selected ? portal.listDrops(selected) : Promise.resolve<DropListing[]>([])), [portal, selected]);
  const [opened, setOpened] = useState<{ listing: DropListing; drop: OpenedDrop } | undefined>(undefined);
  const [openError, setOpenError] = useState<string | undefined>(undefined);

  useEffect(() => {
    // Leaving the demand or the page scrubs whatever was decrypted.
    setOpened((current) => {
      current?.drop.plaintext.fill(0);
      return undefined;
    });
  }, [selected]);

  if (!published.length) {
    return (
      <div className="stack">
        <div className="page-head">
          <h1>密信箱</h1>
          <p>只有已发布的需求才能收到投递。</p>
        </div>
        <Notice tone="info">
          还没有已发布的需求。<a href={link('/demands')}>去发布一条</a>
        </Notice>
      </div>
    );
  }

  return (
    <div className="stack">
      <div className="page-head">
        <div>
          <h1>密信箱</h1>
          <p>端到端加密的投递：中继只存密文，48 小时未取即焚。解密、校验和验收回执都在这个页面里完成。</p>
        </div>
        <Select value={selected} onChange={(event) => setDemandId(event.target.value)} style={{ maxWidth: 460 }} aria-label="需求">
          {published.map((entry) => (
            <option key={entry.demandId} value={entry.demandId}>
              {entry.title || entry.demandId}
            </option>
          ))}
        </Select>
      </div>
      <ErrorBox error={drops.error} />
      <ErrorBox error={openError} />
      <Card title="待取走的投递" subtitle={selected ? `需求 ${selected}` : ''} actions={<Button onClick={drops.reload}>刷新</Button>} flush>
        {drops.loading && !drops.value && <Empty>读取中…</Empty>}
        {drops.value && drops.value.length === 0 && <Empty>密信箱是空的：还没有用户向这条需求投递数据。</Empty>}
        {drops.value?.map((listing) => (
          <div key={listing.drop_id} className="row">
            <div className="row__main">
              <div className="row__title">
                <Mono>{listing.drop_id}</Mono>
                <Badge tone={listing.status === 'committed' ? 'info' : 'neutral'}>{DROP_STATUS[listing.status] ?? listing.status}</Badge>
                {opened?.listing.drop_id === listing.drop_id && <Badge tone="ok">已解密</Badge>}
              </div>
              <div className="row__meta">
                {listing.chunk_count} 个密文分片 · {formatBytes(listing.total_ciphertext_bytes)} · 投递于 {formatDateTime(listing.created_at)}
                {listing.expires_at ? ` · 阅后即焚于 ${formatDateTime(listing.expires_at)}` : ''}
              </div>
            </div>
            <Button kind="primary" disabled={opened?.listing.drop_id === listing.drop_id} onClick={() => void open(listing)}>
              下载并解密
            </Button>
          </div>
        ))}
      </Card>
      {opened && <DropPanel key={opened.listing.drop_id} listing={opened.listing} drop={opened.drop} onClose={() => void close()} onAcked={() => void close().then(drops.reload)} />}
    </div>
  );

  async function open(listing: DropListing): Promise<void> {
    if (opened) opened.drop.plaintext.fill(0);
    setOpenError(undefined);
    try {
      const drop = await portal.openDrop(listing);
      setOpened({ listing, drop });
    } catch (caught) {
      setOpened((current) => {
        current?.drop.plaintext.fill(0);
        return undefined;
      });
      // Shown in the page rather than a dialog: a blocking alert freezes the whole tab, and the reason stays readable.
      setOpenError(`解密失败：${caught instanceof Error ? caught.message : String(caught)}。如果这条投递不是发给当前机构密钥的（例如重建过身份），就无法打开。`);
    }
  }

  async function close(): Promise<void> {
    setOpened((current) => {
      current?.drop.plaintext.fill(0);
      return undefined;
    });
  }
}

function DropPanel({ listing, drop, onClose, onAcked }: { listing: DropListing; drop: OpenedDrop; onClose: () => void; onAcked: () => void }) {
  const { portal } = usePortal();
  const [reason, setReason] = useState('');
  const [report, setReport] = useState('');
  const [sent, setSent] = useState(false);
  const ack = useAction(async (decision: 'ACCEPTED' | 'REJECTED') => {
    const answer = await portal.ackDrop(listing.drop_id, decision, reason.trim() || undefined);
    drop.plaintext.fill(0);
    onAcked();
    return answer;
  });
  const send = useAction(async () => {
    const result = await portal.sendReturnReport(listing, new TextEncoder().encode(report));
    setSent(true);
    return result;
  });
  const econsent = Object.entries(drop.econsent ?? {});
  const canReturn = !!listing.envelope?.return_channel_pubkey;

  return (
    <Card
      title={
        <>
          <Mono>{listing.drop_id}</Mono>
        </>
      }
      subtitle={`明文 ${formatBytes(drop.bytes)} · ${drop.chunkCount} 个分片 · 压缩 ${drop.compression} · 明文仅保存在本页面内存中`}
      actions={<Button onClick={onClose}>关闭并清除明文</Button>}
    >
      <div className="stack">
        <KeyGrid entries={[['SHA-256（明文）', <Mono>{drop.payloadSha256}</Mono>]]} />
        {drop.identifierFindings.length > 0 ? (
          <Notice tone="bad">
            <strong>去标识化审计发现 {drop.identifierFindings.length} 处疑似直接标识符。</strong>HIPAA Safe Harbor 要求剥离这些字段；请拒收并说明原因，或先与用户确认。
            <ul style={{ margin: '6px 0 0', paddingLeft: 18 }}>
              {drop.identifierFindings.slice(0, 12).map((finding, index) => (
                <li key={index}>
                  <Mono>{finding.path}</Mono> — {finding.identifier}
                </li>
              ))}
            </ul>
          </Notice>
        ) : (
          <Notice tone="ok">去标识化审计未发现直接标识符（姓名、联系方式、地址、精确日期、外部编号）。</Notice>
        )}

        {drop.econsent && (
          <>
            <h3>知情同意回执</h3>
            <KeyGrid entries={econsentEntries(econsent)} />
          </>
        )}
        {drop.bundle && (
          <>
            <h3>FHIR Bundle</h3>
            <KeyGrid
              entries={[
                ['类型', `${drop.bundle.resourceType}${drop.bundle.bundleType ? ` / ${drop.bundle.bundleType}` : ''}`],
                ['条目数', String(drop.bundle.entryCount)],
                ['资源类型', Object.entries(drop.bundle.resourceTypes).map(([type, count]) => `${type} × ${count}`).join('，') || '—'],
                ['来源可信等级', Object.entries(drop.bundle.provenanceTiers).map(([tier, count]) => `${tier} × ${count}`).join('，') || '未标注'],
              ]}
            />
          </>
        )}
        <details>
          <summary className="field__label" style={{ cursor: 'pointer' }}>
            预览明文（前 {drop.preview.length} 字符）
          </summary>
          <pre className="json">{drop.preview}</pre>
        </details>

        {!sent && canReturn && (
          <>
            <h3>回流个体化科研报告（可选）</h3>
            <Field label="报告内容" hint="用投递信封里的客户端回执公钥加密：只有发起投递的用户能打开，中继仍然零知识">
              <TextArea className="input--short" value={report} onChange={(event) => setReport(event.target.value)} placeholder='{"headline": "您的指标位于队列第 61 百分位", "percentile": 61}' />
            </Field>
            <div>
              <Button onClick={() => void send.run()} busy={send.running} disabled={!report.trim()}>
                加密并回传
              </Button>
            </div>
            <ErrorBox error={send.error} />
          </>
        )}
        {sent && <Notice tone="ok">报告已加密回传。用户确认取走后，中继会立即销毁密文（48 小时未取也会自动销毁）。</Notice>}

        <h3>验收</h3>
        <Field label="验收说明" hint="拒收时必填；会反馈给用户">
          <TextArea className="input--short" value={reason} onChange={(event) => setReason(event.target.value)} placeholder="eConsent verified, schema matches, provenance Tier2" />
        </Field>
        <ErrorBox error={ack.error} />
        <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
          <Button kind="primary" onClick={() => void ack.run('ACCEPTED')} busy={ack.running} disabled={drop.identifierFindings.length > 0}>
            验收并销毁密文
          </Button>
          <Button kind="danger" onClick={() => void ack.run('REJECTED')} busy={ack.running} disabled={!reason.trim()}>
            拒收
          </Button>
        </div>
        <p style={{ color: 'var(--muted)', fontSize: 13, margin: 0 }}>验收后中继销毁密文，并通过盲签名向用户释放匿名凭证；拒收需写明原因。</p>
      </div>
    </Card>
  );
}

function econsentEntries(entries: Array<[string, unknown]>): Array<[ReactNode, ReactNode]> {
  return entries.map(([key, value]) => [key, typeof value === 'string' ? value : JSON.stringify(value)]);
}
