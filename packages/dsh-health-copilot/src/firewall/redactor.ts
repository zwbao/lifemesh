/**
 * Merges the detectors into one redaction: known terms, genomic hard
 * protection and birth dates (local, always on), Presidio via the sidecar
 * (enrichment), and the identifier regexes (always-on fallback). Assigns the
 * session's consistent placeholders and never returns plaintext identifiers to
 * callers — only counts and types, which is what the audit log may hold.
 */
import type { PiiEntity, SidecarService } from '@lifemesh/dsh-health-core/contracts';
import { PseudonymBook, type PseudonymFamily } from './book.ts';
import { birthDateEntities, genericProvider, detectLanguage, familyOfType, GENOMIC_NOTE, genomicEntities, knownEntities, regexEntities, type DetectedEntity, type KnownTerms } from './patterns.ts';

export interface FirewallLogger {
  debug(message: string): void;
  info(message: string): void;
  warn(message: string): void;
  error(message: string): void;
}

export interface RedactedSpan {
  placeholder: string;
  type: string;
  family: PseudonymFamily | 'AGE' | 'GENOMIC';
  source: DetectedEntity['source'];
  score: number;
}

export interface RedactionResult {
  redactedText: string;
  redacted: boolean;
  entityCount: number;
  entityTypesDetected: string[];
  spans: RedactedSpan[];
  /** True when the Presidio sidecar could not be consulted and only the local detectors ran. */
  degraded: boolean;
}

const PRIORITY: Record<DetectedEntity['source'], number> = { known: 0, genomic: 1, 'birth-date': 2, presidio: 3, regex: 4 };

/** Pick non-overlapping spans: known terms first, then the longer match. */
export function selectEntities(candidates: DetectedEntity[]): DetectedEntity[] {
  const chosen: DetectedEntity[] = [];
  const ordered = [...candidates].sort((a, b) => PRIORITY[a.source] - PRIORITY[b.source] || b.end - b.start - (a.end - a.start) || b.score - a.score);
  for (const entity of ordered) {
    if (chosen.some((k) => entity.start < k.end && entity.end > k.start)) continue;
    chosen.push(entity);
  }
  return chosen.sort((a, b) => a.start - b.start);
}

function fromPresidio(entity: PiiEntity, text: string): DetectedEntity | undefined {
  if (entity.type==='HOSPITAL' && genericProvider(entity.text))return undefined;
  if (entity.start < 0 || entity.end > text.length || entity.end <= entity.start) return undefined;
  if (text.slice(entity.start, entity.end) !== entity.text) {
    // Offsets must match exactly; a mismatch means chunking drifted, so re-anchor on the text.
    const index = text.indexOf(entity.text);
    if (index < 0) return undefined;
    entity = { ...entity, start: index, end: index + entity.text.length };
  }
  return { type: entity.type, text: entity.text, start: entity.start, end: entity.end, score: entity.score, source: 'presidio', family: familyOfType(entity.type) };
}

export class Redactor {
  private readonly options: { sidecar?: SidecarService; logger: FirewallLogger; timeoutMs?: number };
  constructor(
    options: { sidecar?: SidecarService; logger: FirewallLogger; timeoutMs?: number } = { logger: console },
  ) {
    this.options = options;
  }

  /** Redact several texts with one sidecar round-trip; results line up with `texts`. */
  async redactTexts(texts: string[], book: PseudonymBook, known: KnownTerms, lang: 'zh' | 'en' | 'auto' = 'auto'): Promise<RedactionResult[]> {
    const local = texts.map((text) => [...knownEntities(text, known), ...genomicEntities(text), ...birthDateEntities(text), ...regexEntities(text)]);
    const presidio: DetectedEntity[][] = texts.map(() => []);
    let degraded = !this.options.sidecar;
    if (this.options.sidecar && texts.some((t) => /[A-Za-z0-9\u4e00-\u9fff]{2,}/.test(t))) {
      try {
        const reply = await this.options.sidecar.call('pii.analyze', { texts, ...(lang !== 'auto' ? { lang } : {}), custom_medical_rules: known, threshold: 0.4 }, { timeoutMs: this.options.timeoutMs ?? 30_000 });
        reply.results.forEach((entry, i) => {
          for (const entity of entry.entities ?? []) {
            const mapped = fromPresidio(entity, texts[i]!);
            if (mapped) presidio[i]!.push(mapped);
          }
        });
      } catch (error) {
        degraded = true;
        this.options.logger.warn(`Presidio unavailable, redacting with local detectors only: ${error instanceof Error ? error.message : String(error)}`);
      }
    }
    return texts.map((text, i) => this.apply(text, selectEntities([...local[i]!, ...presidio[i]!]), book, degraded));
  }

  async redactText(text: string, book: PseudonymBook, known: KnownTerms, lang: 'zh' | 'en' | 'auto' = 'auto'): Promise<RedactionResult> {
    return (await this.redactTexts([text], book, known, lang))[0]!;
  }

  private apply(text: string, entities: DetectedEntity[], book: PseudonymBook, degraded: boolean): RedactionResult {
    const spans: RedactedSpan[] = [];
    const types = new Set<string>();
    let out = '';
    let cursor = 0;
    for (const entity of entities) {
      out += text.slice(cursor, entity.start);
      let placeholder: string;
      if (entity.family === 'GENOMIC') {
        const rows = entity.text.split('\n').length;
        placeholder = entity.type === 'GENOMIC_SEQUENCE' ? GENOMIC_NOTE.sequence : GENOMIC_NOTE.variants(rows);
      } else if (entity.family === 'AGE') {
        placeholder = (entity as DetectedEntity & { placeholder: string }).placeholder;
        book.alias(placeholder, entity.text);
      } else {
        placeholder = book.pseudonymFor(entity.family, entity.text);
      }
      out += placeholder;
      cursor = entity.end;
      spans.push({ placeholder, type: entity.type, family: entity.family, source: entity.source, score: entity.score });
      types.add(entity.type);
    }
    out += text.slice(cursor);
    return { redactedText: out, redacted: entities.length > 0, entityCount: entities.length, entityTypesDetected: [...types].sort(), spans, degraded };
  }
}

export { detectLanguage };
