import './link-manager.css';
import { clientName, esc } from './ai-format.js';
import { icon } from './icons.js';
import type { LinkManagerApi, LinkRecord, ShareTarget } from './link-client.js';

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
      <button class="ghost" data-action="edit">${icon('edit')}修改时间和权限</button>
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
            <div class="lm-note">访客可以查看本会话已有和后续的对话文字。请先检查是否包含敏感信息。链接只能领取一次，到期后访客将失去访问权。</div>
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

  const clearResult = () => {
    issued = undefined;
    const input = result.querySelector('input');
    if (input) input.value = '';
    result.replaceChildren();
    result.hidden = true;
    form.hidden = false;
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
      result.querySelector('.lm-warning')!.textContent = current.permission === 'write'
        ? '访客可查看会话原文、向本机 AI 下指令，可能修改文件。' : '访客可查看此会话的原文。';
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
    const minutes = form.querySelector('input')!.valueAsNumber;
    const permission = target.canWrite && form.querySelector('select')?.value === 'write' ? 'write' : 'read';
    void change(async () => {
      const { record, url } = await api.create(target, minutes, permission);
      if (!dialog.open) return;
      records.set(record.id, record);
      status.textContent = '';
      fetchStatus.textContent = '';
      showResult(record, url);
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
    editor.scrollIntoView({ block: 'nearest' });
    editor.onsubmit = event => {
      event.preventDefault();
      const minutes = editor.querySelector('input')?.valueAsNumber;
      const permission = editor.querySelector('select')?.value === 'write' ? 'write' : 'read';
      const changes: { minutes?: number; permission?: LinkRecord['permission'] } = {
        ...(minutes ? { minutes } : {}),
        ...(permission !== row.permission || row.writeLimited ? { permission } : {}),
      };
      if (!revoke && !minutes && !changes.permission) return editor.remove();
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
    clearResult();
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
