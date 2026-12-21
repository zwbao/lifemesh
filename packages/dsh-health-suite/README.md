# @lifemesh/dsh-health-suite

LifeMesh 的**聚合入口**（PRD docs/05 §2）：一行 Loader 配置把整套 LifeMesh 挂进 dsh。

一个包，两半：

- **宿主半部**（`apply`）：按依赖顺序把八个子插件各挂成一个 Cordis `ctx.plugin`——保险库 → 组学 → 导入 → 健康助理 → 自主科研 → 需求匹配 → 隐私交换 → 界面。子插件自己的 `inject` 列表决定它等哪些服务；套件被卸载时它们一起卸载。
- **浏览器半部**（`./client`，由 UI 包的 bundle 生成）：dsh 只为 Loader 行发现浏览器半部，所以侧边栏那一行「LifeMesh」和同名面板跟着套件包走，而不是跟着 UI 包。

## 安装插件

在工作区根目录用 `pnpm run pack:plugin` 生成带 JS 入口、网页资源、依赖和 DSH 插件层的离线包。按[安装说明](../../docs/journeys/INSTALL.md)将生成的 `.tgz` 分别安装到 Web 或 Desktop。不要重复插入同一条插件记录。公开仓库发布和任意系统安装尚未验证。

开发时可以改用源码软链和 [LifeMesh 配置补丁](../../profiles/lifemesh.patch.yml)。源码目录直接做 `pnpm pack` 仍会包含工作区 TypeScript 入口，不能代替发布构建。

## 配置（Loader 行的 `config`）

| 键 | 作用 |
| :-- | :-- |
| `dataDir` | 保险库位置；默认 `$LIFEMESH_DATA_DIR`，否则 `<DSH_HOME>/lifemesh`。整套只在这里设一次 |
| `disabled` | 要跳过的子插件：`vault` `omics` `ingest` `copilot` `research` `matcher` `privacy` `ui` |
| `vault` `omics` `ingest` `copilot` `research` `matcher` `privacy` `ui` | 原样传给对应子插件的 Loader 配置（各自的 `Config` 见各包） |

```yaml
- id: lifemesh
  name: '@lifemesh/dsh-health-suite'
  config:
    disabled: [ui]                    # 没有 Web 服务器的地方
    omics: { idleShutdownMinutes: 0 }
    research: { matcher: { useHostModel: false } }
```

## 挂载之后

| 子插件 | 提供的服务 | 备注 |
| :-- | :-- | :-- |
| `vault` | `healthVault` | 无依赖，永远第一个就绪 |
| `omics` | `healthOmics` `healthSidecar` | sidecar 按需启动 Python |
| `ingest` | `healthIngest` | 等 `healthSidecar`（组学文件由 sidecar 解析） |
| `copilot` | `healthCopilot` `healthFirewall`（别名 `healthPrivacyFirewall`） | 还需要宿主的 `tools` 与 `systemPrompt`；没有它们的宿主里保持等待 |
| `research` | `healthResearch` | 同上 |
| `matcher` | `healthMatcher` | 同上 |
| `privacy` | `healthPrivacy` | 同上；防火墙按 PRD 名 `healthFirewall` 读取 |
| `ui` | `healthUi` | `/api/lifemesh/ui/*` facade 与 `/lifemesh/` 应用；Web 服务器与连接围栏稍后才到时，路由等它们到了再注册 |

套件的 `apply` 在「能加载的子插件都加载完」之后才返回：等宿主服务（`tools`、`systemPrompt`）的子插件、或被禁用的兄弟插件本该提供服务的子插件，保持等待而不拖住整行。某个子插件加载失败只报告（日志 + stderr），不连累保险库和其余子插件。

## 浏览器半部

`package.json` 里 `dsh.client.inject` 列的是**包**（locale、renderer、sidebar、layout 的客户端半部要先加载）；bundle 代码里的 `exports.inject` 列的是**浏览器里的 Cordis 服务短名**（`locale` `slots` `layout`）。两处缺一则面板挂在「等待」状态。

改了 UI 的前端后重新生成：`node scripts/gen-suite-client.mjs`。

## 关于 dsh 的一件硬要求

dsh 的启动器是 `#!/usr/bin/env node`，Loader 用**纯 Node** 导入插件，而 Node 26 只做类型剥离、不做转换：参数属性之类「不可擦除」语法会直接 `ERR_UNSUPPORTED_TYPESCRIPT_SYNTAX`。所以本仓库（含本包）所有 `.ts` 源都只写可擦除语法，`tsconfig.base.json` 用 `"erasableSyntaxOnly": true` 强制。

同理，Cordis 在 dsh 里强制 inject 声明：没声明的 `ctx.webServer` / `ctx.llm` / `ctx.settings` 访问会抛 `cannot get property … without inject`，套件内一律走 `ctx.inject([...], scope => …)` 或 `ctx.get('…')`。

## 验证

- 单测：`packages/dsh-health-suite/src/index.test.ts`——无 Web 服务器时提供全部服务（两个防火墙名指向同一实例）、Web 服务器与围栏后到时自行注册路由、`disabled` 下其余子插件照常、卸载即拆、一个子插件失败不拖垮整行。
- 真实 dsh：`node scripts/dsh-isolated.mjs --dsh <dsh 路径>` 在一次性的 `DSH_HOME` 里建 web 与 one-shot 两个 profile（包从本 checkout 软链、遥测关闭、中继指向回环空端口），核对 `/api/lifemesh/*`、`/lifemesh/`、侧边栏与面板（真实 Chromium）、以及 `dsh --profile lifemesh-cli health …` 的 15 条命令。不读写你自己的 dsh home。
