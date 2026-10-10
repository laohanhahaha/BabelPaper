/**
 * Placeholder "translation" for the mock engine.
 *
 * Produces Chinese-looking text of a realistic length (about 0.55 CJK chars
 * per source character), split into sentences that mirror the source
 * sentences, so streaming, layout fitting and span mapping can be exercised
 * without an LLM. Citations and figure references are carried over as
 * structured inline nodes, as a real engine must do.
 */

import type { Block, Inline, NodeId, Segment, Span } from '@babelpaper/core';

const FILLER =
  '本文提出了一种基于深度残差学习的方法通过引入恒等映射使得网络能够更容易地优化并在显著增加深度的同时获得更高的准确率实验结果表明该框架在多个视觉识别任务上均取得了领先的性能我们进一步分析了模型的训练动态与表示能力并讨论了其局限性';

const GLOSSARY: Record<string, string> = {
  'neural network': '神经网络',
  'neural networks': '神经网络',
  attention: '注意力',
  'self-attention': '自注意力',
  transformer: 'Transformer',
  encoder: '编码器',
  decoder: '解码器',
  residual: '残差',
  convolutional: '卷积',
  layer: '层',
  layers: '层',
  training: '训练',
  accuracy: '准确率',
  dataset: '数据集',
};

const HEADING_WORDS: Record<string, string> = {
  abstract: '摘要',
  introduction: '引言',
  background: '背景',
  'related work': '相关工作',
  'model architecture': '模型架构',
  experiments: '实验',
  results: '结果',
  conclusion: '结论',
  conclusions: '结论',
  references: '参考文献',
  acknowledgements: '致谢',
  acknowledgments: '致谢',
  training: '训练',
  'why self-attention': '为什么使用自注意力',
  attention: '注意力',
  'deep residual learning': '深度残差学习',
  'residual learning': '残差学习',
  implementation: '实现',
};

/** Deterministic pseudo-random generator so a document always "translates" the same way. */
function seeded(seed: string): () => number {
  let h = 2166136261;
  for (let i = 0; i < seed.length; i++) h = Math.imul(h ^ seed.charCodeAt(i), 16777619);
  return () => {
    h = Math.imul(h ^ (h >>> 15), 2246822507);
    h = Math.imul(h ^ (h >>> 13), 3266489909);
    return ((h ^= h >>> 16) >>> 0) / 4294967296;
  };
}

function filler(length: number, rand: () => number): string {
  let out = '';
  while (out.length < length) {
    const start = Math.floor(rand() * FILLER.length);
    out += FILLER.slice(start, start + Math.min(length - out.length, 6 + Math.floor(rand() * 10)));
    if (out.length < length - 4 && rand() < 0.18) out += '，';
  }
  return out.slice(0, length);
}

/** Splits source text into sentence ranges, ignoring dots in "Fig. 3", "e.g.", "et al." and decimals. */
export function splitSentences(text: string): Span[] {
  const spans: Span[] = [];
  const boundary = /([.!?])(\s+)(?=[A-Z(\[“"])/g;
  let start = 0;
  let match: RegExpExecArray | null;
  while ((match = boundary.exec(text))) {
    const before = text.slice(Math.max(0, match.index - 6), match.index + 1);
    if (/(Fig|Figs|Eq|Eqn|Sec|Tab|al|e\.g|i\.e|vs|cf|resp|approx|No)\.$/i.test(before)) continue;
    if (/\b[A-Z]\.$/.test(before)) continue; // initials
    const end = match.index + 1;
    spans.push([start, end]);
    start = end + match[2]!.length;
  }
  if (start < text.length) spans.push([start, text.length]);
  return spans.filter(([s, e]) => text.slice(s, e).trim().length > 0);
}

const CITATION_RE = /\[(\d+(?:\s*[-–,]\s*\d+)*)\]/g;
const FIGREF_RE = /\b(Fig(?:ure)?s?\.?|Table|Tab\.)\s*(\d+)/g;

function zhFigRef(kind: string, n: string): string {
  return /^tab/i.test(kind) ? `表 ${n}` : `图 ${n}`;
}

/** Builds inline nodes for one source sentence. */
function translateSentence(
  source: string,
  rand: () => number,
  resolveFigure: (label: string) => NodeId | null,
): Inline[] {
  type Anchor = { at: number; inline: Inline };
  const anchors: Anchor[] = [];
  for (const m of source.matchAll(CITATION_RE)) {
    const keys = m[1]!.split(/\s*,\s*/).flatMap((part) => {
      const range = /^(\d+)\s*[-–]\s*(\d+)$/.exec(part);
      if (!range) return [part.trim()];
      const out: string[] = [];
      for (let k = Number(range[1]); k <= Number(range[2]) && out.length < 50; k++) out.push(String(k));
      return out;
    });
    anchors.push({ at: m.index!, inline: { type: 'citation', keys, display: m[0] } });
  }
  for (const m of source.matchAll(FIGREF_RE)) {
    const label = `${/^tab/i.test(m[1]!) ? 'Table' : 'Figure'} ${m[2]}`;
    anchors.push({
      at: m.index!,
      inline: { type: 'figureRef', target: resolveFigure(label), display: zhFigRef(m[1]!, m[2]!) },
    });
  }
  const lower = source.toLowerCase();
  for (const [en, zh] of Object.entries(GLOSSARY)) {
    const at = lower.indexOf(en);
    if (at >= 0 && rand() < 0.6) anchors.push({ at, inline: { type: 'term', text: zh, source: en } });
  }
  anchors.sort((a, b) => a.at - b.at);

  const plainLength = source.replace(CITATION_RE, '').length;
  const total = Math.max(4, Math.round(plainLength * 0.55));
  const inlines: Inline[] = [];
  let produced = 0;
  let cursor = 0;
  for (const anchor of anchors) {
    const share = Math.round((total * (anchor.at - cursor)) / Math.max(source.length, 1));
    if (share > 0) {
      inlines.push({ type: 'text', text: filler(share, rand) });
      produced += share;
    }
    inlines.push(anchor.inline);
    cursor = anchor.at;
  }
  const rest = Math.max(2, total - produced);
  inlines.push({ type: 'text', text: filler(rest, rand) + (/[?]$/.test(source.trim()) ? '？' : '。') });
  return inlines;
}

function translateHeading(text: string): string {
  const match = /^((?:\d+(?:\.\d+)*|[A-Z](?:\.\d+)*|[IVX]+)\.?\s+)?(.*)$/.exec(text.trim());
  const number = match?.[1] ?? '';
  const title = (match?.[2] ?? text).trim();
  const known = HEADING_WORDS[title.toLowerCase().replace(/[.:]$/, '')];
  return number + (known ?? filler(Math.max(2, Math.round(title.length * 0.4)), seeded(title)));
}

/**
 * Translates a block into committed segments. `resolveFigure` maps
 * "Figure 3" to the figure block id for cross-reference links.
 */
export function mockTranslate(block: Block, resolveFigure: (label: string) => NodeId | null): Segment[] {
  const rand = seeded(block.id + block.sourceText.slice(0, 32));
  if (block.kind === 'heading' || block.kind === 'title') {
    const text = block.kind === 'heading' ? translateHeading(block.sourceText) : filler(Math.max(6, Math.round(block.sourceText.length * 0.45)), rand);
    return [{ index: 0, inlines: [{ type: 'text', text }], sourceRange: [0, block.sourceText.length] }];
  }

  let sentences = splitSentences(block.sourceText);
  if (block.kind === 'caption' && block.label) {
    // Keep the "Figure 3." prefix as a structured reference to its figure.
    const prefix = /^(Figure|Fig\.|Table|Tab\.)\s*(\d+)\s*[.:|]\s*/i.exec(block.sourceText);
    if (prefix) {
      const head: Segment = {
        index: 0,
        inlines: [
          { type: 'figureRef', target: block.captionOf ?? null, display: zhFigRef(prefix[1]!, prefix[2]!) },
          { type: 'text', text: '：' },
        ],
        sourceRange: [0, prefix[0].length],
      };
      sentences = splitSentences(block.sourceText.slice(prefix[0].length)).map(
        ([s, e]): Span => [s + prefix[0].length, e + prefix[0].length],
      );
      return [
        head,
        ...sentences.map((range, i) => ({
          index: i + 1,
          inlines: translateSentence(block.sourceText.slice(range[0], range[1]), rand, resolveFigure),
          sourceRange: range,
        })),
      ];
    }
  }
  return sentences.map((range, index) => ({
    index,
    inlines: translateSentence(block.sourceText.slice(range[0], range[1]), rand, resolveFigure),
    sourceRange: range,
  }));
}
