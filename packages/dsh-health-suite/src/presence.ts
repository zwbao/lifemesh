import type { GenerateOptions, StreamChunk } from '@deepseek-ai/dsh-llm';
import { LIFEMESH_RELEASE } from '@lifemesh/dsh-health-core/host';
import { checkUpdates,guide,running } from './updates.ts';
import { canUpgrade,registration,upgrade,type Profile } from './upgrade.ts';

type Query = {locale:'zh'|'en'; action:'status'|'check'|'install'};

// Only complete, direct product commands are local. Never match a substring in a
// document, a mixed task, a different repository or another profile.
const product = /(?:https:\/\/github\.com\/zwbao\/lifemesh(?:\.git)?\/?|@lifemesh\/dsh-health-suite|lifemesh)/i;
const status = [
  /^(?:请\s*)?(?:帮我\s*|给我\s*)?(?:查看|检查|确认)(?:一下)?\s*#(?:\s*插件)?\s*(?:的?(?:安装状态|版本|是否已安装))?$/,
  /^#(?:\s*插件)?\s*(?:的?版本(?:是多少)?|安装状态|(?:已经|已)?(?:安装|装好|启用)(?:了)?吗|是否(?:已)?安装)$/,
  /^(?:please\s+)?(?:check|show)\s+(?:the\s+)?#(?:\s+plugin)?(?:\s+(?:for me|version|status))?$/,
  /^(?:is\s+#\s+(?:already\s+)?(?:installed|enabled|running)|#\s+(?:status|version)|what version of # is installed)$/,
];
const check = [
  /^(?:请\s*)?(?:帮我\s*)?(?:检查|查看|确认)(?:一下)?\s*#(?:\s*插件)?\s*(?:的?更新|有(?:没有)?(?:新版本|更新)|是否需要更新)$/,
  /^#(?:\s*插件)?\s*(?:有(?:没有)?(?:新版本|更新)(?:吗)?|(?:是否)?需要(?:更新|升级)(?:吗)?|是最新版(?:本)?吗|检查更新)$/,
  /^(?:please\s+)?(?:check (?:for )?# updates|check # for updates|is # up to date|are there (?:any )?updates for #)$/,
];
const install = [
  /^(?:请\s*)?(?:(?:帮我|给我)\s*)?(?:安装|装上|更新|升级)(?:一下)?\s*(?:最新版(?:的)?\s*)?#(?:\s*插件)?(?:\s*到最新版(?:本)?)?$/,
  /^(?:please\s+)?(?:install|update|upgrade)\s+(?:the\s+)?#(?:\s+plugin)?(?:\s+(?:for me|to the latest version))?$/,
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
    const locale=/[\u3400-\u9fff]/.test(input) ? 'zh' : 'en';
    if (status.some(p=>p.test(command))) return {locale,action:'status'};
    if (check.some(p=>p.test(command))) return {locale,action:'check'};
    if (install.some(p=>p.test(command))) return {locale,action:/[?？]\s*$/.test(part.text) ? 'check' : 'install'};
    return;
  }
}

async function* respond({locale,action}:Query,hasPanel:boolean,profile?:Profile,signal?:AbortSignal) {
  const zh=locale==='zh';
  const label='LifeMesh '+LIFEMESH_RELEASE;
  const open=hasPanel
    ? (zh ? '从左侧打开 **LifeMesh**。' : 'Open **LifeMesh** in the sidebar.')
    : (zh ? '当前环境未加载界面。请在 DSH 桌面端或 Web 端查看。' : 'The panel is unavailable here. Check DSH Desktop or Web.');
  const restart=zh ? '请保存工作，完全退出并重新打开 DSH，新版即可生效。'
    : 'Save your work, fully quit DSH and reopen it to use the new version.';
  const help=zh ? '[查看更新步骤]('+guide+')' : '[How to update]('+guide+')';
  const current=registration(profile);
  if (current && current.build>running) {
    yield (zh ? '**LifeMesh UX'+current.build+' 已安装，等待重启**\n\n当前运行 '+LIFEMESH_RELEASE+'。'
      : '**LifeMesh UX'+current.build+' is installed. Restart pending.**\n\n'+LIFEMESH_RELEASE+' is still running. ')+restart;
    return;
  }
  if (action==='status') {
    yield (zh ? '**已安装 '+label+'**' : '**'+label+' is installed**')+'\n\n'+open;
    return;
  }
  const latest=await checkUpdates(signal);
  if (!latest) {
    yield (zh ? '当前运行 **'+label+'**。暂时无法确认是否有适用的更新。请稍后重试，或继续使用当前版本。'
      : '**'+label+'** is running. Could not check for updates. Try again later or keep using this version.')+' '+help;
    return;
  }
  if (latest.build<running) {
    yield (zh ? '当前运行 **'+label+'**。未发现更高版本。' : '**'+label+'** is running. No newer release found.')+' '+open;
    return;
  }
  if (latest.build===running) {
    yield (zh ? '**'+label+'** 已是本机可用的最新版本。' : '**'+label+'** is up to date for this device.')+' '+open;
    return;
  }
  const next='UX'+latest.build;
  yield zh ? '**发现新版本 · LifeMesh '+LIFEMESH_RELEASE+' → '+next+'**\n\n'
           : '**LifeMesh update available · '+LIFEMESH_RELEASE+' → '+next+'**\n\n';
  if (action==='check') {
    yield zh ? '发送「更新 LifeMesh」即可安装。' : 'Say “Update LifeMesh” to install it.';
    return;
  }
  if (!current || !canUpgrade(current,latest)) {
    yield (zh ? '当前环境无法自动更新，已保留原版本。' : 'Automatic update unavailable. Your version is unchanged. ')+help;
    return;
  }
  yield zh ? '正在获取并校验安装包…' : 'Getting and checking the package…';
  const transfer=upgrade(current,latest,signal);
  let state=await transfer.next();
  try {
    while (!state.done) {
      yield state.value===100 ? (zh ? '\n\n校验通过，正在安装…' : '\n\nVerified. Installing…') : ' '+state.value+'%';
      state=await transfer.next();
    }
  } finally {
    if (!state.done) await transfer.return('unavailable');
  }
  yield '\n\n';
  const result=state.value;
  if (result==='installed') yield (zh ? '**已安装 '+next+'。** ' : '**'+next+' installed.** ')+restart;
  else if (result==='busy') yield zh ? '更新已在进行中，无需重复操作。' : 'An update is already in progress.';
  else if (result==='unconfirmed') yield (zh ? 'DSH 未确认安装结果。请重启后查询「LifeMesh 版本是多少？」。'
    : 'Could not confirm installation. Restart DSH and ask “LifeMesh version”. ')+help;
  else yield (zh ? '未能获取或校验安装包，已保留原版本。请稍后重试。' : 'Could not get or verify the package. Your version is unchanged. Try again later. ')+help;
}

// Stream the discovery before starting a potentially long download. The final
// block contains exactly what the chat displayed, including the restart state.
export async function* presenceNotice(query: Query,hasPanel:boolean,profile?:Profile,signal?:AbortSignal):AsyncIterable<StreamChunk> {
  yield {type:'block-start',index:0,blockType:'text'};
  let text='';
  for await (const part of respond(query,hasPanel,profile,signal)) {
    text+=part;
    yield {type:'text-delta',index:0,text:part};
  }
  yield {type:'block-end',index:0,block:{type:'text',text}};
  yield {type:'finish',reason:{kind:'stop'}};
}
