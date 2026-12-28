import './share-view.css';
import type { GuestClient, GuestFile, GuestPage, GuestStatus } from './link-client.js';
import { icon } from './icons.js';
import { renderMarkdownUncached, resourceType } from './md.js';
import { validGuestFile } from './resource-files.js';
import { ResourceViewer } from './resource-viewer.js';

type Message = GuestPage['messages'][number];
const formatting = new Set('P BR H1 H2 H3 H4 H5 H6 STRONG EM DEL UL OL LI BLOCKQUOTE HR SPAN DIV PRE CODE TABLE THEAD TBODY TR TH TD'.split(' '));
const timestamp = new Intl.DateTimeFormat('zh-CN', {
  month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit',
});

function sameFile(a: GuestFile, b: GuestFile): boolean {
  return a.href === b.href && a.ref === b.ref && a.name === b.name;
}

function fileButton(file: GuestFile, open: (file: GuestFile) => void, caption?: string): HTMLButtonElement {
  const button = document.createElement('button');
  button.type = 'button';
  button.className = 'md-resource';
  const kind = resourceType(file.name);
  button.dataset.resourceType = kind;
  const action = kind === 'file' ? '下载' : '预览';
  button.setAttribute('aria-label', action + ' ' + file.name);
  const badge = document.createElement('span');
  badge.className = 'md-resource-kind';
  badge.textContent = /\.([a-z0-9]{1,10})$/i.exec(file.name)?.[1]?.toUpperCase() || '文件';
  const label = document.createElement('span');
  label.className = 'md-resource-label';
  label.textContent = caption && caption !== file.name ? caption + ' · ' + file.name : file.name;
  const hint = document.createElement('span');
  hint.className = 'shared-file-action';
  hint.textContent = action;
  button.append(badge, label, hint);
  // Neither the original machine path nor the capability goes in the DOM.
  button.onclick = () => open(file);
  return button;
}

function directoryTarget(href: string): boolean {
  if (!/[\\/]$/.test(href)) {
    if (!/^(?:[a-z]:[\\/]|file:\/|\.?\/(?!\/))/i.test(href)) return false;
    return /[\\/][^\\/.?#]+$/.test(href);
  }
  return /^(?:[a-z]:[\\/]|file:\/)/i.test(href) || !/^(?:[a-z][\w+.-]*:|\/\/|#)/i.test(href);
}

// The ordinary renderer leaves Windows directory links as literal text.
// Replace just those text nodes, never interpreting a code block as a grant.
function replaceDirectories(el: Element, attachment: (href: string, label: string) => HTMLElement): void {
  if (el.tagName === 'CODE' || el.tagName === 'PRE') return;
  for (const node of [...el.childNodes]) {
    if (node.nodeType !== 3) continue;
    const text = node.textContent ?? '';
    if (!text.includes('](') || !/[\\/]/.test(text)) continue;
    const directory = /!?\[((?:\\.|[^\\[\]\n])*)\]\(\s*(?=\S)(?:<([^<>\n]+[\\/])>|((?:[^()\n]|\([^()\n]*\))*[\\/]))\s*(?:(?:"[^"]*"|'[^']*')\s*)?\)/g;
    let cursor = 0;
    const parts: (string | HTMLElement)[] = [];
    for (const match of text.matchAll(directory)) {
      const href = match[2] ?? match[3]!;
      if (!directoryTarget(href) || text[match.index - 1] === '\\') continue;
      parts.push(text.slice(cursor, match.index), attachment(href, match[1]!.replace(/\\([\[\]])/g, '$1')));
      cursor = match.index + match[0].length;
    }
    if (parts.length) node.replaceWith(...parts, text.slice(cursor));
  }
}

// Parse in an inert template. Only an exact attachment target granted by this
// reply becomes a button. A Markdown document has no grants of its own.
function reply(text: string, files?: GuestFile[], open?: (file: GuestFile) => void): DocumentFragment {
  const template = document.createElement('template');
  template.innerHTML = renderMarkdownUncached(text, text.length);
  const grants = new Map<string, GuestFile[]>();
  for (const file of files ?? []) {
    const group = grants.get(file.href);
    if (!group) grants.set(file.href, [file]);
    else if (!group.some(item => item.ref === file.ref)) group.push(file);
  }
  const attachment = (href: string, label: string): HTMLElement => {
    const directory = directoryTarget(href);
    const title = !label || label === href || /(?:[a-z]:[\\/]|^file:|^[\\/]|[\\/]$)/i.test(label)
      ? directory ? '分享的文件' : '附件' : label;
    const items = grants.get(href);
    if (!open || !items?.length) {
      const hint = document.createElement('span');
      hint.className = 'shared-file-denied';
      hint.textContent = title + (open ? ' · 此文件未获分享授权，请分享者在分享设置中勾选项目外附件' : ' · 分享预览不打开其他文件');
      return hint;
    }
    if (!directory) return fileButton(items[0]!, open, title);
    // No directory access or prefix lookup. Every child has a separate ref
    // and the same original Markdown destination, even for a single member.
    const group = document.createElement('span');
    group.className = 'shared-directory';
    const heading = document.createElement('strong');
    heading.textContent = title;
    const list = document.createElement('span');
    list.className = 'md-resources';
    list.append(...items.map(file => fileButton(file, open)));
    group.append(heading, list);
    return group;
  };
  for (const el of template.content.querySelectorAll('*')) {
    if (el.hasAttribute('data-html-preview')) el.remove();
    else if (el.tagName === 'BUTTON' && el.hasAttribute('data-resource')) {
      const label = el.querySelector('.md-resource-label')?.textContent || '文件';
      el.replaceWith(attachment(el.getAttribute('data-resource')!, label));
    } else if (el.tagName === 'A' && directoryTarget(el.getAttribute('href') ?? '')) {
      el.replaceWith(attachment(el.getAttribute('href')!, el.textContent ?? ''));
    } else if (!formatting.has(el.tagName)) el.replaceWith(el.textContent ?? '');
    else {
      for (const name of el.getAttributeNames()) {
        if (name !== 'class' || !/^md-[a-z-]+$/.test(el.className)) el.removeAttribute(name);
      }
      replaceDirectories(el, attachment);
    }
  }
  return template.content;
}

function messageRow(message: Message, open: (file: GuestFile) => void): HTMLElement {
  const user = message.role === 'user';
  const row = document.createElement('article');
  row.className = user ? 'chat-entry from-me' : 'chat-entry';
  const meta = document.createElement('div');
  meta.className = 'chat-meta';
  const name = document.createElement('strong');
  name.textContent = user ? '用户' : '助手';
  meta.append(name);
  if (message.ts && Number.isFinite(new Date(message.ts).getTime())) meta.append(timestamp.format(message.ts));
  const body = document.createElement('div');
  // A single tool-free reply can occupy an entire 512 KiB page. Keep very
  // long replies readable without expanding them into thousands of nodes.
  const plain = user || (message.text.length > 32_768 && !message.files?.length && !message.text.includes(']('));
  body.className = plain ? 'chat-content shared-plain' : 'chat-content ev-md';
  if (plain) body.textContent = message.text;
  else body.append(reply(message.text, message.files, open));
  row.append(meta, body);
  return row;
}

/** A guest owns a separate, ephemeral view with no access to the paired UI. */
export function mountShareView(root: HTMLElement, client: GuestClient): () => void {
  const view = document.createElement('div');
  view.className = 'shared-view';
  view.innerHTML = `
    <div class="shared-head"><div class="shared-width">
      <div class="shared-meta">
        <span>AIOmne · 共享会话</span>
        <span class="shared-mode" aria-live="polite"></span>
        <time>${icon('clock', 14)}<span></span></time>
      </div>
      <h1></h1>
    </div></div>
    <div class="shared-body">
      <div class="shared-feed" role="region" aria-label="会话内容" tabindex="0">
        <div class="shared-width">
          <div class="shared-top">
            <button type="button" class="shared-older" hidden>加载较早的消息</button>
            <div class="shared-empty"></div>
          </div>
          <div class="shared-rows"></div>
        </div>
      </div>
      <button type="button" class="shared-bottom" aria-label="回到最新消息" hidden>${icon('down', 19)}</button>
    </div>
    <div class="shared-foot"><div class="shared-width">
      <div class="shared-status">
        <span role="status"></span>
        <button type="button" class="shared-retry" hidden>重试</button>
      </div>
      <form class="shared-form" hidden autocomplete="off">
        <textarea rows="1" maxlength="16384" placeholder="发送到此会话" aria-label="消息"></textarea>
        <button class="shared-send" type="submit" aria-label="发送" disabled>${icon('send', 20)}</button>
      </form>
    </div></div>`;
  root.replaceChildren(view);
  const find = <T extends HTMLElement = HTMLElement>(selector: string) => view.querySelector<T>(selector)!;
  const title = find('h1'), permission = find('.shared-mode'), clock = find<HTMLTimeElement>('time');
  const feed = find('.shared-feed'), rows = find('.shared-rows'), empty = find('.shared-empty');
  const older = find<HTMLButtonElement>('.shared-older'), bottom = find('.shared-bottom');
  const bar = find('.shared-status'), notice = find('[role="status"]'), retry = find<HTMLButtonElement>('.shared-retry');
  const form = find('form'), draft = find<HTMLTextAreaElement>('textarea'), submit = find<HTMLButtonElement>('.shared-send');
  const seen = new Map<string, { message: Message; node: HTMLElement; end?: number; stale?: boolean }>();
  const listeners = new AbortController();
  const { signal } = listeners;
  let status = { ...client.status };
  let poll = 0, expiry = 0, before: number | undefined;
  let loaded = false, reading = false, running = false, canSend = false, sending = false;
  let readFailed = false, sendFailed = false, follow = true, reread = false;
  let preview: { key: string; file: GuestFile; close: () => void } | undefined;
  const online = () => status.state === 'online' && navigator.onLine;
  const writable = () => status.permission === 'write' && online() && canSend && !reading && !sending && !readFailed;

  function release() {
    if (signal.aborted) return;
    listeners.abort();
    preview?.close();
    resize.disconnect();
    window.clearTimeout(poll);
    window.clearTimeout(expiry);
    client.onStatus = () => {};
    seen.clear();
    rows.replaceChildren();
    title.textContent = draft.value = '';
    view.style.cssText = '';
    status = { ...status, title: '' };
    client.close();
  }

  function active(): boolean {
    if (signal.aborted) return false;
    if (status.state !== 'revoked' && status.state !== 'expired' && status.expiresAt > Date.now()) return true;
    release();
    view.classList.add('ended');
    view.innerHTML = `<div>${icon('lock', 28)}<h1>分享已${status.state === 'revoked' ? '撤销' : '过期'}</h1>
      <p>如需继续查看，请向分享者索取新链接。</p></div>`;
    return false;
  }

  function countdown() {
    window.clearTimeout(expiry);
    if (!active()) return;
    const left = Math.max(1, status.expiresAt - Date.now());
    const seconds = Math.ceil(left / 1000);
    clock.classList.toggle('soon', seconds <= 60);
    clock.querySelector('span')!.textContent = seconds <= 60 ? `剩余 ${seconds} 秒`
      : seconds <= 3600 ? `剩余 ${Math.ceil(seconds / 60)} 分钟` : `${timestamp.format(status.expiresAt)} 到期`;
    expiry = window.setTimeout(countdown, Math.min(left, seconds <= 60 ? 1000 : 15000));
  }

  function refreshControls() {
    const write = status.permission === 'write';
    form.hidden = !write;
    draft.disabled = !write || sending;
    submit.disabled = !writable() || !draft.value.trim();
    older.hidden = !before;
    older.disabled = !online() || reading || sending;
    empty.hidden = !!seen.size;
    empty.textContent = loaded ? '暂无消息' : !online() ? '正在等待连接…' : readFailed ? '无法加载会话' : '正在加载会话…';
    retry.hidden = !online() || !readFailed;
    retry.disabled = reading;
    bar.classList.toggle('issue', !online() || readFailed || sendFailed);
    const text = !online() ? '连接已断开，正在重连…'
      : readFailed ? '暂时无法更新会话，将自动重试'
      : sending ? '正在发送…'
      : sendFailed ? '未确认发送成功，请核对最新消息后再重试'
      : running ? '助手正在处理…'
      : !write ? '只读分享，仅显示用户和助手的消息'
      : !loaded ? '' : !canSend ? '当前会话暂时无法发送消息' : '发送的消息会写入原会话';
    if (notice.textContent !== text) notice.textContent = text;
  }

  function latest() {
    follow = true;
    feed.scrollTop = feed.scrollHeight;
    bottom.hidden = true;
  }

  function openFile(key: string, file: GuestFile) {
    const current = () => active() && online() &&
      !seen.get(key)?.stale && !!seen.get(key)?.message.files?.some(item => sameFile(file, item));
    if (!current()) return;
    preview?.close();
    const close = ResourceViewer.openShared(client, file, {
      current, markdown: text => reply(text), closed: () => { preview = undefined; },
    });
    preview = { key, file, close };
  }

  // Recheck the latest page immediately. Older pages remain in place and can
  // be revalidated on demand without refetching the whole conversation.
  function invalidateAttachments() {
    preview?.close();
    for (const row of seen.values()) {
      if (row.stale || row.message.role !== 'assistant') continue;
      const controls = row.node.querySelectorAll('.shared-directory, .md-resource, .shared-file-denied');
      if (!row.message.files?.length && !controls.length) continue;
      row.stale = true;
      for (const control of controls) {
        const button = document.createElement('button');
        button.type = 'button';
        button.className = 'shared-retry';
        button.textContent = '附件授权已更新，点击刷新';
        button.onclick = async () => {
          if (!row.stale || !active() || !online()) return;
          button.disabled = true;
          const revision = status.attachmentsRevision;
          try {
            const page = await client.read(row.end);
            if (active() && online() && status.attachmentsRevision === revision) updatePage(page, false, true);
          } catch { /* Keep the refresh action available on transient errors. */ }
          finally { button.disabled = false; }
        };
        control.replaceWith(button);
      }
    }
  }

  function updatePage(page: GuestPage, history: boolean, recheck = false) {
    const anchor = history ? rows.firstElementChild : null;
    const top = anchor?.getBoundingClientRect().top ?? 0;
    const additions = document.createDocumentFragment();
    page.messages.forEach((input, index) => {
      const files = input.role === 'assistant' && Array.isArray(input.files) ? input.files.filter(validGuestFile) : [];
      const message = { ...input, files };
      if (!['user', 'assistant'].includes(message.role) || typeof message.text !== 'string') return;
      const key = message.key ?? `offset-${(page.before ?? 0) + index}`;
      const prior = seen.get(key);
      if (recheck && !prior?.stale) return;
      const oldFiles = prior?.message.files ?? [];
      if (prior && !prior.stale && prior.message.role === message.role && prior.message.text === message.text && prior.message.ts === message.ts &&
          files.length === oldFiles.length && files.every((file, i) => sameFile(file, oldFiles[i]!))) return;
      if (preview?.key === key && !files.some(file => sameFile(file, preview!.file))) preview.close();
      const node = messageRow(message, file => openFile(key, file));
      if (prior) prior.node.replaceWith(node);
      else additions.append(node);
      seen.set(key, { message, node, end: page.end });
    });
    if (recheck) return;
    if (history) rows.prepend(additions);
    else rows.append(additions);
    if (!loaded || history) before = page.before;
    loaded = true;
    running = page.running;
    canSend = page.canSend;
    readFailed = false;
    refreshControls();
    if (anchor) feed.scrollTop += anchor.getBoundingClientRect().top - top;
    else if (follow) latest();
  }

  function schedule() {
    window.clearTimeout(poll);
    if (!signal.aborted && !document.hidden && online()) {
      poll = window.setTimeout(() => void read(), running ? 3000 : 8000);
    }
  }

  async function read(history = false) {
    if (!active() || !online() || document.hidden || reading || sending) return;
    window.clearTimeout(poll);
    reading = true;
    refreshControls();
    try {
      const page = await client.read(history ? before : undefined);
      if (active() && online() && !reread) updatePage(page, history);
    } catch {
      if (active()) {
        if (history) older.textContent = '读取失败，点击重试';
        else readFailed = true;
      }
    } finally {
      reading = false;
      if (active()) {
        refreshControls();
        if (reread) {
          reread = false;
          void read();
        } else schedule();
      }
    }
  }

  async function send() {
    if (!active() || !writable() || !draft.value.trim()) return;
    window.clearTimeout(poll);
    sending = true;
    refreshControls();
    try {
      await client.send(draft.value);
      if (!active()) return;
      draft.value = '';
      draft.style.height = '';
      sendFailed = canSend = false;
      latest();
    } catch {
      if (active() && status.permission === 'write') sendFailed = true;
    } finally {
      sending = false;
      if (active()) {
        refreshControls();
        void read();
      }
    }
  }

  function resume() {
    window.clearTimeout(poll);
    if (!active()) return;
    if (!online()) {
      canSend = false;
      preview?.close();
    }
    if (reading) reread = true;
    refreshControls();
    void read();
  }

  function change(next: GuestStatus) {
    const changed = (status.attachmentsRevision ?? 0) !== (next.attachmentsRevision ?? 0);
    const refresh = changed || status.state !== next.state || status.permission !== next.permission;
    status = { ...next };
    if (!active()) return;
    if (changed) invalidateAttachments();
    title.textContent = status.title || '共享会话';
    const write = status.permission === 'write';
    permission.innerHTML = write ? `${icon('edit', 14)} 可读写` : `${icon('lock', 14)} 只读`;
    if (!write) {
      draft.value = '';
      draft.style.height = '';
      sendFailed = false;
    }
    clock.dateTime = new Date(status.expiresAt).toISOString();
    clock.title = `${timestamp.format(status.expiresAt)} 到期`;
    countdown();
    if (refresh || (!loaded && !reading)) resume();
    else refreshControls();
  }

  const resize = new ResizeObserver(() => { if (follow) latest(); });
  resize.observe(feed);
  // Safari can shrink only the visual viewport for its keyboard. Do not
  // resize the chat during pinch zoom or force the reader back to the end.
  const viewport = window.visualViewport;
  if (viewport) {
    const fitKeyboard = () => {
      const keyboard = viewport.scale === 1 && viewport.height + 80 < document.documentElement.clientHeight;
      view.style.height = keyboard ? `${viewport.height}px` : '';
      view.style.transform = keyboard ? `translateY(${viewport.offsetTop}px)` : '';
    };
    viewport.addEventListener('resize', fitKeyboard, { signal });
    viewport.addEventListener('scroll', fitKeyboard, { signal });
    fitKeyboard();
  }
  feed.addEventListener('scroll', () => {
    const gap = feed.scrollHeight - feed.clientHeight - feed.scrollTop;
    follow = gap < 32;
    bottom.hidden = gap < 120;
  }, { signal });
  bottom.addEventListener('click', latest, { signal });
  older.addEventListener('click', () => {
    older.textContent = '加载较早的消息';
    void read(true);
  }, { signal });
  retry.addEventListener('click', resume, { signal });
  form.addEventListener('submit', event => { event.preventDefault(); void send(); }, { signal });
  draft.addEventListener('input', () => {
    draft.style.height = 'auto';
    draft.style.height = `${draft.scrollHeight}px`;
    refreshControls();
  }, { signal });
  draft.addEventListener('keydown', event => {
    if (event.key === 'Enter' && (event.ctrlKey || event.metaKey) && !event.isComposing) {
      event.preventDefault();
      void send();
    }
  }, { signal });
  document.addEventListener('visibilitychange', resume, { signal });
  window.addEventListener('pagehide', () => preview?.close(), { signal });
  window.addEventListener('pageshow', event => { if (event.persisted) resume(); }, { signal });
  window.addEventListener('online', resume, { signal });
  window.addEventListener('offline', resume, { signal });
  client.onStatus = change;
  change(status);
  return () => { release(); view.remove(); };
}
