import type { SessionActivity } from '@babelpaper/core';

/** Describe observed phases, without promising a completion time. */
export function activityMessage(activity: SessionActivity | null, now: number): { text: string; elapsed: string } {
  if (!activity) return { text: '正在准备翻译', elapsed: '' };
  const { requests, paused, queued, layout } = activity;
  if (paused) return { text: paused === 'user'
    ? `已暂停后续翻译${requests.length || layout ? ' · 已发送的请求仍在收尾' : ' · 可随时继续'}`
    : '翻译已暂停 · 请检查模型服务设置', elapsed: '' };
  const streaming = requests.filter((r) => r.phase === 'streaming');
  const receiving = requests.filter((r) => r.phase === 'receiving');
  const waiting = requests.filter((r) => r.phase === 'waiting');
  if (streaming.length) return { text: `正在翻译 ${requests.length} 个段落 · 完整句子会逐句显示`, elapsed: '' };
  const active = receiving.length ? receiving : waiting;
  if (active.length) {
    const seconds = Math.max(0, Math.floor((now - Math.min(...active.map((r) => r.since))) / 1000));
    return { text: receiving.length ? '正在接收译文 · 首句完整后即可阅读' : '等待模型响应 · 可以先阅读原文', elapsed: `已等待 ${seconds} 秒` };
  }
  if (requests.length) {
    const retryAt = Math.min(...requests.map((r) => r.retryAt ?? now));
    return { text: '连接暂缓 · 正在自动重试', elapsed: `${Math.max(0, Math.ceil((retryAt - now) / 1000))} 秒后重试` };
  }
  if (queued) return { text: `${queued} 个段落排队中 · 按文档顺序翻译`, elapsed: '' };
  if (layout) return { text: layout.visual ? `${layout.phase === 'scan' ? '正在扫描' : layout.phase === 'repair' ? '正在局部修复' : '正在联合检查'}${layout.pageIndices?.length && layout.pageIndices.length > 1 ? `第 ${layout.pageIndices[0]! + 1}–${layout.pageIndices.at(-1)! + 1} 页` : `第 ${layout.pageIndex + 1} 页`}${layout.round ? ` · 第 ${layout.round} 次交互` : ''} · 可继续阅读`
    : `正在整理第 ${layout.pageIndex + 1} 页排版 · 译文可直接阅读`, elapsed: '' };
  if (activity.layoutFallback) return { text: `第 ${activity.layoutFallback.pageIndex + 1} 页使用本地排版 · 译文可直接阅读`, elapsed: '' };
  return { text: '已完成当前翻译队列', elapsed: '' };
}
