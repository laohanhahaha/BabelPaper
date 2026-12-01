/** Local paper/translation audit. No model call and no credentials. */
import { readFileSync, mkdirSync, writeFileSync, readdirSync, existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { createHash } from 'node:crypto';
import { pdfLoader, createAnalysisState } from '../packages/engine/src/pdf/source';
const root = process.argv[2]!;
const output = resolve(root, 'scratch', `quality-${Date.now()}`); mkdirSync(output, { recursive: true });
const report: any = { scope: 'Native PDF structural regression and mechanical translation checks; human scoring remains separate.', papers: [], translation: {} };
for (const name of ['resnet', 'attention']) {
  const data = new Uint8Array(readFileSync(resolve(root, `samples/${name}.pdf`)));
  const pdf = await pdfLoader.load(data, `${name}.pdf`); const state = createAnalysisState();
  const blocks = [];
  try { for (const page of pdf.pages) blocks.push(...await pdf.analyzePage(page.index, state)); }
  finally { await pdf.close(); }
  const problems = [];
  const ids = new Set(blocks.map((b) => b.id));
  for (const b of blocks) {
    const page = pdf.pages[b.pageIndex]!;
    if (b.bbox.some((n) => !Number.isFinite(n)) || b.bbox[2] <= b.bbox[0] || b.bbox[3] <= b.bbox[1]) problems.push(`${b.id}: invalid bbox`);
    if (b.bbox[0] < -2 || b.bbox[1] < -2 || b.bbox[2] > page.width + 2 || b.bbox[3] > page.height + 2) problems.push(`${b.id}: out of page`);
    if (b.captionOf && !ids.has(b.captionOf)) problems.push(`${b.id}: dangling caption`);
    for (const line of b.lines) {
      if (b.sourceText.slice(line.offset, line.offset + line.text.length) !== line.text) problems.push(`${b.id}: line range mismatch`);
      if (line.charX && line.charX.length !== line.text.length + 1) problems.push(`${b.id}: character boundary mismatch`);
    }
  }
  const kinds: Record<string, number> = {};
  for (const b of blocks) kinds[b.kind] = (kinds[b.kind] ?? 0) + 1;
  if (!kinds.title || !kinds.paragraph || !kinds.figure || !kinds.caption || !state.references.length) problems.push('required academic structures missing');
  report.papers.push({ name, sha256: createHash('sha256').update(data).digest('hex'), pages: pdf.pages.length, blocks: blocks.length, kinds,
    references: state.references.length, problems, passed: problems.length === 0 });
  writeFileSync(resolve(output, `${name}-blocks.json`), JSON.stringify(blocks, null, 2));
}
const evidenceArg = process.argv.indexOf('--evidence');
const scratch = resolve(root, 'scratch');
const latest = readdirSync(scratch).filter((name) => /^paper-experience-\d+$/.test(name) && existsSync(resolve(scratch, name, 'report.json'))).sort().at(-1);
const evidence = evidenceArg >= 0 ? resolve(root, process.argv[evidenceArg + 1]!) : latest ? resolve(scratch, latest, 'report.json') : null;
const previous = evidence ? JSON.parse(readFileSync(evidence, 'utf8')) : null;
const translations = (previous?.translations ?? []) as Array<{page: number; kind: string; source: string; target: string; state: string}>;
const citation = /\[\d+(?:\s*[-–,]\s*\d+)*\]/g;
const tokens = (text: string) => [...text.matchAll(citation)].map((m) => m[0].replace(/\s/g, '')).sort();
const citationFailures = translations.filter((t) => JSON.stringify(tokens(t.source)) !== JSON.stringify(tokens(t.target)));
const numberFlags = translations.flatMap((t, i) => {
  const source = t.source.replace(citation, ''); const target = t.target.replace(citation, '');
  const missing = [...new Set([...source.matchAll(/\d+(?:\.\d+)?%?/g)].map((m) => m[0]))].filter((n) => !target.includes(n));
  return missing.length ? [{ index: i, page: t.page, missing, source: t.source, target: t.target }] : [];
});
report.translation = { evidence, blocks: translations.length,
  committed: translations.filter((t) => t.state === 'committed').length, citationFailures,
  numberReviewFlags: numberFlags, note: 'Numeric flags require review: Chinese numeral spelling and footnote markers can differ. This is not a semantic quality score.' };
const selected = [...new Set([0, 2, 3, 5, ...translations.map((t, i) => ['caption', 'footnote'].includes(t.kind) ? i : -1).filter((i) => i >= 0).slice(0, 4),
  ...numberFlags.map((t) => t.index).slice(0, 4), ...translations.map((t, i) => t.page >= 4 && t.kind === 'paragraph' ? i : -1).filter((i) => i >= 0).slice(0, 4)])].filter((i) => i < translations.length);
const rubric = '每项由人工填写 1–5 分：忠实度、术语一致性、中文可读性。数字/公式/引用遗漏为严重问题；任何严重问题阻止质量验收。须结合原 PDF 核对跨页断句、图注归属及公式图表裁剪。';
const packet = ['# BabelPaper 人工质量评测包', '', `生成日期：${new Date().toISOString()}。本包复用此前 Step 5 的真实译文，不重新调用 API。`, '',
  '自动结构检查及译文标记见同目录 report.json。本包没有预填人工分数，自动检查通过不等于翻译质量通过。', '',
  evidence ? `译文证据：${evidence}` : '没有真实译文证据；请传入 --evidence report.json 后生成翻译评审样本。', '', rubric, '',
  '| 样本 | 页 | 类型 | 忠实度 | 术语 | 可读性 | 严重问题 |', '|---|---|---|---|---|---|---|',
  ...selected.map((i) => `| ${i} | ${translations[i]!.page} | ${translations[i]!.kind} | 待评 | 待评 | 待评 | 待评 |`), '',
  ...selected.flatMap((i) => { const t = translations[i]!; return [`## 样本 ${i} · 第 ${t.page} 页 · ${t.kind}`, '', `原文：${t.source}`, '', `译文：${t.target}`, '', '评审记录：', '']; })];
writeFileSync(resolve(output, 'human-review.md'), packet.join('\n'));
report.mechanicalPassed = report.papers.every((p: any) => p.passed) && !citationFailures.length && report.translation.committed === translations.length;
report.translationQualityAccepted = false;
report.humanReview = 'pending';
writeFileSync(resolve(output, 'report.json'), JSON.stringify(report, null, 2));
console.log(JSON.stringify({ output, mechanicalPassed: report.mechanicalPassed, translationQualityAccepted: false, papers: report.papers, numericReviewFlags: numberFlags.length }, null, 2));
if (!report.mechanicalPassed) process.exitCode = 1;
