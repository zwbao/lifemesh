/** This view never accepts a URL from the user. The host owns both the destination and the frozen preview. */
import { t } from '../language.js';
import { api } from '../api.js';
import { button, h, modal, notice, promptText, toast } from '../ui.js';

const subtitle = (...text) => h('div', { class: 'lm-small lm-muted' }, ...text);
const formats = { table: t('表格', 'Table'), fhir: 'FHIR', feature: t('特征', 'Feature') };

export function offerFeedback(ctx, origin) {
  const profile = ctx.profileId;
  const request = (action, data = {}) => api.post('/ui/measurements/feedback', { profile_id: profile, action, ...data });
  const content = h('section', { class: 'lm-offer', 'aria-live': 'polite' });
  const cancel = button(t('取消', 'Cancel'), () => view.close());
  let submit;
  const action = button(t('获取公开词表', 'Download public terms'), () => phase === 'select' ? submit() : preview(), 'primary');
  let pending = false;
  let sent = false;
  let phase = 'start';
  const view = modal({
    title: t('帮助识别新指标 · ', 'Suggest a measurement · ') + ctx.state.activeProfile.displayName, body: content, actions: [cancel, action],
    onClose() {
      if (pending && !sent && phase !== 'sending' && ctx.profileId === profile) void request('cancel').catch(() => {});
    },
  });
  const current = () => view.root.isConnected && profile === ctx.profileId;
  content.append(h('strong', {}, t('在本机查找未识别的指标', 'Find unsupported measurements on this device')),
    h('p', {}, t('从 ', 'Download the public terms from '), h('bdi', {}, origin), t(' 下载公开词表。对方可见网络地址。这一步只在本机匹配，不发送反馈。', '. The service sees your IP address. Matching runs locally and sends no feedback in this step.')),
    subtitle(t('下一步可以选择一项，先核对再发送。报告、文件名、档案和读数留在本机。', 'You can review one item before sending it. Reports, file names, profile details and readings stay on this device.')));

  function failure(e) {
    if (!current()) return;
    phase = 'start';
    cancel.textContent = t('取消', 'Cancel');
    action.disabled = false;
    action.textContent = t('重新预览', 'Preview again');
    content.replaceChildren(notice(e.message, 'warn'), subtitle(t('不会自动重试。重新预览前请检查接收方 ', 'No automatic retry. Before trying again, check the recipient at '), origin));
  }

  async function preview() {
    if (phase !== 'start' || !current()) return;
    phase = 'loading';
    action.disabled = true;
    pending = true;
    action.textContent = t('本机匹配中…', 'Checking locally…');
    try {
      const result = await request('preview');
      if (!current()) return;
      show(result);
    } catch (e) { failure(e); }
  }

  function show({ choices, destination, limited, unmatched, sent: alreadySent }) {
    phase = 'select';
    const bounds = limited ? subtitle(t('本次只检查了最近一部分记录。', 'Only a sample of recent records was checked.')) : null;
    if (!choices.length) {
      content.replaceChildren(h('strong', {}, alreadySent ? t('已反馈的项目无需重复发送', 'These items were already submitted') : t('未找到可反馈的公开条目', 'No matching public terms')),
        h('p', {}, unmatched ? t('有些记录找不到对应的公开编码。未识别的原始字段会保留在本机。', 'Some records have no matching public code. Unrecognized fields stay on this device.') : t('暂时没有新的匹配项。', 'No new matches found.')),
        subtitle(t('本次没有发送反馈。识别规则更新后，可重新识别原件。', 'No feedback was sent. New definitions can help read the originals later.')));
      if (bounds) content.append(bounds);
      action.remove();
      cancel.textContent = t('完成', 'Done');
      return;
    }
    let selection;
    const raw = h('pre', { class: 'lm-pre lm-small' });
    const consent = h('input', { type: 'checkbox' });
    const details = h('div', { class: 'lm-offer-review', hidden: true },
      h('details', {}, h('summary', {}, t('查看完整发送内容', 'Review everything to be sent')), raw),
      subtitle(t('接收方 ', 'Recipient '), h('bdi', {}, destination)),
      h('p', {}, t('公开编码和方法可能透露你做过的检测。服务端可见网络地址。反馈会汇总计数，发送后无法单独撤回。', 'Codes and methods may reveal which tests you took. The recipient sees your IP address. Feedback is counted in aggregate and cannot be withdrawn individually.')),
      h('label', { class: 'lm-offer-confirm' }, consent, t('我同意仅发送这一次，用于改善识别', 'I agree to send this item once to improve recognition')));
    consent.addEventListener('change', () => { action.disabled = !consent.checked || !selection; });
    const list = h('div', { class: 'lm-offer-items', role: 'radiogroup', 'aria-label': t('选择一项兼容性反馈', 'Choose one item') });
    for (const choice of choices) {
      const radio = h('input', { type: 'radio', name: 'signal' });
      const s = choice.report.signal;
      radio.addEventListener('change', () => {
        selection = choice.report.nonce;
        consent.checked = false;
        action.disabled = true;
        raw.textContent = JSON.stringify(choice.report, null, 2);
        details.hidden = false;
      });
      list.append(h('label', {}, radio, h('div', {}, h('strong', {}, choice.title),
        subtitle(formats[s.source], ' · ', choice.detail), subtitle(s.marker, ' / ', s.context))));
    }
    action.textContent = t('发送这一项', 'Send this item');
    action.disabled = true;
    content.replaceChildren(h('strong', {}, t('选择一项反馈', 'Choose one item')), list,
      subtitle(t('不会附带检测值、文件名、档案或 DSH 账号。随机回执编号仅用于防止重复计数。', 'No readings, file names, profiles or DSH account details are included. A random receipt ID prevents duplicate counts.')));
    if (bounds) content.append(bounds);
    content.append(details);
    submit = async () => {
      if (phase !== 'select' || !selection || !consent.checked || !current()) return;
      phase = 'confirm';
      const passphrase = await promptText({ title: t('确认这次反馈', 'Confirm feedback'), label: t('本机密码', 'Local password'), type: 'password', confirmLabel: t('确认发送', 'Confirm and send'),
        hint: t('密码只在本机验证，不会发给反馈服务。', 'Your password is checked on this device and is not sent to the feedback service.') });
      if (!current()) return;
      if (!passphrase) { phase = 'select'; return; }
      phase = 'sending';
      action.disabled = true;
      action.textContent = t('发送中…', 'Sending…');
      cancel.textContent = t('关闭', 'Close');
      for (const node of content.querySelectorAll('input')) node.disabled = true;
      try {
        await request('send', { nonce: selection, consent: true, passphrase });
        sent = true;
        if (!current()) return;
        view.close();
        toast(t('反馈已提交，已计入需求统计。', 'Feedback received and counted.'), 'ok');
      } catch (e) { failure(e); }
    };
  }
}
