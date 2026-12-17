import { normalizeProjectCwd, type AiMetaData } from '@aiomne/protocol';
import { clientName, esc } from './ai-format.js';
import { icon } from './icons.js';
import type { ProjectSession } from './project-index.js';

export type RenameKind = 'project' | 'session';
export type RenameAction = (kind: RenameKind, row: ProjectSession) => void;
export type NameChange = {
  machineId: string;
  name: string;
} & ({ kind: 'project'; cwd: string } | { kind: 'session'; provider: string; id: string });

/** Keep edit controls separate from navigation so touch and keyboard users
 * can rename without opening a project or changing the selected conversation. */
export function renameButton(kind: RenameKind, row: ProjectSession): string {
  if (kind === 'project' && !row.cwd) return '';
  const label = kind === 'project' ? '重命名项目' : '重命名对话';
  return `<button type="button" class="rename-button" data-rename="${kind}" title="${label}" aria-label="${label}"
    data-rename-provider="${esc(row.provider)}" data-rename-id="${esc(row.id)}" data-rename-machine="${esc(row.machineId)}">${icon('edit',16)}</button>`;
}

export function renameFromList(button: HTMLElement, rows: ProjectSession[], open?: RenameAction): void {
  const { rename, renameProvider, renameId, renameMachine } = button.dataset;
  const row = rows.find(s => s.provider === renameProvider && s.id === renameId && (s.machineId ?? '') === renameMachine);
  if (row && (rename === 'project' || rename === 'session')) open?.(rename, row);
}

export function applyName(row: ProjectSession, change: NameChange, current?: string | null): void {
  if ((row.machineId ?? current) !== change.machineId) return;
  if (change.kind === 'session') {
    if (row.provider === change.provider && row.id === change.id) row.title = change.name;
  } else if (row.cwd && normalizeProjectCwd(row.cwd).key === normalizeProjectCwd(change.cwd).key) {
    if (change.name) row.projectName = change.name;
    else delete row.projectName;
  }
}

type Save = (args: Record<string, unknown>) => Promise<AiMetaData>;

export async function saveName(kind: RenameKind, row: ProjectSession, name: string, sync: boolean, save: Save) {
  const { provider, id, cwd, machineId } = row;
  if (!machineId) throw new Error('无法确认会话所属机器。');
  const project = kind === 'project';
  if (project && !cwd) throw new Error('没有项目目录，无法修改项目名。');
  if ((!name && !project) || name.length > 200 || /[\u0000-\u001f\u007f]/.test(name)) {
    throw new Error('请输入 1 到 200 个字符的单行名称。');
  }
  const result = await save(project
    ? { provider, id, cwd, projectName: name, ...(sync && name ? { syncCodexProject: true } : {}) }
    : { provider, id, title: name });
  if (!result || result.provider !== provider || result.id !== id ||
    (project ? result.projectName : result.title) !== name) {
    throw new Error('未确认名称已保存，请刷新列表并检查本机 AIOmne 服务版本。');
  }
  const change: NameChange = project
    ? { kind: 'project', machineId, cwd, name }
    : { kind: 'session', machineId, provider, id, name };
  const native = result.via === 'codex.appserver';
  const message = native ? '已同步到 Codex' : !name ? '已恢复目录名'
    : (project ? sync : provider === 'codex') ? '已在 AIOmne 改名，未同步到 Codex' : '已在 AIOmne 改名';
  return { change, message };
}

export function closeRename(): void {
  const dialog = document.querySelector<HTMLDialogElement>('#rename-dialog');
  dialog?.close();
  dialog?.remove();
}

export function renameDialog(kind: RenameKind, row: ProjectSession, save: Save,
  saved: (change: NameChange, message: string) => void): void {
  if (document.getElementById('rename-dialog')) return;
  const project = kind === 'project';
  const original = project ? row.projectName || normalizeProjectCwd(row.cwd).name : row.title || '';
  const title = project ? '重命名项目' : '重命名对话';
  const note = project ? '同一机器、同一目录下的会话共用此名称。文件夹和路径保持不变。'
    : row.provider === 'codex' ? '保存时会尝试同步到 Codex。如果同步失败，仍会在 AIOmne 中保留新名称。'
    : `名称保存在本机 AIOmne 中，${clientName(row.provider)} 内的原名保持不变。`;
  const dialog = document.createElement('dialog');
  dialog.id = 'rename-dialog';
  dialog.setAttribute('aria-labelledby', 'rename-title');
  dialog.innerHTML = `<form>
    <h2 id="rename-title">${icon(project ? 'folder' : 'chat',20)}${title}</h2>
    <div class="rename-path">${esc([row.machine, project ? '' : clientName(row.provider), row.cwd].filter(Boolean).join(' · '))}</div>
    <label for="rename-input">${project ? '项目名称' : '对话名称'}</label>
    <input id="rename-input" maxlength="200" autocomplete="off" spellcheck="false" aria-describedby="rename-note rename-error" />
    <div id="rename-note">${esc(note)}</div>
    ${project ? `<label class="rename-sync"><input type="checkbox" id="rename-sync">同时修改 Codex 项目名（仅限单目录项目）</label>` : ''}
    <div id="rename-error" role="alert"></div>
    <div class="rename-actions">
      ${project && row.projectName ? '<button type="button" id="rename-reset" class="ghost" title="只清除 AIOmne 的项目别名">恢复目录名</button>' : ''}
      <button type="button" id="rename-cancel" class="ghost">取消</button>
      <button type="submit" id="rename-save" class="ghost primary">保存</button>
    </div>
  </form>`;
  const input = dialog.querySelector<HTMLInputElement>('#rename-input')!;
  const sync = dialog.querySelector<HTMLInputElement>('#rename-sync');
  const reset = dialog.querySelector<HTMLButtonElement>('#rename-reset');
  const submit = dialog.querySelector<HTMLButtonElement>('#rename-save')!;
  const cancel = dialog.querySelector<HTMLButtonElement>('#rename-cancel')!;
  const error = dialog.querySelector<HTMLElement>('#rename-error')!;
  input.value = original;
  let busy = false;
  const update = () => {
    const name = input.value.trim();
    submit.disabled = busy || !name || name.length > 200 || (name === original && !sync?.checked);
    submit.textContent = busy ? '保存中…' : '保存';
    input.disabled = cancel.disabled = busy;
    if (sync) sync.disabled = busy;
    if (reset) reset.disabled = busy || Boolean(sync?.checked);
  };
  const send = async (name: string) => {
    if (busy) return;
    busy = true;
    error.textContent = '';
    update();
    try {
      const result = await saveName(kind, row, name, Boolean(sync?.checked), save);
      if (!dialog.isConnected) return;
      dialog.close();
      saved(result.change, result.message);
    } catch (e) {
      if (!dialog.isConnected) return;
      const reason = e instanceof Error ? e.message : '请稍后重试';
      if (project && /nothing to update|unsupported op/i.test(reason)) {
        error.textContent = '此机器的 AIOmne 服务尚不支持项目改名，请更新该机器上的服务。';
      } else if (project && /Codex project was renamed/i.test(reason)) {
        error.textContent = 'Codex 已改名，AIOmne 保存失败。请取消勾选同步后重试。';
      } else if (project && sync?.checked && /unsupported|unavailable|method not found/i.test(reason)) {
        error.textContent = '当前 Codex 无法同步项目名。取消勾选后可仅在 AIOmne 中改名。';
      } else {
        error.textContent = '保存失败。' + reason;
      }
      busy = false;
      update();
      input.focus();
    }
  };
  let composing = false;
  input.addEventListener('compositionstart', () => { composing = true; });
  input.addEventListener('compositionend', () => { composing = false; update(); });
  dialog.querySelector('form')!.onsubmit = event => {
    event.preventDefault();
    if (!composing && !submit.disabled) void send(input.value.trim());
  };
  dialog.oncancel = event => { if (busy) event.preventDefault(); };
  dialog.onclose = () => dialog.remove();
  cancel.onclick = () => dialog.close();
  if (reset) reset.onclick = () => void send('');
  if (sync) sync.onchange = update;
  input.oninput = update;
  update();
  document.body.append(dialog);
  dialog.showModal();
  input.focus();
  input.select();
}
