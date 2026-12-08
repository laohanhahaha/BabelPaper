/**
 * Self-contained publication-grade A4 print HTML generator for exporting
 * BabelPaper translations to real PDF (via Electron `webContents.printToPDF`
 * or browser `window.print()`). Zero external heavy dependencies.
 */

import { isTranslatable, segmentsText, type Block, type BlockKind, type Segment } from '@babelpaper/core';

export type PdfExportMode = 'target' | 'bilingual';

export interface PrintableBlock {
  kind: BlockKind;
  level?: number;
  sourceText: string;
  targetText: string;
  imageDataUrl?: string;
}

export interface PrintablePage {
  pageIndex: number;
  blocks: PrintableBlock[];
}

export interface PrintableTranslationInput {
  title: string;
  fileName: string;
  mode: PdfExportMode;
  totalPages: number;
  onlyTranslated?: boolean;
  pages: PrintablePage[];
  glossary?: Array<{ source: string; target: string }>;
  annotations?: Array<{ quote: string; note?: string; pageIndex?: number }>;
  autoPrint?: boolean;
}

function escapeHtml(text: string): string {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

export function buildPrintablePagesFromBlocks(input: {
  blocks: readonly Block[];
  segmentsByNodeId: ReadonlyMap<string, readonly Segment[]>;
  onlyTranslated?: boolean;
  pageFilter?: ReadonlySet<number>;
  figureImagesByNodeId?: ReadonlyMap<string, string>;
}): PrintablePage[] {
  const byPage = new Map<number, Block[]>();
  for (const block of input.blocks) {
    if (input.pageFilter && !input.pageFilter.has(block.pageIndex)) continue;
    let list = byPage.get(block.pageIndex);
    if (!list) {
      list = [];
      byPage.set(block.pageIndex, list);
    }
    list.push(block);
  }

  const pageIndices = [...byPage.keys()].sort((a, b) => a - b);
  const out: PrintablePage[] = [];

  for (const pageIndex of pageIndices) {
    const sorted = (byPage.get(pageIndex) ?? []).sort((a, b) => a.order - b.order);
    const printableBlocks: PrintableBlock[] = [];
    let pageHasTranslation = false;

    for (const b of sorted) {
      const segs = input.segmentsByNodeId.get(b.id) ?? [];
      const targetText = segs.length > 0 ? segmentsText(segs).trim() : '';
      if (targetText) pageHasTranslation = true;
      const sourceText = b.sourceText.trim();
      const imageDataUrl = input.figureImagesByNodeId?.get(b.id);
      if (!sourceText && !targetText && !imageDataUrl) continue;
      if (input.onlyTranslated && isTranslatable(b.kind) && !targetText) continue;
      printableBlocks.push({
        kind: b.kind,
        level: b.level,
        sourceText,
        targetText,
        imageDataUrl,
      });
    }

    if (input.onlyTranslated && !pageHasTranslation) continue;
    if (printableBlocks.length > 0) {
      out.push({ pageIndex, blocks: printableBlocks });
    }
  }

  return out;
}

function renderHeadingOrBody(text: string, kind: BlockKind, level?: number, isSource = false): string {
  const safe = escapeHtml(text).replace(/\n/g, '<br/>');
  const cls = isSource ? 'src-text' : 'tgt-text';
  if (kind === 'title') {
    return `<h2 class="blk-heading ${cls}">${safe}</h2>`;
  }
  if (kind === 'heading') {
    const tag = level === 1 ? 'h2' : level === 2 ? 'h3' : 'h4';
    return `<${tag} class="blk-heading ${cls}">${safe}</${tag}>`;
  }
  if (kind === 'caption') {
    return `<p class="blk-caption ${cls}">${safe}</p>`;
  }
  if (kind === 'footnote' || kind === 'reference') {
    return `<p class="blk-small ${cls}">${safe}</p>`;
  }
  if (kind === 'equation') {
    return `<pre class="blk-code"><code>${escapeHtml(text)}</code></pre>`;
  }
  return `<p class="blk-para ${cls}">${safe}</p>`;
}

export function buildPrintableTranslationHtml(input: PrintableTranslationInput): string {
  const modeLabel = input.mode === 'bilingual' ? '双语对照版' : '中文译文精排版';
  const exportedCount = input.pages.length;
  const generatedAt = new Date().toISOString().slice(0, 10);

  const pagesHtml =
    input.pages.length === 0
      ? `<div class="empty-note">当前范围内暂无可导出的已译内容。请先翻译部分页面，或取消勾选“仅导出已译页”后重试。</div>`
      : input.pages
          .map((page) => {
            const blocksHtml = page.blocks
              .map((blk) => {
                if (blk.imageDataUrl) {
                  const cap = blk.targetText || blk.sourceText;
                  return `<figure class="blk-figure">
  <img src="${blk.imageDataUrl}" alt="Page ${page.pageIndex + 1} figure" />
  ${cap ? `<figcaption>${escapeHtml(cap)}</figcaption>` : ''}
</figure>`;
                }

                if (input.mode === 'bilingual') {
                  const left = blk.sourceText
                    ? renderHeadingOrBody(blk.sourceText, blk.kind, blk.level, true)
                    : '<p class="blk-empty">—</p>';
                  const right = blk.targetText
                    ? renderHeadingOrBody(blk.targetText, blk.kind, blk.level, false)
                    : `<p class="blk-untranslated">${escapeHtml(blk.sourceText)}</p>`;
                  return `<div class="bi-row">
  <div class="bi-col bi-src">${left}</div>
  <div class="bi-col bi-tgt">${right}</div>
</div>`;
                }

                const content = blk.targetText || blk.sourceText;
                return `<div class="tgt-row${blk.targetText ? '' : ' is-untranslated'}">${renderHeadingOrBody(content, blk.kind, blk.level, !blk.targetText)}</div>`;
              })
              .join('\n');

            return `<section class="doc-page">
  <div class="page-marker">第 ${page.pageIndex + 1} 页 / 共 ${input.totalPages} 页</div>
  ${blocksHtml}
</section>`;
          })
          .join('\n');

  const glossaryHtml =
    input.glossary && input.glossary.length > 0
      ? `<section class="appendix">
  <h2>附录 · 术语表（${input.glossary.length} 条）</h2>
  <table class="gloss-table">
    <thead><tr><th>原文术语</th><th>固定译法</th></tr></thead>
    <tbody>
      ${input.glossary.map((g) => `<tr><td>${escapeHtml(g.source)}</td><td>${escapeHtml(g.target)}</td></tr>`).join('')}
    </tbody>
  </table>
</section>`
      : '';

  const annotationsHtml =
    input.annotations && input.annotations.length > 0
      ? `<section class="appendix">
  <h2>附录 · 阅读批注（${input.annotations.length} 条）</h2>
  <ul class="anno-list">
    ${input.annotations
      .map(
        (a) => `<li>
      <div class="anno-quote">${a.pageIndex !== undefined ? `<span class="anno-page">p.${a.pageIndex + 1}</span> ` : ''}${escapeHtml(a.quote)}</div>
      ${a.note ? `<div class="anno-note">${escapeHtml(a.note)}</div>` : ''}
    </li>`,
      )
      .join('')}
  </ul>
</section>`
      : '';

  return `<!DOCTYPE html>
<html lang="zh-CN">
<head>
<meta charset="UTF-8" />
<title>${escapeHtml(input.title)} — ${modeLabel}</title>
<style>
  @page {
    size: A4;
    margin: 16mm 14mm 18mm;
  }
  * { box-sizing: border-box; }
  body {
    margin: 0;
    padding: 0;
    color: #1f2328;
    background: #ffffff;
    font-family: "Microsoft YaHei UI", "PingFang SC", "Noto Sans SC", -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif;
    font-size: 10.2pt;
    line-height: 1.65;
    -webkit-print-color-adjust: exact;
    print-color-adjust: exact;
  }
  .doc-cover {
    border-bottom: 1.5px solid #1f2328;
    padding-bottom: 10px;
    margin-bottom: 16px;
  }
  .doc-cover h1 {
    font-size: 17pt;
    line-height: 1.3;
    margin: 0 0 6px;
    font-weight: 700;
  }
  .doc-meta {
    font-size: 8.8pt;
    color: #59636e;
    display: flex;
    flex-wrap: wrap;
    gap: 12px;
  }
  .doc-page {
    margin-bottom: 16px;
  }
  .page-marker {
    font-size: 8pt;
    color: #6e7781;
    border-bottom: 1px solid #e5e7eb;
    padding-bottom: 3px;
    margin: 14px 0 10px;
    letter-spacing: 0.02em;
    page-break-after: avoid;
    break-after: avoid;
  }
  .bi-row {
    display: grid;
    grid-template-columns: 0.96fr 1.04fr;
    gap: 14px;
    padding: 5px 0;
    border-bottom: 0.5px solid #f0f2f5;
    break-inside: avoid;
    page-break-inside: avoid;
  }
  .bi-src {
    color: #374151;
    font-family: Georgia, "Times New Roman", "Segoe UI", serif;
    font-size: 9.4pt;
    line-height: 1.55;
    padding-right: 10px;
    border-right: 1px solid #e5e7eb;
  }
  .bi-tgt {
    color: #111827;
    font-size: 9.8pt;
    line-height: 1.65;
  }
  .tgt-row {
    margin-bottom: 8px;
  }
  .tgt-row.is-untranslated {
    color: #59636e;
    font-family: Georgia, "Times New Roman", serif;
  }
  .blk-heading {
    margin: 10px 0 5px;
    color: #111827;
    page-break-after: avoid;
    break-after: avoid;
  }
  h2.blk-heading { font-size: 13pt; font-weight: 700; }
  h3.blk-heading { font-size: 11.4pt; font-weight: 600; }
  h4.blk-heading { font-size: 10.4pt; font-weight: 600; }
  .blk-para { margin: 0 0 6px; text-align: justify; }
  .blk-caption {
    margin: 4px 0 8px;
    font-size: 9pt;
    color: #4b5563;
  }
  .blk-small {
    margin: 2px 0 5px;
    font-size: 8.6pt;
    color: #4b5563;
    line-height: 1.48;
  }
  .blk-code {
    margin: 6px 0;
    padding: 8px 10px;
    background: #f6f8fa;
    border: 1px solid #d0d7de;
    border-radius: 4px;
    font-family: ui-monospace, "Cascadia Code", Consolas, monospace;
    font-size: 8.4pt;
    line-height: 1.45;
    white-space: pre-wrap;
    word-break: break-word;
    break-inside: avoid;
  }
  .blk-figure {
    margin: 10px 0 12px;
    padding: 8px;
    border: 1px solid #e5e7eb;
    border-radius: 6px;
    text-align: center;
    break-inside: avoid;
    page-break-inside: avoid;
  }
  .blk-figure img {
    max-width: 100%;
    max-height: 210mm;
    object-fit: contain;
    display: block;
    margin: 0 auto;
  }
  .blk-figure figcaption {
    margin-top: 6px;
    font-size: 8.6pt;
    color: #59636e;
    text-align: left;
  }
  .blk-empty, .blk-untranslated {
    margin: 0;
    color: #6e7781;
    font-style: italic;
  }
  .empty-note {
    padding: 24px;
    border: 1px dashed #d0d7de;
    border-radius: 8px;
    color: #59636e;
    text-align: center;
  }
  .appendix {
    margin-top: 22px;
    padding-top: 12px;
    border-top: 1.5px solid #d0d7de;
    page-break-before: auto;
  }
  .appendix h2 {
    font-size: 12pt;
    margin: 0 0 8px;
  }
  .gloss-table {
    width: 100%;
    border-collapse: collapse;
    font-size: 9pt;
  }
  .gloss-table th, .gloss-table td {
    border: 1px solid #d0d7de;
    padding: 5px 8px;
    text-align: left;
  }
  .gloss-table th {
    background: #f6f8fa;
    font-weight: 600;
  }
  .anno-list {
    margin: 0;
    padding-left: 18px;
    font-size: 9.2pt;
  }
  .anno-list li {
    margin-bottom: 8px;
    break-inside: avoid;
  }
  .anno-page {
    font-family: ui-monospace, Consolas, monospace;
    font-size: 8pt;
    padding: 1px 4px;
    border-radius: 3px;
    background: #eef2ff;
    color: #1d4ed8;
  }
  .anno-quote { color: #374151; }
  .anno-note { color: #111827; font-weight: 500; margin-top: 2px; }
  @media screen {
    body {
      max-width: 920px;
      margin: 24px auto;
      padding: 0 24px 48px;
    }
  }
</style>
</head>
<body>
  <header class="doc-cover">
    <h1>${escapeHtml(input.title)}</h1>
    <div class="doc-meta">
      <span>模式：${modeLabel}</span>
      <span>原文件：${escapeHtml(input.fileName)}</span>
      <span>导出页数：${exportedCount} / ${input.totalPages} 页${input.onlyTranslated ? '（仅已译页）' : ''}</span>
      <span>导出日期：${generatedAt}</span>
    </div>
  </header>
  ${pagesHtml}
  ${glossaryHtml}
  ${annotationsHtml}
  ${input.autoPrint ? '<script>window.addEventListener("load", () => setTimeout(() => window.print(), 250));</script>' : ''}
</body>
</html>`;
}
