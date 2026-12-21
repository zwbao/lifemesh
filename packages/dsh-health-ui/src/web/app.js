/**
 * LifeMesh workspaces — application shell: boot, the vault gate (setup / unlock / mnemonic challenge),
 * navigation and the hash router. One page, native ES modules, no build step.
 */
import { api, describeError, onVaultLock } from './api.js';
import { t } from './language.js';
import { clearQuestion } from './views/lab-context.js';
import { busy, field, fmt, modal, table, button, clearTransientUi, h, icon, input, notice, promptText, textarea, toast } from './ui.js';
import { profileSwitcher, createProfileDialog } from './views/common.js';
import {showStudy} from './views/study.js';
import * as ledger from './views/ledger.js';
import * as exchange from './views/exchange.js';
import * as overview from './views/overview.js';
import * as copilot from './views/copilot.js';
import * as research from './views/research.js';
import * as vault from './views/vault.js';

import * as settings from './views/settings.js';
const VIEWS = [
  ['overview', t('我的健康','My health'), overview],
  ['vault', t('资料','Records'), vault],
  ['settings', t('设置','Settings'), settings],
  ['copilot', t('模型访问记录','Model activity'), copilot],
  ['research', t('分析记录','Saved analyses'), research],
  ['exchange', t('研究邀请','Research invitations'), exchange],
  ['ledger', t('隐私与备份','Privacy and backup'), ledger],
];

const state = {
  manifest: null,
  status: null,
  profiles: [],
  activeProfile: undefined,
  services: {},
  view: 'overview',
  wearableMetric: undefined,
};
let cleanups = [];
const catalogObservers = new Set();

const ctx = {
  state,
  get services() {
    return state.services;
  },
  get profileId() {
    return state.activeProfileId;
  },
  toast,
  rerender: () => route(),
  regate: message => gate(document.getElementById('app'), message),
  reloadStatus,
  async refreshServices(){
    const current=shell.parts;
    try{
      const next=await api.get('/ui/manifest');
      if(!current||current!==shell.parts)return;
      state.manifest=next;
      state.services=next.services??{};
      route();
      if(!state.services.modelSelected)toast(t('请在 DSH 中选择可用模型。','Choose an available model in DSH.'));
    }catch(error){if(current===shell.parts)toast(describeError(error),'bad');}
  },
  navigate: (view) => {
    location.hash = `#${view}`;
  },
  onCleanup: (fn) => cleanups.push(fn),
  onCatalogStatus: fn => {
    catalogObservers.add(fn);
    cleanups.push(() => catalogObservers.delete(fn));
  },
  emit: (event) => {
    if (event === 'data-changed') route();
  },
};

async function reloadStatus() {
  state.status = await api.get('/ui/status');
  if (state.activeProfileId && state.activeProfileId !== state.status.activeProfileId) { forgetActiveProfile(); }
  state.profiles = state.status.profiles ?? [];
  state.activeProfileId = state.status.activeProfileId;
  state.activeProfile = state.profiles.find((p) => p.profileId === state.activeProfileId);
  return state.status;
}

function brand() {
  return h('div', { class: 'lm-brand' }, h('img', { src: './lifemesh.svg', alt: '', width: 22, height: 22 }), 'LifeMesh');
}

// Opening, unlocking and resetting all use one form. Recovery words are
// requested only for recovery. The new setup never returns them to this app.
function gateCard(children) {
  return h('main', { class: 'lm-gate' }, h('section', { class: 'lm-gate-card' }, brand(), ...children));
}

function restoreNew(root) {
  const folder=input({type:'text',required:true,autocomplete:'off',spellcheck:false,placeholder:t('例如 /Volumes/Backup/LifeMesh','e.g. /Volumes/Backup/LifeMesh')});
  const words=input({type:'password',required:true,autocomplete:'off','data-secret':'',spellcheck:false});
  const error=h('div',{role:'alert',hidden:true});
  const restore=busy(t('恢复到本机','Restore to this device'),async()=>{
    if(!folder.reportValidity()||!words.reportValidity())return;
    error.hidden=true;
    const mnemonic=words.value.trim().split(/\s+/u);
    if(mnemonic.length!==24) {
      error.hidden=false;
      error.textContent=t('请按顺序输入 24 个恢复词，用空格隔开。','Enter all 24 words in order, separated by spaces.');
      words.focus();
      return;
    }
    words.value='';
    restore.textContent=t('正在检查备份…','Checking the backup…');
    try {
      await api.post('/ui/restore',{source_uri:folder.value.trim(),mnemonic:mnemonic.join(' '),empty_only:true});
      view.close();
      await gate(root);
    }catch(e){
      if(e.code==='vault_initialized'||e.code==='vault_incomplete'){view.close();await gate(root);return;}
      if(!view.root.isConnected){await gate(root);return;}
      error.textContent=describeError(e);error.hidden=false;
      words.focus();
    }finally{restore.textContent=t('恢复到本机','Restore to this device');}
  },'primary');
  const view=modal({title:t('从备份恢复','Restore a backup'),body:[
    h('p',{},t('将备份中的所有档案恢复到本机。完成后请设置新密码。','Restore all profiles here, then set a new local password.')),
    field(t('备份目录','Backup folder'),folder,t('请使用运行 DSH 的电脑上的完整路径。','Enter the full folder path on the computer running DSH.')),
    field(t('24 个恢复词','24 recovery words'),words,t('按顺序输入，用空格隔开。请勿发到对话中。','Separate words with spaces. Keep these words out of chat.')),error],
    actions:[button(t('取消','Cancel'),()=>view.close()),restore],onClose:()=>{words.value='';}});
  folder.focus();
}

function passwordForm(root, mode, message='') {
  const setup=mode==='setup', recover=mode==='reset', legacy=mode==='defer', unlock=mode==='unlock';
  const label = recover ? t('设置新密码','New password') : setup ? t('设置本机密码','Create a local password') : t('本机密码','Local password');
  const action = setup ? t('开始使用','Get started') : recover ? t('保存新密码','Save password') : legacy ? t('继续使用','Continue') : t('解锁','Unlock');
  const pass = input({type:'password',id:'lm-password',required:true,autocomplete: setup || recover ? 'new-password':'current-password',
    placeholder:setup || recover?t('至少 8 位','At least 8 characters'):t('输入本机密码','Enter password'), 'aria-label':label});
  const err=h('div',{class:'lm-inline-error',role:'alert',hidden:true});
  const submit=h('button',{type:'submit',class:'lm-btn lm-btn--primary'},action);
  const show=h('button',{type:'button',class:'lm-btn ghost sm','aria-pressed':'false'},t('显示','Show'));
  show.onclick=()=>{
    const visible=pass.type==='password';
    pass.type=visible?'text':'password';
    show.setAttribute('aria-pressed', String(visible));
    show.textContent=visible?t('隐藏','Hide'):t('显示','Show');
  };
  const error = reason => { err.hidden=false;err.textContent=reason; };
  let submitting=false;
  const run = async (path,body) => {
    if(submitting)return;
    submitting=true;submit.disabled=pass.disabled=show.disabled=true;
    pass.type='password';show.textContent=t('显示','Show');show.setAttribute('aria-pressed','false');
    err.hidden=true;
    submit.textContent=setup ? t('正在准备个人档案…','Preparing your profile…') : t('请稍候…','One moment…');
    try {
      await api.post(path,body);
      pass.value='';
      await gate(root);
    } catch (e) {
      if(e.code==='vault_initialized'||e.code==='vault_incomplete')return gate(root);
      error(describeError(e));
      pass.value='';
    } finally {
      submitting=false;submit.disabled=pass.disabled=show.disabled=false;
      submit.textContent=action;if(pass.isConnected)pass.focus();
    }
  };
  const form=h('form',{ class:'lm-form', onsubmit:event=>{
    event.preventDefault();
    const passphrase=pass.value;
    if((setup||recover)&&passphrase.trim()!==passphrase){
      error(t('请移除密码首尾的空格。','Remove leading and trailing spaces.'));pass.focus();return;
    }
    if((setup||recover)&&passphrase.trim().length<8){
      error(t('请设置至少 8 位的密码。','Choose at least 8 characters.'));pass.focus();return;
    }
    if(!passphrase.trim())return pass.focus();
    void run(setup?'/ui/init/local':legacy?'/ui/init/defer':recover?'/ui/passphrase':'/ui/unlock',
      recover?{passphrase:'',new_passphrase:passphrase}:setup?{passphrase,locale:t('zh','en')}:{passphrase});
  }},
    h('label',{htmlFor:'lm-password'},label),
    h('div',{class:'lm-password'},pass,show), err, submit);
  const more = h('details',{class:'lm-help'},h('summary',{},t('忘记密码？','Forgot your password?')));
  if(unlock){
    const words=textarea({rows:3,autocomplete:'off',autocapitalize:'off','data-secret':true,'aria-label':t('24 个恢复词','24 recovery words'),
      placeholder:t('按顺序输入 24 个恢复词','Enter all 24 words in order')});
    more.append(h('div',{class:'lm-form'},
      h('p',{class:'lm-muted lm-small'},t('恢复词可用于重设密码。没有恢复词或可用的系统解锁，无法找回密码。','Recovery words let you reset your password. Without them or system unlock, we cannot recover your password.')),
      words,button(t('用恢复词解锁','Use recovery words'),async()=>{
        const mnemonic=words.value.trim();if(!mnemonic)return words.focus();
        words.value='';await run('/ui/unlock',{mnemonic});
      })));
    more.addEventListener('toggle',()=>{if(!more.open)words.value='';});
  }
  root.replaceChildren(gateCard([
    h('h1',{},setup?t('让 DSH 读懂你的健康记录','Explore your health history with DSH'):legacy?t('继续使用已有档案','Continue with your existing profile'):recover?t('重设本机密码','Reset your password'):t('欢迎回来','Welcome back')),
    setup?h('p',{},t('资料保存在这台设备上。请妥善保存密码，稍后可在设置中备份。','Your records stay on this device. Keep your password safe. Backup is available in Settings.')):
      legacy?h('p',{},t('输入本机密码即可继续。可以稍后再备份恢复词。','Use your local password to continue. Save recovery words later.')):
      message?h('p',{},message):null,
    form,
    unlock && state.status?.keychainUnlockEnabled ? button(t('使用系统解锁','Use system unlock'),()=>run('/ui/unlock',{})) : null,
    unlock?more:null,
    setup?button(t('从备份恢复','Restore a backup'),()=>{pass.value='';restoreNew(root);},'ghost sm'):null,
  ]));
  pass.focus({preventScroll:true});
}

function incomplete(root, issue) {
  const reason={
    missing_database:t('找到了密钥信息，缺少原始资料库。','Key information found, but the original database is missing.'),
    missing_metadata:t('找到了资料库，缺少配套的密钥信息。','The database exists, but its key information is missing.'),
    invalid_metadata:t('已有资料暂时无法打开。','The existing files could not be opened.'),
  }[issue];
  root.replaceChildren(gateCard([
    h('h1',{},t('需要恢复本机资料','Restore your local data')),
    h('p',{},reason,t(' 请保留现有文件。恢复原来的完整资料目录后，重新打开 DSH。',' Keep these files. Restore the complete original folder and restart DSH.')),
    h('details',{},h('summary',{},t('如何找回资料','Recovery options')),
      h('p',{class:'lm-small lm-muted'},t('如有加密备份，请在新目录中用配套恢复词还原。仅凭密码或恢复词无法重建丢失的资料。','Restore an encrypted backup to an empty folder using its recovery words. A password or recovery words alone cannot recreate missing data.'))),
    button(t('重新检查','Check again'),()=>boot(root))
  ]));
}

function unavailableScreen(root, error) {
  root.replaceChildren(gateCard([h('h1',{},t('暂时无法打开 LifeMesh','LifeMesh is unavailable')), notice(describeError(error),'bad'),
    button(t('重试','Retry'),()=>boot(root),'primary')]));
}

// ---- shell ------------------------------------------------------------------------------------------------
function shell(root) {
  const content = h('div', { class: 'lm-content' });
  const title = h('h1', { class: 'lm-sr' });
  const links = new Map();
  const nav = h('nav', { class: 'lm-nav', 'aria-label': 'LifeMesh' }, ...VIEWS.slice(0,3).map(([id, label]) => {
    const link = h('a', { href: '#' + id }, label);
    links.set(id, link);
    return link;
  }));
  const profile = h('div', { class: 'lm-person' });
  const top = h('header', { class: 'lm-top' }, title, brand(), nav, profile,
    button([icon('lock'), t('锁定','Lock')], async () => {
      try {
        await api.post('/ui/lock', {});
        gate(root, t('已锁定','Locked'));
      } catch (error) {
        toast(error.message, 'bad');
      }
    }, 'ghost sm'),
  );
  top.lastElementChild.setAttribute('aria-label', t('锁定','Lock'));
  root.replaceChildren(h('div', { class: 'lm-shell' },
    top, h('main', { class: 'lm-main' }, content),
  ));
  shell.parts = { content, title, links, profile };
  window.addEventListener('hashchange', route);
  route();
}

function route() {
  const parts = shell.parts;
  if (!parts) return;
  for (const fn of cleanups) {
    try {
      fn();
    } catch {
      /* a half-built view may have nothing to clean */
    }
  }
  cleanups = [];
  const hash = location.hash.replace(/^#/, '');
  const [id] = hash.split('?');
  const view = VIEWS.find(([key]) => key === id) ?? VIEWS[0];
  state.view = view[0];
  for (const [key, link] of parts.links) {
    if (key === (parts.links.has(view[0]) ? view[0] : 'settings')) link.setAttribute('aria-current', 'page');
    else link.removeAttribute('aria-current');
  }
  parts.title.textContent = view[1];
  document.title = `${view[1]} · LifeMesh`;
  parts.profile.replaceChildren(icon('user', 19),
    h('span', { class: 'lm-sr' }, t('档案：','Profile · ') + (state.activeProfile?.displayName ?? '')),
    state.profiles.length > 1 ? profileSwitcher(ctx) : h('a',{href:'#settings'},state.activeProfile?.displayName));
  const page = h('div', { class: 'lm-page lm-page--' + view[0] });
  parts.content.replaceChildren(page);
  if(!parts.links.has(view[0]))page.before(h('a',{class:'lm-back',href:'#settings'},'‹ ',t('设置','Settings')));
  if(state.imports?.running && view[0] !== 'overview' && view[0] !== 'vault')
    page.before(h('a',{class:'lm-back',href:'#overview'},t('正在添加资料，查看进度','Adding records · View progress')));
  updateLocalView(parts,state.status.localViewId);
  showStudy(ctx,parts.content,state.status.studyId);
  window.scrollTo(0, 0);
  view[2].render(page, ctx).catch((error) => {
    if(page.isConnected)page.append(notice([describeError(error),button(t('重试','Retry'),route,'sm')], 'bad'));
  });
}

function forgetActiveProfile() {
  state.imports?.dispose?.();delete state.imports;
  clearQuestion(state);
  clearTransientUi();
  delete state.wearableMetric;
  delete state.wearableRange;
  delete state.wearableDates;
  delete state.localPreview;
  delete state.sleepBound;
  delete state.researchDraft;
}

async function gate(root, message) {
  forgetActiveProfile();
  shell.parts = undefined;
  for (const dispose of cleanups.splice(0)) { try { dispose(); } catch {} }
  root.replaceChildren();
  try {
    await reloadStatus();
  } catch (error) {
    return unavailableScreen(root, error);
  }
  root.replaceChildren();
  const status = state.status.status;
  if(state.status.recoveryIssue)return incomplete(root,state.status.recoveryIssue);
  if(status==='uninitialized')return passwordForm(root,'setup');
  if(status==='locked')return passwordForm(root,'unlock',message);
  if(state.status.passphraseResetRequired)return passwordForm(root,'reset');
  if(state.status.mnemonicChallengePending)return passwordForm(root,'defer');
  if(!state.profiles.length){
    root.replaceChildren(gateCard([h('h1',{},t('添加健康档案','Add a profile')),
      button(t('新建档案','Create profile'),()=>createProfileDialog(ctx),'primary')]));
    return;
  }
  shell(root);
}

async function boot(root) {
  root.replaceChildren(h('div', { class: 'lm-boot' }, t('正在打开 LifeMesh…','Opening LifeMesh…')));
  try {
    state.manifest = await api.get('/ui/manifest');
    state.services = state.manifest.services ?? {};
  } catch (error) {
    return unavailableScreen(root, error);
  }
  await gate(root);
}

onVaultLock(() => {
  const root = document.getElementById('app');
  if (root && shell.parts) gate(root, t('已自动锁定','Locked automatically'));
});

// DSH prepares a query only. A foreground click on this profile is the
// first time any of its daily values are read. No model or message bridge.
function updateLocalView(parts,id) {
  const previous=parts.content.querySelector('[data-local-view]');
  if (previous && previous.dataset.localView===id) return;
  previous?.remove();
  if (!id) return;
  const profile=ctx.profileId;
  const current=()=>shell.parts===parts && ctx.profileId===profile && state.status.localViewId===id;
  const submit=action=>api.post('/ui/history/local-rows',{profile_id:profile,id,action});
  const discard=async()=>{
    await submit('clear');
    if (!current()) return;
    delete state.status.localViewId;
    updateLocalView(parts);
  };
  const open=busy('查看本机结果',async()=>{
    const result=await submit('open');
    if (!current() || !open.isConnected) return;
    const sort={highest:'最高',lowest:'最低',latest:'最近'}[result.order];
    const first=result.columns[0].name;
    const body=[notice('只在这里显示。按 '+result.zone+' 自然日对齐，同一天不保证是同一次测量，也不能证明测量地点。缺测或有冲突的日值不补齐。')];
    const headers=['日期',...result.columns.map(c=>c.name+' · '+(c.method==='recorded_sum'?'已记录合计':'日中位')+' '+(c.unit==='{steps}'?'步':c.unit))];
    for (const p of result.periods) {
      body.push(h('h4',{},p.from+' — '+p.to),
        h('p',{class:'lm-small lm-muted'},first+' 有效 '+p.valid+' 天'+(p.skipped?'，另排除 '+p.skipped+' 天':'')+'，并列时优先较近日期'),
        table(headers,p.rows,r=>[r.date,...r.values.map(v=>v===null?'—':fmt.num(v))],{emptyMessage:'此时段没有可用的'+first+'日值'}));
    }
    const dialog=modal({title:first+' · '+sort+' '+result.limit+' 天',wide:true,body,actions:[
      busy('清除查询',async()=>{ await discard();dialog.close(); }),
      button('完成',()=>dialog.close(),'primary'),
    ]});
  },'primary');
  parts.content.prepend(h('div',{class:'lm-row','data-local-view':id},
    open,h('span',{class:'lm-small lm-muted'},'在这台设备上核对日值，锁定后自动清除查询。'),
    busy('清除查询',discard,'ghost')));
}

// Polling must never count as a user action or re-submit the contents of a draft.
let checking = false;
async function checkSession() {
  const shellAtStart = shell.parts;
  const profile = ctx.profileId;
  if (checking || !shellAtStart) return;
  checking = true;
  try {
    const status = await api.get('/ui/status?passive=1');
    if (shellAtStart !== shell.parts || profile !== ctx.profileId) return;
    if (status.status !== 'unlocked') await gate(document.getElementById('app'), t('已自动锁定','Locked automatically'));
    else if (status.activeProfileId !== profile) await gate(document.getElementById('app'));
    else if (!document.hidden) {
      state.status.localViewId=status.localViewId;
      updateLocalView(shellAtStart,status.localViewId);
      state.status.studyId=status.studyId;
      showStudy(ctx,shellAtStart.content,status.studyId);
      if(status.catalog) for (const update of catalogObservers) update(status.catalog);
    }
  } catch {
    /* Next tick retries a transient connection error. */
  } finally { checking = false; }
}
// While DSH is active the user can submit a local plan without changing windows.
setInterval(()=>{if(!document.hidden)checkSession();}, 4_000);
setInterval(()=>{if(document.hidden)checkSession();}, 15_000);
window.addEventListener('focus',checkSession);
document.addEventListener('visibilitychange', () => { if (!document.hidden) checkSession(); });

// Match the host scheme, including an explicit theme that differs from the OS.
function syncTheme() {
  let dark = matchMedia('(prefers-color-scheme: dark)').matches;
  if (parent !== window) {
    try {
      const root = parent.document.documentElement;
      const style=parent.getComputedStyle(root);
      for(const name of ['--dsw-radius-sm','--dsw-radius-md','--dsw-radius-lg','--dsw-radius-xl','--dsw-focus-ring-width']){
        const val=style.getPropertyValue(name).trim();
        if(/^\d{1,2}px$/.test(val))document.documentElement.style.setProperty(name,val);
      }
      const scheme = style.colorScheme;
      if (scheme === 'light' || scheme === 'dark') dark = scheme === 'dark';
    } catch { /* standalone cross-origin embedding */ }
  }
  document.documentElement.dataset.mode = dark ? 'dark' : 'light';
}
syncTheme();
matchMedia('(prefers-color-scheme: dark)').addEventListener('change', syncTheme);
if (parent !== window) {
  try { new MutationObserver(syncTheme).observe(parent.document.documentElement, { attributes: true }); } catch {}
}
boot(document.getElementById('app'));
