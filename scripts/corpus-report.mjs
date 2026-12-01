/** Build a readable corpus report from recorded evidence and an independent audit. */
import { readFileSync, writeFileSync, existsSync } from 'node:fs';
import { resolve, dirname } from 'node:path';
const option = (name, fallback) => { const i = process.argv.indexOf(name); return i < 0 ? fallback : process.argv[i + 1]; };
const auditPath = resolve(option('--audit', 'scratch/corpus-1791720260338/independent-audit.json'));
const directory = dirname(auditPath);
const audit = JSON.parse(readFileSync(auditPath, 'utf8'));
const missing = [audit.inventory, audit.initialTranslationReport, audit.visualRetryReport, ...audit.findings.flatMap(issue => issue.evidence)]
  .filter(path => !existsSync(resolve(directory, path)));
if (missing.length) throw new Error(`Evidence files missing: ${missing.join(', ')}`);
const inventory = JSON.parse(readFileSync(resolve(directory, audit.inventory), 'utf8'));
const output = resolve(option('--output', resolve(directory, 'independent-audit.md')));
const link = (name, path) => `[${name}](</${resolve(directory, path).replaceAll('\\', '/')}>)`;
const cell = value => String(value ?? '').replaceAll('|', '\\|').replaceAll('\n', ' ');
const retryPath = resolve(directory, audit.visualRetryReport);
const retry = existsSync(retryPath) ? JSON.parse(readFileSync(retryPath, 'utf8')) : {};
const completed = retry.finishedAt !== undefined;
const rows = [
  '# 参考论文实测独立审核', '',
  `更新：${new Date().toISOString()}。审核者：Codex；依据原文、实际译文及 Electron PNG 独立检查，不采用 Step 5 自评作为通过标准。`, '',
  '**结论：预验收质量未通过。全库源结构清点完成，全库云端逐篇翻译仍待测。**', '',
  `${inventory.totals.pdfFiles} 个 PDF，${inventory.totals.uniquePapers} 篇独立案例、${inventory.totals.pages} 页、${inventory.totals.translatableBlocks} 个可译块；重复 ${inventory.totals.duplicateFiles} 个，致命解析失败 ${inventory.totals.parserFailures} 个。${inventory.totals.flaggedPages} 个风险页仅为启发式标记。`, '',
  '## 真实云端预验收', '',
  'Attention 原论文第 3–4 页，共 23 个可译块，使用 step-5-preview / Step Plan。23 次真实初译全部提交，输入 9623 / 输出 23347 token；完整块数不能证明内容完整或数学关系正确。', '',
  `复测：${completed ? '已结束' : '仍在运行'}，${retry.requests?.length ?? 0} 次视觉调用，${retry.reviews?.length ?? 0}/${retry.expectedReviews ?? 4} 份报告。程序状态：${retry.status ?? 'running'}。模型自评、未解决项和用量见 ${link('真实调用报告', audit.visualRetryReport)}。`, '',
  audit.realLoopResult ?? '', '',
  `初译记录：${link('23 次请求与用量', audit.initialTranslationReport)}；${link('原文与初译逐块对照', 'canary-live/paper-01-2867af99/initial-translations.json')}。`, '',
  '## 独立发现', '',
];
for (const issue of audit.findings) {
  rows.push(`### ${issue.id} · ${issue.severity}`, '', issue.finding, '',
    `原论文页：${[].concat(issue.pageInOriginal).join('、')}；节点：${issue.nodeIds.length ? issue.nodeIds.join('、') : '页级审校任务'}。`, '',
    ...issue.evidence.map((path, i) => `- ${link(`证据 ${i + 1}`, path)}`), '');
}
rows.push('## 全库清单', '', '此表的待测表示完整论文尚未完成独立译文审核，不把源结构解析成功记为翻译通过。两页预验收不代表 NIPS 论文的整篇审核。', '',
  '| ID | PDF | 页 | 可译块 | 风险页 | 完整论文质量 |', '|---|---|---:|---:|---:|---|',
  ...inventory.papers.map(p => `| ${p.id} | ${cell(p.name)} | ${p.pageCount ?? '?'} | ${p.translatable ?? 0} | ${p.pages.filter(q => q.issues.length).length} | ${p.translatable > 0 ? '待测' : '无原生文本；转录不支持'} |`), '',
  '## 本轮源结构修复', '', ...audit.sourceFixes.map(text => `- ${text}`), '',
  '## 审核边界', '', ...audit.limitations.map(text => `- ${text}`), '',
  '## 重复文件', '', ...inventory.duplicates.map(d => `- ${d.name} → ${d.original}`), '');
writeFileSync(output, rows.join('\n'));
console.log(`Independent report: ${output}`);
