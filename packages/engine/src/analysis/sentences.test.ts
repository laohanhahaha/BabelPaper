import { describe, expect, it } from 'vitest';
import { splitSentences } from './sentences';

describe('splitSentences', () => {
  it('splits on sentence ends but not on abbreviations', () => {
    const text = 'As shown in Fig. 3, it works. We use e.g. ResNet. Done!';
    const spans = splitSentences(text).map(([s, e]) => text.slice(s, e));
    expect(spans).toEqual(['As shown in Fig. 3, it works.', 'We use e.g. ResNet.', 'Done!']);
  });

  it('covers the text without overlap', () => {
    const text = 'One. Two. Three.';
    const spans = splitSentences(text);
    for (let i = 1; i < spans.length; i++) expect(spans[i]![0]).toBeGreaterThan(spans[i - 1]![1]);
    expect(spans[spans.length - 1]![1]).toBe(text.length);
  });
});
