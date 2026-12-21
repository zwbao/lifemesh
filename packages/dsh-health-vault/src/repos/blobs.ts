/** `raw_blob_manifests` — the catalogue of every encrypted file in `blobs/`. */
import type { BlobCategory, BlobRecord, BackupTier } from '@lifemesh/dsh-health-core/contracts';
import { newBlobId } from '@lifemesh/dsh-health-core/util';
import type { VaultDatabase } from '../database.ts';
import { now, type Row } from './helpers.ts';

export type BlobInsert = Omit<BlobRecord, 'blobId' | 'createdAt'>;

const COLUMNS = 'blob_id, profile_id, original_filename, mime_type, category, plaintext_sha256, plaintext_size_bytes, encrypted_rel_path, chunk_size_bytes, total_chunks, cipher_suite, paired_index_blob_id, backup_tier, created_at';

function toBlob(row: Row): BlobRecord {
  return {
    blobId: row.blob_id as string,
    profileId: row.profile_id as string,
    originalFilename: row.original_filename as string,
    mimeType: row.mime_type as string,
    category: row.category as BlobCategory,
    plaintextSha256: row.plaintext_sha256 as string,
    plaintextSizeBytes: row.plaintext_size_bytes as number,
    encryptedRelPath: row.encrypted_rel_path as string,
    chunkSizeBytes: row.chunk_size_bytes as number,
    totalChunks: row.total_chunks as number,
    cipherSuite: row.cipher_suite as string,
    ...(row.paired_index_blob_id ? { pairedIndexBlobId: row.paired_index_blob_id as string } : {}),
    backupTier: row.backup_tier as BackupTier,
    createdAt: row.created_at as string,
  };
}

export function insertBlobManifest(db: VaultDatabase, input: BlobInsert, blobId = newBlobId()): BlobRecord {
  db.prepare(`INSERT INTO raw_blob_manifests (${COLUMNS}) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(
    blobId,
    input.profileId,
    input.originalFilename,
    input.mimeType,
    input.category,
    input.plaintextSha256,
    input.plaintextSizeBytes,
    input.encryptedRelPath,
    input.chunkSizeBytes,
    input.totalChunks,
    input.cipherSuite ?? 'XChaCha20-Poly1305',
    input.pairedIndexBlobId ?? null,
    input.backupTier ?? 'cloud_auto',
    now(),
  );
  return getBlobManifest(db, blobId)!;
}

export function getBlobManifest(db: VaultDatabase, blobId: string): BlobRecord | undefined {
  const row = db.prepare(`SELECT ${COLUMNS} FROM raw_blob_manifests WHERE blob_id = ?`).get(blobId) as Row | undefined;
  return row ? toBlob(row) : undefined;
}

/** File-level dedup (docs/01 §5.2): the same bytes ingested twice map to the same blob. */
export function findBlobBySha256(db: VaultDatabase, profileId: string, plaintextSha256: string): BlobRecord | undefined {
  const row = db.prepare(`SELECT ${COLUMNS} FROM raw_blob_manifests WHERE profile_id = ? AND plaintext_sha256 = ? ORDER BY created_at ASC LIMIT 1`).get(profileId, plaintextSha256.toLowerCase()) as Row | undefined;
  return row ? toBlob(row) : undefined;
}

export function listBlobs(db: VaultDatabase, profileId: string, category?: BlobCategory): BlobRecord[] {
  const rows = (
    category
      ? db.prepare(`SELECT ${COLUMNS} FROM raw_blob_manifests WHERE profile_id = ? AND category = ? ORDER BY created_at DESC`).all(profileId, category)
      : db.prepare(`SELECT ${COLUMNS} FROM raw_blob_manifests WHERE profile_id = ? ORDER BY created_at DESC`).all(profileId)
  ) as Row[];
  return rows.map(toBlob);
}

export function updateBlobBackupTier(db: VaultDatabase, blobId: string, tier: BackupTier): void {
  db.prepare('UPDATE raw_blob_manifests SET backup_tier = ? WHERE blob_id = ?').run(tier, blobId);
}

export function deleteBlobManifest(db: VaultDatabase, blobId: string): void {
  db.prepare('DELETE FROM raw_blob_manifests WHERE blob_id = ?').run(blobId);
}
