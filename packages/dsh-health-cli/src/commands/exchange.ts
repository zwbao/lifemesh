/**
 * Demand-network, policy, consent, sharing and wallet commands (docs/03, docs/04, docs/PRD-Master §4.2):
 * `match`, `policy`, `consent`, `share shl`, `wallet`.
 */
import { readFile } from 'node:fs/promises';
import type { ConsentExecutionReceipt, ScenarioType } from '@lifemesh/dsh-health-core/contracts';
import { dataPaths } from '@lifemesh/dsh-health-core/host';
import { GENOMIC_RISK_PHRASE } from '@lifemesh/dsh-health-privacy/service';
import { formatPolicyYaml, parsePolicyYaml, PolicyError } from '@lifemesh/dsh-health-matcher/policy';
import { flag } from '../args.ts';
import type { Parsed } from '../args.ts';
import { CliError, UsageError } from '../io.ts';
import { EXIT_DECLINED, EXIT_FAILURE, EXIT_NOTHING, EXIT_OK, confirm, ensureUnlocked, kv, money, note, oneOf, parseHours, printQr, reauthenticate, resolveProfile, result, say, sayAll, table, when, type RunContext } from './context.ts';
import { PASSPHRASE_FLAGS, type CommandSpec } from './spec.ts';

const SCENARIO_LABEL: Record<ScenarioType, string> = { A_trial: 'A · trial pre-screening referral', B_rwd: 'B · real-world data', C_longitudinal: 'C · longitudinal', D_compute: 'D · compute-to-data', E_care_share: 'E · care sharing' };
const PAYOUT_TYPES = ['fiat', 'llm_credits', 'donation'] as const;

const positional = (args: Parsed, index: number, what: string): string => {
  const value = args.positionals[index];
  if (!value) throw new UsageError(`${what} is required`);
  return value;
};

const noExtras = (args: Parsed, allowed: number, usage: string): void => {
  if (args.positionals.length > allowed) throw new UsageError(`unexpected argument "${args.positionals[allowed]}" — usage: ${usage}`);
};

const flagsOf = (args: Parsed): Record<string, unknown> => args.flags;

const pretty = (value: unknown): string => JSON.stringify(value, null, 2);

type Manifest = { title?: string; scenario_type?: string; publisher?: { org_name?: string; org_type?: string; kyb_trust_grade?: string; ethics_attestation?: { irb_or_ec_id?: string } }; expires_at?: string; value_proposition?: { economic_incentive?: { enabled?: boolean; per_participant_usd_cents?: number }; return_of_results?: { promised?: boolean; description?: string; estimated_days?: number } } };

const orgOf = (manifest: Manifest): string => [manifest.publisher?.org_name, manifest.publisher?.org_type ? `(${manifest.publisher.org_type})` : '', manifest.publisher?.kyb_trust_grade ? `trust ${manifest.publisher.kyb_trust_grade}` : ''].filter(Boolean).join(' ');

const incentiveOf = (manifest: Manifest): string => (manifest.value_proposition?.economic_incentive?.enabled ? money(manifest.value_proposition.economic_incentive.per_participant_usd_cents ?? 0) : 'none (non-commercial)');

// ---- match -------------------------------------------------------------------------------------------------------

const matchSync: CommandSpec = {
  path: ['match', 'sync'],
  summary: 'Pull the signed demand manifests from the blind relay and verify their Merkle proofs',
  usage: 'dsh health match sync',
  run: async (ctx, args) => {
    noExtras(args, 0, matchSync.usage);
    await ensureUnlocked(ctx, 'syncing demands', flagsOf(args));
    const stats = await ctx.services.matcher.syncGlobalDemands();
    const total = await ctx.services.vault.listSyncedDemands();
    result(ctx, { ...stats, known: total.length });
    kv(ctx, [
      ['new', String(stats.newDemands)],
      ['verified', String(stats.verifiedCount)],
      ['rejected (bad proof)', String(stats.rejectedInvalidProofs)],
      ['removed (revoked)', String(stats.revokedRemoved)],
      ['known demands', String(total.length)],
    ]);
    if (!total.length) return EXIT_NOTHING;
  },
};

const matchRun: CommandSpec = {
  path: ['match', 'run'],
  summary: 'Run deterministic local screening for the active profile',
  usage: 'dsh health match run [--profile <active-id>] [--force]',
  flags: { ...PASSPHRASE_FLAGS, force: flag('boolean', 'recheck completed local results') },
  notes: ['Screening never calls a model or submits a count. Inspect unresolved terms locally.'],
  run: async (ctx, args) => {
    noExtras(args, 0, matchRun.usage);
    if (args.flags.profile === 'all') throw new UsageError('Cross-profile screening is disabled. Select the active profile.');
    await ensureUnlocked(ctx, 'screening demands', flagsOf(args));
    const { profileId } = await resolveProfile(ctx, args.flags.profile);
    const batch = await ctx.services.matcher.evaluatePendingBatch(profileId, { force: args.flags.force === true });
    const { results, blocked, deferred } = batch;
    result(ctx, batch);
    if (blocked) say(ctx, `${blocked} demand(s) blocked by policy.`);
    if (deferred) say(ctx, `${deferred} undetermined. Inspect each demand to review missing evidence and unevaluated terms.`);
    if (!results.length && !deferred && !blocked) {
      say(ctx, 'No pending demands.');
      return EXIT_NOTHING;
    }
    table(ctx, ['demand', 'verdict', 'score', 'stage 1', 'policy', 'reasons'], results.map((item) => [item.demandId, item.matchStatus, String(item.matchScore), item.stage1 ? item.stage1.verdict : '—', item.policyVerdict === 'allowed' ? 'allowed' : 'blocked', (item.stage2?.reasons ?? item.policyReasons).join('; ').slice(0, 120)]));
    say(ctx, '');
    say(ctx, `${results.length} demand(s) screened: ${results.filter((item) => item.matchStatus === 'HIGH_MATCH').length} high match, ${results.filter((item) => item.matchStatus === 'PARTIAL_MATCH_ACTIONABLE').length} partial, ${results.filter((item) => item.matchStatus === 'NO_MATCH').length} no match.`);
    say(ctx, 'Evidence per criterion: dsh health match inspect <demand>');
  },
};

const matchInspect: CommandSpec = {
  path: ['match', 'inspect'],
  summary: 'Everything known about one demand: verified manifest, policy verdict, stage 1 statement by statement, stage 2 evidence',
  usage: 'dsh health match inspect <demand_id> [--full]',
  flags: { full: flag('boolean', 'print the complete record as JSON after the summary') },
  run: async (ctx, args) => {
    noExtras(args, 1, matchInspect.usage);
    await ensureUnlocked(ctx, 'inspecting a demand', flagsOf(args));
    const profile = await resolveProfile(ctx, args.flags.profile);
    const demandId = positional(args, 0, 'a demand id');
    const detail = await ctx.services.matcher.inspectDemand(demandId, profile.profileId);
    if (!detail) throw new CliError(`demand ${demandId} has not been synced — run \`dsh health match sync\``, EXIT_FAILURE);
    result(ctx, detail);
    const manifest = detail.manifest as Manifest;
    const stage1 = detail.stage1 as { verdict?: string; pruned?: boolean; reason?: string; durationMs?: number; statements?: Array<{ text?: string; verdict?: string; reason?: string }> } | undefined;
    const stored = detail.match as { matchStatus?: string; matchScore?: number; policyVerdict?: string; criteriaEvidence?: Array<{ criterionId: string; verdict: string; confidence: number; evidenceQuote: string; missingActionHint?: string }> } | null;
    const policy = detail.policy as { allowed: boolean; reasons: string[] } | null;
    kv(ctx, [
      ['demand', demandId],
      ['title', manifest.title ?? '—'],
      ['scenario', manifest.scenario_type ?? '—'],
      ['publisher', orgOf(manifest)],
      ['ethics', manifest.publisher?.ethics_attestation?.irb_or_ec_id ?? '—'],
      ['expires', manifest.expires_at ? when(manifest.expires_at) : '—'],
      ['incentive', incentiveOf(manifest)],
      ['results back', manifest.value_proposition?.return_of_results?.promised ? manifest.value_proposition.return_of_results.description || 'promised' : 'not promised'],
      ['transparency log', detail.verified ? `verified (leaf ${String(detail.leafIndex)})` : 'NOT verified'],
      ['your policy', policy ? (policy.allowed ? 'allowed' : `blocked — ${policy.reasons.join('; ')}`) : '—'],
      ['stage 1', stage1 ? `${stage1.verdict}${stage1.pruned ? ' (pruned)' : ''}${stage1.reason ? ` — ${stage1.reason}` : ''} in ${Math.round(Number(stage1.durationMs ?? 0))} ms` : 'not run (policy or profile opt-out)'],
      ['last match', stored ? `${stored.matchStatus} (${stored.matchScore})` : 'not evaluated yet'],
    ]);
    if (stage1?.statements?.length) {
      say(ctx, '');
      table(ctx, ['stage 1 statement', 'verdict', 'why'], stage1.statements.map((statement) => [statement.text ?? '', statement.verdict ?? '', statement.reason ?? '']));
    }
    if (stored?.criteriaEvidence?.length) {
      say(ctx, '');
      table(ctx, ['criterion', 'verdict', 'confidence', 'evidence'], stored.criteriaEvidence.map((criterion) => [criterion.criterionId, criterion.verdict, `${(criterion.confidence * 100).toFixed(0)}%`, criterion.evidenceQuote || criterion.missingActionHint || '']));
    }
    if (args.flags.full === true) say(ctx, `\n${pretty(detail)}`);
  },
};

const matchOpportunities: CommandSpec = {
  path: ['match', 'opportunities'],
  summary: 'The matched demands worth your attention',
  usage: 'dsh health match opportunities',
  run: async (ctx, args) => {
    noExtras(args, 0, matchOpportunities.usage);
    await ensureUnlocked(ctx, 'listing opportunities', flagsOf(args));
    const profile = await resolveProfile(ctx, args.flags.profile);
    const cards = await ctx.services.matcher.listOpportunities(profile.profileId);
    result(ctx, { opportunities: cards });
    if (!cards.length) {
      say(ctx, 'No opportunities. Sync and screen first: dsh health match sync && dsh health match run');
      return EXIT_NOTHING;
    }
    for (const card of cards) {
      const manifest = card.manifest as Manifest;
      say(ctx, `${card.match.matchStatus}  score ${card.match.matchScore}${card.notify ? '' : '  (quiet hours: held back)'}   demand ${card.match.demandId}`);
      say(ctx, `  ${manifest.title ?? ''} — ${orgOf(manifest)} — ${incentiveOf(manifest)}`);
      for (const criterion of card.criteria) say(ctx, `    ${criterion.verdict.padEnd(22)} ${criterion.criterionId}: ${criterion.evidenceQuote || criterion.missingActionHint || ''}`);
      say(ctx, `  preview + consent:  dsh health consent preview ${card.match.demandId}`);
      say(ctx, '');
    }
  },
};

const matchDismiss: CommandSpec = {
  path: ['match', 'dismiss'],
  summary: 'Hide an opportunity you are not interested in',
  usage: 'dsh health match dismiss <demand_id> [--yes]',
  run: async (ctx, args) => {
    noExtras(args, 1, matchDismiss.usage);
    await ensureUnlocked(ctx, 'dismissing an opportunity', flagsOf(args));
    const profile = await resolveProfile(ctx, args.flags.profile);
    const demandId = positional(args, 0, 'a demand id');
    if (!(await confirm(ctx, `Dismiss demand ${demandId}?`))) {
      say(ctx, 'Not dismissed.');
      return EXIT_DECLINED;
    }
    await ctx.services.matcher.dismissOpportunity(profile.profileId, demandId);
    result(ctx, { demandId, dismissed: true });
    say(ctx, 'Dismissed.');
  },
};

const matchDemands: CommandSpec = {
  path: ['match', 'demands'],
  summary: 'The signed demands synced from the relay',
  usage: 'dsh health match demands [--all]',
  flags: { all: flag('boolean', 'include expired demands') },
  run: async (ctx, args) => {
    noExtras(args, 0, matchDemands.usage);
    await ensureUnlocked(ctx, 'listing demands', flagsOf(args));
    const demands = await ctx.services.vault.listSyncedDemands(args.flags.all === true);
    result(ctx, { demands });
    if (!demands.length) {
      say(ctx, 'No demands synced yet: dsh health match sync');
      return EXIT_NOTHING;
    }
    table(ctx, ['demand', 'scenario', 'title', 'publisher', 'expires', 'proof'], demands.map((demand) => {
      const manifest = demand.manifest as Manifest;
      return [demand.demandId, String(manifest.scenario_type ?? demand.scenarioType), manifest.title ?? '', manifest.publisher?.org_name ?? '', when(demand.expiresAt), demand.merkleVerified ? 'ok' : 'UNVERIFIED'];
    }));
  },
};

const matchVerifyLog: CommandSpec = {
  path: ['match', 'verify-log'],
  summary: 'Compare the relay\'s signed tree head with independent witnesses (split-view defence)',
  usage: 'dsh health match verify-log',
  run: async (ctx, args) => {
    noExtras(args, 0, matchVerifyLog.usage);
    await ensureUnlocked(ctx, 'verifying the transparency log', flagsOf(args));
    const check = await ctx.services.matcher.verifyLog();
    result(ctx, check);
    kv(ctx, [
      ['consistent', check.consistent ? 'yes' : 'NO'],
      ['tree size', String(check.treeSize)],
      ['root hash', check.rootHash],
      ['witnesses', `${check.witnessAgreements} agree, ${check.witnessDisagreements} disagree`],
    ]);
    if (check.problems.length) sayAll(ctx, check.problems.map((problem) => `  ! ${problem}`));
    return check.consistent && !check.problems.length ? EXIT_OK : EXIT_FAILURE;
  },
};

// ---- policy ------------------------------------------------------------------------------------------------------

const policyShow: CommandSpec = {
  path: ['policy', 'show'],
  summary: 'The local policy gatekeeper in force for the active profile',
  usage: 'dsh health policy show',
  run: async (ctx, args) => {
    noExtras(args, 0, policyShow.usage);
    await ensureUnlocked(ctx, 'reading the policy', flagsOf(args));
    const { matcher } = ctx.services;
    await matcher.loadPolicyLenient();
    const problem = matcher.policyProblem();
    if (problem) throw new CliError('Research is disabled. Check policy.yaml and use profile IDs from `dsh health profile list`. ' + problem.issues.join(' '), EXIT_FAILURE);
    const policy = await matcher.getPolicy();
    const profile = await resolveProfile(ctx, args.flags.profile);
    const effective = await matcher.effectivePolicyFor(profile);
    result(ctx, { problem: null, policy, effective });
    kv(ctx, [
      ['file', dataPaths(ctx.services.vault.dataDir).policy],
      ['version', policy.policy_version],
      ['profile', profile.displayName],
    ]);
    say(ctx, '');
    sayAll(ctx, matcher.describePolicy(effective).map((line) => `  ${line}`));
  },
};

const policyPrint: CommandSpec = {
  path: ['policy', 'print'],
  summary: 'The policy document as YAML',
  usage: 'dsh health policy print',
  run: async (ctx, args) => {
    noExtras(args, 0, policyPrint.usage);
    await ensureUnlocked(ctx, 'reading the policy', flagsOf(args));
    const yaml = formatPolicyYaml(await ctx.services.matcher.getPolicy());
    result(ctx, { yaml });
    say(ctx, yaml);
  },
};

const policySet: CommandSpec = {
  path: ['policy', 'set'],
  summary: 'Replace policy.yaml with a document, after strict validation',
  usage: 'dsh health policy set <policy.yaml>',
  notes: ['Review the full policy interactively and approve with a fresh passphrase. Use IDs from `dsh health profile list` for overrides.'],
  run: async (ctx, args) => {
    noExtras(args, 1, policySet.usage);
    const source = positional(args, 0, 'a policy file');
    if (!ctx.io.interactive || source === '-') throw new CliError('Review and approve a policy file in an interactive terminal.', EXIT_FAILURE);
    await ensureUnlocked(ctx, 'updating the policy', flagsOf(args));
    const session = ctx.services.vault.localSession;
    const text = await readFile(source, 'utf8').catch(() => {
      throw new UsageError('Cannot read the proposed policy.');
    });
    let policy;
    try {
      policy = parsePolicyYaml(text);
    } catch (error) {
      if (error instanceof PolicyError) throw new CliError(`invalid policy — nothing changed:\n${error.issues.map((issue) => `  ! ${issue}`).join('\n')}`, EXIT_FAILURE);
      throw error;
    }
    note(ctx, 'This policy replaces the settings for the entire vault.');
    note(ctx, formatPolicyYaml(policy));
    const passphrase = await ctx.io.secret('Passphrase to approve this policy: ');
    if (!passphrase || !session || ctx.services.vault.localSession !== session) throw new CliError('Policy change was not authorised.', EXIT_DECLINED);
    await ctx.services.matcher.writePolicy(policy, passphrase);
    const problem = ctx.services.matcher.policyProblem();
    result(ctx, { ok: true, policy, problem: problem ? problem.issues : null });
    say(ctx, problem ? `Written, but the reload reports: ${problem.issues.join('; ')}` : `policy.yaml updated (${dataPaths(ctx.services.vault.dataDir).policy}).`);
  },
};

const policyVerify: CommandSpec = {
  path: ['policy', 'verify'],
  summary: 'Check the policy document and the relay\'s transparency log together',
  usage: 'dsh health policy verify',
  run: async (ctx, args) => {
    noExtras(args, 0, policyVerify.usage);
    await ensureUnlocked(ctx, 'verifying policy and log', flagsOf(args));
    await ctx.services.matcher.reloadLocalPolicy();
    const problem = ctx.services.matcher.policyProblem();
    const log = await ctx.services.matcher.verifyLog();
    result(ctx, { policy: problem ? { ok: false, issues: problem.issues } : { ok: true }, log });
    say(ctx, problem ? `policy.yaml is INVALID: ${problem.issues.join('; ')}` : 'policy.yaml is valid.');
    say(ctx, log.consistent ? `Transparency log consistent (tree size ${log.treeSize}, ${log.witnessAgreements} witness(es) agree).` : 'Transparency log INCONSISTENT.');
    sayAll(ctx, log.problems.map((line) => `  ! ${line}`));
    return problem || !log.consistent ? EXIT_FAILURE : EXIT_OK;
  },
};

// ---- consent -----------------------------------------------------------------------------------------------------

const consentPreview: CommandSpec = {
  path: ['consent', 'preview'],
  summary: 'Build the de-identified package a demand would receive — nothing is sent',
  usage: 'dsh health consent preview <demand_id> [--brief]',
  flags: { brief: flag('boolean', 'print the summary without the exact payload') },
  notes: ['What you see is what would be sent: the exact payload JSON, the identifiers that were removed, the date shift, the study pseudonym and the incentive.'],
  run: async (ctx, args) => {
    noExtras(args, 1, consentPreview.usage);
    await ensureUnlocked(ctx, 'building a preview', flagsOf(args));
    const profile = await resolveProfile(ctx, args.flags.profile);
    const demandId = positional(args, 0, 'a demand id');
    const preview = await ctx.services.privacy.buildDeidentifiedPreview(profile.profileId, demandId);
    result(ctx, preview);
    kv(ctx, [
      ['preview', preview.previewId],
      ['demand', demandId],
      ['scenario', SCENARIO_LABEL[preview.scenarioType]],
      ['organisation', preview.orgName],
      ['incentive', money(preview.incentiveUsdCents)],
      ['records', preview.identifiable ? `${preview.resourceUids.length} identifiable record(s) — you choose them for a trial referral` : `${preview.resourceUids.length} de-identified record(s)`],
      ['identifiers removed', `${preview.removedIdentifierCount.fhir} FHIR, ${preview.removedIdentifierCount.omics} omics`],
      ['date shift', `${preview.dateShiftDays} day(s)`],
      ['pseudonym', preview.studyPseudonym],
      ['free text replaced', String(preview.replacedFreeTextSpans.length)],
      ['expires', when(preview.expiresAt)],
      ...(preview.requiresGenomicRiskConfirmation ? [['full genome', `THIS DEMAND TAKES FULL RAW OMICS — approving needs: --genomic-risk-confirm "${GENOMIC_RISK_PHRASE}"`]] : []),
    ]);
    say(ctx, '');
    say(ctx, preview.humanSummary);
    if (args.flags.brief !== true && preview.exactPayloadJson) {
      say(ctx, '');
      say(ctx, 'Exact payload:');
      say(ctx, pretty(safeParse(preview.exactPayloadJson)));
    }
    say(ctx, '');
    say(ctx, `Approve it:  dsh health consent approve ${demandId} --preview ${preview.previewId}`);
  },
};

function safeParse(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return text;
  }
}

const consentApprove: CommandSpec = {
  path: ['consent', 'approve'],
  summary: 'Sign the e-consent and send the package (shows the preview first; needs the passphrase)',
  usage: 'dsh health consent approve <demand_id> [--genomic-risk-confirm "<phrase>"] [--contact-phone <n>] [--contact-email <addr>] [--yes] [--passphrase-stdin]',
  flags: {
    ...PASSPHRASE_FLAGS,
    preview: flag('string', 'retired: an earlier preview cannot authorize a new session', { value: '<id>' }),
    'genomic-risk-confirm': flag('string', `required when the demand takes full raw omics: the typed phrase "${GENOMIC_RISK_PHRASE}"`, { value: '<phrase>' }),
    'contact-phone': flag('string', 'scenario A: a phone number for the trial team', { value: '<phone>' }),
    'contact-email': flag('string', 'scenario A: an e-mail address for the trial team', { value: '<email>' }),
  },
  notes: ['Nothing is sent until you confirm the preview and type the passphrase again. A grant can be revoked with `dsh health consent revoke <grant_id>`; data already downloaded by the organisation cannot be recalled.'],
  run: async (ctx, args) => {
    noExtras(args, 1, consentApprove.usage);
    const { privacy } = ctx.services;
    await ensureUnlocked(ctx, 'approving consent', flagsOf(args));
    const status = privacy.status();
    if (status.outboundPaused) throw new CliError(`outbound sharing is paused since ${status.killedAt ? when(status.killedAt) : 'the Kill Switch'} — resume with: dsh health consent resume`, EXIT_FAILURE);
    const profile = await resolveProfile(ctx, args.flags.profile);
    const demandId = positional(args, 0, 'a demand id');
    if (!status.rehearsal) throw new CliError('Delivery is disabled outside an isolated local rehearsal. You can still review with consent preview.', EXIT_DECLINED);
    if (args.flags.preview) throw new CliError('Consent requires a fresh preview in this session.', EXIT_DECLINED);
    const contact = {
      ...(typeof args.flags.contactPhone === 'string' ? { phone: args.flags.contactPhone } : {}),
      ...(typeof args.flags.contactEmail === 'string' ? { email: args.flags.contactEmail } : {}),
    };
    const preview = await privacy.buildDeidentifiedPreview(profile.profileId, demandId, { contact });
    const previewId = preview.previewId;
    kv(ctx, [
      ['preview', preview.previewId],
      ['scenario', SCENARIO_LABEL[preview.scenarioType]],
      ['organisation', preview.orgName],
      ['incentive', money(preview.incentiveUsdCents)],
      ['records', String(preview.resourceUids.length)],
      ['identifiers removed', `${preview.removedIdentifierCount.fhir} FHIR, ${preview.removedIdentifierCount.omics} omics`],
      ['pseudonym', preview.studyPseudonym],
    ]);
    say(ctx, '');
    say(ctx, preview.humanSummary);
    say(ctx, preview.exactPayloadJson);
    if (preview.scenarioType === 'A_trial' && !(await confirm(ctx, 'Include every record and contact shown in this referral?'))) return EXIT_DECLINED;
    say(ctx, '');
    if (preview.scenarioType === 'A_trial' && typeof args.flags.contactPhone !== 'string' && typeof args.flags.contactEmail !== 'string') note(ctx, 'Scenario A is a referral: add --contact-phone and/or --contact-email so the trial team can reach you.');
    if (preview.requiresGenomicRiskConfirmation && args.flags.genomicRiskConfirm !== GENOMIC_RISK_PHRASE) throw new CliError(`this demand takes your FULL RAW omics. To approve, add:  --genomic-risk-confirm "${GENOMIC_RISK_PHRASE}"`, EXIT_DECLINED);
    if (!(await confirm(ctx, `Send this package to ${preview.orgName} under a signed e-consent?`))) {
      say(ctx, 'Not sent. Nothing left the device.');
      return EXIT_DECLINED;
    }
    const passphrase = await reauthenticate(ctx, flagsOf(args), 'signing the e-consent');
    await privacy.authorizeConsent(passphrase, { action: 'consent', target: previewId });
    const receipt = await privacy.executeConsentGrant(profile.profileId, demandId, preview.scenarioType, previewId, {
      ...(preview.requiresGenomicRiskConfirmation ? { genomicRiskConfirmation: String(args.flags.genomicRiskConfirm) } : {}),
      ...(preview.scenarioType === 'A_trial' ? { resourceUids: preview.resourceUids } : {}),
    });
    printReceipt(ctx, receipt);
    return EXIT_OK;
  },
};

function printReceipt(ctx: RunContext, receipt: ConsentExecutionReceipt): void {
  result(ctx, receipt);
  kv(ctx, [
    ['grant', receipt.grantId],
    ['scenario', SCENARIO_LABEL[receipt.scenarioType]],
    ['sent', receipt.dropId ? `drop ${receipt.dropId}` : '—'],
    ['payload sha256', receipt.payloadSha256],
    ['signature', receipt.econsentSignature],
    ['at', when(receipt.createdAt)],
    ...(receipt.shlUrl ? [['SMART Health Link', receipt.shlUrl]] : []),
    ...(receipt.shlPasscode ? [['passcode', receipt.shlPasscode]] : []),
  ]);
  if (receipt.shlUrl) printQr(ctx, receipt.shlUrl, receipt.scenarioType === 'E_care_share');
  say(ctx, `Revoke any time:  dsh health consent revoke ${receipt.grantId}`);
}

const consentList: CommandSpec = {
  path: ['consent', 'list'],
  summary: 'Every consent grant with its status and delivery ids',
  usage: 'dsh health consent list [--active]',
  flags: { active: flag('boolean', 'only grants that are still in force') },
  run: async (ctx, args) => {
    noExtras(args, 0, consentList.usage);
    await ensureUnlocked(ctx, 'listing grants', flagsOf(args));
    const profile = args.flags.profile !== undefined ? (await resolveProfile(ctx, args.flags.profile)).profileId : undefined;
    const grants = await ctx.services.privacy.listGrants(profile);
    const shown = args.flags.active === true ? grants.filter((grant) => grant.status === 'active') : grants;
    result(ctx, { grants: shown });
    if (!shown.length) {
      say(ctx, 'No consent grants.');
      return EXIT_NOTHING;
    }
    table(ctx, ['grant', 'scenario', 'demand', 'status', 'incentive', 'drops', 'created', 'expires / revoked'], shown.map((grant) => [grant.grantId, grant.scenarioType, grant.demandId ?? '—', grant.status, money(grant.incentiveUsdCents), grant.dropIds.length ? String(grant.dropIds.length) : '—', when(grant.createdAt), grant.revokedAt ? `revoked ${when(grant.revokedAt)}` : grant.expiresAt ? when(grant.expiresAt) : '—']));
  },
};

const consentRevoke: CommandSpec = {
  path: ['consent', 'revoke'],
  summary: 'Revoke one grant and tell the relay to forget its delivery channel',
  usage: 'dsh health consent revoke <grant_id> [--yes]',
  notes: ['Revocation stops future access; data an organisation already downloaded cannot be recalled.'],
  run: async (ctx, args) => {
    noExtras(args, 1, consentRevoke.usage);
    await ensureUnlocked(ctx, 'revoking a grant', flagsOf(args));
    const grantId = positional(args, 0, 'a grant id');
    const grants = await ctx.services.privacy.listGrants();
    const grant = grants.find((item) => item.grantId === grantId);
    if (!grant) throw new CliError(`no grant ${grantId}`, EXIT_FAILURE);
    if (grant.status === 'revoked') {
      say(ctx, `Grant ${grantId} was already revoked${grant.revokedAt ? ` at ${when(grant.revokedAt)}` : ''}.`);
      return EXIT_OK;
    }
    if (!(await confirm(ctx, `Revoke the ${grant.scenarioType} grant ${grantId} to ${grant.recipientOrgId ?? 'its organisation'} (${grant.status})?`))) {
      say(ctx, 'Not revoked.');
      return EXIT_DECLINED;
    }
    await ctx.services.privacy.revokeConsentGrant(grantId);
    result(ctx, { revoked: grantId });
    say(ctx, `Revoked ${grantId}.`);
  },
};

const consentKillAll: CommandSpec = {
  path: ['consent', 'kill-all'],
  summary: 'Kill Switch: revoke every active grant and pause all outbound sharing',
  usage: 'dsh health consent kill-all [--yes]',
  run: async (ctx, args) => {
    noExtras(args, 0, consentKillAll.usage);
    await ensureUnlocked(ctx, 'the Kill Switch', flagsOf(args));
    const profileId = args.flags.profile !== undefined && args.flags.profile !== 'all' ? (await resolveProfile(ctx, args.flags.profile)).profileId : undefined;
    if (!(await confirm(ctx, 'Revoke EVERY active consent grant and pause all outbound sharing?'))) {
      say(ctx, 'Not done.');
      return EXIT_DECLINED;
    }
    const outcome = await ctx.services.privacy.killAllActiveGrants(profileId);
    result(ctx, outcome);
    say(ctx, `Kill Switch: ${outcome.revokedCount} grant(s) revoked; outbound sharing is paused. Resume later with: dsh health consent resume`);
  },
};

const consentStatus: CommandSpec = {
  path: ['consent', 'status'],
  summary: 'Privacy exchange state: relay, Kill Switch, re-auth window, anonymous counting queue',
  usage: 'dsh health consent status',
  run: async (ctx, args) => {
    noExtras(args, 0, consentStatus.usage);
    await ensureUnlocked(ctx, 'reading the exchange status', flagsOf(args));
    const status = ctx.services.privacy.status();
    const [grants, chats] = await Promise.all([ctx.services.privacy.listGrants(), Promise.resolve(ctx.services.privacy.chatSessions())]);
    result(ctx, { ...status, grants, chats });
    kv(ctx, [
      ['relay', status.relayUrl],
      ['outbound', status.outboundPaused ? `PAUSED${status.killedAt ? ` since ${when(status.killedAt)}` : ''}` : 'open'],
      ['firewall', status.firewallReady ? 'ready' : 'not loaded'],
      ['re-auth', status.reauthWindowOpen ? 'window open' : status.reauthRequired ? 'required for consent' : 'not required'],
      ['active grants', String(grants.filter((grant) => grant.status === 'active').length)],
      ['counting queue', `${status.counting.queueLength} waiting · ${status.counting.submitted} submitted · ${status.counting.failed} failed${status.counting.paused ? ' · paused' : ''}`],
      ['open chats', String(status.openChats)],
    ]);
    if (chats.length) table(ctx, ['room', 'nickname', 'peer bound', 'expires'], chats.map((chat) => [chat.roomToken, chat.nickname, chat.boundPeerKey ? 'yes' : 'no', when(chat.expiresAt)]));
    if (status.counting.lastError) note(ctx, `counting: ${status.counting.lastError}`);
  },
};

const consentResume: CommandSpec = {
  path: ['consent', 'resume'],
  summary: 'Lift the Kill Switch: outbound sharing is allowed again',
  usage: 'dsh health consent resume [--yes] [--passphrase-stdin]',
  flags: { ...PASSPHRASE_FLAGS },
  run: async (ctx, args) => {
    noExtras(args, 0, consentResume.usage);
    await ensureUnlocked(ctx, 'resuming outbound sharing', flagsOf(args));
    if (!(await confirm(ctx, 'Allow outbound sharing again?'))) {
      say(ctx, 'Still paused.');
      return EXIT_DECLINED;
    }
    await ctx.services.privacy.authorizeConsent(await reauthenticate(ctx, flagsOf(args), 'lifting the local pause'), { action: 'resume', target: 'outbound' });
    await ctx.services.privacy.resumeOutbound();
    const status = ctx.services.privacy.status();
    result(ctx, status);
    say(ctx, status.outboundPaused ? 'Outbound sharing is still paused.' : 'The local pause was lifted. Existing revocations remain in force.');
  },
};

// ---- share -------------------------------------------------------------------------------------------------------

const parseExpires = (raw: unknown): number => parseHours(String(raw ?? '24h'));

const shareCreate: CommandSpec = {
  path: ['share', 'shl', 'create'],
  summary: 'A revocable, end-to-end encrypted SMART Health Link over chosen records (+ a terminal QR code)',
  usage: 'dsh health share shl create --resource <uid>... [--expires 24h] [--passcode] [--label <text>] [--no-qr]',
  flags: { ...PASSPHRASE_FLAGS, resource: flag('repeat', 'a resource uid, required and repeatable', { value: '<uid>' }), expires: flag('string', 'how long the link stays readable', { value: '<24h|7d|hours>', default: '24h' }), passcode: flag('boolean', 'require a passcode (the default; --no-passcode sends without one)'), 'no-passcode': flag('boolean', 'do not require a passcode'), label: flag('string', 'a note stored with the grant', { value: '<text>' }), 'no-qr': flag('boolean', 'do not draw the QR code') },
  notes: ['Only explicitly selected records, 24 hours, passcode required by default. The relay never sees the content or the key; revoke with `dsh health share shl revoke <grant>` or `dsh health consent revoke <grant>`.'],
  run: async (ctx, args) => {
    noExtras(args, 0, shareCreate.usage);
    await ensureUnlocked(ctx, 'creating a SMART Health Link', flagsOf(args));
    const profile = await resolveProfile(ctx, args.flags.profile === 'self' ? undefined : args.flags.profile);
    const uids = args.flags.resource as string[] | undefined;
    if (!uids?.length) throw new UsageError('Select at least one record with --resource <uid>.');
    if (!ctx.services.privacy.status().rehearsal) throw new CliError('Link creation is disabled outside an isolated local rehearsal.', EXIT_DECLINED);
    const expiresHours = parseExpires(args.flags.expires);
    if (!(expiresHours > 0 && expiresHours <= 24 * 14)) throw new UsageError('--expires must be between 1 hour and 14 days');
    const selection = { profileId: profile.profileId, resourceUids: uids, expiresHours, requirePasscode: args.flags.noPasscode !== true,
      ...(typeof args.flags.label === 'string' ? { label: args.flags.label } : {}) };
    const preview = await ctx.services.privacy.buildCarePreview(selection);
    say(ctx, preview.exactPayloadJson);
    if (!(await confirm(ctx, 'Create a link to this exact selection?'))) return EXIT_DECLINED;
    const passphrase = await reauthenticate(ctx, flagsOf(args), 'creating a care-sharing link');
    await ctx.services.privacy.authorizeConsent(passphrase, { action: 'care', target: preview.previewId });
    const receipt = await ctx.services.privacy.createCareShl(selection, preview.previewId);
    result(ctx, { ...receipt, resourceUids: uids, expiresHours });
    kv(ctx, [
      ['grant', receipt.grantId],
      ['records', String(uids.length)],
      ['link', receipt.shlUrl ?? '(not returned)'],
      ...(receipt.shlPasscode ? [['passcode', receipt.shlPasscode]] : []),
      ['expires', `${expiresHours} hour(s) from now`],
    ]);
    if (receipt.shlUrl) printQr(ctx, receipt.shlUrl, args.flags.noQr !== true);
    say(ctx, `Revoke:  dsh health share shl revoke ${receipt.grantId}`);
  },
};

const shareShow: CommandSpec = {
  path: ['share', 'shl', 'show'],
  summary: 'Show a link again (while its grant is active)',
  usage: 'dsh health share shl show <grant> [--no-qr]',
  flags: { ...PASSPHRASE_FLAGS, 'no-qr': flag('boolean', 'do not draw the QR code') },
  run: async (ctx, args) => {
    noExtras(args, 1, shareShow.usage);
    await ensureUnlocked(ctx, 'showing a SMART Health Link', flagsOf(args));
    const grantId = positional(args, 0, 'a grant id');
    await ctx.services.privacy.authorizeConsent(await reauthenticate(ctx, flagsOf(args), 'showing a link'), { action: 'show', target: grantId });
    const link = await ctx.services.privacy.shlLink(grantId);
    if (!link) throw new CliError('that grant has no (active) SMART Health Link', EXIT_FAILURE);
    result(ctx, link);
    kv(ctx, [
      ['link', link.shlUrl],
      ...(link.shlPasscode ? [['passcode', link.shlPasscode]] : []),
      ['expires', when(link.expiresAt)],
    ]);
    printQr(ctx, link.shlUrl, args.flags.noQr !== true);
  },
};

const shareRevoke: CommandSpec = {
  path: ['share', 'shl', 'revoke'],
  summary: 'Revoke a shared link (= consent revoke <grant>)',
  usage: 'dsh health share shl revoke <grant> [--yes]',
  run: async (ctx, args) => {
    noExtras(args, 1, shareRevoke.usage);
    await ensureUnlocked(ctx, 'revoking a link', flagsOf(args));
    const grantId = positional(args, 0, 'a grant id');
    if (!(await confirm(ctx, `Revoke the link of grant ${grantId}?`))) {
      say(ctx, 'Not revoked.');
      return EXIT_DECLINED;
    }
    await ctx.services.privacy.revokeConsentGrant(grantId);
    result(ctx, { revoked: grantId });
    say(ctx, `Revoked ${grantId}.`);
  },
};

// ---- wallet ------------------------------------------------------------------------------------------------------

const walletBalance: CommandSpec = {
  path: ['wallet', 'balance'],
  summary: 'Blinded incentive vouchers by state',
  usage: 'dsh health wallet balance',
  run: async (ctx, args) => {
    noExtras(args, 0, walletBalance.usage);
    await ensureUnlocked(ctx, 'reading the wallet', flagsOf(args));
    const profile = await resolveProfile(ctx, args.flags.profile);
    const balance = await ctx.services.privacy.walletBalance(profile.profileId);
    result(ctx, { profileId: profile.profileId, ...balance });
    kv(ctx, [
      ['still blind', money(balance.pendingUsdCents)],
      ['ready to redeem', money(balance.readyUsdCents)],
      ['redeemed', money(balance.redeemedUsdCents)],
      ['vouchers', String(balance.voucherCount)],
    ]);
    if (balance.pendingUsdCents > 0) note(ctx, 'Blind vouchers become redeemable once the relay countersigns them (automatic while a LifeMesh host runs).');
  },
};

const walletVouchers: CommandSpec = {
  path: ['wallet', 'vouchers'],
  summary: 'Every voucher',
  usage: 'dsh health wallet vouchers [--ready]',
  flags: { ready: flag('boolean', 'only vouchers that can be redeemed now') },
  run: async (ctx, args) => {
    noExtras(args, 0, walletVouchers.usage);
    await ensureUnlocked(ctx, 'reading vouchers', flagsOf(args));
    const profileId = args.flags.profile !== undefined ? (await resolveProfile(ctx, args.flags.profile)).profileId : undefined;
    const vouchers = await ctx.services.privacy.listVouchers(profileId);
    const shown = args.flags.ready === true ? vouchers.filter((voucher) => voucher.status === 'ready') : vouchers;
    result(ctx, { vouchers: shown });
    if (!shown.length) {
      say(ctx, 'No vouchers.');
      return EXIT_NOTHING;
    }
    table(ctx, ['voucher', 'amount', 'status', 'grant', 'issued', 'redeemed'], shown.map((voucher) => [voucher.voucherId, money(voucher.amountUsdCents), voucher.status, voucher.grantId ?? '—', when(voucher.issuedAt), voucher.redeemedAt ? when(voucher.redeemedAt) : '—']));
  },
};

const walletRedeem: CommandSpec = {
  path: ['wallet', 'redeem'],
  summary: 'Redeem a voucher anonymously (the settlement endpoint never learns which study it came from)',
  usage: 'dsh health wallet redeem <voucher_id> --type fiat|llm_credits|donation --target <destination> [--yes]',
  flags: { ...PASSPHRASE_FLAGS, type: flag('string', 'payout kind', { value: `<${PAYOUT_TYPES.join('|')}>` }), target: flag('string', 'where it goes: an account reference, an LLM-credit account or a charity id', { value: '<destination>' }) },
  run: async (ctx, args) => {
    noExtras(args, 1, walletRedeem.usage);
    await ensureUnlocked(ctx, 'redeeming a voucher', flagsOf(args));
    const voucherId = positional(args, 0, 'a voucher id');
    const type = typeof args.flags.type === 'string' ? oneOf(args.flags.type, PAYOUT_TYPES, 'type') : undefined;
    const target = typeof args.flags.target === 'string' && args.flags.target.trim() ? args.flags.target.trim() : undefined;
    if (!type || !target) throw new UsageError('redeem needs --type and --target');
    const voucher = (await ctx.services.privacy.listVouchers()).find((item) => item.voucherId === voucherId);
    if (!voucher) throw new CliError(`no voucher ${voucherId}`, EXIT_FAILURE);
    if (voucher.status !== 'ready') throw new CliError(`voucher ${voucherId} is ${voucher.status}, not ready to redeem`, EXIT_FAILURE);
    if (!(await confirm(ctx, `Redeem ${money(voucher.amountUsdCents)} as ${type} to "${target}"?`))) {
      say(ctx, 'Not redeemed.');
      return EXIT_DECLINED;
    }
    await ctx.services.privacy.authorizeConsent(await reauthenticate(ctx, flagsOf(args), 'redeeming this voucher'), { action: 'redeem', target: voucherId, payout: { type, target } });
    const receipt = await ctx.services.privacy.redeemBlindedVoucher(voucherId, { type, target });
    result(ctx, { voucherId, ...receipt });
    kv(ctx, [
      ['voucher', voucherId],
      ['amount', money(voucher.amountUsdCents)],
      ['status', receipt.status],
      ['receipt', receipt.receiptId],
    ]);
  },
};

export const EXCHANGE_COMMANDS: readonly CommandSpec[] = [matchSync, matchRun, matchInspect, matchOpportunities, matchDismiss, matchDemands, matchVerifyLog, policyShow, policyPrint, policySet, policyVerify, consentPreview, consentApprove, consentList, consentRevoke, consentKillAll, consentStatus, consentResume, shareCreate, shareShow, shareRevoke, walletBalance, walletVouchers, walletRedeem];
