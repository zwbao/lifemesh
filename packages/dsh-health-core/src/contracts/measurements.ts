import type { CatalogErrorCode, Definition } from '../catalog/index.ts';

export type MeasurementIssue = 'waiting' | 'invalid_table' | 'invalid_time' | 'invalid_value' | 'ambiguous' |
  'unit' | 'method' | 'device' | 'specimen' | 'quality' | 'version' | 'conflict' | 'source_status' | 'too_large';

export interface MeasurementPoint {
  sourceId: string;
  source: 'table' | 'fhir' | 'feature';
  /** Physical data row or FHIR component ordinal in the immutable source. */
  row: number;
  observedAt: string;
  recordedAs: string;
  raw: string;
  rawUnit?: string;
  value: string | number;
  quality?: number;
  tier: string;
  /** Matched column name, coding, or feature name. */
  matchedBy: string;
}

export interface MeasurementSeries {
  id: string;
  revision: number;
  kind: Definition['kind'];
  labels: Record<string, string>;
  method: string;
  specimen?: string;
  device?: string;
  unit?: string;
  windowSeconds?: number;
  total: number;
  points: MeasurementPoint[];
}

export interface CatalogStatus {
  discoveryOrigin?: string;
  configured: boolean;
  autoUpdate: boolean;
  canToggle: boolean;
  activeChannel?: string;
  channel: string;
  reader: number;
  version: number;
  definitions: number;
  checkedAt?: string;
  installedAt?: string;
  expiresAt?: string;
  expired?: boolean;
  review?: { reference: string; summary: string };
  problem?: CatalogErrorCode;
  indexing?: number;
}

export interface MeasurementSummary {
  adaptation?: import('./adaptation.ts').AdaptationStatus;
  catalog: CatalogStatus;
  series: MeasurementSeries[];
  issues: { reason: MeasurementIssue; count: number }[];
  sources: { sourceId: string; filename: string; status: 'waiting' | 'indexed' | 'review'; points: number; issues: number }[];
  totalSeries: number;
  totalSources: number;
}

export interface MeasurementQuery {
  profileId: string;
  definitionId?: string;
  search?: string;
  from?: string;
  to?: string;
  /** Limits per series. Time windows are half-open, ordered by UTC. */
  points?: number;
  series?: number;
  offset?: number;
}

export interface MeasurementService {
  readonly adaptation?: import('./adaptation.ts').AdaptationService;
  readonly feedback?: {
    preview(profileId: string): Promise<import('../catalog/discovery.ts').ReportPreview>;
    send(profileId: string, nonce: string, passphrase: string): Promise<void>;
    cancel(): void;
  };
  status(): CatalogStatus;
  checkForUpdates(): Promise<CatalogStatus>;
  setAutomatic(enabled: boolean): CatalogStatus;
  query(query: MeasurementQuery): MeasurementSummary;
  /** Local viewer only. Never project the header or cells to model tools or feedback. */
  previewTable?(profileId:string,sourceId:string):{columns:number;sample:string[][];truncated:boolean};
  capture(profileId: string, filename: string, bytes: Uint8Array): { sourceId: string; jobId: string; duplicate: boolean; status: 'queued' | 'committed' | 'failed' };
  remove(profileId: string, sourceId: string): boolean;
  /** A local cache key, never sent to a publisher. */
  inputRevision(profileId: string): number;
}
