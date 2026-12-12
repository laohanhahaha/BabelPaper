import { useCallback, useEffect, useRef, useState } from 'react';
import {
  annotationSpanOn,
  exportGlossaryToCsv,
  exportGlossaryToJson,
  isTranslatable,
  normalizeTranslationConfig,
  parseGlossaryImport,
  segmentText,
  segmentsText,
  type Annotation,
  type AnnotationColor,
  type GlobalGlossaryEntry,
} from '@babelpaper/core';
import { annotationsToMarkdown, useAnnotationStore } from '../store/annotationStore';
import { useAgentStore } from '../store/agentStore';
import { useDocumentStore, useEngine } from '../store/documentStore';
import { useUiStore, type RightTab } from '../store/uiStore';
import { useSettingsStore } from '../store/settingsStore';
import type { VectorIndexStatus } from '@babelpaper/engine';
import {
  controlVectorIndex,
  deleteGlobalGlossaryEntry,
  exportAnnotatedPdfUrl,
  exportDocumentPdf,
  exportGlobalGlossaryUrl,
  fetchDocStats,
  fetchVectorIndexStatus,
  hasEngineApi,
  importGlobalGlossaryText,
  isWebDevServer,
  listGlobalGlossary,
  resetWebEngineCache,
  transcribeDocPage,
  translateDocPages,
  upsertGlobalGlossary,
  type WebDocStats,
} from '../platform';
import { goto } from '../controllers/navigation';
import { parsePageRangeInput } from '../controllers/pageRange';
import { useTranslationProgress } from './TitleBar';
import { TranslateAllDialog } from './TranslateAllDialog';
import { IconArtifact, IconCopy, IconDownload, IconPause, IconRefresh, IconSparkle, IconTrash } from './icons';

const COLORS: AnnotationColor[] = ['yellow', 'green', 'blue', 'pink'];

export function RightPanel() {
  const tab = useUiStore((s) => s.rightTab);
  const set = useUiStore((s) => s.set);
  const annoCount = useAnnotationStore((s) => s.annotations.length);
  const artifactCount = useAgentStore((s) => s.artifacts.length);
  const tabs: Array<[RightTab, string]> = [
    ['overview', `概览${artifactCount ? ` · ${artifactCount}` : ''}`],
    ['annotations', `批注${annoCount ? ` ${annoCount}` : ''}`],
    ['glossary', '术语'],
    ['details', '详情'],
  ];
  return (
    <aside className="right-panel">
      <div className="panel-tabs">
        {tabs.map(([key, label]) => (
          <button key={key} type="button" className={tab === key ? 'on' : ''} onClick={() => set({ rightTab: key })}>
            {label}
          </button>
        ))}
      </div>
      <div className="panel-body">
        {tab === 'overview' && <InspectorOverview />}
        {tab === 'annotations' && <AnnotationList />}
        {tab === 'glossary' && <Glossary />}
        {tab === 'details' && <><VisualReviewDetails /><Details /><References /></>}
        {tab === 'references' && <References />}
      </div>
    </aside>
  );
}

// ------------------------------------------------ Antigravity-style Overview

const ARTIFACT_KIND_TAG: Record<string, string> = {
  summary: '摘要',
  table: '表格',
  comparison: '跨文献对比',
  glossary: '术语',
  notes: '笔记',
  analysis: '解析',
  walkthrough: '导读',
  presentation: 'PPT',
};

function InspectorOverview() {
  const doc = useDocumentStore((s) => s.doc);
  const pages = useDocumentStore((s) => s.pages);
  const pageBlocks = useDocumentStore((s) => s.pageBlocks);
  const outline = useDocumentStore((s) => s.outline);
  const activity = useDocumentStore((s) => s.activity);
  const usage = useDocumentStore((s) => s.usage);
  const currentPage = useUiStore((s) => s.currentPage);
  const settings = useSettingsStore((s) => s.settings);
  const engine = useEngine();
  const progress = useTranslationProgress();
  const streaming = useAgentStore((s) => s.streaming);
  const artifacts = useAgentStore((s) => s.artifacts);
  const openArtifact = useAgentStore((s) => s.openArtifact);
  const cancelAgent = useAgentStore((s) => s.cancelRun);
  const [confirmAll, setConfirmAll] = useState(false);
  const [busy, setBusy] = useState(false);
  const [actionNote, setActionNote] = useState<string | null>(null);
  const [rangeInput, setRangeInput] = useState('');
  const [exportOnlyTranslated, setExportOnlyTranslated] = useState(true);
  const [exportingPdf, setExportingPdf] = useState<'target' | 'bilingual' | null>(null);
  const [docStats, setDocStats] = useState<WebDocStats | null>(null);
  const [vecStatus, setVecStatus] = useState<VectorIndexStatus | null>(null);
  const [vecBusy, setVecBusy] = useState(false);

  const docId = doc?.docId ?? null;
  useEffect(() => {
    if (!docId || !hasEngineApi) {
      setDocStats(null);
      setVecStatus(null);
      return;
    }
    let cancelled = false;
    let timer: ReturnType<typeof setTimeout> | null = null;
    const poll = async () => {
      const [next, vec] = await Promise.all([
        fetchDocStats(docId).catch(() => null),
        fetchVectorIndexStatus(docId).catch(() => null),
      ]);
      if (cancelled) return;
      if (next) setDocStats(next);
      if (vec) setVecStatus(vec);
      if ((next && next.indexedPages < next.pageCount) || vec?.state === 'running') {
        timer = setTimeout(() => void poll(), 1000);
      }
    };
    void poll();
    return () => {
      cancelled = true;
      if (timer) clearTimeout(timer);
    };
  }, [docId, settings.embedding]);

  if (!doc) return <p className="panel-empty">打开文档后可查看概览、后台任务与产物。</p>;

  const analyzedPages = pageBlocks.filter((b) => b !== undefined).length;
  const pct = progress.total > 0 ? Math.round((progress.committed / progress.total) * 100) : 0;

  // Derive current chapter page range from TOC (up to 40 pages per click; arbitrary ranges supported below).
  const chapterRange = (() => {
    if (outline.length === 0) return { label: `第 ${currentPage + 1} 页`, pages: [currentPage] };
    let idx = 0;
    for (let i = 0; i < outline.length; i++) {
      if (outline[i]!.pageIndex <= currentPage) idx = i;
      else break;
    }
    const start = outline[idx]!.pageIndex;
    const nextEntry = outline.slice(idx + 1).find((e) => e.pageIndex > start);
    const rawEnd = nextEntry ? nextEntry.pageIndex - 1 : pages.length - 1;
    const capped = rawEnd - start >= 40;
    const end = Math.min(rawEnd, start + 39);
    const list: number[] = [];
    for (let p = start; p <= end; p++) list.push(p);
    return {
      label:
        start === end
          ? `第 ${start + 1} 页`
          : `第 ${start + 1}–${end + 1} 页${capped ? '（前 40 页）' : ''}`,
      title: outline[idx]!.title,
      pages: list,
    };
  })();

  const handleRangeTranslate = () => {
    const parsed = parsePageRangeInput(rangeInput, pages.length);
    if (parsed.error) {
      setActionNote(parsed.error);
      return;
    }
    void triggerPages(parsed.pages, parsed.label);
  };

  const handleExportPdf = async (mode: 'target' | 'bilingual') => {
    setExportingPdf(mode);
    setActionNote(null);
    try {
      const parsedPages = rangeInput.trim() ? parsePageRangeInput(rangeInput, pages.length) : null;
      if (parsedPages?.error) {
        setActionNote(parsedPages.error);
        return;
      }
      const res = await exportDocumentPdf({
        docId: doc.docId,
        title: doc.title,
        mode,
        onlyTranslated: exportOnlyTranslated,
        pages: parsedPages && parsedPages.pages.length > 0 ? parsedPages.pages : undefined,
      });
      if (res.canceled) return;
      setActionNote(
        res.path
          ? `已导出${mode === 'bilingual' ? '双语对照' : '中文译文'} PDF：${res.path}`
          : `已打开${mode === 'bilingual' ? '双语对照' : '中文译文'}打印预览`,
      );
    } catch (err) {
      setActionNote(err instanceof Error ? err.message : '导出 PDF 失败');
    } finally {
      setExportingPdf(null);
    }
  };

  const triggerPages = async (targetPages: number[], label: string) => {
    setBusy(true);
    setActionNote(null);
    try {
      if (hasEngineApi) {
        const res = await translateDocPages(doc.docId, targetPages);
        setActionNote(
          res.queued > 0
            ? `已提交 ${label}（${res.queued} 段流式翻译中）`
            : `${label} 已全部翻译完成`,
        );
      } else {
        const ids = targetPages.flatMap((p) => (useDocumentStore.getState().pageBlocks[p] ?? []).map((b) => b.id));
        if (ids.length > 0) await engine.requestTranslation(doc.docId, ids, 'visible');
        setActionNote(`已提交 ${label}`);
      }
    } catch (err) {
      setActionNote(err instanceof Error ? err.message : '操作失败');
    } finally {
      setBusy(false);
    }
  };

  const togglePause = async (resume: boolean) => {
    setBusy(true);
    try {
      if (resume) await engine.resume?.(doc.docId);
      else await engine.cancel(doc.docId);
    } finally {
      setBusy(false);
    }
  };

  const activeRequests = activity?.requests.length ?? 0;
  const queuedJobs = activity?.queued ?? 0;

  return (
    <div className="inspector-overview">
      <section className="ov-section">
        <div className="ov-title">Overview</div>
        <div className="ov-card">
          <div className="ov-metric-row">
            <span>页数与解析</span>
            <strong>{analyzedPages} / {pages.length} 页</strong>
          </div>
          {docStats && (
            <div className="ov-metric-row">
              <span>全文索引 (FTS5)</span>
              <strong className={docStats.indexedPages >= docStats.pageCount ? 'ov-indexed-ok' : ''}>
                {docStats.indexedPages >= docStats.pageCount
                  ? `${docStats.indexedPages} / ${docStats.pageCount} 页`
                  : `索引中 ${docStats.indexedPages} / ${docStats.pageCount}`}
              </strong>
            </div>
          )}
          <div className="ov-metric-row">
            <span>已译段落</span>
            <strong>{progress.committed} / {progress.total} ({pct}%)</strong>
          </div>
          <div className="ov-bar">
            <span style={{ width: `${pct}%` }} />
          </div>
          <div className="ov-metric-row subtle">
            <span>模型</span>
            <span>{settings.model.translationModel}</span>
          </div>
          {(usage.inputTokens > 0 || usage.outputTokens > 0) && (
            <div className="ov-metric-row subtle">
              <span>累计用量</span>
              <span>{Math.round((usage.inputTokens + usage.outputTokens) / 1000)}k tok</span>
            </div>
          )}
        </div>
      </section>

      <section className="ov-section">
        <div className="ov-title">按需翻译</div>
        <div className="ov-actions">
          <button
            type="button"
            className="btn primary"
            disabled={busy}
            onClick={() => void triggerPages([currentPage], `第 ${currentPage + 1} 页`)}
          >
            <IconSparkle size={13} /> 翻译当前页（p.{currentPage + 1}）
          </button>
          <button
            type="button"
            className="btn"
            disabled={busy}
            title={chapterRange.title ? `翻译章节：${chapterRange.title}` : '翻译当前章节'}
            onClick={() => void triggerPages(chapterRange.pages, chapterRange.label)}
          >
            翻译本章（{chapterRange.label}）
          </button>
          <div className="ov-actions-row">
            {activity?.paused && engine.resume ? (
              <button type="button" className="btn" disabled={busy} onClick={() => void togglePause(true)}>
                继续
              </button>
            ) : activeRequests > 0 || queuedJobs > 0 ? (
              <button type="button" className="btn" disabled={busy} onClick={() => void togglePause(false)}>
                <IconPause size={12} /> 暂停
              </button>
            ) : null}
            <button type="button" className="btn" disabled={busy} onClick={() => setConfirmAll(true)}>
              翻译全文
            </button>
            {hasEngineApi && (
              <button
                type="button"
                className="btn ghost"
                disabled={busy}
                title="对扫描页或公式字形异常页调用当前视觉模型按需 OCR 转录并写入译文/检索索引"
                onClick={async () => {
                  if (!docId) return;
                  setBusy(true);
                  setActionNote(`正在使用视觉模型转录第 ${currentPage + 1} 页…`);
                  try {
                    const res = await transcribeDocPage(docId, currentPage, { autoTranslate: true });
                    setActionNote(
                      `第 ${currentPage + 1} 页转录完成（${res.blockCount} 块${res.translatedQueued ? `，已开始翻译 ${res.translatedQueued} 段` : ''}）`,
                    );
                  } catch (err) {
                    setActionNote(err instanceof Error ? err.message : String(err));
                  } finally {
                    setBusy(false);
                  }
                }}
              >
                视觉转录本页
              </button>
            )}
            {isWebDevServer && (
              <button
                type="button"
                className="btn ghost"
                title="清空开发缓存并用最新解析代码重解析"
                onClick={() => void resetWebEngineCache().then(() => location.reload())}
              >
                重解析
              </button>
            )}
          </div>
          <form
            className="ov-actions-row"
            onSubmit={(e) => {
              e.preventDefault();
              handleRangeTranslate();
            }}
          >
            <input
              className="st-input compact"
              style={{ flex: 1, minWidth: 0 }}
              placeholder={`页码范围，如 1-${Math.min(10, Math.max(1, pages.length))} 或 3,8-12`}
              value={rangeInput}
              onChange={(e) => setRangeInput(e.target.value)}
            />
            <button type="submit" className="btn" disabled={busy || !rangeInput.trim()}>
              翻译范围
            </button>
          </form>
          {hasEngineApi && (
            <div style={{ display: 'flex', flexDirection: 'column', gap: 6, marginTop: 4 }}>
              <div className="ov-actions-row">
                <button
                  type="button"
                  className="btn"
                  style={{ flex: 1 }}
                  disabled={exportingPdf !== null}
                  onClick={() => void handleExportPdf('target')}
                >
                  <IconDownload size={12} /> {exportingPdf === 'target' ? '导出中…' : '导出中文 PDF'}
                </button>
                <button
                  type="button"
                  className="btn"
                  style={{ flex: 1 }}
                  disabled={exportingPdf !== null}
                  onClick={() => void handleExportPdf('bilingual')}
                >
                  <IconDownload size={12} /> {exportingPdf === 'bilingual' ? '导出中…' : '导出双语 PDF'}
                </button>
              </div>
              <label style={{ display: 'inline-flex', alignItems: 'center', gap: 6, fontSize: 11.5, color: 'var(--ink-2)' }}>
                <input
                  type="checkbox"
                  checked={exportOnlyTranslated}
                  onChange={(e) => setExportOnlyTranslated(e.target.checked)}
                />
                <span>仅导出已译页{rangeInput.trim() ? '（同时应用上方页码范围）' : ''}</span>
              </label>
            </div>
          )}
          {actionNote && <p className="ov-note">{actionNote}</p>}
        </div>
      </section>

      {hasEngineApi && vecStatus && (
        <section className="ov-section">
          <div className="ov-title">
            <span>语义向量索引</span>
            <span className="ov-badge">
              {vecStatus.embeddedPages}/{vecStatus.totalPages} 页
            </span>
          </div>
          <div className="ov-actions">
            {!vecStatus.enabled ? (
              <p className="ov-empty" style={{ margin: 0 }}>
                未启用向量模型
              </p>
            ) : (
              <>
                <div style={{ display: 'flex', justifyContent: 'space-between', fontSize: 11.5, color: 'var(--ink-2)' }}>
                  <span>{vecStatus.model}</span>
                  <span>
                    {vecStatus.state === 'running'
                      ? '后台建库中…'
                      : vecStatus.state === 'done'
                        ? '已全量建库'
                        : vecStatus.state === 'error'
                          ? '构建出错'
                          : '待构建'}
                  </span>
                </div>
                <div style={{ height: 5, borderRadius: 4, background: 'var(--border)', overflow: 'hidden' }}>
                  <div
                    style={{
                      width: `${vecStatus.totalPages > 0 ? Math.min(100, Math.round((vecStatus.embeddedPages / vecStatus.totalPages) * 100)) : 0}%`,
                      height: '100%',
                      background: 'var(--accent)',
                      transition: 'width 200ms ease',
                    }}
                  />
                </div>
                {vecStatus.error && <p className="memory-error" style={{ margin: 0 }}>{vecStatus.error}</p>}
                <div className="ov-actions-row">
                  {vecStatus.state === 'running' ? (
                    <button
                      type="button"
                      className="btn"
                      disabled={vecBusy}
                      onClick={async () => {
                        if (!docId) return;
                        setVecBusy(true);
                        try {
                          setVecStatus(await controlVectorIndex(docId, 'cancel'));
                        } finally {
                          setVecBusy(false);
                        }
                      }}
                    >
                      停止建库
                    </button>
                  ) : (
                    <>
                      <button
                        type="button"
                        className="btn"
                        disabled={vecBusy || (vecStatus.totalPages > 0 && vecStatus.embeddedPages >= vecStatus.totalPages)}
                        onClick={async () => {
                          if (!docId) return;
                          setVecBusy(true);
                          try {
                            const next = await controlVectorIndex(docId, 'start');
                            setVecStatus(next);
                            const pollRunning = async () => {
                              const latest = await fetchVectorIndexStatus(docId).catch(() => null);
                              if (!latest) return;
                              setVecStatus(latest);
                              if (latest.state === 'running') setTimeout(() => void pollRunning(), 900);
                            };
                            setTimeout(() => void pollRunning(), 800);
                          } catch (err) {
                            setActionNote(err instanceof Error ? err.message : String(err));
                          } finally {
                            setVecBusy(false);
                          }
                        }}
                      >
                        全量向量建库
                      </button>
                      {vecStatus.embeddedPages > 0 && (
                        <button
                          type="button"
                          className="btn ghost"
                          disabled={vecBusy}
                          onClick={async () => {
                            if (!docId) return;
                            setVecBusy(true);
                            try {
                              setVecStatus(await controlVectorIndex(docId, 'rebuild'));
                              const pollRunning = async () => {
                                const latest = await fetchVectorIndexStatus(docId).catch(() => null);
                                if (!latest) return;
                                setVecStatus(latest);
                                if (latest.state === 'running') setTimeout(() => void pollRunning(), 900);
                              };
                              setTimeout(() => void pollRunning(), 800);
                            } catch (err) {
                              setActionNote(err instanceof Error ? err.message : String(err));
                            } finally {
                              setVecBusy(false);
                            }
                          }}
                        >
                          重建
                        </button>
                      )}
                      {vecStatus.embeddedPages > 0 && (
                        <button
                          type="button"
                          className="btn ghost"
                          disabled={vecBusy}
                          onClick={async () => {
                            if (!docId) return;
                            setVecBusy(true);
                            try {
                              setVecStatus(await controlVectorIndex(docId, 'clear'));
                            } finally {
                              setVecBusy(false);
                            }
                          }}
                        >
                          清空
                        </button>
                      )}
                    </>
                  )}
                </div>
              </>
            )}
          </div>
        </section>
      )}

      <section className="ov-section">
        <div className="ov-title">
          <span>Background Tasks</span>
          <span className="ov-badge">{(streaming ? 1 : 0) + activeRequests + (activity?.layout ? 1 : 0)}</span>
        </div>
        <div className="ov-tasks">
          {streaming && (
            <div className="ov-task running">
              <span className="tool-dot running" />
              <div className="ov-task-body">
                <strong>Document Agent 运行中</strong>
                <span>
                  {streaming.toolTraces[streaming.toolTraces.length - 1]?.summary ?? '正在推理与检索…'}
                </span>
              </div>
              <button type="button" className="link-btn" onClick={() => void cancelAgent()}>停止</button>
            </div>
          )}
          {(activeRequests > 0 || (!activity?.paused && queuedJobs > 0)) && (
            <div className="ov-task running">
              <span className="tool-dot running" />
              <div className="ov-task-body">
                <strong>流式翻译队列</strong>
                <span>{activeRequests} 个请求进行中 · 队列剩余 {queuedJobs}</span>
              </div>
            </div>
          )}
          {activity?.paused && activeRequests === 0 && queuedJobs > 0 && (
            <div className="ov-task">
              <span className="tool-dot" />
              <div className="ov-task-body">
                <strong>翻译队列已暂停</strong>
                <span>剩余 {queuedJobs} 段等待继续</span>
              </div>
            </div>
          )}
          {activity?.layout && (
            <div className="ov-task running">
              <span className="tool-dot running" />
              <div className="ov-task-body">
                <strong>AI 版面优化</strong>
                <span>第 {activity.layout.pageIndex + 1} 页</span>
              </div>
            </div>
          )}
          {!streaming && activeRequests === 0 && queuedJobs === 0 && !activity?.layout && (
            <p className="ov-empty">空闲 · 打开文档不会自动消耗额度</p>
          )}
        </div>
      </section>

      <section className="ov-section">
        <div className="ov-title">
          <span>Artifacts</span>
          <span className="ov-badge">{artifacts.length}</span>
        </div>
        {artifacts.length === 0 ? (
          <p className="ov-empty">让 Agent 整理摘要、寄存器表或术语表时，产物会自动沉淀在这里。</p>
        ) : (
          <ul className="ov-artifacts">
            {artifacts.map((art) => (
              <li key={art.id}>
                <button type="button" className="ov-artifact-btn" onClick={() => openArtifact(art.id)}>
                  <IconArtifact size={14} className="ov-artifact-icon" />
                  <div className="ov-artifact-info">
                    <span className="ov-artifact-name">{art.title}</span>
                    <span className="ov-artifact-meta">
                      {ARTIFACT_KIND_TAG[art.kind] ?? art.kind}
                      {art.citations.length > 0 ? ` · ${art.citations.length} 页引用` : ''}
                    </span>
                  </div>
                </button>
              </li>
            ))}
          </ul>
        )}
      </section>

      {confirmAll && <TranslateAllDialog onClose={() => setConfirmAll(false)} />}
    </div>
  );
}

// ------------------------------------------------------------ annotations

function AnnotationList() {
  const annotations = useAnnotationStore((s) => s.annotations);
  const blocks = useDocumentStore((s) => s.blocks);
  const doc = useDocumentStore((s) => s.doc);
  const [query, setQuery] = useState('');
  const saveError = useAnnotationStore((s) => s.saveError);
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
        {saveError && <p role="alert" className="memory-error">{saveError}<button className="link-btn" onClick={() => useAnnotationStore.getState().retrySave()}>重试保存</button></p>}
        <p>还没有批注</p>
        <p className="muted small">在原文或译文中选中文字，用浮出的工具栏高亮、划线或写批注。两侧会同步显示。</p>
      </div>
    );
  }
  return (
    <>
      {saveError && <p role="alert" className="memory-error">{saveError}<button className="link-btn" onClick={() => useAnnotationStore.getState().retrySave()}>重试保存</button></p>}
      <div className="panel-toolbar">
        <input className="search" placeholder="搜索批注" value={query} onChange={(e) => setQuery(e.target.value)} />
        {hasEngineApi && doc && (
          <a
            className="btn ghost"
            style={{ textDecoration: 'none', fontSize: 11.5, padding: '3px 8px', whiteSpace: 'nowrap' }}
            href={exportAnnotatedPdfUrl(doc.docId)}
            download
            title="导出写回标准 PDF 批注的原版 PDF（Zotero / Acrobat 可见）"
          >
            <IconDownload size={12} /> 批注 PDF
          </a>
        )}
        <button className="icon-btn" title="复制为 Markdown" onClick={exportMarkdown}>
          <IconCopy size={13} />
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
            {annotation.reanchored ? ' · 已按原文句子重新定位' : ''}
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

function VisualReviewDetails() {
  const pageIndex = useUiStore((s) => s.currentPage);
  const mode = useUiStore((s) => s.layoutMode);
  const docId = useDocumentStore((s) => s.doc?.docId);
  const report = useDocumentStore((s) => s.visualReviews.find((r) => r.pageIndex === pageIndex && r.mode === mode));
  const plan = useDocumentStore((s) => s.targetLayouts[`${pageIndex}:${mode}`]);
  const enabled = useSettingsStore((s) => s.settings.model.visualReview ?? true);
  const layoutEnabled = useSettingsStore((s) => s.settings.model.modelLayout);
  const activity = useDocumentStore((s) => s.activity);
  const engine = useEngine();
  const [error, setError] = useState('');
  const fullReady = useDocumentStore((s) => s.analyzed && Object.values(s.blocks).filter((b) => isTranslatable(b.kind)).every((b) => !!s.translations[b.id]?.activeRevisionId));
  return <section className="visual-review-details"><h3>页面截图检查</h3>
    {report ? <><p>{report.summary}</p><p className="muted small">{report.evidence.length} 张截图 · {report.changedNodes.length} 个块已修改
      {plan?.layoutInputHash !== report.inputHash ? ' · 内容已变化，需重新检查' : ''}</p>
      {report.unresolved.length > 0 && <ul>{report.unresolved.map((issue, i) => <li key={i}>{issue}</li>)}</ul>}</>
      : <p className="muted small">全文译完后自动检查。批注、相邻页和局部放大可提供给模型。</p>}
    <button className="btn" disabled={!docId || !fullReady || !enabled || !layoutEnabled || !!activity?.layout || !!activity?.paused || !engine.requestTargetLayout}
      onClick={async () => { if (!docId) return; setError(''); try { await engine.requestTargetLayout?.(docId, pageIndex, mode, true); }
        catch (e) { setError(String(e)); } }}>重新检查本页</button>
    {error && <p role="alert">{error}</p>}
  </section>;
}

function Glossary() {
  const entries = useDocumentStore((s) => s.glossary);
  const docId = useDocumentStore((s) => s.doc?.docId);
  const targetLang = useSettingsStore((s) => normalizeTranslationConfig(s.settings.translation).targetLang);
  const engine = useEngine();
  const [scope, setScope] = useState<'doc' | 'global'>('doc');
  const [globalEntries, setGlobalEntries] = useState<GlobalGlossaryEntry[]>([]);
  const [source, setSource] = useState('');
  const [target, setTarget] = useState('');
  const [domain, setDomain] = useState('');
  const [editing, setEditing] = useState<string | null>(null);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [saving, setSaving] = useState(false);
  const importRef = useRef<HTMLInputElement>(null);

  const loadGlobal = useCallback(async () => {
    if (!hasEngineApi) return;
    const res = await listGlobalGlossary({ targetLang });
    setGlobalEntries(res.entries);
  }, [targetLang]);

  useEffect(() => {
    void loadGlobal();
  }, [loadGlobal]);

  const downloadBlob = (content: string, filename: string, mime: string) => {
    const blob = new Blob([content], { type: mime });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = filename;
    a.click();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  };

  const handleImportFile = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    e.target.value = '';
    if (!file) return;
    setSaving(true);
    setError('');
    setNotice('');
    try {
      const text = await file.text();
      const lower = file.name.toLowerCase();
      const format = lower.endsWith('.json') ? 'json' : lower.endsWith('.tsv') ? 'tsv' : 'csv';
      if (scope === 'global') {
        const res = await importGlobalGlossaryText({ importText: text, format, targetLang });
        setNotice(`全局词库导入：新增 ${res.added}、更新 ${res.updated}`);
        await loadGlobal();
      } else {
        if (!docId || !engine.saveGlossaryEntry) throw new Error('当前文档未就绪');
        const parsed = parseGlossaryImport(text, format);
        let imported = 0;
        const existingBySrc = new Map(entries.map((it) => [it.source.toLowerCase(), it.id]));
        for (const item of parsed.entries) {
          await engine.saveGlossaryEntry(docId, {
            id: existingBySrc.get(item.source.toLowerCase()) ?? crypto.randomUUID(),
            source: item.source,
            target: item.target,
          });
          imported++;
        }
        setNotice(`已导入 ${imported} 条本文档术语`);
      }
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : String(failure));
    } finally {
      setSaving(false);
    }
  };

  return (
    <div className="glossary-panel">
      <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 6, marginBottom: 8 }}>
        <div className="st-seg-pills">
          <button
            type="button"
            className={`st-seg-btn${scope === 'doc' ? ' on' : ''}`}
            onClick={() => { setScope('doc'); setEditing(null); setSource(''); setTarget(''); setError(''); }}
          >
            本文档 ({entries.length})
          </button>
          {hasEngineApi && (
            <button
              type="button"
              className={`st-seg-btn${scope === 'global' ? ' on' : ''}`}
              onClick={() => { setScope('global'); setEditing(null); setSource(''); setTarget(''); setError(''); }}
            >
              全局共享 ({globalEntries.length})
            </button>
          )}
        </div>
        <div style={{ display: 'flex', gap: 4 }}>
          <input ref={importRef} type="file" accept=".csv,.tsv,.json,.txt" style={{ display: 'none' }} onChange={(e) => void handleImportFile(e)} />
          <button type="button" className="link-btn" disabled={saving} onClick={() => importRef.current?.click()}>
            导入
          </button>
          {scope === 'global' ? (
            <a className="link-btn" href={exportGlobalGlossaryUrl('csv')} download="babelpaper-glossary.csv">
              导出 CSV
            </a>
          ) : (
            <>
              <button
                type="button"
                className="link-btn"
                disabled={entries.length === 0}
                onClick={() => downloadBlob(exportGlossaryToCsv(entries), 'doc-glossary.csv', 'text/csv;charset=utf-8')}
              >
                CSV
              </button>
              <button
                type="button"
                className="link-btn"
                disabled={entries.length === 0}
                onClick={() => downloadBlob(exportGlossaryToJson(entries), 'doc-glossary.json', 'application/json;charset=utf-8')}
              >
                JSON
              </button>
            </>
          )}
        </div>
      </div>

      <p className="muted small">
        {scope === 'doc'
          ? '本文档术语优先于全局术语；已有译文可点击“重译此段”应用新译法。'
          : '全局术语自动应用于所有文档翻译，可在设置中统一管理全部语言与领域。'}
      </p>

      {scope === 'doc' ? (
        !engine.saveGlossaryEntry ? (
          <p>术语编辑需要桌面引擎。</p>
        ) : (
          <form
            onSubmit={async (e) => {
              e.preventDefault();
              if (!docId) return;
              setSaving(true);
              try {
                await engine.saveGlossaryEntry!(docId, { id: editing ?? crypto.randomUUID(), source, target });
                setSource('');
                setTarget('');
                setEditing(null);
                setError('');
              } catch (failure) {
                setError(String(failure));
              } finally {
                setSaving(false);
              }
            }}
          >
            <label>原文术语<input required maxLength={200} value={source} onChange={(e) => setSource(e.target.value)} /></label>
            <label>固定译法<input required maxLength={200} value={target} onChange={(e) => setTarget(e.target.value)} /></label>
            <button className="btn primary" disabled={saving}>{editing ? '保存修改' : '添加本文档术语'}</button>
            {editing && (
              <button type="button" className="link-btn" onClick={() => { setEditing(null); setSource(''); setTarget(''); }}>
                取消
              </button>
            )}
          </form>
        )
      ) : (
        <form
          onSubmit={async (e) => {
            e.preventDefault();
            setSaving(true);
            try {
              await upsertGlobalGlossary({
                id: editing ?? undefined,
                source,
                target,
                domain: domain.trim() || undefined,
                targetLang,
              });
              setSource('');
              setTarget('');
              setDomain('');
              setEditing(null);
              setError('');
              setNotice('已保存到全局术语库');
              await loadGlobal();
            } catch (failure) {
              setError(failure instanceof Error ? failure.message : String(failure));
            } finally {
              setSaving(false);
            }
          }}
        >
          <label>原文术语<input required maxLength={200} value={source} onChange={(e) => setSource(e.target.value)} /></label>
          <label>固定译法<input required maxLength={200} value={target} onChange={(e) => setTarget(e.target.value)} /></label>
          <label>领域标签（可选）<input maxLength={80} placeholder="例如 AI / 芯片 / 金融" value={domain} onChange={(e) => setDomain(e.target.value)} /></label>
          <button className="btn primary" disabled={saving}>{editing ? '保存修改' : '添加全局术语'}</button>
          {editing && (
            <button type="button" className="link-btn" onClick={() => { setEditing(null); setSource(''); setTarget(''); setDomain(''); }}>
              取消
            </button>
          )}
        </form>
      )}

      {notice && <p className="muted small" style={{ color: 'var(--accent)' }}>{notice}</p>}
      {error && <p role="alert" className="memory-error">{error}</p>}

      {scope === 'doc' ? (
        <ul className="glossary-list">
          {entries.map((entry) => (
            <li key={entry.id}>
              <button className="glossary-term" onClick={() => { setEditing(entry.id); setSource(entry.source); setTarget(entry.target); }}>
                <strong>{entry.source}</strong><span>{entry.target}</span>
              </button>
              {hasEngineApi && (
                <button
                  type="button"
                  className="link-btn"
                  title="同步到全局共享术语库"
                  style={{ fontSize: 11, whiteSpace: 'nowrap' }}
                  onClick={async () => {
                    try {
                      await upsertGlobalGlossary({ source: entry.source, target: entry.target, targetLang });
                      setNotice(`已同步「${entry.source}」到全局术语库`);
                      await loadGlobal();
                    } catch (failure) {
                      setError(failure instanceof Error ? failure.message : String(failure));
                    }
                  }}
                >
                  升全局
                </button>
              )}
              <button
                className="icon-btn"
                aria-label={`删除术语 ${entry.source}`}
                onClick={async () => {
                  if (!docId) return;
                  try { await engine.deleteGlossaryEntry?.(docId, entry.id); setError(''); }
                  catch (failure) { setError(String(failure)); }
                }}
              >
                <IconTrash />
              </button>
            </li>
          ))}
        </ul>
      ) : (
        <ul className="glossary-list">
          {globalEntries.map((entry) => (
            <li key={entry.id}>
              <button
                className="glossary-term"
                onClick={() => {
                  setEditing(entry.id);
                  setSource(entry.source);
                  setTarget(entry.target);
                  setDomain(entry.domain ?? '');
                }}
              >
                <strong>{entry.source}</strong>
                <span>{entry.target}{entry.domain ? ` · [${entry.domain}]` : ''}</span>
              </button>
              <button
                className="icon-btn"
                aria-label={`删除全局术语 ${entry.source}`}
                onClick={async () => {
                  await deleteGlobalGlossaryEntry(entry.id);
                  await loadGlobal();
                }}
              >
                <IconTrash />
              </button>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

function Details() {
  const active = useUiStore((s) => s.active);
  const block = useDocumentStore((s) => (active ? s.blocks[active.nodeId] : undefined));
  const translation = useDocumentStore((s) => (active ? s.translations[active.nodeId] : undefined));
  const docId = useDocumentStore((s) => s.doc?.docId);
  const simulated = useDocumentStore((s) => s.engine?.simulated);
  const mode = useUiStore((s) => s.layoutMode);
  const plan = useDocumentStore((s) => block ? s.targetLayouts[`${block.pageIndex}:${mode}`] : undefined);
  const layoutEnabled = useSettingsStore((s) => s.settings.model.modelLayout);
  const pageReady = useDocumentStore((s) => !!block && !!s.pageBlocks[block.pageIndex]?.every((b) => !isTranslatable(b.kind) || s.translations[b.id]?.state === 'committed'));
  const [planError, setPlanError] = useState('');
  const [editScope, setEditScope] = useState<'sentence' | 'block' | null>(null);
  const [editDraft, setEditDraft] = useState('');
  const [savingEdit, setSavingEdit] = useState(false);
  const [editError, setEditError] = useState('');
  const engine = useEngine();
  useEffect(() => setPlanError(''), [block?.pageIndex, mode]);
  useEffect(() => {
    setEditScope(null);
    setEditError('');
  }, [active?.nodeId, active?.segment]);

  if (!active || !block) {
    return (
      <div className="panel-empty">
        <p>点击译文或原文中的任意句子</p>
        <p className="muted small">这里会显示该句的原文、译文，并支持内联手动校对写回工程。</p>
      </div>
    );
  }
  const segment = translation?.segments.find((s) => s.index === active.segment);
  const source = segment?.sourceRange ? block.sourceText.slice(segment.sourceRange[0], segment.sourceRange[1]) : block.sourceText;
  const terms = segment?.inlines.filter((i) => i.type === 'term') ?? [];
  const fullBlockTarget = translation?.segments.length ? segmentsText(translation.segments) : '';

  const startEdit = (scope: 'sentence' | 'block') => {
    setEditError('');
    setEditScope(scope);
    setEditDraft(scope === 'sentence' && segment ? segmentText(segment) : fullBlockTarget);
  };

  const commitEdit = async () => {
    if (!docId || !engine.editTranslation || !editDraft.trim()) return;
    setSavingEdit(true);
    setEditError('');
    try {
      await engine.editTranslation(
        docId,
        block.id,
        editDraft.trim(),
        editScope === 'sentence' && segment ? segment.index : undefined,
      );
      setEditScope(null);
    } catch (err) {
      setEditError(err instanceof Error ? err.message : String(err));
    } finally {
      setSavingEdit(false);
    }
  };

  return (
    <div className="details">
      <section>
        <h3>原文</h3>
        <p className="details-source">{source}</p>
      </section>
      <section>
        <h3>译文</h3>
        {editScope ? (
          <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
            <textarea
              className="st-input"
              rows={editScope === 'block' ? 5 : 3}
              style={{ width: '100%', resize: 'vertical', lineHeight: 1.55 }}
              value={editDraft}
              onChange={(e) => setEditDraft(e.target.value)}
              onKeyDown={(e) => {
                if ((e.ctrlKey || e.metaKey) && e.key === 'Enter') {
                  e.preventDefault();
                  void commitEdit();
                } else if (e.key === 'Escape') {
                  setEditScope(null);
                }
              }}
              autoFocus
            />
            {editError && <p role="alert" className="memory-error">{editError}</p>}
            <div className="details-actions">
              <button
                type="button"
                className="btn primary"
                disabled={savingEdit || !editDraft.trim()}
                onClick={() => void commitEdit()}
              >
                {savingEdit ? '保存中…' : '保存修改 (Ctrl+Enter)'}
              </button>
              <button type="button" className="btn" disabled={savingEdit} onClick={() => setEditScope(null)}>
                取消
              </button>
            </div>
          </div>
        ) : (
          <>
            <p className="details-target">{segment ? segmentText(segment) : '尚未翻译'}</p>
            {simulated && <p className="muted small">当前为模拟引擎，译文是占位文本。</p>}
          </>
        )}
      </section>
      <section>
        <h3>本页排版</h3>
        <p className="muted small">{plan ? `模型建议已应用 · ${plan.model}` : '使用本地排版'}</p>
        {!layoutEnabled && <p className="muted small">可在设置中开启模型排版。</p>}
        {layoutEnabled && !pageReady && <p className="muted small">本页翻译完成后可规划排版。</p>}
        {planError && <p role="alert" className="memory-error">{planError}</p>}
        {docId && engine.requestTargetLayout && <button className="btn" disabled={!layoutEnabled || !pageReady} onClick={async () => {
          try { await engine.requestTargetLayout!(docId, block.pageIndex, mode, true); setPlanError(''); }
          catch (failure) { setPlanError(String(failure)); }
        }}>
          重新规划本页
        </button>}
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
        {docId && engine.editTranslation && segment && !editScope && (
          <button type="button" className="btn primary" onClick={() => startEdit('sentence')}>
            微调此句
          </button>
        )}
        {docId && engine.editTranslation && fullBlockTarget && !editScope && (
          <button type="button" className="btn" onClick={() => startEdit('block')}>
            编辑整段
          </button>
        )}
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
