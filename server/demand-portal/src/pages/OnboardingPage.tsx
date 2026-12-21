import { useState } from 'react';
import { duaSha256OfFile, duaSha256Of, DUA_SHA256_PATTERN, KYB_GRADES, ORG_TYPES, backupText, type OrgProfile, type OrgWallet } from '../lib/wallet.ts';
import { parseWalletBackup } from '../lib/state.ts';
import { useAction, usePortal } from '../hooks.tsx';
import { Badge, Button, Card, ErrorBox, Field, KeyGrid, Mono, Notice, Select, TextArea, TextInput } from '../components/ui.tsx';

const EMPTY_PROFILE: OrgProfile = {
  orgName: '',
  orgType: 'research_institute',
  kybTrustGrade: 'B',
  registryId: '',
  contact: '',
  ethics: { irb_or_ec_id: '', issuing_board: '', dua_sha256: '', dua_url: '' },
};

export function OnboardingPage() {
  const { portal, state } = usePortal();
  const [relayInput, setRelayInput] = useState(state.settings.relayUrl);
  const [revealed, setRevealed] = useState<string | undefined>(undefined);
  const relayAction = useAction(async () => {
    await portal.setRelayUrl(relayInput);
    await portal.checkRelay();
  });

  return (
    <div className="stack">
      <div className="page-head">
        <div>
          <h1>机构入驻与设置</h1>
          <p>did:key 与 HPKE 密钥对都在本浏览器里生成。中继只收到 did、HPKE 公钥和签名——它永远拿不到私钥。</p>
        </div>
      </div>

      <Card title="盲中继" subtitle="机构所有请求签名后发往这里">
        <div style={{ display: 'flex', gap: 8 }}>
          <TextInput value={relayInput} onChange={(event) => setRelayInput(event.target.value)} placeholder="https://relay.lifemesh.org" aria-label="中继地址" />
          <Button kind="primary" onClick={() => void relayAction.run()} busy={relayAction.running}>
            保存并检查
          </Button>
        </div>
        <ErrorBox error={relayAction.error} />
        {state.relayHealth && (
          <p style={{ marginTop: 10 }}>
            {state.relayHealth.ok ? <Badge tone="ok">在线</Badge> : <Badge tone="bad">不可达</Badge>} <Badge tone="info">日志树大小 {state.relayHealth.treeSize ?? '—'}</Badge>{' '}
            {state.settings.pinnedKeys && <Badge tone="neutral">已固定公钥 {state.settings.pinnedKeys.log_id}</Badge>}
          </p>
        )}
        {!state.settings.pinnedKeys && state.relayHealth?.ok && <Notice tone="warn">尚未固定中继公钥：下一次成功检查时会把首次看到的公钥固定下来，之后公钥变化会被拒绝。</Notice>}
      </Card>

      {state.wallet ? <WalletCard wallet={state.wallet} kybStatus={state.settings.kybStatus} onReveal={setRevealed} /> : <CreateWalletCard onCreated={(wallet) => setRevealed(backupText(wallet))} />}
      {revealed && (
        <Card title="备份（只显示这一次）">
          <Notice tone="warn">
            <strong>这是机构身份的唯一备份。</strong>任何拿到它的人都能以机构名义签名——请立即离线保存。关闭后不会再次自动显示；需要时可用「显示备份」。
          </Notice>
          <pre className="json">{revealed}</pre>
          <Button onClick={() => setRevealed(undefined)}>我已保存，隐藏</Button>
        </Card>
      )}
    </div>
  );
}

function CreateWalletCard({ onCreated }: { onCreated: (wallet: OrgWallet) => void }) {
  const { portal } = usePortal();
  const [mode, setMode] = useState<'create' | 'restore'>('create');
  const [form, setForm] = useState<OrgProfile>(EMPTY_PROFILE);
  const [backupInput, setBackupInput] = useState('');
  const create = useAction(async () => {
    const created = mode === 'create' ? await portal.createWallet(form) : await portal.restoreWallet(form, parseWalletBackup(backupInput));
    onCreated(created);
  });
  const patch = (partial: Partial<OrgProfile>) => setForm((current) => ({ ...current, ...partial }));
  const patchEthics = (partial: Partial<OrgProfile['ethics']>) => setForm((current) => ({ ...current, ethics: { ...current.ethics, ...partial } }));
  const validDua = DUA_SHA256_PATTERN.test(form.ethics.dua_sha256);

  return (
    <Card title={mode === 'create' ? '创建机构身份' : '从备份恢复机构身份'} subtitle={mode === 'create' ? '首次使用：填写机构主体资质与伦理批件，一键生成 did:key 与加密公钥' : '粘贴备份文本（含 seed 与 HPKE 私钥）以恢复同一身份'}>
      <div className="steps">
        <span className={mode === 'create' ? 'is-active' : ''}>创建 / 恢复</span>
        <span>填写资质</span>
        <span>提交 KYB</span>
      </div>
      <div className="checks" style={{ marginBottom: 14 }}>
        <label>
          <input type="radio" checked={mode === 'create'} onChange={() => setMode('create')} /> 新建
        </label>
        <label>
          <input type="radio" checked={mode === 'restore'} onChange={() => setMode('restore')} /> 从备份恢复
        </label>
      </div>
      {mode === 'restore' && (
        <Field label="备份文本" hint="首行为 LIFEMESH-ORG-WALLET-v1；只在本机粘贴，不要发给别人">
          <TextArea value={backupInput} onChange={(event) => setBackupInput(event.target.value)} placeholder="LIFEMESH-ORG-WALLET-v1&#10;seed=…" />
        </Field>
      )}
      <ProfileForm form={form} patch={patch} patchEthics={patchEthics} validDua={validDua} />
      <ErrorBox error={create.error} />
      <Button kind="primary" onClick={() => void create.run()} busy={create.running} disabled={!form.orgName.trim() || !form.ethics.irb_or_ec_id.trim() || !form.ethics.issuing_board.trim() || !validDua || !form.ethics.dua_url.trim() || (mode === 'restore' && !backupInput.trim())}>
        {mode === 'create' ? '生成密钥并创建身份' : '恢复身份'}
      </Button>
    </Card>
  );
}

function WalletCard({ wallet, kybStatus, onReveal }: { wallet: OrgWallet; kybStatus?: string; onReveal: (text: string) => void }) {
  const { portal } = usePortal();
  const [editing, setEditing] = useState(false);
  const [form, setForm] = useState<OrgProfile>(wallet.profile);
  const [confirmClear, setConfirmClear] = useState(false);
  const kyb = useAction(() => portal.submitKyb());
  const save = useAction(async () => {
    await portal.updateProfile(form);
    setEditing(false);
  });
  const clear = useAction(async () => {
    await portal.clearWallet();
    setConfirmClear(false);
  });
  const patch = (partial: Partial<OrgProfile>) => setForm((current) => ({ ...current, ...partial }));
  const patchEthics = (partial: Partial<OrgProfile['ethics']>) => setForm((current) => ({ ...current, ethics: { ...current.ethics, ...partial } }));

  return (
    <>
      <Card
        title="机构身份"
        subtitle="did:key 是自证身份：标识符就是公钥本身，无需注册中心"
        actions={
          <>
            <Button onClick={() => setEditing((value) => !value)}>{editing ? '取消编辑' : '编辑资料'}</Button>
            <Button onClick={() => onReveal(backupText(wallet))}>显示备份</Button>
            <Button kind="danger" onClick={() => setConfirmClear(true)}>
              忘记此机构
            </Button>
          </>
        }
      >
        <KeyGrid
          entries={[
            ['机构名称', wallet.profile.orgName],
            ['类型', ORG_TYPES.find((type) => type.value === wallet.profile.orgType)?.label ?? wallet.profile.orgType],
            ['KYB 等级', wallet.profile.kybTrustGrade],
            ['did:key', <Mono>{wallet.orgId}</Mono>],
            ['HPKE 公钥', <Mono>{wallet.hpkePublicKey}</Mono>],
            ['注册号', wallet.profile.registryId || '—'],
            ['伦理批件', `${wallet.profile.ethics.irb_or_ec_id} · ${wallet.profile.ethics.issuing_board}`],
            ['KYB 状态', kybStatus ? <Badge tone={kybStatus === 'verified' ? 'ok' : 'warn'}>{kybStatus === 'verified' ? '已通过' : kybStatus === 'pending' ? '待人工审核' : kybStatus}</Badge> : <Badge tone="warn">未提交</Badge>],
          ]}
        />
        <div style={{ display: 'flex', gap: 8, marginTop: 14, flexWrap: 'wrap' }}>
          <Button kind="primary" onClick={() => void kyb.run()} busy={kyb.running}>
            {kybStatus ? '重新提交 KYB（刷新资料，不重置审核状态）' : '提交 KYB 认证'}
          </Button>
        </div>
        <ErrorBox error={kyb.error} />
        {kybStatus === 'pending' && <Notice tone="info">中继尚未人工审核这家机构：可以编辑需求，但在通过前无法提交。</Notice>}
        {editing && (
          <div style={{ marginTop: 16, paddingTop: 16, borderTop: '1px solid var(--border)' }}>
            <ProfileForm form={form} patch={patch} patchEthics={patchEthics} validDua={DUA_SHA256_PATTERN.test(form.ethics.dua_sha256)} />
            <ErrorBox error={save.error} />
            <Button kind="primary" onClick={() => void save.run()} busy={save.running}>
              保存资料
            </Button>
          </div>
        )}
      </Card>
      {confirmClear && (
        <Card title="忘记此机构？">
          <Notice tone="bad">将从此浏览器删除私钥与本地需求历史。中继上的 KYB 记录与已发布需求不受影响；没有备份种子就无法再以这家机构身份签名。</Notice>
          <div style={{ display: 'flex', gap: 8, marginTop: 10 }}>
            <Button kind="danger" onClick={() => void clear.run()} busy={clear.running}>
              确认删除
            </Button>
            <Button onClick={() => setConfirmClear(false)}>取消</Button>
          </div>
        </Card>
      )}
    </>
  );
}

function ProfileForm({ form, patch, patchEthics, validDua }: { form: OrgProfile; patch: (partial: Partial<OrgProfile>) => void; patchEthics: (partial: Partial<OrgProfile['ethics']>) => void; validDua: boolean }) {
  const [duaText, setDuaText] = useState('');
  return (
    <>
      <div className="grid-2">
        <Field label="机构名称" hint="与营业执照 / IRB 批件上的法人名称一致；KYB 登记后以它为准">
          <TextInput value={form.orgName} onChange={(event) => patch({ orgName: event.target.value })} placeholder="Global Oncology Research Consortium" />
        </Field>
        <Field label="机构类型">
          <Select value={form.orgType} onChange={(event) => patch({ orgType: event.target.value as OrgProfile['orgType'] })}>
            {ORG_TYPES.map((type) => (
              <option key={type.value} value={type.value}>
                {type.label}（{type.hint}）
              </option>
            ))}
          </Select>
        </Field>
        <Field label="KYB 等级" hint="最高可发布的需求可信等级；中继核实后可能下调">
          <Select value={form.kybTrustGrade} onChange={(event) => patch({ kybTrustGrade: event.target.value as OrgProfile['kybTrustGrade'] })}>
            {KYB_GRADES.map((grade) => (
              <option key={grade} value={grade}>
                {grade}
              </option>
            ))}
          </Select>
        </Field>
        <Field label="注册号（可选）" hint="机构自己开展试验时填写：NCT / ChiCTR / EUCT / ISRCTN">
          <TextInput value={form.registryId ?? ''} onChange={(event) => patch({ registryId: event.target.value })} placeholder="NCT04966663" />
        </Field>
        <Field label="联系方式（可选）">
          <TextInput value={form.contact ?? ''} onChange={(event) => patch({ contact: event.target.value })} placeholder="research@example.org" />
        </Field>
        <Field label="IRB / 伦理批件编号">
          <TextInput value={form.ethics.irb_or_ec_id} onChange={(event) => patchEthics({ irb_or_ec_id: event.target.value })} placeholder="IRB-2026-0412" />
        </Field>
        <Field label="签发伦理委员会">
          <TextInput value={form.ethics.issuing_board} onChange={(event) => patchEthics({ issuing_board: event.target.value })} placeholder="Central Ethics Committee" />
        </Field>
        <Field label="数据使用协议 URL">
          <TextInput value={form.ethics.dua_url} onChange={(event) => patchEthics({ dua_url: event.target.value })} placeholder="https://example.org/dua.pdf" />
        </Field>
      </div>
      <Field label="数据使用协议 SHA-256" hint="粘贴协议全文或选择文件，在这里算出哈希——协议本身不会离开浏览器" error={validDua ? undefined : form.ethics.dua_sha256 ? '需要 64 位小写十六进制' : undefined}>
        <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap', alignItems: 'center' }}>
          <TextInput className="input--mono" value={form.ethics.dua_sha256} onChange={(event) => patchEthics({ dua_sha256: event.target.value.trim().toLowerCase() })} placeholder="64 位小写十六进制" />
          <input
            type="file"
            aria-label="选择数据使用协议文件"
            onChange={(event) => {
              const file = event.target.files?.[0];
              if (file) void duaSha256OfFile(file).then((hash) => patchEthics({ dua_sha256: hash }));
            }}
          />
        </div>
        <TextArea value={duaText} onChange={(event) => setDuaText(event.target.value)} placeholder="或者在此粘贴协议全文…" className="input--short" />
        <Button onClick={() => patchEthics({ dua_sha256: duaSha256Of(duaText) })} disabled={!duaText.trim()}>
          从粘贴文本计算哈希
        </Button>
      </Field>
    </>
  );
}
