// Never translate patient data or task text. Only copy owned by the plugin uses this dictionary.
function hostLanguage() {
  if(typeof window==='undefined')return 'zh-CN';
  try { return parent !== window && parent.document.documentElement.lang || navigator.language; }
  catch { return navigator.language; }
}
export const english = /^en(?:$|-)/i.test(hostLanguage());
export const t = (zh, en) => english && en !== undefined ? en : zh;
if(typeof document!=='undefined')document.documentElement.lang = t('zh-CN', 'en');

