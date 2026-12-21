/**
 * `@lifemesh/trial-mirror-worker` — the public trial mirror stream (docs/03 §2.2).
 *
 *   import { TrialMirrorWorker } from '@lifemesh/trial-mirror-worker';
 *   const worker = new TrialMirrorWorker({ relayUrl, identity: { did, seed }, orgName: 'LifeMesh Public Trial Mirror' });
 *   await worker.runOnce();            // one incremental scan
 *   const stop = worker.start(24 * 3_600_000);   // daily
 */
export { CtGovStudyClient, ageInYears, countryIso2, dateOf, isOpen, OPEN_STATUSES, type CtGovStudy, type CtGovStudyClientOptions, type ProtocolSection, type SearchParams } from './ctgov.ts';
export { compileTrial, demandIdFor, blockingIssues, registryUrl, MIRROR_ORG_TYPE, type MirrorIdentity, type CompiledTrial } from './compile.ts';
export { StateStore, emptyState, type MirrorState, type TrackedStudy } from './state.ts';
export { TrialMirrorWorker, type MirrorWorkerConfig, type MirrorRunReport, type MirrorFailure } from './worker.ts';
