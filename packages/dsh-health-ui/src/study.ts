import {analyteByLoinc,wearableByMetricType} from '@lifemesh/dsh-health-core/util';
import type {StudyTask,LocalTableSelection} from '@lifemesh/dsh-health-core/contracts';
import {StudyStop} from '@lifemesh/dsh-health-core/contracts';
import type {HealthVaultService,StopCode} from '@lifemesh/dsh-health-core/contracts';
import {HttpError} from '@lifemesh/dsh-health-core/host';
import type {JsonRoute,JsonRouteRequest} from '@lifemesh/dsh-health-core/host';
import {requireLocalRequest} from '@lifemesh/dsh-health-core/host';

const message:Record<StopCode,string>={
  table_shape:'全表未找到可明确配对的日期列与数值列。请检查编码、表头、单位、时间和缺项。未运行计算。',
  invalid_plan:'当前版本不能执行此计划。',invalid_order:'计算步骤的顺序不正确。',invalid_range:'未能确定可用时间范围。',
  limit:'超过本机核对上限。请缩小时间范围，或移除不再使用的方法。',
  incompatible:'测量口径、时间精度或单位不同，不能按这份计划合并。',
  insufficient:'缺少合格记录、有效配对或变化，无法可靠计算。缺测不能当成零。',
  ambiguous:'检测方法、设备或来源不止一组。请先在「资料」分开核对。',
  unavailable:'未找到可验证的输入，或本机服务尚未就绪。请在「资料」核对导入和识别状态。',
  unverified:'来源或独立复核未通过，已停止。',expired:'计划或档案已变更，请重新打开。',
  conflict:'同一测量有冲突，已停止。请在本机核对原件。',permission:'请核对当前档案和本机密码后重试。',
};

/** Only signal availability of a local action to the trusted browser. Never touch the idle timer. */
export function studyPending(req:JsonRouteRequest,vault:HealthVaultService,profile?:string){
  if(!profile||!vault.isUnlocked()||!vault.studies)return;
  try{requireLocalRequest(req);return vault.studies.pending(profile)?.id}catch{return}
}

function labels(task:StudyTask,english=false){
  if(!('steps'in task))return {};
  return Object.fromEntries(task.steps.flatMap(s=>{
    if(s.op!=='input'||s.domain==='catalog'||s.domain==='slot')return [];
    const field=s.domain==='lab'?analyteByLoinc(s.key):wearableByMetricType(s.key);
    return field?[[s.key,english?field.en:field.zh]]:[];
  }));
}

export function studyRoute(vault:HealthVaultService):JsonRoute {
  return {
    path:'/api/lifemesh/ui/study',methods:['POST'],
    handler:async req=>{
      requireLocalRequest(req);
      const input=req.body as Record<string,unknown>|undefined;
      const desk=vault.studies;
      const profile=input?.profile_id,id=input?.id,action=input?.action;
      const epoch=vault.localSession;
      const ready=()=>epoch&&epoch===vault.localSession&&vault.isUnlocked()&&
        !vault.statusDetail().mnemonicChallengePending&&!vault.statusDetail().passphraseResetRequired&&profile===vault.getActiveProfileId();
      try{
        if(!desk||typeof profile!=='string'||!profile||!input||!ready())throw new StudyStop('permission');
        const allowed=['profile_id','action','id',...(action==='run'?['passphrase','bindings']:action==='columns'?['slot','sourceId']:[])];
        if(Object.keys(input).some(k=>!allowed.includes(k)))throw new StudyStop('invalid_plan');
        if(action==='methods')return {methods:desk.methods(profile).map(m=>({...m,labels:labels(m.task),labelsEn:labels(m.task,true)}))};
        if(typeof id!=='string'||!id||id.length>64)throw new StudyStop('expired');
        switch(action){
          case 'review': {
            const preview=desk.pending(profile);
            if(preview?.id!==id)throw new StudyStop('expired');
            return {preview,labels:labels(preview.task),labelsEn:labels(preview.task,true),...desk.sources(profile,id)};
          }
          case 'columns':{
            if(typeof input.slot!=='string'||typeof input.sourceId!=='string')throw new StudyStop('invalid_plan');
            return desk.columns(profile,id,input.slot,input.sourceId);
          }
          case 'run':{
            if(typeof input.passphrase!=='string')throw new StudyStop('permission');
            const result=await desk.run(profile,id,input.passphrase,input.bindings as LocalTableSelection[]|undefined);
            if(!ready())throw new StudyStop('expired');
            return {result};
          }
          case 'dismiss':desk.dismiss(profile,id);break;
          case 'save':desk.retain(profile,id);break;
          case 'reuse':desk.reuse(profile,id);break;
          case 'forget':desk.forget(profile,id);break;
          default:throw new StudyStop('invalid_plan');
        }
        return {pending:desk.pending(profile)?.id};
      }catch(e){
        const code=e instanceof StudyStop?e.code:'unavailable';
        throw new HttpError(code==='permission'?403:409,message[code],'study_'+code);
      }
    },
  };
}

