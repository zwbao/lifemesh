# @lifemesh/trial-mirror-worker

LifeMesh 的**公共试验镜像工作器**（PRD docs/03 §2.2）。它每日增量拉取 ClinicalTrials.gov API v2 中有更新的
试验记录，把仍在招募的试验编译成 Demand Manifest（`org_type = public_trial_mirror`，不提供任何报酬），
用镜像机构的 did:key 签名后提交给盲中继——与任何机构的需求走**完全相同**的 R1–R6 风控；停止招募的试验
其需求被撤销。镜像不接触任何用户数据。

## 做了什么

| 步骤 | 细节 |
| :--- | :--- |
| 增量游标 | `AREA[LastUpdatePostDate]RANGE[<上次游标>,MAX]`，按更新时间升序分页；游标写进状态文件，崩溃不丢 |
| 确定性编译 | 同一注册库记录总是编译出同一份 manifest；`demand_id = dmd_<年份>_<NCT>_<记录更新日哈希前 8 位>`，记录一变就是一个新 id |
| 可核验来源 | `publisher.registry_id = NCT`（R1 在线复核招募状态）；`ethics_attestation.dua_sha256 = SHA-256(规范化的 protocolSection)` |
| 两阶段条件 | 第一阶段：注册库结构化的年龄 / 性别字段优先，文本只补缺；第二阶段：注册库自己的纳入 / 排除句子，逐句编号 |
| 站点 | 注册库站点 → ISO 3166-1 国家码；无站点的试验为 `fully_remote_global` |
| 状态机 | 发布 → 未变化 → 记录更新（发布新 id、撤销旧 id）→ 停止招募（撤销）→ 新版本被中继拒绝或无法编译（撤销旧版本，绝不下线旧版本后留下空档） |
| 幂等重放 | 状态文件丢失后重新运行，内容完全相同的 manifest 会被中继识别为重放（`idempotent: true`，不新增叶子），记入 `reconciled` |

中继对镜像的两处特例（docs/03 §2.2）：R1 不比对申办方名称（按注册号核对），R5 的相似度额度不适用——镜像按千条发布公共试验，不探测任何人。其余规则（KYB、签名、注册库在线状态、R3 去 singling-out、schema）一视同仁。

## 快速开始

```bash
# 在仓库根目录
npx --yes pnpm@12.30.1 install --offline
npx --yes pnpm@12.30.1 --filter @lifemesh/trial-mirror-worker build   # tsdown → dist/cli.mjs

# 看一条注册库记录会被编译成什么（离线，用本地 JSON）
node server/trial-mirror-worker/dist/cli.mjs compile NCT07931703 --from-file server/trial-mirror-worker/src/fixtures/NCT07931703.json \
  --seed "$LIFEMESH_MIRROR_SEED"

# 一次增量扫描（开发中继）
export LIFEMESH_MIRROR_SEED=$(head -c 32 /dev/urandom | basenc --base64url | tr -d '=')          # 镜像机构的 Ed25519 种子
export LIFEMESH_MIRROR_HPKE_PRIVATE_KEY=$(head -c 32 /dev/urandom | basenc --base64url | tr -d '=') # 投递给镜像的 drop 所用的 X25519 私钥
node server/trial-mirror-worker/dist/cli.mjs run --since 2026-12-13 \
  --relay-url http://127.0.0.1:8787 --state /var/lib/lifemesh/mirror-state.json

# 每天一次
node server/trial-mirror-worker/dist/cli.mjs serve --interval-hours 24 --relay-url https://relay.lifemesh.org
```

先试不签名的 `--dry-run`：只编译并输出报告，不调用中继、不写状态文件。

**生产必须固定两把钥匙**：`LIFEMESH_MIRROR_SEED`（did:key 的来源，KYB 登记的就是它）和
`LIFEMESH_MIRROR_HPKE_PRIVATE_KEY`。未配置私钥时每次进程启动生成临时密钥并打出 `ephemeral_hpke_key` 警告——
重启前收到的 drop 将无法解密，而且丢失状态文件后的重放会被判为内容不同而遭拒。

| 环境变量 / 参数 | 默认 | 说明 |
| :--- | :--- | :--- |
| `LIFEMESH_MIRROR_RELAY_URL` / `--relay-url` | 必填 | 中继基址 |
| `LIFEMESH_MIRROR_SEED` / `--seed` | 必填 | 32 字节 Ed25519 种子（base64url） |
| `LIFEMESH_MIRROR_HPKE_PRIVATE_KEY` / `--hpke-private-key` | 临时生成 | 32 字节 X25519 私钥（base64url），公钥由它推导 |
| `LIFEMESH_MIRROR_STATE_FILE` / `--state` | `./mirror-state.json` | 游标与每个 NCT 已发布的需求 id |
| `LIFEMESH_MIRROR_ORG_NAME` | `LifeMesh Public Trial Mirror` | KYB 登记的机构名 |
| `LIFEMESH_MIRROR_KYB_GRADE` | `B` | `A+` / `A` / `B` |
| `LIFEMESH_MIRROR_CTGOV_URL` | `https://clinicaltrials.gov/api/v2` | 注册库基址（测试可替换） |
| `LIFEMESH_MIRROR_COMPILER` | `local` | `relay`：向中继的 `compile-cql`（可带 LLM 精修）取第二阶段条件与组学探针；中继不可用时回退本地 |
| `--since` | 状态文件里的游标，否则 7 天前 | 增量窗口起点（含） |
| `--max-pages` | `50` | 单次运行最多拉取的页数 |

## 命令

```bash
lifemesh-trial-mirror run [--since YYYY-MM-DD] [--dry-run] [--max-pages N]   # 一次扫描，报告以 JSON 打到 stdout，事件打到 stderr
lifemesh-trial-mirror serve [--interval-hours 24]                            # 先跑一次，然后按间隔重复；SIGTERM 等待在途运行结束
lifemesh-trial-mirror compile <NCTID> [--from-file study.json]               # 打印编译结果（registry / analysis / manifest）
lifemesh-trial-mirror status                                                  # 游标与已跟踪需求的概况
```

`run` 的退出码：`0` 正常；`1` 有记录被中继拒绝（或运行失败）；`2` 用法错误。报告字段：
`published`（首次发布）、`updated`（注册库记录变更，旧需求已撤销）、`reconciled`（中继已有同一需求，重新接上）、
`revoked`（本次撤销了需求的 NCT）、`unchanged`、`skipped`（未招募 / 无法编译，附原因）、`rejected`（中继的拒绝原因）。

## 作为库使用

```ts
import { TrialMirrorWorker, compileTrial, CtGovStudyClient } from '@lifemesh/trial-mirror-worker';

const worker = new TrialMirrorWorker({
  relayUrl: 'https://relay.lifemesh.org',
  identity: { did, seed },              // did 必须由 seed 推导，否则构造时抛错
  orgName: 'LifeMesh Public Trial Mirror',
  hpkePrivateKey,                       // base64url
  statePath: '/var/lib/lifemesh/mirror-state.json',
  ctgov: { fetchImpl },                 // 可注入：测试用录制好的注册库应答
});
const report = await worker.runOnce();
const stop = worker.start(24 * 3_600_000);   // 稍后 await stop()
```

## 测试

```bash
npx vitest run --project unit server/trial-mirror-worker     # 22 个测试
```

`src/fixtures/` 是 2026-12 从 ClinicalTrials.gov API v2 录制的真实应答（3 条招募中、1 条已终止、两页搜索结果），
只作为数据读取。测试用进程内的真实中继（`createRuntime` + `startRelayServer`）加一个内存版注册库
（`src/test-registry.ts`，同时为工作器的搜索与中继 R1 的在线查询提供应答），覆盖完整状态机、dry-run、
被拒绝 / 无法编译时的旧版本撤销、状态文件丢失后的幂等重放，以及"配置的 HPKE 私钥确实能打开投递给已发布需求的 drop"。

## 已知边界

- 只覆盖 ClinicalTrials.gov。ChiCTR 与欧盟注册库没有公开机读接口（PRD 已注明），由人工复核路径处理。
- 注册库的年龄 / 性别结构化字段可信、优先；文本分析（词典驱动、无模型）只补缺，识别不了的条件进入 `unparsed` 并留在第二阶段句子里。
- ClinicalTrials.gov 的 `LastUpdatePostDate` 是美东日期，游标按 UTC 日期推进；窗口上界不设限且起点含当日，所以午夜附近不会漏记录，只可能多扫一次。
- 重放判定比较的是 manifest 内容指纹（忽略时间戳、平台签名与透明日志证明）。撤销过的 id 不会被复活：注册库任何改动都会产生新的记录更新日，从而是新 id。
