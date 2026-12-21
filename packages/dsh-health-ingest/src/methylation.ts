/** A CpG/Beta matrix is a data set, not a time series of clinical results.
 * Keep the complete original under its file key. Exact lookup scans the
 * bounded local CSV on demand and never writes a second plaintext copy. */
import { parse } from 'csv-parse/sync';

export const METHYLATION_FORMAT = 'CPG_BETA_CSV';
export const MAX_METHYLATION_BYTES = 32 * 1024 * 1024;
export const PROBE_ID = /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,95}$/;

export function isMethylationTable(head: Buffer): boolean {
  return /^\uFEFF?\s*"?CpG_site"?[ ]*[,\t][ ]*"?Beta_value"?[ \t]*\r?(?:\n|$)/i.test(head.subarray(0, 1024).toString('utf8'));
}

export function readBetaTable(bytes: Uint8Array, site?: string): { count: number; beta?: number } {
  if (bytes.byteLength > MAX_METHYLATION_BYTES) throw new Error('甲基化表格超过 32 MiB 上限。');
  const text = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  const sites = new Set<string>();
  let beta: number | undefined;
  try {
    parse(text, {
      delimiter: text.slice(0, 1024).split('\n', 1)[0]!.includes('\t') ? '\t' : ',',
      trim: true, skip_empty_lines: true, max_record_size: 512,
      on_record(row: string[], info: { records: number }) {
        const [id, raw] = row;
        if (info.records === 1) {
          if (row.length !== 2 || id?.toLowerCase() !== 'cpg_site' || raw?.toLowerCase() !== 'beta_value') throw new Error();
        } else {
          if (row.length !== 2 || !id || !PROBE_ID.test(id) || sites.has(id) || sites.size >= 1_000_000) throw new Error();
          if (!raw || !/^(?:\d+(?:\.\d*)?|\.\d+)(?:e[-+]?\d+)?$/i.test(raw)) throw new Error();
          const value = Number(raw);
          if (!Number.isFinite(value) || value < 0 || value > 1) throw new Error();
          sites.add(id);
          if (site === id) beta = value;
        }
        return null;
      },
    });
    if (!sites.size) throw new Error();
  } catch {
    throw new Error('请核对 CpG_site 和 Beta_value 两列。位点须唯一，数值须在 0 到 1 之间，最多 100 万行。');
  }
  return { count: sites.size, ...(beta === undefined ? {} : { beta }) };
}
