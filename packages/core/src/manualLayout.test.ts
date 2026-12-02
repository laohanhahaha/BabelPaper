import { describe, expect, it } from 'vitest';
import type { Block } from './ast';
import {
  buildManualDocumentFlow,
  classifyManualCallout,
  compareBlocksInDocumentOrder,
  findCrossPageParagraphPair,
  findCrossPageTablePair,
  isMidSentenceContinuation,
  joinStitchedSourceText,
} from './manualLayout';

function mkBlock(
  partial: Partial<Block> & Pick<Block, 'id' | 'kind' | 'pageIndex' | 'order'>,
): Block {
  return {
    bbox: [50, 80, 520, 140],
    sourceText: '',
    lines: [],
    fontSize: 10,
    ...partial,
  };
}

describe('manualLayout ("形态 A" Cross-Page & Cross-Column Stitching Engine)', () => {
  it('heals line-break hyphenation while preserving semantic compound hyphens', () => {
    expect(joinStitchedSourceText('The peripheral configu-', 'ration register controls clocking.')).toBe(
      'The peripheral configuration register controls clocking.',
    );
    expect(joinStitchedSourceText('Transformer uses multi-', 'head self-attention.')).toBe(
      'Transformer uses multi-head self-attention.',
    );
    expect(joinStitchedSourceText('In SPI2-', 'based transfers, NSS stays low.')).toBe(
      'In SPI2-based transfers, NSS stays low.',
    );
  });

  it('detects mid-sentence continuations accurately and rejects headings, bullets, and callouts', () => {
    expect(
      isMidSentenceContinuation(
        'The SPI peripheral enters low-power state when the clock is',
        'disabled in STOP mode unless FRXTH is set.',
      ),
    ).toBe(true);
    expect(
      isMidSentenceContinuation(
        'This register configures baud rate,',
        'clock polarity, and frame format.',
      ),
    ).toBe(true);
    expect(
      isMidSentenceContinuation(
        'This completes the initialization sequence.',
        'Next, enable the peripheral clock.',
      ),
    ).toBe(false);
    expect(
      isMidSentenceContinuation(
        'Configure the following parameters',
        '• Set SPE bit to 1 in SPI_CR1.',
      ),
    ).toBe(false);
    expect(
      isMidSentenceContinuation(
        'Check bus status before writing',
        'WARNING: Writing while BSY=1 corrupts the shift register.',
      ),
    ).toBe(false);
  });

  it('stitches cross-page paragraphs even across top-of-page [t] figure/table floats and suppresses duplicates', () => {
    const p0: Block[] = [
      mkBlock({ id: 'p0-h', kind: 'heading', pageIndex: 0, order: 0, level: 1, sourceText: '28.5 SPI Functional Description' }),
      mkBlock({
        id: 'p0-b1',
        kind: 'paragraph',
        pageIndex: 0,
        order: 1,
        sourceText: 'WARNING: Do not change BR[2:0] while communication is ongoing.',
      }),
      mkBlock({
        id: 'p0-tail',
        kind: 'paragraph',
        pageIndex: 0,
        order: 2,
        sourceText: 'During master reception, the shift register latches MISO on the active SCK edge when',
      }),
    ];

    // Page 1 opens with a top LaTeX/FrameMaker figure + caption float BEFORE the continuing sentence!
    const p1: Block[] = [
      mkBlock({ id: 'p1-hdr', kind: 'header', pageIndex: 1, order: 10, sourceText: 'RM0433 | Page 2' }),
      mkBlock({ id: 'p1-fig', kind: 'figure', pageIndex: 1, order: 11, bbox: [60, 50, 520, 220], label: 'Figure 14' }),
      mkBlock({
        id: 'p1-cap',
        kind: 'caption',
        pageIndex: 1,
        order: 12,
        captionOf: 'p1-fig',
        sourceText: 'Figure 14. Master full-duplex timing diagram.',
      }),
      mkBlock({
        id: 'p1-cont',
        kind: 'paragraph',
        pageIndex: 1,
        order: 13,
        sourceText: 'RXNE is cleared and the prescaler counter reaches zero.',
      }),
      mkBlock({
        id: 'p1-next',
        kind: 'paragraph',
        pageIndex: 1,
        order: 14,
        sourceText: 'After reception completes, software reads SPI_DR.',
      }),
    ];

    const link = findCrossPageParagraphPair(p0, p1);
    expect(link?.lead.id).toBe('p0-tail');
    expect(link?.continuation.id).toBe('p1-cont');

    const flow = buildManualDocumentFlow(2, [p0, p1], {});
    expect(flow[0]).toHaveLength(3);

    // Callout detected on p0-b1
    expect(flow[0]![1]).toMatchObject({
      kind: 'paragraph',
      callout: { kind: 'warning' },
    });

    // Cross-page stitched paragraph on p0 contains BOTH p0-tail and p1-cont
    const stitchedItem = flow[0]![2]!;
    expect(stitchedItem.kind).toBe('paragraph');
    if (stitchedItem.kind === 'paragraph') {
      expect(stitchedItem.spansCrossPage).toBe(true);
      expect(stitchedItem.blocks.map((b) => b.id)).toEqual(['p0-tail', 'p1-cont']);
      expect(stitchedItem.stitchedSource).toBe(
        'During master reception, the shift register latches MISO on the active SCK edge when RXNE is cleared and the prescaler counter reaches zero.',
      );
    }

    // On Page 1: p1-cont was absorbed (not duplicated!), while Figure 14 + paired caption + p1-next remain intact
    expect(flow[1]!.map((it) => it.id)).toEqual(['p1-fig', 'p1-next']);
    const figItem = flow[1]![0]!;
    expect(figItem.kind).toBe('visual');
    if (figItem.kind === 'visual') {
      expect(figItem.captionBlock?.id).toBe('p1-cap');
    }
  });

  it('merges cross-page continuation tables (Table N + Table N continued) and sorts out-of-order lazy blocks', () => {
    const p0: Block[] = [
      mkBlock({ id: 't1-cap', kind: 'caption', pageIndex: 0, order: 50, captionOf: 't1', sourceText: 'Table 8. SPI2 register map.' }),
      mkBlock({ id: 't1', kind: 'table', pageIndex: 0, order: 51, label: 'Table 8', bbox: [40, 420, 540, 760] }),
    ];
    const p1: Block[] = [
      mkBlock({
        id: 't1-cont-cap',
        kind: 'caption',
        pageIndex: 1,
        order: 3, // Lower `order` than p0 to simulate out-of-order lazy analysis!
        captionOf: 't1-cont',
        sourceText: 'Table 8 (continued). SPI2 register map.',
      }),
      mkBlock({ id: 't1-cont', kind: 'table', pageIndex: 1, order: 4, label: 'Table 8', bbox: [40, 60, 540, 380] }),
    ];

    expect([p1[0]!, p0[0]!].sort(compareBlocksInDocumentOrder).map((b) => b.id)).toEqual(['t1-cap', 't1-cont-cap']);

    const tablePair = findCrossPageTablePair(p0, p1);
    expect(tablePair?.leadTable.id).toBe('t1');
    expect(tablePair?.continuationTable.id).toBe('t1-cont');

    const flow = buildManualDocumentFlow(2, [p0, p1], {});
    expect(flow[0]).toHaveLength(1);
    const mergedTable = flow[0]![0]!;
    expect(mergedTable.kind).toBe('visual');
    if (mergedTable.kind === 'visual') {
      expect(mergedTable.spansCrossPage).toBe(true);
      expect(mergedTable.visualBlocks.map((b) => b.id)).toEqual(['t1', 't1-cont']);
      expect(mergedTable.captionBlock?.id).toBe('t1-cap');
    }
    // Continuation table & its "(continued)" caption are absorbed from page 1
    expect(flow[1]).toHaveLength(0);

    expect(classifyManualCallout('NOTE: Always clear OVR before re-enabling DMA.')).toEqual({
      kind: 'note',
      badge: '说明 · NOTE',
    });
  });
});
