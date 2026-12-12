import { useCallback, useEffect, useRef, useState } from 'react';
import {
  SUPPORTED_TARGET_LANGUAGES,
  type GlobalGlossaryEntry,
} from '@babelpaper/core';
import {
  deleteGlobalGlossaryEntry,
  exportGlobalGlossaryUrl,
  hasEngineApi,
  importGlobalGlossaryText,
  listGlobalGlossary,
  upsertGlobalGlossary,
} from '../platform';
import { IconDownload, IconTrash } from './icons';

/**
 * Settings section for managing the cross-document global/domain glossary
 * (shared across all documents in the Managed Library, with CSV/TSV/JSON import & export).
 */
export function GlobalGlossarySection() {
  const [entries, setEntries] = useState<GlobalGlossaryEntry[]>([]);
  const [domains, setDomains] = useState<string[]>([]);
  const [query, setQuery] = useState('');
  const [domainFilter, setDomainFilter] = useState('');
  const [source, setSource] = useState('');
  const [target, setTarget] = useState('');
  const [domain, setDomain] = useState('');
  const [targetLang, setTargetLang] = useState('');
  const [note, setNote] = useState('');
  const [editingId, setEditingId] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [status, setStatus] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const fileRef = useRef<HTMLInputElement>(null);

  const reload = useCallback(async () => {
    if (!hasEngineApi) return;
    const res = await listGlobalGlossary({
      q: query.trim() || undefined,
      domain: domainFilter || undefined,
    });
    setEntries(res.entries);
    setDomains(res.domains);
  }, [query, domainFilter]);

  useEffect(() => {
    void reload();
  }, [reload]);

  if (!hasEngineApi) return null;

  const handleSave = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!source.trim() || !target.trim()) return;
    setBusy(true);
    setError(null);
    setStatus(null);
    try {
      await upsertGlobalGlossary({
        id: editingId ?? undefined,
        source: source.trim(),
        target: target.trim(),
        domain: domain.trim() || undefined,
        targetLang: targetLang || undefined,
        note: note.trim() || undefined,
      });
      setSource('');
      setTarget('');
      setNote('');
      setEditingId(null);
      setStatus(editingId ? '已更新全局术语' : '已添加到全局术语库');
      await reload();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  const handleFileImport = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    e.target.value = '';
    if (!file) return;
    setBusy(true);
    setError(null);
    setStatus(null);
    try {
      const text = await file.text();
      const lower = file.name.toLowerCase();
      const format = lower.endsWith('.json') ? 'json' : lower.endsWith('.tsv') ? 'tsv' : 'csv';
      const res = await importGlobalGlossaryText({
        importText: text,
        format,
        domain: domainFilter || undefined,
      });
      setStatus(
        `导入完成：新增 ${res.added} 条、更新 ${res.updated} 条${res.skipped ? `、跳过 ${res.skipped} 条` : ''}（共 ${res.total} 条）`,
      );
      await reload();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="st-block">
      <div className="st-block-title" style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8 }}>
        <span>全局共享术语库（跨文档自动生效 · {entries.length} 条）</span>
        <div style={{ display: 'flex', gap: 6 }}>
          <input
            ref={fileRef}
            type="file"
            accept=".csv,.tsv,.json,.txt"
            style={{ display: 'none' }}
            onChange={(e) => void handleFileImport(e)}
          />
          <button
            type="button"
            className="btn"
            style={{ fontSize: 11.5, padding: '3px 9px' }}
            disabled={busy}
            onClick={() => fileRef.current?.click()}
          >
            导入 CSV/JSON
          </button>
          <a
            className="btn"
            style={{ fontSize: 11.5, padding: '3px 9px', textDecoration: 'none' }}
            href={exportGlobalGlossaryUrl('csv', domainFilter || undefined)}
            download="babelpaper-glossary.csv"
          >
            <IconDownload size={12} /> CSV
          </a>
          <a
            className="btn"
            style={{ fontSize: 11.5, padding: '3px 9px', textDecoration: 'none' }}
            href={exportGlobalGlossaryUrl('json', domainFilter || undefined)}
            download="babelpaper-glossary.json"
          >
            <IconDownload size={12} /> JSON
          </a>
        </div>
      </div>

      <div className="st-group" style={{ padding: '12px 14px', display: 'flex', flexDirection: 'column', gap: 10 }}>
        <p className="muted small" style={{ margin: 0 }}>
          所有论文与手册在翻译时会自动合并全局术语；若单篇文档内配置了同名术语，则以单篇文档为准。
        </p>

        <form onSubmit={(e) => void handleSave(e)} style={{ display: 'grid', gridTemplateColumns: '1fr 1fr 110px 115px auto', gap: 6 }}>
          <input
            className="st-input"
            placeholder="原文术语（如 Attention）"
            required
            maxLength={200}
            value={source}
            onChange={(e) => setSource(e.target.value)}
          />
          <input
            className="st-input"
            placeholder="固定译法（如 注意力机制）"
            required
            maxLength={200}
            value={target}
            onChange={(e) => setTarget(e.target.value)}
          />
          <input
            className="st-input"
            placeholder="领域标签"
            maxLength={80}
            value={domain}
            onChange={(e) => setDomain(e.target.value)}
          />
          <select
            className="st-input"
            aria-label="适用目标语言"
            value={targetLang}
            onChange={(e) => setTargetLang(e.target.value)}
          >
            <option value="">全部目标语言</option>
            {SUPPORTED_TARGET_LANGUAGES.map((l) => (
              <option key={l.code} value={l.code}>
                {l.label}
              </option>
            ))}
          </select>
          <div style={{ display: 'flex', gap: 4 }}>
            <button type="submit" className="btn primary" disabled={busy}>
              {editingId ? '更新' : '添加'}
            </button>
            {editingId && (
              <button
                type="button"
                className="btn"
                onClick={() => {
                  setEditingId(null);
                  setSource('');
                  setTarget('');
                  setDomain('');
                  setTargetLang('');
                  setNote('');
                }}
              >
                取消
              </button>
            )}
          </div>
        </form>

        <div style={{ display: 'flex', gap: 6, alignItems: 'center', flexWrap: 'wrap' }}>
          <input
            className="st-input"
            style={{ flex: 1, minWidth: 160 }}
            placeholder="搜索全局术语 / 译法 / 领域…"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
          />
          {domains.length > 0 && (
            <select
              className="st-input"
              style={{ width: 130 }}
              value={domainFilter}
              onChange={(e) => setDomainFilter(e.target.value)}
            >
              <option value="">全部领域</option>
              {domains.map((d) => (
                <option key={d} value={d}>
                  {d}
                </option>
              ))}
            </select>
          )}
        </div>

        {status && <p className="muted small" style={{ margin: 0, color: 'var(--accent)' }}>{status}</p>}
        {error && <p role="alert" className="memory-error" style={{ margin: 0 }}>{error}</p>}

        {entries.length === 0 ? (
          <p className="muted small" style={{ margin: '4px 0' }}>暂无全局术语，可直接添加或导入 CSV/JSON 词表。</p>
        ) : (
          <ul className="glossary-list" style={{ maxHeight: 220, overflowY: 'auto', margin: 0 }}>
            {entries.map((entry) => (
              <li key={entry.id}>
                <button
                  type="button"
                  className="glossary-term"
                  onClick={() => {
                    setEditingId(entry.id);
                    setSource(entry.source);
                    setTarget(entry.target);
                    setDomain(entry.domain ?? '');
                    setTargetLang(entry.targetLang ?? '');
                    setNote(entry.note ?? '');
                  }}
                >
                  <strong>{entry.source}</strong>
                  <span>
                    {entry.target}
                    {entry.domain ? ` · [${entry.domain}]` : ''}
                    {entry.targetLang ? ` (${entry.targetLang})` : ''}
                  </span>
                </button>
                <button
                  type="button"
                  className="icon-btn"
                  aria-label={`删除全局术语 ${entry.source}`}
                  onClick={async () => {
                    await deleteGlobalGlossaryEntry(entry.id);
                    await reload();
                  }}
                >
                  <IconTrash />
                </button>
              </li>
            ))}
          </ul>
        )}
      </div>
    </div>
  );
}
