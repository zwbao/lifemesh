import {methodsButton} from './study.js';
import {h,icon} from '../ui.js';
import {t} from '../language.js';
import {createProfileDialog,configureResearch,shlDialog} from './common.js';

/** Secondary actions always describe a destination, not a product module. */
export async function render(root,ctx) {
  const profile=ctx.state.activeProfile;
  const row=(label,action,value)=>h(typeof action==='string'?'a':'button',
    {class:'lm-action-row',...(typeof action==='string'?{href:action}:{type:'button',onclick:action})},
    h('span',{},label),h('span',{class:'lm-muted lm-small'},value),icon('next'));
  const group=(label,...rows)=>h('section',{class:'lm-settings-group'},h('h3',{},label),...rows);
  root.append(h('h2',{},t('设置','Settings')),
    group(t('档案与隐私','Profile and privacy'),
      row(t('添加家人档案','Add a family member'),()=>createProfileDialog(ctx)),
      row(t('隐私与备份','Privacy and backup'),'#ledger',t('密码、恢复词、授权与共享','Password, recovery, access and sharing')),
      row(t('模型访问记录','Model activity'),'#copilot'),
      ctx.services.privacy && row(t('就医分享','Share for a visit'),()=>shlDialog(ctx),t('预览','Preview'))),
    group(t('探索','Explore'),
      methodsButton(ctx, true),
      row(t('分析记录','Saved analyses'),'#research'),
      ctx.services.matcher && row(t('研究邀请','Research invitations'),'#exchange'),
      ctx.services.matcher && row(t('研究偏好','Research preferences'),()=>configureResearch(ctx),
        profile?.allowDemandMatching?t('本机筛选已开启','Local matching on'):t('已关闭','Off'))),
    h('p',{class:'lm-muted lm-small'},'LifeMesh · ',ctx.state.manifest.version)
  );
}

