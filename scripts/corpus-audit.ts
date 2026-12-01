/** Inventory the user's actual corpus with the production parser. No credentials. */
import { readFileSync, readdirSync, mkdirSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { createHash } from 'node:crypto';
import { pdfLoader, createAnalysisState } from '../packages/engine/src/pdf/source';
import { assessSourcePage } from '../packages/engine/src/layout/sourceQuality';
import { isTranslatable, type Block } from '@babelpaper/core';
const root = process.argv[2]!;
const option = (name: string, fallback: string) => { const i = process.argv.indexOf(name); return i < 0 ? fallback : process.argv[i + 1]!; };
const input = resolve(option('--input', resolve(root, '参考论文')));
const output = resolve(option('--output', resolve(root, 'scratch', `corpus-${Date.now()}`)));
mkdirSync(output, { recursive: true });
const report: any = { startedAt: new Date().toISOString(), input, output, scope: 'Native source structure audit, not translation or research merit scoring', papers: [], duplicates: [] };
const hashes = new Map<string, any>();
const save = () => writeFileSync(resolve(output, 'inventory.json'), JSON.stringify(report, null, 2));
for (const name of readdirSync(input).filter(n => /\.pdf$/i.test(n)).sort()) {
  const file = resolve(input, name); const data = new Uint8Array(readFileSync(file));
  const sha256 = createHash('sha256').update(data).digest('hex');
  if (hashes.has(sha256)) { const same = hashes.get(sha256); same.aliases.push(name); report.duplicates.push({ name, original: same.name, sha256 }); save(); continue; }
  const id = `paper-${String(report.papers.length + 1).padStart(2, '0')}-${sha256.slice(0, 8)}`;
  const directory = resolve(output, id); mkdirSync(directory, { recursive: true });
  const item: any = { id, name, file, sha256, bytes: data.length, aliases: [], directory, pages: [], problems: [], qualityAccepted: false };
  report.papers.push(item); hashes.set(sha256, item);
  let pdf;
  try {
    pdf = await pdfLoader.load(data, name); item.title = pdf.title;
    const state = createAnalysisState(); const blocks: Block[] = [];
    for (const page of pdf.pages) {
      const pageBlocks = await pdf.analyzePage(page.index, state); blocks.push(...pageBlocks);
      const quality = assessSourcePage(page, pageBlocks); const issues: string[] = [...quality.reasons];
      for (const b of pageBlocks) for (const line of b.lines) {
        if (b.sourceText.slice(line.offset, line.offset + line.text.length) !== line.text) issues.push(`line-source mismatch: ${b.id}`);
        if (line.charX && line.charX.length !== line.text.length + 1) issues.push(`character boundaries mismatch: ${b.id}`);
      }
      const kinds: Record<string, number> = {}; for (const b of pageBlocks) kinds[b.kind] = (kinds[b.kind] ?? 0) + 1;
      const text = pageBlocks.map(b => b.sourceText).join('\n');
      const translatable = pageBlocks.filter(b => isTranslatable(b.kind));
      const fragments = pageBlocks.filter(b => b.kind === 'paragraph' && b.sourceText.length < 80).length;
      item.pages.push({ index: page.index, width: page.width, height: page.height, blocks: pageBlocks.length, kinds, translatable: translatable.length,
        textChars: text.length, cjkChars: (text.match(/[\u3400-\u9fff]/g) ?? []).length, quality: quality.state, issues: [...new Set(issues)],
        shortParagraphs: fragments, risk: issues.length * 5 + fragments + (kinds.equation ?? 0) + (kinds.table ?? 0) * 2 + (kinds.caption ?? 0),
        firstText: text.slice(0, 250), lastText: text.slice(-250) });
    }
    item.pageCount = pdf.pages.length; item.blockCount = blocks.length; item.translatable = blocks.filter(b => isTranslatable(b.kind)).length;
    item.references = state.references.length; item.sourceChars = item.pages.reduce((n: number, p: any) => n + p.textChars, 0);
    const cjk = item.pages.reduce((n: number, p: any) => n + p.cjkChars, 0);
    item.language = !item.sourceChars ? 'unknown-no-text-layer' : cjk / Math.max(1, item.sourceChars) > .15 ? 'zh-or-mixed' : 'en';
    item.riskPages = [...item.pages].sort((a: any, b: any) => b.risk - a.risk).slice(0, 3).map(p => p.index);
    item.boundaries = item.pages.slice(0, -1).map((p: any, i: number) => ({ from: p.index, to: i + 1, tail: p.lastText, head: item.pages[i + 1].firstText }));
    const previews = [...new Set([0, ...item.riskPages.slice(0, 2)])];
    if (!process.argv.includes('--no-previews')) for (const index of previews) {
      const image = await pdf.previewPage!(index); writeFileSync(resolve(directory, `source-p${index + 1}.png`), Buffer.from(image.data, 'base64'));
    }
    writeFileSync(resolve(directory, 'blocks.json'), JSON.stringify(blocks, null, 2));
    item.parsed = true;
    console.log(`${id}: ${item.pageCount} pages, ${item.translatable} translatable blocks, ${item.pages.filter((p: any) => p.issues.length).length} flagged pages, ${item.language}`);
  } catch (e) { item.parsed = false; item.problems.push(String(e)); console.log(`${id}: parser failed: ${String(e)}`); }
  finally { await pdf?.close(); save(); }
}
report.finishedAt = new Date().toISOString();
report.totals = { pdfFiles: report.papers.length + report.duplicates.length, uniquePapers: report.papers.length, duplicateFiles: report.duplicates.length,
  pages: report.papers.reduce((n: number, p: any) => n + (p.pageCount ?? 0), 0), translatableBlocks: report.papers.reduce((n: number, p: any) => n + (p.translatable ?? 0), 0),
  parserFailures: report.papers.filter((p: any) => !p.parsed).length, flaggedPages: report.papers.flatMap((p: any) => p.pages).filter((p: any) => p.issues.length).length };
save();
const markdown = ['# 参考论文批量实测清单', '', `生成：${report.finishedAt}。真实译文、视觉复核与独立质量审核未开始；源结构标记不是论文翻译通过结论。`, '',
  `共 ${report.totals.pdfFiles} 个 PDF，去重 ${report.totals.uniquePapers} 篇，${report.totals.pages} 页，${report.totals.translatableBlocks} 个可译块。`, '',
  '| ID | PDF | 页 | 可译块 | 源结构待核页 | 语言 | 翻译/视觉/独立审核 |', '|---|---|---:|---:|---:|---|---|',
  ...report.papers.map((p: any) => `| ${p.id} | ${p.name} | ${p.pageCount ?? '?'} | ${p.translatable ?? '?'} | ${p.pages.filter((q: any) => q.issues.length).length} | ${p.language ?? '?'} | 待测 |`), '',
  '审核分别记录：忠实度、术语一致性、中文可读性、跨页/跨栏漏译或重复、公式/数字/引用、图注归属、版面裁切/重叠。严重遗漏、错译或裁切阻止通过。由 Codex 结合精确文字和实际截图独立抽查；模型自评单列，不能代替独立审核。', '',
  '重复文件按 SHA-256 识别，同名不同内容仍单独保留；中文原文单列测试，不把英译中未运行当成失败。', '',
  ...report.duplicates.map((d: any) => `- 重复：${d.name} → ${d.original}`)];
writeFileSync(resolve(output, 'corpus-plan.md'), markdown.join('\n'));
console.log(JSON.stringify({ output, ...report.totals }));
if (report.totals.parserFailures) process.exitCode = 1;
