# 安装 LifeMesh

**侧栏已有 LifeMesh**　点开后能看到「我的健康」、设置密码或解锁页面，就可以使用当前版本。无需再次安装。

**对话提示已在本机拦截**　这说明 LifeMesh 的防护组件已加载。当前请求或之前的工具记录可能触发了保护。先从侧栏确认能否打开插件。若侧栏没有显示，保存工作后重启同一个 DSH。继续对话时请新建会话，不要复制旧会话内容。无需解锁、关闭防护或提供恢复材料。

## 给 DSH 的安装指引

用户发来仓库链接时，请优先判断当前环境是否已经加载 LifeMesh。如果当前会话有 LifeMesh 的系统说明或公开能力，直接引导用户打开侧栏检查，停止安装。不要据此断言界面已经可用、版本最新或其他环境已安装。

1. 确认用户要使用的 DSH 配置。官方桌面端用 `desktop`，本机 Web 端用当前已启动的配置名，通常为 `web`。只操作指定配置。不要猜测其他目录，不要输出环境变量、完整配置、工具历史或插件源码。仓库根目录是开发工作区，不能直接作为插件安装。
2. 在有安装权限的本机环境中，使用下方经过校验的安装器。它只检查指定配置的包登记和入口文件是否存在。已有安装直接返回，登记不完整时保留原状。安装器不读取健康资料，不调用模型。
3. 如果提示已登记，打开侧栏核对。新装后请用户保存工作并重启该 DSH，再从侧栏打开 LifeMesh。只有看到初始化、解锁或健康页面后，才确认可以使用。无法查看界面时只说明已登记。
4. 如果宿主缺少运行命令的权限，提供本页的安装入口。请勿索取口令、密钥或提升权限。若当前对话已被拦截，停止重试。

## 在 Mac 上试用

在 Apple Silicon Mac 上先打开一次目标 DSH，让它创建自己的配置。预览版建议使用独立环境和[合成样例](examples/walk-and-rest.csv)。

在新建的临时目录中执行以下命令。需要 Node.js 22.19 或 24 以上版本。本机 Web 用户将最后一行的 `desktop` 换成实际使用的 Web 配置名。

```sh
curl -q -fsSL --proto '=https' --proto-redir '=https' --retry 3 --retry-all-errors --connect-timeout 12 --max-time 60 https://raw.githubusercontent.com/zwbao/lifemesh/dad82fc112010f18d6ebfe525c5023aa1db6620c/scripts/plugin/install.mjs -o install.mjs &&
printf '%s\n' '219a45e0f8f941bf9d01508c86edc87ddc9a46067432fba4a109dfdff9bc8212  install.mjs' | shasum -a 256 -c - &&
node install.mjs --profile desktop
```

只检查安装状态时，使用已验证的脚本执行 `node install.mjs --profile desktop --check`。已有版本不会被覆盖。脚本优先使用官方应用自带的 DSH 命令，下载并校验适配的安装包，再通过 DSH 插件管理器离线安装。网络中断时会尝试从上次收到的位置继续。安装包保留在目标配置内，供 DSH 维护依赖。

<details>
<summary>无法下载、手动安装或卸载</summary>

从 [UX9 发布页](https://github.com/zwbao/lifemesh/releases/tag/v1.0.0-ux9) 下载配套的 `install.mjs`、`.tgz` 和 `SHA256SUMS` 到同一空目录。发布页附带的是最初的安装器。此处使用离线模式，请用随包的校验清单核对它，避免与上方支持续传的安装器混用。

```sh
printf '%s\n' '77fdbfaa8745a7ac9bd737e74eccf1eac9a53f189056c1b382e61d2b0c7d6e37  install.mjs' | shasum -a 256 -c - &&
shasum -a 256 -c SHA256SUMS &&
node install.mjs --profile desktop --offline
```

若需要直接使用 [DSH 插件管理器](https://github.com/deepseek-ai/deepseek-harness/blob/master/apps/cli/reference/README.zh.md)，仅在确认尚未安装时执行。请将已验证的安装包放在可长期保留的位置。

```sh
DSH="/Applications/DeepSeek Harness.app/Contents/Resources/runtime/cli/bin/dsh"
PKG="$PWD/lifemesh-dsh-health-suite-1.0.0-darwin-arm64-20562d7e6d64.tgz"
printf '%s  %s\n' '20562d7e6d64a18986b331ef1bd866e08bac3fd06460b4672cd4f614eebad802' "$PKG" | shasum -a 256 -c - &&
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
