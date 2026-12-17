import { icon } from './icons.js';
import { canCaptureVoice, startVoiceCapture } from './voice-capture.js';

type FieldId = 'ai-draft' | 'ai-new-text' | 'ai-question-text';
type VoiceTarget = { machine: string; transcribe(pcmBase64: string): Promise<string> };
type VoiceStatus = (text: string, error?: boolean, permissions?: boolean) => void;
const label = 'Codex 听写';
const mic = `${icon('mic', 18)}<span>${label}</span>`;
const notice = '点「完成」后，录音才会加密传至所选电脑，再由电脑提交给 Codex 云端听写。结果仅填入草稿。';

function microphoneHelp(): string {
  const browser = window.navigator as Navigator & { standalone?: boolean };
  const ios = /iPhone|iPad|iPod/.test(browser.userAgent) ||
    (browser.platform === 'MacIntel' && browser.maxTouchPoints > 1) || browser.standalone === true;
  const instructions = ios
    ? '用 Safari 打开本站，点地址栏旁的页面菜单，在「网站设置」中将「麦克风」设为「允许」。部分版本要先点「…」。'
      + (browser.standalone ? '主屏幕 App 可能单独询问，可直接在 Safari 中使用。' : '')
    : '点地址栏旁的网站设置，将本站的麦克风权限设为「允许」。浏览器也可能只提供临时授权。';
  return `<details class="voice-help"><summary>每次都要授权？</summary><div>${instructions}</div></details>`;
}

export function voiceField(id: FieldId, textarea: string, disabled: boolean, available: boolean): string {
  if (!available || !canCaptureVoice()) return textarea;
  return `<div class="voice-field">
    <div class="voice-editor">${textarea}
      <button hidden type="button" class="ghost voice-mic" id="${id}-mic" data-voice-for="${id}" aria-controls="${id}"
        title="${notice}" aria-label="${label}。${notice}" aria-pressed="false" ${disabled ? 'disabled' : ''}>${mic}</button>
    </div>
    <div class="voice-notice" hidden>
      <div class="voice-feedback">
        <div class="voice-progress" hidden aria-hidden="true">
          <span data-voice-time></span><span class="voice-meter"><i data-voice-level></i></span>
        </div>
        <span data-voice-status role="status" aria-live="polite"></span>
        ${microphoneHelp()}
      </div>
      <button type="button" class="ghost" data-voice-cancel>取消</button>
    </div>
  </div>`;
}

function insertAtSelection({ value, selectionStart, selectionEnd }: HTMLTextAreaElement): Dictation['insert'] {
  return (input, text) => {
    // Manual edits during dictation take precedence over a stale selection.
    const changed = input.value !== value;
    input.setRangeText(text, changed ? input.selectionStart : selectionStart,
      changed ? input.selectionEnd : selectionEnd, 'end');
    input.dispatchEvent(new Event('input', { bubbles: true }));
  };
}

function failureReason(error: unknown): string {
  if (!(error instanceof Error)) return '转写失败。';
  const code = (error as Error & { code?: string }).code;
  if (code === 'TIMEOUT' || /timed? ?out/i.test(error.message)) return '转写超时。';
  if (/not connected|network error|failed to fetch|socket closed/i.test(error.message)) return '暂时无法连接听写服务。';
  return error.message.trim() || '转写失败。';
}

function watchCancellation(cancel: () => void): () => void {
  const visibility = () => { if (document.hidden) cancel(); };
  const keydown = (e: KeyboardEvent) => { if (e.key === 'Escape') cancel(); };
  document.addEventListener('visibilitychange', visibility);
  window.addEventListener('pagehide', cancel);
  window.addEventListener('keydown', keydown);
  return () => {
    document.removeEventListener('visibilitychange', visibility);
    window.removeEventListener('pagehide', cancel);
    window.removeEventListener('keydown', keydown);
  };
}

type VoiceView = {
  button: HTMLButtonElement;
  bar: HTMLElement;
  cancel: HTMLButtonElement;
  progress: HTMLElement;
  clock: HTMLElement;
  meter: HTMLElement;
  show: VoiceStatus;
};

type Dictation = {
  input: HTMLTextAreaElement;
  machine: string;
  scope: string;
  insert: (input: HTMLTextAreaElement, text: string) => void;
  capture: ReturnType<typeof startVoiceCapture>;
  unwatch: () => void;
  stop(): void;
  // Only the current page owns the clip. No audio goes in drafts or storage.
  audio: string;
  offline: boolean;
  failure: string;
  attempt?: object;
};

/** The host supplies a Codex target only for an eligible encrypted connection. */
export class VoiceInput {
  private active?: Dictation;
  private readonly fields = new WeakMap<HTMLTextAreaElement, VoiceView>();

  constructor(private readonly target?: () => VoiceTarget | undefined,
    private readonly scope: (field: string) => string = id => id) {}

  private currentTarget(): VoiceTarget | undefined {
    if (!canCaptureVoice()) return;
    const peer = this.target?.();
    if (typeof peer?.machine === 'string' && peer.machine.trim() && typeof peer.transcribe === 'function') return peer;
  }

  get available(): boolean { return !!this.currentTarget(); }
  get dictatingDraft(): boolean { return this.active?.input.id === 'ai-draft'; }
  get reconnectingNewTask(): boolean { return !!this.active?.offline && this.active.input.id === 'ai-new-text'; }

  cancel(): void {
    const session = this.active;
    if (!session) return;
    this.active = undefined;
    session.unwatch();
    session.capture.cancel();
    session.audio = '';
    session.attempt = undefined;
    const view = this.fields.get(session.input);
    if (view) {
      view.progress.hidden = true;
      this.action(session, '', '', label + '。' + notice);
      view.show('');
    }
  }

  /** Only an explicit Finish or Retry may upload audio. */
  stopBeforeSubmit(): boolean {
    if (!this.active) return false;
    this.active.stop();
    return true;
  }

  /** A dropped socket may leave its RPC pending for another minute. Retire
   * that attempt immediately and never replay it on reconnect. */
  disconnect(): void {
    const session = this.active;
    if (!session || session.offline) return;
    session.stop();
    if (!session.audio) return;
    if (session.attempt) session.failure = '上次转写因连接中断未收到结果。';
    session.attempt = undefined;
    session.offline = true;
    this.paintClip(session);
  }

  private matches(session: Dictation, target: VoiceTarget | undefined): boolean {
    return target?.machine === session.machine && session.scope === this.scope(session.input.id);
  }

  private current(session: Dictation): boolean {
    if (session !== this.active || session.offline) return false;
    const { input } = session;
    if (input.isConnected && !input.disabled && !document.hidden && this.matches(session, this.currentTarget())) return true;
    this.cancel();
    this.sync(input);
    return false;
  }

  sync(input: HTMLTextAreaElement): void {
    const field = this.fields.get(input);
    if (!field) return;
    const session = this.active;
    const peer = this.currentTarget();
    if (session?.input === input) {
      if (session.offline && !peer) return;
      if (!input.isConnected || input.disabled || !this.matches(session, peer)) this.cancel();
      else if (session.offline) {
        session.offline = false;
        this.paintClip(session);
      }
    }
    field.button.hidden = !peer;
    field.button.disabled = !peer || input.disabled || (this.active?.input === input && !!this.active.attempt);
    if (!peer) field.bar.hidden = true;
  }

  bind(container: HTMLElement | null): void {
    if (!container) return;
    for (const field of container.querySelectorAll<HTMLElement>('.voice-field')) {
      const button = field.querySelector<HTMLButtonElement>('[data-voice-for]')!;
      const input = field.querySelector('textarea')!;
      const bar = field.querySelector<HTMLElement>('.voice-notice')!;
      const status = field.querySelector<HTMLElement>('[data-voice-status]')!;
      const cancel = field.querySelector<HTMLButtonElement>('[data-voice-cancel]')!;
      const help = field.querySelector<HTMLDetailsElement>('.voice-help');
      const show: VoiceStatus = (text, error = false, permissions = false) => {
        if (help) {
          help.hidden = !permissions;
          if (!permissions) help.open = false;
        }
        status.textContent = text;
        bar.hidden = !text;
        bar.classList.toggle('voice-error', error);
        cancel.textContent = error ? '关闭' : '取消';
      };
      button.onclick = () => {
        if (input.disabled || !input.isConnected || document.hidden || button.disabled) return;
        const target = this.currentTarget();
        if (!target) return this.sync(input);
        if (this.active?.input === input) {
          void this.finish(this.active, target);
          return;
        }
        this.cancel();
        this.record(target, input);
      };
      cancel.onclick = () => {
        if (this.active?.input === input) this.cancel();
        else bar.hidden = true;
      };
      this.fields.set(input, { button, bar, cancel, show,
        progress: field.querySelector<HTMLElement>('.voice-progress')!,
        clock: field.querySelector<HTMLElement>('[data-voice-time]')!,
        meter: field.querySelector<HTMLElement>('[data-voice-level]')!,
      });
      // The shell replaces all textareas on reconnect. Bind a stopped clip
      // only to its original machine, thread and exact question or draft.
      const session = this.active;
      if (session?.audio && !session.input.isConnected && session.input.id === input.id &&
          this.matches(session, this.currentTarget())) {
        session.input = input;
        session.offline = false;
        this.paintClip(session);
      }
      this.sync(input);
    }
    if (this.active && !this.active.input.isConnected && !(this.active.offline && !this.currentTarget())) this.cancel();
  }

  private action(session: Dictation, text: string, glyph: string, title: string): void {
    const { button } = this.fields.get(session.input)!;
    button.innerHTML = text ? `${icon(glyph, 16)}<span>${text}</span>` : mic;
    button.setAttribute('aria-pressed', String(!!text));
    button.setAttribute('data-voice-action', glyph);
    button.setAttribute('aria-label', title);
    button.title = text ? title : notice;
    button.disabled = session.input.disabled || !!(session.attempt || session.offline);
  }

  private paintClip(session: Dictation): void {
    const { input, machine, offline, failure } = session;
    const { progress, show, cancel } = this.fields.get(input)!;
    progress.hidden = true;
    if (session.attempt) {
      this.action(session, '听写中', 'clock', 'Codex 云端听写中');
      const next = input.id === 'ai-draft' ? '请手动发送或排队' : '请手动提交';
      show(`「${machine}」正在请求 Codex 云端听写。结果仅填入草稿，${next}。`);
      return;
    }
    if (failure) {
      this.action(session, '重新转写', 'refresh', `使用原录音通过「${machine}」重新转写（Codex 听写）`);
    } else {
      this.action(session, '完成', 'complete', '完成录音并提交给 Codex 云端听写');
    }
    if (offline) {
      show(`连接中断，录音暂留本页。重连后可点「${failure ? '重新转写' : '完成'}」。`, true);
    } else if (failure) {
      show(`${failure} 录音暂留本页，点「重新转写」即可重发原录音，无需重录。`, true);
    } else {
      show('录音已停止。' + this.instruction(machine));
    }
    cancel.textContent = '丢弃';
  }

  private stop(session: Dictation): void {
    if (session.audio || !this.current(session)) return;
    try {
      session.audio = session.capture.stop();
      this.paintClip(session);
    } catch (error) {
      this.failCapture(session, error instanceof Error ? error.message : '无法读取录音，请重试。');
    }
  }

  private async finish(session: Dictation, target: VoiceTarget): Promise<void> {
    if (session.attempt || !this.current(session)) return;
    session.stop();
    if (!session.audio || !this.matches(session, target)) return;
    const attempt = session.attempt = {};
    this.paintClip(session);
    try {
      const text = (await target.transcribe(session.audio)).trim();
      if (session.attempt !== attempt || !this.current(session)) return;
      if (!text) throw new Error('没有识别到文字。');
      this.cancel();
      session.insert(session.input, text);
    } catch (error) {
      if (session.attempt !== attempt || !this.current(session)) return;
      session.attempt = undefined;
      session.failure = failureReason(error);
      this.paintClip(session);
    }
  }

  private instruction(machine: string): string {
    return `点「完成」后，录音才会加密传至「${machine}」，再由电脑提交给 Codex 云端听写。`;
  }

  private failCapture(session: Dictation, message: string): void {
    if (!this.current(session)) return;
    this.cancel();
    this.fields.get(session.input)!.show(message, true, true);
  }

  private record(target: VoiceTarget, input: HTMLTextAreaElement): void {
    const { progress, show, clock, meter } = this.fields.get(input)!;
    const instruction = this.instruction(target.machine);
    const session: Dictation = {
      input, machine: target.machine, scope: this.scope(input.id), insert: insertAtSelection(input),
      audio: '', offline: false, failure: '', stop: () => this.stop(session),
      unwatch: watchCancellation(() => this.cancel()),
      capture: startVoiceCapture({
        onLevel: (seconds, level) => {
          if (!this.current(session)) return;
          if (progress.hidden) {
            progress.hidden = false;
            show('录音中。' + instruction, false, true);
          }
          const elapsed = Math.floor(seconds);
          clock.textContent = `${Math.floor(elapsed / 60)}:${String(elapsed % 60).padStart(2, '0')}`;
          meter.style.transform = `scaleX(${level})`;
        },
        onLimit: () => session.stop(),
        onError: message => this.failCapture(session, message),
      }),
    };
    this.active = session;
    this.action(session, '完成', 'stop', instruction);
    show('正在启动麦克风。' + instruction, false, true);
  }
}
