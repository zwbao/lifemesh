import type { GenerateOptions, StreamChunk } from '@deepseek-ai/dsh-llm';
import { LIFEMESH_RELEASE } from '@lifemesh/dsh-health-core/host';
import { checkUpdates, updateMessage } from './updates.ts';

type Query = {locale:'zh'|'en'; updates:boolean};

// Only complete, direct product commands are local. Never match a substring in a
// document, a mixed task, a different repository or another profile.
const product = /(?:https:\/\/github\.com\/zwbao\/lifemesh(?:\.git)?\/?|@lifemesh\/dsh-health-suite|lifemesh)/i;
const status = [
  /^(?:请\s*)?(?:帮我\s*|给我\s*)?(?:安装|装上|查看|检查|确认)(?:一下)?\s*#(?:\s*插件)?\s*(?:的?(?:安装状态|版本|是否已安装))?$/,
  /^#(?:\s*插件)?\s*(?:的?版本(?:是多少)?|安装状态|(?:已经|已)?(?:安装|装好|启用)(?:了)?吗|是否(?:已)?安装)$/,
  /^(?:please\s+)?(?:install|check|show)\s+(?:the\s+)?#(?:\s+plugin)?(?:\s+(?:for me|version|status))?$/,
  /^(?:is\s+#\s+(?:already\s+)?(?:installed|enabled|running)|#\s+(?:status|version)|what version of # is installed)$/,
];
const updates = [
  /^(?:请\s*)?(?:帮我\s*)?(?:(?:更新|升级)\s*#(?:\s*插件)?(?:到最新版)?|(?:检查|查看|确认)(?:一下)?\s*#(?:\s*插件)?\s*(?:的?更新|有(?:没有)?(?:新版本|更新)|是否需要更新))$/,
  /^#(?:\s*插件)?\s*(?:有(?:没有)?(?:新版本|更新)(?:吗)?|(?:是否)?需要(?:更新|升级)(?:吗)?|是最新版(?:本)?吗|检查更新)$/,
  /^(?:please\s+)?(?:update #|upgrade #|check (?:for )?# updates|check # for updates|is # up to date|are there (?:any )?updates for #)$/,
];

export function presenceQuery(options: GenerateOptions): Query | undefined {
  if (options.purpose || !options.sessionId) return;
  for (let i = options.messages.length - 1; i >= 0; i--) {
    const message = options.messages[i]!;
    // DSH appends contextual user-role text after the actual prompt, including
    // mode notices on subsequent launches. Only human-authored text is a command.
    // Never cross a previous answer, tool exchange, attachment or unknown source.
    const source = message.source?.kind;
    if (message.role !== 'user' || !source || source === 'tool' ||
        message.content.some(part => part.type !== 'text')) return;
    if (source !== 'user') continue;
    if (message.content.length !== 1) return;
    const part = message.content[0]!;
    if (part.type !== 'text' || part.text.length > 200) return;
    const input = part.text.trim().replace(/[\u200b\ufeff]/g, '').toLowerCase()
      .replace(/[。！!？?.]$/, '').trim();
    if (input.includes('#') || !product.test(input)) return;
    const command = input.replace(product, '#');
    const local = status.some(pattern => pattern.test(command));
    if (!local && !updates.some(pattern => pattern.test(command))) return;
    return { locale:/[\u3400-\u9fff]/.test(input) ? 'zh' : 'en', updates:!local };
  }
  return;
}

// Local status comes from the loaded bundle. No model, tools or health proposal.
export async function* presenceNotice({locale,updates}: Query, hasPanel: boolean): AsyncIterable<StreamChunk> {
  const zh = locale === 'zh';
  const label = 'LifeMesh ' + LIFEMESH_RELEASE;
  const title = zh ? '**已安装 ' + label + '**' : '**' + label + ' is installed**';
  const open = zh
    ? (hasPanel ? '点击左侧的 **LifeMesh** 即可打开。' : '当前环境未加载界面。请在 DSH 桌面端或 Web 端查看。')
    : (hasPanel ? 'Open **LifeMesh** in the sidebar.' : 'The panel is unavailable here. Check DSH Desktop or Web.');
  const detail = updates ? updateMessage(locale, await checkUpdates()) : open;
  const hint = zh ? '想了解新版本，可以问「检查 LifeMesh 更新」。' : 'Ask “Check LifeMesh for updates” to compare releases.';
  const text = title + '\n\n' + detail + (!updates && hasPanel ? ' ' + hint : '');
  yield {type:'block-start',index:0,blockType:'text'};
  yield {type:'text-delta',index:0,text};
  yield {type:'block-end',index:0,block:{type:'text',text}};
  yield {type:'finish',reason:{kind:'stop'}};
}
