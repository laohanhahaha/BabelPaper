/**
 * Native Chinese Manual ("形态 A") Semantic Reflow & Cross-Page Stitching Engine.
 *
 * Transforms physical PDF per-page `Block[]` slices into human-edited manual units:
 * 1. Deterministic Cross-Column & Cross-Page Paragraph Stitching (including across
 *    top-of-page `[t]` LaTeX/FrameMaker figure/table floats and hyphenated line wraps).
 * 2. Cross-Page Continuation Table Merging (`Table 12 (continued)` / repeated table
 *    labels / headerless page-top continuation tables).
 * 3. Technical Manual Callout Classification (`Note`, `Warning`, `Caution`, `Important`, `Tip`).
 * 4. Enumerated Step & Bullet List Recognition.
 * 5. Document-order comparator immune to out-of-order lazy page analysis.
 */

import { isTranslatable, type Block, type NodeId, type OutlineEntry } from './ast';
import { readingOrderFor, type TargetLayoutPlan } from './targetLayout';

export type ManualCalloutKind = 'note' | 'warning' | 'caution' | 'important' | 'tip';

export interface CrossPageParagraphLink {
  lead: Block;
  continuation: Block;
  stitchedSource: string;
}

export interface CrossPageTableLink {
  leadTable: Block;
  leadCaption?: Block;
  continuationTable: Block;
  continuationCaption?: Block;
}

export type ManualFlowItem =
  | {
      kind: 'heading';
      id: string;
      block: Block;
      level: number;
      /** Inclusive 0-based `[startPage, endPage]` of this section for one-click section translation. */
      sectionRange?: readonly [number, number];
    }
  | {
      kind: 'paragraph';
      id: string;
      /** 1 block normally, or 2+ blocks when stitched across columns or page breaks. */
      blocks: Block[];
      stitchedSource: string;
      spansCrossPage: boolean;
      spansCrossColumn: boolean;
      callout?: { kind: ManualCalloutKind; badge: string };
      listMarker?: string;
    }
  | {
      kind: 'visual';
      id: string;
      visualKind: 'figure' | 'table' | 'equation';
      /** 1 visual normally, or 2+ visuals when a continuation table spans page breaks. */
      visualBlocks: Block[];
      captionBlock?: Block;
      continuationCaptions?: Block[];
      spansCrossPage: boolean;
    }
  | {
      kind: 'auxiliary';
      id: string;
      block: Block;
    };

const KEEP_HYPHEN_PREFIXES = new Set([
  'non',
  'pre',
  'post',
  'multi',
  'cross',
  'self',
  'high',
  'low',
  'co',
  're',
  'sub',
  'inter',
  'intra',
  'anti',
  'semi',
  'quasi',
  'ultra',
  'micro',
  'macro',
  'zero',
  'one',
  'two',
  'three',
  'four',
  'eight',
  'single',
  'double',
  'dual',
  'full',
  'half',
  'open',
  'real',
  'long',
  'short',
  'end',
  'fine',
  'well',
]);

const ABBREVIATION_END_RE =
  /\b(?:e\.g|i\.e|fig|figs|eq|eqs|tab|sec|ch|ref|refs|vs|cf|al|approx|resp|inc|corp|ltd|dr|mr|mrs|prof|no|vol|pp)\.$/i;

const LIST_START_RE =
  /^(?:[•▪◦‣▸–—*-]\s+|\(\d{1,2}\)\s+|\([a-zA-Z]\)\s+|\d{1,2}[.)]\s+[A-Z\u4e00-\u9fff]|Step\s+\d+\b)/;

const CALLOUT_START_RE =
  /^(?:(NOTE|Note|注意|提示|说明)|(WARNING|Warning|警告)|(CAUTION|Caution|小心|当心)|(IMPORTANT|Important|重要)|(TIP|Tip|技巧))\s*(?:[:：.—–-]|\b(?=\s+[A-Z\u4e00-\u9fff]))/;

const TERMINAL_PUNCT_RE = /[.?!:…;。？！；：]["'”’)\]}]*$/;

const CONTINUATION_CAPTION_RE = /\b(?:continued|cont['’.]?|续表|续图)\b/i;

/**
 * Sorts blocks strictly by `(pageIndex, order)` so lazy out-of-order page
 * analysis (where `AnalysisState.nextOrder` increments at analyze-time) NEVER
 * scrambles cross-page neighbor order.
 */
export function compareBlocksInDocumentOrder(a: Block, b: Block): number {
  return a.pageIndex - b.pageIndex || a.order - b.order;
}

/**
 * Joins two consecutive split text fragments, healing end-of-line PDF word-wrap
 * hyphens (`configu-` + `ration` -> `configuration`) while preserving semantic
 * compound hyphens (`multi-` + `head` -> `multi-head`, `SPI2-` + `based` -> `SPI2-based`).
 */
export function joinStitchedSourceText(leadText: string, nextText: string): string {
  const a = leadText.trimEnd();
  const b = nextText.trimStart();
  if (!a) return b;
  if (!b) return a;

  const hyphenMatch = /([A-Za-z0-9]+)-$/.exec(a);
  if (hyphenMatch && /^[a-z]/.test(b)) {
    const prefix = hyphenMatch[1]!;
    const keepHyphen =
      /\d|[A-Z]/.test(prefix) || KEEP_HYPHEN_PREFIXES.has(prefix.toLowerCase());
    return keepHyphen ? `${a}${b}` : `${a.slice(0, -1)}${b}`;
  }
  return `${a} ${b}`;
}

/**
 * Determines whether `leadText` (at the bottom of a column or page) continues
 * mid-sentence into `nextText` (at the top of the next column or page).
 */
export function isMidSentenceContinuation(leadText: string, nextText: string): boolean {
  const lead = leadText.trim();
  const next = nextText.trim();
  if (!lead || !next) return false;

  // Never merge into a new list item, callout box, or numbered heading/caption
  if (LIST_START_RE.test(next) || CALLOUT_START_RE.test(next)) return false;
  if (/^(?:Figure|Fig\.|Table|Tab\.|Chapter|Section|Appendix|Algorithm|Theorem|Lemma|Proof)\s+\d/i.test(next)) {
    return false;
  }

  // Case 1: Explicit end-of-line word-wrap hyphen (`configu-` -> `ration`)
  if (/[A-Za-z]-$/.test(lead) && /^[a-z]/.test(next)) return true;

  // Case 2: Next fragment begins with a lowercase letter or closing/continuation punctuation
  const nextStartsLowerOrCont = /^[a-z,;)\]}]/.test(next);

  // Case 3: Lead fragment ends with an abbreviation like `e.g.` or `Fig.`
  if (ABBREVIATION_END_RE.test(lead)) return true;

  // If lead ends with clear sentence-terminal punctuation (`.`, `?`, `!`, `:`), only merge if next literally starts lowercase (`e.g.` edge cases)
  if (TERMINAL_PUNCT_RE.test(lead)) {
    // Semicolon followed by lowercase clause IS a mid-sentence continuation
    if (/;["'”’)\]}]*$/.test(lead) && /^[a-z]/.test(next)) return true;
    return false;
  }

  // Lead has NO terminal punctuation (ends with a word, comma, dash, operator, or open paren)
  if (nextStartsLowerOrCont) return true;

  // Even if `next` starts with a capitalized proper noun/acronym (`SPI2`, `DMA`, `3M`, `ImageNet`, `The`),
  // if `lead` ends with a clear unfinished English/Chinese syntactic connector or comma, it is a continuation!
  if (
    /(?:,|\b(?:the|a|an|of|in|on|at|to|for|from|with|by|as|into|between|during|under|over|after|before|until|unless|when|where|which|that|who|whose|whether|while|although|because|since|if|than|and|or|nor|but|is|are|was|were|be|been|being|has|have|had|can|could|will|would|shall|should|may|might|must|do|does|did|using|via|per))\s*$/i.test(
      lead,
    )
  ) {
    return true;
  }

  // General case: a normal body paragraph (>= 45 chars) without terminal punctuation at column/page bottom
  if (lead.length >= 45 && /[A-Za-z0-9\u4e00-\u9fff,(\[—–-]$/.test(lead)) {
    return true;
  }

  return false;
}

export function classifyManualCallout(text: string): { kind: ManualCalloutKind; badge: string } | undefined {
  const m = CALLOUT_START_RE.exec(text.trim());
  if (!m) return undefined;
  if (m[1]) return { kind: 'note', badge: '说明 · NOTE' };
  if (m[2]) return { kind: 'warning', badge: '警告 · WARNING' };
  if (m[3]) return { kind: 'caution', badge: '注意 · CAUTION' };
  if (m[4]) return { kind: 'important', badge: '重要 · IMPORTANT' };
  if (m[5]) return { kind: 'tip', badge: '提示 · TIP' };
  return undefined;
}

export function extractListMarker(text: string): string | undefined {
  const m = /^([•▪◦‣▸–—*-]|\(\d{1,2}\)|\([a-zA-Z]\)|\d{1,2}[.)])\s+/.exec(text.trim());
  return m ? m[1] : undefined;
}

const FLOATING_OR_RUNNING_KINDS = new Set([
  'header',
  'footer',
  'footnote',
  'reference',
  'figure',
  'table',
  'caption',
  'equation',
]);

/**
 * Finds a cross-page split paragraph across `Page p` (`prevPageBlocks`) and
 * `Page p+1` (`nextPageBlocks`), looking past running headers/footers AND
 * top-of-page `[t]` floating figures/tables/captions on `Page p+1`.
 */
export function findCrossPageParagraphPair(
  prevPageBlocks: readonly Block[] | undefined,
  nextPageBlocks: readonly Block[] | undefined,
): CrossPageParagraphLink | null {
  if (!prevPageBlocks?.length || !nextPageBlocks?.length) return null;

  // Find the last main-flow block on `Page p` (ignoring footers, footnotes, and bottom floats)
  let lead: Block | null = null;
  for (let i = prevPageBlocks.length - 1; i >= 0; i--) {
    const b = prevPageBlocks[i]!;
    if (FLOATING_OR_RUNNING_KINDS.has(b.kind)) continue;
    lead = b;
    break;
  }
  if (!lead || lead.kind !== 'paragraph') return null;

  // Find the first main-flow block on `Page p+1` (ignoring headers and `[t]` top floats,
  // but stopping immediately if `Page p+1` opens with a new `heading` or `title`!)
  let continuation: Block | null = null;
  for (let i = 0; i < nextPageBlocks.length; i++) {
    const b = nextPageBlocks[i]!;
    if (FLOATING_OR_RUNNING_KINDS.has(b.kind)) continue;
    continuation = b;
    break;
  }
  if (!continuation || continuation.kind !== 'paragraph') return null;

  if (!isMidSentenceContinuation(lead.sourceText, continuation.sourceText)) return null;
  return {
    lead,
    continuation,
    stitchedSource: joinStitchedSourceText(lead.sourceText, continuation.sourceText),
  };
}

/**
 * Detects when a `table` at the bottom of `Page p` continues as a `Table N (continued)`
 * (or headerless continuation table) at the top of `Page p+1`.
 */
export function findCrossPageTablePair(
  prevPageBlocks: readonly Block[] | undefined,
  nextPageBlocks: readonly Block[] | undefined,
): CrossPageTableLink | null {
  if (!prevPageBlocks?.length || !nextPageBlocks?.length) return null;
  const visiblePrev = prevPageBlocks.filter((b) => b.kind !== 'header' && b.kind !== 'footer' && b.kind !== 'footnote');
  const visibleNext = nextPageBlocks.filter((b) => b.kind !== 'header' && b.kind !== 'footer' && b.kind !== 'footnote');
  if (!visiblePrev.length || !visibleNext.length) return null;

  // Look for a table among the last 2 content blocks of `Page p`
  const tailSlice = visiblePrev.slice(-2);
  const leadTable = [...tailSlice].reverse().find((b) => b.kind === 'table');
  if (!leadTable) return null;

  // Look for a table among the first 2 content blocks of `Page p+1`
  const headSlice = visibleNext.slice(0, 2);
  const continuationTable = headSlice.find((b) => b.kind === 'table');
  if (!continuationTable) return null;

  const leadCaption = prevPageBlocks.find((b) => b.kind === 'caption' && b.captionOf === leadTable.id);
  const continuationCaption = nextPageBlocks.find(
    (b) => b.kind === 'caption' && b.captionOf === continuationTable.id,
  );

  // Match if:
  // 1) Continuation caption explicitly says "(continued)" / "续表", OR
  // 2) Both tables share the exact same label (e.g. `Table 4` and `Table 4`), OR
  // 3) Continuation table at very top of page has NO caption of its own (headerless split table)
  const explicitCont =
    (continuationCaption && CONTINUATION_CAPTION_RE.test(continuationCaption.sourceText)) ||
    (leadTable.label && continuationTable.label && leadTable.label === continuationTable.label) ||
    (!continuationCaption && !continuationTable.label && visibleNext[0]?.id === continuationTable.id);

  if (!explicitCont) return null;
  return { leadTable, leadCaption, continuationTable, continuationCaption };
}

/** Computes inclusive 0-based `[startPage, endPage]` section bounds for headings. */
export function computeSectionBounds(
  pageCount: number,
  outline: readonly OutlineEntry[],
): Map<number, readonly [number, number]> {
  const byStartPage = new Map<number, readonly [number, number]>();
  if (outline.length === 0 || pageCount <= 0) return byStartPage;
  for (let i = 0; i < outline.length; i++) {
    const cur = outline[i]!;
    let end = pageCount - 1;
    for (let j = i + 1; j < outline.length; j++) {
      const nxt = outline[j]!;
      if (nxt.level <= cur.level && nxt.pageIndex > cur.pageIndex) {
        end = Math.max(cur.pageIndex, nxt.pageIndex - 1);
        break;
      }
    }
    if (!byStartPage.has(cur.pageIndex)) {
      byStartPage.set(cur.pageIndex, [cur.pageIndex, Math.min(end, cur.pageIndex + 9)]);
    }
  }
  return byStartPage;
}

/**
 * Builds the complete **Native Chinese Manual Flow** per page, automatically:
 * - Merging intra-page cross-column split paragraphs,
 * - Merging cross-page split paragraphs (`Page p` -> `Page p+1`) onto `Page p`
 *   (and suppressing the absorbed tail fragment on `Page p+1`),
 * - Pairing figures/tables with their captions and merging cross-page continuation tables,
 * - Identifying Note / Warning / Caution callouts and list markers.
 */
export function buildManualDocumentFlow(
  pageCount: number,
  pageBlocks: readonly (readonly Block[] | undefined)[],
  targetLayouts: Record<string, TargetLayoutPlan>,
  outline: readonly OutlineEntry[] = [],
): ManualFlowItem[][] {
  const orderedPerPage: (Block[] | undefined)[] = Array.from({ length: pageCount }, (_, p) => {
    const raw = pageBlocks[p];
    if (!raw) return undefined;
    return readingOrderFor([...raw], targetLayouts[`${p}:reading`]).filter(
      (b) => b.kind !== 'header' && b.kind !== 'footer',
    );
  });

  const absorbedBlockIds = new Set<NodeId>();
  const crossPageParaByLead = new Map<NodeId, CrossPageParagraphLink>();
  const crossPageTableByLead = new Map<NodeId, CrossPageTableLink>();

  for (let p = 0; p + 1 < pageCount; p++) {
    const cur = orderedPerPage[p];
    const nxt = orderedPerPage[p + 1];
    const paraPair = findCrossPageParagraphPair(cur, nxt);
    if (paraPair && !absorbedBlockIds.has(paraPair.lead.id)) {
      crossPageParaByLead.set(paraPair.lead.id, paraPair);
      absorbedBlockIds.add(paraPair.continuation.id);
    }
    const tablePair = findCrossPageTablePair(cur, nxt);
    if (tablePair && !absorbedBlockIds.has(tablePair.leadTable.id)) {
      crossPageTableByLead.set(tablePair.leadTable.id, tablePair);
      absorbedBlockIds.add(tablePair.continuationTable.id);
      if (tablePair.continuationCaption) absorbedBlockIds.add(tablePair.continuationCaption.id);
    }
  }

  const sectionBounds = computeSectionBounds(pageCount, outline);
  const result: ManualFlowItem[][] = [];

  for (let p = 0; p < pageCount; p++) {
    const blocks = orderedPerPage[p];
    if (!blocks || blocks.length === 0) {
      result.push([]);
      continue;
    }

    // Map captions to their parent visual (`figure` / `table`) so they render together as one cohesive card
    const captionByVisual = new Map<NodeId, Block>();
    const pairedCaptionIds = new Set<NodeId>();
    for (const b of blocks) {
      if (b.kind === 'caption' && b.captionOf && blocks.some((v) => v.id === b.captionOf)) {
        if (!captionByVisual.has(b.captionOf)) {
          captionByVisual.set(b.captionOf, b);
          pairedCaptionIds.add(b.id);
        }
      }
    }

    const items: ManualFlowItem[] = [];
    let assignedSectionOnPage = false;

    for (let i = 0; i < blocks.length; i++) {
      const b = blocks[i]!;
      if (absorbedBlockIds.has(b.id) || pairedCaptionIds.has(b.id)) continue;

      if (b.kind === 'title' || b.kind === 'heading') {
        const level = b.kind === 'title' ? 1 : Math.min(3, Math.max(1, b.level ?? 1));
        const sectionRange = !assignedSectionOnPage ? sectionBounds.get(p) : undefined;
        if (sectionRange) assignedSectionOnPage = true;
        items.push({
          kind: 'heading',
          id: b.id,
          block: b,
          level,
          ...(sectionRange ? { sectionRange } : {}),
        });
        continue;
      }

      if (b.kind === 'figure' || b.kind === 'table' || b.kind === 'equation') {
        const captionBlock = captionByVisual.get(b.id);
        const crossTable = b.kind === 'table' ? crossPageTableByLead.get(b.id) : undefined;
        if (crossTable) {
          items.push({
            kind: 'visual',
            id: b.id,
            visualKind: 'table',
            visualBlocks: [b, crossTable.continuationTable],
            captionBlock: captionBlock ?? crossTable.leadCaption,
            continuationCaptions: crossTable.continuationCaption ? [crossTable.continuationCaption] : undefined,
            spansCrossPage: true,
          });
        } else {
          items.push({
            kind: 'visual',
            id: b.id,
            visualKind: b.kind,
            visualBlocks: [b],
            captionBlock,
            spansCrossPage: false,
          });
        }
        continue;
      }

      if (b.kind === 'paragraph') {
        const paraBlocks: Block[] = [b];
        let stitched = b.sourceText;
        let spansCrossColumn = false;
        let spansCrossPage = false;

        // Check intra-page cross-column split (e.g. bottom of left column -> top of right column,
        // even if a floating top-right figure/caption sits in between in `blocks`!)
        let cursorIdx = i;
        while (cursorIdx + 1 < blocks.length) {
          let nextParaIdx = -1;
          for (let j = cursorIdx + 1; j < blocks.length; j++) {
            const cand = blocks[j]!;
            if (absorbedBlockIds.has(cand.id) || pairedCaptionIds.has(cand.id)) continue;
            if (cand.kind === 'figure' || cand.kind === 'table' || cand.kind === 'caption') continue;
            if (cand.kind === 'paragraph') nextParaIdx = j;
            break;
          }
          if (nextParaIdx < 0) break;
          const nextPara = blocks[nextParaIdx]!;
          const prevPara = paraBlocks[paraBlocks.length - 1]!;
          const isDifferentColumn = Math.abs(nextPara.bbox[0] - prevPara.bbox[0]) > 40 && nextPara.bbox[1] < prevPara.bbox[3];
          if (isDifferentColumn && isMidSentenceContinuation(stitched, nextPara.sourceText)) {
            paraBlocks.push(nextPara);
            absorbedBlockIds.add(nextPara.id);
            stitched = joinStitchedSourceText(stitched, nextPara.sourceText);
            spansCrossColumn = true;
            cursorIdx = nextParaIdx;
          } else {
            break;
          }
        }

        // Check cross-page continuation from the final merged block on this page onto `Page p+1`
        const lastInChain = paraBlocks[paraBlocks.length - 1]!;
        const crossLink = crossPageParaByLead.get(lastInChain.id);
        if (crossLink) {
          paraBlocks.push(crossLink.continuation);
          stitched = joinStitchedSourceText(stitched, crossLink.continuation.sourceText);
          spansCrossPage = true;
        }

        const callout = classifyManualCallout(stitched);
        const listMarker = !callout ? extractListMarker(stitched) : undefined;
        items.push({
          kind: 'paragraph',
          id: b.id,
          blocks: paraBlocks,
          stitchedSource: stitched,
          spansCrossPage,
          spansCrossColumn,
          ...(callout ? { callout } : {}),
          ...(listMarker ? { listMarker } : {}),
        });
        continue;
      }

      // Remaining auxiliary translatable/non-translatable blocks (`caption` orphan, `footnote`, `authors`, `reference`)
      items.push({
        kind: 'auxiliary',
        id: b.id,
        block: b,
      });
    }

    result.push(items);
  }

  return result;
}

/** True when at least one translatable block on `blocks` has started or finished translation. */
export function hasAnyPageTranslationActivity(
  blocks: readonly Block[] | undefined,
  translations: Record<NodeId, { state: string; activeRevisionId?: string } | undefined>,
): boolean {
  if (!blocks || blocks.length === 0) return false;
  return blocks.some((b) => {
    if (!isTranslatable(b.kind)) return false;
    const tr = translations[b.id];
    return !!tr && (tr.state === 'translating' || tr.state === 'committed' || tr.state === 'failed' || !!tr.activeRevisionId);
  });
}
