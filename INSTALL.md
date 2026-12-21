# 安装 LifeMesh

向 DSH 发出安装请求后，宿主需要能访问 GitHub、运行本机命令，并获得目标配置的安装权限。若当前会话只能聊天，可在具备本机操作权限的 DSH 会话中继续。请勿向对话提供口令、密钥或个人资料。

## 给 DSH 的安装指引

1. 识别当前宿主、目标配置、操作系统和处理器。仅在无法判断时询问用户。优先使用独立试用配置。检查已有安装，避免覆盖现有配置、档案或凭据。
2. 查找[发布包](https://github.com/zwbao/lifemesh/releases/tag/v1.0.0-ux8)中匹配系统和架构的文件，下载并比对 SHA-256。当前预构建包仅适用 macOS arm64。摘要应为 `a3e741488cc6ded57e1a2ed4192f25cfdd1322ea2354b1b56f2a6fa05a653fd9`。
3. 没有对应包时，先检查本机原生依赖和构建条件。可在授权范围内按下方说明从源码构建。仓库根目录是开发工作区，不能直接作为 DSH 组合包安装。缺少对应原生依赖或权限时说明缺口，勿使用其他平台的二进制包。
4. 用 [DSH 插件管理命令](https://github.com/deepseek-ai/deepseek-harness/blob/master/apps/cli/reference/README.zh.md) 安装构建完成的本地文件。将下方占位符换成实际值，使用宿主对应的 CLI。

   ```sh
   dsh plugin --profile "<目标配置>" add --offline --ignore-scripts "<安装包绝对路径>"
   ```

5. 核对目标配置中的 `dsh.profile.bundles` 已包含 `@lifemesh/dsh-health-suite`。如需重启，先提醒用户保存工作。确认侧栏能打开 LifeMesh 后才报告可用。无法检查界面时说明验证止于哪一步。无需访问用户档案或代设密码。

## 在 Mac 上试用

已在 Apple Silicon 和官方 DeepSeek Harness 0.3.0-rc.4 的桌面端及本机 Web 端验证。两端分别安装。其他平台未验证。

1. 在独立测试环境中先启动一次 DSH，创建对应配置并退出。
2. 从[预发布页](https://github.com/zwbao/lifemesh/releases/tag/v1.0.0-ux8)下载压缩包和 SHA256SUMS。在下载目录核对文件，校验通过后执行所需的安装命令。

```sh
shasum -a 256 -c SHA256SUMS
```

```sh
DSH="/Applications/DeepSeek Harness.app/Contents/Resources/runtime/cli/bin/dsh"
PKG="$PWD/lifemesh-dsh-health-suite-1.0.0-darwin-arm64-a3e741488cc6.tgz"
"$DSH" plugin --profile desktop add --offline --ignore-scripts "$PKG"
```

本机 Web 用户把命令中的 `desktop` 换成已有的 Web 配置名，例如 `web`。请勿覆盖日常配置。

3. 重新打开 DSH，从侧栏进入 LifeMesh。设置本机密码，选择 [pulse.csv](examples/pulse.csv) 的原始文件。应能看到 24 个记录日、日读数中位数 69 次/分，并能核对原始记录。示例为人工生成。
4. 移除桌面插件可执行 `"$DSH" plugin --profile desktop remove @lifemesh/dsh-health-suite`。移除插件不会删除档案。

## 从源码构建

复核环境使用 Node.js 26、pnpm 12.30.1、npm 11。打包步骤会离线解析锁定的运行依赖，需先准备 pnpm 缓存。

```sh
pnpm install --frozen-lockfile
pnpm run protocol:check
pnpm run pack:plugin
```

产物写入 `dist/plugin/`。部分文件读取和统计能力另需 [Python 组件](sidecar/lifemesh-bio-sidecar/README.md)。开发时可用 `pnpm run sidecar:sync` 准备依赖。

[返回 LifeMesh](README.md)
