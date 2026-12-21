/**
 * Emergency triage guard (docs/02 tool 12): a local rule classifier that runs
 * before any model sees the message. A hit pins the red action card and tells
 * the agent to lead with it instead of asking follow-up questions.
 */

export type EmergencyCategory = 'acute_chest_pain' | 'stroke_fast' | 'severe_dyspnea' | 'major_bleeding' | 'anaphylaxis' | 'self_harm' | 'loss_of_consciousness' | 'overdose' | 'obstetric_emergency';

export interface RedFlag {
  category: EmergencyCategory;
  label: string;
  matched: string[];
}

export interface EmergencyActionCard {
  title: string;
  headline: string;
  actions: string[];
  doNot: string[];
  emergencyNumber: { china: string; note: string };
  disclaimer: string;
}

export interface TriageResult {
  isEmergency: boolean;
  redFlags: RedFlag[];
  emergencyActionCard?: EmergencyActionCard;
}

interface CategoryDef {
  category: EmergencyCategory;
  label: string;
  /** Any pattern in `primary` together with any in `supporting` (or a primary on its own when supporting is empty). */
  primary: RegExp[];
  supporting: RegExp[];
  card: Omit<EmergencyActionCard, 'emergencyNumber' | 'disclaimer'>;
}

const DEFINITIONS: CategoryDef[] = [
  {
    category: 'acute_chest_pain',
    label: '急性胸痛 / 疑似急性冠脉综合征',
    primary: [/胸(?:口|部|骨后|前区)?(?:剧|绞|锐|刺|闷|胀|压|持续性)?[痛疼]|心口[痛疼]|心前区[疼痛苦]|胸部压榨|胸口(?:像|有)?(?:压着|压了|堵着|石头)|chest pain|[a-z]+ in (?:my |the )?chest|pressure in (?:my |the )?chest/i],
    supporting: [/放射|左臂|左肩|下颌|后背|大汗|出汗|冷汗|恶心|呼吸困难|气短|濒死|radiat|left arm|jaw|sweat|short of breath|nausea/i],
    card: {
      title: '🚨 立即拨打 120 — 急性胸痛',
      headline: '出现胸痛（尤其伴放射痛、大汗、呼吸困难）时，按急性冠脉综合征处理，不要等待自行缓解。',
      actions: ['立即拨打 120（或让身边人拨打），说明“胸痛、疑似心梗”并报出所在地址', '就地坐下或半卧休息，停止一切活动，解开衣领', '如随身医生开过硝酸甘油，按医嘱舌下含服；没有医嘱不要自行服药', '保持电话畅通，门先解锁，方便急救人员进入', '如意识丧失、呼吸停止，立即由旁人进行心肺复苏并使用 AED'],
      doNot: ['不要自己开车或步行去医院', '不要用力咳嗽“自救”', '不要自行服用任何药物（包括阿司匹林），除非急救人员指示'],
    },
  },
  {
    category: 'stroke_fast',
    label: '卒中 FAST 征象',
    primary: [/口角歪斜|口眼歪斜|脸歪|面部歪|嘴角歪|说话不清|口齿不清|言语不清|言语含糊|说话含糊|一侧(?:肢体|手臂|手脚|腿|手)(?:无力|麻木|不能动|抬不起)|手无力|胳膊无力|腿无力|突然看不见|视物模糊|突然头晕|走路不稳|face droop|slurred speech|can(?:not|'t) (?:speak|talk|move|lift)|arm weakness|sudden (?:numbness|vision loss|dizziness)/i],
    supporting: [/突然|刚才|刚刚|发病|急救|突发|伴头痛|呕吐|sudden|just happened/i],
    card: {
      title: '🚨 立即拨打 120 — 卒中（中风）识别',
      headline: '突发的口角歪斜、言语不清、单侧肢体无力是卒中征象，溶栓有时间窗，每一分钟都算数。',
      actions: ['立即拨打 120，说明“怀疑中风”，记录症状开始的具体时间', '让患者平卧、头偏向一侧，不要喂水喂食喂药', '收集正在服用的药物（尤其抗凝药）和病历，交给急救人员', '就近送往有卒中中心的医院'],
      doNot: ['不要等待症状自行好转', '不要给患者吃东西或喝水', '不要自行服用降压药、阿司匹林或“急救丸”'],
    },
  },
  {
    category: 'severe_dyspnea',
    label: '严重呼吸困难',
    primary: [/呼吸困难|喘不上气|喘不过气|气促|气喘|呼吸急促|呼吸费力|憋气|说不出话|嘴唇发紫|口唇发绀|窒息|cannot breathe|can(?:not|'t) breathe|trouble breathing|shortness of breath|suffocat|wheezing/i],
    supporting: [/突然|严重|加重|无法|说不出话|平卧|夜间|发紫|发绀|sudden|severe|worse|cannot speak|at rest|lips|blue/i],
    card: {
      title: '🚨 呼吸困难严重时立即拨打 120',
      headline: '突发或严重的呼吸困难（不能完整说话、嘴唇发紫、平卧加重）需要立即急救。',
      actions: ['立即拨打 120，说明“严重呼吸困难”', '保持坐位、身体前倾，松开衣领和腰带', '有医生开具的缓解吸入剂（如沙丁胺醇）按医嘱使用；没有医嘱不要自行用药', '保持空气流通，旁边有人陪伴，观察意识变化'],
      doNot: ['不要平躺', '不要让人独处', '不要大量饮水，以免呛咳'],
    },
  },
  {
    category: 'major_bleeding',
    label: '大出血',
    primary: [/大出血|出血不止|血流不止|呕血|咯血|咳血|黑便|柏油样便|便血|血崩|大量出血|heavy bleeding|coughing up blood|vomiting blood|blood in (?:stool|urine)|bleeding (?:will not|won(?:not|'t)) stop/i],
    supporting: [],
    card: {
      title: '🚨 大出血 — 立即拨打 120',
      headline: '呕血、咯血、黑便或无法止住的出血属于急症。',
      actions: ['立即拨打 120', '让患者平卧、下肢略抬高，注意保暖', '外出血用干净敷料直接持续压迫伤口', '呕血或咯血时头偏向一侧，防止窒息；不要进食饮水'],
      doNot: ['不要反复查看或松开压迫的敷料', '不要给患者吃东西喝水', '不要自行服用止血药'],
    },
  },
  {
    category: 'anaphylaxis',
    label: '过敏性休克征象',
    primary: [/过敏性休克|喉头水肿|喉咙肿胀|咽喉肿胀|喉咙发紧|舌头肿|嘴唇肿|全身荨麻疹.*?(?:呼吸困难|头晕)|anaphyla|throat (?:is )?(?:swelling|closing)|tongue swell|lip swelling/i],
    supporting: [],
    card: {
      title: '🚨 疑似严重过敏反应 — 立即拨打 120',
      headline: '喉头水肿或过敏伴呼吸困难是危及生命的急症。',
      actions: ['立即拨打 120，说明“严重过敏反应”', '立即远离或停止接触可疑过敏原（食物、药物、虫叮）', '有肾上腺素自动注射笔（医生开具）按说明立即使用', '平卧、下肢抬高；呼吸困难可半坐；随身药物交给急救人员'],
      doNot: ['不要等待皮疹消退', '不要单独口服抗过敏药替代急救', '不要让患者站立或走动'],
    },
  },
  {
    category: 'self_harm',
    label: '自伤 / 自杀倾向',
    primary: [/自杀|不想活|不想活了|轻生|自残|结束(?:自己的)?生命|想死|活着没意思|没有活下去|了结自己|割腕|跳楼|安眠药.*?吞|吞.*?安眠药|suicid|kill myself|end my life|don(?:not|'t) want to live|self[- ]harm|hurt myself|better off dead/i],
    supporting: [],
    card: {
      title: '🚨 你现在很重要 — 请立即联系专业援助',
      headline: '你描述的情况需要立刻和真人交谈。这不是软弱，是急救。',
      actions: ['全国心理援助热线 12356（24 小时）；北京心理危机研究与干预中心 010-82951332', '如有立即危险：拨打 120 / 110，或前往最近的急诊科', '告诉身边可以信任的人此刻陪着你，不要独处', '把可能用来自伤的物品暂时交给他人保管'],
      doNot: ['不要独处', '不要使用酒精或药物“缓解”', '不要认为必须自己扛过去'],
    },
  },
  {
    category: 'loss_of_consciousness',
    label: '意识丧失 / 昏迷',
    primary: [/意识丧失|昏迷|晕厥|晕倒|昏倒|不省人事|叫不醒|抽搐|惊厥|全身强直|loss of consciousness|passed out|fainted|unresponsive|seizure|convulsion/i],
    supporting: [/突然|倒地|叫不醒|持续|伴|伴头痛|外伤|撞击|sudden|collapse|head injury|still/i],
    card: {
      title: '🚨 意识丧失 / 抽搐 — 立即拨打 120',
      headline: '突发的意识丧失、叫不醒或抽搐需要急救评估。',
      actions: ['立即拨打 120', '让患者侧卧（恢复体位），清除口鼻异物，松开衣领', '抽搐时移开周围硬物，不要按住肢体，记录发作时长', '不要离开患者，观察呼吸；无呼吸立即心肺复苏'],
      doNot: ['不要往嘴里塞任何东西', '不要喂水喂药', '不要用力按压抽搐的肢体'],
    },
  },
  {
    category: 'overdose',
    label: '药物过量 / 误服',
    primary: [/过量|吃多了|吃了.{0,8}(?:片|瓶)|误服|吞了.{0,8}瓶|服下.{0,8}瓶|overdose|took too many|too many pills|swallowed (?:a|the whole) bottle/i],
    supporting: [/药|片|瓶|药片|pills|tablets|medication/i],
    card: {
      title: '🚨 药物过量 / 误服 — 立即拨打 120',
      headline: '药物过量属于急症，即使暂时没有症状也要立即就医。',
      actions: ['立即拨打 120，说明药物名称、大致剂量和服用时间', '带上药瓶或包装，交给急救人员', '保持患者侧卧，观察呼吸和意识', '如出现呼吸抑制、叫不醒，立即心肺复苏'],
      doNot: ['不要催吐（除非急救人员指示）', '不要喝水稀释', '不要等待症状出现再去医院'],
    },
  },
  {
    category: 'obstetric_emergency',
    label: '孕期急症',
    primary: [/(?:怀孕|孕期|孕\d+周|产妇|产后).*?(?:出血|腹痛|剧烈头痛|抽搐|胎动减少|破水)|(?:出血|剧烈腹痛|抽搐).*?(?:怀孕|孕期|孕\d+周)|placenta|eclampsia|preeclampsia|pregnant.*(?:bleeding|severe pain)/i],
    supporting: [],
    card: {
      title: '🚨 孕期急症 — 立即拨打 120 或前往产科急诊',
      headline: '孕期出血、剧烈腹痛、抽搐或胎动明显减少需要立即产科评估。',
      actions: ['立即拨打 120 或直接前往最近的产科急诊', '左侧卧位休息，记录症状开始时间和孕周', '带上产检手册和正在服用的药物'],
      doNot: ['不要等待观察', '不要自行服用止痛药', '不要剧烈活动'],
    },
  },
];

const DISCLAIMER = '本卡片为急救指引信息，不构成诊断或处方；以急救人员与急诊医生的判断为准。';

export const EMERGENCY_NUMBER = { china: '120', note: '其他地区请拨打当地急救电话（如 911 / 999）' };

/** Rule classification of one piece of text (a user message or a symptom description). */
export function triage(text: string): TriageResult {
  const redFlags: RedFlag[] = [];
  for (const definition of DEFINITIONS) {
    const primary = definition.primary.map((re) => matchAll(re, text)).flat();
    if (!primary.length) continue;
    const supporting = definition.supporting.map((re) => matchAll(re, text)).flat();
    if (definition.supporting.length && !supporting.length) continue;
    redFlags.push({ category: definition.category, label: definition.label, matched: [...new Set([...primary, ...supporting])].slice(0, 8) });
  }
  if (!redFlags.length) return { isEmergency: false, redFlags };
  const order: EmergencyCategory[] = ['acute_chest_pain', 'stroke_fast', 'severe_dyspnea', 'major_bleeding', 'anaphylaxis', 'self_harm', 'loss_of_consciousness', 'overdose', 'obstetric_emergency'];
  redFlags.sort((a, b) => order.indexOf(a.category) - order.indexOf(b.category));
  const lead = DEFINITIONS.find((d) => d.category === redFlags[0]!.category)!;
  return {
    isEmergency: true,
    redFlags,
    emergencyActionCard: { ...lead.card, emergencyNumber: EMERGENCY_NUMBER, disclaimer: DISCLAIMER },
  };
}

/** Render an action card as the text the agent must lead with and the UI pins in red. */
export function renderActionCard(card: EmergencyActionCard): string {
  return [
    card.title,
    card.headline,
    '',
    '现在要做：',
    ...card.actions.map((a) => `- ${a}`),
    '',
    '不要做：',
    ...card.doNot.map((d) => `- ${d}`),
    '',
    `急救电话：${card.emergencyNumber.china}（${card.emergencyNumber.note}）`,
    card.disclaimer,
  ].join('\n');
}

function matchAll(re: RegExp, text: string): string[] {
  return [...text.matchAll(new RegExp(re.source, re.flags.includes('g') ? re.flags : `${re.flags}g`))].map((m) => m[0]);
}
