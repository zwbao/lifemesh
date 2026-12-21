/** The exchange has no production network authority. An offline rehearsal must
 * bind a specific temporary vault and each independent loopback endpoint in
 * code. Neither a relay URL, a policy document nor a model can enable it. */
import { tmpdir } from 'node:os';
import path from 'node:path';
import { realpathSync } from 'node:fs';
import { ToolFailure, dataPaths } from '@lifemesh/dsh-health-core/host';
import type { DemandManifest, HealthVaultService } from '@lifemesh/dsh-health-core/contracts';
import { decidePolicy, effectivePolicy, readLocalPolicy } from '@lifemesh/dsh-health-vault/policy';
import { createHash } from 'node:crypto';
import { stableJson } from './econsent.ts';

export const digestOf = (value: unknown): string => createHash('sha256').update(stableJson(value)).digest('hex');

export interface LocalRehearsal {
  readonly vault: HealthVaultService;
  readonly relay: string;
  readonly issuer: string;
  readonly leader: string;
  readonly helper: string;
}

export function rehearsalFor(vault: HealthVaultService, targets?: LocalRehearsal): LocalRehearsal | undefined {
  if (!targets || targets.vault !== vault) return;
  try {
    const relative = path.relative(realpathSync(tmpdir()), realpathSync(vault.dataDir));
    if (!relative || relative.startsWith('..') || path.isAbsolute(relative)) return;
    for (const base of [targets.relay, targets.issuer, targets.leader, targets.helper]) {
      const url = new URL(base);
      if (base !== url.origin || !['http:', 'https:'].includes(url.protocol) ||
          !['127.0.0.1', '[::1]'].includes(url.hostname) || !url.port) return;
    }
    return Object.freeze({ ...targets });
  } catch {
    return;
  }
}

export function activeSession(vault: HealthVaultService, profileId: string): object {
  if (!vault.isUnlocked()) throw new ToolFailure('请先解锁金库。', 'vault_locked');
  const session = vault.localSession;
  if (!profileId || profileId !== vault.getActiveProfileId() || !session || typeof session !== 'object') {
    throw new ToolFailure('需要当前档案的有效本机会话。', 'profile_changed');
  }
  return session;
}

/** Re-read both signed-demand metadata and the strict policy on every use.
 * The matcher and the sender use the same policy evaluator. */
export async function authorizeDemand(vault: HealthVaultService, profileId: string, demandId: string, now: Date) {
  const session = activeSession(vault, profileId);
  const profile = await vault.getProfile(profileId);
  if (!profile || profile.profileId !== profileId || profile.allowDemandMatching !== true) {
    throw new ToolFailure('当前档案未授权研究匹配。', 'blocked_by_local_policy');
  }
  const record = await vault.getSyncedDemand(demandId);
  if (!record) throw new ToolFailure('本机没有可用的研究需求。', 'unknown_demand');
  const manifest = record.manifest as unknown as DemandManifest;
  if (record.merkleVerified !== true || record.demandId !== demandId || manifest?.demand_id !== demandId ||
      record.scenarioType !== manifest.scenario_type || record.merkleLeafIndex !== manifest.transparency_proof?.leaf_index ||
      !manifest.publisher?.org_id || !manifest.requested_data_schema || !['Tier1', 'Tier2', 'Tier3'].includes(manifest.min_provenance_tier)) {
    throw new ToolFailure('研究需求尚未通过本机验证。', 'unverified_demand');
  }
  if (!(Date.parse(record.expiresAt) > now.getTime()) || !(Date.parse(manifest.expires_at) > now.getTime())) {
    throw new ToolFailure('研究需求已过期。', 'demand_expired');
  }
  try {
    const policy = await readLocalPolicy(dataPaths(vault.dataDir).policy, { required: true });
    const effective = effectivePolicy(policy, profile);
    if (decidePolicy(effective, manifest, { verified: true, now }).allowed === true && activeSession(vault, profileId) === session) {
      return { manifest, policyDigest: digestOf(policy), counting: profile.allowAnonymousCount === true && effective.participate_in_anonymous_counting === true };
    }
  } catch {
    // Never echo a parser error (possibly a policy fragment) to a route or log.
  }
  throw new ToolFailure('未能核对有效的本机策略，或当前档案不允许该研究。', 'blocked_by_local_policy');
}
