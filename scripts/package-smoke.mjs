// Exercise the actual packaged app through its public bridge and engine protocol.
import { spawn } from 'node:child_process';
import { createServer } from 'node:net';
import { mkdirSync, writeFileSync } from 'node:fs';
import { resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import assert from 'node:assert/strict';
import { createServer as createHttpServer } from 'node:http';
import { createRequire } from 'node:module';
const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const exe = resolve(process.argv[2] && !process.argv[2].startsWith('--') ? process.argv[2] : resolve(root, 'release/win-unpacked/BabelPaper.exe'));
const output = resolve(root, 'scratch', `package-smoke-${Date.now()}`);
const profileArg = process.argv.indexOf('--profile-dir');
const profileDir = profileArg >= 0 ? resolve(process.argv[profileArg + 1]) : resolve(output, 'profile');
mkdirSync(output, { recursive: true });
const pdf = resolve(output, 'paper.pdf');
await new Promise((done, reject) => {
  const child = spawn(process.execPath, [resolve(root, 'scripts/create-benchmark-pdf.mjs'), pdf, '3'], { stdio: 'inherit' });
  child.on('exit', (code) => code === 0 ? done() : reject(new Error(`fixture exit ${code}`)));
});
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const report = { exe, profileDir, checks: [], logs: [] };
let child, ws;
let modelServer, toolCalls = 0, imageCalls = 0;
const visual = process.argv.includes('--visual-review');
if (visual) {
  const require = createRequire(import.meta.url);
  const { loadImage, createCanvas } = require(require.resolve('@napi-rs/canvas', { paths: [resolve(root, 'packages/engine')] }));
  modelServer = createHttpServer(async (request, response) => {
    try {
      let raw = ''; for await (const chunk of request) raw += chunk;
      const body = JSON.parse(raw);
      let delta, finishReason = 'stop';
      if (body.tools) {
        toolCalls++;
        const userImages = body.messages.flatMap(m => Array.isArray(m.content) ? m.content.filter(c => c.type === 'image_url') : []);
        assert(userImages.length >= 2, 'source and target images must reach the native HTTP model');
        // Check actual image pixels at the API boundary, including candidate
        // tool images replayed as user images by the Chat Completions adapter.
        const raster = await loadImage(Buffer.from(userImages.at(-1).image_url.url.split(',')[1], 'base64'));
        const canvas = createCanvas(raster.width, raster.height); const context = canvas.getContext('2d'); context.drawImage(raster, 0, 0);
        const pixels = context.getImageData(0, 0, raster.width, raster.height).data; let blue = 0;
        for (let i = 0; i < pixels.length; i += 4) if (pixels[i] >= 65 && pixels[i] <= 95 && pixels[i + 1] >= 85 && pixels[i + 1] <= 120 && pixels[i + 2] >= 130 && pixels[i + 2] <= 170) blue++;
        assert(blue > 100, 'packaged PDF figure missing from screenshot'); imageCalls++;
        const round = body.messages.filter(m => m.role === 'assistant').length;
        const name = round === 0 ? 'render_candidate' : 'finish_review';
        const args = round === 0 ? {} : { summary: 'Packaged offline HTTP screenshot acceptance', unresolved: ['Offline model cannot assess semantics'] };
        delta = { tool_calls: [{ index: 0, id: `tool-${round}`, type: 'function', function: { name, arguments: JSON.stringify(args) } }] };
        finishReason = 'tool_calls';
      } else {
        const user = body.messages.find(m => m.role === 'user').content;
        const source = /<sentences>\n([\s\S]*?)\n<\/sentences>/.exec(user)?.[1];
        assert(source, 'translation prompt absent');
        delta = { content: source.split('\n').filter(Boolean).map(line => { const s = JSON.parse(line);
          return JSON.stringify({ kind: 'segment', sentenceId: s.sentenceId, target: `离线验收：${s.source}` }); }).join('\n') + '\n' };
      }
      response.writeHead(200, { 'content-type': 'text/event-stream' });
      const chunk = (d, reason) => `data: ${JSON.stringify({ id: 'offline-package', object: 'chat.completion.chunk', model: body.model, choices: [{ index: 0, delta: d, finish_reason: reason }] })}\n\n`;
      response.end(chunk(delta, null) + chunk({}, finishReason) + 'data: [DONE]\n\n');
    } catch (error) { response.writeHead(500, { 'content-type': 'application/json' }); response.end(JSON.stringify({ error: { message: String(error) } })); }
  });
  await new Promise(r => modelServer.listen(0, '127.0.0.1', r));
}
async function launch() {
  const server = createServer();
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const port = server.address().port; await new Promise((r) => server.close(r));
  const env = { ...process.env }; delete env.ELECTRON_RUN_AS_NODE;
  child = spawn(exe, [`--data-dir=${profileDir}`, `--remote-debugging-port=${port}`, pdf], { env, windowsHide: true });
  child.stdout.on('data', (s) => report.logs.push(s.toString()));
  child.stderr.on('data', (s) => report.logs.push(s.toString()));
  let target;
  const deadline = Date.now() + 30000;
  while (!target && Date.now() < deadline) {
    try { target = (await (await fetch(`http://127.0.0.1:${port}/json/list`)).json()).find((t) => t.type === 'page' && t.url.startsWith('file:')); } catch {}
    if (!target) await sleep(100);
  }
  assert(target, 'packaged window did not start');
  ws = new WebSocket(target.webSocketDebuggerUrl);
  await new Promise((r, reject) => { ws.addEventListener('open', r, { once: true }); ws.addEventListener('error', reject, { once: true }); });
  let id = 0; const pending = new Map();
  ws.addEventListener('message', (event) => { const message = JSON.parse(event.data); if (message.id) {
    const waiter = pending.get(message.id); pending.delete(message.id);
    message.error ? waiter?.reject(new Error(JSON.stringify(message.error))) : waiter?.resolve(message.result);
  } });
  const call = (method, params) => new Promise((resolve, reject) => {
    const request = ++id;
    const timer = setTimeout(() => { pending.delete(request); reject(new Error(`${method} exceeded 30 seconds`)); }, 30000);
    pending.set(request, { resolve(value) { clearTimeout(timer); resolve(value); }, reject(error) { clearTimeout(timer); reject(error); } });
    ws.send(JSON.stringify({ id: request, method, params }));
  });
  const evaluate = async (expression) => {
    const result = await call('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true });
    assert(!result.exceptionDetails, JSON.stringify(result.exceptionDetails)); return result.result.value;
  };
  let ready = false;
  while (!ready && Date.now() < deadline) {
    try { ready = await evaluate("document.readyState === 'complete' && Boolean(window.babel)"); } catch {}
    if (!ready) await sleep(100);
  }
  assert(ready, 'packaged preload did not become ready');
  await evaluate(`(async()=>{
    while(!window.babel)await new Promise(r=>setTimeout(r,50));
    const opened=await window.babel.getInitialFile();
    const port=await new Promise(r=>{window.addEventListener('message',function take(e){if(e.data?.type==='engine:port'){
      window.removeEventListener('message',take);r(e.ports[0]);}});window.babel.connectEngine();});
    let seq=0; const waiting=new Map(); port.onmessage=e=>{if(e.data.kind==='result'){
      const result=e.data.result;const r=waiting.get(result.requestId);waiting.delete(result.requestId);
      result.ok?r.resolve(result.value):r.reject(new Error(result.error?.message));}};port.start();
    window.__packageCommand=command=>new Promise((resolve,reject)=>{const requestId='release-'+seq++;
      waiting.set(requestId,{resolve,reject});port.postMessage({protocolVersion:2,requestId,command});});
    const result=await window.__packageCommand({type:'openDocument',name:opened.name,data:opened.data});
    window.__packageDoc=result.doc.docId; return true;
  })()`);
  let snapshot, painted = false;
  while (Date.now() < deadline) {
    snapshot = await evaluate(`window.__packageCommand({type:'getSnapshot',docId:window.__packageDoc}).then(r=>r.snapshot)`);
    painted = await evaluate(`(()=>{const c=document.querySelector('.page-canvas canvas,canvas.page-canvas');
      if(!c || c.width<500 || c.height<500)return false;
      const pixels=c.getContext('2d').getImageData(0,0,c.width,c.height).data;
      let ink=0;for(let i=0;i<pixels.length;i+=64)if(pixels[i+3]>0&&Math.min(pixels[i],pixels[i+1],pixels[i+2])<200)ink++;
      return ink>20;})()`);
    if (snapshot?.analyzed && painted) break;
    await sleep(100);
  }
  assert(snapshot?.analyzed, 'native PDF parser did not finish');
  assert(painted, 'original PDF canvas has no rendered content');
  return { evaluate, snapshot, call };
}
async function stop() {
  ws?.close();
  // Close only the test-owned application. Its normal shutdown drains SQLite.
  if (child && child.exitCode === null) {
    const pid = child.pid;
    await new Promise((done) => {
      const close = spawn('powershell', ['-NoProfile', '-Command', `Get-Process -Id ${pid} -ErrorAction SilentlyContinue | ForEach-Object { [void]$_.CloseMainWindow() }`], { windowsHide: true });
      close.on('exit', done);
    });
    await Promise.race([new Promise((r) => child.once('exit', r)), sleep(5000)]);
    if (child.exitCode === null) child.kill();
  }
}
try {
  let app = await launch();
  if (process.argv.includes('--expect-restored')) {
    assert(app.snapshot.annotations.some((a) => a.id === 'release-note'), 'existing annotation lost during upgrade');
    assert.equal(app.snapshot.activity.paused, 'user', 'existing paused queue lost during upgrade');
    report.checks.push({ name: 'installer upgrade preserves the existing project', passed: true });
  }
  assert.equal(app.snapshot.pages.length, 3);
  const blocks = app.snapshot.pageBlocks.flat();
  assert(blocks.some((b) => b.kind === 'figure'), 'vector figure was lost');
  assert(blocks.some((b) => b.captionOf), 'caption mapping was lost');
  report.checks.push({ name: 'packaged native PDF / canvas / SQLite / engine', passed: true, pages: 3, blocks: blocks.length });
  const update = await app.evaluate('window.babel.getUpdateStatus()');
  assert.equal(update.currentVersion, '0.1.0');
  report.checks.push({ name: 'packaged preload and update bridge', passed: true, status: update });
  if (visual) {
    const modelUrl = `http://127.0.0.1:${modelServer.address().port}/v1`;
    await app.evaluate(`(async()=>{await window.babel.setApiKey('deepseek','offline-acceptance-key');
      const settings=await window.babel.getSettings();await window.babel.saveSettings({...settings,model:{...settings.model,
        provider:'deepseek',baseUrl:${JSON.stringify(modelUrl)},translationModel:'deepseek-flash',layoutModel:'deepseek-flash',
        modelLayout:true,visualReview:true,concurrency:4}});
      await window.__packageCommand({type:'resume',docId:window.__packageDoc});
      await window.__packageCommand({type:'requestTranslation',docId:window.__packageDoc,nodeIds:'all',priority:'background'});})()`);
    const deadline = Date.now() + 90000; let reviewed;
    while (Date.now() < deadline) {
      reviewed = await app.evaluate(`window.__packageCommand({type:'getSnapshot',docId:window.__packageDoc}).then(r=>r.snapshot)`);
      if (reviewed.visualReviews?.length === 6 && !reviewed.activity.layout) break;
      await sleep(100);
    }
    assert.equal(reviewed.visualReviews.length, 6, 'packaged visual review failed');
    assert(imageCalls >= 12, 'candidate images must reach subsequent HTTP turns');
    report.checks.push({ name: 'packaged visual review via native DeepSeek HTTP adapter and real renderer', passed: true, reviews: 6, imageCalls,
      note: 'Local deterministic HTTP model; no cloud semantics quality claim' });
  }
  await app.evaluate(`window.__packageCommand({type:'cancel',docId:window.__packageDoc})`);
  const b = blocks.find((b) => b.kind === 'paragraph');
  const annotation = { id: 'release-note', nodeId: b.id, kind: 'highlight', color: 'yellow', side: 'source',
    span: [0, 4], quote: b.sourceText.slice(0, 4), note: 'Package persistence acceptance', createdAt: new Date().toISOString(), updatedAt: new Date().toISOString() };
  await app.evaluate(`window.__packageCommand({type:'saveAnnotation',docId:window.__packageDoc,annotation:${JSON.stringify(annotation)}})`);
  const capture = await app.call('Page.captureScreenshot', { format: 'png' });
  writeFileSync(resolve(output, 'screenshot.png'), Buffer.from(capture.data, 'base64'));
  await stop(); app = await launch();
  if (visual) {
    assert.equal(app.snapshot.visualReviews.length, 6, 'packaged visual reports lost after restart');
    const before = toolCalls; await sleep(500); assert.equal(toolCalls, before, 'cached visual review unexpectedly called model');
    report.checks.push({ name: 'packaged visual reports restore without new model calls', passed: true });
  }
  assert(app.snapshot.annotations.some((a) => a.id === annotation.id), 'annotation lost after restart');
  assert.equal(app.snapshot.activity.paused, 'user', 'paused queue lost after restart');
  report.checks.push({ name: 'packaged restart preserves annotation and pause', passed: true });
  report.passed = true;
} catch (error) { report.passed = false; report.error = String(error); process.exitCode = 1; }
finally { await stop(); if (modelServer) await new Promise(r => modelServer.close(r)); writeFileSync(resolve(output, 'report.json'), JSON.stringify(report, null, 2)); console.log(`Packaged acceptance: ${output}; passed=${report.passed}`); }
