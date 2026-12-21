# @lifemesh/dsh-health-matcher

LifeMesh 的**需求匹配插件**（PRD docs/03 §3–§4）：在用户设备本地完成「策略守门 → 零 Token 硬筛选 → 模型语义精筛 →
确定性打分」的全过程。中继只负责把签名的需求送到本机；用户是否符合、是否参与、是否提醒，全部由本机决定，中继对每一次
评估都零知识。

它是 DeepSeek Harness（dsh / Cordis 微内核）的一个插件，依赖 `healthVault`（解锁后的本地保险库）与 `healthOmics`
（组学探针），向宿主提供 `healthMatcher` 服务、8 个工具、一段系统提示词和一组 JSON 路由。

## 一次评估经过什么

| 步骤 | 做什么 | 代价 |
| :--- | :--- | :--- |
| **同步** | 从盲中继按页拉取需求清单，在本地逐条验证平台签名、签名树头、Merkle 包含证明，以及「发布时所在树头 → 最新树头」的一致性证明；公钥首次见到即固定（TOFU），游标落盘 | 无模型调用 |
| **策略守门** | 读取用户自己的 `policy.yaml`（严格校验，拼错的键是错误而不是默认值），按固定顺序判定是否允许这条需求进入本档案 | 无模型调用 |
| **Stage 1** | 把档案的 FHIR 资源组成内存 Bundle，用原生 JS 引擎 `cql-execution` + `cql-exec-fhir` 执行 `stage1_cql_elm`；再跑本地组学探针；数据可信度等级不足直接剪枝 | 无模型调用，单条 500 ms 熔断 |
| **Stage 2** | 只对 Stage 1 为 `PASS` / `INDETERMINATE` 的候选，按条款召回相关病历摘录，交给 dsh 当前选中的模型逐条判定并引用证据；没有模型时退回词面匹配 | 每候选一次模型调用 |
| **打分** | 模型只给出每条条款的判定与置信度；整条需求的结论由算术公式得出，同样的证据永远得到同样的结论 | 无 |
| **匿名计数** | 评估结果（包括不匹配）在用户允许时经 `healthPrivacy` 走 Privacy Pass + Prio3/DAP 聚合，只用于中继可行性看板 | 无 |

### 策略守门人的判定顺序

`sync_enabled` → 是否要求已验证的透明日志 → 是否过期 → 场景是否允许 → 机构是否被拉黑 → 机构 KYB 可信等级
（A+ > A > B）→ 组学导出模式 → 激励下限（纯科研 B_rwd / C_longitudinal / D_compute 低于下限静默忽略；
`always_allow_zero_pay_clinical_trials` 为真时零补贴的临床试验不受此限）。任何一条拒绝都会附上**是哪一行策略**拒绝的。
未开启 `allowDemandMatching` 的档案不存储任何匹配结果。

### 评分与状态（docs/03 §4.2）

`S = (Σ w·c 满足的条款 + 0.5·Σ w 未知条款) / Σ w 全部条款`，其中排除条款在 `NOT_MET` 时视为满足。

- **NO_MATCH**：某条强制条款被高置信度（≥ 0.75）判定为命中排除 / 未满足纳入；或分数不达标。
- **HIGH_MATCH**：分数 ≥ 0.80 且所有强制纳入条款均为 `MET`。
- **PARTIAL_MATCH_ACTIONABLE**：分数 ≥ 0.60，且 `UNKNOWN_MISSING_TEST` 不超过 2 条——附 `missing_action_hint`，提示补做哪项检查。

### 同步的信任模型

- 中继公钥在第一次成功同步时写入 `<数据目录>/matcher.json`（0600，原子写）。之后公钥变化、树头回退、同大小树头根哈希不同
  （分叉）、一致性证明失败、清单证明无法验证，整次同步被拒绝，**不落任何一条需求**，并给出 `key_change` / `head_rewound` /
  `head_forked` / `bad_consistency` / `bad_head_signature` / `manifest_proof_invalid` 等错误码。
- 可配置只读见证者（witness）：把它们的签名树头与中继的最新树头比较——落后但能链上是一致的；根哈希不同或领先则报告
  「疑似分叉 / 中继可能隐瞒了 N 条需求」。
- 被撤销的需求在下一次同步时连同其匹配结果一起删除。

## `policy.yaml`

位置：`<数据目录>/policy.yaml`（默认 `~/.dsh/lifemesh/`，可用 `LIFEMESH_DATA_DIR` 改）。这就是 PRD docs/03 §3 的文档，逐字可用：

```yaml
policy_version: "1.0"
global_defaults:
  sync_enabled: true
  sync_interval_minutes: 360
  participate_in_anonymous_counting: true
  require_verified_transparency_log: true
  min_org_trust_grade: "A"                  # 允许: A+ | A | B
  allowed_scenarios:
    A_trial: true
    B_rwd: true
    C_longitudinal: true
    D_compute: true
  blocked_org_ids: []                       # 用户可手动拉黑任意机构 DID
  blocked_omics_export_modes:
    - "full_raw_omics_explicit"             # 默认禁止任何需求索要全量原始基因，只允许最小基因切片
  min_economic_incentive_usd:
    B_rwd: 20                               # 低于 $20 的纯科研数据集需求自动静默忽略
    C_longitudinal: 50
    D_compute: 5
  always_allow_zero_pay_clinical_trials: true
  quiet_hours_local: "22:30-08:00"
  max_notifications_per_day: 3

profile_overrides:
  parent_father:                            # 键可以匹配档案 id、显示名、名称 slug、relationship、relation_slug 或 profile_slug
    allowed_scenarios: { A_trial: true, B_rwd: false, C_longitudinal: false, D_compute: false }
    min_org_trust_grade: "A"
    preferred_match_score_threshold: 0.70
  self:
    min_economic_incentive_usd: { B_rwd: 50 }
```

- 文件严格校验：未知键、类型错误、`HH:MM-HH:MM` 格式不对都会被拒绝，并列出全部问题。**策略文件无效时评估整体停止**
  （`policyProblem` 非空，`health_match_run` 拒绝执行），而不是退回宽松默认值；上一次有效的策略继续生效。
- `health_policy_set` 写入前先校验；`health_policy_verify_log` 用固定的公钥复核当前日志。

## 工具

| 工具 | 作用 |
| :--- | :--- |
| `health_match_sync` | 拉取并验证需求；返回新增数、验证通过数、被拒的无效证明数、因撤销而删除数 |
| `health_match_run` | 对所有开启匹配的档案执行两阶段筛选；返回评估数、按状态计数、每条的分数与耗时 |
| `health_match_inspect` | 某条需求的完整视图：验证结果、策略判定及理由、Stage 1 逐条复现、Stage 2 逐条证据 |
| `health_policy_show` | 当前生效的策略（含对某档案生效的覆写键）与文件问题 |
| `health_policy_set` | 校验并替换 `policy.yaml` |
| `health_policy_verify_log` | 见证者比对与日志验证 |
| `health_opportunities` | 机会卡片（分数、状态、逐条证据、是否此刻可提醒） |
| `health_dismiss_opportunity` | 对某档案忽略一条机会，除非重新评估 |

保险库锁定时所有工具以 `vault_locked` 失败。

## JSON 路由

均挂在 dsh 的 Web 服务器上，受宿主的连接校验保护；供 `dsh-health-ui` 的「机会」工作区使用。

| 路由 | 方法 | 作用 |
| :--- | :--- | :--- |
| `/api/lifemesh/match/status` | GET | 中继地址、是否解锁、策略问题、是否有模型、固定的公钥 |
| `/api/lifemesh/match/sync` | POST | 同步 |
| `/api/lifemesh/match/run` | POST | 执行筛选（可指定 `profile_id`、`force`） |
| `/api/lifemesh/match/opportunities` | GET | 机会卡片 |
| `/api/lifemesh/match/notify` | POST | 标记已提醒（消耗当日预算） |
| `/api/lifemesh/match/dismiss` | POST | 忽略一条机会 |
| `/api/lifemesh/match/demand` | GET | 单条需求详情 |
| `/api/lifemesh/match/demands` | GET | 已同步的需求 |
| `/api/lifemesh/match/policy` | GET / PUT | 读取 / 替换策略 |
| `/api/lifemesh/match/verify-log` | GET | 复核日志与见证者 |

预期内的拒绝带明确状态码：锁定 `423 vault_locked`、策略无效 `422 invalid_policy`、中继信任失败 `502 relay_<code>`、
未知需求 `404`；其它异常一律 `500 internal_error` 且不泄露内部信息。

## 配置

| 字段 | 默认 | 说明 |
| :--- | :--- | :--- |
| `relayUrl` | `https://relay.lifemesh.org` | 中继地址；`LIFEMESH_RELAY_URL` 优先 |
| `witnessUrls` | `[]` | 见证者；`LIFEMESH_RELAY_WITNESSES`（逗号分隔）优先 |
| `autoSync` | `true` | 后台按策略的 `sync_interval_minutes` 同步（启动 5 秒后首次） |
| `autoEvaluate` | `true` | 同步后立即评估 |
| `useHostModel` | `true` | Stage 2 使用 dsh 当前选中的模型；关闭则只用词面匹配 |
| `stage1TimeoutMs` | `500` | 单条需求的 Stage 1 熔断（docs/05 §6） |
| `maxStage2PerRun` | `20` | 每轮最多模型评估的需求数，防止首次同步大量需求时 Token 失控；剩余的在下一轮继续 |

## 测试

```bash
# 仓库根目录
npx vitest run --project unit packages/dsh-health-matcher
```

- `cql.test.ts`：真实 `cql-execution` 引擎上的 Stage 1——PASS / FAIL / INDETERMINATE 的语义、排除条款、文字条件、编码条件的 OR、
  只知出生年份时的区间、熔断与恢复、拒绝未知节点类型与未定义编码系统、100 条需求 < 2 秒。
- `policy.test.ts` / `scoring.test.ts`：策略 DSL 与评分公式，包括 PRD 的用户旅程样例。
- `stage2.test.ts`：摘录压缩不泄露标识符、JSON 契约解析、证据归因的降级规则、无模型时的词面回退。
- `service.test.ts`：真实保险库 + 进程内中继的端到端——同步验证、固定公钥、评估、计数钩子、撤销、见证者、通知预算。
- `host.test.ts`：在真实 Cordis `Context` + `SystemPrompt` + `ToolRuntime` 上加载插件，对着监听 localhost 的中继驱动工具与路由。

## 已知边界与实现取舍

- **引擎**：`cql-execution@3.3.2` / `cql-exec-fhir@2.2.0` 是纯 JS 的 ELM 执行器。编译器（core `util/elm.ts`）为此版本生成标准 ELM：
  编码条件用带 `codes` 的 `Retrieve`（`List` 节点，而非翻译器的 `ToList`——后者在 3.3.2 里会被双重包装）；文字条件比较 `code.text`；
  纳入条件之间是 OR（保召回，Stage 2 再逐条判）。本插件只执行 ELM，不执行 CQL 文本。
- **三态**：引擎的 `null`（CQL 的 unknown）按「需要正面证据」的规则解释——纳入条款为 `INDETERMINATE`（如从未测过的化验、单位不符、
  缺出生日期），排除条款未命中即为 `PASS`。只知出生年份时按 1 月 1 日 / 12 月 31 日夹逼，跨界则 `INDETERMINATE`。
- **熔断**：Stage 1 在独立工作线程里执行，500 ms 后终止线程并重建；库的大小（节点数、深度）与节点类型（必须是引擎认识的）都先检查。
- **Stage 2 的证据约束**：模型引用的摘录 id 不存在、引文在摘录里找不到、或 `MET` 没有任何依据，都会被降级为
  `UNKNOWN_AMBIGUOUS`（词面相近的引文最多 0.9）。年龄与性别没有自己的摘录，以 Stage 1 算出的事实作为可引用来源。
- **词面回退**：没有模型（或模型失败、答非所问）时，只能把 Stage 1 已确认的事实与摘录按词面匹配——纳入条款最多 0.6 置信度并标注
  「未经语义模型确认」，排除条款永不据此确认。
- **保险库中 Patient 资源**：档案若没有 FHIR `Patient` 资源，Stage 1 用档案的性别与出生年份合成一个。
