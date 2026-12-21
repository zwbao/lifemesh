/**
 * Session-scoped pseudonym book (docs/02 §1.2 rule 2): the only place where a
 * placeholder and the text it stands for are linked. Lives in RAM, is never
 * serialised, and is cleared when the session ends or the vault locks.
 */

export type PseudonymFamily = 'PATIENT' | 'DOCTOR' | 'PERSON' | 'ID' | 'CONTACT' | 'ADDR' | 'HOSPITAL' | 'MRN';

/** `[PATIENT_01]`, `[ADDR_03]` … (the birth-date form `[AGE_43_YRS]` is handled separately). */
export const PLACEHOLDER_RE = /\[(?:PATIENT|DOCTOR|PERSON|ID|CONTACT|ADDR|HOSPITAL|MRN)_\d{2,}\]|\[AGE_\d{1,3}_YRS\]/g;

function isPlaceholder(text: string): boolean {
  return /^\[(?:(?:PATIENT|DOCTOR|PERSON|ID|CONTACT|ADDR|HOSPITAL|MRN)_\d{2,}|AGE_\d{1,3}_YRS)\]$/.test(text);
}

export class PseudonymBook {
  private originals = new Map<string, string>();
  private placeholders = new Map<string, string>();
  private readonly counters = new Map<PseudonymFamily, number>();
  private live = true;

  readonly sessionId: string;

  constructor(sessionId: string) {
    this.sessionId = sessionId;
  }

  /** The placeholder standing for `original`, minted on first sight so the same text always maps the same way in a session. */
  pseudonymFor(family: PseudonymFamily, original: string): string {
    this.assertLive();
    const key = `${family}\u0000${original}`;
    const existing = this.originals.get(key);
    if (existing) return existing;
    const count = (this.counters.get(family) ?? 0) + 1;
    this.counters.set(family, count);
    const placeholder = `[${family}_${String(count).padStart(2, '0')}]`;
    this.originals.set(key, placeholder);
    this.placeholders.set(placeholder, original);
    return placeholder;
  }

  /** Register a caller-chosen placeholder (the generalised birth-date form). */
  alias(placeholder: string, original: string): void {
    this.assertLive();
    if (!isPlaceholder(placeholder) || this.placeholders.has(placeholder)) return;
    this.placeholders.set(placeholder, original);
  }

  originalFor(placeholder: string): string | undefined {
    return this.live ? this.placeholders.get(placeholder) : undefined;
  }

  /** Every placeholder of this book, longest first, for restore passes. */
  tokens(): string[] {
    if (!this.live) return [];
    return [...this.placeholders.keys()].sort((a, b) => b.length - a.length);
  }

  get size(): number {
    return this.live ? this.placeholders.size : 0;
  }

  /** Restore every placeholder in `text`; unknown placeholders stay as written. */
  restore(text: string): string {
    if (!this.live || !text.includes('[')) return text;
    return text.replace(PLACEHOLDER_RE, (token) => this.placeholders.get(token) ?? token);
  }

  /**
   * Drop the mapping. JavaScript strings cannot be zeroed in place; the maps
   * are overwritten with filler first so no reference to the originals remains.
   */
  zeroize(): void {
    if (!this.live) return;
    const filler = '\u0000'.repeat(16);
    for (const key of [...this.originals.keys()]) this.originals.set(key, filler);
    for (const key of [...this.placeholders.keys()]) this.placeholders.set(key, filler);
    this.originals = new Map();
    this.placeholders = new Map();
    this.counters.clear();
    this.live = false;
  }

  private assertLive(): void {
    if (!this.live) throw new Error('pseudonym book was zeroed');
  }
}

/** Books per session. Never persisted. */
export class PseudonymLibrary {
  private readonly books = new Map<string, PseudonymBook>();

  book(sessionId: string): PseudonymBook {
    let book = this.books.get(sessionId);
    if (!book) {
      book = new PseudonymBook(sessionId);
      this.books.set(sessionId, book);
    }
    return book;
  }

  purge(sessionId: string): void {
    const existing = this.books.get(sessionId);
    if (existing) {
      existing.zeroize();
      this.books.delete(sessionId);
    }
  }

  /** Vault locked / plugin disposed: overwrite and drop every book. */
  zeroizeAll(): void {
    for (const id of [...this.books.keys()]) this.purge(id);
  }

  get activeSessionMaps(): number {
    return this.books.size;
  }
}
