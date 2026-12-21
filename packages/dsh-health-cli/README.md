# @lifemesh/dsh-health-cli

LifeMesh 的**命令行**（PRD docs/PRD-Master §4.2）：`dsh health <command…>`。一个包，两种跑法，同一张命令表。

| 跑法 | 怎么做 | 什么时候用 |
| :-- | :-- | :-- |
| **独立可执行文件** `dsh-health <command…>` | `packages/dsh-health-cli/src/dsh-health.ts`（shebang，Node 直接运行）。在一个裸 Cordis `Context` 上自己拉起整套插件（没有 dsh 宿主、没有 Web 服务器），跑完一条命令就退出 | 脚本、定时任务、没装 dsh 的机器；测试里注入内存密钥库 |
| **dsh 应用内** `dsh --profile lifemesh-cli health <command…>` | 用 [`profiles/lifemesh-cli.patch.yml`](../../profiles/lifemesh-cli.patch.yml) 把本包的 `startup` 插件装进 one-shot（headless）profile。命令直接跑在进程里已加载的服务上——同一个保险库、同一道防火墙 | 已经在用 dsh；需要 `copilot` 真的走一次 agent 回合 |

两者读同一个保险库：`LIFEMESH_DATA_DIR`，否则 `<DSH_HOME>/lifemesh`（独立模式再否则 `~/.dsh/lifemesh`，可用 `--data-dir <path>` 覆盖）。

## 安装与启用

```sh
# 独立模式：从仓库直接跑，或把 bin 链接进 PATH
node packages/dsh-health-cli/src/dsh-health.ts --version
ln -s "$PWD/packages/dsh-health-cli/src/dsh-health.ts" /usr/local/bin/dsh-health

# dsh 应用内：建一个 one-shot profile，装上套件与本包，覆盖补丁
dsh --profile lifemesh-cli --from-default-profile headless
dsh plugin --profile lifemesh-cli add @lifemesh/dsh-health-suite @lifemesh/dsh-health-cli
cp profiles/lifemesh-cli.patch.yml "$DSH_HOME/profiles/lifemesh-cli/cordis.patch.yml"
dsh --profile lifemesh-cli health --help
```

> 两个 LifeMesh 包目前都是 `private: true`、依赖写作 `workspace:*`，还没有发布到 npm；从本仓库用 `pnpm link` 或符号链接接入（`scripts/dsh-isolated.mjs` 就是这么做的）。

## 命令表

口令与助记词**永远不走参数列表**：没有终端时用 `--passphrase-stdin` / `--passphrase-file`（助记词同理 `--mnemonic-stdin` / `--mnemonic-file`）；有终端时无回显提示。`--json` 在 stdout 输出**恰好一个** JSON 文档（用法错误也是），其余信息走 stderr。

| 组 | 命令 |
| :-- | :-- |
| **保险库** | `status` · `init [--keychain]` · `unlock [--mnemonic]` · `lock` · `passphrase [--reset]` · `mnemonic reveal\|verify` · `backup export <dest>` · `backup peek` · `backup restore <src> --mnemonic` · `audit list [--limit]` · `audit verify` |
| **档案** | `profile list` · `profile create <name>` · `profile switch <id>` · `profile show` · `profile update` |
| **导入** | `ingest <path>… [--type auto\|pdf\|vcf\|cram\|fastq\|h5ad\|mzml\|apple-health] [--tier auto] [--no-wait] [--index-timeout <min>]` · `ingest index <dataset_id\|all> [--timeout <min>]` · `ingest jobs` · `ingest review list\|show\|commit\|discard` · `ingest smart-on-fhir <issuer>` |
| **查询** | `query --fhir-type Observation --loinc 4548-4` · `query --gene EGFR` · `query --region chr7:55019017-55211628 [--indexed] [--clinvar-only] [--min-depth <n>]` · `query --wearable <metric> [--daily]` · `query --search "<text>"` · `query --datasets` |
| **助理** | `copilot "<prompt>"`（`--json` `--profile` `--quiet` `--help` 等驼峰 flag 见 `help copilot`） |
| **自主科研** | `research run ./research.md --budget-mins 30 --max-iters 20` · `research run --preset <name>` · `research status\|abort\|list\|report\|log` · `research radar sync` · `research template [preset] [--out]` · `research nof1 create\|evaluate\|list` |
| **需求网络** | `match sync` · `match run [--profile all]` · `match inspect <demand_id>` · `match opportunities` · `match dismiss` · `match demands` · `match verify-log` |
| **策略** | `policy show` · `policy print` · `policy set ./policy.yaml` · `policy verify` |
| **同意** | `consent preview` · `consent approve [--preview] [--genomic-risk-confirm]` · `consent list` · `consent revoke` · `consent kill-all` · `consent status` · `consent resume` |
| **就医分享** | `share shl create --profile self --expires 24h [--no-passcode] [--label] [--no-qr]` · `share shl show` · `share shl revoke` |
| **钱包** | `wallet balance` · `wallet vouchers` · `wallet redeem --type fiat\|llm_credits\|donation --target <…>` |

每个命令都接受：`--json` · `--yes`（非交互运行时对确认答是）· `--profile <id\|name\|self>` · `--passphrase-stdin` / `--passphrase-file`。`dsh health help <命令>` 给出单个命令的用法与全部 flag。

### 变异文件与索引

VCF / BCF 存入后在**后台**建索引（加密 TileDB + 高价值变异索引），一个 100 GB 的文件不能卡住导入它的调用方；但一条命令就是一个进程，所以 `ingest` 会等索引建好（默认最多 30 分钟，`--index-timeout`），Ctrl-C 或崩溃留下的半成品用 `ingest index <dataset_id>` 续建——它也会接手一个失败或被遗弃的 `indexing` 状态，对已就绪的数据集立即返回。`--no-wait` 则存完就返回。

`query --region` 不解密整份文件，按坐标流式切出变异，头部里的样本名与机器路径被剥掉；`--region --indexed` / `--gene` 读高价值变异索引（PGx、ACMG SF、ClinVar 显著位点）。两者都把每个变异映射成 **FHIR R4 Genomics Observation**（LOINC 69548-6，Genomics Reporting `variant` profile：参考序列、起止、参考/替代等位基因、等位基因状态、读深、基因、HGVS），`--json` 的 `observations` 字段携带全部资源。
## 从零走一遍

```sh
dsh health init                                   # 终端里：设口令 → 抄 24 词 → 当场输入 3 个位置的单词
dsh health profile create "Alice"
dsh health ingest ./labs.pdf --type pdf
dsh health ingest ./wearable.zip --type apple-health
dsh health query --loinc 4548-4 --from 2023-01-01
dsh health research run ./research.md --budget-mins 30 --max-iters 20
dsh health match sync && dsh health match run --profile all
dsh health consent preview <demand_id>
dsh health share shl create --profile self --expires 24h
```

没有终端时（CI、脚本），口令从 stdin 来，校验用整条助记词完成：

```sh
printf '%s\n' "$PASSPHRASE" | dsh health init --passphrase-stdin --json
# … 记下输出里的 mnemonic24Words（只会出现这一次）
printf '%s\n%s\n' "$PASSPHRASE" "$MNEMONIC24" \
  | dsh health mnemonic verify --passphrase-stdin --mnemonic-stdin
printf '%s\n' "$PASSPHRASE" | dsh health profile create Alice --passphrase-stdin
```

## 退出码

| 码 | 含义 |
| :-- | :-- |
| 0 | 成功 |
| 1 | 失败（服务错误、网络不可达、被策略拒绝……） |
| 2 | 用法错误（未知命令、缺参数、flag 不合法） |
| 3 | 保险库锁定，且没有地方读口令 |
| 4 | 保险库未初始化（`dsh health init`） |
| 5 | 敏感操作需要再次输入口令（`--passphrase-stdin`，或重新 `unlock`） |
| 6 | 用户在确认处答了「否」 |
| 7 | 没有可做的事（例如 `research run` 时已有同任务的运行） |

`status` 在未初始化 / 锁定时也返回 0：它只报告状态。`--json` 的错误形如 `{"error":{"message":…,"exitCode":…,"kind":"usage"|"failure"}}`。

## `copilot` 的两种路径

- **dsh 应用内**（`dsh --profile lifemesh-cli health copilot "<问题>"`）：`startup` 插件解锁保险库，把问题（加上健康助理的指令前缀）交给 dsh 自带的 one-shot driver（`@deepseek-ai/dsh-headless`，由 `startup` 作为子插件挂载）。回答是一次真实的 agent 回合：健康工具、Copilot 规则、Presidio 隐私防火墙、非 SaMD 守卫。没有凭据时 driver 自己报 `MISSING_CREDENTIAL`，退出码 1。
- **独立模式**（`dsh-health copilot "<问题>"`）：自己不做 agent，转而 `spawn` 上面那条 `dsh --profile lifemesh-cli …`；找不到 `dsh` 或 profile 时给出说明并退出 1。

dsh 的 one-shot profile 为什么要替换两行（`headless-startup`、`headless-runner`）：dsh 启动时会审计插件树，任何一行停在「等服务」状态都算启动失败并拆掉整棵树；而 stock driver 等的 `headlessStartup` 任务，`health` 命令永远不会产生，`copilot` 也要等保险库打开之后才有。于是两行都禁用，由 `startup` 插件在有任务时自己挂载 driver（见 `startup.ts` 顶部注释）。

## 已知限制

- 每条命令是一个新进程，保险库每次都从锁定开始：需要开门的命令都要带 `--passphrase-stdin`（或 `--passphrase-file`）。dsh 应用内也一样。
- `research run` 在前台运行直到结束；Ctrl-C 把运行归档为 aborted（`research abort` 只对本进程内的运行有意义）。
- `share shl create` 与 `consent approve` 需要中继（`LIFEMESH_RELAY_URL`）在线；中继不可达时退出 1，不会发出任何东西。
- `copilot` 在 dsh 应用内需要 profile 里配好模型与凭据；独立模式只负责转交。
- 组学查询（VCF / CRAM / h5ad…）由 Python sidecar 执行，第一次调用时按需启动；`LIFEMESH_SIDECAR_PYTHON` 可指定解释器。

## 测试

`tests/acceptance/lifemesh.acceptance.test.ts`：按 docs/PRD-Master §7 的 AC-01 ~ AC-08 各走一遍（真实 sidecar、本进程盲中继与 DAP、回环抓包的“远程 API”），`pnpm test:acceptance`。

`src/cli.test.ts`：27 个用例，覆盖命令表、从 `init` 到审计的完整旅程、每类命令的 flag 与 JSON 输出、`startup` 插件（含「套件稍后才就绪」「插件被 Cordis 重新激活」两种时序）、原生 Node 下直接运行可执行文件。
