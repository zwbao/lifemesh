/** Row ↔ record helpers shared by the repositories. */
export const now = (): string => new Date().toISOString();

/** SQLite stores booleans as 0/1. */
export const toBool = (value: unknown): boolean => value === 1 || value === true || value === '1';
export const toInt = (value: boolean | undefined): number | undefined => (value === undefined ? undefined : value ? 1 : 0);

export function parseJson<T = Record<string, unknown>>(text: string | null | undefined): T | undefined {
  if (text === null || text === undefined || text === '') return undefined;
  return JSON.parse(text) as T;
}

export function toJson(value: unknown): string | undefined {
  return value === undefined ? undefined : JSON.stringify(value);
}

/** SQLite row with snake_case columns, before mapping to a record. */
export type Row = Record<string, unknown>;
