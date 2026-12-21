/** Local context for a question. Keep the draft only for the current,
 * unlocked profile. No query strings, web storage or background requests. */
import { badge, button, h, table } from '../ui.js';
import { t } from '../language.js';
import { previewReport } from './common.js';
import { questionDraft } from '../draft.js';
import { flagLabels, reading, recordDate } from './history-notes.js';

export function clearQuestion(state) {
  delete state.question;
  delete state.labFocus;
}
export function priorQuestion(ctx) {
  return ctx.state.question?.profile===ctx.profileId?ctx.state.question.text:'';
}
export function resumeQuestion(ctx) {
  const text=priorQuestion(ctx);
  if (!text) return null;
  const card=h('section',{class:'lm-stack lm-resume'},
    h('div',{class:'lm-row lm-row--between'},h('strong',{},t('继续刚才的问题','Continue your question')),
      button(t('清除','Clear'),()=>{clearQuestion(ctx.state);card.remove();},'ghost sm')),
    h('div',{},text),questionDraft(text));
  return card;
}

export function labDate(ctx,p) {
  const profile=ctx.profileId;
  const date=recordDate(p.observedAt,true);
  const text=h('time',{datetime:p.observedAt,title:p.observedAt},date);
  if (!p.localJobId) return text;
  return button([text,t(' · 原件',' · Original')],()=> {
    if (ctx.profileId===profile) previewReport(ctx,{profileId:profile,jobId:p.localJobId});
  },'sm ghost');
}

export function labFlag(code) {
  if (!code) return '—';
  const label=flagLabels[code];
  return badge(label ? code+' '+label : code, code==='N'?'ok':code==='NEG'?'muted':'warn');
}

export function labValue(point,series) {
  if (!Number.isFinite(point.valueNumeric)) return point.rawValueText || '—';
  const unit=point.unitUcum ?? series?.unitUcum;
  return reading(point.valueNumeric)+(unit?' '+unit:'');
}

/** Keep separate rows when one date contains more than one measurement. */
export function labPreview(ctx,labs) {
  const subset=labs.filter(l=>l.points.some(p=>Number.isFinite(p.valueNumeric))).slice(0,6);
  const shown=subset.flatMap(l=>l.points.filter(p=>Number.isFinite(p.valueNumeric)).slice(-4).map(p=>({l,p})));
  if (!shown.length) return null;
  const hasFlag=shown.some(({p})=>p.interpretationFlag && !['N','NEG'].includes(p.interpretationFlag));
  return h('div',{class:'lm-stack lm-lab-preview'},
    h('strong',{},t('化验记录对照','Compare lab results')),
    h('div',{class:'lm-small lm-muted'},t('每项最多显示最近 4 次。不同机构的参考区间、方法和采样条件可能不同。',
      'Up to four recent results per test. Reference intervals, methods and sampling conditions may differ.')),
    table([t('化验项目','Test'),t('日期','Date'),t('记录值','Result'),t('标记','Flag')],shown,({l,p})=>[
      h('a',{href:'#vault?tab=labs',onclick:()=>{ctx.state.labFocus=l.key;}},l.analyteName),
      labDate(ctx,p),labValue(p,l),labFlag(p.interpretationFlag)]),
    hasFlag?h('div',{class:'lm-small'},t('请对照各次原件核对标记。标记本身不能确定诊断。',
      'Check flags against the original reports. A flag alone does not establish a diagnosis.')):null);
}
