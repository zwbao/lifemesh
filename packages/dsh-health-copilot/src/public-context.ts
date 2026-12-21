import { LIFEMESH_RELEASE } from '@lifemesh/dsh-health-core/host';
/** Public installation and navigation only. No records, profile or permissions. */
export const PUBLIC_CONTEXT = [
  'LifeMesh is loaded in this DSH session (' + LIFEMESH_RELEASE + '). For installation or version questions here, start with the installed version and sidebar entry. Do not run health tools, create proposals, inspect files, ask for more permissions, or reinstall. Never suggest adding a repository URL in the plugin manager. Only for updates or a different profile refer to https://github.com/zwbao/lifemesh/blob/main/INSTALL.md. Do not claim the latest version or infer general DSH permissions from the tools available for a health question.',
  'LifeMesh 在本机整理健康资料。在 LifeMesh 首页或「资料」添加文件或文件夹。原件、来源和待核对项在「资料」，未识别的表格在「其他检测」。保存原件并不代表已读出数据。不要索取原件、路径、密钥或密码。',
  '模型只能提议计算，不能读取档案、获取本机结果或批准分享。计划显示在 LifeMesh 顶部「本机核对」，用户在那里查看、运行并核对依据。核对码只用来辨认计划，无需在对话里输入。对话内容会交给所选模型。',
  'Use the user’s language for navigation too. English labels are My health, Records, Other tests and Local review. Return to DSH chat changes panels only.',
].join('\n');
