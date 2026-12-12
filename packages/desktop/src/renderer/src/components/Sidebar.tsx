/**
 * Antigravity-style Left Workspace Rail:
 * - "Documents" tab mirrors Antigravity's Projects -> Conversations tree:
 *   each paper or chip manual is a Project folder containing its own sessions
 *   with relative timestamps (6m, 5h, 2d), hover [···] / [+] actions, and
 *   seamless cross-document session switching.
 * - Full-document instant search (works across 1000+ page chip manuals)
 * - Outline tab: Native PDF bookmark tree + analyzed headings
 * - Pages tab: Virtualized thumbnail list
 * - Pinned bottom Settings + Light/Dark theme switcher
 */

import { memo, useCallback, useEffect, useRef, useState } from 'react';
import type { ResearchWorkspace, WorkspaceCollection, WorkspaceDocument } from '@babelpaper/engine';
import { useDocumentStore } from '../store/documentStore';
import { useAgentStore } from '../store/agentStore';
import { useSettingsStore } from '../store/settingsStore';
import { useUiStore, type LeftTab } from '../store/uiStore';
import { openFile, openPdf } from '../actions';
import {
  deleteLibraryCollection,
  exportCitationsUrl,
  exportDocumentPdf,
  exportManagedDocUrl,
  fetchManagedDocPdf,
  fetchWebPaper,
  hasEngineApi,
  importCitationsText,
  isWebDevServer,
  listLibraryCollections,
  saveLibraryCollection,
} from '../platform';
import { DocMetadataModal, ZoteroImportModal } from './LibraryAcademicModals';
import { ResearchWorkspaceModal } from './ResearchWorkspaceModal';
import { goto, gotoPage } from '../controllers/navigation';
import { PdfRegion } from './PdfRegion';
import {
  IconFile,
  IconFilter,
  IconFolder,
  IconFolderPlus,
  IconGrid,
  IconList,
  IconMoon,
  IconMore,
  IconPlus,
  IconSearch,
  IconSettings,
  IconSun,
  IconTrash,
  IconUpload,
} from './icons';

const THUMB_WIDTH = 148;
const THUMB_ROW_GAP = 12;

function prettyDocName(name: string): string {
  if (/Spatially-Adaptive_Feature_Modulation/i.test(name)) return 'SAFMN (ICCV 2023)';
  if (/Rewrite_the_Stars/i.test(name)) return 'StarNet (CVPR 2024)';
  if (/HDNet/i.test(name)) return 'HDNet (CVPR 2022)';
  return name.replace(/\.pdf$/i, '');
}

function relativeTime(iso: string): string {
  const ts = Date.parse(iso);
  if (!Number.isFinite(ts)) return '';
  const diffSec = Math.max(0, Math.floor((Date.now() - ts) / 1000));
  if (diffSec < 60) return '刚刚';
  const min = Math.floor(diffSec / 60);
  if (min < 60) return `${min}m`;
  const hr = Math.floor(min / 60);
  if (hr < 24) return `${hr}h`;
  const days = Math.floor(hr / 24);
  return `${days}d`;
}

export function Sidebar() {
  const tab = useUiStore((s) => s.leftTab);
  const setUi = useUiStore((s) => s.set);
  const doc = useDocumentStore((s) => s.doc);
  const settings = useSettingsStore((s) => s.settings);
  const saveSettings = useSettingsStore((s) => s.save);
  const [railZoteroOpen, setRailZoteroOpen] = useState(false);

  const isDark =
    settings.theme === 'dark' ||
    (settings.theme === 'system' && typeof window !== 'undefined' && window.matchMedia('(prefers-color-scheme: dark)').matches);

  const toggleTheme = () => {
    void saveSettings({ ...settings, theme: isDark ? 'light' : 'dark' });
  };

  const handleNewChat = async () => {
    if (!doc) return;
    await useAgentStore.getState().createSession(doc.docId, '新对话');
    if (useUiStore.getState().workspaceMode === 'reader') {
      setUi({ agentSheetOpen: true });
    }
  };

  const tabs: Array<[LeftTab, string]> = [
    ['workspace', '文档'],
    ['outline', '目录'],
    ['pages', '页面'],
  ];

  return (
    <aside className="sidebar">
      <div className="rail-nav">
        <button type="button" className="rail-new-chat" disabled={!doc} onClick={() => void handleNewChat()}>
          <IconPlus size={14} />
          <span>新建对话</span>
        </button>
        {hasEngineApi && (
          <button
            type="button"
            className="rail-nav-item"
            title="全书 / 全库检索寄存器与关键词 (Ctrl+F)"
            onClick={() => setUi({ searchOpen: true })}
          >
            <IconSearch size={14} />
            <span>全文 / 全库搜索</span>
            <span className="rail-nav-kbd">Ctrl+F</span>
          </button>
        )}
        <button
          type="button"
          className="rail-nav-item"
          title="导入论文或芯片手册 PDF (Ctrl+O)"
          onClick={() => void openPdf()}
        >
          <IconUpload size={14} />
          <span>导入 PDF</span>
          <span className="rail-nav-kbd">Ctrl+O</span>
        </button>
        {hasEngineApi && (
          <button
            type="button"
            className="rail-nav-item"
            title="从本机 Zotero 文献库只读导入 PDF、元数据、标签与分类"
            onClick={() => setRailZoteroOpen(true)}
          >
            <IconFolderPlus size={14} />
            <span>从 Zotero 导入</span>
          </button>
        )}
      </div>

      <div className="panel-tabs">
        {tabs.map(([id, label]) => (
          <button key={id} type="button" className={tab === id ? 'on' : ''} onClick={() => setUi({ leftTab: id })}>
            {id === 'workspace' && <IconFolder size={13} />}
            {id === 'outline' && <IconList size={13} />}
            {id === 'pages' && <IconGrid size={13} />}
            {label}
          </button>
        ))}
      </div>
      <div className="panel-body">
        {tab === 'workspace' && <DocumentProjectsTree />}
        {tab === 'outline' && <Outline />}
        {tab === 'pages' && <VirtualizedThumbnails />}
      </div>

      <div className="rail-footer">
        <button type="button" className="rail-foot-btn" onClick={() => setUi({ settingsOpen: true })}>
          <IconSettings size={14} />
          <span>设置</span>
          <span className="rail-model-tag">{settings.model.translationModel}</span>
        </button>
        <button type="button" className="icon-btn" title={isDark ? '切换为浅色主题' : '切换为深色主题'} onClick={toggleTheme}>
          {isDark ? <IconSun size={14} /> : <IconMoon size={14} />}
        </button>
      </div>
      {railZoteroOpen && (
        <ZoteroImportModal
          onClose={() => setRailZoteroOpen(false)}
          onImported={() => void useAgentStore.getState().refreshWorkspace()}
        />
      )}
    </aside>
  );
}

/** Antigravity-style Projects -> Conversations tree where each document is a Project folder. */
function DocumentProjectsTree() {
  const currentDoc = useDocumentStore((s) => s.doc);
  const loading = useDocumentStore((s) => s.loading);
  const projects = useAgentStore((s) => s.projects);
  const researchWorkspaces = useAgentStore((s) => s.researchWorkspaces);
  const activeWorkspaceId = useAgentStore((s) => s.activeWorkspaceId);
  const saveResearchWorkspace = useAgentStore((s) => s.saveResearchWorkspace);
  const deleteResearchWorkspace = useAgentStore((s) => s.deleteResearchWorkspace);
  const setActiveWorkspaceId = useAgentStore((s) => s.setActiveWorkspaceId);
  const library = useAgentStore((s) => s.library);
  const activeSessionId = useAgentStore((s) => s.activeSessionId);
  const selectSession = useAgentStore((s) => s.selectSession);
  const createSession = useAgentStore((s) => s.createSession);
  const deleteSession = useAgentStore((s) => s.deleteSession);
  const renameProject = useAgentStore((s) => s.renameProject);
  const updateProjectMeta = useAgentStore((s) => s.updateProjectMeta);
  const removeProject = useAgentStore((s) => s.removeProject);

  const [showFilter, setShowFilter] = useState(false);
  const [filter, setFilter] = useState('');
  const [activeTag, setActiveTag] = useState<string | null>(null);
  const [addOpen, setAddOpen] = useState(false);
  const [addSearch, setAddSearch] = useState('');
  const [menuDocId, setMenuDocId] = useState<string | null>(null);
  const [confirmPurgeDocId, setConfirmPurgeDocId] = useState<string | null>(null);
  const [renamingDocId, setRenamingDocId] = useState<string | null>(null);
  const [renameDraft, setRenameDraft] = useState('');
  const [taggingDocId, setTaggingDocId] = useState<string | null>(null);
  const [tagDraft, setTagDraft] = useState('');
  const [collapsed, setCollapsed] = useState<Record<string, boolean>>({});
  const [collections, setCollections] = useState<WorkspaceCollection[]>([]);
  const [activeCollectionId, setActiveCollectionId] = useState<string | null>(null);
  const [newColOpen, setNewColOpen] = useState(false);
  const [newColName, setNewColName] = useState('');
  const [metaDoc, setMetaDoc] = useState<WorkspaceDocument | null>(null);
  const [zoteroOpen, setZoteroOpen] = useState(false);
  const [wsModalState, setWsModalState] = useState<{ open: boolean; editing: ResearchWorkspace | null }>({
    open: false,
    editing: null,
  });
  const [bibNotice, setBibNotice] = useState<string | null>(null);
  const bibImportRef = useRef<HTMLInputElement>(null);

  const reloadCollections = useCallback(async () => {
    if (!hasEngineApi) return;
    setCollections(await listLibraryCollections());
  }, []);

  useEffect(() => {
    void reloadCollections();
  }, [reloadCollections, projects.length]);

  useEffect(() => {
    if (!addOpen && !menuDocId) return;
    const onDown = (e: MouseEvent) => {
      const target = e.target as HTMLElement | null;
      if (target?.closest('.proj-popover') || target?.closest('.proj-popover-trigger')) return;
      setAddOpen(false);
      setMenuDocId(null);
      setConfirmPurgeDocId(null);
    };
    window.addEventListener('mousedown', onDown);
    return () => window.removeEventListener('mousedown', onDown);
  }, [addOpen, menuDocId]);

  const openDocumentByName = async (fileName: string, preferredSessionId?: string, docId?: string) => {
    setAddOpen(false);
    try {
      if (isWebDevServer) {
        const url = new URL(location.href);
        url.searchParams.set('paper', fileName);
        url.searchParams.delete('page');
        history.replaceState(null, '', url.toString());
      }
      const opened = docId ? await fetchManagedDocPdf(docId, fileName) : await fetchWebPaper(fileName);
      await openFile(opened, false, preferredSessionId);
    } catch (error) {
      useDocumentStore.setState({ loadError: error instanceof Error ? error.message : String(error) });
    }
  };

  const handleSelectSession = async (project: WorkspaceDocument, sessionId: string) => {
    if (useUiStore.getState().workspaceMode === 'reader') {
      useUiStore.getState().set({ agentSheetOpen: true });
    }
    if (currentDoc?.docId === project.docId) {
      await selectSession(sessionId);
      return;
    }
    await openDocumentByName(project.fileName, sessionId, project.docId);
  };

  const handleNewSessionForProject = async (project: WorkspaceDocument) => {
    if (useUiStore.getState().workspaceMode === 'reader') {
      useUiStore.getState().set({ agentSheetOpen: true });
    }
    setCollapsed((prev) => ({ ...prev, [project.docId]: false }));
    const created = await createSession(project.docId, '新对话');
    if (currentDoc?.docId !== project.docId) {
      await openDocumentByName(project.fileName, created?.id, project.docId);
    }
  };

  const allTags = Array.from(
    new Set(projects.flatMap((p) => p.tags ?? []).map((t) => t.trim()).filter(Boolean)),
  ).sort((a, b) => a.localeCompare(b, 'zh-CN'));

  const q = filter.trim().toLowerCase();
  const colFiltered = activeCollectionId
    ? projects.filter((p) => (p.collectionIds ?? []).includes(activeCollectionId))
    : projects;
  const tagFiltered = activeTag
    ? colFiltered.filter((p) => (p.tags ?? []).some((t) => t.toLowerCase() === activeTag.toLowerCase()))
    : colFiltered;
  const visibleProjects = q
    ? tagFiltered
        .map((p) => {
          const docMatches =
            p.title.toLowerCase().includes(q) ||
            p.fileName.toLowerCase().includes(q) ||
            (p.metadata?.authors ?? []).some((a) => a.toLowerCase().includes(q)) ||
            (p.metadata?.doi ?? '').toLowerCase().includes(q) ||
            (p.metadata?.venue ?? '').toLowerCase().includes(q) ||
            (p.tags ?? []).some((t) => t.toLowerCase().includes(q));
          const matchedSessions = p.sessions.filter((s) => s.title.toLowerCase().includes(q));
          if (!docMatches && matchedSessions.length === 0) return null;
          return docMatches ? p : { ...p, sessions: matchedSessions };
        })
        .filter((p): p is WorkspaceDocument => p !== null)
    : tagFiltered;

  const existingFileNames = new Set(projects.map((p) => p.fileName.toLowerCase()));
  const sampleCandidates = library.filter(
    (item) =>
      !existingFileNames.has(item.name.toLowerCase()) &&
      (!addSearch.trim() || item.name.toLowerCase().includes(addSearch.trim().toLowerCase())),
  );

  return (
    <div className="proj-tree">
      <div className="proj-head">
        <span className="proj-head-label">文档项目</span>
        <div className="proj-head-actions">
          <button
            type="button"
            className={`icon-btn tiny${showFilter ? ' active' : ''}`}
            title="筛选文档与会话"
            onClick={() => {
              setShowFilter((v) => !v);
              if (showFilter) setFilter('');
            }}
          >
            <IconFilter size={13} />
          </button>
          <button
            type="button"
            className={`icon-btn tiny proj-popover-trigger${addOpen ? ' active' : ''}`}
            title="导入 PDF / Zotero / BibTeX"
            onClick={() => {
              setAddOpen((v) => !v);
              setMenuDocId(null);
            }}
          >
            <IconFolderPlus size={14} />
          </button>
        </div>

        <input
          ref={bibImportRef}
          type="file"
          accept=".bib,.ris,.txt"
          style={{ display: 'none' }}
          onChange={async (e) => {
            const file = e.target.files?.[0];
            e.target.value = '';
            if (!file) return;
            try {
              const text = await file.text();
              const fmt = file.name.toLowerCase().endsWith('.ris') ? 'ris' : 'bib';
              const res = await importCitationsText(text, fmt);
              useAgentStore.setState({ projects: res.projects });
              setBibNotice(`已解析 ${res.parsed} 条引用，自动补全 ${res.matched} 篇文献元数据`);
              setTimeout(() => setBibNotice(null), 4000);
            } catch (err) {
              setBibNotice(err instanceof Error ? err.message : String(err));
            }
          }}
        />

        {addOpen && (
          <div className="proj-popover add-doc-popover">
            <button
              type="button"
              className="proj-popover-item primary"
              onClick={() => {
                setAddOpen(false);
                void openPdf();
              }}
            >
              <IconUpload size={13} /> 导入本地 PDF / 芯片手册…
            </button>
            {hasEngineApi && (
              <>
                <button
                  type="button"
                  className="proj-popover-item"
                  onClick={() => {
                    setAddOpen(false);
                    setZoteroOpen(true);
                  }}
                >
                  从本机 Zotero 文献库导入…
                </button>
                <button
                  type="button"
                  className="proj-popover-item"
                  onClick={() => {
                    setAddOpen(false);
                    bibImportRef.current?.click();
                  }}
                >
                  导入 BibTeX / RIS 补全元数据…
                </button>
                <a
                  className="proj-popover-item"
                  style={{ textDecoration: 'none' }}
                  href={exportCitationsUrl('bib', activeCollectionId ? { collectionId: activeCollectionId } : {})}
                  download
                  onClick={() => setAddOpen(false)}
                >
                  导出当前列表为 BibTeX (.bib)
                </a>
                <a
                  className="proj-popover-item"
                  style={{ textDecoration: 'none' }}
                  href={exportCitationsUrl('ris', activeCollectionId ? { collectionId: activeCollectionId } : {})}
                  download
                  onClick={() => setAddOpen(false)}
                >
                  导出当前列表为 RIS (.ris)
                </a>
              </>
            )}
            {library.length > 0 && (
              <>
                <div className="proj-popover-sep" />
                <div className="proj-popover-sub">从参考论文库加入</div>
                <input
                  className="rail-filter"
                  placeholder="搜索参考论文…"
                  value={addSearch}
                  onChange={(e) => setAddSearch(e.target.value)}
                  autoFocus
                />
                <div className="proj-popover-list">
                  {sampleCandidates.length === 0 ? (
                    <span className="proj-empty-small">没有更多可加入的示例文档</span>
                  ) : (
                    sampleCandidates.slice(0, 15).map((item) => (
                      <button
                        key={item.name}
                        type="button"
                        className="proj-popover-item"
                        title={item.name}
                        onClick={() => void openDocumentByName(item.name)}
                      >
                        <IconFile size={12} />
                        <span>{prettyDocName(item.name)}</span>
                      </button>
                    ))
                  )}
                </div>
              </>
            )}
          </div>
        )}
      </div>

      {showFilter && (
        <input
          className="rail-filter proj-filter-input"
          placeholder="筛选文档名、标签或会话标题…"
          value={filter}
          onChange={(e) => setFilter(e.target.value)}
          autoFocus
        />
      )}

      {bibNotice && (
        <p className="muted small" style={{ margin: '2px 4px 6px', color: 'var(--accent)' }}>
          {bibNotice}
        </p>
      )}

      {hasEngineApi && (
        <div style={{ display: 'flex', flexDirection: 'column', gap: 4, padding: '2px 2px 6px' }}>
          <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', padding: '0 2px' }}>
            <span className="muted small" style={{ fontWeight: 600 }}>多论文研究专题</span>
            <button
              type="button"
              className="link-btn"
              style={{ fontSize: 11 }}
              onClick={() => setWsModalState({ open: true, editing: null })}
            >
              + 新建专题
            </button>
          </div>
          {researchWorkspaces.length > 0 && (
            <div style={{ display: 'flex', flexWrap: 'wrap', gap: 4, alignItems: 'center' }}>
              {researchWorkspaces.map((ws) => {
                const isOn = activeWorkspaceId === ws.id;
                return (
                  <span key={ws.id} style={{ display: 'inline-flex', alignItems: 'center', gap: 2 }}>
                    <button
                      type="button"
                      className={`cmd-search-mode${isOn ? ' on' : ''}`}
                      style={{ fontSize: 11, padding: '2px 7px' }}
                      title={ws.researchQuestion || `${ws.title}（${ws.docIds.length} 篇文献）`}
                      onClick={async () => {
                        if (isOn) {
                          setActiveWorkspaceId(null);
                          return;
                        }
                        setActiveWorkspaceId(ws.id);
                        useUiStore.getState().set({ workspaceMode: 'split', agentSheetOpen: true });
                        const firstMember = projects.find((p) => ws.docIds.includes(p.docId));
                        if (firstMember && currentDoc?.docId !== firstMember.docId) {
                          await openDocumentByName(firstMember.fileName, undefined, firstMember.docId);
                        }
                      }}
                    >
                      {ws.title} ({ws.docIds.length})
                    </button>
                    {isOn && (
                      <>
                        <button
                          type="button"
                          className="link-btn"
                          style={{ fontSize: 10.5 }}
                          onClick={() => setWsModalState({ open: true, editing: ws })}
                        >
                          编辑
                        </button>
                        <button
                          type="button"
                          className="icon-btn tiny"
                          title={`删除专题「${ws.title}」`}
                          onClick={() => void deleteResearchWorkspace(ws.id)}
                        >
                          <IconTrash size={10} />
                        </button>
                      </>
                    )}
                  </span>
                );
              })}
            </div>
          )}
        </div>
      )}

      {hasEngineApi && (
        <div style={{ display: 'flex', flexDirection: 'column', gap: 4, padding: '2px 2px 6px' }}>
          <div style={{ display: 'flex', flexWrap: 'wrap', gap: 4, alignItems: 'center' }} role="tablist" aria-label="按合集筛选">
            <button
              type="button"
              className={`cmd-search-mode${activeCollectionId === null ? ' on' : ''}`}
              style={{ fontSize: 11, padding: '2px 7px' }}
              onClick={() => setActiveCollectionId(null)}
            >
              全部文献 ({projects.length})
            </button>
            {collections.map((col) => (
              <span key={col.id} style={{ display: 'inline-flex', alignItems: 'center', gap: 2 }}>
                <button
                  type="button"
                  className={`cmd-search-mode${activeCollectionId === col.id ? ' on' : ''}`}
                  style={{ fontSize: 11, padding: '2px 7px' }}
                  onClick={() => setActiveCollectionId(activeCollectionId === col.id ? null : col.id)}
                >
                  {col.name} ({col.docCount})
                </button>
                {activeCollectionId === col.id && (
                  <button
                    type="button"
                    className="icon-btn tiny"
                    title={`删除合集「${col.name}」`}
                    onClick={async () => {
                      const res = await deleteLibraryCollection(col.id);
                      setCollections(res.collections);
                      useAgentStore.setState({ projects: res.projects });
                      setActiveCollectionId(null);
                    }}
                  >
                    <IconTrash size={10} />
                  </button>
                )}
              </span>
            ))}
            <button
              type="button"
              className="link-btn"
              style={{ fontSize: 11 }}
              onClick={() => setNewColOpen((v) => !v)}
            >
              + 合集
            </button>
          </div>
          {newColOpen && (
            <form
              style={{ display: 'flex', gap: 4 }}
              onSubmit={async (e) => {
                e.preventDefault();
                if (!newColName.trim()) return;
                const res = await saveLibraryCollection({ name: newColName.trim() });
                setCollections(res.collections);
                setNewColName('');
                setNewColOpen(false);
              }}
            >
              <input
                className="rail-filter"
                style={{ flex: 1, margin: 0 }}
                placeholder="新合集名称（如 芯片手册 / 精读论文）"
                value={newColName}
                onChange={(e) => setNewColName(e.target.value)}
                autoFocus
              />
              <button type="submit" className="btn primary" style={{ fontSize: 11, padding: '2px 8px' }}>
                创建
              </button>
            </form>
          )}
        </div>
      )}

      {allTags.length > 0 && (
        <div
          style={{
            display: 'flex',
            flexWrap: 'wrap',
            gap: 4,
            padding: '2px 2px 6px',
          }}
          role="tablist"
          aria-label="按标签筛选"
        >
          <button
            type="button"
            className={`cmd-search-mode${activeTag === null ? ' on' : ''}`}
            style={{ fontSize: 11, padding: '2px 7px' }}
            onClick={() => setActiveTag(null)}
          >
            全部
          </button>
          {allTags.map((tag) => (
            <button
              key={tag}
              type="button"
              className={`cmd-search-mode${activeTag === tag ? ' on' : ''}`}
              style={{ fontSize: 11, padding: '2px 7px' }}
              onClick={() => setActiveTag(activeTag === tag ? null : tag)}
            >
              #{tag}
            </button>
          ))}
        </div>
      )}

      {visibleProjects.length === 0 ? (
        <div className="proj-zero">
          <p>{q ? '没有匹配的文档或会话' : '还没有打开过的文档项目'}</p>
          {!q && (
            <div className="proj-zero-actions">
              <button type="button" className="btn primary" onClick={() => void openPdf()}>
                <IconUpload size={13} /> 导入 PDF
              </button>
              {isWebDevServer && library.slice(0, 3).map((item) => (
                <button
                  key={item.name}
                  type="button"
                  className="btn"
                  disabled={loading}
                  onClick={() => void openDocumentByName(item.name)}
                >
                  {prettyDocName(item.name)}
                </button>
              ))}
            </div>
          )}
        </div>
      ) : (
        <div className="proj-groups">
          {visibleProjects.map((project) => {
            const isDocActive = currentDoc?.docId === project.docId;
            const isCollapsed = !!collapsed[project.docId] && !q;
            const isRenaming = renamingDocId === project.docId;
            const menuOpen = menuDocId === project.docId;
            const displayTitle = project.title || prettyDocName(project.fileName);

            return (
              <section key={project.docId} className={`proj-group${isDocActive ? ' current-doc' : ''}`}>
                <div className={`proj-row${menuOpen ? ' menu-open' : ''}`}>
                  <button
                    type="button"
                    className="proj-folder-btn"
                    title={isCollapsed ? '展开会话' : '收起会话'}
                    onClick={() => setCollapsed((prev) => ({ ...prev, [project.docId]: !prev[project.docId] }))}
                  >
                    <IconFolder size={14} />
                  </button>

                  {isRenaming ? (
                    <form
                      className="proj-rename-form"
                      onSubmit={(e) => {
                        e.preventDefault();
                        if (renameDraft.trim()) void renameProject(project.docId, renameDraft.trim());
                        setRenamingDocId(null);
                      }}
                    >
                      <input
                        className="proj-rename-input"
                        value={renameDraft}
                        onChange={(e) => setRenameDraft(e.target.value)}
                        onBlur={() => setRenamingDocId(null)}
                        onKeyDown={(e) => e.key === 'Escape' && setRenamingDocId(null)}
                        autoFocus
                      />
                    </form>
                  ) : taggingDocId === project.docId ? (
                    <form
                      className="proj-rename-form"
                      onSubmit={(e) => {
                        e.preventDefault();
                        const nextTags = tagDraft
                          .split(/[,，、;；]/)
                          .map((s) => s.trim())
                          .filter(Boolean);
                        void updateProjectMeta(project.docId, { tags: nextTags });
                        setTaggingDocId(null);
                      }}
                    >
                      <input
                        className="proj-rename-input"
                        placeholder="逗号分隔标签，如 芯片, STM32"
                        value={tagDraft}
                        onChange={(e) => setTagDraft(e.target.value)}
                        onBlur={() => setTaggingDocId(null)}
                        onKeyDown={(e) => e.key === 'Escape' && setTaggingDocId(null)}
                        autoFocus
                      />
                    </form>
                  ) : (
                    <button
                      type="button"
                      className="proj-title-btn"
                      disabled={loading}
                      title={`${displayTitle}（${project.pageCount} 页${(project.lastPage ?? 0) > 0 ? ` · 上次读至 p.${(project.lastPage ?? 0) + 1}` : ''}）`}
                      onClick={() => {
                        if (isDocActive) {
                          setCollapsed((prev) => ({ ...prev, [project.docId]: !prev[project.docId] }));
                        } else {
                          void openDocumentByName(project.fileName, project.sessions[0]?.id, project.docId);
                        }
                      }}
                    >
                      <span>
                        {project.pinned ? '📌 ' : ''}
                        {displayTitle}
                      </span>
                      {(project.lastPage ?? 0) > 0 && project.pageCount > 0 && (
                        <span className="muted" style={{ fontSize: 10.5, marginLeft: 5, flexShrink: 0 }}>
                          p.{(project.lastPage ?? 0) + 1}/{project.pageCount}
                        </span>
                      )}
                    </button>
                  )}

                  <div className="proj-row-actions">
                    <button
                      type="button"
                      className="icon-btn tiny proj-popover-trigger"
                      title="文档选项"
                      onClick={(e) => {
                        e.stopPropagation();
                        setMenuDocId(menuOpen ? null : project.docId);
                        setAddOpen(false);
                      }}
                    >
                      <IconMore size={13} />
                    </button>
                    <button
                      type="button"
                      className="icon-btn tiny"
                      title={`在《${displayTitle}》下新建会话`}
                      onClick={(e) => {
                        e.stopPropagation();
                        void handleNewSessionForProject(project);
                      }}
                    >
                      <IconPlus size={13} />
                    </button>
                  </div>

                  {menuOpen && (
                    <div className="proj-popover doc-menu-popover">
                      <button
                        type="button"
                        className="proj-popover-item"
                        onClick={() => {
                          setMenuDocId(null);
                          setConfirmPurgeDocId(null);
                          void updateProjectMeta(project.docId, { pinned: !project.pinned });
                        }}
                      >
                        {project.pinned ? '取消置顶' : '置顶文档'}
                      </button>
                      <button
                        type="button"
                        className="proj-popover-item"
                        onClick={() => {
                          setMenuDocId(null);
                          setConfirmPurgeDocId(null);
                          setTaggingDocId(project.docId);
                          setTagDraft((project.tags ?? []).join(', '));
                        }}
                      >
                        编辑标签…
                      </button>
                      <button
                        type="button"
                        className="proj-popover-item"
                        onClick={() => {
                          setMenuDocId(null);
                          setConfirmPurgeDocId(null);
                          setRenamingDocId(project.docId);
                          setRenameDraft(displayTitle);
                        }}
                      >
                        重命名显示名
                      </button>
                      <button
                        type="button"
                        className="proj-popover-item"
                        onClick={() => {
                          setMenuDocId(null);
                          setConfirmPurgeDocId(null);
                          void handleNewSessionForProject(project);
                        }}
                      >
                        新建会话
                      </button>
                      {hasEngineApi && (
                        <>
                          <button
                            type="button"
                            className="proj-popover-item"
                            onClick={() => {
                              setMenuDocId(null);
                              setConfirmPurgeDocId(null);
                              setMetaDoc(project);
                            }}
                          >
                            学术元数据 / DOI 补全…
                          </button>
                          <a
                            className="proj-popover-item"
                            style={{ textDecoration: 'none' }}
                            href={exportCitationsUrl('bib', { docId: project.docId })}
                            download
                            onClick={() => {
                              setMenuDocId(null);
                              setConfirmPurgeDocId(null);
                            }}
                          >
                            导出 BibTeX (.bib)
                          </a>
                          <button
                            type="button"
                            className="proj-popover-item"
                            onClick={() => {
                              setMenuDocId(null);
                              setConfirmPurgeDocId(null);
                              void exportDocumentPdf({ docId: project.docId, title: displayTitle, mode: 'target', onlyTranslated: true });
                            }}
                          >
                            导出中文译文 PDF
                          </button>
                          <button
                            type="button"
                            className="proj-popover-item"
                            onClick={() => {
                              setMenuDocId(null);
                              setConfirmPurgeDocId(null);
                              void exportDocumentPdf({ docId: project.docId, title: displayTitle, mode: 'bilingual', onlyTranslated: true });
                            }}
                          >
                            导出双语对照 PDF
                          </button>
                          <button
                            type="button"
                            className="proj-popover-item"
                            onClick={() => {
                              setMenuDocId(null);
                              setConfirmPurgeDocId(null);
                              const a = document.createElement('a');
                              a.href = exportManagedDocUrl(project.docId);
                              a.download = '';
                              a.click();
                            }}
                          >
                            导出知识包 (.md)
                          </button>
                        </>
                      )}
                      <div className="proj-popover-sep" />
                      <button
                        type="button"
                        className="proj-popover-item"
                        onClick={() => {
                          setMenuDocId(null);
                          setConfirmPurgeDocId(null);
                          void removeProject(project.docId, false);
                        }}
                      >
                        仅移出列表
                      </button>
                      {confirmPurgeDocId === project.docId ? (
                        <button
                          type="button"
                          className="proj-popover-item danger"
                          onClick={() => {
                            setMenuDocId(null);
                            setConfirmPurgeDocId(null);
                            void removeProject(project.docId, true);
                          }}
                        >
                          确认彻底删除文件夹？
                        </button>
                      ) : (
                        <button
                          type="button"
                          className="proj-popover-item danger"
                          onClick={() => setConfirmPurgeDocId(project.docId)}
                        >
                          彻底删除（释放空间）
                        </button>
                      )}
                    </div>
                  )}
                </div>

                {!isCollapsed && (
                  <div className="proj-sessions">
                    {project.sessions.length === 0 ? (
                      <div className="proj-no-sessions">暂无会话</div>
                    ) : (
                      project.sessions.map((s) => {
                        const active = isDocActive && s.id === activeSessionId;
                        return (
                          <div key={s.id} className={`proj-session${active ? ' active' : ''}`}>
                            <button
                              type="button"
                              className="proj-session-btn"
                              title={s.title}
                              onClick={() => void handleSelectSession(project, s.id)}
                            >
                              <span className="proj-session-title">{s.title}</span>
                              <span className="proj-session-time">{relativeTime(s.updatedAt)}</span>
                            </button>
                            <button
                              type="button"
                              className="proj-session-del"
                              title="删除会话"
                              onClick={(e) => {
                                e.stopPropagation();
                                void deleteSession(s.id);
                              }}
                            >
                              <IconTrash size={11} />
                            </button>
                          </div>
                        );
                      })
                    )}
                  </div>
                )}
              </section>
            );
          })}
        </div>
      )}
      {metaDoc && (
        <DocMetadataModal
          doc={projects.find((p) => p.docId === metaDoc.docId) ?? metaDoc}
          collections={collections}
          onClose={() => {
            setMetaDoc(null);
            void reloadCollections();
          }}
        />
      )}
      {zoteroOpen && (
        <ZoteroImportModal
          onClose={() => setZoteroOpen(false)}
          onImported={() => void reloadCollections()}
        />
      )}
      {wsModalState.open && (
        <ResearchWorkspaceModal
          existing={wsModalState.editing}
          projects={projects}
          initialDocIds={
            activeCollectionId
              ? projects.filter((p) => (p.collectionIds ?? []).includes(activeCollectionId)).map((p) => p.docId)
              : undefined
          }
          onSave={async (input) => {
            const saved = await saveResearchWorkspace(input);
            if (saved) {
              useUiStore.getState().set({ workspaceMode: 'split', agentSheetOpen: true });
              const firstMember = projects.find((p) => saved.docIds.includes(p.docId));
              if (firstMember && currentDoc?.docId !== firstMember.docId) {
                await openDocumentByName(firstMember.fileName, undefined, firstMember.docId);
              }
            }
          }}
          onClose={() => setWsModalState({ open: false, editing: null })}
        />
      )}
    </div>
  );
}

function Outline() {
  const outline = useDocumentStore((s) => s.outline);
  const analyzed = useDocumentStore((s) => s.analyzed);
  const doc = useDocumentStore((s) => s.doc);
  const translations = useDocumentStore((s) => s.translations);
  const currentPage = useUiStore((s) => s.currentPage);
  const [filter, setFilter] = useState('');

  if (!doc) return <p className="panel-empty">请先打开文档</p>;
  if (outline.length === 0) {
    return <p className="panel-empty">{analyzed ? '未识别到章节书签' : '正在读取章节目录…'}</p>;
  }

  const q = filter.trim().toLowerCase();
  const visible = q ? outline.filter((e) => e.title.toLowerCase().includes(q)) : outline;
  const current = outline.reduce((best, e, i) => (e.pageIndex <= currentPage ? i : best), 0);

  return (
    <div className="outline-wrap">
      {outline.length > 12 && (
        <input
          className="rail-filter"
          placeholder={`筛选 ${outline.length} 条目录…`}
          value={filter}
          onChange={(e) => setFilter(e.target.value)}
        />
      )}
      <ul className="outline">
        {visible.map((entry, idx) => {
          const translated = translations[entry.nodeId];
          const zh =
            translated?.state === 'committed'
              ? translated.segments.map((s) => s.inlines.map((x) => ('text' in x ? x.text : x.display)).join('')).join('')
              : null;
          const isCurrent = !q && idx === current;
          return (
            <li key={`${entry.nodeId}-${idx}`} className={`lvl-${Math.min(entry.level, 3)}${isCurrent ? ' current' : ''}`}>
              <button type="button" onClick={() => goto(entry.nodeId)} title={entry.title}>
                <span className="ol-title">{zh ?? entry.title}</span>
                {zh && <span className="ol-sub">{entry.title}</span>}
                <span className="ol-page">{entry.pageIndex + 1}</span>
              </button>
            </li>
          );
        })}
      </ul>
    </div>
  );
}

const Thumb = memo(function Thumb({
  index,
  width,
  height,
  current,
  top,
}: {
  index: number;
  width: number;
  height: number;
  current: boolean;
  top: number;
}) {
  const scale = THUMB_WIDTH / Math.max(1, width);
  return (
    <button
      type="button"
      className={`thumb virtual${current ? ' current' : ''}`}
      style={{ top }}
      onClick={() => gotoPage(index)}
    >
      <div className="thumb-page" style={{ width: THUMB_WIDTH, height: Math.round(height * scale) }}>
        <PdfRegion pageIndex={index} cssScale={scale} pixelScale={scale} lazy />
      </div>
      <span>第 {index + 1} 页</span>
    </button>
  );
});

/** Virtualized thumbnail list: handles 2,000-page chip datasheets with ~10 DOM nodes. */
function VirtualizedThumbnails() {
  const pages = useDocumentStore((s) => s.pages);
  const currentPage = useUiStore((s) => s.currentPage);
  const scrollRef = useRef<HTMLDivElement>(null);
  const [range, setRange] = useState<[number, number]>(() => [0, Math.min(pages.length, 12)]);

  const rowHeight = pages[0] ? Math.round((pages[0].height * THUMB_WIDTH) / Math.max(1, pages[0].width)) + 34 + THUMB_ROW_GAP : 240;
  const totalHeight = Math.max(0, pages.length * rowHeight + 24);

  useEffect(() => {
    const el = scrollRef.current;
    if (!el) return;
    const update = () => {
      const start = Math.max(0, Math.min(pages.length, Math.floor(el.scrollTop / rowHeight) - 3));
      const visibleCount = Math.ceil((el.clientHeight || 600) / rowHeight) + 6;
      const end = Math.min(pages.length, start + visibleCount);
      setRange((prev) => (prev[0] === start && prev[1] === end ? prev : [start, end]));
    };
    update();
    el.addEventListener('scroll', update, { passive: true });
    return () => el.removeEventListener('scroll', update);
  }, [pages.length, rowHeight]);

  if (pages.length === 0) return <p className="panel-empty">暂无页面</p>;

  const start = Math.max(0, Math.min(range[0], pages.length));
  const end = Math.max(start, Math.min(range[1], pages.length));
  const items = [];
  for (let i = start; i < end; i++) {
    const p = pages[i];
    if (!p) continue;
    items.push(
      <Thumb key={p.index} index={p.index} width={p.width} height={p.height} current={p.index === currentPage} top={12 + i * rowHeight} />,
    );
  }

  return (
    <div className="thumbs-scroller" ref={scrollRef}>
      <div className="thumbs-virtual" style={{ height: totalHeight }}>
        {items}
      </div>
    </div>
  );
}
