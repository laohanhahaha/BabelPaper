/**
 * Antigravity-inspired Document Agent conversation pane: centered airy reading
 * column, live collapsible tool-execution traces, inline Artifact cards,
 * clickable [p.N] citations, auditable verified-sources provenance bar, and
 * a floating pill composer supporting multi-file multimodal/structured uploads.
 */

import { useEffect, useRef, useState } from 'react';
import type {
  AgentArtifact,
  AgentAttachment,
  AgentMessage,
  AgentSubagentRun,
  AgentToolTrace,
  SubagentRole,
} from '@babelpaper/engine';
import { useAgentStore } from '../store/agentStore';
import { useDocumentStore } from '../store/documentStore';
import { useUiStore } from '../store/uiStore';
import { attachmentFileUrl } from '../platform';
import { gotoPage } from '../controllers/navigation';
import { MarkdownView } from './MarkdownView';
import { ModelEffortPicker } from './ModelEffortPicker';
import {
  IconArrowUp,
  IconArtifact,
  IconCheck,
  IconChevronDown,
  IconChevronRight,
  IconClose,
  IconCopy,
  IconDockRight,
  IconExternalLink,
  IconFile,
  IconFloatSheet,
  IconGlobe,
  IconImage,
  IconMinimizeCapsule,
  IconPlus,
  IconReticle,
  IconSparkle,
  IconStop,
  IconTable,
} from './icons';

const COMPOSER_ACCEPT =
  'image/*,.pdf,.csv,.tsv,.xlsx,.docx,.pptx,.json,.yaml,.yml,.xml,.svd,.dts,.dtsi,.md,.txt,.log,.h,.hpp,.c,.cpp,.py,.ts,.js';

function formatBytes(n: number): string {
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(0)} KB`;
  return `${(n / 1024 / 1024).toFixed(1)} MB`;
}

function AttachmentBadgeIcon({ kind }: { kind: AgentAttachment['kind'] }) {
  if (kind === 'image') return <IconImage size={13} />;
  if (kind === 'table') return <IconTable size={13} />;
  return <IconFile size={13} />;
}

const SUBAGENT_ROLE_LABEL: Record<SubagentRole, string> = {
  researcher: '研究员',
  table_analyst: '表格分析',
  cross_doc_analyst: '跨文档',
  literature_scout: '文献侦察',
  verifier: '事实核验官',
};

function SubagentBoard({ subagents }: { subagents: readonly AgentSubagentRun[] }) {
  const [expanded, setExpanded] = useState(false);
  const [openWorkerId, setOpenWorkerId] = useState<string | null>(null);
  if (subagents.length === 0) return null;

  const runningCount = subagents.filter((s) => s.status === 'running' || s.status === 'queued').length;
  const isRunning = runningCount > 0;
  const hasVerifier = subagents.some((s) => s.role === 'verifier');

  return (
    <div className={`subagent-board${isRunning ? ' running' : ''}`}>
      <button type="button" className="subagent-board-toggle" onClick={() => setExpanded((v) => !v)}>
        {expanded || isRunning ? <IconChevronDown size={13} /> : <IconChevronRight size={13} />}
        <span className={`tool-dot ${isRunning ? 'running' : 'done'}`} />
        <span className="subagent-board-label">
          {isRunning
            ? `多 Agent 并行协同中（${runningCount}/${subagents.length} 运行中）`
            : `已协同 ${subagents.length} 个专家子 Agent${hasVerifier ? ' · 含独立事实核验' : ''}`}
        </span>
      </button>
      {(expanded || isRunning) && (
        <div className="subagent-grid">
          {subagents.map((sa) => {
            const workerOpen = openWorkerId === sa.id;
            return (
              <div key={sa.id} className={`subagent-card role-${sa.role} s-${sa.status}`}>
                <div className="subagent-card-head">
                  <span className={`tool-dot ${sa.status === 'queued' ? 'running' : sa.status}`} />
                  <span className={`subagent-role-badge role-${sa.role}`}>
                    {SUBAGENT_ROLE_LABEL[sa.role] ?? sa.role}
                  </span>
                  <strong className="subagent-card-title" title={sa.goal}>
                    {sa.title}
                  </strong>
                  {sa.durationMs !== undefined && (
                    <span className="tool-trace-ms">{(sa.durationMs / 1000).toFixed(1)}s</span>
                  )}
                </div>

                {sa.currentStep ? (
                  <div className="subagent-step">{sa.currentStep}</div>
                ) : sa.error ? (
                  <div className="subagent-error">{sa.error}</div>
                ) : (
                  <div className="subagent-summary">
                    {sa.verdict && (
                      <span className={`subagent-verdict v-${sa.verdict}`}>
                        {sa.verdict === 'verified' ? '✓ 核验通过' : sa.verdict === 'needs_revision' ? '⚠ 发现差异' : '待复核'}
                      </span>
                    )}
                    {sa.summary && <span>{sa.summary}</span>}
                  </div>
                )}

                <div className="subagent-card-foot">
                  {sa.citedPages.slice(0, 5).map((p) => (
                    <button key={p} type="button" className="md-cite subtle" onClick={() => gotoPage(p)}>
                      p.{p + 1}
                    </button>
                  ))}
                  {sa.toolTraces.length > 0 && (
                    <button
                      type="button"
                      className="link-btn subagent-trace-btn"
                      onClick={() => setOpenWorkerId(workerOpen ? null : sa.id)}
                    >
                      {workerOpen ? '收起步骤' : `${sa.toolTraces.length} 步工具`}
                    </button>
                  )}
                </div>

                {workerOpen && sa.toolTraces.length > 0 && (
                  <ul className="subagent-mini-traces">
                    {sa.toolTraces.map((t) => (
                      <li key={t.id} className={`tool-trace s-${t.status}`}>
                        <span className="tool-trace-head">
                          <span className={`tool-dot ${t.status}`} />
                          <span className="tool-trace-title">{t.summary ?? t.name}</span>
                        </span>
                        {t.resultPreview && <span className="tool-trace-preview">{t.resultPreview}</span>}
                      </li>
                    ))}
                  </ul>
                )}
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}

function ToolTraceList({ traces }: { traces: AgentToolTrace[] }) {
  const [expanded, setExpanded] = useState(false);
  if (traces.length === 0) return null;
  const running = traces.some((t) => t.status === 'running');
  const latest = traces[traces.length - 1]!;

  return (
    <div className={`tool-traces${running ? ' running' : ''}`}>
      <button type="button" className="tool-traces-toggle" onClick={() => setExpanded((v) => !v)}>
        {expanded ? <IconChevronDown size={13} /> : <IconChevronRight size={13} />}
        <span className={`tool-dot ${running ? 'running' : 'done'}`} />
        <span className="tool-traces-label">
          {running
            ? `正在执行：${latest.summary ?? latest.name}…`
            : `已调用 ${traces.length} 项文档工具`}
        </span>
      </button>
      {(expanded || running) && (
        <ul className="tool-traces-items">
          {traces.map((t) => (
            <li key={t.id} className={`tool-trace s-${t.status}`}>
              <span className="tool-trace-head">
                <span className={`tool-dot ${t.status}`} />
                <span className="tool-trace-title">{t.summary ?? t.name}</span>
                {t.durationMs !== undefined && <span className="tool-trace-ms">{(t.durationMs / 1000).toFixed(1)}s</span>}
              </span>
              {t.resultPreview && <span className="tool-trace-preview">{t.resultPreview}</span>}
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

const ARTIFACT_KIND_LABELS: Record<string, string> = {
  summary: '摘要',
  table: '表格',
  comparison: '跨文献对比',
  glossary: '术语表',
  notes: '笔记',
  analysis: '深度解析',
  walkthrough: '交互导读',
  presentation: '演示 PPT',
};

const EVIDENCE_METHOD_LABEL: Record<string, string> = {
  read: '精读',
  image: '看图',
  verify: '字面核验',
  sql: 'SQL查询',
  search: '检索',
  web: '联网',
  literature: '文献',
};

function MessageCard({
  message,
  artifactsById,
  attachmentsById,
  onPreviewImage,
}: {
  message: AgentMessage;
  artifactsById: Map<string, AgentArtifact>;
  attachmentsById: Map<string, AgentAttachment>;
  onPreviewImage: (att: AgentAttachment) => void;
}) {
  const openArtifact = useAgentStore((s) => s.openArtifact);
  const [copied, setCopied] = useState(false);

  if (message.role === 'user') {
    const msgAttachments = (message.attachmentIds ?? [])
      .map((id) => attachmentsById.get(id))
      .filter((a): a is AgentAttachment => !!a);

    return (
      <div className="agent-msg user">
        {msgAttachments.length > 0 && (
          <div className="msg-attachments">
            {msgAttachments.map((att) =>
              att.kind === 'image' ? (
                <button
                  key={att.id}
                  type="button"
                  className="msg-att-img-btn"
                  title={`${att.fileName} (${att.summary.preview})`}
                  onClick={() => onPreviewImage(att)}
                >
                  <img src={attachmentFileUrl(att.id)} alt={att.fileName} />
                </button>
              ) : (
                <span key={att.id} className="msg-att-pill" title={att.summary.preview}>
                  <AttachmentBadgeIcon kind={att.kind} />
                  <span>{att.fileName}</span>
                </span>
              ),
            )}
          </div>
        )}
        <div className="agent-user-bubble">{message.content}</div>
      </div>
    );
  }

  const linkedArtifacts = message.artifactIds
    .map((id) => artifactsById.get(id))
    .filter((a): a is AgentArtifact => !!a);

  const evidencePages = message.evidencePages ?? [];
  const evidenceSources = message.evidenceSources ?? [];
  const hasEvidence = evidencePages.length > 0 || evidenceSources.length > 0;
  const verifiedSet = new Set(evidencePages.map((e) => e.pageIndex));
  const extraCitations = message.citations.filter((p) => !verifiedSet.has(p));

  return (
    <div className="agent-msg assistant">
      {message.subagents && message.subagents.length > 0 && <SubagentBoard subagents={message.subagents} />}
      <ToolTraceList traces={message.toolTraces} />
      <MarkdownView content={message.content} />
      {linkedArtifacts.length > 0 && (
        <div className="agent-artifact-cards">
          {linkedArtifacts.map((art) => (
            <button key={art.id} type="button" className="agent-artifact-card" onClick={() => openArtifact(art.id)}>
              <IconArtifact size={15} />
              <div className="agent-artifact-meta">
                <strong>{art.title}</strong>
                <span>
                  {ARTIFACT_KIND_LABELS[art.kind] ?? art.kind}
                  {art.citations.length > 0 ? ` · 引用 ${art.citations.length} 页` : ''}
                </span>
              </div>
              <span className="agent-artifact-open">
                {art.kind === 'walkthrough' ? '开始导读' : art.kind === 'presentation' ? '预览/下载 PPT' : '查看'}
              </span>
            </button>
          ))}
        </div>
      )}
      {hasEvidence && (
        <div className="agent-evidence-bar" title="本轮回复经由文档与附件工具实际核验过的来源">
          <span className="agent-evidence-label">
            <IconCheck size={12} /> 已核验来源
          </span>
          <div className="agent-evidence-pills">
            {evidencePages.slice(0, 8).map((ev) => (
              <button
                key={`p-${ev.pageIndex}`}
                type="button"
                className="agent-evidence-pill"
                onClick={() => gotoPage(ev.pageIndex)}
              >
                <strong>p.{ev.pageIndex + 1}</strong>
                <span>{ev.methods.map((m) => EVIDENCE_METHOD_LABEL[m] ?? m).join('·')}</span>
              </button>
            ))}
            {evidenceSources.slice(0, 8).map((src) =>
              src.url ? (
                <a
                  key={`s-${src.sourceId}`}
                  href={src.url}
                  target="_blank"
                  rel="noopener noreferrer"
                  className={`agent-evidence-pill source link kind-${src.kind}`}
                  title={`${src.label}\n${src.url}`}
                >
                  <strong>{src.label.slice(0, 26)}</strong>
                  <span>{src.methods.map((m) => EVIDENCE_METHOD_LABEL[m] ?? m).join('·')}</span>
                  <IconExternalLink size={10} />
                </a>
              ) : (
                <span key={`s-${src.sourceId}`} className="agent-evidence-pill source" title={src.label}>
                  <strong>{src.label.slice(0, 24)}</strong>
                  <span>{src.methods.map((m) => EVIDENCE_METHOD_LABEL[m] ?? m).join('·')}</span>
                </span>
              ),
            )}
          </div>
        </div>
      )}
      <div className="agent-msg-foot">
        {(evidencePages.length > 0 ? extraCitations : message.citations).slice(0, 6).map((p) => (
          <button key={p} type="button" className="md-cite subtle" onClick={() => gotoPage(p)}>
            p.{p + 1}
          </button>
        ))}
        {message.contextStats && (
          <span
            className="agent-ctx-pill"
            title={[
              `本轮估算上下文：${message.contextStats.estimatedInputTokens.toLocaleString()} / ${message.contextStats.contextWindowTokens.toLocaleString()} tokens (${message.contextStats.utilizationPct}%)`,
              `固定缓存前缀：~${message.contextStats.pinnedPrefixTokens.toLocaleString()} tokens`,
              message.contextStats.cacheReadTokens > 0
                ? `服务端缓存命中：${message.contextStats.cacheReadTokens.toLocaleString()} tokens`
                : null,
              message.contextStats.offloadedObservations > 0
                ? `大结果无损卸载：${message.contextStats.offloadedObservations} 个句柄`
                : null,
              message.contextStats.compactedMessages > 0
                ? `早期对话滚动折叠：${message.contextStats.compactedMessages} 条`
                : null,
            ]
              .filter(Boolean)
              .join('\n')}
          >
            {`${(message.contextStats.estimatedInputTokens / 1000).toFixed(1)}K / ${Math.round(message.contextStats.contextWindowTokens / 1000)}K`}
            {message.contextStats.cacheReadTokens > 0
              ? ` · 缓存 ${(message.contextStats.cacheReadTokens / 1000).toFixed(1)}K`
              : ''}
            {message.contextStats.offloadedObservations > 0
              ? ` · 卸载 ${message.contextStats.offloadedObservations}`
              : ''}
          </span>
        )}
        <button
          type="button"
          className="icon-btn tiny"
          title="复制回复"
          onClick={() => {
            void navigator.clipboard.writeText(message.content);
            setCopied(true);
            setTimeout(() => setCopied(false), 1500);
          }}
        >
          {copied ? <IconCheck size={13} /> : <IconCopy size={13} />}
        </button>
      </div>
    </div>
  );
}

export function AgentPane({
  mode = 'full',
  autoFocusToken,
}: {
  mode?: 'sheet' | 'docked' | 'full';
  autoFocusToken?: number;
} = {}) {
  const doc = useDocumentStore((s) => s.doc);
  const currentPage = useUiStore((s) => s.currentPage);
  const setUi = useUiStore((s) => s.set);
  const activeSession = useAgentStore((s) => s.sessions.find((x) => x.id === s.activeSessionId) ?? null);
  const createSession = useAgentStore((s) => s.createSession);
  const messages = useAgentStore((s) => s.messages);
  const artifacts = useAgentStore((s) => s.artifacts);
  const attachments = useAgentStore((s) => s.attachments);
  const stagedIds = useAgentStore((s) => s.stagedAttachmentIds);
  const uploadingCount = useAgentStore((s) => s.uploadingAttachments);
  const streaming = useAgentStore((s) => s.streaming);
  const runError = useAgentStore((s) => s.runError);
  const draft = useAgentStore((s) => s.composerDraft);
  const attached = useAgentStore((s) => s.attachedSelection);
  const webSearch = useAgentStore((s) => s.webSearchEnabled);
  const multiAgentMode = useAgentStore((s) => s.multiAgentMode);
  const skills = useAgentStore((s) => s.skills);
  const activeSkillId = useAgentStore((s) => s.activeSkillId);
  const setDraft = useAgentStore((s) => s.setComposerDraft);
  const setAttached = useAgentStore((s) => s.setAttachedSelection);
  const setWebSearch = useAgentStore((s) => s.setWebSearchEnabled);
  const setMultiAgentMode = useAgentStore((s) => s.setMultiAgentMode);
  const setActiveSkillId = useAgentStore((s) => s.setActiveSkillId);
  const loadSkills = useAgentStore((s) => s.loadSkills);
  const uploadAttachments = useAgentStore((s) => s.uploadAttachments);
  const unstageAttachment = useAgentStore((s) => s.unstageAttachment);
  const removeAttachment = useAgentStore((s) => s.removeAttachment);
  const sendMessage = useAgentStore((s) => s.sendMessage);
  const cancelRun = useAgentStore((s) => s.cancelRun);

  const [draggingComposer, setDraggingComposer] = useState(false);
  const [previewImg, setPreviewImg] = useState<AgentAttachment | null>(null);
  const [skillMenuOpen, setSkillMenuOpen] = useState(false);
  const [slashIdx, setSlashIdx] = useState(0);
  const streamRef = useRef<HTMLDivElement>(null);
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const skillMenuRef = useRef<HTMLDivElement>(null);

  const enabledSkills = skills.filter((sk) => sk.enabled);
  const activeSkill = activeSkillId ? (enabledSkills.find((sk) => sk.id === activeSkillId) ?? null) : null;
  const slashQueryMatch = /^\/([a-z0-9_-]*)$/i.exec(draft.trimStart());
  const slashMatches = slashQueryMatch
    ? enabledSkills.filter((sk) => {
        const q = slashQueryMatch[1]!.toLowerCase();
        return !q || sk.slashCommand.slice(1).toLowerCase().includes(q) || sk.name.toLowerCase().includes(q);
      })
    : [];

  useEffect(() => {
    if (skills.length === 0) void loadSkills();
  }, [skills.length, loadSkills]);

  useEffect(() => {
    if (!skillMenuOpen) return;
    const onDown = (e: MouseEvent) => {
      if (skillMenuRef.current && !skillMenuRef.current.contains(e.target as Node)) {
        setSkillMenuOpen(false);
      }
    };
    window.addEventListener('mousedown', onDown);
    return () => window.removeEventListener('mousedown', onDown);
  }, [skillMenuOpen]);

  useEffect(() => {
    setSlashIdx(0);
  }, [draft]);

  const artifactsById = new Map(artifacts.map((a) => [a.id, a]));
  const attachmentsById = new Map(attachments.map((a) => [a.id, a]));
  const stagedAttachments = stagedIds
    .map((id) => attachmentsById.get(id))
    .filter((a): a is AgentAttachment => !!a);
  const stagedSet = new Set(stagedIds);
  const sessionMountedAttachments = attachments.filter((a) => !stagedSet.has(a.id));

  useEffect(() => {
    const el = streamRef.current;
    if (el) el.scrollTop = el.scrollHeight;
  }, [messages.length, streaming?.text, streaming?.toolTraces.length]);

  useEffect(() => {
    const el = textareaRef.current;
    if (!el) return;
    el.style.height = 'auto';
    el.style.height = `${Math.min(180, Math.max(44, el.scrollHeight))}px`;
  }, [draft]);

  useEffect(() => {
    if (attached) textareaRef.current?.focus();
  }, [attached]);

  useEffect(() => {
    if (!autoFocusToken) return;
    const t = setTimeout(() => textareaRef.current?.focus(), 120);
    return () => clearTimeout(t);
  }, [autoFocusToken]);

  const canSend =
    !!doc && !streaming && uploadingCount === 0 && (draft.trim().length > 0 || stagedIds.length > 0 || !!activeSkill);
  const submit = () => {
    if (!canSend) return;
    const effective =
      draft.trim() || (activeSkill ? `请使用技能「${activeSkill.name}」为当前文档执行完整分析与产出。` : '');
    void sendMessage(effective);
  };

  const pageNum = currentPage + 1;
  const isLongDoc = (doc?.pageCount ?? 0) > 40;
  const quickPrompts = isLongDoc
    ? [
        `/walkthrough 先带我做一份 ${doc?.pageCount} 页手册的交互式核心模块导读`,
        `/register-audit 帮我核查当前第 ${pageNum} 页涉及的关键寄存器与初始化约束`,
        `/ppt 为本手册核心架构和关键外设生成一份带原图裁剪的技术汇报 PPT`,
        `帮我翻译当前第 ${pageNum} 页，并提取本页关键专业术语存入术语表`,
      ]
    : [
        `/walkthrough 用交互式导读带我 5 分钟吃透这篇论文的核心脉络与关键图表`,
        `/ppt 为这篇论文生成一份 16:9 组会汇报 PPT（自动裁剪嵌入原论文核心架构图与实验表）`,
        `/deep-dive 用顶会三遍精读法深度拆解本文的方法与消融实验`,
        `翻译当前第 ${pageNum} 页（保留公式和图表原样）`,
      ];

  return (
    <div className={`agent-pane mode-${mode}`}>
      {(mode === 'sheet' || mode === 'docked') && (
        <div className="agent-sheet-head">
          <div className="agent-sheet-title-wrap">
            <IconReticle size={14} />
            <span className="agent-sheet-title">{activeSession?.title || '原文研读与溯源'}</span>
          </div>
          <div className="agent-sheet-actions">
            {doc && (
              <button
                type="button"
                className="capsule-icon-btn tactile"
                title="新建对话"
                onClick={() => void createSession(doc.docId, '新对话')}
              >
                <IconPlus size={13} />
              </button>
            )}
            {mode === 'sheet' ? (
              <>
                <button
                  type="button"
                  className="capsule-icon-btn tactile"
                  title="固定到右侧并排阅读"
                  onClick={() => setUi({ workspaceMode: 'split', agentSheetOpen: false })}
                >
                  <IconDockRight size={14} />
                </button>
                <button
                  type="button"
                  className="agent-collapse-pill tactile"
                  title="缩回底部灵动胶囊 (Esc)"
                  onClick={() => setUi({ agentSheetOpen: false })}
                >
                  <IconMinimizeCapsule size={13} />
                  <span>收起</span>
                </button>
              </>
            ) : (
              <button
                type="button"
                className="agent-collapse-pill tactile"
                title="转为悬浮灵动抽屉"
                onClick={() => setUi({ workspaceMode: 'reader', agentSheetOpen: true })}
              >
                <IconFloatSheet size={13} />
                <span>悬浮</span>
              </button>
            )}
          </div>
        </div>
      )}

      <div className="agent-stream" ref={streamRef}>
        <ActiveResearchWorkspaceBanner />
        <div className="agent-column">
          {messages.length === 0 && !streaming && (
            <div className="agent-empty">
              <div className="agent-empty-icon">
                <IconReticle size={20} />
              </div>
              <h2>原文研读与溯源</h2>
              <p className="muted">
                {doc
                  ? `已挂载《${doc.title}》（${doc.pageCount} 页 · 当前第 ${pageNum} 页）。可直接全书检索、高清看图、按需翻译，或点击左下角 + 上传图片/表格/勘误表联合分析。`
                  : '打开任意论文或千页芯片手册，即可用 Agent 进行检索、精读、看图和定向翻译。'}
              </p>
              {doc && (
                <div className="agent-suggestions">
                  {quickPrompts.map((prompt, idx) => (
                    <button key={idx} type="button" className="agent-suggestion" onClick={() => void sendMessage(prompt)}>
                      <span>{prompt}</span>
                    </button>
                  ))}
                </div>
              )}
            </div>
          )}

          {messages.map((msg) => (
            <MessageCard
              key={msg.id}
              message={msg}
              artifactsById={artifactsById}
              attachmentsById={attachmentsById}
              onPreviewImage={setPreviewImg}
            />
          ))}

          {streaming && (
            <div className="agent-msg assistant streaming">
              {streaming.subagents.length > 0 && <SubagentBoard subagents={streaming.subagents} />}
              <ToolTraceList traces={streaming.toolTraces} />
              {streaming.text ? (
                <MarkdownView content={streaming.text} />
              ) : (
                <div className="agent-thinking">
                  <span className="tool-dot running" />
                  {streaming.subagents.some((s) => s.status === 'running')
                    ? '正在并行协同子 Agent 查证文档…'
                    : '正在思考并检索文档…'}
                </div>
              )}
            </div>
          )}

          {runError && (
            <div className="agent-error" role="alert">
              {runError}
            </div>
          )}
        </div>
      </div>

      <div className="agent-composer-wrap">
        {sessionMountedAttachments.length > 0 && (
          <div className="session-att-bar" title="本会话已挂载的补充文件，Agent 随时可检索或 SQL 查证">
            <span className="session-att-title">会话附件 ({sessionMountedAttachments.length})</span>
            <div className="session-att-list">
              {sessionMountedAttachments.map((att) => (
                <span key={att.id} className="session-att-chip" title={`${att.fileName} · ${att.summary.preview}`}>
                  {att.kind === 'image' ? (
                    <button type="button" className="session-att-open" onClick={() => setPreviewImg(att)}>
                      <AttachmentBadgeIcon kind={att.kind} />
                      <span>{att.fileName}</span>
                    </button>
                  ) : (
                    <>
                      <AttachmentBadgeIcon kind={att.kind} />
                      <span className="session-att-name">{att.fileName}</span>
                    </>
                  )}
                  <button
                    type="button"
                    className="icon-btn tiny"
                    title="从会话移除该附件"
                    onClick={() => void removeAttachment(att.id)}
                  >
                    <IconClose size={11} />
                  </button>
                </span>
              ))}
            </div>
          </div>
        )}

        <div
          className={`agent-composer${draggingComposer ? ' dragging' : ''}`}
          onDragOver={(e) => {
            e.preventDefault();
            e.stopPropagation();
            setDraggingComposer(true);
          }}
          onDragLeave={(e) => {
            e.stopPropagation();
            if (e.currentTarget === e.target) setDraggingComposer(false);
          }}
          onDrop={(e) => {
            e.preventDefault();
            e.stopPropagation();
            setDraggingComposer(false);
            if (e.dataTransfer.files.length > 0) {
              void uploadAttachments(e.dataTransfer.files);
            }
          }}
        >
          {activeSkill && (
            <div className="composer-skill-banner">
              <IconSparkle size={12} />
              <code className="composer-skill-slash">{activeSkill.slashCommand}</code>
              <span className="composer-skill-name">{activeSkill.name}</span>
              <span className="composer-skill-desc">{activeSkill.description}</span>
              <button
                type="button"
                className="icon-btn tiny"
                title="取消本次技能"
                onClick={() => setActiveSkillId(null)}
              >
                <IconClose size={12} />
              </button>
            </div>
          )}

          {slashMatches.length > 0 && (
            <div className="composer-slash-menu" role="listbox" aria-label="技能快捷指令">
              {slashMatches.map((sk, idx) => (
                <button
                  key={sk.id}
                  type="button"
                  role="option"
                  aria-selected={idx === slashIdx}
                  className={`composer-slash-item${idx === slashIdx ? ' active' : ''}`}
                  onMouseDown={(e) => {
                    e.preventDefault();
                    setActiveSkillId(sk.id);
                    setDraft('');
                    textareaRef.current?.focus();
                  }}
                >
                  <code className="composer-skill-slash">{sk.slashCommand}</code>
                  <strong>{sk.name}</strong>
                  <span>{sk.description}</span>
                </button>
              ))}
            </div>
          )}

          {attached && (
            <div className="composer-attachment">
              <span className="composer-attachment-tag">
                引用选区{attached.pageIndex !== undefined ? ` · p.${attached.pageIndex + 1}` : ''}
              </span>
              <span className="composer-attachment-text">{attached.text}</span>
              <button type="button" className="icon-btn tiny" title="移除引用" onClick={() => setAttached(null)}>
                <IconClose size={12} />
              </button>
            </div>
          )}

          {(stagedAttachments.length > 0 || uploadingCount > 0) && (
            <div className="composer-attachments">
              {stagedAttachments.map((att) => (
                <div key={att.id} className="att-chip" title={att.summary.preview}>
                  {att.kind === 'image' ? (
                    <button type="button" className="att-thumb-btn" onClick={() => setPreviewImg(att)}>
                      <img className="att-thumb" src={attachmentFileUrl(att.id)} alt={att.fileName} />
                    </button>
                  ) : (
                    <span className="att-kind-icon">
                      <AttachmentBadgeIcon kind={att.kind} />
                    </span>
                  )}
                  <div className="att-meta">
                    <span className="att-name">{att.fileName}</span>
                    <span className="att-sub">{att.summary.preview || formatBytes(att.sizeBytes)}</span>
                  </div>
                  <button
                    type="button"
                    className="icon-btn tiny"
                    title="取消本次附带"
                    onClick={() => unstageAttachment(att.id)}
                  >
                    <IconClose size={12} />
                  </button>
                </div>
              ))}
              {uploadingCount > 0 && (
                <div className="att-chip uploading">
                  <span className="tool-dot running" />
                  <span className="att-name">正在解析 {uploadingCount} 个文件…</span>
                </div>
              )}
            </div>
          )}

          <textarea
            ref={textareaRef}
            className="composer-input"
            placeholder={
              doc
                ? `向 Document Agent 提问，输入 / 唤起技能（导读、PPT、精读…），或点 + 上传附件…`
                : '请先打开一份 PDF 文档…'
            }
            disabled={!doc}
            value={draft}
            onChange={(e) => setDraft(e.target.value)}
            onPaste={(e) => {
              const files = Array.from(e.clipboardData.files);
              if (files.length > 0) {
                e.preventDefault();
                void uploadAttachments(files);
              }
            }}
            onKeyDown={(e) => {
              if (slashMatches.length > 0) {
                if (e.key === 'ArrowDown') {
                  e.preventDefault();
                  setSlashIdx((i) => (i + 1) % slashMatches.length);
                  return;
                }
                if (e.key === 'ArrowUp') {
                  e.preventDefault();
                  setSlashIdx((i) => (i - 1 + slashMatches.length) % slashMatches.length);
                  return;
                }
                if (e.key === 'Tab' || (e.key === 'Enter' && !e.shiftKey)) {
                  e.preventDefault();
                  const chosen = slashMatches[slashIdx] ?? slashMatches[0];
                  if (chosen) {
                    setActiveSkillId(chosen.id);
                    setDraft('');
                  }
                  return;
                }
                if (e.key === 'Escape') {
                  e.preventDefault();
                  setDraft('');
                  return;
                }
              }
              if (e.key === 'Enter' && !e.shiftKey) {
                e.preventDefault();
                submit();
              }
            }}
          />
          <div className="composer-bar">
            <div className="composer-bar-left">
              <input
                ref={fileInputRef}
                type="file"
                multiple
                accept={COMPOSER_ACCEPT}
                hidden
                onChange={(e) => {
                  if (e.target.files) void uploadAttachments(e.target.files);
                  e.target.value = '';
                }}
              />
              <button
                type="button"
                className="composer-attach-btn"
                title="上传补充文件（支持图片、CSV/TSV/XLSX、JSON/YAML/XML/SVD、DOCX/PPTX、代码或参考 PDF）"
                disabled={!doc}
                onClick={() => fileInputRef.current?.click()}
              >
                <IconPlus size={14} />
              </button>
              <button
                type="button"
                className={`composer-web-btn tactile${webSearch ? ' on' : ''}`}
                aria-pressed={webSearch}
                title={
                  webSearch
                    ? '联网与学术文献检索已开启（点击关闭）'
                    : '点击开启联网与学术文献检索（厂商原生联网 + arXiv / OpenAlex / Semantic Scholar / Crossref / PubMed）'
                }
                onClick={() => setWebSearch(!webSearch)}
              >
                <IconGlobe size={13} />
                <span>联网</span>
              </button>
              <button
                type="button"
                className={`composer-web-btn tactile${multiAgentMode === 'auto' ? ' on' : ''}`}
                aria-pressed={multiAgentMode === 'auto'}
                title={
                  multiAgentMode === 'auto'
                    ? '自适应多 Agent 协作已开启：简单问题走单 Agent 快路径，复杂跨表/多文档任务自动并行调度专家子 Agent 与独立事实核验官（点击切换单 Agent）'
                    : '当前为纯单 Agent 模式（点击开启自适应多 Agent 并行协同与独立核验）'
                }
                onClick={() => setMultiAgentMode(multiAgentMode === 'auto' ? 'off' : 'auto')}
              >
                <IconReticle size={13} />
                <span>协作</span>
              </button>
              <div className="composer-skill-wrap" ref={skillMenuRef}>
                <button
                  type="button"
                  className={`composer-web-btn tactile${activeSkill || skillMenuOpen ? ' on' : ''}`}
                  aria-expanded={skillMenuOpen}
                  disabled={!doc}
                  title="选择领域技能（导读、PPT 生成、三遍精读、审稿批判、寄存器核查…）"
                  onClick={() => {
                    if (skills.length === 0) void loadSkills();
                    setSkillMenuOpen((v) => !v);
                  }}
                >
                  <IconSparkle size={13} />
                  <span>{activeSkill ? activeSkill.slashCommand : '技能'}</span>
                </button>
                {skillMenuOpen && (
                  <div className="composer-skill-popover liquid-glass" role="menu">
                    <div className="composer-skill-pop-head">
                      <span>领域技能（Progressive Disclosure）</span>
                      <button
                        type="button"
                        className="link-btn"
                        onClick={() => {
                          setSkillMenuOpen(false);
                          setUi({ settingsOpen: true, settingsTab: 'memory' });
                        }}
                      >
                        记忆与技能设置
                      </button>
                    </div>
                    <div className="composer-skill-pop-list">
                      {enabledSkills.map((sk) => (
                        <button
                          key={sk.id}
                          type="button"
                          role="menuitem"
                          className={`composer-skill-pop-item${activeSkillId === sk.id ? ' on' : ''}`}
                          onClick={() => {
                            setActiveSkillId(activeSkillId === sk.id ? null : sk.id);
                            setSkillMenuOpen(false);
                            textareaRef.current?.focus();
                          }}
                        >
                          <div className="composer-skill-pop-title">
                            <code className="composer-skill-slash">{sk.slashCommand}</code>
                            <strong>{sk.name}</strong>
                          </div>
                          <span>{sk.description}</span>
                        </button>
                      ))}
                    </div>
                  </div>
                )}
              </div>
              <ModelEffortPicker placement="up" align="left" />
            </div>
            <div className="composer-bar-right">
              {streaming ? (
                <button type="button" className="composer-send stop" title="停止生成" onClick={() => void cancelRun()}>
                  <IconStop size={13} />
                </button>
              ) : (
                <button
                  type="button"
                  className="composer-send"
                  title="发送 (Enter)"
                  disabled={!canSend}
                  onClick={submit}
                >
                  <IconArrowUp size={15} />
                </button>
              )}
            </div>
          </div>
        </div>
      </div>

      {previewImg && (
        <div className="img-lightbox" role="dialog" aria-label={previewImg.fileName} onClick={() => setPreviewImg(null)}>
          <div className="img-lightbox-card" onClick={(e) => e.stopPropagation()}>
            <div className="img-lightbox-head">
              <span>{previewImg.fileName}</span>
              <span className="muted small">{previewImg.summary.preview}</span>
              <button type="button" className="icon-btn tiny" onClick={() => setPreviewImg(null)}>
                <IconClose size={14} />
              </button>
            </div>
            <img src={attachmentFileUrl(previewImg.id)} alt={previewImg.fileName} />
          </div>
        </div>
      )}
    </div>
  );
}

function ActiveResearchWorkspaceBanner() {
  const activeWorkspaceId = useAgentStore((s) => s.activeWorkspaceId);
  const workspaces = useAgentStore((s) => s.researchWorkspaces);
  const projects = useAgentStore((s) => s.projects);
  const streaming = useAgentStore((s) => s.streaming);
  const setActiveWorkspaceId = useAgentStore((s) => s.setActiveWorkspaceId);
  const sendMessage = useAgentStore((s) => s.sendMessage);

  if (!activeWorkspaceId) return null;
  const ws = workspaces.find((w) => w.id === activeWorkspaceId);
  if (!ws) return null;

  const memberDocs = ws.docIds
    .map((id) => projects.find((p) => p.docId === id))
    .filter((p): p is NonNullable<typeof p> => Boolean(p));

  return (
    <div
      style={{
        margin: '8px 14px 4px',
        padding: '8px 11px',
        borderRadius: 10,
        border: '1px solid var(--border)',
        background: 'var(--surface-2, rgba(128,128,128,0.06))',
        display: 'flex',
        flexDirection: 'column',
        gap: 6,
      }}
    >
      <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8 }}>
        <div style={{ fontSize: 12, fontWeight: 600 }}>
          多论文研究专题：{ws.title}（{memberDocs.length} 篇）
        </div>
        <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
          <button
            type="button"
            className="btn primary"
            style={{ fontSize: 11, padding: '2px 8px' }}
            disabled={Boolean(streaming) || memberDocs.length === 0}
            onClick={() =>
              void sendMessage(
                `/compare 请对「${ws.title}」专题中的 ${memberDocs.length} 篇论文做条件对齐横向对比矩阵，梳理共识、分歧与缺失证据，并标注跨文档页码溯源。`,
              )
            }
          >
            生成对比矩阵 (/compare)
          </button>
          <button
            type="button"
            className="link-btn"
            style={{ fontSize: 11 }}
            onClick={() => setActiveWorkspaceId(null)}
          >
            退出专题
          </button>
        </div>
      </div>
      {ws.researchQuestion && (
        <div className="muted small" style={{ lineHeight: 1.4 }}>
          研究问题：{ws.researchQuestion}
        </div>
      )}
      {memberDocs.length > 0 && (
        <div style={{ display: 'flex', flexWrap: 'wrap', gap: 4 }}>
          {memberDocs.map((d) => (
            <span key={d.docId} className="md-cite" style={{ cursor: 'default' }}>
              {d.title.slice(0, 22)}
              {d.title.length > 22 ? '…' : ''}
            </span>
          ))}
        </div>
      )}
    </div>
  );
}
