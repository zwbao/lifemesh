/** Frozen local regression adapter. Never imported or registered by a plugin. */
import type {Context} from '@deepseek-ai/cordis';
import type {HealthVaultService,ScenarioType} from '@lifemesh/dsh-health-core/contracts';
import {defineTool,renderJson,requireUnlocked,HttpError} from '@lifemesh/dsh-health-core/host';
import { PrivacyExchangeService, GENOMIC_RISK_PHRASE } from './service.ts';
import { RelayClientError } from './relay-client.ts';
export type JsonValue = null | boolean | number | string | JsonValue[] | { [key: string]: JsonValue };

const SCENARIOS: ScenarioType[] = ['A_trial', 'B_rwd', 'C_longitudinal', 'D_compute', 'E_care_share'];
const json = (value: unknown): JsonValue => JSON.parse(JSON.stringify(value)) as JsonValue;
const str = (value: unknown): string => String(value ?? '');

export function localAdapters(ctx:Context){
  const vault=ctx.get('healthVault') as HealthVaultService;
  const service=ctx.get('healthPrivacy') as PrivacyExchangeService;
  const locked = (what: string): void => requireUnlocked(!vault.isUnlocked(), what);
  const profileOf = (value: unknown): string => {
    const id = str(value) || vault.getActiveProfileId();
    if (!id) throw new HttpError(400, 'profile_id is required', 'missing_profile');
    return id;
  };
  /** Relay refusals are the user's to see (422 with the relay's reason); transport failures are a 502. */
  const through = async <T>(work: () => Promise<T>): Promise<T> => {
    try {
      return await work();
    } catch (error) {
      if (error instanceof RelayClientError) throw new HttpError(error.status >= 500 ? 502 : error.status, error.message, `relay_${error.code}`);
      throw error;
    }
  };
  // ---- tools for the assistant -------------------------------------------------------------------------------
  const tools = [
    defineTool({
      name: 'health_privacy_status',
      description: 'The privacy exchange at a glance: relay, Kill Switch state, whether a consent confirmation window is open, the anonymous-counting queue (six buckets, one report per 15-minute epoch) and open blind chats.',
      parameters: {},
      output: { schema: { type: 'json' }, render: renderJson },
      async execute() {
        return json({ ...service.status(), grants: vault.isUnlocked() ? await service.listGrants() : [] });
      },
    }),
    defineTool({
      name: 'health_privacy_preview',
      description: 'Build the what-you-see-is-what-you-share preview for one demand on this device: the de-identified FHIR slice, the minimal omics slice, the exact plaintext that would be sent, how many identifiers were removed, and whether a genomic-risk confirmation is needed. Nothing is sent.',
      parameters: { profile_id: { type: 'string', description: 'Profile id; defaults to the active profile.' }, demand_id: { type: 'string', required: true, description: 'Demand id (dmd_…).' } },
      output: { schema: { type: 'json' }, render: renderJson },
      async execute(args) {
        locked('the de-identified preview');
        return json(await through(() => service.buildDeidentifiedPreview(profileOf(args.profile_id), str(args.demand_id))));
      },
    }),
    defineTool({
      name: 'health_privacy_consent',
      description: 'Sign the eConsent for a reviewed preview and deliver it end-to-end encrypted to the organisation through the blind relay (scenarios B and C), or create the patient-initiated SMART Health Link referral (scenario A). Fails with sensitive_reauth_required until the user has confirmed their passphrase in the UI or CLI.',
      parameters: {
        profile_id: { type: 'string', description: 'Profile id; defaults to the active profile.' },
        demand_id: { type: 'string', required: true, description: 'Demand id.' },
        scenario_type: { type: 'string', required: true, description: 'A_trial, B_rwd, C_longitudinal or D_compute.' },
        preview_id: { type: 'string', required: true, description: 'The preview the user reviewed.' },
        genomic_risk_confirmation: { type: 'string', description: `Only for full raw omics: the user must have typed "${GENOMIC_RISK_PHRASE}".` },
        contact_phone: { type: 'string', description: 'Scenario A only: a phone number the user chose to attach.' },
        contact_email: { type: 'string', description: 'Scenario A only: an email address the user chose to attach.' },
      },
      output: { schema: { type: 'json' }, render: renderJson },
      async execute(args) {
        locked('consent');
        const scenario = str(args.scenario_type) as ScenarioType;
        if (!SCENARIOS.includes(scenario)) throw new HttpError(400, 'unknown scenario_type', 'invalid_body');
        return json(await through(() => service.executeConsentGrant(profileOf(args.profile_id), str(args.demand_id), scenario, str(args.preview_id), { genomicRiskConfirmation: args.genomic_risk_confirmation ? str(args.genomic_risk_confirmation) : undefined, contact: args.contact_phone || args.contact_email ? { phone: args.contact_phone ? str(args.contact_phone) : undefined, email: args.contact_email ? str(args.contact_email) : undefined } : undefined })));
      },
    }),
    defineTool({
      name: 'health_privacy_grants',
      description: 'Every consent grant of a profile with its state (active / completed / revoked), the organisation, the deliveries made under it and the incentive, plus the blinded voucher wallet.',
      parameters: { profile_id: { type: 'string', description: 'Profile id; defaults to the active profile.' } },
      output: { schema: { type: 'json' }, render: renderJson },
      async execute(args) {
        locked('grants');
        const profileId = profileOf(args.profile_id);
        return json({ grants: await service.listGrants(profileId), wallet: await service.walletBalance(profileId), vouchers: await service.listVouchers(profileId) });
      },
    }),
    defineTool({
      name: 'health_privacy_revoke',
      description: 'Revoke one consent grant: destroys its SMART Health Link on the relay, sends the anonymous termination receipt for its deliveries and stops any subscription.',
      parameters: { grant_id: { type: 'string', required: true, description: 'Grant id (gnt_…).' } },
      output: { schema: { type: 'json' }, render: renderJson },
      async execute(args) {
        locked('revocation');
        await service.revokeConsentGrant(str(args.grant_id));
        return { revoked: str(args.grant_id) };
      },
    }),
    defineTool({
      name: 'health_privacy_kill_switch',
      description: 'The Kill Switch: revoke every active grant (links destroyed, subscriptions ended, relay told), clear the anonymous-counting queue, close every blind chat and pause all outbound sharing until the user resumes it.',
      parameters: {},
      output: { schema: { type: 'json' }, render: renderJson },
      async execute() {
        locked('the Kill Switch');
        return json(await service.killAllActiveGrants());
      },
    }),
    defineTool({
      name: 'health_privacy_wallet',
      description: 'The blinded voucher wallet: ready, pending and redeemed amounts and the vouchers behind them.',
      parameters: { profile_id: { type: 'string', description: 'Profile id; defaults to the active profile.' } },
      output: { schema: { type: 'json' }, render: renderJson },
      async execute(args) {
        locked('the wallet');
        const profileId = profileOf(args.profile_id);
        return json({ wallet: await service.walletBalance(profileId), vouchers: await service.listVouchers(profileId) });
      },
    }),
    defineTool({
      name: 'health_privacy_redeem',
      description: 'Redeem a ready blinded voucher anonymously (fiat payout, LLM API credits, or donation). The settlement exit learns the voucher and the payout target, never the study it came from.',
      parameters: { voucher_id: { type: 'string', required: true, description: 'Voucher id (vch_…).' }, payout_type: { type: 'string', required: true, description: 'fiat, llm_credits or donation.' }, payout_target: { type: 'string', required: true, description: 'Payout account reference, credit recipient or charity.' } },
      output: { schema: { type: 'json' }, render: renderJson },
      async execute(args) {
        locked('voucher redemption');
        return json(await through(() => service.redeemBlindedVoucher(str(args.voucher_id), { type: str(args.payout_type), target: str(args.payout_target) })));
      },
    }),
    defineTool({
      name: 'health_privacy_shl_create',
      description: 'Scenario E: a revocable SMART Health Link (6-digit passcode, 24 h by default) over the records the user ticked, for a doctor or a second opinion. Needs the consent confirmation window.',
      parameters: { profile_id: { type: 'string', description: 'Profile id; defaults to the active profile.' }, resource_uids: { type: 'array', required: true, description: 'Vault resource uids to include.' }, expires_hours: { type: 'number', description: 'Lifetime in hours, 1..336; default 24.' }, require_passcode: { type: 'boolean', description: 'Default true.' }, label: { type: 'string', description: 'Shown to the reader.' } },
      output: { schema: { type: 'json' }, render: renderJson },
      async execute(args) {
        locked('care sharing');
        const uids = Array.isArray(args.resource_uids) ? args.resource_uids.map(str) : [];
        return json(await through(() => service.createCareShl({ profileId: profileOf(args.profile_id), resourceUids: uids, expiresHours: Number(args.expires_hours ?? 24), requirePasscode: args.require_passcode !== false, ...(args.label ? { label: str(args.label) } : {}) })));
      },
    }),
    defineTool({
      name: 'health_privacy_chat_open',
      description: "Scenario A stage 1: open a double-blind end-to-end encrypted chat with the trial's coordinator. Returns the nickname (Candidate-XXXX), the invite code to hand to the coordinator and the room token.",
      parameters: { profile_id: { type: 'string', description: 'Profile id; defaults to the active profile.' }, demand_id: { type: 'string', required: true, description: 'Demand id.' } },
      output: { schema: { type: 'json' }, render: renderJson },
      async execute(args) {
        locked('the blind chat');
        const room = await through(() => service.openBlindChat(profileOf(args.profile_id), str(args.demand_id)));
        return json({ roomToken: room.roomToken, nickname: room.nickname, inviteCode: room.inviteCode, expiresAt: room.expiresAt, relayWsUrl: room.relayWsUrl, publicKey: room.publicKeyB64Url, hint: '把邀请码交给研究协调员，并把他们回传的邀请码用 health_privacy_chat_bind 绑定后才能收发消息。' });
      },
    }),
    defineTool({
      name: 'health_privacy_chat_bind',
      description: "Bind the coordinator's chat code for an open room. Nothing is sent or accepted until the peer key is bound.",
      parameters: { room_token: { type: 'string', required: true, description: 'Room token from health_privacy_chat_open.' }, invite_code: { type: 'string', required: true, description: "The coordinator's lmchat.v1 code (or their public key)." } },
      output: { schema: { type: 'json' }, render: renderJson },
      async execute(args) {
        return json(await service.bindChatPeer(str(args.room_token), str(args.invite_code)));
      },
    }),
    defineTool({
      name: 'health_privacy_chat_send',
      description: 'Send one end-to-end encrypted message in a blind chat room (the relay sees ciphertext only).',
      parameters: { room_token: { type: 'string', required: true, description: 'Room token.' }, text: { type: 'string', required: true, description: 'Message, up to 4000 characters.' } },
      output: { schema: { type: 'json' }, render: renderJson },
      async execute(args) {
        return json(await service.sendChatMessage(str(args.room_token), str(args.text)));
      },
    }),
    defineTool({
      name: 'health_privacy_chat_close',
      description: 'Leave a blind chat room and forget its session key; the conversation cannot be decrypted again.',
      parameters: { room_token: { type: 'string', required: true, description: 'Room token.' } },
      output: { schema: { type: 'json' }, render: renderJson },
      async execute(args) {
        service.closeChat(str(args.room_token));
        return { closed: str(args.room_token) };
      },
    }),
    defineTool({
      name: 'health_privacy_c2d_prepare',
      description: 'Scenario D: fetch the analysis script as the platform audited it, verify its hash and signatures, run it in the zero-egress sandbox on a de-identified view, and return the clipped, noised rows for the user to approve. Nothing is sent.',
      parameters: { profile_id: { type: 'string', description: 'Profile id; defaults to the active profile.' }, demand_id: { type: 'string', required: true, description: 'Demand id.' } },
      output: { schema: { type: 'json' }, render: renderJson },
      async execute(args) {
        locked('Compute-to-Data');
        return json(await through(() => service.prepareComputeToData(profileOf(args.profile_id), str(args.demand_id))));
      },
    }),
    defineTool({
      name: 'health_privacy_c2d_send',
      description: 'Retired action: cached rows cannot substitute for a user confirmation.',
      parameters: {},
      output: { schema: { type: 'json' }, render: renderJson },
      async execute() {
        throw new HttpError(400, '请在本机核对实际计算结果。', 'preview_mismatch');
      },
    }),
    defineTool({
      name: 'health_privacy_reconcile',
      description: 'Poll the relay now: bank blinded voucher signatures that arrived, fetch and decrypt returned research reports, push due subscription instalments, retry revocations the relay missed.',
      parameters: {},
      output: { schema: { type: 'json' }, render: renderJson },
      async execute() {
        locked('reconciliation');
        return json(await service.reconcile());
      },
    }),
  ];
  return new Map(tools.map(tool=>[String(tool.name),tool]));
}
