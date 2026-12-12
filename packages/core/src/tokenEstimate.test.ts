import { describe, expect, it } from 'vitest';
import { estimateTranslationWorkload, formatCompactCount } from './tokenEstimate';

describe('tokenEstimate', () => {
  it('computes exact remaining pages, chars, and token scale for fully analyzed documents', () => {
    const est = estimateTranslationWorkload({
      totalPages: 10,
      analyzedPages: 10,
      untranslatedBlocks: [
        { pageIndex: 0, sourceText: 'Attention Is All You Need. We propose a new simple network architecture.' },
        { pageIndex: 0, sourceText: 'The Transformer relies entirely on self-attention mechanisms.' },
        { pageIndex: 2, sourceText: 'Experiments on two machine translation tasks show superior quality.' },
      ],
      reasoningEffort: 'medium',
    });

    expect(est.extrapolated).toBe(false);
    expect(est.remainingPages).toBe(2);
    expect(est.remainingBlocks).toBe(3);
    expect(est.sourceChars).toBeGreaterThan(150);
    expect(est.estimatedInputTokens).toBeGreaterThan(500);
    expect(est.estimatedOutputTokens).toBeGreaterThan(100);
    expect(est.estimatedTotalTokens).toBe(est.estimatedInputTokens + est.estimatedOutputTokens);
  });

  it('extrapolates proportionally for lazily analyzed long manuals (>40 pages)', () => {
    const est = estimateTranslationWorkload({
      totalPages: 200,
      analyzedPages: 10,
      untranslatedBlocks: [
        { pageIndex: 0, sourceText: 'Register SPI_CR1 reset value 0x0000 controls clock polarity and phase.' },
        { pageIndex: 1, sourceText: 'DMA stream arbitration prioritizes higher channel numbers.' },
      ],
      reasoningEffort: 'high',
    });

    expect(est.extrapolated).toBe(true);
    expect(est.remainingBlocks).toBe(40); // 2 * (200 / 10)
    expect(est.remainingPages).toBe(40);
    expect(formatCompactCount(est.estimatedTotalTokens)).toMatch(/k$/);
  });
});
