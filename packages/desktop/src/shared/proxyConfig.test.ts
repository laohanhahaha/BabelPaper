import { describe, expect, it } from 'vitest';
import {
  applyNodeEnvProxy,
  normalizeProxySettings,
  normalizeProxyUrl,
  parseChromiumPacProxyResult,
} from './proxyConfig';

describe('proxyConfig', () => {
  it('normalizes user-entered proxy URLs including bare host:port', () => {
    expect(normalizeProxyUrl('')).toBe('');
    expect(normalizeProxyUrl('127.0.0.1:7890')).toBe('http://127.0.0.1:7890');
    expect(normalizeProxyUrl('http://127.0.0.1:7890/')).toBe('http://127.0.0.1:7890');
    expect(normalizeProxyUrl('https://proxy.example.com:8443')).toBe('https://proxy.example.com:8443');
    expect(normalizeProxyUrl('socks5://127.0.0.1:7890', false)).toBe('');
    expect(() => normalizeProxyUrl('socks5://127.0.0.1:7890', true)).toThrow(/HTTP/);
  });

  it('normalizes ProxySettings and falls back to system when custom URL is empty', () => {
    expect(normalizeProxySettings(undefined)).toEqual({ mode: 'system', url: '' });
    expect(normalizeProxySettings({ mode: 'custom', url: '' })).toEqual({ mode: 'system', url: '' });
    expect(normalizeProxySettings({ mode: 'custom', url: '127.0.0.1:7897' })).toEqual({
      mode: 'custom',
      url: 'http://127.0.0.1:7897',
    });
    expect(normalizeProxySettings({ mode: 'direct', url: '127.0.0.1:7890' })).toEqual({
      mode: 'direct',
      url: 'http://127.0.0.1:7890',
    });
  });

  it('parses Chromium PAC resolveProxy results', () => {
    expect(parseChromiumPacProxyResult('DIRECT')).toBeNull();
    expect(parseChromiumPacProxyResult('PROXY 127.0.0.1:7890; DIRECT')).toBe('http://127.0.0.1:7890');
    expect(parseChromiumPacProxyResult('HTTPS corp-gw.internal:8443')).toBe('https://corp-gw.internal:8443');
    expect(parseChromiumPacProxyResult('SOCKS5 127.0.0.1:1080; PROXY 127.0.0.1:7890')).toBe(
      'http://127.0.0.1:7890',
    );
  });

  it('updates process.env proxy variables cleanly for custom and direct modes', () => {
    const prevHttp = process.env.HTTP_PROXY;
    const prevHttps = process.env.HTTPS_PROXY;
    const prevNo = process.env.NO_PROXY;
    try {
      applyNodeEnvProxy('custom', '127.0.0.1:7890');
      expect(process.env.HTTP_PROXY).toBe('http://127.0.0.1:7890');
      expect(process.env.HTTPS_PROXY).toBe('http://127.0.0.1:7890');
      expect(process.env.NO_PROXY).toContain('127.0.0.1');

      applyNodeEnvProxy('direct', 'http://127.0.0.1:7890');
      expect(process.env.HTTP_PROXY).toBeUndefined();
      expect(process.env.HTTPS_PROXY).toBeUndefined();
      expect(process.env.NO_PROXY).toBe('*');
    } finally {
      if (prevHttp === undefined) delete process.env.HTTP_PROXY;
      else process.env.HTTP_PROXY = prevHttp;
      if (prevHttps === undefined) delete process.env.HTTPS_PROXY;
      else process.env.HTTPS_PROXY = prevHttps;
      if (prevNo === undefined) delete process.env.NO_PROXY;
      else process.env.NO_PROXY = prevNo;
    }
  });
});
