# LifeMesh

为 [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness) 提供本机健康档案、时间序列对照和可追溯的资料核对。用户可以在 DSH 中提出问题，在本机查看计算结果并回到来源。

**UX8 · 开发预览**　[下载 Apple Silicon Mac 插件](https://github.com/zwbao/lifemesh/releases/tag/v1.0.0-ux8) · [合成示例](examples/pulse.csv) · [数据适配协议](docs/discovery/v1/README.md)

本版仅建议在独立的 DSH 测试环境中使用合成资料。尚未完成生产安全和临床验证。请勿导入真实病历、基因文件或密钥，勿用于诊疗决策。宿主的模型、文件工具与网络权限由其运行环境决定。插件安装包不包含隔离环境、模型账号或 Python 运行时。调用远程模型可能传输上下文并产生费用。

## 在 Mac 上试用

已在 Apple Silicon 和官方 DeepSeek Harness 0.3.0-rc.4 的桌面端及本机 Web 端验证。两端分别安装。其他平台未验证。

1. 在独立测试环境中先启动一次 DSH，创建对应配置并退出。
2. 从上方预发布页下载压缩包和 SHA256SUMS。在下载目录核对文件，校验通过后执行所需的安装命令。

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

## 代码导航

| 目录 | 用途 |
| --- | --- |
| [插件入口](packages/dsh-health-suite) | DSH 服务和侧栏界面 |
| [本机数据](packages/dsh-health-vault) | 档案、来源和计算 |
| [导入](packages/dsh-health-ingest) | 资料接收与校验 |
| [对话](packages/dsh-health-copilot) | 宿主模型能力与权限 |
| [界面](packages/dsh-health-ui) | 我的健康、资料和设置 |
| [服务](server) | 可选服务及验证环境，公共分发网络尚未上线 |
| [测试](tests) | 合成资料工程验收 |

内部规格和测试日志未随源码发布。个别模块文档提到的 PRD 编号仅供历史追溯。传输中取消操作偶有失效，断线重试后状态显示仍需验证。发现问题时请以合成数据复现，避免在公开 Issue 中粘贴个人信息。

[Apache License 2.0](LICENSE)
