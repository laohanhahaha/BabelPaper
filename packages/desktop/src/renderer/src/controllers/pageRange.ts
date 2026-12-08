/**
 * Pure parser for 1-based page range expressions entered by the user
 * (e.g. `"5"`, `"12-25"`, `"1, 3, 10–15"`, `"1，5，20~24"`).
 * Returns deduplicated, sorted 0-based page indices.
 */

export interface ParsedPageRange {
  pages: number[];
  label: string;
  error?: string;
}

export function parsePageRangeInput(input: string, totalPages: number): ParsedPageRange {
  const raw = input.trim();
  if (!raw) {
    return { pages: [], label: '', error: '请输入页码或范围，例如 12-25 或 1, 3, 8-12' };
  }
  if (totalPages <= 0) {
    return { pages: [], label: '', error: '当前文档尚未加载完成' };
  }

  const tokens = raw
    .split(/[,，、;；]+/)
    .map((t) => t.trim())
    .filter(Boolean);
  if (tokens.length === 0) {
    return { pages: [], label: '', error: '请输入有效的页码范围' };
  }

  const pageSet = new Set<number>();
  for (const token of tokens) {
    const rangeMatch = /^(\d+)\s*[-–—~至到]\s*(\d+)$/.exec(token);
    if (rangeMatch) {
      const a = Number(rangeMatch[1]);
      const b = Number(rangeMatch[2]);
      if (!Number.isInteger(a) || !Number.isInteger(b) || a < 1 || b < 1 || a > totalPages || b > totalPages) {
        return { pages: [], label: '', error: `页码范围 ${token} 超出文档范围（1–${totalPages}）` };
      }
      const start = Math.min(a, b);
      const end = Math.max(a, b);
      for (let p = start; p <= end; p++) pageSet.add(p - 1);
      continue;
    }

    if (/^\d+$/.test(token)) {
      const n = Number(token);
      if (!Number.isInteger(n) || n < 1 || n > totalPages) {
        return { pages: [], label: '', error: `第 ${token} 页超出文档范围（1–${totalPages}）` };
      }
      pageSet.add(n - 1);
      continue;
    }

    return { pages: [], label: '', error: `无法识别的页码格式：“${token}”（示例：12-25 或 1, 3, 8-12）` };
  }

  const pages = [...pageSet].sort((a, b) => a - b);
  const label =
    pages.length === 1
      ? `第 ${pages[0]! + 1} 页`
      : `第 ${pages[0]! + 1}–${pages[pages.length - 1]! + 1} 页（共 ${pages.length} 页）`;

  return { pages, label };
}
