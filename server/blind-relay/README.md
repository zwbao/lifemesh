# @lifemesh/blind-relay

LifeMesh 的云端**零知识盲中继**（PRD docs/03 §2、docs/04 §4–6、docs/05 §4）。它把经过六项自动化风控审查的
Demand Manifest 签名写入 RFC 6962 透明日志，向全球 DSH 插件客户端提供可验证的增量同步；为场景 B/C/D 托管
端到端加密（HPKE, RFC 9180）密文信箱并在阅后即焚；托管 SMART Health Link 的 JWE 密文并提供 Kill Switch；
为场景 A 转发双盲聊天的密文帧；以 Chaumian 盲签名凭证完成与病史物理隔离的匿名结算。

**中继零密钥**：它没有任何明文、`shl_key`、HPKE 私钥或 `v_secret`。它存储的只有：签名的需求清单、密文对象的位置、
令牌的哈希、托管账本、已消费凭证的哈希。

## 快速开始

```bash
# 在仓库根目录
npx --yes pnpm@12.30.1 install --offline
npx --yes pnpm@12.30.1 --filter @lifemesh/blind-relay build     # tsdown → dist/cli.mjs, dist/index.mjs

# 本地开发（自动 KYB + 自动发布，仅限开发）
LIFEMESH_RELAY_LOG_KEY_SEED=$(head -c 32 /dev/urandom | basenc --base64url | tr -d '=') \
LIFEMESH_RELAY_PLATFORM_KEY_SEED=$(head -c 32 /dev/urandom | basenc --base64url | tr -d '=') \
LIFEMESH_RELAY_ADMIN_TOKEN=dev-token \
node server/blind-relay/dist/cli.mjs serve --auto-kyb --auto-publish --port 8787

curl -s http://127.0.0.1:8787/v1/keys
```

生产部署（PostgreSQL + S3 + 见证者 + 人工 KYB / 人工复核）：

```bash
export LIFEMESH_RELAY_STORE=postgres LIFEMESH_RELAY_DATABASE_URL=postgresql://…
export LIFEMESH_RELAY_BLOBS=s3 LIFEMESH_RELAY_S3_BUCKET=lifemesh-ciphertext \
       LIFEMESH_RELAY_S3_REGION=eu-west-1 LIFEMESH_RELAY_S3_ENDPOINT=https://minio.example.org \
       LIFEMESH_RELAY_S3_ACCESS_KEY_ID=… LIFEMESH_RELAY_S3_SECRET_ACCESS_KEY=…
export LIFEMESH_RELAY_PUBLIC_URL=https://relay.lifemesh.org
export LIFEMESH_RELAY_WITNESSES=https://witness-a.example.org/sth,https://witness-b.example.org/sth
export LIFEMESH_RELAY_LOG_KEY_SEED=… LIFEMESH_RELAY_PLATFORM_KEY_SEED=… LIFEMESH_RELAY_ADMIN_TOKEN=…
export LIFEMESH_SIDECAR_PYTHON=/path/to/sidecar-venv/bin/python   # R6 的 AST 审计与沙箱试跑
blind-relay serve --port 8787 --host 0.0.0.0
```

| 环境变量 | 默认 | 说明 |
| :--- | :--- | :--- |
| `LIFEMESH_RELAY_STORE` | `memory` | `memory` 或 `postgres`（启动时自动建表） |
| `LIFEMESH_RELAY_DATABASE_URL` | — | PostgreSQL 连接串 |
| `LIFEMESH_RELAY_BLOBS` | `memory` | `memory` / `filesystem` / `s3`（预签名 URL） |
| `LIFEMESH_RELAY_BLOB_DIR` | — | filesystem 后端的根目录 |
| `LIFEMESH_RELAY_S3_*` | — | bucket / region / endpoint / access key / secret / force path style |
| `LIFEMESH_RELAY_LOG_KEY_SEED`, `LIFEMESH_RELAY_PLATFORM_KEY_SEED` | 随机（重启即变） | 32 字节 Ed25519 种子，base64url；**生产必须固定并离线备份** |
| `LIFEMESH_RELAY_ADMIN_TOKEN` | 随机 | 人工复核、KYB 审批、解冻的 Bearer 令牌 |
| `LIFEMESH_RELAY_AUTO_KYB`, `LIFEMESH_RELAY_AUTO_PUBLISH` | `false` | 开关仅用于开发 / 公共试验镜像 |
| `LIFEMESH_RELAY_PUBLIC_URL` | `http://127.0.0.1:8787` | 对外基址（SHL 清单、同源分片 URL） |
| `LIFEMESH_RELAY_CORS_ORIGINS` | `*` | 允许跨域访问的浏览器来源（逗号分隔）；部署需求方门户时设为门户的来源，如 `https://portal.example.org` |
| `LIFEMESH_RELAY_WITNESSES` | 空 | 逗号分隔的只读见证者端点，每个新树头都会推送并保存回执 |
| `LIFEMESH_RELAY_CTGOV_URL` | `https://clinicaltrials.gov/api/v2` | R1 注册库查询 |
| `LIFEMESH_RELAY_LLM_ENDPOINT/KEY/MODEL` | — | 可选：`compile-cql` 第二阶段自然语言改写 |
| `LIFEMESH_RELAY_SANDBOX_DRY_RUN` | `true` | 关闭后 R6 只做静态审计并标记人工复核 |
| `LIFEMESH_SIDECAR_PYTHON`, `LIFEMESH_SIDECAR_SRC` | `python3` | R6 使用的解释器与 sidecar 源码目录 |
| `LIFEMESH_RELAY_DAP_LEADER_URL` | — | DAP Leader 地址（`server/dap-aggregator`）；设置后启用匿名计数：签发目录、DAP 上传代理、实时可行性 |
| `LIFEMESH_RELAY_DAP_ADMIN_TOKEN` | — | Leader 内部 API 的运营令牌（发布需求时登记计数任务、读取已发布批次） |
| `LIFEMESH_RELAY_PP_EPOCH_SECONDS` | `900` | demand epoch = 批次窗口长度 |
| `LIFEMESH_RELAY_PP_MAX_PER_ORIGIN` | `200` | 同一网络来源每个 epoch 可领的票数上限 |

## API（docs/05 §4）

公共（无身份）：`GET /healthz` · `GET /v1/keys` · `GET /v1/tlog/{sth,consistency,witnesses,leaves}` ·
`GET /v1/demands/sync?cursor=&limit=`（`cursor` = 下一个要返回的叶子序号，`next_cursor` = 下一页起点）· `GET /v1/demands/:id`

匿名凭证面：`GET /v1/vouchers/keys[/:amount_usd_cents]`（客户端盲化所用的面额公钥）·
`POST /v1/vouchers/redeem`（PRD 形态 `{ denomination_id, v_secret, voucher_sig, payout_target }`，防双花，账本无 `demand_id`）·
`POST /v1/shl/create` · `GET /v1/shl/:id/manifest` · `GET /v1/shl/:id/files/0`（`x-shl-passcode`）· `DELETE /v1/shl/:id`（`x-shl-management-token`，立即物理擦除）·
`GET /shl`（浏览器内解密的查看页）· `POST /v1/chat/rooms` · `WSS /v1/chat/blind/:room_token`（每房间最多两方，只转发密文帧）

匿名计数面（docs/03 §5，无账号无身份）：`GET /.well-known/private-token-issuer-directory`（RFC 9578 签发目录，每个 demand epoch 一把
Blind-RSA 密钥：上一、当前、下一 epoch）· `POST /v1/privacy-pass/token-request`（体为 `TokenRequest`，头 `x-lifemesh-device-key/-epoch/-liveness/
-device-signature`：设备 Ed25519 对 epoch、盲化报文与活性声明的签名；每设备每 epoch 仅签 1 张，每来源每 epoch 限张）·
`PUT /v1/dap/tasks/:task_id/reports`（原样转发给 DAP Leader，`Authorization: PrivateToken …` 不变；未配置 Leader 时 503 `dap_unavailable`）。
需求发布时会自动把它的 `crypto.dap_task_id` 登记为 Leader 的计数任务；`GET …/feasibility` 优先返回 Leader 最近发布的一个批次
（已加噪、k 匿名、已扣 ε），没有已发布批次时为 `null`。

密文信箱：`POST /v1/dropbox/init { demand_id, drop_id?, chunk_count, total_ciphertext_bytes, blinded_voucher_req? }` →
`PUT` 各 `upload_urls[]` → `POST /v1/dropbox/:drop_id/commit { hpke_envelope_json }`（`x-drop-receipt-token`，48 h TTL）→
`GET /v1/dropbox/:drop_id/status`（领回 `blinded_voucher_sig`、`return_of_results_hpke_envelope` 及其下载 URL）→
`DELETE /v1/dropbox/:drop_id/return-results`（客户端取回后即焚）。Kill Switch 的匿名终止回执：`DELETE /v1/dropbox/:drop_id`
（`x-drop-receipt-token`）——投递者凭回执令牌证明身份，中继立即销毁尚未被领取的密文并把投递标为 `revoked_by_sender`；
已被领取的投递在密码学上无法撤回。`GET /v1/demands/:id/compute-script` 返回 R6 审计过的场景 D 脚本及其
`script_sha256`、`dp_clip_bound` 与平台 Ed25519 复核签名（覆盖 `lifemesh:compute-script:v1 ‖ demand_id ‖ sha256(script)`），
供设备在本地再次核验后再运行。

机构门户（每个请求都以机构 did:key 私钥签名：`x-lifemesh-org/-timestamp/-nonce/-signature`，签名覆盖
`method\npath?query\nsha256(body)\ntimestamp\nnonce`，时间窗 5 分钟，nonce 一次性）：
`POST /v1/portal/orgs/kyb` · `POST /v1/portal/demands/compile-cql` · `POST /v1/portal/demands` ·
`GET /v1/portal/demands/:id` · `POST …/:id/revoke` · `GET …/:id/feasibility` · `GET …/:id/drops` ·
`POST /v1/portal/drops/:drop_id/ack` · `POST …/return-results/init` · `POST …/return-results` · `POST /v1/portal/escrow/deposits`

`GET …/:id/drops` 只返回机构本地解密所需的元数据：`drop_id`、`demand_id`、`status`、`envelope`（HPKE 信封，含分片数、
总字节数、压缩格式、回执公钥）、`chunk_count`、`total_ciphertext_bytes`、`created_at`、`expires_at`——没有明文，也没有分片内容。
浏览器里的需求方门户（`server/demand-portal`）以跨域方式调用这一整面：预检与响应的 CORS 头由 `LIFEMESH_RELAY_CORS_ORIGINS`
（或 `--cors-origins`）决定，允许的自定义头固定为签名头、`authorization`、`x-drop-receipt-token`、`x-shl-management-token`、`x-shl-passcode`。
不在名单内的来源拿不到 `Access-Control-Allow-Origin`，浏览器会拒绝读取响应。

管理员（Bearer）：`GET /v1/admin/submissions` · `POST /v1/admin/submissions/:id/review { decision, note }` ·
`POST /v1/admin/orgs/:did/approve|unfreeze`

## 风控流水线（docs/03 §2.1）

| 规则 | 做什么 | 结果 |
| :--- | :--- | :--- |
| SCHEMA | PRD 的 Draft 2020-12 JSON Schema（Ajv 2020，顶层 `additionalProperties: false`），列出全部问题 | 拒绝 |
| R1 | 机构 KYB 等级、发布者一致性、DID 签名、`demand_id` 唯一；`A_trial` 必须有注册号；ClinicalTrials.gov API v2 实时核对招募状态与申办方；ChiCTR / EUCT / ISRCTN 无机读接口 | 拒绝 / 人工核验 |
| R3 | 反猎捕：精确出生日期、按姓名/联系方式/精确邮编/具体住院日期匹配、AND ≥ 3 个非连锁罕见位点（基因指纹）；CQL 规模预算 5000 节点 / 64 层 | 拒绝 + 风险分 |
| R2 | 数据最小化：全量原始组学只能场景 D 本地计算、靶向切片 ≤ 50 Mb 且剥离样本头、纵向研究不需要全部历史、可识别预设仅限场景 A | 退回修改 |
| R5 | 语义相似度预算：与该机构 30 天内**已发布**需求比对；相似度 ≥ 0.9 且恰好改动 1 个入排条件 → 差分探测；完全相同的重复 → 退回；密集提交 ≥ 阈值 → 熔断 | 冻结 72 h / 退回 |
| R4 | 托管覆盖：已锁定资金 ≥ 1.25 × 单人激励 × 资助人数，且属于同一机构 | 挂起 |
| R6 | Compute-to-Data：脚本哈希一致 → sidecar `audit_python` AST 审计（禁网络/进程/动态代码/越界路径）→ 在 Seatbelt / bwrap 零出网沙箱里对**相邻合成数据集**试跑：输出 ≤ `max_output_bytes`、仅数值与短标签、单条记录变化引起的输出移动 ≤ 声明的裁剪界 | 拒绝 / 无隔离后端时人工复核 |

退回、挂起、被拒绝的需求可以用同一 `demand_id` 修改后重新提交（保留历次审查记录）；挂起需求在托管补足后即可由管理员批准。

与**已发布**需求内容完全相同的再次提交（同一机构、签名有效；比较时忽略时间戳、平台签名与透明日志证明）是幂等重放：
中继以 `200` 返回已发布的记录并标记 `idempotent: true`，日志不新增叶子——镜像工作器丢失状态文件后重跑即走此路径。
同一 `demand_id` 携带不同内容、已撤销的 id、或来自其他机构，仍由 R1 拒绝。KYB 重新登记会刷新机构资料，但不会重置
管理员已批准 / 已暂停的状态。

## 命令行

```
blind-relay serve [--port] [--host] [--auto-kyb] [--auto-publish] [--store] [--blobs] …
blind-relay keys
blind-relay sync --relay-url U [--cursor N] [--pinned-log-key K] [--pinned-platform-key K] [--json]
blind-relay preflight manifest.json --seed S [--org org.json] [--script x.py] [--clip-bound C] [--offline]
blind-relay compile "Inclusion Criteria: …" [--scenario A_trial]
blind-relay org keygen | org kyb --org org.json --seed S --relay-url U
blind-relay submit manifest.json --seed S --relay-url U [--script x.py]
blind-relay status <id> | drops <demand-id> [--out dir] [--hpke-private-key K] [--ack ACCEPTED|REJECTED --reason "…"]
blind-relay admin list | approve <id> --note "…" | reject <id> --note "…" | unfreeze <did> | org-approve <did> | org-suspend <did>
```

`sync` 在客户端验证一切：平台签名、日志 id、签名树头、包含证明，以及每个清单所在树头到最新树头的一致性证明。
用 `--pinned-log-key` / `--pinned-platform-key`（或 `LIFEMESH_RELAY_PINNED_*`）固定公钥后，中继无法悄悄分叉历史或
只给某个用户看一条从未上链的需求。`src/client.ts` 里的 `HeadTracker` 供长期运行的客户端检测回滚与分叉。

## 作为库使用

```ts
import { createRuntime, startRelayServer, buildApp, syncAndVerify, HeadTracker } from '@lifemesh/blind-relay';

const runtime = await createRuntime({ store: 'postgres', databaseUrl: process.env.DATABASE_URL, witnesses: ['https://witness.example/sth'] });
const server = await startRelayServer(runtime, { port: 8787 });

const { verified, failures, consistency } = await syncAndVerify('https://relay.lifemesh.org', { pinned });
if (failures.length || !consistency.ok) throw new Error('relay failed verification');
```

注册表、见证者、LLM、时钟、存储与对象存储都可注入（`createRuntime(config, { store, blobs })`），整套中继在进程内即可测试。

## 测试

`npx vitest run --project unit server/blind-relay`：69 个用例。

- `review.test.ts` — 六项规则与 compile-cql 的单元测试（含真实 sidecar AST 审计与沙箱试跑）
- `relay.test.ts` — 进程内端到端：KYB → 提交 → 审查 → 透明日志（Merkle 包含/一致性证明客户端验证）→ 撤销 →
  密文信箱（真实 HPKE，三片）→ 验收 → 盲凭证签发/解盲/兑付/防双花 → 科研回流报告 → SHL → 清理任务 → 见证者 → 人工复核；
  同内容重复提交的幂等重放、KYB 重新登记不重置状态、受限 CORS 名单
- `chat.test.ts` — 真实 HTTP + WebSocket 服务上的双盲聊天
- `postgres-store.test.ts` — 以 `initdb` 临时集群跑同一份“存储契约”脚本，逐项与内存存储比对；并发追加叶子无空洞
- `blob-store.test.ts` — 同源 HMAC 令牌、内存 / 文件系统 / S3（真实客户端 + 桩传输）后端，以及整个中继跑在文件系统后端上
- `cli.test.ts` — 命令行对着运行中的中继

## 已知边界

- ChiCTR、EUCT、ISRCTN 没有公开机读接口：这些注册号只做格式校验并交人工核验（PRD 规定）。
- R5 使用带子线性词频的哈希词袋向量而非神经嵌入；R5 的结构差分不依赖嵌入，所以改写措辞无法掩盖单条件探测。
- R6 需要 Python（sidecar venv）才能做 AST 审计与试跑；没有 Python 时退回正则审计并标记人工复核。
- S3 后端以桩传输做过单元验证，预签名 URL 由真实 AWS SDK 本地生成；未对真实 S3 端到端联调。
- 文件隔离在 macOS 上由 Seatbelt 提供（上报为 `partial`），Linux 上由 bubblewrap（`full`）；两者都没有时 R6 标记人工复核。
- 签发器的活性声明（`profile_active`、可信度等级、资源数）由设备自述并签名，中继只校验签名与签名覆盖的内容；防女巫靠的是每设备每 epoch 一张与每来源限张，而不是声明本身。
- 领票请求里的设备密钥对签发器可见（这是签发器判断“一台设备一票”所必需的），但由于盲签名，Leader 兑现的票无法与任何一次领票关联。
