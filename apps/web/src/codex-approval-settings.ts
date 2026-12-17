import type { AiCodexApprovalMode, AiCodexApprovalSettings } from '@aiomne/protocol';
import { esc } from './ai-format.js';

const fields = {
  approvalPolicy: '审批策略', approvalsReviewer: '审批人', sandboxMode: '沙箱', permissionPreset: '权限预设',
} as const;
const keys = Object.keys(fields) as Array<keyof AiCodexApprovalSettings>;

/** Copy just the reported fields. No implied "manual" default on older clients. */
export function approvalSettings(control?: AiCodexApprovalSettings): AiCodexApprovalSettings {
  const result: AiCodexApprovalSettings = {};
  for (const key of keys) {
    const value = control?.[key];
    if (typeof value === 'string' && value.trim()) result[key] = value.trim();
  }
  return result;
}

export function sameSettings(a: AiCodexApprovalSettings, b: AiCodexApprovalSettings): boolean {
  return keys.every(key => a[key] === b[key]);
}

export function approvalMode(s: AiCodexApprovalSettings): { mode?: AiCodexApprovalMode; label: string } {
  const policy = s.approvalPolicy;
  if (policy === 'never') {
    const sandbox = s.sandboxMode || s.permissionPreset;
    if (sandbox === 'danger-full-access' || sandbox === 'dangerFullAccess' || sandbox === 'disabled' ||
        sandbox === 'full' || sandbox === ':full') {
      return { mode: 'full', label: '完全访问' };
    }
    return { mode: 'never', label: '不请求审批' };
  }
  if (policy === 'granular') return { label: '细分审批' };
  if (!policy || policy === 'on-request' || policy === 'ask') {
    if (s.approvalsReviewer === 'auto_review' || s.approvalsReviewer === 'guardian_subagent') {
      return { mode: 'auto', label: '自动审批' };
    }
    if (s.approvalsReviewer === 'user') return { mode: 'manual', label: '人工审批' };
    if (policy) return { label: '按需审批' };
  }
  return { label: policy ? '自定义审批' : '审批未知' };
}

const choices: Record<AiCodexApprovalMode, [string, string]> = {
  manual: ['人工审批', '遇到审批请求时，由你决定。'],
  auto: ['自动审批', '由 Codex 审核。仍需你决定的请求会单独提醒。'],
  never: ['不请求审批', '按沙箱权限执行，超出权限的操作可能会直接失败。'],
  full: ['完全访问', '关闭沙箱限制，不再请求审批。可修改工作区外的文件并访问网络。'],
};
const modes = Object.keys(choices) as AiCodexApprovalMode[];
const warnings = {
  full: '我了解风险，允许 Codex 在本机完全访问且无需审批。',
  never: '我确认不再请求审批，接受超出权限的操作可能失败。',
};

export function approvalEditorHtml(settings: AiCodexApprovalSettings, title: string): string {
  const current = approvalMode(settings);
  const scope = settings.sandboxMode === 'workspace-write' ? '工作区写入' :
    settings.sandboxMode === 'read-only' ? '只读' : settings.sandboxMode === 'managed' ? '受管理的沙箱' :
    settings.sandboxMode === 'danger-full-access' ? '无沙箱限制' : settings.sandboxMode || settings.permissionPreset;
  return `<h2 id="codex-settings-title">Codex 会话审批</h2>
    <p class="truncate" title="${esc(title)}">${esc(title)}</p>
    <details class="codex-current" ${current.mode ? '' : 'open'}>
      <summary>当前设置 · ${current.label}${current.mode === 'full' ? '' : ' · ' + esc(scope || '权限未知')}</summary>
      <dl>${keys.map(key => `<dt>${fields[key]}</dt><dd>${esc(settings[key] || '未报告')}</dd>`).join('')}</dl>
    </details>
    <p>从本会话的下一轮起生效，不会处理当前待审批请求。切换审批人会保留原生权限，退出完全访问时恢复工作区写入限制。</p>
    <fieldset aria-label="选择审批模式">${modes.map(mode => `<label>
      <input type="radio" name="codex-mode" value="${mode}"${mode === current.mode ? ' checked' : ''}>
      <span><strong>${choices[mode][0]}</strong><small>${choices[mode][1]}</small></span>
    </label>`).join('')}</fieldset>
    <label class="codex-confirm" hidden><input type="checkbox"><span></span></label>
    <div class="codex-settings-error" role="alert"></div>
    <div class="ai-queue-edit-actions">
      <button type="button" class="ghost" data-close>关闭</button>
      <button type="button" class="ghost primary" data-save disabled>保存</button>
    </div>`;
}

/** Keep input, including the explicit risk confirmation, outside the polled pane. */
export function showApprovalEditor(settings: AiCodexApprovalSettings, title: string, check: () => string,
  save: (mode: AiCodexApprovalMode) => Promise<string>, closed: () => void) {
  const dialog = document.createElement('dialog');
  dialog.id = 'ai-codex-settings';
  dialog.setAttribute('aria-labelledby', 'codex-settings-title');
  dialog.innerHTML = approvalEditorHtml(settings, title);
  const fieldset = dialog.querySelector('fieldset')!;
  const warning = dialog.querySelector<HTMLElement>('.codex-confirm')!;
  const confirm = warning.querySelector('input')!;
  const error = dialog.querySelector<HTMLElement>('.codex-settings-error')!;
  const cancel = dialog.querySelector<HTMLButtonElement>('[data-close]')!;
  const submit = dialog.querySelector<HTMLButtonElement>('[data-save]')!;
  const current = approvalMode(settings).mode;
  let selected = current;
  let failure = '';
  let busy = false;
  const sync = () => {
    const invalid = busy ? '' : check();
    const risk = selected !== current && (selected === 'never' || selected === 'full') ? warnings[selected] : '';
    warning.hidden = !risk;
    warning.querySelector('span')!.textContent = risk;
    fieldset.disabled = busy || !!invalid;
    if (invalid) confirm.checked = false;
    confirm.disabled = fieldset.disabled;
    error.textContent = invalid || failure;
    submit.disabled = fieldset.disabled || !selected || selected === current || (!!risk && !confirm.checked);
    submit.textContent = busy ? '保存中…' : '保存';
    cancel.disabled = busy;
  };
  const close = () => {
    if (!dialog.isConnected) return;
    dialog.close();
    dialog.remove();
    closed();
  };
  dialog.onkeydown = event => event.stopPropagation();
  dialog.oncancel = event => { event.preventDefault(); if (!busy) close(); };
  cancel.onclick = close;
  fieldset.onchange = () => {
    const value = fieldset.querySelector<HTMLInputElement>('input:checked')?.value;
    selected = modes.find(mode => mode === value);
    confirm.checked = false;
    failure = '';
    sync();
  };
  confirm.onchange = sync;
  submit.onclick = async () => {
    sync();
    if (!selected || submit.disabled) return;
    busy = true;
    failure = '';
    sync();
    try {
      failure = await save(selected);
    } catch (cause) {
      failure = cause instanceof Error && cause.message || '保存失败，请刷新后重试。';
    }
    if (!dialog.isConnected) return;
    if (!failure) return close();
    busy = confirm.checked = false;
    sync();
  };
  sync();
  document.body.append(dialog);
  dialog.showModal();
  return { close, sync };
}
