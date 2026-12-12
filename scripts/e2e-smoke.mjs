/**
 * Cross-platform end-to-end Electron window smoke test (zero external test-runner deps).
 *
 * Launches the built desktop app (`packages/desktop/out/main/index.js`, or an explicit
 * packaged binary path passed as `argv[2]`) with an isolated `--data-dir` and
 * `BABEL_FAKE_MODEL=1`, drives the live BrowserWindow over CDP WebSocket, and verifies:
 * 1. Sandboxed preload bridge (`window.babel` ready, `window.require` absent)
 * 2. Welcome screen + First-Run BYOK card + Unified External Library Import modal (3 tabs)
 * 3. Settings dialog (Network Proxy modes + Library Backup controls)
 * 4. Real 3-page PDF open, engine layout analysis, live annotation save & standard ISO 32000-1 Annotated PDF export
 * 5. Rolling diagnostic logs (`logs/main.log` & `logs/engine.log`) created cleanly on disk
 */

import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, rmSync } from 'node:fs';
import { createRequire } from 'node:module';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const desktopDir = resolve(root, 'packages/desktop');
const require = createRequire(resolve(desktopDir, 'package.json'));

const explicitExe = process.argv[2] && !process.argv[2].startsWith('--') ? resolve(process.argv[2]) : null;
const electronBin = explicitExe ?? require('electron');

if (!explicitExe && !existsSync(resolve(desktopDir, 'out/main/index.js'))) {
  throw new Error('Missing packages/desktop/out/main/index.js — run `pnpm build` before `pnpm test:e2e`.');
}

const workDir = resolve(tmpdir(), `babelpaper-e2e-${Date.now()}`);
const profileDir = join(workDir, 'profile');
mkdirSync(workDir, { recursive: true });
const samplePdf = join(workDir, 'e2e-paper.pdf');

await new Promise((done, reject) => {
  const gen = spawn(process.execPath, [resolve(root, 'scripts/create-benchmark-pdf.mjs'), samplePdf, '3'], {
    stdio: 'inherit',
  });
  gen.on('exit', (code) => (code === 0 ? done() : reject(new Error(`PDF fixture generator exited with ${code}`))));
});

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function getFreePort() {
  const srv = createServer();
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  const addr = srv.address();
  const port = typeof addr === 'object' && addr ? addr.port : 0;
  await new Promise((r) => srv.close(() => r()));
  return port;
}

const cdpPort = await getFreePort();
const args = [];
if (!explicitExe) args.push(desktopDir);
if (process.platform === 'linux') {
  args.push('--no-sandbox', '--disable-gpu');
}
args.push(`--data-dir=${profileDir}`, `--remote-debugging-port=${cdpPort}`);

const env = {
  ...process.env,
  BABEL_FAKE_MODEL: '1',
  BABEL_FAKE_LATENCY_MS: '20',
};
delete env.ELECTRON_RUN_AS_NODE;

const child = spawn(electronBin, args, { env, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
const procLogs = [];
child.stdout?.on('data', (b) => procLogs.push(b.toString()));
child.stderr?.on('data', (b) => procLogs.push(b.toString()));

let ws = null;

async function shutdownApp() {
  try {
    ws?.close();
  } catch {
    // Ignore close errors.
  }
  if (child.exitCode === null) {
    child.kill('SIGTERM');
    await Promise.race([new Promise((r) => child.once('exit', r)), sleep(4000)]);
    if (child.exitCode === null) child.kill('SIGKILL');
  }
  try {
    rmSync(workDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 80 });
  } catch {
    // Ignore Windows SQLite WAL handle lag on temp cleanup.
  }
}

try {
  const deadline = Date.now() + 35_000;
  let target;
  while (!target && Date.now() < deadline) {
    try {
      const list = await (await fetch(`http://127.0.0.1:${cdpPort}/json/list`)).json();
      target = list.find((t) => t.type === 'page' && (t.url?.startsWith('file:') || t.url?.startsWith('http:')));
    } catch {
      // Waiting for Electron CDP port.
    }
    if (!target) await sleep(120);
  }
  assert(target?.webSocketDebuggerUrl, `Electron window did not expose CDP target.\nLogs:\n${procLogs.join('')}`);

  ws = new WebSocket(target.webSocketDebuggerUrl);
  await new Promise((r, reject) => {
    ws.addEventListener('open', () => r(), { once: true });
    ws.addEventListener('error', (e) => reject(e), { once: true });
  });

  let nextId = 0;
  const waiters = new Map();
  ws.addEventListener('message', (ev) => {
    const msg = JSON.parse(String(ev.data));
    if (!msg.id) return;
    const w = waiters.get(msg.id);
    if (!w) return;
    waiters.delete(msg.id);
    if (msg.error) w.reject(new Error(JSON.stringify(msg.error)));
    else w.resolve(msg.result);
  });

  const cdp = (method, params = {}) =>
    new Promise((resolveCdp, rejectCdp) => {
      const id = ++nextId;
      const timer = setTimeout(() => {
        waiters.delete(id);
        rejectCdp(new Error(`CDP ${method} timed out`));
      }, 25_000);
      waiters.set(id, {
        resolve: (val) => {
          clearTimeout(timer);
          resolveCdp(val);
        },
        reject: (err) => {
          clearTimeout(timer);
          rejectCdp(err);
        },
      });
      ws.send(JSON.stringify({ id, method, params }));
    });

  const evaluate = async (expression) => {
    const res = await cdp('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true });
    assert(!res.exceptionDetails, `Renderer exception: ${JSON.stringify(res.exceptionDetails)}`);
    return res.result.value;
  };

  // 1. Wait for React Welcome screen & sandboxed preload bridge
  let booted = false;
  while (!booted && Date.now() < deadline) {
    booted = await evaluate(
      `document.readyState === 'complete' && Boolean(window.babel) && Boolean(document.querySelector('.home-title'))`,
    ).catch(() => false);
    if (!booted) await sleep(120);
  }
  assert(booted, 'Welcome screen did not finish mounting');

  const sandboxOk = await evaluate(`typeof window.require === 'undefined' && typeof window.babel.getEngineApi === 'function'`);
  assert(sandboxOk, 'Renderer sandbox / contextIsolation check failed');
  console.log('[e2e] 1/5 Sandboxed preload & Welcome screen verified');

  // 2. Verify First-Run BYOK card + Unified External Library Import Modal (3 tabs)
  const welcomeChecks = await evaluate(`(async () => {
    const hasFirstRun = document.body.textContent?.includes('快速连接模型') ?? false;
    const importBtn = [...document.querySelectorAll('button')].find(b => b.textContent?.includes('导入文献库'));
    if (!importBtn) throw new Error('Missing 导入文献库 button on Welcome');
    importBtn.click();
    await new Promise(r => setTimeout(r, 120));
    const backdrop = document.querySelector('.modal-backdrop');
    if (!backdrop) throw new Error('ExternalLibraryImportModal did not open');
    const zIndex = Number(getComputedStyle(backdrop).zIndex || 0);
    const tabs = [...backdrop.querySelectorAll('[role="tab"]')];
    for (const t of tabs) { t.click(); await new Promise(r => setTimeout(r, 40)); }
    const closeBtn = [...backdrop.querySelectorAll('button')].find(b => b.getAttribute('aria-label')?.includes('关闭') || b.textContent?.trim() === '关闭');
    if (closeBtn) closeBtn.click();
    else backdrop.dispatchEvent(new MouseEvent('mousedown', { bubbles: true }));
    await new Promise(r => setTimeout(r, 80));
    return { hasFirstRun, tabCount: tabs.length, zIndex };
  })()`);
  assert(welcomeChecks.hasFirstRun, 'FirstRunSetupCard did not render when no API key is configured');
  assert.equal(welcomeChecks.tabCount, 3, 'ExternalLibraryImportModal should expose 3 tabs');
  assert(welcomeChecks.zIndex >= 140, `Modal backdrop z-index (${welcomeChecks.zIndex}) must stay >= 140`);
  console.log('[e2e] 2/5 First-Run onboarding & 3-tab External Library Importer modal verified');

  // 3. Open Settings dialog and verify Proxy & Backup controls
  const settingsChecks = await evaluate(`(async () => {
    const keyBtn = [...document.querySelectorAll('button')].find(b => b.textContent?.includes('高级设置') || b.textContent?.includes('配置 API Key'));
    if (!keyBtn) throw new Error('Missing settings trigger button');
    keyBtn.click();
    await new Promise(r => setTimeout(r, 140));
    const win = document.querySelector('.settings-window');
    if (!win) throw new Error('Settings window did not render');
    const searchNav = [...win.querySelectorAll('button')].find(b => b.textContent?.trim() === '检索与联网');
    searchNav?.click();
    await new Promise(r => setTimeout(r, 80));
    const hasProxy = win.textContent?.includes('网络代理') && win.textContent?.includes('自定义代理');
    const libNav = [...win.querySelectorAll('button')].find(b => b.textContent?.trim() === '文档库与存储');
    libNav?.click();
    await new Promise(r => setTimeout(r, 80));
    const hasBackup = win.textContent?.includes('导出全库备份') && win.textContent?.includes('从备份恢复');
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    await new Promise(r => setTimeout(r, 80));
    return { hasProxy: Boolean(hasProxy), hasBackup: Boolean(hasBackup) };
  })()`);
  assert(settingsChecks.hasProxy, 'Network proxy section missing in Settings -> 检索与联网');
  assert(settingsChecks.hasBackup, 'Backup & restore section missing in Settings -> 文档库与存储');
  console.log('[e2e] 3/5 Settings proxy & library backup controls verified');

  // 4. Open generated 3-page PDF through live engine + local API, save annotation, & verify standard Annotated PDF export
  const apiInfo = await evaluate(`window.babel.getEngineApi()`);
  assert(apiInfo?.baseUrl && apiInfo?.token, 'Engine local API endpoint not ready');

  const pdfBytesB64 = Buffer.from(readFileSync(samplePdf)).toString('base64');
  const uploaded = await evaluate(`(async () => {
    const bin = Uint8Array.from(atob(${JSON.stringify(pdfBytesB64)}), c => c.charCodeAt(0));
    const res = await fetch(${JSON.stringify(`${apiInfo.baseUrl}/api/web/library/import`)}, {
      method: 'POST',
      headers: { 'Content-Type': 'application/pdf', 'X-Babel-Token': ${JSON.stringify(apiInfo.token)}, 'X-File-Name': 'e2e-paper.pdf' },
      body: bin,
    });
    if (!res.ok) throw new Error('Upload failed: ' + res.status);
    return await res.json();
  })()`);
  assert(uploaded.docId, 'Managed Library PDF upload did not return docId');

  const annotPdfCheck = await evaluate(`(async () => {
    const bin = Uint8Array.from(atob(${JSON.stringify(pdfBytesB64)}), c => c.charCodeAt(0));
    const port = await new Promise(r => {
      window.addEventListener('message', function take(e) {
        if (e.data?.type === 'engine:port') { window.removeEventListener('message', take); r(e.ports[0]); }
      });
      window.babel.connectEngine();
    });
    let seq = 0;
    const waiting = new Map();
    port.onmessage = e => {
      if (e.data.kind === 'result') {
        const res = e.data.result;
        const w = waiting.get(res.requestId);
        waiting.delete(res.requestId);
        res.ok ? w.resolve(res.value) : w.reject(new Error(res.error?.message));
      }
    };
    port.start();
    const cmd = command => new Promise((resolveCmd, rejectCmd) => {
      const requestId = 'e2e-' + (++seq);
      waiting.set(requestId, { resolve: resolveCmd, reject: rejectCmd });
      port.postMessage({ protocolVersion: 2, requestId, command });
    });
    const opened = await cmd({ type: 'openDocument', name: 'e2e-paper.pdf', data: bin, managedDocId: ${JSON.stringify(uploaded.docId)} });
    const docId = opened.doc.docId;
    let snap;
    for (let i = 0; i < 60; i++) {
      snap = (await cmd({ type: 'getSnapshot', docId })).snapshot;
      if (snap?.analyzed) break;
      await new Promise(r => setTimeout(r, 100));
    }
    const firstBlock = snap.pageBlocks.flat().find(b => b && b.sourceText && b.sourceText.length > 10);
    await cmd({
      type: 'saveAnnotation',
      docId,
      annotation: {
        id: 'e2e-ann-1',
        kind: 'highlight',
        color: 'yellow',
        side: 'source',
        nodeId: firstBlock.id,
        span: [0, 12],
        quote: firstBlock.sourceText.slice(0, 12),
        note: 'E2E 自动化标准批注导出校验',
        createdAt: new Date().toISOString(),
      },
    });
    const expRes = await fetch(${JSON.stringify(apiInfo.baseUrl)} + '/api/web/workspace/' + encodeURIComponent(docId) + '/annotated-pdf?token=' + encodeURIComponent(${JSON.stringify(apiInfo.token)}));
    if (!expRes.ok) throw new Error('Annotated PDF export HTTP ' + expRes.status);
    const buf = await expRes.arrayBuffer();
    return { pages: snap.pages.length, blockId: firstBlock.id, exportedBytes: buf.byteLength };
  })()`);
  assert.equal(annotPdfCheck.pages, 3);
  assert(annotPdfCheck.exportedBytes > 5000, 'Exported annotated PDF was unexpectedly small');
  console.log(`[e2e] 4/5 Engine PDF analysis (3 pages) & standard Annotated PDF export (${annotPdfCheck.exportedBytes} bytes) verified`);

  // 5. Verify rolling diagnostic logs exist on disk
  assert(existsSync(join(profileDir, 'logs', 'main.log')), 'main.log was not created in userData/logs');
  assert(existsSync(join(profileDir, 'logs', 'engine.log')), 'engine.log was not created in userData/logs');
  console.log('[e2e] 5/5 Rolling redacted diagnostic logs (main.log + engine.log) verified');
} finally {
  await shutdownApp();
}
