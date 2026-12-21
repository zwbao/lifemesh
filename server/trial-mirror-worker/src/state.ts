/**
 * The mirror's cursor (docs/03 §2.2 "每日增量"): one JSON file holding the last
 * registry update day it scanned and, per NCT id, the demand it published.
 * Written atomically after every change so a crash mid-run never loses track
 * of a demand that is already in the transparency log.
 */
import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import path from 'node:path';

export interface TrackedStudy {
  demandId: string;
  /** `LastUpdatePostDate` of the registry record the demand was compiled from. */
  lastUpdatePostDate: string;
  status: string;
  publishedAt: string;
}

export interface MirrorState {
  version: 1;
  /** Day (`YYYY-MM-DD`) the next incremental scan starts from, inclusive. */
  lastSync?: string;
  studies: Record<string, TrackedStudy>;
}

export const emptyState = (): MirrorState => ({ version: 1, studies: {} });

export class StateStore {
  private state: MirrorState;

  readonly file: string;

  /** Path of the state file, for reports and `status`. */
  constructor(file: string) {
    this.file = file;
    this.state = this.load();
  }

  private load(): MirrorState {
    try {
      const parsed = JSON.parse(readFileSync(this.file, 'utf8')) as MirrorState;
      if (parsed?.version !== 1 || typeof parsed.studies !== 'object' || parsed.studies === null) throw new Error('unrecognised state file');
      return { version: 1, ...(parsed.lastSync ? { lastSync: parsed.lastSync } : {}), studies: parsed.studies };
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return emptyState();
      throw new Error(`mirror state file ${this.file} is unreadable: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  get current(): Readonly<MirrorState> {
    return this.state;
  }

  tracked(nctId: string): TrackedStudy | undefined {
    return this.state.studies[nctId];
  }

  track(nctId: string, entry: TrackedStudy): void {
    this.state.studies[nctId] = entry;
    this.save();
  }

  forget(nctId: string): void {
    delete this.state.studies[nctId];
    this.save();
  }

  set lastSync(day: string | undefined) {
    if (day && (!this.state.lastSync || day > this.state.lastSync!)) {
      this.state.lastSync = day;
      this.save();
    }
  }

  get lastSync(): string | undefined {
    return this.state.lastSync;
  }

  private save(): void {
    mkdirSync(path.dirname(this.file), { recursive: true, mode: 0o700 });
    const temporary = `${this.file}.${process.pid}.tmp`;
    writeFileSync(temporary, JSON.stringify(this.state, null, 1), { mode: 0o600 });
    renameSync(temporary, this.file);
  }
}
