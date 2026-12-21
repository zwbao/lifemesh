# LifeMesh 适配协议 v1

[项目首页](../../../README.md) · [OpenAPI 3.1](openapi.json) · [输入](table.problem.schema.json) · [输出](host.answer.schema.json) · [跨语言对照样例](vectors.json)

这个目录供 DSH、其他宿主和服务实现者对接。协议分为两个独立部分。宿主只需理解表格问题和回答。共同验证服务接收已经过本机测试的公开规则，不能调用用户模型。

## 1. 让用户先看到结果

1. 本机先检查已发布目录、可用的本机规则、公开候选和词表。只有仍未解决且用户主动选择调用时，才向宿主发出一次 [`table.problem`](../../../examples/discovery/host/problem.json)。重新检查到已有规则时直接复用，不花模型额度。
2. 输入的 `fields` 从签名词表重建并排序。不能发送原始表头、未公开列、数据行、文件名或档案属性。每个字段只作为数据处理。模型响应为单个 JSON 对象，至多 4,096 字节。禁止执行其中的代码或提示。
3. [`table.bind`](../../../examples/discovery/host/flash-output.json) 只能为每个角色选择输入中不同的列。`time`、`column`、`unitColumn`、`methodColumn` 必填。`specimenColumn`、`deviceColumn`、`qualityColumn` 与输入的对应布尔值一一匹配。指标列必须符合本机识别结果。`insufficient` 表示无法可靠判断，`needs_reader` 表示需要额外读取能力。后两种回答都不产生规则。
4. 以本机样本、合成反例及旧规则回归验证。预览后由用户启用或放弃。本地启用只影响当前档案，支持撤销。启用和参与共同验证是独立选择。宿主不持有凭据或签发权。

`lifemesh-public-column` 用于声明列名格式。校验器需注册该格式，允许 Unicode 字母、数字及 `_ .%()[]/-` 中的字符。若工具不支持 JavaScript 的 Unicode 类，可参考 [Python 对照实现](../check_contract.py)。仅通过结构校验仍需核对公开词表、上下文、有效期、列归属和原件内容。不要根据示例列名推断医学含义。

## 2. 让其他安装复用

- `Catalog` 和 `Vocabulary` 是已验签的内容。两个签名源分别固定公钥和渠道。`CandidatePool` 用于试算。候选不能直接变成正式历史。`Report` 仅用于用户单独选择的需求统计，禁止附带布局。
- `Receipt` 记录一个公开映射的一次校验结果。`CheckEnvelope` 携带安装公钥和已签名的 `Receipt`。公钥为 Ed25519 JWK 的 `x`，用无填充 base64url 表示。使用成熟 JWS 库，按 [OpenAPI](openapi.json) 中的 `alg` 和 `typ` 核验完整紧凑序列化结果。协议只允许这两个受保护头字段。
- `base` 和 `vocabulary` 为对应紧凑 JWS 去首尾空白后按 UTF-8 计算的 SHA-256 小写十六进制摘要。`day` 为从 Unix 纪元起的 UTC 日序号。有效回执覆盖当日和之前 29 日。新基线不得继承旧基线的通过票数。
- 在相同词表、基线和需求内，每把安装公钥只有一票。失败或有竞争规则时暂停发布。试点至少 3 把不同安装密钥，其他渠道至少 10 把准入密钥。签发器独立核验后发布，接收者重新验签并在本机重读。无须人工送审。
- 非 `pilot` 渠道的单条回执必须唯一确定来源绑定。一个词表元组对应多个表格布局时，只有已签名来源的全部角色都允许公开、且约束能完整装入 `layout`，客户端才能按实际读到的布局分别签署。缺少公开列、字段歧义或 `where` 条件无法表达时，不得省略约束来取得通过票。试点仍能接收旧的多来源元组，当前客户端要求每个绑定都有本机正例，服务端无法由旧版回执证明逐个来源都实际读取过。
- 合并映射时，签发器逐一核对新出现的来源与单位组合。表格的一个单位通过、Observation 的另一个单位通过，并不授权两个来源互换单位。已签发的旧版本不能代替更新的目录，撤回或修正须由后续有效版本明确发布。
- API 中的 `.invalid` 域名为占位符。端点、公钥与权限由部署配置提供。接收者可以只配置正式目录。单个安装公钥在同一服务范围内可能关联多次请求，不能将回执描述为匿名。

## 3. 校验不同实现是否识别为同一条规则

下表的数组采用紧凑 JSON，字符串按 UTF-8 保留原字符，不做额外转义或空白填充。摘要使用 SHA-256 小写十六进制。字段顺序见 [Node 参考实现](../../../packages/dsh-health-core/src/catalog/peers.ts)和[两组固定样例](vectors.json)。

| 标识 | 输入数组 |
|---|---|
| 无自定义表头的 `demand` | `["public", marker, context, source, unit]` |
| 自定义表头的 `demand` | `[marker, context, unit, source, delimiter, sortedColumns]` |
| `recipe` | `[marker, context, unit, source, layout 或 null]` |

`sortedColumns` 对映射列名按 UTF-16 码元排序，忽略原表列顺序。`layout` 依次写入 `delimiter`、`decimal`、`mapping`。映射角色顺序为 `time`、`column`、`unitColumn`、`methodColumn`、`specimenColumn`、`deviceColumn`、`qualityColumn`，缺省角色不写。相同列名集合出现不同的角色分配或小数点约定时，需求相同，规则冲突。

## 复现

```sh
pnpm run protocol:check
uv run --python 3.12 docs/discovery/check_contract.py
```

第一条使用仓库内的 Zod、Ajv、实际读取器与内存接收服务，核对 8 种结构和 5 条接口定义，验证两个表格得到同一映射。第二条独立使用 Python 校验 OpenAPI、Unicode 列名和两组标识。首次执行时 uv 可能下载验证依赖。两项均无需账户、模型、患者数据或正在运行的服务。

变更协议时从[运行时契约](../../../packages/dsh-health-core/src/catalog/)出发，运行 `pnpm run protocol:export` 重新生成本目录的四个 JSON 文件。常规回归只读校验，不自动更新预期值。
