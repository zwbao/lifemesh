# @lifemesh/dap-aggregator

LifeMesh 的 **DAP-09 聚合器**（PRD docs/03 §5.1、§5.3；docs/05 §1、§4.2）：一个 Leader 和一个独立 Helper，把全球开启匿名计数的设备
上报的 `Prio3Histogram` 份额安全聚合成六桶计数，再经 **OpenDP 隐私网关**（差分隐私加噪、k-匿名、年度 ε 账本）发布为 B 端可行性看板上的
估值区间。任何一方单独的数据库里都没有个体匹配位：Leader 只见到密封的密文与随机份额，Helper 只持有另一半随机份额。

与 PRD 的对应：PRD 指定 `divviup/janus` 作 Leader/Helper。本仓库用 TypeScript 按 DAP-09 实现了同一角色分工，并与官方
`@divviup/dap` 客户端逐字节互通（报告格式、HPKE 配置、AAD/INFO 全部取自该客户端）。原因与边界见「已知边界」。

## 角色

| | Leader | Helper |
| :--- | :--- | :--- |
| 部署方 | LifeMesh（与中继同集群） | **独立第三方**（高校实验室 / 隐私基金会），独立密钥与基础设施 |
| 对客户端 | `GET /hpke_config?task_id=`、`PUT /tasks/{id}/reports` | `GET /hpke_config?task_id=` |
| 兑现票据 | 验证 Privacy Pass 票据（签名、epoch、nonce 仅一次） | — |
| 每份上报持有 | 自己那份的 HPKE 密文 + Helper 那份的密文（打不开） | 自己那份，展开后只留聚合前的份额 |
| 批次结束后 | 一份聚合份额 + 已发布区间；上报逐条删除 | 一份聚合份额；逐条状态删除 |
| 隐私网关 | OpenDP 加噪 → k-匿名 → ε 账本 → `FeasibilityEstimate` | — |

两方只要不同时串谋，各自看到的都是信息论安全的随机份额；`Prio3` 的零知识证明保证只有合法的 one-hot 测量（单桶 1）才会被计入，
谎报 99999 或一票多计的客户端会在 `prep` 阶段被拒绝，两方都不折叠它。

## 一次批次的生命周期

1. **登记任务**：中继在需求发布后调用 `PUT /internal/tasks { task_id, demand_id, org_id }`（运营令牌）。Leader 生成本任务的 VDAF 验证密钥，
   并以 Helper 的运营令牌把同一任务登记到 Helper。
2. **上报**（15 分钟 = 一个 demand epoch）：客户端用官方 `@divviup/dap` 生成报告，`PUT /tasks/{id}/reports`，
   `Authorization: PrivateToken token="…"`。Leader：解析票据 → 按 `token_key_id` 找到签发器该 epoch 的公钥 → 验签 → 校验 epoch
   （上一个 epoch 的票据在边界后 2 分钟内仍接受）→ `nonce` 未花费则原子记下；重复票据返回 `429 tooManyRequests`，无效票据 `401 unauthorized`。
3. **聚合**（批次窗口关闭后，Leader 定时执行，或 `POST /internal/tasks/{id}/aggregate { batch_time }`）：
   Leader 解开自己的份额并 `prep_init` → 把 Helper 的密文连同公共份额发给 Helper（`PUT /tasks/{id}/aggregations`，步骤 `prep_init`）→
   Leader 合并双方的 prep 份额得到 prep 消息（证明失败即丢弃）→ 发 `prep_finish` 给 Helper，Helper 验证同一消息并折叠 → 双方各得一份聚合份额。
4. **发布**（`POST /internal/tasks/{id}/collect { batch_time }`，或紧随聚合自动执行）：Leader 为本次收集生成一次性收集者 HPKE 密钥，
   向 Helper 索取其聚合份额（`PUT /tasks/{id}/aggregate_shares`，Helper 校验报告数一致后用该密钥封装）→ 两份相加得到六桶原始计数 →
   **隐私网关**：ε = 0.5、Δ = 1 的离散拉普拉斯（OpenDP `make_laplace`），六桶按并行组合计 ε = 0.5，扣该机构本年度预算 →
   `N̂_high < 20` 则只返回 `below_k_threshold`，否则全部为 95% 置信区间。同一批次只发布一次：再次读取返回同一结果，不再加噪、不再扣 ε。
5. 中继的 `GET /v1/portal/demands/:id/feasibility` 读取 `GET /internal/tasks/{task_id}/collections/latest`。

## 快速开始

```bash
# 仓库根目录
npx --yes pnpm@12.30.1 install
npx --yes pnpm@12.30.1 --filter @lifemesh/dap-aggregator build

mkdir -p /tmp/lm-dap/{leader,helper}
printf '%s' "$(openssl rand -base64 32)" > /tmp/lm-dap/admin      # 运营令牌：中继持有，用于登记任务与读取发布
printf '%s' "$(openssl rand -base64 32)" > /tmp/lm-dap/peer       # Leader ↔ Helper 共享
# 同一进程跑两个角色，便于本机联调；生产请用 server/dap-deploy 分开部署
node server/dap-aggregator/dist/cli.mjs helper --port 8789 --data-dir /tmp/lm-dap/helper \
  --admin-token-file /tmp/lm-dap/admin --peer-token-file /tmp/lm-dap/peer &
node server/dap-aggregator/dist/cli.mjs leader --port 8788 --data-dir /tmp/lm-dap/leader \
  --helper-url http://127.0.0.1:8789 \
  --issuer-directory http://127.0.0.1:8787/.well-known/private-token-issuer-directory \
  --admin-token-file /tmp/lm-dap/admin --peer-token-file /tmp/lm-dap/peer \
  --python .sidecar-venv/bin/python          # 有 OpenDP 的解释器；省略则退回 TypeScript 同分布机制

# 中继侧
LIFEMESH_RELAY_DAP_LEADER_URL=http://127.0.0.1:8788 LIFEMESH_RELAY_DAP_ADMIN_TOKEN="$(cat /tmp/lm-dap/admin)" \
  node server/blind-relay/dist/cli.mjs serve --auto-kyb --auto-publish --port 8787
```

令牌只从文件或 `LIFEMESH_DAP_ADMIN_TOKEN` / `LIFEMESH_DAP_PEER_TOKEN` 读取，从不打印；未提供时进程内随机生成，内部 API 对外不可用。

## HTTP 接口

| 方法与路径 | 谁 | 作用 |
| :--- | :--- | :--- |
| `GET /hpke_config?task_id=` | 客户端 | `application/dap-hpke-config-list`：本聚合器的 HPKE 配置 |
| `PUT /tasks/:task_id/reports` | 客户端 → Leader | `application/dap-report`；兑现票据后存储 |
| `PUT /internal/tasks` | 运营 / Leader → Helper | 登记计数任务（`{ task_id, demand_id, org_id, time_precision_seconds?, verify_key? }`） |
| `GET /internal/tasks` | 运营 | 任务列表与待处理上报数 |
| `POST /internal/tasks/:id/aggregate { batch_time }` | 运营 | 对一个已关闭批次跑完整聚合子协议 |
| `POST /internal/tasks/:id/collect { batch_time }` | 运营 | 经隐私网关发布一个批次（幂等） |
| `GET /internal/tasks/:id/collections/latest` / `…/:batch_time` | 运营 | 已发布的估值区间 |
| `GET /internal/ledger` | 运营 | 年度 ε 账本与上限 |
| `POST /internal/process` | 运营 | 立即处理所有到期批次 |
| `PUT /tasks/:task_id/aggregations` | Leader → Helper | 聚合子协议：`{ batch_time, steps: [prep_init…, prep_finish…] }` |
| `PUT /tasks/:task_id/aggregate_shares` | Leader → Helper | 收集：`{ batch_time, report_count, collector }`，Helper 封装其聚合份额 |
| `GET /healthz` | 任何 | 存活与角色 |

错误一律是 DAP problem document：`{ type: "urn:ietf:params:dap:error:<type>", title, status, detail }`。
常见类型：`unauthorized`（票据 / 令牌无效）、`tooManyRequests`（票据已花）、`invalidMessage`、`outdatedConfig`、`unknownTask`、
`batchUnknown`、`batchQueriedTooManyReports` / `TooFewReports`（Helper 与 Leader 报告数不一致）、`helperUnavailable`。

## 配置（命令行）

| 参数 | 默认 | 说明 |
| :--- | :--- | :--- |
| `--role`（位置参数 `leader` / `helper`） | — | 角色 |
| `--port` | Leader 8788 / Helper 8789 | 监听端口 |
| `--data-dir` | 内存 | `aggregator.json`（0600，原子写）：HPKE 密钥、任务、票据 nonce、聚合份额、账本 |
| `--helper-url` | — | Leader：Helper 地址 |
| `--issuer-directory` | — | Leader：中继的 RFC 9578 签发目录地址 |
| `--admin-token[-file]`, `--peer-token[-file]` | 随机 | 运营令牌 / 两聚合器共享令牌 |
| `--python` | `LIFEMESH_SIDECAR_PYTHON` | 含 `opendp` 的解释器；探测失败自动退回 TypeScript 机制并在发布里标明 |
| `--annual-epsilon` | `18000` | 每机构需求簇每年可花的 ε（一条需求 15 分钟一批、全年连续发布 ≈ 17 520） |
| `--epoch-seconds` | `900` | demand epoch / 批次窗口 |
| `--process-interval-seconds` / `--no-auto-process` | `60` | Leader 定时聚合与发布 |

## 测试

```bash
npx vitest run --project unit server/dap-aggregator          # 仓库根目录；LIFEMESH_SIDECAR_PYTHON 指向 venv 时额外跑 OpenDP 路径
```

`aggregator.test.ts` 按 AC-06 走通全链路：两个真实 HTTP 节点（Leader、Helper，各自独立存储）、真实 `@divviup/dap` 客户端、真实 Blind-RSA 签发；
100 个设备（35 个匹配、65 个不匹配）+ 10 个重复投票者（5 个重放票据 → 429，5 个伪造票据 → 401，每人只能投 1 票）→ 批次关闭 →
聚合 → 发布区间；断言两方存储在批次折叠后不再有任何逐条记录，任一方的聚合份额单独看是随机向量；小于 k 的对照组被隐藏；ε 账本按机构记账；
Helper 拒绝报告数不符的收集；OpenDP 路径；文件存储持久化。客户端侧盲 RSA 为纯 JS 大数运算，110 张票据约需 30 秒。

## 已知边界与实现取舍

- **不是 Janus**：PRD 指定 `divviup/janus`。本机磁盘与工具链不适合编译 Rust 服务端，因此用 TypeScript 实现了同样两方拓扑的聚合器，并在
  *客户端*这一侧与官方 `@divviup/dap@0.9`（DAP-09）逐字节互通；Leader ↔ Helper 的消息是 JSON，采用 DAP-09 的步骤词汇（`prep_init` / `prep_finish`）
  但不是 Janus 的二进制聚合子协议，**未与 Janus 联调**。接入 Janus 时：客户端面（`hpke_config`、`reports`）可直接切到 Janus；票据兑现需放在
  Janus 前的网关；隐私网关改为消费 Janus 的收集结果。
- **VDAF 版本**：`@divviup/*@0.8` 对应 VDAF draft-08 的 `Prio3Histogram(length=6, chunk_length=1)`，Field128，`shares=2`。
- **票据兑现时机**：PRD 把 `PrivateToken` 校验写在 Leader 上传处，这里照做，并把中继的 `PUT /v1/dap/tasks/:task_id/reports` 作为同一入口的代理。
- **epoch 绑定**：签发器每个 demand epoch 换一把 RSA 密钥并公布在目录里；Leader 只接受报告所属 epoch 的票据（边界后 2 分钟宽限），
  因此一台设备对一个批次的权重恰好是 1，攒票无法放大。
- **年度 ε 预算**：PRD 只说"扣除该机构对应需求聚类簇的年度隐私预算"，未给数值；默认 18 000（≈ 一条需求全年 15 分钟一批），
  以机构为簇，可配置。六桶并行组合，每次发布计 ε = 0.5。
- **噪声来源**：Leader 通过 `--python` 调用 OpenDP 的离散拉普拉斯（`make_laplace`，i64，尺度 1/ε）；没有 OpenDP 时用同分布的 TypeScript 机制，
  发布结果里的 `mechanism` 与 `privacy_guarantee.protocol` 会如实区分。
- **一个 Leader 一份存储**：票据 nonce 与 ε 账本以 Leader 的单文件为准（Helm 部署用 `Recreate` 策略、副本数 1）；多副本需要外置存储。
- **存储**：内存（测试）与单文件 JSON（节点）；PostgreSQL 版本未实现。
