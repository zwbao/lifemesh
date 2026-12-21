![LifeMesh · An Open Protocol for Modeling Life](docs/images/lifemesh-banner.png)

<p align="center">
  <a href="README.md">简体中文</a> · <a href="#architecture">Architecture</a> · <a href="#vision">Vision</a> · <a href="https://raw.githubusercontent.com/zwbao/lifemesh/main/examples/walk-and-rest.csv">Sample data</a> · <a href="https://github.com/zwbao/lifemesh/releases/tag/v1.0.0-ux10">UX10 preview</a>
</p>

# Study your own health, on your own terms

**LifeMesh turns [DeepSeek Harness (DSH)](https://github.com/deepseek-ai/deepseek-harness) into a personal health agent.**

A lab report flags results outside a reference range. **What about the ones that have stayed in range but crept up every year for five years?**

LifeMesh brings lab reports, Apple Health records and genetic data together on your device. Ask a question in your own words. DSH proposes a way to investigate it, and LifeMesh runs it locally after your approval. Trace a finding back to its source and rerun the same method when the next report arrives.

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

## What you keep after the conversation

**A trail back to the evidence.** A report you save today may explain a change years later. Check the original reading, date, unit and method before deciding how much a change of device might explain.

**A study you can repeat.** Keep the method behind a finding. Treat today's result as a hypothesis and test it against next month's records.

**A way to help someone else.** In the rule-sharing pilot, you can contribute a locally tested way to read a new export. Another person can use it on their own device without either of you sharing personal readings.

<a id="architecture"></a>

## How LifeMesh works

DSH interprets an open question. LifeMesh provides a vocabulary for records and a language for calculations. The agent proposes a plan you can inspect. Once you approve it, local code selects records from your active profile, runs the calculation and checks the result.

![System architecture. A reviewable plan separates the host from local records. Rule checks, counting and studies each have separate permissions.](docs/images/system.en.svg)

Ask in DSH, review the result in LifeMesh and follow it back to the original record. Personal analysis works independently of the rule network, research services and contract lab.

## From a question to an analysis on your device

**“When I walk more, is my resting heart rate usually lower the next day? Only use pairs where both readings are available.”**

Ask directly in DSH. The agent can combine operations such as date filters, daily summaries, time shifts and correlation using a public list of measures and methods. Inspect the plan in **Local review** and decide whether to run it.

![DSH proposes a plan. After you approve it, LifeMesh checks the local records, runs the calculation and verifies the result.](docs/images/local-architecture.en.svg)

**You choose what to put in the conversation.** Your selected model receives what you type, so keep sensitive details out of chat. The planning tool cannot read your archive. The tool does not send the results back into the conversation. LifeMesh encrypts originals on your device. You can explore trends, check sources and repeat saved analyses locally.

<details>
<summary><strong>For developers</strong> · A next-day study in six steps</summary>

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

[Tools](packages/dsh-health-copilot/src/tools/study.ts) · [Plan constraints](packages/dsh-health-core/src/contracts/study.ts) · [Snapshot](packages/dsh-health-vault/src/study/snapshot.ts) · [Independent check](packages/dsh-health-vault/src/study/reference.ts)

</details>

## One history, many scales of measurement

A number might represent a blood test, a daily step total or the fraction of methylation at one site. Before comparing observations, we need to know what each number measures, when it was recorded and how it was obtained.

![Health data protocol. Clinical observations, wearable series, molecular records and unfamiliar inputs follow distinct paths back to their sources.](docs/images/data-protocol.en.svg)

**A saved original, a computable record, a verified result and a new personal insight are four different milestones.** Looking up a variant establishes what the file contains. Connecting it to a change in a lab result would require more evidence. Future work on data such as microbiome profiles will face the same questions of sample and method compatibility.

## Can a new device format be taught once?

A new watch exports a table with unfamiliar columns. LifeMesh looks for a matching rule first. If needed, you can ask DSH to suggest a mapping using public field names. Test it locally, then enable it for your profile. You can undo that choice.

Thousands of people might use the same watch. A mapping that works for the first person could help the next one.

![Opt-in rule validation. Independent installations test a public mapping. Eligible rules are signed and checked again on the receiving device.](docs/images/shared-rules.en.svg)

The [open adaptation protocol](docs/discovery/v1/README.md) lets people test the same rule independently. Contributing requires separate consent. Submissions contain the public mapping and a signed check, excluding files and personal readings. Rules that meet the threshold without conflicts can be published automatically. A match saves the next user a model call.

This is a pilot. Checks from one installation may be linked. A successful check establishes how to read a table. It carries no clinical endorsement.

<details>
<summary>Who decides when a rule can be published?</summary>

For the same need, vocabulary and baseline, each installation key counts once over 30 UTC days. The pilot requires at least three distinct keys. Other channels require at least ten admitted keys. Failures or competing rules pause publication. The issuer checks the evidence independently. Recipients verify the signature and reread their own records. A key count cannot tell us how many people took part.

Rules map public fields. If a format needs a new reader, the original can be kept until a verified implementation is available. Peer checks do not distribute model-generated programs.

[Protocol and test vectors](docs/discovery/v1/README.md) · [Publication service](server/measurement-discovery)

</details>

## You decide how your records are used

Looking up a reading locally, sending a message to a model, contributing a mapping and joining a study all involve different recipients. You can stop at the first.

![Privacy boundaries for local profiles, chat, rule checks, count aggregation, research partners and the contract lab.](docs/images/privacy.en.svg)

Research counts can be grouped by match status and source quality. Even contributing shares of a count requires a separate choice. Review the recipient and purpose before sharing. Revoking access can stop future authorized use through LifeMesh. It cannot recall copies already delivered.

## Bring the research question to the data

Could a study send its eligibility criteria to potential participants first? People could see why they might qualify on their own device, then decide whether to make contact, grant permission or share records.

![Research workflow from trial listings to local screening, eligibility review, study consent, scoped execution and receipts.](docs/images/research.en.svg)

The repository includes research requests, a trial mirror, local matching, consent and relay components for independent deployment and testing. A global research network remains a long-term goal. The [contract lab](protocol/README.md) demonstrates ERC-20 issuance and transfers on local Anvil with test accounts. Personal analysis requires no wallet. The lab has issued no public token.

## Build with LifeMesh

| Where you can contribute | Start here |
| --- | --- |
| Help an agent answer a new kind of question | [DSH tools](packages/dsh-health-copilot/src/tools/study.ts) · [Plan language](packages/dsh-health-core/src/contracts/study.ts) · [Execution and verification](packages/dsh-health-vault/src/study) |
| Support a new source | [Ingestion](packages/dsh-health-ingest) · [Omics](packages/dsh-health-omics) · [Python service](sidecar/lifemesh-bio-sidecar) · [Adaptation protocol](docs/discovery/v1/README.md) |
| Make collaboration auditable | [Matching](packages/dsh-health-matcher) · [Consent and counting](packages/dsh-health-privacy) · [Relay](server/blind-relay) · [DAP aggregation](server/dap-aggregator) |
| Improve the experience | [DSH interface](packages/dsh-health-ui) · [Plugin integration](packages/dsh-health-suite) · [Brand mark](packages/dsh-health-ui/src/web/lifemesh.svg) |

[Report an issue or share an idea](https://github.com/zwbao/lifemesh/issues) · [Apache 2.0](LICENSE)　Please use synthetic examples. Keep health records, keys and recovery material out of public discussions.

---

<a id="vision"></a>

## The next frontier is life itself

We can simulate the evolution of stars, predict the paths of planets, design intricate chips and build machines that understand and generate language.

Yet some of the simplest questions about our own bodies remain open.

Why do we age at different rates? Why can people with similar genetic backgrounds experience such different health outcomes? How will the way I live today shape the person I become in twenty years?

**Could we build computational models of life that describe, explain and eventually predict how we change over time, as we have done for parts of the physical world?**

### The missing dimension is continuity

We can read a genome, observe individual cells and continuously measure aspects of human physiology. A life spans far more than any single experiment or report can capture.

Genes, epigenetics, metabolism, immunity, microbes, behavior and environment interact over time. The traces of those interactions are scattered across hospitals, laboratories, devices and personal computers.

One person's records, kept over decades, might illuminate the years between two studies when nobody else was looking.

### Why this moment matters

More people can now observe their health over long periods. AI agents can help individuals frame a question in everyday language, organize records, design an analysis and retrace the evidence. Open protocols and local computation could let people a world apart test the same idea while retaining control of their originals.

Together, these changes open up a remarkable possibility.

**Everyone could have a personal life science lab.**

### From N of 1 to N of Humanity

Imagine someone noticing an unexpected pattern in years of personal records. Another person spots a possible seasonal effect and improves the method. Others volunteer to repeat the analysis independently on their own devices.

Some see the same pattern. Others see the reverse. Those differences open up better questions. Under what conditions does the result change? Which groups deserve a closer look? What should the next experiment measure?

In a decentralized research network, questions, methods and evidence shared with permission could travel between participants. Anyone could ask a question, improve a method, test a finding and benefit from what others learn.

### Toward a computational model of human life

From molecules to cells, from organs to behavior, from a single observation to decades of change, we want models that connect scales. They should help explain why people differ and how a single person changes over time.

Reliable prediction is still a distant goal. Personal observations can inspire hypotheses. Independent replication can show where a pattern holds and where it breaks. Establishing causality still requires careful study design, experiments and clinical validation.

LifeMesh aims to build open infrastructure for that work. Everyone deserves the opportunity to understand their own body, decide how their data is used, participate in discovery and benefit from it.

**We have the opportunity to become the first generation to study life at the scale of humanity while understanding it at the resolution of the individual.**

### Understand yourself. Decode life. Together.
