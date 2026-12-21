/** Local confirmation surface. Catalog labels, filenames and raw values are always text nodes. */
import { peerSetting, previewAdaptation, trialRows } from './adapt.js';
import { t } from '../language.js';
import { offerFeedback } from './feedback.js';
import {InputError, api } from '../api.js';
import { busy, button, fmt, h, icon, input, lineChart, modal, notice, promptText, sparkline, table, toast } from '../ui.js';

const issues = {
  waiting: t('暂未识别', 'Unrecognized'), invalid_table: t('表格格式无法识别', 'Unrecognized table format'), invalid_time: t('时间或时区不明确', 'Unclear time or time zone'),
  invalid_value: t('读数格式不符', 'Unexpected reading format'), ambiguous: t('存在多个匹配项', 'Multiple possible matches'), unit: t('单位不兼容', 'Incompatible unit'),
  method: t('检测方法不同', 'Different test method'), device: t('设备不同', 'Different device'), specimen: t('样本类型不同', 'Different sample type'),
  quality: t('信号质量无效', 'Invalid signal quality'), version: t('编码版本不同', 'Different code version'), conflict: t('同一时间有不同读数', 'Conflicting readings at the same time'),
  source_status: t('原始记录尚未确认', 'Unconfirmed source'), too_large: t('表格超出处理上限', 'Table is too large'),
};
const problems = {
  upgrade_required: t('请先升级 LifeMesh 再更新识别规则。', 'Update LifeMesh to use these rules.'),
  network: t('暂时无法连接更新服务，请联网后重试。', 'Update service unavailable. Check your connection and try again.'),
  invalid: t('不支持这组规则的格式。', 'Unsupported rule format.'), signature: t('签名验证失败，已拒绝更新。', 'Could not verify the signature. Update rejected.'),
  expired: t('发布的规则已过期。', 'Published rules have expired.'), future: t('规则尚未生效，请核对本机时间。', 'Rules are not active yet. Check your device clock.'),
  downgrade: t('收到旧版本，已拒绝更新。', 'Older update rejected.'), conflict: t('规则之间有冲突，已拒绝更新。', 'Conflicting definitions. Update rejected.'),
  channel: t('发布渠道与配置不一致。', 'Unexpected release channel.'), too_large: t('更新文件过大。', 'Update exceeds the size limit.'),
  interrupted: t('上次更新中断，可继续检查。', 'Update interrupted. Check again to resume.'), storage: t('请检查本机存储空间后再试。', 'Check device storage and try again.'),
};
const label = s => s.labels['zh-Hans'] ?? s.labels.zh ?? s.labels.en;
const displayUnit = unit => unit === '{steps}' ? t('步', 'steps') : unit;
const number = value => typeof value === 'number' ? String(Number(value.toPrecision(12))) : String(value);
const day = p => p.recordedAs.slice(0, 10);
const small = (...text) => h('span', { class: 'lm-small lm-muted' }, ...text);
const size = 12;
const context = item => [item.method, item.specimen, item.device, item.windowSeconds && item.windowSeconds + t(' 秒', ' s')].filter(Boolean).join(' · ');

function provenance(p, sources, unit) {
  const original = sources.find(t => t.sourceId === p.sourceId)?.filename;
  const origin = p.source === 'table' ? (original ?? t('表格', 'Table')) + t(' · 数据行 ', ' · Row ') + p.row :
    p.source === 'fhir' ? 'FHIR Observation' : t('组学特征', 'Omics feature');
  return h('li', {},
    h('span', {}, h('time', { datetime: p.observedAt }, p.recordedAs), small(origin, ' · ', p.matchedBy, ' · ', p.tier)),
    h('span', {}, h('strong', {}, number(p.value), unit ? ' ' + unit : ''), small(t('原值 ', 'Original '), p.raw, ' ', p.rawUnit ?? '',
      p.quality === undefined ? '' : t(' · 质量 ', ' · Quality ') + fmt.pct(p.quality))));
}

// Keep the local comparison separate from DSH drafts. It consumes the exact same
// per-definition deduplication, unit checks and provenance as the catalog.
export async function compareMeasurements(target, ctx) {
  const profile = ctx.profileId;
  const current = () => target.isConnected && profile === ctx.profileId;
  try {
    const data = await api.post('/ui/measurements', { profile_id: profile, series: 6, points: 2 });
    if (!current()) return;
    const rows = data.series.map(item => {
      const prev = item.points.at(-2);
      const last = item.points.at(-1);
      const unit = item.unit ? ' ' + displayUnit(item.unit) : '';
      const delta = typeof prev?.value === 'number' && typeof last.value === 'number' ? last.value - prev.value : undefined;
      const change = !prev ? t('仅有一次记录', 'One record only') : delta === undefined ? t('分类结果', 'Category') :
        delta === 0 ? t('数值相同', 'Unchanged') : Number.isFinite(delta) ? (delta > 0 ? '+' : '−') + number(Math.abs(delta)) + (item.unit === '%' ? t(' 个百分点', ' percentage points') : unit) : t('差值超出范围', 'Change out of range');
      return h('details', { class: 'lm-change' },
        h('summary', {}, h('strong', {}, label(item)),
          h('span', {}, prev ? number(prev.value) + ' → ' : '', number(last.value), unit),
          small(change), icon('down', 15)),
        small(context(item)), h('ol', { class: 'lm-provenance' }, ...item.points.map(p => provenance(p, data.sources, item.unit))));
    });
    target.replaceChildren(h('div', { class: 'lm-row lm-row--between' },
        h('strong', {}, t('最近两次 · ', 'Last two results · ') + (ctx.state.activeProfile?.displayName ?? t('当前档案', 'Current profile'))),
        small(t('其他检测 v', 'Other tests v') + data.catalog.version + (data.totalSeries > rows.length ? t(' · 最近 ', ' · Latest ') + rows.length + t(' 项', ' items') : ''))),
      ...rows, small(rows.length ? t('按相同检测方法比较，展开可查看时间和原始单位。', 'Compared using the same test method. Expand to see dates and original units.') : t('暂无可比较的记录。', 'No comparable records.'),
        data.issues.length ? t('待核对的读数已排除。', ' Unconfirmed readings excluded.') : '',
        data.catalog.expired || data.catalog.problem ? t('请在“其他检测”中查看更新状态。', ' Check updates under Other tests.') : ''));
  } catch {
    if (current()) target.replaceChildren(small(t('暂时无法比较，请在“其他检测”中核对记录。', 'Cannot compare right now. Check records under Other tests.')));
  }
}

function downloadJson(filename, data) {
  const url = URL.createObjectURL(new Blob([JSON.stringify(data, null, 2)], { type: 'application/json' }));
  const link = h('a', { href: url, download: filename });
  document.body.append(link);
  link.click();
  link.remove();
  setTimeout(() => URL.revokeObjectURL(url), 5000);
}

// A local feedback file is an explicit one-time choice, independent of study consent.
// Only these finite enum values can enter it. No headers, counts, paths or identifiers.
function feedback(data, ctx) {
  const profile = ctx.profileId;
  const reasons = data.issues.map(i => i.reason).filter(key => Object.hasOwn(issues, key)).sort();
  const choices = reasons.map(reason => [reason, h('input', {type:'checkbox'})]);
  const payload = () => ({
    format: 'lifemesh.measurement-feedback.v1', reader: data.catalog.reader, catalog: data.catalog.version,
    categories: choices.filter(([, box]) => box.checked).map(([reason]) => reason),
  });
  const preview = h('pre', {class:'lm-pre lm-small'});
  const save = button(t('保存反馈文件', 'Save feedback file'), () => {
    if (profile !== ctx.profileId || !payload().categories.length) return;
    downloadJson('lifemesh-feedback.json', payload());
    dialog.close();
  }, 'primary');
  const refresh = () => {
    save.disabled = !payload().categories.length;
    preview.textContent = JSON.stringify(payload(), null, 2);
  };
  for (const [,box] of choices) box.addEventListener('change', refresh);
  refresh();
  const dialog = modal({ title: t('反馈文件 · ', 'Feedback file · ') + ctx.state.activeProfile.displayName,
    body: [h('p', {}, t('下方是文件全部内容，仅包含勾选的问题类型和版本。', 'The full file is shown below. It contains selected issue types and versions only.')),
      h('div', { class:'lm-stack' }, choices.map(([reason,box]) => h('label', { class:'lm-row' }, box, issues[reason]))),
      preview, small(t('文件保存在本机，不会自动发送。', 'The file stays on this device. Nothing is sent automatically.'))],
    actions: [button(t('取消', 'Cancel'), () => dialog.close()), save] });
}

function saveSeries(item, data, ctx, alive) {
  return busy(t('导出这 ', 'Export ') + item.points.length + t(' 条读数', ' readings'), async () => {
    const passphrase = await promptText({ title: t('导出 ', 'Export ') + label(item), label: t('本机密码', 'Local password'), type: 'password', confirmLabel: t('保存到本机', 'Save to device'),
      hint: t('只导出当前展示的读数，包含时间和原始单位。JSON 文件未加密，请妥善保存。', 'Exports only the readings shown, with times and original units. Keep this unencrypted JSON file safe.') });
    if (!passphrase || !alive()) return;
    const record = await api.post('/ui/measurements/export', { profile_id: ctx.profileId, definition_id: item.id, version: data.catalog.version, passphrase });
    if (!alive()) return;
    if (JSON.stringify(item) !== JSON.stringify(record.series)) throw new InputError(t('记录已变化，请刷新并重新核对。', 'Records changed. Refresh and review again.'));
    const { points, ...definition } = record.series;
    downloadJson('lifemesh-measurements.json', { format: 'lifemesh.measurement-series.v1',
      catalog: record.version, reader: record.reader, definition,
      points: points.map(({sourceId, ...point}) => point) });
  }, 'ghost sm');
}

function seriesRow(item, data, ctx, alive) {
  const latest = item.points.at(-1);
  const numeric = typeof latest.value === 'number';
  const name = label(item);
  const detail = h('div', { class: 'lm-series-body' });
  const node = h('details', { class: 'lm-series' },
    h('summary', {},
      h('span', {}, h('strong', {}, name), small(context(item))),
      h('span', {}, h('time', {}, day(latest)), small(item.total + t(' 次记录', ' records'))),
      h('span', {}, numeric ? sparkline(item.points, { width: 96, height: 26 }) : null),
      h('span', {}, h('strong', {}, number(latest.value)), item.unit ? small(' ', displayUnit(item.unit)) : null),
      icon('down', 16)),
    detail);
  node.addEventListener('toggle', () => {
    if (!node.open || detail.childElementCount) return;
    const showChart = numeric && item.points.length > 1;
    if (showChart) detail.append(lineChart({ height: 158, width: Math.max(290, Math.min(830, detail.clientWidth)),
      yLabel: name + ' · ' + item.points.length + t(' 次记录', ' records'), series: [{ name, unit: item.unit,
      points: item.points.map(p => ({ t: Date.parse(p.observedAt), y: p.value })) }] }));
    detail.append(small(item.id, t(' · 定义 v', ' · Definition v'), String(item.revision), t(' · 规则 v', ' · Rules v'), String(data.catalog.version),
      t(' · 图表用本机时间，明细保留原始时间', ' · Chart uses local time. Details show original timestamps.'), item.total > item.points.length ? t(' · 最近 ', ' · Latest ') + item.points.length + t(' 次', ' records') : ''),
      h('ol', { class: 'lm-provenance' }, ...[...item.points].reverse().map(p => provenance(p, data.sources, item.unit))),
      saveSeries(item, data, ctx, alive));
  });
  return node;
}

export async function renderMeasurements(holder, ctx) {
  const profile = ctx.profileId;
  const search = input({ type: 'search', maxlength: 160, 'aria-label': t('搜索检测指标', 'Search tests'), placeholder: t('搜索名称、别名或编码', 'Search by name, alias or code'), autocomplete: 'off' });
  const head = h('div', { class: 'lm-catalog-head' });
  const list = h('div', { class: 'lm-series-list', 'aria-live': 'polite' });
  const notes = h('div', { class: 'lm-index-notes', role: 'status' });
  const sources = h('div', { class: 'lm-sources' });
  const settings = h('details', { class: 'lm-catalog-options' });
  const top = h('section', { class: 'lm-catalog' }, head, notes, list, sources, settings);
  let offset = 0;
  let feedbackExpanded = false;
  let request = 0;
  let timer;
  let shown;
  const snapshot = c => [c.version, c.indexing, c.problem, c.expired, c.autoUpdate, c.checkedAt].join('|');
  let disposed = false;
  ctx.onCleanup(() => { disposed = true; clearTimeout(timer); });
  const alive = () => !disposed && profile === ctx.profileId;
  const preview=source=>busy(t('查看原表', 'View original'),async()=>{
    if (!alive())return;
    const data=await api.post('/ui/measurements/preview',{profile_id:profile,source_id:source.sourceId});
    if(!alive())return;
    const [first,...examples]=data.sample;
    const view=modal({title:t('本机预览 · ', 'Local preview · ')+source.filename,wide:true,body:[
      small(t('首行与前几条记录，字段含义尚未确认。共 ', 'First row and sample records. Fields are unverified. Total of ')+data.columns+t(' 列。', ' columns.'),data.truncated?t('仅展示部分内容。', ' Only part of the table is shown.'):'',t('本次预览不发送给模型或反馈服务。', ' This preview is not sent to a model or feedback service.')),
      table([t('第一行', 'First row'),...examples.map((_,i)=>t('第 ', 'Row ')+(i+2)+t(' 行', ' '))],first.map((name,i)=>[name,...examples.map(row=>row[i])]),row=>row),
      source.status!=='indexed'?h('p',{},t('请按设备说明核对项目、测量方法、单位和时间含义。相同单位可能对应不同测量方法。', 'Check the test, method, unit and time convention in the device documentation. The same unit can apply to different methods.')):null,
    ],actions:[button(t('完成', 'Done'),()=>view.close(),'primary')]});
  },'sm ghost');
  const reload = () => load().catch(error => toast(error.message, 'bad'));
  function page(start) {
    offset = start;
    reload();
  }
  search.addEventListener('input', () => {
    clearTimeout(timer);
    request++;
    timer = setTimeout(() => page(0), 160);
  });
  ctx.onCatalogStatus(c => {
    if (alive() && shown && shown !== snapshot(c) && !document.querySelector('.lm-modal')) {
      void load(false, true).catch(() => { /* retry from the next passive check */ });
    }
  });
  async function load(first = false, passive = false) {
    const key = ++request;
    const data = await api.post('/ui/measurements', { profile_id: profile, passive, offset, search: search.value, series: size, points: 60 });
    if (!alive() || key !== request) return;
    if (first) holder.replaceChildren(top);
    if (!data.series.length && offset > 0) { offset = 0; return load(); }
    const c = data.catalog;
    shown = snapshot(c);
    const title = t('其他检测', 'Other tests');
    const check = busy(t('联网检查更新', 'Check for updates'), async () => {
      check.textContent = t('检查中…', 'Checking…');
      try {
        const result = await api.post('/ui/measurements/check');
        if (!alive()) return;
        if (!result.problem) toast(result.version === c.version ? t('识别规则已是最新版本', 'Rules are up to date') : t('已更新，历史记录已重新识别', 'Updated and rechecked existing records'), 'ok');
        await load();
      } finally { check.textContent = t('联网检查更新', 'Check for updates'); }
    }, 'sm');
    const caption = h('div', {}, h('strong', {}, title), small(c.version ? ' · v' + c.version : '', ' · ', c.definitions + t(' 项规则', ' definitions'),
      c.configured ? (c.autoUpdate ? t(' · 自动更新', ' · Automatic updates') : t(' · 自动更新已暂停', ' · Automatic updates paused')) : t(' · 本机模式', ' · Local only')));
    if (!head.childElementCount) head.append(caption, h('div', { class: 'lm-row' }, search, c.configured ? check : null));
    else {
      head.firstChild.replaceWith(caption);
      if (c.configured) head.lastChild.lastChild.replaceWith(check);
    }
    notes.replaceChildren();
    if (c.autoUpdate && !c.checkedAt) notes.append(small(t('正在检查规则更新…', 'Checking rule updates…')));
    if (c.indexing) {
      notes.append(small(t('正在重新识别历史数据，完成后将切换到 v', 'Rechecking existing data before switching to v') + c.indexing + t('。', '.')));
    }
    const problem = problems[c.problem] ?? (c.expired ? t('当前规则已过期。', 'Current rules have expired.') : null);
    if (problem) notes.append(notice(problem + (c.version ? t(' 仍显示本机 v', ' Still showing results for local version ') + c.version + t(' 的结果。', '.') : t(' 原件已保留。', ' Originals are retained.')), 'warn'));
    const trying = Boolean(data.adaptation?.local.length);
    if (data.adaptation) notes.append(...trialRows(ctx,data.adaptation,reload));
    if (data.issues.length) {
      const explanation = data.issues.some(i => i.reason !== 'waiting')
        ? t('以下记录未参与比较。原件仍保存在本机。', 'These records were excluded from comparisons. The originals stay on this device.') : !c.configured ? t('原件已保留。本机没有匹配规则，也未配置更新来源。请查看原表，核对列名、方法、单位和时间。', 'Originals are saved locally. No matching rules or update source. Review the original columns, method, units and times.') :
          c.autoUpdate?t('原件已保留。收到适用规则后会自动重新识别，无需再次导入。', 'Originals are saved locally and will be rechecked when matching rules arrive. No reimport needed.'):t('原件已保留。自动更新已暂停，可主动检查更新。', 'Originals are saved. Automatic updates are paused. You can check manually.');
      const showTrial = data.adaptation && c.configured && c.discoveryOrigin && !c.expired;
      const feedbackOptions = h('div', { class: 'lm-row' },
        c.discoveryOrigin ? button(t('帮助识别新指标', 'Suggest a measurement'), () => offerFeedback(ctx, c.discoveryOrigin), 'ghost sm') : null,
        button(t('生成反馈文件', 'Save a feedback file'), () => feedback(data, ctx), 'ghost sm'));
      const extra = h('details', { class:'lm-trial-extra', open:feedbackExpanded },h('summary',{},t('反馈识别问题', 'Feedback options')),feedbackOptions);
      extra.addEventListener('toggle', () => { feedbackExpanded = extra.open; });
      const hint = h('div', { class: 'lm-review-hint' },
        h('strong', {}, data.issues.map(i => (issues[i.reason] ?? t('待核对', 'Needs review')) + ' × ' + i.count).join(' · ')),
        h('span', {}, explanation),
        showTrial ? h('div', {class:'lm-row'},
          button(t('试算新格式', 'Preview a new format'), () => previewAdaptation(ctx, reload, c.discoveryOrigin, data.adaptation.enabled), 'ghost sm'),
          small(t('可联网获取规则，再决定是否启用。', 'Download rules and review them before enabling.'))) : null,
        extra);
      if (trying && data.issues.every(i=>i.reason==='waiting')) {
        notes.append(h('details',{class:'lm-trial-extra'},h('summary',{},t('查看尚未识别的项目', 'View unrecognized items')),hint));
      } else notes.append(hint);
    }
    list.replaceChildren(...data.series.map(s => seriesRow(s, data, ctx, alive)));
    if (!data.totalSeries && !trying) list.append(h('p', { class: 'lm-muted' },
      search.value ? t('没有符合的指标。请尝试其他名称或编码。', 'No matches. Try a different name or code.') :
        data.totalSources ? t('还没有可比较的读数。', 'No readings to compare yet.') : t('可导入 CSV 或 TSV 表格，或从已有资料中识别其他指标。', 'Import a CSV or TSV file, or check existing records for additional tests.')));
    if (data.totalSeries > size) list.append(h('div', { class: 'lm-row lm-row--between' },
      offset ? button(t('上一页', 'Previous'), () => page(offset - size), 'sm') : h('span'), small((offset + 1) + '–' + (offset + data.series.length) + ' / ' + data.totalSeries),
      offset + size < data.totalSeries ? button(t('下一页', 'Next'), () => page(offset + size), 'sm') : h('span')));
    const wasOpen = sources.querySelector('details')?.open ?? (!trying && data.sources.some(s => s.status !== 'indexed'));
    sources.replaceChildren();
    if (data.totalSources) sources.append(h('details', { open: wasOpen },
      h('summary', {}, t('原始表格 · ', 'Original tables · ') + data.totalSources + t(' 份', ' files') + (data.totalSources > data.sources.length ? t('（最近 100 份）', ' (latest 100)') : '')),
      ...data.sources.map(s => h('div', { class: 'lm-row lm-row--between' },
        h('span', {}, s.filename, small(' · ', { waiting: t('暂未识别', 'Unrecognized'), indexed: s.points + t(' 条读数', ' readings'), review: t('有字段待核对', 'Fields need review') }[s.status])),
        preview(s),
        busy(t('移除', 'Remove'), async () => {
          const passphrase = await promptText({ title: t('移除 ', 'Remove ') + s.filename, label: t('本机密码', 'Local password'), type: 'password', confirmLabel: t('确认移除', 'Confirm removal'),
            hint: t('移除当前档案“其他检测”中的这份表格和对应结果。单独导入的穿戴记录会保留。此操作无法撤销。', 'Remove this table and its results from Other tests for the current profile. Separately imported wearable records will remain. This cannot be undone.') });
          if (!passphrase || !alive()) return;
          await api.post('/ui/measurements/remove', { profile_id: profile, source_id: s.sourceId, passphrase });
          ctx.emit('data-changed');
        }, 'ghost sm')))));
    settings.replaceChildren(h('summary', {}, t('更新与隐私', 'Updates and privacy')), h('div', { class: 'lm-stack' },
      small(t('识别出的读数保存在本机，不会加入已有研究授权。', 'Readings stay on this device. Existing research permissions do not include these additional fields.')),
      small(c.configured ? t('解锁后按设置下载公开规则。服务端可见网络地址，下载时不发送检测值或文件名。', 'After unlock, public rules download according to your settings. The service sees your IP address, not readings or file names.') :
        t('尚未配置可信更新来源，当前不会联网检查。', 'No trusted update source is set. Online checks are off.')),
      small(t('渠道 ', 'Channel '), c.channel, t(' · 读取器 v', ' · Reader v'), String(c.reader), c.checkedAt ? t(' · 检查于 ', ' · Checked ') + fmt.time(c.checkedAt) : '',
        c.expiresAt ? t(' · 有效至 ', ' · Valid until ') + fmt.time(c.expiresAt) : ''),
      !data.issues.length && data.adaptation && c.configured && c.discoveryOrigin && !c.expired ? h('div',{},
        button(t('试算新格式', 'Preview a new format'), () => previewAdaptation(ctx, reload, c.discoveryOrigin, data.adaptation.enabled),'sm'),small(t(' 联网获取规则，在本机试算。', ' Download public rules for a local preview.'))) : null,
      data.adaptation ? peerSetting(ctx,data.adaptation,c.discoveryOrigin,reload) : null,
      c.discoveryOrigin ? h('div', {}, small(t('每次反馈都需单独确认。', 'Each suggestion requires your confirmation.')),
        data.issues.length ? null : button(t('帮助识别新指标', 'Suggest a measurement'), () => offerFeedback(ctx, c.discoveryOrigin), 'ghost sm')) : null,
      c.review ? small(t('发布记录 ', 'Release '), c.review.reference, ' · ', c.review.summary) : null,
      c.canToggle ? h('div', {}, busy(c.autoUpdate ? t('暂停自动更新', 'Pause automatic updates') : t('恢复自动更新', 'Resume automatic updates'), async () => {
        await api.post('/ui/measurements/automatic', { enabled: !c.autoUpdate });
        await load();
      }, 'sm')) : null));
  }
  await load(true);
}
