import { useEffect, useState } from 'react';
import type { ApiKeyStatus, AppSettings, ProviderId } from '../../../shared/ipc';
import { useSettingsStore } from '../store/settingsStore';
import { useUiStore } from '../store/uiStore';
import { babel } from '../platform';
import { Modal } from './Modal';
import { IconKey } from './icons';

const PROVIDERS: Array<{ id: ProviderId; label: string; models: string[]; hint: string }> = [
  { id: 'anthropic', label: 'Anthropic', models: ['claude-sonnet-5-5', 'claude-haiku-4-5-20251001', 'claude-opus-5-5'], hint: 'sk-ant-…' },
  { id: 'openai', label: 'OpenAI', models: ['gpt-5', 'gpt-5-mini'], hint: 'sk-…' },
  { id: 'gemini', label: 'Google Gemini', models: ['gemini-2.5-pro', 'gemini-2.5-flash'], hint: 'AIza…' },
  { id: 'openai-compatible', label: 'OpenAI 兼容（DeepSeek / Qwen / Kimi / Ollama…）', models: [], hint: '服务商提供的 Key' },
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
  const [keyStatus, setKeyStatus] = useState<ApiKeyStatus | null>(null);
  const [keyInput, setKeyInput] = useState('');
  const [keyError, setKeyError] = useState<string | null>(null);
  const provider = PROVIDERS.find((p) => p.id === draft.model.provider)!;

  useEffect(() => {
    setKeyStatus(null);
    void babel.getApiKeyStatus(draft.model.provider).then(setKeyStatus);
  }, [draft.model.provider]);

  const setModel = (patch: Partial<AppSettings['model']>) => setDraft((d) => ({ ...d, model: { ...d.model, ...patch } }));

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
    await save(draft);
    onClose();
  };

  return (
    <Modal title="设置" onClose={onClose} width={560}>
      <div className="settings">
        <section>
          <h3>模型服务</h3>
          <p className="muted small">使用你自己的 API Key，费用由服务商直接向你收取。Key 用系统钥匙串加密保存在本机，界面进程不会读取明文。</p>
          <label className="field">
            <span>服务商</span>
            <select
              value={draft.model.provider}
              onChange={(e) => {
                const next = PROVIDERS.find((p) => p.id === e.target.value)!;
                setModel({
                  provider: next.id,
                  translationModel: next.models[0] ?? '',
                  layoutModel: next.models[0] ?? '',
                });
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

          {draft.model.provider === 'openai-compatible' && (
            <label className="field">
              <span>Base URL</span>
              <input
                placeholder="https://api.deepseek.com/v1"
                value={draft.model.baseUrl}
                onChange={(e) => setModel({ baseUrl: e.target.value })}
                spellCheck={false}
              />
            </label>
          )}

          <ModelField
            label="翻译模型"
            value={draft.model.translationModel}
            options={provider.models}
            onChange={(v) => setModel({ translationModel: v })}
          />
          <ModelField
            label="版面分析模型"
            hint="需支持图像输入，仅复杂页面会调用"
            value={draft.model.layoutModel}
            options={provider.models}
            onChange={(v) => setModel({ layoutModel: v })}
          />
        </section>

        <section>
          <h3>用量</h3>
          <label className="field inline">
            <span>并发请求</span>
            <input
              type="number"
              min={1}
              max={16}
              value={draft.model.concurrency}
              onChange={(e) => setModel({ concurrency: Math.max(1, Math.min(16, Number(e.target.value) || 1)) })}
            />
          </label>
          <label className="field inline">
            <span>单文档预算（¥）</span>
            <input
              type="number"
              min={0}
              step={1}
              value={draft.model.budget}
              onChange={(e) => setModel({ budget: Math.max(0, Number(e.target.value) || 0) })}
            />
            <span className="muted small">超出时暂停并询问；0 表示不限</span>
          </label>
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
        <span className="muted small">当前版本使用模拟引擎，模型设置将在接入翻译引擎后生效。</span>
        <button className="btn" onClick={onClose}>
          取消
        </button>
        <button className="btn primary" onClick={() => void apply()}>
          保存
        </button>
      </div>
    </Modal>
  );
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
