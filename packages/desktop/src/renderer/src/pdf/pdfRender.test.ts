import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { PDFDocumentProxy } from 'pdfjs-dist';
import { clearRasterCache, renderRegion } from './pdfRender';

function canvas() {
  const context = { fillStyle: '', fillRect: vi.fn(), drawImage: vi.fn() };
  const element = { width: 0, height: 0, style: {}, getContext: () => context } as unknown as HTMLCanvasElement;
  return { element, context };
}

function pdfFixture(render: () => Promise<void> = () => Promise.resolve()) {
  const renders = vi.fn(() => ({ promise: render() }));
  const pdf = { getPage: vi.fn(async () => ({
    getViewport: ({ scale }: { scale: number }) => ({ width: 1000 * scale, height: 1000 * scale }),
    render: renders,
  })) } as unknown as PDFDocumentProxy;
  return { pdf, renders };
}

beforeEach(() => {
  vi.stubGlobal('window', { devicePixelRatio: 1 });
  vi.stubGlobal('requestAnimationFrame', (fn: () => void) => setTimeout(fn, 0));
  vi.stubGlobal('document', { createElement: () => canvas().element });
});
afterEach(() => vi.unstubAllGlobals());

describe('PDF page raster sharing', () => {
  it('renders the original and many cropped regions once at each resolution', async () => {
    const { pdf, renders } = pdfFixture();
    const crops = Array.from({ length: 30 }, () => canvas());
    await Promise.all(crops.map((c, i) => renderRegion(pdf, 0, c.element, {
      region: i === 0 ? undefined : [10, 20, 110, 70], cssScale: 1, pixelScale: 1,
    }).promise));
    expect(renders).toHaveBeenCalledTimes(1);
    expect(crops[1]!.element.width).toBe(100);
    expect(crops[1]!.context.drawImage).toHaveBeenCalledWith(expect.anything(), 10, 20, 100, 50, 0, 0, 100, 50);
    await renderRegion(pdf, 0, canvas().element, { cssScale: 2, pixelScale: 2 }).promise;
    expect(renders).toHaveBeenCalledTimes(2);
    clearRasterCache(pdf);
    await renderRegion(pdf, 0, canvas().element, { cssScale: 1, pixelScale: 1 }).promise;
    expect(renders).toHaveBeenCalledTimes(3);
  });

  it('cancelling one crop does not cancel a page render needed by another', async () => {
    let finish!: () => void;
    const { pdf, renders } = pdfFixture(() => new Promise<void>((resolve) => { finish = resolve; }));
    const a = canvas(); const b = canvas();
    const first = renderRegion(pdf, 0, a.element, { cssScale: 1, pixelScale: 1 });
    const second = renderRegion(pdf, 0, b.element, { cssScale: 1, pixelScale: 1 });
    await vi.waitFor(() => expect(renders).toHaveBeenCalledTimes(1));
    first.cancel(); finish(); await Promise.all([first.promise, second.promise]);
    expect(a.context.drawImage).not.toHaveBeenCalled();
    expect(b.context.drawImage).toHaveBeenCalledTimes(1);
  });

  it('evicts completed pages within the pixel allowance and retries failed renders', async () => {
    const { pdf, renders } = pdfFixture();
    for (let page = 0; page < 9; page++) await renderRegion(pdf, page, canvas().element, { cssScale: 1, pixelScale: 1 }).promise;
    await renderRegion(pdf, 8, canvas().element, { cssScale: 1, pixelScale: 1 }).promise;
    expect(renders).toHaveBeenCalledTimes(9);
    await renderRegion(pdf, 0, canvas().element, { cssScale: 1, pixelScale: 1 }).promise;
    expect(renders).toHaveBeenCalledTimes(10);
    let fails = true;
    const bad = pdfFixture(() => fails ? Promise.reject(new Error('failed')) : Promise.resolve());
    await expect(renderRegion(bad.pdf, 0, canvas().element, { cssScale: 1, pixelScale: 1 }).promise).rejects.toThrow('failed');
    fails = false;
    await renderRegion(bad.pdf, 0, canvas().element, { cssScale: 1, pixelScale: 1 }).promise;
    expect(bad.renders).toHaveBeenCalledTimes(2);
  });

  it('skips queued pages whose visible crops were all cancelled', async () => {
    let finish!: () => void;
    const { pdf, renders } = pdfFixture(() => new Promise<void>((resolve) => { finish = resolve; }));
    const first = renderRegion(pdf, 0, canvas().element, { cssScale: 1, pixelScale: 1 });
    await vi.waitFor(() => expect(renders).toHaveBeenCalledTimes(1));
    const next = renderRegion(pdf, 1, canvas().element, { cssScale: 1, pixelScale: 1 });
    next.cancel(); finish(); await Promise.all([first.promise, next.promise]);
    expect(renders).toHaveBeenCalledTimes(1);
  });
});
