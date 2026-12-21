# LifeMesh 协议实验室

这一版验证独立机构能否在一个共享账本上复核发行和转账。个人金库、DSH、健康授权和既有凭证结算都能独立运行。打开插件不会启动节点。

## 本地复现

在仓库根目录运行，使用 Node 26 和 npm。依赖独立锁定在本目录，开发机需支持 Anvil 的平台二进制。

```sh
npm --prefix protocol ci
npm --prefix protocol test
npm --prefix protocol run demo
```

[脚本](lab.mjs)每次启动独立的 Anvil 进程，绑定 127.0.0.1 随机端口，使用进程自带测试账户。编译器从本地读取 OpenZeppelin 源码。测试结束销毁节点。脚本没有外部 RPC、私钥或健康数据输入。运行 `npm --prefix protocol run snapshot` 可重新生成插件读取的[汇总示例](../packages/dsh-health-ui/src/web/protocol-example.js)，只含链 ID、符号和测试数量。

## 演示约定

[LifeMeshLab.sol](LifeMeshLab.sol) 使用 [OpenZeppelin ERC20Capped](https://docs.openzeppelin.com/contracts/5.x/erc20) 和 [AccessControl](https://docs.openzeppelin.com/contracts/5.x/access-control)，沿用 [ERC-20](https://eips.ethereum.org/EIPS/eip-20) 的账户与转账接口。通过 [viem](https://viem.sh/docs/clients/test) 操作本地节点。

- 仅允许链 ID 31337 部署。这条检查只能避免误操作，不能证明任意节点属于本机。运行器另行限制为自己创建的本地进程。
- 部署时供应量为零。初始管理员、发行人、金库地址各不相同。管理员可以授予和撤销发行角色，具备重新分配权限的能力。这里没有 DAO 治理或多签。
- 发行人用随机非零批次号调用 `issueBatch`，只允许向固定金库发行。合约拒绝相同批次号再次发行。换一个批次号仍然可以表示同一笔业务，合约不验证业务真实性。禁止使用病历摘要、样本编号、授权标识或用户地址作为批次号。
- 示例设置上限 1,000 tMESH，发行 100，金库向合成账户转 25，剩余 75。单位按 18 位小数处理。这些数字仅供断言，没有定价、兑换权、真实分配或经济模型。
- [测试](lab.test.mjs)覆盖初始供应量、余额守恒、角色、零额、批次重放、达到上限、撤权和其他链 ID 的部署拒绝。测试不能替代独立合约审计。

## 产品决策

当前使用场景下建议保持链下。先用原有凭证和审计记录验证谁贡献了什么、谁确认交付，以及谁有权结算。只有多家独立参与方需要共同核验同一批结算且不能接受单方账本时，才值得评估共享链。

即使引入共享结算，健康记录、用户身份、可关联的哈希和授权撤销仍留在链下。链上历史无法替代删除或撤回。测试合约没有与实际付款、用户凭证或模型工具连接，不能用于真实发行。正式方案仍需明确需求方、治理权限、批次对账和纠错、反滥用、隐私分析以及目标市场的法律审查。
