/** Runs only inside the explicitly requested, isolated offline acceptance launch. */
import { isTranslatable, type EngineClient } from '@babelpaper/core';
import { useDocumentStore } from '../store/documentStore';
import { useSettingsStore } from '../store/settingsStore';
import { useUiStore } from '../store/uiStore';
import { usePopoverStore } from '../controllers/popover';

const wait = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));
const paint = () => new Promise<void>((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve())));
const assert = (ok: unknown, message: string) => { if (!ok) throw new Error(message); };
async function until(fn: () => boolean, timeout = 90_000) {
  const deadline = Date.now() + timeout;
  while (!fn()) { assert(Date.now() < deadline, 'Desktop acceptance timed out'); await wait(50); }
  await paint();
}
function button(text: string, scope: ParentNode = document): HTMLButtonElement {
  const found = [...scope.querySelectorAll<HTMLButtonElement>('button')].find((b) => b.textContent?.trim() === text);
  assert(found && !found.disabled, `Missing enabled button: ${text}`); return found!;
}

export async function runExperience(engine: EngineClient) {
  assert(engine.simulated, 'Experience acceptance requires the offline model');
  const checks: string[] = [];
  const started: string[] = [];
  const stopObserving = engine.subscribe((event) => {
    if (event.type === 'translationStarted') started.push(event.nodeId);
  });
  try {
  await until(() => !!useDocumentStore.getState().activity?.requests.some((r) => r.phase === 'waiting'));
  await wait(1200); await paint();
  assert(document.querySelector('.activity-message')?.textContent?.includes('等待模型'), 'First response wait must be visible');
  assert(document.querySelector('.activity-elapsed')?.textContent?.includes('秒'), 'Elapsed wait must be visible');
  checks.push('first-response wait and elapsed time visible');
  await until(() => useDocumentStore.getState().analyzed);
  const ordered = useDocumentStore.getState().pageBlocks.flatMap((blocks) => blocks ?? []).filter((b) => isTranslatable(b.kind));
  assert(started.length > 0 && started.every((id, index) => id === ordered[index]?.id), 'Translation must start at the beginning');
  assert((useDocumentStore.getState().activity?.queued ?? 0) > ordered.length / 2, 'Whole document must be queued automatically');
  const sourcePane = document.querySelector<HTMLElement>('.source-pane')!;
  for (const top of [sourcePane.scrollHeight * .75, 1000, sourcePane.scrollHeight * .5, 0]) {
    sourcePane.scrollTop = top; await wait(180);
  }
  assert(document.querySelector('.activity-message')?.textContent?.includes('翻译进度：第 1 页'), 'Actual translating page must remain visible after jumping pages');
  button('暂停').click();
  await until(() => useDocumentStore.getState().activity?.paused === 'user');
  button('继续翻译');
  button('对照阅读').click();
  await until(() => !!document.querySelector('.reading'));
  const reader = document.querySelector<HTMLElement>('.reading')!; reader.scrollTop = 900;
  await until(() => !useDocumentStore.getState().activity?.requests.length);
  const before = Object.values(useDocumentStore.getState().translations).reduce((n, t) => n + t.segments.length, 0);
  reader.scrollTop = 1500; await wait(700);
  assert(useDocumentStore.getState().activity?.paused === 'user', 'Scrolling must not resume a pause');
  assert(!useDocumentStore.getState().activity?.requests.length, 'No new request while paused');
  assert(Object.values(useDocumentStore.getState().translations).reduce((n, t) => n + t.segments.length, 0) === before, 'Paused text must stay stable');
  checks.push('pause survives mode switch and scrolling; in-flight text remains');
  // Token/screenshot budgets are resource controls, not the retired monetary budget UI.
  const noMoney = (text: string | null | undefined) => !/费用|余额|金额预算|财务预算|¥|￥/.test(text ?? '');
  assert(noMoney(document.querySelector('.statusbar')?.textContent), 'Status bar must not display monetary usage');
  useUiStore.getState().set({ settingsOpen: true });
  await until(() => !!document.querySelector('.settings'));
  assert(noMoney(document.querySelector('.settings')?.textContent), 'Settings must not display monetary controls');
  assert(!('budget' in useSettingsStore.getState().settings.model), 'Legacy budget must be discarded on load');
  button('保存', document.querySelector('.modal-actions')!).click();
  await until(() => !document.querySelector('.settings'));
  assert(useDocumentStore.getState().activity?.paused === 'user', 'Saving settings must preserve a user pause');
  button('继续翻译').click();
  await until(() => !useDocumentStore.getState().activity?.paused && !!useDocumentStore.getState().activity?.requests.length);
  button('翻译全文').click();
  await until(() => !!document.querySelector('.modal'));
  assert(document.querySelector('.modal')?.textContent?.includes('个段落未翻译'), 'Whole-paper dialog must show remaining blocks');
  assert(noMoney(document.querySelector('.modal')?.textContent), 'Whole-paper dialog must not estimate costs');
  button('开始翻译').click();
  await until(() => !document.querySelector('.modal'));
  await until(() => started.length >= 6);
  assert(started.every((id, index) => id === ordered[index]?.id), 'Scrolling and reading mode changes must not reorder or duplicate translation');
  checks.push('automatic whole-document translation starts at the beginning and keeps order through rapid page jumps and mode changes');
  checks.push('legacy budget discarded; status, settings and whole-paper dialog contain no monetary UI; resume and whole-paper controls work');
  button('原版').click();
  await until(() => !!document.querySelector('.source-pane'));
  document.querySelector<HTMLElement>('.source-pane')!.scrollTop = 0;
  await until(() => Object.values(useDocumentStore.getState().translations).some((t) => t.activeRevisionId !== undefined));
  const store = useDocumentStore.getState(); const docId = store.doc!.docId;
  const block = store.pageBlocks[0]!.find((b) => store.translations[b.id]?.activeRevisionId)!;
  assert(block, 'First page should contain readable text');
  const oldRevision = store.translations[block.id]!.activeRevisionId;
  await engine.retranslate(docId, block.id);
  assert(useDocumentStore.getState().translations[block.id]?.activeRevisionId === oldRevision, 'Retranslation must retain the old revision');
  await until(() => {
    const t = useDocumentStore.getState().translations[block.id];
    return !!t?.activeRevisionId && t.activeRevisionId !== oldRevision;
  });
  checks.push('retranslation preserves readable revision until replacement commits');
  button('暂停').click();
  await until(() => useDocumentStore.getState().activity?.paused === 'user' && !useDocumentStore.getState().activity?.requests.length);
  const final = useDocumentStore.getState();
  const cite = document.querySelector('.cite');
  if (cite) {
    await wait(300);
    usePopoverStore.getState().show({ kind: 'citation', keys: ['1'] }, cite);
    await until(() => !!document.querySelector('.popover'));
    document.querySelector<HTMLElement>('.source-pane')!.scrollTop += 20;
    await until(() => !document.querySelector('.popover'));
    checks.push('reference hover card closes when reading scrolls');
  }
  const result = { passed: true, checks, mode: useUiStore.getState().layoutMode,
    pages: final.pages.length, readableBlocks: Object.values(final.translations).filter((t) => t.activeRevisionId).length,
    queued: final.activity?.queued, notice: document.querySelector('.translation-activity')?.textContent };
  console.log('[experience]', JSON.stringify(result));
  return result;
  } finally { stopObserving(); }
}
