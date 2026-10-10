import { useEffect, useRef, useState } from 'react';
import {
  annotationSpanOn,
  segmentText,
  segmentsText,
  type Annotation,
  type AnnotationColor,
} from '@babelpaper/core';
import { annotationsToMarkdown, useAnnotationStore } from '../store/annotationStore';
import { useDocumentStore, useEngine } from '../store/documentStore';
import { useUiStore, type RightTab } from '../store/uiStore';
import { goto } from '../controllers/navigation';
import { IconCopy, IconDownload, IconRefresh, IconTrash } from './icons';

const COLORS: AnnotationColor[] = ['yellow', 'green', 'blue', 'pink'];

export function RightPanel() {
  const tab = useUiStore((s) => s.rightTab);
  const set = useUiStore((s) => s.set);
  const count = useAnnotationStore((s) => s.annotations.length);
  const tabs: Array<[RightTab, string]> = [
    ['annotations', `批注${count ? ` ${count}` : ''}`],
    ['details', '翻译详情'],
    ['references', '参考文献'],
  ];
  return (
    <aside className="right-panel">
      <div className="panel-tabs">
        {tabs.map(([key, label]) => (
          <button key={key} className={tab === key ? 'on' : ''} onClick={() => set({ rightTab: key })}>
            {label}
          </button>
        ))}
      </div>
      <div className="panel-body">
        {tab === 'annotations' && <AnnotationList />}
        {tab === 'details' && <Details />}
        {tab === 'references' && <References />}
      </div>
    </aside>
  );
}

// ------------------------------------------------------------ annotations

function AnnotationList() {
  const annotations = useAnnotationStore((s) => s.annotations);
  const blocks = useDocumentStore((s) => s.blocks);
  const doc = useDocumentStore((s) => s.doc);
  const [query, setQuery] = useState('');
  const sorted = [...annotations]
    .filter((a) => !query || a.quote.includes(query) || a.note?.includes(query))
    .sort((a, b) => (blocks[a.nodeId]?.order ?? 0) - (blocks[b.nodeId]?.order ?? 0) || (a.span?.[0] ?? 0) - (b.span?.[0] ?? 0));

  const exportMarkdown = () => {
    const md = annotationsToMarkdown(doc?.title ?? '文档', annotations, (id) => blocks[id]?.order ?? 0);
    void navigator.clipboard.writeText(md);
  };

  if (annotations.length === 0) {
    return (
      <div className="panel-empty">
        <p>还没有批注</p>
        <p className="muted small">在原文或译文中选中文字，用浮出的工具栏高亮、划线或写批注。两侧会同步显示。</p>
      </div>
    );
  }
  return (
    <>
      <div className="panel-toolbar">
        <input className="search" placeholder="搜索批注" value={query} onChange={(e) => setQuery(e.target.value)} />
        <button className="icon-btn" title="复制为 Markdown" onClick={exportMarkdown}>
          <IconDownload />
        </button>
      </div>
      <ul className="anno-list">
        {sorted.map((a) => (
          <AnnotationItem key={a.id} annotation={a} />
        ))}
      </ul>
    </>
  );
}

function AnnotationItem({ annotation }: { annotation: Annotation }) {
  const editing = useAnnotationStore((s) => s.editing === annotation.id);
  const { update, remove, setEditing } = useAnnotationStore.getState();
  const segments = useDocumentStore((s) => s.translations[annotation.nodeId]?.segments);
  const block = useDocumentStore((s) => s.blocks[annotation.nodeId]);
  const ref = useRef<HTMLLIElement>(null);
  const [draft, setDraft] = useState(annotation.note ?? '');

  useEffect(() => {
    if (editing) ref.current?.scrollIntoView({ block: 'nearest' });
  }, [editing]);

  // The counterpart text on the other side, derived from alignment.
  let counterpart = '';
  if (segments && block) {
    const other = annotation.side === 'source' ? 'target' : 'source';
    const mapped = annotationSpanOn(annotation, other, segments);
    const text = other === 'target' ? segmentsText(segments) : block.sourceText;
    if (mapped.span) counterpart = text.slice(mapped.span[0], mapped.span[1]);
  }

  return (
    <li ref={ref} className={`anno c-${annotation.color}${editing ? ' editing' : ''}`}>
      <button className="anno-quote" onClick={() => goto(annotation.nodeId)}>
        <span className={`anno-kind k-${annotation.kind}`} />
        <span className="anno-text">{annotation.quote}</span>
      </button>
      {counterpart && <div className="anno-counterpart">{counterpart}</div>}
      {editing ? (
        <div className="anno-editor">
          <textarea
            autoFocus
            placeholder="写点什么…"
            value={draft}
            onChange={(e) => setDraft(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) {
                update(annotation.id, { note: draft.trim() || undefined });
                setEditing(null);
              }
            }}
          />
          <div className="anno-editor-row">
            <div className="swatches">
              {COLORS.map((c) => (
                <button
                  key={c}
                  className={`swatch c-${c}${annotation.color === c ? ' on' : ''}`}
                  onClick={() => update(annotation.id, { color: c })}
                  aria-label={c}
                />
              ))}
            </div>
            <button className="icon-btn" title="删除" onClick={() => remove(annotation.id)}>
              <IconTrash />
            </button>
            <button
              className="btn primary"
              onClick={() => {
                update(annotation.id, { note: draft.trim() || undefined });
                setEditing(null);
              }}
            >
              保存
            </button>
          </div>
        </div>
      ) : (
        <div className="anno-meta">
          {annotation.note ? <p className="anno-note">{annotation.note}</p> : null}
          <span className="muted small">
            {annotation.side === 'source' ? '原文' : '译文'} · 第 {(block?.pageIndex ?? 0) + 1} 页
          </span>
          <button className="link-btn" onClick={() => setEditing(annotation.id)}>
            {annotation.note ? '编辑' : '添加批注'}
          </button>
        </div>
      )}
    </li>
  );
}

// ---------------------------------------------------------------- details

function Details() {
  const active = useUiStore((s) => s.active);
  const block = useDocumentStore((s) => (active ? s.blocks[active.nodeId] : undefined));
  const translation = useDocumentStore((s) => (active ? s.translations[active.nodeId] : undefined));
  const docId = useDocumentStore((s) => s.doc?.docId);
  const simulated = useDocumentStore((s) => s.engine?.simulated);
  const engine = useEngine();

  if (!active || !block) {
    return (
      <div className="panel-empty">
        <p>点击译文或原文中的任意句子</p>
        <p className="muted small">这里会显示该句的原文、译文和用到的术语。</p>
      </div>
    );
  }
  const segment = translation?.segments.find((s) => s.index === active.segment);
  const source = segment?.sourceRange ? block.sourceText.slice(segment.sourceRange[0], segment.sourceRange[1]) : block.sourceText;
  const terms = segment?.inlines.filter((i) => i.type === 'term') ?? [];

  return (
    <div className="details">
      <section>
        <h3>原文</h3>
        <p className="details-source">{source}</p>
      </section>
      <section>
        <h3>译文</h3>
        <p className="details-target">{segment ? segmentText(segment) : '尚未翻译'}</p>
        {simulated && <p className="muted small">当前为模拟引擎，译文是占位文本。</p>}
      </section>
      {terms.length > 0 && (
        <section>
          <h3>术语</h3>
          <ul className="terms">
            {terms.map((t, i) =>
              t.type === 'term' ? (
                <li key={i}>
                  <span>{t.source}</span>
                  <span className="arrow">→</span>
                  <span>{t.text}</span>
                </li>
              ) : null,
            )}
          </ul>
        </section>
      )}
      <div className="details-actions">
        <button className="btn" onClick={() => docId && void engine.retranslate(docId, block.id)}>
          <IconRefresh size={14} /> 重译此段
        </button>
        <button className="btn" onClick={() => segment && void navigator.clipboard.writeText(segmentText(segment))}>
          <IconCopy size={14} /> 复制译文
        </button>
      </div>
    </div>
  );
}

// ------------------------------------------------------------- references

function References() {
  const references = useDocumentStore((s) => s.references);
  const analyzed = useDocumentStore((s) => s.analyzed);
  if (!analyzed) return <p className="panel-empty">正在识别参考文献…</p>;
  if (references.length === 0) return <p className="panel-empty">没有识别到参考文献</p>;
  return (
    <ol className="refs">
      {references.map((r) => (
        <li key={r.nodeId + r.key}>
          <button onClick={() => goto(r.nodeId)}>
            <span className="ref-key">[{r.key}]</span>
            <span>{r.text.replace(/^\[\d+\]\s*/, '')}</span>
          </button>
        </li>
      ))}
    </ol>
  );
}
