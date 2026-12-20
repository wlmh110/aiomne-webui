import type { DocumentType } from './md.js';
import { ResourceError } from './resource-files.js';
import './document-preview.css';

type Point = { x: number; y: number };

export interface DocumentView {
  body: HTMLElement;
  viewport: HTMLElement;
  navigation: HTMLElement;
  signal: AbortSignal;
  refresh?: () => void;
}

export async function mountDocument(stage: HTMLElement, blob: Blob, kind: DocumentType, parent: AbortSignal): Promise<void> {
  const lifetime = new AbortController();
  const { signal } = lifetime;
  const stop = () => lifetime.abort();
  parent.throwIfAborted();
  parent.addEventListener('abort', stop, { once: true });
  try {
    const bytes = new Uint8Array(await blob.arrayBuffer());
    signal.throwIfAborted();
    if (kind === 'pdf') {
      if (!new TextDecoder().decode(bytes.subarray(0, 1024)).includes('%PDF-')) throw new Error('Invalid PDF');
      const { mountPdf } = await import('./document-pdf.js');
      signal.throwIfAborted();
      const view = createView(stage, signal);
      await mountPdf(view, bytes);
    } else {
      if (bytes[0] !== 80 || bytes[1] !== 75) throw new Error('Not OOXML');
      const { OfficePackage } = await import('./office-package.js');
      const render = kind === 'docx' ? (await import('./office-word.js')).renderWord
        : (await import('./office-extra.js'))[kind === 'xlsx' ? 'renderSheets' : 'renderSlides'];
      signal.throwIfAborted();
      const content = render(new OfficePackage(bytes, signal));
      const view = createView(stage, signal);
      view.navigation.textContent = kind === 'docx' ? 'Word 预览' : kind === 'xlsx' ? '工作表预览' : '幻灯片内容';
      view.body.append(content);
    }
  } catch (err) {
    parent.removeEventListener('abort', stop);
    stop();
    if (err instanceof ResourceError || parent.aborted) throw err;
    throw new ResourceError('无法预览 ' + kind.toUpperCase() + '，文件可能已加密或损坏。可下载原文件查看');
  }
}

function createView(stage: HTMLElement, signal: AbortSignal): DocumentView {
  const viewer = document.createElement('div');
  viewer.className = 'doc-view';
  viewer.innerHTML = '<div class="doc-tools" role="toolbar" aria-label="文档预览">' +
    '<div class="doc-nav"></div>' +
    '<button type="button" data-zoom="out" aria-label="缩小">−</button>' +
    '<output aria-label="缩放比例">100%</output>' +
    '<button type="button" data-zoom="in" aria-label="放大">+</button>' +
    '<button type="button" data-zoom="fit">适宽</button></div>' +
    '<div class="doc-viewport" tabindex="0" aria-label="文档，可双指缩放">' +
    '<div class="doc-plane"><div class="doc-body"></div></div></div>';
  stage.replaceChildren(viewer);
  const viewport = viewer.querySelector<HTMLElement>('.doc-viewport')!;
  const plane = viewer.querySelector<HTMLElement>('.doc-plane')!;
  const body = viewer.querySelector<HTMLElement>('.doc-body')!;
  const navigation = viewer.querySelector<HTMLElement>('.doc-nav')!;
  const output = viewer.querySelector('output')!;
  const button = (id: string) => viewer.querySelector<HTMLButtonElement>('[data-zoom="' + id + '"]')!;
  const view: DocumentView = { viewport, body, navigation, signal };
  let scale = 1;
  let width = 0;
  const setHeight = () => { plane.style.height = Math.ceil(body.offsetHeight * scale) + 'px'; };
  const layout = () => {
    const nextWidth = viewport.clientWidth;
    if (!nextWidth) return;
    if (nextWidth !== width) {
      width = nextWidth;
      body.style.width = width + 'px';
    }
    plane.style.width = Math.round(width * scale) + 'px';
    body.style.transform = 'scale(' + scale + ')';
    setHeight();
    output.value = Math.round(scale * 100) + '%';
    button('out').disabled = scale <= 0.5;
    button('in').disabled = scale >= 5;
    view.refresh?.();
  };
  layout();
  const resize = new ResizeObserver(() => {
    if (viewport.clientWidth !== width) layout();
    else setHeight();
  });
  resize.observe(viewport);
  resize.observe(body);
  signal.addEventListener('abort', () => resize.disconnect(), { once: true });

  // Keep the point under the fingers stationary. The plane gives Safari a real
  // scroll extent even when a child canvas or table is visually transformed.
  const anchor = (point: Point): Point => ({
    x: (viewport.scrollLeft + point.x - plane.offsetLeft) / scale,
    y: (viewport.scrollTop + point.y) / scale,
  });
  const zoom = (next: number, point: Point = { x: width / 2, y: viewport.clientHeight / 2 }, origin = anchor(point)) => {
    scale = Math.max(0.5, Math.min(5, next));
    layout();
    viewport.scrollLeft = origin.x * scale + plane.offsetLeft - point.x;
    viewport.scrollTop = origin.y * scale - point.y;
  };
  button('in').onclick = () => zoom(scale * 1.25);
  button('out').onclick = () => zoom(scale / 1.25);
  button('fit').onclick = () => zoom(1);
  const relative = (x: number, y: number) => {
    const rect = viewport.getBoundingClientRect();
    return { x: x - rect.left, y: y - rect.top };
  };
  const toggle = (point: Point) => zoom(scale > 1.01 ? 1 : 2, point);
  const interactive = (target: EventTarget | null) => target instanceof Element && !!target.closest('button,select,a,input');
  viewport.addEventListener('wheel', e => {
    if (!e.ctrlKey && !e.metaKey) return;
    e.preventDefault();
    zoom(scale * Math.exp(-e.deltaY * 0.003), relative(e.clientX, e.clientY));
  }, { passive: false, signal });
  let pinch: { ratio: number; origin: Point } | undefined;
  let tap: { time: number; p: Point } | undefined;
  let started = 0;
  let lastToggle = 0;
  const pair = (e: TouchEvent) => {
    const a = e.touches[0]!, b = e.touches[1]!;
    const p = relative((a.clientX + b.clientX) / 2, (a.clientY + b.clientY) / 2);
    return { p, distance: Math.max(1, Math.hypot(a.clientX - b.clientX, a.clientY - b.clientY)) };
  };
  viewport.addEventListener('touchstart', e => {
    if (e.touches.length === 1) {
      started = interactive(e.target) ? 0 : Date.now();
      return;
    }
    started = 0;
    tap = undefined;
    if (e.cancelable) e.preventDefault();
    const { p, distance } = pair(e);
    pinch = { ratio: scale / distance, origin: anchor(p) };
  }, { passive: false, signal });
  viewport.addEventListener('touchmove', e => {
    started = 0;
    if (!pinch || e.touches.length < 2) return;
    if (e.cancelable) e.preventDefault();
    const { p, distance } = pair(e);
    zoom(distance * pinch.ratio, p, pinch.origin);
  }, { passive: false, signal });
  viewport.addEventListener('touchend', e => {
    pinch = undefined;
    const now = Date.now();
    if (e.touches.length || !started || now - started > 280) return;
    const t = e.changedTouches[0]!;
    const p = relative(t.clientX, t.clientY);
    if (tap && now - tap.time < 320 && Math.hypot(p.x - tap.p.x, p.y - tap.p.y) < 28) {
      if (e.cancelable) e.preventDefault();
      lastToggle = now;
      tap = undefined;
      toggle(p);
    } else tap = { time: now, p };
  }, { passive: false, signal });
  viewport.addEventListener('touchcancel', () => { pinch = tap = undefined; started = 0; }, { signal });
  viewport.addEventListener('dblclick', e => {
    if (!interactive(e.target) && Date.now() - lastToggle > 500) toggle(relative(e.clientX, e.clientY));
  }, { signal });
  // WebKit can deliver a gesture without both touch points (e.g. a trackpad).
  // Use one source per gesture so the two streams never compound the scale.
  let gestureScale = 0;
  viewport.addEventListener('gesturestart', e => {
    if (e.cancelable) e.preventDefault();
    gestureScale = scale;
  }, { passive: false, signal });
  viewport.addEventListener('gesturechange', e => {
    if (e.cancelable) e.preventDefault();
    const factor = (e as Event & { scale: number }).scale;
    if (gestureScale && !pinch && Number.isFinite(factor)) zoom(gestureScale * factor);
  }, { passive: false, signal });
  viewport.addEventListener('gestureend', () => { gestureScale = 0; }, { signal });
  return view;
}
