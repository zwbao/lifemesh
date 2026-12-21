![LifeMesh · Personal Health Intelligence](docs/images/lifemesh-banner.png)

<p align="center">
  <a href="README.md">简体中文</a> · <a href="#from-a-question-to-an-analysis-on-your-device">Architecture</a> · <a href="https://raw.githubusercontent.com/zwbao/lifemesh/main/examples/walk-and-rest.csv">Sample data</a> · <a href="https://github.com/zwbao/lifemesh/releases/tag/v1.0.0-ux10">UX10 preview</a>
</p>

# Study your own health, on your own terms

**LifeMesh turns [DeepSeek Harness (DSH)](https://github.com/deepseek-ai/deepseek-harness) into a personal health agent.**

A lab report flags results outside a reference range. **What about the ones that have stayed in range but crept up every year for five years?**

LifeMesh brings lab reports, Apple Health records and genetic data together on your device. Ask a question in your own words. DSH proposes a way to investigate it, and LifeMesh runs the analysis locally. Trace a finding back to its source and rerun the same method when the next report arrives.

## Ask DSH to install LifeMesh

```text
Install https://github.com/zwbao/lifemesh for me
```

If **LifeMesh** is already in the DSH sidebar, open it there. [Install, update or troubleshoot (中文)](INSTALL.md)

Try this preview in an isolated environment with synthetic data only. Keep real health records out of the preview and do not use it for medical decisions.

## Is my resting heart rate lower on days I walk more?

Take [56 days of synthetic readings](examples/walk-and-rest.csv). Sort the days by step count and split them in half. On the 28 days with more steps, median resting heart rate was **8.05 bpm lower**.

**What happens if we compare days within the same month?**

![Steps and resting heart rate are negatively correlated across all 56 days and positively correlated within April and within May.](docs/images/walk-and-rest.en.svg)

The pattern reverses. On higher-step days, median resting heart rate was **1.8 bpm higher in April** and **1.6 bpm higher in May**.

Check the original rows. April’s highest step count was 6,870. May’s lowest was 7,900. **Splitting the days by step count had split them perfectly by month.** We found a difference between months. These records alone can’t tell us what effect walking had on resting heart rate.

<details>
<summary><strong>Reproduce the comparison in LifeMesh</strong> · See the DSH interface and the calculation</summary>

1. Download [walk-and-rest.csv](https://raw.githubusercontent.com/zwbao/lifemesh/main/examples/walk-and-rest.csv) and open it in LifeMesh. You should see 56 days each of step counts and resting heart rates.
2. Open **Compare sources**. Under **Reference**, choose **步数** (step count) and check **静息心率** (resting heart rate) under **Measures to compare**. Use **Same day**. Leave the dates blank and select **Calculate on device**.
3. Repeat for April 2025 and May 2025 separately. Expand **Dates and calculation details** to see which days contributed.

![LifeMesh in DSH Web after importing the sample, with 112 readings and trends for both measures](docs/images/walk-in-dsh.en.png)

Each run splits the days at the median step count for that period. It subtracts the lower-step group’s median resting heart rate from the higher-step group’s median. The scatterplots above were drawn from the CSV. Lines show linear fits and ρ denotes Spearman’s rank correlation. You can repeat all three calculations without a model call.

</details>

## Keep asking better questions over time

| You want to know | How to check |
| --- | --- |
| **When did this result start changing?** | Line up past measurements. Check the original reports, units and labs. If the testing method changed, check comparability before combining values. |
| **Does the pattern hold the next day?** | Match step counts to resting heart rates on the same day, then shift by one day. Check how many pairs remain in each comparison. |
| **What did the test actually measure at this site?** | Look up variants by region in supported single-sample GRCh38 VCF or VCF.GZ files. Check individual CpG readings in methylation tables. These readings alone cannot establish a diagnosis. |
| **Will this finding hold in six months?** | Save a method you’ve checked and rerun it on updated records, locally and without another model call. |

## From a question to an analysis on your device

**“When I walk more, is my resting heart rate usually lower the next day? Only use pairs where both readings are available.”**

Ask directly in DSH. The agent can combine operations such as date filters, daily summaries, time shifts and correlation using a public list of measures and methods. Inspect the plan in **Local review** and decide whether to run it.

![DSH proposes a plan. After you approve it, LifeMesh checks the local records, runs the calculation and verifies the result.](docs/images/local-architecture.en.svg)

**You choose what to put in the conversation.** Your selected model receives what you type, so keep sensitive details out of chat. The planning tool cannot read your archive. The tool does not send the results back into the conversation. LifeMesh encrypts originals on your device. You can explore trends, check sources and repeat saved analyses locally.

## Can a new device format be taught once?

A new watch exports a table with unfamiliar columns. LifeMesh looks for a matching rule first. If needed, you can ask DSH to suggest a mapping using public field names. Test it locally, then enable it for your profile. You can undo that choice.

Thousands of people might use the same watch. A mapping that works for the first person could help the next one.

![Opt-in rule validation. Independent installations test a public mapping. Eligible rules are signed and checked again on the receiving device.](docs/images/shared-rules.en.svg)

The [open adaptation protocol](docs/discovery/v1/README.md) lets people test the same rule independently. Contributing requires separate consent. Submissions contain the public mapping and a signed check, excluding files and personal readings. Rules that meet the threshold without conflicts can be published automatically. A match saves the next user a model call.

This is a pilot. Checks from one installation may be linked. A successful check establishes how to read a table. It carries no clinical endorsement.

---

**Build with LifeMesh**　[Agent tools](packages/dsh-health-copilot/src/tools/study.ts) · [Plan format](packages/dsh-health-core/src/contracts/study.ts) · [Local execution](packages/dsh-health-vault/src/study) · [Adaptation protocol](docs/discovery/v1/README.md) · [Issues](https://github.com/zwbao/lifemesh/issues) · [Apache 2.0](https://github.com/zwbao/lifemesh/blob/main/LICENSE)
