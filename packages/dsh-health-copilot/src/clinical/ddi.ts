/**
 * Drug knowledge for the safety tool (docs/02 tool 7): ingredient
 * normalisation (brand → generic, Chinese ↔ English), a curated
 * drug–drug interaction table, and allergy cross-reactivity classes.
 *
 * Built-in snapshot of FDA labelling and standard interaction references.
 * It produces alerts for a clinician to evaluate — never a prescription
 * decision (see `guard/nonsamd.ts`).
 */

export type DrugClass = 'nsaid' | 'anticoagulant' | 'antiplatelet' | 'ssri' | 'snri' | 'ace' | 'arb' | 'ccb-dhp' | 'ccb-non-dhp' | 'statin' | 'ppi' | 'azole' | 'macrolide' | 'fluoroquinolone' | 'sulfonamide' | 'benzodiazepine' | 'opioid' | 'thiazide' | 'loop-diuretic' | 'potassium-sparing' | 'beta-blocker' | 'penicillin' | 'cephalosporin' | 'tetracycline' | 'aminoglycoside' | 'anticonvulsant' | 'warfarin' | 'methotrexate' | 'thiopurine' | 'levothyroxine' | 'nitrate' | 'allopurinol' | 'immunosuppressant' | 'xanthine' | 'digoxin' | 'lithium' | 'colchicine' | 'statin-myopathy-risk' | 'serotonergic' | 'maoi' | 'cyp3a4-substrate-high' | 'qtc-prolonger' | 'alcohol' | 'grapefruit' | 'herb-bleeding' | 'herb-inducer' | 'contrast';

export interface Ingredient {
  key: string;
  name: string;
  aliases: string[];
  classes: DrugClass[];
}

const I = (key: string, name: string, aliases: string[], classes: DrugClass[]): Ingredient => ({ key, name, aliases: [name, ...aliases].map((a) => a.toLowerCase()), classes });

/** Common outpatient drugs a Chinese-speaking patient is likely to name in any mixture of brand, generic, Chinese or English. */
export const INGREDIENTS: Ingredient[] = [
  I('metformin', 'Metformin', ['二甲双胍', '格华止', '降糖片', 'glucophage'], []),
  I('glimepiride', 'Glimepiride', ['格列美脲', '亚莫利', 'amaril'], []),
  I('glibenclamide', 'Glibenclamide', ['格列本脲', '优降糖'], []),
  I('gliclazide', 'Gliclazide', ['格列齐特', '达美康', 'diamicron'], []),
  I('sitagliptin', 'Sitagliptin', ['西格列汀', '捷诺维', 'januvia'], []),
  I('empagliflozin', 'Empagliflozin', ['恩格列净', '欧唐静', 'jardiance'], []),
  I('dapagliflozin', 'Dapagliflozin', ['达格列净', '安达唐', 'farxiga', 'forxiga'], []),
  I('semaglutide', 'Semaglutide', ['司美格鲁肽', '诺和泰', 'ozempic'], []),
  I('liraglutide', 'Liraglutide', ['利拉鲁肽', '诺和力', 'victoza'], []),
  I('insulin', 'Insulin', ['胰岛素', '甘精胰岛素', '门冬胰岛素', '诺和灵', '优泌林', '来得时'], []),
  I('atorvastatin', 'Atorvastatin', ['阿托伐他汀', '立普妥', '阿乐', 'lipitor'], ['statin']),
  I('rosuvastatin', 'Rosuvastatin', ['瑞舒伐他汀', '可定', 'crestor'], ['statin']),
  I('simvastatin', 'Simvastatin', ['辛伐他汀', '舒降之', 'zocor'], ['statin', 'statin-myopathy-risk']),
  I('pravastatin', 'Pravastatin', ['普伐他汀', '美百乐镇', 'pravachol'], ['statin']),
  I('ezetimibe', 'Ezetimibe', ['依折麦布', '益适纯', 'zetia'], []),
  I('gemfibrozil', 'Gemfibrozil', ['吉非罗齐', '吉非贝齐', 'lopid'], []),
  I('fenofibrate', 'Fenofibrate', ['非诺贝特', '力平之', 'tricor'], []),
  I('amlodipine', 'Amlodipine', ['氨氯地平', '络活喜', '安内真', 'norvasc'], ['ccb-dhp']),
  I('nifedipine', 'Nifedipine', ['硝苯地平', '心痛定', '拜新同', 'adalat', 'procardia'], ['ccb-dhp']),
  I('felodipine', 'Felodipine', ['非洛地平', '波依定', 'plendil'], ['ccb-dhp']),
  I('lercanidipine', 'Lercanidipine', ['乐卡地平', '再宁平'], ['ccb-dhp']),
  I('diltiazem', 'Diltiazem', ['地尔硫卓', '合心爽', 'herbesser'], ['ccb-non-dhp']),
  I('verapamil', 'Verapamil', ['维拉帕米', '异搏定', 'isoptin'], ['ccb-non-dhp']),
  I('metoprolol', 'Metoprolol', ['美托洛尔', '倍他乐克', 'betaloc', 'lopressor'], ['beta-blocker']),
  I('bisoprolol', 'Bisoprolol', ['比索洛尔', '康忻', 'concor'], ['beta-blocker']),
  I('carvedilol', 'Carvedilol', ['卡维地洛', '达利全', 'coreg'], ['beta-blocker']),
  I('atenolol', 'Atenolol', ['阿替洛尔', 'tenormin'], ['beta-blocker']),
  I('propranolol', 'Propranolol', ['普萘洛尔', '心得安', 'inderal'], ['beta-blocker']),
  I('captopril', 'Captopril', ['卡托普利', '开博通'], ['ace']),
  I('enalapril', 'Enalapril', ['依那普利', '悦宁定', 'renitec'], ['ace']),
  I('lisinopril', 'Lisinopril', ['赖诺普利', '捷赐瑞', 'zestril', 'prinivil'], ['ace']),
  I('perindopril', 'Perindopril', ['培哚普利', '雅施达', 'coversyl'], ['ace']),
  I('benazepril', 'Benazepril', ['贝那普利', '洛汀新', 'lotensin'], ['ace']),
  I('valsartan', 'Valsartan', ['缬沙坦', '代文', 'diovan'], ['arb']),
  I('losartan', 'Losartan', ['氯沙坦', '科素亚', 'cozaar'], ['arb']),
  I('irbesartan', 'Irbesartan', ['厄贝沙坦', '安博维', 'avapro'], ['arb']),
  I('olmesartan', 'Olmesartan', ['奥美沙坦', 'oxa'], ['arb']),
  I('telmisartan', 'Telmisartan', ['替米沙坦', '美卡素', 'micardis'], ['arb']),
  I('candesartan', 'Candesartan', ['坎地沙坦', '必洛斯', 'atacand'], ['arb']),
  I('spironolactone', 'Spironolactone', ['螺内酯', '安体舒通', 'aldactone'], ['potassium-sparing']),
  I('furosemide', 'Furosemide', ['呋塞米', '速尿', 'lasix'], ['loop-diuretic']),
  I('torasemide', 'Torasemide', ['托拉塞米'], ['loop-diuretic']),
  I('hydrochlorothiazide', 'Hydrochlorothiazide', ['氢氯噻嗪', '双氢克尿噻', 'hctz'], ['thiazide']),
  I('indapamide', 'Indapamide', ['吲达帕胺', '纳催离', 'natrilix'], ['thiazide']),
  I('warfarin', 'Warfarin', ['华法林', '可密定', 'coumadin', 'jantoven'], ['anticoagulant', 'warfarin']),
  I('rivaroxaban', 'Rivaroxaban', ['利伐沙班', '拜瑞妥', 'xarelto'], ['anticoagulant']),
  I('apixaban', 'Apixaban', ['阿哌沙班', '艾乐妥', 'eliquis'], ['anticoagulant']),
  I('dabigatran', 'Dabigatran', ['达比加群', '泰毕全', 'pradaxa'], ['anticoagulant']),
  I('edoxaban', 'Edoxaban', ['依度沙班', 'savaysa'], ['anticoagulant']),
  I('enoxaparin', 'Enoxaparin', ['依诺肝素', '克赛', 'lovenox'], ['anticoagulant']),
  I('heparin', 'Heparin', ['肝素'], ['anticoagulant']),
  I('aspirin', 'Aspirin', ['阿司匹林', '拜阿司匹灵', '乙酰水杨酸', 'bayer', 'ecotrin'], ['antiplatelet', 'nsaid']),
  I('clopidogrel', 'Clopidogrel', ['氯吡格雷', '波立维', '泰嘉', 'plavix'], ['antiplatelet']),
  I('ticagrelor', 'Ticagrelor', ['替格瑞洛', '倍林达', 'brilinta'], ['antiplatelet']),
  I('prasugrel', 'Prasugrel', ['普拉格雷', 'effient'], ['antiplatelet']),
  I('dipyridamole', 'Dipyridamole', ['双嘧达莫', '潘生丁'], ['antiplatelet']),
  I('ibuprofen', 'Ibuprofen', ['布洛芬', '芬必得', '美林', 'advil', 'motrin', 'nurofen'], ['nsaid']),
  I('naproxen', 'Naproxen', ['萘普生', 'naprosyn', 'aleve'], ['nsaid']),
  I('diclofenac', 'Diclofenac', ['双氯芬酸', '扶他林', 'voltaren'], ['nsaid']),
  I('loprofen', 'Loxoprofen', ['洛索洛芬', '乐松'], ['nsaid']),
  I('celecoxib', 'Celecoxib', ['塞来昔布', '西乐葆', 'celebrex'], ['nsaid']),
  I('etoricoxib', 'Etoricoxib', ['依托考昔', '安康信', 'arcoxia'], ['nsaid']),
  I('indomethacin', 'Indomethacin', ['吲哚美辛', '消炎痛', 'indocin'], ['nsaid']),
  I('mefenamic-acid', 'Mefenamic acid', ['甲芬那酸'], ['nsaid']),
  I('paracetamol', 'Paracetamol', ['对乙酰氨基酚', '扑热息痛', 'acetaminophen', 'tylenol', '泰诺', '必理通', 'panadol'], []),
  I('tramadol', 'Tramadol', ['曲马多', '奇曼丁', 'ultram'], ['opioid', 'serotonergic']),
  I('codeine', 'Codeine', ['可待因'], ['opioid']),
  I('oxycodone', 'Oxycodone', ['羟考酮', '奥施康定', 'oxycontin'], ['opioid']),
  I('morphine', 'Morphine', ['吗啡', '美菲康'], ['opioid']),
  I('fentanyl', 'Fentanyl', ['芬太尼', '多瑞吉'], ['opioid']),
  I('buprenorphine', 'Buprenorphine', ['丁丙诺啡'], ['opioid']),
  I('diazepam', 'Diazepam', ['地西泮', '安定', 'valium'], ['benzodiazepine']),
  I('alprazolam', 'Alprazolam', ['阿普唑仑', 'xanax'], ['benzodiazepine']),
  I('lorazepam', 'Lorazepam', ['劳拉西泮', 'ativan'], ['benzodiazepine']),
  I('clonazepam', 'Clonazepam', ['氯硝西泮', 'klonopin', 'rivotril'], ['benzodiazepine']),
  I('zolpidem', 'Zolpidem', ['唑吡坦', '思诺思', 'ambien'], []),
  I('eszopiclone', 'Eszopiclone', ['右佐匹克隆'], []),
  I('sertraline', 'Sertraline', ['舍曲林', '左洛复', 'zoloft'], ['ssri', 'serotonergic']),
  I('fluoxetine', 'Fluoxetine', ['氟西汀', '百忧解', 'prozac'], ['ssri', 'serotonergic']),
  I('paroxetine', 'Paroxetine', ['帕罗西汀', '赛乐特', 'paxil'], ['ssri', 'serotonergic']),
  I('citalopram', 'Citalopram', ['西酞普兰', '喜普妙', 'celexa'], ['ssri', 'serotonergic']),
  I('escitalopram', 'Escitalopram', ['艾司西酞普兰', '来士普', 'lexapro'], ['ssri', 'serotonergic']),
  I('fluvoxamine', 'Fluvoxamine', ['氟伏沙明', '兰释', 'luvox'], ['ssri', 'serotonergic']),
  I('venlafaxine', 'Venlafaxine', ['文拉法辛', '怡诺思', 'effexor'], ['snri', 'serotonergic']),
  I('duloxetine', 'Duloxetine', ['度洛西汀', '欣百达', 'cymbalta'], ['snri', 'serotonergic']),
  I('amitriptyline', 'Amitriptyline', ['阿米替林', 'elavil'], ['serotonergic']),
  I('mirtazapine', 'Mirtazapine', ['米氮平', '瑞美隆', 'remeron'], ['serotonergic']),
  I('trazodone', 'Trazodone', ['曲唑酮', '美时玉'], ['serotonergic']),
  I('vortioxetine', 'Vortioxetine', ['伏硫西汀', '心达悦', 'trintellix'], ['ssri', 'serotonergic']),
  I('bupropion', 'Bupropion', ['安非他酮', 'wellbutrin'], []),
  I('carbamazepine', 'Carbamazepine', ['卡马西平', '得理多', 'tegretol'], ['anticonvulsant', 'herb-inducer']),
  I('phenytoin', 'Phenytoin', ['苯妥英', '大仑丁', 'dilantin'], ['anticonvulsant', 'herb-inducer']),
  I('valproate', 'Valproate', ['丙戊酸', '丙戊酸钠', '德巴金', 'depakine', 'depakote'], ['anticonvulsant']),
  I('lamotrigine', 'Lamotrigine', ['拉莫三嗪', '利必通', 'lamictal'], ['anticonvulsant']),
  I('levetiracetam', 'Levetiracetam', ['左乙拉西坦', '开浦兰', 'keppra'], ['anticonvulsant']),
  I('oxcarbazepine', 'Oxcarbazepine', ['奥卡西平', '曲莱', 'trileptal'], ['anticonvulsant', 'herb-inducer']),
  I('topiramate', 'Topiramate', ['托吡酯', '妥泰', 'topamax'], ['anticonvulsant']),
  I('gabapentin', 'Gabapentin', ['加巴喷丁', '迭力', 'neurontin'], []),
  I('pregabalin', 'Pregabalin', ['普瑞巴林', '乐瑞卡', 'lyrica'], []),
  I('lithium', 'Lithium', ['碳酸锂', '锂盐', 'lithobid'], ['lithium']),
  I('quetiapine', 'Quetiapine', ['喹硫平', '思瑞康', 'seroquel'], []),
  I('olanzapine', 'Olanzapine', ['奥氮平', '再普乐', 'zyprexa'], []),
  I('risperidone', 'Risperidone', ['利培酮', '维思通', 'risperdal'], []),
  I('aripiprazole', 'Aripiprazole', ['阿立哌唑', '安律凡', 'abilify'], []),
  I('omeprazole', 'Omeprazole', ['奥美拉唑', '洛赛克', 'losec', 'prilosec'], ['ppi']),
  I('esomeprazole', 'Esomeprazole', ['埃索美拉唑', '耐信', 'nexium'], ['ppi']),
  I('pantoprazole', 'Pantoprazole', ['泮托拉唑', '潘妥洛克', 'pantoloc', 'protonix'], ['ppi']),
  I('lansoprazole', 'Lansoprazole', ['兰索拉唑', '达克普隆', 'prevacid'], ['ppi']),
  I('rabeprazole', 'Rabeprazole', ['雷贝拉唑', '波利特', 'pariet', 'aciphex'], ['ppi']),
  I('amiodarone', 'Amiodarone', ['胺碘酮', '可达龙', 'cordarone', 'pacerone'], ['qtc-prolonger']),
  I('digoxin', 'Digoxin', ['地高辛', '可力', 'lanoxin'], ['digoxin']),
  I('nitroglycerin', 'Nitroglycerin', ['硝酸甘油', '耐绞宁'], ['nitrate']),
  I('isosorbide-mononitrate', 'Isosorbide mononitrate', ['单硝酸异山梨酯', '欣康', 'monoket'], ['nitrate']),
  I('isosorbide-dinitrate', 'Isosorbide dinitrate', ['硝酸异山梨酯', '消心痛'], ['nitrate']),
  I('sildenafil', 'Sildenafil', ['西地那非', '万艾可', 'viagra'], []),
  I('tadalafil', 'Tadalafil', ['他达拉非', '希爱力', 'cialis'], []),
  I('vardenafil', 'Vardenafil', ['伐地那非', '艾力达', 'levitra'], []),
  I('levothyroxine', 'Levothyroxine', ['左甲状腺素', '优甲乐', 'euthyrox', 'synthroid', '雷替斯'], ['levothyroxine']),
  I('methimazole', 'Methimazole', ['甲巯咪唑', '赛治', 'tapazole'], []),
  I('propylthiouracil', 'Propylthiouracil', ['丙硫氧嘧啶', 'ptu'], []),
  I('allopurinol', 'Allopurinol', ['别嘌醇', '别嘌呤醇', 'zyloprim'], ['allopurinol', 'xanthine']),
  I('febuxostat', 'Febuxostat', ['非布司他', '优立通', 'uloric'], ['xanthine']),
  I('colchicine', 'Colchicine', ['秋水仙碱'], ['colchicine']),
  I('probenecid', 'Probenecid', ['丙磺舒'], ['xanthine']),
  I('aluminum-hydroxide', 'Aluminium hydroxide', ['氢氧化铝', '铝碳酸镁', '达喜', '胃舒平', 'tums', 'maalox'], []),
  I('calcium', 'Calcium supplement', ['钙片', '碳酸钙', '葡萄糖酸钙', 'calcium carbonate'], []),
  I('iron', 'Iron supplement', ['铁剂', '硫酸亚铁', '琥珀酸亚铁', 'ferrous sulfate', 'iron'], []),
  I('potassium', 'Potassium supplement', ['氯化钾', '补钾', 'potassium chloride'], []),
  I('methotrexate', 'Methotrexate', ['甲氨蝶呤', 'mtx', 'rheumatrex', 'trexall'], ['methotrexate']),
  I('azathioprine', 'Azathioprine', ['硫唑嘌呤', '依木兰', 'imuran'], ['thiopurine', 'immunosuppressant']),
  I('mercaptopurine', 'Mercaptopurine', ['巯嘌呤', '6-巯基嘌呤', 'purinethol'], ['thiopurine', 'immunosuppressant']),
  I('cyclosporine', 'Ciclosporin', ['环孢素', '环孢霉素', '新山地明', 'sandimmune', 'neoral'], ['immunosuppressant', 'cyp3a4-substrate-high']),
  I('tacrolimus', 'Tacrolimus', ['他克莫司', '普乐可复', 'prograf'], ['immunosuppressant', 'cyp3a4-substrate-high']),
  I('mycophenolate', 'Mycophenolate', ['吗替麦考酚酯', '骁悉', 'cellcept'], ['immunosuppressant']),
  I('leflunomide', 'Leflunomide', ['来氟米特', '爱若华', 'arava'], ['immunosuppressant']),
  I('hydroxychloroquine', 'Hydroxychloroquine', ['羟氯喹', '纷乐', '赛能', 'plaquenil'], []),
  I('prednisone', 'Prednisone', ['泼尼松', '强的松'], []),
  I('methylprednisolone', 'Methylprednisolone', ['甲泼尼龙', '美卓乐', 'medrol', 'solu-medrol'], []),
  I('dexamethasone', 'Dexamethasone', ['地塞米松'], []),
  I('fluconazole', 'Fluconazole', ['氟康唑', '大扶康', 'diflucan'], ['azole']),
  I('itraconazole', 'Itraconazole', ['伊曲康唑', '斯皮仁诺'], ['azole']),
  I('ketoconazole', 'Ketoconazole', ['酮康唑', 'nizoral'], ['azole']),
  I('voriconazole', 'Voriconazole', ['伏立康唑', '威凡', 'vfend'], ['azole']),
  I('posaconazole', 'Posaconazole', ['泊沙康唑'], ['azole']),
  I('clarithromycin', 'Clarithromycin', ['克拉霉素', '克拉仙', 'biaxin', 'klacid'], ['macrolide']),
  I('erythromycin', 'Erythromycin', ['红霉素'], ['macrolide']),
  I('azithromycin', 'Azithromycin', ['阿奇霉素', '希舒美', 'zithromax'], ['macrolide']),
  I('roxithromycin', 'Roxithromycin', ['罗红霉素'], ['macrolide']),
  I('ciprofloxacin', 'Ciprofloxacin', ['环丙沙星', 'cipro'], ['fluoroquinolone']),
  I('levofloxacin', 'Levofloxacin', ['左氧氟沙星', '可乐必妥', 'levaquin'], ['fluoroquinolone']),
  I('moxifloxacin', 'Moxifloxacin', ['莫西沙星', '拜复乐', 'avelox'], ['fluoroquinolone', 'qtc-prolonger']),
  I('norfloxacin', 'Norfloxacin', ['诺氟沙星', '氟哌酸'], ['fluoroquinolone']),
  I('trimethoprim-sulfamethoxazole', 'Trimethoprim/sulfamethoxazole', ['复方磺胺甲噁唑', '复方新诺明', 'bactrim', 'septra', 'cotrimoxazole'], ['sulfonamide']),
  I('sulfamethoxazole', 'Sulfamethoxazole', ['磺胺甲噁唑', '新诺明'], ['sulfonamide']),
  I('amoxicillin', 'Amoxicillin', ['阿莫西林', '羟氨苄青霉素', 'amoxil'], ['penicillin']),
  I('ampicillin', 'Ampicillin', ['氨苄西林', '安必仙'], ['penicillin']),
  I('piperacillin-tazobactam', 'Piperacillin/tazobactam', ['哌拉西林他唑巴坦', '特治星', 'tazocin', 'zosyn'], ['penicillin']),
  I('amoxicillin-clavulanate', 'Amoxicillin/clavulanate', ['阿莫西林克拉维酸', '奥格门汀', 'augmentin', '安灭菌'], ['penicillin']),
  I('cephalexin', 'Cephalexin', ['头孢氨苄', '先锋霉素iv'], ['cephalosporin']),
  I('cefuroxime', 'Cefuroxime', ['头孢呋辛', '西力欣', 'zinacef', 'ceftin'], ['cephalosporin']),
  I('ceftriaxone', 'Ceftriaxone', ['头孢曲松', '菌必治', 'rocephin'], ['cephalosporin']),
  I('cefixime', 'Cefixime', ['头孢克肟', '世福素', 'suprax'], ['cephalosporin']),
  I('cefaclor', 'Cefaclor', ['头孢克洛', '希刻劳', 'ceclor'], ['cephalosporin']),
  I('cefazolin', 'Cefazolin', ['头孢唑林', '先锋霉素v'], ['cephalosporin']),
  I('doxycycline', 'Doxycycline', ['多西环素', '强力霉素', 'vibramycin'], ['tetracycline']),
  I('minocycline', 'Minocycline', ['米诺环素', '美满霉素'], ['tetracycline']),
  I('tetracycline', 'Tetracycline', ['四环素'], ['tetracycline']),
  I('gentamicin', 'Gentamicin', ['庆大霉素'], ['aminoglycoside']),
  I('amikacin', 'Amikacin', ['阿米卡星', '丁胺卡那'], ['aminoglycoside']),
  I('tobramycin', 'Tobramycin', ['妥布霉素'], ['aminoglycoside']),
  I('metronidazole', 'Metronidazole', ['甲硝唑', '灭滴灵', 'flagyl'], []),
  I('tinidazole', 'Tinidazole', ['替硝唑'], []),
  I('isoniazid', 'Isoniazid', ['异烟肼', 'rimifon'], []),
  I('rifampin', 'Rifampicin', ['利福平'], ['herb-inducer']),
  I('rifabutin', 'Rifabutin', ['利福布汀'], ['herb-inducer']),
  I('ritonavir', 'Ritonavir', ['利托那韦', 'norvir'], []),
  I('nelfinavir', 'Nelfinavir', ['奈非那韦'], []),
  I('saquinavir', 'Saquinavir', ['沙奎那韦'], []),
  I('efavirenz', 'Efavirenz', ['依非韦伦', '施多宁', 'sustiva'], ['herb-inducer']),
  I('etravirine', 'Etravirine', ['依曲韦林'], ['herb-inducer']),
  I('nevirapine', 'Nevirapine', ['奈韦拉平', 'viramune'], ['herb-inducer']),
  I('bosentan', 'Bosentan', ['波生坦'], ['herb-inducer']),
  I('phenobarbital', 'Phenobarbital', ['苯巴比妥', '鲁米那'], ['anticonvulsant', 'herb-inducer']),
  I('theophylline', 'Theophylline', ['茶碱'], ['xanthine']),
  I('aminophylline', 'Aminophylline', ['氨茶碱'], ['xanthine']),
  I('salbutamol', 'Salbutamol', ['沙丁胺醇', '万托林', 'ventolin', 'albuterol'], []),
  I('salmeterol', 'Salmeterol', ['沙美特罗'], []),
  I('budesonide', 'Budesonide', ['布地奈德', '普米克', 'pulmicort', '令舒'], []),
  I('fluticasone', 'Fluticasone', ['氟替卡松', '辅舒良', 'flovent', 'flixotide'], []),
  I('montelukast', 'Montelukast', ['孟鲁司特', '顺尔宁', 'singulair'], []),
  I('terbutaline', 'Terbutaline', ['特布他林', '博利康尼', 'bricanyl'], []),
  I('tiotropium', 'Tiotropium', ['噻托溴铵', '思力华', 'spiriva'], []),
  I('salmeterol-fluticasone', 'Salmeterol/fluticasone', ['沙美特罗替卡松', '舒利迭', 'seretide', 'advair'], []),
  I('budesonide-formoterol', 'Budesonide/formoterol', ['布地奈德福莫特罗', '信必可', 'symbicort'], []),
  I('alendronate', 'Alendronate', ['阿仑膦酸钠', '福善美', 'fosamax'], []),
  I('raloxifene', 'Raloxifene', ['雷洛昔芬', 'evista'], []),
  I('zoledronic-acid', 'Zoledronic acid', ['唑来膦酸'], []),
  I('midazolam', 'Midazolam', ['咪达唑仑', '力月西'], ['benzodiazepine']),
  I('orlistat', 'Orlistat', ['奥利司他', '赛尼可'], []),
  I('acarbose', 'Acarbose', ['阿卡波糖', '拜唐苹', 'glucobay'], []),
  I('pioglitazone', 'Pioglitazone', ['吡格列酮', 'actos', '艾可拓'], []),
  I('rosiglitazone', 'Rosiglitazone', ['罗格列酮', '文迪雅', 'avandia'], []),
  I('repaglinide', 'Repaglinide', ['瑞格列奈', '诺和龙', 'prandin'], []),
  I('linagliptin', 'Linagliptin', ['利格列汀', '欧唐宁', 'tradjenta'], []),
  I('sitagliptin-metformin', 'Sitagliptin/metformin', ['捷诺达'], []),
  I('irbesartan-hydrochlorothiazide', 'Irbesartan/HCTZ', ['安博诺'], []),
  I('valsartan-amlodipine', 'Valsartan/amlodipine', ['倍博文', 'exforge'], []),
  I('perindopril-amlodipine', 'Perindopril/amlodipine', ['开素达'], []),
  I('norgestrel', 'Levonorgestrel/ethinylestradiol (COC)', ['短效避孕药', '炔雌醇', '左炔诺孕酮', '优思明', 'yasmin', '妈富隆', 'marvelon', 'combined oral contraceptive'], []),
  I('isotretinoin', 'Isotretinoin', ['异维a酸', 'isotretinoin'], []),
  I('aciclovir', 'Aciclovir', ['阿昔洛韦', '无环鸟苷', 'zovirax'], []),
  I('oseltamivir', 'Oseltamivir', ['奥司他韦', '达菲', 'tamiflu'], []),
  I('sodium-bicarbonate', 'Sodium bicarbonate', ['碳酸氢钠', '小苏打'], []),
  I('omega-3', 'Omega-3 fish oil (high dose)', ['鱼油', '深海鱼油', 'omega-3', 'fish oil'], ['herb-bleeding']),
  I('ginkgo', 'Ginkgo biloba', ['银杏', '银杏叶', '银杏叶片', 'ginkgo'], ['herb-bleeding']),
  I('danshen', 'Salvia miltiorrhiza (danshen)', ['丹参', '复方丹参', '复方丹参滴丸', '丹参滴丸', 'danshen'], ['herb-bleeding']),
  I('ginseng', 'Panax ginseng', ['人参', '人参皂苷', 'ginseng'], ['herb-bleeding']),
  I('st-johns-wort', "St John's wort", ['圣约翰草', '圣约翰草提取物', '路优泰', 'st. john', 'st john', 'johns wort'], ['herb-inducer']),
  I('alcohol', 'Alcohol', ['酒精', '饮酒', '喝酒', '白酒', '啤酒', '红酒', 'wine', 'beer', 'liquor'], ['alcohol']),
  I('grapefruit', 'Grapefruit juice', ['葡萄柚', '西柚', '柚子', 'grapefruit'], ['grapefruit']),
  I('iodinated-contrast', 'Iodinated contrast media', ['造影剂', '碘造影剂', '增强ct', 'contrast'], ['contrast']),
  I('live-vaccine', 'Live vaccine', ['活疫苗', '减毒活疫苗'], []),
  I('maoi', 'Monoamine oxidase inhibitor', ['单胺氧化酶抑制剂', 'maoi', '苯乙肼', 'phenelzine', 'tranylcypromine', '异卡波肼', '吗氯贝胺', 'moclobemide'], ['maoi']),
  I('linezolid', 'Linezolid', ['利奈唑胺', '斯沃', 'zyvox'], ['maoi']),
  I('methylene-blue', 'Methylene blue', ['亚甲蓝'], ['maoi']),
  I('rizatriptan', 'Rizatriptan', ['利扎曲普坦', 'maxalt'], ['serotonergic']),
  I('sumatriptan', 'Sumatriptan', ['舒马曲普坦', 'imitrex'], ['serotonergic']),
  I('caffeine', 'Caffeine', ['咖啡因', '咖啡'], []),
  I('tamsulosin', 'Tamsulosin', ['坦索罗辛', '哈乐', 'omnic'], []),
  I('doxazosin', 'Doxazosin', ['多沙唑嗪', '可多华', 'cardura'], []),
  I('terazosin', 'Terazosin', ['特拉唑嗪', '高特灵', 'hytrin'], []),
  I('finasteride', 'Finasteride', ['非那雄胺', '保法止', 'propecia', 'proscar'], []),
  I('sunitinib', 'Sunitinib', ['舒尼替尼'], ['qtc-prolonger']),
  I('haloperidol', 'Haloperidol', ['氟哌啶醇', 'haldol'], ['qtc-prolonger']),
  I('droperidol', 'Droperidol', ['氟哌利多'], ['qtc-prolonger']),
  I('ondansetron', 'Ondansetron', ['昂丹司琼', '枢复宁', 'zofran'], ['serotonergic', 'qtc-prolonger']),
  I('metoclopramide', 'Metoclopramide', ['甲氧氯普胺', '胃复安'], ['serotonergic']),
  I('fingolimod', 'Fingolimod', ['芬戈莫德'], ['qtc-prolonger']),
  I('tamoxifen', 'Tamoxifen', ['他莫昔芬', '三苯氧胺', 'nolvadex'], []),
  I('anastrozole', 'Anastrozole', ['阿那曲唑', '瑞宁得', 'arimidex'], []),
  I('letrozole', 'Letrozole', ['来曲唑', '弗隆', 'femara'], []),
  I('fluorouracil', 'Fluorouracil', ['氟尿嘧啶', '5-fu', '5fu', '氟尿嘧啶'], []),
  I('capecitabine', 'Capecitabine', ['卡培他滨', '希罗达', 'xeloda'], []),
  I('rasburicase', 'Rasburicase', ['拉布立酶'], []),
  I('dapsone', 'Dapsone', ['氨苯砜'], ['sulfonamide']),
  I('nitrofurantoin', 'Nitrofurantoin', ['呋喃妥因'], []),
  I('primaquine', 'Primaquine', ['伯氨喹'], []),
  I('tafenoquine', 'Tafenoquine', ['他非诺喹'], []),
  I('abacavir', 'Abacavir', ['阿巴卡韦'], []),
  I('ivacaftor', 'Ivacaftor', ['依伐卡托'], []),
  I('paclitaxel', 'Paclitaxel', ['紫杉醇', 'taxol'], []),
  I('atomoxetine', 'Atomoxetine', ['托莫西汀', '择思达', 'strattera'], []),
  I('tolterodine', 'Tolterodine', ['托特罗定', '舍尼亭'], []),
  I('belinostat', 'Belinostat', ['贝利司他'], []),
  I('irinotecan', 'Irinotecan', ['伊立替康', '开普拓', 'camptosar'], []),
  I('atazanavir', 'Atazanavir', ['阿扎那韦', 'reyataz'], []),
  I('selegiline', 'Selegiline', ['司来吉兰'], ['maoi']),
  I('rasagiline', 'Rasagiline', ['雷沙吉兰'], ['maoi']),
  I('nicardipine', 'Nicardipine', ['尼卡地平'], ['ccb-dhp']),
  I('lacidipine', 'Lacidipine', ['拉西地平'], ['ccb-dhp']),
  I('trimethoprim', 'Trimethoprim', ['甲氧苄啶'], ['sulfonamide']),
  I('sacubitril-valsartan', 'Sacubitril/valsartan', ['沙库巴曲缬沙坦', '诺欣妥', 'entresto'], ['ace']),
  I('amiloride', 'Amiloride', ['阿米洛利'], ['potassium-sparing']),
  I('triamterene', 'Triamterene', ['氨苯蝶啶'], ['potassium-sparing']),
  I('eplerenone', 'Eplerenone', ['依普利酮', 'inspra'], ['potassium-sparing']),
  I('chlorthalidone', 'Chlorthalidone', ['氯噻酮'], ['thiazide']),
  I('metolazone', 'Metolazone', ['美托拉宗'], ['thiazide']),
  I('sulfasalazine', 'Sulfasalazine', ['柳氮磺吡啶', 'sasp'], ['sulfonamide']),
  I('adalimumab', 'Adalimumab', ['阿达木单抗', '修美乐', 'humira'], []),
  I('liothyronine', 'Liothyronine', ['碘赛罗宁'], ['levothyroxine']),
  I('thiamine', 'Thiamine', ['维生素b1', 'vitamin b1'], []),
  I('vitamin-d', 'Vitamin D', ['维生素d', 'vitamin d', '骨化三醇', 'calcitriol'], []),
  I('folic-acid', 'Folic acid', ['叶酸', 'folic acid'], []),
  I('vitamin-b12', 'Vitamin B12', ['维生素b12', '甲钴胺', 'mecobalamin'], []),
];

const CLASS_MEMBERS: Record<DrugClass, string[]> = {
  nsaid: ['ibuprofen', 'naproxen', 'diclofenac', 'loprofen', 'celecoxib', 'etoricoxib', 'indomethacin', 'mefenamic-acid', 'aspirin'],
  anticoagulant: ['warfarin', 'rivaroxaban', 'apixaban', 'dabigatran', 'edoxaban', 'enoxaparin', 'heparin'],
  antiplatelet: ['aspirin', 'clopidogrel', 'ticagrelor', 'prasugrel', 'dipyridamole'],
  ssri: ['sertraline', 'fluoxetine', 'paroxetine', 'citalopram', 'escitalopram', 'fluvoxamine', 'vortioxetine'],
  snri: ['venlafaxine', 'duloxetine'],
  ace: ['captopril', 'enalapril', 'lisinopril', 'perindopril', 'benazepril'],
  arb: ['valsartan', 'losartan', 'irbesartan', 'olmesartan', 'telmisartan', 'candesartan'],
  'ccb-dhp': ['amlodipine', 'nifedipine', 'felodipine', 'lercanidipine', 'nicardipine', 'lacidipine'],
  'ccb-non-dhp': ['diltiazem', 'verapamil'],
  statin: ['atorvastatin', 'rosuvastatin', 'simvastatin', 'pravastatin'],
  ppi: ['omeprazole', 'esomeprazole', 'pantoprazole', 'lansoprazole', 'rabeprazole'],
  azole: ['fluconazole', 'itraconazole', 'ketoconazole', 'voriconazole', 'posaconazole'],
  macrolide: ['clarithromycin', 'erythromycin', 'azithromycin', 'roxithromycin'],
  fluoroquinolone: ['ciprofloxacin', 'levofloxacin', 'moxifloxacin', 'norfloxacin'],
  sulfonamide: ['trimethoprim-sulfamethoxazole', 'sulfamethoxazole', 'trimethoprim', 'sulfasalazine', 'dapsone'],
  benzodiazepine: ['diazepam', 'alprazolam', 'lorazepam', 'clonazepam', 'midazolam'],
  opioid: ['tramadol', 'codeine', 'oxycodone', 'morphine', 'fentanyl', 'buprenorphine'],
  thiazide: ['hydrochlorothiazide', 'indapamide', 'chlorthalidone', 'metolazone'],
  'loop-diuretic': ['furosemide', 'torasemide'],
  'potassium-sparing': ['spironolactone', 'amiloride', 'triamterene', 'eplerenone'],
  'beta-blocker': ['metoprolol', 'bisoprolol', 'carvedilol', 'atenolol', 'propranolol'],
  penicillin: ['amoxicillin', 'ampicillin', 'piperacillin-tazobactam', 'amoxicillin-clavulanate'],
  cephalosporin: ['cephalexin', 'cefuroxime', 'ceftriaxone', 'cefixime', 'cefaclor', 'cefazolin'],
  tetracycline: ['doxycycline', 'minocycline', 'tetracycline'],
  aminoglycoside: ['gentamicin', 'amikacin', 'tobramycin'],
  anticonvulsant: ['carbamazepine', 'phenytoin', 'valproate', 'lamotrigine', 'levetiracetam', 'oxcarbazepine', 'topiramate', 'phenobarbital'],
  warfarin: ['warfarin'],
  methotrexate: ['methotrexate'],
  thiopurine: ['azathioprine', 'mercaptopurine'],
  levothyroxine: ['levothyroxine', 'thyroxine', 'liothyronine'],
  nitrate: ['nitroglycerin', 'isosorbide-mononitrate', 'isosorbide-dinitrate'],
  allopurinol: ['allopurinol'],
  immunosuppressant: ['cyclosporine', 'tacrolimus', 'mycophenolate', 'leflunomide'],
  xanthine: ['theophylline', 'aminophylline'],
  digoxin: ['digoxin'],
  lithium: ['lithium'],
  colchicine: ['colchicine'],
  'statin-myopathy-risk': ['simvastatin'],
  serotonergic: ['sertraline', 'fluoxetine', 'paroxetine', 'citalopram', 'escitalopram', 'fluvoxamine', 'vortioxetine', 'venlafaxine', 'duloxetine', 'amitriptyline', 'mirtazapine', 'trazodone', 'tramadol', 'ondansetron', 'metoclopramide', 'rizatriptan', 'sumatriptan'],
  maoi: ['maoi', 'linezolid', 'methylene-blue', 'selegiline', 'rasagiline'],
  'cyp3a4-substrate-high': ['cyclosporine', 'tacrolimus', 'colchicine', 'simvastatin', 'atorvastatin', 'midazolam', 'pimozide'],
  'qtc-prolonger': ['amiodarone', 'moxifloxacin', 'haloperidol', 'droperidol', 'ondansetron', 'fingolimod', 'sunitinib'],
  alcohol: ['alcohol'],
  grapefruit: ['grapefruit'],
  'herb-bleeding': ['omega-3', 'ginkgo', 'danshen', 'ginseng'],
  'herb-inducer': ['st-johns-wort', 'rifampin', 'rifabutin', 'carbamazepine', 'phenytoin', 'oxcarbazepine', 'phenobarbital', 'efavirenz', 'etravirine', 'nevirapine', 'bosentan'],
  contrast: ['iodinated-contrast'],
};

/** Alias keys that are compounds: the interaction logic uses the first listed component. */
const COMPOUNDS: Record<string, string[]> = {
  'trimethoprim-sulfamethoxazole': ['trimethoprim-sulfamethoxazole'],
  'piperacillin-tazobactam': ['piperacillin-tazobactam'],
  'sitagliptin-metformin': ['sitagliptin', 'metformin'],
  'valsartan-amlodipine': ['valsartan', 'amlodipine'],
  'amlodipine-valsartan': ['valsartan', 'amlodipine'],
  'perindopril-amlodipine': ['perindopril', 'amlodipine'],
  'irbesartan-hydrochlorothiazide': ['irbesartan', 'hydrochlorothiazide'],
  'hydrochlorothiazide-valsartan': ['valsartan', 'hydrochlorothiazide'],
  'salmeterol-fluticasone': ['salmeterol', 'fluticasone'],
  'budesonide-formoterol': ['budesonide'],
  'benazepril-amlodipine': ['benazepril', 'amlodipine'],
  'sacubitril-valsartan': ['valsartan'],
};

export type Severity = 'contraindicated' | 'major' | 'moderate' | 'minor';

export interface DdiRule {
  a: string | DrugClass | Array<string | DrugClass>;
  b: string | DrugClass | Array<string | DrugClass>;
  severity: Severity;
  effect: string;
  mechanism: string;
  management: string;
  source: string;
}

const SRC_LABEL = 'FDA labeling';
const SRC_LEX = 'Standard interaction references (Lexicomp/Micromedex-class)';
const SRC_CPIC = 'CPIC guideline';

export const DDI_RULES: DdiRule[] = [
  // Bleeding
  { a: 'warfarin', b: ['antiplatelet', 'nsaid'], severity: 'major', effect: 'Additive risk of bleeding (GI and intracranial).', mechanism: 'Antiplatelet / GI mucosal effect plus anticoagulation.', management: 'Avoid the combination when possible; if required, gastroprotection (PPI) and closer INR monitoring.', source: SRC_LABEL },
  { a: ['rivaroxaban', 'apixaban', 'dabigatran', 'edoxaban'], b: ['antiplatelet', 'nsaid'], severity: 'major', effect: 'Markedly increased major bleeding.', mechanism: 'Combined anticoagulant and antiplatelet / NSAID effects.', management: 'Only with a documented indication; add PPI gastroprotection; reassess need.', source: SRC_LABEL },
  { a: 'warfarin', b: ['fluconazole', 'metronidazole', 'trimethoprim-sulfamethoxazole', 'amiodarone', 'fluvoxamine', 'clarithromycin', 'erythromycin'], severity: 'major', effect: 'INR rises; bleeding risk.', mechanism: 'CYP2C9 / CYP3A4 inhibition reduces warfarin clearance.', management: 'Reduce warfarin dose empirically per protocol and check INR within 3–5 days.', source: SRC_LEX },
  { a: 'warfarin', b: ['rifampin', 'rifabutin', 'carbamazepine', 'phenytoin', 'st-johns-wort'], severity: 'major', effect: 'INR falls; loss of anticoagulation, thrombosis risk.', mechanism: 'Enzyme induction raises warfarin metabolism.', management: 'Expect a higher warfarin requirement; monitor INR closely during and 1–2 weeks after.', source: SRC_LEX },
  { a: 'warfarin', b: 'herb-bleeding', severity: 'moderate', effect: 'Increased bleeding (case reports for ginkgo, danshen, ginseng, high-dose fish oil).', mechanism: 'Antiplatelet / pharmacodynamic potentiation.', management: 'Discourage the combination or monitor INR closely.', source: SRC_LEX },
  { a: 'aspirin', b: 'ibuprofen', severity: 'moderate', effect: 'Ibuprofen blocks aspirin\u2019s antiplatelet protection.', mechanism: 'Competitive COX-1 occupancy.', management: 'Take ibuprofen ≥ 8 h before or ≥ 30 min (up to 2 h) after immediate-release aspirin, or use a different analgesic.', source: SRC_LABEL },
  { a: 'clopidogrel', b: ['omeprazole', 'esomeprazole'], severity: 'major', effect: 'Reduced clopidogrel activation → stent thrombosis risk.', mechanism: 'CYP2C19 inhibition.', management: 'Prefer pantoprazole; or an alternative antiplatelet per cardiology.', source: SRC_LABEL },
  { a: 'nsaid', b: ['sertraline', 'fluoxetine', 'paroxetine', 'citalopram', 'escitalopram', 'venlafaxine', 'duloxetine'], severity: 'moderate', effect: 'GI bleeding.', mechanism: 'SSRI/SNRI platelet serotonin depletion plus NSAID gastropathy.', management: 'Gastroprotection (PPI) when combined.', source: SRC_LEX },
  { a: 'nsaid', b: ['prednisone', 'methylprednisolone', 'dexamethasone'], severity: 'moderate', effect: 'GI ulceration and bleeding.', mechanism: 'Additive mucosal injury.', management: 'Avoid; if unavoidable, PPI and lowest effective doses.', source: SRC_LEX },
  // Haemodynamics / kidneys
  { a: ['ace', 'arb'], b: ['spironolactone', 'eplerenone', 'amiloride', 'triamterene', 'potassium'], severity: 'major', effect: 'Hyperkalaemia.', mechanism: 'Aldosterone suppression plus RAAS blockade.', management: 'Check potassium and creatinine within 1–2 weeks; avoid in renal impairment.', source: SRC_LABEL },
  { a: ['ace', 'arb'], b: 'nsaid', severity: 'moderate', effect: 'Acute kidney injury, hyperkalaemia, blunted antihypertensive effect.', mechanism: 'Loss of compensatory afferent vasodilation.', management: 'Monitor renal function and potassium; avoid prolonged combined use.', source: SRC_LEX },
  { a: ['ace', 'arb'], b: ['thiazide', 'loop-diuretic'], severity: 'moderate', effect: 'Hypotension, renal impairment ("triple whammy" with an NSAID).', mechanism: 'Volume depletion plus RAAS blockade.', management: 'Check renal function and electrolytes after starting; rise slowly.', source: SRC_LEX },
  { a: 'sildenafil', b: 'nitrate', severity: 'contraindicated', effect: 'Severe, potentially fatal hypotension.', mechanism: 'Additive NO/cGMP vasodilation.', management: 'Never combine; allow ≥ 24 h (sildenafil/vardenafil) or 48 h (tadalafil) before a nitrate.', source: SRC_LABEL },
  { a: ['tadalafil', 'vardenafil'], b: 'nitrate', severity: 'contraindicated', effect: 'Severe, potentially fatal hypotension.', mechanism: 'Additive NO/cGMP vasodilation.', management: 'Never combine; observe the labelled wash-out interval.', source: SRC_LABEL },
  { a: ['sildenafil', 'tadalafil', 'vardenafil'], b: ['doxazosin', 'terazosin', 'tamsulosin'], severity: 'moderate', effect: 'Symptomatic hypotension.', mechanism: 'Additive vasodilation.', management: 'Stable alpha-blocker dose first; start PDE5 inhibitor at a low dose.', source: SRC_LABEL },
  { a: 'lithium', b: ['ace', 'arb', 'nsaid', 'thiazide', 'loop-diuretic'], severity: 'major', effect: 'Lithium toxicity (tremor, confusion, renal injury).', mechanism: 'Reduced lithium clearance.', management: 'Check lithium level and renal function; reduce lithium if needed.', source: SRC_LABEL },
  { a: 'metformin', b: 'iodinated-contrast', severity: 'moderate', effect: 'Lactic acidosis in renal impairment.', mechanism: 'Contrast-induced nephropathy reduces metformin clearance.', management: 'Hold metformin around the contrast procedure per protocol (eGFR-dependent) and restart after renal function is checked.', source: SRC_LABEL },
  { a: 'metformin', b: 'alcohol', severity: 'moderate', effect: 'Lactic acidosis risk; hypoglycaemia with heavy drinking.', mechanism: 'Alcohol inhibits lactate clearance.', management: 'Avoid heavy alcohol; warn about binge drinking.', source: SRC_LABEL },
  { a: 'aminoglycoside', b: ['loop-diuretic', 'vancomycin'], severity: 'moderate', effect: 'Ototoxicity and nephrotoxicity.', mechanism: 'Additive hair-cell / tubular injury.', management: 'Monitor hearing and renal function; avoid concurrent use.', source: SRC_LEX },
  // Metabolic (CYP) interactions
  { a: ['simvastatin', 'atorvastatin'], b: ['clarithromycin', 'erythromycin', 'itraconazole', 'ketoconazole', 'voriconazole', 'ritonavir', 'nelfinavir', 'saquinavir', 'grapefruit'], severity: 'major', effect: 'Myopathy / rhabdomyolysis.', mechanism: 'CYP3A4 inhibition (or food effect for grapefruit) raises statin exposure.', management: 'Suspend the statin or switch to pravastatin/rosuvastatin during treatment; cap simvastatin dose per label.', source: SRC_LABEL },
  { a: ['simvastatin', 'atorvastatin'], b: ['amiodarone', 'diltiazem', 'verapamil'], severity: 'major', effect: 'Myopathy.', mechanism: 'CYP3A4 inhibition.', management: 'Do not exceed the labelled simvastatin cap (20 mg with amiodarone, 10 mg with diltiazem/verapamil); or choose pravastatin.', source: SRC_LABEL },
  { a: ['simvastatin', 'atorvastatin', 'rosuvastatin'], b: 'gemfibrozil', severity: 'major', effect: 'Myopathy / rhabdomyolysis.', mechanism: 'CYP2C8 / OATP1B1 inhibition and glucuronidation.', management: 'Avoid the combination; fenofibrate is the preferred fibrate with a statin.', source: SRC_LABEL },
  { a: 'theophylline', b: ['ciprofloxacin', 'fluvoxamine'], severity: 'major', effect: 'Theophylline toxicity (seizures, arrhythmia).', mechanism: 'CYP1A2 inhibition.', management: 'Reduce theophylline dose by ~50% and check levels.', source: SRC_LEX },
  { a: 'theophylline', b: ['rifampin', 'carbamazepine', 'phenytoin', 'st-johns-wort'], severity: 'moderate', effect: 'Sub-therapeutic theophylline.', mechanism: 'CYP1A2 induction.', management: 'Check theophylline level; increase dose as needed.', source: SRC_LEX },
  { a: 'digoxin', b: ['amiodarone', 'verapamil', 'clarithromycin'], severity: 'moderate', effect: 'Digoxin toxicity (nausea, arrhythmia).', mechanism: 'P-glycoprotein inhibition.', management: 'Halve digoxin dose when starting amiodarone; check levels.', source: SRC_LABEL },
  { a: 'methotrexate', b: ['nsaid', 'trimethoprim-sulfamethoxazole', 'omeprazole', 'pantoprazole', 'esomeprazole'], severity: 'major', effect: 'Methotrexate toxicity (myelosuppression, hepatotoxicity).', mechanism: 'Reduced renal excretion and protein-binding displacement.', management: 'Avoid; if unavoidable, monitor CBC, LFT and methotrexate level.', source: SRC_LABEL },
  { a: 'colchicine', b: ['clarithromycin', 'itraconazole', 'ketoconazole', 'fluconazole', 'ritonavir', 'grapefruit', 'diltiazem', 'verapamil'], severity: 'major', effect: 'Colchicine toxicity (diarrhoea, myelosuppression, rhabdomyolysis).', mechanism: 'CYP3A4 / P-gp inhibition.', management: 'Reduce or interrupt colchicine during treatment.', source: SRC_LABEL },
  { a: 'allopurinol', b: ['azathioprine', 'mercaptopurine'], severity: 'major', effect: 'Severe myelosuppression.', mechanism: 'Xanthine oxidase inhibition blocks thiopurine metabolism.', management: 'Reduce thiopurine dose to 25–33% of the usual dose; monitor CBC.', source: SRC_LABEL },
  { a: ['cyclosporine', 'tacrolimus'], b: ['clarithromycin', 'erythromycin', 'diltiazem', 'verapamil', 'fluconazole', 'itraconazole', 'ketoconazole', 'grapefruit'], severity: 'major', effect: 'Immunosuppressant toxicity (nephrotoxicity).', mechanism: 'CYP3A4/P-gp inhibition.', management: 'Reduce dose and follow therapeutic drug monitoring.', source: SRC_LABEL },
  { a: ['cyclosporine', 'tacrolimus'], b: ['rifampin', 'st-johns-wort', 'carbamazepine', 'phenytoin'], severity: 'major', effect: 'Under-immunosuppression → graft rejection.', mechanism: 'CYP3A4 induction.', management: 'Increase dose with drug-level monitoring.', source: SRC_LABEL },
  { a: ['cyclosporine', 'tacrolimus'], b: ['diltiazem', 'verapamil'], severity: 'moderate', effect: 'Higher immunosuppressant levels.', mechanism: 'CYP3A4 inhibition.', management: 'Dose with therapeutic drug monitoring.', source: SRC_LEX },
  { a: 'lamotrigine', b: 'valproate', severity: 'major', effect: 'Lamotrigine levels rise several-fold → rash, SJS risk.', mechanism: 'Valproate inhibits glucuronidation.', management: 'Halve the lamotrigine dose (or more) and titrate slowly.', source: SRC_LABEL },
  { a: 'lamotrigine', b: ['carbamazepine', 'phenytoin', 'oxcarbazepine', 'phenobarbital', 'rifampin'], severity: 'moderate', effect: 'Lamotrigine levels fall; loss of seizure control.', mechanism: 'Glucuronidation induction.', management: 'Lamotrigine dose may need doubling; follow levels/clinical response.', source: SRC_LABEL },
  { a: 'norgestrel', b: ['rifampin', 'carbamazepine', 'phenytoin', 'st-johns-wort', 'efavirenz', 'bosentan'], severity: 'major', effect: 'Contraceptive failure.', mechanism: 'CYP3A4 induction.', management: 'Use a non-hormonal or higher-dose method and emergency backup.', source: SRC_LABEL },
  { a: 'levothyroxine', b: ['calcium', 'iron', 'aluminum-hydroxide'], severity: 'moderate', effect: 'Lower levothyroxine absorption → hypothyroidism.', mechanism: 'Binding / chelation in the gut.', management: 'Separate by at least 4 hours; recheck TSH.', source: SRC_LABEL },
  // CNS
  { a: 'opioid', b: 'benzodiazepine', severity: 'major', effect: 'Respiratory depression, sedation, death.', mechanism: 'Additive CNS depression.', management: 'Avoid; if unavoidable, lowest doses, naloxone available, monitor.', source: SRC_LABEL },
  { a: 'opioid', b: 'alcohol', severity: 'major', effect: 'Respiratory depression.', mechanism: 'Additive CNS depression.', management: 'Avoid alcohol.', source: SRC_LABEL },
  { a: 'benzodiazepine', b: 'alcohol', severity: 'major', effect: 'Profound sedation, respiratory depression.', mechanism: 'Additive CNS depression.', management: 'Avoid alcohol.', source: SRC_LABEL },
  { a: ['ssri', 'snri', 'amitriptyline', 'trazodone', 'mirtazapine'], b: 'maoi', severity: 'contraindicated', effect: 'Serotonin syndrome.', mechanism: 'Monoamine accumulation.', management: 'Allow the labelled wash-out (e.g. 14 days, 5 weeks for fluoxetine) between MAOI and serotonergic drug.', source: SRC_LABEL },
  { a: ['ssri', 'snri', 'amitriptyline'], b: 'tramadol', severity: 'major', effect: 'Serotonin syndrome; seizures.', mechanism: 'Additive serotonergic effect; tramadol lowers seizure threshold.', management: 'Avoid; if unavoidable, watch for agitation, hyperthermia, clonus.', source: SRC_LEX },
  { a: ['ssri', 'snri'], b: ['rizatriptan', 'sumatriptan'], severity: 'moderate', effect: 'Serotonin syndrome (rare).', mechanism: 'Additive serotonergic effect.', management: 'Educate on symptoms; usually combinable at standard doses.', source: SRC_LEX },
  { a: 'tramadol', b: ['carbamazepine', 'phenytoin'], severity: 'moderate', effect: 'Reduced analgesia; seizure-risk interaction.', mechanism: 'CYP3A4 induction lowers tramadol exposure.', management: 'Consider a different analgesic.', source: SRC_LEX },
  { a: ['codeine', 'tramadol', 'oxycodone'], b: ['fluoxetine', 'paroxetine', 'bupropion'], severity: 'moderate', effect: 'Reduced analgesia (codeine/tramadol) or higher oxycodone exposure.', mechanism: 'CYP2D6 inhibition.', management: 'Consider a non-CYP2D6-dependent analgesic.', source: SRC_LEX },
  { a: 'valproate', b: 'topiramate', severity: 'major', effect: 'Hyperammonaemic encephalopathy.', mechanism: 'Pharmacodynamic interaction.', management: 'Monitor ammonia and mental status.', source: SRC_LABEL },
  // Others
  { a: 'warfarin', b: 'levothyroxine', severity: 'moderate', effect: 'Warfarin sensitivity when thyroid status changes.', mechanism: 'Thyroid hormone changes clotting factor catabolism.', management: 'Recheck INR after any levothyroxine dose change.', source: SRC_LEX },
  { a: ['warfarin', 'rivaroxaban', 'apixaban', 'dabigatran'], b: ['sildenafil', 'tadalafil', 'vardenafil'], severity: 'minor', effect: 'Slightly more bleeding (e.g. epistaxis).', mechanism: 'Mild platelet effect.', management: 'No routine change.', source: SRC_LEX },
  { a: 'paracetamol', b: 'warfarin', severity: 'moderate', effect: 'INR rise with regular high-dose paracetamol.', mechanism: 'Unclear (NAPQI / vitamin K).', management: 'Keep paracetamol ≤ 2 g/day when on warfarin; monitor INR.', source: SRC_LEX },
  { a: 'paracetamol', b: 'alcohol', severity: 'moderate', effect: 'Hepatotoxicity.', mechanism: 'CYP2E1 induction increases NAPQI.', management: 'Avoid regular use with chronic alcohol; keep ≤ 2 g/day.', source: SRC_LABEL },
  { a: 'fluconazole', b: ['simvastatin', 'atorvastatin', 'colchicine', 'tacrolimus', 'cyclosporine'], severity: 'major', effect: 'Toxicity of the CYP3A4/CYP2C9 substrate.', mechanism: 'CYP inhibition.', management: 'Reduce or hold the substrate; monitor levels.', source: SRC_LABEL },
  { a: 'fluconazole', b: 'celecoxib', severity: 'moderate', effect: 'Higher celecoxib exposure.', mechanism: 'CYP2C9 inhibition.', management: 'Consider a lower celecoxib dose.', source: SRC_LABEL },
  { a: 'rifampin', b: 'warfarin', severity: 'major', effect: 'INR falls sharply.', mechanism: 'CYP induction.', management: 'Warfarin dose often doubles; frequent INR checks.', source: SRC_LEX },
  { a: 'metformin', b: 'contrast', severity: 'moderate', effect: 'Lactic acidosis if contrast nephropathy occurs.', mechanism: 'Reduced clearance.', management: 'Hold metformin around contrast per local protocol.', source: SRC_LABEL },
];

/** Expand a rule side (ingredient keys or drug classes) to ingredient keys. */
function expand(side: DdiRule['a']): Set<string> {
  const out = new Set<string>();
  for (const item of Array.isArray(side) ? side : [side]) {
    const members = CLASS_MEMBERS[item as DrugClass];
    if (members) for (const member of members) out.add(member);
    else out.add(item);
  }
  return out;
}

const EXPANDED = DDI_RULES.map((rule) => ({ rule, a: expand(rule.a), b: expand(rule.b) }));
const SEVERITY_RANK: Record<Severity, number> = { contraindicated: 3, major: 2, moderate: 1, minor: 0 };

/** Every rule that applies to two ingredients, most severe first. */
export function interactionsBetween(a: string, b: string): DdiRule[] {
  if (a === b) return [];
  return EXPANDED.filter(({ a: left, b: right }) => (left.has(a) && right.has(b)) || (left.has(b) && right.has(a)))
    .map((hit) => hit.rule)
    .sort((x, y) => SEVERITY_RANK[y.severity] - SEVERITY_RANK[x.severity]);
}

export type SeverityRank = Severity;

export { SEVERITY_RANK };

// ---------------------------------------------------------------------------
// Free-text normalisation
// ---------------------------------------------------------------------------

export interface NormalisedDrug {
  input: string;
  key?: string;
  ingredient?: Ingredient;
  /** Ingredient keys after splitting fixed-dose combinations. */
  components: string[];
  matchedAlias?: string;
}

const DOSE_NOISE = /\d+(?:\.\d+)?\s*(?:mg|mcg|ug|g|ml|iu|%|片|粒|袋|支|喷|毫克|微克)/gi;
const PUNCT = /[，,。；;、/（）()[\]【】:：]/g;

function escapeRe(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/** Map free text (brand, generic, Chinese, English, with dose noise) to an ingredient. */
export function normalizeDrug(input: string): NormalisedDrug {
  const text = input.toLowerCase().replace(DOSE_NOISE, ' ').replace(PUNCT, ' ').replace(/\s+/g, ' ').trim();
  let best: { ingredient: Ingredient; alias: string } | undefined;
  for (const ingredient of INGREDIENTS) {
    for (const alias of ingredient.aliases) {
      if (alias.length < 2) continue;
      // Latin aliases must sit on word boundaries ("ann" must not match "annual"); Han aliases match as substrings.
      const hit = /^[a-z0-9 .'-]+$/.test(alias) ? new RegExp(`(?<![a-z0-9])${escapeRe(alias)}(?![a-z0-9])`).test(text) : text.includes(alias);
      if (hit && (!best || alias.length > best.alias.length)) best = { ingredient, alias };
    }
  }
  if (!best) return { input, components: [] };
  return { input, key: best.ingredient.key, ingredient: best.ingredient, components: COMPOUNDS[best.ingredient.key] ?? [best.ingredient.key], matchedAlias: best.alias };
}

// ---------------------------------------------------------------------------
// Allergy cross-check
// ---------------------------------------------------------------------------

export interface AllergyWarning {
  candidate: string;
  allergen: string;
  basis: 'same ingredient' | 'same class' | 'possible cross-reactivity';
  severity: 'high' | 'moderate' | 'low';
  note: string;
}

/** Class-level allergy terms that patients use without naming a drug. */
const ALLERGEN_CLASS_TERMS: Array<{ re: RegExp; classes: DrugClass[]; keys: string[] }> = [
  { re: /青霉素|盘尼西林|阿莫西林|氨苄|penicillin|amoxicillin|ampicillin/i, classes: ['penicillin'], keys: [] },
  { re: /头孢|cephalosporin|cef[a-z]+/i, classes: ['cephalosporin'], keys: [] },
  { re: /磺胺|sulfa/i, classes: ['sulfonamide'], keys: [] },
  { re: /阿司匹林|解热镇痛|止痛药|退烧药|布洛芬|nsaid|aspirin|ibuprofen/i, classes: ['nsaid'], keys: ['aspirin', 'paracetamol'] },
  { re: /他汀|statin/i, classes: ['statin'], keys: [] },
  { re: /造影剂|碘|contrast|iodine/i, classes: ['contrast'], keys: [] },
  { re: /可待因|阿片|吗啡|opioid|codeine|morphine/i, classes: ['opioid'], keys: [] },
  { re: /喹诺酮|沙星|quinolone|floxacin/i, classes: ['fluoroquinolone'], keys: [] },
  { re: /大环内酯|红霉素|macrolide|erythromycin/i, classes: ['macrolide'], keys: [] },
];

/** Which allergies a candidate drug touches: exact ingredient, same class, or known cross-reactivity. */
export function allergyWarnings(candidates: NormalisedDrug[], allergies: Array<{ text: string; reaction?: string }>): AllergyWarning[] {
  const out: AllergyWarning[] = [];
  for (const allergy of allergies) {
    const allergenDrug = normalizeDrug(allergy.text ?? '');
    const classes = new Set<DrugClass>(allergenDrug.ingredient?.classes ?? []);
    const keys = new Set<string>(allergenDrug.components ?? []);
    for (const term of ALLERGEN_CLASS_TERMS) {
      if (!term.re.test(allergy.text ?? '')) continue;
      term.classes.forEach((c) => classes.add(c));
      term.keys.forEach((k) => keys.add(k));
    }
    if (!classes.size && !keys.size) continue;
    for (const candidate of candidates) {
      if (!candidate.ingredient) continue;
      const sameIngredient = candidate.components.some((c) => keys.has(c));
      const sharedClass = candidate.ingredient.classes.filter((c) => classes.has(c));
      const candidateClasses = candidate.ingredient.classes;
      if (sameIngredient) {
        out.push({ candidate: candidate.input, allergen: allergy.text, basis: 'same ingredient', severity: 'high', note: `Candidate is the drug the allergy list names${allergy.reaction ? ` (recorded reaction: ${allergy.reaction})` : ''}.` });
      } else if (sharedClass.length) {
        out.push({ candidate: candidate.input, allergen: allergy.text, basis: 'same class', severity: 'moderate', note: `Shares the class ${sharedClass.join('/')} with the recorded allergen — check whether the reaction was immune-mediated.` });
      } else if (classes.has('penicillin') && candidateClasses.includes('cephalosporin')) {
        out.push({ candidate: candidate.input, allergen: allergy.text, basis: 'possible cross-reactivity', severity: 'low', note: 'Cephalosporins after a penicillin allergy: cross-reactivity is low (~1–2%), highest with similar side chains (e.g. amoxicillin ↔ cephalexin/cefaclor). Avoid only after severe immediate reactions with aminopenicillins, or choose a different side-chain class.' });
      }
    }
  }
  return out;
}
