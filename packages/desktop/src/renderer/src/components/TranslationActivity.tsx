import { useEffect, useState } from 'react';
import { isTranslatable } from '@babelpaper/core';
import { useDocumentStore } from '../store/documentStore';
import { useUiStore } from '../store/uiStore';
import { activityMessage } from './activityMessage';

export function TranslationActivity() {
  const doc = useDocumentStore((s) => s.doc);
  const activity = useDocumentStore((s) => s.activity);
  const currentPage = useUiStore((s) => s.currentPage);
  const blocks = useDocumentStore((s) => s.pageBlocks[currentPage]);
  const translations = useDocumentStore((s) => s.translations);
  const allBlocks = useDocumentStore((s) => s.blocks);
  const [now, setNow] = useState(Date.now);
  const ticking = !!activity?.requests.some((r) => r.phase !== 'streaming') && !activity.paused;
  useEffect(() => {
    if (!ticking) return;
    const timer = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, [ticking]);
  if (!doc) return null;
  const ids = (blocks ?? []).filter((b) => isTranslatable(b.kind)).map((b) => b.id);
  const complete = ids.filter((id) => translations[id]?.state === 'committed' || translations[id]?.activeRevisionId).length;
  const failed = ids.filter((id) => translations[id]?.state === 'failed').length;
  const message = activityMessage(activity, now);
  const translatingPages = [...new Set((activity?.requests ?? []).flatMap((r) => {
    const block = allBlocks[r.nodeId];
    return block ? [block.pageIndex + 1] : [];
  }))].sort((a, b) => a - b);
  const position = translatingPages.length ? `翻译进度：第 ${translatingPages.join('、')} 页 · ` : '';
  return <div className={`translation-activity${activity?.paused ? ' paused' : ''}`}>
    <span className="activity-page">第 {currentPage + 1} 页 · {complete}/{ids.length} 段可读</span>
    <span className="activity-message" role="status">{failed ? `${failed} 个段落翻译失败，可在段落处重试` : `${position}${message.text}`}</span>
    {message.elapsed && <span className="activity-elapsed" aria-hidden="true">{message.elapsed}</span>}
  </div>;
}
