/** Centered full-document & library-wide command search dialog (Ctrl+F / Ctrl+K). */

import { useEffect, useRef, useState } from 'react';
import type { LibrarySearchResult } from '@babelpaper/engine';
import { useAgentStore } from '../store/agentStore';
import { useDocumentStore } from '../store/documentStore';
import { useUiStore } from '../store/uiStore';
import { openFile } from '../actions';
import { fetchManagedDocPdf, searchManagedLibrary, type WebSearchMode } from '../platform';
import { gotoPage } from '../controllers/navigation';
import { Modal } from './Modal';
import { IconClose, IconSearch } from './icons';

const SEARCH_MODES: Array<{ id: WebSearchMode; label: string; hint: string }> = [
  { id: 'auto', label: '智能 BM25', hint: '标题加权 + 技术词元保留（支持 SPI_* 前缀）' },
  { id: 'exact', label: '精确匹配', hint: '按原文字面短语精确查找' },
  { id: 'symbol', label: '寄存器 / 符号', hint: '直查寄存器名、十六进制地址与图/表编号索引' },
];

type SearchScope = 'doc' | 'library';

export function SearchDialog() {
  const open = useUiStore((s) => s.searchOpen);
  const close = () => useUiStore.getState().set({ searchOpen: false });
  if (!open) return null;
  return <SearchDialogInner onClose={close} />;
}

function SearchDialogInner({ onClose }: { onClose: () => void }) {
  const doc = useDocumentStore((s) => s.doc);
  const searchQuery = useAgentStore((s) => s.searchQuery);
  const searchMode = useAgentStore((s) => s.searchMode);
  const searchResult = useAgentStore((s) => s.searchResult);
  const searching = useAgentStore((s) => s.searching);
  const setSearchMode = useAgentStore((s) => s.setSearchMode);
  const runSearch = useAgentStore((s) => s.runSearch);
  const clearSearch = useAgentStore((s) => s.clearSearch);

  const [scope, setScope] = useState<SearchScope>(() => (doc ? 'doc' : 'library'));
  const [input, setInput] = useState(searchQuery);
  const [libResult, setLibResult] = useState<LibrarySearchResult | null>(null);
  const [libSearching, setLibSearching] = useState(false);
  const [libError, setLibError] = useState<string | null>(null);
  const inputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    inputRef.current?.focus();
    inputRef.current?.select();
  }, []);

  const executeSearch = async (query: string, nextMode: WebSearchMode, nextScope: SearchScope) => {
    const clean = query.trim();
    if (!clean) return;
    if (nextScope === 'library') {
      setLibSearching(true);
      setLibError(null);
      try {
        const res = await searchManagedLibrary(clean, { mode: nextMode, limit: 40 });
        setLibResult(res);
      } catch (err) {
        setLibError(err instanceof Error ? err.message : String(err));
      } finally {
        setLibSearching(false);
      }
      return;
    }
    await runSearch(clean, nextMode);
  };

  const jumpToLibraryHit = async (docId: string, fileName: string, pageIndex: number) => {
    if (doc?.docId === docId) {
      gotoPage(pageIndex);
      onClose();
      return;
    }
    onClose();
    const opened = await fetchManagedDocPdf(docId, fileName);
    await openFile(opened, false, undefined, { skipRestoreProgress: true });
    requestAnimationFrame(() => gotoPage(pageIndex));
  };

  const indexedCount = searchResult?.ftsIndexed ?? searchResult?.scannedPages ?? 0;
  const isBusy = scope === 'library' ? libSearching : searching;
  const canSubmit = Boolean(input.trim()) && !isBusy && (scope === 'library' || Boolean(doc));

  return (
    <Modal
      title={scope === 'library' ? '全库跨文档检索' : doc ? `全文检索 · ${doc.title}` : '全文检索'}
      onClose={onClose}
      width={660}
    >
      <div className="cmd-search">
        <div className="cmd-search-modes" role="tablist" aria-label="检索范围" style={{ marginBottom: 4 }}>
          <button
            type="button"
            role="tab"
            aria-selected={scope === 'doc'}
            disabled={!doc}
            className={`cmd-search-mode${scope === 'doc' ? ' on' : ''}`}
            onClick={() => {
              setScope('doc');
              if (input.trim() && doc) void executeSearch(input, searchMode, 'doc');
            }}
          >
            当前文档
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={scope === 'library'}
            className={`cmd-search-mode${scope === 'library' ? ' on' : ''}`}
            onClick={() => {
              setScope('library');
              if (input.trim()) void executeSearch(input, searchMode, 'library');
            }}
          >
            全部文档库
          </button>
        </div>

        <form
          className="cmd-search-bar"
          onSubmit={(e) => {
            e.preventDefault();
            void executeSearch(input, searchMode, scope);
          }}
        >
          <IconSearch size={15} className="rail-search-icon" />
          <input
            ref={inputRef}
            value={input}
            onChange={(e) => setInput(e.target.value)}
            placeholder={
              scope === 'library'
                ? '跨全部已索引 PDF 搜索关键词、术语、寄存器名或表格编号…'
                : searchMode === 'symbol'
                  ? '输入寄存器（如 SPI_CR1、DMA_*）、十六进制地址或 Table 1…'
                  : '输入寄存器名（如 SPI_CR1）、关键词、短语或图/表编号后回车…'
            }
            disabled={scope === 'doc' && !doc}
          />
          {input && (
            <button
              type="button"
              className="icon-btn tiny"
              title="清空"
              onClick={() => {
                setInput('');
                clearSearch();
                setLibResult(null);
                setLibError(null);
                inputRef.current?.focus();
              }}
            >
              <IconClose size={13} />
            </button>
          )}
          <button type="submit" className="btn primary" disabled={!canSubmit}>
            {isBusy ? '检索中…' : '搜索'}
          </button>
        </form>

        <div className="cmd-search-modes" role="tablist" aria-label="检索模式">
          {SEARCH_MODES.map((m) => (
            <button
              key={m.id}
              type="button"
              role="tab"
              aria-selected={searchMode === m.id}
              title={m.hint}
              className={`cmd-search-mode${searchMode === m.id ? ' on' : ''}`}
              onClick={() => {
                setSearchMode(m.id);
                if (input.trim()) void executeSearch(input, m.id, scope);
              }}
            >
              {m.label}
            </button>
          ))}
        </div>

        <div className="cmd-search-body">
          {scope === 'library' ? (
            <>
              {libError && <p className="panel-empty">{libError}</p>}
              {!libSearching && !libResult && !libError && (
                <p className="panel-empty">
                  在本地托管库内所有已建索引的 PDF 中毫秒级跨文档检索，点击命中项可直接打开并跳转原页。
                </p>
              )}
              {libSearching && <p className="panel-empty">正在检索全部本地文档索引…</p>}
              {!libSearching && libResult && libResult.matches.length === 0 && (
                <p className="panel-empty">
                  未在已索引文档中找到 “{libResult.query}”（已覆盖 {libResult.indexedDocs}/{libResult.totalDocs} 篇文档；未打开过的 PDF 在首次打开后自动建立索引）。
                </p>
              )}
              {!libSearching && libResult && libResult.matches.length > 0 && (
                <>
                  <div className="cmd-search-meta">
                    <span>跨文档命中 {libResult.matches.length} 处</span>
                    <span className="muted small">
                      {libResult.usedVector ? `语义混合（${libResult.vectorDocs ?? 0} 篇向量库） · ` : ''}
                      已检索 {libResult.indexedDocs}/{libResult.totalDocs} 篇已建索引文档
                    </span>
                  </div>
                  <ul className="search-list">
                    {libResult.matches.map((m) => (
                      <li key={`${m.docId}:${m.pageIndex}`}>
                        <button
                          type="button"
                          className="search-hit"
                          onClick={() => void jumpToLibraryHit(m.docId, m.fileName, m.pageIndex)}
                        >
                          <span className="search-hit-head">
                            <span className="md-cite">p.{m.pageIndex + 1}</span>
                            <span className="search-hit-heading" style={{ fontWeight: 600 }}>
                              {m.title}
                            </span>
                            {m.matchedVia === 'hybrid' && <span className="md-cite">混合</span>}
                            {m.matchedVia === 'vector' && <span className="md-cite">语义</span>}
                            {m.heading && <span className="muted small">· {m.heading}</span>}
                            <span className="muted small">{m.matchCount} 处匹配</span>
                          </span>
                          <span className="search-hit-snippet">{m.snippet}</span>
                        </button>
                      </li>
                    ))}
                  </ul>
                </>
              )}
            </>
          ) : (
            <>
              {!doc && <p className="panel-empty">请先打开一份 PDF 文档，或切换到「全部文档库」进行跨文档检索。</p>}
              {doc && !searching && !searchResult && (
                <p className="panel-empty">
                  基于持久化 SQLite FTS5 + 符号索引，千页外文芯片手册毫秒级命中，完整保留寄存器名与十六进制地址。
                </p>
              )}
              {searching && <p className="panel-empty">正在通过 FTS5 索引检索全书…</p>}
              {!searching && searchResult && searchResult.matches.length === 0 && (
                <p className="panel-empty">
                  未在全书找到 “{searchResult.query}”（FTS5 索引 {indexedCount}/{searchResult.totalPages} 页）。
                </p>
              )}
              {!searching && searchResult && searchResult.matches.length > 0 && (
                <>
                  <div className="cmd-search-meta">
                    <span>命中 {searchResult.matches.length} 页</span>
                    <span className="muted small">
                      {searchResult.usedVector ? '4 路混合（含语义向量） · ' : ''}
                      FTS5 索引 {indexedCount}/{searchResult.totalPages} 页
                    </span>
                  </div>
                  <ul className="search-list">
                    {searchResult.matches.map((m) => (
                      <li key={m.pageIndex}>
                        <button
                          type="button"
                          className="search-hit"
                          onClick={() => {
                            gotoPage(m.pageIndex);
                            onClose();
                          }}
                        >
                          <span className="search-hit-head">
                            <span className="md-cite">p.{m.pageIndex + 1}</span>
                            {m.heading && <span className="search-hit-heading">{m.heading}</span>}
                            <span className="muted small">{m.matchCount} 处匹配</span>
                          </span>
                          <span className="search-hit-snippet">{m.snippet}</span>
                        </button>
                      </li>
                    ))}
                  </ul>
                </>
              )}
            </>
          )}
        </div>
      </div>
    </Modal>
  );
}
