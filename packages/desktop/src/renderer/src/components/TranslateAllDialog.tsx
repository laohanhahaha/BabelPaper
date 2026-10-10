import { useEffect, useState } from 'react';
import type { CostEstimate } from '@babelpaper/core';
import { useDocumentStore, translatableIds, useEngine } from '../store/documentStore';
import { useSettingsStore } from '../store/settingsStore';
import { Modal } from './Modal';

function formatTokens(n: number): string {
  return n >= 10000 ? `${(n / 1000).toFixed(0)}k` : n.toLocaleString();
}

/** Confirms whole-document translation with a cost estimate (BYOK: the user pays). */
export function TranslateAllDialog({ onClose }: { onClose: () => void }) {
  const engine = useEngine();
  const doc = useDocumentStore((s) => s.doc);
  const analyzed = useDocumentStore((s) => s.analyzed);
  const spent = useDocumentStore((s) => s.usage.cost);
  const budget = useSettingsStore((s) => s.settings.model.budget);
  const [estimate, setEstimate] = useState<CostEstimate | null>(null);

  useEffect(() => {
    if (doc) void engine.estimateCost(doc.docId, 'all').then(setEstimate);
  }, [engine, doc, analyzed]);

  if (!doc) return null;
  const overBudget = budget > 0 && estimate !== null && spent + estimate.cost > budget;

  const start = () => {
    const ids = translatableIds(useDocumentStore.getState());
    void engine.requestTranslation(doc.docId, ids, 'background');
    onClose();
  };

  return (
    <Modal title="翻译全文" onClose={onClose} width={420}>
      {!estimate ? (
        <p className="muted">正在估算…</p>
      ) : (
        <>
          <p>
            还有 <b>{estimate.blocks}</b> 个段落未翻译{analyzed ? '' : '（版面仍在分析，实际数量可能更多）'}。
          </p>
          <dl className="estimate">
            <dt>预计输入</dt>
            <dd>{formatTokens(estimate.inputTokens)} tokens</dd>
            <dt>预计输出</dt>
            <dd>{formatTokens(estimate.outputTokens)} tokens</dd>
            <dt>预计费用</dt>
            <dd className="cost">≈ ¥{estimate.cost.toFixed(2)}</dd>
            <dt>本文档已用</dt>
            <dd>¥{spent.toFixed(2)}</dd>
          </dl>
          {overBudget && <p className="warn">将超出单文档预算 ¥{budget.toFixed(2)}，可在设置中调整。</p>}
          <p className="muted small">费用按当前模型的公开价格估算，实际以服务商账单为准。正在看的部分会优先翻译。</p>
        </>
      )}
      <div className="modal-actions">
        <button className="btn" onClick={onClose}>
          取消
        </button>
        <button className="btn primary" disabled={!estimate || estimate.blocks === 0} onClick={start}>
          开始翻译
        </button>
      </div>
    </Modal>
  );
}
