[LifeMesh](../README.en.md) · [中文](walk-and-rest.md)

# Step counts and resting heart rate

Take [56 days of synthetic readings](walk-and-rest.csv). Sort the days by step count and split them in half. On the 28 days with more steps, median resting heart rate was **8.05 bpm lower**.

## Within-month and pooled comparisons

![Steps and resting heart rate are negatively correlated across all 56 days and positively correlated within April and within May.](../docs/images/walk-and-rest.en.svg)

The pattern reverses. On higher-step days, median resting heart rate was **1.8 bpm higher in April** and **1.6 bpm higher in May**.

Check the original rows. April’s highest step count was 6,870. May’s lowest was 7,900. **Splitting the days by step count had split them perfectly by month.** We found a difference between months. These records alone can’t tell us what effect walking had on resting heart rate.

## Reproduction in LifeMesh

1. Download [walk-and-rest.csv](https://raw.githubusercontent.com/zwbao/lifemesh/main/examples/walk-and-rest.csv) and open it in LifeMesh. You should see 56 days each of step counts and resting heart rates.
2. Open **Compare sources**. Under **Reference**, choose **步数** (step count) and check **静息心率** (resting heart rate) under **Measures to compare**. Use **Same day**. Leave the dates blank and select **Calculate on device**.
3. Repeat for April 2025 and May 2025 separately. Expand **Dates and calculation details** to see which days contributed.

![LifeMesh in DSH Web after importing the sample, with 112 readings and trends for both measures](../docs/images/walk-in-dsh.en.png)

Each run splits the days at the median step count for that period. It subtracts the lower-step group’s median resting heart rate from the higher-step group’s median. The scatterplots above were drawn from the CSV. Lines show linear fits and ρ denotes Spearman’s rank correlation. You can repeat all three calculations without a model call.

<a id="plan"></a>

## Agent plan for a separate next-day analysis

`health_discover` describes public capabilities. `health_compute` accepts a proposal and checks its syntax. The following is the content of its `plan` parameter, serialized as a JSON string when sent.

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

References start at zero. Move each daily step total forward by one date, then pair it with the median resting heart rate on that date. Only observed pairs count. Correlation requires at least five valid pairs and variation in both series.

This plan estimates next-day Pearson correlation. The 56-day example compares same-day group medians. They answer different questions. The plan contains no personal readings, paths or executable code.

[Tools](../packages/dsh-health-copilot/src/tools/study.ts) · [Plan constraints](../packages/dsh-health-core/src/contracts/study.ts) · [Snapshot](../packages/dsh-health-vault/src/study/snapshot.ts) · [Independent check](../packages/dsh-health-vault/src/study/reference.ts)
