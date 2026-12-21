# 安装或更新 LifeMesh

**左侧已有 LifeMesh**　点击打开。首次使用请设置本机密码，之后在「我的健康」里点「＋ 添加资料」。可选择文件或文件夹，也可以直接拖入。添加后，在时间轴点开读数核对日期与来源。需要提问时，回到原来的 DSH 工作区。

**安装和更新用同一句话**　在 DSH 工作区发送以下请求。

```text
帮我安装 https://github.com/zwbao/lifemesh
```

从 UX14 起，在 Apple Silicon Mac 的官方桌面端或本机 DSH Web 中，重复发送这句话或说「更新 LifeMesh」会检查适用版本。发现新版时，先显示版本变化，再自动获取、校验并安装到当前配置。保存工作，完全退出并重新打开 DSH 后生效。没有更新时不会重复安装。插件不会定时检查或自行重启 DSH。

**还在使用 UX12 或 UX13**　重复请求安装时，这些版本只会显示本机版本。请先按下方步骤[更新一次](#在-mac-上安装)，无需卸载。只读环境不会自动安装。开发链接和其他平台请参考[源码构建](#从源码构建)。

| 想了解什么 | 在 DSH 中输入 | 会发生什么 |
|---|---|---|
| 正在用哪个版本 | LifeMesh 版本是多少？ | 只看本机，已安装但尚未重启时也会提示 |
| 有新版吗 | 检查 LifeMesh 更新 | 只查 GitHub 公开发布列表，不安装 |
| 更新并保留现有档案 | 更新 LifeMesh | 只在有更高版本且安装包通过校验时执行 |

这些请求由已加载的插件直接处理，无需调用健康工具或模型。检查时只请求公开列表，下载时请求适用平台的安装包。请求不会附带聊天内容、健康记录或本机路径。离线时可继续使用当前版本，恢复连接后重新发送安装请求即可。

**仍然收到「无法在这个会话里安装」**　先完全退出 DSH 再重新打开。仅刷新窗口有时会保留旧版后台服务。如果仍出现旧回复，请按下文更新已安装的版本，无需为此开启终端或健康数据权限。

**对话提示已在本机拦截**　当前请求或之前的工具记录可能触发了资料保护。先在侧栏打开插件。如果侧栏没有显示，保存工作并重启同一个 DSH。继续对话请新建会话，无需复制旧记录、提供恢复材料或关闭防护。

## 在 Mac 上安装

适用于 Apple Silicon Mac。先打开一次要使用的 DSH，再保存工作并退出。预览版仅供在独立环境中使用合成数据评估。请勿导入真实健康资料或用于医疗决策。

以下命令在一个新的空目录中运行，需要 Node.js 22.19 或 24 以上版本。本机 Web 用户请将 `desktop` 换成正在使用的 Web 配置名。安装器只处理指定配置。已登记的旧版安装包会自动更新，同版会跳过。只核对时请在最后一行加上 `--check`。

```sh
curl -q -fsSL --proto '=https' --proto-redir '=https' --retry 3 --retry-all-errors --connect-timeout 12 --max-time 60 https://raw.githubusercontent.com/zwbao/lifemesh/d31ef5d1a96f0319c6f09dff8985b8ff3ab13192/scripts/plugin/install.mjs -o install.mjs &&
printf '%s\n' 'b59e3d0dca3971c68c7960117c6c3d9f738dca78cdae09e087d49d9aa9e85705  install.mjs' | shasum -a 256 -c - &&
node install.mjs --profile desktop
```

重新打开同一个 DSH，在左侧选择 **LifeMesh**。如需只检查登记情况，使用上面已校验的脚本执行 `node install.mjs --profile desktop --check`。

## 更新已安装的版本

安装器默认兼顾首次安装和更新。若只允许更新已有安装，请使用上方校验通过的 UX14 安装器，退出目标 DSH 后执行以下命令。无需先卸载插件。

```sh
node install.mjs --profile desktop --update
```

重新打开 DSH，在新会话中问“LifeMesh 版本是多少？”。更新只适用于已登记的旧版 Mac 安装包。遇到不完整的登记、开发链接或更高版本时会停止。请保留现有文件。

<details>
<summary>网络中断或需要离线安装</summary>

从 [UX14 发布页](https://github.com/zwbao/lifemesh/releases/tag/v1.0.0-ux14) 下载 `install.mjs`、`.tgz` 和 `SHA256SUMS` 到同一个空目录。若只允许更新已有安装，在最后一行加上 `--update`。

```sh
printf '%s\n' 'b59e3d0dca3971c68c7960117c6c3d9f738dca78cdae09e087d49d9aa9e85705  install.mjs' | shasum -a 256 -c - &&
shasum -a 256 -c SHA256SUMS &&
node install.mjs --profile desktop --offline
```

安装器优先使用官方应用自带的 DSH 命令。在线下载中断时会尝试续传。校验通过的安装包保留在目标配置内，供 DSH 维护依赖。

</details>

## 给 DSH 的安装指引

1. 仅查询版本时报告当前加载版本，仅检查更新时不要安装。明确请求安装或更新时，先看当前配置和适用的公开发布版本。已有旧版应提示并更新，已是同版则跳过。无法联网时说明未能检查。不要搜索磁盘或访问健康资料。
2. 首次安装使用当前 DSH 的配置名。官方桌面端用 `desktop`，本机 Web 端使用实际配置名。只有目标不明确时才询问。仓库根目录是开发工作区，不能直接作为插件安装。
3. 有安装权限时，使用上方经过校验的安装器。仅凭已登记无法确认界面可用。提示用户重启同一个 DSH，从左侧打开 LifeMesh。
4. 无法运行命令时提供[安装入口](https://github.com/zwbao/lifemesh/blob/main/INSTALL.md#在-mac-上安装)。不要建议在插件管理页粘贴仓库地址，不要要求提升权限、输出完整配置或提供口令。

<details>
<summary>手动登记或卸载</summary>


若需要直接使用 [DSH 插件管理器](https://github.com/deepseek-ai/deepseek-harness/blob/master/apps/cli/reference/README.zh.md)，仅在确认尚未安装时执行。请将已验证的安装包放在可长期保留的位置。

```sh
DSH="/Applications/DeepSeek Harness.app/Contents/Resources/runtime/cli/bin/dsh"
PKG="$PWD/lifemesh-dsh-health-suite-1.0.0-darwin-arm64-c282fa9b5f70.tgz"
printf '%s  %s\n' 'c282fa9b5f7045837bd8820a673890aacaae33c015288a4bed17d44fce9b4b99' "$PKG" | shasum -a 256 -c - &&
"$DSH" plugin --profile desktop add --offline --ignore-scripts "$PKG"
```

如需卸载，在设置好 `DSH` 变量的终端中执行 `"$DSH" plugin --profile desktop remove @lifemesh/dsh-health-suite`。此命令移除插件，保留本机档案。

</details>

## 从源码构建

复核环境使用 Node.js 26、pnpm 12.30.1、npm 11。打包步骤会离线解析锁定的运行依赖，需先准备 pnpm 缓存。

```sh
pnpm install --frozen-lockfile
pnpm run protocol:check
pnpm run pack:plugin
```

在目标系统构建后，使用对应 DSH 的插件管理命令安装本机产物。

```sh
dsh plugin --profile "<目标配置>" add --offline --ignore-scripts "<本机安装包绝对路径>"
```

产物写入 `dist/plugin/`。部分文件读取和统计能力另需 [Python 组件](sidecar/lifemesh-bio-sidecar/README.md)。开发时可用 `pnpm run sidecar:sync` 准备依赖。

[返回 LifeMesh](README.md)
