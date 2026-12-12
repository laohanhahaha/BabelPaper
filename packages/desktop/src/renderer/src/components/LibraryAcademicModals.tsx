import { useEffect, useRef, useState } from 'react';
import type {
  LocalFolderInspectResult,
  WorkspaceCollection,
  WorkspaceDocument,
  ZoteroInspectResult,
} from '@babelpaper/engine';
import {
  babel,
  detectLocalZoteroDirs,
  enrichWorkspaceDocMetadata,
  exportCitationsUrl,
  importCitationsText,
  importLocalFolder,
  importLocalZotero,
  inspectLocalFolder,
  inspectLocalZotero,
  updateWorkspaceDocMeta,
} from '../platform';
import { useAgentStore } from '../store/agentStore';
import { Modal } from './Modal';
import { IconDownload, IconSparkle } from './icons';

/**
 * Academic metadata editor & DOI/arXiv auto-enrichment modal for a Managed Library document.
 */
export function DocMetadataModal({
  doc,
  collections,
  onClose,
}: {
  doc: WorkspaceDocument;
  collections: WorkspaceCollection[];
  onClose: () => void;
}) {
  const [title, setTitle] = useState(doc.title);
  const [authors, setAuthors] = useState((doc.metadata?.authors ?? []).join(', '));
  const [year, setYear] = useState(doc.metadata?.year ? String(doc.metadata.year) : '');
  const [venue, setVenue] = useState(doc.metadata?.venue ?? '');
  const [doi, setDoi] = useState(doc.metadata?.doi ?? '');
  const [arxivId, setArxivId] = useState(doc.metadata?.arxivId ?? '');
  const [citationKey, setCitationKey] = useState(doc.metadata?.citationKey ?? '');
  const [abstractText, setAbstractText] = useState(doc.metadata?.abstract ?? '');
  const [selectedCols, setSelectedCols] = useState<string[]>(doc.collectionIds ?? []);
  const [busy, setBusy] = useState(false);
  const [enriching, setEnriching] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const toggleCol = (id: string) => {
    setSelectedCols((prev) => (prev.includes(id) ? prev.filter((c) => c !== id) : [...prev, id]));
  };

  const handleEnrich = async () => {
    setEnriching(true);
    setError(null);
    setNotice(null);
    try {
      const res = await enrichWorkspaceDocMetadata(doc.docId, {
        doi: doi.trim() || undefined,
        arxivId: arxivId.trim() || undefined,
        title: title.trim() || undefined,
      });
      if (res.projects.length > 0) useAgentStore.setState({ projects: res.projects });
      const updated = res.document;
      if (updated) {
        setTitle(updated.title);
        setAuthors((updated.metadata?.authors ?? []).join(', '));
        setYear(updated.metadata?.year ? String(updated.metadata.year) : '');
        setVenue(updated.metadata?.venue ?? '');
        setDoi(updated.metadata?.doi ?? '');
        setArxivId(updated.metadata?.arxivId ?? '');
        setCitationKey(updated.metadata?.citationKey ?? '');
        setAbstractText(updated.metadata?.abstract ?? '');
        setNotice('已通过 Crossref / arXiv / OpenAlex 自动补全文献元数据并保存');
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setEnriching(false);
    }
  };

  const handleSave = async (e: React.FormEvent) => {
    e.preventDefault();
    setBusy(true);
    setError(null);
    try {
      const parsedYear = year.trim() ? Number(year.trim()) : undefined;
      const authorList = authors
        .split(/[,;，；\n]+/)
        .map((a) => a.trim())
        .filter(Boolean);
      const projects = await updateWorkspaceDocMeta(doc.docId, {
        title: title.trim() || doc.title,
        collectionIds: selectedCols,
        metadata: {
          authors: authorList.length > 0 ? authorList : undefined,
          year: parsedYear && Number.isInteger(parsedYear) ? parsedYear : undefined,
          venue: venue.trim() || undefined,
          doi: doi.trim() || undefined,
          arxivId: arxivId.trim() || undefined,
          citationKey: citationKey.trim() || undefined,
          abstract: abstractText.trim() || undefined,
        },
      });
      if (projects.length > 0) useAgentStore.setState({ projects });
      onClose();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  return (
    <Modal title="学术文献元数据与引用" onClose={onClose} width={560}>
      <form onSubmit={(e) => void handleSave(e)} style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
          <button type="button" className="btn" disabled={enriching || busy} onClick={() => void handleEnrich()}>
            <IconSparkle size={12} /> {enriching ? '正在联网识别 DOI/arXiv…' : '自动识别并补全元数据'}
          </button>
          <div style={{ display: 'flex', gap: 6 }}>
            <a className="btn ghost" style={{ textDecoration: 'none' }} href={exportCitationsUrl('bib', { docId: doc.docId })} download>
              <IconDownload size={12} /> BibTeX
            </a>
            <a className="btn ghost" style={{ textDecoration: 'none' }} href={exportCitationsUrl('ris', { docId: doc.docId })} download>
              <IconDownload size={12} /> RIS
            </a>
          </div>
        </div>

        <label className="small" style={{ display: 'flex', flexDirection: 'column', gap: 4 }}>
          <span>标题</span>
          <input className="st-input" value={title} onChange={(e) => setTitle(e.target.value)} required />
        </label>

        <label className="small" style={{ display: 'flex', flexDirection: 'column', gap: 4 }}>
          <span>作者（逗号分隔）</span>
          <input className="st-input" placeholder="Ashish Vaswani, Noam Shazeer, ..." value={authors} onChange={(e) => setAuthors(e.target.value)} />
        </label>

        <div style={{ display: 'grid', gridTemplateColumns: '100px 1fr 1fr', gap: 8 }}>
          <label className="small" style={{ display: 'flex', flexDirection: 'column', gap: 4 }}>
            <span>年份</span>
            <input className="st-input" type="number" placeholder="2024" value={year} onChange={(e) => setYear(e.target.value)} />
          </label>
          <label className="small" style={{ display: 'flex', flexDirection: 'column', gap: 4 }}>
            <span>期刊 / 会议</span>
            <input className="st-input" placeholder="NeurIPS / CVPR / IEEE" value={venue} onChange={(e) => setVenue(e.target.value)} />
          </label>
          <label className="small" style={{ display: 'flex', flexDirection: 'column', gap: 4 }}>
            <span>BibTeX Cite Key</span>
            <input className="st-input" placeholder="vaswani2017attention" value={citationKey} onChange={(e) => setCitationKey(e.target.value)} />
          </label>
        </div>

        <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 8 }}>
          <label className="small" style={{ display: 'flex', flexDirection: 'column', gap: 4 }}>
            <span>DOI</span>
            <input className="st-input" placeholder="10.48550/arXiv.1706.03762" value={doi} onChange={(e) => setDoi(e.target.value)} />
          </label>
          <label className="small" style={{ display: 'flex', flexDirection: 'column', gap: 4 }}>
            <span>arXiv ID</span>
            <input className="st-input" placeholder="1706.03762" value={arxivId} onChange={(e) => setArxivId(e.target.value)} />
          </label>
        </div>

        {collections.length > 0 && (
          <div className="small" style={{ display: 'flex', flexDirection: 'column', gap: 4 }}>
            <span>所属文献合集</span>
            <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6 }}>
              {collections.map((c) => (
                <label key={c.id} style={{ display: 'inline-flex', alignItems: 'center', gap: 4, fontSize: 12 }}>
                  <input type="checkbox" checked={selectedCols.includes(c.id)} onChange={() => toggleCol(c.id)} />
                  <span>{c.name}</span>
                </label>
              ))}
            </div>
          </div>
        )}

        <label className="small" style={{ display: 'flex', flexDirection: 'column', gap: 4 }}>
          <span>摘要（可选）</span>
          <textarea className="st-input" rows={3} value={abstractText} onChange={(e) => setAbstractText(e.target.value)} />
        </label>

        {notice && <p className="muted small" style={{ margin: 0, color: 'var(--accent)' }}>{notice}</p>}
        {error && <p role="alert" className="memory-error" style={{ margin: 0 }}>{error}</p>}

        <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 8, marginTop: 4 }}>
          <button type="button" className="btn" onClick={onClose}>取消</button>
          <button type="submit" className="btn primary" disabled={busy}>
            {busy ? '保存中…' : '保存元数据'}
          </button>
        </div>
      </form>
    </Modal>
  );
}

export type ExternalImportTab = 'zotero' | 'citation' | 'folder';

/**
 * Unified external literature library importer wizard supporting:
 * - Local Zotero (lock-safe read-only `zotero.sqlite` snapshot)
 * - BibTeX / RIS / EndNote XML (EndNote, Mendeley, JabRef, NoteExpress, Papers, Citavi, Zotero BBT)
 * - Local PDF folder batch scan (EndNote `.Data/PDF`, Calibre, Mendeley folders, user paper directories)
 */
export function ExternalLibraryImportModal({
  initialTab = 'zotero',
  onClose,
  onImported,
}: {
  initialTab?: ExternalImportTab;
  onClose: () => void;
  onImported: () => void;
}) {
  const [tab, setTab] = useState<ExternalImportTab>(initialTab);

  // ---- Zotero tab state
  const [detectedDirs, setDetectedDirs] = useState<string[]>([]);
  const [zoteroDir, setZoteroDir] = useState('');
  const [inspectingZotero, setInspectingZotero] = useState(false);
  const [zoteroInspected, setZoteroInspected] = useState<ZoteroInspectResult | null>(null);
  const [selectedZoteroCol, setSelectedZoteroCol] = useState<string>('');
  const [selectedZoteroKeys, setSelectedZoteroKeys] = useState<Set<string>>(new Set());
  const [preserveZoteroCols, setPreserveZoteroCols] = useState(true);
  const [importingZotero, setImportingZotero] = useState(false);
  const [zoteroSummary, setZoteroSummary] = useState<string | null>(null);
  const [zoteroError, setZoteroError] = useState<string | null>(null);

  // ---- Citation file (BibTeX / RIS / EndNote XML) tab state
  const citFileRef = useRef<HTMLInputElement>(null);
  const [citFileName, setCitFileName] = useState<string>('');
  const [citContent, setCitContent] = useState<string>('');
  const [citFormat, setCitFormat] = useState<'bib' | 'ris' | 'xml' | undefined>(undefined);
  const [citPdfBaseDir, setCitPdfBaseDir] = useState<string>('');
  const [citImportPdfs, setCitImportPdfs] = useState<boolean>(true);
  const [citCollectionName, setCitCollectionName] = useState<string>('');
  const [importingCit, setImportingCit] = useState(false);
  const [citSummary, setCitSummary] = useState<string | null>(null);
  const [citError, setCitError] = useState<string | null>(null);

  // ---- Local folder tab state
  const [folderDir, setFolderDir] = useState('');
  const [inspectingFolder, setInspectingFolder] = useState(false);
  const [folderInspected, setFolderInspected] = useState<LocalFolderInspectResult | null>(null);
  const [selectedSubfolder, setSelectedSubfolder] = useState<string>('');
  const [selectedFolderRels, setSelectedFolderRels] = useState<Set<string>>(new Set());
  const [preserveSubfolders, setPreserveSubfolders] = useState(true);
  const [enrichSiblingCit, setEnrichSiblingCit] = useState(true);
  const [folderColName, setFolderColName] = useState('');
  const [importingFolder, setImportingFolder] = useState(false);
  const [folderSummary, setFolderSummary] = useState<string | null>(null);
  const [folderError, setFolderError] = useState<string | null>(null);

  useEffect(() => {
    void detectLocalZoteroDirs().then((dirs) => {
      setDetectedDirs(dirs);
      if (dirs[0]) setZoteroDir(dirs[0]);
    });
  }, []);

  const pickAnyDir = async (title: string): Promise<string | null> => {
    if (babel.pickDirectory) return babel.pickDirectory(title);
    if (babel.pickZoteroDirectory) return babel.pickZoteroDirectory();
    return null;
  };

  // ---- Zotero handlers
  const handleInspectZotero = async (dirToScan = zoteroDir) => {
    const clean = dirToScan.trim();
    if (!clean) return;
    setInspectingZotero(true);
    setZoteroError(null);
    setZoteroSummary(null);
    try {
      const res = await inspectLocalZotero(clean);
      setZoteroInspected(res);
      setSelectedZoteroCol('');
      setSelectedZoteroKeys(new Set(res.pdfItems.map((i) => i.itemKey)));
    } catch (err) {
      setZoteroInspected(null);
      setZoteroError(err instanceof Error ? err.message : String(err));
    } finally {
      setInspectingZotero(false);
    }
  };

  const visibleZoteroItems = (zoteroInspected?.pdfItems ?? []).filter(
    (it) => !selectedZoteroCol || it.collectionKeys.includes(selectedZoteroCol),
  );

  const handleImportZotero = async () => {
    if (!zoteroInspected) return;
    const keys = visibleZoteroItems.filter((it) => selectedZoteroKeys.has(it.itemKey)).map((it) => it.itemKey);
    if (keys.length === 0) return;
    setImportingZotero(true);
    setZoteroError(null);
    try {
      const res = await importLocalZotero({
        zoteroDir: zoteroInspected.zoteroDir,
        itemKeys: keys,
        preserveCollections: preserveZoteroCols,
      });
      useAgentStore.setState({ projects: res.projects });
      onImported();
      setZoteroSummary(
        `导入完成：新增 ${res.imported} 篇、SHA-256 去重复用 ${res.deduplicated} 篇${res.collectionsCreated ? `、同步创建 ${res.collectionsCreated} 个合集` : ''}${res.skipped ? `、跳过 ${res.skipped} 篇` : ''}`,
      );
    } catch (err) {
      setZoteroError(err instanceof Error ? err.message : String(err));
    } finally {
      setImportingZotero(false);
    }
  };

  // ---- Citation file handlers
  const handleImportCitation = async () => {
    if (!citContent.trim()) return;
    setImportingCit(true);
    setCitError(null);
    setCitSummary(null);
    try {
      const res = await importCitationsText(citContent, citFormat, {
        pdfBaseDir: citPdfBaseDir.trim() || undefined,
        importAttachedPdfs: citImportPdfs,
        collectionName: citCollectionName.trim() || undefined,
      });
      useAgentStore.setState({ projects: res.projects });
      onImported();
      const parts = [`共解析 ${res.parsed} 条记录`];
      if (res.importedPdfs > 0) parts.push(`新导入 PDF ${res.importedPdfs} 篇`);
      if (res.deduplicatedPdfs > 0) parts.push(`去重复用 ${res.deduplicatedPdfs} 篇`);
      if (res.updatedDocIds.length > 0) parts.push(`补全已有文献元数据 ${res.updatedDocIds.length} 篇`);
      if (res.collectionsCreated > 0) parts.push(`新建 ${res.collectionsCreated} 个合集`);
      if (res.missingAttachments > 0) {
        parts.push(`${res.missingAttachments} 条附件路径未找到本地文件（可指定 PDF 根目录重试）`);
      }
      setCitSummary(parts.join(' · '));
    } catch (err) {
      setCitError(err instanceof Error ? err.message : String(err));
    } finally {
      setImportingCit(false);
    }
  };

  // ---- Local folder handlers
  const handleInspectFolder = async (dirToScan = folderDir) => {
    const clean = dirToScan.trim();
    if (!clean) return;
    setInspectingFolder(true);
    setFolderError(null);
    setFolderSummary(null);
    try {
      const res = await inspectLocalFolder(clean);
      setFolderInspected(res);
      setSelectedSubfolder('');
      setSelectedFolderRels(new Set(res.pdfItems.map((i) => i.relPath)));
    } catch (err) {
      setFolderInspected(null);
      setFolderError(err instanceof Error ? err.message : String(err));
    } finally {
      setInspectingFolder(false);
    }
  };

  const visibleFolderItems = (folderInspected?.pdfItems ?? []).filter(
    (it) => !selectedSubfolder || it.subfolder === selectedSubfolder,
  );

  const handleImportFolder = async () => {
    if (!folderInspected) return;
    const relPaths = visibleFolderItems
      .filter((it) => selectedFolderRels.has(it.relPath))
      .map((it) => it.relPath);
    if (relPaths.length === 0) return;
    setImportingFolder(true);
    setFolderError(null);
    try {
      const res = await importLocalFolder({
        folderDir: folderInspected.folderDir,
        relPaths,
        preserveSubfolders,
        collectionName: folderColName.trim() || undefined,
        enrichFromSiblingCitations: enrichSiblingCit,
      });
      useAgentStore.setState({ projects: res.projects });
      onImported();
      const parts = [`新增 ${res.imported} 篇`, `SHA-256 去重复用 ${res.deduplicated} 篇`];
      if (res.collectionsCreated > 0) parts.push(`创建 ${res.collectionsCreated} 个合集`);
      if (res.metadataEnriched > 0) parts.push(`自动匹配补全 ${res.metadataEnriched} 篇元数据`);
      if (res.skipped > 0) parts.push(`跳过 ${res.skipped} 篇`);
      setFolderSummary(`导入完成：${parts.join(' · ')}`);
    } catch (err) {
      setFolderError(err instanceof Error ? err.message : String(err));
    } finally {
      setImportingFolder(false);
    }
  };

  return (
    <Modal title="从外部文献库导入" onClose={onClose} width={680}>
      <div style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
        <p className="muted small" style={{ margin: 0 }}>
          支持 Zotero、EndNote、Mendeley、JabRef、NoteExpress、Papers、Calibre 及任意本地论文目录；全部采用只读访问，导入 PDF 按 SHA-256 自动去重。
        </p>

        {/* Unified source switcher */}
        <div
          role="tablist"
          aria-label="外部文献库来源"
          style={{
            display: 'grid',
            gridTemplateColumns: 'repeat(3, minmax(0, 1fr))',
            gap: 6,
            padding: 4,
            borderRadius: 10,
            background: 'var(--bg-subtle, rgba(127,127,127,0.08))',
            border: '1px solid var(--border)',
          }}
        >
          {(
            [
              { id: 'zotero', label: 'Zotero 本地库', sub: '直连 zotero.sqlite' },
              { id: 'citation', label: 'BibTeX / RIS / XML', sub: 'EndNote · Mendeley · JabRef' },
              { id: 'folder', label: '本地文献文件夹', sub: 'EndNote .Data/PDF · Calibre' },
            ] as const
          ).map((t) => {
            const active = tab === t.id;
            return (
              <button
                key={t.id}
                type="button"
                role="tab"
                aria-selected={active}
                onClick={() => setTab(t.id)}
                style={{
                  display: 'flex',
                  flexDirection: 'column',
                  alignItems: 'flex-start',
                  gap: 2,
                  padding: '7px 10px',
                  borderRadius: 8,
                  border: active ? '1px solid var(--accent)' : '1px solid transparent',
                  background: active ? 'var(--bg-panel)' : 'transparent',
                  color: active ? 'var(--text-primary)' : 'var(--text-secondary)',
                  cursor: 'pointer',
                  textAlign: 'left',
                  transition: 'background 0.12s, border-color 0.12s',
                }}
              >
                <span style={{ fontSize: 12.5, fontWeight: active ? 600 : 500 }}>{t.label}</span>
                <span style={{ fontSize: 11, color: 'var(--text-tertiary)' }}>{t.sub}</span>
              </button>
            );
          })}
        </div>

        {/* Tab 1: Zotero direct snapshot */}
        {tab === 'zotero' && (
          <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
            <p className="muted small" style={{ margin: 0 }}>
              采用临时快照只读读取 <code>zotero.sqlite</code>，绝不锁库、绝不修改原数据，保留作者/年份/DOI/标签与分类。
            </p>

            <div style={{ display: 'flex', gap: 6 }}>
              <input
                className="st-input"
                style={{ flex: 1 }}
                placeholder="例如 C:\Users\你的用户名\Zotero"
                value={zoteroDir}
                onChange={(e) => setZoteroDir(e.target.value)}
              />
              {(babel.pickZoteroDirectory || babel.pickDirectory) && (
                <button
                  type="button"
                  className="btn"
                  onClick={async () => {
                    const picked = babel.pickZoteroDirectory
                      ? await babel.pickZoteroDirectory()
                      : await pickAnyDir('选择本机 Zotero 数据目录（包含 zotero.sqlite）');
                    if (picked) {
                      setZoteroDir(picked);
                      void handleInspectZotero(picked);
                    }
                  }}
                >
                  浏览…
                </button>
              )}
              <button
                type="button"
                className="btn primary"
                disabled={inspectingZotero || !zoteroDir.trim()}
                onClick={() => void handleInspectZotero()}
              >
                {inspectingZotero ? '扫描中…' : '扫描目录'}
              </button>
            </div>

            {detectedDirs.length > 0 && !zoteroInspected && (
              <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap', alignItems: 'center' }}>
                <span className="muted small">自动检测到本机目录：</span>
                {detectedDirs.map((d) => (
                  <button
                    key={d}
                    type="button"
                    className="link-btn"
                    onClick={() => {
                      setZoteroDir(d);
                      void handleInspectZotero(d);
                    }}
                  >
                    {d}
                  </button>
                ))}
              </div>
            )}

            {zoteroError && <p role="alert" className="memory-error" style={{ margin: 0 }}>{zoteroError}</p>}
            {zoteroSummary && <p className="muted small" style={{ margin: 0, color: 'var(--accent)' }}>{zoteroSummary}</p>}

            {zoteroInspected && (
              <>
                <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
                  <span className="small">
                    共发现 <strong>{zoteroInspected.pdfItems.length}</strong> 篇带本地 PDF 的文献（{zoteroInspected.collections.length} 个 Zotero 分类）
                  </span>
                  {zoteroInspected.collections.length > 0 && (
                    <select
                      className="st-input compact"
                      style={{ width: 190 }}
                      value={selectedZoteroCol}
                      onChange={(e) => setSelectedZoteroCol(e.target.value)}
                    >
                      <option value="">全部 Zotero 分类</option>
                      {zoteroInspected.collections.map((c) => (
                        <option key={c.key} value={c.key}>
                          {c.name} ({c.itemCount})
                        </option>
                      ))}
                    </select>
                  )}
                </div>

                <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', fontSize: 12 }}>
                  <div style={{ display: 'flex', gap: 10 }}>
                    <button
                      type="button"
                      className="link-btn"
                      onClick={() => setSelectedZoteroKeys(new Set(visibleZoteroItems.map((i) => i.itemKey)))}
                    >
                      全选当前 ({visibleZoteroItems.length})
                    </button>
                    <button type="button" className="link-btn" onClick={() => setSelectedZoteroKeys(new Set())}>
                      取消全选
                    </button>
                  </div>
                  <label style={{ display: 'inline-flex', alignItems: 'center', gap: 5 }}>
                    <input
                      type="checkbox"
                      checked={preserveZoteroCols}
                      onChange={(e) => setPreserveZoteroCols(e.target.checked)}
                    />
                    <span>同步创建同名文献合集</span>
                  </label>
                </div>

                <div style={{ maxHeight: 240, overflowY: 'auto', border: '1px solid var(--border)', borderRadius: 8, padding: 6 }}>
                  {visibleZoteroItems.length === 0 ? (
                    <p className="muted small" style={{ margin: 8 }}>当前分类下没有找到本地 PDF 附件。</p>
                  ) : (
                    visibleZoteroItems.map((item) => {
                      const checked = selectedZoteroKeys.has(item.itemKey);
                      return (
                        <label
                          key={item.attachmentKey}
                          style={{
                            display: 'flex',
                            alignItems: 'flex-start',
                            gap: 8,
                            padding: '5px 6px',
                            borderRadius: 6,
                            cursor: 'pointer',
                          }}
                        >
                          <input
                            type="checkbox"
                            checked={checked}
                            onChange={() => {
                              setSelectedZoteroKeys((prev) => {
                                const next = new Set(prev);
                                if (next.has(item.itemKey)) next.delete(item.itemKey);
                                else next.add(item.itemKey);
                                return next;
                              });
                            }}
                          />
                          <div style={{ minWidth: 0, flex: 1 }}>
                            <div style={{ fontSize: 12.5, fontWeight: 500 }}>{item.title}</div>
                            <div className="muted small">
                              {[item.authors.slice(0, 2).join(', '), item.year, item.venue, `${Math.max(1, Math.round(item.sizeBytes / 1024))} KB`]
                                .filter(Boolean)
                                .join(' · ')}
                            </div>
                          </div>
                        </label>
                      );
                    })
                  )}
                </div>

                <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 8 }}>
                  <button type="button" className="btn" onClick={onClose}>关闭</button>
                  <button
                    type="button"
                    className="btn primary"
                    disabled={importingZotero || visibleZoteroItems.filter((i) => selectedZoteroKeys.has(i.itemKey)).length === 0}
                    onClick={() => void handleImportZotero()}
                  >
                    {importingZotero
                      ? '导入中…'
                      : `导入选中的 ${visibleZoteroItems.filter((i) => selectedZoteroKeys.has(i.itemKey)).length} 篇 PDF`}
                  </button>
                </div>
              </>
            )}
          </div>
        )}

        {/* Tab 2: BibTeX / RIS / EndNote XML */}
        {tab === 'citation' && (
          <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
            <p className="muted small" style={{ margin: 0 }}>
              从 <strong>EndNote、Mendeley、JabRef、NoteExpress、Papers、Citavi</strong> 等导出 <code>.bib</code>、<code>.ris</code> 或 EndNote <code>.xml</code> 文件，可同时自动导入条目中关联的本地 PDF 并补全标题/作者/年份/DOI/标签。
            </p>

            <input
              ref={citFileRef}
              type="file"
              accept=".bib,.ris,.xml,.txt"
              style={{ display: 'none' }}
              onChange={async (e) => {
                const file = e.target.files?.[0];
                e.target.value = '';
                if (!file) return;
                const text = await file.text();
                setCitFileName(file.name);
                setCitContent(text);
                const lower = file.name.toLowerCase();
                setCitFormat(lower.endsWith('.ris') ? 'ris' : lower.endsWith('.xml') ? 'xml' : 'bib');
                setCitSummary(null);
                setCitError(null);
              }}
            />

            <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
              <button type="button" className="btn primary" onClick={() => citFileRef.current?.click()}>
                选择 .bib / .ris / .xml 文件…
              </button>
              <span className="muted small">
                {citFileName ? `已选择：${citFileName}（${Math.max(1, Math.round(citContent.length / 1024))} KB）` : '尚未选择文献库导出文件'}
              </span>
            </div>

            <label style={{ display: 'inline-flex', alignItems: 'center', gap: 6, fontSize: 12.5 }}>
              <input
                type="checkbox"
                checked={citImportPdfs}
                onChange={(e) => setCitImportPdfs(e.target.checked)}
              />
              <span>自动导入条目关联的本地 PDF 附件（解析 BibTeX <code>file</code>、RIS <code>L1</code>、EndNote <code>internal-pdf</code>）</span>
            </label>

            {citImportPdfs && (
              <div style={{ display: 'flex', flexDirection: 'column', gap: 4 }}>
                <span className="small muted">PDF 根目录（可选，例如 EndNote 的 <code>MyLibrary.Data\PDF</code> 或 JabRef/Mendeley 文献目录）：</span>
                <div style={{ display: 'flex', gap: 6 }}>
                  <input
                    className="st-input"
                    style={{ flex: 1 }}
                    placeholder="绝对路径可留空；相对路径或 EndNote internal-pdf 请选根目录"
                    value={citPdfBaseDir}
                    onChange={(e) => setCitPdfBaseDir(e.target.value)}
                  />
                  {(babel.pickDirectory || babel.pickZoteroDirectory) && (
                    <button
                      type="button"
                      className="btn"
                      onClick={async () => {
                        const picked = await pickAnyDir('选择文献库对应的 PDF 根目录（如 EndNote .Data/PDF）');
                        if (picked) setCitPdfBaseDir(picked);
                      }}
                    >
                      浏览…
                    </button>
                  )}
                </div>
              </div>
            )}

            <label className="small" style={{ display: 'flex', flexDirection: 'column', gap: 4 }}>
              <span className="muted">归入指定文献合集（可选）</span>
              <input
                className="st-input"
                placeholder="例如：EndNote 导入 / Mendeley 综述库"
                value={citCollectionName}
                onChange={(e) => setCitCollectionName(e.target.value)}
              />
            </label>

            {citError && <p role="alert" className="memory-error" style={{ margin: 0 }}>{citError}</p>}
            {citSummary && <p className="muted small" style={{ margin: 0, color: 'var(--accent)' }}>{citSummary}</p>}

            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 8, flexWrap: 'wrap', marginTop: 4 }}>
              <div style={{ display: 'flex', gap: 6 }}>
                <a className="btn ghost" style={{ textDecoration: 'none' }} href={exportCitationsUrl('bib')} download>
                  <IconDownload size={12} /> 导出全库 BibTeX
                </a>
                <a className="btn ghost" style={{ textDecoration: 'none' }} href={exportCitationsUrl('ris')} download>
                  <IconDownload size={12} /> 导出全库 RIS
                </a>
              </div>
              <div style={{ display: 'flex', gap: 8 }}>
                <button type="button" className="btn" onClick={onClose}>关闭</button>
                <button
                  type="button"
                  className="btn primary"
                  disabled={importingCit || !citContent.trim()}
                  onClick={() => void handleImportCitation()}
                >
                  {importingCit ? '导入中…' : '开始导入文献库'}
                </button>
              </div>
            </div>
          </div>
        )}

        {/* Tab 3: Local PDF folder batch import */}
        {tab === 'folder' && (
          <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
            <p className="muted small" style={{ margin: 0 }}>
              直接扫描任意本地论文文件夹（如 <strong>EndNote <code>*.Data/PDF</code>、Calibre 书库、Mendeley 本地目录、自建论文文件夹</strong>），支持按子文件夹自动创建合集，并自动匹配同目录 <code>.bib</code>/<code>.ris</code>/<code>.xml</code> 元数据。
            </p>

            <div style={{ display: 'flex', gap: 6 }}>
              <input
                className="st-input"
                style={{ flex: 1 }}
                placeholder="例如 D:\Papers 或 C:\Users\你的用户名\Documents\MyLibrary.Data\PDF"
                value={folderDir}
                onChange={(e) => setFolderDir(e.target.value)}
              />
              {(babel.pickDirectory || babel.pickZoteroDirectory) && (
                <button
                  type="button"
                  className="btn"
                  onClick={async () => {
                    const picked = await pickAnyDir('选择本地文献 PDF 文件夹');
                    if (picked) {
                      setFolderDir(picked);
                      void handleInspectFolder(picked);
                    }
                  }}
                >
                  浏览…
                </button>
              )}
              <button
                type="button"
                className="btn primary"
                disabled={inspectingFolder || !folderDir.trim()}
                onClick={() => void handleInspectFolder()}
              >
                {inspectingFolder ? '扫描中…' : '扫描目录'}
              </button>
            </div>

            {folderError && <p role="alert" className="memory-error" style={{ margin: 0 }}>{folderError}</p>}
            {folderSummary && <p className="muted small" style={{ margin: 0, color: 'var(--accent)' }}>{folderSummary}</p>}

            {folderInspected && (
              <>
                <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
                  <span className="small">
                    共扫描到 <strong>{folderInspected.pdfItems.length}</strong> 篇 PDF
                    {folderInspected.subfolders.length > 0 ? `（${folderInspected.subfolders.length} 个子目录）` : ''}
                    {folderInspected.citationFiles.length > 0 ? ` · 发现 ${folderInspected.citationFiles.length} 个元数据文件` : ''}
                    {folderInspected.truncated ? '（已达单次扫描上限 500 篇）' : ''}
                  </span>
                  {folderInspected.subfolders.length > 0 && (
                    <select
                      className="st-input compact"
                      style={{ width: 190 }}
                      value={selectedSubfolder}
                      onChange={(e) => setSelectedSubfolder(e.target.value)}
                    >
                      <option value="">全部子目录</option>
                      {folderInspected.subfolders.map((sf) => (
                        <option key={sf.name} value={sf.name}>
                          {sf.name} ({sf.count})
                        </option>
                      ))}
                    </select>
                  )}
                </div>

                <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: 8, fontSize: 12 }}>
                  <div style={{ display: 'flex', gap: 10 }}>
                    <button
                      type="button"
                      className="link-btn"
                      onClick={() => setSelectedFolderRels(new Set(visibleFolderItems.map((i) => i.relPath)))}
                    >
                      全选当前 ({visibleFolderItems.length})
                    </button>
                    <button type="button" className="link-btn" onClick={() => setSelectedFolderRels(new Set())}>
                      取消全选
                    </button>
                  </div>
                  <div style={{ display: 'flex', gap: 12, flexWrap: 'wrap' }}>
                    {folderInspected.subfolders.length > 0 && (
                      <label style={{ display: 'inline-flex', alignItems: 'center', gap: 5 }}>
                        <input
                          type="checkbox"
                          checked={preserveSubfolders}
                          onChange={(e) => setPreserveSubfolders(e.target.checked)}
                        />
                        <span>按子目录建合集</span>
                      </label>
                    )}
                    {folderInspected.citationFiles.length > 0 && (
                      <label style={{ display: 'inline-flex', alignItems: 'center', gap: 5 }}>
                        <input
                          type="checkbox"
                          checked={enrichSiblingCit}
                          onChange={(e) => setEnrichSiblingCit(e.target.checked)}
                        />
                        <span>自动匹配同目录 .bib/.ris/.xml</span>
                      </label>
                    )}
                  </div>
                </div>

                <input
                  className="st-input compact"
                  placeholder="可选：统一归入合集名称（留空则仅按子目录归类）"
                  value={folderColName}
                  onChange={(e) => setFolderColName(e.target.value)}
                />

                <div style={{ maxHeight: 220, overflowY: 'auto', border: '1px solid var(--border)', borderRadius: 8, padding: 6 }}>
                  {visibleFolderItems.length === 0 ? (
                    <p className="muted small" style={{ margin: 8 }}>当前目录下没有找到 PDF 文件。</p>
                  ) : (
                    visibleFolderItems.map((item) => {
                      const checked = selectedFolderRels.has(item.relPath);
                      return (
                        <label
                          key={item.relPath}
                          style={{
                            display: 'flex',
                            alignItems: 'flex-start',
                            gap: 8,
                            padding: '4px 6px',
                            borderRadius: 6,
                            cursor: 'pointer',
                          }}
                        >
                          <input
                            type="checkbox"
                            checked={checked}
                            onChange={() => {
                              setSelectedFolderRels((prev) => {
                                const next = new Set(prev);
                                if (next.has(item.relPath)) next.delete(item.relPath);
                                else next.add(item.relPath);
                                return next;
                              });
                            }}
                          />
                          <div style={{ minWidth: 0, flex: 1 }}>
                            <div style={{ fontSize: 12.5, fontWeight: 500 }}>{item.fileName}</div>
                            <div className="muted small">
                              {[item.subfolder || '根目录', `${Math.max(1, Math.round(item.sizeBytes / 1024))} KB`]
                                .filter(Boolean)
                                .join(' · ')}
                            </div>
                          </div>
                        </label>
                      );
                    })
                  )}
                </div>

                <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 8 }}>
                  <button type="button" className="btn" onClick={onClose}>关闭</button>
                  <button
                    type="button"
                    className="btn primary"
                    disabled={importingFolder || visibleFolderItems.filter((i) => selectedFolderRels.has(i.relPath)).length === 0}
                    onClick={() => void handleImportFolder()}
                  >
                    {importingFolder
                      ? '导入中…'
                      : `导入选中的 ${visibleFolderItems.filter((i) => selectedFolderRels.has(i.relPath)).length} 篇 PDF`}
                  </button>
                </div>
              </>
            )}
          </div>
        )}
      </div>
    </Modal>
  );
}

/** Backward-compatible alias opening the unified importer on the Zotero tab. */
export function ZoteroImportModal({
  onClose,
  onImported,
}: {
  onClose: () => void;
  onImported: () => void;
}) {
  return <ExternalLibraryImportModal initialTab="zotero" onClose={onClose} onImported={onImported} />;
}
