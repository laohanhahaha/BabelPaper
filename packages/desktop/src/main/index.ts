import { app, BrowserWindow, dialog, ipcMain, nativeTheme, shell } from 'electron';
import { readFile, writeFile } from 'node:fs/promises';
import { basename, join, resolve } from 'node:path';
import type { AppSettings, OpenedFile, ProviderId } from '../shared/ipc';
import { apiKeyStatus, clearApiKey, loadSettings, saveSettings, setApiKey } from './settings';

const TITLE_BAR_HEIGHT = 40;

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

function titleBarColors(): { color: string; symbolColor: string } {
  return nativeTheme.shouldUseDarkColors
    ? { color: '#1f1f21', symbolColor: '#e8e8e8' }
    : { color: '#f3f2ef', symbolColor: '#2a2a2a' };
}

function createWindow(): BrowserWindow {
  const win = new BrowserWindow({
    width: 1480,
    height: 920,
    minWidth: 960,
    minHeight: 600,
    show: false,
    title: 'BabelPaper',
    backgroundColor: nativeTheme.shouldUseDarkColors ? '#1c1c1e' : '#f5f5f4',
    titleBarStyle: 'hidden',
    titleBarOverlay: { ...titleBarColors(), height: TITLE_BAR_HEIGHT },
    trafficLightPosition: { x: 14, y: 12 },
    webPreferences: {
      preload: join(__dirname, '../preload/index.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
    },
  });

  win.once('ready-to-show', () => win.show());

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

  if (process.env.ELECTRON_RENDERER_URL) {
    void win.loadURL(process.env.ELECTRON_RENDERER_URL);
  } else {
    void win.loadFile(join(__dirname, '../renderer/index.html'));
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
      app.quit();
    }, delay);
  });
}

function registerIpc(): void {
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
  ipcMain.handle('settings:save', (_event, settings: AppSettings) => saveSettings(settings));
  ipcMain.handle('apiKey:status', (_event, provider: ProviderId) => apiKeyStatus(provider));
  ipcMain.handle('apiKey:set', (_event, provider: ProviderId, key: string) => setApiKey(provider, key));
  ipcMain.handle('apiKey:clear', (_event, provider: ProviderId) => clearApiKey(provider));
}

app.whenReady().then(() => {
  registerIpc();
  createWindow();
  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow();
  });
});

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') app.quit();
});
