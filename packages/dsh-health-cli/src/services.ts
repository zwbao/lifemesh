/**
 * The services a `dsh health` command runs against, typed as their concrete classes so the CLI can use the
 * extensions the plugins add beyond the PRD contract (grants listing, vouchers, SHL links…).
 * Inside dsh the same objects are the `ctx.health*` services.
 */
import type { HealthAutoResearchService, HealthPrivacyFirewallService, SidecarService } from '@lifemesh/dsh-health-core/contracts';
import type { IngestService } from '@lifemesh/dsh-health-ingest';
import type { MatcherService } from '@lifemesh/dsh-health-matcher/service';
import type { OmicsService } from '@lifemesh/dsh-health-omics';
import type { PrivacyExchangeService } from '@lifemesh/dsh-health-privacy/service';
import type { VaultService } from '@lifemesh/dsh-health-vault';

export interface RunOutcome {
  status: 'running' | 'completed' | 'aborted' | 'failed';
  iterations: number;
  accepted: ReadonlyArray<{ title: string; negative: boolean }>;
  rejected: readonly unknown[];
  reportMarkdown: string;
  notebook: string;
}

/** The research service: the PRD contract, with the shapes the plugin really returns and its N-of-1 helpers. */
export type ResearchService = Omit<HealthAutoResearchService, 'startResearchRun' | 'wait' | 'createNof1Experiment'> & {
  startResearchRun(profileId: string, researchMdContent: string): Promise<{ runId: string; warnings?: string[] }>;
  /** Resolves once the run finished; immediately for archived runs. */
  wait(runId: string): Promise<RunOutcome>;
  createNof1Experiment(profileId: string, config: Record<string, unknown>): Promise<{ experimentId: string; power?: Record<string, unknown> }>;
  evaluateNof1Experiment(experimentId: string): Promise<Record<string, unknown>>;
  getExperiment(experimentId: string): Promise<unknown>;
  /** The archived notebook of a run as JSON. */
  getNotebook(runId: string): Promise<string>;
};

export interface Services {
  vault: VaultService;
  ingest: IngestService;
  omics: OmicsService;
  research: ResearchService;
  matcher: MatcherService;
  privacy: PrivacyExchangeService;
  firewall?: HealthPrivacyFirewallService;
  /** The Python sidecar bridge; absent when the omics plugin runs without it. */
  sidecar?: SidecarService;
}

