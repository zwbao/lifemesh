/**
 * Data commands (docs/01 §5–6, docs/PRD-Master §4.2): `ingest` — files, directories, the human review
 * queue, SMART on FHIR — and `query` — FHIR resources, lab trends, wearables, variants by gene or by
 * coordinate, semantic search.
 */
import { spawn } from 'node:child_process';
import { readdir, readFile, stat } from 'node:fs/promises';
import path from 'node:path';
import type { FhirStoredResource, IngestHintType, IngestionJobRecord, IngestionStatus, ProvenanceTier, WearableMetricType } from '@lifemesh/dsh-health-core/contracts';
import { genomicHgvs, variantObservations, variantUid, type VariantCall, type VariantObservationOptions } from '@lifemesh/dsh-health-omics';
import type { FhirDraft, PendingReview } from '@lifemesh/dsh-health-ingest';
import { flag } from '../args.ts';
import type { Parsed } from '../args.ts';
import { CliError, UsageError } from '../io.ts';
import { EXIT_DECLINED, EXIT_FAILURE, EXIT_NOTHING, EXIT_OK, confirm, ensureUnlocked, kv, note, oneOf, parseHours, resolveProfile, result, say, sayAll, table, when, type RunContext } from './context.ts';
import { PASSPHRASE_FLAGS, type CommandSpec } from './spec.ts';

const HINTS: readonly IngestHintType[] = ['auto', 'pdf', 'image', 'vcf', 'cram', 'fastq', 'h5ad', 'mzml', 'apple_health', 'wearable', 'measurement_table'];
const WEARABLE_METRICS: readonly WearableMetricType[] = ['heart_rate', 'resting_hr', 'hrv_rmssd', 'hrv_sdnn', 'spo2', 'respiratory_rate', 'skin_temp_delta', 'blood_glucose_cgm', 'bp_systolic', 'bp_diastolic', 'steps', 'active_kcal', 'sleep_stage_deep_min', 'sleep_stage_rem_min', 'sleep_stage_light_min', 'sleep_stage_awake_min'];
const TIERS: readonly ProvenanceTier[] = ['Tier1', 'Tier2', 'Tier3'];
const JOB_STATUSES: readonly IngestionStatus[] = ['queued', 'parsing', 'awaiting_user_review', 'committed', 'failed'];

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

/** `--type` as spelled on the command line (docs/PRD-Master §4.2) → the ingest hint. */
function hintOf(raw: string): IngestHintType {
  const normalised = raw.toLowerCase().replace(/-/g, '_');
  const hint = HINTS.find((value) => value === normalised);
  if (!hint) throw new UsageError(`--type must be one of ${HINTS.map((value) => value.replace(/_/g, '-')).join(', ')}`);
  return hint;
}

/** A provenance proof: the JWS / VC JSON itself, or a file holding it. */
async function proofOf(raw: string, flagName: string): Promise<string> {
  const trimmed = raw.trim();
  if (trimmed.startsWith('eyJ') || trimmed.startsWith('{') || trimmed.startsWith('shc:')) return trimmed;
  const text = await readFile(trimmed, 'utf8').catch((error: unknown) => {
    throw new UsageError(`--${flagName}: ${error instanceof Error ? error.message : String(error)}`);
  });
  if (!text.trim()) throw new UsageError(`--${flagName}: ${trimmed} is empty`);
  return text.trim();
}

/** The files under a directory, like the service's own walk: dot entries skipped, six levels deep, 2 000 files. */
async function walk(dir: string, depth = 0, out: Array<{ path: string }> = []): Promise<Array<{ path: string }>> {
  if (depth > 6 || out.length >= 2_000) return out;
  for (const entry of await readdir(dir).catch(() => [] as string[])) {
    if (entry.startsWith('.')) continue;
    const full = path.join(dir, entry);
    const info = await stat(full).catch(() => undefined);
    if (info?.isDirectory()) await walk(full, depth + 1, out);
    else if (info?.isFile()) out.push({ path: full });
    if (out.length >= 2_000) break;
  }
  return out;
}

const pendingOf = (job: IngestionJobRecord): PendingReview | undefined => (job.pendingReview && Array.isArray((job.pendingReview as { drafts?: unknown }).drafts) ? (job.pendingReview as unknown as PendingReview) : undefined);

const jobLine = (job: IngestionJobRecord): string => `${job.status}${job.errorMessage ? ` — ${job.errorMessage}` : ''}`;

async function jobOrThrow(ctx: RunContext, jobId: string): Promise<IngestionJobRecord> {
  const job = await ctx.services.ingest.getJob(jobId);
  if (!job) throw new CliError(`no ingestion job ${jobId}`, EXIT_FAILURE);
  return job;
}

// ---- ingest -------------------------------------------------------------------------------------------------------

const ingestCommand: CommandSpec = {
  path: ['ingest'],
  summary: 'Import clinical documents, wearables or omics files (directories are walked recursively)',
  usage: 'dsh health ingest <path>... [--type auto|pdf|vcf|cram|fastq|h5ad|mzml|apple-health] [--tier auto] [--sequencing-manifest <jws|file>] [--shc <jws|file>]',
  flags: {
    ...PASSPHRASE_FLAGS,
    type: flag('string', 'force the pipeline; by default the format is detected from the content', { value: '<type>', default: 'auto' }),
    tier: flag('string', 'provenance tier request; only "auto" exists — tiers are earned by verification, never declared', { value: '<auto>', default: 'auto' }),
    'sequencing-manifest': flag('string', 'sequencing-lab signed manifest (JWS) for a VCF: raises it to Tier 1', { value: '<jws|file>' }),
    shc: flag('string', 'SMART Health Card that belongs to the document (shc: URI, JWS or VC JSON): raises it to Tier 1', { value: '<jws|file>' }),
    quiet: flag('boolean', 'do not print per-step progress'),
    'no-wait': flag('boolean', 'return as soon as every file is stored; build the index of a variant file later with `dsh health ingest index`'),
    'index-timeout': flag('number', 'minutes to wait for a variant file\'s index (TileDB + the high-value variant index) before returning; the build goes on only while this process lives', { value: '<minutes>', default: 30 }),
  },
  notes: [
    'Provenance is derived, not chosen: a PDF without a verified signature lands in Tier 3 whatever `--tier` says. Records the extractor is unsure about wait in `dsh health ingest review list`.',
    'A VCF is indexed after it is stored — `--gene`, `--region --indexed`, matching probes and the research pipelines all read that index. A command line is one process, so it waits for the build (up to --index-timeout) instead of leaving a half-built index behind.',
  ],
  run: async (ctx, args) => {
    if (!args.positionals.length) throw new UsageError(`ingest needs at least one path — usage: ${ingestCommand.usage}`);
    if (String(args.flags.tier) !== 'auto') throw new UsageError('--tier only accepts "auto": provenance tiers are earned by verification (signed manifests, SMART Health Cards, SMART on FHIR), never declared');
    const { ingest, vault } = ctx.services;
    await ensureUnlocked(ctx, 'ingestion', flagsOf(args));
    const profileId = (await resolveProfile(ctx, args.flags.profile)).profileId;
    const hint = hintOf(String(args.flags.type ?? 'auto'));
    const options: { sequencingManifestJws?: string; smartHealthCard?: string } = {};
    if (typeof args.flags.sequencingManifest === 'string') options.sequencingManifestJws = await proofOf(args.flags.sequencingManifest, 'sequencing-manifest');
    if (typeof args.flags.shc === 'string') options.smartHealthCard = await proofOf(args.flags.shc, 'shc');
    // Directories are walked here (not by the service) so every file gets its own line in the report.
    const paths: string[] = [];
    for (const raw of args.positionals) {
      const resolved = path.resolve(raw);
      const info = await stat(resolved).catch(() => undefined);
      if (!info) {
        note(ctx, `skipping ${raw}: not found`);
        continue;
      }
      if (info.isDirectory()) paths.push(...(await walk(resolved)).map((file) => file.path));
      else paths.push(resolved);
    }
    if (!paths.length) throw new CliError('none of the paths exist', EXIT_NOTHING);
    const lastStep = new Map<string, string>();
    const off = ingest.onProgress((progress) => {
      if (ctx.json || args.flags.quiet === true || !progress.currentStep || lastStep.get(progress.jobId) === progress.currentStep) return;
      lastStep.set(progress.jobId, progress.currentStep);
      note(ctx, `  ${progress.jobId}  ${progress.progressPct}%  ${progress.currentStep}`);
    });
    const items: Array<{ path: string; jobId?: string; status?: string; duplicateOfBlobId?: string; job?: IngestionJobRecord; error?: string; index?: string; indexError?: string }> = [];
    try {
      for (const filePath of paths) {
        try {
          const item = await ingest.ingestLocalPath(profileId, filePath, hint, options);
          items.push({ path: filePath, jobId: item.jobId, status: item.status, duplicateOfBlobId: item.duplicateOfBlobId, job: await vault.getIngestionJob(item.jobId) });
        } catch (error) {
          items.push({ path: filePath, error: error instanceof Error ? error.message : String(error) });
        }
      }
    } finally {
      off();
    }
    // Variant files are indexed in the background so that a 100 GB file never blocks the caller; a command
    // line is one process, though, so it waits for the build rather than exit with the index half-written.
    const timeoutMinutes = typeof args.flags['index-timeout'] === 'number' ? args.flags['index-timeout'] : 30;
    if (!(timeoutMinutes > 0)) throw new UsageError('--index-timeout must be a positive number of minutes');
    if (args.flags['no-wait'] !== true) {
      const datasets = await vault.listOmicsDatasets(profileId);
      for (const item of items) {
        if (item.job?.status !== 'committed' || item.job.pipelineType !== 'omics_variant') continue;
        const dataset = datasets.find((candidate) => candidate.primaryBlobId === item.job!.blobId);
        if (!dataset || dataset.indexedStatus === 'ready') continue;
        if (!ctx.json) note(ctx, `  building the variant index for ${dataset.datasetId} (up to ${timeoutMinutes} min; Ctrl-C leaves it for \`dsh health ingest index ${dataset.datasetId}\`)`);
        const indexed = await ctx.services.omics.ensureIndexed(dataset.datasetId, timeoutMinutes * 60_000);
        item.index = indexed.indexedStatus;
        item.indexError = typeof (indexed.qcMetrics as Record<string, unknown> | undefined)?.error === 'string' ? String((indexed.qcMetrics as Record<string, unknown>).error) : undefined;
      }
    }
    const failed = items.filter((item) => item.error !== undefined || item.job?.status === 'failed' || item.index === 'failed');
    const review = items.filter((item) => item.job?.status === 'awaiting_user_review');
    const committed = items.filter((item) => item.job?.status === 'committed').length;
    result(ctx, { profileId, items, committed, awaitingReview: review.length, failed: failed.length });
    table(ctx, ['status', 'job', 'path'], items.map((item) => [item.error ? `failed — ${item.error}` : item.job ? `${jobLine(item.job)}${item.index ? ` · index ${item.index}${item.indexError ? ` — ${item.indexError}` : ''}` : ''}` : String(item.status), item.jobId ?? '—', item.path + (item.duplicateOfBlobId ? ` (duplicate of ${item.duplicateOfBlobId})` : '')]));
    say(ctx, '');
    say(ctx, `${items.length} item(s): ${committed} committed, ${review.length} awaiting review, ${failed.length} failed.`);
    for (const item of review.slice(0, 5)) say(ctx, `  review:  dsh health ingest review show ${item.jobId}`);
    return failed.length ? EXIT_FAILURE : EXIT_OK;
  },
};

/** Wait for (or restart) the index of a variant dataset. */
const ingestIndex: CommandSpec = {
  path: ['ingest', 'index'],
  summary: 'Build the index of a stored VCF/BCF (TileDB + the high-value variant index) in the foreground',
  usage: 'dsh health ingest index <dataset_id|all> [--timeout <minutes>]',
  flags: { ...PASSPHRASE_FLAGS, timeout: flag('number', 'give up waiting after this many minutes (the build is abandoned and can be restarted)', { value: '<minutes>', default: 60 }) },
  notes: ['The index is built in the background when a variant file is stored. This command joins a running build, restarts one that failed or was abandoned (Ctrl-C, a crash), and returns at once for a dataset that is already indexed.'],
  run: async (ctx, args) => {
    const target = positional(args, 0, 'a dataset id or `all`');
    noExtras(args, 1, ingestIndex.usage);
    await ensureUnlocked(ctx, 'indexing a dataset', flagsOf(args));
    const profileId = (await resolveProfile(ctx, args.flags.profile)).profileId;
    const minutes = typeof args.flags.timeout === 'number' ? args.flags.timeout : 60;
    if (!(minutes > 0)) throw new UsageError('--timeout must be a positive number of minutes');
    const datasets = (await ctx.services.vault.listOmicsDatasets(profileId)).filter((dataset) => target === 'all' || dataset.datasetId === target);
    if (!datasets.length) throw new CliError(target === 'all' ? 'no omics dataset in this profile' : `no omics dataset ${target} in this profile`, target === 'all' ? EXIT_NOTHING : EXIT_FAILURE);
    const rows: Array<{ datasetId: string; indexedStatus: string; error?: string }> = [];
    for (const dataset of datasets) {
      if (!ctx.json) note(ctx, `  ${dataset.datasetId}: ${dataset.indexedStatus}${dataset.indexedStatus === 'ready' ? '' : ' — building…'}`);
      const indexed = await ctx.services.omics.ensureIndexed(dataset.datasetId, minutes * 60_000);
      const error = (indexed.qcMetrics as Record<string, unknown> | undefined)?.error;
      rows.push({ datasetId: indexed.datasetId, indexedStatus: indexed.indexedStatus, ...(typeof error === 'string' ? { error } : {}) });
    }
    result(ctx, { datasets: rows });
    table(ctx, ['dataset', 'index', 'error'], rows.map((row) => [row.datasetId, row.indexedStatus, row.error ?? '—']));
    return rows.some((row) => row.indexedStatus === 'failed' || row.indexedStatus === 'indexing') ? EXIT_FAILURE : EXIT_OK;
  },
};

const ingestJobs: CommandSpec = {
  path: ['ingest', 'jobs'],
  summary: 'Every ingestion job of a profile',
  usage: 'dsh health ingest jobs [--status queued|parsing|awaiting_user_review|committed|failed]',
  flags: { status: flag('string', 'only this status', { value: '<status>' }) },
  run: async (ctx, args) => {
    noExtras(args, 0, ingestJobs.usage);
    await ensureUnlocked(ctx, 'listing ingestion jobs', flagsOf(args));
    const profileId = (await resolveProfile(ctx, args.flags.profile)).profileId;
    const status = typeof args.flags.status === 'string' ? oneOf(args.flags.status, JOB_STATUSES, 'status') : undefined;
    const jobs = await ctx.services.ingest.listJobs(profileId, status);
    result(ctx, { jobs });
    if (!jobs.length) {
      say(ctx, 'No ingestion jobs.');
      return EXIT_NOTHING;
    }
    table(ctx, ['job', 'status', 'pipeline', 'progress', 'created'], jobs.map((job) => [job.jobId, job.status, job.pipelineType, `${job.progressPct}%`, when(job.createdAt)]));
  },
};

const reviewList: CommandSpec = {
  path: ['ingest', 'review', 'list'],
  summary: 'Jobs whose extracted records wait for a human decision',
  usage: 'dsh health ingest review list',
  run: async (ctx, args) => {
    noExtras(args, 0, reviewList.usage);
    await ensureUnlocked(ctx, 'listing pending reviews', flagsOf(args));
    const profileId = (await resolveProfile(ctx, args.flags.profile)).profileId;
    const jobs = await ctx.services.ingest.listPendingReviews(profileId);
    result(ctx, { jobs });
    if (!jobs.length) {
      say(ctx, 'Nothing awaits review.');
      return EXIT_NOTHING;
    }
    table(ctx, ['job', 'file', 'drafts', 'flagged', 'tier', 'since'], jobs.map((job) => {
      const pending = pendingOf(job);
      return [job.jobId, pending?.sourceFilename ?? '—', String(pending?.drafts.length ?? 0), String(pending?.drafts.reduce((count, draft) => count + draft.flaggedFields.length, 0) ?? 0), pending?.provenanceTier ?? '—', when(job.createdAt)];
    }));
    say(ctx, 'Open one with: dsh health ingest review show <job>');
  },
};

function describeDraft(draft: FhirDraft, withJson: boolean): string[] {
  const lines = [`Draft ${draft.id} · ${draft.resourceType}${draft.label ? ` · ${draft.label}` : ''}`];
  for (const flagged of draft.flaggedFields) lines.push(`  ! ${flagged.path} = ${JSON.stringify(flagged.value)} — ${flagged.reason} (confidence ${flagged.confidence})`);
  if (withJson) lines.push(...pretty(draft.fhirJson).split('\n'));
  return lines;
}

const reviewShow: CommandSpec = {
  path: ['ingest', 'review', 'show'],
  summary: 'The records a job extracted, with every flagged field and the raw FHIR',
  usage: 'dsh health ingest review show <job>',
  flags: { brief: flag('boolean', 'list the drafts without their FHIR JSON') },
  run: async (ctx, args) => {
    noExtras(args, 1, reviewShow.usage);
    await ensureUnlocked(ctx, 'showing a review', flagsOf(args));
    const job = await jobOrThrow(ctx, positional(args, 0, 'a job id'));
    const pending = pendingOf(job);
    if (!pending) throw new CliError(`job ${job.jobId} is ${job.status} and holds no pending records`, EXIT_FAILURE);
    result(ctx, { job: { ...job, pendingReview: pending } });
    kv(ctx, [
      ['job', job.jobId],
      ['file', pending.sourceFilename],
      ['status', job.status],
      ['tier', pending.provenanceTier],
      ['because', pending.provenance.reasons.join('; ')],
      ['auto-committed', String(pending.autoCommitted)],
      ['to review', String(pending.drafts.length)],
    ]);
    say(ctx, '');
    for (const draft of pending.drafts) {
      sayAll(ctx, describeDraft(draft, args.flags.brief !== true));
      say(ctx, '');
    }
    say(ctx, `Accept them with: dsh health ingest review commit ${job.jobId}${pending.drafts.length > 1 ? ' --only <draft-id,<draft-id>>' : ''}`);
  },
};

const reviewCommit: CommandSpec = {
  path: ['ingest', 'review', 'commit'],
  summary: 'Write the reviewed records into the vault at the job\'s provenance tier',
  usage: 'dsh health ingest review commit <job> [--only <id,id>] [--edits <file.json>] [--yes]',
  flags: { only: flag('string', 'commit just these draft ids', { value: '<id,id>' }), edits: flag('string', 'a JSON array of edited drafts [{ id, fhirJson }] to commit in place of the originals', { value: '<file>' }) },
  notes: ['Drafts left out are not written; the job is closed either way. Only clinical content may be edited — provenance fields come from the extraction, not from the file.'],
  run: async (ctx, args) => {
    noExtras(args, 1, reviewCommit.usage);
    await ensureUnlocked(ctx, 'committing a review', flagsOf(args));
    const job = await jobOrThrow(ctx, positional(args, 0, 'a job id'));
    const pending = pendingOf(job);
    if (job.status !== 'awaiting_user_review' || !pending) throw new CliError(`job ${job.jobId} is ${job.status}, not awaiting review`, EXIT_FAILURE);
    let edits: Array<Record<string, unknown>>;
    if (typeof args.flags.edits === 'string') {
      const text = await readFile(args.flags.edits, 'utf8').catch((error: unknown) => {
        throw new UsageError(`--edits: ${error instanceof Error ? error.message : String(error)}`);
      });
      let parsed: unknown;
      try {
        parsed = JSON.parse(text);
      } catch (error) {
        throw new UsageError(`--edits: not JSON (${error instanceof Error ? error.message : String(error)})`);
      }
      if (!Array.isArray(parsed)) throw new UsageError('--edits: the file must hold a JSON array of { id, fhirJson }');
      edits = parsed as Array<Record<string, unknown>>;
    } else {
      const only = typeof args.flags.only === 'string' ? new Set(args.flags.only.split(',').map((id) => id.trim()).filter(Boolean)) : undefined;
      edits = pending.drafts.filter((draft) => !only || only.has(draft.id)).map((draft) => ({ id: draft.id, fhirJson: draft.fhirJson }));
      if (only) for (const id of only) if (!pending.drafts.some((draft) => draft.id === id)) throw new UsageError(`--only: draft ${id} is not part of job ${job.jobId}`);
    }
    if (!edits.length) throw new UsageError('nothing selected: the job has no drafts, or --only matched none');
    if (!(await confirm(ctx, `Commit ${edits.length} of ${pending.drafts.length} record(s) from ${pending.sourceFilename} as ${pending.provenanceTier}?`))) {
      say(ctx, 'Not committed — the job still awaits review.');
      return EXIT_DECLINED;
    }
    const uids = await ctx.services.ingest.commitPendingReview(job.jobId, edits);
    result(ctx, { jobId: job.jobId, committed: uids, skipped: pending.drafts.length - uids.length, tier: pending.provenanceTier });
    say(ctx, `Committed ${uids.length} record(s) as ${pending.provenanceTier}.`);
  },
};

const reviewDiscard: CommandSpec = {
  path: ['ingest', 'review', 'discard'],
  summary: 'Drop a job\'s pending records (the encrypted source file stays in the vault)',
  usage: 'dsh health ingest review discard <job> [--yes]',
  run: async (ctx, args) => {
    noExtras(args, 1, reviewDiscard.usage);
    await ensureUnlocked(ctx, 'discarding a review', flagsOf(args));
    const job = await jobOrThrow(ctx, positional(args, 0, 'a job id'));
    if (job.status !== 'awaiting_user_review') throw new CliError(`job ${job.jobId} is ${job.status}, not awaiting review`, EXIT_FAILURE);
    const count = pendingOf(job)?.drafts.length ?? 0;
    if (!(await confirm(ctx, `Discard the ${count} pending record(s) of job ${job.jobId}?`))) {
      say(ctx, 'Not discarded.');
      return EXIT_DECLINED;
    }
    await ctx.services.ingest.discardPendingReview(job.jobId);
    result(ctx, { jobId: job.jobId, discarded: count });
    say(ctx, `Discarded ${count} record(s).`);
  },
};

const smartOnFhir: CommandSpec = {
  path: ['ingest', 'smart-on-fhir'],
  summary: 'Pull your record from a clinic / patient portal over SMART on FHIR (Tier 1)',
  usage: 'dsh health ingest smart-on-fhir <issuer-url> [--port <n>] [--timeout 5m] [--no-open]',
  flags: { port: flag('number', 'fixed local port for the redirect (default: a free one)', { value: '<n>' }), timeout: flag('string', 'how long to wait for the browser round-trip', { value: '<5m>', default: '5m' }), 'no-open': flag('boolean', 'print the authorisation URL instead of opening a browser') },
  notes: ['<issuer-url> is the FHIR server\'s base URL (its .well-known/smart-configuration is read from it).'],
  run: async (ctx, args) => {
    noExtras(args, 1, smartOnFhir.usage);
    await ensureUnlocked(ctx, 'SMART on FHIR', flagsOf(args));
    const profileId = (await resolveProfile(ctx, args.flags.profile)).profileId;
    const issuer = positional(args, 0, 'the FHIR server issuer URL');
    if (!/^https?:\/\//i.test(issuer)) throw new UsageError('the issuer URL must start with http:// or https://');
    const timeoutMs = Math.round(parseHours(String(args.flags.timeout ?? '5m')) * 3_600_000);
    const session = await ctx.services.ingest.beginSmartOnFhir(profileId, issuer, typeof args.flags.port === 'number' ? args.flags.port : undefined);
    ctx.io.err(`Authorise access in your browser:\n  ${session.authorizationUrl}`);
    if (args.flags.noOpen !== true && ctx.io.interactive) openBrowser(session.authorizationUrl);
    let timer: NodeJS.Timeout | undefined;
    const outcome = await Promise.race([
      session.waitForCompletion.then((value) => ({ ok: true as const, value })),
      new Promise<{ ok: false; value: 'timeout' }>((resolve) => {
        timer = setTimeout(() => resolve({ ok: false, value: 'timeout' }), timeoutMs);
      }),
    ]).finally(() => clearTimeout(timer));
    if (!outcome.ok) throw new CliError(`nobody completed the SMART on FHIR round-trip within ${args.flags.timeout ?? '5m'}`, EXIT_FAILURE);
    result(ctx, { importedCount: outcome.value.importedCount, issuer });
    say(ctx, `Imported ${outcome.value.importedCount} FHIR resource(s) as Tier 1 from ${issuer}.`);
  },
};

function openBrowser(url: string): void {
  const [command, argv] = process.platform === 'darwin' ? ['open', [url]] : process.platform === 'win32' ? ['cmd', ['/c', 'start', '', url]] : ['xdg-open', [url]];
  try {
    spawn(command, argv, { detached: true, stdio: 'ignore' }).on('error', () => undefined).unref();
  } catch {
    // The URL was printed; the user can open it by hand.
  }
}

// ---- query --------------------------------------------------------------------------------------------------------

const QUERY_FLAGS = {
  ...PASSPHRASE_FLAGS,
  'fhir-type': flag('repeat', 'FHIR resource type, e.g. Observation, Condition, MedicationRequest', { value: '<type>' }),
  loinc: flag('repeat', 'LOINC code; with --fhir-type filters Observations, alone shows the lab trend', { value: '<code>' }),
  analyte: flag('repeat', 'lab trend by analyte name as written on the report', { value: '<name>' }),
  system: flag('string', 'code system URL for --loinc', { value: '<url>' }),
  code: flag('repeat', 'any code in --system', { value: '<code>' }),
  from: flag('string', 'earliest effective / observation date', { value: '<yyyy-mm-dd>' }),
  to: flag('string', 'latest effective / observation date', { value: '<yyyy-mm-dd>' }),
  limit: flag('number', 'at most this many records', { value: '<n>', default: 50 }),
  'min-tier': flag('string', 'only records at or above this provenance tier', { value: '<Tier1|Tier2|Tier3>' }),
  full: flag('boolean', 'print each resource\'s FHIR JSON'),
  gene: flag('repeat', 'variants indexed for a gene symbol, e.g. SLCO1B1', { value: '<symbol>' }),
  region: flag('repeat', 'GRCh38 coordinate range sliced from the encrypted source file, e.g. chr7:55019017-55211628', { value: '<chr:start-end>' }),
  indexed: flag('boolean', 'with --region: read the variants index instead of slicing the raw file'),
  dataset: flag('string', 'restrict an omics query to one dataset', { value: '<id>' }),
  'min-depth': flag('number', 'with --region: skip calls below this read depth', { value: '<n>', default: 10 }),
  'clinvar-only': flag('boolean', 'only variants with a ClinVar significance'),
  wearable: flag('string', 'a wearable metric', { value: '<metric>' }),
  daily: flag('boolean', 'with --wearable: daily aggregates instead of raw samples'),
  search: flag('string', 'semantic + keyword search over the decrypted record', { value: '"<text>"' }),
  top: flag('number', 'with --search: how many hits', { value: '<n>', default: 5 }),
  datasets: flag('boolean', 'list the omics datasets of the profile'),
};

const queryCommand: CommandSpec = {
  path: ['query'],
  summary: 'Deterministic local queries: FHIR, lab trends, wearables, variants by gene or region, search',
  usage: 'dsh health query --fhir-type Observation --loinc 4548-4 | --loinc 4548-4 | --gene SLCO1B1 | --region chr7:55019017-55211628 | --wearable resting_hr | --search "knee pain" | --datasets',
  flags: QUERY_FLAGS,
  notes: ['Nothing leaves the device. `--gene` reads the variants index built at import; `--region` decrypts a coordinate slice of the raw file on the fly (seconds, not minutes).', 'Variant queries also map every call to a FHIR R4 Genomics Observation (LOINC 69548-6, the Genomics Reporting `variant` profile); `--json` carries them under `observations`.'],
  run: async (ctx, args) => {
    noExtras(args, 0, queryCommand.usage);
    const { vault, omics } = ctx.services;
    await ensureUnlocked(ctx, 'querying', flagsOf(args));
    const profileId = (await resolveProfile(ctx, args.flags.profile)).profileId;
    const genes = args.flags.gene as string[];
    const regions = args.flags.region as string[];
    const fhirTypes = args.flags.fhirType as string[];
    const loinc = args.flags.loinc as string[];
    const analytes = args.flags.analyte as string[];
    const codes = args.flags.code as string[];
    const selectors = [genes.length > 0, regions.length > 0, fhirTypes.length > 0 || codes.length > 0, args.flags.wearable !== undefined, typeof args.flags.search === 'string', args.flags.datasets === true].filter(Boolean).length;
    if (selectors > 1) throw new UsageError('one query at a time: --gene, --region, --fhir-type/--code, --wearable, --search and --datasets are alternatives');
    if (genes.length) return queryVariants(ctx, { profileId, query: { profileId, genes, ...(typeof args.flags.dataset === 'string' ? { datasetId: args.flags.dataset } : {}), ...(args.flags.clinvarOnly === true ? { clinvarOnly: true } : {}), limit: limitOf(args) } });
    if (regions.length) {
      if (args.flags.indexed === true) return queryVariants(ctx, { profileId, query: { profileId, regions, ...(typeof args.flags.dataset === 'string' ? { datasetId: args.flags.dataset } : {}), ...(args.flags.clinvarOnly === true ? { clinvarOnly: true } : {}), limit: limitOf(args) } });
      const slice = await omics.queryVariantsByRegion({ profileId, referenceGenome: 'GRCh38', regions, ...(typeof args.flags.dataset === 'string' ? { datasetId: args.flags.dataset } : {}), ...(typeof args.flags.minDepth === 'number' ? { minReadDepth: args.flags.minDepth } : {}), ...(args.flags.clinvarOnly === true ? { includeClinvarOnly: true } : {}) });
      const options = observationOptions(ctx, profileId, slice.datasetId);
      result(ctx, { ...slice, observations: variantObservations(slice.variants, options) });
      say(ctx, `${slice.variantCount} variant(s) in ${regions.join(', ')}${slice.datasetId ? ` from dataset ${slice.datasetId}` : ''}`);
      table(ctx, ['chrom:pos', 'ref>alt', 'genotype', 'gene', 'rsid', 'clinvar', 'depth'], slice.variants.map((variant) => [`${variant.chrom}:${variant.pos}`, `${variant.ref}>${variant.alt}`, variant.genotype, variant.geneSymbol ?? '—', variant.rsid ?? '—', variant.clinvarClnsig ?? '—', variant.readDepth === undefined ? '—' : String(variant.readDepth)]));
      sayObservations(ctx, slice.variants, options);
      if (slice.sanitizedVcfContent && args.flags.full !== true) say(ctx, '\nSanitised VCF slice (identifiers stripped):\n' + slice.sanitizedVcfContent.trimEnd());
      return;
    }
    if (args.flags.datasets === true) {
      const datasets = await vault.listOmicsDatasets(profileId);
      result(ctx, { datasets });
      if (!datasets.length) {
        say(ctx, 'No omics datasets. Import one with: dsh health ingest <file.vcf| cram | fastq | h5ad | mzml>');
        return EXIT_NOTHING;
      }
      table(ctx, ['dataset', 'modality', 'genome', 'coverage', 'format', 'tier', 'index'], datasets.map((dataset) => [dataset.datasetId, dataset.omicsModality, dataset.referenceGenome ?? '—', dataset.meanCoverageX ? `${dataset.meanCoverageX}×` : '—', dataset.rawFileFormat, dataset.provenanceTier, dataset.indexedStatus]));
      return;
    }
    if (typeof args.flags.search === 'string') {
      const hits = await vault.hybridSearch(profileId, args.flags.search, Math.max(1, Math.min(50, Number(args.flags.top ?? 5))));
      result(ctx, { hits });
      if (!hits.length) {
        say(ctx, 'No matches.');
        return EXIT_NOTHING;
      }
      table(ctx, ['resource', 'score', 'snippet'], hits.map((hit) => [hit.resourceUid, hit.score.toFixed(3), hit.snippet.replace(/\s+/g, ' ')]));
      return;
    }
    if (typeof args.flags.wearable === 'string') {
      const metricType = oneOf(args.flags.wearable, WEARABLE_METRICS, 'wearable');
      const range = { ...(typeof args.flags.from === 'string' ? { dateFrom: args.flags.from } : {}), ...(typeof args.flags.to === 'string' ? { dateTo: args.flags.to } : {}) };
      if (args.flags.daily === true) {
        const rows = await vault.queryWearables({ profileId, metrics: [metricType], granularity: 'daily', ...range });
        result(ctx, { metricType, daily: rows });
        if (!rows.length) {
          say(ctx, 'No samples in that range.');
          return EXIT_NOTHING;
        }
        table(ctx, ['day', 'n', 'mean', 'p10', 'p50', 'p90', 'missing'], rows.map((row) => [row.bucketStart.slice(0, 10), String(row.count), row.mean.toFixed(2), row.p10.toFixed(2), row.p50.toFixed(2), row.p90.toFixed(2), `${(row.missingRate * 100).toFixed(0)}%`]));
        say(ctx, `unit: ${rows[0]!.unit}`);
      } else {
        const points = await vault.queryWearableSeries({ profileId, metricType, granularity: 'raw', ...range });
        result(ctx, { metricType, points });
        if (!points.length) {
          say(ctx, 'No samples in that range.');
          return EXIT_NOTHING;
        }
        table(ctx, ['recorded at', 'value', 'unit', 'device'], points.map((point) => [when(point.recordedAt), String(point.valueNum), point.unit, point.sourceDevice]));
      }
      return;
    }
    if (!fhirTypes.length && loinc.length) return labTrend(ctx, { profileId, loinc, analytes, from: args.flags.from, to: args.flags.to });
    if (!fhirTypes.length && !codes.length) {
      if (analytes.length) return labTrend(ctx, { profileId, loinc, analytes, from: args.flags.from, to: args.flags.to });
      throw new UsageError(`nothing to query for — usage: ${queryCommand.usage}`);
    }
    const minTier = typeof args.flags.minTier === 'string' ? oneOf(args.flags.minTier, TIERS, 'min-tier') : undefined;
    const resources = await vault.queryFhirResources({ profileId, resourceTypes: fhirTypes.length ? fhirTypes.map((type) => type[0]!.toUpperCase() + type.slice(1)) : undefined, ...(loinc.length || codes.length ? { codes: [...loinc, ...codes] } : {}), ...(loinc.length && typeof args.flags.system !== 'string' ? { codeSystem: 'http://loinc.org' } : {}), ...(typeof args.flags.system === 'string' ? { codeSystem: args.flags.system } : {}), ...(typeof args.flags.from === 'string' ? { effectiveFrom: args.flags.from } : {}), ...(typeof args.flags.to === 'string' ? { effectiveTo: args.flags.to } : {}), ...(minTier ? { minProvenanceTier: minTier } : {}), limit: limitOf(args) });
    result(ctx, { profileId, resources });
    if (!resources.length) {
      say(ctx, 'No matching records.');
      return EXIT_NOTHING;
    }
    table(ctx, ['resource', 'type', 'date', 'tier', 'summary'], resources.map((resource) => [resource.resourceUid, resource.resourceType, resource.effectiveDate ?? '—', resource.provenanceTier, fhirSummary(resource)]));
    if (args.flags.full === true) for (const resource of resources) say(ctx, `\n${resource.resourceUid}\n${pretty(resource.fhirJson)}`);
    if (resources.length === limitOf(args)) say(ctx, `\n(showing the first ${resources.length}; raise --limit for more)`);
  },
};

const limitOf = (args: Parsed): number => Math.max(1, Math.min(10_000, Number(args.flags.limit ?? 50)));

async function labTrend(ctx: RunContext, input: { profileId: string; loinc: string[]; analytes: string[]; from: unknown; to: unknown }): Promise<number | void> {
  const series = await ctx.services.vault.queryLabsTrend({ profileId: input.profileId, loincCodes: input.loinc, analyteNames: input.analytes, ...(typeof input.from === 'string' ? { dateFrom: input.from } : {}), ...(typeof input.to === 'string' ? { dateTo: input.to } : {}) });
  result(ctx, { series });
  if (!series.length) {
    say(ctx, 'No lab results for that code.');
    return EXIT_NOTHING;
  }
  for (const item of series) {
    say(ctx, `${item.analyteName}${item.loincCode ? ` [LOINC ${item.loincCode}]` : ''} — ${item.unitUcum || 'no unit'}${item.refRangeLow !== undefined || item.refRangeHigh !== undefined ? ` (reference ${item.refRangeLow ?? ''}–${item.refRangeHigh ?? ''})` : ''}`);
    table(ctx, ['observed', 'value', 'raw', 'flag', 'tier', 'resource'], item.points.map((point) => [when(point.observedAt).slice(0, 10), point.valueNumeric !== undefined ? String(point.valueNumeric) : '—', point.rawValueText ?? '', point.interpretationFlag ?? '', point.provenanceTier, point.resourceUid]));
    if (item.slopePerYear !== undefined) say(ctx, `  trend: ${item.slopePerYear >= 0 ? '+' : ''}${item.slopePerYear.toFixed(3)} ${item.unitUcum} per year${item.changeRatio !== undefined ? `; first→last ${item.changeRatio >= 0 ? '+' : ''}${(item.changeRatio * 100).toFixed(1)}%` : ''}`);
    say(ctx, '');
  }
}

async function queryVariants(ctx: RunContext, input: { profileId: string; query: Parameters<RunContext['services']['vault']['queryVariantsIndex']>[0] }): Promise<number | void> {
  const variants = await ctx.services.vault.queryVariantsIndex(input.query);
  const calls: VariantCall[] = variants.map((variant) => ({ chrom: variant.chrom, pos: variant.pos, ref: variant.refAllele, alt: variant.altAllele, genotype: variant.genotype, ...(variant.readDepth !== undefined ? { readDepth: variant.readDepth } : {}), ...(variant.rsid ? { rsid: variant.rsid } : {}), ...(variant.geneSymbol ? { geneSymbol: variant.geneSymbol } : {}), ...(variant.hgvsP ? { hgvsP: variant.hgvsP } : {}), ...(variant.hgvsC ? { hgvsC: variant.hgvsC } : {}), ...(variant.clinvarClnsig ? { clinvarClnsig: variant.clinvarClnsig } : {}) }));
  const options = observationOptions(ctx, input.profileId, variants[0]?.datasetId);
  result(ctx, { profileId: input.profileId, variants, observations: variantObservations(calls, options) });
  if (!variants.length) {
    say(ctx, 'No indexed variants match.');
    return EXIT_NOTHING;
  }
  table(ctx, ['chrom:pos', 'ref>alt', 'genotype', 'gene', 'rsid', 'clinvar', 'gnomAD', 'depth', 'dataset'], variants.map((variant) => [`${variant.chrom}:${variant.pos}`, `${variant.refAllele}>${variant.altAllele}`, variant.genotype, variant.geneSymbol ?? '—', variant.rsid ?? '—', variant.clinvarClnsig ?? '—', variant.gnomadAfGlobal !== undefined ? variant.gnomadAfGlobal.toExponential(1) : '—', variant.readDepth !== undefined ? String(variant.readDepth) : '—', variant.datasetId]));
  sayObservations(ctx, calls, options);
  if (variants.length === input.query.limit) say(ctx, `\n(showing the first ${variants.length}; raise --limit for more)`);
}

/** The Patient and dataset an Observation points at. */
function observationOptions(ctx: RunContext, profileId: string, datasetId?: string): VariantObservationOptions {
  const patientId = String(ctx.services.vault.patientResource(profileId)?.id ?? '');
  return { ...(patientId ? { patientId } : {}), ...(datasetId ? { datasetId } : {}), profileId, referenceGenome: 'GRCh38', issued: new Date().toISOString() };
}

/** One line naming the FHIR Genomics Observations the variants were mapped to (the resources are in --json). */
function sayObservations(ctx: RunContext, calls: readonly VariantCall[], options: VariantObservationOptions): void {
  if (!calls.length) return;
  say(ctx, '');
  say(ctx, `${calls.length} FHIR Genomics Observation${calls.length === 1 ? '' : 's'} (LOINC 69548-6, GRCh38 HGVS, allelic state, read depth):`);
  for (const call of calls.slice(0, 20)) say(ctx, `  Observation/${variantUid(options.profileId ?? 'variant', call.chrom, call.pos, call.ref, call.alt)}  ${genomicHgvs(call.chrom, call.pos, call.ref, call.alt)}${call.rsid ? `  ${call.rsid}` : ''}`);
  if (calls.length > 20) say(ctx, `  … ${calls.length - 20} more (--json carries every Observation)`);
}

/** One line about a FHIR resource: its code and its value. */
function fhirSummary(resource: FhirStoredResource): string {
  const json = resource.fhirJson as Record<string, unknown>;
  const text = (concept: unknown): string => {
    if (!concept || typeof concept !== 'object') return '';
    const record = concept as { text?: string; coding?: Array<{ display?: string; code?: string }> };
    return record.text || record.coding?.map((coding) => coding.display || coding.code).filter(Boolean).join('/') || '';
  };
  const quantity = (value: unknown): string => {
    if (value && typeof value === 'object') {
      const record = value as { value?: number | string; unit?: string; code?: string };
      if (record.value !== undefined) return `${record.value}${record.unit || record.code ? ` ${record.unit || record.code}` : ''}`;
    }
    return typeof value === 'string' ? value : '';
  };
  switch (resource.resourceType) {
    case 'Observation': {
      const value = quantity(json.valueQuantity) || quantity(json.valueInteger) || String(json.valueString ?? json.valueBoolean ?? '') || '';
      const components = Array.isArray(json.component) ? (json.component as Array<{ code?: unknown; valueQuantity?: unknown }>).map((component) => `${text(component.code)} ${quantity(component.valueQuantity)}`.trim()).join('; ') : '';
      return [text(json.code), value, components].filter(Boolean).join(' · ');
    }
    case 'MedicationRequest':
    case 'MedicationStatement':
      return text(json.medicationCodeableConcept) || text(json.medicationReference);
    case 'Condition':
      return text(json.code);
    default:
      return text(json.code) || text(json.vaccineCode) || text((json.name as Array<{ text?: string }> | undefined)?.[0]) || '';
  }
}

export const DATA_COMMANDS: readonly CommandSpec[] = [ingestCommand, ingestIndex, ingestJobs, reviewList, reviewShow, reviewCommit, reviewDiscard, smartOnFhir, queryCommand];
