/** Frozen local regression adapter. Never imported or registered by a plugin. */
import type {Context} from '@deepseek-ai/cordis';
import type {HealthVaultService,ScenarioType} from '@lifemesh/dsh-health-core/contracts';
import {defineTool,renderJson,requireUnlocked,HttpError} from '@lifemesh/dsh-health-core/host';

import {MatcherService} from './service.ts';
import {PolicyError,parsePolicyYaml} from './policy.ts';
import {RelayTrustError} from './sync.ts';
export type JsonValue = null | boolean | number | string | JsonValue[] | { [key: string]: JsonValue };
/** Strip `undefined` so values satisfy the JSON output schema. */
function json(value: unknown): JsonValue {
  return JSON.parse(JSON.stringify(value)) as JsonValue;
}

function countBy(values: string[]): Record<string, number> {
  const out: Record<string, number> = {};
  for (const value of values) out[value] = (out[value] ?? 0) + 1;
  return out;
}

export function localAdapters(ctx:Context){
  const vault=ctx.get('healthVault') as HealthVaultService;
  const service=ctx.get('healthMatcher') as MatcherService;
  const locked = (what: string): void => requireUnlocked(!vault.isUnlocked(), what);

  const publicCard = async (card: Awaited<ReturnType<MatcherService['listOpportunities']>>[number]) => {
    const manifest = card.manifest as { title?: { en?: string; zh?: string }; publisher?: { org_name?: string; kyb_trust_grade?: string; org_id?: string }; value_proposition?: Record<string, unknown>; scenario_type?: string; expires_at?: string; transparency_proof?: Record<string, unknown> };
    return { demandId: card.match.demandId, title: manifest.title?.zh ?? manifest.title?.en ?? card.match.demandId, scenarioType: manifest.scenario_type, org: manifest.publisher?.org_name, orgTrustGrade: manifest.publisher?.kyb_trust_grade, valueProposition: manifest.value_proposition, expiresAt: manifest.expires_at, transparencyProof: manifest.transparency_proof, status: card.match.matchStatus, score: card.match.matchScore, criteria: card.criteria, notify: card.notify, evaluatedAt: card.match.evaluatedAt };
  };
  // ---- tools for the assistant -------------------------------------------------------------------------------
  const str = (value: unknown): string => String(value ?? '');
  const tools = [
    defineTool({
      name: 'health_match_sync',
      description: 'Pull every new demand from the LifeMesh blind relay and verify it locally (platform signature, signed tree head, Merkle inclusion and consistency proofs against the pinned keys). Returns how many were verified, rejected or revoked.',
      parameters: {},
      output: { schema: { type: 'json' }, render: renderJson },
      async execute() {
        locked('demand sync');
        return json(await service.syncGlobalDemands());
      },
    }),
    defineTool({
      name: 'health_match_run',
      description: 'Run deterministic local screening for pending demands on the active profile. Returns the stored matches and the opportunity cards worth showing.',
      parameters: { profile_id: { type: 'string', description: 'Profile id; defaults to the active profile.' }, force: { type: 'boolean', description: 'Re-evaluate every demand, not only the pending ones.' } },
      output: { schema: { type: 'json' }, render: renderJson },
      async execute(args) {
        locked('matching');
        const problem = service.policyProblem();
        if (problem) return { ok: false, error: 'policy_invalid', message: problem.message, issues: problem.issues };
        const { results, deferred } = await service.evaluatePendingBatch(args.profile_id ? str(args.profile_id) : undefined, { force: args.force === true });
        const profileId = args.profile_id ? str(args.profile_id) : vault.getActiveProfileId();
        const cards = profileId ? await service.listOpportunities(profileId) : [];
        return json({ evaluated: results.length, deferred, byStatus: countBy(results.map((r) => r.matchStatus)), results: results.map((r) => ({ demandId: r.demandId, status: r.matchStatus, score: r.matchScore, policy: r.policyVerdict, reasons: r.stage2?.reasons ?? r.policyReasons, stage1Ms: r.stage1 ? Math.round(r.stage1.durationMs) : null })), opportunities: await Promise.all(cards.map(publicCard)) });
      },
    }),
    defineTool({
      name: 'health_match_inspect',
      description: 'Everything known about one demand: the verified manifest, the local policy verdict, Stage 1 statement-by-statement, and the Stage 2 criteria with their evidence from the record.',
      parameters: { demand_id: { type: 'string', required: true, description: 'Demand id (dmd_…).' }, profile_id: { type: 'string', description: 'Profile id; defaults to the active profile.' } },
      output: { schema: { type: 'json' }, render: renderJson },
      async execute(args) {
        locked('demand inspection');
        const detail = await service.inspectDemand(str(args.demand_id), args.profile_id ? str(args.profile_id) : vault.getActiveProfileId() ?? undefined);
        if (!detail) throw new HttpError(404, `demand ${args.demand_id} has not been synced`, 'unknown_demand');
        return json(detail) as Record<string, JsonValue>;
      },
    }),
    defineTool({
      name: 'health_policy_show',
      description: 'Show the local policy gatekeeper: the effective policy for the active profile (scenarios, organisation trust floor, incentive floors, quiet hours, notification budget) and any problem found in policy.yaml.',
      parameters: { profile_id: { type: 'string', description: 'Profile id; defaults to the active profile.' } },
      output: { schema: { type: 'json' }, render: renderJson },
      async execute(args) {
        locked('policy');
        if (args.profile_id !== undefined && args.profile_id !== vault.getActiveProfileId()) throw new HttpError(403, '仅可操作当前档案', 'profile_mismatch');
        const summary = await vault.getProfile(vault.getActiveProfileId());
        const problem = service.policyProblem();
        const effective = summary ? await service.effectivePolicyFor(summary) : null;
        return json({ problem: problem ? { message: problem.message, issues: problem.issues } : null, policy: await service.getPolicy(), effective, summary: effective ? service.describePolicy(effective) : [] });
      },
    }),
    defineTool({
      name: 'health_policy_set',
      description: 'Validate a proposed policy locally. No change is applied. It is validated strictly first (policy_version "1.0", global_defaults, profile_overrides); a misspelt key is an error, never a silent default.',
      parameters: { yaml: { type: 'string', required: true, description: 'The complete policy document.' } },
      output: { schema: { type: 'json' }, render: renderJson },
      async execute(args) {
        let policy;
        try {
          policy = parsePolicyYaml(str(args.yaml));
        } catch (error) {
          if (error instanceof PolicyError) return { ok: false, error: 'invalid_policy', message: error.message, issues: error.issues };
          throw error;
        }
        return json({ ok: false, error: 'local_approval_required', changed: false, proposed: policy });
      },
    }),
    defineTool({
      name: 'health_policy_verify_log',
      description: 'Compare the relay’s signed tree head with the independent witnesses (split-view defence) and re-check the pinned log key. Use when the user asks whether the relay can be trusted right now.',
      parameters: {},
      output: { schema: { type: 'json' }, render: renderJson },
      async execute() {
        return json(await service.verifyLog());
      },
    }),
    defineTool({
      name: 'health_opportunities',
      description: 'The opportunity cards for a profile: matched demands that are not dismissed and score above the profile’s threshold, with per-criterion evidence and whether they may be surfaced now (quiet hours, daily budget).',
      parameters: { profile_id: { type: 'string', description: 'Profile id; defaults to the active profile.' } },
      output: { schema: { type: 'json' }, render: renderJson },
      async execute(args) {
        locked('opportunities');
        return json({ opportunities: await Promise.all((await service.listOpportunities(args.profile_id ? str(args.profile_id) : vault.getActiveProfileId() ?? '')).map(publicCard)) });
      },
    }),
    defineTool({
      name: 'health_dismiss_opportunity',
      description: 'Dismiss an opportunity card for a profile; the dismissal survives later data updates.',
      parameters: { demand_id: { type: 'string', required: true, description: 'Demand id.' }, profile_id: { type: 'string', description: 'Profile id; defaults to the active profile.' } },
      output: { schema: { type: 'json' }, render: renderJson },
      async execute(args) {
        locked('opportunities');
        const profileId = args.profile_id ? str(args.profile_id) : vault.getActiveProfileId();
        if (!profileId) throw new HttpError(400, 'profile_id is required', 'missing_profile');
        await service.dismissOpportunity(profileId, str(args.demand_id));
        return { dismissed: str(args.demand_id) };
      },
    }),
  ];
  return new Map(tools.map(tool=>[String(tool.name),tool]));
}
