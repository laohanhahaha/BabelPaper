import { app, BrowserWindow, contentTracing, dialog, ipcMain, nativeTheme, net, shell } from 'electron';
import { readFile, writeFile } from 'node:fs/promises';
import { basename, join, resolve } from 'node:path';
import { fetchProviderModels } from '@babelpaper/engine';
import {
  DEFAULT_DARK_BRIGHTNESS,
  DEFAULT_LIGHT_BRIGHTNESS,
  clampBrightness,
  type AppSettings,
  type OpenedFile,
  type PaperTone,
  type ProviderId,
} from '../shared/ipc';
import { apiKeyStatus, clearApiKey, getApiKey, loadSettings, saveSettings, setApiKey } from './settings';
import { connectRenderer, getEngineApiInfo, reconfigureEngine, startEngine, stopEngine } from './engineHost';
import { updates } from './updates';

app.setAppUserModelId('com.babelpaper.desktop');

const TITLE_BAR_HEIGHT = 39;
const DIM_VEIL_RGB: readonly [number, number, number] = [14, 16, 20]; // matches .eye-dimmer-veil (#0e1014)
const benchmark = process.env.BABEL_BENCHMARK === '1' && !app.isPackaged;
const cpuThrottle = benchmark ? Math.max(1, Number(process.env.BABEL_CPU_THROTTLE ?? 1)) : 1;
const offscreenBenchmark = benchmark && process.env.BABEL_BENCHMARK_OFFSCREEN === '1';
if (benchmark) {
  app.commandLine.appendSwitch('disable-background-timer-throttling');
  app.commandLine.appendSwitch('disable-renderer-backgrounding');
  app.commandLine.appendSwitch('disable-backgrounding-occluded-windows');
  app.commandLine.appendSwitch('disable-features', 'CalculateNativeWinOcclusion');
}
if (process.env.BABEL_TEST_USER_DATA && !app.isPackaged) app.setPath('userData', resolve(process.env.BABEL_TEST_USER_DATA));
// Portable profiles and acceptance runs can choose a separate local project store.
const dataDirectory = process.argv.find((arg) => arg.startsWith('--data-dir='))?.slice('--data-dir='.length);
if (dataDirectory) app.setPath('userData', resolve(dataDirectory));

async function readPdf(path: string): Promise<OpenedFile> {
  const data = await readFile(path);
  return { path, name: basename(path), data: new Uint8Array(data) };
}

function initialFilePath(): string | null {
  const fromEnv = process.env.BABEL_OPEN;
  if (fromEnv) return resolve(fromEnv);
  const fromArgs = process.argv.slice(1).find((arg) => arg.toLowerCase().endsWith('.pdf'));
  return fromArgs ? resolve(fromArgs) : null;
}

function blendHexWithVeil(hex: string, dimOpacity: number): string {
  const alpha = Math.max(0, Math.min(0.55, Number.isFinite(dimOpacity) ? dimOpacity : 0));
  const clean = hex.replace('#', '');
  const r = parseInt(clean.slice(0, 2), 16);
  const g = parseInt(clean.slice(2, 4), 16);
  const b = parseInt(clean.slice(4, 6), 16);
  const mix = (base: number, veil: number) => Math.round(base * (1 - alpha) + veil * alpha);
  const toHex = (n: number) => Math.max(0, Math.min(255, n)).toString(16).padStart(2, '0');
  return `#${toHex(mix(r, DIM_VEIL_RGB[0]))}${toHex(mix(g, DIM_VEIL_RGB[1]))}${toHex(mix(b, DIM_VEIL_RGB[2]))}`;
}

function titleBarColorsFor(opts: { dark: boolean; paperTone: PaperTone; dimOpacity: number }): {
  color: string;
  symbolColor: string;
} {
  if (opts.dark) {
    // Dark .titlebar-bar is rgba(14,16,20,0.80) over #131519 -> #0f1115
    return {
      color: blendHexWithVeil('#0f1115', opts.dimOpacity),
      symbolColor: blendHexWithVeil('#e6e9ef', opts.dimOpacity),
    };
  }
  const toneBg: Record<PaperTone, string> = {
    matte: '#f2f3f5',
    mist: '#f5f6f8',
    stone: '#f2f1ed',
    white: '#ffffff',
    sepia: '#f4efe4',
  };
  const baseBg = toneBg[opts.paperTone] ?? '#f2f3f5';
  return {
    color: blendHexWithVeil(baseBg, opts.dimOpacity),
    symbolColor: blendHexWithVeil('#1e2128', opts.dimOpacity),
  };
}

function titleBarColors(
  settings: Pick<AppSettings, 'theme' | 'paperTone' | 'lightBrightness' | 'darkBrightness'> = loadSettings(),
): { color: string; symbolColor: string } {
  const dark = settings.theme === 'dark' || (settings.theme === 'system' && nativeTheme.shouldUseDarkColors);
  const pct = dark
    ? clampBrightness(settings.darkBrightness, DEFAULT_DARK_BRIGHTNESS)
    : clampBrightness(settings.lightBrightness, DEFAULT_LIGHT_BRIGHTNESS);
  const dimOpacity = Math.max(0, Math.min(0.55, (100 - pct) / 100));
  return titleBarColorsFor({ dark, paperTone: settings.paperTone || 'matte', dimOpacity });
}

function createWindow(): BrowserWindow {
  const initialOverlay = titleBarColors();
  const win = new BrowserWindow({
    width: 1480,
    height: 920,
    minWidth: 960,
    minHeight: 600,
    show: false,
    title: 'BabelPaper',
    backgroundColor: initialOverlay.color,
    titleBarStyle: 'hidden',
    titleBarOverlay: { ...initialOverlay, height: TITLE_BAR_HEIGHT },
    trafficLightPosition: { x: 14, y: 12 },
    webPreferences: {
      preload: join(__dirname, '../preload/index.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      backgroundThrottling: !benchmark,
      offscreen: offscreenBenchmark,
    },
  });

  if (offscreenBenchmark) win.webContents.setFrameRate(60);
  win.once('ready-to-show', () => { if (offscreenBenchmark) return; if (benchmark) win.showInactive(); else win.show(); });

  // External links open in the system browser; the app never navigates away.
  win.webContents.setWindowOpenHandler(({ url }) => {
    if (url.startsWith('https://')) void shell.openExternal(url);
    return { action: 'deny' };
  });
  win.webContents.on('will-navigate', (event) => event.preventDefault());

  nativeTheme.on('updated', () => {
    if (process.platform !== 'darwin') {
      win.setTitleBarOverlay({ ...titleBarColors(), height: TITLE_BAR_HEIGHT });
    }
  });

  // Opt-in local profiling captures startup work without changing packaged builds.
  if (benchmark && (process.env.BABEL_CPU_PROFILE || cpuThrottle > 1)) {
    win.webContents.debugger.attach('1.3');
    void (async () => {
      try {
        if (cpuThrottle > 1) await win.webContents.debugger.sendCommand('Emulation.setCPUThrottlingRate', { rate: cpuThrottle });
        if (!process.env.BABEL_CPU_PROFILE) return;
        const path = resolve(process.env.BABEL_CPU_PROFILE);
        await win.webContents.debugger.sendCommand('Profiler.enable');
        await win.webContents.debugger.sendCommand('Profiler.start');
        await new Promise((r) => setTimeout(r, 5000));
        const { profile } = await win.webContents.debugger.sendCommand('Profiler.stop');
        await writeFile(path, JSON.stringify(profile));
      } catch (error) { console.warn('[profile failed]', error); }
      finally { if (cpuThrottle === 1 && win.webContents.debugger.isAttached()) win.webContents.debugger.detach(); }
    })();
  }

  if (process.env.ELECTRON_RENDERER_URL) {
    void win.loadURL(process.env.ELECTRON_RENDERER_URL + (benchmark ? '?benchmark=1' : ''));
  } else {
    void win.loadFile(join(__dirname, '../renderer/index.html'), { query: benchmark ? { benchmark: '1' } : undefined });
  }

  scheduleScreenshot(win);
  if (process.env.BABEL_DEBUG && !app.isPackaged) {
    // Development aid: mirror renderer console output into the terminal.
    win.webContents.on('console-message', (event) => {
      console.log(`[renderer:${event.level}] ${event.message} (${event.sourceId}:${event.lineNumber})`);
    });
    win.webContents.on('render-process-gone', (_event, details) => console.log('[renderer gone]', details));
    win.webContents.on('did-fail-load', (_event, code, description, url) => console.log('[load failed]', code, description, url));
  }
  return win;
}

/**
 * Development aid: BABEL_SCREENSHOT=out.png captures the window after
 * BABEL_SCREENSHOT_DELAY ms (default 6000) and quits. BABEL_EVAL, if set, is
 * evaluated in the page at that moment (its result is printed) and the
 * capture happens BABEL_EVAL_SETTLE ms (default 1500) later.
 */
function scheduleScreenshot(win: BrowserWindow): void {
  const target = process.env.BABEL_SCREENSHOT;
  if (!target || app.isPackaged) return;
  const delay = Number(process.env.BABEL_SCREENSHOT_DELAY ?? 6000);
  const script = process.env.BABEL_EVAL;
  let peakWorkingSetKiB = 0;
  const memoryTimer = benchmark ? setInterval(() => {
    peakWorkingSetKiB = Math.max(peakWorkingSetKiB, app.getAppMetrics().reduce((sum, m) => sum + m.memory.workingSetSize, 0));
  }, 1000) : null;
  win.webContents.once('did-finish-load', () => {
    setTimeout(async () => {
      if (script) {
        try {
          const result: unknown = await win.webContents.executeJavaScript(script, true);
          console.log('[eval]', typeof result === 'string' ? result : JSON.stringify(result, null, 1));
        } catch (error) {
          console.log('[eval failed]', error);
        }
        await new Promise((r) => setTimeout(r, Number(process.env.BABEL_EVAL_SETTLE ?? 1500)));
      }
      const image = await win.webContents.capturePage();
      await writeFile(resolve(target), image.toPNG());
      if (memoryTimer) clearInterval(memoryTimer);
      if (benchmark) console.log('[process-memory]', JSON.stringify({ peakWorkingSetKiB, processes: app.getAppMetrics().map((m) => ({ type: m.type, serviceName: m.serviceName, memory: m.memory })) }));
      app.quit();
    }, delay);
  });
}

function registerIpc(): void {
  ipcMain.handle('update:get', () => updates.status);
  ipcMain.handle('update:check', () => updates.check());
  ipcMain.handle('update:download', () => updates.download());
  ipcMain.handle('update:install', () => updates.install());
  ipcMain.handle('dialog:openPdf', async (event) => {
    const win = BrowserWindow.fromWebContents(event.sender);
    const options: Electron.OpenDialogOptions = {
      title: '打开论文',
      filters: [{ name: 'PDF', extensions: ['pdf'] }],
      properties: ['openFile'],
    };
    const result = win ? await dialog.showOpenDialog(win, options) : await dialog.showOpenDialog(options);
    const path = result.filePaths[0];
    return result.canceled || !path ? null : readPdf(path);
  });

  ipcMain.handle('file:initial', async () => {
    const path = initialFilePath();
    return path ? readPdf(path) : null;
  });

  ipcMain.handle('settings:get', () => loadSettings());
  ipcMain.handle('settings:save', (_event, settings: AppSettings) => {
    saveSettings(settings);
    reconfigureEngine();
  });
  ipcMain.on(
    'window:syncTitleBar',
    (event, input: { dark?: boolean; paperTone?: PaperTone; dimOpacity?: number }) => {
      if (process.platform === 'darwin') return;
      const win = BrowserWindow.fromWebContents(event.sender);
      if (!win || win.isDestroyed()) return;
      const overlay = {
        ...titleBarColorsFor({
          dark: Boolean(input?.dark),
          paperTone: input?.paperTone ?? 'matte',
          dimOpacity: typeof input?.dimOpacity === 'number' ? input.dimOpacity : 0,
        }),
        height: TITLE_BAR_HEIGHT,
      };
      win.setTitleBarOverlay(overlay);
    },
  );
  ipcMain.handle('apiKey:status', (_event, scope: string) => apiKeyStatus(scope));
  ipcMain.handle('apiKey:set', (_event, scope: string, key: string) => {
    const status = setApiKey(scope, key);
    reconfigureEngine();
    return status;
  });
  ipcMain.handle('apiKey:clear', (_event, scope: string) => {
    const status = clearApiKey(scope);
    reconfigureEngine();
    return status;
  });
  ipcMain.handle('models:fetch', async (_event, input: { provider: ProviderId; baseUrl: string; keyScope?: string }) => {
    const apiKey = getApiKey(input.keyScope || input.provider);
    if (!apiKey) throw new Error('请先保存当前提供商的 API Key 再获取模型列表');
    return fetchProviderModels({
      provider: input.provider,
      baseUrl: input.baseUrl,
      apiKey,
      fetch: net.fetch as unknown as typeof globalThis.fetch,
    });
  });
  ipcMain.handle('shell:openPath', async (_event, dirPath: string) => {
    const allowedRoot = resolve(app.getPath('userData'));
    const target = resolve(dirPath);
    if (target === allowedRoot || target.startsWith(`${allowedRoot}\\`) || target.startsWith(`${allowedRoot}/`)) {
      await shell.openPath(target);
    }
  });
  // The renderer asks for a port at startup and again after an engine restart or reload.
  ipcMain.on('engine:connect', (event) => connectRenderer(event.sender));
  ipcMain.handle('engine:api', () => getEngineApiInfo());
}

app.whenReady().then(() => {
  if (benchmark && process.env.BABEL_STARTUP_TRACE) {
    void contentTracing.startRecording({ included_categories: ['devtools.timeline', 'blink.user_timing', 'v8'] }).then(() => {
      setTimeout(() => { void contentTracing.stopRecording(resolve(process.env.BABEL_STARTUP_TRACE!)); }, 5000);
    });
  }
  registerIpc();
  startEngine();
  createWindow();
  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow();
  });
});

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') app.quit();
});

let engineStopped = false;
app.on('before-quit', (event) => {
  if (engineStopped) return;
  // Let the engine record in-flight requests and close its databases first.
  event.preventDefault();
  void stopEngine().finally(() => {
    engineStopped = true;
    app.quit();
  });
});
