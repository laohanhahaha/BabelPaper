/**
 * Modal viewer for Agent-generated Artifacts:
 * - Renders NotebookLM-style interactive `WalkthroughViewer` for `walkthrough`
 * - Renders 16:9 interactive `PresentationViewer` (+ `.pptx` download) for `presentation`
 * - Renders standard rich Markdown for summaries, tables, glossaries, notes & analyses
 */

import { useEffect, useState } from 'react';
import type { PresentationSpec, WalkthroughSpec } from '@babelpaper/engine';
import { useAgentStore } from '../store/agentStore';
import { gotoPage } from '../controllers/navigation';
import { Modal } from './Modal';
import { MarkdownView } from './MarkdownView';
import { WalkthroughViewer } from './WalkthroughViewer';
import { PresentationViewer } from './PresentationViewer';
import { IconCheck, IconCopy, IconDownload, IconTrash } from './icons';

function parseEmbeddedJsonBlock<T>(markdown: string, marker: string): T | null {
  const start = markdown.indexOf(marker);
  if (start === -1) return null;
  const jsonStart = markdown.indexOf('\n', start);
  const end = markdown.indexOf('\n-->', jsonStart);
  if (jsonStart === -1 || end === -1) return null;
  try {
    return JSON.parse(markdown.slice(jsonStart + 1, end)) as T;
  } catch {
    return null;
  }
}

function parseWalkthroughSpec(markdown: string): WalkthroughSpec | null {
  const parsed = parseEmbeddedJsonBlock<WalkthroughSpec>(markdown, '<!-- babelpaper:walkthrough-json');
  return parsed && parsed.version === 1 && Array.isArray(parsed.steps) ? parsed : null;
}

function parsePresentationSpec(markdown: string): PresentationSpec | null {
  const parsed = parseEmbeddedJsonBlock<PresentationSpec>(markdown, '<!-- babelpaper:presentation-json');
  return parsed && parsed.version === 1 && Array.isArray(parsed.slides) ? parsed : null;
}

const KIND_LABELS: Record<string, string> = {
  summary: '摘要',
  table: '结构化表格',
  glossary: '术语表',
  notes: '阅读笔记',
  analysis: '深度解析',
  walkthrough: '交互导读',
  presentation: '演示 PPT',
};

export function ArtifactModal() {
  const openId = useAgentStore((s) => s.openArtifactId);
  const artifact = useAgentStore((s) => (openId ? s.artifacts.find((a) => a.id === openId) ?? null : null));
  const close = () => useAgentStore.getState().openArtifact(null);
  const [copied, setCopied] = useState(false);
  const [rawMarkdownView, setRawMarkdownView] = useState(false);

  useEffect(() => {
    setRawMarkdownView(false);
  }, [openId]);

  if (!artifact) return null;

  const walkthroughSpec = artifact.kind === 'walkthrough' ? parseWalkthroughSpec(artifact.markdown) : null;
  const presentationSpec = artifact.kind === 'presentation' ? parsePresentationSpec(artifact.markdown) : null;
  const isRichInteractive = Boolean(walkthroughSpec || presentationSpec);

  const downloadMd = () => {
    const blob = new Blob([artifact.markdown], { type: 'text/markdown;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `${artifact.title.replace(/[<>:"/\\|?*]/g, '_')}.md`;
    a.click();
    URL.revokeObjectURL(url);
  };

  const jumpAndClose = (pageIndex: number) => {
    close();
    gotoPage(pageIndex);
  };

  return (
    <Modal title={artifact.title} onClose={close} width={isRichInteractive ? 980 : 760}>
      <div className="artifact-viewer">
        <div className="artifact-viewer-bar">
          <span className="artifact-kind-badge">{KIND_LABELS[artifact.kind] ?? artifact.kind}</span>
          {artifact.filePath && (
            <code className="artifact-file-path" title={`托管路径：docs/${artifact.docId}/${artifact.filePath}`}>
              {artifact.filePath}
            </code>
          )}
          {!isRichInteractive && artifact.citations.length > 0 && (
            <div className="artifact-cites">
              {artifact.citations.slice(0, 10).map((p) => (
                <button key={p} type="button" className="md-cite subtle" onClick={() => jumpAndClose(p)}>
                  p.{p + 1}
                </button>
              ))}
            </div>
          )}
          <div className="artifact-viewer-actions">
            {isRichInteractive && (
              <button
                type="button"
                className="btn"
                onClick={() => setRawMarkdownView((v) => !v)}
              >
                {rawMarkdownView ? '返回交互视图' : '查看 Markdown 源码'}
              </button>
            )}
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
          {!rawMarkdownView && walkthroughSpec ? (
            <WalkthroughViewer
              key={artifact.id}
              artifactId={artifact.id}
              spec={walkthroughSpec}
              onJumpAndClose={jumpAndClose}
            />
          ) : !rawMarkdownView && presentationSpec ? (
            <PresentationViewer
              key={artifact.id}
              artifactId={artifact.id}
              spec={presentationSpec}
              onJumpAndClose={jumpAndClose}
            />
          ) : (
            <MarkdownView content={artifact.markdown} />
          )}
        </div>
      </div>
    </Modal>
  );
}
