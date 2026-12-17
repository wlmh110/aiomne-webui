import type { AiCodexApprovalAlert } from '@aiomne/protocol';

interface Machine { id: string; name: string }
interface InboxHost {
  list(machine: string): Promise<{ alerts: AiCodexApprovalAlert[] }>;
  open(machine: string, thread: string): void;
  render(items: Reminder[]): void;
  notify?(open: () => void): void;
}
export interface Reminder extends AiCodexApprovalAlert {
  machine: Machine;
  open(): void;
}

/** Observe requests on every connected computer, even outside the AI tab.
 * No history scans or subscriptions to individual conversations. */
export class CodexInbox {
  private targets: Machine[] = [];
  private latest = new Map<string, Reminder[]>();
  private timer?: ReturnType<typeof setTimeout>;
  private generation = 0;
  private running = false;
  constructor(private readonly host: InboxHost) {}

  connect(machines: Machine[]): void {
    this.generation++;
    this.running = false;
    clearTimeout(this.timer);
    this.targets = machines;
    for (const id of this.latest.keys()) if (!machines.some(m => m.id === id)) this.latest.delete(id);
    this.paint();
    void this.refresh();
  }

  paint(): void {
    this.host.render(this.targets.flatMap(m => this.latest.get(m.id) ?? []));
  }

  async refresh(): Promise<void> {
    if (!this.targets.length || this.running) return;
    this.running = true;
    clearTimeout(this.timer);
    const ticket = this.generation;
    await Promise.all(this.targets.map(async machine => {
      try {
        const { alerts } = await this.host.list(machine.id);
        if (ticket !== this.generation) return;
        const previous = this.latest.get(machine.id) ?? [];
        const next: Reminder[] = [];
        for (const item of alerts) {
          if (typeof item.id !== 'string' || !item.id || !item.key || !(item.count > 0)) continue;
          if (next.some(a => a.id === item.id)) continue;
          // A status flag can precede the actual request. Keep that notification
          // clickable only for the lifetime of the uninterrupted wait.
          const prior = previous.find(p => p.id === item.id && (p.key === item.key || p.notice || item.notice));
          const open: () => void = prior?.open ?? (() => {
            if (this.latest.get(machine.id)?.some(a => a.open === open)) {
              this.host.open(machine.id, item.id);
            }
          });
          next.push({ ...item, machine, open });
        }
        this.latest.set(machine.id, next);
        this.paint();
        const fresh = next.find(a => !previous.some(p => p.open === a.open));
        if (fresh) this.host.notify?.(fresh.open);
      } catch {
        // A disconnected host cannot vouch for an old approval.
        if (ticket === this.generation) {
          this.latest.delete(machine.id);
          this.paint();
        }
      }
    }));
    if (ticket !== this.generation) return;
    this.running = false;
    this.timer = setTimeout(() => void this.refresh(), 4000);
  }
}

export function renderReminders(items: Reminder[]): void {
  const container = document.getElementById('codex-inbox');
  if (!container) return;
  const key = JSON.stringify(items.map(a => [a.machine.id, a.machine.name, a.id, a.title, a.key, a.count, a.notice]));
  if (container.dataset.items === key) return;
  container.dataset.items = key;
  container.hidden = items.length === 0;
  container.replaceChildren(...items.map(item => {
    const button = document.createElement('button');
    button.type = 'button';
    const label = document.createElement('strong');
    label.textContent = item.notice ? '请在原端审批' : '待人工审批' + (item.count > 1 ? ' × ' + item.count : '');
    const title = document.createElement('span');
    title.textContent = item.machine.name + ' · ' + (item.title || 'Codex 会话');
    const link = document.createElement('b');
    link.textContent = '查看 ›';
    button.append(label, title, link);
    button.addEventListener('click', item.open);
    return button;
  }));
}
