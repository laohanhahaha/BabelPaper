import { isTranslatable } from '@babelpaper/core';
import { useDocumentStore } from '../store/documentStore';
import { useSettingsStore } from '../store/settingsStore';
import { useUiStore } from '../store/uiStore';
import { useAnnotationStore } from '../store/annotationStore';
import { useTranslationProgress } from './TitleBar';
import { IconLink } from './icons';

const PROVIDER_LABEL: Record<string, string> = {
  anthropic: 'Anthropic',
  openai: 'OpenAI',
  gemini: 'Gemini',
  'openai-compatible': 'OpenAI 兼容',
  deepseek: 'DeepSeek',
  stepfun: 'StepFun',
};

export function StatusBar() {
  const engine = useDocumentStore((s) => s.engine);
  const doc = useDocumentStore((s) => s.doc);
  const pages = useDocumentStore((s) => s.pages.length);
  const analyzedPages = useDocumentStore((s) => s.pageBlocks.filter(Boolean).length);
  const pageBlocks = useDocumentStore((s) => s.pageBlocks);
  const translations = useDocumentStore((s) => s.translations);
  const activity = useDocumentStore((s) => s.activity);
  const settings = useSettingsStore((s) => s.settings.model);
  const keyConfigured = useSettingsStore((s) => s.keyStatus.configured);
  const annotations = useAnnotationStore((s) => s.annotations.length);
  const currentPage = useUiStore((s) => s.currentPage);
  const workspaceMode = useUiStore((s) => s.workspaceMode);
  const syncScroll = useUiStore((s) => s.syncScroll);
  const set = useUiStore((s) => s.set);
  const progress = useTranslationProgress();

  if (!doc || workspaceMode === 'agent') return null;

  const currentBlocks = (pageBlocks[currentPage] ?? []).filter((b) => isTranslatable(b.kind));
  const currentDone = currentBlocks.filter((b) => translations[b.id]?.state === 'committed').length;
  const modelHint = engine?.simulated
    ? '模拟引擎（未配置真实模型）'
    : `${PROVIDER_LABEL[settings.provider] ?? settings.provider} · ${settings.translationModel}`;

  return (
    <footer className="status-micro-pill liquid-glass" title={modelHint}>
      <span className={`dot ${engine?.simulated ? 'sim' : keyConfigured ? 'ok' : 'off'}`} />
      <span className="sb-page-num">
        {currentPage + 1} / {pages}
      </span>
      {currentBlocks.length > 0 && currentDone > 0 && (
        <span className="sb-meta-chip">
          本页 {currentDone}/{currentBlocks.length}
        </span>
      )}
      {analyzedPages < pages && (
        <span className="sb-meta-chip">解析 {analyzedPages}/{pages}</span>
      )}
      {(progress.active || progress.committed > 0) && (
        <span className="sb-meta-chip">
          译 {progress.committed}/{progress.total}
          {activity?.paused && (activity.queued > 0 || progress.active) ? ' · 暂停' : ''}
          {progress.failed > 0 ? ` · ${progress.failed} 错` : ''}
        </span>
      )}
      {annotations > 0 && <span className="sb-meta-chip">注 {annotations}</span>}
      <button
        type="button"
        className={`sb-sync-btn tactile${syncScroll ? ' on' : ''}`}
        onClick={() => set({ syncScroll: !syncScroll })}
        title="双栏同步滚动 (Ctrl+L)"
      >
        <IconLink size={12} />
        <span>{syncScroll ? '同步' : '独立'}</span>
      </button>
    </footer>
  );
}
