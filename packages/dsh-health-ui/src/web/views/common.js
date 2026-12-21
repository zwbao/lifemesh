/**
 * Pieces shared by several workspaces: profile switching, the 就医分享 (SHL) dialog, the import panel
 * with its human review queue, and label maps.
 */
import { importQueue, droppedFiles } from '../import-queue.js';
import { progressLabel, watchProcessing } from '../progress.js';
import { t } from '../language.js';
import {InputError, api, query, describeError } from '../api.js';
import { badge, bar, button, busy, card, confirmDialog, empty, field, fmt, h, icon, input, kv, modal, notice, pre, promptText, qr, select, table, tabs, textarea, toast } from '../ui.js';

export const SCENARIOS={
  A_trial:t('临床试验转介','Clinical trial referral'),B_rwd:t('回顾性研究','Retrospective study'),
  C_longitudinal:t('随访研究','Follow-up study'),D_compute:t('本机计算','Local calculation'),E_care_share:t('就医分享','Care sharing')
};
export const MATCH_STATUS={
  HIGH_MATCH:[t('较符合','Likely match'),'ok'],PARTIAL_MATCH_ACTIONABLE:[t('部分符合','Partial match'),'warn'],
  NO_MATCH:[t('不符合','No match'),'muted'],
};
export const TIER_ORDER=['Tier1','Tier2','Tier3'];
export const matchSummary=({evaluated,deferred,blocked})=>[
  t('已在本机筛选 '+evaluated+' 项。','Screened '+evaluated+' invitations locally.'),
  blocked?t('按你的偏好排除 '+blocked+' 项。','Excluded by your preferences · '+blocked+'.'):null,
  deferred?t('另有 '+deferred+' 项信息不足，可核对研究要求。','Check the requirements for '+deferred+' incomplete matches.'):null,
].filter(Boolean).join(t('',' '));
export const matchBadge = status => {
  const [label,kind]=MATCH_STATUS[status]??[t('尚未筛选','Not screened'),'muted'];
  return badge(label,kind);
};
export const tierBadge = tier => badge(({Tier1:t('来源已验证','Source verified'),Tier2:t('有部分来源证据','Partial evidence'),Tier3:t('来源未核实','Unverified source')})[tier]??'—');

export function errorNotice(error, retry) {
  return notice([describeError(error), retry ? h('span', {}, ' ') : null, retry ?? null], 'bad');
}

/** Switch the active profile (the host remembers the choice). */
export function profileSwitcher(ctx) {
  const node = select((ctx.state.profiles ?? []).map((p) => [p.profileId, p.displayName]), { value: ctx.profileId, 'aria-label': t('切换档案','Switch profile') });
  node.addEventListener('change', async () => {
    const target=node.value;
    const before=ctx.profileId;
    node.value=before;node.disabled=true;
    try {
      await api.post('/ui/profiles/switch', { profile_id: target });
      await ctx.regate();
    } catch (error) {
      // A lost response may follow a successful switch. Never show old records under a new name.
      if(node.isConnected){await ctx.regate();toast(describeError(error),'bad');}
    }
  });
  return node;
}

function researchSettings(profile) {
  const local = h('input', { type: 'checkbox', checked: profile?.allowDemandMatching });
  const count = h('input', { type: 'checkbox', checked: profile?.allowAnonymousCount });
  const sync = () => {
    count.disabled = !local.checked;
    if (!local.checked) count.checked = false;
  };
  local.addEventListener('change', sync);
  sync();
  const body = h('div', { class: 'lm-participation' },
    h('label', {}, local, h('span', {}, t('在本机筛选研究邀请','Screen invitations on this device'), h('small', {}, t('仅用于本档案。是否参与由你决定。','For this profile only. You choose whether to participate.')))),
    h('label', {}, count, h('span', {}, t('考虑参与研究人数统计','Consider study counts'), h('small', {}, t('可能涉及设备标识和档案概况。这里只保存偏好，提交前另行征求同意。','May involve a device identifier and profile details. This only saves a preference. Submitting requires separate consent.')))));
  return {
    body,
    async approved(name) {
      const choice = { allow_demand_matching: local.checked, allow_anonymous_count: local.checked && count.checked };
      if ((choice.allow_demand_matching && !profile?.allowDemandMatching) || (choice.allow_anonymous_count && !profile?.allowAnonymousCount)) {
        const passphrase = await promptText({ title: t('确认研究偏好','Confirm preferences'), type: 'password', label: t('请输入本机密码','Enter your local password'),
          hint: name+t(' · 本机筛选开启。本次不提交资料。',' · Local screening on. No records will be submitted.'), confirmLabel: t('确认偏好','Confirm') });
        if (!passphrase) return;
        return { ...choice, passphrase };
      }
      return choice;
    },
  };
}

export function configureResearch(ctx) {
  const profile = ctx.state.activeProfile;
  const settings = researchSettings(profile);
  const dialog = modal({
    title: profile.displayName + t(' · 研究偏好',' · Research preferences'),
    body: [settings.body, h('small', { class: 'lm-muted' }, t('已有授权可在「隐私与备份」管理。','Manage existing permissions in Privacy and backup.'))],
    actions: [button(t('取消','Cancel'), () => dialog.close()), busy(t('保存偏好','Save preferences'), async () => {
      const choice = await settings.approved(profile.displayName);
      if (!choice || profile.profileId !== ctx.profileId) return;
      await api.post('/ui/profiles/update', { profile_id: profile.profileId, ...choice });
      dialog.close();
      await ctx.reloadStatus();
      ctx.rerender();
    }, 'primary')],
  });
}

export function createProfileDialog(ctx) {
  const original=ctx.profileId;
  const name = input({ placeholder:t('姓名或昵称','Name or nickname'), required: true, maxlength: 80, autocomplete: 'off', 'aria-label': t('称呼','Display name') });
  const relationship = select([['self', t('本人','Self')], ['parent', t('父母','Parent')], ['spouse', t('配偶','Spouse')], ['child', t('子女','Child')], ['other', t('其他','Other')]],
    { 'aria-label':t('与我的关系','Relationship'), value: ctx.state.profiles?.length ? 'other' : 'self' });
  const sex = select([['unknown', t('暂不填写','Prefer not to say')], ['female', t('女','Female')], ['male', t('男','Male')], ['other', t('其他','Other')]], { 'aria-label': t('生理性别','Sex') });
  const year = input({ type: 'number', placeholder:t('选填','Optional'), min: 1850, max: new Date().getFullYear(), 'aria-label': t('出生年份','Birth year') });

  const error = h('div', { class: 'lm-small', role: 'alert', hidden: true });
  const form = h('form', { class: 'lm-form', onsubmit(event) { event.preventDefault(); submit.click(); } },
    field(t('称呼','Display name'), name),
    h('details', {}, h('summary', {}, t('补充信息','Optional details')),
      field(t('与我的关系','Relationship'), relationship),field(t('出生年份','Birth year'), year),field(t('生理性别','Sex'), sex)),
    h('input', { type: 'submit', hidden: true }),
    error);
  const submit = busy(t('创建并切换','Create and switch'), async () => {
    if (!form.reportValidity()) return;
    if (!name.value.trim()) { name.focus(); return; }
    try {
      const person = { display_name: name.value.trim(), relationship: relationship.value, biological_sex: sex.value, birth_year: year.value };
      await api.post('/ui/profiles', { ...person, activate: true });
      if(ctx.profileId!==original)return;
      // The server switches on creation. Re-gate even if the user closed the dialog while waiting.
      dialog.close();
      await ctx.regate();

    } catch (reason) {
      error.textContent = describeError(reason);
      error.hidden = false;
    }
  }, 'primary');
  const dialog = modal({ title: t('新建档案','Add profile'), body: form, 
    actions: [button(t('取消','Cancel'), () => dialog.close()), submit] });
  name.focus();
}

/** Each outbound action needs its own local confirmation. */
export async function ensureReauth(reason, approval) {
  const status = await api.get('/privacy/status');
  if (!status.rehearsal && approval.action !== 'resume') {
    toast(t('可在本机预览，当前未开放对外发送。','You can preview locally. External sharing is unavailable.'), 'warn');
    return false;
  }
  const passphrase = await promptText({ title:t('确认本次操作','Confirm action'), label: reason, type: 'password', hint: t('仅限本次操作，切换档案或锁定后失效。','Valid only for this action. Switching or locking cancels it.') });
  if (!passphrase) return false;
  await api.post('/privacy/authorize', { passphrase, approval });
  return true;
}

/** Only explicit synthetic rehearsals can proceed past the local payload preview. */
export async function shlDialog(ctx) {
  const profile=ctx.profileId;
  const live=()=>ctx.profileId===profile;
  const title=t('就医分享','Share for a visit');
  let rows, status;
  try {
    const [page,permission]=await Promise.all([
      api.get(query('/ui/resources',{profile_id:profile,limit:300})),api.get('/privacy/status')]);
    if(!live())return;
    rows=page.resources;
    status=permission;
  }catch(error){if(live())toast(describeError(error),'bad');return;}
  const rehearsal=status.rehearsal && !status.outboundPaused;
  const close=()=>view.close();
  const types={Observation:t('化验或测量','Test or measurement'),Condition:t('诊断','Condition'),
    MedicationRequest:t('用药','Medication'),AllergyIntolerance:t('过敏','Allergy'),DiagnosticReport:t('检查报告','Report')};
  const checks=rows.map(r=>({r,node:h('input',{type:'checkbox'})}));
  const picker=h('div',{class:'lm-stack lm-small',style:{maxHeight:'min(40vh,360px)',overflow:'auto'}},
    ...checks.map(({r,node})=>h('label',{class:'lm-check'},node,h('span',{},r.summary||types[r.resourceType]||t('就诊记录','Visit'),
      r.effectiveDate?' · '+fmt.date(r.effectiveDate):''),tierBadge(r.tier))));
  const expires=select([[24,t('24 小时','24 hours')],[48,t('48 小时','48 hours')],[72,t('72 小时','72 hours')],[168,t('7 天','7 days')],[336,t('14 天','14 days')]],{value:24});
  const preview=busy(t('预览所选记录','Preview selection'),async()=>{
    const selected=checks.filter(c=>c.node.checked);
    if(!selected.length||!live())return;
    const request={profile_id:profile,resource_uids:selected.map(c=>c.r.resourceUid),expires_hours:Number(expires.value),require_passcode:true,label:title};
    const review=await api.post('/privacy/shl',request);
    if(!view.root.isConnected||!live()||!review.previewId)return;
    const done=button(t('返回','Back'),()=>prepared.close());
    const prepared=modal({title:t('分享预览','Sharing preview'),wide:true,body:[
      h('p',{},t('已选择 '+selected.length+' 条记录，可能包含个人身份信息。尚未发送。',selected.length+' records selected. These may contain identifiers. Nothing has been sent.')),
      ...selected.map(({r})=>h('div',{},r.summary||types[r.resourceType]||t('就诊记录','Visit'))),
      h('details',{},h('summary',{},t('核对完整内容','Review full content')),pre(review.exactPayloadJson)),
      rehearsal?notice(t('只能使用合成记录演练。','Use synthetic records only.'),'warn'):null
    ], actions:[done,...rehearsal?[busy(t('生成演练链接','Create test link'),async()=>{
      if(!await ensureReauth(t('生成演练链接，请输入本机密码','Enter your local password to create a test link'),{action:'care',target:review.previewId})
        ||!live()||!prepared.root.isConnected)return;
      const result=await api.post('/privacy/shl',{...request,preview_id:review.previewId});
      if(!live()||!prepared.root.isConnected)return;
      prepared.close();close();
      const secret=h('div',{'data-secret':'',class:'lm-stack'},h('p',{},t('请通过不同渠道提供链接和访问码。','Send the link and access code separately.')),
        qr(result.shlUrl),kv([[t('链接','Link'),result.shlUrl],[t('访问码','Access code'),result.shlPasscode]]));
      const generated=modal({title:t('演练链接','Test link'),body:secret,onClose:()=>secret.replaceChildren(),
        actions:[busy(t('复制链接','Copy link'),async()=>{await navigator.clipboard.writeText(result.shlUrl);toast(t('已复制','Copied'));}),
          button(t('完成','Done'),()=>generated.close(),'primary')]});
    },'primary')]:[]]});
  },'primary');
  preview.disabled=true;
  picker.addEventListener('change',()=>{preview.disabled=!checks.some(c=>c.node.checked);});
  const view=modal({title,body:[
    h('p',{},!rows.length?t('还没有可供分享的就诊记录。','No visit records to share.'):
      rehearsal?t('演练只适用于合成资料，链接需要访问码。','Use synthetic records only. The test link requires an access code.'):
        t('可在本机核对分享内容。当前未开放对外发送。','Local preview only. External sharing is unavailable.')),
    rows.length?picker:null,
    rows.length>=300?h('p',{class:'lm-small lm-muted'},t('仅显示前 300 条记录。','Showing the first 300 records.')):null,
    rehearsal&&rows.length?field(t('有效期','Expires after'),expires):null],
    actions:rows.length?[button(t('取消','Cancel'),close),preview]:[button(t('关闭','Close'),close),button(t('添加资料','Add records'),()=>{close();ctx.navigate('vault');},'primary')]});
}

function hasOriginal(job) {
  const p = job.pendingReview ?? {};
  if (job.pipelineType !== 'pdf_ocr_fhir' || !job.blobId) return false;
  if (p.textDocument) return p.textDocument.pages > 0;
  // Old jobs do not have decoding metadata. The server always verifies the manifest.
  return /\.(?:pdf|txt|md|text)$/i.test(p.sourceFilename ?? '') || Boolean(p.pages);
}

// Only a foreground click fetches one page. Text and Markdown are plain text
// nodes. PDF pages are still rasterized on demand in the sidecar.
export function previewReport(ctx, job, initialPage = 1) {
  const profile = ctx.profileId;
  if (!profile || (job.profileId && job.profileId !== profile)) return;
  const page = input({type:'number',min:1,step:1,value:1,'aria-label':t('页码','Page')});
  const total = h('span',{class:'lm-small lm-muted'});
  const image = h('div',{class:'lm-paper',role:'region','aria-label':t('报告页面','Report page')});
  const status = h('span',{class:'lm-small lm-muted',role:'status'});
  let current = 1, pages = Number.isInteger(initialPage) && initialPage>0 ? initialPage : 1, serial = 0;
  const prev = button(t('上一页','Previous page'),()=>load(current-1),'sm');
  const next = button(t('下一页','Next page'),()=>load(current+1),'sm');
  const jump = button(t('前往','Go'),()=>load(Number(page.value)),'sm');
  page.onkeydown = e=>{if(e.key==='Enter')jump.click();};
  const zoom = button(t('放大','Zoom in'),()=>{
    const full=image.classList.toggle('lm-paper-full');
    zoom.textContent=full?t('适应宽度','Fit width'):t('放大','Zoom in');
  },'sm ghost');
  let searchTurn=0;
  const keyword=input({type:'search',autocomplete:'off',maxLength:64,placeholder:t('在 PDF 中查找','Find in PDF'),'aria-label':t('在 PDF 中查找','Find in PDF')});
  const results=h('div',{'aria-live':'polite',class:'lm-small'});
  const find=async(start=1)=>{
    const term=keyword.value.trim();
    const id=++searchTurn;
    const live=()=>id===searchTurn && view.root.isConnected && ctx.profileId===profile;
    if(!term){results.replaceChildren(t('请输入查找内容。','Enter a search term.'));keyword.focus();return;}
    results.replaceChildren(t('正在查找…','Searching…'));
    try {
      const info=await api.post('/ui/ingest/locate',{profile_id:profile,job_id:job.jobId,term,start});
      if(!live())return;
      const pages=info.first===info.last?info.first:info.first+'–'+info.last;
      const prefix=t('第 '+pages+' 页','Pages '+pages);
      const more=info.last<info.pages?button(t('从第 '+(info.last+1)+' 页继续查找','Continue from page '+(info.last+1)),()=>find(info.last+1),'sm') : null;
      results.replaceChildren(h('div',{class:'lm-row'},
        h('span',{},prefix+' / '+info.pages+' · '+(info.matches.length?t('找到 '+info.matches.length+' 页',info.matches.length+' matching pages'):t('未找到','No matches'))),
        ...info.matches.map(n=>button(t('第 '+n+' 页','Page '+n),()=>load(n),'ghost sm')),more),
        h('span',{class:'lm-muted'},info.unreadable?t(info.unreadable+' 页没有文字。',info.unreadable+' pages without searchable text. '):'',t('部分文字可能在图片中。','Images may contain additional text.')));
    } catch {
      if(live())results.replaceChildren(t('本机查找未完成，可以按页查看原件。','Search unavailable. Browse the original by page.'));
    }
  };
  keyword.oninput=()=>{++searchTurn;results.replaceChildren();};
  keyword.onkeydown=e=>{if(e.key==='Enter' && !e.isComposing){e.preventDefault();void find();}};
  const search=h('details',{class:'lm-pdf-search'},
    h('summary',{class:'lm-small'},t('查找原件文字','Find text')),
    h('div',{class:'lm-row'},keyword,button(t('查找','Find'),()=>find(),'sm')),
    h('span',{class:'lm-small lm-muted'},t('仅查找文字，不包括图片。','Only text is searched. Images are excluded.')),results);
  search.hidden=zoom.hidden=true;
  const view = modal({title:t('核对原件','Review original'), wide:true,
    body:[h('div',{class:'lm-row lm-page-controls'},prev,page,total,jump,next,zoom,status),search,image],
    onClose:()=>{++serial;++searchTurn;keyword.value='';image.replaceChildren();results.replaceChildren();}});
  view.root.classList.add('lm-page-view');
  async function load(n) {
    if (!view.root.isConnected || profile!==ctx.profileId) return;
    if (!Number.isInteger(n) || n<1 || n>pages) {
      page.value=current;status.textContent=t('请输入 1 到 '+pages+' 的页码','Enter a page from 1 to '+pages);return;
    }
    const turn=++serial;
    status.textContent=t('正在打开…','Opening…');
    prev.disabled=next.disabled=jump.disabled=page.disabled=true;
    image.replaceChildren();
    try {
      const result = await api.post('/ui/ingest/preview',{profile_id:profile,job_id:job.jobId,page:n});
      if(turn!==serial || !view.root.isConnected || profile!==ctx.profileId)return;
      current=n;pages=result.pages;
      page.value=n;page.max=pages;total.textContent='/ '+pages;
      const text = typeof result.text === 'string';
      search.hidden=zoom.hidden=text;
      view.root.querySelector('h3').textContent=text?t('核对文本原件','Original text'):t('核对 PDF 原件','Original PDF');
      if (text) {
        image.replaceChildren(h('pre',{class:'lm-pre',translate:'no',dir:'auto'},result.text));
        status.textContent=t('仅在本机查看','On this device only');
      } else {
        image.replaceChildren(h('img',{alt:t('原件第 '+n+' 页','Original page '+n),src:'data:image/png;base64,'+result.png}));
        status.textContent=t('仅在本机查看','On this device only');
      }
      image.scrollTop=image.scrollLeft=0;
    } catch {
      if(turn!==serial || !view.root.isConnected || profile!==ctx.profileId)return;
      page.value=current;status.textContent=t('页面未加载','Page unavailable');
      image.replaceChildren(notice([t('此页无法显示。','Could not open this page.'),button(t('重试','Retry'),()=>load(n),'sm')],'warn'));
    } finally {
      if(turn===serial){
        prev.disabled=current<=1;next.disabled=current>=pages;page.disabled=jump.disabled=false;
      }
    }
  }
  void load(pages);
}

function reviewDialog(ctx, job) {
  const pending = job.pendingReview ?? {};
  const profile = ctx.profileId;
  const written = Number(pending.autoCommitted ?? 0) + Number(pending.confirmed ?? 0);
  const rows = [];
  const count = h('span', { class:'lm-review-count', role:'status' });
  const save = busy(t('保存所选','Save selection'), async () => {
    if (ctx.profileId !== profile || !view.root.isConnected) return;
    const drafts = rows.filter(r => r.check.checked).map(r => r.read());
    if (!drafts.length) throw new InputError(t('请先选中已核对的项目。','Select the readings you have checked.'));
    const response = await api.post('/ui/ingest/review', {
      profile_id:profile, job_id:job.jobId, action:'commit', keep_remaining:true, drafts,
    });
    if (ctx.profileId !== profile) return;
    const left = rows.length - drafts.length;
    view.close();
    toast(t('已保存 '+response.resourceUids.length+' 条','Saved '+response.resourceUids.length)+(left?t('，另有 '+left+' 条待核对',' · '+left+' still to review'):''), 'ok');
    await ctx.reloadStatus();
    if (ctx.profileId === profile) ctx.emit('data-changed');
  }, 'primary');
  const update = () => {
    const selected = rows.filter(r => r.check.checked).length;
    count.textContent = t('已选 ','Selected ')+selected+' / '+rows.length;
    save.textContent = selected ? t('保存所选 '+selected+' 条','Save selected · '+selected) : t('保存所选','Save selection');
    save.disabled = selected < 1;
  };
  const list = h('div', { class: 'lm-review-list' });
  for (const draft of pending.drafts ?? []) {
    const resource = draft.fhirJson ?? {};
    const quantity = resource.valueQuantity;
    const isObservation = draft.resourceType === 'Observation';
    const title = draft.label || resource.code?.text || draft.resourceType;
    const page = draft.fields?.find(f => f.page)?.page;
    const flags = draft.flaggedFields ?? [];
    const reasons = [...new Set(flags.map(f => /outside/.test(f.reason) ? t('与参考区间相差较大','Differs markedly from the reference interval')
      : ({code:t('项目名称','Test name'),effectiveDateTime:t('采样日期','Collection date'),'valueQuantity.unit':t('单位','Unit'),value:t('数值','Value'),valueString:t('结果','Result')})[f.path] ?? t('原文','Original text')))];
    const summary = [page && t('第 '+page+' 页','Page '+page), reasons.length && t('请核对','Check ')+reasons.join(t('、',', '))].filter(Boolean).join(' · ');
    const check = h('input', { type: 'checkbox', 'aria-label':t('选中 ','Select ') + title, onchange:update });
    const numeric = quantity ? input({type:'number', step:'any', value:quantity.value, 'aria-label':title+t(' 数值',' value')}) : null;
    const unit = quantity ? input({value:quantity.unit??'', 'aria-label':title+t(' 单位',' unit')}) : null;
    const date = isObservation ? input({type:'date', value:resource.effectiveDateTime?.slice(0,10) ?? '', 'aria-label':title+t(' 日期',' date')}) : null;
    const literal = !quantity ? input({value:resource.valueString ?? resource.medicationCodeableConcept?.text ?? resource.code?.text ?? '', 'aria-label':title+t(' 原文',' original text')}) : null;
    const entry = h('div', {class:'lm-review-entry'},
      h('label', {}, check, h('span', {}, h('strong', {}, title), h('small', {}, summary))),
      h('div', {class:'lm-review-values'}, quantity?.comparator ? h('span', {}, quantity.comparator) : null, numeric, unit, literal, date));
    if (hasOriginal(job) || (job.pipelineType==='pdf_ocr_fhir' && job.blobId && page)) {
      entry.append(button(t('对照原件','Check original'),()=>previewReport(ctx,job,page),'sm ghost'));
    }
    const read = () => {
      const fhirJson = structuredClone(resource);
      if (numeric) {
        if (!numeric.value.trim() || !Number.isFinite(numeric.valueAsNumber) || !unit.value.trim()) throw new InputError(t('请核对「'+title+'」的数值和单位。','Check the value and unit for '+title+'.'));
        const q = fhirJson.valueQuantity;
        if (q.value !== numeric.valueAsNumber || q.unit !== unit.value.trim()) delete fhirJson.interpretation;
        if (q.unit !== unit.value.trim()) {
          // A user-supplied unit is display text, never a guessed UCUM code.
          delete q.code; delete q.system; delete fhirJson.referenceRange;
        }
        q.value = numeric.valueAsNumber;
        q.unit = unit.value.trim();
      } else if (literal) {
        const text = literal.value.trim();
        if (!text) throw new InputError(t('请填写「'+title+'」的原文。','Enter the original text for '+title+'.'));
        if (isObservation) {
          if (text !== fhirJson.valueString) delete fhirJson.interpretation;
          fhirJson.valueString = text;
        } else if (fhirJson.medicationCodeableConcept) fhirJson.medicationCodeableConcept.text = text;
        else if (fhirJson.code) fhirJson.code.text = text;
      }
      if (date) {
        if (!date.value || !date.validity.valid) throw new InputError(t('请核对「'+title+'」的日期。','Check the date for '+title+'.'));
        if (date.value !== fhirJson.effectiveDateTime?.slice(0,10)) fhirJson.effectiveDateTime = date.value;
      }
      return { id:draft.id, fhirJson };
    };
    rows.push({ check, read });
    list.append(entry);
  }
  const skip = busy(t('略过剩余项目','Skip remaining'), async () => {
    if (ctx.profileId !== profile || !view.root.isConnected) return;
    if (!await confirmDialog(t('结束这次核对','Finish reviewing'), t('将移除 '+rows.length+' 条待核对项目。保留原件和已保存的记录。','Remove '+rows.length+' pending items and keep the original and saved readings?'), {danger:true, confirmLabel:t('略过剩余项目','Skip remaining')})) return;
    if (ctx.profileId !== profile || !view.root.isConnected) return;
    await api.post('/ui/ingest/review', {profile_id:profile, job_id:job.jobId, action:'discard'});
    view.close();
    await ctx.reloadStatus();
    if (ctx.profileId === profile) ctx.emit('data-changed');
  }, 'ghost sm');
  const view = modal({
    title: t('核对记录 · '+rows.length+' 条','Review readings · '+rows.length),
    wide: true,
    body: [
      h('div', {class:'lm-review-note'}, h('strong',{},pending.sourceFilename ?? t('报告','Report')),
        h('p', {}, (written?t('已保存 '+written+' 条。',written+' saved. '):'')+t('只勾选已核对的项目。关闭时不保留未保存的修改。','Select only readings you have checked. Unsaved edits are lost when you close.'))),
      list,
    ],
    actions: [skip, count, button(t('稍后核对','Review later'),()=>view.close()), save],
  });
  view.root.classList.add('lm-review');
  update();
  return view;
}

const ARCHIVE_REASON = {
  html:t('网页报告','Web report'), json:t('数据附件','Data attachment'), cda:t('临床文档','Clinical document'), xml:t('XML 文档','XML document'), unknown:t('暂未支持此格式','Unrecognized format'),
  specialty:t('专项报告','Specialized report'), pages:t('长篇报告','Long report'), size:t('文件较大，未提取读数','Large file, no readings extracted'), no_measurements:t('未找到可用读数','No usable readings found'),
  text_encoding:t('无法读取文字，请另存为 UTF-8 文本后重试','Save as UTF-8 text and try again'), text_empty:t('没有可读文字','No readable text'),
  text_size:t('文本超过 4 MiB，请分开添加','Text exceeds 4 MiB. Add it in smaller files.'), text_parse_limit:t('文本较长，可按页查看原件','Long text. Review the original by page.'),
};
function importLabel(job, data) {
  const p=job.pendingReview??{};
  const written=Number(p.autoCommitted??0)+Number(p.confirmed??0);
  if(job.pipelineType==='measurement_table'){
    if(job.status==='queued')return t('表格已保留，需确认列的含义','Table kept. Check what the columns mean.');
    if(job.status==='failed')return t('需核对表格内容','Check the table contents');
    return t('表格已整理，可查看检测项目','Table ready. Review measurements.');
  }
  if(job.status==='failed')return (job.blobId?t('原件已保存，','Original kept. '):'')+
    (p.reason==='space'?t('请先释放本机空间，再重试','Free some disk space, then retry'):t('未能读取，请检查文件后重试','Could not read this file. Check it and retry.'));
  if(job.status==='awaiting_user_review')return (written?t('已整理 ','Ready · ')+fmt.int(written)+t(' 条，',' · '):'')+
    t('待核对 ','To review · ')+fmt.int(p.drafts?.length??0)+t(' 条','');
  if(job.status!=='committed')return t('尚未完成','Not complete');
  if(p.kind==='archive')return t('仅保存原件','Original only')+' · '+(ARCHIVE_REASON[p.reason]??t('未提取读数','No readings extracted'))+(p.pages?' · '+fmt.int(p.pages)+t(' 页',' pages'):'');
  if(p.duplicateOfBlobId)return t('已有相同资料，未重复添加','Already in your records');
  if(p.kind==='methylation')return t('甲基化 · 可核对 ','Methylation · ')+fmt.int(p.count)+t(' 个位点',' sites available');
  if(p.kind==='omics'||job.pipelineType?.startsWith('omics')){
    const dataset=data?.omics?.datasets.find(d=>d.datasetId===p.datasetId);
    if(dataset)return progressLabel(dataset);
    return t('原件已保存，可查看处理情况','Original kept. Check processing status.');
  }
  if(p.coverage)return t('穿戴记录 · 新增 ','Wearables · ')+fmt.int(p.coverage.added)+t(' 条',' added')+' · '+p.coverage.metrics+t(' 项指标',' metrics');
  if(p.added!==undefined)return t('新增 ','Added ')+fmt.int(p.added)+t(' 条记录',' readings');
  if(p.autoCommitted!==undefined)return t('已整理 ','Ready · ')+fmt.int(written)+t(' 条记录',' readings')+(p.discarded?t('，其余已略过',' · remaining rows skipped'):'');
  return t('已添加，可核对资料','Added. Review your records.');
}
function importCoverage(c) {
  return h('details', { class:'lm-import-count' },
    h('summary', {}, t('查看 '+fmt.int(c.records)+' 条 Apple 健康记录的处理情况','Apple Health · '+fmt.int(c.records)+' records')),
    h('div', {}, ...[[t('新增','Added'),c.added],[t('重复','Duplicates'),c.duplicates],[t('同一设备的重复测量已合并','Combined at the same time on the same device'),c.merged],[t('暂未支持','Unsupported'),c.unsupported],[t('无效或超过上限','Invalid or over the limit'),c.invalid]]
      .map(([name,n])=>h('span',{},name,h('strong',{},fmt.int(n))))),
    h('small',{},t('运动和活动摘要另计。原件保留全部内容。','Workouts and activity summaries are counted separately. The original is kept in full.'), c.truncated ? t('已达单次记录上限。','This import reached the record limit.') : ''));
}
function entryRow(ctx,j,data,item,queue,choose) {
  const p=j?.pendingReview??{};
  const table=j?.pipelineType==='measurement_table';
  const wearable=j?.pipelineType?.startsWith('wearable_');
  const omics=j?.pipelineType?.startsWith('omics') || p.kind==='methylation' || p.kind==='omics';
  const interrupted=item&&['error','cancelled'].includes(item.phase);
  const canRetry=interrupted && item.file?.size>0;
  const duplicate=item?.result?.duplicate || item?.result?.duplicateOfBlobId;
  const name=item?.name||p.sourceFilename||'';
  const filename=name || (table?t('检测表格','Measurements'):wearable?t('穿戴记录','Wearable data'):omics?t('检测文件','Lab data'):t('资料','Document'));
  const phase=item?.phase;
  const bad=phase==='error'||(j?.status==='failed'&&!table);
  const target=table?'measurements':omics?'omics':wearable?'wearables':
    (p.kind!=='archive' && j?.pipelineType==='pdf_ocr_fhir' && j?.status==='committed')?'labs':null;
  const status=duplicate?t('与已有资料相同，已跳过','Already in your records. Skipped.'):j?importLabel(j,data):
    phase==='uploading'?t('正在读取 ','Reading ')+Math.round((item.fraction||0)*100)+'%':
    phase==='importing'?t('正在整理…','Processing…'):phase==='retrying'?t('正在重试…','Retrying…'):
    phase==='waiting'?t('等待中','Waiting'):phase==='cancelled'?t('已取消','Cancelled'):item?.reason;
  const issue={retained:t('另有字段待核对','Check remaining columns'),too_large:t('部分列未保留。请将表格拆分成每份 4 MiB 以内。','Some columns could not be saved. Split the table into files up to 4 MiB each.'),failed:t('部分列未保留，请重新选择表格。','Choose the table again to include the remaining columns.')}[item?.result?.catalogCopy];
  const action= j?.status==='awaiting_user_review'?button(t('核对','Review'),()=>reviewDialog(ctx,j),'sm'):
    target&&!bad&&!canRetry?h('a',{href:'#vault?tab='+target},table?t('核对表格','Review table'):omics?t('查看详情','Details'):t('查看记录','View readings')):null;
  return h('div',{class:'lm-history-row',dataset:{state:phase??j?.status}},
    h('div',{},h('strong',{},filename),
      h('div',{class:'lm-history-state'+(bad?' lm-history-failed':'')},status),
      issue?h('a',{class:'lm-small',href:'#vault?tab=measurements'},issue):null,
      p.coverage?importCoverage(p.coverage):null,
      !item && j.createdAt?h('time',{datetime:j.createdAt,class:'lm-small lm-muted'},t('添加于 ','Added '),fmt.time(j.createdAt)):null),
    h('div',{class:'lm-row lm-paper-actions'},
      j && hasOriginal(j)?button(t('查看原件','View original'),()=>previewReport(ctx,j),'sm ghost'):null,action,
      canRetry&&!queue.running?button(t('重试','Retry'),()=>queue.retry(item),'sm'):null,
      bad&&choose&&!queue.running?button(t('重新选择','Choose again'),()=>choose(item),'sm ghost'):null,
      interrupted&&!queue.running?button(t('忽略','Dismiss'),()=>queue.dismiss(item),'sm ghost'):null));
}
/** One picker per page. This frame never asks for, persists or forwards a path. */
export function ingestPanel(ctx, { hint='auto', accept, home=false, data, empty=false, updates }={}) {
  if(!ctx.services.ingest)return notice([t('暂时无法添加文件，已有记录仍可查看。','Adding files is unavailable. Saved records are still accessible.'),
    button(t('重试','Retry'),()=>ctx.refreshServices(),'sm')]);
  const profile=ctx.profileId;
  const queue=importQueue(ctx);
  const picker=h('input',{type:'file',multiple:true,hidden:true,'aria-label':t('选择导入文件','Choose health records'),accept});
  const folders=h('input',{type:'file',multiple:true,hidden:true,webkitdirectory:true,'aria-label':t('选择资料文件夹','Choose folder')});
  const active=()=>ctx.profileId===profile && ctx.state.imports===queue;
  let replacing, browsing=false;
  const choose=item=>{
    if(!active()||queue.running||browsing)return;
    replacing=item;
    picker.multiple=!item;
    picker.click();
  };
  // The host frame accepts user-selected Files only. Browser file inputs
  // cannot select both kinds at once. Ask which one only after "Add".
  const supportsFolders='webkitdirectory' in folders;
  const closeChoices=()=>{
    choices.hidden=true;
    add.setAttribute('aria-expanded','false');
  };
  const pick=folder=>{
    closeChoices();
    add.focus({preventScroll:true});
    if(folder){if(active()&&!queue.running&&!browsing)folders.click();}
    else choose();
  };
  const choices=h('div',{class:'lm-file-options',hidden:true,role:'group','aria-label':t('添加方式','Add from')},
    button(t('选择文件','Choose files'),()=>pick(false),'ghost'),
    button(t('选择文件夹','Choose folder'),()=>pick(true),'ghost'));
  const add=button([icon('plus',18),t('添加资料','Add records')],()=>{
    if(!supportsFolders)return choose();
    if(!choices.hidden)return closeChoices();
    choices.hidden=false;
    add.setAttribute('aria-expanded','true');
    choices.classList.toggle('opens-up',add.getBoundingClientRect().bottom+choices.offsetHeight+12>innerHeight &&
      add.getBoundingClientRect().top>choices.offsetHeight+12);
    choices.firstElementChild.focus({preventScroll:true});
  },'primary');
  const line=h('div',{class:'lm-choose'},add,supportsFolders?choices:null);
  if(supportsFolders){
    closeChoices();
    const outside=e=>{if(!line.contains(e.target))closeChoices();};
    for(const type of ['pointerdown','focusin']){
      document.addEventListener(type,outside);
      ctx.onCleanup(()=>document.removeEventListener(type,outside));
    }
    line.onkeydown=e=>{
      if(e.key==='Escape'&&!choices.hidden){
        e.preventDefault();closeChoices();add.focus();
      }
    };
  }
  const drop=h('div',{class:'lm-drop'+(empty?' lm-drop--first':'')},line,
    h('small',{},t('预览版仅限使用合成数据。请勿导入真实健康资料或用于医疗决策。',
      'Preview for synthetic data only. Do not add real health records or use results for medical decisions.')));
  const overlay=h('div',{class:'lm-drop-hint',hidden:true},icon('importer',26),
    t('松开即可添加资料','Drop to add records'));
  const receipt=h('section',{class:'lm-receipt',hidden:true,'aria-label':t('本次添加','Latest import')});
  const history=updates??h('div',{class:'lm-records'});
  const wrap=h('div',{class:'lm-import'},drop,picker,folders,receipt,overlay,home?null:history);
  for(const input of [picker,folders]){
    input.oncancel=()=>{replacing=undefined;};
    input.onchange=()=>{
      if(active()&&!queue.running&&input.files.length)queue.add(input.files,hint,[],input===picker?replacing:undefined);
      replacing=undefined;input.value='';
    };
  }
  const drag=async e=>{
    if(e.type==='dragleave'){
      if(!e.relatedTarget)overlay.hidden=true;
      return;
    }
    overlay.hidden=true;
    if(!e.dataTransfer?.types.includes('Files'))return;
    e.preventDefault();
    if(e.type==='dragover'&&active()&&!queue.running&&!browsing){
      closeChoices();overlay.hidden=false;e.dataTransfer.dropEffect='copy';
    }
    if(e.type!=='drop'||!active()||queue.running||browsing)return;
    browsing=true;render();
    try{
      const {files,issues}=await droppedFiles(e.dataTransfer,active);
      if(active())queue.add(files,hint,issues);
    }catch{
      if(active())queue.add([],hint,[t('无法打开拖入的内容，请用上方按钮选择。','Use the picker to select these files.')]);
    }finally{browsing=false;render();}
  };
  for(const event of ['dragover','dragleave','drop']){
    document.addEventListener(event,drag);
    ctx.onCleanup(()=>document.removeEventListener(event,drag));
  }
  let recent=[],showAll=false;
  function render(){
    if(!active())return;
    add.disabled=queue.running||browsing;
    if(add.disabled)closeChoices();
    const items=queue.items;
    const pending=items.find(r=>!['done','cancelled','error'].includes(r.phase));
    const failures=items.filter(r=>['error','cancelled'].includes(r.phase));
    const title=queue.running?t('正在添加 ','Adding ')+queue.index+' / '+queue.total:
      browsing?t('正在查看文件夹…','Reading folder…'):
      failures.length?t('有 '+failures.length+' 份资料尚未添加',failures.length+(failures.length===1?' file':' files')+' still to add'):t('本次添加','Latest import');
    receipt.hidden=!items.length&&!browsing;
    let shown=items;
    if(!showAll && items.length>5)shown=[...new Set([pending,...failures,...items.slice(Math.max(0,queue.index-2)),...items].filter(Boolean))].slice(0,4);
    const map=new Map(recent.map(j=>[j.jobId,j]));
    receipt.replaceChildren(
      h('div',{class:'lm-row lm-row--between'},
        h('h3',{role:'status'},title),
        queue.running ? pending?.phase==='importing' && queue.index===queue.total ? null :
          button(pending?.phase==='importing'?t('取消后续文件','Stop after this file'):t('取消','Cancel'),()=>queue.cancel(),'sm ghost'):
          items.length>failures.length?button(failures.length?t('隐藏已完成','Hide completed'):t('收起','Dismiss'),()=>queue.dismiss(),'sm ghost'):null),
      ...shown.map(r=>entryRow(ctx,map.get(r.result?.jobId)??r.result?.job,data,r,queue,choose)),
      ...(items.length>5?[button(showAll?t('收起列表','Show less'):t('查看全部 ','Show all ')+items.length,toggle,'sm ghost')]:[]));
    function toggle(){showAll=!showAll;render();}
    if(queue.running || (home&&!updates))return;
    const ids=new Set(items.map(i=>i.result?.jobId));
    const remaining=recent.filter(j=>!ids.has(j.jobId));
    if(updates){
      updates.replaceChildren();
      if(remaining.length)updates.append(h('section',{},
        h('div',{class:'lm-row lm-row--between'},h('h3',{},t('最近更新','Recent updates')),
          h('a',{href:'#vault',class:'lm-small'},t('全部资料','All records'),icon('next',14))),
        ...remaining.slice(0,3).map(job=>entryRow(ctx,job,data,null,queue,choose))));
      return;
    }
    const review=remaining.filter(j=>j.status==='awaiting_user_review');
    const past=remaining.filter(j=>j.status!=='awaiting_user_review');
    history.replaceChildren();
    for(const [list,label] of [[review,t('待核对','Review')],[past,t('已添加的资料','Your files')]]){
      if(!list.length)continue;
      const body=h('section',{},h('h3',{},label));
      let pos=0;
      const next=button(t('显示更多','Show more'),load,'sm ghost');
      function load(){
        next.remove();for(const j of list.slice(pos,pos+20))body.append(entryRow(ctx,j,data,null,queue,choose));
        pos+=20;if(pos<list.length)body.append(next);
      }
      load();history.append(body);
    }
  }
  queue.subscribe(render);wrap.addEventListener('refresh-availability',render);render();
  async function loadHistory(){
    try{
      const response=await api.get(query('/ui/ingest/jobs',{profile_id:profile,...(updates?{view:'recent'}:{})}));
      if(response.profileId!==profile||!wrap.isConnected||!active())return;
      recent=response.jobs.filter(j=>j.profileId===profile);
      render();
      // The home view already watches its overview. The records view only
      // needs passive progress for datasets represented in this profile.
      if(!home && recent.some(j=>j.pendingReview?.datasetId)){
        const status=await api.get(query('/ui/omics',{profile_id:profile,progress:1})).catch(()=>null);
        if(!status||status.profileId!==profile||!wrap.isConnected||!active())return;
        data={omics:status};
        render();
        watchProcessing(ctx,status.datasets,render);
      }
    }catch(e){if(active())history.replaceChildren(errorNotice(e,button(t('重试','Retry'),loadHistory,'sm')));}
  }
  if(!home||updates)void loadHistory();
  return wrap;
}

export { api, query, badge, bar, button, busy, card, confirmDialog, empty, field, fmt, h, input, kv, modal, notice, pre, promptText, qr, select, table, tabs, textarea, toast };
