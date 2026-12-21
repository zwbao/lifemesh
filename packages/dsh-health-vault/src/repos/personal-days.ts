import type { PersonalSheet, PersonalChange } from '@lifemesh/dsh-health-core/contracts';
import { personalChange, uuidv7 } from '@lifemesh/dsh-health-core/util';
import type { VaultDatabase } from '../database.ts';

const format='lifemesh.personal-days.v1' as const;
type SheetRow={id:string;version:number;labels:string;days:string};
const header=(row:SheetRow)=>({format,id:row.id,version:row.version,labels:JSON.parse(row.labels) as string[]});
const exists=(db:VaultDatabase)=>!!db.prepare(
  "SELECT 1 FROM sqlite_master WHERE type='table' AND name='lm_personal_days'").get();

export function list(db:VaultDatabase,profileId:string) {
  if (!exists(db))return [];
  const found=db.prepare('SELECT id,version,labels FROM lm_personal_days WHERE profile_id=? ORDER BY id DESC').all(profileId);
  return (found as SheetRow[]).map(header);
}

export function read(db:VaultDatabase,profileId:string,id:string):PersonalSheet|undefined {
  if (!exists(db))return;
  const record=db.prepare('SELECT id,version,labels,days FROM lm_personal_days WHERE profile_id=? AND id=?')
    .get(profileId,id) as SheetRow|undefined;
  if (record)return {...header(record),days:JSON.parse(record.days)};
}

/** A local-only namespace in SQLCipher. Optimistic versions protect users
 * working in a web window and a desktop window at the same time. */
export function change(db:VaultDatabase,profileId:string,input:PersonalChange) {
  const r=personalChange.parse(input);
  if (r.kind==='create') {
    db.exec(`CREATE TABLE IF NOT EXISTS lm_personal_days (
      id TEXT PRIMARY KEY, profile_id TEXT NOT NULL REFERENCES profiles(profile_id) ON DELETE CASCADE,
      version INTEGER NOT NULL, labels TEXT NOT NULL, days TEXT NOT NULL
    )`);
    const id=uuidv7();
    db.prepare('INSERT INTO lm_personal_days(id,profile_id,version,labels,days) VALUES(?,?,1,?,?)')
      .run(id,profileId,JSON.stringify(r.labels),'{}');
    return read(db,profileId,id);
  }
  const old=read(db,profileId,r.id);
  if (!old || old.version!==r.version)throw new Error('记录已更新或不存在。');
  if (r.kind==='extend') {
    const merged=personalChange.parse({kind:'create',labels:[...old.labels,...r.labels]});
    if(merged.kind!=='create')throw new Error('无效的记录表。');
    old.labels=merged.labels;
    for(const values of Object.values(old.days)) for(const _label of r.labels) values.push(null);
  }
  if (r.kind==='save') {
    if (r.values.length!==old.labels.length)throw new Error('列数不符。');
    old.days[r.day]=r.values;
    if (Object.keys(old.days).length>10000)throw new Error('请分为多个记录表。');
  }
  if (r.kind==='remove') delete old.days[r.day];
  const where=' WHERE profile_id=? AND id=? AND version=?';
  const args=[profileId,r.id,r.version];
  const result=r.kind==='delete'?db.prepare('DELETE FROM lm_personal_days'+where).run(...args):
    db.prepare('UPDATE lm_personal_days SET days=?,labels=?,version=version+1'+where).run(JSON.stringify(old.days),JSON.stringify(old.labels),...args);
  if (result.changes!==1)throw new Error('记录已更新，请重新打开。');
  if (r.kind!=='delete')return read(db,profileId,r.id);
}
