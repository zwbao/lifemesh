import { brief } from './brief.js';
import { api, query } from '../api.js';
import { button, h } from '../ui.js';
import { errorNotice, ingestPanel } from './common.js';
import { t } from '../language.js';

export const WEARABLE_LABEL = {
  heart_rate: t('心率','Heart rate'),
  resting_hr: t('静息心率','Resting heart rate'),
  hrv_rmssd: t('HRV (rMSSD)','HRV (rMSSD)'),
  hrv_sdnn: t('HRV (SDNN)','HRV (SDNN)'),
  spo2: t('血氧','Blood oxygen'),
  respiratory_rate: t('呼吸率','Respiratory rate'),
  skin_temp_delta: t('皮温变化','Skin temperature change'),
  blood_glucose_cgm: t('连续血糖','Continuous glucose'),
  bp_systolic: t('收缩压','Systolic blood pressure'),
  bp_diastolic: t('舒张压','Diastolic blood pressure'),
  steps: t('步数','Steps'),
  active_kcal: t('活动能量','Active energy'),
  sleep_stage_deep_min: t('深睡时长','Deep sleep'),
  sleep_stage_rem_min: t('REM 时长','REM sleep'),
  sleep_stage_light_min: t('浅睡时长','Light sleep'),
  sleep_stage_awake_min: t('睡眠期间清醒时长','Awake during sleep'),
  vo2_max: t('最大摄氧量','VO₂ max'),
  body_weight_kg: t('体重','Weight'),
  body_fat_pct: t('体脂率','Body fat'),
};

export async function render(root,ctx) {
  const profile=ctx.profileId;
  const loading=h('div',{class:'lm-muted',role:'status'},t('正在打开健康记录…','Opening health records…'));
  root.append(loading);
  try {
    const data=await api.get(query('/ui/overview',{profile_id:profile}));
    if(profile!==ctx.profileId||!root.isConnected)return;
    if(data.profile?.profileId && data.profile.profileId!==profile) return ctx.regate();
    root.replaceChildren(brief(data,ctx));
  }catch(e) {
    if(profile!==ctx.profileId||!root.isConnected)return;
    root.replaceChildren(errorNotice(e,button(t('重试','Retry'),()=>ctx.rerender(),'sm')),ingestPanel(ctx,{home:true}));
  }
}
