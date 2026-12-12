import { useState } from 'react';
import type { ProviderId, ProviderProfile } from '../../../shared/ipc';
import {
  PROVIDER_SHORT_LABELS,
  applySelectedModelToSettings,
  buildSavedModelEntry,
  ensureProviderProfiles,
  getProviderCatalog,
  makeUniqueProfileId,
  makeUniqueSavedModelId,
} from '../modelCatalog';
import { babel } from '../platform';
import { useSettingsStore } from '../store/settingsStore';
import { useUiStore } from '../store/uiStore';
import { IconCheck, IconKey } from './icons';

const QUICK_PROVIDERS: readonly ProviderId[] = [
  'openai',
  'deepseek',
  'anthropic',
  'gemini',
  'stepfun',
  'openai-compatible',
];

const DISMISS_STORAGE_KEY = 'bp.onboarding.dismissed';

export function FirstRunSetupCard() {
  const settings = useSettingsStore((s) => s.settings);
  const saveSettings = useSettingsStore((s) => s.save);
  const refreshKeyStatus = useSettingsStore((s) => s.refreshKeyStatus);

  const [dismissed, setDismissed] = useState<boolean>(() => {
    try {
      return localStorage.getItem(DISMISS_STORAGE_KEY) === '1';
    } catch {
      return false;
    }
  });
  const [provider, setProvider] = useState<ProviderId>('deepseek');
  const [baseUrl, setBaseUrl] = useState('');
  const [showCustomUrl, setShowCustomUrl] = useState(false);
  const [apiKey, setApiKey] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [connectedMsg, setConnectedMsg] = useState<string | null>(null);

  if (dismissed) return null;

  const catalog = getProviderCatalog(provider);
  const needUrl = provider === 'openai-compatible' || showCustomUrl;

  const handleDismiss = () => {
    setDismissed(true);
    try {
      localStorage.setItem(DISMISS_STORAGE_KEY, '1');
    } catch {
      // Ignore storage errors.
    }
  };

  const handleConnect = async (e: React.FormEvent) => {
    e.preventDefault();
    const cleanKey = apiKey.trim();
    if (!cleanKey) return;
    const cleanUrl = (needUrl ? baseUrl.trim() : catalog.baseUrl) ?? '';
    if (provider === 'openai-compatible' && !cleanUrl) {
      setError('请填写兼容接口的 Base URL');
      return;
    }

    setBusy(true);
    setError(null);
    setConnectedMsg(null);
    try {
      const profiles = [...ensureProviderProfiles(settings.model)];
      const found = profiles.find(
        (p) => p.protocol === provider && (!needUrl || p.baseUrl.trim() === cleanUrl),
      );

      let target: ProviderProfile;
      if (!found) {
        const newId = makeUniqueProfileId(profiles);
        const defaultModelId = catalog.models[0] || 'gpt-4.1';
        const firstEntry = buildSavedModelEntry(provider, defaultModelId, {
          id: `${newId}:${defaultModelId}`,
          profileId: newId,
          baseUrl: cleanUrl || undefined,
        });
        target = {
          id: newId,
          name: PROVIDER_SHORT_LABELS[provider],
          protocol: provider,
          baseUrl: cleanUrl,
          models: [firstEntry],
        };
        profiles.push(target);
      } else if (needUrl && cleanUrl !== found.baseUrl) {
        target = { ...found, baseUrl: cleanUrl };
        const idx = profiles.findIndex((p) => p.id === target.id);
        if (idx >= 0) profiles[idx] = target;
      } else {
        target = found;
      }

      await babel.setApiKey(target.id, cleanKey);

      let chosenEntry = target.models[0];
      let verifiedCount = 0;
      if (babel.fetchRemoteModels) {
        const remote = await babel
          .fetchRemoteModels({
            provider,
            baseUrl: target.baseUrl,
            keyScope: target.id,
          })
          .catch(() => null);
        if (remote && remote.length > 0) {
          verifiedCount = remote.length;
          const nextModels = [...target.models];
          for (const info of remote.slice(0, 6)) {
            if (nextModels.some((m) => m.modelId === info.id)) continue;
            nextModels.push(
              buildSavedModelEntry(provider, info.id, {
                id: makeUniqueSavedModelId(nextModels, target.id, info.id),
                profileId: target.id,
                label: info.displayName || info.id,
                baseUrl: target.baseUrl.trim() || undefined,
                contextWindowTokens: info.contextWindowTokens,
                effortPreset: info.effortPreset,
              }),
            );
          }
          target = { ...target, models: nextModels };
          const idx = profiles.findIndex((p) => p.id === target.id);
          if (idx >= 0) profiles[idx] = target;
          chosenEntry = target.models[0];
        }
      }

      if (!chosenEntry) {
        const fallbackId = catalog.models[0] || 'gpt-4.1';
        chosenEntry = buildSavedModelEntry(provider, fallbackId, {
          id: `${target.id}:${fallbackId}`,
          profileId: target.id,
          baseUrl: target.baseUrl || undefined,
        });
        target = { ...target, models: [chosenEntry] };
        const idx = profiles.findIndex((p) => p.id === target.id);
        if (idx >= 0) profiles[idx] = target;
      }

      const nextBase = {
        ...settings,
        model: {
          ...settings.model,
          providers: profiles,
        },
      };
      const applied = applySelectedModelToSettings(nextBase, target, chosenEntry, true);
      await saveSettings(applied);
      setConnectedMsg(verifiedCount > 0 ? `已连通（${verifiedCount} 个模型可用）` : '密钥已加密保存');
      setApiKey('');
      await refreshKeyStatus();
    } catch (err) {
      setError(
        err instanceof Error
          ? err.message.replace(/^Error invoking remote method '[^']+': (Error: )?/, '')
          : String(err),
      );
    } finally {
      setBusy(false);
    }
  };

  return (
    <form
      className="liquid-glass"
      onSubmit={(e) => void handleConnect(e)}
      style={{
        width: '100%',
        marginTop: 12,
        padding: '12px 14px',
        borderRadius: 14,
        border: '1px solid var(--border)',
        display: 'flex',
        flexDirection: 'column',
        gap: 9,
      }}
    >
      <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8 }}>
        <span style={{ display: 'inline-flex', alignItems: 'center', gap: 6, fontSize: 13, fontWeight: 600 }}>
          <IconKey size={13} />
          <span>快速连接模型（BYOK）</span>
        </span>
        <div style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
          {provider !== 'openai-compatible' && (
            <button
              type="button"
              className="link-btn"
              style={{ fontSize: 12 }}
              onClick={() => setShowCustomUrl((v) => !v)}
            >
              {showCustomUrl ? '默认地址' : '自定义地址'}
            </button>
          )}
          <button
            type="button"
            className="link-btn"
            style={{ fontSize: 12 }}
            onClick={() => useUiStore.getState().set({ settingsOpen: true, settingsTab: 'models' })}
          >
            高级设置
          </button>
          <button type="button" className="link-btn" style={{ fontSize: 12 }} onClick={handleDismiss}>
            跳过
          </button>
        </div>
      </div>

      <div style={{ display: 'flex', flexWrap: 'wrap', gap: 5 }}>
        {QUICK_PROVIDERS.map((id) => {
          const active = provider === id;
          return (
            <button
              key={id}
              type="button"
              className={`st-seg-btn tactile${active ? ' on' : ''}`}
              style={{ fontSize: 12, padding: '4px 10px' }}
              onClick={() => {
                setProvider(id);
                setError(null);
              }}
            >
              {PROVIDER_SHORT_LABELS[id]}
            </button>
          );
        })}
      </div>

      {needUrl && (
        <input
          className="st-input compact"
          placeholder="Base URL（如 https://api.siliconflow.cn/v1）"
          value={baseUrl}
          onChange={(e) => setBaseUrl(e.target.value)}
          spellCheck={false}
        />
      )}

      <div style={{ display: 'flex', gap: 6 }}>
        <input
          type="password"
          className="st-input compact"
          style={{ flex: 1 }}
          placeholder={catalog.hint || '输入 API Key'}
          value={apiKey}
          onChange={(e) => setApiKey(e.target.value)}
          autoComplete="off"
          spellCheck={false}
        />
        <button type="submit" className="btn primary" disabled={busy || !apiKey.trim()}>
          {busy ? '连接中…' : '保存并测通'}
        </button>
      </div>

      {connectedMsg && (
        <span style={{ display: 'inline-flex', alignItems: 'center', gap: 5, fontSize: 12, color: 'var(--accent)' }}>
          <IconCheck size={12} /> {connectedMsg}
        </span>
      )}
      {error && (
        <span role="alert" className="field-error" style={{ fontSize: 12 }}>
          {error}
        </span>
      )}
    </form>
  );
}
