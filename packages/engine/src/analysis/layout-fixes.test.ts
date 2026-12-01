import { describe, expect, it } from 'vitest';
import { analyzePage, createAnalysisState, type GraphicBox, type TextRun } from './analyze';

const run = (str: string, x0: number, x1: number, baseline: number, size = 10, font = 'body'): TextRun => ({
  str,
  x0,
  x1,
  baseline,
  size,
  font,
});

describe('layout analysis regression fixes', () => {
  it('keeps superscripts and subscripts on their own column line despite misaligned opposite-column baselines', () => {
    const runs: TextRun[] = [
      // Left column body lines at baseline 100, 112, 124, 136, 148, 160
      run('In CASSI, the mask m ∈ R', 50, 180, 100, 10),
      run('H×W', 180, 201, 96.4, 7), // superscript bridging the gap
      run('is used to modulate', 206, 286, 100, 10),
      run('the HSI signals from F', 50, 165, 112, 10),
      run('0', 165, 170, 113.5, 7), // subscript
      run('for reconstruction and', 173, 286, 112, 10),
      run('we set the initial learning rate to 1 × 10', 50, 240, 124, 10),
      run('−3', 240, 250, 120.4, 7), // superscript
      run('and the', 253, 286, 124, 10),
      run('training follows standard settings across', 50, 286, 136, 10),
      run('multiple benchmarks with strong accuracy.', 50, 286, 148, 10),
      // Right column offset by ~4pt (baseline 96, 108, 120, 132, 144) — would previously steal H×W and −3!
      run('Right column prose starts at an offset', 310, 545, 96, 10),
      run('baseline compared to the left column,', 310, 545, 108, 10),
      run('which previously caused baseline clusters', 310, 545, 120, 10),
      run('to steal superscripts across the gutter', 310, 545, 132, 10),
      run('and split paragraphs into overlapping shards.', 310, 545, 144, 10),
    ];

    const blocks = analyzePage({ index: 0, width: 612, height: 792, runs, graphics: [] }, createAnalysisState());
    const paragraphs = blocks.filter((b) => b.kind === 'paragraph');
    expect(paragraphs).toHaveLength(2);
    expect(paragraphs[0]!.sourceText).toMatch(/R\s*H×W is used to modulate/);
    expect(paragraphs[0]!.sourceText).toMatch(/F\s*0 for reconstruction/);
    expect(paragraphs[0]!.sourceText).toMatch(/10\s*−3 and the/);
    expect(paragraphs[1]!.sourceText).toContain('Right column prose');
  });

  it('prevents a lower table from swallowing continuation lines of an upper table caption', () => {
    const runs: TextRun[] = [
      // Left column body so page is two-column
      ...Array.from({ length: 12 }, (_, i) =>
        run('Left column prose line explaining the experiments in detail.', 50, 286, 80 + i * 12, 10),
      ),
      // Right column: Table 2 (y 70..120), 3-line caption (y 137..168), Table 3 (y 186..230), caption (y 247..260)
      run('Width', 317, 340, 82, 9),
      run('96', 380, 395, 82, 9),
      run('128', 430, 448, 82, 9),
      run('sum', 317, 340, 98, 9),
      run('51.1', 380, 400, 98, 9),
      run('58.5', 430, 450, 98, 9),
      run('star', 317, 340, 114, 9),
      run('57.6', 380, 400, 114, 9),
      run('64.0', 430, 450, 114, 9),
      run('Table 2. ImageNet accuracy of DemoNet using', 309, 545, 144, 9, 'cap'),
      run('sum operation or star operation with widths.', 309, 545, 155, 9, 'cap'),
      run('We gradually increase width by a step of 32.', 309, 540, 166, 9, 'cap'),
      run('Depth', 317, 340, 193, 9),
      run('10', 380, 395, 193, 9),
      run('12', 430, 448, 193, 9),
      run('sum', 317, 340, 209, 9),
      run('60.1', 380, 400, 209, 9),
      run('65.4', 430, 450, 209, 9),
      run('star', 317, 340, 225, 9),
      run('66.2', 380, 400, 225, 9),
      run('70.5', 430, 450, 225, 9),
      run('Table 3. ImageNet accuracy with different depths.', 309, 545, 254, 9, 'cap'),
    ];
    const graphics: GraphicBox[] = [
      { bbox: [311, 72, 543, 72.5], image: false },
      { bbox: [311, 122, 543, 122.5], image: false },
      { bbox: [311, 183, 543, 183.5], image: false },
      { bbox: [311, 232, 543, 232.5], image: false },
    ];

    const blocks = analyzePage({ index: 3, width: 612, height: 792, runs, graphics }, createAnalysisState());
    const tab2Cap = blocks.find((b) => b.kind === 'caption' && b.label === 'Table 2');
    const tab3 = blocks.find((b) => b.kind === 'table' && b.label === 'Table 3');
    expect(tab2Cap).toBeDefined();
    expect(tab3).toBeDefined();
    expect(tab2Cap!.sourceText).toContain('We gradually increase width by a step of 32.');
    expect(tab3!.bbox[1]).toBeGreaterThan(tab2Cap!.bbox[3]);
  });

  it('prevents a single-column figure from stealing cells from a full-width table above it', () => {
    const runs: TextRun[] = [
      run('Table 3. Ablation results on standard benchmarks.', 50, 545, 80, 9, 'cap'),
      run('Variant', 70, 110, 110, 8.5),
      run('PSNR', 480, 510, 110, 8.5),
      run('Baseline', 70, 110, 125, 8.5),
      run('30.43', 480, 510, 125, 8.5),
      run('w/o FM', 70, 110, 140, 8.5),
      run('30.36', 480, 510, 140, 8.5),
      run('Figure 7. Training loss curve in the left column.', 50, 286, 260, 9, 'cap'),
      ...Array.from({ length: 8 }, (_, i) =>
        run('Left column body paragraph discussing ablation findings.', 50, 286, 290 + i * 12, 10),
      ),
      ...Array.from({ length: 8 }, (_, i) =>
        run('Right column body paragraph discussing model efficiency.', 310, 545, 290 + i * 12, 10),
      ),
    ];
    const graphics: GraphicBox[] = [
      { bbox: [56, 98, 539, 150], image: false }, // full-width Table 3 box
      { bbox: [60, 165, 275, 245], image: false }, // left-column Figure 7 plot
    ];

    const blocks = analyzePage({ index: 7, width: 612, height: 792, runs, graphics }, createAnalysisState());
    const table3 = blocks.find((b) => b.kind === 'table' && b.label === 'Table 3');
    const fig7 = blocks.find((b) => b.kind === 'figure' && b.label === 'Figure 7');
    expect(table3).toBeDefined();
    expect(fig7).toBeDefined();
    expect(fig7!.bbox[1]).toBeGreaterThanOrEqual(table3!.bbox[3]);
    expect(blocks.find((b) => b.kind === 'caption' && b.label === 'Table 3')?.captionOf).toBe(table3!.id);
    expect(blocks.find((b) => b.kind === 'caption' && b.label === 'Figure 7')?.captionOf).toBe(fig7!.id);
  });

  it('groups numbered display equations cleanly without gluing (1) onto following prose or rejecting wide equations', () => {
    const runs: TextRun[] = [
      run('Then we formulate the dispersion process as follow:', 50, 286, 100, 10),
      run("y'(x, y, n) = y(x, y − d(βn − βr)),", 94, 243, 118, 10),
      run('(1)', 274, 286, 118, 10),
      run("where y' represents the multi-channel shifted version", 50, 286, 134, 10),
      run('of the measurement across spectral channels in practice.', 50, 286, 146, 10),
      // Wide equation with math identifiers (e.g. LSDL, Fgt, Fpred)
      run('Ltotal = LSDL(ygt, ypred) + λLFDL(Fgt, Fpred).', 52, 265, 175, 10),
      run('(2)', 274, 286, 175, 10),
      run('It is worth mentioning that this loss converges rapidly', 50, 286, 192, 10),
      run('without requiring additional regularization terms.', 50, 286, 204, 10),
      // Right column prose for two-column detection
      ...Array.from({ length: 10 }, (_, i) =>
        run('Right column prose explaining the architecture design.', 310, 545, 100 + i * 12, 10),
      ),
    ];

    const blocks = analyzePage({ index: 2, width: 612, height: 792, runs, graphics: [] }, createAnalysisState());
    const eqs = blocks.filter((b) => b.kind === 'equation');
    expect(eqs).toHaveLength(2);
    const paras = blocks.filter((b) => b.kind === 'paragraph');
    expect(paras.some((p) => p.sourceText.startsWith('(1)'))).toBe(false);
    expect(paras.some((p) => p.sourceText.startsWith('(2)'))).toBe(false);
    expect(paras.some((p) => p.sourceText.startsWith("where y' represents"))).toBe(true);
    expect(paras.some((p) => p.sourceText.startsWith('It is worth mentioning'))).toBe(true);
  });

  it('preserves corrupt-glyph formula extractions as original equation regions while keeping readable prose translatable', () => {
    const runs: TextRun[] = [
      run('We explain the implicit expansion in detail below.', 50, 286, 100, 10),
      run('= ' + '\uFFFF'.repeat(40), 50, 286, 130, 10),
      run('This readable paragraph explains how the kernel trick', 50, 286, 160, 10),
      run('maps input features x1, x2 \uFFFF R into a higher space.', 50, 286, 172, 10),
    ];

    const blocks = analyzePage({ index: 2, width: 612, height: 792, runs, graphics: [] }, createAnalysisState());
    const corrupt = blocks.find((b) => b.sourceText.includes('\uFFFF'.repeat(10)));
    const readable = blocks.find((b) => b.sourceText.includes('This readable paragraph'));
    expect(corrupt?.kind).toBe('equation');
    expect(readable?.kind).toBe('paragraph');
  });

  it('keeps two-column detection accurate even when a large small-font table dominates the page', () => {
    const runs: TextRun[] = [
      // Dense 7.5pt table at top of page (more characters than bottom body prose)
      ...Array.from({ length: 18 }, (_, i) =>
        run('MethodName 31.42/0.912 32.15/0.923 33.01/0.935 34.12/0.941', 55, 540, 80 + i * 10, 7.5, 'tab'),
      ),
      // Two-column 10pt body prose at bottom
      ...Array.from({ length: 6 }, (_, i) =>
        run('Left column prose below the spanning benchmark table.', 50, 286, 560 + i * 12, 10, 'body'),
      ),
      ...Array.from({ length: 6 }, (_, i) =>
        run('Right column prose below the spanning benchmark table.', 310, 545, 560 + i * 12, 10, 'body'),
      ),
    ];

    const blocks = analyzePage({ index: 5, width: 612, height: 792, runs, graphics: [] }, createAnalysisState());
    const leftBody = blocks.find((b) => b.sourceText.includes('Left column prose'));
    const rightBody = blocks.find((b) => b.sourceText.includes('Right column prose'));
    expect(leftBody).toBeDefined();
    expect(rightBody).toBeDefined();
    expect(leftBody!.id).not.toBe(rightBody!.id);
    expect(leftBody!.bbox[2]).toBeLessThan(300);
    expect(rightBody!.bbox[0]).toBeGreaterThan(300);
  });

  it('keeps the short last line of a full-width caption attached instead of splitting it into the left column', () => {
    const runs: TextRun[] = [
      run('Figure 3. An overview of the proposed architecture spanning both columns in full width.', 50, 545, 195, 9, 'cap'),
      run('The module performs modulation and channel mixing across stages.', 50, 545, 206, 9, 'cap'),
      run('mixer and two skip-connections.', 50, 175, 217, 9, 'cap'),
      ...Array.from({ length: 8 }, (_, i) =>
        run('Left column prose below the full-width figure caption.', 50, 286, 245 + i * 12, 10, 'body'),
      ),
      ...Array.from({ length: 8 }, (_, i) =>
        run('Right column prose below the full-width figure caption.', 310, 545, 245 + i * 12, 10, 'body'),
      ),
    ];
    const graphics: GraphicBox[] = [{ bbox: [60, 75, 540, 175], image: true }];

    const blocks = analyzePage({ index: 2, width: 612, height: 792, runs, graphics }, createAnalysisState());
    const cap = blocks.find((b) => b.kind === 'caption' && b.label === 'Figure 3');
    expect(cap).toBeDefined();
    expect(cap!.sourceText).toContain('mixer and two skip-connections.');
    expect(blocks.filter((b) => b.sourceText.includes('mixer and two skip-connections.'))).toHaveLength(1);
  });
});
