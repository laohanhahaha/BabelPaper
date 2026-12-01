import { describe, expect, it } from 'vitest';
import type { SessionActivity } from '@babelpaper/core';
import { activityMessage } from './activityMessage';

const idle: SessionActivity = { paused: null, queued: 0, requests: [], layout: null };
describe('slow model feedback', () => {
  it('distinguishes waiting for the provider from receiving an incomplete first sentence', () => {
    const request = { nodeId: 'a', phase: 'waiting' as const, since: 1000 };
    expect(activityMessage({ ...idle, requests: [request] }, 17000)).toEqual({ text: '等待模型响应 · 可以先阅读原文', elapsed: '已等待 16 秒' });
    expect(activityMessage({ ...idle, requests: [{ ...request, phase: 'receiving' }] }, 17000).text).toContain('首句完整');
  });
  it('keeps a pause visible while requests drain and never shows a negative retry timer', () => {
    const requests: SessionActivity['requests'] = [{ nodeId: 'a', phase: 'retrying', since: 1000, retryAt: 5000 }];
    expect(activityMessage({ ...idle, requests, paused: 'user' }, 7000).text).toContain('收尾');
    expect(activityMessage({ ...idle, requests }, 7000).elapsed).toBe('0 秒后重试');
    expect(activityMessage({ ...idle, layout: { pageIndex: 2, mode: 'reading', since: 1000 } }, 7000).text).toContain('译文可直接阅读');
    expect(activityMessage({ ...idle, layoutFallback: { pageIndex: 2, mode: 'reading' } }, 7000).text).toContain('使用本地排版');
  });
});
