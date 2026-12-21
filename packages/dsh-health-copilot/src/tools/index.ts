/**
 * The PRD clinical tools and a read-only import status tool.
 */
import type { ToolDefinition } from '@deepseek-ai/dsh-tools';
import { evidenceTool, careShlTool, triageTool } from './exchange.ts';
import { quickEntryTool } from './entry.ts';
import { featuresTool, variantTool } from './omics.ts';
import { historyTool } from './history.ts';
import { importStatusTool } from './imports.ts';
import { profileOverviewTool } from './profile.ts';
import { safetyTool } from './safety.ts';
import { ipsSummaryTool } from './summary.ts';
import { labsTrendTool, semanticSearchTool, wearablesTool } from './trends.ts';
import type { CopilotServices } from './context.ts';

export const COPILOT_TOOL_NAMES = [
  'health_profile_overview',
  'health_import_status',
  'health_explore_history',
  'health_query_labs_trend',
  'health_query_wearables',
  'health_semantic_search',
  'health_query_omics_variant',
  'health_query_omics_features',
  'health_check_ddi_and_pgx',
  'health_record_quick_entry',
  'health_generate_ips_summary',
  'health_create_care_shl',
  'health_search_medical_evidence',
  'health_emergency_triage_guard',
] as const;

export function createCopilotTools(services: CopilotServices): ToolDefinition[] {
  return [
    profileOverviewTool(services),
    importStatusTool(services),
    historyTool(services),
    labsTrendTool(services),
    wearablesTool(services),
    semanticSearchTool(services),
    variantTool(services),
    featuresTool(services),
    safetyTool(services),
    quickEntryTool(services),
    ipsSummaryTool(services),
    careShlTool(services),
    evidenceTool(services),
    triageTool(services),
  ];
}
