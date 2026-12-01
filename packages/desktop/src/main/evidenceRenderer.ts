import { app, BrowserWindow, ipcMain, nativeImage } from 'electron';
import { join } from 'node:path';
import { mkdirSync, writeFileSync } from 'node:fs';
import type { EvidenceRenderInput, RenderedEvidence } from '@babelpaper/core';
import { evidenceCaptureScale } from '../shared/evidenceScale';

type Ready = Omit<RenderedEvidence, 'data' | 'mimeType'> & { clip: { x: number; y: number; width: number; height: number } };
const active = new Map<number, { input: EvidenceRenderInput; resolve(result: Ready): void; reject(error: Error): void }>();
let registered = false;
let queue: Promise<unknown> = Promise.resolve();

/** Isolated rendering surface: no engine port, user navigation, or model key. */
export function renderEvidence(input: EvidenceRenderInput, signal: AbortSignal, evidenceDirectory = process.env.BABEL_EVIDENCE_DIR): Promise<RenderedEvidence> {
  if (!registered) {
    registered = true;
    ipcMain.handle('evidence:input', (event) => {
      const run = active.get(event.sender.id);
      if (!run) throw new Error('不是检查渲染窗口');
      return run.input;
    });
    ipcMain.on('evidence:ready', (event, result: Ready) => active.get(event.sender.id)?.resolve(result));
    ipcMain.on('evidence:failed', (event, message: string) => active.get(event.sender.id)?.reject(new Error(String(message).slice(0, 2000))));
  }
  const work = queue.then(() => capture(input, signal, evidenceDirectory));
  queue = work.catch(() => undefined);
  return work;
}

async function capture(input: EvidenceRenderInput, signal: AbortSignal, evidenceDirectory?: string): Promise<RenderedEvidence> {
  if (signal.aborted) throw new Error('截图已取消');
  const win = new BrowserWindow({ width: 1800, height: 1200, show: false, frame: false,
    webPreferences: { preload: join(__dirname, '../preload/index.js'), sandbox: true, contextIsolation: true,
      nodeIntegration: false, backgroundThrottling: false, offscreen: true } });
  win.webContents.setFrameRate(30);
  const senderId = win.webContents.id;
  if (process.env.BABEL_DEBUG) win.webContents.on('console-message', (event) => console.log(`[evidence:${event.level}] ${event.message}`));
  win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  let timer: ReturnType<typeof setTimeout> | undefined;
  let abort = () => {};
  try {
    const ready = new Promise<Ready>((resolve, reject) => {
      active.set(senderId, { input, resolve, reject });
      abort = () => reject(new Error('截图已取消'));
      signal.addEventListener('abort', abort, { once: true });
      timer = setTimeout(() => reject(new Error('页面截图超时')), 30_000);
      win.webContents.once('render-process-gone', () => reject(new Error('截图渲染进程已退出')));
    });
    // Attach a rejection handler immediately, including while the page loads.
    const loaded = process.env.ELECTRON_RENDERER_URL
      ? win.loadURL(`${process.env.ELECTRON_RENDERER_URL}?evidence=1`)
      : win.loadFile(join(__dirname, '../renderer/index.html'), { query: { evidence: '1' } });
    const [result] = await Promise.all([ready, loaded]);
    if (signal.aborted) throw new Error('截图已取消');
    const c = result.clip;
    if (!c || [c.x, c.y, c.width, c.height].some((n) => !Number.isFinite(n)) || c.x < 0 || c.y < 0) throw new Error('截图尺寸无效');
    const scale = evidenceCaptureScale(c.width, c.height, input.request.scale ?? 1.5, !!input.request.region);
    win.webContents.debugger.attach('1.3');
    const image = await win.webContents.debugger.sendCommand('Page.captureScreenshot', {
      format: 'png', captureBeyondViewport: true, clip: { ...c, scale }, fromSurface: true,
    }) as { data: string };
    if (signal.aborted) throw new Error('截图已取消');
    const png = Buffer.from(image.data, 'base64');
    const size = nativeImage.createFromBuffer(png).getSize();
    const output: RenderedEvidence = { data: image.data, mimeType: 'image/png', ...size,
      nodes: result.nodes.map((node) => ({ ...node, rect: node.rect.map((n, i) => Math.round(n * (i % 2 ? size.height / result.height : size.width / result.width))) as unknown as typeof node.rect })),
      diagnostics: result.diagnostics, layoutDiagnostics: result.layoutDiagnostics, geometry: result.geometry,
      coordinates: result.coordinates ? { ...result.coordinates,
        pageOriginInImage: [result.coordinates.pageOriginInImage[0] * size.width / result.width, result.coordinates.pageOriginInImage[1] * size.height / result.height],
        pixelsPerPageUnit: [result.coordinates.pixelsPerPageUnit[0] * size.width / result.width, result.coordinates.pixelsPerPageUnit[1] * size.height / result.height] } : undefined };
    if (evidenceDirectory && !app.isPackaged) {
      const directory = evidenceDirectory;
      mkdirSync(directory, { recursive: true });
      const name = `${Date.now()}-p${input.request.pageIndex}-${input.request.mode}`;
      writeFileSync(join(directory, `${name}.png`), png);
      writeFileSync(join(directory, `${name}.json`), JSON.stringify({ request: input.request, ...result, width: size.width, height: size.height, nodes: output.nodes,
        annotationCount: input.snapshot.annotations.filter((a) => input.snapshot.pageBlocks[input.request.pageIndex]?.some((b) => b.id === a.nodeId)).length }, null, 2));
    }
    return output;
  } finally {
    if (timer) clearTimeout(timer);
    signal.removeEventListener('abort', abort);
    active.delete(senderId);
    if (!win.isDestroyed()) win.destroy();
  }
}
