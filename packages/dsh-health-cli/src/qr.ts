/**
 * Terminal QR codes for SMART Health Links, drawn with the same generator the web app vendors
 * (packages/dsh-health-ui/src/web/vendor/qrcode-generator — qrcode-generator, MIT, Kazuhiko Arashi).
 * Two terminal rows are drawn per character cell with the half-block trick, in explicit black/white so the
 * code scans on light and dark terminal themes alike.
 */
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';

interface QrModel {
  addData(data: string): void;
  make(): void;
  getModuleCount(): number;
  isDark(row: number, col: number): boolean;
}

type QrFactory = (typeNumber: number, errorCorrectionLevel: 'L' | 'M' | 'Q' | 'H') => QrModel;

let cached: QrFactory | undefined;

function load(): QrFactory {
  if (cached) return cached;
  const require = createRequire(import.meta.url);
  const file = require.resolve('@lifemesh/dsh-health-ui/web/vendor/qrcode-generator/qrcode.js');
  // The generator is a browser-style script that defines `var qrcode = …`; evaluate it in a function scope
  // and return that function (the UMD footer at the end of the file does nothing under ESM).
  const factory = new Function(`${readFileSync(file, 'utf8')}\nreturn qrcode;`)() as QrFactory;
  cached = factory;
  return factory;
}

/** The QR code for `text` as terminal lines (ANSI colours, half-block cells, a two-module quiet zone). */
export function qrLines(text: string): string[] {
  const qr = load()(0, 'M');
  qr.addData(text);
  qr.make();
  const n = qr.getModuleCount();
  const quiet = 2;
  const size = n + quiet * 2;
  const dark = (row: number, col: number): boolean => row >= quiet && col >= quiet && row < quiet + n && col < quiet + n && qr.isDark(row - quiet, col - quiet);
  const lines: string[] = [];
  for (let row = 0; row < size; row += 2) {
    let line = '';
    for (let col = 0; col < size; col += 1) {
      const top = dark(row, col);
      const bottom = row + 1 < size && dark(row + 1, col);
      line += top ? (bottom ? '\x1b[40m ' : '\x1b[47m\x1b[30m▀') : bottom ? '\x1b[40m\x1b[37m▀' : '\x1b[47m ';
    }
    lines.push(`${line}\x1b[0m`);
  }
  return lines;
}
