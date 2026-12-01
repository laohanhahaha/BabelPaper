/** Read-only batch inspection; does not invoke models or infer quality acceptance. */
import { readFileSync, writeFileSync, existsSync } from 'node:fs';
import { resolve } from 'node:path';
const directory = resolve(process.argv[2] ?? '');
if (!existsSync(resolve(directory, 'batch.json'))) throw new Error('Pass the batch output directory');
const batch = JSON.parse(readFileSync(resolve(directory, 'batch.json'), 'utf8'));
const lineage = existsSync(resolve(directory, 'lineage.json')) ? JSON.parse(readFileSync(resolve(directory, 'lineage.json'), 'utf8').replace(/^\uFEFF/, '')) : null;
const inheritedRequests = lineage?.inherited?.reduce((n, paper) => n + paper.requests, 0) ?? 0;
const inheritedBlocks = lineage?.inherited?.reduce((n, paper) => n + paper.committed, 0) ?? 0;
const rows = batch.papers.map(p => {
  let report;
  try { report = JSON.parse(readFileSync(p.report, 'utf8')); } catch { /* A live checkpoint may still be writing. */ }
  return { ...p, blocks: report?.translations?.filter(t => t.revisionId).length ?? p.translatedBlocks ?? 0,
    requests: report?.requests?.length ?? 0, reviews: report?.reviews?.length ?? p.reviews ?? 0,
    batchIds: (report?.reviews ?? []).filter(review => ['batch-v2', 'defect-v3'].includes(review.workflow)).map(review => review.batchId),
    translationComplete: report?.translationComplete === true, visualComplete: report?.visualComplete === true,
    qualityAccepted: report?.qualityAccepted === true };
});
const totals = { translatedBlocks: rows.reduce((n, p) => n + p.blocks, 0), translatedPapers: rows.filter(p => p.translationComplete).length,
  reviewedPapers: rows.filter(p => p.visualComplete).length, reviews: rows.reduce((n, p) => n + p.reviews, 0),
  combinedReviewBatches: new Set(rows.flatMap(p => p.batchIds)).size, requests: rows.reduce((n, p) => n + p.requests, 0),
  inheritedRequests, inheritedBlocks, newRequests: rows.reduce((n, p) => n + p.requests, 0) - inheritedRequests };
let alive = null;
try { process.kill(batch.pid, 0); alive = true; } catch (e) { if (e.code === 'ESRCH') alive = false; }
const label = { queued: '排队中', 'translation-running': '正在初译', 'visualReview-running': '正在截图审校', 'translated-awaiting-review': '初译完成，待审校',
  'ready-for-independent-audit': '流程完成，待独立审核', 'review-incomplete': '审校未完成', 'translation-incomplete': '初译未完成', failed: '失败', stopped: '已停止' };
const clean = value => String(value).replaceAll('|', '\\|').replaceAll('\n', ' ');
const link = path => `</${resolve(path).replaceAll('\\', '/')}>`;
const limits = batch.executionLimits;
const activePapers = batch.activePapers ?? (batch.currentPaper ? [batch.currentPaper] : []);
const lines = ['# 真实批量测试进度', '', `此页是截至 ${new Date().toLocaleString('zh-CN', { timeZone: 'Asia/Shanghai', hour12: false })}（北京时间）的记录快照；重新运行 corpus-progress 可刷新。`, '',
  `模型：${batch.model}。批次状态：${batch.status}；阶段：${batch.phase ?? '尚未开始'}；测试进程：${alive === true ? '正在运行' : alive === false ? '已退出' : '待确认'}。`, '',
  `范围：${batch.plannedPapers} 篇、${batch.plannedPages} 页、${batch.plannedBlocks} 个可译块。已提交 ${totals.translatedBlocks} 块，初译完成 ${totals.translatedPapers} 篇，整篇双模式审校完成 ${totals.reviewedPapers} 篇。已完成 ${totals.reviews} 个页/模式任务，其中多页联合审校完成 ${totals.combinedReviewBatches} 批；累计 ${totals.requests} 次模型请求（含已启动未返回的请求）。`, '',
  ...(lineage ? [`复用已停止父批次的 ${inheritedBlocks} 个同模型译文块和 ${inheritedRequests} 次历史请求记录；本轮新增 ${totals.newRequests} 次请求，不把历史耗时当成本轮新增耗时。`, ''] : []),
  `执行上限：每次请求 ${limits.requestTimeoutMs / 60000} 分钟，每个审校会话 ${limits.reviewMaxTurns} 次交互 / ${limits.reviewTimeoutMs / 60000} 分钟；上下文 ${batch.contextWindowTokens} token。审校页组按上下文、输出预留和截图预算动态缩小，最多 4 页及两种模式。`, '',
  `活动论文上限：${batch.reviewConcurrency ?? 1} 篇；当前活动论文：${alive ? activePapers.length : 0} 篇。全局模型请求上限 ${batch.concurrency ?? 1}；每篇内部顺序审校，截图渲染排队执行。`, '',
  '流程完成与独立质量通过分别记录。公式、脚注、跨页和跨栏完整性仍需结合实际截图审核，不根据模型自评自动通过。', '',
  '| 论文 | 流程状态 | 当前进度 | 已提交块 | 完成的页/模式任务 | 独立质量 |', '|---|---|---|---:|---:|---|',
  ...rows.map(p => `| [${clean(p.name)}](${link(p.report)}) | ${label[p.status] ?? p.status} | ${clean(p.activity?.state ?? '')} | ${p.blocks} | ${p.reviews} | ${p.qualityAccepted ? '已审核通过' : '待独立审核'} |`), '',
  '## 单列案例', '', ...batch.skipped.map(p => `- ${p.name}：${p.reason}`), ''];
writeFileSync(resolve(directory, 'progress.md'), lines.join('\n'));
console.log(JSON.stringify({ status: batch.status, phase: batch.phase, alive, activePapers: alive ? activePapers.length : 0,
  reviewConcurrency: batch.reviewConcurrency ?? 1, ...totals, report: resolve(directory, 'progress.md') }));
