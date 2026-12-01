/** Modal viewer for Agent-generated Artifacts (summaries, register tables, notes). */

import { useState } from 'react';
import { useAgentStore } from '../store/agentStore';
import { gotoPage } from '../controllers/navigation';
import { Modal } from './Modal';
import { MarkdownView } from './MarkdownView';
import { IconCheck, IconCopy, IconDownload, IconTrash } from './icons';

const KIND_LABELS: Record<string, string> = {
  summary: '摘要',
  table: '结构化表格',
  glossary: '术语表',
  notes: '阅读笔记',
  analysis: '深度解析',
};

export function ArtifactModal() {
  const openId = useAgentStore((s) => s.openArtifactId);
  const artifact = useAgentStore((s) => (openId ? s.artifacts.find((a) => a.id === openId) ?? null : null));
  const close = () => useAgentStore.getState().openArtifact(null);
  const [copied, setCopied] = useState(false);

  if (!artifact) return null;

  const downloadMd = () => {
    const blob = new Blob([artifact.markdown], { type: 'text/markdown;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `${artifact.title.replace(/[<>:"/\\|?*]/g, '_')}.md`;
    a.click();
    URL.revokeObjectURL(url);
  };

  return (
    <Modal title={artifact.title} onClose={close} width={760}>
      <div className="artifact-viewer">
        <div className="artifact-viewer-bar">
          <span className="artifact-kind-badge">{KIND_LABELS[artifact.kind] ?? artifact.kind}</span>
          {artifact.filePath && (
            <code className="artifact-file-path" title={`托管路径：docs/${artifact.docId}/${artifact.filePath}`}>
              {artifact.filePath}
            </code>
          )}
          {artifact.citations.length > 0 && (
            <div className="artifact-cites">
              {artifact.citations.slice(0, 10).map((p) => (
                <button
                  key={p}
                  type="button"
                  className="md-cite subtle"
                  onClick={() => {
                    close();
                    gotoPage(p);
                  }}
                >
                  p.{p + 1}
                </button>
              ))}
            </div>
          )}
          <div className="artifact-viewer-actions">
            <button
              type="button"
              className="btn"
              onClick={() => {
                void navigator.clipboard.writeText(artifact.markdown);
                setCopied(true);
                setTimeout(() => setCopied(false), 1500);
              }}
            >
              {copied ? <IconCheck size={13} /> : <IconCopy size={13} />}
              {copied ? '已复制' : '复制 Markdown'}
            </button>
            <button type="button" className="btn" onClick={downloadMd}>
              <IconDownload size={13} /> 导出 .md
            </button>
            <button
              type="button"
              className="icon-btn"
              title="删除此产物"
              onClick={() => {
                void useAgentStore.getState().deleteArtifact(artifact.id);
              }}
            >
              <IconTrash size={14} />
            </button>
          </div>
        </div>
        <div className="artifact-viewer-body">
          <MarkdownView content={artifact.markdown} />
        </div>
      </div>
    </Modal>
  );
}
