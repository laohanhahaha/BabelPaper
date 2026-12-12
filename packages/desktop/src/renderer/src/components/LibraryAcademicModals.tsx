import { useEffect, useState } from 'react';
import type {
  WorkspaceCollection,
  WorkspaceDocument,
  ZoteroInspectResult,
} from '@babelpaper/engine';
import {
  babel,
  detectLocalZoteroDirs,
  enrichWorkspaceDocMetadata,
  exportCitationsUrl,
  importLocalZotero,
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

/**
 * Lock-safe read-only local Zotero library importer wizard.
 */
export function ZoteroImportModal({
  onClose,
  onImported,
}: {
  onClose: () => void;
  onImported: () => void;
}) {
  const [detectedDirs, setDetectedDirs] = useState<string[]>([]);
  const [zoteroDir, setZoteroDir] = useState('');
  const [inspecting, setInspecting] = useState(false);
  const [inspected, setInspected] = useState<ZoteroInspectResult | null>(null);
  const [selectedColKey, setSelectedColKey] = useState<string>('');
  const [selectedKeys, setSelectedKeys] = useState<Set<string>>(new Set());
  const [preserveCols, setPreserveCols] = useState(true);
  const [importing, setImporting] = useState(false);
  const [summary, setSummary] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    void detectLocalZoteroDirs().then((dirs) => {
      setDetectedDirs(dirs);
      if (dirs[0]) setZoteroDir(dirs[0]);
    });
  }, []);

  const handleInspect = async (dirToScan = zoteroDir) => {
    const clean = dirToScan.trim();
    if (!clean) return;
    setInspecting(true);
    setError(null);
    setSummary(null);
    try {
      const res = await inspectLocalZotero(clean);
      setInspected(res);
      setSelectedColKey('');
      setSelectedKeys(new Set(res.pdfItems.map((i) => i.itemKey)));
    } catch (err) {
      setInspected(null);
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setInspecting(false);
    }
  };

  const visibleItems = (inspected?.pdfItems ?? []).filter(
    (it) => !selectedColKey || it.collectionKeys.includes(selectedColKey),
  );

  const handleImport = async () => {
    if (!inspected) return;
    const keys = visibleItems.filter((it) => selectedKeys.has(it.itemKey)).map((it) => it.itemKey);
    if (keys.length === 0) return;
    setImporting(true);
    setError(null);
    try {
      const res = await importLocalZotero({
        zoteroDir: inspected.zoteroDir,
        itemKeys: keys,
        preserveCollections: preserveCols,
      });
      useAgentStore.setState({ projects: res.projects });
      onImported();
      setSummary(
        `导入完成：新增 ${res.imported} 篇、SHA-256 去重复用 ${res.deduplicated} 篇${res.collectionsCreated ? `、同步创建 ${res.collectionsCreated} 个合集` : ''}${res.skipped ? `、跳过 ${res.skipped} 篇` : ''}`,
      );
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setImporting(false);
    }
  };

  return (
    <Modal title="从本机 Zotero 文献库只读导入" onClose={onClose} width={640}>
      <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
        <p className="muted small" style={{ margin: 0 }}>
          采用临时快照只读模式读取 <code>zotero.sqlite</code>，绝不锁库、绝不修改原 Zotero 数据；导入 PDF 按 SHA-256 自动去重并保留作者/年份/DOI/标签与合集。
        </p>

        <div style={{ display: 'flex', gap: 6 }}>
          <input
            className="st-input"
            style={{ flex: 1 }}
            placeholder="例如 C:\Users\你的用户名\Zotero"
            value={zoteroDir}
            onChange={(e) => setZoteroDir(e.target.value)}
          />
          {babel.pickZoteroDirectory && (
            <button
              type="button"
              className="btn"
              onClick={async () => {
                const picked = await babel.pickZoteroDirectory?.();
                if (picked) {
                  setZoteroDir(picked);
                  void handleInspect(picked);
                }
              }}
            >
              浏览…
            </button>
          )}
          <button type="button" className="btn primary" disabled={inspecting || !zoteroDir.trim()} onClick={() => void handleInspect()}>
            {inspecting ? '扫描中…' : '扫描目录'}
          </button>
        </div>

        {detectedDirs.length > 0 && !inspected && (
          <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap', alignItems: 'center' }}>
            <span className="muted small">自动检测到本机目录：</span>
            {detectedDirs.map((d) => (
              <button
                key={d}
                type="button"
                className="link-btn"
                onClick={() => {
                  setZoteroDir(d);
                  void handleInspect(d);
                }}
              >
                {d}
              </button>
            ))}
          </div>
        )}

        {error && <p role="alert" className="memory-error" style={{ margin: 0 }}>{error}</p>}
        {summary && <p className="muted small" style={{ margin: 0, color: 'var(--accent)' }}>{summary}</p>}

        {inspected && (
          <>
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
              <span className="small">
                共发现 <strong>{inspected.pdfItems.length}</strong> 篇带本地 PDF 的文献（{inspected.collections.length} 个 Zotero 分类）
              </span>
              {inspected.collections.length > 0 && (
                <select
                  className="st-input compact"
                  style={{ width: 190 }}
                  value={selectedColKey}
                  onChange={(e) => setSelectedColKey(e.target.value)}
                >
                  <option value="">全部 Zotero 分类</option>
                  {inspected.collections.map((c) => (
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
                  onClick={() => setSelectedKeys(new Set(visibleItems.map((i) => i.itemKey)))}
                >
                  全选当前 ({visibleItems.length})
                </button>
                <button type="button" className="link-btn" onClick={() => setSelectedKeys(new Set())}>
                  取消全选
                </button>
              </div>
              <label style={{ display: 'inline-flex', alignItems: 'center', gap: 5 }}>
                <input type="checkbox" checked={preserveCols} onChange={(e) => setPreserveCols(e.target.checked)} />
                <span>同步创建同名文献合集</span>
              </label>
            </div>

            <div style={{ maxHeight: 260, overflowY: 'auto', border: '1px solid var(--border)', borderRadius: 8, padding: 6 }}>
              {visibleItems.length === 0 ? (
                <p className="muted small" style={{ margin: 8 }}>当前分类下没有找到本地 PDF 附件。</p>
              ) : (
                visibleItems.map((item) => {
                  const checked = selectedKeys.has(item.itemKey);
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
                          setSelectedKeys((prev) => {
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
                disabled={importing || visibleItems.filter((i) => selectedKeys.has(i.itemKey)).length === 0}
                onClick={() => void handleImport()}
              >
                {importing
                  ? '导入中…'
                  : `导入选中的 ${visibleItems.filter((i) => selectedKeys.has(i.itemKey)).length} 篇 PDF`}
              </button>
            </div>
          </>
        )}
      </div>
    </Modal>
  );
}
