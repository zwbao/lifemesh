# @lifemesh/dsh-health-privacy

LifeMesh 的**隐私交换插件**（PRD docs/03 §5、docs/04）：匹配命中之后，数据如何离开设备——或者不离设备——都由这个插件在本地决定。
它实现 docs/05 §2 的 `healthPrivacy` 服务，向宿主提供 16 个工具、一段系统提示词、一组 JSON 路由和一个 SSE 流。

它负责四件事：

1. **匿名计数**（docs/03 §5）：匹配器每评估一条需求，这里就把它变成一份加密、分片的六桶上报，经 Privacy Pass 票据 + DAP 交给两个互不串谋的聚合器。
   任何一方都学不到"谁、匹配了什么"，网络只得到可行性区间。
2. **五大授权场景的状态机**（docs/04 §1）：A 临床试验转介、B 回顾性科研、C 纵向随访、D Compute-to-Data、E 就医分享。
3. **所见即所传**（docs/04 §2–§4）：本地脱敏预览、签名 eConsent、HPKE 混合信封、经盲中继投递；中继零密钥、零明文。
4. **结算与反哺**（docs/04 §6）：Chaumian 盲化凭证钱包、科研报告双盲回流，以及任意时刻的 **Kill Switch**。

它是 DeepSeek Harness（dsh / Cordis 微内核）的一个插件，依赖 `healthVault`、`healthOmics`，以及 dsh-health-copilot 提供的
`healthFirewall`（Safe Harbor + Presidio 去标识）；有 `healthSidecar` 时使用其 OpenDP。

## 数据离开设备前的四道闸

任何一次外发都必须同时通过：

| 闸 | 做什么 | 不通过时 |
| :--- | :--- | :--- |
| 策略 | 重读 `policy.yaml`：场景、机构黑名单、组学导出模式（`full_raw_omics_explicit` 默认禁止） | `blocked_by_local_policy` |
| 预览 | 生成 `exactPayloadJson`——将被密封的字节本身；只有用户看过的那份才能被执行，预览 30 分钟过期 | `preview_expired` / `preview_mismatch` |
| 口令 | 外发前必须在界面或 CLI 用口令/生物识别打开确认窗口（5 分钟）；模型与工具拿不到口令 | `sensitive_reauth_required`（HTTP 401） |
| 断流 | Kill Switch 拉下后，一切外发（投递、SHL、聊天、计数、订阅续推）暂停，直到用户显式恢复 | `outbound_paused` |

## 五个场景

| 场景 | 用户看到 | 实际发出 | 吊销 |
| :--- | :--- | :--- | :--- |
| **A 临床试验** | 机会详情 → 「匿名咨询 CRC」→「提交预筛病历并联系试验中心」 | 阶段 1：双盲端到端加密聊天室；阶段 2：患者主动生成的 SMART Health Link（14 天、6 位口令、最多 5 次读取），可附自愿提供的联系方式与目标基因变异报告 | `DELETE /v1/shl/{id}`，链接立即 `410 Gone` |
| **B 回顾性科研** | 脱敏摘要 + 完整明文 + VCF 切片明文 + eConsent | HPKE 信封一次性投递到中继密文信箱（48 小时阅后即焚），随附盲化凭证承诺 | 匿名终止回执 `DELETE /v1/dropbox/{id}` |
| **C 纵向随访** | 字段白名单、同步周期、总有效期、里程碑收益 | 签署一次，按周期推送增量包：**同一研究伪匿名 ID、同一下日期偏移** | 同上，并删除定时续推 |
| **D Compute-to-Data** | 脚本审计结果 + 加噪后的几行统计数字 | 原始记录 100% 不出设备：脚本在零出网沙箱里跑在脱敏视图上，只有用户确认过的加噪结果被密封发送 | 同上 |
| **E 就医分享** | 勾选病历、化验趋势 → 二维码 | 24 小时（默认）、6 位口令、最多 3 次读取的 SMART Health Link；医生用浏览器即可阅读 | 同 A |

全量原始组学（`full_raw_omics_explicit`）需要用户先在 `policy.yaml` 放行，再在授权时键入 `I UNDERSTAND GENOMIC RISK`。

## 本地脱敏流水线（docs/04 §2）

在场景 B/C 的数据被打包、以及场景 D 的只读视图被建立之前，确定性执行：

1. **FHIR Safe Harbor**（经 `healthFirewall.deidentifyBundle`）：只取需求声明的资源类型且达到其 `min_provenance_tier` 的记录；
   剥离姓名、证件、联系方式、照片、机构名、住址细节；每个授权一个随机 Δd ∈ [−180, +180] 天，全部临床日期同向平移
   （相对间隔保留）；年龄 > 89 归为 90+；所有自由文本经 Presidio 清洗并在预览里高亮。
2. **组学最小切片**：按 `omics_slice_spec.regions_grch38` 精确提取；VCF 头重写——只保留 fileformat、contig、FILTER 与
   DP / AF / GT / GQ 的定义，剔除命令行、来源、日期、read group、测序中心与一切路径；每条记录只留 DP / GQ / AF；
   样本列统一改名为研究伪匿名别名 `SM_xxxxxxxx`（`cleanVcfForStudy`）。
3. **穿戴字段白名单**：只取 `wearable_metrics` 声明的指标，日聚合，日期同样平移，设备标识丢弃。

**StudyPseudonym** = `psn_` + HMAC-SHA256(ProfileDEK, demand_id ‖ salt) 的前 32 位十六进制：两个研究机构交换数据表也无法把同一人关联起来。
预览结果里的 `redactionEngine` 如实标明自由文本是经 `presidio` 还是 `local-detectors`（sidecar 未运行时）；后者会在摘要里给出醒目提示，
请逐条复核高亮位置。

## eConsent（docs/04 §3）

```json
{ "econsent_version": "1.0.0", "grant_id": "gnt_…", "demand_id": "dmd_…", "demand_merkle_leaf_index": 18492,
  "study_pseudonym": "psn_…", "scenario_type": "B_rwd",
  "consented_scope": { "fhir_resource_count": 14, "omics_slice_mode": "targeted_vcf_regions", "deidentification_preset": "hipaa_safe_harbor", "retention_days": 90 },
  "dua_sha256_accepted": "…", "payload_plaintext_sha256": "…", "signed_at": "…", "revocable_until": "…",
  "signer_ephemeral_ed25519_pubkey": "…", "signature_ed25519": "…" }
```

- 签名密钥按**授权**从档案密钥派生（`HKDF(ProfileDEK, "lifemesh:econsent-signer:v1:" ‖ grant_id)`），一把钥匙只签一份 eConsent：
  两家机构比对公钥也无法判断是否同一人。
- `payload_plaintext_sha256` 是机构解密后得到的数据载荷（不含 eConsent 自身）的规范 JSON 的 SHA-256，与预览的 `exactPayloadJson` 逐字节相同；
  机构可用 `verifyEconsent` 同款逻辑验签并核对哈希。
- 双存：明文存入 `consent_grants`（与审计哈希链），并随数据包一并 HPKE 加密发给需求方；中继不可见。
- `grant_id` 在签名前就固定下来，所以 `consent_grants.grant_id` 与 eConsent 内的一致。

## 投递协议（docs/04 §4.2）

```
本地                                                      盲中继                             需求方
sealed = sealDrop(eConsent + 脱敏载荷, 机构 HPKE 公钥)
  ├─ POST /v1/dropbox/init {demand_id, drop_id, chunk_count, total_bytes, blinded_voucher_req?}
  ├─ PUT  各分片上传 URL
  ├─ POST /v1/dropbox/{id}/commit {hpke_envelope_json}  ─────────▶ 密文信箱 ─────────▶ 列出、下载分片、HPKE.Open
  └─ GET  /v1/dropbox/{id}/status（回执令牌）          ◀── DeliveryAck / 盲签名 / 回流报告 ◀── POST …/ack
```

信封即 docs/04 §4.2 的格式（`envelope_version` 1.0.0、`hpke_suite` DHKEM(X25519, HKDF-SHA256) + ChaCha20Poly1305、
`hpke_encapsulated_key`、`hpke_sealed_header`、`aad = lifemesh:drop:v1:{demand_id}:{drop_id}`、`chunk_sha256[]`、
`return_channel_pubkey`、`ttl_expires_at`）。载荷先 zstd 压缩，再按 4 MiB 用 XChaCha20-Poly1305(CEK) 分块加密；
CEK 与分片清单由一次性 HPKE 封装。回执令牌只保存在本机的密封状态库里，它是在中继上查询、终止与阅后即焚的唯一凭据。

## 双盲聊天（docs/04 §1.2 阶段 1）

中继只在房间内的两个 socket 之间转发二进制帧。帧协议：`hello {key, nick}` 公布一次性 X25519 会话公钥；
`msg {seq, key, ct}` 为 HPKE 密文，AAD 绑定房间、序号与发送者公钥。信任靠带外交换的邀请码
`lmchat.v1:<room>:<key>`：用户把邀请码给 CRC，各自 `bind` 对方公钥后才能收发。仅出现在房间里的公钥只被"提供"给界面，
不会被自动信任，所以中继即使注入帧也读不到任何内容。会话私钥只存在于内存，`close` 后对话不可再解密。昵称 `Candidate-XXXX`
由房间与公钥派生。对端（门户 / CRC）用 `joinBlindChat(relayUrl, inviteCode)` 接入。

## Compute-to-Data（docs/04 §1.5）

1. `GET /v1/demands/{id}/compute-script` 取中继审计过的脚本（含平台 Ed25519 复核签名）。本机核对 `sha256(script)` 与 manifest 的
   `script_sha256`、机构的 `script_ed25519_sig`（若声明）、平台签名 `lifemesh:compute-script:v1 ‖ demand_id ‖ sha256(script)`。
2. 用脱敏流水线建立只读视图 `input/data.json`（格式 `lifemesh.c2d-view.v1`），在零出网沙箱（Seatbelt / bwrap，读写受限）运行脚本，
   产物写到 `out/result.json`。
3. 硬边界：≤ `max_output_bytes`（上限 64 KiB）；只允许数值与 ≤ 32 字符的短标签，禁止自由文本、NaN、过深嵌套、超过 2000 个值。
4. 本地差分隐私：每个数值裁切到 ±`dp_clip_bound`，再加 Laplace(1/ε) 噪声（整数走离散机制）；sidecar 可用时经 OpenDP，否则同分布的 TS 采样。
5. 用户看到加噪后的行并确认；`sendComputeToDataResult` 只接受与预览逐字节相同的行。

## 盲化凭证与结果回流（docs/04 §6）

- 投递时若有托管激励：取面额公钥 → `Blind()` → 随信封提交 `blinded_voucher_req`（不带任何收款信息）。机构 `DeliveryAck` 后托管盲签名；
  `reconcile` 取回签名、本地 `Unblind()`，令牌用档案密钥密封后写入 `blinded_vouchers`（`ready`）。
- `redeemBlindedVoucher` 只向结算出口提交 `(v_secret, voucher_sig)` 与收款方式；可配置到无关的 `redemptionBaseUrl`。
- 每个信封带一次性 `return_channel_pubkey`；机构用它密封个体化报告经中继回传。`reconcile` 拉取、本地私钥解密、以 `DocumentReference`
  归档进健康金库（Tier3：经认证通道送达的外部科研解读，非临床记录），随后通知中继销毁密文。

## 匿名计数调度器

签发器每台设备每个 demand epoch（15 分钟）只签一张票，所以一台设备在一个批次里的权重恰好是 1。调度器因此**每个 epoch 只发一份**：
最新的评估优先，等待超过 4 个 epoch 的结果作废而不是迟到计入已关闭的批次。设备 Ed25519 密钥（活跃证明签名）只以密封形式保存。
审计只记 `{demand_id, epoch, task_id, report_id}`。Kill Switch 后不再入队。

## 本机状态

`<数据目录>/privacy/state.json`（0600，原子写）。秘密（设备密钥、回执令牌、回流私钥、凭证盲化因子、SHL 管理令牌、未授权的预览）
逐项用 XChaCha20-Poly1305 密封，密钥 = HKDF(MVK, "lifemesh:privacy-state:v1")，槽位 id 作为 AAD（不能把一个槽的值挪到另一个槽）。
MVK 每次使用时向保险库索取、从不缓存：保险库一锁，这个状态库也锁。

## 工具

| 工具 | 作用 | 需要口令窗口 |
| :--- | :--- | :--- |
| `health_privacy_status` | 中继、断流状态、确认窗口、计数队列、聊天 | |
| `health_privacy_preview` | 生成所见即所传预览（不发送） | |
| `health_privacy_consent` | 签署并投递（B/C）或生成转介 SHL（A）/ 发送 C2D（D） | ✓ |
| `health_privacy_grants` / `health_privacy_wallet` | 授权清单、钱包与凭证 | |
| `health_privacy_revoke` / `health_privacy_kill_switch` | 吊销单个授权 / 一键断流 | |
| `health_privacy_redeem` | 匿名兑现凭证 | |
| `health_privacy_shl_create` | 场景 E 就医分享链接 | ✓ |
| `health_privacy_chat_open` / `_bind` / `_send` / `_close` | 双盲聊天 | |
| `health_privacy_c2d_prepare` / `health_privacy_c2d_send` | 审计 + 沙箱运行 / 确认后发送 | ✓（发送） |
| `health_privacy_reconcile` | 兑现回执、回流报告、订阅续推、补发吊销 | |

## JSON 路由

| 方法与路径 | 作用 |
| :--- | :--- |
| `GET /api/lifemesh/privacy/status` | 状态、授权清单、聊天会话 |
| `POST /api/lifemesh/privacy/authorize` | `{passphrase}` 打开口令确认窗口 |
| `POST /api/lifemesh/privacy/preview` | `{profile_id, demand_id}` |
| `POST /api/lifemesh/privacy/consent` | `{profile_id, demand_id, scenario_type, preview_id, genomic_risk_confirmation?, contact?, resource_uids?}` |
| `GET /api/lifemesh/privacy/grants` · `POST …/revoke` · `POST …/kill-switch` · `POST …/resume` | 授权与断流 |
| `GET/POST /api/lifemesh/privacy/shl` | 重新展示链接 / 场景 E 创建 |
| `GET /api/lifemesh/privacy/wallet` · `POST …/redeem` | 钱包、兑现 `{voucher_id, payout:{type,target}}` |
| `POST /api/lifemesh/privacy/chat/open` · `GET …/sessions` · `POST …/bind` · `POST …/send` · `POST …/close` | 聊天 |
| `GET /api/lifemesh/privacy/chat/messages?room_token=`（SSE） | 实时消息 |
| `POST /api/lifemesh/privacy/c2d/prepare` · `POST …/c2d/send` | Compute-to-Data |
| `POST /api/lifemesh/privacy/reconcile` | 立即对账 |
| `GET/POST /api/lifemesh/privacy/counting` | 查询 / 立即发送到期的计数 |

错误沿用宿主的映射：`vault_locked` 423、`sensitive_reauth_required` 401、其余 `ToolFailure` 400 带代码；中继的拒绝原样带出
（`relay_<code>`，5xx 归为 502）。

## 配置

| 键 | 默认 | 说明 |
| :--- | :--- | :--- |
| `relayUrl` | `LIFEMESH_RELAY_URL` 或 `https://relay.lifemesh.org` | 盲中继 |
| `privacyPassIssuerUrl` | 同中继 | 票据签发器（RFC 9578 目录） |
| `redemptionBaseUrl` | 同中继 | 独立结算出口 |
| `dapLeaderUrl` / `dapHelperUrl` | 取自需求 manifest | 覆盖聚合器地址（例如走中继代理） |
| `autoCount` · `countingIntervalSeconds` | `true` · `60` | 后台发送计数 |
| `autoReconcile` · `reconcileIntervalMinutes` | `true` · `15` | 后台对账与订阅续推 |
| `requireReauth` · `reauthWindowSeconds` | `true` · `300` | 外发前的口令确认窗口（与保险库的 5 分钟敏感操作窗口一致） |
| `previewTtlMinutes` | `30` | 预览 / C2D 结果的有效期 |
| `c2dEpsilon` | `1` | Compute-to-Data 每个数值的本地差分隐私预算 |

## 测试

```bash
npx vitest run --project unit packages/dsh-health-privacy     # 仓库根目录
```

- `service.test.ts`（16）：密封状态库、eConsent 签验与防篡改、VCF 头重写、C2D 边界与脚本验签、Laplace 采样、聊天邀请码、
  计数调度器（进程内签发器 + 伪 Leader：每 epoch 一票、最新优先、退出即丢弃、过期作废）。
- `host.test.ts`（12）：真实宿主上下文 + 磁盘上的保险库 + copilot 防火墙 + 真实中继（HTTP 与 WebSocket）+ 进程内 DAP Leader/Helper。
  走通：匿名计数端到端；场景 B（预览、未口令确认被拒、投递、机构解密验签核对哈希、回执、盲化凭证入账与匿名兑现）；
  结果回流归档并销毁；场景 A/E 的 SHL 读取、错误口令、吊销后 `410`；双盲聊天互发与第三人进不来；场景 D 在真实零出网沙箱
  （Seatbelt）运行与拒绝路径；场景 C 订阅续推保持同一伪匿名；策略闸门、锁定、Kill Switch 与恢复。

## 已知边界与实现取舍

- **每 epoch 一票**：PRD 的"一台设备一个 epoch 一张票"意味着一台设备每 15 分钟只能上报一条需求；评估很多需求时队列按最新优先逐个
  epoch 发送，等待超过 1 小时的结果作废。
- **Presidio 降级**：sidecar 未运行时自由文本只经内置规则清洗（本次补充了"职称在前、姓名在后"的中文写法）。预览会标明
  `local-detectors` 并提示逐条复核；要达到 docs/04 §2.1 的 Presidio 效果需要 sidecar 在线。
- **全量原始组学**：单次投递上限 192 MiB（中继单次投递上限 256 MiB），超出请用 `targeted_vcf_regions`。
- **场景 A 的联系方式**不进入预览的 `exactPayloadJson`（它在执行时作为 `RelatedPerson` 附加）；界面会在勾选时明确提示。
- **回流的报告**以 Tier3 入库：通道是认证的（HPKE 回流私钥），但内容是外部机构的科研解读，不是临床记录。
- **C2D 视图**：脚本读取的 `input/data.json` 是 `lifemesh.c2d-view.v1`（FHIR Bundle / 组学 / 穿戴），与投递载荷同构；容器镜像
  （`container_image_digest`）不启动，脚本在宿主的零出网沙箱里以 sidecar 的 Python 运行。
- **双盲聊天的对端**（CRC）需要实现同一帧协议或使用门户的 `joinBlindChat`；本仓库未提供门户侧聊天界面。
- **场景 E 的临床摘要**：SHL 内容是 FHIR Bundle，由中继内置查看器渲染；PRD 所述的中/英文美观摘要依赖查看器，不在本插件生成。
- Kill Switch 无法撤回已被机构下载的数据（密码学上不可能），它保证的是：链接失效、订阅停止、中继上未读密文销毁、此后零外发。
