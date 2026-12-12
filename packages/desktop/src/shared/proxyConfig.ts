/**
 * Network proxy configuration normalization, Chromium PAC resolution parsing,
 * and zero-dependency Node 24 `EnvHttpProxyAgent` live hot-swapping.
 */

export type ProxyMode = 'system' | 'custom' | 'direct';

export interface ProxySettings {
  mode: ProxyMode;
  /** Custom HTTP/HTTPS proxy URL when `mode === 'custom'`, e.g. `http://127.0.0.1:7890`. */
  url: string;
}

export const DEFAULT_PROXY_SETTINGS: ProxySettings = {
  mode: 'system',
  url: '',
};

const LOCAL_NO_PROXY = '127.0.0.1,localhost,::1';
const UNDICI_DISPATCHER_SYMBOL = Symbol.for('undici.globalDispatcher.1');

type DispatcherLike = {
  constructor: new (opts?: {
    httpProxy?: string;
    httpsProxy?: string;
    noProxy?: string;
  }) => DispatcherLike;
  close?: () => Promise<void>;
};

let envProxyCtor: DispatcherLike['constructor'] | null = null;

/**
 * Normalizes a user-entered HTTP(S) proxy URL (auto-prepending `http://` when omitted,
 * e.g. `127.0.0.1:7890` -> `http://127.0.0.1:7890`). Returns `''` when empty or invalid
 * unless `strict` is true.
 */
export function normalizeProxyUrl(raw: string | undefined | null, strict = false): string {
  const trimmed = (raw ?? '').trim();
  if (!trimmed) return '';
  const withScheme = /^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(trimmed) ? trimmed : `http://${trimmed}`;
  let parsed: URL;
  try {
    parsed = new URL(withScheme);
  } catch {
    if (strict) throw new Error(`无效的代理地址：${trimmed}`);
    return '';
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    if (strict) throw new Error(`仅支持 HTTP 或 HTTPS 代理地址（例如 http://127.0.0.1:7890）`);
    return '';
  }
  const normalized = parsed.toString();
  return parsed.pathname === '/' && !parsed.search && !parsed.hash ? normalized.replace(/\/$/, '') : normalized;
}

export function normalizeProxySettings(input?: Partial<ProxySettings> | null): ProxySettings {
  const mode: ProxyMode =
    input?.mode === 'custom' || input?.mode === 'direct' || input?.mode === 'system' ? input.mode : 'system';
  const url = normalizeProxyUrl(input?.url, false);
  return {
    mode: mode === 'custom' && !url ? 'system' : mode,
    url,
  };
}

/**
 * Parses Chromium / Electron `session.resolveProxy(...)` PAC output
 * (e.g. `"PROXY 127.0.0.1:7890; DIRECT"` or `"HTTPS proxy.local:8443"`)
 * into a standard HTTP(S) proxy URL, or `null` when `DIRECT` / unsupported.
 */
export function parseChromiumPacProxyResult(pacResult: string | undefined | null): string | null {
  if (!pacResult) return null;
  const entries = pacResult
    .split(';')
    .map((s) => s.trim())
    .filter(Boolean);
  for (const entry of entries) {
    if (/^DIRECT$/i.test(entry)) return null;
    const match = /^(PROXY|HTTP|HTTPS)\s+([^\s;]+)$/i.exec(entry);
    if (!match) continue;
    const kind = match[1]!.toUpperCase();
    const hostPort = match[2]!.trim();
    const scheme = kind === 'HTTPS' ? 'https' : 'http';
    const url = normalizeProxyUrl(`${scheme}://${hostPort}`, false);
    if (url) return url;
  }
  return null;
}

/**
 * Updates `HTTP_PROXY` / `HTTPS_PROXY` / `NO_PROXY` and hot-swaps Node 24's built-in
 * `EnvHttpProxyAgent` global fetch dispatcher (when launched with `NODE_USE_ENV_PROXY=1`).
 */
export function applyNodeEnvProxy(mode: ProxyMode, effectiveProxyUrl: string | null): void {
  const cleanUrl = mode === 'direct' ? null : normalizeProxyUrl(effectiveProxyUrl, false) || null;
  process.env.NO_PROXY = mode === 'direct' ? '*' : LOCAL_NO_PROXY;
  process.env.no_proxy = process.env.NO_PROXY;

  if (cleanUrl) {
    process.env.HTTP_PROXY = cleanUrl;
    process.env.HTTPS_PROXY = cleanUrl;
    process.env.http_proxy = cleanUrl;
    process.env.https_proxy = cleanUrl;
  } else {
    delete process.env.HTTP_PROXY;
    delete process.env.HTTPS_PROXY;
    delete process.env.http_proxy;
    delete process.env.https_proxy;
  }

  const g = globalThis as unknown as Record<symbol, DispatcherLike | undefined>;
  const current = g[UNDICI_DISPATCHER_SYMBOL];
  if (!envProxyCtor && current && current.constructor?.name === 'EnvHttpProxyAgent') {
    envProxyCtor = current.constructor;
  }
  if (!envProxyCtor) return;

  try {
    const next = cleanUrl
      ? new envProxyCtor({
          httpProxy: cleanUrl,
          httpsProxy: cleanUrl,
          noProxy: LOCAL_NO_PROXY,
        })
      : new envProxyCtor({
          noProxy: '*',
        });
    g[UNDICI_DISPATCHER_SYMBOL] = next;
    if (current && current !== next && typeof current.close === 'function') {
      void current.close().catch(() => undefined);
    }
  } catch {
    // Keep existing dispatcher if Node internals change in a future runtime.
  }
}
