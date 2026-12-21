/** Short descriptions of the records. Keep calendar dates independent of
 * the device time zone. Only exact instants are shown in local time. */
import { t } from '../language.js';

export const flagLabels = {
  N:t('正常','Normal'), H:t('偏高','High'), L:t('偏低','Low'),
  HH:t('明显偏高','Very high'), LL:t('明显偏低','Very low'),
  A:t('异常','Abnormal'), POS:t('阳性','Positive'), NEG:t('阴性','Negative'),
};

const pad = n => String(n).padStart(2,'0');
export function recordDate(when, includeTime = false) {
  if (!when) return '—';
  if (!when.includes('T')) return when;
  const d = new Date(when);
  if (!Number.isFinite(d.getTime())) return when;
  const day = [String(d.getFullYear()).padStart(4,'0'),pad(d.getMonth()+1),pad(d.getDate())].join('-');
  if (!includeTime) return day;
  const seconds = d.getSeconds() || d.getMilliseconds() ? ':' + pad(d.getSeconds()) : '';
  return day+' '+pad(d.getHours())+':'+pad(d.getMinutes())+seconds+
    (d.getMilliseconds() ? '.'+String(d.getMilliseconds()).padStart(3,'0') : '');
}

// Preserve small non-zero concentrations and avoid localized thousands separators in lab values.
export const reading = n => Number.isFinite(n) ? String(n) : '—';

export function labHighlight(labs, changes) {
  const candidates=[];
  for (const summary of changes) {
    const lab=labs.find(l=>l.loincCode===summary.code && !l.unitUnverified && l.unitUcum===summary.unit);
    if (!summary.code || !lab || !lab.points?.length) continue;
    const [previous,last]=lab.points.slice(-2);
    const valid=p=>Number.isFinite(p?.valueNumeric) && p.unitUcum===summary.unit;
    if(!valid(previous) || !valid(last) || summary.flagCount==null ||
      recordDate(previous.observedAt)>=recordDate(last.observedAt))continue;
    const old=flagLabels[previous.interpretationFlag];
    const now=flagLabels[last.interpretationFlag];
    const show=(p,flag)=>recordDate(p.observedAt)+' · '+reading(p.valueNumeric)+' '+summary.unit+(flag?' ('+flag+')':'');
    const first=lab.points[0];
    const baseline=lab.pointCount===lab.points.length && lab.pointCount>2 && valid(first) ?
      t('最早记录 ', 'Earliest record ')+show(first)+t('。','. '):'';
    const note=lab.referenceSource==='varying'?t('各次参考区间不同或不完整。','Reference intervals vary or are incomplete.'):'';
    const score=(now && !['N','NEG'].includes(last.interpretationFlag)?2:0)+(now&&old&&old!==now?1:0);
    candidates.push({key:lab.key,name:lab.analyteName,score,date:last.observedAt,
      text:show(previous,old)+' → '+show(last,now)+t('。','. ')+baseline+note});
  }
  return candidates.sort((a,b)=>b.score-a.score || b.date.localeCompare(a.date))[0];
}

export function deviceLimit(measures) {
  const changed=measures.filter(m=>m.difference?.sourceSetChanged || m.mixed);
  if(changed.length) {
    const sample=changed.find(m=>m.difference)??changed[0];
    return sample.name+(changed.length>1?t('等 '+changed.length+' 项',' and '+(changed.length-1)+' more'):'')+
      t('的记录来源有变化，无法区分设备差异和身体变化的影响。',' — sources vary. Differences could reflect device changes or changes in your body.');
  }
  const unstable=measures.find(m=>m.aligned?.reversed);
  if(unstable)return unstable.name+t('的变化方向随比较起点而变，暂未看到稳定趋势。',' — the direction changes with the start date. No consistent trend is apparent.');
  const item=measures.find(m=>m.difference);
  if(item) {
    const {fromIndex,toIndex}=item.difference;
    const a=item.periods[fromIndex],b=item.periods[toIndex];
    const unit=item.unit==='{steps}'?t('步','steps'):item.unit;
    const period=p=>p.from+t(' 至 ',' to ')+p.to+' · '+reading(p.stats.median)+' '+unit;
    return item.name+t('中位数 ',' median ')+period(a)+' → '+period(b)+t('。仅统计有记录的日期。','. Only recorded days are included.');
  }
  return measures.length?t('穿戴记录不足以比较两个时段。缺失值不算零。','Not enough wearable records to compare periods. Missing values are not counted as zero.'):'';
}

export function duration(min) {
  if (!Number.isFinite(min)) return '—';
  const value=Math.round(min);
  return Math.floor(value/60)+t(' 小时 ',' h ')+value%60+t(' 分钟',' min');
}

export function sleepNote(summary) {
  if(!summary)return '';
  const [a,b]=summary.ranges;
  const span=p=>p.valid+'/'+p.span+t(' 天',' days');
  const lead=t('截至 '+b.to+'，相邻两段各 '+b.span+' 天，','Two consecutive '+b.span+'-day periods ending '+b.to+'. ');
  if(!a.stats || !b.stats)return lead+t('分别有 '+span(a)+'、'+span(b)+' 可用。记录不足或来源混杂，暂不比较时长。',
    'Available days: '+span(a)+' and '+span(b)+'. Too few records or mixed sources to compare durations.');
  const show=p=>duration(p.stats.median)+' ('+span(p)+')';
  return lead+t('含补觉的睡眠时长中位数约为 ','Approximate median recorded sleep including naps ')+show(a)+' → '+show(b)+t('。','. ')+
    (summary.differentSources?t('两段记录来源不同。','Sources differ between periods. '):'')+t('仅反映已记录的时长。','Only recorded sleep is represented.');
}
