// Public invitations, local screening and an optional rehearsal are separate decisions.
import { t } from '../language.js';
import { WEARABLE_LABEL } from './overview.js';
import {InputError, api, query, sse } from '../api.js';
import { badge, busy, button, card, confirmDialog, empty, field, fmt, h, input, kv, modal, notice, pre, promptText, qr, table, tabs, textarea, toast } from '../ui.js';
import { configureResearch, ensureReauth, errorNotice, matchBadge, matchSummary, SCENARIOS } from './common.js';

const TRUST_LABEL = { A: [t('机构等级 A', 'Organization grade A'), 'ok'], B: [t('机构等级 B', 'Organization grade B'), ''], C: [t('机构等级 C', 'Organization grade C'), 'warn'], unverified: [t('机构未核实', 'Unverified organization'), 'warn'] };
const VERDICT = { MET: [t('满足', 'Met'), 'ok'], NOT_MET: [t('不满足', 'Not met'), 'bad'], UNKNOWN_MISSING_TEST: [t('缺少检查', 'Missing test'), 'warn'], UNKNOWN_AMBIGUOUS: [t('不确定', 'Uncertain'), 'warn'] };

const trustBadge = (grade) => {
  const [label, kind] = TRUST_LABEL[grade] ?? [grade ? t(`机构等级 ${grade}`, `Organization grade ${grade}`) : t('机构等级未标注', 'No organization grade'), 'muted'];
  return badge(label, kind);
};

function detailButton(ctx, demandId) {
  const profile = ctx.profileId;
  return button(t('查看详情', 'View details'), async event => {
    const control = event.currentTarget;
    try {
      const detail = await api.get(query('/match/demand', { demand_id: demandId, profile_id: ctx.profileId }));
      if (profile !== ctx.profileId || !control.isConnected) return;
      const m = detail.manifest ?? {};
      const view = modal({
        title: m.title?.zh ?? m.title?.en ?? demandId,
        wide: true,
        body: [
          h('div', { class: 'lm-row' }, trustBadge(m.publisher?.kyb_trust_grade), m.publisher?.ethics_attestation?.irb_or_ec_id ? badge(`IRB/EC ${m.publisher.ethics_attestation.irb_or_ec_id}`, 'ok') : badge(t('未提供伦理审批编号', 'No ethics approval ID supplied'), 'warn'), badge(SCENARIOS[m.scenario_type] ?? m.scenario_type ?? '')),
          kv([
            [t('机构', 'Organization'), m.publisher?.org_name],
            [t('机构类型', 'Organization type'), m.publisher?.org_type],
            [t('伦理委员会', 'Ethics committee'), m.publisher?.ethics_attestation?.issuing_board],
            [t('协议', 'Agreement'), /^https?:\/\//i.test(m.publisher?.ethics_attestation?.dua_url ?? '') ? h('a', { href: m.publisher.ethics_attestation.dua_url, target: '_blank', rel: 'noopener noreferrer' }, t('打开数据使用协议（外部网站）', 'Open data use agreement (external site)')) : undefined],
            [t('到期', 'Expires'), m.expires_at ? fmt.date(m.expires_at) : undefined],
            [t('资料来源要求', 'Required data source'), m.min_provenance_tier],
            [t('请求的数据', 'Requested data'), `${(m.requested_data_schema?.fhir_resource_types ?? []).join(', ')}` + t(' · 保留 ', ' · Retained for ') + (m.requested_data_schema?.retention_days ?? '—') + t(' 天', ' days')],
            [t('公开记录核验', 'Public record check'), detail.verified ? t(`第 ${detail.leafIndex} 项已核验`, `Entry ${detail.leafIndex} verified`) : t('未验证', 'Not verified'), ],
            [t('本机规则', 'Local rules'), detail.policy ? (detail.policy.allowed ? t('允许初筛', 'Screening allowed') : (detail.policy.reasons ?? []).join(t('。', '. '))) : t('无档案规则', 'No profile rules')],
          ]),
          (m.stage2_llm_criteria ?? []).length ? h('div', {}, h('strong', {}, t('还需核对的条件', 'Conditions to review')), h('ol', { class: 'lm-small' }, ...m.stage2_llm_criteria.map((c) => h('li', {}, typeof c === 'string' ? c : (c.text ?? JSON.stringify(c)))))) : null,
          detail.stage1 ? h('details', {}, h('summary', {}, t('查看本机初筛依据', 'Review local screening evidence')), pre(detail.stage1)) : null,
          h('details', {}, h('summary', { class: 'lm-small lm-muted' }, t('查看原始说明', 'View original description')), pre(detail)),
        ],
        actions: [button(t('关闭', 'Close'), () => view.close(), 'primary')],
      });
    } catch (error) {
      toast(error.message, 'bad');
    }
  }, 'sm');
}

async function consentFlow(ctx, item, canSend) {
  const profile = ctx.profileId;
  let preview;
  try {
    preview = await api.post('/privacy/preview', { profile_id: ctx.profileId, demand_id: item.demandId });
  } catch (error) {
    toast(error.message, 'bad');
    return;
  }
  if (profile !== ctx.profileId || profile !== preview.profileId || preview.demandId !== item.demandId) return;
  const spans = (preview.replacedFreeTextSpans ?? []).slice(0, 40);
  const contactPhone = input({ placeholder: t('可选', 'Optional') });
  const contactEmail = input({ placeholder: t('可选', 'Optional'), type: 'email' });
  const risk = input({ placeholder: 'I UNDERSTAND GENOMIC RISK' });
  const picker = h('div', { class: 'lm-stack lm-small' });
  for (const uid of preview.resourceUids ?? []) picker.append(h('label', { class: 'lm-check' }, h('input', { type: 'checkbox', value: uid, checked: false }), h('span', { class: 'lm-mono' }, uid)));
  const view = modal({
    title: t('本机预览 · ', 'Local preview · ') + item.title,
    wide: true,
    body: [
      notice(canSend ? t('仅用于本机演练，确认前请核对接收方和内容。', 'Rehearsal only. Verify the recipient and contents before confirming.') : t('这里只能查看预览，未开放对外发送。', 'Preview only. External sharing is unavailable.')),
      h('div', { class: 'lm-row' }, badge(SCENARIOS[preview.scenarioType] ?? preview.scenarioType),
        preview.identifiable ? badge(t('含可识别资料', 'Includes identifying data'), 'warn') : badge(t('已处理部分标识，仍需核对', 'Some identifiers were processed. Review required.'), 'warn')),
      preview.followUp ? notice([
        h('strong', {}, t('每 ', 'Every ') + preview.followUp.everyDays + t(' 天同步一次，最长 ', ' days for up to ') + preview.followUp.totalDays + t(' 天', ' days')),
        h('p', {}, t('穿戴指标 · ', 'Wearable measures · '), preview.followUp.metrics.map(m => WEARABLE_LABEL[m] ?? m).join(t('、', ', ')) || t('无', 'None')),
        h('span', {}, t('后续随访包含以上指标的每日汇总，可能重复发送已授权的病历和组学资料。可在「隐私与备份」撤销。', 'Follow-ups include daily summaries of these measures and may resend authorized medical and omics records. Revoke permission in Privacy and backup.')),
      ]) : null,
      notice(preview.humanSummary, preview.redactionEngine === 'presidio' ? '' : 'warn'),
      kv([
        [t('接收机构', 'Recipient'), preview.orgName],
        [t('研究编号', 'Study ID'), h('span', { class: 'lm-mono' }, preview.studyPseudonym)],
        preview.scenarioType === 'A_trial' ? [t('日期', 'Dates'), t('保留原始日期', 'Original dates retained')] : [t('日期偏移', 'Date shift'), `${preview.dateShiftDays > 0 ? '+' : ''}${preview.dateShiftDays}` + t(' 天（相对间隔保留）', ' days (intervals preserved)')],
        [t('已移除标识', 'Removed identifiers'), `FHIR ${preview.removedIdentifierCount?.fhir ?? 0}` + t(' 处 · 组学 ', ' · Omics ') + (preview.removedIdentifierCount?.omics ?? 0) + t(' 处', ' ')],
        [t('研究奖励', 'Study reward'), preview.incentiveUsdCents ? fmt.usd(preview.incentiveUsdCents) : t('无', 'None')],
        [t('预览有效期至', 'Preview expires'), fmt.time(preview.expiresAt)],
      ]),
      spans.length ? h('details', {}, h('summary', {}, t('查看原文与替换内容（最多显示 40 处）', 'Original and replacement text (up to 40 excerpts)')),
        table([t('原文片段', 'Original excerpt'), t('替换为', 'Replacement')], spans, x => [x.original ?? x.text ?? JSON.stringify(x), x.replacement ?? x.placeholder ?? '—'])) : null,
      canSend && preview.scenarioType === 'A_trial' ? h('div', { class: 'lm-form lm-form--2' }, field(t('电话（选填）', 'Phone (optional)'), contactPhone), field(t('邮箱（选填）', 'Email (optional)'), contactEmail), h('div', { class: 'lm-span-2' }, h('div', { class: 'lm-small lm-muted' }, t('选择通过链接分享的病历', 'Choose records to share by link')), picker)) : null,
      canSend && preview.requiresGenomicRiskConfirmation ? field(t('研究要求完整原始组学文件。请原样输入确认短语', 'The study requests complete original omics files. Enter the exact confirmation phrase'), risk, t('全基因组可能识别本人及亲属。', 'A whole genome may identify you and your relatives.')) : null,
      h('details', {}, h('summary', { class: 'lm-small lm-muted' }, t('本机待核对内容（', 'Local content to review (') + (preview.exactPayloadJson ?? '').length + t(' 个字符）', ' characters)')), pre(preview.exactPayloadJson)),
      preview.omicsSlicePreview ? h('details', {}, h('summary', { class: 'lm-small lm-muted' }, t('组学切片预览（VCF）', 'Omics excerpt (VCF)')), pre(preview.omicsSlicePreview)) : null,
    ],
    actions: [
      button(canSend ? t('取消', 'Cancel') : t('关闭', 'Close'), () => view.close()),
      canSend ? busy(preview.scenarioType === 'A_trial' ? t('核对所选病历及联系方式', 'Review records and contact details') : t('授权并发送（演练）', 'Authorize and send (rehearsal)'), async () => {
        if (profile !== ctx.profileId || !view.root.isConnected) return;
        if (preview.requiresGenomicRiskConfirmation && risk.value.trim() !== 'I UNDERSTAND GENOMIC RISK') throw new InputError(t('请原样输入确认短语', 'Enter the exact confirmation phrase'));
        const body = { profile_id: preview.profileId, demand_id: item.demandId, scenario_type: preview.scenarioType, preview_id: preview.previewId };
        if (preview.requiresGenomicRiskConfirmation) body.genomic_risk_confirmation = risk.value.trim();
        if (preview.scenarioType === 'A_trial') {
          const uids = [...picker.querySelectorAll('input:checked')].map((c) => c.value);
          if (!uids.length) throw new InputError(t('请勾选要转介的病历。', 'Select records for the referral.'));
          const contact = { ...(contactPhone.value.trim() ? { phone: contactPhone.value.trim() } : {}), ...(contactEmail.value.trim() ? { email: contactEmail.value.trim() } : {}) };
          const review = await api.post('/privacy/preview', { profile_id: preview.profileId, demand_id: item.demandId, resource_uids: uids, contact });
          if (profile !== ctx.profileId || !view.root.isConnected || review.profileId !== profile || review.demandId !== item.demandId || review.scenarioType !== 'A_trial' || review.orgName !== preview.orgName) throw new InputError(t('接收方已改变，请重新选择。', 'The recipient changed. Select again.'));
          if (!(await confirmDialog(t('确认转介给 ', 'Confirm referral to ') + review.orgName, pre(JSON.parse(review.exactPayloadJson).fhir)))) return;
          body.resource_uids = uids;
          body.preview_id = review.previewId;
        }
        if (profile !== ctx.profileId || !view.root.isConnected) return;
        if (!(await ensureReauth(t('确认授权给 ', 'Confirm permission for ') + preview.orgName + t('，请输入本机密码', ' with your local password'), { action: 'consent', target: body.preview_id }))) return;
        if (profile !== ctx.profileId || !view.root.isConnected) return;
        const receipt = await api.post('/privacy/consent', body);
        view.close();
        if (profile !== ctx.profileId) return;
        const done = modal({
          title: t('授权完成', 'Permission granted'),
          body: [
            kv([
              [t('授权编号', 'Permission ID'), h('span', { class: 'lm-mono' }, receipt.grantId)],
              [t('用途', 'Purpose'), SCENARIOS[receipt.scenarioType] ?? receipt.scenarioType],
              [t('投递编号', 'Delivery ID'), receipt.dropId],
              [t('授权签名', 'Consent signature'), h('span', { class: 'lm-mono' }, receipt.econsentSignature)],
              [t('内容校验值', 'Content checksum'), h('span', { class: 'lm-mono' }, receipt.payloadSha256)],
              [t('时间', 'Time'), fmt.time(receipt.createdAt)],
            ]),
            receipt.shlUrl ? h('div', { class: 'lm-stack' }, kv([[t('试验中心链接', 'Trial site link'), h('a', { href: receipt.shlUrl, target: '_blank', rel: 'noopener noreferrer', class: 'lm-mono' }, receipt.shlUrl)], [t('链接密码', 'Link password'), h('strong', { class: 'lm-mono' }, receipt.shlPasscode)]]), h('div', { class: 'lm-row' }, qr(receipt.shlUrl))) : null,
            notice(t('可在「隐私与备份」撤销授权。已经下载的资料无法收回。', 'Revoke permission in Privacy and backup. Previously downloaded data cannot be recalled.')),
          ],
          actions: [button(t('完成', 'Done'), () => done.close(), 'primary')],
        });
        ctx.rerender();
      }, 'primary') : null,
    ],
  });
}

async function c2dFlow(ctx, item) {
  const profile = ctx.profileId;
  let result;
  try {
    result = await api.post('/privacy/c2d/prepare', { profile_id: ctx.profileId, demand_id: item.demandId });
  } catch (error) {
    toast(error.message, 'bad');
    return;
  }
  if (profile !== ctx.profileId) return;
  const rows = result.preview ?? [];
  const view = modal({
    title: t('本机计算结果 · ', 'Local results · ') + item.title,
    wide: true,
    body: [
      notice(t('仅用于隔离演练。请核对以下计算结果，确认后才会加密发送。', 'Isolated rehearsal only. Review the results before confirming encrypted delivery.'), 'warn'),
      kv([[t('输出字节数', 'Output bytes'), String(result.outputBytes ?? 0)], [t('审计', 'Audit'), result.audit ? pre(result.audit) : '—']]),
      rows.length ? pre(rows) : notice(t('脚本没有产出可发送的数值结果。', 'The script returned no numeric results to send.'), 'warn'),
    ],
    actions: [
      button(t('取消', 'Cancel'), () => view.close()),
      busy(t('确认发送这些结果（演练）', 'Confirm and send results (rehearsal)'), async () => {
        if (!rows.length || !result.previewId) throw new InputError(t('没有可核对的结果。', 'No results to review.'));
        if (!(await ensureReauth(t('确认发送计算结果，请输入本机密码', 'Enter your local password to send these results'), { action: 'compute', target: result.previewId }))) return;
        if (profile !== ctx.profileId || !view.root.isConnected) return;
        const receipt = await api.post('/privacy/c2d/send', { profile_id: profile, demand_id: item.demandId, preview: rows });
        view.close();
        if (profile !== ctx.profileId) return;
        const done = modal({ title: t('已发送', 'Sent'), body: kv([[t('授权编号', 'Permission ID'), receipt.grantId], [t('投递编号', 'Delivery ID'), receipt.dropId], [t('内容校验值', 'Content checksum'), h('span', { class: 'lm-mono' }, receipt.payloadSha256)], [t('时间', 'Time'), fmt.time(receipt.createdAt)]]), actions: [button(t('完成', 'Done'), () => done.close(), 'primary')] });
        ctx.rerender();
      }, 'primary'),
    ],
  });
}

function opportunityCard(ctx, item, privacy) {
  const profile = ctx.profileId;
  const value = item.valueProposition ?? {};
  const incentive = value.economic_incentive;
  const criteria = item.criteria ?? [];
  const expired = item.expiresAt && Date.parse(item.expiresAt) <= Date.now();
  const canSend = privacy?.rehearsal === true && privacy.outboundPaused === false;
  const compute = item.scenarioType === 'D_compute';
  return card({
    title: item.title, sub: item.org ?? t('机构未标注', 'Organization unspecified'),
    body: h('div', { class: 'lm-stack' },
      h('div', { class: 'lm-row' }, matchBadge(item.status), trustBadge(item.orgTrustGrade),
        SCENARIOS[item.scenarioType] ?? item.scenarioType, item.expiresAt ? t('截止 ', 'Deadline ') + fmt.date(item.expiresAt) : null),
      kv([
        [t('研究方说明', 'Study description'), value.clinical_benefit_summary],
        [t('研究奖励', 'Study reward'), incentive?.enabled ? fmt.usd(incentive.per_participant_usd_cents) : t('无', 'None')],
        [t('研究方预计反馈', 'Expected feedback'), value.return_of_results?.promised ? value.return_of_results.description ?? t('预计提供结果', 'Results expected') : null],
      ]),
      h('details', {}, h('summary', {}, t('初筛依据', 'Screening evidence')),
        kv([[t('初筛时间', 'Screened'), fmt.time(item.evaluatedAt)], [t('匹配分数', 'Match score'), fmt.pct(item.score)]]),
        criteria.length ? table([t('条件', 'Criterion'), t('判断', 'Result'), t('依据', 'Evidence')], criteria, c => [c.criterionId ?? c.id,
          badge(...(VERDICT[c.verdict] ?? [c.verdict ?? '—', 'muted'])), c.evidenceQuote ?? c.quote]) : null,
        item.transparencyProof ? h('details', {}, h('summary', {}, t('公开记录凭据', 'Public record proof')), pre(item.transparencyProof)) : null),
      h('div', { class: 'lm-row' },
        detailButton(ctx, item.demandId),
        expired ? badge(t('已过期', 'Expired'), 'muted') : !privacy || (compute && !canSend) ? null :
          busy(compute ? t('运行机构脚本（演练）', 'Run study script (rehearsal)') : t('本机预览', 'Local preview'), () => compute ? c2dFlow(ctx, item) : consentFlow(ctx, item, canSend), 'primary sm'),
        !expired && canSend && item.scenarioType === 'A_trial' ? busy(t('联系协调员（演练）', 'Contact coordinator (rehearsal)'), () => chatDialog(ctx, item), 'sm') : null,
        busy(t('忽略邀请', 'Dismiss'), async () => {
          if (profile !== ctx.profileId) return;
          await api.post('/match/dismiss', { profile_id: profile, demand_id: item.demandId });
          ctx.rerender();
        }, 'ghost sm'))),
  });
}

const policyLink = () => h('a', { href: '#exchange?tab=policy' }, t('查看研究规则', 'Review study rules'));
const privacyLink = () => h('a', { href: '#ledger' }, t('管理已有授权', 'Manage permissions'));

async function opportunitiesTab(holder, ctx, batch) {
  const profile = ctx.profileId;
  const subject = ctx.state.activeProfile;
  const matching = subject?.allowDemandMatching === true;
  const live = () => profile === ctx.profileId && holder.isConnected;
  const path = name => query('/match/' + name, { profile_id: profile });
  const [rules, demands, list, privacy] = await Promise.all([
    api.get(path('policy')).catch(error => ({ error })),
    api.get(path('demands')).catch(error => ({ error })),
    matching ? api.get(path('opportunities')).catch(error => ({ error })) : { opportunities: [] },
    matching && ctx.services.privacy ? api.get('/privacy/status').catch(() => null) : null,
  ]);
  if (!live()) return;
  const allowed = rules.effective?.sync_enabled === true;
  const update = busy(t('联网更新邀请', 'Check online for invitations'), async () => {
    const status = await api.get('/match/status');
    if (!live()) return;
    const host = new URL(status.relayUrl).host;
    if (!await confirmDialog(t('联网更新邀请', 'Check online for invitations'), t('将连接 ', 'Connect to ') + host + t(' 下载公开研究邀请，更新本机所有档案共用的邀请列表。', ' to download public study invitations and refresh the shared list for all profiles on this device.'), { confirmLabel: t('下载邀请', 'Download invitations') }) || !live()) return;
    const stats = await api.post('/match/sync');
    if (!live()) return;
    toast(t('新增 ', 'New invitations: ') + stats.newDemands + t(' 项，未通过核验 ', '. Failed verification: ') + stats.rejectedInvalidProofs + t(' 项，撤回 ', '. Withdrawn: ') + stats.revokedRemoved + t(' 项。', '.'), 'ok');
    await opportunitiesTab(holder, ctx);
  }, 'sm');
  const screen = busy(t('在本机初筛', 'Screen locally'), async () => {
    if (!live()) return;
    const run = await api.post('/match/run', { profile_id: profile });
    if (live()) await opportunitiesTab(holder, ctx, run);
  }, 'primary sm');
  holder.replaceChildren(card({
    title: subject?.displayName ?? t('当前档案', 'Current profile'),
    sub: t('本机匹配', 'Local matching ') + (matching ? t('已开启', 'on') : t('已关闭', 'off')) + t(' · 人数统计', ' · Participant counts ') + (subject?.allowAnonymousCount === true ? t('已允许', 'allowed') : t('已关闭', 'off')),
    actions: [button(t('研究偏好', 'Research preferences'), () => configureResearch(ctx), 'sm')],
    body: [
      h('p', {}, matching ? t('初筛按本机规则核对已有资料。符合部分条件时，仍需核对其余要求。', 'Screening checks existing records against local rules. A partial match still needs review.') : t('可先浏览本机已有邀请。开启匹配后，才能用当前档案初筛。', 'Browse invitations already on this device. Enable matching to screen this profile.')),
      h('div', { class: 'lm-row lm-small' }, t('本机匹配不会自动提交人数统计。', 'Local matching does not automatically submit participant counts.'), privacyLink()),
      matching && privacy ? h('p', { class: 'lm-small lm-muted' }, privacy.outboundPaused ? t('数据共享已暂停。', 'Data sharing is paused.') :
        privacy.rehearsal ? t('当前为合成资料演练。', 'Rehearsal with synthetic data.') : t('当前可在本机核对资料，未开放对外联系或发送。', 'Local review is available. External contact and sending are unavailable.')) : null,
    ],
  }));
  if (rules.error || demands.error || list.error) {
    holder.append(errorNotice(rules.error ?? demands.error ?? list.error, busy(t('重试', 'Retry'), () => opportunitiesTab(holder, ctx))));
    return;
  }
  if (batch) holder.append(notice(matchSummary(batch), batch.deferred ? 'warn' : ''));
  if (matching && allowed) for (const item of list.opportunities) holder.append(opportunityCard(ctx, item, privacy));
  holder.append(card({
    title: t('已下载的公开邀请', 'Downloaded invitations'), sub: demands.demands.length + t(' 项', ' invitations'),
    actions: allowed ? [update, matching && demands.demands.length ? screen : null] : [],
    body: [
      allowed ? null : notice([rules.problem ? t('研究规则有误，下载和初筛已停用。', 'Study rules are invalid. Downloads and screening are disabled.') : t('研究规则未允许下载和初筛。', 'Study rules do not allow downloads or screening.'), policyLink()]),
      demands.demands.length ? table([t('研究名称', 'Study'), t('机构', 'Organization'), t('类型', 'Type'), t('初筛结果', 'Screening result'), t('截止日期', 'Deadline'), ''], demands.demands, d => [
        d.title, d.org ?? '—', SCENARIOS[d.scenarioType] ?? d.scenarioType ?? '—',
        !d.verified ? badge(t('未核验', 'Unverified'), 'warn') : !matching || !allowed ? t('未启用', 'Off') : d.match ? matchBadge(d.match.status) : t('未判定', 'Not screened'),
        fmt.date(d.expiresAt), detailButton(ctx, d.demandId),
      ]) : null,
    ],
  }));
}

async function chatDialog(ctx, item) {
  const profile = ctx.profileId;
  const session = await api.post('/privacy/chat/open', { profile_id: profile, demand_id: item.demandId });
  if (profile !== ctx.profileId) return;
  const room = { room_token: session.roomToken };
  const { sessions } = await api.get('/privacy/chat/sessions');
  if (profile !== ctx.profileId) return;
  const messages = h('div', { class: 'lm-chat' });
  const bound = sessions.some(s => s.roomToken === session.roomToken && s.boundPeerKey);
  const close = sse(query('/privacy/chat/messages', room), {
    message: event => {
      if (profile !== ctx.profileId) return;
      messages.append(h('div', { class: 'lm-msg' + (event.self ? ' lm-msg--self' : '') }, event.text,
        h('div', { class: 'lm-meta' }, fmt.time(event.at))));
    },
  });
  const peerKey = input({ placeholder: t('粘贴对方的邀请码', 'Paste their invitation code'), 'aria-label': t('协调员邀请码', 'Coordinator invitation code'), autocomplete: 'off' });
  const text = input({ placeholder: t('输入演练消息', 'Enter a rehearsal message'), 'aria-label': t('演练消息', 'Rehearsal message'), autocomplete: 'off',
    onkeydown: event => {
      if (event.key === 'Enter' && !event.isComposing) {
        event.preventDefault();
        send.click();
      }
    },
  });
  const send = busy(t('发送', 'Send'), async () => {
    const value = text.value.trim();
    if (!value || profile !== ctx.profileId || !send.isConnected) return;
    await api.post('/privacy/chat/send', { ...room, text: value });
    if (text.value.trim() === value) text.value = '';
  }, 'primary');
  const pairing = h('div', { class: 'lm-stack', hidden: bound },
    h('p', {}, t('将自己的邀请码单独发给试验协调员，再输入对方返回的邀请码。', 'Send your code separately to the trial coordinator, then enter their code.')),
    pre(session.inviteCode), qr(session.inviteCode), field(t('协调员邀请码', 'Coordinator invitation code'), peerKey),
    busy(t('确认绑定', 'Confirm connection'), async () => {
      if (!peerKey.value.trim() || profile !== ctx.profileId) return;
      await api.post('/privacy/chat/bind', { ...room, invite_code: peerKey.value.trim() });
      pairing.hidden = true;
      text.disabled = send.disabled = false;
      text.focus();
    }));
  text.disabled = send.disabled = !bound;
  const view = modal({
    title: t('研究咨询（演练） · ', 'Study chat (rehearsal) · ') + item.title, wide: true, onClose: close,
    body: [kv([[t('昵称', 'Nickname'), session.nickname], [t('会话到期', 'Chat expires'), fmt.time(session.expiresAt)]]), pairing,
      messages, h('div', { class: 'lm-row' }, text, send)],
    actions: [button(t('收起', 'Minimize'), () => view.close()), busy(t('结束会话', 'End chat'), async () => {
      await api.post('/privacy/chat/close', room);
      view.close();
      ctx.rerender();
    }, 'danger')],
  });
  ctx.onCleanup(view.close);
}

async function chatTab(holder, ctx) {
  const profile = ctx.profileId;
  if (!ctx.services.privacy) {
    holder.replaceChildren(notice(t('当前无法读取研究会话与统计记录。', 'Study chats and participant counts are unavailable.')));
    return;
  }
  const status = await api.get('/privacy/status');
  if (!holder.isConnected || profile !== ctx.profileId) return;
  const count = status.counting;
  holder.replaceChildren(
    card({ title: t('研究会话', 'Study chats'), sub: status.outboundPaused ? t('数据共享已暂停', 'Data sharing paused') : status.rehearsal ? t('合成资料演练', 'Synthetic rehearsal') : t('当前未开放对外咨询', 'External chat unavailable'),
      body: status.chats.length ? table([t('昵称', 'Nickname'), t('状态', 'Status'), t('协调员', 'Coordinator'), t('到期', 'Expires'), ''], status.chats, c => [
        c.nickname, c.connected ? t('已连接', 'Connected') : t('未连接', 'Disconnected'), c.boundPeerKey ? t('已绑定', 'Linked') : t('未绑定', 'Not linked'), fmt.time(c.expiresAt),
        busy(t('结束会话', 'End chat'), async () => {
          if (profile !== ctx.profileId) return;
          await api.post('/privacy/chat/close', { room_token: c.roomToken });
          ctx.rerender();
        }, 'sm'),
      ]) : empty(t('没有进行中的研究会话。', 'No active study chats.')) }),
    card({ title: t('本机人数统计', 'Participant counts'), sub: t('设备记录覆盖所有档案', 'This device’s counts cover all profiles'),
      body: [
        h('div', { class: 'lm-row' }, t('当前档案', 'Current profile is ') + (ctx.state.activeProfile?.allowAnonymousCount ? t('已允许', 'allowed') : t('未允许', 'not allowed')) + t('参与统计。', ' to participate in counts.'),
          button(t('研究偏好', 'Research preferences'), () => configureResearch(ctx), 'sm')),
        h('p', { class: 'lm-small lm-muted' }, t('本机初筛不会自动提交人数。提交还受研究规则和共享状态限制。', 'Local screening does not automatically submit counts. Submissions also depend on study rules and sharing status.')),
        count ? h('details', {}, h('summary', {}, t('查看设备统计记录', 'View counts on this device')),
          kv([[t('待提交', 'Pending'), String(count.queueLength)], [t('已提交', 'Submitted'), String(count.submitted)], [t('失败', 'Failed'), String(count.failed)],
            [t('本周期已提交', 'Submitted this period'), count.reportedThisEpoch ? t('是', 'Yes') : t('否', 'No')], [t('下个周期', 'Next period'), fmt.time(count.nextEpochAt)],
            [t('最近错误', 'Last error'), count.lastError]])) : null,
      ] }),
  );
  if (!status.rehearsal || status.outboundPaused || !ctx.state.activeProfile?.allowDemandMatching) return;
  const { opportunities } = await api.get(query('/match/opportunities', { profile_id: profile }));
  if (profile !== ctx.profileId || !holder.isConnected) return;
  const trials = opportunities.filter(item => item.scenarioType === 'A_trial' && (!item.expiresAt || Date.parse(item.expiresAt) > Date.now()));
  if (trials.length) holder.append(card({ title: t('可咨询的试验', 'Trials with chat'), body: trials.map(item =>
    h('div', { class: 'lm-row lm-row--between' }, item.title, busy(t('联系协调员（演练）', 'Contact coordinator (rehearsal)'), () => chatDialog(ctx, item), 'sm'))) }));
}

async function policyTab(holder, ctx) {
  const profile = ctx.profileId;
  const data = await api.get(query('/match/policy', { profile_id: profile }));
  if (profile !== ctx.profileId || !holder.isConnected) return;
  const rules = data.effective;
  const editor = textarea({ value: data.yaml ?? '', rows: 18, 'aria-label': t('研究规则文件', 'Study rules file') });
  const save = busy(t('保存研究规则', 'Save study rules'), async () => {
    const yaml = editor.value;
    const passphrase = await promptText({ title: t('替换所有档案的研究规则', 'Replace study rules for all profiles'), type: 'password', label: t('本机密码', 'Local password'),
      hint: t('保存会替换整份规则，包括邀请下载、人数统计和各档案的限制。', 'Saving replaces all rules, including invitation downloads, participant counts and profile restrictions.'), confirmLabel: t('确认替换', 'Confirm replacement') });
    if (!passphrase || profile !== ctx.profileId || !holder.isConnected || editor.value !== yaml) return;
    await api.put('/match/policy', { yaml, profile_id: profile, passphrase });
    toast(t('研究规则已保存。', 'Study rules saved.'), 'ok');
    await policyTab(holder, ctx);
  }, 'primary sm');
  holder.replaceChildren(
    card({ title: t('当前档案适用的规则', 'Rules for the current profile'),
      body: rules ? kv([
        [t('允许下载和初筛', 'Downloads and screening allowed'), rules.sync_enabled ? t('是', 'Yes') : t('否', 'No')],
        [t('允许人数统计', 'Participant counts allowed'), rules.participate_in_anonymous_counting ? t('是，仍需档案授权', 'Yes, profile consent also required') : t('否', 'No')],
        [t('核验公开记录', 'Public record verification'), rules.require_verified_transparency_log ? t('必须核验', 'Required') : t('未在规则中要求', 'Not required by these rules')],
        [t('允许的用途', 'Allowed purposes'), Object.entries(rules.allowed_scenarios ?? {}).filter(([, allowed]) => allowed).map(([key]) => SCENARIOS[key] ?? key).join(t('、', ', ')) || t('无', 'None')],
        [t('机构最低等级', 'Minimum organization grade'), rules.min_org_trust_grade], [t('每日最多提醒', 'Daily notification limit'), rules.max_notifications_per_day], [t('免打扰时段', 'Quiet hours'), rules.quiet_hours_local],
      ]) : notice(data.problem?.message ?? t('规则暂时无法读取。', 'Study rules unavailable.'), 'warn') }),
    h('details', { class: 'lm-details' }, h('summary', {}, t('高级设置 · 编辑所有档案的规则', 'Advanced · Edit rules for all profiles')),
      h('div', { class: 'lm-stack' },
        h('p', { class: 'lm-small' }, t('当前档案编号 ', 'Current profile ID '), h('code', {}, profile), t('。修改下载规则可能影响已配置的定时同步。', '. Changes to download rules can affect scheduled sync.')),
        field(t('研究规则文件（YAML）', 'Study rules (YAML)'), editor), h('div', {}, save))));
}

function logTab(holder, ctx) {
  const profile = ctx.profileId;
  const rows = h('div', { role: 'status' });
  const check = busy(t('联网核验', 'Verify online'), async () => {
    if (profile !== ctx.profileId || !holder.isConnected) return;
    const result = await api.get('/match/verify-log');
    if (profile !== ctx.profileId || !holder.isConnected) return;
    rows.replaceChildren(
      badge(result.consistent ? t('记录一致', 'Records match') : t('记录不一致', 'Records do not match'), result.consistent ? 'ok' : 'bad'),
      kv([[t('公开记录数', 'Public records'), result.treeSize], [t('一致的见证服务', 'Matching witnesses'), result.witnessAgreements], [t('不一致的见证服务', 'Disagreeing witnesses'), result.witnessDisagreements]]),
      result.problems?.length ? notice(h('ul', {}, result.problems.map(p => h('li', {}, p))), 'warn') : null,
      result.rootHash ? h('details', {}, h('summary', {}, t('查看校验值', 'View checksum')), pre(result.rootHash)) : null);
  }, 'sm');
  holder.replaceChildren(card({ title: t('核验公开邀请记录', 'Verify public invitations'), body: [
    h('p', {}, t('核验会连接邀请服务和已配置的见证服务。请先允许下载并更新一次邀请。', 'Verification connects to the invitation service and configured witnesses. Allow downloads and refresh invitations first.')), policyLink(),
    h('div', { class: 'lm-row' }, check), rows,
  ] }));
}

export async function render(root, ctx) {
  root.append(h('h2', { class: 'lm-vault-title' }, t('研究邀请', 'Research invitations')));
  if (!ctx.services.matcher) {
    root.append(notice([t('当前无法读取研究邀请。', 'Study invitations are unavailable.'), privacyLink()], 'warn'));
    return;
  }
  const sections = [
    ['opportunities', t('邀请列表', 'Invitations'), opportunitiesTab],
    ['chat', t('会话与统计', 'Chats and counts'), chatTab],
    ['policy', t('研究规则', 'Study rules'), policyTab],
    ['log', t('核验记录', 'Verification'), logTab],
  ];
  const tab = new URLSearchParams(location.hash.split('?')[1] ?? '').get('tab');
  const [active, , load] = sections.find(([id]) => id === tab) ?? sections[0];
  const holder = h('div', { class: 'lm-stack', role: 'tabpanel' }, t('正在载入…', 'Loading…'));
  root.append(h('section', { class: 'lm-data-tabs' },
    tabs(sections.map(([id, label]) => [id, label]), id => { location.hash = '#exchange?tab=' + id; }, active).root, holder));
  try { await load(holder, ctx); }
  catch (error) { holder.replaceChildren(errorNotice(error, busy(t('重试', 'Retry'), ctx.rerender, 'sm'))); }
}
