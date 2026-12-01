import { describe, expect, it } from 'vitest';
import { DEFAULT_SETTINGS, type ModelSettings, type ProviderProfile } from './ipc';
import { isValidKeyScope, resolveActiveModelConfig } from './providerResolution';

describe('multi-provider resolution and scoped API keys', () => {
  it('validates safe API key scope identifiers and rejects traversal or spaces', () => {
    expect(isValidKeyScope('openai')).toBe(true);
    expect(isValidKeyScope('prov-m1a2b3-2')).toBe(true);
    expect(isValidKeyScope('custom:relay_1.v2')).toBe(true);
    expect(isValidKeyScope('')).toBe(false);
    expect(isValidKeyScope('../etc/passwd')).toBe(false);
    expect(isValidKeyScope('bad scope')).toBe(false);
  });

  it('preserves legacy single-provider keyScope for seamless migration', () => {
    const resolved = resolveActiveModelConfig({
      ...DEFAULT_SETTINGS.model,
      provider: 'openai',
      baseUrl: 'https://relay-a.example.com/v1',
      translationModel: 'gpt-6.1-sol',
    });
    expect(resolved.keyScope).toBe('openai');
    expect(resolved.provider).toBe('openai');
    expect(resolved.baseUrl).toBe('https://relay-a.example.com/v1');
    expect(resolved.translationModel).toBe('gpt-6.1-sol');
  });

  it('isolates multiple provider profiles sharing the same protocol by profile ID', () => {
    const profiles: ProviderProfile[] = [
      {
        id: 'openai',
        name: '官方 OpenAI',
        protocol: 'openai',
        baseUrl: '',
        models: [
          {
            id: 'openai:gpt-5',
            profileId: 'openai',
            label: 'GPT-5',
            provider: 'openai',
            modelId: 'gpt-5',
            contextWindowTokens: 400_000,
            effortPreset: 'off-xhigh',
          },
        ],
      },
      {
        id: 'prov-relay-2',
        name: '中转节点 B',
        protocol: 'openai',
        baseUrl: 'https://relay-b.example.com/v1',
        models: [
          {
            id: 'prov-relay-2:gpt-6.2-astra',
            profileId: 'prov-relay-2',
            label: 'GPT-6.2 Astra',
            provider: 'openai',
            modelId: 'gpt-6.2-astra',
            contextWindowTokens: 272_000,
            effortPreset: 'off-xhigh',
            serviceTier: 'priority',
          },
        ],
      },
      {
        id: 'prov-deepseek',
        name: 'DeepSeek 官方',
        protocol: 'deepseek',
        baseUrl: 'https://api.deepseek.com',
        models: [
          {
            id: 'prov-deepseek:deepseek-flash',
            profileId: 'prov-deepseek',
            label: 'DeepSeek Flash',
            provider: 'deepseek',
            modelId: 'deepseek-flash',
            contextWindowTokens: 1_048_576,
            effortPreset: 'off-low-high',
          },
        ],
      },
    ];

    const modelB: ModelSettings = {
      ...DEFAULT_SETTINGS.model,
      providers: profiles,
      activeProfileId: 'prov-relay-2',
      activeModelId: 'prov-relay-2:gpt-6.2-astra',
    };
    expect(resolveActiveModelConfig(modelB)).toMatchObject({
      keyScope: 'prov-relay-2',
      profileId: 'prov-relay-2',
      provider: 'openai',
      baseUrl: 'https://relay-b.example.com/v1',
      translationModel: 'gpt-6.2-astra',
      contextWindowTokens: 272_000,
      effortPreset: 'off-xhigh',
      serviceTier: 'priority',
    });

    const modelDS: ModelSettings = {
      ...DEFAULT_SETTINGS.model,
      providers: profiles,
      activeProfileId: 'prov-deepseek',
      activeModelId: 'prov-deepseek:deepseek-flash',
    };
    expect(resolveActiveModelConfig(modelDS)).toMatchObject({
      keyScope: 'prov-deepseek',
      provider: 'deepseek',
      baseUrl: 'https://api.deepseek.com',
      translationModel: 'deepseek-flash',
      effortPreset: 'off-low-high',
    });
  });
});
