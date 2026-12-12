import { app, BrowserWindow, contentTracing, dialog, ipcMain, nativeTheme, net, screen, shell } from 'electron';
import { readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, join, resolve } from 'node:path';
import { fetchProviderModels, HttpEmbeddingProvider, LocalOnnxEmbeddingProvider } from '@babelpaper/engine';
import {
  DEFAULT_DARK_BRIGHTNESS,
  DEFAULT_LIGHT_BRIGHTNESS,
  clampBrightness,
  type AppSettings,
  type EmbeddingSettings,
  type LibraryRelocateRequest,
  type OpenedFile,
  type PaperTone,
  type PdfExportRequest,
  type ProviderId,
} from '../shared/ipc';
import { resolveActiveModelConfig, resolveEmbeddingRuntimeConfig } from '../shared/providerResolution';
import { buildDiagnosticZipBuffer, installProcessErrorHooks } from './diagnosticLogger';
import { apiKeyStatus, clearApiKey, getApiKey, loadSettings, saveSettings, setApiKey } from './settings';
import {
  connectRenderer,
  getActiveLibraryDir,
  getDefaultLibraryDir,
  getEngineApiInfo,
  getLogsDir,
  getMainLogger,
  reconfigureEngine,
  restartEngine,
  startEngine,
  stopEngine,
  syncHostAndEngineProxy,
} from './engineHost';
import { executeLibraryRelocation, inspectLibraryDirectory } from './libraryRelocate';
import { createLibraryBackupArchive, restoreLibraryBackupArchive } from './libraryBackup';
import {
  MIN_WINDOW_HEIGHT,
  MIN_WINDOW_WIDTH,
  clampWindowBounds,
  extractPdfArg,
  loadWindowState,
  saveWindowState,
  type WindowBoundsState,
} from './windowState';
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

const isolatedProfile = benchmark || Boolean(process.env.BABEL_TEST_USER_DATA) || Boolean(dataDirectory);
const hasSingleInstanceLock = isolatedProfile ? true : app.requestSingleInstanceLock();
if (!hasSingleInstanceLock) {
  app.quit();
}

let mainWindow: BrowserWindow | null = null;
let pendingOpenFilePath: string | null = null;

async function readPdf(path: string): Promise<OpenedFile> {
  const data = await readFile(path);
  return { path, name: basename(path), data: new Uint8Array(data) };
}

function initialFilePath(): string | null {
  if (pendingOpenFilePath) {
    const p = pendingOpenFilePath;
    pendingOpenFilePath = null;
    return p;
  }
  const fromEnv = process.env.BABEL_OPEN;
  if (fromEnv) return resolve(fromEnv);
  return extractPdfArg(process.argv);
}

function dispatchExternalPdf(filePath: string): void {
  const win = mainWindow;
  if (!win || win.isDestroyed()) {
    pendingOpenFilePath = filePath;
    return;
  }
  if (win.isMinimized()) win.restore();
  win.show();
  win.focus();
  void readPdf(filePath)
    .then((opened) => {
      if (!win.isDestroyed()) win.webContents.send('file:open', opened);
    })
    .catch((error) => {
      console.warn('[open-file failed]', filePath, error);
    });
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
  const windowStatePath = join(app.getPath('userData'), 'window-state.json');
  const displays = screen.getAllDisplays().map((d) => d.workArea);
  const savedBounds = benchmark
    ? { width: 1480, height: 920, maximized: false }
    : clampWindowBounds(loadWindowState(windowStatePath), displays);

  const win = new BrowserWindow({
    x: savedBounds.x,
    y: savedBounds.y,
    width: savedBounds.width,
    height: savedBounds.height,
    minWidth: MIN_WINDOW_WIDTH,
    minHeight: MIN_WINDOW_HEIGHT,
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
  mainWindow = win;

  if (!benchmark && !offscreenBenchmark) {
    let saveTimer: ReturnType<typeof setTimeout> | null = null;
    const captureBounds = (): WindowBoundsState => {
      const maximized = win.isMaximized();
      const b = maximized ? win.getNormalBounds() : win.getBounds();
      return { x: b.x, y: b.y, width: b.width, height: b.height, maximized };
    };
    const scheduleSave = () => {
      if (saveTimer) clearTimeout(saveTimer);
      saveTimer = setTimeout(() => {
        saveTimer = null;
        if (!win.isDestroyed()) saveWindowState(windowStatePath, captureBounds());
      }, 300);
    };
    win.on('resize', scheduleSave);
    win.on('move', scheduleSave);
    win.on('maximize', scheduleSave);
    win.on('unmaximize', scheduleSave);
    win.on('close', () => {
      if (saveTimer) {
        clearTimeout(saveTimer);
        saveTimer = null;
      }
      if (!win.isDestroyed()) saveWindowState(windowStatePath, captureBounds());
    });
  }
  win.on('closed', () => {
    if (mainWindow === win) mainWindow = null;
  });

  if (offscreenBenchmark) win.webContents.setFrameRate(60);
  win.once('ready-to-show', () => {
    if (offscreenBenchmark) return;
    if (benchmark) {
      win.showInactive();
      return;
    }
    if (savedBounds.maximized) win.maximize();
    win.show();
  });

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
  win.webContents.on('render-process-gone', (_event, details) => {
    getMainLogger().error('renderer', 'render-process-gone:', details);
    if (process.env.BABEL_DEBUG && !app.isPackaged) console.log('[renderer gone]', details);
  });
  win.webContents.on('did-fail-load', (_event, code, description, url) => {
    getMainLogger().error('renderer', `did-fail-load (${code}): ${description} ${url}`);
    if (process.env.BABEL_DEBUG && !app.isPackaged) console.log('[load failed]', code, description, url);
  });
  if (process.env.BABEL_DEBUG && !app.isPackaged) {
    // Development aid: mirror renderer console output into the terminal.
    win.webContents.on('console-message', (event) => {
      console.log(`[renderer:${event.level}] ${event.message} (${event.sourceId}:${event.lineNumber})`);
    });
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
      title: '打开论文或手册 PDF',
      filters: [{ name: 'PDF', extensions: ['pdf'] }],
      properties: ['openFile'],
    };
    const result = win ? await dialog.showOpenDialog(win, options) : await dialog.showOpenDialog(options);
    const path = result.filePaths[0];
    return result.canceled || !path ? null : readPdf(path);
  });

  ipcMain.handle('dialog:openPdfs', async (event) => {
    const win = BrowserWindow.fromWebContents(event.sender);
    const options: Electron.OpenDialogOptions = {
      title: '导入 PDF 文档（可多选）',
      filters: [{ name: 'PDF', extensions: ['pdf'] }],
      properties: ['openFile', 'multiSelections'],
    };
    const result = win ? await dialog.showOpenDialog(win, options) : await dialog.showOpenDialog(options);
    if (result.canceled || result.filePaths.length === 0) return [];
    const opened: OpenedFile[] = [];
    for (const filePath of result.filePaths) {
      try {
        opened.push(await readPdf(filePath));
      } catch (error) {
        console.warn('[openPdfs failed]', filePath, error);
      }
    }
    return opened;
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
    await syncHostAndEngineProxy();
    return fetchProviderModels({
      provider: input.provider,
      baseUrl: input.baseUrl,
      apiKey,
      fetch: net.fetch as unknown as typeof globalThis.fetch,
    });
  });
  ipcMain.handle('embedding:test', async (_event, input: EmbeddingSettings) => {
    const settings = loadSettings();
    const runtime = resolveEmbeddingRuntimeConfig(input, settings.model, getApiKey, { requireEnabled: false });
    if (!runtime) {
      throw new Error('请填写完整的 Embedding 接口地址、模型名以及所需 API Key');
    }
    await syncHostAndEngineProxy();
    const startedAt = Date.now();
    const provider =
      runtime.protocol === 'local-onnx'
        ? new LocalOnnxEmbeddingProvider({
            model: runtime.model,
            cacheDir: join(app.getPath('userData'), 'models', 'onnx'),
            remoteHost: runtime.remoteHost,
          })
        : new HttpEmbeddingProvider({
            protocol: runtime.protocol,
            baseUrl: runtime.baseUrl,
            model: runtime.model,
            apiKey: runtime.apiKey,
            fetch: net.fetch as unknown as typeof globalThis.fetch,
          });
    const vec = await provider.embedQuery('BabelPaper vector retrieval health check');
    return {
      ok: true,
      dims: vec.length,
      latencyMs: Date.now() - startedAt,
      model: runtime.model,
    };
  });
  ipcMain.handle('dialog:pickLibraryDir', async (event) => {
    const win = BrowserWindow.fromWebContents(event.sender);
    const options: Electron.OpenDialogOptions = {
      title: '选择新的本地托管文档库目录',
      defaultPath: getActiveLibraryDir(),
      properties: ['openDirectory', 'createDirectory'],
    };
    const result = win ? await dialog.showOpenDialog(win, options) : await dialog.showOpenDialog(options);
    const chosen = result.filePaths[0];
    if (result.canceled || !chosen) return null;
    return inspectLibraryDirectory(getActiveLibraryDir(), chosen);
  });
  ipcMain.handle('dialog:pickZoteroDir', async (event) => {
    const win = BrowserWindow.fromWebContents(event.sender);
    const options: Electron.OpenDialogOptions = {
      title: '选择本机 Zotero 数据目录（包含 zotero.sqlite）',
      properties: ['openDirectory'],
    };
    const result = win ? await dialog.showOpenDialog(win, options) : await dialog.showOpenDialog(options);
    if (result.canceled || !result.filePaths[0]) return null;
    return result.filePaths[0];
  });
  ipcMain.handle('dialog:pickDir', async (event, customTitle?: string) => {
    const win = BrowserWindow.fromWebContents(event.sender);
    const options: Electron.OpenDialogOptions = {
      title: typeof customTitle === 'string' && customTitle.trim() ? customTitle.trim() : '选择本地文献目录',
      properties: ['openDirectory'],
    };
    const result = win ? await dialog.showOpenDialog(win, options) : await dialog.showOpenDialog(options);
    if (result.canceled || !result.filePaths[0]) return null;
    return result.filePaths[0];
  });
  ipcMain.handle('library:relocate', async (_event, input: LibraryRelocateRequest) => {
    const previousDir = getActiveLibraryDir();
    const defaultDir = getDefaultLibraryDir();
    const targetDir = input.targetDir?.trim() ? resolve(input.targetDir.trim()) : defaultDir;
    const isDefault =
      (process.platform === 'win32' ? targetDir.toLowerCase() : targetDir) ===
      (process.platform === 'win32' ? defaultDir.toLowerCase() : defaultDir);

    const check = inspectLibraryDirectory(previousDir, targetDir);
    if (check.conflictReason) {
      throw new Error(check.conflictReason);
    }

    await stopEngine();
    let relocated = { copiedFiles: 0, removedOld: false };
    try {
      relocated = executeLibraryRelocation(previousDir, targetDir, {
        mode: input.mode,
        removeOld: Boolean(input.removeOld),
      });
      const currentSettings = loadSettings();
      saveSettings({
        ...currentSettings,
        libraryDir: isDefault ? undefined : targetDir,
      });
    } finally {
      await restartEngine();
    }

    return {
      ok: true,
      libraryDir: targetDir,
      previousDir,
      isDefault,
      copiedFiles: relocated.copiedFiles,
      removedOld: relocated.removedOld,
    };
  });
  ipcMain.handle('export:pdf', async (event, input: PdfExportRequest) => {
    const api = await getEngineApiInfo();
    if (!api) throw new Error('本地文档引擎尚未就绪');
    const win = BrowserWindow.fromWebContents(event.sender);
    const suffix = input.mode === 'bilingual' ? '双语对照' : '中文译文';
    const safeTitle = (input.title || 'document').replace(/[<>:"/\\|?*\x00-\x1f]/g, '_').slice(0, 72) || 'document';
    const saveOpts: Electron.SaveDialogOptions = {
      title: `导出 ${suffix} PDF`,
      defaultPath: join(app.getPath('documents'), `${safeTitle}-${suffix}.pdf`),
      filters: [{ name: 'PDF 文档', extensions: ['pdf'] }],
    };
    const saveRes = win ? await dialog.showSaveDialog(win, saveOpts) : await dialog.showSaveDialog(saveOpts);
    if (saveRes.canceled || !saveRes.filePath) {
      return { canceled: true };
    }

    const qs = new URLSearchParams({
      mode: input.mode,
      onlyTranslated: input.onlyTranslated === false ? '0' : '1',
    });
    if (input.pages && input.pages.length > 0) {
      qs.set('pages', input.pages.join(','));
    }
    const resp = await net.fetch(
      `${api.baseUrl}/api/web/workspace/${encodeURIComponent(input.docId)}/print-html?${qs.toString()}`,
      { headers: { 'X-Babel-Token': api.token } },
    );
    if (!resp.ok) {
      throw new Error(`生成打印页面失败（HTTP ${resp.status}）`);
    }
    const html = await resp.text();
    const tempHtmlPath = join(tmpdir(), `babelpaper-export-${Date.now()}-${Math.random().toString(36).slice(2, 8)}.html`);
    await writeFile(tempHtmlPath, html, 'utf8');

    const printWin = new BrowserWindow({
      show: false,
      width: 900,
      height: 1200,
      webPreferences: {
        javascript: false,
        nodeIntegration: false,
        contextIsolation: true,
        sandbox: true,
      },
    });
    try {
      await printWin.loadFile(tempHtmlPath);
      const pdfBytes = await printWin.webContents.printToPDF({
        printBackground: true,
        pageSize: 'A4',
        preferCSSPageSize: true,
      });
      await writeFile(saveRes.filePath, pdfBytes);
      return { saved: true, path: saveRes.filePath, bytes: pdfBytes.byteLength };
    } finally {
      if (!printWin.isDestroyed()) printWin.destroy();
      await rm(tempHtmlPath, { force: true }).catch(() => undefined);
    }
  });
  ipcMain.handle('shell:openPath', async (_event, dirPath: string) => {
    const allowedRoots = [resolve(app.getPath('userData')), resolve(getActiveLibraryDir())];
    const target = resolve(dirPath);
    const normalizeForCheck = (p: string) => (process.platform === 'win32' ? p.toLowerCase() : p);
    const normTarget = normalizeForCheck(target);
    const allowed = allowedRoots.some((root) => {
      const normRoot = normalizeForCheck(root);
      return normTarget === normRoot || normTarget.startsWith(`${normRoot}\\`) || normTarget.startsWith(`${normRoot}/`);
    });
    if (allowed) {
      await shell.openPath(target);
    }
  });
  // The renderer asks for a port at startup and again after an engine restart or reload.
  ipcMain.on('engine:connect', (event) => connectRenderer(event.sender));
  ipcMain.handle('engine:api', () => getEngineApiInfo());
  ipcMain.handle('diagnostics:export', async (event) => {
    const win = BrowserWindow.fromWebContents(event.sender);
    const stamp = new Date().toISOString().slice(0, 10);
    const saveOpts: Electron.SaveDialogOptions = {
      title: '导出脱敏诊断日志包',
      defaultPath: `babelpaper-diagnostics-${stamp}.zip`,
      filters: [{ name: 'ZIP 归档', extensions: ['zip'] }],
    };
    const picked = win ? await dialog.showSaveDialog(win, saveOpts) : await dialog.showSaveDialog(saveOpts);
    if (picked.canceled || !picked.filePath) return { canceled: true };

    const settings = loadSettings();
    const resolvedModel = resolveActiveModelConfig(settings.model);
    getMainLogger().info('diagnostics', 'Exporting diagnostic zip bundle');
    const zipBuffer = buildDiagnosticZipBuffer({
      logsDir: getLogsDir(),
      summary: {
        appVersion: app.getVersion(),
        proxyMode: settings.proxy?.mode ?? 'system',
        activeProviderProtocol: resolvedModel.provider,
        embeddingProtocol: settings.embedding?.protocol ?? 'openai',
        embeddingEnabled: Boolean(settings.embedding?.enabled),
        customLibraryDir: Boolean(settings.libraryDir?.trim()),
      },
    });
    await writeFile(picked.filePath, zipBuffer);
    return { saved: true, path: picked.filePath };
  });
  ipcMain.handle('library:backup', async (event, input?: { includePdfs?: boolean }) => {
    const includePdfs = input?.includePdfs !== false;
    const win = BrowserWindow.fromWebContents(event.sender);
    const stamp = new Date().toISOString().slice(0, 10);
    const suffix = includePdfs ? 'full' : 'db';
    const saveOpts: Electron.SaveDialogOptions = {
      title: includePdfs ? '导出全库备份（含原 PDF）' : '导出译文与数据库备份',
      defaultPath: `babelpaper-backup-${suffix}-${stamp}.zip`,
      filters: [{ name: 'BabelPaper 备份包 (.zip)', extensions: ['zip'] }],
    };
    const picked = win ? await dialog.showSaveDialog(win, saveOpts) : await dialog.showSaveDialog(saveOpts);
    if (picked.canceled || !picked.filePath) return { canceled: true };

    const activeDir = getActiveLibraryDir();
    await stopEngine();
    try {
      const { zipBuffer, manifest } = createLibraryBackupArchive(activeDir, {
        includePdfs,
        appVersion: app.getVersion(),
      });
      await writeFile(picked.filePath, zipBuffer);
      getMainLogger().info('backup', `Created library backup (${manifest.fileCount} files, includePdfs=${includePdfs})`);
      return {
        saved: true,
        path: picked.filePath,
        fileCount: manifest.fileCount,
        bytes: zipBuffer.byteLength,
      };
    } finally {
      await restartEngine();
    }
  });
  ipcMain.handle('library:restore', async (event) => {
    const win = BrowserWindow.fromWebContents(event.sender);
    const openOpts: Electron.OpenDialogOptions = {
      title: '选择要恢复的 BabelPaper 备份包 (.zip)',
      filters: [{ name: 'BabelPaper 备份包 (.zip)', extensions: ['zip'] }],
      properties: ['openFile'],
    };
    const picked = win ? await dialog.showOpenDialog(win, openOpts) : await dialog.showOpenDialog(openOpts);
    const filePath = picked.filePaths[0];
    if (picked.canceled || !filePath) return { canceled: true };

    const zipBytes = new Uint8Array(await readFile(filePath));
    const activeDir = getActiveLibraryDir();
    const snapshotsDir = join(app.getPath('userData'), 'backups');
    await stopEngine();
    try {
      const result = restoreLibraryBackupArchive(activeDir, zipBytes, {
        snapshotParentDir: snapshotsDir,
      });
      getMainLogger().info('backup', `Restored library backup (${result.restoredFiles} files)`);
      return {
        restored: true,
        restoredFiles: result.restoredFiles,
      };
    } finally {
      await restartEngine();
    }
  });
}

if (hasSingleInstanceLock) {
  app.on('second-instance', (_event, argv, workingDirectory) => {
    const pdfPath = extractPdfArg(argv, workingDirectory);
    if (pdfPath) {
      dispatchExternalPdf(pdfPath);
      return;
    }
    if (mainWindow && !mainWindow.isDestroyed()) {
      if (mainWindow.isMinimized()) mainWindow.restore();
      mainWindow.show();
      mainWindow.focus();
    }
  });

  app.on('open-file', (event, filePath) => {
    event.preventDefault();
    if (filePath.toLowerCase().endsWith('.pdf')) {
      dispatchExternalPdf(resolve(filePath));
    }
  });

  app.whenReady().then(() => {
    const logger = getMainLogger();
    installProcessErrorHooks(logger, 'main');
    logger.info('boot', `BabelPaper v${app.getVersion()} starting on ${process.platform}-${process.arch}`);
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
}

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
