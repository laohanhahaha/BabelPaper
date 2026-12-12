/**
 * Lightweight, zero-dependency Markdown renderer for Document Agent messages
 * and Artifacts. Renders headings, GFM tables, fenced code blocks, lists,
 * blockquotes, inline formatting, and turns `[p.N]` / `第 N 页` references into
 * clickable page-jump citation pills.
 */

import { Fragment, useState, type ReactNode } from 'react';
import { gotoPage } from '../controllers/navigation';
import { openFile } from '../actions';
import { fetchManagedDocPdf } from '../platform';
import { useAgentStore } from '../store/agentStore';
import { useDocumentStore } from '../store/documentStore';
import { IconCheck, IconCopy } from './icons';

async function jumpToCrossDocPage(docId: string, pageNum: number) {
  const current = useDocumentStore.getState().doc;
  if (current?.docId === docId) {
    gotoPage(pageNum - 1);
    return;
  }
  const target = useAgentStore.getState().projects.find((p) => p.docId === docId);
  if (!target) return;
  try {
    const opened = await fetchManagedDocPdf(target.docId, target.fileName);
    await openFile(opened, false, undefined, { skipRestoreProgress: true });
    requestAnimationFrame(() => gotoPage(pageNum - 1));
  } catch {
    // Ignore failed cross-doc navigation gracefully.
  }
}

function renderInline(text: string, keyPrefix: string): ReactNode[] {
  const out: ReactNode[] = [];
  // Order matters: code spans -> cross-doc citations -> page citations -> links -> bold -> italic.
  const tokenRe =
    /`([^`]+)`|\[doc:([a-zA-Z0-9_-]+)\s+p\.(\d+)\]|\[p\.(\d+)\]|\[([^\]\n]+)\]\((https?:\/\/[^\s)]+)\)|(?:\*\*([^*]+)\*\*)|(?:\*([^*\n]+)\*)/g;
  let last = 0;
  let match: RegExpExecArray | null;
  let idx = 0;

  while ((match = tokenRe.exec(text)) !== null) {
    if (match.index > last) {
      out.push(<Fragment key={`${keyPrefix}-t-${idx++}`}>{text.slice(last, match.index)}</Fragment>);
    }
    if (match[1] !== undefined) {
      out.push(<code key={`${keyPrefix}-c-${idx++}`}>{match[1]}</code>);
    } else if (match[2] !== undefined && match[3] !== undefined) {
      const targetDocId = match[2];
      const pageNum = Number(match[3]);
      const docTitle = useAgentStore.getState().projects.find((p) => p.docId === targetDocId)?.title;
      const shortLabel = docTitle ? `${docTitle.slice(0, 14)}${docTitle.length > 14 ? '…' : ''} p.${pageNum}` : `${targetDocId.slice(0, 6)} p.${pageNum}`;
      out.push(
        <button
          key={`${keyPrefix}-xd-${idx++}`}
          type="button"
          className="md-cite"
          title={docTitle ? `打开《${docTitle}》第 ${pageNum} 页` : `跳转到文档 ${targetDocId} 第 ${pageNum} 页`}
          onClick={() => void jumpToCrossDocPage(targetDocId, pageNum)}
        >
          {shortLabel}
        </button>,
      );
    } else if (match[4] !== undefined) {
      const pageNum = Number(match[4]);
      out.push(
        <button
          key={`${keyPrefix}-p-${idx++}`}
          type="button"
          className="md-cite"
          title={`跳转到第 ${pageNum} 页`}
          onClick={() => gotoPage(pageNum - 1)}
        >
          p.{pageNum}
        </button>,
      );
    } else if (match[5] !== undefined && match[6] !== undefined) {
      out.push(
        <a
          key={`${keyPrefix}-a-${idx++}`}
          href={match[6]}
          target="_blank"
          rel="noopener noreferrer"
          className="md-link"
          title={match[6]}
        >
          {match[5]}
        </a>,
      );
    } else if (match[7] !== undefined) {
      out.push(<strong key={`${keyPrefix}-b-${idx++}`}>{renderInline(match[7], `${keyPrefix}-bi-${idx}`)}</strong>);
    } else if (match[8] !== undefined) {
      out.push(<em key={`${keyPrefix}-i-${idx++}`}>{match[8]}</em>);
    }
    last = match.index + match[0].length;
  }
  if (last < text.length) {
    out.push(<Fragment key={`${keyPrefix}-tail`}>{text.slice(last)}</Fragment>);
  }
  return out;
}

function CodeBlock({ lang, code }: { lang: string; code: string }) {
  const [copied, setCopied] = useState(false);
  return (
    <div className="md-code-wrap">
      <div className="md-code-head">
        <span>{lang || 'code'}</span>
        <button
          type="button"
          className="md-code-copy"
          onClick={() => {
            void navigator.clipboard.writeText(code);
            setCopied(true);
            setTimeout(() => setCopied(false), 1500);
          }}
        >
          {copied ? <IconCheck size={12} /> : <IconCopy size={12} />}
          {copied ? '已复制' : '复制'}
        </button>
      </div>
      <pre className="md-pre">
        <code>{code}</code>
      </pre>
    </div>
  );
}

function splitTableRow(line: string): string[] {
  const trimmed = line.trim().replace(/^\|/, '').replace(/\|$/, '');
  return trimmed.split('|').map((cell) => cell.trim());
}

function isTableSeparator(line: string): boolean {
  return /^\s*\|?(\s*:?-{3,}:?\s*\|)+\s*:?-{3,}:?\s*\|?\s*$/.test(line);
}

export function MarkdownView({ content, className }: { content: string; className?: string }) {
  const lines = content.replace(/\r\n/g, '\n').split('\n');
  const blocks: ReactNode[] = [];
  let i = 0;

  while (i < lines.length) {
    const line = lines[i]!;
    if (!line.trim()) {
      i++;
      continue;
    }

    // Fenced code block
    const fence = /^```([\w+-]*)\s*$/.exec(line.trim());
    if (fence) {
      const lang = fence[1] ?? '';
      const codeLines: string[] = [];
      i++;
      while (i < lines.length && !lines[i]!.trim().startsWith('```')) {
        codeLines.push(lines[i]!);
        i++;
      }
      if (i < lines.length) i++;
      blocks.push(<CodeBlock key={`b-${blocks.length}`} lang={lang} code={codeLines.join('\n')} />);
      continue;
    }

    // Horizontal rule
    if (/^\s*(?:---+|___+|\*\*\*+)\s*$/.test(line)) {
      blocks.push(<hr key={`b-${blocks.length}`} />);
      i++;
      continue;
    }

    // Headings
    const heading = /^(#{1,4})\s+(.+)$/.exec(line.trim());
    if (heading) {
      const level = heading[1]!.length;
      const children = renderInline(heading[2]!, `h-${i}`);
      if (level === 1) blocks.push(<h1 key={`b-${blocks.length}`}>{children}</h1>);
      else if (level === 2) blocks.push(<h2 key={`b-${blocks.length}`}>{children}</h2>);
      else if (level === 3) blocks.push(<h3 key={`b-${blocks.length}`}>{children}</h3>);
      else blocks.push(<h4 key={`b-${blocks.length}`}>{children}</h4>);
      i++;
      continue;
    }

    // GFM Table
    if (line.includes('|') && i + 1 < lines.length && isTableSeparator(lines[i + 1]!)) {
      const headers = splitTableRow(line);
      i += 2;
      const rows: string[][] = [];
      while (i < lines.length && lines[i]!.includes('|') && lines[i]!.trim() !== '') {
        rows.push(splitTableRow(lines[i]!));
        i++;
      }
      blocks.push(
        <div key={`b-${blocks.length}`} className="md-table-wrap">
          <table className="md-table">
            <thead>
              <tr>
                {headers.map((h, ci) => (
                  <th key={ci}>{renderInline(h, `th-${i}-${ci}`)}</th>
                ))}
              </tr>
            </thead>
            <tbody>
              {rows.map((row, ri) => (
                <tr key={ri}>
                  {headers.map((_, ci) => (
                    <td key={ci}>{renderInline(row[ci] ?? '', `td-${i}-${ri}-${ci}`)}</td>
                  ))}
                </tr>
              ))}
            </tbody>
          </table>
        </div>,
      );
      continue;
    }

    // Blockquote
    if (line.trim().startsWith('>')) {
      const quoteLines: string[] = [];
      while (i < lines.length && lines[i]!.trim().startsWith('>')) {
        quoteLines.push(lines[i]!.trim().replace(/^>\s?/, ''));
        i++;
      }
      blocks.push(
        <blockquote key={`b-${blocks.length}`}>
          {quoteLines.map((ql, qi) => (
            <p key={qi}>{renderInline(ql, `bq-${i}-${qi}`)}</p>
          ))}
        </blockquote>,
      );
      continue;
    }

    // Unordered list
    if (/^\s*[-*•]\s+/.test(line)) {
      const items: string[] = [];
      while (i < lines.length && /^\s*[-*•]\s+/.test(lines[i]!)) {
        items.push(lines[i]!.replace(/^\s*[-*•]\s+/, ''));
        i++;
      }
      blocks.push(
        <ul key={`b-${blocks.length}`}>
          {items.map((item, li) => (
            <li key={li}>{renderInline(item, `ul-${i}-${li}`)}</li>
          ))}
        </ul>,
      );
      continue;
    }

    // Ordered list
    if (/^\s*\d+\.\s+/.test(line)) {
      const items: string[] = [];
      while (i < lines.length && /^\s*\d+\.\s+/.test(lines[i]!)) {
        items.push(lines[i]!.replace(/^\s*\d+\.\s+/, ''));
        i++;
      }
      blocks.push(
        <ol key={`b-${blocks.length}`}>
          {items.map((item, li) => (
            <li key={li}>{renderInline(item, `ol-${i}-${li}`)}</li>
          ))}
        </ol>,
      );
      continue;
    }

    // Paragraph
    const paraLines: string[] = [line];
    i++;
    while (
      i < lines.length &&
      lines[i]!.trim() !== '' &&
      !/^```/.test(lines[i]!.trim()) &&
      !/^#{1,4}\s+/.test(lines[i]!.trim()) &&
      !/^\s*[-*•]\s+/.test(lines[i]!) &&
      !/^\s*\d+\.\s+/.test(lines[i]!) &&
      !lines[i]!.trim().startsWith('>') &&
      !(lines[i]!.includes('|') && i + 1 < lines.length && isTableSeparator(lines[i + 1]!))
    ) {
      paraLines.push(lines[i]!);
      i++;
    }
    blocks.push(<p key={`b-${blocks.length}`}>{renderInline(paraLines.join('\n'), `p-${i}`)}</p>);
  }

  return <div className={`md-view${className ? ` ${className}` : ''}`}>{blocks}</div>;
}
