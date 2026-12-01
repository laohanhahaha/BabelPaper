/** Fit full-page overviews to Chromium's screenshot limits; crops retain their requested detail. */
export function evidenceCaptureScale(width: number, height: number, requested: number, cropped: boolean): number {
  if (![width, height, requested].every(Number.isFinite) || width <= 0 || height <= 0 || requested < 1 || requested > 2) throw new Error('截图尺寸无效');
  const capacity = Math.min(Math.sqrt(16_000_000 / (width * height)), 8192 / Math.max(width, height));
  if (cropped && capacity < requested) throw new Error('截图区域过大，请缩小局部区域');
  if (capacity >= requested) return requested;
  const overview = Math.floor(capacity * 10000) / 10000;
  if (overview < .01) throw new Error('页面过长，无法生成可用概览');
  return overview;
}
