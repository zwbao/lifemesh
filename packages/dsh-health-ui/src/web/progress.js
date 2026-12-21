import {api,query} from './api.js';
import {t} from './language.js';
import {fmt} from './ui.js';

export const variants=d=>/^(?:VCF(?:\.GZ)?|BCF|23ANDME|PLINK)$/i.test(d.format??d.rawFileFormat);
const working=d=>variants(d)&&['pending','indexing'].includes(d.indexedStatus);
export function progressLabel(d){
  const count=d.variantRecords??d.qcMetrics?.indexed_into_tiledb;
  if(variants(d) && d.indexedStatus==='ready'){
    return Number.isSafeInteger(count) && count>=0
      ? t('可查询 ','Ready · ')+fmt.int(count)+t(' 条变异记录',' variant records')
      : t('可按位置查询','Search by position');
  }
  if(d.indexedStatus==='ready'&&(d.format??d.rawFileFormat)==='CPG_BETA_CSV')return t('可查询甲基化位点','Methylation sites available');
  if(working(d))return t('已保存，正在整理变异记录','Saved. Processing variants…');
  return t('原件已保存，暂无法查询','Original kept. Queries unavailable.');
}

/** Refresh just the processing rows, never the question or a user's edits.
 * No calls to a model, and the server marks reads as passive. */
export function watchProcessing(ctx,datasets,redraw) {
  const id=ctx.profileId;
  const pending=new Set(datasets.filter(working).map(d=>d.datasetId));
  if(!pending.size)return;
  let timer,running=false,disposed=false,delay=800;
  const current=()=>!disposed && ctx.profileId===id && pending.size>0;
  const schedule=()=>{if(current()&&!document.hidden)timer=setTimeout(tick,delay);};
  async function tick(){
    if(running||!current()||document.hidden)return;
    running=true;
    try {
      const r=await api.get(query('/ui/omics',{profile_id:id,progress:1}));
      if(current() && r.profileId===id){
        const updates=r.datasets.filter(d=>pending.has(d.datasetId)&&!working(d));
        if(updates.length){
          for(const item of updates){
            pending.delete(item.datasetId);
            const found=datasets.find(d=>d.datasetId===item.datasetId);
            if(found)Object.assign(found,item);
          }
          redraw(updates);
        }
      }
    }catch(e){
      if([401,403,409,423].includes(e.status))disposed=true;
    }finally{
      running=false;delay=Math.min(delay*1.6,15000);schedule();
    }
  }
  const resume=()=>{clearTimeout(timer);if(!document.hidden)void tick();};
  document.addEventListener('visibilitychange',resume);
  ctx.onCleanup(()=>{disposed=true;clearTimeout(timer);document.removeEventListener('visibilitychange',resume);});
  schedule();
}

