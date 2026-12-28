import './link-manager.css';
import { clientName, esc } from './ai-format.js';
import { icon } from './icons.js';
import { MAX_EXTRA_FILES, type LinkChanges, type LinkManagerApi, type LinkRecord, type ShareTarget } from './link-client.js';

const date = new Intl.DateTimeFormat('zh-CN', {
  month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23',
});

function active(row: LinkRecord): boolean {
  return !row.revokedAt && row.expiresAt > Date.now();
}

function state(row: LinkRecord): string {
  if (row.revokedAt) return '已失效';
  if (!active(row)) return '已过期';
  return row.usedAt ? '已领取' : '未领取';
}

function description(row: LinkRecord): string {
  return `会话分享 · ${row.permission === 'write' ? '读写' : '只读'}`;
}

const shareNotice = '访客可查看本会话已有和后续的对话，预览、下载助手明确链接的项目内附件。项目外文件和目录链接下的文件需手动勾选。到期或撤销后，访客仍保留已下载的副本。';

/** Keep the picker independent of the list poll and the ordinary share form.
 * Until a user changes a selection, edits must leave the encrypted grant intact. */
function attachmentPicker(form: HTMLFormElement, api: LinkManagerApi, target: ShareTarget | string) {
  form.querySelector('.lm-files')?.remove();
  const panel = document.createElement('details');
  panel.className = 'lm-files';
  panel.innerHTML = `<summary>项目外附件与目录文件<span role="status">正在检查…</span></summary><div class="lm-options"></div>`;
  form.insertBefore(panel, form.querySelector(':scope > .lm-actions, :scope > .lm-primary'));
  const count = panel.querySelector('span')!;
  const body = panel.querySelector<HTMLElement>('.lm-options')!;
  let changes: LinkChanges = {};
  const editing = typeof target === 'string';
  async function load() {
    count.textContent = '正在检查…';
    body.replaceChildren();
    let options;
    try { options = await api.attachments(target); }
    catch {
      count.textContent = '暂时无法读取';
      body.innerHTML = `<div class="lm-note">${editing ? '原有附件授权保持不变。' : '暂时无法添加项目外附件。'}</div><button class="ghost" type="button">重试</button>`;
      body.querySelector('button')!.onclick = () => void load();
      return;
    }
    if (!panel.isConnected) return;
    const { files, selected, state, limited } = options;
    if (!selected.length && !files.length && !limited && state === 'ready') {
      panel.hidden = true;
      return;
    }
    const known = new Set(files.map(f => f.id));
    const missing = selected.filter(id => !known.has(id));
    const rows = [...files, ...missing.map(id => ({
      id, group: '原有授权', name: '暂时无法核对文件路径', path: '附件编号 ' + id.slice(0, 10),
    }))];
    const original = new Set(selected);
    const groups = new Map<string, typeof rows>();
    for (const file of rows) {
      const group = file.group || '';
      if (!groups.has(group)) groups.set(group, []);
      groups.get(group)!.push(file);
    }
    body.innerHTML = `
      ${state === 'unsupported' ? '<div class="lm-note">请升级会话所在电脑的 AIOmne 客户端，再重新打开分享设置。</div>' : ''}
      ${state === 'unavailable' ? '<div class="lm-note">暂时无法从电脑获取候选文件，请确认电脑在线后重试。</div>' : ''}
      ${limited ? '<div class="lm-note">仅列出部分候选。检查最近 500 条助手消息，最多 8 个目录，每个目录最多 64 个文件。若找不到，请让助手在新回复中直接链接该文件。</div>' : ''}
      ${files.length ? `<div class="lm-note">请核对路径。访客可预览和下载勾选的文件，最多 ${MAX_EXTRA_FILES} 个。文件更新后需重新勾选。</div>` : ''}
      ${missing.length ? '<div class="lm-note">部分原有授权暂时无法核对。取消勾选可撤销这些授权。</div>' : ''}
      <div class="lm-file-actions">
        ${files.length ? '<button type="button" class="ghost lm-select-all">全选</button>' : ''}
        ${rows.length ? '<button type="button" class="ghost lm-clear-files">取消全选</button>' : ''}
        ${state === 'unavailable' ? '<button type="button" class="ghost lm-retry-files">重试</button>' : ''}
      </div>
      <div class="lm-file-list">${Array.from(groups, ([group, items]) =>
        (group ? `<div class="lm-file-group">${esc(group)}</div>` : '') + items.map(f => `
          <label><input type="checkbox" value="${esc(f.id)}" ${original.has(f.id) ? 'checked' : ''}>
            <span><bdi>${esc(f.name)}</bdi><bdi dir="ltr" class="lm-note">${esc(f.path)}</bdi></span>
          </label>`).join('')).join('')}</div>`;
    const inputs = Array.from(body.querySelectorAll<HTMLInputElement>('input[type=checkbox]'));
    const all = body.querySelector<HTMLButtonElement>('.lm-select-all');
    const clear = body.querySelector<HTMLButtonElement>('.lm-clear-files');
    const retry = body.querySelector<HTMLButtonElement>('.lm-retry-files');
    function sync() {
      const ids = inputs.filter(el => el.checked).map(el => el.value);
      const unchanged = ids.length === original.size && ids.every(id => original.has(id));
      changes = unchanged ? {} : { extraFiles: ids, previousExtraFiles: selected };
      count.textContent = ids.length ? `已选 ${ids.length} / ${rows.length}`
        : original.size ? '保存后移除' : files.length ? `可选 ${files.length} 个` : limited ? '仅检查了部分内容'
        : state === 'unsupported' ? '需升级客户端' : '暂时无法读取';
      for (const input of inputs) input.disabled = !input.checked && ids.length >= MAX_EXTRA_FILES;
      if (all) all.disabled = files.length + inputs.filter(el => el.checked && !known.has(el.value)).length > MAX_EXTRA_FILES ||
        inputs.every(el => el.checked || !known.has(el.value));
      if (clear) clear.disabled = !ids.length;
      if (retry) retry.disabled = changes.extraFiles !== undefined;
    }
    for (const input of inputs) input.onchange = sync;
    if (all) all.onclick = () => {
      for (const input of inputs) if (known.has(input.value)) input.checked = true;
      sync();
    };
    if (clear) clear.onclick = () => {
      for (const input of inputs) input.checked = false;
      sync();
    };
    if (retry) retry.onclick = () => void load();
    sync();
  }
  void load();
  return () => changes;
}

function settings(canWrite: boolean, editing?: LinkRecord): string {
  return `<div class="lm-fields">
    <label>访问权限
      <select name="permission" ${canWrite ? '' : 'disabled'}>
        <option value="read">只读</option>
        ${canWrite ? `<option value="write" ${editing?.permission === 'write' ? 'selected' : ''}>读写</option>` : ''}
      </select>
    </label>
    <label>${editing ? '剩余时间' : '有效期'}（分钟）
      <input type="number" inputmode="numeric" name="minutes" min="1" max="10080" step="1"
        ${editing ? 'placeholder="保持原到期时间"' : 'value="20" required'}>
    </label>
  </div>
  <div class="lm-note">${editing ? '填写分钟数后，从保存时重新计时。' : ''}可设 1 分钟至 7 天。</div>
  ${canWrite ? '<div class="lm-warning">读写允许访客向本机 AI 下指令，可能修改文件或执行其他任务。</div>'
    : editing?.writeLimited ? '<div class="lm-warning">保存后将保持只读，即使设备或电脑恢复写入权限。</div>'
    : '<div class="lm-note">此会话仅支持只读分享。</div>'}`;
}

function renderRow(row: LinkRecord): string {
  return `<div class="lm-row">
      <strong>${esc(row.title || '未命名会话')}</strong>
      <span class="lm-state ${active(row) ? 'lm-active' : ''}">${state(row)}</span>
    </div>
    <div class="lm-note">${description(row)} · ${date.format(row.createdAt)} 创建</div>
    ${row.writeLimited && active(row) ? '<div class="lm-warning">当前受设备权限或电脑状态限制。恢复后访客可再次发送消息，若要保持只读，请修改权限并保存。</div>' : ''}
    <div class="lm-note">${row.revokedAt ? date.format(row.revokedAt) + ' 已撤销' : date.format(row.expiresAt) + ' 到期'}</div>
    ${active(row) ? `<div class="lm-actions">
      <button class="ghost" data-action="edit">${icon('edit')}修改时间、权限和附件</button>
      <button class="ghost danger" data-action="revoke">立即失效</button>
    </div>` : ''}`;
}

// Generate the QR on the device. The URL contains a secret and must never go to a QR service.
async function drawQr(canvas: HTMLCanvasElement, url: string): Promise<void> {
  try {
    const qr = await import('qrcode');
    if (!canvas.isConnected) return;
    await qr.default.toCanvas(canvas, url, { margin: 4, width: 420 });
    canvas.hidden = false;
  } catch {
    canvas.remove(); // The URL and copy control still work without the optional QR chunk.
  }
}

export function openLinkManager(api: LinkManagerApi, target?: ShareTarget): () => void {
  document.querySelector<HTMLDialogElement>('#link-manager')?.close();
  const dialog = document.createElement('dialog');
  dialog.id = 'link-manager';
  dialog.setAttribute('aria-labelledby', 'lm-title');
  dialog.innerHTML = `
    <div class="lm-top lm-row">
      <h2 id="lm-title">${icon(target ? 'chat' : 'link', 20)}${target ? '分享当前会话' : '管理会话分享'}</h2>
      <button class="ghost" data-action="close" aria-label="关闭" autofocus>${icon('close', 18)}</button>
    </div>
    <div class="lm-body">
      <fieldset>
        <form id="lm-create">
          ${target ? `<strong>${esc(clientName(target.provider))} · ${esc(target.title || '未命名会话')}</strong>
            <div class="lm-note">${shareNotice}分享前请检查敏感信息。链接只能领取一次。</div>
            ${settings(target.canWrite)}
            <button class="lm-primary" type="submit">生成一次性分享链接</button>`
            : `<div class="lm-note">打开会话，点标题旁的分享按钮即可生成限时链接。如需配对自己的设备，请在电脑的 AIOmne 客户端操作。</div>`}
        </form>
        <div id="lm-result" hidden></div>
        <div class="lm-row lm-heading">
          <h3>本设备发出的分享 · <bdi>${esc(api.deviceLabel)}</bdi></h3>
          <button class="ghost" data-action="refresh" aria-label="刷新链接列表">${icon('refresh')}刷新</button>
        </div>
        <div class="lm-note">可用这 6 位编号在电脑的「设备配对」里找到当前浏览器、修改权限或撤销授权。</div>
        <div id="lm-fetch" class="lm-note" role="status">正在获取链接…</div>
        <div id="lm-list"></div>
      </fieldset>
    </div>
    <div id="lm-status" role="status"></div>`;

  const form = dialog.querySelector<HTMLFormElement>('#lm-create')!;
  const controls = dialog.querySelector('fieldset')!;
  const result = dialog.querySelector<HTMLElement>('#lm-result')!;
  const list = dialog.querySelector<HTMLElement>('#lm-list')!;
  const fetchStatus = dialog.querySelector<HTMLElement>('#lm-fetch')!;
  const status = dialog.querySelector<HTMLElement>('#lm-status')!;
  const records = new Map<string, LinkRecord>();
  let issued: string | undefined;
  let revision = 0;
  let fetching = false;
  let expiry: number | undefined;
  let createFiles = target ? attachmentPicker(form, api, target) : undefined;

  const clearResult = (restart = true) => {
    issued = undefined;
    const input = result.querySelector('input');
    if (input) input.value = '';
    result.replaceChildren();
    result.hidden = true;
    form.hidden = false;
    if (restart && target && !createFiles) createFiles = attachmentPicker(form, api, target);
  };

  function showResult(row: LinkRecord, url: string) {
    issued = row.id;
    form.hidden = true;
    result.hidden = false;
    result.innerHTML = `<strong>${esc(target?.title || '未命名会话')}</strong>
      <div class="lm-note"></div>
      <canvas hidden role="img" aria-label="一次性链接二维码"></canvas>
      <div class="lm-copy">
        <input readonly type="text" autocomplete="off" spellcheck="false" aria-label="一次性链接">
        <button class="lm-primary" data-action="copy">${icon('copy')}复制链接</button>
      </div>
      <div class="lm-warning"></div>
      <div class="lm-note">完整链接仅在此处显示，关闭前请先复制或扫码。</div>
      <button class="ghost" data-action="again">收起并新建</button>`;
    const input = result.querySelector('input')!;
    input.value = url;
    input.onclick = () => input.select();
    void drawQr(result.querySelector('canvas')!, url);
    dialog.querySelector('.lm-body')!.scrollTop = 0;
  }

  async function copy() {
    const input = result.querySelector('input');
    const record = issued && records.get(issued);
    if (!input || !record || !active(record)) return;
    try {
      await navigator.clipboard.writeText(input.value);
      if (input.isConnected) status.textContent = '链接已复制';
    } catch {
      if (!input.isConnected) return;
      input.focus();
      input.select();
      input.setSelectionRange(0, input.value.length);
      status.textContent = '请长按选中的链接，手动复制。';
    }
  }

  // Keep each editor mounted while polling so refreshes cannot overwrite a draft or move focus.
  function reconcile() {
    window.clearTimeout(expiry);
    const current = issued ? records.get(issued) : undefined;
    if (issued && (!current || !active(current) || current.usedAt)) {
      clearResult();
      status.textContent = current?.usedAt ? '链接已领取，不能再次使用。' : '此链接已失效。';
    } else if (current) {
      result.querySelector('.lm-note')!.textContent = `${description(current)} · ${date.format(current.expiresAt)} 到期`;
      result.querySelector('.lm-warning')!.textContent = shareNotice + (current.permission === 'write'
        ? '访客还可向本机 AI 下指令，可能修改文件。' : '');
    }
    const items = new Map(Array.from(list.children as HTMLCollectionOf<HTMLElement>, el => [el.dataset.id, el]));
    let index = 0;
    const rows = [...records.values()].sort((a, b) => Number(active(b)) - Number(active(a)) || b.createdAt - a.createdAt);
    let nextExpiry = Infinity;
    for (const row of rows) {
      if (active(row)) nextExpiry = Math.min(nextExpiry, row.expiresAt);
      const item = items.get(row.id) ?? document.createElement('div');
      item.dataset.id = row.id;
      const key = JSON.stringify([state(row), row.permission, row.canWrite, row.writeLimited, row.title, row.expiresAt]);
      if (item.dataset.state !== key) {
        const summary = renderRow(row);
        const editor = item.querySelector('form');
        if (editor && active(row) && editor.dataset.canWrite === String(row.canWrite) &&
            editor.dataset.writeLimited === String(!!row.writeLimited)) {
          item.querySelector('.lm-summary')!.innerHTML = summary;
        } else {
          item.innerHTML = `<div class="lm-summary">${summary}</div>`;
        }
        item.dataset.state = key;
      }
      if (item !== list.children[index]) list.insertBefore(item, list.children[index] ?? null);
      items.delete(row.id);
      index++;
    }
    for (const el of items.values()) el.remove();
    if (Number.isFinite(nextExpiry)) expiry = window.setTimeout(reconcile, nextExpiry - Date.now());
  }

  async function refresh() {
    if (!dialog.open || controls.disabled || fetching) return;
    const request = ++revision;
    fetching = true;
    try {
      const rows = await api.list();
      if (!dialog.open || revision !== request) return;
      records.clear();
      for (const row of rows) records.set(row.id, row);
      fetchStatus.textContent = rows.length ? '' : '还没有生成过链接。';
      reconcile();
    } catch {
      if (dialog.open && revision === request) fetchStatus.textContent = '列表更新失败，请刷新重试。';
    } finally {
      if (revision === request) fetching = false;
    }
  }

  async function change(operation: () => Promise<void>) {
    if (controls.disabled) return;
    revision++;
    fetching = false;
    controls.disabled = true;
    status.textContent = '正在处理…';
    try {
      await operation();
    } catch (error) {
      status.textContent = error instanceof Error ? error.message : '操作失败，请重试。';
    } finally {
      controls.disabled = false;
      await refresh();
    }
  }

  form.onsubmit = event => {
    event.preventDefault();
    if (!target) return;
    const minutes = form.querySelector<HTMLInputElement>('input[name=minutes]')!.valueAsNumber;
    const permission = target.canWrite && form.querySelector('select')?.value === 'write' ? 'write' : 'read';
    void change(async () => {
      const { record, url } = await api.create(target, minutes, permission, createFiles?.().extraFiles);
      if (!dialog.open) return;
      records.set(record.id, record);
      status.textContent = '';
      fetchStatus.textContent = '';
      showResult(record, url);
      // New links always start with no external files selected.
      form.querySelector('.lm-files')?.remove();
      createFiles = undefined;
      reconcile();
    });
  };

  function edit(item: HTMLElement, row: LinkRecord, revoke: boolean) {
    list.querySelector('form')?.remove();
    const editor = document.createElement('form');
    editor.dataset.canWrite = String(row.canWrite);
    editor.dataset.writeLimited = String(!!row.writeLimited);
    editor.innerHTML = `${revoke ? `<div class="lm-warning">${row.usedAt ? '将立即终止访客访问。' : '链接将无法再使用。'}此操作无法撤销。</div>` : settings(row.canWrite, row)}
      <div class="lm-actions">
        <button type="button" class="ghost" data-action="cancel">取消</button>
        <button type="submit" class="${revoke ? 'ghost danger' : 'lm-primary'}">${revoke ? '确认失效' : '保存'}</button>
      </div>`;
    item.append(editor);
    const editFiles = revoke ? undefined : attachmentPicker(editor, api, row.id);
    editor.scrollIntoView({ block: 'nearest' });
    editor.onsubmit = event => {
      event.preventDefault();
      const minutes = editor.querySelector<HTMLInputElement>('input[name=minutes]')?.valueAsNumber;
      const permission = editor.querySelector('select')?.value === 'write' ? 'write' : 'read';
      const changes: LinkChanges = {
        ...editFiles?.(),
        ...(minutes ? { minutes } : {}),
        ...(permission !== row.permission || row.writeLimited ? { permission } : {}),
      };
      if (!revoke && !minutes && !changes.permission && changes.extraFiles === undefined) return editor.remove();
      void change(async () => {
        if (revoke) await api.revoke(row.id);
        else await api.update(row.id, changes);
        if (!dialog.open) return;
        const current = records.get(row.id) ?? row;
        records.set(row.id, revoke ? { ...current, revokedAt: Date.now() } : {
          ...current, permission: changes.permission ?? current.permission, writeLimited: false,
          expiresAt: minutes ? Date.now() + minutes * 60_000 : current.expiresAt,
        });
        editor.remove();
        reconcile();
        status.textContent = revoke ? '链接已失效' : '分享设置已保存';
      });
    };
  }

  dialog.onclick = event => {
    const button = (event.target as Element).closest<HTMLButtonElement>('button[data-action]');
    if (!button) return;
    const action = button.dataset.action;
    if (action === 'close') return close();
    if (controls.disabled) return;
    status.textContent = '';
    if (action === 'copy') void copy();
    if (action === 'again') clearResult();
    if (action === 'refresh') void refresh();
    if (action === 'cancel') button.closest('form')?.remove();
    const item = button.closest<HTMLElement>('[data-id]');
    const row = item && records.get(item.dataset.id!);
    if (item && row && active(row) && (action === 'edit' || action === 'revoke')) edit(item, row, action === 'revoke');
  };

  const visible = () => { if (!document.hidden) void refresh(); };
  const timer = window.setInterval(visible, 4000);
  function close() {
    window.clearInterval(timer);
    window.clearTimeout(expiry);
    document.removeEventListener('visibilitychange', visible);
    window.removeEventListener('pagehide', close);
    clearResult(false);
    dialog.close();
    dialog.remove();
  }
  document.addEventListener('visibilitychange', visible);
  window.addEventListener('pagehide', close);
  dialog.onclose = close;
  document.body.append(dialog);
  dialog.showModal();
  void refresh();
  return close;
}
