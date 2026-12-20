import { getDocument, GlobalWorkerOptions, version } from 'pdfjs-dist/legacy/build/pdf.mjs';
import workerUrl from 'pdfjs-dist/legacy/build/pdf.worker.min.mjs?worker&url';
import type { DocumentView } from './document-preview.js';
import { ResourceError } from './resource-files.js';

GlobalWorkerOptions.workerSrc = workerUrl;

export async function mountPdf(view: DocumentView, data: Uint8Array): Promise<void> {
  const { body, viewport, navigation, signal } = view;
  const assets = new URL('pdfjs-' + version + '/', document.baseURI).href;
  const loading = getDocument({
    data, cMapUrl: assets + 'cmaps/', cMapPacked: true, standardFontDataUrl: assets + 'standard_fonts/',
    wasmUrl: assets + 'wasm/', iccUrl: assets + 'iccs/', useWorkerFetch: true,
    enableXfa: false, disableWorkerRendering: true, canvasMaxAreaInBytes: 32 * 1024 * 1024,
  });
  signal.addEventListener('abort', () => { void loading.destroy().catch(() => {}); }, { once: true });
  body.innerHTML = '<div class="ai-resource-note" role="status">正在解析 PDF…</div>';
  const pdf = await loading.promise.catch(err => {
    if (err.name === 'PasswordException') throw new ResourceError('此 PDF 需要密码，请下载后在阅读器中打开');
    throw err;
  });
  signal.throwIfAborted();
  if (pdf.numPages > 3000) throw new ResourceError('此 PDF 页数过多，请下载后查看');
  const first = await pdf.getPage(1);
  signal.throwIfAborted();
  const initial = first.getViewport({ scale: 1 });
  navigation.innerHTML = '<button type="button" aria-label="上一页">‹</button>' +
    '<span></span><button type="button" aria-label="下一页">›</button>';
  const prev = navigation.firstElementChild as HTMLButtonElement;
  const next = navigation.lastElementChild as HTMLButtonElement;
  const counter = navigation.querySelector('span')!;
  body.replaceChildren();
  body.classList.add('pdf-pages');
  const pages: HTMLElement[] = Array.from({ length: pdf.numPages }, (_, i) => {
    const el = document.createElement('div');
    el.className = 'pdf-page';
    el.style.aspectRatio = initial.width + ' / ' + initial.height;
    el.setAttribute('aria-label', '第 ' + (i + 1) + ' 页');
    el.textContent = '第 ' + (i + 1) + ' 页';
    body.append(el);
    return el;
  });
  const offset = (page: HTMLElement) => page.getBoundingClientRect().top - viewport.getBoundingClientRect().top;
  let current = 0;
  const update = () => {
    let lo = 0, hi = pages.length;
    while (lo + 1 < hi) {
      const mid = (lo + hi) >>> 1;
      if (offset(pages[mid]!) <= viewport.clientHeight * 0.35) lo = mid;
      else hi = mid;
    }
    current = lo;
    counter.textContent = (current + 1) + ' / ' + pages.length;
    prev.disabled = current === 0;
    next.disabled = current === pages.length - 1;
  };
  const go = (step: number) => {
    const target = pages[current + step];
    if (target) viewport.scrollTop += offset(target);
  };
  prev.onclick = () => go(-1);
  next.onclick = () => go(1);
  viewport.addEventListener('scroll', update, { passive: true, signal });

  // Safari limits the total memory of canvas backing stores. Keep a bounded
  // window of pages and release pixel storage as soon as a page leaves it.
  const active = new Map<HTMLElement, { width: number; cancel: () => void }>();
  const visible = new Set<HTMLElement>();
  const discard = (el: HTMLElement) => {
    active.get(el)?.cancel();
    active.delete(el);
    const old = el.querySelector('canvas');
    if (old) {
      old.width = old.height = 0;
      old.remove();
    }
  };
  const paint = async (el: HTMLElement) => {
    const width = Math.min(4096, Math.ceil(el.getBoundingClientRect().width * Math.min(devicePixelRatio || 1, 2)));
    if (!width || active.get(el)?.width === width) return;
    active.get(el)?.cancel();
    const state = { width, cancel: (): void => {} };
    active.set(el, state);
    const live = () => !signal.aborted && active.get(el) === state;
    let canvas: HTMLCanvasElement | undefined;
    try {
      const page = await pdf.getPage(pages.indexOf(el) + 1);
      if (!live()) return;
      const base = page.getViewport({ scale: 1 });
      const scale = Math.min(width / base.width, 4096 / base.height, Math.sqrt(4_000_000 / (base.width * base.height)));
      if (!(scale > 0 && Number.isFinite(scale))) throw new Error('Invalid page dimensions');
      el.style.aspectRatio = base.width + ' / ' + base.height;
      const box = page.getViewport({ scale });
      canvas = document.createElement('canvas');
      canvas.width = Math.ceil(box.width);
      canvas.height = Math.ceil(box.height);
      const task = page.render({ canvas, viewport: box });
      state.cancel = () => task.cancel();
      await task.promise;
      state.cancel = () => {};
      if (!live()) return;
      const old = el.querySelector('canvas');
      if (old) old.width = old.height = 0;
      el.replaceChildren(canvas);
      canvas = undefined;
      page.cleanup();
      update();
    } catch {
      if (live() && !el.querySelector('canvas')) el.textContent = '本页无法显示，请下载查看';
    } finally {
      if (canvas) canvas.width = canvas.height = 0;
    }
  };
  let timer = 0;
  const refresh = () => {
    update();
    const ordered = [...visible].sort((a, b) => Math.abs(pages.indexOf(a) - current) - Math.abs(pages.indexOf(b) - current));
    const keep = ordered.slice(0, 6);
    for (const el of active.keys()) if (!keep.includes(el)) discard(el);
    for (const el of keep) void paint(el);
  };
  const observer = new IntersectionObserver(entries => {
    if (signal.aborted) return;
    for (const entry of entries) {
      const el = entry.target as HTMLElement;
      if (entry.isIntersecting) visible.add(el);
      else visible.delete(el);
    }
    refresh();
  }, { root: viewport, rootMargin: '220px 0px' });
  for (const page of pages) observer.observe(page);
  view.refresh = () => {
    clearTimeout(timer);
    timer = window.setTimeout(refresh, 160);
  };
  update();
  signal.addEventListener('abort', () => {
    observer.disconnect();
    clearTimeout(timer);
    for (const el of active.keys()) discard(el);
  }, { once: true });
}
