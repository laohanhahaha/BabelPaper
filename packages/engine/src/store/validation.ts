import type { Annotation, GlossaryEntry, Span } from '@babelpaper/core';

export class InvalidCommandError extends Error {}

function requireValue(condition: unknown, message: string): asserts condition {
  if (!condition) throw new InvalidCommandError(message);
}

export function validSpan(span: Span | null, length: number): void {
  requireValue(span === null || (Array.isArray(span) && span.length === 2 &&
    span.every(Number.isSafeInteger) && span[0] >= 0 && span[0] < span[1] && span[1] <= length), '批注范围超出文本');
}

export function validateAnnotation(a: Annotation): void {
  requireValue(a && typeof a.id === 'string' && a.id.length > 0 && a.id.length <= 128, '批注 ID 无效');
  requireValue(['highlight', 'underline', 'note'].includes(a.kind), '批注类型无效');
  requireValue(['yellow', 'green', 'blue', 'pink'].includes(a.color), '批注颜色无效');
  requireValue(a.side === 'source' || a.side === 'target', '批注侧别无效');
  requireValue(typeof a.quote === 'string' && a.quote.length <= 50_000 &&
    (a.note === undefined || (typeof a.note === 'string' && a.note.length <= 50_000)), '批注内容过长或无效');
  requireValue(typeof a.createdAt === 'string' && Number.isFinite(Date.parse(a.createdAt)), '批注时间无效');
}

export function validateGlossary(entry: GlossaryEntry): GlossaryEntry {
  requireValue(entry && typeof entry.id === 'string' && entry.id.length > 0 && entry.id.length <= 128, '术语 ID 无效');
  requireValue(typeof entry.source === 'string' && typeof entry.target === 'string', '术语内容无效');
  const source = entry.source.trim();
  const target = entry.target.trim();
  requireValue(source.length > 0 && source.length <= 200 && target.length > 0 && target.length <= 200 &&
    !/[⟦⟧\r\n]/.test(source + target), '术语需为 1–200 字符，且不能包含换行或保留符号');
  return { id: entry.id, source, target };
}
