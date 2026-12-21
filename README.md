![LifeMesh · Personal Health Intelligence](docs/images/lifemesh-banner.png)

<p align="center">
  <a href="README.en.md">English</a> · <a href="#一个问题如何变成一次本机分析">架构</a> · <a href="https://raw.githubusercontent.com/zwbao/lifemesh/main/examples/walk-and-rest.csv">下载示例数据</a> · <a href="https://github.com/zwbao/lifemesh/releases/tag/v1.0.0-ux10">UX10 预览版</a>
</p>

# 用自己的数据，研究自己

**LifeMesh 让 [DeepSeek Harness（DSH）](https://github.com/deepseek-ai/deepseek-harness) 成为你的个人健康智能体。**

体检报告上，超出参考范围的指标会标上箭头。**那些连续五年都在参考范围内，却年年往上走的指标呢？**

LifeMesh 把历年的体检报告、Apple 健康记录和基因检测资料放进同一份本机档案。你用日常语言提问，DSH 设计分析方法，LifeMesh 在本机计算。你可以从结果查回原始记录，等下一份报告到来，再用同样的方法看一次。

<a name="在-mac-上试用"></a>

## 在 DSH 里说一句话

```text
帮我安装 https://github.com/zwbao/lifemesh
```

侧栏已有 **LifeMesh**，直接打开即可。[首次安装、更新与报错处理](INSTALL.md)

请在独立环境中用合成数据体验预览版。暂勿导入真实健康资料，也不要据此做医疗决定。

## 走得越多，静息心率越低吗？

把 [56 天的合成记录](examples/walk-and-rest.csv) 按每日步数分成两半。步数较多的那 28 天，静息心率中位数低了 **8.05 次/分**。

**如果只跟同一个月里的自己比呢？**

![同样的 56 天，合看时步数与静息心率呈负相关，4 月和 5 月各自呈正相关](docs/images/walk-and-rest.svg)

方向反过来了。分开看，步数较多的日子里，4 月的静息心率中位数高了 **1.8 次/分**，5 月高了 **1.6 次/分**。

查回原始记录，4 月最多走了 6,870 步，5 月最少也走了 7,900 步。**按步数分出的两组，恰好就是 4 月和 5 月。** 两个月的确有差异，但仅凭这些记录，还说不清步数对静息心率的影响。

<details>
<summary><strong>在 LifeMesh 中复算这 56 天</strong> · 查看 DSH 实际界面和计算依据</summary>

1. 下载 [walk-and-rest.csv](https://raw.githubusercontent.com/zwbao/lifemesh/main/examples/walk-and-rest.csv)，在 LifeMesh 里选择文件。首页会显示步数和静息心率各 56 天的记录。
2. 打开 **对照不同记录**，参照指标选 **步数**，勾选 **静息心率**，按 **同一天** 对照。日期留空，点击 **在本机计算**。
3. 再分别选取 2025 年 4 月、5 月计算。展开 **日期和计算依据**，核对参与比较的日子。

![DSH Web 中的 LifeMesh 首页，导入样例后显示 112 条读数以及两段时间的心率和步数变化](docs/images/walk-in-dsh.png)

每次都按所选时段的步数中位数分组，分别计算两组的静息心率中位数，再用步数较多的那组减去较少的那组。文中的散点图用同一份 CSV 绘制，直线表示线性趋势，ρ 表示 Spearman 秩相关系数。整个复算过程无需调用模型。

</details>

## 一份档案，能追问很多年

| 你想弄清的事 | 可以怎样查 |
| --- | --- |
| **这项指标从哪一年开始变的？** | 把历次体检按时间排开，查回原件、单位和检测机构。换过检测方法的地方，先核对是否可比。 |
| **同一天和第二天，看到的关系一样吗？** | 把步数和静息心率按日期对齐，再将一组记录错开一天。两次各有多少天能配对，也一起看。 |
| **基因报告里提到的位置，原始数据里有什么？** | 在支持的单样本 GRCh38 VCF 或 VCF.GZ 中按区间查变异。甲基化表格可以按 CpG 位点核对读数。位点读数本身不能给出疾病诊断。 |
| **半年后，这个发现还成立吗？** | 保存核对过的分析方法。补充新资料后在本机重算，沿用同一套比较口径，无需再调用模型。 |

## 一个问题如何变成一次本机分析

**「我走得越多，第二天的静息心率通常就越低吗？只比较两项读数都能对上的日子。」**

你可以直接在 DSH 里这样问。Agent 根据公开的指标和计算方法设计方案，组合日期筛选、按日汇总、时间错位和相关性分析。你在 LifeMesh 的 **本机核对** 中查看方案，决定是否运行。

![对话与计算架构。DSH 根据问题提出方案，用户确认后，LifeMesh 读取本机档案、检查可比性、计算并复核结果](docs/images/local-architecture.svg)

**你决定模型能看到什么。** 对话中输入的内容会交给所选模型，请勿粘贴敏感资料。提出方案的工具无法读取档案，计算结果也不会自动回传到对话。原件在本机加密保存，查看趋势、核对来源和复算已有方法都可以独立完成。

## 一条新规则，如何惠及下一位用户？

换了一块手表，导出的表格多了几列。LifeMesh 先查找已有规则。没有匹配时，你可以请 DSH 根据公开字段提议读法，在本机试算。确认后，这条规则就能用于你的档案，随时可以撤销。

你也可以选择参与互验，让使用同款设备的人共享读取方法，各自保留个人数据。

![规则互验架构。用户自愿贡献公开字段的识别规则，各方独立试算，通过后签名发布，接收方在本机复核](docs/images/shared-rules.svg)

LifeMesh 的[开放适配协议](docs/discovery/v1/README.md)让不同用户可以共同验证读取方法。只有另行授权后，才会提交公开字段的对应关系和验证凭据，里面不含原始文件或个人读数。不同安装独立验证，达标且无冲突的规则可自动发布。下一位用户匹配成功，就省去了一次模型调用。

这套机制目前处于试点阶段。同一安装的多次验证可能被关联。规则通过验证只说明表格可以按该方法读取。

---

**参与开发**　[Agent 接口](packages/dsh-health-copilot/src/tools/study.ts) · [计算协议](packages/dsh-health-core/src/contracts/study.ts) · [本机执行](packages/dsh-health-vault/src/study) · [数据适配](docs/discovery/v1/README.md) · [反馈问题](https://github.com/zwbao/lifemesh/issues) · [Apache 2.0](https://github.com/zwbao/lifemesh/blob/main/LICENSE)
