import type { AiSessionsData } from '@aiomne/protocol';
import { clientName, esc, fmtNum } from './ai-format.js';
import { approvalMode } from './codex-approval-settings.js';
import { fmtAgo, fmtClock, providerBadge } from './ai-explorer.js';
import { icon } from './icons.js';
import { applyName, renameButton, renameFromList, type NameChange, type RenameAction } from './rename.js';
import { CodexQuotaStore, ModelUsageStore, currentLimits, quotaHtml, quotaSources, usageHtml, usageKey, usageReport, type QuotaRequest, type UsageRequest, type UsageSelection } from './model-usage.js';
import { buildProjects, filterProjects, filterProjectSessions, isClientOrWebSession, isWebDshSession, projectKey, projectStatus, sessionActivityAt, sessionStatusLabel, SESSION_POLL_MS } from './project-index.js';
import type { ProjectFilter, ProjectGroup, ProjectSession } from './project-index.js';

interface Machine { id: string; name: string; caps?: unknown }
export interface ProjectCreation { machine: string; cwd?: string; provider?: string }
export interface BoardHost {
  machines(): Machine[];
  current(): string | null;
  list(id: string): Promise<AiSessionsData>;
  usage: UsageRequest;
  quota?: QuotaRequest;
  open(session: ProjectSession): void;
  create?(input: ProjectCreation): void;
  canCreateProject?(machine: string): boolean;
  rename: RenameAction;
}

const filters: [ProjectFilter, string, string][] = [
  ['all', '全部会话', 'chat'], ['active', '运行中', 'activity'], ['done', '已完成', 'complete'],
  ['idle', '空闲', 'clock'], ['stopped', '中断或失败', 'stopped'], ['pending', '待处理', 'inbox'],
];
const chunk = 60;
function pageState(filter: ProjectFilter = 'all') {
  return { filter, query: '', top: 0, limit: chunk, usageOpen: false,
    expanded: new Set<string>(), model: null as UsageSelection | null };
}

function count(group: ProjectGroup, filter: ProjectFilter): number {
  return filter === 'all' ? group.total : group[filter];
}

function updated(ms: number): string {
  const label = fmtAgo(ms);
  return `<time class="project-time" title="${esc(ms ? new Date(ms).toLocaleString('zh-CN') : '')}">${label}${ms && label !== '刚刚' ? '前' : ''}</time>`;
}

function badges({pendingApprovals, pendingQuestions, queued, waitingForWriter}: Pick<ProjectSession, 'pendingApprovals' | 'pendingQuestions' | 'queued' | 'waitingForWriter'>): string {
  return [
    pendingApprovals ? `<span class="project-flag">待审批 ${fmtNum(pendingApprovals)}</span>` : '',
    pendingQuestions ? `<span class="project-flag">待答 ${fmtNum(pendingQuestions)}</span>` : '',
    queued ? `<span class="project-flag">排队 ${fmtNum(queued)}</span>` : waitingForWriter ? '<span class="project-flag">等待桌面端</span>' : '',
  ].join('');
}

function groupRow(group: ProjectGroup, allMachines: boolean): string {
  const { name, cwd, machine, active, done, idle, stopped, total, providers } = group;
  const caption = [allMachines && machine, cwd || '无工作目录'].filter(Boolean).join(' · ');
  const segments = (['active', 'done', 'idle', 'stopped'] as const)
    .map(status => group[status] ? `<i class="pc-${status}" style="flex:${group[status]}"></i>` : '').join('');
  return `<div class="project-entry"><button type="button" class="project-row project-grid${active ? ' working' : ''}" data-project-key="${esc(group.key)}"
    data-active="${active}" data-done="${done}" data-idle="${idle}" data-total="${total}" data-stopped="${stopped}">
    <span class="project-identity">
      <span class="project-icon">${icon('folder', 20)}</span>
      <span class="project-copy"><strong class="truncate">${esc(name)}</strong>
        <span class="truncate" title="${esc(caption)}">${esc(caption)}</span></span>
    </span>
    <span class="project-providers">${providers.map(p => providerBadge(p)).join('')}${badges(group)}</span>
    <span class="project-total" title="运行中 ${active} · 已完成 ${done} · 空闲 ${idle} · 中断或失败 ${stopped}">
      <b>${fmtNum(total)}</b><small> 会话</small><span class="project-bar" aria-hidden="true">${segments}</span>
    </span>
    <span class="project-count pc-active${active ? '' : ' zero'}"><i></i>${fmtNum(active)}<small>运行中</small></span>
    <span class="project-count pc-done${done ? '' : ' zero'}">${fmtNum(done)}<small>已完成</small></span>
    ${updated(group.updatedAt)}${icon('chevron', 15)}
  </button>${renameButton('project', group.sessions[0]!)}</div>`;
}

function sessionRow(session: ProjectSession): string {
  const status = projectStatus(session);
  const label = sessionStatusLabel(status, session.lastTurnStatus);
  const title = session.title || session.id;
  const source = isWebDshSession(session) ? '网页新建' : session.origin === 'headless' ? '后台'
    : session.origin === 'unlisted' ? '未登记' : '';
  const mode = session.provider === 'codex' && session.control?.approvalPolicy && approvalMode(session.control).label;
  const info = [source, mode, session.model, session.kind === 'fork' && '分支', session.kind === 'subagent' && '子智能体']
    .filter(Boolean).join(' · ');
  return `<div class="project-entry"><button type="button" class="project-row project-session-grid" data-project-session="${esc(session.id)}"
    data-project-provider="${esc(session.provider)}" data-status="${status}">
    <span class="project-identity">
      <span class="project-icon pc-${status}">${icon(session.pinned ? 'pin' : 'chat', 18)}</span>
      <span class="project-copy"><strong class="truncate" title="${esc(title)}">${esc(title)}</strong>
        ${info ? `<span class="truncate">${esc(info)}</span>` : ''}</span>
    </span>
    <span class="project-providers">${providerBadge(session.provider)}${badges(session)}</span>
    <span class="project-status pc-${status}"><i></i>${label}</span>
    <span class="project-turns">${fmtNum(session.turns)} 轮</span>${updated(sessionActivityAt(session))}
    <span class="project-enter">进入会话 ${icon('chevron', 15)}</span>
  </button>${renameButton('session', session)}</div>`;
}

/** The overview and drill-down share a single index per machine. No transcript
 * content or control subscription is requested until a session is opened. */
export class ProjectBoard {
  private root?: HTMLElement;
  private timer?: number;
  private generation = 0;
  private machine = '';
  private scope = 'client';
  private groups: ProjectGroup[] = [];
  private index: ProjectSession[] = [];
  private overview = pageState();
  private detail = pageState();
  private key = '';
  private synced = 0;
  private loading = false;
  private warning = '';
  private markup = '';
  private fragments = new Map<string, string>();
  private readonly usage = new ModelUsageStore();
  private readonly quota = new CodexQuotaStore();
  constructor(private host: BoardHost) {}

  private get view() { return this.key ? this.detail : this.overview; }

  reset(): void {
    this.unmount();
    this.machine = '';
    this.scope = 'client';
    this.usage.clear();
    this.quota.clear();
    this.clear();
  }

  get selectedMachine(): string { return this.machine; }

  /** Return from a new session to the machine's projects, without stale search/status filters. */
  sessionCreated(machine: string, cwd?: string): void {
    if (this.machine !== '*') this.machine = machine;
    if (this.scope === 'archive') this.scope = 'client';
    this.clear();
    if (cwd) this.key = projectKey({ cwd, machineId: machine });
  }

  private creationTarget(): ProjectCreation | undefined {
    if (this.key) {
      const project = this.groups.find(g => g.key === this.key);
      if (!project?.cwd) return;
      return { machine: project.machineId, cwd: project.cwd, provider: project.providers[0] };
    }
    const machine = this.machine === '*' ? this.host.current() ?? this.host.machines()[0]?.id : this.machine;
    if (machine) return { machine };
  }

  openUsage(): void {
    if (this.view.usageOpen) return;
    this.view.usageOpen = true;
    this.paint();
  }

  home(machine: string | null): void {
    if (machine && machine !== this.machine) {
      this.machine = machine;
      this.clear();
    }
    this.key = '';
    this.overview.top = 0;
    if (this.root) this.show();
  }

  private clear(): void {
    this.key = '';
    this.overview = pageState();
    this.detail = pageState();
    this.groups = [];
    this.index = [];
    this.synced = 0;
    this.warning = '';
  }

  unmount(): void {
    if (this.root) this.view.top = this.root.scrollTop;
    this.root = undefined;
    if (this.timer !== undefined) window.clearInterval(this.timer);
    this.timer = undefined;
    this.loading = false;
    this.generation++;
  }

  mount(root: HTMLElement): void {
    this.unmount();
    this.root = root;
    this.machine ||= this.host.current() ?? '*';
    if (this.machine !== '*' && !this.host.machines().some(m => m.id === this.machine)) {
      this.machine = this.host.current() ?? '*';
      this.clear();
    }
    root.innerHTML = `<div class="project-wrap">
      <div class="project-tools">
        <div id="project-heading"></div>
        <div class="project-actions">
          <label>${icon('monitor', 16)}<select id="project-machine" aria-label="选择机器"></select></label>
          <button class="ghost" id="project-refresh" aria-label="刷新项目状态" title="刷新项目状态">${icon('refresh', 17)}</button>
        </div>
      </div>
      <div id="project-summary"></div>
      <div id="project-metrics" aria-label="按会话状态筛选"></div>
      <section class="mu-panel" aria-label="剩余额度和模型用量">
        <div class="mu-body" id="project-quota"></div>
        <div class="mu-head">
          <button type="button" id="project-usage-toggle" aria-controls="project-usage" aria-expanded="false">
            ${icon('chart', 18)}<strong>模型用量</strong><small>按客户端查看 Token 明细</small>${icon('chevron',16)}
          </button>
          <button type="button" class="ghost" id="project-usage-refresh" aria-label="刷新额度和用量" title="刷新额度和用量">${icon('refresh', 16)}</button>
        </div>
        <div id="project-usage" class="mu-body" hidden></div>
      </section>
      <div class="project-list-tools">
        <div id="project-count"></div>
        <label class="project-search">${icon('search', 16)}<input type="search" id="project-search" autocomplete="off" spellcheck="false"></label>
        <select id="project-scope" aria-label="会话范围">
          <option value="client">客户端和网页</option><option value="all">全部来源</option><option value="archive">已归档</option>
        </select>
      </div>
      <div id="project-notice" role="status"></div>
      <div id="project-results"></div>
      <div class="project-help">按各会话的最新一轮统计。待处理包含待答、排队和等待桌面端的会话，可与其他状态重叠。</div>
    </div>`;
    this.markup = '';
    this.fragments.clear();
    this.options();
    const scope = root.querySelector<HTMLSelectElement>('#project-scope')!;
    scope.value = this.scope;
    scope.onchange = () => {
      this.scope = scope.value;
      this.overview = { ...pageState(), usageOpen: this.overview.usageOpen };
      this.detail = { ...pageState(), usageOpen: this.detail.usageOpen };
      this.rebuild();
      this.show();
    };
    root.querySelector<HTMLSelectElement>('#project-machine')!.onchange = (e) => {
      this.machine = (e.target as HTMLSelectElement).value;
      const { usageOpen } = this.view;
      this.clear();
      this.overview.usageOpen = usageOpen;
      this.generation++;
      this.loading = false;
      this.show();
      void this.refresh();
    };
    root.querySelector<HTMLInputElement>('#project-search')!.oninput = (e) => {
      this.view.query = (e.target as HTMLInputElement).value;
      this.view.model = null;
      this.view.limit = chunk;
      this.paint();
    };
    root.onclick = (e) => {
      const button = (e.target as Element).closest<HTMLButtonElement>('button');
      if (!button) return;
      const { projectKey, projectFilter, projectSession, projectProvider } = button.dataset;
      if (button.dataset.rename) return renameFromList(button, this.index, this.host.rename);
      if (button.id === 'project-create') {
        const target = this.creationTarget();
        if (target) this.host.create?.(target);
      } else if (button.id === 'project-refresh') void this.refresh(true);
      else if (button.id === 'project-usage-toggle') {
        this.view.usageOpen = !this.view.usageOpen;
        this.view.model = null;
        this.paint();
      } else if (button.id === 'project-usage-refresh') {
        this.usage.clear();
        this.paint(true);
      } else if (button.dataset.usageClient) {
        const provider = button.dataset.usageClient;
        const { expanded } = this.view;
        if (!expanded.delete(provider)) expanded.add(provider);
        this.paint();
      } else if (button.dataset.usageModel || button.id === 'project-model-clear') {
        const { usageModel: name, usageProvider: provider } = button.dataset;
        const { model } = this.view;
        this.view.model = name && provider && !(model?.provider === provider && model.name === name)
          ? { provider, name } : null;
        this.view.limit = chunk;
        this.paint();
      } else if (button.id === 'project-up') {
        this.key = '';
        this.show();
      } else if (projectKey) {
        this.overview.top = root.scrollTop;
        this.key = projectKey;
        this.detail = pageState(this.overview.filter);
        this.detail.model = this.overview.model;
        if (this.detail.model) this.detail.expanded.add(this.detail.model.provider);
        this.detail.usageOpen = Boolean(this.detail.model);
        this.show();
      } else if (projectFilter) {
        this.view.filter = projectFilter as ProjectFilter;
        this.view.model = null;
        this.view.limit = chunk;
        this.paint();
      } else if (projectSession) {
        const row = this.groups.find(g => g.key === this.key)?.sessions.find(
          s => s.id === projectSession && s.provider === projectProvider);
        if (row) this.host.open(row);
      } else if (button.id === 'project-more') {
        this.view.limit += chunk;
        this.paint();
      }
    };
    this.show();
    void this.refresh();
    this.timer = window.setInterval(() => {
      if (!document.hidden) void this.refresh();
    }, SESSION_POLL_MS);
  }

  namesChanged(change: NameChange): void {
    for (const row of this.index) applyName(row, change);
    this.rebuild();
    this.paint();
    // An older in-flight list may still contain the previous name.
    if (this.loading) {
      this.generation++;
      this.loading = false;
      void this.refresh();
    }
  }

  private options(): void {
    const el = this.root?.querySelector<HTMLSelectElement>('#project-machine');
    if (!el) return;
    el.innerHTML = '<option value="*">所有机器</option>' +
      this.host.machines().map(m => `<option value="${esc(m.id)}">${esc(m.name)}</option>`).join('');
    el.value = this.machine;
  }

  peersChanged(): void {
    if (!this.root) return;
    const machines = this.host.machines();
    if (this.machine !== '*' && !machines.some(m => m.id === this.machine)) {
      this.machine = '*';
      this.clear();
      this.show();
    }
    this.options();
    this.generation++;
    this.loading = false;
    void this.refresh();
  }

  async refresh(forceQuota = false): Promise<void> {
    if (!this.root || this.loading) return;
    const generation = ++this.generation;
    const machines = this.host.machines().filter(m => this.machine === '*' || m.id === this.machine);
    this.loading = true;
    this.paint(forceQuota);
    const warnings: string[] = [];
    const sessions: ProjectSession[] = [];
    let succeeded = 0;
    const waiting = new Set(machines.map(m => m.id));
    const previous = this.index;
    const isCurrent = () => generation === this.generation && !!this.root;
    await Promise.all(machines.map(async machine => {
      let page: AiSessionsData | undefined;
      try {
        page = await this.host.list(machine.id);
      } catch {
        // An offline machine must not block results from the other machines.
      }
      if (!isCurrent()) return;
      waiting.delete(machine.id);
      if (!Array.isArray(page?.sessions)) {
        warnings.push(`${machine.name} 同步失败`);
      } else {
        succeeded++;
        if (page.total > page.sessions.length) warnings.push(`${machine.name} 仅统计已载入的 ${fmtNum(page.sessions.length)} 条`);
        if (page.sessions.some(s => s.status === 'done' && !s.lastTurnStatus)) {
          warnings.push(`${machine.name} 的部分完成状态由旧版服务估算`);
        }
        for (const provider of page.providers ?? []) {
          if (provider.status === 'error') warnings.push(`${machine.name} 的 ${clientName(provider.id)} 同步失败`);
        }
        for (const s of page.sessions) sessions.push({ ...s, machineId: machine.id, machine: machine.name });
        this.synced = Date.now();
      }
      if (succeeded) {
        // Keep previous rows for slow machines during a refresh only.
        this.index = waiting.size ? sessions.concat(previous.filter(s => waiting.has(s.machineId!))) : sessions;
        this.rebuild();
      }
      if (waiting.size) {
        this.warning = warnings.join(' · ');
        this.paint();
      }
    }));
    if (!isCurrent()) return;
    this.loading = false;
    if (!succeeded && this.synced) warnings.push('仍显示上次同步结果');
    if (!machines.length) warnings.push('没有可用的 AI 设备');
    this.warning = warnings.join(' · ');
    this.paint();
  }

  private rebuild(): void {
    this.groups = buildProjects(this.index.filter(s => !s.hidden && Boolean(s.archived) === (this.scope === 'archive') &&
      (this.scope !== 'client' || !!s.pendingApprovals || (s.kind !== 'subagent' && isClientOrWebSession(s)))));
  }

  private show(): void {
    const root = this.root!;
    const search = root.querySelector<HTMLInputElement>('#project-search')!;
    search.value = this.view.query;
    search.placeholder = this.key ? '搜索会话或模型' : '搜索项目或路径';
    search.setAttribute('aria-label', search.placeholder);
    root.dataset.level = this.key ? 'project' : 'overview';
    this.paint();
    root.scrollTop = this.view.top;
  }

  private paint(forceQuota = false): void {
    const root = this.root;
    if (!root) return;
    const project = this.groups.find(g => g.key === this.key);
    const groups = this.key ? (project ? [project] : []) : this.groups;
    const { filter, query, limit } = this.view;
    const set = (id: string, html: string) => {
      if (this.fragments.get(id) === html) return;
      this.fragments.set(id, html);
      const target = root.querySelector<HTMLElement>('#project-' + id)!;
      // Keep the keyboard on the same disclosure or model during batch updates.
      const focus = id === 'usage' && target.contains(document.activeElement)
        ? (document.activeElement as HTMLElement).dataset : null;
      target.innerHTML = html;
      if (focus) {
        for (const button of target.querySelectorAll('button')) {
          const { usageClient, usageProvider, usageModel } = button.dataset;
          if (usageClient === focus.usageClient && usageProvider === focus.usageProvider && usageModel === focus.usageModel) {
            button.focus({ preventScroll: true });
            break;
          }
        }
      }
    };
    const update = root.querySelector<HTMLButtonElement>('#project-refresh')!;
    update.disabled = this.loading;
    update.setAttribute('aria-busy', String(this.loading));
    set('heading', this.key
      ? `<button id="project-up">${icon('back', 16)} 所有项目</button><div class="project-heading-name"><h1 title="${esc(project?.cwd)}">${esc(project?.name ?? '项目会话')}</h1>${project ? renameButton('project', project.sessions[0]!) : ''}</div>`
      : '<h1>项目总览</h1>');
    const hint = this.key ? [project?.machine, project?.cwd].filter(Boolean).join(' · ')
      : `${fmtNum(this.groups.length)} 个项目 · ${fmtNum(this.groups.filter(g => g.active).length)} 个运行中`;
    set('summary', `<span title="${esc(hint)}">${esc(hint)}</span><span>${this.loading ? '正在同步…' :
      this.synced ? `会话 ${fmtClock(this.synced)} · 每 ${SESSION_POLL_MS / 1000} 秒刷新` : '等待同步'}</span>`);
    set('metrics', filters.map(([status, label, symbol]) => {
      const n = groups.reduce((sum, g) => sum + count(g, status), 0);
      return `<button type="button" data-project-filter="${status}" class="pc-${status}" aria-pressed="${filter === status}">
        <span>${icon(symbol, 16)}${label}</span><b>${this.synced ? fmtNum(n) : '—'}</b></button>`;
    }).join(''));
    set('notice', esc(this.warning));
    let matches = this.key ? [] : filterProjects(this.groups, query).filter(g => filter === 'all' || count(g, filter) > 0);
    const term = query.trim().toLowerCase();
    let rows = project ? filterProjectSessions(project, filter).filter(s =>
      !term || [s.title, s.model, s.id, clientName(s.provider)].some(t => t?.toLowerCase().includes(term))) : [];
    const { model, usageOpen } = this.view;
    root.querySelector('#project-usage-toggle')?.setAttribute('aria-expanded', String(usageOpen));
    root.querySelector<HTMLElement>('#project-usage')!.hidden = !usageOpen;
    const refreshUsage = root.querySelector<HTMLButtonElement>('#project-usage-refresh')!;
    // Shared limits follow the machine even when the user filters to an old
    // project. Only the explicitly opened Token report scans the full scope.
    const accounts = this.key ? this.index.filter(s => s.machineId === project?.machineId) : this.index;
    // An idle machine (even one with zero sessions) can still have an account
    // balance. Query it independently of the much larger Token report.
    const targets = this.host.machines().filter(m =>
      (this.key ? m.id === project?.machineId : this.machine === '*' || m.id === this.machine) &&
      this.host.quota && (m.caps as Record<string, number> | undefined)?.['ai.codexRateLimits'] === 1);
    if (this.host.quota) this.quota.load(targets, this.host.quota, () => this.paint(), forceQuota);
    const live = new Set(targets.map(m => m.id));
    const recent = quotaSources(accounts.filter(s => !live.has(s.machineId!) || this.quota.status(s.machineId!) === 'failed'));
    const scope = !usageOpen ? [] : this.key ? rows : matches.flatMap(g => filterProjectSessions(g, filter));
    const requested = usageOpen ? [...new Set([...recent, ...scope])] : recent;
    this.usage.load(requested, this.host.usage, () => this.paint(), !usageOpen);
    const read = (s: ProjectSession) => this.usage.read(s);
    const limits = this.quota.resolve(targets, currentLimits(accounts, read));
    const missing = new Map<string, string>();
    for (const m of targets) {
      if (limits.some(l => l.machineId === m.id && l.provider === 'codex')) continue;
      const status = this.quota.status(m.id);
      const reason = status === 'loading' ? '正在查询额度…' : status === 'failed'
        ? '实时查询失败，请检查 Codex 登录和网络' : '当前账号未提供可用额度';
      missing.set(m.id, `Codex · ${esc(m.name)} · ${reason}`);
    }
    for (const s of recent) {
      if (live.has(s.machineId!)) continue;
      if (limits.some(l => l.machineId === s.machineId && l.provider === s.provider)) continue;
      const result = read(s);
      const reason = !result ? '正在读取额度…' : result === 'failed' ? '额度读取失败' :
        result === 'unsupported' ? '需更新本机客户端' : '暂无有效额度快照';
      const key = s.machineId!;
      if (!missing.has(key) || !result) missing.set(key, `Codex${s.machine ? ' · ' + esc(s.machine) : ''} · ${reason}`);
    }
    const unavailable = [...new Set(accounts.filter(s => !s.hidden && s.provider !== 'codex' &&
      !limits.some(l => l.provider === s.provider)).map(s => esc(clientName(s.provider))))];
    const notes = [...missing.values()];
    if (unavailable.length) notes.push(unavailable.join('、') + ' 未提供额度数据');
    set('quota', quotaHtml(limits) + (notes.length ? `<div class="mu-quota-note">${notes.join('　')}</div>` : ''));
    refreshUsage.disabled = targets.length ? targets.every(m => this.quota.status(m.id) === 'loading')
      : requested.some(s => !read(s));
    if (usageOpen) {
      const report = usageReport(scope, read, Date.now(), []);
      set('usage', !this.synced && this.loading ? '<div class="mu-note">等待读取会话列表…</div>'
        : usageHtml(report, { selected: model, expanded: this.view.expanded }));
      if (model) {
        const client = report.clients.find(c => c.provider === model.provider);
        const keys = client?.rows.find(r => r.name === model.name)?.sessions;
        const includes = (s: ProjectSession) => keys?.has(usageKey(s));
        rows = rows.filter(includes);
        matches = matches.filter(g => g.sessions.some(includes));
      }
    }
    const total = this.key ? rows.length : matches.length;
    const name = this.key ? '项目会话' : '项目列表';
    const modelChip = model ? `<button id="project-model-clear" title="清除模型筛选"><span class="truncate">${esc(clientName(model.provider))} · ${esc(model.name)}</span>${icon('close',13)}</button>` : '';
    const target = this.creationTarget();
    const add = this.host.create && target
      ? `<button id="project-create" type="button" class="ghost primary">${icon('add', 15)}${!this.key && this.host.canCreateProject?.(target.machine) !== false ? '新建项目' : '新建会话'}</button>`
      : '';
    set('count', `<h2>${name}</h2><span>${fmtNum(total)}</span>${filter !== 'all' ? `<small>${filters.find(f => f[0] === filter)?.[1]}</small>` : ''}${modelChip}${add}`);
    const headers = this.key ? ['会话', '客户端', '状态', '轮次', '最近更新', ''] : ['项目', '客户端', '会话数', '运行中', '已完成', '最近更新', ''];
    const body = this.key ? rows.slice(0, limit).map(sessionRow).join('')
      : matches.slice(0, limit).map(g => groupRow(g, this.machine === '*')).join('');
    const empty = !this.synced && this.loading ? '正在读取会话列表…' : this.key && !project
      ? '此项目在当前范围内没有会话' : '没有匹配的结果';
    const content = body ? `<div class="project-labels ${this.key ? 'project-session-grid' : 'project-grid'}">${headers.map(s => `<span>${s}</span>`).join('')}</div>${body}` +
      (total > limit ? `<button class="ghost" id="project-more">加载更多（还有 ${fmtNum(total - limit)} 条）</button>` : '')
      : `<div class="project-empty">${icon('folder', 28)}${empty}${(term || filter !== 'all') ? '<button class="ghost" id="project-clear">清除筛选</button>' : ''}</div>`;
    if (content !== this.markup) {
      this.markup = content;
      root.querySelector('#project-results')!.innerHTML = content;
      const clear = root.querySelector<HTMLButtonElement>('#project-clear');
      if (clear) clear.onclick = () => {
        if (this.key) this.detail = pageState();
        else this.overview = pageState();
        this.show();
      };
    }
  }
}
