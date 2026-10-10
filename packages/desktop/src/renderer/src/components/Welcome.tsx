import { useState } from 'react';
import { useDocumentStore } from '../store/documentStore';
import { useSettingsStore } from '../store/settingsStore';
import { useUiStore } from '../store/uiStore';
import { openFile, openPdf } from '../actions';
import { readDroppedFile } from '../platform';
import { IconFile, IconKey } from './icons';

export function Welcome() {
  const loading = useDocumentStore((s) => s.loading);
  const loadError = useDocumentStore((s) => s.loadError);
  const keyConfigured = useSettingsStore((s) => s.keyStatus.configured);
  const [dragging, setDragging] = useState(false);

  return (
    <div
      className={`welcome${dragging ? ' dragging' : ''}`}
      onDragOver={(e) => {
        e.preventDefault();
        setDragging(true);
      }}
      onDragLeave={() => setDragging(false)}
      onDrop={async (e) => {
        e.preventDefault();
        setDragging(false);
        const file = [...e.dataTransfer.files].find((f) => f.name.toLowerCase().endsWith('.pdf'));
        if (file) await openFile(await readDroppedFile(file));
      }}
    >
      <div className="welcome-card">
        <div className="welcome-mark">B</div>
        <h1>BabelPaper</h1>
        <p className="tagline">Translate documents, not just text.</p>
        <button className="btn primary big" onClick={() => void openPdf()} disabled={loading}>
          <IconFile /> {loading ? '正在打开…' : '打开论文 PDF'}
        </button>
        <p className="muted small">或把 PDF 拖到这里 · <span className="kbd">Ctrl</span>+<span className="kbd">O</span></p>
        {loadError && <p className="warn">打开失败：{loadError}</p>}

        <ul className="welcome-points">
          <li>
            <b>左右对照</b>
            <span>原文按原样渲染，译文保持原版面，图表直接沿用原图</span>
          </li>
          <li>
            <b>边读边译</b>
            <span>先翻正在看的部分，逐句流式出现</span>
          </li>
          <li>
            <b>批注双向同步</b>
            <span>在任一侧划线或批注，另一侧对应句子同步显示</span>
          </li>
        </ul>

        {!keyConfigured && (
          <button className="key-callout" onClick={() => useUiStore.getState().set({ settingsOpen: true })}>
            <IconKey size={14} />
            还没有配置模型 API Key —— 现在可用模拟引擎体验全部界面功能
          </button>
        )}
      </div>
    </div>
  );
}
