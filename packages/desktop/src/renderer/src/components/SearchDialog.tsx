/** Centered full-document command search dialog (Ctrl+F / Ctrl+K) for papers & 1000+ page chip manuals. */

import { useEffect, useRef, useState } from 'react';
import { useAgentStore } from '../store/agentStore';
import { useDocumentStore } from '../store/documentStore';
import { useUiStore } from '../store/uiStore';
import type { WebSearchMode } from '../platform';
import { gotoPage } from '../controllers/navigation';
import { Modal } from './Modal';
import { IconClose, IconSearch } from './icons';

const SEARCH_MODES: Array<{ id: WebSearchMode; label: string; hint: string }> = [
  { id: 'auto', label: '智能 BM25', hint: '标题加权 + 技术词元保留（支持 SPI_* 前缀）' },
  { id: 'exact', label: '精确匹配', hint: '按原文字面短语精确查找' },
  { id: 'symbol', label: '寄存器 / 符号', hint: '直查寄存器名、十六进制地址与图/表编号索引' },
];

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
  const [input, setInput] = useState(searchQuery);
  const inputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    inputRef.current?.focus();
    inputRef.current?.select();
  }, []);

  const indexedCount = searchResult?.ftsIndexed ?? searchResult?.scannedPages ?? 0;

  return (
    <Modal title={doc ? `全文检索 · ${doc.title}` : '全文检索'} onClose={onClose} width={620}>
      <div className="cmd-search">
        <form
          className="cmd-search-bar"
          onSubmit={(e) => {
            e.preventDefault();
            void runSearch(input, searchMode);
          }}
        >
          <IconSearch size={15} className="rail-search-icon" />
          <input
            ref={inputRef}
            value={input}
            onChange={(e) => setInput(e.target.value)}
            placeholder={
              searchMode === 'symbol'
                ? '输入寄存器（如 SPI_CR1、DMA_*）、十六进制地址或 Table 1…'
                : '输入寄存器名（如 SPI_CR1）、关键词、短语或图/表编号后回车…'
            }
            disabled={!doc}
          />
          {input && (
            <button
              type="button"
              className="icon-btn tiny"
              title="清空"
              onClick={() => {
                setInput('');
                clearSearch();
                inputRef.current?.focus();
              }}
            >
              <IconClose size={13} />
            </button>
          )}
          <button type="submit" className="btn primary" disabled={!doc || !input.trim() || searching}>
            {searching ? '检索中…' : '搜索'}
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
                if (input.trim()) void runSearch(input, m.id);
              }}
            >
              {m.label}
            </button>
          ))}
        </div>

        <div className="cmd-search-body">
          {!doc && <p className="panel-empty">请先打开一份 PDF 文档再使用全文检索。</p>}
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
        </div>
      </div>
    </Modal>
  );
}
