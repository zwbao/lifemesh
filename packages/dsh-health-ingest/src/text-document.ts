import type { OcrBlock } from '@lifemesh/dsh-health-core/contracts';

// A preview never reads a partial byte stream. The smaller parsing budget also
// limits the number of lines that can become individual review candidates.
export const MAX_TEXT_BYTES = 4 * 1024 * 1024;
const PAGE_UNITS = 8192;
const MAX_PARSE_UNITS = 256 * 1024;
const MAX_PARSE_LINES = 4096;

export interface TextMetadata {
  bytes: number;
  encoding?: 'utf-8' | 'utf-16le' | 'utf-16be';
  pages?: number;
  characters?: number;
}

export function decodeDocument(bytes: Uint8Array) {
  if (bytes.length > MAX_TEXT_BYTES) return;
  const encoding = bytes[0] === 0xff && bytes[1] === 0xfe ? 'utf-16le' as const
    : bytes[0] === 0xfe && bytes[1] === 0xff ? 'utf-16be' as const : 'utf-8' as const;
  let text: string;
  try {
    // Choose UTF-16 only from its BOM. Guessing a fallback after a UTF-8
    // error could silently change a value, a unit or a patient's name.
    text = new TextDecoder(encoding, { fatal: true }).decode(bytes);
  } catch {
    return;
  }
  if (/[\u0000-\u0008\u000b\u000e-\u001f\u007f-\u009f]/u.test(text)) return;
  const chunks: Array<{ text: string; firstCharacter: number; lastCharacter: number }> = [];
  let characters = 0;
  for (let start = 0; start < text.length;) {
    let end = Math.min(start + PAGE_UNITS, text.length);
    if (end < text.length) {
      // Keep CRLF and supplementary characters intact. Prefer whole lines.
      if (/[\ud800-\udbff]/.test(text[end - 1]!) || (text[end - 1] === '\r' && text[end] === '\n')) end--;
      const span = text.slice(start, end);
      const newline = Math.max(span.lastIndexOf('\n'), span.lastIndexOf('\r'));
      if (newline >= 0) end = start + newline + 1;
    }
    const chunk = text.slice(start, end);
    const firstCharacter = characters + 1;
    for (const _ of chunk) characters++;
    chunks.push({ text: chunk, firstCharacter, lastCharacter: characters });
    start = end;
  }
  return { text, chunks, metadata: { bytes: bytes.length, encoding, pages: chunks.length, characters } };
}

export function extractionInput(document: NonNullable<ReturnType<typeof decodeDocument>>) {
  if (document.text.length > MAX_PARSE_UNITS) return;
  const text = document.text.replace(/\r\n?/g, '\n');
  if (text.split('\n', MAX_PARSE_LINES + 1).length > MAX_PARSE_LINES) return;
  const blocks = document.chunks.map((chunk, index): OcrBlock => {
    // Never interpret the tail or head of a line split by the viewer as a
    // complete observation. Such lines already exceed the inline parser limit.
    let body = chunk.text.replace(/\r\n?/g, '\n');
    if (index > 0 && !/[\r\n]$/.test(document.chunks[index - 1]!.text)) body = body.replace(/^[^\n]*/, '');
    if (index + 1 < document.chunks.length && !body.endsWith('\n')) body = body.slice(0, body.lastIndexOf('\n') + 1);
    return { page: index + 1, text: body, kind: 'text', bbox: [0, 0, 0, 0] };
  });
  return { text, blocks, tables: [] };
}
