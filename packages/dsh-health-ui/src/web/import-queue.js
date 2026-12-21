import {transferFile} from './transfer.js';
import {describeError} from './api.js';
import {t} from './language.js';

// A file handle belongs to the current unlocked profile and lives only in this
// frame. A completed item drops its File, keeping just a receipt for this batch.
export function importQueue(ctx) {
  const profileId = ctx.profileId;
  if(ctx.state.imports?.profileId===profileId)return ctx.state.imports;
  ctx.state.imports?.dispose();
  const observers=new Set();
  let stop=false, controller, processing=false;
  const current=()=>ctx.profileId===profileId && ctx.state.imports===queue;
  const notify=()=>{
    if(current())for(const fn of observers)fn();
  };
  const queue=ctx.state.imports={
    profileId, items:[],running:false,
    subscribe(fn){observers.add(fn);ctx.onCleanup(()=>observers.delete(fn));},
    dispose(){
      stop=true;observers.clear();queue.items.length=0;
      if(!processing)controller?.abort();
    },
    dismiss(item){
      if(!current() || queue.running)return;
      queue.items=queue.items.filter(i=>item ? i!==item : i.phase!=='done');
      notify();
    },
    cancel(){
      stop=true;
      if(!processing)controller?.abort();
      for(const item of queue.items)if(item.phase==='waiting')item.phase='cancelled';
      notify();
    },
    add(files,hint='auto',issues=[],replace){
      if(!current()||queue.running)return;
      const next=Array.from(files??[]).filter(visible).map(file=>({file,name:file.name,phase:'waiting',hint}));
      if(!next.length&&!issues.length)issues.push(t('未找到可添加的文件，请重新选择。','No readable files were found. Choose again.'));
      // Adding unrelated files must never lose the only handle for a retry.
      // Remove a failed row only when the user picked a real replacement.
      const pending=queue.items.filter(i=>i.phase!=='done' && (!next.length || i!==replace));
      const work=[...next,...issues.map(reason=>({phase:'error',reason}))];
      queue.items=[...work,...pending];
      void run(next);
    },
    retry(item){
      if(!item.file?.size||!current()||queue.running||!queue.items.includes(item)||!['error','cancelled'].includes(item.phase))return;
      item.phase='waiting';item.reason=undefined;item.result=undefined;
      void run([item]);
    },
  };
  async function run(work){
    stop=false;queue.running=true;queue.index=0;queue.total=work.length;
    let changed=false;
    try {
      for(const [index,item] of work.entries()) {
        queue.index=index+1;queue.total=work.length;
        if(stop||!current())break;
        if(item.phase!=='waiting')continue;
        controller=new AbortController();processing=false;
        try {
          const result=await transferFile(item.file,{
            profileId,hint:item.hint,signal:controller.signal,isCurrent:current,
            onProgress:({loaded,total,phase})=>{
              processing=phase==='importing';
              item.phase=phase;item.fraction=total?loaded/total:0;notify();
            },
          });
          if(!current())return;
          changed=true;
          item.result=result;
          if(result.job.status==='failed' && result.job.pipelineType!=='measurement_table')item.phase='error';
          else {item.phase='done';delete item.file;}
        }catch(e){
          item.phase=e.name==='AbortError'?'cancelled':'error';
          item.reason=describeError(e);
        }finally{processing=false;controller=undefined;}
        notify();
      }
    }finally{
      queue.running=false;notify();
      if(changed&&current()){
        try{await ctx.reloadStatus();}catch{ /* Receipts are independent of a summary refresh. */ }
        if(current() && !queue.running && ['overview','vault'].includes(ctx.state.view)
          && !document.querySelector('#lm-modal-root > *'))ctx.emit('data-changed');
      }
    }
  }
  return queue;
}

function visible(file) {
  return file && !file.name.startsWith('.') && !file.webkitRelativePath?.split('/').some(part=>part.startsWith('.')||part==='__MACOSX');
}

// Browser directories are delivered as batches. Read until an empty batch,
// never synthesise a path, and keep usable siblings if a member is unreadable.
export async function droppedFiles(dt,active=()=>true) {
  const files=[],issues=[];
  const items=Array.from(dt.items??[]).filter(i=>i.kind==='file').map(i=>({entry:i.webkitGetAsEntry?.(),file:i.getAsFile()}));
  if(!items.length)return {files:Array.from(dt.files??[]).filter(visible),issues};
  const visit=async e=>{
    if(!active()||e.name.startsWith('.')||e.name==='__MACOSX')return;
    try {
      if(e.isFile)files.push(await new Promise((ok,fail)=>e.file(ok,fail)));
      else if(e.isDirectory){
        const reader=e.createReader();
        while(active()){
          const group=await new Promise((ok,fail)=>reader.readEntries(ok,fail));
          if(!group.length)break;
          for(const child of group)await visit(child);
        }
      }
    }catch{issues.push(e.name+t(' 无法读取，请单独选择。',' could not be read. Select it separately.'));}
  };
  for(const {entry,file} of items){
    if(entry)await visit(entry);
    else if(visible(file))files.push(file);
  }
  return {files,issues};
}

