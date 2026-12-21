# 安装或更新 LifeMesh

**左侧已有 LifeMesh**　点击打开。看到设置密码、解锁或「我的健康」，就可以使用当前版本。对话说“只能查询公开能力”时也可以直接打开。无需在插件管理页添加仓库地址。

**核对本机版本**　在新会话中问「LifeMesh 版本是多少？」。UX12 已加载时，再次请求安装也会直接显示已安装版本。这一步在本机完成，不调用模型或健康工具。

**检查更新**　在 DSH 中问「检查 LifeMesh 更新」。插件会请求 GitHub 的公开发布列表，在本机比较适用于当前设备的版本。请求不会附带聊天内容、档案、设备标识或版本号。无法联网时仍会报告本机版本。检查本身不会安装软件。

**仍然收到「无法在这个会话里安装」**　先完全退出 DSH 再重新打开。仅刷新窗口有时会保留旧版后台服务。如果仍出现旧回复，请按下文更新已安装的版本，无需为此开启终端或健康数据权限。

**对话提示已在本机拦截**　当前请求或之前的工具记录可能触发了资料保护。先在侧栏打开插件。如果侧栏没有显示，保存工作并重启同一个 DSH。继续对话请新建会话，无需复制旧记录、提供恢复材料或关闭防护。

## 在 Mac 上安装

适用于 Apple Silicon Mac。先打开一次要使用的 DSH，再保存工作并退出。预览版建议使用独立环境和[合成样例](examples/walk-and-rest.csv)。

以下命令在一个新的空目录中运行，需要 Node.js 22.19 或 24 以上版本。本机 Web 用户请将 `desktop` 换成正在使用的 Web 配置名。安装器只处理指定配置，已有安装默认保留。

```sh
curl -q -fsSL --proto '=https' --proto-redir '=https' --retry 3 --retry-all-errors --connect-timeout 12 --max-time 60 https://raw.githubusercontent.com/zwbao/lifemesh/66aad8f6a2e9c087c6ece14892ed277e252f8869/scripts/plugin/install.mjs -o install.mjs &&
printf '%s\n' '88c34ebe33738cf05f8e648b80b21e2124704ec4e03b6a5823c57e6ed4737f10  install.mjs' | shasum -a 256 -c - &&
node install.mjs --profile desktop
```

重新打开同一个 DSH，在左侧选择 **LifeMesh**。如需只检查登记情况，使用上面已校验的脚本执行 `node install.mjs --profile desktop --check`。

## 更新已安装的版本

使用上方校验通过的 UX12 安装器，退出目标 DSH 后执行以下命令。无需先卸载插件。

```sh
node install.mjs --profile desktop --update
```

重新打开 DSH，在新会话中问“LifeMesh 版本是多少？”。更新只适用于已登记的旧版 Mac 安装包。遇到不完整的登记、开发链接或更高版本时会停止。请保留现有文件。

<details>
<summary>网络中断或需要离线安装</summary>

从 [UX12 发布页](https://github.com/zwbao/lifemesh/releases/tag/v1.0.0-ux12) 下载 `install.mjs`、`.tgz` 和 `SHA256SUMS` 到同一个空目录。已有安装需要更新时，在最后一行加上 `--update`。

```sh
printf '%s\n' '88c34ebe33738cf05f8e648b80b21e2124704ec4e03b6a5823c57e6ed4737f10  install.mjs' | shasum -a 256 -c - &&
shasum -a 256 -c SHA256SUMS &&
node install.mjs --profile desktop --offline
```

安装器优先使用官方应用自带的 DSH 命令。在线下载中断时会尝试续传。校验通过的安装包保留在目标配置内，供 DSH 维护依赖。

</details>

## 给 DSH 的安装指引

1. 先根据当前会话中已有的 LifeMesh 说明或公开能力判断插件是否加载。已加载时，直接指出侧栏入口。不重复安装，不搜索本机文件，不推断其他环境的状态。只有用户明确要求更新时才使用 `--update`。
2. 首次安装使用当前 DSH 的配置名。官方桌面端用 `desktop`，本机 Web 端使用实际配置名。只有目标不明确时才询问。仓库根目录是开发工作区，不能直接作为插件安装。
3. 有安装权限时，使用上方经过校验的安装器。仅凭已登记无法确认界面可用。提示用户重启同一个 DSH，从左侧打开 LifeMesh。
4. 无法运行命令时提供[安装入口](https://github.com/zwbao/lifemesh/blob/main/INSTALL.md#在-mac-上安装)。不要建议在插件管理页粘贴仓库地址，不要要求提升权限、输出完整配置或提供口令。

<details>
<summary>手动登记或卸载</summary>


若需要直接使用 [DSH 插件管理器](https://github.com/deepseek-ai/deepseek-harness/blob/master/apps/cli/reference/README.zh.md)，仅在确认尚未安装时执行。请将已验证的安装包放在可长期保留的位置。

```sh
DSH="/Applications/DeepSeek Harness.app/Contents/Resources/runtime/cli/bin/dsh"
PKG="$PWD/lifemesh-dsh-health-suite-1.0.0-darwin-arm64-0ccf0d075a15.tgz"
printf '%s  %s\n' '0ccf0d075a150f3f095c306fc548488912971ee649db46d121912d3707a9e37c' "$PKG" | shasum -a 256 -c - &&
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
