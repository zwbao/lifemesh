/** Operational questions should not require disclosing a clinical record. */
import type { ImportFacts } from '@lifemesh/dsh-health-core/contracts';
import { defineTool, textBlocks } from '@lifemesh/dsh-health-core/host';
import { auditTool, fail, json, resolveProfile, type CopilotServices, type JsonValue } from './context.ts';

// Only computed counts are formatted. A bare six-digit count in JSON can
// legitimately look like a phone number to the PII firewall. Do not relax
// the detector, or reinterpret placeholders as counts.
const count = (n: number) => n.toLocaleString('en-US');
// Counts and coarse time ranges only. Never inspect a report name to infer a date.
export function omicsCoverage(omics: ImportFacts['omics']) {
  const lines: string[] = [];
  if (omics.datasets !== undefined) {
    lines.push(`独立组学数据集 ${count(omics.datasets)} 份，已知采样年（至多最近 12 年）${omics.collectionYears?.join('、') || '无'}，采样时间未知 ${count(omics.undated ?? 0)} 份。`);
  }
  const f = omics.features;
  if (f) lines.push(`已提取组学特征共 ${count(f.total)} 条，其中菌群分类 ${count(f.microbial)} 条、表观时钟 ${count(f.clocks)} 条。零条不能排除有相应原件。`);
  const v = omics.variantIndexes, m = omics.methylation;
  lines.push(`变异索引已就绪 ${count(v.ready)} 份，处理中 ${count(v.pending)} 份，失败 ${count(v.failed)} 份，其中缺少坐标转换文件 ${count(v.missingCoordinateMap)} 份。`,
    `甲基化表格 ${count(m.tables)} 份，支持按编号查询 ${count(m.queryableSites)} 个位点。位点数不是特征数或生物年龄。`);
  return lines;
}

export function renderImportFacts(_args: unknown, value: JsonValue) {
  const { files, labs, wearables, omics, directions } = value as unknown as Partial<ImportFacts> & { directions: string[] };
  const lines = ['当前档案，本机对账。只回答用户问的部分，原件、已解析记录、待核对项目分开计数。'];
  if (files) {
    lines.push(`加密原件 ${count(files.encryptedOriginals)} 份，其中仅存原件 ${count(files.archivedOnly)} 份。已跳过重复 ${count(files.repeatsSkipped)} 次。不能据此确定某个文件名。`,
      `待核对 ${count(files.reviews)} 份，共 ${count(files.reviewItems)} 条。失败尝试 ${count(files.failedAttempts)} 次，其中空间不足 ${count(files.insufficientSpace)} 次。`);
    if (files.processing || files.waitingForDefinition) lines.push(`处理中 ${count(files.processing)} 份，等待检测定义 ${count(files.waitingForDefinition)} 份。`);
  }
  if (labs) lines.push(`化验已索引 ${count(labs.indexed)} 条，近 24 个月 ${count(labs.last730Days)} 条。记录月份（至多最近 12 个）${labs.months?.join("、") || "未知"}。`);
  if (wearables) {
    lines.push(`穿戴累计写入 ${count(wearables.stored)} 条，共 ${count(wearables.metrics)} 项指标，近 30 天 ${count(wearables.last30Days)} 条。`);
    const c = wearables.latestAppleImport;
    if (c && (_args as { area?: string })?.area === 'wearables') lines.push(`最近一次 Apple 导出的 Record 节点总数为 ${count(c.records)} 条。以下五项相加与原件内 Record 总数一致。`,
      `新增 ${count(c.added)} 条，完全重复 ${count(c.duplicates)} 条，同一设备同一时刻同项合并 ${count(c.merged)} 条，暂未支持 ${count(c.unsupported)} 条，${c.truncated ? '校验或上限过滤' : '校验未通过'} ${count(c.invalid)} 条。`);
  }
  if (omics) lines.push(...omicsCoverage(omics));
  return textBlocks([...lines, ...directions, '只引用看得见的数字，遇到脱敏占位符须说明无法核对，禁止将其序号当成条数。'].join('\n'));
}

export function importStatusTool(services: CopilotServices) {
  return defineTool({
    name: 'health_import_status',
    description: 'Check imported files, pending measurement formats and available adaptation mode, review queue, old reports, duplicates, missing Apple Health rows, missing indexes, or CpG lookup availability. Use this ONCE for coverage and availability questions. Default all includes report months, dated vs undated omics, clock and microbial feature counts. Do not enumerate feature tools. Read-only counts in the active vault. No names, files, readings or individual variants.',
    parameters: {
      area: { type: 'string', enum: ['all', 'files', 'labs', 'wearables', 'omics'], description: 'Apple 健康导入、漏记录或条数对不上时选 wearables。基因或甲基化选 omics。重复文件选 files。涉及多类、总体待办时才选 all。' },
    },
    output: { schema: { type: 'json' }, render: renderImportFacts },
    async execute(args): Promise<JsonValue> {
      const profile = await resolveProfile(services, undefined);
      if (!services.vault.importFacts) fail('当前版本无法核对导入记录，请打开数据金库中的导入记录。', 'no_import_facts');
      const facts = await services.vault.importFacts(profile.profileId);
      const area = args.area ?? 'all';
      const all = area === 'all';
      const directions: string[] = [];
      if((all || area==='files') && facts.files.waitingForDefinition) {
        const status=services.vault.measurements?.status?.();
        directions.push('未识别的表格可在数据金库的检测目录中点查看原表，核对单位、时间和测量方法。不能据此推断具体文件或列名。'+
          (status?.configured && status.discoveryOrigin && !status.expired ?
          '有试点渠道。用户可选择试算新格式，先查现有规则。只在用户主动同意后才调用当前模型匹配公开字段，先本机预览，不自动启用。':
          '当前没有可用的共享试算渠道，不保证会自动识别。请保留原件，不要索取文件内容或路径。'));
      }
      if ((all || area === 'files') && facts.files.reviews) directions.push('数据金库 → 导入记录 → 复核。待核对的项目未计入趋势。');
      if ((all || area === 'files') && facts.files.insufficientSpace) directions.push('空间不足的导入未保存，先释放空间，再单独重试未保存的文件。');
      if ((all || area === 'labs') && facts.labs.indexed > facts.labs.last730Days) directions.push('数据金库 → 化验指标 → 全部历史。近 24 个月不包含更早记录。');
      if (all || area === 'wearables') {
        if (facts.wearables.stored) directions.push('数据金库 → 穿戴时序 → 全部历史。');
        if (area === 'wearables') directions.push('只列这五项和查看路径。数量可对账，部分内容仅保留在加密原件中，不能断言完整导入或没有遗漏。未支持项仅指未映射的 Record，不推测其具体类型或举例。');
      }
      if (all || area === 'omics') {
        if (facts.omics.variantIndexes.failed) directions.push('变异索引失败的文件暂不可按区间查询，不能据此认定没有变异。');
        if (facts.omics.variantIndexes.missingCoordinateMap) directions.push('索引缺少坐标转换文件，需先配置该依赖再重建索引。');
        if (facts.omics.methylation.tables) directions.push('数据金库 → 生物组学 → 甲基化位点，输入完整编号在本机查询。');
      }
      await auditTool(services, 'health_import_status', { area }, profile.profileId);
      return json({
        scope: '当前档案。累计任务数和文件数分开统计。重复次数不能证明是某一特定文件。',
        ...(all || area === 'files' ? { files: facts.files } : {}),
        ...(all || area === 'labs' ? { labs: facts.labs } : {}),
        ...(all || area === 'wearables' ? { wearables: facts.wearables } : {}),
        ...(all || area === 'omics' ? { omics: facts.omics } : {}),
        directions,
      });
    },
  });
}
