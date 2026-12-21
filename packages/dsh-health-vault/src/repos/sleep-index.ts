/** Private SQLCipher cache. A missing entry for any committed source
 * invalidates the combined query. Never silently fall back to a file read. */
import { createHash } from 'node:crypto';
import { deflateRawSync, inflateRawSync } from 'node:zlib';
import type { RecordedSleepInterval } from '@lifemesh/dsh-health-core/contracts';
import type { VaultDatabase } from '../database.ts';

const maxBytes=48*1024*1024;
const available=(db:VaultDatabase)=>!!db.prepare(
  "SELECT 1 FROM sqlite_master WHERE type='table' AND name='lm_sleep_v1'").get();

export function writeSleepIndex(db:VaultDatabase,profileId:string,blobId:string,rows:RecordedSleepInterval[]) {
  const owner=db.prepare("SELECT 1 FROM raw_blob_manifests WHERE profile_id=? AND blob_id=? AND category='wearable_export'").get(profileId,blobId);
  if (!owner || rows.length>500000) throw new Error('睡眠索引超出范围。');
  // Only equality is used. No file paths, device labels or XML in the index.
  const sources=new Map<string,number>();
  const intervals=rows.map(r=>{
    if (!sources.has(r.source)) sources.set(r.source,sources.size);
    return [r.start,r.end,sources.get(r.source),Number(r.staged)];
  });
  const labels=[...sources.keys()].map(name=>createHash('sha256').update(profileId).update('\0').update(name).digest('hex'));
  const raw=Buffer.from(JSON.stringify({intervals,labels}));
  if (raw.length>maxBytes) throw new Error('睡眠索引过大。');
  const data=deflateRawSync(raw,{level:1});
  db.exec(`CREATE TABLE IF NOT EXISTS lm_sleep_v1 (
    blob_id TEXT PRIMARY KEY REFERENCES raw_blob_manifests(blob_id) ON DELETE CASCADE,
    profile_id TEXT NOT NULL REFERENCES profiles(profile_id) ON DELETE CASCADE,
    count INTEGER NOT NULL, data BLOB NOT NULL
  )`);
  db.prepare('INSERT OR REPLACE INTO lm_sleep_v1(blob_id,profile_id,count,data) VALUES(?,?,?,?)')
    .run(blobId,profileId,rows.length,data);
}

export function hasSleepIndex(db:VaultDatabase,profileId:string,blobId:string) {
  return available(db) && !!db.prepare('SELECT 1 FROM lm_sleep_v1 WHERE profile_id=? AND blob_id=?').get(profileId,blobId);
}

export function readSleepIndex(db:VaultDatabase,profileId:string,blobId:string) {
  if(!available(db))return;
  const stored=db.prepare('SELECT count,data FROM lm_sleep_v1 WHERE profile_id=? AND blob_id=?')
    .get(profileId,blobId) as {count:number;data:Uint8Array}|undefined;
  if (!stored) return;
  const {intervals,labels}=JSON.parse(inflateRawSync(stored.data,{maxOutputLength:maxBytes}).toString('utf8')) as {
    intervals:[number,number,number,number][];labels:string[];
  };
  if(intervals.length!==stored.count || intervals.length>500000)throw new Error('无效的睡眠索引。');
  return intervals.map(([start,end,ref,staged])=>{
    const source=labels[ref];
    if(!source || !Number.isSafeInteger(start) || !Number.isSafeInteger(end) ||
       start>=end || (staged!==0 && staged!==1))throw new Error('无效的睡眠区间。');
    return {start,end,source,staged:!!staged};
  });
}
