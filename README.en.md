![LifeMesh · An Open Protocol for Modeling Life](docs/images/lifemesh-banner.png)

<p align="center">
  <a href="README.md">简体中文</a> · <a href="#install">Installation</a> · <a href="#architecture">Architecture</a> · <a href="examples/walk-and-rest.en.md">Worked example</a> · <a href="#web3">Web3</a> · <a href="#vision">Vision</a>
</p>

# LifeMesh · An Open Protocol for Modeling Life

**LifeMesh turns scattered health records into a personal research archive. An AI agent can design repeatable studies across years and sources, with a path from each result back to the records behind it.**

Annual exams reveal long-term trends. Daily measurements capture the months between visits. Genetic and methylation tests add observations at the molecular scale. Making sense of one person's trajectory requires connecting those observations while preserving the origins and limits of each measurement.

LifeMesh brings this capability to [DeepSeek Harness (DSH)](https://github.com/deepseek-ai/deepseek-harness). Ask a question in ordinary language, inspect the evidence on your device and save the method. As new records arrive, you can test an earlier finding against observations you had never seen.

<a id="install"></a>

## Installation

Enter the following request in DSH.

```text
Install https://github.com/zwbao/lifemesh for me
```

If LifeMesh is already running, the plugin shows its installed version. Ask “Check LifeMesh for updates” to compare it with public releases.

[Setup and updates (Chinese)](INSTALL.md) · [UX12 preview](https://github.com/zwbao/lifemesh/releases/tag/v1.0.0-ux12) · [Synthetic data and worked example](examples/walk-and-rest.en.md)

Evaluate this preview in an isolated environment using synthetic data only. Do not import personal health records or use the results for medical decisions.

## Longitudinal studies of personal health

A trend that spans several years might also span two device replacements, a change in laboratory method and months of missing records. Its interpretation depends on which observations can reasonably be compared.

**Personal baselines.** Each measurement retains its date, unit and source. Compare distributions across periods of one person's life and examine the original reports on either side of a change.

**Cross-source analysis.** Aggregate observations by day, week or month to align sources with different sampling rates. Shift one series by a chosen number of days to compare concurrent and lagged associations. The number of valid pairs shows how much of the observation period supports a finding.

**Follow-up studies.** Test a pattern in a later observation period using the same saved method. Local reruns require no new model call. If the pattern reverses, the original method provides a starting point for investigating the discrepancy.

<a id="architecture"></a>

## System architecture

DSH translates a research question into a proposed study. Local software executes the approved calculation. An open protocol allows independent participants to reuse validated ways of reading unfamiliar records. Core analysis runs independently of the collaboration services.

![The host proposes a plan, the device handles records and computation, and collaboration services require separate permissions.](docs/images/system.en.svg)

### Agent planning and local execution

The agent discovers public measures and operations through `health_discover` and submits a declarative plan through `health_compute`. Neither tool can read a personal archive. Once the plan passes syntax checks, the user reviews it and starts the calculation.

LifeMesh takes a snapshot of the active profile, checks time overlap, units and sources, then computes and verifies the result. Results appear on the device and stay out of the conversation unless the user shares them.

![Sequence from capability discovery and plan submission to local execution and reuse.](docs/images/local-architecture.en.svg)

[Agent interface](packages/dsh-health-copilot/src/tools/study.ts) · [Plan specification](packages/dsh-health-core/src/contracts/study.ts) · [Execution and verification](packages/dsh-health-vault/src/study) · [Example plan](examples/walk-and-rest.en.md#plan)

### Multimodal records and provenance

Clinical tests produce observations, wearables produce time series, and molecular assays depend on specimens and sites. The protocol preserves these structures alongside dates, units, measurement methods and sources.

![Processing paths for clinical observations, time series, molecular data and unfamiliar inputs.](docs/images/data-protocol.en.svg)

LifeMesh supports interval queries on single-sample GRCh38 VCF and VCF.GZ files and lookup of methylation readings at CpG sites. A lookup establishes what the source contains. Connecting it to a physiological change requires additional evidence.

### Distributed format adaptation

When a device or lab changes its export format, LifeMesh looks for a known mapping. If none fits, the user can request a proposal based on public vocabulary. Original headers, filenames and readings stay local. The user can preview a mapping, enable it for one profile and undo that choice later.

![From local trials to independent checks, signed publication and verification on the receiving device.](docs/images/shared-rules.en.svg)

The [open adaptation protocol](docs/discovery/v1/README.md) is in pilot. With separate consent, participants can contribute a public mapping and signed receipts. After enough independent checks and no conflicts, the issuer can publish a rule automatically. Recipients verify the signature and reread their own records.

For each need, vocabulary and baseline, an installation key counts once over 30 UTC days. The pilot requires three distinct keys and other channels require ten admitted keys. Failures or competing rules pause publication. Installation counts cannot establish the number of people participating.

Checks cover field mappings only. When a new format needs a specialized reader, the original can wait for a verified implementation. This channel does not distribute model-generated code.

### Data control and consent

Original files are encrypted on the device. The selected model receives messages entered in DSH, so keep sensitive information out of chat. Rule contributions, aggregate counts and research participation have separate permissions. Declining any of them leaves personal analysis available.

![Information visible to each recipient, consent requirements and revocation limits.](docs/images/privacy.en.svg)

Receipts signed by the same installation key can be linked. Revocation can stop future authorized access. Copies already delivered cannot be recalled.

## Decentralized research collaboration

Researchers can publish study requests. Potential participants can review eligibility criteria against local records and examine the reasons for a match before deciding whether to participate. A study can reach a person's device while that person retains control over the scope of disclosure.

![Study requests, trial mirror, local screening, informed consent and controlled delivery.](docs/images/research.en.svg)

The repository contains independently deployable research components. A global collaboration network remains a research goal.

<a id="web3"></a>

## Web3 and the economics of open science

A foundation might fund a study run by several teams with thousands of independent contributors. Participants need a record of recognition, funders need to reconcile commitments with deliveries, and institutions need to agree on what was settled. **LifeMesh aims to make contributions verifiable while individuals retain control of their records.**

![Off-chain research vouchers and local token experiments operate independently. Shared settlement and governance are research directions.](docs/images/web3.en.svg)

### Research contributions and off-chain vouchers

Institutions publish signed requests. A public transparency log provides a way to check which request was published. For an incentivized task, the service records a budget commitment. After the participant delivers an authorized result and the delivery is accepted, the service can issue a blind-signed voucher.

Participants can inspect voucher status in their profile. The redemption service checks the voucher and rejects repeated use without requiring study content in the request. The protocol defines destinations for cash, model credits and donations. The reference implementation records redemption and returns a receipt. It does not send payments or provision credits.

[Transparency log](server/blind-relay/src/tlog.ts) · [Budget and voucher service](server/blind-relay/src/services/escrow.ts) · [Consent and redemption](packages/dsh-health-privacy/src/service.ts)

### Shared ledgers and the tMESH experiment

A shared ledger could let independent institutions reconcile issuance, batches and transfers. LifeMesh explores this with **tMESH** on local Anvil. The ERC-20 contract separates administrator, issuer and treasury roles, caps supply and rejects repeated issuance under the same batch identifier.

In the demo, the issuer mints 100 tMESH to the treasury. A transfer of 25 to a test account leaves a balance of 75. Anyone running the demo can verify the arithmetic. The ledger alone cannot determine whether a scientific contribution was genuine or merited a reward.

**The voucher service and the contract lab operate independently.** tMESH exists only in local tests. There is no public issuance, financial return or redemption right. Personal analysis needs no wallet. The lab excludes health records, identities, consent records and linkable digests.

[Lab design and reproduction](protocol/README.md) · [Solidity contract](protocol/LifeMeshLab.sol) · [Contract tests](protocol/lab.test.mjs)

### Protocol governance and public research funding

Open research questions include reconciliation across institutions, duplicate contributions, dispute resolution and shared governance. A future funding system could recognize long-term observation, open methods and independent replication. A replication that overturns a hypothesis should be eligible for support, too.

How to evaluate contributions, allocate funds and assign governance rights remains open. No DAO or production token economy has launched.

## Development and contributions

| Area | Source and specifications |
| --- | --- |
| Data ingestion | [Clinical and wearable data](packages/dsh-health-ingest) · [Omics](packages/dsh-health-omics) · [Python service](sidecar/lifemesh-bio-sidecar) |
| Protocol extensions | [Test vectors](docs/discovery/v1/README.md) · [Rule publication](server/measurement-discovery) |
| Research collaboration | [Matching](packages/dsh-health-matcher) · [Consent](packages/dsh-health-privacy) · [Relay](server/blind-relay) · [DAP aggregation](server/dap-aggregator) |
| Host integration | [DSH interface](packages/dsh-health-ui) · [Plugin suite](packages/dsh-health-suite) · [Brand mark](packages/dsh-health-ui/src/web/lifemesh.svg) |

[Issues and proposals](https://github.com/zwbao/lifemesh/issues) · [Apache 2.0](LICENSE)

Please use synthetic examples in public discussions. Keep personal records, keys and recovery materials private.

---

<a id="vision"></a>

## From individual studies to models of life

A lifetime of records can illuminate the years between studies when nobody else was looking. AI can help individuals form hypotheses from those observations. Open protocols could let people across the world test the same idea independently while keeping control of their data.

LifeMesh aims to build open infrastructure for decentralized science, **to study life at the scale of humanity while understanding it at the resolution of the individual.**

*Understand yourself. Decode life. Together.*
