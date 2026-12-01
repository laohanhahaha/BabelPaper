import { useEffect, useState } from 'react';
import { normalizeModelExecutionLimits, normalizeContextWindowTokens, DEFAULT_CONTEXT_WINDOW_TOKENS, MAX_MODEL_OUTPUT_TOKENS } from '@babelpaper/core';
import type { LibraryStats } from '@babelpaper/engine';
import type { ApiKeyStatus, AppSettings, ProviderId, UpdateStatus } from '../../../shared/ipc';
import { useSettingsStore } from '../store/settingsStore';
import { useUiStore } from '../store/uiStore';
import { babel, fetchLibraryStats, hasEngineApi } from '../platform';
import { Modal } from './Modal';
import { IconKey } from './icons';

const PROVIDERS: Array<{ id: ProviderId; label: string; models: string[]; hint: string; baseUrl?: string }> = [
  { id: 'deepseek', label: 'DeepSeek', models: ['deepseek-flash'], hint: 'DeepSeek API Key', baseUrl: 'https://api.deepseek.com' },
  { id: 'stepfun', label: 'StepFun（阶跃星辰）', models: ['step-5-preview'], hint: 'StepFun API Key', baseUrl: 'https://api.stepfun.com/v1' },
  { id: 'anthropic', label: 'Anthropic（Messages）', models: ['claude-sonnet-5-5', 'claude-haiku-4-5-20251001', 'claude-opus-5-5'], hint: 'sk-ant-…' },
  { id: 'openai', label: 'OpenAI（Responses）', models: ['gpt-6.1-sol', 'gpt-6.2-sol', 'gpt-6.2-astra', 'gpt-6-sol', 'gpt-5.6-sol', 'gpt-5', 'gpt-5-mini'], hint: 'sk-…' },
  { id: 'gemini', label: 'Google Gemini（原生协议）', models: ['gemini-2.5-pro', 'gemini-2.5-flash'], hint: 'AIza…' },
  { id: 'openai-compatible', label: 'OpenAI 兼容（DeepSeek / StepFun 等）', models: ['deepseek-flash', 'step-5-preview'], hint: '服务商提供的 Key' },
];

export function SettingsDialog() {
  const open = useUiStore((s) => s.settingsOpen);
  const close = () => useUiStore.getState().set({ settingsOpen: false });
  if (!open) return null;
  return <SettingsForm onClose={close} />;
}

function SettingsForm({ onClose }: { onClose: () => void }) {
  const stored = useSettingsStore((s) => s.settings);
  const save = useSettingsStore((s) => s.save);
  const [draft, setDraft] = useState<AppSettings>(stored);
  const [contextInput, setContextInput] = useState(String(stored.model.contextWindowTokens ?? DEFAULT_CONTEXT_WINDOW_TOKENS));
  const [executionInput, setExecutionInput] = useState(() => {
    const limits = normalizeModelExecutionLimits(stored.model.executionLimits);
    return { requestMinutes: String(limits.requestTimeoutMs / 60000), turns: String(limits.reviewMaxTurns), reviewMinutes: String(limits.reviewTimeoutMs / 60000),
      translationOutput: String(limits.translationMaxOutputTokens), reviewOutput: String(limits.reviewMaxOutputTokens),
      screenshots: String(limits.reviewMaxScreenshots), imageMiB: String(limits.reviewMaxImageBytes / 1024 / 1024),
      reasoningPolicy: limits.reasoningPolicy, translationEffort: limits.translationReasoningEffort, reviewEffort: limits.reviewReasoningEffort };
  });
  const [keyStatus, setKeyStatus] = useState<ApiKeyStatus | null>(null);
  const [keyInput, setKeyInput] = useState('');
  const [keyError, setKeyError] = useState<string | null>(null);
  const provider = PROVIDERS.find((p) => p.id === draft.model.provider)!;

  useEffect(() => {
    let disposed = false;
    setKeyStatus(null);
    void babel.getApiKeyStatus(draft.model.provider).then((status) => { if (!disposed) setKeyStatus(status); });
    return () => { disposed = true; };
  }, [draft.model.provider]);

  const setModel = (patch: Partial<AppSettings['model']>) => {
    if (patch.provider && patch.provider !== draft.model.provider) { setKeyInput(''); setKeyError(null); }
    setDraft((d) => ({ ...d, model: { ...d.model, ...patch } }));
  };

  const saveKey = async () => {
    setKeyError(null);
    try {
      setKeyStatus(await babel.setApiKey(draft.model.provider, keyInput));
      setKeyInput('');
    } catch (error) {
      setKeyError(error instanceof Error ? error.message.replace(/^Error invoking remote method '[^']+': (Error: )?/, '') : String(error));
    }
  };

  const apply = async () => {
    const contextWindowTokens = normalizeContextWindowTokens(contextInput.trim() ? Number(contextInput) : undefined);
    const executionLimits = normalizeModelExecutionLimits({ ...draft.model.executionLimits,
      requestTimeoutMs: executionInput.requestMinutes.trim() ? Number(executionInput.requestMinutes) * 60000 : undefined,
      reviewMaxTurns: executionInput.turns.trim() ? Number(executionInput.turns) : undefined,
      reviewTimeoutMs: executionInput.reviewMinutes.trim() ? Number(executionInput.reviewMinutes) * 60000 : undefined,
      translationMaxOutputTokens: executionInput.translationOutput.trim() ? Number(executionInput.translationOutput) : undefined,
      reviewMaxOutputTokens: executionInput.reviewOutput.trim() ? Number(executionInput.reviewOutput) : undefined,
      reviewMaxScreenshots: executionInput.screenshots.trim() ? Number(executionInput.screenshots) : undefined,
      reviewMaxImageBytes: executionInput.imageMiB.trim() ? Number(executionInput.imageMiB) * 1024 * 1024 : undefined,
      reasoningPolicy: executionInput.reasoningPolicy,
      translationReasoningEffort: executionInput.translationEffort, reviewReasoningEffort: executionInput.reviewEffort });
    await save({ ...draft, model: { ...draft.model, contextWindowTokens, executionLimits } });
    onClose();
  };

  return (
    <Modal title="设置" onClose={onClose} width={560}>
      <div className="settings">
        <UpdateSettings />
        {hasEngineApi && <LibrarySettings />}
        <section>
          <h3>模型服务</h3>
          <p className="muted small">使用你自己的 API Key 连接模型服务。Key 用系统钥匙串加密保存在本机，界面进程不会读取明文。</p>
          <label className="field">
            <span>服务商</span>
            <select
              value={draft.model.provider}
              onChange={(e) => {
                const next = PROVIDERS.find((p) => p.id === e.target.value)!;
                setModel({
                  provider: next.id,
                  baseUrl: next.baseUrl ?? '',
                  translationModel: next.models[0] ?? '',
                  layoutModel: next.models[0] ?? '',
                });
                setKeyInput(''); setKeyError(null);
              }}
            >
              {PROVIDERS.map((p) => (
                <option key={p.id} value={p.id}>
                  {p.label}
                </option>
              ))}
            </select>
          </label>

          <div className="field">
            <span>API Key</span>
            <div className="key-row">
              {keyStatus?.configured ? (
                <>
                  <span className="key-set">
                    <IconKey size={14} /> 已保存 ••••{keyStatus.hint}
                  </span>
                  <button
                    className="btn"
                    onClick={() => void babel.clearApiKey(draft.model.provider).then(setKeyStatus)}
                  >
                    移除
                  </button>
                </>
              ) : (
                <>
                  <input
                    type="password"
                    placeholder={provider.hint}
                    value={keyInput}
                    onChange={(e) => setKeyInput(e.target.value)}
                    autoComplete="off"
                    spellCheck={false}
                  />
                  <button className="btn" disabled={!keyInput.trim()} onClick={() => void saveKey()}>
                    保存
                  </button>
                </>
              )}
            </div>
            {keyError && <span className="field-error">{keyError}</span>}
            {keyStatus && !keyStatus.encryptionAvailable && (
              <span className="field-error">系统密钥存储不可用，无法保存 Key。</span>
            )}
          </div>

          {(draft.model.provider === 'openai-compatible' || draft.model.provider === 'deepseek' || draft.model.provider === 'stepfun') && (
            <div className="key-row"><button className="btn" onClick={() => setModel({ provider: 'deepseek', baseUrl: 'https://api.deepseek.com', translationModel: 'deepseek-flash', layoutModel: 'deepseek-flash' })}>填入 DeepSeek</button>
            <button className="btn" onClick={() => setModel({ provider: 'stepfun', baseUrl: 'https://api.stepfun.com/v1', translationModel: 'step-5-preview', layoutModel: 'step-5-preview' })}>填入 StepFun API</button>
            <button className="btn" onClick={() => setModel({ provider: 'stepfun', baseUrl: 'https://api.stepfun.com/step_plan/v1', translationModel: 'step-5-preview', layoutModel: 'step-5-preview' })}>
              填入 Step 5（Step Plan）
            </button></div>
          )}
          <label className="field">
            <span>Base URL</span>
            <input
              placeholder={draft.model.provider === 'openai-compatible' ? '填写服务商的 Base URL' : '留空使用官方地址；可填写对应协议的中转地址'}
              value={draft.model.baseUrl}
              onChange={(e) => setModel({ baseUrl: e.target.value })}
              spellCheck={false}
            />
          </label>
          <p className="muted small">{draft.model.provider === 'gemini'
            ? 'Gemini 地址需包含版本路径，如 /v1beta；中转站须支持 Gemini 原生协议。'
            : draft.model.provider === 'anthropic'
              ? 'Anthropic 地址填写服务根地址，不包含 /v1/messages；中转站须支持 Messages 协议。'
              : '按服务商文档填写地址。DeepSeek 可用根地址；StepFun API 和 Step Plan 使用不同地址。'}</p>

          <ModelField
            label="翻译模型"
            value={draft.model.translationModel}
            options={provider.models}
            onChange={(v) => setModel({ translationModel: v })}
          />
          <ModelField
            label="排版模型"
            hint="当前页优先；全文译完后自动优化全部页面的两种阅读布局"
            value={draft.model.layoutModel}
            options={provider.models}
            onChange={(v) => setModel({ layoutModel: v })}
          />
          <label className="field inline"><input type="checkbox" checked={draft.model.modelLayout ?? true}
            onChange={(e) => setModel({ modelLayout: e.target.checked })} /><span>启用 AI 排版与全文完成后的自动优化</span></label>
          <label className="field inline"><input type="checkbox" checked={draft.model.sourceLayoutRepair ?? false}
            onChange={(e) => setModel({ sourceLayoutRepair: e.target.checked })} /><span>首次解析时检查复杂源页</span></label>
          <p className="muted small">需要支持图像输入的排版模型；仅检查原生解析不确定的页。已缓存的页面暂不自动重检。</p>
          <label className="field inline"><input type="checkbox" checked={draft.model.visualReview ?? true}
            onChange={(e) => setModel({ visualReview: e.target.checked })} /><span>全文译完后按需截图检查译文、批注和排版</span></label>
          <p className="muted small">将文档页面及批注发给排版模型，需要图像输入和工具调用能力。模型可查看相邻页、提出修改并检查候选；失败时保留现有内容。</p>
        </section>

        <section>
          <h3>翻译</h3>
          <label className="field inline">
            <span>同时翻译的块数</span>
            <input
              type="number"
              min={1}
              max={16}
              value={draft.model.concurrency}
              onChange={(e) => setModel({ concurrency: Math.max(1, Math.min(16, Number(e.target.value) || 1)) })}
            />
          </label>
          <p className="muted small">按文档顺序启动多个块，各块独立流式显示。默认并发 4；增大并发需服务商允许相应请求量。</p>
          <label className="field inline"><span>上下文上限（token）</span><input type="number" min={32000} max={DEFAULT_CONTEXT_WINDOW_TOKENS} step={1}
            value={contextInput} onChange={(e) => setContextInput(e.target.value)}
            onBlur={() => setContextInput(String(normalizeContextWindowTokens(contextInput.trim() ? Number(contextInput) : undefined)))} /></label>
          <p className="muted small">应用上限 1M（{DEFAULT_CONTEXT_WINDOW_TOKENS}），实际取模型容量与此设置的较小值。输入、图片和输出预留共用上下文；当前按页复核，不自动压缩或截断会话。</p>
          <label className="field inline"><span>翻译输出上限（含思考 token）</span><input type="number" min={1024} max={MAX_MODEL_OUTPUT_TOKENS} step={1024}
            value={executionInput.translationOutput} onChange={e => setExecutionInput(v => ({ ...v, translationOutput: e.target.value }))} /></label>
          <label className="field inline"><span>审校输出上限（含思考 token）</span><input type="number" min={1024} max={MAX_MODEL_OUTPUT_TOKENS} step={1024}
            value={executionInput.reviewOutput} onChange={e => setExecutionInput(v => ({ ...v, reviewOutput: e.target.value }))} /></label>
          <label className="field inline"><span>推理策略</span>
            <select value={executionInput.reasoningPolicy} onChange={e => setExecutionInput(v => ({ ...v, reasoningPolicy: e.target.value as 'adaptive' | 'fixed' }))}>
              <option value="adaptive">按任务自动选择</option><option value="fixed">固定强度</option>
            </select></label>
          {(['translation', 'review'] as const).map(phase => <label className="field inline" key={phase}>
            <span>{phase === 'translation' ? '翻译推理' : '审校推理'}{executionInput.reasoningPolicy === 'adaptive' ? '上限' : '强度'}</span>
            <select value={executionInput[`${phase}Effort`]} onChange={e => setExecutionInput(v => ({ ...v, [`${phase}Effort`]: e.target.value as 'low' | 'medium' | 'high' }))}>
              <option value="low">低</option><option value="medium">中</option><option value="high">高</option>
            </select></label>)}
          <p className="muted small">自动策略让常规翻译和版面扫描从低推理开始，复杂修复按需提高，且不超过所选上限。固定策略使用所选强度。实际输出额度取所选模型支持的较小值。</p>
          <label className="field inline"><span>模型请求最长等待（分钟）</span><input type="number" min={0.5} max={30} step={0.5}
            value={executionInput.requestMinutes} onChange={e => setExecutionInput(v => ({ ...v, requestMinutes: e.target.value }))} /></label>
          <label className="field inline"><span>每批审校最多交互次数</span><input type="number" min={10} max={100}
            value={executionInput.turns} onChange={e => setExecutionInput(v => ({ ...v, turns: e.target.value }))} /></label>
          <label className="field inline"><span>每批审校最长时间（分钟）</span><input type="number" min={15} max={480} step={5}
            value={executionInput.reviewMinutes} onChange={e => setExecutionInput(v => ({ ...v, reviewMinutes: e.target.value }))} /></label>
          <label className="field inline"><span>每批审校截图预算</span><input type="number" min={12} max={60}
            value={executionInput.screenshots} onChange={e => setExecutionInput(v => ({ ...v, screenshots: e.target.value }))} /></label>
          <label className="field inline"><span>累计截图预算（MiB）</span><input type="number" min={16} max={128}
            value={executionInput.imageMiB} onChange={e => setExecutionInput(v => ({ ...v, imageMiB: e.target.value }))} /></label>
          <p className="muted small">先扫描页面，再针对发现的问题局部修复和复核。整批任务共享以上预算；无法解决的问题会保留记录，其他任务继续。</p>
        </section>

        <section>
          <h3>外观</h3>
          <label className="field inline">
            <span>主题</span>
            <div className="segmented">
              {(['system', 'light', 'dark'] as const).map((t) => (
                <button key={t} className={draft.theme === t ? 'on' : ''} onClick={() => setDraft({ ...draft, theme: t })}>
                  {{ system: '跟随系统', light: '浅色', dark: '深色' }[t]}
                </button>
              ))}
            </div>
          </label>
          <label className="field inline">
            <span>纸张</span>
            <div className="segmented">
              {(['white', 'sepia'] as const).map((t) => (
                <button key={t} className={draft.paperTone === t ? 'on' : ''} onClick={() => setDraft({ ...draft, paperTone: t })}>
                  {{ white: '白纸', sepia: '护眼' }[t]}
                </button>
              ))}
            </div>
          </label>
        </section>
      </div>
      <div className="modal-actions">
        <span className="muted small">保存后立即生效；无需重启即可切换到新模型。</span>
        <button type="button" className="btn" onClick={onClose}>
          取消
        </button>
        <button type="button" className="btn primary" onClick={() => void apply()}>
          保存
        </button>
      </div>
    </Modal>
  );
}

function formatMb(bytes: number): string {
  if (bytes >= 1024 * 1024) return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
  if (bytes >= 1024) return `${Math.round(bytes / 1024)} KB`;
  return `${bytes} B`;
}

function LibrarySettings() {
  const [stats, setStats] = useState<LibraryStats | null>(null);
  useEffect(() => {
    let active = true;
    void fetchLibraryStats().then((s) => { if (active) setStats(s); });
    return () => { active = false; };
  }, []);
  if (!stats) return null;
  return (
    <section className="library-settings">
      <h3>托管文档库</h3>
      <p className="muted small">
        导入的论文与芯片手册按内容哈希去重托管在独立项目文件夹（<code>docs/&lt;docId&gt;/source.pdf</code>、<code>project.babel</code>、<code>artifacts/*.md</code>），原文件移位或改名不会断链。
      </p>
      <div className="lib-meta-card">
        <div className="lib-meta-row">
          <span>库目录</span>
          <code className="lib-path" title={stats.rootDir}>{stats.rootDir}</code>
        </div>
        <div className="lib-meta-row">
          <span>托管文档</span>
          <strong>{stats.documentCount} 篇 · {stats.artifactCount} 份产物 (.md)</strong>
        </div>
        <div className="lib-meta-row">
          <span>磁盘占用</span>
          <span>
            总计 <strong>{formatMb(stats.totalBytes)}</strong>（原 PDF {formatMb(stats.pdfBytes)} · 缓存 {formatMb(stats.dbBytes)}）
          </span>
        </div>
      </div>
    </section>
  );
}

function UpdateSettings() {
  const [status, setStatus] = useState<UpdateStatus | null>(null);
  useEffect(() => {
    let active = true;
    void babel.getUpdateStatus().then((s) => { if (active) setStatus(s); });
    const off = babel.onUpdateStatus(setStatus);
    return () => { active = false; off(); };
  }, []);
  if (!status) return null;
  const messages: Record<UpdateStatus['phase'], string> = {
    disabled: '此构建尚未连接更新服务，可使用新版安装包升级。', idle: '可手动检查新版本。',
    checking: '正在检查更新…', current: '已是最新版本。', available: `新版本 ${status.version} 可用。`,
    downloading: `正在下载 ${Math.round(status.percent ?? 0)}%…`, downloaded: `版本 ${status.version} 已准备好。`,
    error: status.message ?? '更新失败。',
  };
  return <section><h3>BabelPaper {status.currentVersion}</h3>
    <p className="muted small" role="status">{messages[status.phase]}</p>
    {['idle', 'current', 'error'].includes(status.phase) && <button className="btn" onClick={() => void babel.checkForUpdates().then(setStatus)}>检查更新</button>}
    {status.phase === 'available' && <button className="btn" onClick={() => void babel.downloadUpdate().then(setStatus)}>下载更新</button>}
    {status.phase === 'downloaded' && <button className="btn" onClick={() => void babel.installUpdate()}>重启并安装更新</button>}
  </section>;
}

function ModelField({
  label,
  hint,
  value,
  options,
  onChange,
}: {
  label: string;
  hint?: string;
  value: string;
  options: string[];
  onChange: (value: string) => void;
}) {
  const listId = `models-${label}`;
  return (
    <label className="field">
      <span>
        {label}
        {hint && <em className="muted small"> · {hint}</em>}
      </span>
      <input list={listId} value={value} onChange={(e) => onChange(e.target.value)} spellCheck={false} />
      <datalist id={listId}>
        {options.map((m) => (
          <option key={m} value={m} />
        ))}
      </datalist>
    </label>
  );
}
