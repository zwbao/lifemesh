/**
 * The five presets (docs/02 §3.3). A `custom_research.md` runs every preset
 * whose data the declared scope can feed, in the order genomic → cross-modal →
 * N-of-1 → radar → freeform.
 */
import type { Pipeline } from './common.ts';
import { crossModalPipeline } from './crossmodal.ts';
import { freeformPipeline } from './freeform.ts';
import { genomicPipeline } from './genomic.ts';
import { nof1Pipeline } from './nof1.ts';
import { radarPipeline } from './radar.ts';
import type { ResearchPipelinePreset } from '@lifemesh/dsh-health-core/contracts';
import type { ResearchSpec } from '../spec.ts';

export const ALL_PIPELINES: Pipeline[] = [genomicPipeline, crossModalPipeline, nof1Pipeline, radarPipeline, freeformPipeline];

/** Which presets a spec needs; a custom spec is matched by what its data scope declares. */
export function pipelinesFor(spec: ResearchSpec): Pipeline[] {
  if (spec.pipelinePreset !== 'custom_research_md') return ALL_PIPELINES.filter((p) => p.preset === spec.pipelinePreset);
  const scope = spec.dataScope;
  const out: Pipeline[] = [];
  if (scope.targetGenes.length && scope.omicsDatasets.length) out.push(genomicPipeline);
  if (scope.clinicalLoinc.length + scope.wearableMetrics.length >= 2) out.push(crossModalPipeline);
  if (scope.intervention) out.push(nof1Pipeline);
  if (scope.analysisPrompt) out.push(freeformPipeline);
  return out;
}

export type { Pipeline, ResearchPipelinePreset };
