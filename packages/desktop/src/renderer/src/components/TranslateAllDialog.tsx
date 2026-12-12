import { useMemo, useState } from 'react';
import { estimateTranslationWorkload, formatCompactCount } from '@babelpaper/core';
import { useDocumentStore, translatableIds, useEngine } from '../store/documentStore';
import { useSettingsStore } from '../store/settingsStore';
import { Modal } from './Modal';

/** Confirms full-document translation with remaining pages, character count, and estimated token budget. */
export function TranslateAllDialog({ onClose }: { onClose: () => void }) {
  const engine = useEngine();
  const doc = useDocumentStore((s) => s.doc);
  const pages = useDocumentStore((s) => s.pages);
  const pageBlocks = useDocumentStore((s) => s.pageBlocks);
  const blocks = useDocumentStore((s) => s.blocks);
  const translations = useDocumentStore((s) => s.translations);
  const analyzed = useDocumentStore((s) => s.analyzed);
  const settings = useSettingsStore((s) => s.settings);
  const [error, setError] = useState<string | null>(null);
  const [starting, setStarting] = useState(false);

  const estimate = useMemo(() => {
    const state = useDocumentStore.getState();
    const ids = translatableIds(state).filter((id) => {
      const tr = translations[id];
      return !tr?.activeRevisionId && tr?.state !== 'committed';
    });
    const untranslatedBlocks = ids
      .map((id) => blocks[id])
      .filter((b): b is NonNullable<typeof b> => Boolean(b))
      .map((b) => ({ pageIndex: b.pageIndex, sourceText: b.sourceText }));
    const analyzedPages = pageBlocks.filter((b) => b !== undefined).length;
    const effort = settings.model.executionLimits?.translationReasoningEffort ?? 'medium';
    return estimateTranslationWorkload({
      totalPages: pages.length,
      analyzedPages,
      untranslatedBlocks,
      reasoningEffort: effort,
    });
  }, [pages.length, pageBlocks, blocks, translations, settings.model.executionLimits]);

  if (!doc) return null;

  const canStart = analyzed ? estimate.remainingBlocks > 0 : estimate.analyzedPages > 0;
  const prefix = estimate.extrapolated ? '约 ' : '';

  const start = async () => {
    setStarting(true);
    setError(null);
    try {
      await engine.requestTranslation(doc.docId, 'all', 'background');
      onClose();
    } catch {
      setError('未能开始翻译，请重试。');
    } finally {
      setStarting(false);
    }
  };

  return (
    <Modal title="翻译全文" onClose={onClose} width={420}>
      <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
        <div
          style={{
            display: 'grid',
            gridTemplateColumns: 'repeat(3, minmax(0, 1fr))',
            gap: 8,
            padding: '10px 12px',
            borderRadius: 10,
            border: '1px solid var(--border)',
            background: 'var(--bg-subtle, rgba(127,127,127,0.06))',
          }}
        >
          <div style={{ display: 'flex', flexDirection: 'column', gap: 2 }}>
            <span style={{ fontSize: 11.5, color: 'var(--text-tertiary)' }}>待译段落</span>
            <strong style={{ fontSize: 14 }}>
              {prefix}
              {estimate.remainingBlocks} 段
            </strong>
            <span style={{ fontSize: 11.5, color: 'var(--text-secondary)' }}>
              {prefix}
              {estimate.remainingPages} / {estimate.totalPages} 页
            </span>
          </div>

          <div style={{ display: 'flex', flexDirection: 'column', gap: 2 }}>
            <span style={{ fontSize: 11.5, color: 'var(--text-tertiary)' }}>原文字符</span>
            <strong style={{ fontSize: 14 }}>
              {prefix}
              {formatCompactCount(estimate.sourceChars)}
            </strong>
            <span style={{ fontSize: 11.5, color: 'var(--text-secondary)' }}>
              {estimate.extrapolated ? `基于已解析 ${estimate.analyzedPages} 页估算` : '已精确统计'}
            </span>
          </div>

          <div style={{ display: 'flex', flexDirection: 'column', gap: 2 }}>
            <span style={{ fontSize: 11.5, color: 'var(--text-tertiary)' }}>预估消耗</span>
            <strong style={{ fontSize: 14, color: 'var(--accent)' }}>
              ~{formatCompactCount(estimate.estimatedTotalTokens)} tok
            </strong>
            <span style={{ fontSize: 11.5, color: 'var(--text-secondary)' }}>
              入 {formatCompactCount(estimate.estimatedInputTokens)} · 出 {formatCompactCount(estimate.estimatedOutputTokens)}
            </span>
          </div>
        </div>

        {error && (
          <p className="field-error" role="alert" style={{ margin: 0 }}>
            {error}
          </p>
        )}

        <div className="modal-actions" style={{ marginTop: 2 }}>
          <button type="button" className="btn" onClick={onClose}>
            取消
          </button>
          <button type="button" className="btn primary" disabled={!canStart || starting} onClick={() => void start()}>
            {!canStart && !analyzed ? '正在解析首页…' : starting ? '加入队列中…' : '开始翻译'}
          </button>
        </div>
      </div>
    </Modal>
  );
}
