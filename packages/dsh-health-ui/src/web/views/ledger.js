// Device settings apply across profiles. Grants and rewards belong to the current profile.
import { t } from '../language.js';
import {InputError, api, query } from '../api.js';
import { badge, busy, button, card, confirmDialog, empty, field, fmt, h, input, kv, modal, notice, promptText, select, table, toast } from '../ui.js';
import { ensureReauth, errorNotice, SCENARIOS } from './common.js';

const VOUCHER_STATUS = { ready: [t('可兑现', 'Available'), 'ok'], unclaimed: [t('待入账', 'Pending'), 'warn'], redeemed_fiat: [t('已兑现为现金', 'Paid in cash'), 'muted'], redeemed_llm_credits: [t('已兑换算力', 'Converted to credits'), 'muted'], donated: [t('已捐赠', 'Donated'), 'muted'] };
const GRANT_STATUS = { active: [t('有效', 'Active'), 'ok'], completed: [t('已交付', 'Delivered'), 'muted'], revoked: [t('已撤销', 'Revoked'), 'muted'], expired: [t('已过期', 'Expired'), 'muted'], superseded: [t('已替代', 'Superseded'), 'muted'] };

function passwordCard(ctx) {
  const status = ctx.state.status ?? {};
  const enabled = status.keychainUnlockEnabled === true;
  const reset = status.passphraseResetRequired === true;
  const profile = ctx.profileId;
  const change = busy(reset ? t('设置新密码', 'Set new password') : t('修改密码', 'Change password'), async () => {
    const result = await promptText({ title: reset ? t('设置新密码', 'Set new password') : t('修改本机密码', 'Change local password'), confirmLabel: t('保存密码', 'Save password'), fields: [
      ...(!reset ? [{ name: 'old', label: t('当前本机密码', 'Current local password'), type: 'password', required: true }] : []),
      { name: 'next', label: t('新密码（至少 8 位）', 'New password (at least 8 characters)'), type: 'password', required: true },
      { name: 'again', label: t('再输一次新密码', 'Repeat new password'), type: 'password', required: true },
    ] });
    if (!result || profile !== ctx.profileId || !change.isConnected) return;
    if (result.next.length < 8) throw new InputError(t('新密码至少需要 8 位。', 'Use at least 8 characters for the new password.'));
    if (result.next !== result.again) throw new InputError(t('两次输入的新密码不一致。', 'The new passwords do not match.'));
    await api.post('/ui/passphrase', { passphrase: result.old ?? '', new_passphrase: result.next });
    toast(t('本机密码已更新', 'Local password updated'), 'ok');
    await ctx.reloadStatus();
    ctx.rerender();
  }, reset ? 'primary' : 'sm');
  const reveal = busy(t('查看恢复词', 'View recovery words'), async () => {
    const passphrase = await promptText({ title: t('查看恢复词', 'View recovery words'), label: t('本机密码', 'Local password'), type: 'password',
      hint: t('请在无人旁观时查看。拿到恢复词的人可以解锁你的资料。', 'View in private. Anyone with the words could unlock your data.'), confirmLabel: t('显示恢复词', 'Show recovery words') });
    if (!passphrase || profile !== ctx.profileId || !reveal.isConnected) return;
    const words = await api.post('/ui/mnemonic/reveal', { passphrase });
    if (profile !== ctx.profileId || !reveal.isConnected) return;
    const grid = h('div', { class: 'lm-mnemonic' }, words.split(' ').map((word, i) => h('span', {}, h('b', {}, i + 1), word)));
    const view = modal({ title: t('24 个恢复词', '24 recovery words'), body: [
      notice(t('按顺序抄在纸上，与备份分开保管。请勿截图或发给他人。', 'Write them down in order and store them separately from the backup. Do not take a screenshot or share them.'), 'warn'), grid,
    ], actions: [button(t('隐藏恢复词', 'Hide recovery words'), () => view.close(), 'primary')], onClose: () => grid.replaceChildren() });
    ctx.onCleanup(view.close);
  }, 'sm');
  const keychain = busy(enabled ? t('关闭钥匙串解锁', 'Disable Keychain unlock') : t('启用钥匙串解锁', 'Enable Keychain unlock'), async () => {
    let passphrase;
    if (enabled) {
      if (!await confirmDialog(t('关闭钥匙串解锁', 'Disable Keychain unlock'), t('将从系统钥匙串移除解锁密钥。请先确认你记得本机密码或已保存恢复词。', 'The unlock key will be removed from the system Keychain. Make sure you remember your local password or have your recovery words first.'), { confirmLabel: t('关闭钥匙串解锁', 'Disable Keychain unlock') })) return;
    } else {
      passphrase = await promptText({ title: t('启用钥匙串解锁', 'Enable Keychain unlock'), label: t('本机密码', 'Local password'), type: 'password',
        hint: t('解锁密钥会存入系统钥匙串。以后可以通过钥匙串打开本机所有档案。', 'The unlock key will be saved in the system Keychain and can unlock all profiles on this device.'), confirmLabel: t('存入钥匙串', 'Save to Keychain') });
      if (!passphrase) return;
    }
    if (profile !== ctx.profileId || !keychain.isConnected) return;
    await api.post('/ui/keychain', { enabled: !enabled, passphrase });
    await ctx.reloadStatus();
    ctx.rerender();
  }, 'sm');
  return card({
    title: t('本机密码与恢复词', 'Local password and recovery words'),
    sub: status.autoLockMinutes ? t('闲置 ', 'Locks after ') + status.autoLockMinutes + t(' 分钟后锁定', ' minutes of inactivity') : t('未开启自动锁定', 'Auto-lock off'),
    body: h('div', { class: 'lm-stack' },
      reset ? notice(t('已用恢复词解锁，请先设置新的本机密码。', 'Unlocked with recovery words. Set a new local password first.'), 'warn') : null,
      status.mnemonicChallengeDeferred === true ? notice(t('恢复词尚未核对。忘记密码时，可以用这 24 个词恢复访问。请离线保存。', 'Recovery words have not been checked. Keep these 24 words offline to regain access if you forget your password.'), 'warn') : null,
      h('div', { class: 'lm-row' }, !reset ? reveal : null, change),
      h('details', {}, h('summary', {}, t('系统钥匙串 · ', 'System Keychain · ') + (enabled ? t('已启用', 'On') : t('未启用', 'Off'))),
        h('div', { class: 'lm-row' }, keychain),
        h('p', { class: 'lm-small lm-muted' }, t('本机资料目录 ', 'Local data folder '), status.dataDir ?? '—'))),
  });
}

function backupCard(ctx) {
  const profile = ctx.profileId;
  const path = input({ placeholder: t('例如 /Volumes/Backup/LifeMesh', 'e.g. /Volumes/Backup/LifeMesh'), 'aria-label': t('备份目录', 'Backup folder'), autocomplete: 'off', spellcheck: false });
  const result = h('div', { class: 'lm-small', role: 'status' });
  const directory = () => {
    const value = path.value.trim();
    if (!value || value === 'file://') throw new InputError(t('请填写备份目录。', 'Enter a backup folder.'));
    return value;
  };
  const current = value => path.isConnected && profile === ctx.profileId && path.value.trim() === value;
  path.addEventListener('input', () => result.replaceChildren());
  const inspect = busy(t('检查备份', 'Check backup'), async () => {
    const value = directory();
    result.replaceChildren();
    const { latest } = await api.get(query('/ui/backup/peek', { source_uri: value }));
    if (!current(value)) return;
    result.textContent = latest ? t('找到 ', 'Found a backup list from ') + fmt.time(latest.createdAt) + t(' 的备份清单，包含 ', ' containing ') + latest.blobs + t(' 份原件。', ' originals.') : t('没有找到与本机资料匹配的备份清单。', 'No matching backup list found.');
  }, 'sm');
  const save = busy(t('导出加密备份', 'Export encrypted backup'), async () => {
    const value = directory();
    const passphrase = await promptText({ title: t('导出所有档案', 'Export all profiles'), label: t('本机密码', 'Local password'), type: 'password',
      hint: t('将所有档案的加密备份写入 ', 'Write an encrypted backup of all profiles to ') + value, confirmLabel: t('确认导出', 'Confirm export') });
    if (!passphrase || !current(value)) return;
    await api.post('/ui/backup', { target_uri: value, passphrase });
    if (current(value)) {
      last.textContent = '';
      result.textContent = t('备份已导出。请将恢复词与备份目录分开保管。', 'Backup exported. Keep the recovery words and the backup folder separate.');
    }
  }, 'primary sm');
  const restore = busy(t('从备份恢复', 'Restore from backup'), async () => {
    const value = directory();
    const words = input({ type: 'password', autocomplete: 'off', placeholder: t('按顺序输入，用空格隔开', 'Enter in order, separated by spaces'), 'aria-label': t('24 个恢复词', '24 recovery words') });
    const view = modal({
      title: t('从备份恢复所有档案', 'Restore all profiles from backup'),
      body: [notice(t('会先锁定本机，再用同一套恢复词对应的备份替换所有档案。备份之后的改动可能丢失。', 'The device locks first. A backup matching the same recovery words will replace all profiles. Changes since that backup may be lost.'), 'warn'),
        kv([[t('备份目录', 'Backup folder'), value]]), field(t('24 个恢复词', '24 recovery words'), words, t('不能合并其他档案库。恢复成功后需重设本机密码，钥匙串解锁需重新启用。', 'Other collections cannot be merged. After restoration, reset the local password and re-enable Keychain unlock if desired.'))],
      actions: [button(t('取消', 'Cancel'), () => view.close()), busy(t('替换本机资料', 'Replace local data'), async () => {
        if (!current(value)) return;
        const mnemonic = words.value.trim();
        if (mnemonic.split(/\s+/).length !== 24) throw new InputError(t('请按顺序填入全部 24 个恢复词。', 'Enter all 24 recovery words in order.'));
        view.close();
        let message;
        try {
          await api.post('/ui/restore', { source_uri: value, mnemonic });
          message = t('已从备份恢复，请设置新密码。', 'Backup restored. Set a new password.');
        } catch (error) {
          message = error.code === 'mnemonic_mismatch' ? t('恢复词与本机资料或备份不匹配。', 'The recovery words do not match the local data or backup.') : t('恢复未完成，请重新解锁并检查备份目录和恢复词。', 'Restore incomplete. Unlock again and check the backup folder and recovery words.');
        }
        if (ctx.regate) await ctx.regate(message);
        else location.reload();
      }, 'danger')], onClose: () => { words.value = ''; },
    });
    ctx.onCleanup(view.close);
  }, 'ghost sm');
  const last = h('span', { class: 'lm-small lm-muted' });
  const panel = h('details', {}, h('summary', {}, t('备份目录与恢复', 'Backup folder and restore')),
    h('div', { class: 'lm-stack' },
      last, field(t('备份目录', 'Backup folder'), path, t('输入运行 DSH 的电脑上的完整目录。请确认该位置是否会同步到其他设备。','Enter a full folder path on the computer running DSH. Check whether it syncs to other devices.')),
      h('div', { class: 'lm-row' }, save, inspect, restore), result,
      h('p', { class: 'lm-small lm-muted' }, t('包含所有档案。仅限本机或仅限网络存储的原件可能不在其中，请另存原件。','All profiles are included. Keep a separate copy of originals restricted to local or network storage.'))));
  panel.addEventListener('toggle', async () => {
    if (!panel.open || last.textContent) return;
    const data = await api.get(query('/ui/overview', { profile_id: profile })).catch(() => null);
    if (panel.isConnected && profile === ctx.profileId) last.textContent = data?.lastBackupAt
      ? t('最近导出记录 ', 'Last recorded export ') + fmt.time(data.lastBackupAt) : t('可输入已有目录检查备份。', 'Enter an existing folder to check for a backup.');
  });
  return card({ title: t('备份', 'Backup'), body: [
    h('p', {}, t('换设备恢复资料需要备份目录和 24 个恢复词。查看恢复词不会生成备份。', 'Restoring on another device requires the backup folder and all 24 recovery words. Viewing the words does not create a backup.')), panel,
  ] });
}

function sharingCard(ctx, privacy) {
  if (!privacy) return notice(t('暂时无法读取共享状态。仍可在下方查看当前档案的授权。', 'Sharing status unavailable. See permissions for the current profile below.'), 'warn');
  const paused = privacy.outboundPaused;
  const pending = privacy.pendingRevokes;
  const description = t('暂停会撤销所有档案的有效共享授权、清空待提交的人数统计，并关闭研究会话。已下载的资料无法收回。', 'Pausing revokes active sharing permissions across all profiles, clears pending participant counts and closes research chats. Downloaded data cannot be recalled.');
  const action = busy(paused ? t('解除暂停', 'Resume sharing') : t('暂停数据共享', 'Pause data sharing'), async () => {
    if (paused) {
      if (!await ensureReauth(t('解除暂停需要本机密码。已撤销的授权不会恢复。', 'Enter your local password to resume. Revoked permissions will stay revoked.'), { action: 'resume', target: 'outbound' })) return;
      if (!action.isConnected) return;
      await api.post('/privacy/resume');
      toast(t('已解除暂停，原授权仍已撤销。', 'Sharing resumed. Earlier permissions remain revoked.'), 'ok');
    } else {
      if (!await confirmDialog(t('暂停所有档案的数据共享', 'Pause sharing for all profiles'), description + t('已交付但仍有投递记录的授权也会撤销。恢复共享后需要重新授权。', ' Completed permissions with retained deliveries will also be revoked. New consent is required after resuming.'), { danger: true, confirmLabel: t('暂停并撤销授权', 'Pause and revoke') })) return;
      if (!action.isConnected) return;
      try {
        const { revokedCount } = await api.post('/privacy/kill-switch');
        toast(t('已暂停共享，本机撤销了 ', 'Sharing paused. Local permissions revoked: ') + revokedCount + t(' 项授权。', '.'), 'ok');
      } finally {
        // A partial revocation can still have paused the local service.
        await ctx.rerender();
      }
      return;
    }
    await ctx.rerender();
  }, paused ? 'sm' : 'danger sm');
  return card({ title: t('数据共享', 'Data sharing'), sub: t('所有档案', 'All profiles'), actions: [action], body: [
    paused ? notice(t('已暂停数据共享。解除暂停不会恢复已撤销的授权。', 'Data sharing is paused. Resuming will not restore revoked permissions.'), 'warn') : h('p', {}, description),
    h('p', { class: 'lm-small lm-muted' }, t('暂停范围限于资料共享服务。DSH 对话、公开邀请下载和远程备份另行控制。', 'This pause applies to the data sharing service. DSH chats, public invitation downloads and remote backups have separate controls.')),
    pending ? notice(t('仍有 ', 'Pending revocations: ') + pending + t(' 项撤销等待服务端确认。', ' awaiting server confirmation.') + (privacy.rehearsal ? t('可在下方重试。', ' Retry below.') : t('当前无法向原服务重试。', ' The original service is unavailable for retries.')), 'warn') : null,
    privacy.rehearsal && (!paused || pending) ? reconcile(ctx, paused) : null,
  ] });
}

function reconcile(ctx, paused) {
  const label = paused ? t('重试撤销', 'Retry revocations') : t('核对交付与随访', 'Check deliveries and follow-ups');
  const check = busy(label, async () => {
    if (!paused && !await confirmDialog(label, t('将联系演练服务，重试撤销、核对凭证和回传结果，并发送已授权且到期的随访数据。', 'This contacts the rehearsal service to retry revocations, check vouchers and returned results, and send authorized follow-up data that is due.'), { confirmLabel: t('继续核对', 'Continue') })) return;
    if (!check.isConnected) return;
    const data = await api.post('/privacy/reconcile');
    toast(t('撤销已确认 ', 'Revocations confirmed: ') + data.revokesDelivered + t(' 项，新增凭证 ', '. New vouchers: ') + data.vouchersUnblinded + t(' 张，收到结果 ', '. Results received: ') + data.resultsReceived + t(' 份，发送随访 ', '. Follow-ups sent: ') + data.subscriptionsPushed + t(' 次。', '.') +
      (data.problems?.length ? t('另有 ', ' Additional issues: ') + data.problems.length + t(' 项未完成。', '.') : ''), data.problems?.length ? 'warn' : 'ok');
    ctx.rerender();
  }, 'sm');
  return check;
}

function grantsCard(ctx, data, privacy) {
  const profile = ctx.profileId;
  return card({ title: t('当前档案的授权', 'Permissions for this profile'), sub: data.grants.filter(g => g.status === 'active').length + t(' 项有效', ' active'),
    body: table([t('用途', 'Purpose'), t('授权编号', 'Permission ID'), t('状态', 'Status'), t('授权时间', 'Granted'), t('下次随访或到期时间', 'Next follow-up or expiry'), ''], data.grants, g => [
      SCENARIOS[g.scenarioType] ?? g.scenarioType,
      h('span', { title: g.grantId }, fmt.short(g.grantId, 16)),
      badge(...(GRANT_STATUS[g.status] ?? [g.status, 'muted'])), fmt.time(g.createdAt),
      g.revokedAt ? t('已撤销 ', 'Revoked ') + fmt.time(g.revokedAt) : g.nextSyncAt ? t('随访 ', 'Follow-up ') + fmt.time(g.nextSyncAt) : fmt.time(g.expiresAt),
      ['active', 'completed'].includes(g.status) ? busy(t('撤销', 'Revoke'), async event => {
        const control = event.target;
        const note = privacy ? t('同时关闭研究会话，并尝试通知原服务。', ' Research chats will close and the original service will be notified if reachable.') : t('当前无法确认服务端撤销状态。', ' Server revocation cannot be confirmed at this time.');
        if (!await confirmDialog(t('撤销这项授权', 'Revoke this permission'), t('将停止本机后续交付。', 'Future deliveries from this device will stop.') + note + t('已下载的资料无法收回。', ' Downloaded data cannot be recalled.'), { danger: true, confirmLabel: t('撤销授权', 'Revoke permission') })) return;
        if (!control.isConnected || ctx.profileId !== profile) return;
        const result = await api.post(privacy ? '/privacy/revoke' : '/ui/grants/revoke', { profile_id: profile, grant_id: g.grantId });
        toast(result.localOnly || result.pendingRevokes ? t('本机已撤销，服务端仍有撤销待确认。', 'Revoked locally. Server confirmation is pending.') : t('本机授权已撤销。', 'Permission revoked locally.'), 'ok');
        ctx.rerender();
      }, 'sm danger') : null,
    ], { emptyMessage: t('当前档案没有共享授权。', 'No sharing permissions for this profile.') }) });
}

function rewards(ctx, data, privacy) {
  const profile = ctx.profileId;
  const holder = h('div', { class: 'lm-stack' });
  const panel = h('details', { class: 'lm-details' }, h('summary', {}, t('研究凭证与奖励', 'Research vouchers and rewards')), holder);
  panel.addEventListener('toggle', async () => {
    if (!panel.open || holder.childElementCount) return;
    const ledger = privacy ? await api.get(query('/privacy/wallet', { profile_id: profile })).catch(() => null) : null;
    if (profile !== ctx.profileId || !panel.isConnected) return;
    const { balance } = data;
    const vouchers = ledger?.vouchers ?? data.vouchers;
    holder.replaceChildren(
    kv([[t('可兑现', 'Available'), fmt.usd(balance.readyCents)], [t('待入账', 'Pending'), fmt.usd(ledger?.wallet?.pendingUsdCents ?? balance.unclaimedCents)], [t('已兑现或捐赠', 'Redeemed or donated'), fmt.usd(balance.redeemedCents + balance.donatedCents)]]),
    vouchers.length ? table([t('凭证', 'Voucher'), t('关联授权', 'Permission'), t('金额', 'Amount'), t('状态', 'Status'), t('签发时间', 'Issued'), t('兑现时间', 'Redeemed'), ''], vouchers, v => [
      v.voucherId ? fmt.short(v.voucherId, 18) : t('待签发', 'Awaiting issue'), fmt.short(v.grantId, 16), fmt.usd(v.amountUsdCents), badge(...(VOUCHER_STATUS[v.status] ?? [v.status, 'muted'])),
      fmt.time(v.issuedAt), fmt.time(v.redeemedAt),
      privacy?.rehearsal && !privacy.outboundPaused && v.voucherId && v.status === 'ready'
        ? button(t('演练兑现', 'Test redemption'), () => redeemDialog(ctx, v), 'sm') : null,
    ]) : empty(t('当前档案没有研究凭证。', 'No research vouchers for this profile.')));
  });
  return panel;
}

function redeemDialog(ctx, voucher) {
  const profile = ctx.profileId;
  const kind = select([['llm_credits', t('算力额度', 'Compute credits')], ['fiat', t('现金', 'Cash')], ['donation', t('捐赠', 'Donation')]], { 'aria-label': t('兑现方式', 'Redemption method') });
  const target = input({ placeholder: t('使用演练账户', 'Use a test account'), 'aria-label': t('收款或捐赠目标', 'Payment or donation recipient') });
  const view = modal({ title: t('演练兑现 ', 'Test redemption ') + fmt.usd(voucher.amountUsdCents), body: [
    notice(t('结算服务将收到凭证和收款目标。请勿填写真实账户。', 'The settlement service receives the voucher and recipient. Do not enter a real account.'), 'warn'), field(t('兑现方式', 'Redemption method'), kind), field(t('收款或捐赠目标', 'Payment or donation recipient'), target),
  ], actions: [button(t('取消', 'Cancel'), () => view.close()), busy(t('确认兑现', 'Confirm redemption'), async () => {
    const payout = { type: kind.value, target: target.value.trim() };
    if (!payout.target) throw new InputError(t('请填写收款或捐赠目标。', 'Enter a payment or donation recipient.'));
    if (!await ensureReauth(t('确认兑现到 ', 'Confirm redemption to ') + payout.target, { action: 'redeem', target: voucher.voucherId, payout })) return;
    if (profile !== ctx.profileId || !view.root.isConnected) return;
    const result = await api.post('/privacy/redeem', { voucher_id: voucher.voucherId, payout });
    view.close();
    toast(t('已提交，回执编号 ', 'Submitted. Receipt ID ') + result.receiptId, 'ok');
    ctx.rerender();
  }, 'primary')] });
}

function audit(ctx) {
  const profile = ctx.profileId;
  const holder = h('div', {});
  const types = select([['', t('全部事件', 'All events')]], { 'aria-label': t('筛选操作记录', 'Filter activity') });
  const panel = h('details', { class: 'lm-details' }, h('summary', {}, t('本机操作记录', 'Local activity')), types, holder);
  let request = 0;
  const draw = async () => {
    const id = ++request;
    try {
      const data = await api.get(query('/ui/audit', { limit: types.value ? 200 : 2000, profile_id: profile, type: types.value }));
      if (!panel.isConnected || profile !== ctx.profileId || id !== request) return;
      if (!types.value && types.options.length === 1) {
        for (const type of [...new Set(data.events.map(e => e.eventType))].sort()) types.append(h('option', { value: type }, type));
      }
      holder.replaceChildren(
        data.chain.ok ? badge(t('记录完整性检查通过', 'Record integrity verified'), 'ok') : badge(t('第 ', 'Record ') + data.chain.firstBrokenSeq + t(' 条记录未通过完整性检查', ' failed the integrity check'), 'bad'),
        table([t('序号', 'Number'), t('时间', 'Time'), t('事件', 'Event'), t('来源', 'Source'), t('摘要', 'Summary')], data.events.slice(0, 200), e => [
          String(e.seqId), fmt.time(e.createdAt), e.eventType, e.actor,
          h('span', { class: 'lm-small', title: JSON.stringify(e.payload) }, fmt.short(JSON.stringify(e.payload), 80)),
        ], { emptyMessage: t('未找到对应记录。', 'No matching activity.') }));
    } catch (error) { if (id === request) holder.replaceChildren(errorNotice(error, busy(t('重试', 'Retry'), draw, 'sm'))); }
  };
  types.addEventListener('change', draw);
  panel.addEventListener('toggle', () => { if (panel.open && !request) void draw(); });
  return panel;
}

export async function render(root, ctx) {
  const profile = ctx.profileId;
  root.append(h('h2', { class: 'lm-vault-title' }, t('隐私与备份', 'Privacy and backup')), passwordCard(ctx), backupCard(ctx));
  // Keep editing and recovery dialogs alive when only sharing permissions change.
  const sharing=h('div',{class:'lm-stack'});
  root.append(sharing,audit(ctx));
  let request=0;
  const refresh=async()=>{
    const generation=++request;
    const [privacy,data]=await Promise.all([
      ctx.services.privacy ? api.get('/privacy/status').catch(()=>null) : null,
      api.get(query('/ui/grants',{profile_id:profile})).catch(error=>({error})),
    ]);
    if(!sharing.isConnected || profile!==ctx.profileId || generation!==request)return;
    const local=Object.assign(Object.create(ctx),{rerender:refresh});
    sharing.replaceChildren(sharingCard(local,privacy));
    if(data.error)sharing.append(errorNotice(data.error,busy(t('重试','Retry'),refresh,'sm')));
    else sharing.append(grantsCard(local,data,privacy),rewards(local,data,privacy));
  };
  await refresh();
}
