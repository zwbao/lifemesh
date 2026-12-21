/**
 * DOM helpers and small widgets for the LifeMesh workspaces. Everything is built with
 * createElement/textContent — user data never becomes markup — and charts are SVG built the same way.
 */

import {t} from './language.js';
import { describeError } from './api.js';

const SVG_NS = 'http://www.w3.org/2000/svg';
const PROPERTY_ATTRS = { htmlFor: 'for', colSpan: 'colspan', rowSpan: 'rowspan', tabIndex: 'tabindex', readOnly: 'readonly', maxLength: 'maxlength', autoComplete: 'autocomplete', autoFocus: 'autofocus' };
const BOOLEAN_PROPS = new Set(['checked', 'disabled', 'selected', 'readOnly', 'required', 'open', 'multiple', 'hidden']);

function append(node, children) {
  for (const child of children.flat(Infinity)) {
    if (child === null || child === undefined || child === false || child === true) continue;
    node.append(child instanceof Node ? child : document.createTextNode(String(child)));
  }
}

/** `h('div', { class: 'x', onclick: fn }, 'text', child)` */
export function h(tag, props, ...children) {
  const node = document.createElement(tag);
  if (props) {
    for (const [key, value] of Object.entries(props)) {
      if (value === undefined || value === null || value === false) continue;
      if (key === 'class') node.className = value;
      else if (key === 'style' && typeof value === 'object') Object.assign(node.style, value);
      else if (key === 'dataset') Object.assign(node.dataset, value);
      else if (key.startsWith('on') && typeof value === 'function') node.addEventListener(key.slice(2).toLowerCase(), value);
      else if (key === 'value') node.value = value;
      else if (BOOLEAN_PROPS.has(key)) node[key] = Boolean(value);
      else if (PROPERTY_ATTRS[key]) node.setAttribute(PROPERTY_ATTRS[key], String(value));
      else node.setAttribute(key, value === true ? '' : String(value));
    }
  }
  append(node, children);
  return node;
}

/** SVG element; attributes keep their case (`viewBox`, `stroke-width`). */
export function s(tag, attrs = {}, ...children) {
  const node = document.createElementNS(SVG_NS, tag);
  for (const [key, value] of Object.entries(attrs)) {
    if (value === undefined || value === null || value === false) continue;
    node.setAttribute(key, value === true ? '' : String(value));
  }
  append(node, children);
  return node;
}

export const text = (value) => document.createTextNode(String(value ?? ''));

import { icons } from './icons.js';
export { icons };

export function icon(name, size = 16) {
  return s('svg', { viewBox: '0 0 24 24', width: size, height: size, fill: 'none', stroke: 'currentColor', 'stroke-width': 1.8, 'stroke-linecap': 'round', 'stroke-linejoin': 'round', 'aria-hidden': 'true' }, ...icons[name].map(([tag, attributes]) => s(tag, attributes)));
}

// ---- formatting ------------------------------------------------------------------------------------------
const num = (value, digits = 3) => (value === null || value === undefined || value === '' || Number.isNaN(Number(value)) ? '—' : Number(value).toLocaleString(t('zh-CN','en-US'), { maximumFractionDigits: digits }));

export const fmt = {
  num,
  int: (value) => num(value, 0),
  pct: (value, digits = 0) => (value === null || value === undefined || Number.isNaN(Number(value)) ? '—' : `${(Number(value) * 100).toFixed(digits)}%`),
  date: (iso) => (/^\d{4}-\d\d-\d\d$/.test(iso) ? iso : iso ? new Date(iso).toLocaleDateString(t('zh-CN','en-US'), { year: 'numeric', month: '2-digit', day: '2-digit' }) : '—'),
  time: (iso) => (/^\d{4}-\d\d-\d\d$/.test(iso) ? iso : iso ? new Date(iso).toLocaleString(t('zh-CN','en-US'), { year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' }) : '—'),
  bytes: (value) => {
    const n = Number(value);
    if (!Number.isFinite(n)) return '—';
    const units = ['B', 'KiB', 'MiB', 'GiB', 'TiB'];
    let i = 0;
    let x = n;
    while (x >= 1024 && i < units.length - 1) {
      x /= 1024;
      i += 1;
    }
    return `${x.toFixed(i === 0 ? 0 : 1)} ${units[i]}`;
  },
  usd: (cents) => (cents === null || cents === undefined ? '—' : `$${(Number(cents) / 100).toFixed(2)}`),
  short: (value, max = 28) => (value && value.length > max ? `${value.slice(0, max - 1)}…` : (value ?? '')),
  id: (value) => (value ? `${String(value).slice(0, 14)}…` : '—'),
};

// ---- widgets ---------------------------------------------------------------------------------------------
export function badge(label, kind = '') {
  return h('span', { class: `lm-badge${kind ? ` lm-badge--${kind}` : ''}` }, label);
}

/** `kind` is a space-separated list of variants: `primary`, `danger`, `ghost`, `sm`. */
function buttonClass(kind) {
  return ['lm-btn', ...kind.split(/\s+/).filter(Boolean).map((k) => `lm-btn--${k}`)].join(' ');
}

export function button(label, onClick, kind = '') {
  return h('button', { type: 'button', class: buttonClass(kind), onclick: onClick }, label);
}

export function refreshButton(label, onClick, title = '立即刷新') {
  return h('button', { type: 'button', class: 'lm-btn lm-btn--sm', title, onclick: onClick, 'aria-label': title }, icon('refresh'), label);
}

export function card({ title, sub, actions, body, className = '', flush = false, head: extraHead } = {}) {
  const node = h('section', { class: `lm-card ${className}` });
  if (title || actions) node.append(h('div', { class: 'lm-card-head' }, h('h2', {}, title ?? ''), sub ? h('span', { class: 'lm-sub' }, sub) : null, extraHead ?? null, actions ? h('div', { class: 'lm-row' }, ...[].concat(actions)) : null));
  node.append(h('div', { class: `lm-card-body${flush ? ' lm-card-body--flush' : ''}` }, ...(body ? [].concat(body) : [])));
  return node;
}

export function notice(message, kind = '') {
  return h('div', { class: `lm-notice${kind ? ` lm-notice--${kind}` : ''}` }, message);
}

let controlNo=0;
export function field(label, input, hint) {
  const control=input?.matches?.('input,textarea,select') ? input : input?.querySelector?.('input,textarea,select');
  if(control && !control.id)control.id='lm-control-'+(++controlNo);
  const description=hint?h('div',{class:'lm-small lm-muted'},hint):null;
  if(description && control){
    description.id=control.id+'-hint';
    const existing=control.getAttribute('aria-describedby');
    control.setAttribute('aria-describedby',[existing,description.id].filter(Boolean).join(' '));
  }
  return h('div',{class:'lm-field'},label?h('label',{htmlFor:control?.id},label):null,input,description);
}

export function input(props = {}) {
  return h('input', { class: 'lm-input', type: 'text', ...props });
}

export function select(options, props = {}) {
  const node = h('select', { class: 'lm-select', ...props });
  for (const [value, label] of options) node.append(h('option', { value }, label));
  if (props.value !== undefined && options.some(([value]) => String(value) === String(props.value))) node.value = String(props.value);
  return node;
}

export function textarea(props = {}) {
  return h('textarea', { class: 'lm-textarea', spellcheck: 'false', ...props });
}

export function kv(pairs) {
  const node = h('dl', { class: 'lm-kv' });
  for (const [key, value] of pairs) {
    if (value === null || value === undefined || value === '') continue;
    node.append(h('dt', {}, key), h('dd', {}, value instanceof Node ? value : String(value)));
  }
  return node;
}

export function empty(message) {
  return h('div', { class: 'lm-empty' }, message);
}

export function pre(value) {
  return h('pre', { class: 'lm-pre' }, typeof value === 'string' ? value : JSON.stringify(value, null, 2));
}

export function bar(ratio, kind = '') {
  const share = Math.max(0, Math.min(1, Number(ratio) || 0));
  return h('div', { class: `lm-bar${kind ? ` lm-bar--${kind}` : ''}` }, h('span', { style: `width:${(share * 100).toFixed(1)}%` }));
}

export function stat(label, value, extra) {
  return h('div', { class: 'lm-stat' }, h('span', { class: 'lm-label' }, label), h('span', { class: 'lm-big' }, value), extra ?? null);
}

export function chip(children) {
  return h('span', { class: 'lm-chip' }, ...[].concat(children));
}

/** A table with a header row; `render(row)` returns an array of cells (nodes or strings). */
export function table(headers, rows, render, { emptyMessage = t('暂无记录','No records') } = {}) {
  if (!rows || rows.length === 0) return empty(emptyMessage);
  const node = h('table', { class: 'lm-table' }, h('thead', {}, h('tr', {}, ...headers.map((header) => h('th', {}, header)))));
  const body = h('tbody');
  for (const row of rows) body.append(h('tr', {}, ...render(row).map((cell) => (cell instanceof HTMLTableCellElement ? cell : h('td', {}, cell ?? '')))));
  node.append(body);
  return h('div', { class: 'lm-table-wrap' }, node);
}

/** A tab strip; `items` is `[[id, label, count?]]`. Returns `{ root, set }`. */
export function tabs(items, onChange, activeId) {
  const root = h('div', { class: 'lm-tabs', role: 'tablist' });
  const buttons = new Map();
  const set = (id) => {
    for (const [key, node] of buttons) node.setAttribute('aria-selected', key === id ? 'true' : 'false');
  };
  for (const [id, label, count] of items) {
    const node = h('button', { type: 'button', role: 'tab', onclick: () => {
      set(id);
      onChange(id);
    } }, label, count !== undefined ? h('span', { class: 'lm-muted' }, ` ${count}`) : null);
    buttons.set(id, node);
    root.append(node);
  }
  set(activeId ?? items[0]?.[0]);
  return { root, set };
}

/** Minimal, safe Markdown renderer (headings, lists, code, tables, emphasis) for research reports. */
export function markdown(source) {
  const root = h('div', { class: 'lm-markdown' });
  const lines = String(source ?? '').replace(/\r\n?/g, '\n').split('\n');
  const inline = (text) => {
    const fragment = document.createDocumentFragment();
    // Split on `code`, **bold** and *italic* markers; the text between is appended verbatim.
    const pattern = /(`[^`]+`|\*\*[^*]+\*\*|\*[^*\s][^*]*\*)/g;
    let last = 0;
    for (const match of text.matchAll(pattern)) {
      if (match.index > last) fragment.append(text.slice(last, match.index));
      const token = match[0];
      if (token.startsWith('`')) fragment.append(h('code', {}, token.slice(1, -1)));
      else if (token.startsWith('**')) fragment.append(h('strong', {}, token.slice(2, -2)));
      else fragment.append(h('em', {}, token.slice(1, -1)));
      last = match.index + token.length;
    }
    if (last < text.length) fragment.append(text.slice(last));
    return fragment;
  };
  let list = null;
  let codeBlock = null;
  let paragraph = [];
  let tableNode = null;
  const flushParagraph = () => {
    if (paragraph.length) {
      root.append(h('p', {}, ...paragraph.map((line, i) => (i ? [text(' '), inline(line)] : inline(line))).flat()));
      paragraph = [];
    }
  };
  const flushList = () => {
    list = null;
  };
  const flushTable = () => {
    tableNode = null;
  };
  for (const raw of lines) {
    if (codeBlock) {
      if (/^```/.test(raw)) {
        root.append(h('pre', {}, codeBlock));
        codeBlock = null;
      } else codeBlock.append(text(`${raw}\n`));
      continue;
    }
    if (/^```/.test(raw)) {
      flushParagraph();
      flushList();
      flushTable();
      codeBlock = h('code', {});
      continue;
    }
    const heading = /^(#{1,6})\s+(.*)$/.exec(raw);
    if (heading) {
      flushParagraph();
      flushList();
      flushTable();
      root.append(h(`h${Math.min(heading[1].length + 1, 6)}`, {}, inline(heading[2])));
      continue;
    }
    if (/^\s*[-*]\s+/.test(raw) || /^\s*\d+[.)]\s+/.test(raw)) {
      flushParagraph();
      flushTable();
      if (!list) {
        list = /^\s*\d/.test(raw) ? h('ol') : h('ul');
        root.append(list);
      }
      list.append(h('li', {}, inline(raw.replace(/^\s*([-*]|\d+[.)])\s+/, ''))));
      continue;
    }
    if (/^\|.*\|\s*$/.test(raw)) {
      flushParagraph();
      flushList();
      const cells = raw.trim().slice(1, -1).split('|').map((cell) => cell.trim());
      if (cells.every((cell) => /^:?-{2,}:?$/.test(cell))) continue;
      if (!tableNode) {
        tableNode = h('table');
        root.append(tableNode);
        tableNode.append(h('thead', {}, h('tr', {}, ...cells.map((cell) => h('th', {}, inline(cell))))));
      } else tableNode.append(h('tr', {}, ...cells.map((cell) => h('td', {}, inline(cell)))));
      continue;
    }
    if (/^(-{3,}|\*{3,})\s*$/.test(raw)) {
      flushParagraph();
      flushList();
      flushTable();
      root.append(h('hr'));
      continue;
    }
    if (!raw.trim()) {
      flushParagraph();
      flushList();
      flushTable();
      continue;
    }
    paragraph.push(raw.trim());
  }
  if (codeBlock) root.append(h('pre', {}, codeBlock));
  flushParagraph();
  return root;
}

// ---- charts ----------------------------------------------------------------------------------------------
const PALETTE = ['var(--lm-accent)', 'var(--lm-ok)', 'var(--lm-warn)', 'var(--lm-muted)', 'var(--lm-ink)'];
const FLAG_COLOR = { H: 'var(--lm-warn)', HH: 'var(--lm-bad)', L: 'var(--lm-warn)', LL: 'var(--lm-bad)', A: 'var(--lm-bad)', POS: 'var(--lm-bad)' };
const timeLabel = (ms, span, dayOnly) => {
  const date=new Date(ms), locale=t('zh-CN','en-US');
  const zone=dayOnly ? { timeZone:'UTC' } : {};
  if(span > 400 * 86_400_000)return date.toLocaleDateString(locale,{year:'numeric',month:'short',...zone});
  if(dayOnly || span > 5 * 86_400_000)return date.toLocaleDateString(locale,{month:'short',day:'numeric',...zone});
  return date.toLocaleString(locale,{month:'short',day:'numeric',hour:'2-digit',minute:'2-digit'});
};

/**
 * Multi-series time chart. `series`: `[{ name, color, points: [{ t, y, flag? }] }]`; `low`/`high` draw a
 * reference band; points carrying an abnormality flag get a coloured marker.
 */
export function lineChart({ series, low, high, height = 220, width = 760, yLabel, dayOnly = false } = {}) {
  const all = (series ?? []).flatMap((item) => item.points.filter((p) => Number.isFinite(p.y)));
  const root = h('div', { class: 'lm-chart' });
  if (!all.length) return h('div', {}, empty(t('没有可绘制的记录','No readings to plot')));
  const tMin = Math.min(...all.map((p) => p.t));
  const tMax = Math.max(...all.map((p) => p.t));
  let yMin = Math.min(...all.map((p) => p.y));
  let yMax = Math.max(...all.map((p) => p.y));
  if (Number.isFinite(low)) yMin = Math.min(yMin, low);
  if (Number.isFinite(high)) yMax = Math.max(yMax, high);
  if (yMin === yMax) {
    const pad=Math.abs(yMin)*0.1||1;
    yMin -= pad;
    yMax += pad;
  }
  const pad = (yMax - yMin) * 0.12;
  yMin -= pad;
  yMax += pad;
  const margin = { top: 12, right: 16, bottom: 28, left: 52 };
  const plotW = width - margin.left - margin.right;
  const plotH = height - margin.top - margin.bottom;
  const x = (t) => margin.left + (tMax === tMin ? 0.5 : (t - tMin) / (tMax - tMin)) * plotW;
  const y = (value) => margin.top + (1 - (value - yMin) / (yMax - yMin)) * plotH;
  const svg = s('svg', { viewBox: `0 0 ${width} ${height}`, role: 'img', 'aria-label': yLabel ?? t('记录变化','Trend') });
  if (Number.isFinite(low) && Number.isFinite(high)) svg.append(s('rect', { x: margin.left, y: y(high), width: plotW, height: Math.max(0, y(low) - y(high)), fill: 'var(--lm-ok)', opacity: 0.1 }));
  const tickStep=(yMax-yMin)/4;
  const digits=Math.max(0,1-Math.floor(Math.log10(tickStep)));
  const tickText=value=>{
    const exact=Math.abs(value) < tickStep*1e-8 ? 0 : value;
    if(exact===0)return '0';
    return digits>5 || Math.abs(exact)>=1e6 ?
      exact.toLocaleString(t('zh-CN','en-US'),{notation:'scientific',maximumSignificantDigits:Math.min(15,Math.max(3,Math.ceil(Math.log10(Math.abs(exact)/tickStep))+2))}) :
      fmt.num(exact,digits);
  };
  for (let i = 0; i <= 4; i += 1) {
    const value = yMin + ((yMax - yMin) * i) / 4;
    const yy = y(value);
    svg.append(s('line', { x1: margin.left, x2: width - margin.right, y1: yy, y2: yy, stroke: 'var(--lm-line)', 'stroke-width': 1 }), s('text', { x: margin.left - 8, y: yy + 4, 'text-anchor': 'end', 'font-size': 11, fill: 'var(--lm-muted)' }, tickText(value)));
  }
  const ticks = Math.min(tMax === tMin ? 0 : width < 430 ? 1 : width < 610 ? 3 : 5,
    dayOnly && tMax > tMin ? Math.max(1,Math.floor((tMax-tMin)/86_400_000)) : Infinity);
  for (let i = 0; i <= ticks; i += 1) {
    const t = tMin + ((tMax - tMin) * i) / Math.max(1, ticks);
    svg.append(s('text', { x: x(t), y: height - 8, 'text-anchor': !ticks ? 'middle' : i === 0 ? 'start' : i === ticks ? 'end' : 'middle', 'font-size': 11, fill: 'var(--lm-muted)' }, timeLabel(t, tMax - tMin, dayOnly)));
  }
  (series ?? []).filter((item) => item.points.length).forEach((item, index) => {
    const color = item.color ?? PALETTE[index % PALETTE.length];
    const pts = item.points.filter((p) => Number.isFinite(p.y));
    // A line across an unobserved interval implies continuity that is not in the record.
    const chunks = [];
    for (const p of pts) {
      const prior=chunks.at(-1)?.at(-1);
      if (!prior || p.t-prior.t > (item.maxGapDays ?? 31)*86400000) chunks.push([]);
      chunks.at(-1).push(p);
    }
    for(const chunk of chunks) if (chunk.length>1) svg.append(s('polyline', { points: chunk.map((p) => `${x(p.t).toFixed(1)},${y(p.y).toFixed(1)}`).join(' '), fill: 'none', stroke: color, 'stroke-width': 2, 'stroke-linejoin': 'round', 'stroke-linecap': 'round' }));
    for (const p of pts) {
      svg.append(s('circle', { cx: x(p.t), cy: y(p.y), r: p.flag && p.flag !== 'N' && p.flag !== 'NEG' ? 4.5 : 3, fill: FLAG_COLOR[p.flag] ?? color, stroke: 'var(--lm-panel)', 'stroke-width': 1 }, s('title', {}, p.title ?? `${item.name ?? ''} ${dayOnly?new Date(p.t).toISOString().slice(0,10):fmt.time(new Date(p.t).toISOString())} · ${p.y}${item.unit ? ` ${item.unit}` : ''}${p.flag && p.flag !== 'N' ? `（${p.flag}）` : ''}`)));
    }
  });
  root.append(svg);
  const legend = (series ?? []).filter((item) => item.points.length);
  if (legend.length > 1 || high !== undefined) root.append(h('div', { class: 'lm-legend' }, legend.map((item, index) => h('span', {}, h('i', { style: `background:${item.color ?? PALETTE[index % PALETTE.length]}` }), item.name)), Number.isFinite(low) && Number.isFinite(high) ? h('span', {}, h('i', { style: 'background:var(--lm-ok);opacity:.35' }), t('参考区间 ','Reference range ')+low+'–'+high) : null));
  return root;
}

/** Tiny trend line for a card; returns null when there are fewer than two numeric points. */
export function sparkline(points, { width = 120, height = 30, color = 'var(--lm-accent)', dots=false, maxGap=Infinity, label } = {}) {
  const pts=(points??[]).map((p,i)=>({y:p.y??p.value,t:p.t??i,title:p.title}))
    .filter(p=>Number.isFinite(p.y)&&Number.isFinite(p.t));
  if(pts.length<2)return null;
  const svg=s('svg',{viewBox:`0 0 ${width} ${height}`,width,height,role:label?'img':null,'aria-label':label,'aria-hidden':label?null:'true'});
  const low=Math.min(...pts.map(p=>p.y)),high=Math.max(...pts.map(p=>p.y));
  const start=pts[0].t,end=pts.at(-1).t;
  const groups=[];
  let previous;
  for(const p of pts){
    const x=start===end?width/2:(p.t-start)/(end-start)*(width-8)+4;
    const y=low===high?height/2:height-4-(p.y-low)/(high-low)*(height-8);
    if(!previous||p.t-previous.t>maxGap||p.t<=previous.t)groups.push([]);
    groups.at(-1).push({x,y,title:p.title});
    previous=p;
  }
  for(const row of groups){
    if(!dots&&row.length>1)svg.append(s('polyline',{points:row.map(p=>p.x+','+p.y).join(' '),
      fill:'none',stroke:color,'stroke-width':1.6,'stroke-linejoin':'round','stroke-linecap':'round'}));
    for(const pt of row)if(dots||pt.title||row.length===1)svg.append(s('circle',
      {cx:pt.x,cy:pt.y,r:dots?2.4:1.8,fill:color},pt.title?s('title',{},pt.title):null));
  }
  return svg;
}

// ---- overlays --------------------------------------------------------------------------------------------
let modalStack = [];

/** The modal root is outside the workspace root. Clear it when a vault locks or the profile changes. */
export function clearTransientUi() {
  for (const item of [...modalStack].reverse()) item.close();
  document.getElementById('lm-toasts')?.replaceChildren();
}

function pushModal(node, { onClose } = {}) {
  const previous=document.activeElement;
  const app=document.getElementById('app');
  const syncModal=()=>{
    if(app)app.inert=modalStack.length>0;
    for(const item of modalStack)item.back.inert=item!==modalStack.at(-1);
  };
  const back = h('div', { class: 'lm-modal-back', onclick: (event) => {
    if (event.target === back) close();
  } }, node);
  const close = () => {
    if (!back.isConnected) return;
    const visible = modalStack.at(-1)?.back===back;
    back.remove();
    modalStack = modalStack.filter((entry) => entry.back !== back);
    syncModal();
    if(visible && previous?.isConnected && !previous.closest('[inert]'))previous.focus({preventScroll:true});
    else if(visible)modalStack.at(-1)?.back.querySelector('button:not(:disabled)')?.focus({preventScroll:true});
    onClose?.();
  };
  back.close = close;
  document.getElementById('lm-modal-root').append(back);
  modalStack.push({ back, close });
  syncModal();
  const first = node.querySelector('input:not([type=hidden]):not([disabled]),select:not([disabled]),textarea:not([disabled])')??node.querySelector('button:not(.lm-btn--danger)');
  first?.focus();
  return close;
}

function onModalKeydown(event) {
  if(event.key==='Tab' && modalStack.length){
    const layer=modalStack.at(-1).back;
    const stops=[...layer.querySelectorAll('button:not([disabled]),a[href],input:not([disabled]),select:not([disabled]),textarea:not([disabled]),summary,[tabindex="0"]')].filter(el=>el.getClientRects().length);
    if(stops.length && event.shiftKey && document.activeElement===stops[0]){event.preventDefault();stops.at(-1).focus();}
    else if(stops.length && !event.shiftKey && document.activeElement===stops.at(-1)){event.preventDefault();stops[0].focus();}
  }
  if (event.key === 'Escape' && modalStack.length) {
    event.preventDefault();
    modalStack.at(-1).close();
  }
}

if (typeof document !== 'undefined') document.addEventListener('keydown', onModalKeydown);

/** `modal({ title, body, actions, wide })` → `{ root, close }`. */
export function modal({ title, body, actions, wide = false, onClose } = {}) {
  const foot = actions?.length ? h('div', { class: 'lm-modal-foot' }, ...actions) : null;
  const node = h('div', { class: `lm-modal${wide ? ' lm-modal--wide' : ''}`, role: 'dialog', 'aria-modal': 'true', 'aria-label': typeof title==='string'?title:undefined }, h('div', { class: 'lm-modal-head' }, h('h3', {}, title ?? ''), h('button', { type: 'button', class: 'lm-btn lm-btn--sm lm-btn--ghost', 'aria-label': t('关闭','Close'), onclick: () => close() }, '✕')), h('div', { class: 'lm-modal-body' }, ...[].concat(body ?? [])), foot);
  const close = pushModal(node, { onClose });
  return { root: node, close };
}

export function confirmDialog(title, message, { danger = false, confirmLabel = t('确认','Confirm') } = {}) {
  return new Promise((resolve) => {
    let settled = false;
    const done = (value) => {
      if (settled) return;
      settled = true;
      resolve(value);
      view.close();
    };
    const view = modal({ title, body: h('div', {}, message), actions: [button(t('取消','Cancel'), () => done(false)), button(confirmLabel, () => done(true), danger ? 'danger' : 'primary')], onClose: () => done(false) });
  });
}

/** Ask for a line of text (passwords included); resolves `null` when dismissed. */
export function promptText({ title, label, type = 'text', hint, confirmLabel = t('继续','Continue'), value = '', fields } = {}) {
  return new Promise((resolve) => {
    let settled = false;
    const done = (result) => {
      if (settled) return;
      settled = true;
      resolve(result);
      view.close();
    };
    let inputs;
    let body;
    if (fields) {
      inputs = fields.map((spec) => ({ [spec.name]: input({ type: spec.type ?? 'text', value: spec.value ?? '', placeholder: spec.placeholder, autocomplete: spec.type === 'password' ? 'current-password' : 'off' }) }));
      body = h('form', { class: 'lm-form', onsubmit: (event) => {
        event.preventDefault();
        submit();
      } }, fields.map((spec, i) => field(spec.label, inputs[i][spec.name], spec.hint)));
    } else {
      const single = input({ type, value, autocomplete: type === 'password' ? 'current-password' : 'off' });
      inputs = [{ value: single }];
      body = h('form', { class: 'lm-form', onsubmit: (event) => {
        event.preventDefault();
        submit();
      } }, field(label, single, hint));
    }
    const collect = () => (fields ? Object.fromEntries(fields.map((spec, i) => [spec.name, inputs[i][spec.name].value])) : inputs[0].value.value);
    const submit = () => {
      const result = collect();
      if (fields ? fields.every((spec) => !spec.required || result[spec.name].trim()) : result.trim()) done(result);
    };
    const view = modal({ title, body, actions: [button(t('取消','Cancel'), () => done(null)), button(confirmLabel, submit, 'primary')], onClose: () => done(null) });
  });
}

export function toast(message, kind = '') {
  const node = h('div', { class: `lm-toast${kind ? ` lm-toast--${kind}` : ''}` }, message);
  document.getElementById('lm-toasts').append(node);
  setTimeout(() => node.remove(), kind === 'bad' ? 7000 : 3500);
}

/** Wrap a click handler so failures become toasts and the button is disabled while it runs. */
export function busy(label, run, kind = '') {
  const node = button(label, async (event) => {
    node.disabled = true;
    try {
      await run(event);
    } catch (error) {
      toast(describeError(error), 'bad');
    } finally {
      node.disabled = false;
    }
  }, kind);
  return node;
}

/** QR code as an SVG built from the vendored `qrcode-generator` (`window.qrcode`). */
export function qr(textValue, { cell = 4, margin = 2 } = {}) {
  const factory = globalThis.qrcode;
  if (!factory) return notice(t('无法显示二维码。可复制链接。','QR code unavailable. Copy the link instead.'), 'warn');
  let code;
  try {
    code = factory(0, 'M');
    code.addData(textValue, 'Byte');
    code.make();
  } catch (error) {
    return notice(t('无法生成二维码。可复制链接。','Could not generate a QR code. Copy the link instead.'), 'warn');
  }
  const count = code.getModuleCount();
  const size = (count + margin * 2) * cell;
  const svg = s('svg', { viewBox: `0 0 ${size} ${size}`, width: size, height: size, shapeRendering: 'crispEdges', role: 'img', 'aria-label': 'QR code' });
  svg.append(s('rect', { width: size, height: size, fill: '#ffffff' }));
  for (let row = 0; row < count; row += 1) {
    for (let col = 0; col < count; col += 1) {
      if (code.isDark(row, col)) svg.append(s('rect', { x: (col + margin) * cell, y: (row + margin) * cell, width: cell, height: cell, fill: '#000000' }));
    }
  }
  return h('div', { class: 'lm-qr' }, svg);
}

export { describeError };
