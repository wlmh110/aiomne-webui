import { dshModelRoute, type AiModelOption } from '@aiomne/protocol';
import { esc } from './ai-format.js';

export type ModelChoice = { model?: string; effort?: string };
export type ModelTarget = 'session' | 'message' | 'new';

const validModel = /^(?!-)[A-Za-z0-9._:@/-]{1,128}$/;
const efforts: Record<string, string> = {
  none: '关闭', minimal: '最低', low: '低', medium: '中', high: '高',
  xhigh: '极高', max: '最大', ultra: 'Ultra', persistent: '持续',
};
const custom = '#custom';

export function modelOptions(list: AiModelOption[], current?: string, dsh = false) {
  const options = new Map<string, AiModelOption>();
  for (const m of list) {
    if (typeof m?.id !== 'string' || options.has(m.id)) continue;
    if (dsh) {
      const route = dshModelRoute(m.id);
      if (!route) continue;
      const levels = Array.isArray(m.efforts) ? m.efforts.filter(e =>
        typeof e === 'string' && e.trim() === e && e.length > 0 && e.length <= 80 && !/[\x00-\x1f\x7f]/.test(e)) : [];
      options.set(m.id, {
        id: m.id, name: typeof m.name === 'string' && m.name || route.provider + ' · ' + route.model,
        isDefault: m.isDefault, isCurrent: m.isCurrent, efforts: [...new Set(levels)],
        effortNames: m.effortNames, defaultEffort: m.defaultEffort,
      });
      continue;
    }
    if (!validModel.test(m.id)) continue;
    const levels = Array.isArray(m.efforts) ? m.efforts.filter(e => Object.hasOwn(efforts, e)) : undefined;
    options.set(m.id, { id: m.id, name: typeof m.name === 'string' && m.name || m.id,
      isDefault: m.isDefault, efforts: levels, defaultEffort: m.defaultEffort });
  }
  if (!dsh && current && validModel.test(current) && !options.has(current)) options.set(current, { id: current, name: current });
  return options;
}

export function modelLabel(choice: ModelChoice, fallback = '跟随客户端'): string {
  const route = dshModelRoute(choice.model);
  const label = route ? route.provider + ' · ' + route.model : choice.model || fallback;
  const level = choice.effort && (Object.hasOwn(efforts, choice.effort) ? efforts[choice.effort] : choice.effort);
  return [label, level].filter(Boolean).join(' · ');
}

interface Picker {
  provider: string;
  creating: boolean;
  title: string;
  current: ModelChoice;
  draft: ModelChoice;
  canSave: boolean;
  canQueue: boolean;
  load?: () => Promise<AiModelOption[]>;
  check(): string;
  apply(choice: ModelChoice, target: ModelTarget): Promise<string>;
  closed(): void;
}

/** The picker owns its inputs while the conversation underneath keeps streaming. */
export function showModelPicker(opts: Picker) {
  const dialog = document.createElement('dialog');
  dialog.id = 'ai-model-picker';
  dialog.setAttribute('aria-labelledby', 'ai-model-title');
  const staged = opts.draft.model || opts.draft.effort;
  const initial = staged ? opts.draft : opts.current;
  const dsh = opts.provider === 'dsh';
  const primary = opts.creating ? '确定' : opts.canSave ? '保存到会话' : '随消息提交';
  const note = opts.creating ? '第一条消息将使用所选模型。' :
    dsh ? '只修改当前会话。DSH 从下一次模型调用起使用新设置。' :
    (opts.canSave ? '保存后从下一轮生效。' : '这台电脑暂不支持直接保存会话设置。') +
    '随消息提交会在下次' + (opts.canQueue ? '发送或排队' : '直接发送') + '时使用所选模型。引导沿用当前轮的模型。';
  dialog.innerHTML = `<h2 id="ai-model-title">${opts.creating ? '新会话模型' : '切换会话模型'}</h2>
    <p class="truncate">${esc(opts.title)}</p>
    ${!opts.creating ? `<p>当前模型 · ${esc(modelLabel(opts.current, '客户端未报告'))}</p>` : ''}
    <div class="model-read" role="status"><span></span><button type="button" class="ghost sm" data-retry hidden>重试</button></div>
    <label>模型<select id="ai-opt-model"></select></label>
    <label hidden data-custom>模型 ID<input maxlength="128" type="text" autocomplete="off" autocapitalize="none" spellcheck="false" placeholder="输入完整模型 ID"></label>
    <label data-level>推理强度<select id="ai-opt-effort"></select></label>
    <p>${note}</p>
    <div class="codex-settings-error" role="alert"></div>
    <div class="ai-queue-edit-actions">
      <button type="button" class="ghost" data-close>取消</button>
      ${opts.canSave && !dsh && !opts.creating ? '<button type="button" class="ghost" data-message>随消息提交</button>' : ''}
      <button type="button" class="ghost primary" data-save>${primary}</button>
    </div>`;
  const elem = <E extends HTMLElement>(selector: string) => dialog.querySelector<E>(selector)!;
  const model = elem<HTMLSelectElement>('#ai-opt-model');
  const level = elem<HTMLSelectElement>('#ai-opt-effort');
  const input = elem<HTMLInputElement>('input');
  const customRow = elem('[data-custom]');
  const status = elem('.model-read span');
  const retry = elem<HTMLButtonElement>('[data-retry]');
  const save = elem<HTMLButtonElement>('[data-save]');
  const message = dsh ? null : dialog.querySelector<HTMLButtonElement>('[data-message]');
  const cancel = elem<HTMLButtonElement>('[data-close]');
  const error = elem('[role=alert]');
  let options = modelOptions([], opts.current.model, dsh);
  let loading = false, busy = false, failure = '';
  const close = () => {
    if (!dialog.isConnected) return;
    dialog.close();
    dialog.remove();
    opts.closed();
  };
  const value = () => model.value === custom ? input.value.trim() : model.value;
  const sync = () => {
    const invalid = opts.check();
    const blocked = busy || loading || !!invalid;
    const missing = dsh ? (!options.has(model.value) && !(opts.creating && !model.value && options.size))
      : model.value === custom && !validModel.test(value());
    for (const field of [model, input, level, retry]) field.disabled = blocked;
    cancel.disabled = busy;
    error.textContent = invalid || failure || (missing && input.value ? '请输入有效的模型 ID。' : '');
    save.disabled = blocked || missing || (opts.canSave && !opts.creating && !value());
    if (message) message.disabled = blocked || missing || !value();
  };
  const paintLevels = (preferred?: string) => {
    const m = options.get(model.value);
    const levels = m?.efforts ?? (dsh ? [] : ['minimal', 'low', 'medium', 'high', 'xhigh']);
    elem('[data-level]').hidden = dsh && levels.length === 0;
    const fallback = m?.defaultEffort && levels.includes(m.defaultEffort) ? m.defaultEffort : '';
    level.replaceChildren(new Option('跟随客户端', ''));
    for (const id of levels) {
      const name = m?.effortNames?.[id];
      const label = typeof name === 'string' && name || (Object.hasOwn(efforts, id) ? efforts[id] : id);
      level.append(new Option(label + (id === fallback ? '（推荐）' : ''), id));
    }
    level.value = preferred && levels.includes(preferred) ? preferred : fallback;
    customRow.hidden = dsh || model.value !== custom;
    sync();
  };
  const load = async () => {
    const selected = model.options.length ? { model: value(), effort: level.value } : initial;
    retry.hidden = true;
    loading = true;
    failure = '';
    status.textContent = opts.load ? '正在获取这台电脑的模型…' : '此版本不提供模型列表，可手动输入模型 ID。';
    sync();
    let rows: AiModelOption[] = [];
    if (opts.load) {
      try {
        rows = await opts.load();
        status.textContent = rows.length ? '' : '客户端没有返回可选模型，可手动输入模型 ID。';
      } catch {
        status.textContent = '获取模型失败，可重试或手动输入模型 ID。';
        retry.hidden = false;
      }
    }
    if (!dialog.isConnected) return;
    options = modelOptions(rows, opts.current.model, dsh);
    if (dsh && !options.size) {
      status.textContent = '未获取到可选模型。请在这台电脑上打开 DSH，检查模型配置后重试。';
      retry.hidden = false;
    }
    model.replaceChildren();
    const active = dsh ? [...options.values()].find(m => m.isCurrent)?.id || opts.current.model : opts.current.model;
    const id = (dsh && !opts.creating ? active : selected.model) || active || '';
    if (opts.creating) model.append(new Option('跟随客户端', ''));
    else if (dsh && !options.has(id)) model.append(new Option('请选择模型', ''));
    else if (!dsh && !active) model.append(new Option('跟随客户端', ''));
    for (const m of options.values()) {
      const suffix = m.id === active ? '（当前）' : m.isDefault ? '（默认）' : '';
      model.append(new Option(m.name + suffix, m.id));
    }
    if (!dsh) model.append(new Option('手动输入模型 ID…', custom));
    model.value = id && !options.has(id) ? (dsh ? '' : custom) : id;
    if (model.value === custom) input.value = id;
    loading = false;
    paintLevels(selected.effort ?? '');
    if (!selected.effort) level.value = '';
  };
  const submit = async (target: ModelTarget) => {
    sync();
    if ((target === 'message' && message ? message : save).disabled) return;
    busy = true;
    failure = '';
    save.textContent = target === 'session' ? '保存中…' : primary;
    sync();
    try {
      failure = await opts.apply({ ...(value() && { model: value() }), ...(level.value && { effort: level.value }) }, target);
    } catch (e) { failure = e instanceof Error ? e.message : '未能确认模型设置，请刷新会话后核对。'; }
    if (!dialog.isConnected) return;
    if (!failure) return close();
    busy = false;
    save.textContent = primary;
    sync();
  };
  dialog.onkeydown = e => e.stopPropagation();
  dialog.oncancel = e => { e.preventDefault(); if (!busy) close(); };
  cancel.onclick = close;
  retry.onclick = () => void load();
  model.onchange = () => { failure = ''; paintLevels(); if (model.value === custom) input.focus(); };
  input.oninput = level.onchange = () => { failure = ''; sync(); };
  save.onclick = () => void submit(opts.creating ? 'new' : opts.canSave ? 'session' : 'message');
  if (message) message.onclick = () => void submit('message');
  document.body.append(dialog);
  dialog.showModal();
  void load();
  return { close, sync };
}
