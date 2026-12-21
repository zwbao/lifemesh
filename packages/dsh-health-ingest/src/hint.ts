/**
 * Input classification (docs/05 `hintType`) and a small ZIP reader for
 * Apple Health `export.zip` — enough to list entries and inflate one, with
 * no dependency and no plaintext on disk.
 */
import { Readable } from 'node:stream';
import { crc32, createInflateRaw, inflateRawSync } from 'node:zlib';
import type { IngestHintType } from '@lifemesh/dsh-health-core/contracts';

const IMAGE_MAGICS: Array<[string, IngestHintType]> = [
  ['89504e47', 'image'], // PNG
  ['ffd8ff', 'image'], // JPEG
];

function hex(bytes: Uint8Array, n: number): string {
  return Buffer.from(bytes.subarray(0, n)).toString('hex');
}

export function detectHintType(filePath: string, peek: Uint8Array = new Uint8Array(0)): IngestHintType {
  const lower = filePath.toLowerCase();
  const head = hex(peek, 16);
  if (peek.length >= 4 && peek[0] === 0x25 && peek[1] === 0x50 && peek[2] === 0x44 && peek[3] === 0x46) return 'pdf';
  if (IMAGE_MAGICS.some(([m]) => head.startsWith(m))) return 'image';
  if (head.startsWith('66747970')) return 'image'; // HEIC/HEIF ftyp
  if (peek.length > 11 && Buffer.from(peek.subarray(4, 8)).toString('latin1') === 'ftyp') return 'image';
  if (lower.endsWith('.vcf') || lower.endsWith('.vcf.gz') || lower.endsWith('.bcf') || lower.endsWith('.gvcf')) return 'vcf';
  if (lower.endsWith('.cram')) return 'cram';
  if (/\.(fq|fastq)(\.gz)?$/.test(lower)) return 'fastq';
  if (lower.endsWith('.h5ad')) return 'h5ad';
  if (lower.endsWith('.mzml') || lower.endsWith('.mzxml') || lower.endsWith('.raw')) return 'mzml';
  if (/(apple|health|export).*\.zip$/i.test(lower)) return 'apple_health';
  if (/\.(csv|tsv|txt)$/i.test(lower)) {
    const head8k = Buffer.from(peek.subarray(0, 8192)).toString('utf8').toLowerCase();
    if (/heart.?rate|hrv|steps?|spo2|sleep|glucose|cgm|active energy|心率|步数|血氧|睡眠/.test(head8k)) return 'wearable';
    if (head8k.startsWith('"<record') || /<record type=/i.test(head8k)) return 'apple_health';
  }
  if (/\.(csv|tsv)$/i.test(lower)) return 'measurement_table';
  if (lower.endsWith('.xml') && /<HealthData(?:\s|>)|<!DOCTYPE\s+HealthData\b|<Record\s+[^>]*\btype="HK/i.test(Buffer.from(peek).toString('utf8'))) return 'apple_health';
  if (head.startsWith('504b0304') || head.startsWith('504b0506')) {
    return /apple|health|export/i.test(lower) ? 'apple_health' : 'auto';
  }
  return 'auto';
}

export interface ZipEntry {
  name: string;
  compressedSize: number;
  uncompressedSize: number;
  method: number;
  localHeaderOffset: number;
  crc32?: number;
}

/** Parse the central directory of a ZIP buffer (entries only; data is inflated on demand). */
export function listZipEntries(bytes: Uint8Array): ZipEntry[] {
  const view = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  // Locate the end-of-central-directory record (no comment assumed beyond 64 KiB).
  const tail = Math.max(0, view.length - 65_557);
  let eocd = -1;
  for (let i = view.length - 22; i >= tail; i--) {
    if (view.readUInt32LE(i) === 0x06054b50) {
      eocd = i;
      break;
    }
  }
  if (eocd < 0) throw new Error('not a ZIP archive (no end-of-central-directory record)');
  const count = view.readUInt16LE(eocd + 10);
  let offset = view.readUInt32LE(eocd + 16);
  const entries: ZipEntry[] = [];
  for (let i = 0; i < count; i++) {
    if (view.readUInt32LE(offset) !== 0x02014b50) break;
    const method = view.readUInt16LE(offset + 10);
    const compressedSize = view.readUInt32LE(offset + 20);
    const uncompressedSize = view.readUInt32LE(offset + 24);
    const nameLength = view.readUInt16LE(offset + 28);
    const extraLength = view.readUInt16LE(offset + 30);
    const commentLength = view.readUInt16LE(offset + 32);
    const localHeaderOffset = view.readUInt32LE(offset + 42);
    const name = view.subarray(offset + 46, offset + 46 + nameLength).toString('utf8');
    entries.push({ name, compressedSize, uncompressedSize, method, localHeaderOffset, crc32: view.readUInt32LE(offset + 16) });
    offset += 46 + nameLength + extraLength + commentLength;
  }
  return entries;
}

function zipPayload(bytes: Uint8Array, entry: ZipEntry) {
  const view = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const offset = entry.localHeaderOffset;
  if (view.readUInt32LE(offset) !== 0x04034b50) throw new Error('corrupt ZIP local header');
  const nameLength = view.readUInt16LE(offset + 26);
  const extraLength = view.readUInt16LE(offset + 28);
  const start = offset + 30 + nameLength + extraLength;
  if ((view.readUInt16LE(offset + 6) & 1) || view.readUInt16LE(offset + 8) !== entry.method ||
      start + entry.compressedSize > view.length || entry.uncompressedSize === 0xffffffff ||
      view.subarray(offset + 30, offset + 30 + nameLength).toString('utf8') !== entry.name) {
    throw new Error('无法读取压缩包，请解压后直接选择 export.xml。');
  }
  return view.subarray(start, start + entry.compressedSize);
}

/** Inflate one entry (stored or deflate). */
export function readZipEntry(bytes: Uint8Array, entry: ZipEntry): Buffer {
  const data = zipPayload(bytes, entry);
  if (entry.method === 0) return Buffer.from(data);
  if (entry.method === 8) return inflateRawSync(data);
  throw new Error(`unsupported ZIP compression method ${entry.method}`);
}

/** Reuse the same central-directory lookup. Stream the selected entry only,
 * without extracting any path. Validate its length and CRC before commit. */
export async function* streamZipEntry(bytes: Uint8Array, entry: ZipEntry, check: () => void) {
  if (entry.method !== 0 && entry.method !== 8) throw new Error('请解压后直接选择 export.xml。');
  const data = zipPayload(bytes, entry);
  function* blocks() {
    const size = 64 * 1024;
    for (let offset = 0; offset < data.length; offset += size) yield data.subarray(offset, offset + size);
  }
  const chunks = entry.method === 0 ? blocks() : Readable.from(blocks(), { objectMode: false })
    .pipe(createInflateRaw({ chunkSize: 128 * 1024 }));
  let length = 0, checksum = 0;
  for await (const chunk of chunks) {
    check();
    length += chunk.length;
    if (length > entry.uncompressedSize) throw new Error('压缩包记录的文件长度有误。');
    checksum = crc32(chunk, checksum);
    yield chunk as Uint8Array;
  }
  if (length !== entry.uncompressedSize || checksum !== entry.crc32) {
    throw new Error('压缩包内容未通过校验，请重新导出。');
  }
}
