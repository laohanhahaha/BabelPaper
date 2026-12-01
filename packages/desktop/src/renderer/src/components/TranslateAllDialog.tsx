import { useState } from 'react';
import { useDocumentStore, translatableIds, useEngine } from '../store/documentStore';
import { Modal } from './Modal';

/** Confirms the remaining translation work using the current document state. */
export function TranslateAllDialog({ onClose }: { onClose: () => void }) {
  const engine = useEngine();
  const doc = useDocumentStore((s) => s.doc);
  const analyzed = useDocumentStore((s) => s.analyzed);
  const remaining = useDocumentStore((s) => translatableIds(s).filter((id) => {
    const translation = s.translations[id];
    return !translation?.activeRevisionId && translation?.state !== 'committed';
  }).length);
  const [error, setError] = useState<string | null>(null);
  const [starting, setStarting] = useState(false);

  if (!doc) return null;

  const start = async () => {
    setStarting(true); setError(null);
    try { await engine.requestTranslation(doc.docId, 'all', 'background'); onClose(); }
    catch { setError('未能开始翻译，请重试。'); }
    finally { setStarting(false); }
  };

  return (
    <Modal title="翻译全文" onClose={onClose} width={420}>
      <p>还有 <b>{remaining}</b> 个段落未翻译{analyzed ? '' : '（版面仍在分析，实际数量可能更多）'}。</p>
      <p className="muted small">按页码和段落顺序继续翻译，已完成的段落会跳过。翻页不影响顺序，你可以随时暂停。</p>
      {error && <p className="field-error" role="alert">{error}</p>}
      <div className="modal-actions">
        <button className="btn" onClick={onClose}>
          取消
        </button>
        <button className="btn primary" disabled={!analyzed || remaining === 0 || starting} onClick={() => void start()}>
          {!analyzed ? '等待解析完成' : starting ? '正在加入队列…' : '开始翻译'}
        </button>
      </div>
    </Modal>
  );
}
