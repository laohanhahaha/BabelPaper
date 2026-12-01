import { describe, expect, it } from 'vitest';
import { evidenceCaptureScale } from './evidenceScale';
describe('long-page screenshot evidence', () => {
  it('fits a complete long overview without changing CSS geometry and retains normal-page detail', () => {
    expect(evidenceCaptureScale(612, 792, 1.5, false)).toBe(1.5);
    const scale = evidenceCaptureScale(1400, 20000, 1.5, false);
    expect(scale).toBeLessThan(1);
    expect(1400 * 20000 * scale * scale).toBeLessThanOrEqual(16000000);
    expect(20000 * scale).toBeLessThanOrEqual(8192);
    expect(evidenceCaptureScale(600, 800, 2, true)).toBe(2);
  });
  it('rejects oversized crops and invalid dimensions rather than silently reducing crop detail', () => {
    expect(() => evidenceCaptureScale(1400, 20000, 1.5, true)).toThrow('缩小');
    expect(() => evidenceCaptureScale(0, 800, 1.5, false)).toThrow('无效');
    expect(() => evidenceCaptureScale(600, 800, NaN, false)).toThrow('无效');
  });
});
