/**
 * Minimalist Codex-style initial launch screen:
 * - Calm centered headline + floating Agent Composer box
 * - Docked bottom bar with "选择文档项目" selector + "导入 PDF"
 * - Keeps PDF as the primary project anchor; users can pick/drop a PDF and
 *   optionally attach supplementary files (images, CSV/XLSX, JSON/SVD, DOCX/PPTX)
 *   right from the start box to jump straight into Split reading + Agent mode.
 */

import { useEffect, useRef, useState } from 'react';
import type { WorkspaceDocument } from '@babelpaper/engine';
import { useAgentStore } from '../store/agentStore';
import { useDocumentStore } from '../store/documentStore';
import { useSettingsStore } from '../store/settingsStore';
import { useUiStore } from '../store/uiStore';
import { importAdditionalPdfs, openFile, openPdf } from '../actions';
import {
  fetchManagedDocPdf,
  fetchWebPaper,
  hasEngineApi,
  isWebDevServer,
  readDroppedFile,
  type WebPaperEntry,
} from '../platform';
import { ExternalLibraryImportModal } from './LibraryAcademicModals';
import { FirstRunSetupCard } from './FirstRunSetupCard';
import {
  IconArrowUp,
  IconBrandFolio,
  IconChevronDown,
  IconClose,
  IconFile,
  IconFolder,
  IconGlobe,
  IconKey,
  IconPlus,
  IconUpload,
} from './icons';
import { ModelEffortPicker } from './ModelEffortPicker';

const EXTRA_FILE_ACCEPT =
  'image/*,.pdf,.csv,.tsv,.xlsx,.docx,.pptx,.json,.yaml,.yml,.xml,.svd,.dts,.dtsi,.md,.txt,.log,.h,.hpp,.c,.cpp,.py,.ts,.js';

function shortPaperLabel(name: string): string {
  if (/Spatially-Adaptive_Feature_Modulation/i.test(name)) return 'SAFMN (ICCV 2023)';
  if (/Rewrite_the_Stars/i.test(name)) return 'StarNet (CVPR 2024)';
  if (/HDNet/i.test(name)) return 'HDNet (CVPR 2022)';
  return name.replace(/\.pdf$/i, '').slice(0, 42);
}

type SelectedTarget =
  | { kind: 'managed'; doc: WorkspaceDocument }
  | { kind: 'sample'; paper: WebPaperEntry }
  | { kind: 'localPdf'; file: File };

export function Welcome() {
  const loading = useDocumentStore((s) => s.loading);
  const loadError = useDocumentStore((s) => s.loadError);
  const keyConfigured = useSettingsStore((s) => s.keyStatus.configured);
  const projects = useAgentStore((s) => s.projects);
  const library = useAgentStore((s) => s.library);
  const webSearch = useAgentStore((s) => s.webSearchEnabled);
  const setWebSearch = useAgentStore((s) => s.setWebSearchEnabled);

  const [prompt, setPrompt] = useState('');
  const [selected, setSelected] = useState<SelectedTarget | null>(null);
  const [extraFiles, setExtraFiles] = useState<File[]>([]);
  const [pickerOpen, setPickerOpen] = useState(false);
  const [dragging, setDragging] = useState(false);
  const [hint, setHint] = useState<string | null>(null);
  const [launching, setLaunching] = useState(false);
  const [externalImportOpen, setExternalImportOpen] = useState(false);

  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const pickerRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    const el = textareaRef.current;
    if (!el) return;
    el.style.height = 'auto';
    el.style.height = `${Math.min(180, Math.max(46, el.scrollHeight))}px`;
  }, [prompt]);

  useEffect(() => {
    if (!pickerOpen) return;
    const onDown = (e: MouseEvent) => {
      if (pickerRef.current?.contains(e.target as Node)) return;
      setPickerOpen(false);
    };
    window.addEventListener('mousedown', onDown);
    return () => window.removeEventListener('mousedown', onDown);
  }, [pickerOpen]);

  const managedFileNames = new Set(projects.map((p) => p.fileName.toLowerCase()));
  const samplePapers = library.filter((item) => !managedFileNames.has(item.name.toLowerCase()));

  const selectedLabel = selected
    ? selected.kind === 'managed'
      ? selected.doc.title || shortPaperLabel(selected.doc.fileName)
      : selected.kind === 'sample'
        ? shortPaperLabel(selected.paper.name)
        : selected.file.name
    : null;

  const openTargetNow = async (target: SelectedTarget, initialPrompt?: string, attachmentsToUpload: File[] = []) => {
    setLaunching(true);
    setHint(null);
    setPickerOpen(false);
    try {
      const hasFollowup = !!initialPrompt?.trim() || attachmentsToUpload.length > 0;
      if (hasFollowup) {
        useUiStore.getState().set({
          workspaceMode: useUiStore.getState().workspaceMode === 'split' ? 'split' : 'reader',
          agentSheetOpen: true,
        });
      }
      if (target.kind === 'managed') {
        if (isWebDevServer) {
          const url = new URL(location.href);
          url.searchParams.set('paper', target.doc.fileName);
          url.searchParams.delete('page');
          history.replaceState(null, '', url.toString());
        }
        const opened = await fetchManagedDocPdf(target.doc.docId, target.doc.fileName);
        await openFile(opened, false);
      } else if (target.kind === 'sample') {
        if (isWebDevServer) {
          const url = new URL(location.href);
          url.searchParams.set('paper', target.paper.name);
          url.searchParams.delete('page');
          history.replaceState(null, '', url.toString());
        }
        await openFile(await fetchWebPaper(target.paper.name), false);
      } else {
        await openFile(await readDroppedFile(target.file), true);
      }

      const activeDocId = useDocumentStore.getState().doc?.docId;
      if (activeDocId && hasFollowup) {
        const uploadedIds: string[] = [];
        if (attachmentsToUpload.length > 0) {
          const created = await useAgentStore.getState().uploadAttachments(attachmentsToUpload);
          uploadedIds.push(...created.map((a) => a.id));
        }
        if (initialPrompt?.trim() || uploadedIds.length > 0) {
          void useAgentStore.getState().sendMessage(initialPrompt ?? '', uploadedIds);
        }
      }
    } catch (error) {
      useDocumentStore.setState({ loadError: error instanceof Error ? error.message : String(error) });
    } finally {
      setLaunching(false);
    }
  };

  const handleFilesPicked = (list: FileList | File[]) => {
    const incoming = Array.from(list);
    if (incoming.length === 0) return;
    setHint(null);
    let nextTarget = selected;
    const nextExtras: File[] = [];
    for (const file of incoming) {
      if (!nextTarget && file.name.toLowerCase().endsWith('.pdf')) {
        nextTarget = { kind: 'localPdf', file };
      } else {
        nextExtras.push(file);
      }
    }
    if (nextTarget !== selected) setSelected(nextTarget);
    if (nextExtras.length > 0) setExtraFiles((prev) => [...prev, ...nextExtras]);
  };

  const handleSubmit = () => {
    if (loading || launching) return;
    if (!selected) {
      setPickerOpen(true);
      setHint('请先选择一份 PDF 文档项目，或直接把 PDF 拖到窗口中');
      return;
    }
    void openTargetNow(selected, prompt, extraFiles);
  };

  const canSubmit = !!selected && (prompt.trim().length > 0 || extraFiles.length > 0 || selected.kind === 'localPdf');

  return (
    <div
      className={`home-stage${dragging ? ' dragging' : ''}`}
      onDragOver={(e) => {
        e.preventDefault();
        setDragging(true);
      }}
      onDragLeave={(e) => {
        if (e.currentTarget === e.target) setDragging(false);
      }}
      onDrop={async (e) => {
        e.preventDefault();
        e.stopPropagation();
        setDragging(false);
        const files = Array.from(e.dataTransfer.files);
        if (files.length === 0) return;
        // If user dropped PDF(s) with no prompt typed yet, open the first & batch-import the rest.
        if (
          !prompt.trim() &&
          extraFiles.length === 0 &&
          files.every((f) => f.name.toLowerCase().endsWith('.pdf'))
        ) {
          const [first, ...rest] = files;
          if (first) await openTargetNow({ kind: 'localPdf', file: first });
          if (rest.length > 0) {
            const extraOpened = await Promise.all(rest.map((f) => readDroppedFile(f)));
            void importAdditionalPdfs(extraOpened);
          }
          return;
        }
        handleFilesPicked(files);
      }}
    >
      <div className="home-center">
        <div className="home-emblem liquid-glass" aria-hidden="true">
          <IconBrandFolio size={22} />
        </div>
        <h1 className="home-title">今天要读哪份文档？</h1>

        <div className="home-stack">
          <div className="home-composer liquid-glass liquid-sheet">
            {(selected?.kind === 'localPdf' || extraFiles.length > 0) && (
              <div className="home-staged-files">
                {selected?.kind === 'localPdf' && (
                  <span className="home-file-chip primary">
                    <IconFile size={12} />
                    <span>{selected.file.name}</span>
                    <button type="button" className="icon-btn tiny" title="移除" onClick={() => setSelected(null)}>
                      <IconClose size={11} />
                    </button>
                  </span>
                )}
                {extraFiles.map((f, idx) => (
                  <span key={`${f.name}-${idx}`} className="home-file-chip">
                    <span>{f.name}</span>
                    <button
                      type="button"
                      className="icon-btn tiny"
                      title="移除附件"
                      onClick={() => setExtraFiles((prev) => prev.filter((_, i) => i !== idx))}
                    >
                      <IconClose size={11} />
                    </button>
                  </span>
                ))}
              </div>
            )}

            <textarea
              ref={textareaRef}
              className="home-input"
              placeholder={
                selectedLabel
                  ? `围绕《${selectedLabel}》提问，或继续添加图片 / 表格 / 勘误表…`
                  : '输入问题开始阅读，或直接选择 / 拖入 PDF 文档…'
              }
              value={prompt}
              disabled={loading || launching}
              onChange={(e) => {
                setPrompt(e.target.value);
                if (hint) setHint(null);
              }}
              onPaste={(e) => {
                const files = Array.from(e.clipboardData.files);
                if (files.length > 0) {
                  e.preventDefault();
                  handleFilesPicked(files);
                }
              }}
              onKeyDown={(e) => {
                if (e.key === 'Enter' && !e.shiftKey) {
                  e.preventDefault();
                  handleSubmit();
                }
              }}
            />

            <div className="home-composer-bar">
              <div className="home-composer-left">
                <input
                  ref={fileInputRef}
                  type="file"
                  multiple
                  accept={EXTRA_FILE_ACCEPT}
                  hidden
                  onChange={(e) => {
                    if (e.target.files) handleFilesPicked(e.target.files);
                    e.target.value = '';
                  }}
                />
                <button
                  type="button"
                  className="home-plus-btn"
                  title="添加 PDF 或补充文件（图片、CSV/XLSX、JSON/SVD、DOCX/PPTX 等）"
                  onClick={() => fileInputRef.current?.click()}
                >
                  <IconPlus size={16} />
                </button>
                <button
                  type="button"
                  className={`composer-web-btn tactile${webSearch ? ' on' : ''}`}
                  aria-pressed={webSearch}
                  title={
                    webSearch
                      ? '联网与学术文献检索已开启（支持厂商原生联网与 OpenAlex/arXiv/Semantic Scholar/Crossref/PubMed）'
                      : '点击开启联网与学术文献检索'
                  }
                  onClick={() => setWebSearch(!webSearch)}
                >
                  <IconGlobe size={13} />
                  <span>联网</span>
                </button>
                {extraFiles.length > 0 && (
                  <span className="home-scope-hint">已附带 {extraFiles.length} 个文件</span>
                )}
              </div>

              <div className="home-composer-right">
                <ModelEffortPicker placement="down" align="right" />
                <button
                  type="button"
                  className="home-send-btn"
                  title={selected ? '打开并发送 (Enter)' : '请先选择 PDF 文档'}
                  disabled={loading || launching || !canSubmit}
                  onClick={handleSubmit}
                >
                  <IconArrowUp size={15} />
                </button>
              </div>
            </div>
          </div>

          <div className="home-dock">
            <div className="home-dock-left">
              <div className="home-picker-wrap" ref={pickerRef}>
                <button
                  type="button"
                  className={`home-dock-btn${selected ? ' selected' : ''}`}
                  onClick={() => setPickerOpen((v) => !v)}
                >
                  <IconFolder size={13} />
                  <span className="home-dock-label">{selectedLabel ?? '选择项目'}</span>
                  <IconChevronDown size={12} />
                </button>

                {pickerOpen && (
                  <div className="home-project-menu" role="menu">
                    {projects.length > 0 && (
                      <>
                        <div className="home-menu-sec">已有 PDF 文档项目</div>
                        {projects.map((doc) => (
                          <button
                            key={doc.docId}
                            type="button"
                            className={`home-menu-item${selected?.kind === 'managed' && selected.doc.docId === doc.docId ? ' on' : ''}`}
                            onClick={() => {
                              const target: SelectedTarget = { kind: 'managed', doc };
                              if (!prompt.trim() && extraFiles.length === 0) {
                                void openTargetNow(target);
                              } else {
                                setSelected(target);
                                setPickerOpen(false);
                                setHint(null);
                                textareaRef.current?.focus();
                              }
                            }}
                          >
                            <IconFile size={13} />
                            <span className="home-menu-title">{doc.title || shortPaperLabel(doc.fileName)}</span>
                            <span className="home-menu-meta">{doc.pageCount > 0 ? `${doc.pageCount}p` : ''}</span>
                          </button>
                        ))}
                      </>
                    )}

                    {isWebDevServer && samplePapers.length > 0 && (
                      <>
                        <div className="home-menu-sec">参考文档库</div>
                        {samplePapers.slice(0, 10).map((paper) => (
                          <button
                            key={paper.name}
                            type="button"
                            className={`home-menu-item${selected?.kind === 'sample' && selected.paper.name === paper.name ? ' on' : ''}`}
                            onClick={() => {
                              const target: SelectedTarget = { kind: 'sample', paper };
                              if (!prompt.trim() && extraFiles.length === 0) {
                                void openTargetNow(target);
                              } else {
                                setSelected(target);
                                setPickerOpen(false);
                                setHint(null);
                                textareaRef.current?.focus();
                              }
                            }}
                          >
                            <IconFile size={13} />
                            <span className="home-menu-title">{shortPaperLabel(paper.name)}</span>
                            <span className="home-menu-meta">{(paper.size / 1024 / 1024).toFixed(1)} MB</span>
                          </button>
                        ))}
                      </>
                    )}

                    {projects.length === 0 && samplePapers.length === 0 && (
                      <div className="home-menu-empty">还没有文档项目，点击右侧「导入 PDF」开始</div>
                    )}
                  </div>
                )}
              </div>

              <button
                type="button"
                className="home-dock-btn"
                disabled={loading || launching}
                onClick={() => void openPdf()}
              >
                <IconUpload size={13} />
                <span>导入 PDF</span>
              </button>

              {hasEngineApi && (
                <>
                  <button
                    type="button"
                    className="home-dock-btn"
                    title="从外部文献库导入"
                    disabled={loading || launching}
                    onClick={() => setExternalImportOpen(true)}
                  >
                    <IconFolder size={13} />
                    <span>导入文献库</span>
                  </button>
                  <button
                    type="button"
                    className="home-dock-btn"
                    title="展开左侧栏查看文献合集、多论文专题与 BibTeX/RIS 管理"
                    onClick={() => useUiStore.getState().set({ leftOpen: true, leftTab: 'workspace' })}
                  >
                    <span>文献库与专题</span>
                  </button>
                </>
              )}
            </div>

            <div className="home-dock-right">
              {!keyConfigured ? (
                <button
                  type="button"
                  className="home-dock-btn warn-link"
                  onClick={() => useUiStore.getState().set({ settingsOpen: true, settingsTab: 'models' })}
                >
                  <IconKey size={12} />
                  <span>配置 API Key</span>
                </button>
              ) : (
                <span className="home-ready-dot" title="BYOK 模型已就绪">
                  BYOK 就绪
                </span>
              )}
            </div>
          </div>

          {!keyConfigured && <FirstRunSetupCard />}
        </div>

        {(hint || loadError) && (
          <p className={`home-feedback${loadError ? ' error' : ''}`}>
            {loadError ? `打开失败：${loadError}` : hint}
          </p>
        )}
      </div>

      {externalImportOpen && (
        <ExternalLibraryImportModal
          onClose={() => setExternalImportOpen(false)}
          onImported={() => {
            void useAgentStore.getState().refreshWorkspace();
            useUiStore.getState().set({ leftOpen: true, leftTab: 'workspace' });
          }}
        />
      )}
    </div>
  );
}
