/**
 * What every copilot tool needs: the vault, the omics store, the privacy
 * firewall, and the shared plumbing (audit, error mapping, rendering).
 */
import type { ContentBlock } from '@deepseek-ai/dsh-llm';
import type { FhirStoredResource, HealthIngestService, HealthOmicsService, HealthPrivacyExchangeService, HealthVaultService, ProfileRecord, SidecarService } from '@lifemesh/dsh-health-core/contracts';
import { renderJson, ToolFailure } from '@lifemesh/dsh-health-core/host';
import type { PrivacyFirewall } from '../firewall/service.ts';
import type { FirewallLogger } from '../firewall/redactor.ts';

export type Fetch = typeof fetch;

export interface CopilotServices {
  vault: HealthVaultService;
  omics: HealthOmicsService;
  sidecar?: SidecarService;
  readonly ingest?: HealthIngestService;
  firewall: PrivacyFirewall;
  /** Where plaintext exports (IPS PDFs) may be written. */
  reviewDir: string;
  /** Scenario-E sharing (SMART Health Links) lives in the privacy plugin. */
  privacy?: () => HealthPrivacyExchangeService | undefined;
  fetchImpl?: Fetch;
  /** Contact for NCBI E-utilities etiquette. */
  evidenceEmail?: string;
  logger: FirewallLogger;
  now?: () => Date;
  onAlert?: (alert: Record<string, unknown>) => void;
}

export type ToolInput = Record<string, unknown>;

/** Lossless JSON, the shape every tool's canonical output must have. */
export type JsonValue = null | boolean | number | string | JsonValue[] | { [key: string]: JsonValue };

/** Strip `undefined` so values satisfy the JSON output schema. */
export function json(value: unknown): JsonValue {
  return JSON.parse(JSON.stringify(value)) as JsonValue;
}

/** Compact-but-readable rendering for the model. */
export function render(_args: unknown, value: JsonValue): ContentBlock[] {
  return renderJson(_args, value);
}

export function fail(message: string, code = 'tool_error'): never {
  throw new ToolFailure(message, code);
}

export function requireVault(services: CopilotServices, tool: string): void {
  if (!services.vault.isUnlocked()) {
    fail('The LifeMesh vault is locked. Unlock it with your passphrase or recovery phrase before using ' + tool + '.', 'vault_locked');
  }
}

/** The profile the tool call names, defaulting to the active one. */
export async function resolveProfile(services: CopilotServices, profileId: string | undefined): Promise<ProfileRecord> {
  requireVault(services, 'health tools');
  const id = profileId || services.vault.getActiveProfileId();
  const profile = await services.vault.getProfile(id);
  if (!profile) {
    // Tool errors can become model context. A missing ID must not enumerate household members.
    fail('Unknown profile. Select a profile in LifeMesh and retry.', 'unknown_profile');
  }
  return profile;
}

export async function profileResources(services: CopilotServices, profileId: string, resourceTypes?: string[]): Promise<FhirStoredResource[]> {
  return services.vault.queryFhirResources({ profileId, ...(resourceTypes ? { resourceTypes } : {}), limit: 5000 });
}

export async function patientOf(services: CopilotServices, profileId: string): Promise<{ reference: { reference: string; display?: string }; resource: Record<string, unknown> | undefined }> {
  const resource = services.vault.patientResource(profileId);
  const id = String(resource?.id ?? '');
  if (!id) fail('The profile has no Patient resource yet.', 'no_patient');
  const display = String(((resource?.name as Array<{ text?: string }> | undefined)?.[0]?.text) ?? '');
  return { reference: { reference: `Patient/${id}`, ...(display ? { display } : {}) }, resource };
}

/** One audit row per tool call: what was called and with which arguments, never the data returned. */
export async function auditTool(services: CopilotServices, tool: string, args: ToolInput, profileId?: string, extra: Record<string, unknown> = {}): Promise<void> {
  if (!services.vault.isUnlocked()) return;
  try {
    await services.vault.appendAuditEvent('COPILOT_TOOL', 'copilot', { tool, argumentKeys: Object.keys(args).sort(), ...extra }, profileId);
  } catch {
    // auditing must never break the tool
  }
}

export function displayDate(iso: string | undefined): string {
  return iso ? iso.slice(0, 10) : '';
}

export function codeText(resource: Record<string, unknown>): string {
  const code = (resource.code ?? resource.medicationCodeableConcept ?? resource.vaccineCode) as Record<string, unknown> | undefined;
  const coding = (code?.coding as Array<{ display?: string; code?: string }> | undefined) ?? [];
  return String(code?.text ?? '') || coding.find((c) => c.display)?.display || coding[0]?.code || '—';
}

export function referenceDisplay(resource: Record<string, unknown>, key: string): string {
  const value = resource[key] as { reference?: string; display?: string } | undefined;
  return value?.display || value?.reference?.split('/').pop() || '';
}
