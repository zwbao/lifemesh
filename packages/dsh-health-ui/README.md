# @lifemesh/dsh-health-ui

LifeMesh 的**工作区界面**（PRD docs/PRD-Master §4.1）：一个包、两半。

- **宿主半部**（`apply`）：向 dsh 注册 `/api/lifemesh/ui/*` 数据 facade，并把一个**无需构建**的网页应用挂在 `/lifemesh/`。
  保险库、导入、组学插件只有服务没有路由，facade 把它们暴露成一个经过宿主认证与连接围栏的 HTTP 面。
- **浏览器半部**（`src/client.js`，经 `dsh.client` 与 `exports["./client"]` 声明）：在 dsh Web UI 左侧栏的全局面板列表里
  加一行「LifeMesh」，并注册同名的 `main` 面板——面板里就是这个应用（同源 iframe）。

匹配、隐私交换、自主科研、健康助理四个插件已有自己的路由，应用直接消费，不在这里重复。

## 六个工作区

| 工作区 | 内容 | 数据来源 |
| :--- | :--- | :--- |
| **健康总览** | 关键指标卡（最近值、较上次变化、趋势线、H/L 标记）、数据资产评分与五域完整度、机会与雷达提醒、异常指标折线图、穿戴与组学摘要、一键生成就医分享链接 | `ui/overview`、`ui/labs`、`match/opportunities` |
| **数据金库** | 五个标签页：临床病历（FHIR）· 化验指标 · 用药 / 过敏 · 穿戴时序 · 生物组学 Raw Data；拖放导入、本机路径导入、复核队列、手工录入、按区间查变异；每条记录带 Tier 徽章 | `ui/resources`、`ui/labs`、`ui/meds`、`ui/wearables`、`ui/omics`、`ui/ingest/*` |
| **健康助理** | 复用 DSH 对话：`/summary` `/ddi` `/trend` `/shl` 四条快捷指令一键复制（嵌入时可直接回到对话）；右侧是 Presidio 隐私防火墙的实时审计日志、开关与模型端点判定 | `copilot/firewall`、SSE `copilot/events` |
| **自主科研** | 新建 research.md 任务（模板 → 编辑 → 启动）、阶段步进器、沙箱实时日志、报告渲染、运行记录；PGx 卡片、PRS 面板、N-of-1 追踪、文献雷达 | `research/*`、SSE `research/events`、`ui/omics/pgx`、`ui/radar` |
| **需求与机会** | 高匹配机会卡片（KYB、IRB、日志哈希、匹配证据、临床价值、激励、结果回流）→ 所见即所传预览 → 口令确认 → 签署 eConsent；场景 A 双盲聊天、场景 D Compute-to-Data、本地策略编辑、透明日志审计 | `match/*`、`privacy/*`、SSE `privacy/chat/messages` |
| **价值与审计** | 钱包与凭证兑现、全部 eConsent 授权与撤销、Kill Switch / 恢复外发、加密备份导出与恢复、助记词校验（不显示助记词）、口令与钥匙串、本地审计哈希链 | `privacy/wallet`、`privacy/grants`、`ui/backup`、`ui/mnemonic/*`、`ui/audit` |

### 门户（gate）

保险库未初始化 → 创建口令 → 抄写 24 词助记词 → 输入 3 个指定位置的单词 → 建第一个档案。
锁定时只能解锁（口令、系统钥匙串或助记词）。任何请求返回 `423 vault_locked`，页面自动回到解锁屏；空闲自动锁定也会被轮询发现。
口令只在一次请求里出现，页面不保存；助记词只在用户明确点「显示助记词」时返回。

## 数据 facade：`/api/lifemesh/ui/*`

所有路由经宿主的连接围栏与认证（`registerJsonRoute`）；需要保险库的路由在锁定时返回 `423 vault_locked`。

| 方法与路径 | 作用 |
| :--- | :--- |
| `GET /api/lifemesh/ui/manifest` | 版本、关键指标 LOINC、穿戴指标、可用插件 |
| `GET /api/lifemesh/ui/status` | 锁定状态、自动锁定倒计时、档案列表、sidecar / 防火墙状态、待复核数 |
| `POST …/init` `{passphrase}` → `POST …/init/confirm` `{words}` | 创建保险库 → 助记词校验（位置在 `status.mnemonicChallengePositions` 里，刷新可续） |
| `POST …/unlock` `{passphrase \| mnemonic}` · `POST …/lock` · `POST …/keychain` `{enabled, passphrase?}` | 解锁 / 锁定 / 钥匙串 |
| `POST …/passphrase` `{passphrase, new_passphrase}` | 改口令；助记词解锁后 `passphrase` 可省略（设置新口令） |
| `POST …/mnemonic/reveal` `{passphrase}` · `POST …/mnemonic/verify` `{passphrase, positions, words}` | 显示助记词 / 校验指定位置 |
| `GET/POST …/profiles` · `POST …/profiles/switch` · `POST …/profiles/update` · `GET …/profiles/detail` | 档案 |
| `GET/POST/DELETE …/resources` · `GET …/resource?uid=` | FHIR 资源列表（不含 Patient 脚手架）/ 手工写入（自动补 id，Tier3 自报）/ 删除 |
| `GET …/labs?loinc=&days=` · `GET …/meds` · `GET/POST …/wearables` | 化验趋势、用药过敏、穿戴序列与手工样本 |
| `GET …/omics` · `GET …/omics/region?region=` · `GET …/omics/pgx` | 数据集与加密文件、区间查变异、PGx / PRS |
| `GET …/overview` | 总览聚合（见下） |
| `POST …/ingest/path` · `POST …/ingest/upload`（base64，≤ 64 MiB）· `GET …/ingest/jobs` · `POST …/ingest/review` · `GET/POST …/ingest/smart-on-fhir` | 导入与复核 |
| `POST …/backup` `{target_uri, passphrase}` · `GET …/backup/peek` · `POST …/restore` `{source_uri, mnemonic}` | 备份与恢复 |
| `GET …/audit?limit=&type=` · `GET …/grants` · `POST …/grants/revoke` · `GET …/radar` | 审计链、授权（保险库层面）、雷达订阅 |

对应的插件未加载时，组学查询与导入路由返回 `503 service_unavailable`，界面如实标注「插件未加载」。

### 数据资产评分

是**完整度启发式**，不是估值：五个数据域各有权重（临床 20、化验 25、用药 15、穿戴 20、组学 20），每域的覆盖率 =
`min(1, 记录数 / 目标数)`（5 条临床记录、40 条化验、3 条用药、30 天穿戴、2 个已索引数据集），加权和即 0–100 的评分。

### 上传的明文去哪了

浏览器上传的文件写到 `<数据目录>/tmp/ui-uploads/`（0600），交给与 `dsh health ingest` 相同的流水线；流水线把字节存进加密
Blob 库后，明文副本在请求结束前删除。超过 24 小时的遗留上传会在下一次上传时清理。大文件请用「从本机路径导入」。

## 静态应用

`/lifemesh` 是一个前缀路由，只提供 `src/web/` 下、扩展名在白名单内的文件（html / js / css / svg / json），路径穿越与
未知扩展名一律 404。响应带 `Content-Security-Policy: default-src 'self'; …; frame-ancestors 'self'`——应用只能和同源的 dsh 宿主通信。
所有界面都用 `createElement` / `textContent` 构建，用户数据不会变成标记；Markdown 报告由一个只认标题、列表、代码、表格、强调的渲染器生成。

唯一的第三方代码是 `src/web/vendor/qrcode-generator/`（MIT，来源与哈希见其中的 NOTICE.md），用于就医分享链接的二维码。

## 浏览器半部

`src/client.js` 是 dsh 客户端模块表的 bundle 格式（`window.__ModuleLoader__.load({ id, factory })`），只向模块表要 `react`：

```js
ctx.slots.inject("main", () => ctx.slots.register({ name: "main", key: "lifemesh" }, Panel));                 // 主面板
ctx.slots.inject("sidebar.panellist", () => ctx.slots.register({ name: "sidebar.panellist", id: "lifemesh", order: 60, label: () => t("panel.label") }, Glyph));
```

两处的 id / key 必须一致：侧栏自己负责点击 → 选中面板。面板是一个同源 `<iframe src="<base>/lifemesh/?embed=1">`。
应用用 `postMessage` 请求回到对话（只接受同源消息），浏览器半部调用 `ctx.layout.selectPanel(null)`。

## 配置

| 键 | 默认 | 说明 |
| :--- | :--- | :--- |
| `mountPath` | `/lifemesh` | 应用挂载前缀 |
| `webDir` | 包内 `src/web` | 静态文件目录 |

## 测试

```bash
npx vitest run --project unit packages/dsh-health-ui                         # 宿主路由 + 静态服务 + 浏览器半部
LIFEMESH_UI_E2E=1 npx vitest run --project unit packages/dsh-health-ui         # 再加真实 Chromium 端到端（需缓存的 Playwright Chromium，或 LIFEMESH_CHROMIUM）
```

- `host.test.ts`（10）：真实 Cordis 上下文 + 磁盘上的保险库 + 记录式 Web 服务器。静态路由（白名单、穿越、ETag、围栏拒绝）；
  经路由完成 init → 助记词校验 → 档案 → 手工观察值 / 穿戴 → 总览聚合 → 审计链与撤销 → 备份导出 / 查看 / 另一数据目录恢复 →
  助记词校验与口令 → 锁定 / 解锁；插件缺席时的 503。
- `client.test.ts`（4）：bundle 只请求 React；注册字典、`main` 面板与 `sidebar.panellist` 行且 id 一致；iframe 地址随文档 base 解析；
  只对同源 `lifemesh:navigate` 消息回到对话。
- `e2e.test.ts`（5，真实 Chromium）：创建保险库 → 错位单词被拒 → 正确 → 建档 → 数据金库手工录入化验值（图表 + 表格）→ 总览卡片 →
  穿戴样本 → 价值与审计的助记词校验与审计链 → 锁定 → 错口令被拒 → 解锁 → 刷新后数据仍在；全程无未捕获异常。
  dsh Web 服务器由一个实现其注册契约的替身担任。

## 已知边界与实现取舍

- **面板是 iframe**：六个工作区在 dsh 的 `main` 面板里以同源 frame 运行，而不是原生 React 组件；这样才能不引入构建链、一套代码同时服务
  独立打开与嵌入两种方式。健康助理工作区因此**不内嵌** DSH 对话，而是把快捷指令复制给对话并记录防火墙审计。
- **浏览器半部只在真实 dsh Web UI 里才会被加载**；仓库内的测试用 `__ModuleLoader__` 的替身验证它注册的内容，不验证 dsh 的渲染。
- **「数据资产评分」是完整度**，与金钱价值无关。
- **总览的异常指标图**在多条序列单位不同时不画参考带，避免把 % 和 mmol/L 画在同一带里。
- **手工录入**一律记为 Tier3（自报）并标记用户核验；录入化验值需要指标名、数值与日期，LOINC 可选。没有 LOINC 的值按指标名成组出现在
  「化验指标」标签页，但不会进入总览的关键指标卡（那张卡按 LOINC 匹配）。
- **浏览器上传**上限 64 MiB（base64 膨胀后由路由上限承载）；更大的文件走本机路径导入或 `dsh health ingest`。
- 日期型输入依赖浏览器的 `<input type=date>`；二维码依赖 vendored 的 `qrcode-generator`。
