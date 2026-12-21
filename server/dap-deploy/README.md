# dap-deploy

LifeMesh 匿名计数线的部署物（PRD docs/05 §1：`dap-deploy/`：Leader + 独立 Helper + OpenDP 网关）。三种形态：

| 文件 | 用途 |
| :--- | :--- |
| `Dockerfile` | 一个镜像，两种角色：`node dist/cli.mjs leader …` / `helper …`；运行层内置 Python + OpenDP，Leader 用它加噪 |
| `docker-compose.yml` + `.env.example` | Leader 与 Helper 各自独立的存储、令牌文件与端口 |
| `helm/` | `lifemesh-dap` chart：`leader`、`helper` 两个 Deployment（各自的 PVC 与 Service）与令牌 Secret |

## Docker Compose

```bash
cd server/dap-deploy
cp .env.example .env                      # 填 Leader / Helper / 中继的对外地址
mkdir -p secrets
openssl rand -base64 32 > secrets/dap_admin           # Leader 运营令牌：中继持有（LIFEMESH_RELAY_DAP_ADMIN_TOKEN）
openssl rand -base64 32 > secrets/dap_helper_admin    # Helper 运营令牌：Leader 持有，用于在 Helper 登记任务
openssl rand -base64 32 > secrets/dap_peer            # Leader ↔ Helper 共享
chmod 600 secrets/*
docker compose build
docker compose up -d
curl -s localhost:8788/healthz ; curl -s localhost:8789/healthz
```

要点：

- **Helper 必须由独立第三方运营**（docs/03 §5.1）：把 `dap-helper` 服务连同它自己的 `secrets/dap_helper_admin`、`dap_peer` 与数据卷搬到另一套
  账号 / 集群；Leader 只需要它的对外地址（`LIFEMESH_DAP_HELPER_URL`）与它的运营令牌。只要两边不同时串谋，各自看到的都是随机份额。
- 令牌只从文件读取，不写进镜像、日志或 compose 输出。
- `LIFEMESH_DAP_ANNUAL_EPSILON` 是每机构需求簇每年的 ε 预算（默认 18 000），`LIFEMESH_DAP_EPOCH_SECONDS` 是批次窗口（默认 900）。
- 镜像在构建阶段 `pnpm install --frozen-lockfile` 并用 tsdown 打包工作区源码，运行层只需要 Node；Python + `opendp==0.17.0` 只给 Leader 用，
  缺失时 Leader 会退回同分布的 TypeScript 机制并在发布结果里标明。

## Helm

```bash
# LifeMesh 侧：Leader
helm install lifemesh-dap-leader server/dap-deploy/helm \
  --set leader.enabled=true --set helper.enabled=false \
  --set leader.helperUrl=https://dap-helper.example.org \
  --set leader.issuerDirectory=https://relay.lifemesh.org/.well-known/private-token-issuer-directory \
  --set-file leader.adminToken=/run/secrets/dap_admin --set-file leader.peerToken=/run/secrets/dap_peer

# 独立第三方侧：Helper（另一个集群 / 账号）
helm install lifemesh-dap-helper server/dap-deploy/helm \
  --set leader.enabled=false --set helper.enabled=true \
  --set-file helper.adminToken=/run/secrets/dap_helper_admin --set-file helper.peerToken=/run/secrets/dap_peer
```

`values.yaml` 里 `leader.*` / `helper.*` 各有持久化、服务与资源段；两个 Deployment 都用 `Recreate` 与单副本，因为票据 nonce 与 ε 账本以
聚合器自己的存储为唯一事实来源。

## 与中继、客户端的衔接

```
设备插件 ──(1) GET 签发目录 / POST token-request──▶ 中继（签发器，每 epoch 一把 Blind-RSA 密钥）
设备插件 ──(2) PUT /v1/dap/tasks/{id}/reports + PrivateToken──▶ 中继 ──代理──▶ Leader ──聚合子协议──▶ Helper
中继 ──(3) 需求发布时 PUT /internal/tasks──▶ Leader（并转登记到 Helper）
中继 ──(4) GET …/feasibility ──▶ GET /internal/tasks/{id}/collections/latest ──▶ Leader（OpenDP 网关已发布）
```

中继侧只需三个环境变量：`LIFEMESH_RELAY_DAP_LEADER_URL`、`LIFEMESH_RELAY_DAP_ADMIN_TOKEN`、`LIFEMESH_RELAY_PUBLIC_URL`。

## 关于 `divviup/janus`

PRD 以 `divviup/janus` 作为 Leader / Helper 的参考实现。这里部署的是本仓库的 TypeScript 聚合器 `server/dap-aggregator`：客户端面
（`hpke_config`、`PUT /tasks/{id}/reports`）与官方 `@divviup/dap` 客户端按 DAP-09 逐字节互通，并由测试覆盖；Leader ↔ Helper 之间是本仓库
定义的 JSON 消息（沿用 DAP-09 的 `prep_init` / `prep_finish` 步骤词汇），**没有与 Janus 的二进制聚合子协议联调**。
若要以 Janus 替换某一端，需要：把票据兑现放到 Janus 前的网关、用 Janus 的 `provision-tasks` 登记同样的 `Prio3Histogram(6, 1)` 任务、
并让隐私网关消费 Janus 的收集结果。本环境没有编译或运行 Janus，所以这里不提供未经核对的 Janus 配置文件。

## 已验证与未验证

- `docker compose config` 已通过（结构、变量替换、secrets 挂载）；镜像本身未在本机构建（磁盘空间紧张）。
- Helm chart 的静态 YAML 可解析；本机没有 `helm`，**未执行 `helm template` / `helm lint`**，首次部署前请先跑一遍。
