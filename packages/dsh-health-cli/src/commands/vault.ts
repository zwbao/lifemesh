/**
 * Vault commands (docs/01 §2–4, docs/PRD-Master §4.2): `status`, `init`, `unlock`, `lock`, `passphrase`,
 * `mnemonic`, `profile`, `backup`, `audit`.
 */
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import type { BiologicalSex, ProfileRecord, ReferenceGenome, Relationship } from '@lifemesh/dsh-health-core/contracts';
import { flag } from '../args.ts';
import type { Parsed } from '../args.ts';
import { CliError, UsageError } from '../io.ts';
import { EXIT_FAILURE, EXIT_NOTHING, EXIT_UNINITIALIZED, ensureUnlocked, kv, oneOf, passphraseFor, readLine, readSecretTwice, reauthenticate, requireInitialised, resolveProfile, result, say, sayAll, table, when, type RunContext } from './context.ts';
import { MNEMONIC_FLAGS, PASSPHRASE_FLAGS, type CommandSpec } from './spec.ts';

export const VERSION = '1.0.0';

const RELATIONSHIPS: readonly Relationship[] = ['self', 'parent', 'spouse', 'child', 'other'];
const SEXES: readonly BiologicalSex[] = ['male', 'female', 'other', 'unknown'];
const GENOMES: readonly ReferenceGenome[] = ['GRCh37', 'GRCh38', 'T2T-CHM13'];

const positional = (args: Parsed, index: number, what: string): string => {
  const value = args.positionals[index];
  if (!value) throw new UsageError(`${what} is required`);
  return value;
};

const noExtras = (args: Parsed, allowed: number, usage: string): void => {
  if (args.positionals.length > allowed) throw new UsageError(`unexpected argument "${args.positionals[allowed]}" — usage: ${usage}`);
};

const flagsOf = (args: Parsed): Record<string, unknown> => args.flags;

function recoveryBlock(words: readonly string[]): string[] {
  const lines: string[] = [];
  for (let i = 0; i < words.length; i += 6) lines.push(words.slice(i, i + 6).map((word, offset) => `${String(i + offset + 1).padStart(2)}. ${word}`).join('   '));
  return lines;
}

/** Zero-based positions of the three words the vault asks for right now, if a check is pending. */
function challengePositions(ctx: RunContext): [number, number, number] | undefined {
  return ctx.services.vault.statusDetail().mnemonicChallengePositions;
}

const positionsText = (positions: readonly number[]): string => positions.map((position) => `#${position + 1}`).join(', ');

function mnemonicWords(raw: string): string[] {
  const words = raw.trim().split(/\s+/);
  if (words.length !== 24) throw new UsageError(`the recovery phrase has 24 words (got ${words.length})`);
  return words;
}

/** The 24 words from `--mnemonic-file` / `--mnemonic-stdin`, or a typed line when a person is present. */
async function readMnemonic(ctx: RunContext, flags: Record<string, unknown>): Promise<string[] | undefined> {
  const raw = ctx.io.interactive && typeof flags.mnemonicFile !== 'string'
    ? await ctx.io.secret('24 recovery words: ')
    : await readLine(ctx, flags, 'mnemonic', '24 recovery words');
  return raw === undefined ? undefined : mnemonicWords(raw);
}

async function askWord(ctx: RunContext, position: number): Promise<string> {
  ctx.io.err(`Word #${position + 1} of the recovery phrase:`);
  const word = await ctx.io.line();
  if (word === undefined) throw new CliError('stdin closed before the recovery words were typed', EXIT_FAILURE);
  return word.trim();
}

function statusLines(ctx: RunContext): string[] {
  const detail = ctx.services.vault.statusDetail();
  const autoLock = detail.autoLockMinutes > 0 ? `${detail.autoLockMinutes} min${detail.secondsUntilLock !== undefined ? ` (locks in ${detail.secondsUntilLock} s)` : ''}` : 'off';
  return [
    `vault       ${detail.status}`,
    `data dir    ${detail.dataDir}`,
    detail.activeProfileId ? `profile     ${detail.activeProfileId}` : 'profile     none yet — run `dsh health profile create <name>`',
    `auto-lock   ${autoLock}`,
    `keychain    ${detail.keychainUnlockEnabled ? 'enabled' : 'disabled'}`,
    detail.passphraseResetRequired ? 'passphrase  reset required — run `dsh health passphrase --reset`' : '',
    detail.mnemonicChallengePending ? `recovery    check pending${detail.mnemonicChallengePositions ? ' for words ' + positionsText(detail.mnemonicChallengePositions) : ''} — run \`dsh health mnemonic verify\`` : '',
    detail.mnemonicChallengeDeferred ? 'recovery    check deferred. Save the recovery phrase separately before relying on an encrypted backup.' : '',
    detail.recoveryIssue ? 'recovery    incomplete vault files. Keep this directory intact and restore from a complete copy in a new directory.' : '',
    ...(ctx.services.sidecar ? [`sidecar     ${ctx.services.sidecar.isRunning() ? 'running' : 'idle (omics queries start it on demand)'}`] : []),
  ].filter(Boolean);
}

// ---- status / init / unlock / lock ---------------------------------------------------------------------------------

const statusCommand: CommandSpec = {
  path: ['status'],
  summary: 'Show the vault state, data directory, active profile and loaded services',
  usage: 'dsh health status',
  run: async (ctx, args) => {
    noExtras(args, 0, statusCommand.usage);
    const detail = ctx.services.vault.statusDetail();
    const profile = detail.activeProfileId ? (await ctx.services.vault.listProfiles().catch(() => [])).find((item) => item.profileId === detail.activeProfileId) : undefined;
    result(ctx, { ...detail, version: VERSION, activeProfileName: profile?.displayName ?? null, services: Object.fromEntries(Object.entries(ctx.services).filter(([, service]) => service !== undefined).map(([name]) => [name, true])) });
    if (profile) say(ctx, `profile     ${profile.displayName} (${profile.profileId})`);
    sayAll(ctx, statusLines(ctx).filter((line) => !line.startsWith('profile')));
    if (detail.status === 'uninitialized') say(ctx, 'No vault here yet — run: dsh health init');
  },
};

const initCommand: CommandSpec = {
  path: ['init'],
  summary: 'Create the encrypted vault and its 24-word recovery phrase',
  usage: 'dsh health init [--passphrase-stdin] [--keychain]',
  flags: { ...PASSPHRASE_FLAGS, 'keychain': flag('boolean', 'also store the vault key in the OS keychain (this device then unlocks without a passphrase)') },
  notes: [
    'The recovery phrase is the only way to rebuild the vault on a new device. It is printed once, to stdout; nothing is stored in the clear.',
    'In a terminal the three-word check follows at once. Without one, pass the passphrase on stdin (`printf "%s\\n" "$PASS" | dsh health init --passphrase-stdin`) and finish the check with `dsh health mnemonic verify --passphrase-stdin --mnemonic-stdin`.',
  ],
  run: async (ctx, args) => {
    noExtras(args, 0, initCommand.usage);
    const { vault } = ctx.services;
    if (vault.status !== 'uninitialized') throw new CliError(`a vault already exists in ${vault.dataDir} (state: ${vault.status})`, EXIT_FAILURE);
    const passphrase = await readSecretTwice(ctx, flagsOf(args), { base: 'passphrase', prompt: 'Choose a LifeMesh passphrase (at least 8 characters)' });
    if (passphrase === undefined) throw new UsageError('init needs a passphrase: pass --passphrase-stdin or run in a terminal');
    if (passphrase.length < 8) throw new CliError('the passphrase must be at least 8 characters', EXIT_FAILURE);
    const init = await vault.init(passphrase);
    const words = init.mnemonic24Words.split(' ');
    ctx.io.err('Write these 24 words down and keep them offline: anyone holding them can decrypt every backup, and LifeMesh cannot recover them.');
    say(ctx, 'Recovery phrase (BIP-39, English):');
    sayAll(ctx, recoveryBlock(words));
    // The check lives in this process only; a run without a terminal finishes it with `mnemonic verify`.
    let verified = false;
    let wrongPositions: number[] = [];
    if (ctx.io.interactive && !ctx.json) {
      const answers: string[] = [];
      for (const position of init.challengePositions) answers.push(await askWord(ctx, position));
      const check = await vault.confirmMnemonicChallenge(answers);
      verified = check.ok;
      wrongPositions = check.wrongPositions;
      say(ctx, verified ? 'Recovery phrase verified.' : `Those words do not match (wrong: ${positionsText(check.wrongPositions)}) — run \`dsh health mnemonic verify\`.`);
    } else {
      say(ctx, `Finish setup by typing back words ${positionsText(init.challengePositions)}:  dsh health mnemonic verify --passphrase-stdin --mnemonic-stdin`);
    }
    let keychain = false;
    if (args.flags.keychain === true) {
      await vault.enableKeychainUnlock(passphrase);
      keychain = true;
      say(ctx, 'OS keychain unlock enabled.');
    }
    result(ctx, { status: vault.statusDetail(), mnemonic24Words: init.mnemonic24Words, challengePositions: init.challengePositions, challengeVerified: verified, wrongPositions, keychain });
    say(ctx, 'Next: dsh health profile create <name>');
  },
};

const unlockCommand: CommandSpec = {
  path: ['unlock'],
  summary: 'Open the vault: keychain, passphrase, or the 24 recovery words with --mnemonic',
  usage: 'dsh health unlock [--passphrase-stdin] [--mnemonic]',
  flags: { ...PASSPHRASE_FLAGS, ...MNEMONIC_FLAGS, mnemonic: flag('boolean', 'unlock with the 24 recovery words (a new passphrase follows)') },
  run: async (ctx, args) => {
    noExtras(args, 0, unlockCommand.usage);
    const { vault } = ctx.services;
    requireInitialised(ctx);
    if (args.flags.mnemonic === true) {
      const words = await readMnemonic(ctx, flagsOf(args));
      if (!words) throw new UsageError('--mnemonic needs the 24 words: pass --mnemonic-stdin or --mnemonic-file, or run in a terminal');
      await vault.unlockWithMnemonic(words.join(' '));
      say(ctx, 'Opened with the recovery phrase.');
      await offerPassphraseReset(ctx, flagsOf(args));
    } else {
      await ensureUnlocked(ctx, 'unlocking', flagsOf(args));
    }
    result(ctx, vault.statusDetail());
    sayAll(ctx, statusLines(ctx));
  },
};

/** After a recovery-phrase unlock the old passphrase is gone: offer to set a new one. */
async function offerPassphraseReset(ctx: RunContext, flags: Record<string, unknown>): Promise<void> {
  const { vault } = ctx.services;
  if (!vault.statusDetail().passphraseResetRequired) return;
  const next = await readSecretTwice(ctx, flags, { base: 'newPassphrase', prompt: 'Choose a new passphrase (at least 8 characters)' });
  if (next === undefined) {
    say(ctx, 'Set a new passphrase with: dsh health passphrase --reset');
    return;
  }
  if (next.length < 8) throw new CliError('the passphrase must be at least 8 characters', EXIT_FAILURE);
  await vault.resetPassphrase(next);
  say(ctx, 'Passphrase set.');
}

const lockCommand: CommandSpec = {
  path: ['lock'],
  summary: 'Close the vault and forget the key in memory',
  usage: 'dsh health lock',
  run: async (ctx, args) => {
    noExtras(args, 0, lockCommand.usage);
    const { vault } = ctx.services;
    if (vault.status === 'uninitialized') throw new CliError('there is no vault to lock', EXIT_UNINITIALIZED);
    await vault.lock();
    result(ctx, vault.statusDetail());
    say(ctx, 'vault locked');
  },
};

const passphraseCommand: CommandSpec = {
  path: ['passphrase'],
  summary: 'Change the passphrase',
  usage: 'dsh health passphrase [--reset] [--current-passphrase-stdin] [--new-passphrase-stdin]',
  flags: {
    reset: flag('boolean', 'set a new passphrase without the old one (allowed only right after a recovery-phrase unlock)'),
    'current-passphrase-stdin': flag('boolean', 'read the current passphrase from stdin'),
    'current-passphrase-file': flag('string', 'read the current passphrase from a file', { value: '<path>' }),
    'new-passphrase-stdin': flag('boolean', 'read the new passphrase from the next line of stdin'),
    'new-passphrase-file': flag('string', 'read the new passphrase from a file', { value: '<path>' }),
  },
  run: async (ctx, args) => {
    noExtras(args, 0, passphraseCommand.usage);
    const { vault } = ctx.services;
    await ensureUnlocked(ctx, 'changing the passphrase', flagsOf(args));
    const next = await readSecretTwice(ctx, flagsOf(args), { base: 'newPassphrase', prompt: 'New passphrase (at least 8 characters)' });
    if (next === undefined) throw new UsageError('the new passphrase is needed: pass --new-stdin or run in a terminal');
    if (next.length < 8) throw new CliError('the passphrase must be at least 8 characters', EXIT_FAILURE);
    if (args.flags.reset === true || vault.statusDetail().passphraseResetRequired) {
      if (!vault.statusDetail().passphraseResetRequired) throw new CliError('--reset is only available right after unlocking with the recovery phrase; give the current passphrase instead', EXIT_FAILURE);
      await vault.resetPassphrase(next);
      say(ctx, 'Passphrase set.');
    } else {
      const current = await passphraseFor(ctx, flagsOf(args), 'change it', 'currentPassphrase');
      if (current === undefined) throw new UsageError('the current passphrase is needed: pass --current-passphrase-stdin or run in a terminal');
      await vault.changePassphrase(current, next);
      say(ctx, 'Passphrase changed.');
    }
    result(ctx, { changed: true, status: vault.statusDetail() });
  },
};

// ---- mnemonic -----------------------------------------------------------------------------------------------------

const mnemonicReveal: CommandSpec = {
  path: ['mnemonic', 'reveal'],
  summary: 'Show the 24 recovery words (needs the passphrase)',
  usage: 'dsh health mnemonic reveal [--passphrase-stdin]',
  flags: PASSPHRASE_FLAGS,
  run: async (ctx, args) => {
    noExtras(args, 0, mnemonicReveal.usage);
    const { vault } = ctx.services;
    await ensureUnlocked(ctx, 'revealing the recovery phrase', flagsOf(args));
    const passphrase = await passphraseFor(ctx, flagsOf(args), 'reveal the recovery phrase');
    if (passphrase === undefined) throw new CliError('the passphrase is needed to reveal the recovery phrase', EXIT_FAILURE);
    const words = (await vault.revealMnemonic(passphrase)).split(' ');
    ctx.io.err('Anyone holding these words can decrypt every backup. Do not paste them into chats, issues or logs.');
    sayAll(ctx, recoveryBlock(words));
    result(ctx, { mnemonic24Words: words.join(' ') });
  },
};

const mnemonicVerify: CommandSpec = {
  path: ['mnemonic', 'verify'],
  summary: 'Finish first-time setup by typing back the three recovery words the vault asks for',
  usage: 'dsh health mnemonic verify [--words "w1 w2 w3"] [--passphrase-stdin] [--mnemonic-stdin]',
  flags: { ...PASSPHRASE_FLAGS, ...MNEMONIC_FLAGS, words: flag('string', 'the three words at the positions shown, in order', { value: '<"w1 w2 w3">' }) },
  notes: ['The positions are chosen afresh every time the vault opens, so read them from this command\'s output. A script that holds the whole phrase can pass all 24 words with --mnemonic-stdin instead and the right three are picked.'],
  run: async (ctx, args) => {
    noExtras(args, 0, mnemonicVerify.usage);
    const { vault } = ctx.services;
    await ensureUnlocked(ctx, 'verifying the recovery phrase', flagsOf(args));
    const positions = challengePositions(ctx);
    if (!positions) {
      if (vault.statusDetail().mnemonicChallengeDeferred) {
        result(ctx, { verified: false, deferred: true, pending: false, positions: [], wrongPositions: [] });
        say(ctx, 'The recovery check was deferred. No words were verified. Use `dsh health mnemonic reveal` in private to save your recovery phrase.');
        return EXIT_NOTHING;
      }
      result(ctx, { verified: true, pending: false, positions: [], wrongPositions: [] });
      say(ctx, 'The recovery phrase was already verified.');
      return;
    }
    say(ctx, `Words to type back: ${positionsText(positions)}`);
    let answers: string[];
    if (typeof args.flags.words === 'string' && args.flags.words.trim()) answers = args.flags.words.trim().split(/\s+/);
    else {
      const all = args.flags.mnemonicStdin === true || typeof args.flags.mnemonicFile === 'string' ? await readMnemonic(ctx, flagsOf(args)) : undefined;
      if (all) answers = positions.map((position) => all[position]!);
      else if (ctx.io.interactive) {
        answers = [];
        for (const position of positions) answers.push(await askWord(ctx, position));
      } else throw new UsageError('no words given: pass --words "w1 w2 w3", --mnemonic-stdin, or run in a terminal');
    }
    if (answers.length !== 3) throw new UsageError(`exactly three words are expected (got ${answers.length})`);
    const check = await vault.confirmMnemonicChallenge(answers);
    result(ctx, { verified: check.ok, pending: !check.ok, positions, wrongPositions: check.wrongPositions });
    if (!check.ok) {
      ctx.io.err(`Those words do not match (wrong: ${positionsText(check.wrongPositions)}).`);
      return EXIT_FAILURE;
    }
    say(ctx, 'Recovery phrase verified. Profiles can be created now: dsh health profile create <name>');
  },
};

// ---- profiles -----------------------------------------------------------------------------------------------------

const profileList: CommandSpec = {
  path: ['profile', 'list'],
  summary: 'List the family profiles in the vault',
  usage: 'dsh health profile list',
  run: async (ctx, args) => {
    noExtras(args, 0, profileList.usage);
    await ensureUnlocked(ctx, 'listing profiles', flagsOf(args));
    const list = await ctx.services.vault.listProfiles();
    const active = ctx.services.vault.getActiveProfileId();
    result(ctx, { activeProfileId: active ?? null, profiles: list });
    table(ctx, ['', 'id', 'name', 'relationship', 'sex', 'born', 'matching', 'anon. count'], list.map((profile) => [profile.profileId === active ? '›' : '', profile.profileId, profile.displayName, profile.relationship, profile.biologicalSex, profile.birthYear ? String(profile.birthYear) : '—', profile.allowDemandMatching ? 'on' : 'off', profile.allowAnonymousCount ? 'on' : 'off']));
  },
};

const profileCreate: CommandSpec = {
  path: ['profile', 'create'],
  summary: 'Create a profile (one per person; each has its own data key)',
  usage: 'dsh health profile create <name> [--relationship self] [--sex female] [--birth-year 1988] [--genome GRCh38]',
  notes: ['Research matching and anonymous counting start off. Use profile update to opt in separately.'],
  flags: {
    relationship: flag('string', 'how this person relates to you', { value: '<self|parent|spouse|child|other>', default: 'self' }),
    sex: flag('string', 'biological sex, used for reference ranges', { value: '<male|female|other|unknown>', default: 'unknown' }),
    'birth-year': flag('number', 'year of birth', { value: '<yyyy>' }),
    genome: flag('string', 'reference genome of this profile\'s omics data', { value: '<GRCh37|GRCh38|T2T-CHM13>', default: 'GRCh38' }),
    'no-matching': flag('boolean', 'keep local matching off (default)'),
    'no-counting': flag('boolean', 'keep anonymous counting off (default)'),
  },
  run: async (ctx, args) => {
    noExtras(args, 1, profileCreate.usage);
    const { vault } = ctx.services;
    await ensureUnlocked(ctx, 'creating a profile', flagsOf(args));
    const name = positional(args, 0, 'a profile name').trim();
    if (name.length > 60) throw new UsageError('profile names are at most 60 characters');
    const birthYear = typeof args.flags.birthYear === 'number' ? args.flags.birthYear : undefined;
    if (birthYear !== undefined && !(1900 <= birthYear && birthYear <= new Date().getFullYear())) throw new UsageError('--birth-year must be a year between 1900 and now');
    if ((await vault.listProfiles()).some((profile) => profile.displayName.toLowerCase() === name.toLowerCase())) throw new CliError(`a profile named "${name}" already exists`, EXIT_FAILURE);
    const profile = await vault.createProfile({
      displayName: name,
      relationship: oneOf(String(args.flags.relationship), RELATIONSHIPS, 'relationship'),
      biologicalSex: oneOf(String(args.flags.sex), SEXES, 'sex'),
      ...(birthYear !== undefined ? { birthYear } : {}),
      defaultReferenceGenome: oneOf(String(args.flags.genome), GENOMES, 'genome'),
      allowDemandMatching: false,
      allowAnonymousCount: false,
    });
    result(ctx, profile);
    kv(ctx, [
      ['created', profile.displayName],
      ['id', profile.profileId],
      ['active', vault.getActiveProfileId() === profile.profileId ? 'yes' : `no — dsh health profile switch ${profile.profileId}`],
    ]);
    say(ctx, 'Next: dsh health ingest <file-or-directory>');
  },
};

const profileSwitch: CommandSpec = {
  path: ['profile', 'switch'],
  summary: 'Make another profile the active one',
  usage: 'dsh health profile switch <id|name>',
  run: async (ctx, args) => {
    noExtras(args, 1, profileSwitch.usage);
    await ensureUnlocked(ctx, 'switching profiles', flagsOf(args));
    const target = await resolveProfile(ctx, args.positionals[0] ?? args.flags.profile);
    ctx.services.vault.setActiveProfileId(target.profileId);
    result(ctx, { activeProfileId: target.profileId, profile: target });
    say(ctx, `Active profile: ${target.displayName} (${target.profileId})`);
  },
};

const profileShow: CommandSpec = {
  path: ['profile', 'show'],
  summary: 'One profile in detail, with what the vault holds for it',
  usage: 'dsh health profile show [id|name]',
  run: async (ctx, args) => {
    noExtras(args, 1, profileShow.usage);
    const { vault } = ctx.services;
    await ensureUnlocked(ctx, 'showing a profile', flagsOf(args));
    const target = await resolveProfile(ctx, args.positionals[0] ?? args.flags.profile);
    const record = await vault.getProfile(target.profileId);
    const [resources, datasets, blobs, tier] = await Promise.all([vault.countFhirResources(target.profileId), vault.listOmicsDatasets(target.profileId), vault.listBlobs(target.profileId), vault.highestProvenanceTier(target.profileId)]);
    result(ctx, { ...(record ?? target), clinicalResources: resources, omicsDatasets: datasets, files: blobs.length, highestProvenanceTier: tier ?? null });
    kv(ctx, [
      ['name', record?.displayName ?? target.displayName],
      ['id', target.profileId],
      ['relationship', target.relationship],
      ['sex', target.biologicalSex],
      ['born', record?.birthYear ? String(record.birthYear) : '—'],
      ['genome', target.defaultReferenceGenome],
      ['matching', target.allowDemandMatching ? 'on' : 'off'],
      ['anon. count', target.allowAnonymousCount ? 'on' : 'off'],
      ['resources', `${resources} clinical FHIR resources (best provenance: ${tier ?? 'none yet'})`],
      ['omics', `${datasets.length} dataset(s)`],
      ['files', `${blobs.length} encrypted file(s)`],
      ['active', vault.getActiveProfileId() === target.profileId ? 'yes' : 'no'],
    ]);
    if (datasets.length) table(ctx, ['dataset', 'modality', 'genome', 'provenance'], datasets.map((dataset) => [dataset.datasetId, dataset.omicsModality, dataset.referenceGenome ?? '—', dataset.provenanceTier]));
  },
};

const profileUpdate: CommandSpec = {
  path: ['profile', 'update'],
  summary: 'Change a profile\'s name, flags, sex or reference genome',
  usage: 'dsh health profile update [id|name] [--name <name>] [--relationship …] [--sex …] [--birth-year yyyy] [--genome …] [--matching on|off] [--counting on|off]',
  flags: {
    name: flag('string', 'new display name', { value: '<name>' }),
    relationship: flag('string', 'relationship', { value: '<self|parent|spouse|child|other>' }),
    sex: flag('string', 'biological sex', { value: '<male|female|other|unknown>' }),
    'birth-year': flag('number', 'year of birth', { value: '<yyyy>' }),
    genome: flag('string', 'reference genome', { value: '<GRCh37|GRCh38|T2T-CHM13>' }),
    matching: flag('string', 'take part in demand matching', { value: '<on|off>' }),
    counting: flag('string', 'take part in anonymous counting', { value: '<on|off>' }),
  },
  run: async (ctx, args) => {
    noExtras(args, 1, profileUpdate.usage);
    const { vault } = ctx.services;
    await ensureUnlocked(ctx, 'updating a profile', flagsOf(args));
    const target = await resolveProfile(ctx, args.positionals[0] ?? args.flags.profile);
    const patch: Partial<Omit<ProfileRecord, 'profileId' | 'createdAt' | 'updatedAt'>> = {};
    if (typeof args.flags.name === 'string') patch.displayName = args.flags.name.trim();
    if (typeof args.flags.relationship === 'string') patch.relationship = oneOf(args.flags.relationship, RELATIONSHIPS, 'relationship');
    if (typeof args.flags.sex === 'string') patch.biologicalSex = oneOf(args.flags.sex, SEXES, 'sex');
    if (typeof args.flags.genome === 'string') patch.defaultReferenceGenome = oneOf(args.flags.genome, GENOMES, 'genome');
    if (typeof args.flags.birthYear === 'number') patch.birthYear = args.flags.birthYear;
    if (typeof args.flags.matching === 'string') patch.allowDemandMatching = onOff(args.flags.matching, 'matching');
    if (typeof args.flags.counting === 'string') patch.allowAnonymousCount = onOff(args.flags.counting, 'counting');
    if (!Object.keys(patch).length) throw new UsageError('nothing to update: pass --name, --relationship, --sex, --birth-year, --genome, --matching or --counting');
    if (patch.allowAnonymousCount && !(patch.allowDemandMatching ?? target.allowDemandMatching)) {
      throw new UsageError('Anonymous counting requires local matching. Review both settings separately.');
    }
    // An unchanged flag must not overwrite a concurrent opt-out.
    if (target.allowDemandMatching && patch.allowDemandMatching) delete patch.allowDemandMatching;
    if (target.allowAnonymousCount && patch.allowAnonymousCount) delete patch.allowAnonymousCount;
    if (patch.allowDemandMatching || patch.allowAnonymousCount) {
      if (!ctx.io.interactive || target.profileId !== vault.getActiveProfileId()) {
        throw new CliError('Enable research settings interactively for the active profile only.', EXIT_FAILURE);
      }
      const session = vault.localSession;
      const choice = `profile ${target.profileId}, local matching ${patch.allowDemandMatching ?? target.allowDemandMatching}, anonymous counting ${patch.allowAnonymousCount ?? target.allowAnonymousCount}`;
      const passphrase = await ctx.io.secret(`Passphrase to approve ${choice}: `);
      if (!passphrase || !session || session !== vault.localSession) throw new CliError('Research settings were not authorised.', EXIT_FAILURE);
      await vault.reauthenticate(passphrase);
      if (session !== vault.localSession) throw new CliError('Profile changed.', EXIT_FAILURE);
    }
    const record = await vault.updateProfile(target.profileId, patch);
    result(ctx, record);
    say(ctx, `Updated ${record.displayName}.`);
  },
};

function onOff(raw: string, flagName: string): boolean {
  const value = raw.toLowerCase();
  if (value !== 'on' && value !== 'off') throw new UsageError(`--${flagName} must be on or off (got "${raw}")`);
  return value === 'on';
}

// ---- backup / audit -----------------------------------------------------------------------------------------------

/** A plain path becomes a file:// directory URL; anything with a scheme is taken as written. */
export function backupUri(raw: string): string {
  return /^[a-z][a-z0-9+.-]*:/i.test(raw) ? raw : pathToFileURL(path.resolve(raw)).href;
}

const backupExport: CommandSpec = {
  path: ['backup', 'export'],
  summary: 'Write a zero-knowledge encrypted snapshot (database + blobs)',
  usage: 'dsh health backup export <dest> [--passphrase-stdin]',
  flags: PASSPHRASE_FLAGS,
  notes: ['<dest> is a directory path, a file:// directory URL, webdav://host/path (credentials in the URL or LIFEMESH_WEBDAV_AUTH) or s3://bucket/prefix (LIFEMESH_S3_ENDPOINT, LIFEMESH_S3_REGION, LIFEMESH_S3_ACCESS_KEY_ID, LIFEMESH_S3_SECRET_ACCESS_KEY).', 'The passphrase is asked for again: an export is a sensitive action.'],
  run: async (ctx, args) => {
    noExtras(args, 1, backupExport.usage);
    const { vault } = ctx.services;
    await ensureUnlocked(ctx, 'exporting a backup', flagsOf(args));
    const target = backupUri(positional(args, 0, 'a destination'));
    await reauthenticate(ctx, flagsOf(args), 'exporting a backup');
    const receipt = await vault.exportEncryptedBackup(target);
    result(ctx, { target, ...receipt });
    kv(ctx, [
      ['target', target],
      ['snapshot', receipt.snapshotSha256],
      ['chunks', String(receipt.uploadedChunks)],
    ]);
  },
};

const backupPeek: CommandSpec = {
  path: ['backup', 'peek'],
  summary: 'Look at the newest backup on a target without restoring anything',
  usage: 'dsh health backup peek <src>',
  run: async (ctx, args) => {
    noExtras(args, 1, backupPeek.usage);
    const { vault } = ctx.services;
    requireInitialised(ctx);
    await ensureUnlocked(ctx, 'peeking at a backup', flagsOf(args));
    const source = backupUri(positional(args, 0, 'a backup location'));
    const latest = await vault.peekBackup(source);
    result(ctx, { source, latest: latest ?? null });
    if (!latest) {
      say(ctx, `No LifeMesh backup found at ${source}.`);
      return EXIT_NOTHING;
    }
    kv(ctx, [
      ['source', source],
      ['snapshot', latest.snapshotSha256],
      ['created', when(latest.createdAt)],
      ['blobs', String(latest.blobs)],
    ]);
  },
};

const backupRestore: CommandSpec = {
  path: ['backup', 'restore'],
  summary: 'Rebuild this vault from a backup using the 24 recovery words',
  usage: 'dsh health backup restore <src> --mnemonic [--mnemonic-stdin] [--new-passphrase-stdin]',
  flags: { ...MNEMONIC_FLAGS, ...PASSPHRASE_FLAGS, mnemonic: flag('boolean', 'restore with the 24 recovery words'), 'new-passphrase-stdin': flag('boolean', 'read the new passphrase from the next line of stdin'), 'new-passphrase-file': flag('string', 'read the new passphrase from a file', { value: '<path>' }) },
  notes: ['The recovery words are the only secret needed; the old passphrase is not used. A new passphrase is set afterwards, or later with `dsh health passphrase --reset`.'],
  run: async (ctx, args) => {
    noExtras(args, 1, backupRestore.usage);
    const { vault } = ctx.services;
    if (args.flags.mnemonic !== true && args.flags.mnemonicStdin !== true && typeof args.flags.mnemonicFile !== 'string') throw new UsageError('restore needs the 24 recovery words: pass --mnemonic (and --mnemonic-stdin when there is no terminal)');
    const source = backupUri(positional(args, 0, 'a backup location'));
    const words = await readMnemonic(ctx, flagsOf(args));
    if (!words) throw new UsageError('--mnemonic needs the 24 words: pass --mnemonic-stdin or --mnemonic-file, or run in a terminal');
    await vault.restoreFromMnemonic(words.join(' '), source);
    say(ctx, 'Backup restored.');
    await offerPassphraseReset(ctx, flagsOf(args));
    result(ctx, { restored: true, source, status: vault.statusDetail() });
    sayAll(ctx, statusLines(ctx));
  },
};

const auditList: CommandSpec = {
  path: ['audit', 'list'],
  summary: 'The append-only hash-chain audit log (every unlock, export, consent and revocation)',
  usage: 'dsh health audit list [--limit 50] [--profile <id>]',
  flags: { limit: flag('number', 'how many of the most recent events to show (oldest first)', { value: '<n>', default: 50 }) },
  run: async (ctx, args) => {
    noExtras(args, 0, auditList.usage);
    const { vault } = ctx.services;
    await ensureUnlocked(ctx, 'reading the audit log', flagsOf(args));
    const limit = Math.max(1, Math.min(10_000, Number(args.flags.limit ?? 50)));
    const profileId = args.flags.profile !== undefined ? (await resolveProfile(ctx, args.flags.profile)).profileId : undefined;
    const events = await vault.listAuditEvents(limit, profileId);
    result(ctx, { events });
    if (!events.length) {
      say(ctx, 'No audit events.');
      return;
    }
    table(ctx, ['#', 'at', 'event', 'actor', 'profile'], events.map((event) => [String(event.seqId), when(event.createdAt), event.eventType, event.actor, event.profileId ?? '—']));
  },
};

const auditVerify: CommandSpec = {
  path: ['audit', 'verify'],
  summary: 'Recompute the audit hash chain and report the first broken link',
  usage: 'dsh health audit verify',
  run: async (ctx, args) => {
    noExtras(args, 0, auditVerify.usage);
    const { vault } = ctx.services;
    await ensureUnlocked(ctx, 'verifying the audit log', flagsOf(args));
    const check = await vault.verifyAuditChain();
    result(ctx, check);
    if (check.ok) say(ctx, `Audit chain intact: ${check.events} events.`);
    else {
      say(ctx, `Audit chain BROKEN: ${check.events} events, first broken seq ${check.firstBrokenSeq}.`);
      return EXIT_FAILURE;
    }
  },
};

export const VAULT_COMMANDS: readonly CommandSpec[] = [statusCommand, initCommand, unlockCommand, lockCommand, passphraseCommand, mnemonicReveal, mnemonicVerify, profileList, profileCreate, profileSwitch, profileShow, profileUpdate, backupExport, backupPeek, backupRestore, auditList, auditVerify];
