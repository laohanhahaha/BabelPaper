import { describe, expect, it } from 'vitest';
import { parsePageRangeInput } from './pageRange';

describe('parsePageRangeInput', () => {
  it('parses single pages, ranges, Chinese punctuation, and deduplicates sorted 0-based indices', () => {
    expect(parsePageRangeInput('5', 20)).toEqual({
      pages: [4],
      label: '第 5 页',
    });

    expect(parsePageRangeInput('12-15', 30)).toEqual({
      pages: [11, 12, 13, 14],
      label: '第 12–15 页（共 4 页）',
    });

    expect(parsePageRangeInput('1， 3, 10–12、 11~13', 30)).toEqual({
      pages: [0, 2, 9, 10, 11, 12],
      label: '第 1–13 页（共 6 页）',
    });
  });

  it('normalizes reversed ranges and rejects out-of-bounds or malformed expressions', () => {
    expect(parsePageRangeInput('8-6', 10).pages).toEqual([5, 6, 7]);
    expect(parsePageRangeInput('', 10).error).toBeTruthy();
    expect(parsePageRangeInput('0-3', 10).error).toMatch(/超出文档范围/);
    expect(parsePageRangeInput('5-12', 10).error).toMatch(/超出文档范围/);
    expect(parsePageRangeInput('abc', 10).error).toMatch(/无法识别/);
  });
});
