import { useState } from 'react';
import type { ResearchWorkspace, WorkspaceDocument } from '@babelpaper/engine';
import { Modal } from './Modal';

/**
 * Modal for creating or editing a Multi-Paper Research Workspace
 * (grouping 2..N local PDFs under a shared research question for cross-paper
 * Agent retrieval and condition-aligned comparison matrices).
 */
export function ResearchWorkspaceModal({
  existing,
  projects,
  initialDocIds,
  onSave,
  onClose,
}: {
  existing?: ResearchWorkspace | null;
  projects: WorkspaceDocument[];
  initialDocIds?: string[];
  onSave: (input: { id?: string; title: string; researchQuestion: string; docIds: string[] }) => Promise<void>;
  onClose: () => void;
}) {
  const [title, setTitle] = useState(existing?.title ?? '');
  const [question, setQuestion] = useState(existing?.researchQuestion ?? '');
  const [selected, setSelected] = useState<Set<string>>(
    () => new Set(existing?.docIds ?? initialDocIds ?? projects.slice(0, 3).map((p) => p.docId)),
  );
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const toggle = (docId: string) => {
    setSelected((prev) => {
      const next = new Set(prev);
      if (next.has(docId)) next.delete(docId);
      else next.add(docId);
      return next;
    });
  };

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!title.trim()) {
      setError('请填写研究专题名称');
      return;
    }
    if (selected.size === 0) {
      setError('请至少选择 1 篇文献加入专题');
      return;
    }
    setBusy(true);
    setError(null);
    try {
      await onSave({
        id: existing?.id,
        title: title.trim(),
        researchQuestion: question.trim(),
        docIds: [...selected],
      });
      onClose();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  return (
    <Modal title={existing ? '编辑多论文研究专题' : '新建多论文研究专题'} onClose={onClose} width={580}>
      <form onSubmit={(e) => void handleSubmit(e)} style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
        <p className="muted small" style={{ margin: 0 }}>
          将 2–10 篇相关论文或芯片手册组成专题工作区，Agent 会自动跨文献并行检索并支持 <code>/compare</code> 生成条件对齐对比矩阵与可点击的跨文档页码溯源。
        </p>

        <label className="small" style={{ display: 'flex', flexDirection: 'column', gap: 4 }}>
          <span>专题名称</span>
          <input
            className="st-input"
            required
            maxLength={120}
            placeholder="例如：轻量超分 Transformer 横向对比 / MCU SPI+DMA 架构选型"
            value={title}
            onChange={(e) => setTitle(e.target.value)}
            autoFocus
          />
        </label>

        <label className="small" style={{ display: 'flex', flexDirection: 'column', gap: 4 }}>
          <span>核心研究问题（可选）</span>
          <textarea
            className="st-input"
            rows={2}
            maxLength={800}
            placeholder="例如：对比这些方法在 Set5/Urban100 4× 超分任务下的参数量、FLOPs、PSNR 与推理延迟差异"
            value={question}
            onChange={(e) => setQuestion(e.target.value)}
          />
        </label>

        <div className="small" style={{ display: 'flex', flexDirection: 'column', gap: 4 }}>
          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
            <span>选择专题文献（已选 {selected.size} 篇）</span>
            <div style={{ display: 'flex', gap: 8 }}>
              <button type="button" className="link-btn" onClick={() => setSelected(new Set(projects.map((p) => p.docId)))}>
                全选
              </button>
              <button type="button" className="link-btn" onClick={() => setSelected(new Set())}>
                清空
              </button>
            </div>
          </div>
          <div style={{ maxHeight: 220, overflowY: 'auto', border: '1px solid var(--border)', borderRadius: 8, padding: 6 }}>
            {projects.length === 0 ? (
              <p className="muted small" style={{ margin: 8 }}>文档库暂无文献，请先导入 PDF。</p>
            ) : (
              projects.map((p) => (
                <label
                  key={p.docId}
                  style={{ display: 'flex', alignItems: 'center', gap: 8, padding: '4px 6px', cursor: 'pointer' }}
                >
                  <input type="checkbox" checked={selected.has(p.docId)} onChange={() => toggle(p.docId)} />
                  <span style={{ flex: 1, fontSize: 12.5 }}>
                    {p.title}
                    {p.metadata?.year ? ` (${p.metadata.year})` : ''}
                  </span>
                  <span className="muted small">{p.pageCount}p</span>
                </label>
              ))
            )}
          </div>
        </div>

        {error && <p role="alert" className="memory-error" style={{ margin: 0 }}>{error}</p>}

        <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 8, marginTop: 4 }}>
          <button type="button" className="btn" onClick={onClose}>取消</button>
          <button type="submit" className="btn primary" disabled={busy}>
            {busy ? '保存中…' : existing ? '保存并应用专题' : '创建并进入专题'}
          </button>
        </div>
      </form>
    </Modal>
  );
}
