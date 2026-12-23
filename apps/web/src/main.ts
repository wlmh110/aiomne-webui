// AIOmne reference Web UI (v2) — vanilla TypeScript, no framework.
//
// Every byte of fleet data arrives through @aiomne/client speaking the v2
// protocol in @aiomne/protocol. Panels are gated on the agent's capability map
// (`caps`: name -> version) and on the agent mode (plan = read-only): a UI must
// never assume an op exists. Charts are hand-drawn on a <canvas>; the terminal
// pane is a real xterm.js emulator fed by the agent's ConPTY/PTY.
import { acceptLink, createLinkManager, isLinkRoute, type ShareTarget } from './link-client.js';
import { icon } from './icons.js';
import { isDocument, resourceType } from './md.js';
import { mountMarkdownFile, ResourceViewer } from './resource-viewer.js';
import './workspace.css';
import './machines.css';
import './resource-viewer.css';
import './project-board.css';
import './model-usage.css';
import './rename.css';
import { closeRename, renameDialog, type RenameAction } from './rename.js';
import { ProjectBoard, type BoardHost, type ProjectCreation } from './project-board.js';
import type { ProjectSession } from './project-index.js';
import { supportsProjectCreation } from './project-creation.js';
import { locateSession, parseHashRoute, sessionHash, type SessionLink } from './session-route.js';
import { FleetClient } from '@aiomne/client';
import type { CallProgress, Subscription } from '@aiomne/client';
import type { FitAddon } from '@xterm/addon-fit';
import type { Terminal } from '@xterm/xterm';
import type { AgentInfo, AgentMode, DirEntry, MetricsSample, ProcInfo, ServiceInfo, SysInfo } from '@aiomne/protocol';
import { createAiExplorer } from './ai-explorer.js';
import { CodexInbox, renderReminders } from './codex-alerts.js';
import type { AiExplorerHost } from './ai-explorer.js';

/** Brand mark: the AIOmne ring, inheriting the accent color. */
const BRAND_MARK = '<svg viewBox="0 0 32 32" aria-hidden="true"><defs><linearGradient id="ring" x2="1" y2="1"><stop stop-color="#59e4d2"/><stop offset=".55" stop-color="#70a9ff"/><stop offset="1" stop-color="#8768ff"/></linearGradient></defs><circle cx="16" cy="16" r="11" fill="none" stroke="url(#ring)" stroke-width="6"/></svg>';

/* ------------------------------------------------------------------ types */

const sections = [
  ['projects', '控制台', 'dashboard'],
  ['ai', 'AI 会话', 'chat'], ['machines', '机器管理', 'monitor'],
] as const;
type Section = typeof sections[number][0];

/**
 * Machine-panel tabs. The AI session explorer is no longer one tab among these:
 * it is promoted to the full-screen AI section (see ./ai-explorer.ts).
 */
type Tab = 'overview' | 'processes' | 'services' | 'terminal' | 'files';
type SortKey = 'cpu' | 'mem';

interface Creds {
  url: string;
  room: string;
  token: string;
  /** Optional end-to-end encryption secret. */
  e2e: string;
}

interface MetricPoint {
  ts: number;
  cpu: number;
  mem: number;
}

interface UiError {
  context: string;
  code?: string;
  text: string;
  detail?: string;
}

interface OverviewState {
  sys: SysInfo | null;
  sample: MetricsSample | null;
  points: MetricPoint[];
  sub: Subscription<MetricsSample> | null;
  loading: boolean;
  tried: boolean;
  error: string;
}

interface ProcsState {
  list: ProcInfo[];
  total: number;
  sort: SortKey;
  busy: boolean;
  loaded: boolean;
  tried: boolean;
  query: string;
}

interface ServicesState {
  list: ServiceInfo[];
  loaded: boolean;
  tried: boolean;
  busy: string;
  query: string;
}

interface TerminalState {
  id: string | null;
  sub: Subscription<unknown> | null;
  status: 'idle' | 'creating' | 'running' | 'exited' | 'error';
  exitCode: number | null;
  autoscroll: boolean;
  /** In-flight `pty.create`; keystrokes typed before the shell exists await it. */
  starting: Promise<string | null> | null;
  /** Dimensions last created/resized on the agent side (avoids redundant pty.resize). */
  cols: number;
  rows: number;
}

interface FilesState {
  cwd: string;
  entries: DirEntry[];
  loaded: boolean;
  tried: boolean;
  loading: boolean;
  editorPath: string | null;
  editorText: string;
  showSource: boolean;
  editorSize: number;
  dirty: boolean;
  binary: boolean;
  readOnly: boolean;
  msg: string;
}

/* ------------------------------------------------------------------ state */

const LS = 'aiomne.creds';
const CHART_POINTS = 60;

const TAB_ORDER: Tab[] = ['overview', 'processes', 'services', 'terminal', 'files'];
const TAB_LABEL: Record<Tab, string> = {
  overview: '概览',
  processes: '进程',
  services: '服务',
  terminal: '终端',
  files: '文件',
};

function freshOverview(): OverviewState {
  return { sys: null, sample: null, points: [], sub: null, loading: false, tried: false, error: '' };
}
function freshProcs(): ProcsState {
  return { list: [], total: 0, sort: 'cpu', busy: false, loaded: false, tried: false, query: '' };
}
function freshServices(): ServicesState {
  return { list: [], loaded: false, tried: false, busy: '', query: '' };
}
function freshTerminal(): TerminalState {
  return {
    id: null,
    sub: null,
    status: 'idle',
    exitCode: null,
    autoscroll: true,
    starting: null,
    cols: 0,
    rows: 0,
  };
}
function freshFiles(): FilesState {
  return {
    cwd: '~',
    entries: [],
    loaded: false,
    tried: false,
    loading: false,
    editorPath: null,
    editorText: '',
    showSource: false,
    editorSize: 0,
    dirty: false,
    binary: false,
    readOnly: true,
    msg: '',
  };
}
let ov = freshOverview();
let procs = freshProcs();
let svc = freshServices();
let term = freshTerminal();
let files = freshFiles();
let disposeFilePreview: (() => void) | undefined;
let fileDocumentViewer: ResourceViewer | undefined;

const state = {
  client: null as FleetClient | null,
  cfg: null as Creds | null,
  connected: false,
  connecting: false,
  reconnecting: false,
  reconnectAttempts: 0,
  reconnectTimer: undefined as number | undefined,
  intentionalClose: false,
  peers: [] as AgentInfo[],
  agentId: null as string | null,
  section: 'projects' as Section,
  projectOrigin: null as { provider: string; id: string } | null,
  /** Short explanation shown in the Machines section on capability fallback. */
  machinesNotice: '',
  /** While locating a bookmark, never mount the explorer on a fallback machine. */
  pendingDeepLink: null as { link: SessionLink; message: string; choices: string[] } | null,
  tab: 'overview' as Tab,
  peersFp: '',
  agentFp: '',
  busy: 0,
  lastError: null as UiError | null,
  errorTimer: undefined as number | undefined,
  loginError: '',
  loginErrorCode: '',
  connReason: '',
  everConnected: false,
};

const app = document.getElementById('app') as HTMLDivElement;

const rename: RenameAction = (kind, row) => {
  const machineId = row.machineId || state.agentId;
  const agent = state.peers.find(a => a.id === machineId);
  if (!machineId || !agent || !hasAi(agent)) return toast('设备已离线，请刷新列表');
  if (!canWrite(agent)) return toast('当前机器只读，请先在本机开启编辑权限');
  const connection = state.client;
  renameDialog(kind, { ...row, machineId, machine: agent.name }, args => {
    if (!state.connected || state.client !== connection) throw new Error('连接已变更，请重新打开列表。');
    if (!canWrite(state.peers.find(a => a.id === machineId))) throw new Error('机器离线或只读。');
    return callAgentOp(machineId, 'ai.meta', args, 60000);
  }, (change, message) => {
    if (state.client !== connection) return;
    projectBoard.namesChanged(change);
    aiExplorer.namesChanged(change);
    toast(message);
  });
};

/**
 * The AI session explorer owns its own selection/timeline/filter/watch state.
 * The shell provides capability-gated ops, the `ai.session` topic and notifications.
 * A single instance preserves state across pane re-renders.
 */
async function showLinks(target?: ShareTarget) {
  const { client, cfg } = state;
  if (!client || !state.connected || !cfg) return;
  try {
    const { openLinkManager } = await import('./link-manager.js');
    if (client === state.client && state.connected) openLinkManager(createLinkManager(client, cfg), target);
  } catch { toast('链接管理加载失败，请刷新后重试。'); }
}

const aiExplorerHost: AiExplorerHost = {
  shareSession(summary, writable) {
    const machine = currentAgent();
    if (!machine) return;
    void showLinks({ agentId: machine.id, provider: summary.provider, sessionId: summary.id,
      title: summary.title || '未命名会话', canWrite: writable && canWrite(machine) });
  },
  rename,
  speechTarget() {
    const connection = state.client;
    const machine = currentAgent();
    const available = () => {
      const agent = currentAgent();
      return connection?.encrypted && state.connected && state.client === connection && agent && agent.id === machine?.id &&
        agent.id !== 'hub' && canWrite(agent) && capsOf(agent)['ai.codexDictation'] === 1 && capsOf(agent).e2e === 1;
    };
    if (!machine || !available()) return;
    return {
      machine: machine.name,
      async transcribe(pcmBase64) {
        if (!available()) throw new Error('电脑连接或权限已变更，请重新录音。');
        const result = await callAgentOp<{ text: string }>(machine.id, 'ai.codexDictation', { pcmBase64 }, 60000);
        if (!available()) throw new Error('电脑连接已变更，原文已保留。');
        return result.text;
      },
    };
  },
  agent: () => currentAgent() ?? null,
  mode: () => modeOf(currentAgent()),
  canWrite: () => canWrite(currentAgent()),
  hasCap: (...names: string[]) => hasCap(currentAgent(), ...names),
  call: callOp,
  callAgent: <T>(agentId: string, op: string, args: Record<string, unknown> = {}, timeoutMs?: number): Promise<T> =>
    callAgentOp<T>(agentId, op, args, timeoutMs),
  subscribe: <T>(
    topic: string,
    args: Record<string, unknown>,
    handlers: {
      onEvent?: (data: T, seq: number) => void;
      onGap?: (from: number, to: number) => void;
      since?: number;
    },
  ): Subscription<T> => {
    const a = currentAgent();
    const client = state.client;
    if (!a || !client || !state.connected) throw new Error('not connected to the hub');
    return client.subscribe<T>(a.id, topic, args, handlers);
  },
  peers: () =>
    state.peers.map((p) => ({ id: p.id, name: p.name, mode: p.mode, os: p.os, arch: p.arch })),
  selectedAgentId: () => state.agentId,
  machineName: () => currentAgent()?.name ?? '—',
  selectAgent: (id: string) => selectAgent(id),
  route: (provider, id) => {
    if (state.section !== 'ai' || state.pendingDeepLink) return;
    if (state.projectOrigin?.provider !== provider || state.projectOrigin.id !== id) state.projectOrigin = null;
    setHashRoute('ai', provider, id);
  },
  routeList: () => {
    if (state.section === 'ai' && !state.pendingDeepLink) setHashRoute('ai');
  },
  fromProject: () => Boolean(state.projectOrigin),
  returnToProject: () => switchSection('projects', true),
  openUsage: openDashboardUsage,
  toast: (msg: string) => toast(msg),
  reportError: (context: string, e: unknown) => reportError(context, e),
  onSessionsChanged: () => paintAiOverview(),
  onSessionCreated: (machine, fromBoard) => {
    projectBoard.sessionCreated(machine, fromBoard?.cwd);
    if (fromBoard) state.projectOrigin = { provider: fromBoard.provider, id: fromBoard.id };
  },
};

const aiExplorer = createAiExplorer(aiExplorerHost);
const boardHost: BoardHost = {
  rename,
  machines: () => state.peers.filter(a => hasAi(a)),
  current: () => hasAi(currentAgent()) ? state.agentId : null,
  list: id => callAgentOp(id, 'ai.sessions', { limit: 2000, deferProviders: true }, 45000),
  usage: (id, sessionIds) => callAgentOp(id, 'ai.usage', { sessionIds }, 120000),
  open: openProjectSession,
  create: openProjectCreation,
  canCreateProject: id => supportsProjectCreation(state.peers.find(peer => peer.id === id)),
};
const projectBoard = new ProjectBoard(boardHost);
const codexInbox = new CodexInbox({
  list: machine => callAgentOp(machine, 'ai.codexApprovalAlerts', {}, 8000),
  render: renderReminders,
  open(machine, id) {
    if (state.section !== 'ai' || state.pendingDeepLink || state.agentId !== machine) {
      const fromBoard = state.section === 'projects';
      if (!enterProjectMachine(machine)) return;
      state.projectOrigin = fromBoard ? { provider: 'codex', id } : null;
      renderApp({ provider: 'codex', id });
    } else {
      aiExplorer.openApprovalSession(id);
    }
  },
  notify(open) {
    // No unsolicited permission prompts. Do not put commands, machine names
    // or thread titles in the OS notification or on a lock screen.
    if (!document.hidden || typeof Notification === 'undefined' || Notification.permission !== 'granted') return;
    try {
      const note = new Notification('AIOmne', { body: 'Codex 有新的人工审批请求', tag: 'aiomne-codex' });
      note.onclick = () => { window.focus(); note.close(); open(); };
    } catch { /* Some mobile browsers only support service worker notifications. */ }
  },
});
function syncCodexInbox(): void {
  codexInbox.connect(state.connected && state.client?.encrypted
    ? state.peers.filter(a => hasAi(a) && capsOf(a).e2e === 1 && capsOf(a)['ai.codexApprovalSettings'] === 1) : []);
}
function activeBoard(): ProjectBoard | undefined {
  return state.section === 'projects' ? projectBoard : undefined;
}

function openDashboardUsage(): void {
  switchSection('projects');
  activeBoard()?.openUsage();
}

function enterProjectMachine(machine: string | undefined): boolean {
  const agent = state.peers.find(a => a.id === machine);
  if (!agent || !hasAi(agent) || !state.connected) {
    toast('设备已离线，请刷新项目列表');
    return false;
  }
  disposePane();
  state.pendingDeepLink = null;
  useAgent(agent);
  state.section = 'ai';
  return true;
}

function openProjectCreation(input: ProjectCreation): void {
  if (!enterProjectMachine(input.machine)) return;
  state.projectOrigin = null;
  setHashRoute('ai');
  renderApp();
  aiExplorer.openNewSession(input);
}

function openProjectSession(session: ProjectSession): void {
  if (!enterProjectMachine(session.machineId)) return;
  state.projectOrigin = { provider: session.provider, id: session.id };
  renderApp(state.projectOrigin);
}

// Build identity: `document.documentElement.dataset.build` + one console line.
// A deployed bundle that is older than the latest commit is otherwise invisible.
try {
  document.documentElement.dataset.build = __BUILD__;
  console.info(`[aiomne] web build ${__BUILD__}`);
} catch {
  /* __BUILD__ is injected at build time; ignore a plain tsx run */
}

/**
 * A long-open tab must not keep a stale session list: browsers throttle (or
 * stop) timers in background tabs, so pull fresh sessions/status whenever the
 * tab becomes visible again. The hub also stopped caching index.html, which
 * covers the "reloaded but still the old bundle" case.
 */
function refreshActiveView(): void {
  if (!state.connected) return;
  void codexInbox.refresh();
  if (state.section === 'ai' && !state.pendingDeepLink) aiExplorer.refreshNow();
  else void activeBoard()?.refresh();
}
document.addEventListener('visibilitychange', () => {
  if (!document.hidden) refreshActiveView();
});
window.addEventListener('focus', refreshActiveView);

/* ---------------------------------------------------------------- helpers */

const esc = (s: unknown): string =>
  String(s ?? '').replace(
    /[&<>"']/g,
    (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c] as string,
  );

function fmtBytes(n: number | null | undefined): string {
  if (n == null || !Number.isFinite(n)) return '—';
  const units = ['B', 'kB', 'MB', 'GB', 'TB', 'PB'];
  let v = Math.max(0, n);
  let i = 0;
  while (v >= 1024 && i < units.length - 1) {
    v /= 1024;
    i++;
  }
  return `${v >= 100 || i === 0 ? Math.round(v) : v.toFixed(1)} ${units[i]}`;
}

function fmtPct(n: number | null | undefined): string {
  if (n == null || !Number.isFinite(n)) return '—';
  return `${n.toFixed(1)}%`;
}

/** Compact integer formatting for the AI overview counts. */
function fmtNum(n: number | null | undefined): string {
  if (n == null || !Number.isFinite(n)) return '—';
  return Math.trunc(n).toLocaleString('en-US');
}

function clampPct(n: number | null | undefined): number {
  if (n == null || !Number.isFinite(n)) return 0;
  return Math.max(0, Math.min(100, n));
}

function fmtUptime(sec: number | null | undefined): string {
  if (sec == null || !Number.isFinite(sec) || sec < 0) return '—';
  let s = Math.floor(sec);
  const d = Math.floor(s / 86_400);
  s -= d * 86_400;
  const h = Math.floor(s / 3600);
  s -= h * 3600;
  const m = Math.floor(s / 60);
  if (d > 0) return `${d}d ${h}h ${m}m`;
  if (h > 0) return `${h}h ${m}m`;
  return `${m}m ${s % 60}s`;
}

function fmtAgo(ms: number | null | undefined): string {
  if (!ms || !Number.isFinite(ms)) return '—';
  const diff = Date.now() - ms;
  if (diff < 60_000) return '刚刚';
  const mins = Math.floor(diff / 60_000);
  if (mins < 60) return `${mins} 分钟前`;
  const hours = Math.floor(mins / 60);
  if (hours < 48) return `${hours} 小时前`;
  return `${Math.floor(hours / 24)} 天前`;
}

function fmtTime(ms: number | null | undefined): string {
  if (!ms || !Number.isFinite(ms)) return '—';
  try {
    return new Date(ms).toLocaleString();
  } catch {
    return String(ms);
  }
}

function b64ToBytes(b64: string): Uint8Array {
  try {
    const bin = atob(b64);
    const bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
    return bytes;
  } catch {
    return new Uint8Array(0);
  }
}

function looksBinary(bytes: Uint8Array): boolean {
  const n = Math.min(bytes.length, 8192);
  for (let i = 0; i < n; i++) {
    const b = bytes[i] as number;
    if (b === 0) return true;
  }
  return false;
}

/** Parent directory of an absolute path, Windows or POSIX style. */
function parentPath(p: string): string {
  const norm = p.replace(/[\\/]+$/, '');
  const i = Math.max(norm.lastIndexOf('\\'), norm.lastIndexOf('/'));
  if (i < 0) return norm;
  const parent = norm.slice(0, i);
  if (parent === '') return norm.slice(0, i + 1);
  if (/^[A-Za-z]:$/.test(parent)) return `${parent}\\`;
  return parent;
}

function joinPath(dir: string, name: string): string {
  const sep = dir.includes('\\') || /^[A-Za-z]:/.test(dir) ? '\\' : '/';
  const d = /[\\/]$/.test(dir) ? dir : dir + sep;
  return d + name;
}

function baseName(p: string): string {
  const norm = String(p || '').replace(/[\\/]+$/, '');
  const i = Math.max(norm.lastIndexOf('\\'), norm.lastIndexOf('/'));
  return i >= 0 ? norm.slice(i + 1) : norm;
}

function workspaceOf(cwd: string): string {
  const b = baseName(cwd);
  return b || cwd || '(unknown workspace)';
}

/* ------------------------------------------------------- capability / mode */

/** Normalise caps: v2 = Record<string, number>, v1 = string[]. */
function capsOf(a: AgentInfo | undefined | null): Record<string, number> {
  const raw = a?.caps as unknown;
  if (Array.isArray(raw)) {
    const out: Record<string, number> = {};
    for (const k of raw) out[String(k)] = 1;
    return out;
  }
  if (raw && typeof raw === 'object') return raw as Record<string, number>;
  return {};
}

function hasCap(a: AgentInfo | undefined | null, ...names: string[]): boolean {
  const caps = capsOf(a);
  return names.some((n) => caps[n] !== undefined);
}

/** The AI workspace (session explorer) needs the agent's normalized `ai` layer. */
function hasAi(a: AgentInfo | undefined | null): boolean {
  return hasCap(a, 'ai');
}

function canWrite(a: AgentInfo | undefined | null): boolean {
  const mode = a?.mode;
  return mode === 'edit' || mode === 'bypass';
}

function canControlMachine(a: AgentInfo | undefined | null): boolean {
  return a?.mode === 'bypass';
}

/** A button or pending terminal input may outlive the selected machine or its access level. */
function canControlCurrent(a: AgentInfo): boolean {
  const current = currentAgent();
  return state.connected && current?.id === a.id && canControlMachine(a) && canControlMachine(current);
}

function modeOf(a: AgentInfo | undefined | null): AgentMode | undefined {
  return a?.mode;
}

function availableTabs(a: AgentInfo | undefined | null): Tab[] {
  if (!a) return ['overview'];
  const tabs: Tab[] = ['overview'];
  if (hasCap(a, 'proc')) tabs.push('processes');
  if (hasCap(a, 'svc')) tabs.push('services');
  if (canControlMachine(a) && hasCap(a, 'pty')) tabs.push('terminal');
  if (hasCap(a, 'fs.read', 'fs.list')) tabs.push('files');
  return tabs;
}

/* ------------------------------------------------------------- ui errors */

function toUiError(e: unknown): UiError {
  const err = e as { code?: unknown; message?: unknown } | null;
  const raw = err && typeof err === 'object' ? err : {};
  const code = typeof raw.code === 'string' ? raw.code : undefined;
  const msg = String((raw.message as string | undefined) ?? e ?? 'unknown error');
  if (code === 'MODE_DENIED' || (!code && /mode is\s*"?plan|read-only/i.test(msg))) {
    return {
      context: '',
      code: code || 'MODE_DENIED',
      text: '操作权限不足',
      detail: msg,
    };
  }
  if (code === 'TIMEOUT') return { context: '', code, text: 'request timed out', detail: msg };
  if (code === 'NOT_FOUND') return { context: '', code, text: 'not found', detail: msg };
  if (code === 'UNSUPPORTED') return { context: '', code, text: 'not supported by this agent', detail: msg };
  if (code) return { context: '', code, text: msg };
  return { context: '', text: msg };
}

function reportError(context: string, e: unknown): void {
  const ui = toUiError(e);
  ui.context = context;
  state.lastError = ui;
  renderErrorBar();
  if (state.errorTimer) window.clearTimeout(state.errorTimer);
  state.errorTimer = window.setTimeout(() => {
    state.lastError = null;
    renderErrorBar();
  }, 15_000);
}

function renderErrorBar(): void {
  const bar = document.getElementById('errbar');
  if (!bar) return;
  const err = state.lastError;
  if (!err) {
    bar.classList.add('hidden');
    bar.innerHTML = '';
    return;
  }
  bar.classList.remove('hidden');
  bar.innerHTML = `
    <span class="err-ctx" id="errbar-ctx">${esc(err.context)}</span>
    ${err.code ? `<span class="err-code" id="errbar-code">${esc(err.code)}</span>` : ''}
    <span class="err-text" id="errbar-text">${esc(err.text)}</span>
    ${err.detail ? `<span class="err-detail" id="errbar-detail">${esc(err.detail)}</span>` : ''}
    <button class="ghost sm" id="errbar-x">Dismiss</button>`;
  const x = document.getElementById('errbar-x');
  if (x) {
    x.onclick = () => {
      state.lastError = null;
      renderErrorBar();
    };
  }
}

function toast(msg: string): void {
  const host = document.getElementById('toasts');
  if (!host) return;
  const el = document.createElement('div');
  el.className = 'toast';
  el.textContent = msg;
  host.appendChild(el);
  window.setTimeout(() => el.remove(), 4000);
}

/* ------------------------------------------------------------ busy/status */

function setBusy(delta: number): void {
  state.busy = Math.max(0, state.busy + delta);
  const slot = document.getElementById('busy-slot');
  if (slot) slot.textContent = state.busy > 0 ? '处理中…' : '';
}

async function callOp<T>(op: string, args: Record<string, unknown> = {}, timeoutMs?: number,
  onProgress?: (stage: CallProgress) => void): Promise<T> {
  const a = currentAgent();
  if (!a) throw new Error('no host selected');
  const client = state.client;
  if (!client || !state.connected) throw new Error('not connected to the hub');
  setBusy(1);
  try {
    return await client.call<T>(a.id, op, args, timeoutMs, onProgress);
  } finally {
    setBusy(-1);
  }
}

function currentAgent(): AgentInfo | undefined {
  return state.peers.find((p) => p.id === state.agentId);
}

/** Host call against an explicit machine id (all-machines AI session list). */
async function callAgentOp<T>(agentId: string, op: string, args: Record<string, unknown> = {}, timeoutMs?: number): Promise<T> {
  const client = state.client;
  if (!client || !state.connected) throw new Error('not connected to the hub');
  return client.call<T>(agentId, op, args, timeoutMs);
}

function updateConnStatus(): void {
  ensureE2eWarning();
  const el = document.getElementById('conn-status');
  if (!el) return;
  let cls = 'ok';
  let text = `已连接 · ${state.peers.length} 台在线`;
  if (state.reconnecting) {
    cls = 'warn';
    text = `重新连接中${state.connReason ? ` · ${state.connReason}` : ''}`;
  } else if (!state.connected) {
    cls = 'bad';
    text = '连接已断开';
  } else if (!state.peers.length) {
    cls = 'warn';
    text = '暂无在线机器';
  }
  el.title = state.cfg ? `${text} · ${state.cfg.room} @ ${state.cfg.url}` : text;
  el.innerHTML = `<span class="dot ${cls}"></span><span class="truncate">${esc(text)}</span>`;
}

/* ------------------------------------------------------------- connection */

function savedCreds(): Creds {
  try {
    const raw = JSON.parse(localStorage.getItem(LS) || '{}') as Partial<Creds>;
    return {
      url: typeof raw.url === 'string' && raw.url ? raw.url : 'ws://127.0.0.1:8787',
      room: typeof raw.room === 'string' && raw.room ? raw.room : 'main',
      token: typeof raw.token === 'string' ? raw.token : '',
      e2e: typeof raw.e2e === 'string' ? raw.e2e : '',
    };
  } catch {
    return { url: 'ws://127.0.0.1:8787', room: 'main', token: '', e2e: '' };
  }
}

function persistCreds(creds: Creds): void {
  try {
    localStorage.setItem(LS, JSON.stringify(creds));
  } catch {
    /* private mode etc. */
  }
}

function connectWith(creds: Creds): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    let settled = false;
    let timer: number | undefined;
    const client = new FleetClient({
      url: creds.url,
      room: creds.room,
      token: creds.token,
      e2e: creds.e2e || undefined,
      client: 'aiomne-web-v2',
      onPeers: (peers) => handlePeers(peers),
      onClose: (reason) => {
        const wasActive = state.connected && state.client === client;
        if (!wasActive) {
          settleErr(new Error(`hub closed the connection: ${reason || 'closed'} (wrong token or room?)`));
          return;
        }
        onSocketClose(reason);
      },
    });

    const settleOk = (): void => {
      if (settled) return;
      settled = true;
      if (timer !== undefined) window.clearTimeout(timer);
      resolve();
    };
    const settleErr = (e: Error): void => {
      if (settled) return;
      settled = true;
      if (timer !== undefined) window.clearTimeout(timer);
      try {
        client.close();
      } catch {
        /* ignore */
      }
      reject(e);
    };

    state.connecting = true;
    timer = window.setTimeout(() => settleErr(new Error('connect timed out — is the hub reachable (URL/port)?')), 12_000);

    client
      .connect()
      .then((peers) => {
        if (settled) return;
        const previousAgent = state.reconnecting ? state.agentId : null;
        state.client = client;
        state.cfg = creds;
        state.connected = true;
        state.connecting = false;
        state.reconnecting = false;
        state.reconnectAttempts = 0;
        state.connReason = '';
        state.intentionalClose = false;
        state.everConnected = true;
        state.peers = peers;
        state.peersFp = peersFingerprint(peers);
        const route = parseHashRoute(location.hash);
        const initial = route?.section === 'machines' ? peers[0] : peers.find(hasAi) ?? peers[0];
        state.agentId = peers.find(peer => peer.id === previousAgent)?.id ?? initial?.id ?? null;
        if (previousAgent && previousAgent !== state.agentId) resetHostState();
        state.agentFp = agentFingerprint(currentAgent());
        // Direct chat URLs bypass the board, including links saved by older releases.
        const a = currentAgent();
        if (!canControlMachine(a) || !hasCap(a, 'pty')) term = freshTerminal();
        state.pendingDeepLink = null;
        if (route?.section === 'machines') {
          state.section = 'machines';
          state.machinesNotice = '';
        } else if (a && hasAi(a)) {
          state.section = route?.section ?? 'projects';
          state.machinesNotice = '';
        } else {
          state.section = 'machines';
          state.machinesNotice = a ? fallbackSectionNotice() : '';
        }
        state.tab = availableTabs(a)[0] ?? 'overview';
        persistCreds(creds);
        settleOk();
        if (route?.session && !(previousAgent && aiExplorer.reconnectingNewTask)) openSessionLink(route.session);
        else render();
        syncCodexInbox();
        if (route?.usage && activeBoard()) {
          setHashRoute('projects');
          projectBoard.openUsage();
        }
      })
      .catch((e: unknown) => settleErr(e instanceof Error ? e : new Error(String(e))));
  });
}

function ensureE2eWarning(): void {
  const existing = document.querySelector('.e2e-banner');
  const needsKey =
    state.connected &&
    state.peers.some((p) => Number((p.caps as Record<string, number> | undefined)?.e2e) === 1);
  const hasKey = Boolean(state.cfg?.e2e);
  if (needsKey && !hasKey) {
    if (existing) return;
    const banner = document.createElement('div');
    banner.className = 'e2e-banner';
    banner.textContent =
      'This host requires end-to-end encryption: log in again with the E2E secret (~/.aiomne/e2e-secret.txt) to read or control it.';
    // Fixed overlay: the app re-renders its container on every state change.
    document.body.prepend(banner);
  } else if (existing) {
    existing.remove();
  }
}

function handlePeers(peers: AgentInfo[]): void {
  state.peers = Array.isArray(peers) ? peers : [];
  if (!state.connected) return;
  ensureE2eWarning();
  const fp = peersFingerprint(state.peers);
  if (fp === state.peersFp) return;
  state.peersFp = fp;
  syncCodexInbox();

  const a = currentAgent();
  if (state.pendingDeepLink) {
    const { link } = state.pendingDeepLink;
    if (!a) useAgent(state.peers.find(hasAi) ?? state.peers[0]);
    openSessionLink(link);
    return;
  }
  const session = state.section === 'ai' ? parseHashRoute(location.hash)?.session : undefined;
  if (session?.machineId && session.machineId === state.agentId && !hasAi(a)) {
    // Keep an open chat bound to its owner across short Agent disconnects.
    disposePane();
    useAgent(state.peers.find(hasAi) ?? state.peers[0]);
    openSessionLink(session);
    return;
  }
  if (!a) {
    // Selected host vanished: fall back to the first online host.
    const next = state.section === 'machines' ? state.peers[0] : state.peers.find(hasAi) ?? state.peers[0];
    disposePane();
    useAgent(next);
    ensureSection();
    render();
    return;
  }
  const afp = agentFingerprint(a);
  if (afp !== state.agentFp) {
    // Same id, different mode/caps (agent reconnected in another mode).
    state.agentFp = afp;
    disposePane();
    if (!canControlMachine(a) || !hasCap(a, 'pty')) term = freshTerminal();
    ensureSection();
    render();
    return;
  }
  updateHostsDom();
  updateTabsDom();
  updateConnStatus();
  aiExplorer.refreshMachines();
  activeBoard()?.peersChanged();
}

function onSocketClose(reason: string): void {
  if (state.intentionalClose) return;
  document.querySelector<HTMLDialogElement>('#link-manager')?.close();
  // Stop capture before invalidating the encrypted route. Only a transient
  // socket drop keeps a clip in memory through the shell's next render.
  disposePane('disconnect');
  state.connected = false;
  syncCodexInbox();
  state.reconnecting = true;
  state.connReason = reason || 'socket closed';
  updateConnStatus();
  scheduleReconnect();
}

function scheduleReconnect(): void {
  if (!state.cfg || state.intentionalClose || state.reconnectTimer !== undefined) return;
  const delay = Math.min(500 * 2 ** state.reconnectAttempts, 10_000);
  state.reconnectAttempts++;
  state.reconnectTimer = window.setTimeout(() => {
    state.reconnectTimer = undefined;
    void attemptReconnect();
  }, delay);
}

async function attemptReconnect(): Promise<void> {
  if (!state.cfg || state.intentionalClose) return;
  try {
    await connectWith(state.cfg);
  } catch {
    state.connected = false;
    state.reconnecting = true;
    updateConnStatus();
    scheduleReconnect();
  }
}

function logout(): void {
  document.querySelector<HTMLDialogElement>('#link-manager')?.close();
  try { localStorage.removeItem(LS); localStorage.removeItem(LS + '.paired'); } catch { /* private mode */ }
  state.intentionalClose = true;
  if (state.reconnectTimer !== undefined) {
    window.clearTimeout(state.reconnectTimer);
    state.reconnectTimer = undefined;
  }
  disposePane();
  try {
    state.client?.close();
  } catch {
    /* ignore */
  }
  state.client = null;
  state.connected = false;
  syncCodexInbox();
  state.connecting = false;
  state.reconnecting = false;
  state.everConnected = false;
  state.peers = [];
  state.peersFp = '';
  state.agentId = null;
  state.agentFp = '';
  state.cfg = null;
  state.busy = 0;
  state.lastError = null;
  state.pendingDeepLink = null;
  state.section = 'projects';
  projectBoard.reset();
  state.machinesNotice = '';
  resetHostState();
  state.tab = 'overview';
  render();
}

function peersFingerprint(peers: AgentInfo[]): string {
  return JSON.stringify(peers.map((p) => [p.id, p.name, p.os, p.arch, p.mode, p.tags, p.caps, p.connections]));
}

function agentFingerprint(a: AgentInfo | undefined): string {
  return a ? JSON.stringify([a.id, a.mode, a.caps, a.name]) : '';
}

/* ---------------------------------------------------- sections / deep links */

/** Short in-UI explanation when the machine cannot host the AI workspace. */
function fallbackSectionNotice(): string {
  return '当前机器没有 AI 会话能力：该 agent 未声明 ai 能力（没有归一化的 AI 会话层），已回退到机器面板。AI 面板需要带 ai.* ops 的 agent。';
}

/**
 * Keep the landing section consistent with the selected agent: an agent without
 * the `ai` capability has no AI workspace, so Machines becomes the section and a
 * short notice explains why.
 */
function ensureSection(): void {
  if (state.pendingDeepLink) return;
  const a = currentAgent();
  if (activeBoard() && state.peers.some(hasAi)) {
    state.machinesNotice = '';
    return;
  }
  if (!a) {
    state.section = 'machines';
    state.machinesNotice = '';
    return;
  }
  if (!hasAi(a)) {
    state.section = 'machines';
    state.machinesNotice = fallbackSectionNotice();
  } else if (state.section !== 'machines') {
    state.machinesNotice = '';
  }
}

function setHashRoute(section: Section, provider?: string, id?: string): void {
  try {
    const hash = section === 'ai' && provider && id && state.agentId
      ? sessionHash(provider, id, state.agentId) : '#' + section;
    if (location.hash !== hash) window.history.replaceState(null, '', hash);
  } catch {
    /* routing is best effort (e.g. file:// or a sandboxed iframe) */
  }
}

/** Call after unmounting the previous pane. No draft or control channel follows a device change. */
function useAgent(agent: AgentInfo | undefined): void {
  const id = agent?.id ?? null;
  if (state.agentId === id) return;
  state.agentId = id;
  state.agentFp = agentFingerprint(agent);
  resetHostState();
  state.tab = availableTabs(agent)[0] ?? 'overview';
}

/** Preserve the mounted section's reading position and release its subscriptions. */
function switchSection(next: Section, returnToProject = false): void {
  if (state.pendingDeepLink) {
    state.pendingDeepLink = null;
    if (next === 'ai') {
      state.projectOrigin = null;
      aiExplorer.showList();
      setHashRoute('ai');
      render();
      return;
    }
  }
  if (next === 'ai' && state.section === 'ai') {
    state.projectOrigin = null;
    aiExplorer.showList();
    setHashRoute('ai');
    return;
  }
  // Top-level tabs and links always lead to the overview. Only the back
  // action in a conversation restores the project and its reading position.
  if (!returnToProject && next === 'projects') {
    projectBoard.home(activeBoard()?.selectedMachine ?? boardHost.current());
  }
  if (next === state.section) {
    setHashRoute(next);
    return;
  }
  // Tear down any live subscriptions mounted by the section we are leaving.
  disposePane();
  state.projectOrigin = null;
  if (next !== 'machines') {
    const a = currentAgent();
    if (next === 'ai' ? !hasAi(a) : !state.peers.some(hasAi)) {
      state.section = 'machines';
      state.machinesNotice = fallbackSectionNotice();
      toast('this machine does not advertise the ai capability');
      render();
      return;
    }
    state.section = next;
    state.machinesNotice = '';
    setHashRoute(next);
  } else {
    state.section = 'machines';
    setHashRoute('machines');
  }
  state.tab = availableTabs(currentAgent())[0] ?? 'overview';
  render();
}

/** Select the machine whose sessions/panels are shown (host list + machine filter). */
function selectAgent(id: string): void {
  if (!id || id === state.agentId) return;
  const agent = state.peers.find(p => p.id === id);
  if (!agent) return;
  disposePane();
  useAgent(agent);
  ensureSection();
  if (state.section === 'ai') setHashRoute('ai');
  render();
}

/* --------------------------------------------------------------- dispatch */

function disposePane(reason?: 'disconnect'): void {
  fileDocumentViewer?.dispose();
  fileDocumentViewer = undefined;
  disposeFilePreview?.();
  disposeFilePreview = undefined;
  closeRename();
  activeBoard()?.unmount();
  try {
    ov.sub?.close();
  } catch {
    /* ignore */
  }
  ov.sub = null;
  try {
    term.sub?.close();
  } catch {
    /* ignore */
  }
  term.sub = null;
  aiExplorer.deactivate(reason);
  disposeTerminal();
}

function resetHostState(): void {
  state.projectOrigin = null;
  ov = freshOverview();
  procs = freshProcs();
  svc = freshServices();
  term = freshTerminal();
  files = freshFiles();
  // Following a row in the merged list changes the command target only.
  // Logout and navigation from other sections still discard the entire list.
  aiExplorer.reset({ keepMergedList: state.connected && state.section === 'ai' });
}

function render(): void {
  if (!state.client || !state.connected) return renderLogin();
  renderApp();
}

/** Parse a hub connection code printed by the Hub with `--show-connection`. */
function parseConnectionCode(
  raw: string,
): { url: string; room: string; token: string; e2e: string } | null {
  const text = raw.trim();
  if (!text) return null;
  let parsed: URL;
  try {
    const codeMatch = /^(aiomne|aideskhive|fleetkit):\/\//i.exec(text);
    if (codeMatch) {
      const rest = text.slice(codeMatch[0].length);
      const parts = rest.split('?');
      const authorityPath = (parts[0] ?? '').replace(/\/+$/, '');
      const query = parts[1] ?? '';
      if (!authorityPath) return null;
      const hostPart = authorityPath.split('/')[0] ?? '';
      const local = /^(localhost|127\.0\.0\.1|\[::1\])(:|$)/i.test(hostPart);
      parsed = new URL(`${local ? 'ws' : 'wss'}://${authorityPath}`);
      parsed.search = query;
    } else if (/^(wss?|https?):\/\//i.test(text)) {
      parsed = new URL(text);
      if (parsed.protocol === 'https:') parsed.protocol = 'wss:';
      else if (parsed.protocol === 'http:') parsed.protocol = 'ws:';
    } else {
      return null;
    }
  } catch {
    return null;
  }
  const token = parsed.searchParams.get('token') ?? '';
  if (!token) return null;
  const pathname = parsed.pathname.replace(/\/+$/, '');
  return {
    url: `${parsed.protocol}//${parsed.host}${pathname}`,
    room: parsed.searchParams.get('room') || 'main',
    token,
    e2e: parsed.searchParams.get('e2e') || '',
  };
}

function updateLoginDestination(): void {
  const section = parseHashRoute(location.hash)?.section ?? 'projects';
  const label = sections.find(([id]) => id === section)![1];
  document.querySelectorAll<HTMLElement>('#login-nav [data-destination]').forEach(el => {
    el.setAttribute('aria-current', el.dataset.destination === section ? 'page' : 'false');
  });
  const submit = document.getElementById('login-submit-text');
  if (submit) submit.textContent = state.connecting ? '正在连接…' : '连接并打开' + label;
}

function renderLogin(): void {
  const s = savedCreds();
  app.innerHTML = `
    <div class="login">
      <form class="card" id="connect-form">
        <div class="login-brand"><span class="logo">${BRAND_MARK}</span><h1>AIOmne</h1></div>
        <h2>连接到工作区</h2>
        <nav id="login-nav" aria-label="连接后打开">
          ${sections.map(([section, label, symbol]) =>
            `<a href="#${section}" data-destination="${section}">${icon(symbol,18)}${label}</a>`).join('')}
        </nav>
        <label>连接码<input type="password" name="code" placeholder="粘贴 aiomne://… 连接码" spellcheck="false" autocomplete="off" /></label>
        <div class="login-hint">粘贴后会自动填入连接信息，也可以手动填写下方内容。</div>
        <div class="login-pair"><label>Hub 地址<input name="url" value="${esc(s.url)}" placeholder="ws://127.0.0.1:8787" spellcheck="false" /></label>
        <label>房间<input name="room" value="${esc(s.room)}" placeholder="main" spellcheck="false" /></label></div>
        <label>访问令牌<input name="token" type="password" value="${esc(s.token)}" placeholder="Token" /></label>
        <label>端到端加密密钥<input name="e2e" type="password" value="${esc(s.e2e)}" placeholder="机器启用加密时填写" /></label>
        <div class="login-hint">密钥保存在受管机器的 <code>~/.aiomne/e2e-secret.txt</code></div>
        <button type="submit" ${state.connecting ? 'disabled' : ''}><span id="login-submit-text"></span> ${icon('chevron')}</button>
        ${
          state.loginError
            ? `<div class="err">${state.loginErrorCode ? `<span class="err-code">${esc(state.loginErrorCode)}</span> ` : ''}${esc(
                state.loginError,
              )}</div>`
            : ''
        }
        <div class="login-hint">${icon('lock', 13)} 凭据保存在当前浏览器，用于断线重连。</div>
      </form>
    </div>`;

  updateLoginDestination();
  const form = document.getElementById('connect-form') as HTMLFormElement | null;
  if (!form) return;
  const field = (name: string): HTMLInputElement | null => form.elements.namedItem(name) as HTMLInputElement | null;
  const fillFromCode = (raw: string): boolean => {
    const code = parseConnectionCode(raw);
    if (!code) return false;
    const set = (name: string, value: string): void => {
      const el = field(name);
      if (el) el.value = value;
    };
    set('url', code.url);
    set('room', code.room);
    set('token', code.token);
    if (code.e2e) set('e2e', code.e2e);
    return true;
  };
  const codeInput = field('code');
  if (codeInput) {
    codeInput.addEventListener('input', () => {
      fillFromCode(codeInput.value);
    });
    codeInput.addEventListener('paste', () => {
      window.setTimeout(() => fillFromCode(codeInput.value), 0);
    });
  }
  form.onsubmit = (e) => {
    e.preventDefault();
    // A pasted connection code wins over whatever is still in the other fields.
    if (codeInput?.value.trim()) fillFromCode(codeInput.value);
    const fd = new FormData(form);
    const creds: Creds = {
      url: String(fd.get('url') || '').trim(),
      room: String(fd.get('room') || '').trim() || 'main',
      e2e: String(fd.get('e2e') || '').trim(),
      token: String(fd.get('token') || ''),
    };
    if (!creds.url) {
      state.loginError = '请填写 Hub 地址';
      state.loginErrorCode = 'BAD_REQUEST';
      renderLogin();
      return;
    }
    state.loginError = '';
    state.loginErrorCode = '';
    state.connecting = true;
    renderLogin();
    try { localStorage.removeItem(LS + '.paired'); } catch { /* private mode */ }
    void connectWith(creds).catch((err: unknown) => {
      state.connecting = false;
      state.reconnecting = false;
      state.client = null;
      state.connected = false;
      const ui = toUiError(err);
      state.loginError = ui.detail || ui.text;
      state.loginErrorCode = ui.code || '';
      renderLogin();
    });
  };
}

/* ------------------------------------------------------------ app shell */

function renderApp(projectSession?: { provider: string; id: string }): void {
  ensureSection();
  const a = currentAgent();
  const aiSection = state.section === 'ai';
  const board = activeBoard();
  const tabs = availableTabs(a);
  if (!tabs.includes(state.tab)) state.tab = tabs[0] ?? 'overview';
  const aiAllowed = Boolean(a && hasAi(a));

  app.innerHTML = `
    <div class="shell">
      <header>
        <div class="brand"><span class="logo">${BRAND_MARK}</span><strong>AIOmne</strong></div>
        <nav class="app-nav" id="app-nav" aria-label="切换工作区">
          ${sections.map(([section, label, symbol]) => {
            const selected = state.section === section;
            const enabled = section === 'machines' || (section === 'ai' ? aiAllowed : state.peers.some(hasAi));
            return `<button class="app-nav-btn ${selected ? 'on' : ''}" data-section="${section}" aria-pressed="${selected}"
              ${enabled ? '' : 'disabled title="暂无支持 AI 会话的在线机器"'}>${icon(symbol)} ${label}</button>`;
          }).join('')}
        </nav>
        <span class="spacer"></span>
        <span class="muted" id="busy-slot">${state.busy > 0 ? '处理中…' : ''}</span>
        ${aiSection ? '<span id="ai-overview"></span>' : ''}
        <span id="conn-status" class="conn"></span>
        <button id="link-manager-open" class="ghost" title="设备配对与分享管理" aria-label="设备配对与分享管理">${icon('link',17)}<span>配对与分享</span></button>
        <button id="logout" class="ghost mini-icon" title="退出登录" aria-label="退出登录">${icon('logout',17)}</button>
      </header>
      <div id="codex-inbox" role="status" aria-live="polite" hidden></div>
      <div id="errbar" class="errbar hidden"></div>
      ${board ? '<main id="project-board" aria-label="项目控制台"></main>' : aiSection ? aiSectionHtml(a) : machinesSectionHtml(a, tabs)}
    </div>`;

  wireShell();
  codexInbox.paint();
  renderErrorBar();
  updateConnStatus();
  if (state.pendingDeepLink) {
    wireSessionLookup(state.pendingDeepLink.link);
  } else if (board) {
    board.mount(document.getElementById('project-board')!);
  } else if (aiSection) {
    aiExplorer.wire(projectSession);
    paintAiOverview();
  } else if (a) {
    wirePane(a);
  }
}

/** The AI workspace: compact "AI 概览" strip + the full-height session explorer. */
function aiSectionHtml(a: AgentInfo | undefined): string {
  if (state.pendingDeepLink) {
    const { message, choices } = state.pendingDeepLink;
    const buttons = choices.map(machine => {
      const peer = state.peers.find(p => p.id === machine);
      return `<button class="ghost primary" data-session-machine="${esc(machine)}">${esc(peer?.name || machine)}</button>`;
    }).join('');
    return `<div class="ai-section"><div class="ai-empty empty-state ai-reading" role="status">
      <strong>打开会话</strong><span>${esc(message)}</span>
      <div class="ai-reading-actions">${buttons}
        <button class="ghost" id="session-exit">${a && hasAi(a) ? '返回列表' : '查看机器'}</button>
        <button class="ghost" id="session-retry">重试</button>
      </div></div></div>`;
  }
  if (!a) {
    return `<div class="ai-section"><div class="muted pad">暂无在线机器，请检查本地 AIOmne 服务。</div></div>`;
  }
  return `<div class="ai-section" id="ai-section">
    <div class="ai-workspace" id="ai-workspace">${aiExplorer.render()}</div>
  </div>`;
}

/** The secondary machine-monitoring section: host list + the five machine panels. */
function machinesSectionHtml(a: AgentInfo | undefined, tabs: Tab[]): string {
  return `<div class="layout machines">
    <aside aria-label="选择机器">
      <div id="hosts">${hostsHtml()}</div>
      <div class="machine-room">${icon('network')}<span class="truncate">房间 · ${esc(state.cfg?.room || '—')}</span></div>
    </aside>
    <main>
      ${
        state.machinesNotice
          ? `<div class="notice small machines-notice" id="machines-notice">${esc(state.machinesNotice)}</div>`
          : ''
      }
      ${a ? `<div class="machine-heading">
        <h1 class="truncate" title="${esc(a.name)}">${esc(a.name)}</h1>
        <span class="machine-platform">${esc(machinePlatform(a.os))} · ${esc(a.arch)}</span>
        <span class="machine-access ${esc(a.mode ?? 'plan')}" title="权限模式只能在机器本地调整">${machineAccess(a.mode)}</span>
      </div>
      <nav class="tabs" id="tabs" aria-label="机器工具">${tabsHtml(tabs)}</nav>` : ''}
      <div id="pane">${a ? renderPane(a) : `<div class="machine-empty">${icon('monitor', 32)}
        <strong>暂无在线机器</strong><span>在目标机器上启动 AIOmne 客户端，连接到同一房间后即可查看。</span></div>`}</div>
    </main>
  </div>`;
}

function paintAiOverview(): void {
  const el = document.getElementById('ai-overview');
  if (!el) return;
  const { pendingApprovals } = aiExplorer.overview();
  el.innerHTML = pendingApprovals ? `<span class="approval-alert">${fmtNum(pendingApprovals)} 项待审批</span>` : '';
}

function wireSessionLookup(link: SessionLink): void {
  document.getElementById('session-exit')!.onclick = () => switchSection(hasAi(currentAgent()) ? 'ai' : 'machines');
  document.getElementById('session-retry')!.onclick = () => openSessionLink(link, true);
  document.querySelectorAll<HTMLButtonElement>('[data-session-machine]').forEach(button => {
    button.onclick = () => openSessionLink({ ...link, machineId: button.dataset.sessionMachine }, true);
  });
}

/** A reload, reconnect or hash navigation must choose the device before mounting its explorer. */
function openSessionLink(link: SessionLink, reveal = false): void {
  state.section = 'ai';
  const agent = state.peers.find(p => p.id === link.machineId && hasAi(p));
  if (agent) {
    state.pendingDeepLink = null;
    useAgent(agent);
    setHashRoute('ai', link.provider, link.id);
    renderApp();
    aiExplorer.selectSession(link.provider, link.id, reveal);
    return;
  }

  const machines = state.peers.filter(hasAi).map(p => p.id);
  const pending = {
    link, choices: [] as string[],
    message: link.machineId ? '会话所属机器暂时不可用。恢复连接后会自动打开。'
      : machines.length ? '正在查找会话所属的机器…' : '暂无在线机器。恢复连接后会自动查找。',
  };
  state.pendingDeepLink = pending;
  renderApp();
  if (link.machineId || !machines.length) return;
  void locateSession(link, machines, (machine, args) => callAgentOp(machine, 'ai.sessions', args, 15_000))
    .then(({ matches, incomplete }) => {
      // Navigation, logout and peer changes all invalidate a previous lookup.
      if (state.pendingDeepLink !== pending || !state.connected) return;
      if (matches.length === 1 && !incomplete) {
        openSessionLink({ ...link, machineId: matches[0] }, reveal);
        return;
      }
      pending.choices = matches;
      pending.message = matches.length > 1 ? '多台机器上有相同的会话，请选择要打开的机器。'
        : incomplete && matches.length ? '部分机器未能完成查询。可重试，或选择已找到会话的机器。'
        : incomplete ? '部分机器未能完成查询，请稍后重试。'
        : '在线机器上没有找到这条会话。请确认原机器已连接，或返回列表查找。';
      renderApp();
    });
}

function machinePlatform(os: string): string {
  return os === 'win32' ? 'Windows' : os === 'darwin' ? 'macOS' : os === 'linux' ? 'Linux' : os;
}

function machineAccess(mode: AgentMode | undefined): string {
  return mode === 'edit' ? '可编辑' : mode === 'bypass' ? '完全访问' : '只读';
}

function hostsHtml(): string {
  return `<div class="machine-list-title">机器列表 <span>${state.peers.length}</span></div>` + state.peers
    .map((p) => {
      const online = p.connections === undefined || p.connections > 0;
      const selected = p.id === state.agentId;
      const title = [p.name, p.id, machineAccess(p.mode), p.version && 'v' + p.version, ...p.tags, ...Object.keys(capsOf(p))].filter(Boolean).join(' · ');
      return `<button class="host ${selected ? 'on' : ''}" data-agent="${esc(p.id)}" aria-pressed="${selected}" title="${esc(title)}">
        <span class="machine-icon">${icon(p.os === 'linux' ? 'server' : 'monitor', 19)}
          <span class="dot ${online ? 'ok' : 'bad'}" role="img" aria-label="${online ? '在线' : '离线'}"></span>
        </span>
        <span class="machine-copy">
          <span class="name">${esc(p.name)}</span>
          <span class="meta">${esc(machinePlatform(p.os))} · ${esc(p.arch)}${p.connections && p.connections > 1 ? ` · ${p.connections} 个连接` : ''}
            ${p.tags.length ? ` · ${esc(p.tags.join(' / '))}` : ''}</span>
        </span>
      </button>`;
    })
    .join('');
}

function tabsHtml(tabs: Tab[]): string {
  const icons = { overview: 'chart', processes: 'activity', services: 'layers', terminal: 'terminal', files: 'folder' };
  return tabs
    .map(
      (t) =>
        `<button class="tab ${state.tab === t ? 'on' : ''}" data-tab="${t}" aria-pressed="${state.tab === t}">
          ${icon(icons[t])}${TAB_LABEL[t]}</button>`,
    )
    .join('');
}

function wireShell(): void {
  const links = document.getElementById('link-manager-open');
  if (links) links.onclick = () => void showLinks();
  const logoutBtn = document.getElementById('logout');
  if (logoutBtn) logoutBtn.onclick = () => logout();
  document.querySelectorAll<HTMLElement>('#app-nav [data-section]').forEach((el) => {
    el.onclick = () => {
      const section = el.dataset.section as Section | undefined;
      if (!section) return;
      switchSection(section);
    };
  });
  wireHosts();
  document.querySelectorAll<HTMLElement>('#tabs [data-tab]').forEach((el) => {
    el.onclick = () => {
      const tab = el.dataset.tab as Tab | undefined;
      if (!tab || tab === state.tab) return;
      disposePane();
      state.tab = tab;
      render();
    };
  });
}

function wireHosts(): void {
  const hosts = document.getElementById('hosts');
  if (!hosts) return;
  hosts.querySelectorAll<HTMLElement>('[data-agent]').forEach((el) => {
    el.onclick = () => {
      const id = el.dataset.agent;
      if (id) selectAgent(id);
    };
  });
}

function updateHostsDom(): void {
  const hosts = document.getElementById('hosts');
  if (!hosts) return;
  hosts.innerHTML = hostsHtml();
  wireHosts();
}

function updateTabsDom(): void {
  const nav = document.getElementById('tabs');
  if (!nav) return;
  const tabs = availableTabs(currentAgent());
  nav.innerHTML = tabsHtml(tabs);
  nav.querySelectorAll<HTMLElement>('[data-tab]').forEach((el) => {
    el.onclick = () => {
      const tab = el.dataset.tab as Tab | undefined;
      if (!tab || tab === state.tab) return;
      disposePane();
      state.tab = tab;
      render();
    };
  });
}

function renderPane(a: AgentInfo): string {
  switch (state.tab) {
    case 'overview':
      return renderOverview(a);
    case 'processes':
      return renderProcesses();
    case 'services':
      return renderServices();
    case 'terminal':
      return renderTerminal(a);
    case 'files':
      return renderFiles(a);
    default:
      return '<div class="muted pad">无法识别该标签页。</div>';
  }
}

function wirePane(a: AgentInfo): void {
  document.querySelector('.machines .host.on')?.scrollIntoView({ block: 'nearest', inline: 'nearest' });
  switch (state.tab) {
    case 'overview':
      return wireOverview(a);
    case 'processes':
      return wireProcesses(a);
    case 'services':
      return wireServices(a);
    case 'terminal':
      return wireTerminal(a);
    case 'files':
      return wireFiles(a);
  }
}

/* ------------------------------------------------------------- overview */

function sysHtml(a: AgentInfo): string {
  const s = ov.sys;
  const platform = machinePlatform(s?.platform ?? a.os);
  const release = s?.osRelease ?? '';
  const rows: [string, string][] = [
    ['主机名', s?.hostname || a.name],
    ['操作系统', release.startsWith(platform) ? release : [platform, release].filter(Boolean).join(' · ')],
    ['处理器', s?.cpuModel ? `${s.cpuModel}${s.cpuCount ? ' × ' + s.cpuCount : ''}` : a.arch],
    ['物理内存', fmtBytes(s?.memTotal)],
    ['客户端', `v${a.version || '—'} · ${a.id.slice(0, 8)}`],
  ];
  if (s) rows.push(['Node.js', s.nodeVersion], ['用户目录', s.home], ['工作目录', s.cwd]);
  if (a.connectedAt) rows.push(['连接时间', fmtTime(a.connectedAt)]);
  const caps = Object.entries(capsOf(a));
  return `<dl class="kv">${rows
    .map(([key, value]) => `<dt>${esc(key)}</dt><dd title="${esc(value)}">${esc(value)}</dd>`)
    .join('')}</dl>
    <details class="machine-caps">
      <summary>${icon('chevron', 14)} 客户端能力 · ${caps.length}</summary>
      <div class="caps-row">${caps.map(([key, version]) => `<span class="cap" title="${esc(key)}@${esc(version)}">${esc(key)}</span>`).join('') || '暂无可用能力'}</div>
    </details>
    ${ov.error ? `<div class="err-text small">${esc(ov.error)}</div>` : ''}`;
}

function memCardHtml(): string {
  const s = ov.sample;
  if (!s?.mem) return '<span class="muted">暂无内存数据</span>';
  const m = s.mem;
  return `<div class="metric-big">${fmtBytes(m.used)}<small> / ${fmtBytes(m.total)}</small></div>
    <div class="meter"><i style="width:${clampPct(m.usage)}%"></i></div>
    <dl class="kv compact">
      <dt>可用</dt><dd>${fmtBytes(m.free)}</dd>
      ${s.swap ? `<dt>交换空间</dt><dd>${fmtBytes(s.swap.used)} / ${fmtBytes(s.swap.total)}</dd>` : ''}
    </dl>`;
}

function disksHtml(): string {
  if (!ov.sample?.disks?.length) return '<span class="muted">暂无磁盘数据</span>';
  return ov.sample.disks
    .map((d) => `<div class="disk">
      <div class="disk-h"><span class="mono truncate" title="${esc(d.mount)}">${esc(d.mount)}</span><b>${fmtPct(d.usage)}</b></div>
      <div class="meter"><i style="width:${clampPct(d.usage)}%"></i></div>
      <div class="muted">${fmtBytes(d.used)} / ${fmtBytes(d.total)}</div>
    </div>`)
    .join('');
}

function netHtml(): string {
  const net = ov.sample?.net;
  if (!net) return '<span class="muted">暂无网络数据</span>';
  return `<div class="machine-net">${[['接收', net.rxBps], ['发送', net.txBps]].map(([label, bytes]) =>
    `<div><span class="muted">${label}</span><b>${fmtBytes(Number(bytes))}<small>/s</small></b></div>`,
  ).join('')}</div>`;
}

function loadHtml(): string {
  const s = ov.sample;
  if (!s) return '<span class="muted">暂无负载数据</span>';
  const load = s.load?.length ? s.load.map((n) => Number(n).toFixed(2)).join(' · ') : '—';
  return `<div class="metric-big" title="运行时长">${fmtUptime(s.uptimeSec)}</div>
    <dl class="kv compact">
      <dt title="过去 1、5 和 15 分钟的平均负载">平均负载</dt><dd>${esc(load)}</dd>
      ${s.tempC != null ? `<dt>温度</dt><dd>${Number(s.tempC).toFixed(1)} °C</dd>` : ''}
      ${s.battery ? `<dt>电量</dt><dd>${s.battery.percent.toFixed(0)}%${s.battery.charging ? ' · 充电中' : ''}</dd>` : ''}
      <dt>采样时间</dt><dd title="${esc(fmtTime(s.ts))}">${esc(new Date(s.ts).toLocaleTimeString())}</dd>
    </dl>`;
}

function renderOverview(a: AgentInfo): string {
  const hasMetrics = hasCap(a, 'metrics', 'metrics.stream');
  const canStream = hasCap(a, 'metrics.stream');
  const title = (name: string, label: string) => `<span class="machine-card-title">${icon(name, 17)}${label}</span>`;
  return `<section class="pane ov">
    <div class="ov-top">
      <div class="card live-card">
        <div class="card-h">
          ${title('activity', '资源使用率')}
          <span class="right">
            <span class="dot ${ov.sub ? 'live' : 'idle'}" id="ov-live-dot"></span>
            <span class="muted" id="ov-live-text">${canStream ? '连接中' : hasMetrics ? '快照' : '不可用'}</span>
            ${hasMetrics ? `<button class="ghost sm" id="ov-refresh" title="刷新资源数据" aria-label="刷新资源数据">${icon('refresh', 15)}</button>` : ''}
          </span>
        </div>
        ${hasMetrics ? `
          <div class="legend">
            <span><i class="sw cpu"></i>CPU <b id="ov-cpu">—</b></span>
            <span><i class="sw mem"></i>内存 <b id="ov-mem">—</b></span>
          </div>
          <div class="chart-wrap"><canvas id="chart" height="210" role="img" aria-label="CPU 和内存使用率趋势"></canvas>
            <div class="chart-empty" id="chart-empty">等待采样…</div>
          </div>
          <div class="cores-row"><span>各核心占用</span><div class="cores" id="ov-cores"></div><span id="ov-cpu-count"></span></div>`
        : '<div class="notice">当前客户端未启用资源监控，暂时无法查看实时数据。</div>'}
      </div>
      <div class="card machine-system">
        <div class="card-h">${title('monitor', '系统信息')}<span class="right muted" id="ov-sys-state"></span></div>
        <div id="ov-sys">${sysHtml(a)}</div>
      </div>
    </div>
    ${hasMetrics ? `<div class="ov-bottom">
      <div class="card"><div class="card-h">${title('memory', '内存分配')}</div><div id="ov-mem-card">${memCardHtml()}</div></div>
      <div class="card"><div class="card-h">${title('disk', '磁盘空间')}</div><div id="ov-disks">${disksHtml()}</div></div>
      <div class="card"><div class="card-h">${title('network', '网络速率')}</div><div id="ov-net">${netHtml()}</div></div>
      <div class="card"><div class="card-h">${title('clock', '运行时长')}</div><div id="ov-load">${loadHtml()}</div></div>
    </div>` : ''}
  </section>`;
}

function wireOverview(a: AgentInfo): void {
  const refresh = document.getElementById('ov-refresh');
  if (refresh) refresh.onclick = () => void refreshSnapshot(a);
  if (!ov.tried && !ov.loading) void loadOverview(a, false);
  else if (state.connected) {
    updateSysDom(a);
    updateMetricDom();
    drawChart();
    startMetrics(a);
  }
}

async function loadOverview(a: AgentInfo, force: boolean): Promise<void> {
  if (ov.loading) return;
  if (!force && ov.tried) return;
  ov.loading = true;
  ov.tried = true;
  ov.error = '';
  updateSysState('加载中…');
  try {
    if (hasCap(a, 'sys.info')) {
      try {
        ov.sys = await callOp<SysInfo>('sys.info', {}, 20_000);
        updateSysDom(a);
      } catch (e) {
        ov.error = toUiError(e).detail || toUiError(e).text;
        reportError('sys.info', e);
        updateSysDom(a);
      }
    }
    if (hasCap(a, 'metrics', 'metrics.stream')) {
      try {
        const snap = await callOp<MetricsSample>('metrics.snapshot', {}, 20_000);
        onMetricSample(snap);
      } catch (e) {
        reportError('metrics.snapshot', e);
      }
    }
  } finally {
    ov.loading = false;
    updateSysState('');
    if (state.tab === 'overview') {
      updateMetricDom();
      drawChart();
      startMetrics(a);
    }
  }
}

async function refreshSnapshot(a: AgentInfo): Promise<void> {
  if (!hasCap(a, 'metrics', 'metrics.stream')) {
    reportError('metrics.snapshot', { code: 'UNSUPPORTED', message: '当前客户端未启用资源监控' });
    return;
  }
  try {
    const snap = await callOp<MetricsSample>('metrics.snapshot', {}, 20_000);
    onMetricSample(snap);
  } catch (e) {
    reportError('metrics.snapshot', e);
  }
}

function startMetrics(a: AgentInfo): void {
  if (ov.sub || !hasCap(a, 'metrics.stream') || !state.client || !state.connected) return;
  try {
    ov.sub = state.client.subscribe<MetricsSample>(
      a.id,
      'metrics',
      { intervalMs: 1000 },
      {
        onEvent: (sample, seq) => {
          void seq;
          onMetricSample(sample);
        },
        onGap: (from, to) => {
          const txt = document.getElementById('ov-live-text');
          if (txt) txt.textContent = `缺少采样 ${from}–${to}`;
        },
      },
    );
    updateLiveStatus();
  } catch (e) {
    reportError('metrics', e);
  }
}

function onMetricSample(sample: MetricsSample | null | undefined): void {
  if (!sample || typeof sample !== 'object' || !sample.mem) return;
  ov.sample = sample;
  const cpu = Number(sample.cpu?.usage) || 0;
  const mem = Number(sample.mem.usage) || 0;
  ov.points.push({ ts: Number(sample.ts) || Date.now(), cpu, mem });
  if (ov.points.length > CHART_POINTS) ov.points.splice(0, ov.points.length - CHART_POINTS);
  if (state.tab === 'overview') {
    updateMetricDom();
    drawChart();
  }
}

function updateSysState(text: string): void {
  const el = document.getElementById('ov-sys-state');
  if (el) el.textContent = text;
}

function updateSysDom(a: AgentInfo): void {
  const el = document.getElementById('ov-sys');
  if (el) el.innerHTML = sysHtml(a);
}

function updateLiveStatus(): void {
  const txt = document.getElementById('ov-live-text');
  const dot = document.getElementById('ov-live-dot');
  if (txt && document.getElementById('chart')) txt.textContent = ov.sub ? '实时 · 每秒' : '快照';
  if (dot) dot.className = `dot ${ov.sub ? 'live' : 'idle'}`;
}

function updateMetricDom(): void {
  const s = ov.sample;
  const cpuEl = document.getElementById('ov-cpu');
  const memEl = document.getElementById('ov-mem');
  const countEl = document.getElementById('ov-cpu-count');
  const sys = ov.sys;
  if (cpuEl) cpuEl.textContent = s ? fmtPct(s.cpu?.usage) : '—';
  if (memEl) memEl.textContent = s ? fmtPct(s.mem?.usage) : '—';
  if (countEl) countEl.textContent = sys?.cpuCount ? `${sys.cpuCount} 核` : '';
  const memCard = document.getElementById('ov-mem-card');
  if (memCard) memCard.innerHTML = memCardHtml();
  const disks = document.getElementById('ov-disks');
  if (disks) disks.innerHTML = disksHtml();
  const net = document.getElementById('ov-net');
  if (net) net.innerHTML = netHtml();
  const load = document.getElementById('ov-load');
  if (load) load.innerHTML = loadHtml();
  const cores = document.getElementById('ov-cores');
  if (cores) {
    const perCore = s?.cpu?.perCore;
    cores.innerHTML =
      Array.isArray(perCore) && perCore.length
        ? perCore
            .slice(0, 16)
            .map((p, i) => `<span class="core" title="核心 ${i + 1} · ${fmtPct(p)}"><i style="height:${Math.max(2, clampPct(p)).toFixed(1)}%"></i></span>`)
            .join('')
        : '';
  }
  const empty = document.getElementById('chart-empty');
  if (empty) empty.style.display = ov.points.length ? 'none' : 'flex';
  updateLiveStatus();
}

function drawChart(): void {
  const cv = document.getElementById('chart') as HTMLCanvasElement | null;
  if (!cv) return;
  const wrap = cv.parentElement;
  if (!wrap) return;
  const w = wrap.clientWidth;
  const h = wrap.clientHeight || 210;
  if (w < 48) return;
  const dpr = window.devicePixelRatio || 1;
  const pw = Math.floor(w * dpr);
  const ph = Math.floor(h * dpr);
  if (cv.width !== pw || cv.height !== ph) {
    cv.width = pw;
    cv.height = ph;
    cv.style.width = `${w}px`;
    cv.style.height = `${h}px`;
  }
  const ctx = cv.getContext('2d');
  if (!ctx) return;
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  ctx.clearRect(0, 0, w, h);

  const padL = 38;
  const padR = 10;
  const padT = 10;
  const padB = 24;
  const plotW = w - padL - padR;
  const plotH = h - padT - padB;

  ctx.strokeStyle = 'rgba(154, 160, 170, 0.14)';
  ctx.lineWidth = 1;
  ctx.fillStyle = '#929eae';
  ctx.font = '11px system-ui, sans-serif';
  ctx.textAlign = 'right';
  ctx.textBaseline = 'middle';
  for (const pct of [0, 25, 50, 75, 100]) {
    const y = padT + plotH - (pct / 100) * plotH;
    ctx.beginPath();
    ctx.moveTo(padL, y);
    ctx.lineTo(w - padR, y);
    ctx.stroke();
    ctx.fillText(`${pct}%`, padL - 7, y);
  }

  const pts = ov.points;
  // Use sample timestamps so refreshes and reconnects show the real time span.
  const latest = pts.at(-1)?.ts ?? 0;
  const first = pts[0]?.ts ?? latest;
  const span = latest - first;
  ctx.textAlign = 'left';
  ctx.textBaseline = 'top';
  if (span > 0) ctx.fillText(`-${Math.max(1, Math.round(span / 1000))}s`, padL, h - padB + 8);
  ctx.textAlign = 'right';
  ctx.fillText(ov.sub ? '现在' : '最新', w - padR, h - padB + 8);

  if (pts.length === 0) return;
  const xFor = (i: number): number => {
    const ratio = span > 0 ? ((pts[i]?.ts ?? latest) - first) / span : 1;
    return padL + Math.min(1, Math.max(0, ratio)) * plotW;
  };
  const yFor = (pct: number): number => padT + plotH - (clampPct(pct) / 100) * plotH;

  // CPU area fill
  ctx.beginPath();
  for (let i = 0; i < pts.length; i++) {
    const p = pts[i];
    if (!p) continue;
    const x = xFor(i);
    const y = yFor(p.cpu);
    if (i === 0) ctx.moveTo(x, y);
    else ctx.lineTo(x, y);
  }
  const lastX = xFor(pts.length - 1);
  const firstX = xFor(0);
  ctx.lineTo(lastX, padT + plotH);
  ctx.lineTo(firstX, padT + plotH);
  ctx.closePath();
  const grad = ctx.createLinearGradient(0, padT, 0, padT + plotH);
  grad.addColorStop(0, 'rgba(130, 170, 255, 0.32)');
  grad.addColorStop(1, 'rgba(130, 170, 255, 0.02)');
  ctx.fillStyle = grad;
  ctx.fill();

  const series = (get: (p: MetricPoint) => number, color: string): void => {
    ctx.beginPath();
    for (let i = 0; i < pts.length; i++) {
      const p = pts[i];
      if (!p) continue;
      const x = xFor(i);
      const y = yFor(get(p));
      if (i === 0) ctx.moveTo(x, y);
      else ctx.lineTo(x, y);
    }
    ctx.strokeStyle = color;
    ctx.lineWidth = 2;
    ctx.lineJoin = 'round';
    ctx.stroke();
    const last = pts[pts.length - 1];
    if (last) {
      ctx.beginPath();
      ctx.arc(xFor(pts.length - 1), yFor(get(last)), 2.6, 0, Math.PI * 2);
      ctx.fillStyle = color;
      ctx.fill();
    }
  };
  const styles = getComputedStyle(cv);
  series((p) => p.cpu, styles.getPropertyValue('--series-cpu').trim());
  series((p) => p.mem, styles.getPropertyValue('--series-mem').trim());
}

/* ------------------------------------------------------------- processes */

function renderProcesses(): string {
  return `<section class="pane">
    <div class="row toolbar">
      <button id="proc-refresh" class="ghost">${icon('refresh', 15)}刷新</button>
      <span class="muted" id="proc-count">${procs.loaded ? `${procs.total} 个进程` : ''}</span>
      <span class="spacer"></span>
      <input id="proc-filter" class="filter" placeholder="搜索进程、PID 或命令" aria-label="搜索进程" value="${esc(procs.query)}" spellcheck="false" />
    </div>
    <div class="table-wrap">
      <table class="tbl" id="proc-table">
        <thead><tr>
          <th>PID</th><th>名称</th>
          <th class="num sortable ${procs.sort === 'cpu' ? 'sorted' : ''}" data-sort="cpu">CPU %</th>
          <th class="num sortable ${procs.sort === 'mem' ? 'sorted' : ''}" data-sort="mem">内存 %</th>
          <th>用户</th><th>启动时间</th><th>命令</th><th class="num">操作</th>
        </tr></thead>
        <tbody id="proc-body">${procRowsHtml()}</tbody>
      </table>
    </div>
    ${writeHintFor('processes')}
  </section>`;
}

function writeHintFor(pane: 'processes' | 'services' | 'terminal' | 'files'): string {
  const a = currentAgent();
  if (pane === 'files') {
    return canWrite(a) ? '' : '<div class="notice">要编辑文件，请在这台机器上开启编辑权限。</div>';
  }
  if (canControlMachine(a)) return '';
  const action = { processes: '结束进程', services: '控制服务', terminal: '使用终端' }[pane];
  return `<div class="notice">要${action}，请在这台机器上开启完全访问。</div>`;
}

function procRowsHtml(): string {
  if (!procs.loaded) {
    return `<tr><td colspan="8" class="muted pad">${procs.busy ? '正在加载进程…' : '尚未加载'}</td></tr>`;
  }
  const q = procs.query.trim().toLowerCase();
  const list = procs.list.filter(
    (p) => !q || `${p.pid} ${p.name} ${p.command} ${p.user || ''}`.toLowerCase().includes(q),
  );
  if (!list.length) return `<tr><td colspan="8" class="muted pad">没有匹配的进程</td></tr>`;
  const writable = canControlMachine(currentAgent());
  return list
    .map(
      (p) => `<tr>
        <td class="mono">${p.pid}${p.ppid ? `<span class="muted tiny"> · PPID ${p.ppid}</span>` : ''}</td>
        <td class="pname" title="${esc(p.name)}">${esc(p.name)}</td>
        <td class="num"><span class="bar"><i style="width:${clampPct(p.cpu).toFixed(1)}%"></i></span>${fmtPct(p.cpu)}</td>
        <td class="num"><span class="bar mem"><i style="width:${clampPct(p.mem).toFixed(1)}%"></i></span>${fmtPct(p.mem)}</td>
        <td class="mono dim">${esc(p.user || '—')}</td>
        <td class="mono dim" title="${esc(fmtTime(p.started))}">${fmtAgo(p.started)}</td>
        <td class="cmd mono dim" title="${esc(p.command)}">${esc(p.command)}</td>
        <td class="num">${
          writable
            ? `<button class="ghost sm danger" data-kill="${p.pid}" data-name="${esc(p.name)}">结束</button>`
            : '<span class="muted tiny" title="结束进程需要完全访问">仅查看</span>'
        }</td>
      </tr>`,
    )
    .join('');
}

function wireProcesses(a: AgentInfo): void {
  const refresh = document.getElementById('proc-refresh');
  if (refresh) refresh.onclick = () => void loadProcs(a, true);
  const filter = document.getElementById('proc-filter') as HTMLInputElement | null;
  if (filter) {
    filter.oninput = () => {
      procs.query = filter.value;
      renderProcRows();
    };
  }
  document.querySelectorAll<HTMLElement>('#proc-table th[data-sort]').forEach((th) => {
    th.onclick = () => {
      const key = th.dataset.sort as SortKey | undefined;
      if (!key) return;
      procs.sort = key;
      void loadProcs(a, true);
      // Reflect sort marker immediately.
      document.querySelectorAll<HTMLElement>('#proc-table th[data-sort]').forEach((x) => {
        x.classList.toggle('sorted', x.dataset.sort === key);
      });
      renderProcRows();
    };
  });
  const body = document.getElementById('proc-body');
  if (body) {
    body.onclick = (e) => {
      const el = (e.target as HTMLElement).closest('button[data-kill]') as HTMLButtonElement | null;
      if (!el) return;
      const pid = Number(el.dataset.kill);
      const name = el.dataset.name || '';
      if (!Number.isFinite(pid)) return;
      void killProc(a, pid, name);
    };
  }
  if (!procs.tried) void loadProcs(a, false);
}

async function loadProcs(a: AgentInfo, force: boolean): Promise<void> {
  if (procs.busy) return;
  if (!force && procs.tried) return;
  procs.busy = true;
  procs.tried = true;
  renderProcRows();
  try {
    const res = await callOp<{ processes: ProcInfo[]; total: number }>(
      'proc.list',
      { sort: procs.sort, limit: 250 },
      30_000,
    );
    procs.list = Array.isArray(res?.processes) ? res.processes : [];
    procs.total = Number(res?.total) || procs.list.length;
    procs.loaded = true;
    const count = document.getElementById('proc-count');
    if (count) count.textContent = `${procs.total} 个进程`;
  } catch (e) {
    reportError('proc.list', e);
  } finally {
    procs.busy = false;
    renderProcRows();
  }
}

function renderProcRows(): void {
  const body = document.getElementById('proc-body');
  if (body) body.innerHTML = procRowsHtml();
}

async function killProc(a: AgentInfo, pid: number, name: string): Promise<void> {
  if (!canControlCurrent(a)) {
    reportError('proc.kill', { code: 'MODE_DENIED', message: '结束进程需要完全访问。' });
    return;
  }
  if (!window.confirm(`确定要在 ${a.name} 上结束 ${name}（PID ${pid}）吗？\n\n进程将立即结束，此操作无法撤销。`)) return;
  try {
    await callOp<{ pid: number; killed: boolean }>('proc.kill', { pid }, 20_000);
    toast(`已结束 ${name}（PID ${pid}）`);
    await loadProcs(a, true);
  } catch (e) {
    reportError('proc.kill', e);
  }
}

/* -------------------------------------------------------------- services */

function svcStateClass(state: string): string {
  const s = String(state || '').toLowerCase();
  if (/stop|inactive|dead|exited/.test(s)) return 'stopped';
  if (/run|active|started|online/.test(s)) return 'running';
  return 'unknown';
}

const SERVICE_ACTION = { start: '启动', stop: '停止', restart: '重启' };
const SERVICE_LABELS = new Map([
  ['running', '运行中'], ['stopped', '已停止'], ['inactive', '未运行'], ['active', '运行中'],
  ['auto', '自动'], ['automatic', '自动'], ['manual', '手动'], ['disabled', '已禁用'],
]);

function serviceLabel(value: string | undefined): string {
  return value ? SERVICE_LABELS.get(value.toLowerCase()) ?? value : '—';
}

function renderServices(): string {
  return `<section class="pane">
    <div class="row toolbar">
      <button id="svc-refresh" class="ghost">${icon('refresh', 15)}刷新</button>
      <span class="muted" id="svc-count">${svc.loaded ? `${svc.list.length} 个服务` : ''}</span>
      <span class="spacer"></span>
      <input id="svc-filter" class="filter" placeholder="搜索名称、状态或描述" aria-label="搜索服务" value="${esc(svc.query)}" spellcheck="false" />
    </div>
    <div class="table-wrap">
      <table class="tbl" id="svc-table">
        <thead><tr><th>名称</th><th>状态</th><th>启动类型</th><th>描述</th><th class="num">操作</th></tr></thead>
        <tbody id="svc-body">${svcRowsHtml()}</tbody>
      </table>
    </div>
    ${writeHintFor('services')}
  </section>`;
}

function svcRowsHtml(): string {
  if (!svc.loaded) {
    return `<tr><td colspan="5" class="muted pad">${svc.busy ? '正在加载服务…' : '尚未加载'}</td></tr>`;
  }
  const q = svc.query.trim().toLowerCase();
  const list = svc.list.filter(
    (s) => !q || `${s.name} ${s.state} ${serviceLabel(s.state)} ${s.description || ''}`.toLowerCase().includes(q),
  );
  if (!list.length) return `<tr><td colspan="5" class="muted pad">没有匹配的服务</td></tr>`;
  const writable = canControlMachine(currentAgent());
  return list
    .map(
      (s) => `<tr>
        <td class="mono">${esc(s.name)}</td>
        <td><span class="state ${svcStateClass(s.state)}" title="${esc(s.state)}">${esc(serviceLabel(s.state))}</span></td>
        <td class="dim" title="${esc(s.startup || '')}">${esc(serviceLabel(s.startup))}</td>
        <td class="dim" title="${esc(s.description || '')}">${esc(s.description || '—')}</td>
        <td class="num controls">${
          writable
            ? (['start', 'stop', 'restart'] as const)
                .map(
                  (action) =>
                    `<button class="ghost sm ${action === 'stop' ? 'danger' : ''}" data-svc="${esc(s.name)}" data-action="${action}" ${
                      svc.busy ? 'disabled' : ''
                    }>${SERVICE_ACTION[action]}</button>`,
                )
                .join('')
            : '<span class="muted tiny" title="控制服务需要完全访问">仅查看</span>'
        }</td>
      </tr>`,
    )
    .join('');
}

function wireServices(a: AgentInfo): void {
  const refresh = document.getElementById('svc-refresh');
  if (refresh) refresh.onclick = () => void loadServices(a, true);
  const filter = document.getElementById('svc-filter') as HTMLInputElement | null;
  if (filter) {
    filter.oninput = () => {
      svc.query = filter.value;
      renderSvcRows();
    };
  }
  const body = document.getElementById('svc-body');
  if (body) {
    body.onclick = (e) => {
      const el = (e.target as HTMLElement).closest('button[data-svc]') as HTMLButtonElement | null;
      if (!el) return;
      const name = el.dataset.svc || '';
      const action = el.dataset.action as 'start' | 'stop' | 'restart' | undefined;
      if (!name || !action) return;
      void controlService(a, name, action);
    };
  }
  if (!svc.tried) void loadServices(a, false);
}

async function loadServices(a: AgentInfo, force: boolean): Promise<void> {
  if (svc.busy) return;
  if (!force && svc.tried) return;
  svc.tried = true;
  svc.busy = 'list';
  renderSvcRows();
  try {
    const res = await callOp<{ services: ServiceInfo[] }>('svc.list', {}, 60_000);
    svc.list = Array.isArray(res?.services) ? res.services : [];
    svc.loaded = true;
    const count = document.getElementById('svc-count');
    if (count) count.textContent = `${svc.list.length} 个服务`;
  } catch (e) {
    reportError('svc.list', e);
  } finally {
    svc.busy = '';
    renderSvcRows();
  }
}

function renderSvcRows(): void {
  const body = document.getElementById('svc-body');
  if (body) body.innerHTML = svcRowsHtml();
}

async function controlService(a: AgentInfo, name: string, action: 'start' | 'stop' | 'restart'): Promise<void> {
  if (!canControlCurrent(a)) {
    reportError('svc.control', { code: 'MODE_DENIED', message: '控制服务需要完全访问。' });
    return;
  }
  if (svc.busy) return;
  if (action !== 'start' && !window.confirm(`确定要在 ${a.name} 上${SERVICE_ACTION[action]}服务 ${name} 吗？`)) return;
  svc.busy = name;
  renderSvcRows();
  try {
    const res = await callOp<{ name: string; state: string }>('svc.control', { name, action }, 60_000);
    toast(`已${SERVICE_ACTION[action]} ${name}${res?.state ? ` · ${serviceLabel(res.state)}` : ''}`);
    svc.busy = '';
    await loadServices(a, true);
  } catch (e) {
    reportError('svc.control', e);
  } finally {
    svc.busy = '';
    renderSvcRows();
  }
}

/* -------------------------------------------------------------- terminal */
//
// xterm.js is the renderer and the agent's real ConPTY/PTY is the source of
// truth. Bytes pass straight through in both directions: `pty.<id>` base64
// chunks are decoded as *streaming* UTF-8 and written into the emulator, while
// xterm's onData — typing, Enter (\r), Ctrl+C (\x03), paste through the hidden
// textarea — is forwarded verbatim via pty.write. No app-side line buffering
// and no appended newline: the shell does its own echo and line editing.
// FitAddon + ResizeObserver keep the terminal's cols/rows in sync with the
// agent via pty.resize. The agent replays its per-PTY scrollback to a fresh
// subscription, so remounting the pane (tab switch) rebuilds the screen.

let xterm: Terminal | null = null;
let fitAddon: FitAddon | null = null;
let termHost: HTMLElement | null = null;
let termResizeObserver: ResizeObserver | null = null;
/** Streaming UTF-8 decoder — a PTY chunk can split a multi-byte code point. */
let ptyDecoder = new TextDecoder();
let termFitTimer: number | undefined;
let termEnsureTimer: number | undefined;

const TERM_THEME = {
  background: '#0b0c0f',
  foreground: '#eceef2',
  cursor: '#82aaff',
  cursorAccent: '#0b0c0f',
  selectionBackground: 'rgba(130, 170, 255, 0.30)',
  black: '#2a2d34',
  red: '#ff6b6b',
  green: '#3ddc84',
  yellow: '#f5a524',
  blue: '#4d6bfe',
  magenta: '#a78bfa',
  cyan: '#4dd0e1',
  white: '#d7dae0',
  brightBlack: '#7d8490',
  brightRed: '#ff8a80',
  brightGreen: '#69f0ae',
  brightYellow: '#ffd54f',
  brightBlue: '#7d95ff',
  brightMagenta: '#c4b5fd',
  brightCyan: '#84ffff',
  brightWhite: '#ffffff',
};

function terminalStatusText(): string {
  if (term.status === 'running') return `运行中 · ${term.id?.slice(0, 8) ?? ''}`;
  if (term.status === 'creating') return '正在启动终端…';
  if (term.status === 'exited') return `终端已退出${term.exitCode != null ? ` (${term.exitCode})` : ''}`;
  if (term.status === 'error') return '终端异常';
  return '未启动';
}

function terminalStatusClass(): string {
  return term.status === 'running' ? 'ok' : term.status === 'exited' ? 'warn' : term.status === 'error' ? 'bad' : 'idle';
}

function canUseTerminal(a: AgentInfo): boolean {
  return state.section === 'machines' && state.tab === 'terminal' &&
    canControlCurrent(a) && hasCap(currentAgent(), 'pty');
}

function renderTerminal(a: AgentInfo): string {
  if (!canControlMachine(a)) return `<section class="pane">${writeHintFor('terminal')}</section>`;
  if (!hasCap(a, 'pty')) {
    return `<section class="pane"><div class="notice">客户端未启用 <code>pty</code>，暂时无法打开终端。</div></section>`;
  }
  return `<section class="pane term">
    <div class="term-bar">
      <span class="pill"><span class="dot ${terminalStatusClass()}"></span>${esc(terminalStatusText())}</span>
      <span class="spacer"></span>
      <button id="pty-restart" class="ghost sm">重启</button>
      <button id="pty-kill" class="ghost sm danger">结束终端</button>
    </div>
    <div id="term-note" class="term-note muted tiny" title="通过 xterm.js 显示远程终端，支持 ANSI 颜色、交互程序和窗口缩放。客户端无法加载原生 PTY 时将使用管道。">命令会直接在 ${esc(a.name)} 上执行。</div>
    <div id="term-host" class="term-host"></div>
    <div class="row keys">
      <button class="ghost sm" data-key="ctrl-c">Ctrl+C</button>
      <button class="ghost sm" data-key="enter">Enter</button>
      <button class="ghost sm" data-key="clear">清屏</button>
      <span class="spacer"></span>
      <span class="muted tiny mono" id="term-dims"></span>
      <label class="muted tiny"><input type="checkbox" id="pty-autoscroll" ${term.autoscroll ? 'checked' : ''} /> 自动滚动</label>
    </div>
  </section>`;
}

function wireTerminal(a: AgentInfo): void {
  if (!canUseTerminal(a)) return;
  void mountTerminal(a).catch((e) => reportError('加载终端', e));
  const autoscroll = document.getElementById('pty-autoscroll') as HTMLInputElement | null;
  if (autoscroll) autoscroll.onchange = () => (term.autoscroll = autoscroll.checked);
  const kill = document.getElementById('pty-kill');
  if (kill) kill.onclick = () => void killPty(a);
  const restart = document.getElementById('pty-restart');
  if (restart)
    restart.onclick = () => {
      void (async () => {
        const owner = term;
        await killPty(a, true);
        if (term === owner) await ensurePty(a);
      })();
    };
  // Hardware-key style shortcuts send the same bytes the emulator would.
  document.querySelectorAll<HTMLElement>('.keys [data-key]').forEach((el) => {
    el.onclick = () => {
      const key = el.dataset.key;
      if (key === 'clear') {
        xterm?.clear();
        return;
      }
      if (key === 'ctrl-c') void sendTerminal(a, '\x03');
      if (key === 'enter') void sendTerminal(a, '\r');
    };
  });
  updateTermDims();
}

/** Create + open the xterm.js emulator in the pane and subscribe the PTY. */
async function mountTerminal(a: AgentInfo): Promise<void> {
  const host = document.getElementById('term-host');
  if (!host) return;
  if (xterm && termHost === host) {
    // Already mounted in this DOM: just make sure the PTY stream is live.
    if (term.id && !term.sub) subscribePty(a, term.id);
    return;
  }
  disposeTerminal();
  termHost = host;
  host.textContent = '正在加载终端…';
  const { Terminal, FitAddon } = await import('./terminal.js');
  // A slow download must never open a PTY on a machine the user has left.
  if (termHost !== host || !host.isConnected || !canUseTerminal(a) || xterm) return;
  host.textContent = '';
  const t = new Terminal({
    fontFamily: "ui-monospace, SFMono-Regular, Menlo, Consolas, 'Liberation Mono', monospace",
    fontSize: 12.5,
    lineHeight: 1.2,
    letterSpacing: 0,
    cursorBlink: true,
    cursorStyle: 'bar',
    scrollback: 5000,
    convertEol: false,
    theme: TERM_THEME,
  });
  xterm = t;
  fitAddon = new FitAddon();
  t.loadAddon(fitAddon);
  t.open(host);
  fitTerminal();
  // Paste must use the browser's clipboard path: xterm renders a hidden
  // textarea and handles its `paste` event, but by default Ctrl/Cmd+V would be
  // encoded by xterm's keyboard layer as the ^V control byte and cancel the
  // native paste. Returning false lets the browser paste into that textarea,
  // whose paste event xterm forwards to the PTY. Shift+Insert is the Windows
  // equivalent and takes the same path.
  t.attachCustomKeyEventHandler((ev) => {
    if (ev.type === 'keydown' && !ev.altKey) {
      const paste = ((ev.ctrlKey || ev.metaKey) && !ev.shiftKey && (ev.key === 'v' || ev.key === 'V')) || (ev.shiftKey && ev.key === 'Insert');
      if (paste) return false;
    }
    return true;
  });
  // Cell metrics settle asynchronously (font measurement / first render) and
  // the initial ResizeObserver tick refits a moment later, so wait for that to
  // settle before pty.create reads cols/rows — otherwise the PTY starts at a
  // slightly wrong grid size (which pty.resize would then have to fix).
  termEnsureTimer = window.setTimeout(() => {
    termEnsureTimer = undefined;
    if (xterm !== t || termHost !== host) return;
    fitTerminal();
    void ensurePty(a);
  }, 250);
  // xterm only emits this for trusted/user input (typing, Enter, Ctrl+C,
  // paste, IME) — exactly the bytes a terminal must send. Ctrl+C arrives as
  // \x03 and Enter as \r; nothing is transformed here.
  t.onData((data) => {
    if (xterm === t) void sendTerminal(a, data);
  });
  t.onResize(() => {
    updateTermDims();
    syncPtySize();
  });
  t.onWriteParsed(() => {
    if (term.autoscroll) t.scrollToBottom();
  });
  host.addEventListener('mousedown', () => t.focus());
  termResizeObserver = new ResizeObserver(() => scheduleFit());
  termResizeObserver.observe(host);
  updateTermDims();
}

function disposeTerminal(): void {
  if (termFitTimer !== undefined) {
    window.clearTimeout(termFitTimer);
    termFitTimer = undefined;
  }
  if (termEnsureTimer !== undefined) {
    window.clearTimeout(termEnsureTimer);
    termEnsureTimer = undefined;
  }
  try {
    termResizeObserver?.disconnect();
  } catch {
    /* ignore */
  }
  termResizeObserver = null;
  termHost = null;
  fitAddon = null;
  try {
    term.sub?.close();
  } catch {
    /* ignore */
  }
  term.sub = null;
  const t = xterm;
  xterm = null;
  ptyDecoder = new TextDecoder();
  if (t) {
    try {
      t.dispose();
    } catch {
      /* ignore */
    }
  }
}

function fitTerminal(): void {
  if (!xterm || !fitAddon || !termHost || !termHost.isConnected) return;
  try {
    fitAddon.fit();
  } catch {
    /* host not laid out yet — the next ResizeObserver tick retries */
  }
  updateTermDims();
}

function scheduleFit(): void {
  if (termFitTimer !== undefined) window.clearTimeout(termFitTimer);
  termFitTimer = window.setTimeout(() => {
    termFitTimer = undefined;
    fitTerminal();
  }, 120);
}

function updateTermDims(): void {
  const el = document.getElementById('term-dims');
  if (el && xterm) el.textContent = `${xterm.cols}×${xterm.rows}`;
}

/** Push the fitted size to the agent (only when it actually changed). */
function syncPtySize(): void {
  const t = xterm;
  const id = term.id;
  const agent = currentAgent();
  if (!t || !id || !agent || !canUseTerminal(agent)) return;
  const cols = t.cols;
  const rows = t.rows;
  if (!Number.isFinite(cols) || !Number.isFinite(rows) || cols <= 0 || rows <= 0) return;
  if (cols === term.cols && rows === term.rows) return;
  term.cols = cols;
  term.rows = rows;
  void callOp<{ supported?: boolean }>('pty.resize', { id, cols, rows }, 10_000).catch((e: unknown) =>
    reportError('pty.resize', e),
  );
}

async function ensurePty(a: AgentInfo): Promise<string | null> {
  if (!canUseTerminal(a)) return null;
  if (term.id) {
    if (!term.sub) subscribePty(a, term.id);
    syncPtySize();
    return term.id;
  }
  if (term.starting) return term.starting;
  const owner = term;
  term.starting = (async (): Promise<string | null> => {
    term.status = 'creating';
    updateTermStatus();
    try {
      const cols = xterm?.cols ?? 80;
      const rows = xterm?.rows ?? 24;
      const res = await callOp<{ id: string }>('pty.create', { cols, rows }, 20_000);
      if (owner !== term || !canControlCurrent(a)) return null;
      const id = String(res?.id || '');
      if (!id) throw new Error('客户端未返回终端 ID');
      term.id = id;
      term.cols = cols;
      term.rows = rows;
      term.status = 'running';
      term.exitCode = null;
      ptyDecoder = new TextDecoder();
      xterm?.reset();
      updateTermStatus();
      subscribePty(a, id);
      // Reconcile if the fitted grid changed while pty.create was in flight.
      syncPtySize();
      return id;
    } catch (e) {
      if (owner !== term) return null;
      term.status = 'error';
      updateTermStatus();
      reportError('pty.create', e);
      return null;
    } finally {
      owner.starting = null;
    }
  })();
  return term.starting;
}

function subscribePty(a: AgentInfo, id: string): void {
  if (!state.client || !canUseTerminal(a) || term.sub) return;
  const mounted = xterm;
  try {
    // No `since`: this is always a fresh xterm instance (disposePane tears the
    // old one down), so the agent replays its scrollback from the beginning and
    // the full screen state is reconstructed.
    term.sub = state.client.subscribe<unknown>(
      a.id,
      `pty.${id}`,
      {},
      {
        onEvent: (data) => {
          if (xterm === mounted && term.id === id && canUseTerminal(a)) onPtyEvent(data);
        },
        onGap: (from, to) =>
          appendPty(`\r\n\x1b[33m[部分终端输出丢失（${from}–${to}）]\x1b[0m\r\n`),
      },
    );
  } catch (e) {
    reportError(`pty.${id}`, e);
  }
}

function onPtyEvent(data: unknown): void {
  const ev = data as { data?: unknown; exit?: unknown } | null;
  if (!ev || typeof ev !== 'object') return;
  if (typeof ev.exit === 'number') {
    term.status = 'exited';
    term.exitCode = ev.exit;
    appendPty(`\r\n\x1b[2m[终端已退出，退出码 ${ev.exit}]\x1b[0m\r\n`);
    updateTermStatus();
    return;
  }
  if (typeof ev.data === 'string') {
    // PTY output is raw bytes; decode as streaming UTF-8 so multi-byte
    // characters split across chunks still render (e.g. CJK, emoji).
    appendPty(ptyDecoder.decode(b64ToBytes(ev.data), { stream: true }));
  }
}

function appendPty(text: string): void {
  if (!text || !xterm) return;
  xterm.write(text);
}

function updateTermStatus(): void {
  // Cheap: re-render only the status pill text if the terminal pane is mounted.
  const pill = document.querySelector('.term-bar .pill');
  if (!pill) return;
  pill.innerHTML = `<span class="dot ${terminalStatusClass()}"></span>${esc(terminalStatusText())}`;
}

async function sendTerminal(a: AgentInfo, data: string): Promise<void> {
  if (!data || !canUseTerminal(a)) return;
  const mounted = xterm;
  const id = term.id ?? (await ensurePty(a));
  if (!id || id !== term.id || term.status !== 'running' || xterm !== mounted || !canUseTerminal(a)) return;
  try {
    // Raw bytes only: pty.write takes the exact string xterm produced.
    await callOp('pty.write', { id, data }, 20_000);
  } catch (e) {
    reportError('pty.write', e);
  }
}

async function killPty(a: AgentInfo, quiet = false): Promise<void> {
  if (!canUseTerminal(a)) return;
  const owner = term;
  const id = term.id;
  try {
    term.sub?.close();
  } catch {
    /* ignore */
  }
  term.sub = null;
  if (id) {
    try {
      await callOp('pty.kill', { id }, 10_000);
    } catch (e) {
      if (!quiet) reportError('pty.kill', e);
    }
  }
  if (term !== owner) return;
  term.id = null;
  term.cols = 0;
  term.rows = 0;
  term.starting = null;
  if (term.status !== 'error') term.status = 'idle';
  updateTermStatus();
  if (!quiet) appendPty('\r\n\x1b[2m[终端已结束]\x1b[0m\r\n');
}

/* ----------------------------------------------------------------- files */

function renderFiles(a: AgentInfo): string {
  const canRead = hasCap(a, 'fs.read', 'fs.list');
  const writable = canWrite(a);
  const canSave = hasCap(a, 'fs.write') && writable;
  const canManage = hasCap(a, 'fs.manage') && writable;
  if (!canRead) {
    return `<section class="pane"><div class="notice">客户端未启用文件读取功能，暂时无法浏览文件。</div></section>`;
  }
  const editorDisabled = !files.editorPath;
  const markdown = files.editorPath && !files.binary && resourceType(files.editorPath) === 'markdown';
  return `<section class="pane files-pane">
    <div class="files-toolbar">
      <form id="path-form" class="row grow">
        <button type="button" id="fs-up" class="ghost" title="上级目录" aria-label="上级目录">${icon('send', 15)}</button>
        <input name="path" value="${esc(files.cwd)}" spellcheck="false" placeholder="~ 或绝对路径" aria-label="目录路径" />
        <button type="submit" class="ghost">打开</button>
      </form>
      <div class="row">
        <button id="fs-mkdir" class="ghost" ${canManage ? '' : 'disabled title="需要 fs.manage 能力和编辑权限"'}>${icon('add', 15)}新建文件夹</button>
        <button id="fs-refresh" class="ghost">${icon('refresh', 15)}刷新</button>
      </div>
    </div>
    <div class="files-split">
      <div class="files-list-wrap">
        <div class="card-h"><span class="mono truncate" id="fs-cwd" title="${esc(files.cwd)}">${esc(files.cwd)}</span><span class="right muted tiny" id="fs-count">${
          files.loaded ? `${files.entries.length} 项` : files.loading ? '加载中…' : ''
        }</span></div>
        <ul class="files" id="fs-list">${fileRowsHtml(canManage)}</ul>
      </div>
      <div class="editor">
        <div class="editor-bar">
          <span id="fs-file-path" class="mono muted" title="${esc(files.editorPath || '')}">${files.editorPath ? esc(files.editorPath) : '未打开文件'}</span>
          ${files.dirty ? '<span id="fs-dirty" class="dirty">未保存</span>' : '<span id="fs-dirty"></span>'}
          ${files.editorPath && (files.readOnly || !canSave) ? '<span class="pill warn">只读</span>' : ''}
          <span class="spacer"></span>
          <span class="muted tiny" id="fs-size">${files.editorPath ? fmtBytes(files.editorSize) : ''}</span>
          ${markdown ? '<button type="button" id="fs-md-toggle" class="ghost">原文</button>' : ''}
          <button id="fs-save" class="ghost" ${canSave && files.editorPath && !files.binary && !files.readOnly ? '' : 'disabled'}>保存</button>
          <button id="fs-close" class="ghost" ${editorDisabled ? 'disabled' : ''}>关闭</button>
        </div>
        <textarea id="fs-editor" spellcheck="false" ${
          files.editorPath && !files.readOnly && !files.binary && canSave ? '' : 'readonly'
        } placeholder="选择文本文件后即可查看内容。" aria-label="文件内容"></textarea>
        <div class="editor-foot">
          <span class="muted tiny" id="fs-msg">${esc(files.msg)}</span>
          <span class="spacer"></span>
          <span class="muted tiny">${!canSave ? '编辑文件需要 fs.write 能力和编辑权限' : files.readOnly ? '' : '保存会直接覆盖远程文件'}</span>
        </div>
      </div>
    </div>
    ${writeHintFor('files')}
  </section>`;
}

function fileRowsHtml(canManage: boolean): string {
  if (!files.loaded) {
    return `<li class="muted pad">${files.loading ? '正在加载目录…' : '打开目录即可查看文件'}</li>`;
  }
  if (!files.entries.length) return '<li class="muted pad">此目录为空</li>';
  return files.entries
    .map((e) => {
      const active = files.editorPath === e.path ? ' on' : '';
      return `<li data-path="${esc(e.path)}" data-dir="${e.isDir ? '1' : '0'}" class="file-row${active}">
        <span class="ico">${icon(e.isDir ? 'folder' : 'code', 15)}</span>
        <span class="fname" title="${esc(e.name)}">${esc(e.name)}${e.isDir ? '/' : ''}</span>
        <span class="fmeta muted">${e.isDir ? '目录' : fmtBytes(e.size)}</span>
        ${
          canManage
            ? `<span class="factions">
                 <button class="ghost sm" data-act="rename" data-path="${esc(e.path)}" title="重命名或移动">重命名</button>
                 <button class="ghost sm danger" data-act="rm" data-path="${esc(e.path)}" data-dir="${
                   e.isDir ? '1' : '0'
                 }" title="删除">删除</button>
               </span>`
            : ''
        }
      </li>`;
    })
    .join('');
}

function wireFiles(a: AgentInfo): void {
  disposeFilePreview?.();
  disposeFilePreview = undefined;
  const canSave = hasCap(a, 'fs.write') && canWrite(a);
  const canManage = hasCap(a, 'fs.manage') && canWrite(a);

  const editor = document.getElementById('fs-editor') as HTMLTextAreaElement | null;
  if (editor) {
    editor.value = files.editorText;
    editor.readOnly = !canSave || !files.editorPath || files.readOnly || files.binary;
    const toggle = document.querySelector<HTMLButtonElement>('#fs-md-toggle');
    if (toggle && files.editorPath) {
      disposeFilePreview = mountMarkdownFile(aiExplorerHost, files.editorPath, editor, toggle, {
        showSource: files.showSource,
        onMode: source => { files.showSource = source; },
      });
    }
    editor.oninput = () => {
      files.editorText = editor.value;
      if (!files.dirty) {
        files.dirty = true;
        const dirty = document.getElementById('fs-dirty');
        if (dirty) dirty.innerHTML = '<span class="dirty">未保存</span>';
      }
    };
  }
  const save = document.getElementById('fs-save') as HTMLButtonElement | null;
  if (save) save.onclick = () => void saveFile(a);
  const close = document.getElementById('fs-close') as HTMLButtonElement | null;
  if (close) close.onclick = () => closeFile();
  const refresh = document.getElementById('fs-refresh');
  if (refresh) refresh.onclick = () => void loadDir(a, files.cwd || '~', true);
  const up = document.getElementById('fs-up');
  if (up) up.onclick = () => void loadDir(a, parentPath(files.cwd || '~'), true);
  const mkdir = document.getElementById('fs-mkdir');
  if (mkdir)
    mkdir.onclick = () => {
      if (!canManage) {
        reportError('fs.mkdir', { code: 'MODE_DENIED', message: '当前客户端处于只读模式' });
        return;
      }
      const name = window.prompt(`在 ${files.cwd} 中新建文件夹，请输入名称。`);
      if (!name) return;
      void mkdirDir(a, name);
    };
  const form = document.getElementById('path-form') as HTMLFormElement | null;
  if (form) {
    form.onsubmit = (e) => {
      e.preventDefault();
      const input = form.elements.namedItem('path') as HTMLInputElement | null;
      void loadDir(a, input?.value.trim() || '~', true);
    };
  }
  const list = document.getElementById('fs-list');
  if (list) {
    list.onclick = (e) => {
      const target = e.target as HTMLElement;
      const actionBtn = target.closest('button[data-act]') as HTMLButtonElement | null;
      if (actionBtn) {
        e.stopPropagation();
        const p = actionBtn.dataset.path || '';
        const act = actionBtn.dataset.act;
        if (act === 'rename') void renamePath(a, p);
        if (act === 'rm') void removePath(a, p, actionBtn.dataset.dir === '1');
        return;
      }
      const row = target.closest('li[data-path]') as HTMLElement | null;
      if (!row) return;
      const path = row.dataset.path || '';
      if (row.dataset.dir === '1') void loadDir(a, path, true);
      else void openFile(a, path);
    };
  }
  if (!files.tried && !files.loading) void loadDir(a, files.cwd || '~', false);
  else {
    const cwd = document.getElementById('fs-cwd');
    if (cwd) cwd.textContent = files.cwd;
    const count = document.getElementById('fs-count');
    if (count) count.textContent = files.loaded ? `${files.entries.length} 项` : '';
  }
}

async function loadDir(a: AgentInfo, path: string, force: boolean): Promise<void> {
  if (files.loading) return;
  if (!force && files.tried) return;
  files.loading = true;
  files.tried = true;
  try {
    const res = await callOp<{ path: string; entries: DirEntry[] }>('fs.list', { path }, 30_000);
    files.cwd = String(res?.path || path);
    files.entries = Array.isArray(res?.entries) ? res.entries : [];
    files.loaded = true;
    files.msg = '';
  } catch (e) {
    reportError('fs.list', e);
    files.msg = toUiError(e).text;
  } finally {
    files.loading = false;
    if (state.tab === 'files') render();
  }
}

async function openFile(a: AgentInfo, path: string): Promise<void> {
  if (files.loading) return;
  if (isDocument(resourceType(path))) {
    fileDocumentViewer?.dispose();
    fileDocumentViewer = new ResourceViewer(aiExplorerHost, 'files:' + a.id);
    fileDocumentViewer.openPath(path);
    return;
  }
  files.loading = true;
  try {
    const res = await callOp<{ path: string; data: string; size: number; eof: boolean }>(
      'fs.read',
      { path, len: 512 * 1024 },
      30_000,
    );
    const bytes = b64ToBytes(String(res?.data || ''));
    const binary = looksBinary(bytes);
    files.editorPath = String(res?.path || path);
    files.showSource = false;
    files.editorSize = Number(res?.size) || bytes.length;
    files.binary = binary;
    // A partial preview must never overwrite the complete file.
    files.readOnly = binary || res?.eof === false || !hasCap(a, 'fs.write') || !canWrite(a);
    files.dirty = false;
    files.editorText = binary
      ? `二进制文件（${fmtBytes(files.editorSize)}）不支持预览。\n\n请在终端或目标机器上打开。`
      : new TextDecoder().decode(bytes);
    files.msg = res?.eof === false ? `此文件共 ${fmtBytes(files.editorSize)}，仅预览前 ${fmtBytes(bytes.length)}。` : '';
    if (state.tab === 'files') render();
  } catch (e) {
    reportError('fs.read', e);
  } finally {
    files.loading = false;
  }
}

async function saveFile(a: AgentInfo): Promise<void> {
  if (!files.editorPath || files.readOnly || files.binary) return;
  if (!hasCap(a, 'fs.write') || !canWrite(a)) {
    reportError('fs.write', { code: 'MODE_DENIED', message: '当前客户端处于只读模式，无法保存' });
    return;
  }
  try {
    const res = await callOp<{ path: string; bytes: number }>(
      'fs.write',
      { path: files.editorPath, content: files.editorText },
      30_000,
    );
    files.dirty = false;
    files.editorSize = Number(res?.bytes) || files.editorText.length;
    toast(`已保存 ${files.editorPath}（${fmtBytes(files.editorSize)}）`);
    if (state.tab === 'files') {
      await loadDir(a, files.cwd, true);
      files.msg = `已保存 ${files.editorPath}（${fmtBytes(files.editorSize)}）`;
      render();
    }
  } catch (e) {
    reportError('fs.write', e);
  }
}

function closeFile(): void {
  files.editorPath = null;
  files.editorText = '';
  files.editorSize = 0;
  files.dirty = false;
  files.binary = false;
  files.readOnly = true;
  files.msg = '';
  if (state.tab === 'files') render();
}

async function mkdirDir(a: AgentInfo, name: string): Promise<void> {
  if (!hasCap(a, 'fs.manage') || !canWrite(a)) {
    reportError('fs.mkdir', { code: 'MODE_DENIED', message: '当前客户端处于只读模式' });
    return;
  }
  const path = joinPath(files.cwd, name);
  try {
    await callOp<{ path: string }>('fs.mkdir', { path }, 20_000);
    toast(`已创建文件夹 ${path}`);
    await loadDir(a, files.cwd, true);
  } catch (e) {
    reportError('fs.mkdir', e);
  }
}

async function renamePath(a: AgentInfo, from: string): Promise<void> {
  if (!hasCap(a, 'fs.manage') || !canWrite(a)) {
    reportError('fs.mv', { code: 'MODE_DENIED', message: '当前客户端处于只读模式' });
    return;
  }
  const to = window.prompt(`重命名或移动 ${from}\n\n请输入目标路径。`, from);
  if (!to || to === from) return;
  try {
    await callOp<{ from: string; to: string }>('fs.mv', { from, to }, 20_000);
    toast(`已移动 ${from} → ${to}`);
    if (files.editorPath === from) {
      if (resourceType(from) !== resourceType(to)) files.showSource = false;
      files.editorPath = to;
      files.msg = `已移动到 ${to}`;
    }
    await loadDir(a, files.cwd, true);
  } catch (e) {
    reportError('fs.mv', e);
  }
}

async function removePath(a: AgentInfo, path: string, isDir: boolean): Promise<void> {
  if (!hasCap(a, 'fs.manage') || !canWrite(a)) {
    reportError('fs.rm', { code: 'MODE_DENIED', message: '当前客户端处于只读模式' });
    return;
  }
  if (!window.confirm(`确定要在 ${a.name} 上删除${isDir ? '目录' : '文件'}“${path}”吗？${isDir ? '\n\n该目录内的所有内容都会被删除。' : ''}`))
    return;
  try {
    await callOp<{ path: string; removed: boolean }>('fs.rm', { path, recursive: isDir }, 20_000);
    toast(`已删除 ${path}`);
    if (files.editorPath === path) closeFile();
    await loadDir(a, files.cwd, true);
  } catch (e) {
    reportError('fs.rm', e);
  }
}

/* ---------------------------------------------------------------- keyboard */

function onKeyDown(e: KeyboardEvent): void {
  if (isLinkRoute() || document.querySelector('#link-manager[open]')) return;
  // The terminal owns the keyboard while focused: Ctrl+K etc. belong to the
  // shell (xterm turns them into control bytes), not to app shortcuts.
  const target = e.target as HTMLElement | null;
  if (target?.closest('#rename-dialog')) return;
  if (target && typeof target.closest === 'function' && target.closest('.term-host')) return;
  if ((e.ctrlKey || e.metaKey) && (e.key === 'k' || e.key === 'K')) {
    e.preventDefault();
    if (!state.client || !state.connected) return;
    if (!hasAi(currentAgent())) {
      toast('the AI session explorer is not available on this host (no ai cap)');
      return;
    }
    // Ctrl+K always lands in the AI workspace's session filter.
    if (state.section !== 'ai') switchSection('ai');
    else render();
    aiExplorer.focusQuery();
    return;
  }
  if (e.key === 'Escape') {
    if (state.lastError) {
      state.lastError = null;
      renderErrorBar();
    }
  }
}

/* -------------------------------------------------------------------- boot */

// Toasts live outside #app so full re-renders don't wipe them.
const toastHost = document.createElement('div');
toastHost.id = 'toasts';
toastHost.className = 'toasts';
document.body.appendChild(toastHost);

document.addEventListener('keydown', onKeyDown);

// replaceState updates our own links silently. A hash link followed in an
// existing tab must also work, including during login with a partially typed form.
window.addEventListener('hashchange', () => {
  if (linkPage || isLinkRoute()) { location.reload(); return; }
  if (!state.connected) {
    updateLoginDestination();
    return;
  }
  const route = parseHashRoute(location.hash);
  if (!route && location.hash) return;
  if (route?.usage) return openDashboardUsage();
  const section = route?.section ?? 'projects';
  if (route?.session) {
    disposePane();
    state.projectOrigin = null;
    openSessionLink(route.session, true);
    return;
  }
  switchSection(section);
});

// The "AI 概览" strip is painted from live explorer state (provider counts and
// pending approvals arrive asynchronously); a cheap 1.5s repaint keeps it honest
// without re-rendering the workspace.
window.setInterval(() => {
  if (state.connected && state.section === 'ai' && document.getElementById('ai-overview')) paintAiOverview();
}, 1500);

window.addEventListener('resize', () => {
  if (state.section === 'machines' && state.tab === 'overview' && state.connected) drawChart();
});
window.addEventListener('beforeunload', () => {
  state.intentionalClose = true;
  try {
    state.client?.close();
  } catch {
    /* ignore */
  }
});

let linkPage = isLinkRoute();

function linkNotice(message: string, exit = false) {
  app.innerHTML = `<div class="link-notice"><div>${BRAND_MARK}<h1>AIOmne</h1>
    <p role="status">${esc(message)}</p>${exit ? '<button class="ghost">返回首页</button>' : ''}</div></div>`;
  const button = app.querySelector('button');
  if (button) button.onclick = () => location.replace(location.pathname);
}

async function boot() {
  if (linkPage) {
    linkNotice('正在验证加密链接…');
    try {
      const result = await acceptLink();
      if ('guest' in result) {
        const { mountShareView } = await import('./share-view.js');
        mountShareView(app, result.guest);
        // Safari may restore a frozen tab without reloading or revalidating the ticket.
        window.addEventListener('pageshow', e => { if (e.persisted) location.reload(); });
        return;
      }
      linkPage = false;
      history.replaceState(null, '', location.pathname);
      await connectWith(result.creds);
      try {
        if (localStorage.getItem(LS) !== JSON.stringify(result.creds)) throw new Error();
        localStorage.setItem(LS + '.paired', '1');
        toast('设备已配对');
      } catch { toast('浏览器无法保存凭证，关闭页面后需重新配对。'); }
    } catch (e) {
      state.connecting = false;
      linkNotice(linkPage && e instanceof Error ? e.message : '连接未完成，请生成新的配对链接。', true);
    }
    return;
  }
  const creds = savedCreds();
  let paired = false;
  try { paired = localStorage.getItem(LS + '.paired') === '1'; } catch { /* private mode */ }
  if (paired && creds.token) {
    linkNotice('正在连接已配对的设备…');
    try { await connectWith(creds); return; }
    catch {
      state.connecting = false;
      state.loginError = '自动连接失败，请检查网络或重新配对。';
    }
  }
  render();
}
void boot();
