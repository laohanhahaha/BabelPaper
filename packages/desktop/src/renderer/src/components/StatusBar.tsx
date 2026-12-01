import { isTranslatable } from '@babelpaper/core';
import { useDocumentStore } from '../store/documentStore';
import { useSettingsStore } from '../store/settingsStore';
import { useUiStore } from '../store/uiStore';
import { useAnnotationStore } from '../store/annotationStore';
import { useTranslationProgress } from './TitleBar';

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
  const syncScroll = useUiStore((s) => s.syncScroll);
  const set = useUiStore((s) => s.set);
  const progress = useTranslationProgress();
  const ratio = progress.total ? progress.committed / progress.total : 0;
  const currentBlocks = (pageBlocks[currentPage] ?? []).filter((b) => isTranslatable(b.kind));
  const currentDone = currentBlocks.filter((b) => translations[b.id]?.state === 'committed').length;

  return (
    <footer className="statusbar">
      <span className="sb-item" title={engine?.simulated ? '未接入真实模型，译文为占位文本' : undefined}>
        <span className={`dot ${engine?.simulated ? 'sim' : keyConfigured ? 'ok' : 'off'}`} />
        {engine?.simulated ? '模拟引擎' : `${PROVIDER_LABEL[settings.provider]} · ${settings.translationModel}`}
      </span>
      {doc && (
        <>
          <span className="sb-item">
            第 {currentPage + 1} / {pages} 页
            {currentBlocks.length > 0 ? ` · 本页 ${currentDone}/${currentBlocks.length} 段` : ''}
          </span>
          {analyzedPages < pages && (
            <span className="sb-item">
              解析 {analyzedPages}/{pages}
            </span>
          )}
          <span className="sb-item sb-progress" title={`${progress.committed} 已完成 · ${progress.translating} 翻译中 · ${progress.failed} 失败`}>
            <span className="bar">
              <span style={{ width: `${ratio * 100}%` }} />
            </span>
            翻译 {progress.committed}/{progress.total}
            {activity?.paused && (activity.queued > 0 || progress.active) ? ' · 已暂停' : ''}
            {progress.failed > 0 && <span className="sb-failed"> · {progress.failed} 失败</span>}
          </span>
          <span className="sb-item">批注 {annotations}</span>
        </>
      )}
      <span className="sb-spacer" />
      {doc && (
        <button className={`sb-toggle${syncScroll ? ' on' : ''}`} onClick={() => set({ syncScroll: !syncScroll })} title="Ctrl+L">
          ⟳ 同步滚动{syncScroll ? '' : '（关）'}
        </button>
      )}
    </footer>
  );
}
