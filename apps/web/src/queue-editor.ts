import type { AiQueuedItem, AiQueueGroup, AiUpdateQueueArgs } from '@aiomne/protocol';
import { esc } from './ai-format.js';
import { icon } from './icons.js';

export type QueueMove = NonNullable<AiUpdateQueueArgs['move']>;
export type ManagedItem = AiQueuedItem & { id: string; queueGroup: AiQueueGroup; queueVersion: string };
export type QueuePosition = { item: ManagedItem; first: boolean; last: boolean };

const moves = {
  top: ['置顶', 'top'], up: ['上移', 'send'], down: ['下移', 'down'], bottom: ['置底', 'bottom'],
} as const;

/** Use the whole group, including rows past the sidebar's page boundary.
 * A partial, mixed-version or ambiguous group cannot be addressed safely. */
export function queuePositions(items: AiQueuedItem[]): Map<AiQueuedItem, QueuePosition> {
  const groups = new Map<AiQueueGroup, AiQueuedItem[]>();
  const positions = new Map<AiQueuedItem, QueuePosition>();
  for (const item of items) {
    const group = item.queueGroup;
    if (!group || !['native', 'waiting', 'local', 'acp', 'cli'].includes(group)) continue;
    const rows = groups.get(group);
    if (rows) rows.push(item);
    else groups.set(group, [item]);
  }
  for (const rows of groups.values()) {
    const version = rows[0]?.queueVersion;
    if (typeof version !== 'string' || !version.trim() || new Set(rows.map(row => row.id)).size !== rows.length ||
      !rows.every((row): row is ManagedItem => row.status === 'queued' && row.queueVersion === version &&
        typeof row.id === 'string' && !!row.id.trim())) continue;
    rows.forEach((item, i) => positions.set(item, { item, first: i === 0, last: i === rows.length - 1 }));
  }
  return positions;
}

export function canMove(position: QueuePosition, move: string): move is QueueMove {
  return (move === 'top' || move === 'up') ? !position.first :
    (move === 'bottom' || move === 'down') && !position.last;
}

export function queueActions(position: QueuePosition | undefined, busy: boolean): { attrs: string; buttons: string } {
  if (!position) return { attrs: '', buttons: '' };
  const { item, first, last } = position;
  const edit = item.canEditText === false ? '' : `<button type="button" data-queue-edit title="编辑排队消息"${busy ? ' disabled' : ''}>${icon('edit', 15)}编辑</button>`;
  const order = first && last ? '' : Object.entries(moves).map(([move, [label, glyph]]) => {
    const disabled = busy || !canMove(position, move);
    return `<button type="button" data-queue-move="${move}" title="${label}（仅限同组）" aria-label="${label}"${disabled ? ' disabled' : ''}>${icon(glyph, 17)}</button>`;
  }).join('');
  if (!edit && !order) return { attrs: '', buttons: '' };
  return {
    attrs: ` data-queue-id="${esc(item.id)}" data-queue-group="${item.queueGroup}" data-queue-version="${esc(item.queueVersion)}"`,
    buttons: `<div class="ai-queue-actions" role="group" aria-label="管理排队消息">${edit}${order}</div>`,
  };
}

export function queueTextError(text: string, images = 0): string {
  if (!text.trim() && !images) return '请输入消息内容。';
  if (text.length > 256 * 1024 || text.includes('\0')) return '文字最多 262144 个字符，不能包含空字符。';
  return '';
}

/** Keep the editor outside both queue views. Polls can refresh them without
 * resetting the selection, IME composition or the user's unsaved text. */
export function showQueueEditor(item: ManagedItem, check: () => string, save: (text: string) => Promise<string>,
  closed: () => void) {
  const dialog = document.createElement('dialog');
  dialog.id = 'ai-queue-editor';
  dialog.setAttribute('aria-labelledby', 'ai-queue-edit-title');
  dialog.innerHTML = `<h2 id="ai-queue-edit-title">${icon('edit', 19)}编辑排队消息</h2>
    <p id="ai-queue-edit-note">${item.images ? `原有的 ${esc(item.images)} 张图片会保留。` : ''}编辑期间队列会继续发送。</p>
    <textarea id="ai-queue-edit-text" aria-label="排队消息内容" aria-describedby="ai-queue-edit-note ai-queue-edit-error" rows="7"></textarea>
    <div id="ai-queue-edit-error" role="alert"></div>
    <div class="ai-queue-edit-actions">
      <button type="button" class="ghost" id="ai-queue-edit-cancel">取消</button>
      <button type="button" class="ghost primary" id="ai-queue-edit-save">保存</button>
    </div>`;
  const input = dialog.querySelector<HTMLTextAreaElement>('#ai-queue-edit-text')!;
  const error = dialog.querySelector<HTMLElement>('#ai-queue-edit-error')!;
  const cancel = dialog.querySelector<HTMLButtonElement>('#ai-queue-edit-cancel')!;
  const submit = dialog.querySelector<HTMLButtonElement>('#ai-queue-edit-save')!;
  input.value = item.text;
  const message = () => input.value.trim() ? input.value : '';
  const original = message();
  let busy = false;
  let composing = false;
  let failure = '';
  const sync = () => {
    const invalid = busy ? '' : check() || queueTextError(input.value, item.images);
    error.textContent = invalid || failure;
    submit.disabled = busy || composing || !!invalid || message() === original;
    submit.textContent = busy ? '保存中…' : '保存';
    input.readOnly = cancel.disabled = busy;
  };
  const close = () => {
    if (!dialog.isConnected) return;
    dialog.close();
    dialog.remove();
    closed();
  };
  dialog.onkeydown = e => e.stopPropagation();
  dialog.oncancel = e => {
    e.preventDefault();
    if (!busy && !composing) close();
  };
  cancel.onclick = close;
  input.addEventListener('compositionstart', () => { composing = true; sync(); });
  input.addEventListener('compositionend', () => { composing = false; sync(); });
  input.oninput = () => { failure = ''; sync(); };
  submit.onclick = async () => {
    sync();
    if (submit.disabled) return;
    busy = true;
    failure = '';
    sync();
    try {
      failure = await save(message());
    } catch (cause) {
      failure = cause instanceof Error ? cause.message || '保存失败，请核对队列。' : '保存失败，请核对队列。';
    }
    if (!dialog.isConnected) return;
    if (!failure) return close();
    busy = false;
    sync();
    input.focus();
  };
  sync();
  document.body.append(dialog);
  dialog.showModal();
  input.focus();
  return { close, sync };
}
