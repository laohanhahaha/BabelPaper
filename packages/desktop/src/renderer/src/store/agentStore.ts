/**
 * Zustand store for the Document Agent workspace: library documents,
 * per-document conversations, live streaming runs + tool traces, structured
 * Artifacts, and full-document search.
 */

import { create } from 'zustand';
import type { ModelReasoningEffort } from '@babelpaper/core';
import type {
  AgentArtifact,
  AgentAttachment,
  AgentContextStats,
  AgentEvent,
  AgentMessage,
  AgentSession,
  AgentSubagentRun,
  AgentToolTrace,
  AgentUiAction,
  MultiAgentMode,
  ResearchWorkspace,
  SkillDefinition,
  WorkspaceDocument,
} from '@babelpaper/engine';
import {
  deleteAgentAttachment,
  deleteResearchWorkspace as deleteResearchWorkspaceApi,
  engineApiFetch,
  fetchManagedDocPdf,
  hasEngineApi,
  listAgentAttachments,
  listAgentSkills,
  listResearchWorkspaces,
  listWebPapers,
  saveResearchWorkspace as saveResearchWorkspaceApi,
  searchDocText,
  uploadAgentAttachment,
  type WebPaperEntry,
  type WebSearchMode,
  type WebSearchResult,
} from '../platform';
import { gotoPage } from '../controllers/navigation';
import { useDocumentStore } from './documentStore';
import { useSettingsStore } from './settingsStore';
import { useUiStore } from './uiStore';

export interface AttachedSelection {
  text: string;
  pageIndex?: number;
  nodeId?: string;
}

export interface StreamingRun {
  runId: string;
  sessionId: string;
  text: string;
  toolTraces: AgentToolTrace[];
  subagents: AgentSubagentRun[];
  contextStats?: AgentContextStats;
}

export interface AgentWorkspaceState {
  library: WebPaperEntry[];
  projects: WorkspaceDocument[];
  researchWorkspaces: ResearchWorkspace[];
  activeWorkspaceId: string | null;
  sessions: AgentSession[];
  activeSessionId: string | null;
  messages: AgentMessage[];
  artifacts: AgentArtifact[];
  attachments: AgentAttachment[];
  stagedAttachmentIds: string[];
  uploadingAttachments: number;
  openArtifactId: string | null;
  streaming: StreamingRun | null;
  runError: string | null;
  composerDraft: string;
  attachedSelection: AttachedSelection | null;
  reasoningEffort: ModelReasoningEffort;
  webSearchEnabled: boolean;
  multiAgentMode: MultiAgentMode;
  skills: SkillDefinition[];
  activeSkillId: string | null;
  memoryRefreshToken: number;
  searchQuery: string;
  searchMode: WebSearchMode;
  searchResult: WebSearchResult | null;
  searching: boolean;

  loadLibrary(): Promise<void>;
  refreshWorkspace(): Promise<void>;
  loadResearchWorkspaces(): Promise<void>;
  saveResearchWorkspace(input: { id?: string; title: string; researchQuestion?: string; docIds: string[] }): Promise<ResearchWorkspace | null>;
  deleteResearchWorkspace(id: string): Promise<void>;
  setActiveWorkspaceId(id: string | null): void;
  renameProject(docId: string, title: string): Promise<void>;
  updateProjectMeta(
    docId: string,
    patch: { title?: string; pinned?: boolean; tags?: string[]; lastPage?: number },
  ): Promise<void>;
  removeProject(docId: string, purgeFiles?: boolean): Promise<void>;
  loadForDocument(docId: string | null, preferredSessionId?: string): Promise<void>;
  createSession(docId: string, title?: string): Promise<AgentSession | null>;
  selectSession(sessionId: string): Promise<void>;
  deleteSession(sessionId: string): Promise<void>;
  uploadAttachments(files: FileList | File[]): Promise<AgentAttachment[]>;
  unstageAttachment(attachmentId: string): void;
  removeAttachment(attachmentId: string): Promise<void>;
  sendMessage(prompt: string, explicitAttachmentIds?: string[]): Promise<void>;
  cancelRun(): Promise<void>;
  deleteArtifact(artifactId: string): Promise<void>;
  openArtifact(artifactId: string | null): void;
  setComposerDraft(draft: string): void;
  setAttachedSelection(sel: AttachedSelection | null): void;
  setReasoningEffort(effort: ModelReasoningEffort): void;
  setWebSearchEnabled(enabled: boolean): void;
  setMultiAgentMode(mode: MultiAgentMode): void;
  loadSkills(): Promise<void>;
  setActiveSkillId(skillId: string | null): void;
  askAboutSelection(sel: AttachedSelection, defaultPrompt?: string): void;
  setSearchMode(mode: WebSearchMode): void;
  runSearch(query: string, mode?: WebSearchMode): Promise<void>;
  clearSearch(): void;
}

let activeAbort: AbortController | null = null;

export const useAgentStore = create<AgentWorkspaceState>((set, get) => ({
  library: [],
  projects: [],
  researchWorkspaces: [],
  activeWorkspaceId: null,
  sessions: [],
  activeSessionId: null,
  messages: [],
  artifacts: [],
  attachments: [],
  stagedAttachmentIds: [],
  uploadingAttachments: 0,
  openArtifactId: null,
  streaming: null,
  runError: null,
  composerDraft: '',
  attachedSelection: null,
  reasoningEffort: 'medium',
  webSearchEnabled: true,
  multiAgentMode: 'auto',
  skills: [],
  activeSkillId: null,
  memoryRefreshToken: 0,
  searchQuery: '',
  searchMode: 'auto',
  searchResult: null,
  searching: false,

  async loadLibrary() {
    if (!hasEngineApi) return;
    const [papers] = await Promise.all([listWebPapers().catch(() => []), get().refreshWorkspace(), get().loadSkills()]);
    set({ library: papers });
  },

  async loadSkills() {
    if (!hasEngineApi) return;
    const skills = await listAgentSkills().catch(() => []);
    set((s) => ({
      skills,
      activeSkillId:
        s.activeSkillId && skills.some((sk) => sk.id === s.activeSkillId && sk.enabled) ? s.activeSkillId : null,
    }));
  },

  setActiveSkillId(skillId) {
    set({ activeSkillId: skillId });
  },

  async refreshWorkspace() {
    if (!hasEngineApi) return;
    const [res, workspaces] = await Promise.all([
      engineApiFetch('/api/web/workspace')
        .then((r) => (r.ok ? r.json() : { projects: [] }))
        .catch(() => ({ projects: [] })),
      listResearchWorkspaces().catch(() => []),
    ]);
    set((s) => ({
      projects: ((res as { projects?: WorkspaceDocument[] }).projects ?? []) as WorkspaceDocument[],
      researchWorkspaces: workspaces,
      activeWorkspaceId:
        s.activeWorkspaceId && workspaces.some((w) => w.id === s.activeWorkspaceId) ? s.activeWorkspaceId : null,
    }));
  },

  async loadResearchWorkspaces() {
    if (!hasEngineApi) return;
    const workspaces = await listResearchWorkspaces().catch(() => []);
    set((s) => ({
      researchWorkspaces: workspaces,
      activeWorkspaceId:
        s.activeWorkspaceId && workspaces.some((w) => w.id === s.activeWorkspaceId) ? s.activeWorkspaceId : null,
    }));
  },

  async saveResearchWorkspace(input) {
    if (!hasEngineApi) return null;
    const res = await saveResearchWorkspaceApi(input);
    set({ researchWorkspaces: res.workspaces, activeWorkspaceId: res.workspace.id });
    return res.workspace;
  },

  async deleteResearchWorkspace(id) {
    if (!hasEngineApi) return;
    const workspaces = await deleteResearchWorkspaceApi(id);
    set((s) => ({
      researchWorkspaces: workspaces,
      activeWorkspaceId: s.activeWorkspaceId === id ? null : s.activeWorkspaceId,
    }));
  },

  setActiveWorkspaceId(id) {
    set({ activeWorkspaceId: id });
  },

  async renameProject(docId, title) {
    if (!hasEngineApi || !title.trim()) return;
    await get().updateProjectMeta(docId, { title: title.trim() });
  },

  async updateProjectMeta(docId, patch) {
    if (!hasEngineApi) return;
    const res = await engineApiFetch(`/api/web/workspace/${encodeURIComponent(docId)}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(patch),
    }).catch(() => null);
    if (res?.ok) {
      const data = (await res.json()) as { projects?: WorkspaceDocument[] };
      if (Array.isArray(data.projects)) {
        set({ projects: data.projects });
      }
    }
  },

  async removeProject(docId, purgeFiles = false) {
    if (!hasEngineApi) return;
    const wasOpen = useDocumentStore.getState().doc?.docId === docId;
    if (purgeFiles && wasOpen) {
      await useDocumentStore.getState().closeFile();
      await get().loadForDocument(null);
    }
    const qs = purgeFiles ? '?purge=1' : '';
    const res = await engineApiFetch(`/api/web/workspace/${encodeURIComponent(docId)}${qs}`, { method: 'DELETE' });
    if (res.ok) {
      const data = (await res.json()) as { projects?: WorkspaceDocument[] };
      set({ projects: data.projects ?? [] });
    }
  },

  async loadForDocument(docId, preferredSessionId) {
    activeAbort?.abort();
    activeAbort = null;
    if (!docId || !hasEngineApi) {
      set({
        sessions: [],
        activeSessionId: null,
        messages: [],
        artifacts: [],
        attachments: [],
        stagedAttachmentIds: [],
        uploadingAttachments: 0,
        openArtifactId: null,
        streaming: null,
        runError: null,
        attachedSelection: null,
        searchQuery: '',
        searchResult: null,
      });
      return;
    }
    const [sessionsRes, artifactsRes] = await Promise.all([
      engineApiFetch(`/api/web/agent/sessions?docId=${encodeURIComponent(docId)}`).then((r) => (r.ok ? r.json() : { sessions: [] })).catch(() => ({ sessions: [] })),
      engineApiFetch(`/api/web/agent/artifacts?docId=${encodeURIComponent(docId)}`).then((r) => (r.ok ? r.json() : { artifacts: [] })).catch(() => ({ artifacts: [] })),
    ]);
    let sessions = ((sessionsRes as { sessions?: AgentSession[] }).sessions ?? []) as AgentSession[];
    const artifacts = ((artifactsRes as { artifacts?: AgentArtifact[] }).artifacts ?? []) as AgentArtifact[];
    if (sessions.length === 0) {
      const created = await engineApiFetch('/api/web/agent/sessions', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ docId, title: '新对话' }),
      })
        .then((r) => (r.ok ? r.json() : null))
        .catch(() => null);
      if (created?.session) sessions = [created.session as AgentSession];
    }
    const activeSessionId =
      (preferredSessionId && sessions.some((s) => s.id === preferredSessionId) ? preferredSessionId : sessions[0]?.id) ?? null;
    const [messages, attachments] = await Promise.all([
      activeSessionId
        ? engineApiFetch(`/api/web/agent/sessions/${encodeURIComponent(activeSessionId)}/messages`)
            .then((r) => (r.ok ? r.json() : { messages: [] }))
            .then((d) => ((d as { messages?: AgentMessage[] }).messages ?? []))
            .catch(() => [])
        : Promise.resolve([]),
      listAgentAttachments(docId, activeSessionId).catch(() => []),
    ]);
    set({
      sessions,
      activeSessionId,
      messages,
      artifacts,
      attachments,
      stagedAttachmentIds: [],
      uploadingAttachments: 0,
      openArtifactId: null,
      streaming: null,
      runError: null,
      searchQuery: '',
      searchResult: null,
    });
    void get().refreshWorkspace();
    if (get().skills.length === 0) void get().loadSkills();
  },

  async createSession(docId, title = '新对话') {
    if (!hasEngineApi) return null;
    const res = await engineApiFetch('/api/web/agent/sessions', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ docId, title }),
    });
    if (!res.ok) return null;
    const { session } = (await res.json()) as { session: AgentSession };
    const isCurrentDoc = useDocumentStore.getState().doc?.docId === docId;
    if (isCurrentDoc) {
      const attachments = await listAgentAttachments(docId, session.id).catch(() => []);
      set((s) => ({
        sessions: [session, ...s.sessions],
        activeSessionId: session.id,
        messages: [],
        attachments,
        stagedAttachmentIds: [],
        runError: null,
      }));
    }
    void get().refreshWorkspace();
    return session;
  },

  async selectSession(sessionId) {
    if (!hasEngineApi) return;
    const docId = useDocumentStore.getState().doc?.docId ?? '';
    set({ activeSessionId: sessionId, stagedAttachmentIds: [], runError: null });
    const [res, attachments] = await Promise.all([
      engineApiFetch(`/api/web/agent/sessions/${encodeURIComponent(sessionId)}/messages`),
      docId ? listAgentAttachments(docId, sessionId).catch(() => []) : Promise.resolve([]),
    ]);
    const payload = res.ok ? ((await res.json()) as { messages?: AgentMessage[] }) : { messages: [] };
    if (get().activeSessionId === sessionId) {
      set({ messages: payload.messages ?? [], attachments });
    }
  },

  async deleteSession(sessionId) {
    if (!hasEngineApi) return;
    await engineApiFetch(`/api/web/agent/sessions/${encodeURIComponent(sessionId)}`, { method: 'DELETE' }).catch(() => undefined);
    const remaining = get().sessions.filter((s) => s.id !== sessionId);
    if (get().activeSessionId === sessionId) {
      const next = remaining[0]?.id ?? null;
      set({ sessions: remaining, activeSessionId: next, messages: [], attachments: [], stagedAttachmentIds: [] });
      if (next) await get().selectSession(next);
    } else {
      set({ sessions: remaining });
    }
    void get().refreshWorkspace();
    if (get().skills.length === 0) void get().loadSkills();
  },

  async uploadAttachments(rawFiles) {
    const files = Array.from(rawFiles);
    const docId = useDocumentStore.getState().doc?.docId;
    if (files.length === 0 || !docId || !hasEngineApi) return [];

    let sessionId = get().activeSessionId;
    if (!sessionId) {
      const created = await get().createSession(docId);
      sessionId = created?.id ?? null;
    }

    set((s) => ({ uploadingAttachments: s.uploadingAttachments + files.length, runError: null }));
    const uploaded: AgentAttachment[] = [];
    try {
      for (const file of files) {
        const att = await uploadAgentAttachment(docId, sessionId, file);
        uploaded.push(att);
        set((s) => ({
          attachments: [...s.attachments.filter((a) => a.id !== att.id), att],
          stagedAttachmentIds: [...s.stagedAttachmentIds.filter((id) => id !== att.id), att.id],
        }));
      }
      return uploaded;
    } catch (error) {
      set({ runError: error instanceof Error ? error.message : String(error) });
      return uploaded;
    } finally {
      set((s) => ({ uploadingAttachments: Math.max(0, s.uploadingAttachments - files.length) }));
    }
  },

  unstageAttachment(attachmentId) {
    set((s) => ({ stagedAttachmentIds: s.stagedAttachmentIds.filter((id) => id !== attachmentId) }));
  },

  async removeAttachment(attachmentId) {
    await deleteAgentAttachment(attachmentId);
    set((s) => ({
      attachments: s.attachments.filter((a) => a.id !== attachmentId),
      stagedAttachmentIds: s.stagedAttachmentIds.filter((id) => id !== attachmentId),
    }));
  },

  async sendMessage(rawPrompt, explicitAttachmentIds) {
    const attachmentIds = explicitAttachmentIds ?? get().stagedAttachmentIds;
    const prompt = rawPrompt.trim() || (attachmentIds.length > 0 ? '请结合当前文档分析我上传的补充文件。' : '');
    const docId = useDocumentStore.getState().doc?.docId;
    if (!prompt || !docId || !hasEngineApi) return;
    if (get().streaming) return;

    let sessionId = get().activeSessionId;
    if (!sessionId) {
      const created = await get().createSession(docId);
      sessionId = created?.id ?? null;
    }
    if (!sessionId) return;

    const currentPage = useUiStore.getState().currentPage;
    const selection = get().attachedSelection ?? undefined;
    const reasoningEffort = get().reasoningEffort;
    const webSearch = get().webSearchEnabled;
    const multiAgentMode = get().multiAgentMode;
    const skillId = get().activeSkillId ?? undefined;
    const workspaceId = get().activeWorkspaceId ?? undefined;

    set({ composerDraft: '', attachedSelection: null, stagedAttachmentIds: [], activeSkillId: null, runError: null });

    const abort = new AbortController();
    activeAbort = abort;

    try {
      const res = await engineApiFetch(`/api/web/agent/sessions/${encodeURIComponent(sessionId)}/run`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          docId,
          prompt,
          currentPage,
          selection,
          attachmentIds,
          reasoningEffort,
          webSearch,
          multiAgentMode,
          ...(skillId ? { skillId } : {}),
          ...(workspaceId ? { workspaceId } : {}),
        }),
        signal: abort.signal,
      });
      if (!res.ok || !res.body) {
        const err = await res.text().catch(() => 'Agent 请求失败');
        set({ runError: err || `HTTP ${res.status}`, streaming: null });
        return;
      }

      const reader = res.body.getReader();
      const decoder = new TextDecoder();
      let buffer = '';
      const pending: {
        openDoc: Extract<AgentUiAction, { kind: 'open_document' }> | null;
        runSucceeded: boolean;
      } = { openDoc: null, runSucceeded: false };

      const applyControlView = (action: Extract<AgentUiAction, { kind: 'control_view' }>) => {
        const ui = useUiStore.getState();
        const uiPatch: Partial<Pick<ReturnType<typeof useUiStore.getState>, 'viewMode' | 'workspaceMode' | 'syncScroll' | 'fitWidth'>> = {};
        if (action.viewMode) uiPatch.viewMode = action.viewMode;
        if (action.workspaceMode) {
          uiPatch.workspaceMode = action.workspaceMode;
        }
        if (typeof action.syncScroll === 'boolean') uiPatch.syncScroll = action.syncScroll;
        if (typeof action.fitWidth === 'boolean') uiPatch.fitWidth = action.fitWidth;
        if (Object.keys(uiPatch).length > 0) ui.set(uiPatch);
        if (typeof action.zoom === 'number') ui.setZoom(action.zoom);

        if (action.theme || typeof action.brightness === 'number') {
          const curSettings = useSettingsStore.getState().settings;
          const nextTheme = action.theme ?? curSettings.theme;
          const isDark =
            nextTheme === 'dark' ||
            (nextTheme === 'system' &&
              typeof window !== 'undefined' &&
              window.matchMedia('(prefers-color-scheme: dark)').matches);
          const nextSettings = {
            ...curSettings,
            theme: nextTheme,
            ...(typeof action.brightness === 'number'
              ? isDark
                ? { darkBrightness: action.brightness }
                : { lightBrightness: action.brightness }
              : {}),
          };
          void useSettingsStore.getState().save(nextSettings);
        }
      };

      const handleEvent = (event: AgentEvent) => {
        switch (event.type) {
          case 'run_start':
            set((s) => ({
              activeSessionId: event.sessionId,
              messages: [...s.messages, event.userMessage],
              streaming: { runId: event.runId, sessionId: event.sessionId, text: '', toolTraces: [], subagents: [] },
              runError: null,
            }));
            break;
          case 'text_delta':
            set((s) =>
              s.streaming && s.streaming.runId === event.runId
                ? { streaming: { ...s.streaming, text: s.streaming.text + event.delta } }
                : s,
            );
            break;
          case 'tool_start':
            set((s) =>
              s.streaming && s.streaming.runId === event.runId
                ? { streaming: { ...s.streaming, toolTraces: [...s.streaming.toolTraces, event.trace] } }
                : s,
            );
            break;
          case 'tool_end':
            set((s) =>
              s.streaming && s.streaming.runId === event.runId
                ? {
                    streaming: {
                      ...s.streaming,
                      toolTraces: s.streaming.toolTraces.map((t) => (t.id === event.trace.id ? event.trace : t)),
                    },
                  }
                : s,
            );
            break;
          case 'subagent_update':
            set((s) => {
              if (!s.streaming || s.streaming.runId !== event.runId) return s;
              const exists = s.streaming.subagents.some((sa) => sa.id === event.subagent.id);
              const subagents = exists
                ? s.streaming.subagents.map((sa) => (sa.id === event.subagent.id ? event.subagent : sa))
                : [...s.streaming.subagents, event.subagent];
              return { streaming: { ...s.streaming, subagents } };
            });
            break;
          case 'artifact_saved':
            set((s) => ({
              artifacts: [event.artifact, ...s.artifacts.filter((a) => a.id !== event.artifact.id)],
            }));
            break;
          case 'navigate':
            gotoPage(event.pageIndex);
            break;
          case 'context_stats':
            set((s) =>
              s.streaming && s.streaming.runId === event.runId
                ? { streaming: { ...s.streaming, contextStats: event.stats } }
                : s,
            );
            break;
          case 'ui_action':
            switch (event.action.kind) {
              case 'library_updated':
                void get().refreshWorkspace();
                break;
              case 'open_document':
                // Defer opening until `run_done` so `loadForDocument` never aborts the active SSE reply.
                pending.openDoc = event.action;
                break;
              case 'annotation_added':
                gotoPage(event.action.pageIndex);
                break;
              case 'control_view':
                applyControlView(event.action);
                break;
              case 'open_artifact':
                set({ openArtifactId: event.action.artifactId });
                break;
              case 'memories_updated':
                set((s) => ({ memoryRefreshToken: s.memoryRefreshToken + 1 }));
                break;
            }
            break;
          case 'run_done':
            pending.runSucceeded = true;
            set((s) => ({
              messages: [...s.messages, event.message],
              sessions: [event.session, ...s.sessions.filter((x) => x.id !== event.session.id)],
              streaming: null,
            }));
            void get().refreshWorkspace();
            break;
          case 'run_error':
            set({ runError: event.message, streaming: null });
            break;
        }
      };

      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        let sep: number;
        while ((sep = buffer.indexOf('\n\n')) !== -1) {
          const frame = buffer.slice(0, sep);
          buffer = buffer.slice(sep + 2);
          for (const line of frame.split('\n')) {
            if (!line.startsWith('data:')) continue;
            const json = line.slice(5).trim();
            if (!json) continue;
            try {
              handleEvent(JSON.parse(json) as AgentEvent);
            } catch {
              // Ignore malformed SSE fragment.
            }
          }
        }
      }

      if (pending.openDoc && pending.runSucceeded) {
        const target = pending.openDoc;
        pending.openDoc = null;
        try {
          const [{ openFile }, opened] = await Promise.all([
            import('../actions'),
            fetchManagedDocPdf(target.docId, target.fileName),
          ]);
          await openFile(opened, false);
          if (typeof target.pageIndex === 'number' && target.pageIndex >= 0) {
            setTimeout(() => gotoPage(target.pageIndex!), 120);
          }
        } catch (openErr) {
          set({ runError: `打开目标文献失败：${openErr instanceof Error ? openErr.message : String(openErr)}` });
        }
      }
    } catch (error) {
      if (!abort.signal.aborted) {
        set({ runError: error instanceof Error ? error.message : String(error), streaming: null });
      } else {
        set({ streaming: null });
      }
    } finally {
      if (activeAbort === abort) activeAbort = null;
      if (get().streaming) set({ streaming: null });
    }
  },

  async cancelRun() {
    const runId = get().streaming?.runId;
    activeAbort?.abort();
    activeAbort = null;
    if (runId && hasEngineApi) {
      await engineApiFetch(`/api/web/agent/runs/${encodeURIComponent(runId)}/cancel`, { method: 'POST' }).catch(() => undefined);
    }
    set({ streaming: null });
  },

  async deleteArtifact(artifactId) {
    if (!hasEngineApi) return;
    await engineApiFetch(`/api/web/agent/artifacts/${encodeURIComponent(artifactId)}`, { method: 'DELETE' }).catch(() => undefined);
    set((s) => ({
      artifacts: s.artifacts.filter((a) => a.id !== artifactId),
      openArtifactId: s.openArtifactId === artifactId ? null : s.openArtifactId,
    }));
  },

  openArtifact(artifactId) {
    set({ openArtifactId: artifactId });
  },

  setComposerDraft(draft) {
    set({ composerDraft: draft });
  },

  setAttachedSelection(sel) {
    set({ attachedSelection: sel });
  },

  setReasoningEffort(effort) {
    set({ reasoningEffort: effort });
  },

  setWebSearchEnabled(enabled) {
    set({ webSearchEnabled: enabled });
  },

  setMultiAgentMode(mode) {
    set({ multiAgentMode: mode });
  },

  askAboutSelection(sel, defaultPrompt = '') {
    set({ attachedSelection: sel, ...(defaultPrompt ? { composerDraft: defaultPrompt } : {}) });
    const ui = useUiStore.getState();
    if (ui.workspaceMode === 'reader') ui.set({ workspaceMode: 'split' });
  },

  setSearchMode(mode) {
    set({ searchMode: mode });
  },

  async runSearch(query, modeOverride) {
    const docId = useDocumentStore.getState().doc?.docId;
    const clean = query.trim();
    const mode = modeOverride ?? get().searchMode;
    set({ searchQuery: query, searchMode: mode });
    if (!docId || !clean) {
      set({ searchResult: null, searching: false });
      return;
    }
    set({ searching: true });
    try {
      const result = await searchDocText(docId, clean, { mode, limit: 30 });
      if (get().searchQuery.trim() === clean && get().searchMode === mode) {
        set({ searchResult: result, searching: false });
      }
    } catch {
      set({ searching: false });
    }
  },

  clearSearch() {
    set({ searchQuery: '', searchResult: null, searching: false });
  },
}));
