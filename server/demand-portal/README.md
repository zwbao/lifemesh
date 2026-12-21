# @lifemesh/demand-portal

LifeMesh 的**需求方门户**（PRD docs/03 §2、docs/05 §4）：研究机构、医院与企业在浏览器里完成机构认证（KYB）、
编排与编译需求、查看六项自动风控报告、读取可行性看板，并在密信箱里**本地**解密、审计、验收用户投递的密文。
它是一个纯静态单页应用（React 19 + Vite），没有自己的服务端：签名、透明日志验证、解密全部在机构自己的浏览器里完成。

**浏览器就是机构钱包**：did:key 与 HPKE（RFC 9180）私钥在页面内生成，保存在本浏览器的 IndexedDB
（`lifemesh-portal`，不可用时退回内存）；中继只见到 did、公钥和签名。备份文本（`LIFEMESH-ORG-WALLET-v1`）只显示一次，
丢失即无法再以此身份签名。

## 快速开始

```bash
# 在仓库根目录
npx --yes pnpm@12.30.1 install
npx --yes pnpm@12.30.1 --filter @lifemesh/blind-relay build
npx --yes pnpm@12.30.1 --filter @lifemesh/demand-portal build      # vite → dist/

# 中继必须允许门户的来源（下面以 vite preview 的 4173 端口为例；默认 '*' 仅适合本机开发）
LIFEMESH_RELAY_CORS_ORIGINS=http://127.0.0.1:4173 \
node server/blind-relay/dist/cli.mjs serve --auto-kyb --auto-publish --port 8787

npx --yes pnpm@12.30.1 --filter @lifemesh/demand-portal preview    # http://127.0.0.1:4173
```

首次使用：打开「机构入驻与设置」→ 填写中继地址并「保存并检查」（首次成功检查会固定中继的日志 / 平台公钥，之后公钥变化会被拒绝）
→ 填写机构资质与伦理批件 →「生成密钥并创建身份」→ 离线保存备份 →「提交 KYB 认证」。之后在「需求」里新建草稿、
在「入排标准与编译器」里编译 CQL、在「检查并提交」里提交审查。

开发模式：`npx --yes pnpm@12.30.1 --filter @lifemesh/demand-portal dev`（Vite 开发服务器，5173 端口；中继的
`LIFEMESH_RELAY_CORS_ORIGINS` 需包含 `http://localhost:5173`）。

## 页面

| 路由 | 做什么 |
| :--- | :--- |
| `#/onboarding` | 固定中继公钥；创建或从备份恢复机构身份；编辑资料；提交 / 重新提交 KYB；忘记此机构（删除本浏览器里的私钥与历史） |
| `#/demands` | 已提交需求（状态、场景、幂等重放标记、发布者 did）与未提交草稿；按场景（A_trial / B_rwd / C_longitudinal / D_compute）新建 |
| `#/draft/:id` | 五个标签页：基本信息、摘要（Markdown）、入排标准与编译器（`compile-cql`，逐条显示 CQL 意图与提示）、数据范围（FHIR 资源、GRCh38 区段、是否剥离 VCF 样本头）、价值与激励、检查并提交 |
| `#/demand/:id` | 概览、六项风控报告（R1–R6 逐条理由与证据）、可行性看板、签名清单、透明日志验证、托管充值 |
| `#/mailbox/:demandId?` | 密信箱：分片密文下载 → 浏览器内 HPKE 解密 → 去标识化审计 → 验收 / 拒收 →（可选）加密回传个体化科研报告 |
| `#/log` | 公开透明日志：在浏览器里验证平台签名、签名树头、包含证明与一致性证明 |

## 请求如何签名

每个发往中继门户面的请求都带 `x-lifemesh-org / -timestamp / -nonce / -signature`，签名覆盖
`method\npath?query\nsha256(body)\ntimestamp\nnonce`（5 分钟时间窗、nonce 一次性）；提交需求时另对
`canonicalJson(manifest)` 签名。实现直接复用中继包里的客户端库 `@lifemesh/blind-relay/client`，与 DSH 插件共用同一份
验证代码：门户显示的「已验证：这条需求确实在透明日志里」是浏览器自己对包含证明与一致性证明的验证结果。

## 本地解密与去标识化审计

- 密信箱列表只含元数据（`drop_id`、状态、分片数、字节数、时间、HPKE 信封）；分片按密文拉取，在本页面用 HPKE 私钥打开。
- 压缩格式跟随信封：Node 侧插件封装的投递通常是 zstd，浏览器里用纯 JS 解码器（`fzstd`，按需加载，只解不压）打开；gzip 走
  `DecompressionStream`。
- 解出的明文必须是严格 UTF-8 的 JSON（否则按二进制处理，只显示哈希与大小），然后做 HIPAA Safe Harbor 风格的直接标识符审计
  （姓名、联系方式、地址、精确日期、外部编号）。发现疑似标识符时「验收」按钮禁用，只能拒收并说明原因。
- 明文只存在于组件状态：关闭面板、切换需求、离开页面或验收后立即置零。验收（`POST /v1/portal/drops/:id/ack`）后中继销毁密文。
- 回传的个体化报告用投递信封里的客户端回执公钥加密（`return-results/init` → `return-results`），中继仍然零知识。

## 托管与可行性看板

- 需求详情页可以对已发布需求存入托管（`POST /v1/portal/escrow/deposits`），R4 以此核对激励覆盖。
- 可行性看板读取 `GET /v1/portal/demands/:id/feasibility`：中继只有在拿到匿名聚合计数后才返回估值；在此之前显示
  「等待匿名计数」。低于 k-匿名阈值的队列只显示占位，不显示任何数字。

## 部署

`dist/` 是纯静态文件，放在任何静态托管即可（建议 HTTPS：WebCrypto 与 IndexedDB 在非安全上下文里不可用，`localhost` 除外）。
跨域部署时在中继设置 `LIFEMESH_RELAY_CORS_ORIGINS=https://portal.example.org`（逗号分隔）；门户把中继地址与固定的公钥保存在
浏览器里，用户可以在「机构入驻与设置」里更换中继——更换后固定的公钥会被清空，等待下一次成功检查重新固定。

## 测试

```bash
cd server/demand-portal
npx vitest run                       # 逻辑层：对着进程内真实中继（固定端口 + publicBaseUrl）
npx tsc --noEmit -p tsconfig.json

npx vite build && LIFEMESH_PORTAL_E2E=1 npx vitest run src/e2e/browser.e2e.test.ts   # 真实 Chromium
```

- `src/lib/portal.test.ts` — 9 个用例：入驻（含从备份恢复）、KYB、草稿保存、编译、提交、幂等重放、透明日志验证、密文信箱
  （真实 HPKE 分片下载与本地解密、二进制 / 非法 UTF-8 判定、标识符审计）、验收与销毁、回流报告、托管。
- `src/e2e/browser.e2e.test.ts` — 4 个用例，用 Playwright 驱动已构建的 `dist/`（需要本机有 Playwright 的 Chromium，或用
  `LIFEMESH_CHROMIUM` 指定可执行文件；不满足时跳过）：浏览器内生成密钥并通过 KYB、备份只显示一次、刷新后身份仍在；
  编译 → 提交 → `published` → 风控报告 → 日志验证 → 可行性；解密一条由 Node 侧封装的 zstd 投递并验收销毁；全程无页面错误。

## 已知边界

- KYB 在生产中继上需要人工审批（`blind-relay admin org-approve`）；`--auto-kyb` 只用于开发与公共试验镜像。
- 可行性看板依赖匿名计数链路（Privacy Pass → Prio3/DAP → OpenDP 网关）；链路未接入时看板停留在「等待匿名计数」。
- 门户不发起投递（那是用户侧 DSH 插件的事），也不处理 SMART Health Link 与双盲聊天；它只消费 `v1/portal/*` 面。
- 去标识化审计是基于字段名 / 值模式的启发式检查，不能替代机构自己的 IRB 复核。
- 状态保存在单台浏览器里：换浏览器或清除站点数据后需要用备份文本恢复身份，草稿与提交历史不会跟着走（已发布的需求仍在中继上）。
