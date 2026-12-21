[LifeMesh](../README.md) · [English](walk-and-rest.en.md)

# 步数与静息心率的分组比较

把 [56 天的合成记录](walk-and-rest.csv) 按每日步数分成两半。步数较多的那 28 天，静息心率中位数低了 **8.05 次/分**。

## 月内分组与总体比较

![同样的 56 天，合看时步数与静息心率呈负相关，4 月和 5 月各自呈正相关](../docs/images/walk-and-rest.svg)

按月分别比较后，差异方向发生逆转。步数较多的日子里，4 月的静息心率中位数高了 **1.8 次/分**，5 月高了 **1.6 次/分**。

原始记录显示，4 月最多走了 6,870 步，5 月最少也走了 7,900 步。**按步数分出的两组，恰好就是 4 月和 5 月。** 月份与步数组别完全重合，因此无法据此判断步数与静息心率之间的因果关系。

## 本机复算步骤

1. 下载 [walk-and-rest.csv](https://raw.githubusercontent.com/zwbao/lifemesh/main/examples/walk-and-rest.csv)，在 LifeMesh 里选择文件。首页会显示步数和静息心率各 56 天的记录。
2. 打开 **对照不同记录**，参照指标选 **步数**，勾选 **静息心率**，按 **同一天** 对照。日期留空，点击 **在本机计算**。
3. 再分别选取 2025 年 4 月、5 月计算。展开 **日期和计算依据**，核对参与比较的日子。

![DSH Web 中的 LifeMesh 首页，导入样例后显示 112 条读数以及两段时间的心率和步数变化](../docs/images/walk-in-dsh.png)

每次都按所选时段的步数中位数分组，分别计算两组的静息心率中位数，再用步数较多的那组减去较少的那组。文中的散点图用同一份 CSV 绘制，直线表示线性趋势，ρ 表示 Spearman 秩相关系数。整个复算过程无需调用模型。

<a id="plan"></a>

## 扩展示例：跨天相关分析方案

`health_discover` 列出公开能力，`health_compute` 接收方案并检查语法。这是可以传给后者的 `plan` 内容，调用时序列化为 JSON 字符串。

```json
{
  "v": 1,
  "steps": [
    {"op":"input","domain":"wearable","key":"steps"},
    {"op":"bucket","of":0,"by":"day","fn":"sum"},
    {"op":"shift","of":1,"days":1},
    {"op":"input","domain":"wearable","key":"resting_hr"},
    {"op":"bucket","of":3,"by":"day","fn":"median"},
    {"op":"correlate","left":2,"right":4}
  ]
}
```

步骤从 0 编号。把每日总步数的日期向后移一天，再与当天的静息心率中位数配对。只使用两边都有记录的日子。相关分析至少需要五组有效配对，两个序列都要有变化。

这里计算的是跨天 Pearson 相关。上面的 56 天示例比较同一天的分组中位数，两者回答不同的问题。方案中没有个人读数、文件路径或可执行代码。

[工具定义](../packages/dsh-health-copilot/src/tools/study.ts) · [方案约束](../packages/dsh-health-core/src/contracts/study.ts) · [快照](../packages/dsh-health-vault/src/study/snapshot.ts) · [独立复核](../packages/dsh-health-vault/src/study/reference.ts)
