import type { AiExplorerHost } from './ai-explorer.js';
import type { GuestClient, GuestFile } from './link-client.js';
import { icon } from './icons.js';
import { isDocument, renderMarkdown, resolveResourcePath, resourceType } from './md.js';
import {
  canInline, DOWNLOAD_LIMIT, formatSize, INLINE_LIMIT, PREVIEW_LIMIT, ResourceError, ResourceFiles, resourceMessage,
  prepareGuestFile, type PreparedFile,
} from './resource-files.js';
import { imageDataUrl, mountHtmlPreview, mountInteractiveHtml } from './resource-html.js';

type FileButton = HTMLButtonElement;
const imageSelector = '[data-kind="message.assistant"] button.md-resource[data-resource-inline="true"]';

type GuestPreview = {
  current(): boolean;
  closed(): void;
  markdown(text: string): DocumentFragment;
};
type PreviewSource = {
  label: string;
  prepare(signal: AbortSignal): Promise<PreparedFile>;
  closed(): void;
} & (
  | { guest: GuestPreview; local?: never }
  | { guest?: never; local: { host: AiExplorerHost; files: ResourceFiles; code?: string; button?: FileButton } }
);

/** One conversation, including its timeline repaints and lazy activity blocks. */
export class ResourceViewer {
  private readonly files: ResourceFiles;
  private readonly lifetime = new AbortController();
  private readonly desktop = window.matchMedia('(min-width: 901px) and (pointer: fine)');
  private observer?: IntersectionObserver;
  private timeline?: HTMLElement;
  private visible = new Set<FileButton>();
  private active = 0;
  private inflight = new Map<string, Promise<Blob | undefined>>();
  private unavailable = new Set<string>();
  private closePreview?: () => void;

  constructor(private host: AiExplorerHost, readonly session: string, readonly cwd?: string) {
    this.files = new ResourceFiles(host, host.selectedAgentId() ?? '');
    this.desktop.addEventListener('change', () => this.observe(this.timeline), { signal: this.lifetime.signal });
  }

  dispose(): void {
    this.lifetime.abort();
    this.closePreview?.();
    this.observer?.disconnect();
    this.visible.clear();
    this.timeline = undefined;
  }

  observe(timeline?: HTMLElement): void {
    this.timeline = timeline;
    this.observer?.disconnect();
    this.visible.clear();
    if (!timeline || !this.desktop.matches || !this.host.hasCap('fs.read') || !this.cwd ||
        typeof IntersectionObserver === 'undefined') return;
    this.observer = new IntersectionObserver((entries, observer) => {
      if (observer !== this.observer || this.lifetime.signal.aborted) return;
      for (const entry of entries) {
        const el = entry.target as FileButton;
        if (entry.isIntersecting && entry.intersectionRatio > 0) this.visible.add(el);
        else this.visible.delete(el);
      }
      this.pump();
    }, { root: timeline, threshold: 0.01 });
    for (const el of timeline.querySelectorAll<FileButton>(imageSelector)) {
      if (!el.querySelector('img') && !el.hasAttribute('aria-busy')) this.observer.observe(el);
    }
  }

  private pump(): void {
    while (this.active < 2 && this.desktop.matches && this.visible.size) {
      const el = this.visible.values().next().value!;
      this.visible.delete(el);
      this.observer?.unobserve(el);
      if (!el.isConnected || !this.timeline?.contains(el)) continue;
      const path = resolveResourcePath(el.dataset.resource ?? '', this.cwd);
      if (!path || !canInline(path, this.cwd) || this.unavailable.has(path)) continue;
      this.active++;
      void this.thumbnail(el, path).finally(() => { this.active--; this.pump(); });
    }
  }

  private async thumbnail(el: FileButton, path: string): Promise<void> {
    el.setAttribute('aria-busy', 'true');
    let pending = this.inflight.get(path);
    if (!pending) {
      pending = this.files.thumbnail(path, this.lifetime.signal);
      this.inflight.set(path, pending);
    }
    let url: string | undefined;
    try {
      const blob = await pending;
      if (!blob) { this.unavailable.add(path); return; }
      if (!el.isConnected) return;
      const image = new Image();
      image.alt = '';
      image.decoding = 'async';
      url = URL.createObjectURL(blob);
      image.src = url;
      await image.decode();
      const timeline = this.timeline;
      if (!this.desktop.matches || !timeline?.contains(el) || !el.isConnected) return;
      const pinned = timeline.scrollHeight - timeline.scrollTop - timeline.clientHeight < 80;
      el.prepend(image);
      el.classList.add('with-preview');
      if (pinned) timeline.scrollTop = timeline.scrollHeight;
    } catch {
      this.unavailable.add(path);
      el.title = '无法自动预览，点击重试';
    } finally {
      if (this.inflight.get(path) === pending) this.inflight.delete(path);
      if (url) URL.revokeObjectURL(url);
      el.removeAttribute('aria-busy');
    }
  }

  open(button: FileButton): void {
    const inline = button.dataset.htmlPreview === 'true';
    const next = button.nextElementSibling;
    const code = inline && next?.matches('pre.md-code') ? next.querySelector('code')?.textContent : undefined;
    if (inline && !code) {
      this.host.toast('找不到完整的网页代码');
      return;
    }
    const path = inline ? '' : resolveResourcePath(button.dataset.resource ?? '', this.cwd);
    if (path === undefined) {
      this.host.toast('无法解析文件路径，请检查会话工作目录');
      return;
    }
    this.openPath(path, code ?? undefined, button);
  }

  // File-manager paths are already absolute. Do not URL-decode literal % or #.
  openPath(path: string, code?: string, button?: FileButton): void {
    if (this.lifetime.signal.aborted) return;
    this.closePreview?.();
    this.closePreview = ResourceViewer.dialog(path, {
      label: this.host.machineName(),
      local: { host: this.host, files: this.files, code, button },
      prepare: async signal => {
        const pending = this.inflight.get(path);
        if (pending) await pending.catch(() => undefined);
        const info = await this.files.stat(path, signal);
        return { size: info.size, read: progress => this.files.read(info, DOWNLOAD_LIMIT, signal, progress) };
      },
      closed: () => { this.closePreview = undefined; },
    });
  }

  /** No paired host or filesystem API is constructed in the guest view. */
  static openShared(client: Pick<GuestClient, 'file'>, file: GuestFile, guest: GuestPreview): () => void {
    return ResourceViewer.dialog(file.name, {
      label: '会话分享', guest, closed: guest.closed,
      prepare: signal => prepareGuestFile(client, file, signal, guest.current),
    });
  }

  private static dialog(path: string, source: PreviewSource): () => void {
    const { local, guest } = source;
    const { code, button } = local ?? {};
    const inline = !!code;
    const controller = new AbortController();
    const { signal } = controller;
    const kind = inline ? 'html' : resourceType(path);
    const name = inline ? 'preview.html' : path.split(/[\\/]/).pop() || '文件';
    const dialog = document.createElement('dialog');
    dialog.className = 'ai-resource-viewer';
    dialog.innerHTML = `<div class="ai-resource-bar">
      <div class="ai-resource-heading"><strong></strong><small></small></div>
      <button type="button" class="ghost" data-resource-download disabled>${icon('down')}下载</button>
      <button type="button" class="ghost" data-resource-close aria-label="关闭预览" autofocus>${icon('close', 20)}</button>
    </div><div class="ai-resource-stage"></div>`;
    const stage = dialog.querySelector<HTMLElement>('.ai-resource-stage')!;
    const title = dialog.querySelector<HTMLElement>('strong')!;
    // Local links in a document open above it. Closing the child restores
    // the original preview and its scroll position.
    title.id = 'ai-resource-title' + (document.querySelectorAll('dialog.ai-resource-viewer').length || '');
    dialog.setAttribute('aria-labelledby', title.id);
    const meta = dialog.querySelector<HTMLElement>('small')!;
    const download = dialog.querySelector<HTMLButtonElement>('[data-resource-download]')!;
    const setCompact = (compact: boolean) => {
      dialog.classList.toggle('compact', compact);
      if (compact) dialog.append(download);
      else dialog.querySelector('[data-resource-close]')!.before(download);
    };
    if (kind === 'file') setCompact(true);
    title.textContent = inline ? '消息中的网页' : name;
    title.title = path;
    meta.textContent = source.label;
    let release: (() => void) | undefined;
    const close = () => {
      if (signal.aborted) return;
      controller.abort();
      release?.();
      dialog.close();
      dialog.remove();
      source.closed();
    };
    dialog.querySelector<HTMLButtonElement>('[data-resource-close]')!.onclick = close;
    dialog.onclose = close;
    dialog.onclick = (event) => { if (event.target === dialog) close(); };
    document.body.append(dialog);
    dialog.showModal();

    const status = (text: string, retry?: () => void) => {
      const note = document.createElement('div');
      note.className = 'ai-resource-note';
      note.setAttribute('role', 'status');
      note.textContent = text;
      if (retry) {
        setCompact(true);
        const action = document.createElement('button');
        action.type = 'button';
        action.className = 'ghost';
        action.dataset.resourceRetry = '';
        action.textContent = '重试';
        action.onclick = retry;
        note.append(action);
      }
      stage.replaceChildren(note);
      return note;
    };

    const previewHtml = (html: string, size: number) => {
      const controls = document.createElement('div');
      controls.className = 'ai-html-controls';
      controls.innerHTML = `<span role="status"></span>
        <button type="button" class="ghost" data-html-stop hidden>${icon('stop')}停止</button>
        <button type="button" data-html-run></button>`;
      stage.before(controls);
      const hint = controls.querySelector('span')!;
      const run = controls.querySelector<HTMLButtonElement>('[data-html-run]')!;
      const stop = controls.querySelector<HTMLButtonElement>('[data-html-stop]')!;
      let current: AbortController | undefined;
      release = () => current?.abort();
      const show = async (interactive: boolean) => {
        if (signal.aborted || (guest && !guest.current())) return;
        current?.abort();
        current = new AbortController();
        const mode = current.signal;
        const read = async (file: string) => {
          if (!local) throw new ResourceError('分享预览不能访问其他文件');
          const child = await local.files.stat(file, mode);
          return local.files.read(child, INLINE_LIMIT, mode);
        };
        meta.textContent = formatSize(size) + (interactive ? ' · 交互预览' : ' · 静态预览');
        hint.textContent = !interactive ? '运行后可交互，请仅运行可信网页'
          : inline || guest ? '离线运行 · 仅限内嵌内容' : '离线运行 · 支持同目录脚本、样式和图片';
        run.innerHTML = interactive ? icon('refresh') + '重新运行' : icon('play') + '运行网页';
        stop.hidden = !interactive;
        run.disabled = interactive;
        status(interactive ? '正在准备网页…' : '正在准备静态预览…');
        try {
          // An empty path disables all sibling resolution, including images.
          if (interactive) await mountInteractiveHtml(stage, html, guest ? '' : path, read, mode);
          else await mountHtmlPreview(stage, html, guest ? '' : path, read, mode);
        } catch {
          if (!mode.aborted) status(interactive ? '无法运行此网页，请检查源码或下载后查看' : '无法生成静态预览，可下载源码查看');
        } finally {
          if (!mode.aborted) run.disabled = false;
        }
      };
      run.onclick = () => void show(true);
      stop.onclick = () => void show(false);
      // Only the explicit "运行交互图" action requests a run on the first
      // click. Ordinary HTML attachments and code blocks start static.
      void show(!inline && button?.dataset.resourceVisualize === 'true');
    };

    if (code) {
      const blob = new Blob([code], { type: 'text/html;charset=utf-8' });
      download.disabled = false;
      download.onclick = () => saveFile(blob, name);
      if (blob.size <= PREVIEW_LIMIT.html) previewHtml(code, blob.size);
      else status('网页较大，请下载后查看');
      return close;
    }

    const load = async (save = false, prepared?: PreparedFile) => {
      if (signal.aborted || (guest && !guest.current())) return;
      download.disabled = true;
      const note = status('正在读取文件…');
      try {
        const info = prepared ?? await source.prepare(signal);
        signal.throwIfAborted();
        meta.textContent = formatSize(info.size) + ' · ' + source.label;
        if (info.size > DOWNLOAD_LIMIT) {
          setCompact(true);
          status('文件超过 64 MB，请在原设备上打开');
          return;
        }
        if (!save && (kind === 'file' || info.size > PREVIEW_LIMIT[kind])) {
          setCompact(true);
          status(kind === 'file' ? '此格式请下载后查看' : '文件较大，请下载后查看');
          download.disabled = false;
          download.onclick = () => void load(true, guest ? info : undefined);
          return;
        }
        const blob = await info.read((bytes) => {
          note.textContent = `正在读取 ${formatSize(bytes)} / ${formatSize(info.size)}`;
        });
        signal.throwIfAborted();
        download.disabled = false;
        download.onclick = () => {
          if (!signal.aborted && (!guest || guest.current())) saveFile(blob, name, guest ? signal : undefined);
        };
        if (save) {
          // Safari needs the save to run synchronously inside a user gesture.
          // A large guest transfer may take minutes after the initial tap.
          if (guest) {
            setCompact(true);
            status('文件已就绪，点击下方按钮保存到设备。');
            download.textContent = '保存文件';
            return;
          }
          status('文件已就绪。如未开始下载，请再点一次下载。');
          saveFile(blob, name);
          return;
        }
        setCompact(false);
        if (kind === 'text' || kind === 'markdown') {
          const pre = document.createElement('pre');
          pre.textContent = await blob.text();
          signal.throwIfAborted();
          stage.replaceChildren(pre);
          if (kind === 'markdown' && guest) {
            const article = document.createElement('article');
            article.className = 'md-document ev-md open';
            article.tabIndex = 0;
            article.append(guest.markdown(pre.textContent));
            stage.replaceChildren(article);
          } else if (kind === 'markdown' && local) {
            const toggle = document.createElement('button');
            toggle.type = 'button';
            toggle.className = 'ghost';
            download.before(toggle);
            const fragment = button?.dataset.resource?.split('#')[1];
            release = mountMarkdownFile(local.host, path, pre, toggle, { fragment });
          }
        } else if (isDocument(kind)) {
          note.textContent = '正在准备文档预览…';
          const module = await import('./document-preview.js').catch(() => {
            throw new ResourceError('无法加载预览组件，请检查网络后重试，或下载原文件');
          });
          signal.throwIfAborted();
          await module.mountDocument(stage, blob, kind, signal);
        } else if (kind === 'html') {
          const source = await blob.text();
          signal.throwIfAborted();
          previewHtml(source, info.size);
        } else {
          // Opening an SVG in a separate tab must not grant its script the
          // Web UI origin. Data URLs have an opaque origin.
          const svg = blob.type === 'image/svg+xml';
          const url = svg ? await imageDataUrl(blob) : URL.createObjectURL(blob);
          if (!svg) release = () => URL.revokeObjectURL(url);
          signal.throwIfAborted();
          const image = new Image();
          image.alt = name;
          image.src = url;
          try { await image.decode(); } catch { throw new ResourceError('无法显示图片，请下载原文件查看'); }
          signal.throwIfAborted();
          const zoom = document.createElement('button');
          zoom.type = 'button';
          zoom.className = 'ai-resource-zoom';
          zoom.setAttribute('aria-label', '切换原图和适应窗口');
          zoom.onclick = () => {
            const original = zoom.classList.toggle('original');
            zoom.setAttribute('aria-pressed', String(original));
            zoom.scrollLeft = (zoom.scrollWidth - zoom.clientWidth) / 2;
            zoom.scrollTop = (zoom.scrollHeight - zoom.clientHeight) / 2;
          };
          zoom.append(image);
          stage.replaceChildren(zoom);
        }
      } catch (e) {
        release?.();
        release = undefined;
        if (!signal.aborted) status(resourceMessage(e), () => void load(save));
      }
    };
    void load(!!guest && kind === 'file');
    return close;
  }
}

/** The editor and attachment dialog keep the unmodified source as the only
 * input to save/download. Previewing never reads linked files automatically. */
export function mountMarkdownFile(
  host: AiExplorerHost, path: string, raw: HTMLTextAreaElement | HTMLPreElement, toggle: HTMLButtonElement,
  options: { fragment?: string; showSource?: boolean; onMode?: (source: boolean) => void } = {},
): () => void {
  const article = document.createElement('article');
  article.className = 'md-document ev-md open';
  article.tabIndex = 0;
  article.setAttribute('aria-label', 'Markdown 预览');
  raw.before(article);
  toggle.dataset.markdownToggle = '';
  const editor = raw instanceof HTMLTextAreaElement ? raw : undefined;
  const anchors = new Map<string, HTMLElement>();
  let child: ResourceViewer | undefined;
  let rendered: string | undefined;
  let fragment = options.fragment;
  const jump = (hash: string) => {
    let key = hash;
    try { key = decodeURIComponent(hash); } catch { /* literal % in heading */ }
    if (!key) { article.scrollTop = 0; return; }
    const target = anchors.get(key.toLowerCase().replace(/\s+/g, '-'));
    if (!target) return;
    article.scrollTop += target.getBoundingClientRect().top - article.getBoundingClientRect().top - 16;
  };
  article.onclick = e => {
    if (!(e.target instanceof Element)) return;
    const anchor = e.target.closest<HTMLAnchorElement>('a[href^="#"]');
    if (anchor) {
      e.preventDefault();
      jump(anchor.getAttribute('href')!.slice(1));
      return;
    }
    const button = e.target.closest<HTMLButtonElement>('button.md-resource');
    if (!button) return;
    const directory = path.slice(0, 1 + Math.max(path.lastIndexOf('/'), path.lastIndexOf('\\')));
    child ??= new ResourceViewer(host, path, directory);
    child.open(button);
  };
  const show = (source: boolean) => {
    article.hidden = source;
    raw.hidden = !source;
    toggle.textContent = source ? '预览' : editor && !editor.readOnly ? '编辑源码' : '原文';
    if (source) return;
    const text = editor?.value ?? raw.textContent ?? '';
    if (text !== rendered) {
      // Use the escaped message renderer, without its 20k chat excerpt limit.
      article.innerHTML = renderMarkdown(text, text.length) || '<p class="muted">空文档</p>';
      rendered = text;
      anchors.clear();
      const counts = new Map<string, number>();
      for (const heading of article.querySelectorAll<HTMLElement>('.md-h')) {
        const slug = (heading.textContent || '').trim().toLowerCase()
          .replace(/[^\p{L}\p{M}\p{N}_\s-]/gu, '').replace(/\s+/g, '-');
        const index = counts.get(slug) ?? 0;
        counts.set(slug, index + 1);
        anchors.set(index ? slug + '-' + index : slug, heading);
      }
    }
    if (fragment) { jump(fragment); fragment = undefined; }
  };
  toggle.onclick = () => {
    const source = raw.hidden;
    show(source);
    options.onMode?.(source);
    if (source) editor?.focus({ preventScroll: true });
  };
  show(!!options.showSource);
  return () => {
    child?.dispose();
    article.remove();
    toggle.onclick = null;
  };
}

// Download as opaque bytes. Never navigate to a same-origin HTML/SVG document.
function saveFile(blob: Blob, name: string, signal?: AbortSignal): void {
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob.slice(0, blob.size, 'application/octet-stream'));
  a.download = name;
  a.rel = 'noopener noreferrer';
  a.referrerPolicy = 'no-referrer';
  document.body.append(a);
  a.click();
  a.remove();
  const revoke = () => {
    window.clearTimeout(timer);
    signal?.removeEventListener('abort', revoke);
    URL.revokeObjectURL(a.href);
  };
  const timer = window.setTimeout(revoke, 30000);
  signal?.addEventListener('abort', revoke, { once: true });
}
