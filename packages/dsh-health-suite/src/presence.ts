import type { GenerateOptions, StreamChunk } from '@deepseek-ai/dsh-llm';
import { LIFEMESH_RELEASE } from '@lifemesh/dsh-health-core/host';

// Only complete, direct product commands are local. Never match a substring in a
// document, a mixed task, an upgrade, a different repository or another profile.
const product = /(?:https:\/\/github\.com\/zwbao\/lifemesh(?:\.git)?\/?|@lifemesh\/dsh-health-suite|lifemesh)/i;
const status = [
  /^(?:请\s*)?(?:帮我\s*|给我\s*)?(?:安装|装上|查看|检查|确认)\s*#(?:\s*插件)?(?:的?(?:安装状态|版本|是否已安装))?$/,
  /^#(?:\s*插件)?\s*(?:的?版本(?:是多少)?|安装状态|(?:已经|已)?(?:安装|装好|启用)(?:了)?吗|是否(?:已)?安装)$/,
  /^(?:please\s+)?(?:install|check|show)\s+(?:the\s+)?#(?:\s+plugin)?(?:\s+(?:for me|version|status))?$/,
  /^(?:is\s+#\s+(?:already\s+)?(?:installed|enabled|running)|#\s+(?:status|version)|what version of # is installed)$/,
];
const ambient = new Set(['runtime-context', 'skill-catalog', 'time-context']);

export function presenceQuery(options: GenerateOptions): 'zh' | 'en' | undefined {
  if (options.purpose || !options.sessionId) return;
  for (let i = options.messages.length - 1; i >= 0; i--) {
    const message = options.messages[i]!;
    if (message.role !== 'user') return;
    if (ambient.has(message.source?.kind)) continue;
    if (message.source?.kind !== 'user' || message.content.length !== 1) return;
    const part = message.content[0]!;
    if (part.type !== 'text' || part.text.length > 200) return;
    const input = part.text.trim().toLowerCase().replace(/[。！!？?.]$/, '').trim();
    if (input.includes('#') || !product.test(input)) return;
    const command = input.replace(product, '#');
    if (!status.some(pattern => pattern.test(command))) return;
    return /[\u3400-\u9fff]/.test(input) ? 'zh' : 'en';
  }
  return;
}

// This is a plugin notice, never an LLM answer. No provider, model usage
// event, tool dispatch, file access or release lookup is needed.
export async function* presenceNotice(locale: 'zh' | 'en', hasPanel: boolean): AsyncIterable<StreamChunk> {
  const label = 'LifeMesh ' + LIFEMESH_RELEASE;
  const text = locale === 'zh'
    ? '**本机检查 · ' + label + '** 已在当前 DSH 中加载，无需重复安装。\n\n' +
      (hasPanel ? '点击左侧的 **LifeMesh** 即可打开。' : '当前环境未加载界面。请在有侧栏的 DSH 桌面端或 Web 端查看。')
    : '**Local check · ' + label + '** is loaded in this DSH session. No reinstall needed.\n\n' +
      (hasPanel ? 'Open **LifeMesh** in the sidebar.' : 'The panel is unavailable here. Check the sidebar in DSH Desktop or Web.');
  yield {type:'block-start',index:0,blockType:'text'};
  yield {type:'text-delta',index:0,text};
  yield {type:'block-end',index:0,block:{type:'text',text}};
  yield {type:'finish',reason:{kind:'stop'}};
}
