// AI session explorer panel for the AIOmne reference Web UI.
//
// Everything here is driven by the agent's normalized AI-session layer
// (`ai.providers` / `ai.sessions` / `ai.session`, the `ai.session` watch topic
// and the control ops `ai.send` / `ai.queue` / `ai.interrupt`). Provider
// capabilities and the agent mode decide which controls are enabled: the panel
// never pretends an op exists — a disabled control always carries the reason.
//
// The module owns its own state (selection, paged event list, filter, live
// subscription, composer) and renders two regions the parent shell re-mounts on
// tab/host changes: `render()` builds the pane HTML from state and `wire()`
// attaches handlers on the freshly mounted DOM.
import { AI_EVENT_KINDS, dshModelRoute } from '@aiomne/protocol';
import type {
  AgentMode,
  AiAnswerData,
  AiApproveData,
  AiApproveScope,
  AiAttachment,
  AiCancelQueuedData,
  AiCodexApprovalMode,
  AiCodexApprovalSettings,
  AiEvent,
  AiEventKind,
  AiForkData,
  AiInterruptData,
  AiNewData,
  AiModelsData,
  AiSetModelData,
  AiPendingApproval,
  AiPendingQuestion,
  AiQuestion,
  AiProviderCapabilities,
  AiProviderDescriptor,
  AiQueueData,
  AiQueuedItem,
  AiSearchHit,
  AiSendData,
  AiSessionDetail,
  AiSessionStats,
  AiSessionSummary,
  AiSessionsData,
  AiSetCodexApprovalData,
  AiSteerData,
  AiSubagentNode,
  AiUpdateQueueData,
  AiUsage,
  AiUsageData,
} from '@aiomne/protocol';
import type { CallProgress, Subscription } from '@aiomne/client';
import { icon } from './icons.js';
import { modelLabel, showModelPicker, type ModelChoice, type ModelTarget } from './model-picker.js';
import { renderMarkdown } from './md.js';
import { ResourceViewer } from './resource-viewer.js';
import { TimelineScroll } from './timeline-scroll.js';
import { voiceField, VoiceInput } from './voice-input.js';
import { clientName, esc, fmtCompact, fmtNum } from './ai-format.js';
import { approvalRow, canDecide } from './approval.js';
import { approvalMode, approvalSettings, sameSettings, showApprovalEditor } from './codex-approval-settings.js';
import { CodexQuotaStore, currentLimits, quotaHtml, quotaSources, usageHtml, usageReport } from './model-usage.js';
import { compareSessionActivity, isClientOrWebSession, isWebDshSession, projectKey, projectStatus, sessionActivityAt, sessionStatusLabel, SESSION_POLL_MS } from './project-index.js';
import { creationArgs, previewProjectPath, supportsProjectCreation, type CreationLocation } from './project-creation.js';
import { applyName, renameButton, renameFromList, type NameChange, type RenameAction } from './rename.js';
import { canMove, queueActions, queuePositions, queueTextError, showQueueEditor,
  type ManagedItem, type QueueMove, type QueuePosition } from './queue-editor.js';

/* ------------------------------------------------------------------ host */

/** One peer (machine) the shell can switch the explorer to. */
export interface AiMachinePeer {
  id: string;
  name: string;
  mode?: AgentMode;
  os?: string;
  arch?: string;
}

/** A session row plus the machine it came from (all-machines merged list). */
export type UiSession = AiSessionSummary & { machine?: string; machineId?: string };

/** Compact state snapshot the shell renders in its "AI 概览" strip. */
export interface AiExplorerOverview {
  /** Sessions in the current index (total reported by ai.sessions). */
  total: number;
  /** Sessions shown in the primary list (subagent threads excluded). */
  visible: number;
  /** Provider-spawned subagent threads (kind === 'subagent'). */
  subagents: number;
  /** Session count per provider (codex / claude / dsh / …). */
  providers: { id: string; count: number }[];
  /** Pending approvals of the open session (approvals are per-session). */
  pendingApprovals: number;
  listLoaded: boolean;
  listLoading: boolean;
  /** The currently open session, when one is selected. */
  selected: { provider: string; id: string; status: string } | null;
}

/** The subset of the shell the explorer needs (keeps this module self-contained). */
export interface AiExplorerHost {
  shareSession?(summary: AiSessionSummary, writable: boolean): void;
  speechTarget?(): { machine: string; transcribe(pcmBase64: string): Promise<string> } | undefined;
  /** Currently selected host, or null when disconnected. */
  agent(): { id: string; os?: string; mode?: AgentMode; caps?: unknown } | null;
  mode(): AgentMode | undefined;
  canWrite(): boolean;
  hasCap(...names: string[]): boolean;
  call<T>(op: string, args?: Record<string, unknown>, timeoutMs?: number,
    onProgress?: (stage: CallProgress) => void): Promise<T>;
  /** Call an op on a specific machine (all-machines session list). */
  callAgent?<T>(agentId: string, op: string, args?: Record<string, unknown>, timeoutMs?: number): Promise<T>;
  subscribe<T>(
    topic: string,
    args: Record<string, unknown>,
    handlers: {
      onEvent?: (data: T, seq: number) => void;
      onGap?: (from: number, to: number) => void;
      since?: number;
    },
  ): Subscription<T>;
  /** Machines online in this room — drives the session-list machine filter. */
  peers(): AiMachinePeer[];
  /** Id of the machine whose AI sessions are listed. */
  selectedAgentId(): string | null;
  /** Display name of that machine. */
  machineName(): string;
  /** Ask the shell to switch to another machine (the shell resets this explorer). */
  selectAgent(id: string): void;
  /** Reflect the open session in the URL hash (deep link, best effort). */
  route(provider: string, id: string): void;
  /** The user left the conversation, even if it is still cached for a quick return. */
  routeList?(): void;
  fromProject?(): boolean;
  returnToProject?(): void;
  openUsage?(): void;
  rename?: RenameAction;
  toast(msg: string): void;
  reportError(context: string, e: unknown): void;
  /** Optional: repaint the shell's "AI 概览" strip (status/counts changed). */
  onSessionsChanged?(): void;
  onSessionCreated?(machine: string, fromBoard?: { provider: string; id: string; cwd?: string }): void;
}

/* ---------------------------------------------------------------- limits */

/** `ai.session` page size. The model default is 500 / max 5000. */
const PAGE_SIZE = 500;
// A full page can contain megabytes of tool output. Keep the first paint
// small on phones. Older pages are still available from the same offset.
const PHONE_TAIL_SIZE = 80;
const RETRY_TAIL_SIZE = 40;
const READ_RETRY_AFTER_MS = 5_000;
interface StatusRead {
  sel: NonNullable<ExplorerState['sel']>;
  read: number;
  page: Promise<AiSessionDetail>;
  applying: boolean;
  validateCache: boolean;
}

interface SessionRead {
  started: number;
  /** Read-only preview. No watch, queue, read receipts or controls until the full page arrives. */
  preview?: AiEvent[];
  ended?: number;
  notFound?: boolean;
  phase: 'preparing' | CallProgress | 'render';
  limit?: number;
  aroundSeq?: number;
  retry?: boolean;
}
const READ_PHASES: Record<SessionRead['phase'], string> = {
  preparing: '正在准备请求',
  sent: '已发送请求，等待电脑返回记录',
  received: '已收到数据，正在解密',
  decoded: '正在解析会话记录',
  render: '正在显示消息',
};
// Keep chat pagination independent of raw provider diagnostics and injected
// context. Turn markers are retained for run state and queue reconciliation.
const CHAT_KINDS: AiEventKind[] = [
  'message.user', 'message.assistant', 'turn.start', 'turn.end', 'reasoning',
  'tool.call', 'tool.result', 'tool.error', 'error', 'steer', 'queue.enqueue', 'queue.dequeue',
  'subagent.start', 'subagent.progress', 'subagent.result', 'subagent.catalog', 'job.registered', 'job.settled',
];
/** Sessions rendered per list "page" (the list grows on scroll, 83+ sessions). */
const LIST_WINDOW = 60;
/** Queue items rendered per page in the side panel, in delivery order. */
const QUEUE_WINDOW = 20;
/** Debounce for the server-side session filter box. */
const QUERY_DEBOUNCE_MS = 380;
/** Tail mode refreshes subagents/queue/stats at most this often on live events. */
const SIDE_PAINT_MS = 250;

/**
 * Human label for a control channel the agent reports in `AiSendData.via`.
 * The dsh bridge is the DSH host plugin: the desktop app writes the message
 * itself, which is worth saying out loud ("经桌面端桥接投递").
 */
function controlViaLabel(via: string): string {
  if (/dsh bridge/i.test(via)) return '经桌面端桥接投递';
  return via;
}

/**
 * While a turn is live, poll `ai.session` for pending approvals at this cadence
 * (approval prompts are server requests, not transcript lines: the durable event
 * stream cannot see them; the live `ai.session` `approval.policy` event is only a
 * hint). Polling stops as soon as the run finishes.
 */
const APPROVAL_POLL_MS = 2000;

/* -------------------------------------------------------------- taxonomy */

interface KindMeta {
  icon: string;
  /** CSS class suffix used for the distinct per-kind styling. */
  cat: string;
}

/** Distinct icon + colour category for every normalized event kind. */
const KIND_META: Record<AiEventKind, KindMeta> = {
  'session.meta': { icon: '◆', cat: 'meta' },
  'turn.start': { icon: '▼', cat: 'turn' },
  'turn.end': { icon: '▲', cat: 'turn' },
  'step.start': { icon: '▸', cat: 'step' },
  'step.end': { icon: '◂', cat: 'step' },
  'message.user': { icon: '❯', cat: 'user' },
  'message.assistant': { icon: '❮', cat: 'assistant' },
  'message.system': { icon: '§', cat: 'system' },
  'message.developer': { icon: '⚒', cat: 'system' },
  reasoning: { icon: '✻', cat: 'reasoning' },
  'tool.call': { icon: '⚙', cat: 'tool' },
  'tool.result': { icon: '✔', cat: 'tool' },
  'tool.error': { icon: '✖', cat: 'toolerr' },
  'subagent.start': { icon: '⇉', cat: 'subagent' },
  'subagent.progress': { icon: '⋯', cat: 'subagent' },
  'subagent.result': { icon: '⇉', cat: 'subagent' },
  'subagent.catalog': { icon: '⊞', cat: 'subagent' },
  'queue.enqueue': { icon: '⇥', cat: 'queue' },
  'queue.dequeue': { icon: '⇤', cat: 'queue' },
  steer: { icon: '↯', cat: 'queue' },
  'permission.preset': { icon: '⚿', cat: 'control' },
  'sandbox.mode': { icon: '◫', cat: 'control' },
  'approval.policy': { icon: '☑', cat: 'control' },
  'user.input': { icon: '?', cat: 'control' },
  'goal.change': { icon: '◎', cat: 'goal' },
  'job.registered': { icon: '⌁', cat: 'job' },
  'job.settled': { icon: '⌁', cat: 'job' },
  'token.usage': { icon: '¤', cat: 'usage' },
  compaction: { icon: '⧉', cat: 'meta' },
  'workspace.changes': { icon: '△', cat: 'meta' },
  error: { icon: '⚠', cat: 'error' },
  raw: { icon: '◌', cat: 'raw' },
};

/** Kinds shown first in the filter chip bar (the rest stay in the same bar). */
const KIND_ORDER: readonly AiEventKind[] = [
  'message.user',
  'message.assistant',
  'reasoning',
  'tool.call',
  'tool.result',
  'tool.error',
  'subagent.start',
  'subagent.progress',
  'subagent.result',
  'turn.start',
  'turn.end',
  'queue.enqueue',
  'steer',
  'error',
  'session.meta',
];

/** "Only important" preset: conversation, reasoning, tools, subagents, turns, errors. */
const IMPORTANT_KINDS: readonly AiEventKind[] = [
  'message.user',
  'message.assistant',
  'reasoning',
  'tool.call',
  'tool.error',
  'subagent.start',
  'subagent.progress',
  'subagent.result',
  'turn.start',
  'turn.end',
  'error',
  'queue.enqueue',
  'steer',
  'compaction',
  'goal.change',
];

function extraKinds(): AiEventKind[] {
  const known = new Set<string>(KIND_ORDER);
  return (AI_EVENT_KINDS as readonly AiEventKind[]).filter((k) => !known.has(k));
}

/* ---------------------------------------------------------------- helpers */

export function fmtAgo(ms: number | null | undefined): string {
  if (!ms || !Number.isFinite(ms)) return '—';
  const diff = Date.now() - ms;
  if (diff < 60_000) return '刚刚';
  const mins = Math.floor(diff / 60_000);
  if (mins < 60) return `${mins} 分钟`;
  const hours = Math.floor(mins / 60);
  if (hours < 48) return `${hours} 小时`;
  return `${Math.floor(hours / 24)} 天`;
}

export function fmtClock(ms: number | null | undefined): string {
  if (!ms || !Number.isFinite(ms)) return '';
  try {
    return new Date(ms).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' });
  } catch {
    return '';
  }
}

function clip(text: string, max: number): string {
  const t = String(text ?? '');
  if (t.length <= max) return t;
  return `${t.slice(0, max)}… (${fmtNum(t.length - max)} more chars)`;
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function scalarText(v: unknown): string | undefined {
  if (typeof v === 'string') return v;
  if (typeof v === 'number' || typeof v === 'boolean') return String(v);
  return undefined;
}

/** Escape then highlight every case-insensitive occurrence of `needle`. */
function highlightHtml(escaped: string, needle: string): string {
  const n = needle.trim();
  if (!n) return escaped;
  const lower = escaped.toLowerCase();
  const target = n.toLowerCase();
  const out: string[] = [];
  let from = 0;
  for (;;) {
    const at = lower.indexOf(target, from);
    if (at < 0) break;
    out.push(escaped.slice(from, at), `<mark>${escaped.slice(at, at + n.length)}</mark>`);
    from = at + n.length;
  }
  out.push(escaped.slice(from));
  return out.join('');
}

/**
 * Highlight inside already-rendered HTML (Markdown output): only text segments
 * are touched, so a match can never rewrite a tag or an attribute.
 */
function highlightInHtml(html: string, needle: string): string {
  const n = needle.trim();
  if (!n) return html;
  const target = n.toLowerCase();
  return html
    .split(/(<[^>]*>)/)
    .map((segment) => {
      if (!segment || segment.startsWith('<')) return segment;
      const lower = segment.toLowerCase();
      if (!lower.includes(target)) return segment;
      const out: string[] = [];
      let from = 0;
      for (;;) {
        const at = lower.indexOf(target, from);
        if (at < 0) break;
        out.push(segment.slice(from, at), `<mark>${segment.slice(at, at + n.length)}</mark>`);
        from = at + n.length;
      }
      out.push(segment.slice(from));
      return out.join('');
    })
    .join('');
}

/** Event kinds whose text is Markdown (assistant/user replies + reasoning). */
function isMarkdownKind(kind: AiEventKind): boolean {
  return kind === 'message.assistant' || kind === 'message.user' || kind === 'reasoning';
}

function providerKind(provider: string | undefined): string {
  if (provider === 'codex' || provider === 'claude' || provider === 'dsh') return provider;
  return 'other';
}

export function providerBadge(provider: string, label?: string): string {
  return `<span class="ai-prov p-${esc(providerKind(provider))}" title="AI provider: ${esc(provider)}">${esc(
    label || clientName(provider),
  )}</span>`;
}

function stateClass(state: string | undefined): string {
  if (state === 'active') return 'live';
  if (state === 'idle') return 'idle';
  return 'done';
}

function usageBits(usage: AiUsage | undefined): string[] {
  if (!usage) return [];
  const bits: string[] = [];
  if (Number.isFinite(usage.input)) bits.push(`in ${fmtCompact(usage.input)}`);
  if (Number.isFinite(usage.output)) bits.push(`out ${fmtCompact(usage.output)}`);
  if (Number.isFinite(usage.cached ?? NaN) && (usage.cached ?? 0) > 0) bits.push(`cached ${fmtCompact(usage.cached)}`);
  return bits;
}

/* ----------------------------------------------------------------- state */

type GroupMode = 'workspace' | 'provider' | 'flat';
type RunState = 'idle' | 'sending' | 'running' | 'queued' | 'error';
interface QuestionCard {
  request: AiPendingQuestion;
  index: number;
  fields: { choice?: number; text: string }[];
  busy: boolean;
  skipping?: boolean;
  error: string;
}

/** Preserve the original option label on the wire, including any recommendation. */
function questionAnswer(card: QuestionCard, index: number): string {
  const q = card.request.questions[index];
  const field = card.fields[index];
  if (!q || !field) return '';
  if (!q.options?.length || (q.isOther && field.choice === -1)) return field.text.trim() ? field.text : '';
  return field.choice !== undefined ? q.options[field.choice]?.label ?? '' : '';
}

function messageQuestions(ev: AiEvent): AiQuestion[] {
  const questions = ev.control?.questions;
  return ev.kind === 'message.assistant' && Array.isArray(questions)
    ? questions.filter((q) => typeof q?.question === 'string') : [];
}
type BusyOp = '' | 'send' | 'queue' | 'updateQueue' | 'interrupt' | 'steer' | 'forkPending' | 'cancelQueued' | 'attach';

const WRITER_WAIT_NOTE = '已排队，等待 Codex 桌面端释放会话后自动发送';
const NATIVE_QUEUE_NOTE = '已交给 Codex，原会话会自动继续';
const QUEUE_STEER_NOTE = '将这条排队消息移入当前回合，不会重复发送';
const IMAGE_LIMITS = '最多 8 张图片，单张不超过 8 MiB，合计不超过 20 MiB';
const IMAGE_QUEUE_UNAVAILABLE = '当前连接不支持图片排队，请配上文字直接发送，或升级 AIOmne Agent';

function queuePreview(item: AiQueuedItem, limit: number): string {
  const images = item.images && item.images > 0 ? `${item.images} 张图片` : '';
  const choice = item.model || item.effort ? modelLabel(item) : '';
  return clip([choice, images, item.text].filter(Boolean).join(' · ') || '消息内容暂不可用', limit);
}

function isWaiting(item: AiQueuedItem): boolean {
  return !item.status || item.status === 'queued';
}

function sessionRunState(summary: AiSessionSummary): RunState {
  // A queue describes future input. The desktop may still be running this turn.
  if (summary.status === 'active' || summary.activeTurnId) return 'running';
  return summary.waitingForWriter || summary.queued > 0 ? 'queued' : 'idle';
}

function interruptNote({ outcome, writerStatus, interrupted, queuedDropped, subagentsStopped }: Partial<AiInterruptData>): string {
  // Older Agents acknowledge the RPC before the turn finishes. Writer release
  // only tells us who holds the session, not how the turn ended.
  let note = outcome === 'interrupted' ? '当前任务已中断'
    : outcome === 'completed' ? '任务已先行完成'
    : outcome === 'failed' ? '任务已失败'
    : interrupted && outcome !== 'notActive' ? '已请求中断，等待确认' : '';
  if (writerStatus === 'released') note = note ? note + '，网页端已释放会话' : '网页端已释放空闲会话';
  if (writerStatus === 'pending') note = note ? note + '，等待释放会话' : '正在等待释放会话';
  if (!note && writerStatus === 'notOwned') note = '网页端未占用此会话，请在 Codex 桌面端查看';
  note ||= '网页端没有可中断的任务';
  if (subagentsStopped && subagentsStopped > 0) note += ` · 已中断 ${subagentsStopped} 个子任务`;
  return queuedDropped ? `${note} · 已取消 ${queuedDropped} 条排队消息` : note;
}

// Lifecycle signals arrive independently of titles, queue revisions, settings
// and transcript pages. Keep the latest turn as one unit across those reads.
function copyTurnStatus(to: AiSessionSummary, from: AiSessionSummary): void {
  to.status = from.status;
  to.lastTurnStatus = from.lastTurnStatus;
  to.lastTurnEndedAt = from.lastTurnEndedAt;
  to.activeTurnId = from.activeTurnId;
  to.steerTarget = from.steerTarget;
}

// Merely opening, renaming, or re-indexing a conversation is never a result.
function resultAt(s: AiSessionSummary): number {
  const outcome = projectStatus(s);
  return outcome === 'done' || outcome === 'stopped' ? s.lastTurnEndedAt || 0 : 0;
}

function compareListRows(a: UiSession, b: UiSession): number {
  // Preserve the provider order on legacy ties (e.g. a batch of imported sessions).
  return Number(!!b.pendingApprovals) - Number(!!a.pendingApprovals) ||
    Number(!!b.pinned) - Number(!!a.pinned) ||
    sessionActivityAt(b) - sessionActivityAt(a) ||
    Number(!!b.lastTurnEndedAt) - Number(!!a.lastTurnEndedAt) ||
    (a.lastTurnEndedAt ? compareSessionActivity(a, b) : 0);
}

// A native receipt can refer to a much older turn. Limit only the initial
// import, never expire results the browser has already observed.
const RECEIPT_IMPORT_MS = 7 * 24 * 60 * 60 * 1000;

function importUnread(s: AiSessionSummary, now: number): boolean {
  return s.desktopUnread === true && resultAt(s) >= now - RECEIPT_IMPORT_MS;
}

function initialSeen(s: AiSessionSummary, now: number): number {
  // An open turn hasn't delivered its answer yet. Older agents may have no
  // completion timestamps at all. Don't notify when history is backfilled.
  if (projectStatus(s) === 'active') return 0;
  return resultAt(s) || now;
}

/** A background job node derived from `job.*` events (dsh job registry, codex exec). */
interface JobNode {
  id: string;
  label?: string;
  status?: string;
  kind?: string;
  startedAt?: number;
  endedAt?: number;
  durationMs?: number;
}

// Every adapter advertises read/watch, even on a machine without its client.
function hasClient(p: AiProviderDescriptor): boolean {
  return p.status === 'available' || (p.count ?? 0) > 0 || p.capabilities.create || p.capabilities.send;
}

// Only IDs cross machine boundaries. A missing probe is distinct from no clients.
type PeerClients = Map<string, string[] | undefined>;
type SessionIndex = AiSessionsData & { peerClients?: PeerClients };

interface ExplorerState {
  /* providers / list */
  providers: AiProviderDescriptor[];
  peerClients?: PeerClients;
  providersLoaded: boolean;
  providersError: string;
  providerFilter: string | null;
  query: string;
  group: GroupMode;
  sessions: UiSession[];
  total: number;
  listLoaded: boolean;
  listLoading: boolean;
  listError: string;
  listWindow: number;
  /** Unix ms when the current `ai.sessions` load started (drives the elapsed label). */
  listStartedAt: number;
  /**
   * Show provider-spawned subagent threads (`summary.kind === 'subagent'`) in
   * the list. Off by default: with Codex "ultra" collab one user session can
   * spawn dozens of threads that the user never opened directly; they are
   * nested under their parent row when this is on.
   */
  showSubagents: boolean;
  /* selection / detail */
  sel: { provider: string; id: string } | null;
  detail: AiSessionDetail | null;
  detailLoading: boolean;
  detailError: string;
  events: AiEvent[];
  /** First durable sequence of each manually expanded activity group. */
  expandedActivity: Set<number>;
  expandedRunningTools: Set<number>;
  /** Durable server-side events loaded so far (excludes live tail events). */
  loadedCount: number;
  eventsTotal: number;
  hasMore: boolean;
  /** Offset of the first loaded durable event (0 = the very start of the transcript). */
  loadedFrom: number;
  /** Older events exist before `loadedFrom` (the timeline opens on the newest page). */
  hasEarlier: boolean;
  /**
   * Offset of the first event NOT loaded yet (the next "newer" page). Kept
   * separately from `loadedFrom + loadedCount` because prepending an earlier page
   * moves `loadedFrom` while the tail pointer must not move.
   */
  nextOffset: number;
  eventsLoading: boolean;
  /** Group keys the user collapsed in the session list. */
  collapsedGroups: Set<string>;
  /** List filter: only sessions whose finished output has not been opened yet. */
  unreadOnly: boolean;
  /** Include desktop and web chats, excluding unrelated background runs. */
  onlyListed: boolean;
  archivedOnly: boolean;
  seen: Set<string>;
  /* filters / live */
  kinds: Set<AiEventKind>;
  onlyImportant: boolean;
  /** Conversation = desktop-like chat (messages, activity collapsed); detail = classified timeline. */
  view: 'conversation' | 'detail';
  search: string;
  live: boolean;
  watch: Subscription<AiEvent> | null;
  watchState: 'off' | 'connected' | 'gap' | 'error' | 'polling';
  watchError: string;
  liveAppended: number;
  liveDupes: number;
  /* derived side data (merged with live events) */
  stats: AiSessionStats | null;
  controls: Record<string, unknown>;
  subagents: AiSubagentNode[];
  jobs: JobNode[];
  queue: AiQueuedItem[];
  /** Display state is local to the selected session. */
  queueWindow: number;
  expandedQueue?: AiQueuedItem;
  /* approvals (provider server requests answered by ai.approve) */
  approvals: AiPendingApproval[];
  approvalNotice: boolean;
  /** requestId whose Allow/Deny call is in flight (buttons disabled meanwhile). */
  approvalBusy: string;
  /** Last ai.approve / approval-refresh error, surfaced inside the panel. */
  approvalError: string;
  /** Short status note in the approvals panel ("allow sent for command"). */
  approvalNote: string;
  /* Only the active selection holds unsent answers. Never cache or persist them. */
  questionCards: QuestionCard[];
  questionRequest: string;
  questionsCollapsed: boolean;
  /* control bar */
  draft: string;
  permissionMode: string;
  approvalPolicy: string;
  /** True once the user edited the field (auto-filled defaults are not sent). */
  permissionTouched: boolean;
  approvalTouched: boolean;
  runState: RunState;
  runNote: string;
  lastError: string;
  busyOp: BusyOp;
  /* new session (ai.new) */
  newOpen: boolean;
  newMode: CreationLocation['mode'];
  newFromBoard: boolean;
  newName: string;
  newParent: string;
  newProvider: string;
  newModel: ModelChoice;
  newCwd: string;
  newText: string;
  newBusy: boolean;
  newError: string;
  /* session management (ai.meta / ai.delete / ai.fork / ai.export) */
  manageBusy: string;
  manageNote: string;
  /* full-text search (ai.search) */
  deepHits: AiSearchHit[];
  deepBusy: boolean;
  deepTruncated: boolean;
  deepScanned: number;
  deepQuery: string;
  /* attachments + per-turn model/effort overrides */
  attachments: AiAttachment[];
  modelOverride: string;
  effort: string;
  /* list every machine's sessions merged into one list */
  allMachines: boolean;
  /** Count of `steer` events seen for the selected session (timeline + live). */
  steers: number;
  /** Race guard for async detail page loads. */
  loadToken: number;
  /** Race guard for the list loader. */
  listToken: number;
}

function freshState(): ExplorerState {
  return {
    providers: [],
    providersLoaded: false,
    providersError: '',
    providerFilter: null,
    query: '',
    group: 'workspace',
    sessions: [],
    total: 0,
    listLoaded: false,
    listLoading: false,
    listError: '',
    listWindow: LIST_WINDOW,
    listStartedAt: 0,
    showSubagents: false,
    sel: null,
    detail: null,
    detailLoading: false,
    detailError: '',
    events: [],
    expandedActivity: new Set(),
    expandedRunningTools: new Set(),
    loadedCount: 0,
    eventsTotal: 0,
    hasMore: false,
    loadedFrom: 0,
    hasEarlier: false,
    nextOffset: 0,
    eventsLoading: false,
    collapsedGroups: new Set<string>(),
    unreadOnly: false,
    // Remember the user's choice to include other background runs.
    archivedOnly: false,
    onlyListed: (() => {
      try {
        return window.localStorage.getItem('aiomne:ai:onlyListed') !== '0';
      } catch {
        return true;
      }
    })(),
    seen: new Set(),
    kinds: new Set(),
    onlyImportant: false,
    view: ((): 'conversation' | 'detail' => {
      try {
        return localStorage.getItem('aiomne:ai:view') === 'detail' ? 'detail' : 'conversation';
      } catch {
        return 'conversation';
      }
    })(),
    search: '',
    live: true,
    watch: null,
    watchState: 'off',
    watchError: '',
    liveAppended: 0,
    liveDupes: 0,
    stats: null,
    controls: {},
    subagents: [],
    jobs: [],
    queue: [],
    queueWindow: QUEUE_WINDOW,
    approvals: [],
    approvalNotice: false,
    approvalBusy: '',
    approvalError: '',
    approvalNote: '',
    questionCards: [],
    questionRequest: '',
    questionsCollapsed: false,
    draft: '',
    permissionMode: '',
    approvalPolicy: '',
    permissionTouched: false,
    approvalTouched: false,
    runState: 'idle',
    runNote: '',
    lastError: '',
    busyOp: '',
    newOpen: false,
    newMode: 'existing',
    newFromBoard: false,
    newName: '',
    newParent: '',
    newProvider: '',
    newModel: {},
    newCwd: '',
    newText: '',
    newBusy: false,
    newError: '',
    manageBusy: '',
    manageNote: '',
    deepHits: [],
    deepBusy: false,
    deepTruncated: false,
    deepScanned: 0,
    deepQuery: '',
    attachments: [],
    modelOverride: '',
    effort: '',
    allMachines: false,
    steers: 0,
    loadToken: 0,
    listToken: 0,
  };
}

function isLiveChunk(ev: AiEvent): boolean {
  return ev.seq >= 1_000_000_000_000 || ev.control?.live === true;
}

// Infer progress only when there is evidence in the same uninterrupted turn.
// Codex marks each message explicitly, including multiple final answers in a turn.
function progressIndices(events: AiEvent[]): Set<number> {
  const result = new Set<number>();
  let next: AiEvent | undefined;
  let toolBetween = false;
  for (let i = events.length - 1; i >= 0; i--) {
    const ev = events[i]!;
    if (isLiveChunk(ev)) continue;
    if (ev.kind === 'message.user' || ev.kind === 'turn.start' || ev.kind === 'turn.end') {
      next = undefined;
      toolBetween = false;
      continue;
    }
    if (ev.kind === 'tool.call' || ev.kind === 'subagent.start') toolBetween = true;
    if (ev.kind !== 'message.assistant' || !ev.text?.trim()) continue;
    if (messageQuestions(ev).length || ev.control?.delivery === 'async') continue;
    const phase = ev.control?.phase;
    const tools = ev.control?.toolCalls;
    const sameTurn = next && ev.turn !== undefined && ev.turn === next.turn;
    if (phase === 'commentary' ||
        (!phase && sameTurn && (toolBetween || (Array.isArray(tools) && tools.length > 0)))) {
      result.add(i);
    }
    next = ev;
    toolBetween = false;
  }
  return result;
}

/** Work backwards from the live tail. A page may start in the middle of
 * a long turn, and a user can steer or answer questions within that turn.
 * Tool records often carry neither of the turn identifiers. */
function runningTurnStart(events: AiEvent[], activeId: string): number {
  let id = activeId;
  let turn: number | undefined;
  let start = events.length;
  for (let i = events.length - 1; i >= 0; i--) {
    const ev = events[i]!;
    const eventId = scalarText(ev.control?.turnId);
    if (isLiveChunk(ev)) {
      // A new turn can be announced before its transcript starts.
      if (ev.kind === 'turn.start' && !eventId) break;
      continue;
    }
    if (ev.kind === 'turn.end') {
      // A previous turn's completion may arrive late, after the next start.
      if (id && eventId && id !== eventId) continue;
      break;
    }
    if (id && eventId && id !== eventId) break;
    if (turn !== undefined && ev.turn !== undefined && ev.turn !== turn) break;
    if (eventId) id = eventId;
    turn ??= ev.turn;
    start = i;
    if (ev.kind === 'turn.start') break;
    if (ev.kind === 'message.user' && !ev.control?.pending && turn === undefined && !id) break;
  }
  return start;
}

function dedupeKey(ev: AiEvent): string {
  return ev.seq >= 0 ? `d${ev.seq}` : `l${ev.seq}:${ev.time}:${ev.kind}`;
}

/** Read one File as base64 (no `data:` prefix) for inline attachments. */
function readFileBase64(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      const result = String(reader.result ?? '');
      const comma = result.indexOf(',');
      resolve(comma >= 0 ? result.slice(comma + 1) : result);
    };
    reader.onerror = () => reject(reader.error ?? new Error(`cannot read ${file.name}`));
    reader.readAsDataURL(file);
  });
}

/* ---------------------------------------------------------------- explorer */

export class AiExplorer {
  private st: ExplorerState = freshState();
  private queryTimer: number | undefined;
  private deepSearchToken = 0;
  private searchTimer: number | undefined;
  private sideTimer: number | undefined;
  /** Re-paints the list status while a load is in flight (elapsed seconds). */
  private slowTimer: number | undefined;
  /** Debounced pending-approvals reload (live approval.policy event / control op). */
  private approvalTimer: number | undefined;
  /** While a turn is live: poll ai.session for pending approval server requests. */
  private approvalPoll: number | undefined;
  /** One request at a time. Slow responses must survive the next poll tick. */
  private approvalRequest?: { sel: ExplorerState['sel']; manual: boolean };
  private appliedApprovalRead = 0;
  private settingsRead = 0;
  private codexSettings: AiCodexApprovalSettings = {};
  private settingsEditor?: ReturnType<typeof showApprovalEditor>;
  private modelEditor?: ReturnType<typeof showModelPicker>;
  private modelRead = 0;
  private approvalMarkup = new WeakMap<HTMLElement, string>();
  /** The desktop belongs to a computer, independent of the open conversation. */
  private desktopAttempt?: { machine: string; pending: boolean; message: string; connected?: boolean; read: number };
  private desktopMarkup = new WeakMap<HTMLElement, string>();
  // Order overlapping status, approval and history snapshots. An older page
  // must not resurrect a delivered queue item or an answered question.
  private snapshotClock = 0;
  private appliedTurnRead = 0;
  private readonly closedTurns = new Set<string>();
  private watchEpoch = 0;
  private watchSuspended = false;
  private pausedForSearch = false;
  /** Invalidate a pending interrupt reply even if a replacement turn has already ended. */
  private turnStartClock = 0;
  /** A Codex terminal event can arrive before the send acknowledgement. */
  private turnEndClock = 0;
  private appliedQuestionRead = 0;
  private appliedQueueRead = 0;
  private queueMarkup = new WeakMap<HTMLElement, string>();
  private queueEditor?: ReturnType<typeof showQueueEditor>;
  /** Slow `ai.sessions` poll so unread/finished sessions show up without a reload. */
  private listPoll: number | undefined;
  /** Light poll of the open session's summary so its status cannot go stale. */
  private statusPoll: number | undefined;
  /** One poll per selection. A send invalidates any older in-flight snapshot. */
  private statusRequest?: StatusRead;
  /** One-shot timer that pulls the transcript right after a send. */
  private catchUpTimer: number | undefined;
  /** Guard so overlapping catch-up triggers cannot fetch the same page twice. */
  private catchUpRequest?: { sel: ExplorerState['sel'] };
  /**
   * After a send the provider keeps writing for a while (assistant message,
   * usage, turn end) — sometimes after it already reports the turn as finished.
   * Keep pulling until a couple of passes find nothing new, or this deadline.
   */
  private catchUpDeadline = 0;
  private catchUpEmpty = 0;
  /** Per-machine and session read watermark, in milliseconds. */
  private lastSeen: Record<string, number> | null = null;
  /**
   * Phone layout: one column that shows either the session list or the open
   * session (`#ai-pane[data-mobile-view]`). Desktop ignores it.
   */
  private mobileDetail = false;
  private listScrollTop = 0;
  private listPending = false;
  private partialIndex = false;
  private listPainted = '';
  // Only recent, settled chat pages in this tab. Never persist transcript
  // text or share page references across hosts, reconnects, or logouts.
  private readonly recentPages = new Map<string, { at: number; page: AiSessionDetail }>();
  private readonly openingPages = new Map<string, { promise: Promise<AiSessionDetail>; read?: SessionRead }>();
  private sessionRead?: SessionRead;
  private readTimer?: number;
  /** Phone composer: model/effort/permission rows stay collapsed until asked for. */
  private advOpen = false;

  /** localStorage key holding the per-session "seen at" map. */
  private static readonly SEEN_KEY = 'aiomne:ai:lastSeen';

  private readonly timelineScroll = new TimelineScroll();
  private readonly quota = new CodexQuotaStore();
  // Dictation belongs to the selected computer. The conversation provider
  // only receives the draft when the user later submits it.
  private readonly voice = new VoiceInput(() => {
    const provider = this.st.newOpen ? this.st.newProvider : this.st.sel?.provider;
    return provider ? this.host.speechTarget?.() : undefined;
  }, field => {
    const { sel, newOpen, newProvider } = this.st;
    const card = field === 'ai-question-text' ? this.currentQuestion() : undefined;
    return JSON.stringify([this.host.agent()?.id, field, newOpen ? newProvider : sel?.provider,
      newOpen ? 'new' : sel?.id, card?.request.requestId, card?.request.turnId,
      card?.index, card?.request.questions[card.index]]);
  });
  get reconnectingNewTask(): boolean { return this.st.newOpen && this.voice.reconnectingNewTask; }
  private resources?: ResourceViewer;
  constructor(private readonly host: AiExplorerHost) {}

  private clearResources(): void {
    this.resources?.dispose();
    this.resources = undefined;
  }

  /* ------------------------------------------------------------ lifecycle */

  reset({ keepMergedList = false } = {}): void {
    const previous = this.st;
    const merged = keepMergedList && previous.allMachines;
    // The filter may have just changed while the single-machine read is
    // still in flight. Never carry untagged rows to another machine.
    const reuseRows = merged && previous.listLoaded && previous.sessions.every(row => row.machineId);
    if (!reuseRows) this.listScrollTop = 0;
    else if (!this.mobileDetail || !window.matchMedia?.('(max-width: 900px)').matches) {
      this.listScrollTop = document.getElementById('ai-list')?.scrollTop ?? 0;
    }
    this.pausedForSearch = false;
    this.closedTurns.clear();
    this.desktopAttempt = undefined;
    this.settingsEditor?.close();
    this.modelEditor?.close();
    this.codexSettings = {};
    this.queueEditor?.close();
    this.voice.cancel();
    this.timelineScroll.reset();
    this.quota.clear();
    this.clearResources();
    this.detachWatch();
    this.clearTimers();
    this.mobileDetail = false;
    this.partialIndex = reuseRows && this.partialIndex;
    this.recentPages.clear();
    this.openingPages.clear();
    this.sessionRead = undefined;
    this.listPending = false;
    const { listToken, loadToken } = previous;
    this.st = { ...freshState(), listToken: listToken + 1, loadToken: loadToken + 1 };
    if (merged) {
      // Only the merged index and browsing preferences belong to the list.
      // Capabilities, drafts, approvals and history belong to the old target.
      const { group, query, providerFilter, onlyListed, archivedOnly, unreadOnly, showSubagents,
        collapsedGroups, listWindow, sessions, total } = previous;
      Object.assign(this.st, {
        allMachines: true, group, query, providerFilter, onlyListed, archivedOnly, unreadOnly, showSubagents,
        collapsedGroups: new Set(collapsedGroups), listWindow,
        ...(reuseRows ? { sessions, total, listLoaded: true } : {}),
      });
    }
  }

  /** Stop the live subscription before the shell tears the pane DOM down. */
  deactivate(reason?: 'disconnect'): void {
    this.watchSuspended = true;
    this.settingsEditor?.close();
    this.modelEditor?.close();
    this.queueEditor?.close();
    if (reason === 'disconnect') {
      this.desktopAttempt = undefined;
      this.voice.disconnect();
      this.openingPages.clear();
      // A pending first page belongs to the old socket. Let wire() fetch it
      // again, even if the old request has not timed out or rejected yet.
      if (this.st.detailLoading) {
        this.st.loadToken++;
        this.st.detailLoading = false;
        this.st.eventsLoading = false;
        const phase = document.getElementById('ai-read-phase');
        if (phase) phase.textContent = '连接已断开，重连后会自动重新读取';
        const retry = document.getElementById('ai-detail-retry');
        if (retry) retry.hidden = true;
      }
    } else this.voice.cancel();
    this.timelineScroll.detach();
    this.clearResources();
    this.detachWatch();
    this.stopApprovalPoll();
    this.clearTimers();
  }

  /* --------------------------------------------------- unread / "seen" map */

  /** Phone layout: switch between the session list and the open session. */
  private setMobileDetail(on: boolean): void {
    const mobile = window.matchMedia?.('(max-width: 900px)').matches;
    const list = mobile && this.mobileDetail !== on ? document.getElementById('ai-list') : null;
    if (on && list) this.listScrollTop = list.scrollTop;
    if (!on && this.isReadingDetail()) this.markSeen(this.st.detail?.summary);
    if (!on) this.settingsEditor?.close();
    if (!on) this.modelEditor?.close();
    if (!on) this.queueEditor?.close();
    if (!on) this.voice.cancel();
    if (!on) this.timelineScroll.capture();
    this.mobileDetail = on;
    if (!on && mobile) {
      this.detachWatch();
      this.host.routeList?.();
    }
    const pane = document.getElementById('ai-pane');
    if (pane) pane.dataset.mobileView = on ? 'detail' : 'list';
    if (!on && list) list.scrollTop = this.listScrollTop;
    if (on) {
      document.getElementById('ai-detail')?.classList.remove('side-open');
      this.timelineScroll.restore();
    }
  }

  private keyOf(s: { provider: string; id: string }): string {
    return `${(s as UiSession).machineId ?? this.host.selectedAgentId?.() ?? ''}\u0000${s.provider}\u0000${s.id}`;
  }

  /** Keep existing browser read positions across upgrades. */
  private seenMap(): Record<string, number> {
    if (this.lastSeen) return this.lastSeen;
    let parsed: Record<string, number> = {};
    try {
      const raw = window.localStorage.getItem(AiExplorer.SEEN_KEY);
      const value = raw ? (JSON.parse(raw) as unknown) : null;
      if (value && typeof value === 'object' && !Array.isArray(value)) {
        for (const [key, at] of Object.entries(value as Record<string, unknown>)) {
          if (typeof at === 'number' && Number.isFinite(at)) parsed[key] = at;
        }
      }
    } catch {
      parsed = {};
    }
    this.lastSeen = parsed;
    return parsed;
  }

  private persistSeen(): void {
    try {
      window.localStorage.setItem(AiExplorer.SEEN_KEY, JSON.stringify(this.seenMap()));
    } catch {
      /* private mode / quota: unread tracking degrades to in-memory only */
    }
  }

  private isReadingDetail(): boolean {
    return !document.hidden && !this.watchSuspended && !this.st.detailLoading &&
      !this.st.newOpen && !!this.st.detail && !this.st.detailError && !this.st.hasMore &&
      (this.mobileDetail || !window.matchMedia?.('(max-width: 900px)').matches);
  }

  private isUnread(s: AiSessionSummary): boolean {
    const result = resultAt(s);
    if (!result || s.desktopUnread === false) return false;
    if (this.keyOf(s) === this.selectedKey() && this.isReadingDetail() &&
        result <= resultAt(this.st.detail!.summary)) return false;
    const seen = this.seenMap()[this.keyOf(s)];
    if (typeof seen !== 'number') return importUnread(s, Date.now());
    return result > seen;
  }

  /** Web reads are local to this browser and never modify the desktop database. */
  private markSeen(s: AiSessionSummary | null | undefined): void {
    if (!s) return;
    const map = this.seenMap();
    const key = this.keyOf(s);
    const at = Math.max(map[key] ?? initialSeen(s, Date.now()), resultAt(s));
    if (map[key] === at) return;
    map[key] = at;
    this.persistSeen();
  }

  /** Remember desktop reads even if the receipt is missing in the next poll. */
  private seedSeen(list: AiSessionSummary[]): void {
    const map = this.seenMap();
    const now = Date.now();
    let changed = false;
    for (const s of list) {
      const key = this.keyOf(s);
      const result = resultAt(s);
      if (!(key in map)) {
        map[key] = importUnread(s, now) ? 0 : initialSeen(s, now);
        changed = true;
      } else if (s.desktopUnread === false && result > map[key]!) {
        map[key] = result;
        changed = true;
      }
    }
    if (changed) this.persistSeen();
  }

  /** Unread count over the sessions the list can show (independent of the filter). */
  private unreadCount(): number {
    return this.inScopeSessions().filter((s) => this.isUnread(s)).length;
  }

  /**
   * Poll `ai.sessions` slowly while the pane is open so a turn that finishes in
   * another window shows its unread badge without a manual reload.
   */
  private startListPoll(): void {
    if (this.listPoll !== undefined) return;
    this.listPoll = window.setInterval(() => {
      if (!this.host.agent() || !this.host.hasCap('ai')) return;
      // Keep retrying after a failure: the agent classifies every transcript on
      // its first call, so a cold agent can exceed the deadline once and the
      // list must recover by itself (loadSessions clears listError on entry).
      if (this.st.listLoading || this.st.detailLoading) return;
      if (typeof document !== 'undefined' && document.visibilityState === 'hidden') return;
      void this.loadSessions(true);
    }, SESSION_POLL_MS);
  }

  /**
   * Refresh the open session's summary (`ai.session` with a 1-event page) so the
   * header status follows a turn that is running on the host, however it was
   * started (this page, the desktop app, or a CLI).
   */
  private startStatusPoll(): void {
    if (this.statusPoll !== undefined) return;
    this.statusPoll = window.setInterval(() => {
      if (!this.st.sel || this.st.newOpen || this.st.detailLoading) return;
      if (typeof document !== 'undefined' && document.visibilityState === 'hidden') return;
      if (document.getElementById('ai-detail')?.classList.contains('side-open')) this.refreshSessionQuota();
      this.attachWatchIfLive();
      void this.refreshSelectedStatus();
    }, SESSION_POLL_MS);
  }

  private rememberClosedTurn(id: string | undefined): void {
    if (!id) return;
    this.closedTurns.add(id);
    if (this.closedTurns.size > 64) this.closedTurns.delete(this.closedTurns.values().next().value!);
  }

  /** Accept a fresh selected-session snapshot, or carry newer live state
   * into a late page so its events can still be used without rewinding the turn. */
  private syncCodexTurn(summary: AiSessionSummary, read: number): boolean {
    if (summary.provider !== 'codex' || this.keyOf(summary) !== this.selectedKey()) return false;
    const current = this.st.detail?.summary;
    if (current && (read < this.appliedTurnRead ||
        (summary.activeTurnId && this.closedTurns.has(summary.activeTurnId)))) {
      copyTurnStatus(summary, current);
      return false;
    }
    this.appliedTurnRead = read;
    if ((summary.activeTurnId && summary.activeTurnId !== current?.activeTurnId) ||
        (current && sessionRunState(current) !== 'running' && sessionRunState(summary) === 'running')) this.turnStartClock++;
    const row = this.selectedSummary();
    const changed = [current, row].some(s => s && (s.status !== summary.status ||
      s.lastTurnStatus !== summary.lastTurnStatus || s.activeTurnId !== summary.activeTurnId ||
      s.lastTurnEndedAt !== summary.lastTurnEndedAt || s.steerTarget !== summary.steerTarget));
    if (current?.activeTurnId && current.activeTurnId !== summary.activeTurnId &&
        (summary.activeTurnId || projectStatus(summary) === 'done' || projectStatus(summary) === 'stopped')) {
      this.rememberClosedTurn(current.activeTurnId);
    }
    if (current) copyTurnStatus(current, summary);
    if (row && row !== current) copyTurnStatus(row, summary);
    if (changed && this.st.runState !== 'sending') {
      this.st.runState = sessionRunState(summary);
      if (this.st.runState === 'running') this.ensureApprovalPoll();
    }
    return changed;
  }

  /** A chat count and a status poll use exactly the same one-event read.
   * Keep the clock of the original request so a later approval or question
   * stays authoritative even when the count probe was started first. */
  private readStatus(sel: StatusRead['sel']): StatusRead {
    if (this.statusRequest?.sel === sel) return this.statusRequest;
    const read = ++this.snapshotClock;
    const page = this.host.call<AiSessionDetail>(
      'ai.session',
      { provider: sel.provider, id: sel.id, offset: 0, limit: 1, withRaw: false, kinds: this.activeKinds() },
      20_000,
    );
    return this.statusRequest = { sel, read, page, applying: false, validateCache: false };
  }

  private async refreshSelectedStatus(validateCache = false): Promise<void> {
    const sel = this.st.sel;
    if (!sel || this.st.busyOp || this.st.detailLoading || this.sessionRead?.notFound) return;
    const request = this.readStatus(sel);
    request.validateCache ||= validateCache;
    if (request.applying) return;
    request.applying = true;
    const { read } = request;
    try {
      const detail = await request.page;
      if (this.st.sel !== sel || request !== this.statusRequest) return;
      const summary = detail?.summary;
      if (!summary) return;
      const old = this.st.detail?.summary;
      const previousProgress = this.progressTurn();
      const desktopWasConnected = old?.desktopApprovalsConnected;
      this.syncApprovals(detail, read);
      this.syncQuestions(detail.pendingQuestions, read);
      summary.pendingQuestions = this.st.questionCards.length;
      // A native client can replace a transcript without increasing its length.
      const turnChanged = old?.steerTarget !== summary.steerTarget || old?.activeTurnId !== summary.activeTurnId ||
        desktopWasConnected !== summary.desktopApprovalsConnected;
      const replaced = request.validateCache && old && (detail.total < this.st.nextOffset ||
        (detail.total === this.st.nextOffset && (old.updatedAt !== summary.updatedAt || old.events !== summary.events ||
          old.lastTurnEndedAt !== summary.lastTurnEndedAt || old.lastTurnStatus !== summary.lastTurnStatus)));
      const wasQueued = this.st.runState === 'queued' || this.st.queue.length > 0;
      const syncQueue = this.syncQueue(detail, read);
      const wasRunning = this.st.runState === 'running';
      const lifecycleChanged = this.syncCodexTurn(summary, read);
      const at = this.st.sessions.findIndex((s) => this.keyOf(s) === this.keyOf(summary));
      const previous = at >= 0 ? this.st.sessions[at] : undefined;
      const changed = Boolean(
        previous && (previous.status !== summary.status || previous.updatedAt !== summary.updatedAt || previous.title !== summary.title ||
          previous.desktopUnread !== summary.desktopUnread || previous.lastTurnEndedAt !== summary.lastTurnEndedAt ||
          previous.projectName !== summary.projectName ||
          previous.queued !== summary.queued || previous.waitingForWriter !== summary.waitingForWriter ||
          previous.pendingId !== summary.pendingId || previous.nativeQueued !== summary.nativeQueued),
      );
      if (at >= 0) this.st.sessions[at] = { ...summary, machineId: previous?.machineId, machine: previous?.machine };
      if (this.st.detail) this.st.detail.summary = summary;
      if (summary.desktopUnread === false || (!replaced && this.isReadingDetail() && detail.total <= this.st.nextOffset)) {
        this.markSeen(summary);
      }
      // Keep the run state in sync with the provider when this page is not the
      // one driving the turn: otherwise a run opened while active would keep the
      // header on `active` forever after it finished.
      if (this.st.runState !== 'sending') {
        const next = sessionRunState(summary);
        if (this.st.runState !== next && (this.st.runState !== 'error' || syncQueue)) {
          this.st.runState = next;
          if (next === 'running') this.ensureApprovalPoll();
          if (!syncQueue && !turnChanged) this.paintControls();
        }
      }
      if (syncQueue) {
        if (!summary.queued) this.st.runNote = '';
        this.paintSide();
      } else if (turnChanged || lifecycleChanged) this.paintControls();
      this.paintStatusChip();
      // Never leave an optimistic message on "发送中…" when the host ignored it.
      this.reapStaleEchoes();
      if (changed || syncQueue || lifecycleChanged) {
        this.paintList();
        this.paintOverview();
      }
      if (replaced && !this.st.busyOp && !this.st.eventsLoading && this.st.view === 'conversation') {
        await this.loadSessionPage(true);
        return;
      }
      // A status change may be the only update (e.g. a desktop task failed
      // or the last answer was already on disk when the task completed).
      if (previousProgress !== this.progressTurn()) this.paintTimeline();
      // Stream the provider's output into the timeline while the turn runs, and
      // pull the final events once it ends.
      if (this.st.runState === 'running' || ((wasRunning || wasQueued) && this.st.runState === 'idle') ||
          (this.st.detail && !this.st.hasMore && detail.total > this.st.nextOffset)) {
        if (this.st.runState === 'idle') {
          // The last records (assistant message, turn end) often land just after
          // the provider reports the turn as finished: keep settling briefly.
          this.catchUpDeadline = Date.now() + 15_000;
          this.catchUpEmpty = 0;
        }
        void this.catchUpTranscript(detail.total);
      }
    } catch {
      /* status refresh is best effort: a transient error must not disturb the pane */
    } finally {
      if (request === this.statusRequest) this.statusRequest = undefined;
    }
  }

  /** Ask the shell to repaint the "AI 概览" strip (status shown there too). */
  private paintOverview(): void {
    try {
      this.host.onSessionsChanged?.();
    } catch {
      /* the shell hook is optional */
    }
  }

  /* ------------------------------------------- transcript catch-up after send */

  /** Remove the optimistic echo of a user message (the send failed). */
  private removeEcho(echo: AiEvent): void {
    const at = this.st.events.indexOf(echo);
    if (at < 0) return;
    this.st.events.splice(at, 1);
    this.paintTimeline();
  }

  private isDurableUser(ev: AiEvent): boolean {
    return !isLiveChunk(ev) && ev.control?.pending !== true && ev.kind === 'message.user';
  }

  /** Drop pending echoes once the provider's real copy of the message arrives. */
  private dropPendingEchoes(): void {
    const pending = this.st.events.filter((ev) => ev.control?.pending === true);
    if (!pending.length) return;
    const normalize = (text: string | undefined): string => (text ?? '').replace(/\s+/g, ' ').trim();
    const hasReal = (echo: AiEvent, index: number): boolean => {
      const want = normalize(echo.text);
      if (!want) return false;
      return this.st.events.some(
        (ev, i) => i > index && this.isDurableUser(ev) && normalize(ev.text) === want,
      );
    };
    const keep = this.st.events.filter((ev, i) => ev.control?.pending !== true || !hasReal(ev, i));
    if (keep.length !== this.st.events.length) {
      this.st.events = keep;
      this.paintTimeline();
    }
  }

  /**
   * A pending (optimistic) message that never lands in the transcript must not
   * sit on "发送中…" forever: the provider may be wedged (e.g. the DSH session is
   * open in the desktop app and the ACP prompt is never accepted). After a grace
   * window, drop the echo, surface the failure and put the text back.
   */
  private reapStaleEchoes(): void {
    // A queued send has no transcript write until the provider releases the
    // session, so the watchdog must not turn it into an error.
    if (this.st.runState === 'queued') return;
    const pending = this.st.events.filter((ev) => ev.control?.pending === true);
    if (!pending.length) return;
    const now = Date.now();
    const GRACE_MS = 45_000;
    const normalize = (text: string | undefined): string => (text ?? '').replace(/\s+/g, ' ').trim();
    let failed = false;
    for (const echo of pending) {
      const age = now - (echo.time ?? 0);
      if (age < GRACE_MS) continue;
      const want = normalize(echo.text);
      const after = this.st.events.indexOf(echo);
      const landed = this.st.events.some(
        (ev, i) => i > after && this.isDurableUser(ev) && normalize(ev.text) === want,
      );
      this.removeEcho(echo);
      if (landed) continue;
      failed = true;
      const text = (echo.text ?? '').trim();
      this.st.runState = 'error';
      this.st.lastError = `消息没有被 host 接受（${Math.round(GRACE_MS / 1000)}s 内没有写进 transcript）— 会话可能正被桌面应用占用`;
      if (!this.st.draft.trim()) this.st.draft = text;
      this.host.toast('发送失败：消息未被 host 接受，文字已放回输入框');
    }
    if (failed) {
      this.paintControls();
      const draft = document.getElementById('ai-draft') as HTMLTextAreaElement | null;
      if (draft && document.activeElement !== draft) draft.value = this.st.draft;
    }
  }

  private stopCatchUp(): void {
    if (this.catchUpTimer !== undefined) window.clearTimeout(this.catchUpTimer);
    this.catchUpTimer = undefined;
    this.catchUpRequest = undefined;
    this.catchUpDeadline = 0;
    this.catchUpEmpty = 0;
  }

  /** Pull the open session's new events once, shortly after a send. */
  private catchUpSoon(delayMs: number): void {
    const sel = this.st.sel;
    if (!sel || this.watchSuspended) return;
    if (this.catchUpTimer !== undefined) window.clearTimeout(this.catchUpTimer);
    this.catchUpTimer = window.setTimeout(() => {
      if (this.st.sel !== sel || this.watchSuspended) return;
      this.catchUpTimer = undefined;
      void this.catchUpTranscript();
    }, delayMs);
  }

  private async transcriptTotal(sel: StatusRead['sel']): Promise<number> {
    // Detail mode requests raw events. Reads during a write cannot serve a
    // subsequent status check that confirms its outcome.
    if (this.st.view !== 'conversation' || this.st.busyOp) {
      return (await this.callSession(sel.provider, sel.id, 0, 1)).total;
    }
    const request = this.readStatus(sel);
    try {
      return (await request.page).total;
    } finally {
      if (!request.applying && this.statusRequest === request) this.statusRequest = undefined;
    }
  }

  /**
   * Append the events the provider wrote since our last page. The provider is the
   * only source of truth for the user's message and the reply — without this the
   * timeline stays frozen until a manual reload. While a run is live, and while
   * the final records are still landing after it ends, this keeps re-scheduling
   * itself until a pass finds nothing new.
   */
  private async catchUpTranscript(knownTotal?: number): Promise<void> {
    const sel = this.st.sel;
    // An append must never supersede the initial page's loadToken. A slow
    // first page has no valid offset from which to request more events.
    if (!sel || !this.st.detail || this.st.detailLoading || this.st.detailError ||
        this.st.eventsLoading || this.st.newOpen || this.watchSuspended || this.catchUpRequest) return;
    const request = this.catchUpRequest = { sel };
    const current = () => this.catchUpRequest === request && this.st.sel === sel &&
      !this.st.detailLoading && !this.st.newOpen && !this.st.detailError && !this.watchSuspended;
    let appended = 0;
    try {
      const total = knownTotal ?? await this.transcriptTotal(sel);
      if (!current() || this.st.eventsLoading) return;
      if (total > this.st.nextOffset) {
        const before = this.st.events.length;
        this.st.eventsTotal = total;
        this.st.hasMore = true;
        await this.loadMore();
        if (!current()) return;
        appended = Math.max(0, this.st.events.length - before);
      }
      this.dropPendingEchoes();
      this.catchUpEmpty = appended > 0 ? 0 : this.catchUpEmpty + 1;
      const last = this.st.events[this.st.events.length - 1];
      const ended = last?.kind === 'turn.end';
      const running = this.st.runState === 'running';
      // Keep following a live run; otherwise keep pulling while the provider has
      // not written the turn end yet (a model turn can take a while) up to the
      // deadline, and one extra pass after the last page brought something in.
      if (running) {
        this.catchUpDeadline = Math.max(this.catchUpDeadline, Date.now() + 30_000);
        this.catchUpSoon(3000);
      } else if (!ended && Date.now() < this.catchUpDeadline) {
        this.catchUpSoon(2000);
      } else if (appended > 0) {
        this.catchUpSoon(1500);
      }
    } catch {
      if (current() && this.st.runState === 'running') this.catchUpSoon(5000);
    } finally {
      if (this.catchUpRequest === request) this.catchUpRequest = undefined;
    }
  }

  /* --------------------------------------------------------------- render */

  render(): string {
    if (!this.host.agent()) return '<div class="muted pad">Select a host.</div>';
    if (!this.host.hasCap('ai')) {
      return `<section class="pane"><div class="notice">This agent does not advertise <code>ai</code> — it has no normalized AI-session layer, so the AI session explorer is unavailable. Upgrade the agent to a build with the <code>ai.*</code> ops.</div></section>`;
    }
    return `<section class="pane ai-pane" id="ai-pane" data-mobile-view="${this.mobileDetail ? 'detail' : 'list'}">
      <div class="ai-ground">
        <div class="ai-list-pane">
          <div class="session-tools">
            <div class="session-host">
              <label title="切换机器">${icon('monitor',17)}<select id="ai-machine-filter" aria-label="选择机器">${this.machineOptionsHtml()}</select></label>
              <button id="ai-reload" class="ghost mini-icon" title="刷新会话列表" aria-label="刷新会话列表">${icon('refresh')}</button>
              <button id="ai-new-session" class="ghost primary" title="${esc(this.newSessionTitle())}">${icon('add')} 新建</button>
            </div>
            <form id="ai-list-form" class="session-search">
              ${icon('search')}
              <input type="search" aria-label="搜索会话" id="ai-list-query" value="${esc(this.st.query)}" placeholder="搜索会话或项目" spellcheck="false" autocomplete="off" />
              <button type="button" id="ai-deep-search" title="搜索所有会话正文">全文</button>
            </form>
            <div class="ai-chips" id="ai-prov-chips">${this.providerChipsHtml()}</div>
            <div class="ai-deep" id="ai-deep-results">${this.deepResultsHtml()}</div>
            <div class="session-filters">
              <select id="ai-group" aria-label="会话分组">${this.groupOptionsHtml()}</select>
              <span id="ai-list-status" class="truncate">${esc(this.listStatusText())}</span>
              <button id="ai-filter-toggle" class="ghost sm" aria-expanded="false" aria-controls="ai-list-tools">${icon('settings')} 筛选</button>
            </div>
            <div class="ai-list-tools" id="ai-list-tools" hidden>
              <button id="ai-listed-toggle" class="ghost sm ai-listed-toggle" title="隐藏其他后台运行和未登记的会话">客户端和网页</button>
              <button id="ai-archive-toggle" class="ghost sm">已归档</button>
              <button id="ai-unread-toggle" class="ghost sm ai-unread-toggle" title="只看未读会话">未读 <b id="ai-unread-count">${fmtNum(this.unreadCount())}</b></button>
              ${this.subagentToggleHtml()}
      <button type="button" class="ghost sm" id="ai-usage" title="在控制台查看剩余额度和模型用量">${icon('chart',14)} 额度与用量</button>
            </div>
          </div>
          <div class="ai-sess-list" id="ai-list">${this.listHtml()}</div>
        </div>
        <div class="ai-detail" id="ai-detail">${this.detailHtml()}</div>
      </div>
    </section>`;
  }

  /** Attach handlers after `render()` mounted the pane; kicks the first loads. */
  wire(projectSession?: { provider: string; id: string }): void {
    this.watchSuspended = false;
    if (!this.voice.available) this.voice.cancel();
    if (!this.host.agent() || !this.host.hasCap('ai')) return;
    const machineSel = document.getElementById('ai-machine-filter') as HTMLSelectElement | null;
    if (machineSel) {
      machineSel.value = this.st.allMachines ? '*' : (this.host.selectedAgentId() ?? '');
      machineSel.onchange = () => {
        const id = machineSel.value;
        this.host.routeList?.();
        // A page (and any server-side filter on it) belongs to its old scope.
        this.invalidateListRequest();
        this.partialIndex = false;
        if (id === '*') {
          this.st.allMachines = true;
          void this.loadSessions(true);
          return;
        }
        this.st.allMachines = false;
        this.st.peerClients = undefined;
        if (id && id !== this.host.selectedAgentId()) this.host.selectAgent(id);
        else {
          // Returning from the merged view to the current target does not remount the pane.
          this.st.sessions = this.st.sessions.filter(row => !row.machineId || row.machineId === id);
          this.clearMissingProviderFilter();
          this.paintChips();
          this.paintList();
          void this.loadSessions(true);
        }
      };
    }
    const form = document.getElementById('ai-list-form') as HTMLFormElement | null;
    if (form) {
      form.onsubmit = (e) => {
        e.preventDefault();
        const input = document.getElementById('ai-list-query') as HTMLInputElement | null;
        const q = (input?.value || '').trim();
        if (q === this.st.query) return;
        this.st.query = q;
        this.refilter();
      };
    }
    const queryInput = document.getElementById('ai-list-query') as HTMLInputElement | null;
    if (queryInput) {
      queryInput.oninput = () => {
        const q = queryInput.value.trim();
        if (this.queryTimer !== undefined) window.clearTimeout(this.queryTimer);
        this.queryTimer = window.setTimeout(() => {
          this.queryTimer = undefined;
          if (q === this.st.query) return;
          this.st.query = q;
          this.refilter();
        }, this.partialIndex ? QUERY_DEBOUNCE_MS : 60);
      };
    }
    const filters = document.getElementById('ai-filter-toggle');
    const tools = document.getElementById('ai-list-tools');
    if (filters && tools) filters.onclick = () => {
      tools.hidden = !tools.hidden;
      filters.setAttribute('aria-expanded', String(!tools.hidden));
    };
    const usage = document.getElementById('ai-usage');
    if (usage) usage.onclick = () => this.host.openUsage?.();
    const archived = document.getElementById('ai-archive-toggle');
    if (archived) archived.onclick = () => {
      this.st.archivedOnly = !this.st.archivedOnly;
      this.st.listWindow = LIST_WINDOW;
      this.paintList();
    };
    this.listPainted = '';
    this.paintList();
    const group = document.getElementById('ai-group') as HTMLSelectElement | null;
    if (group) {
      group.value = this.st.group;
      group.onchange = () => {
        this.st.group = (group.value as GroupMode) || 'workspace';
        this.st.listWindow = LIST_WINDOW;
        this.paintList();
      };
    }
    const subToggle = document.getElementById('ai-sub-toggle');
    if (subToggle) {
      subToggle.onclick = () => {
        this.st.showSubagents = !this.st.showSubagents;
        this.st.listWindow = LIST_WINDOW;
        this.paintChips();
        this.paintList();
        const btn = document.getElementById('ai-sub-toggle');
        if (btn) btn.classList.toggle('on', this.st.showSubagents);
      };
    }
    const reload = document.getElementById('ai-reload');
    if (reload) {
      reload.onclick = () => {
        this.refreshNow();
      };
    }
    const newSession = document.getElementById('ai-new-session');
    if (newSession) newSession.onclick = () => this.openNewSession();
    const deepSearch = document.getElementById('ai-deep-search');
    if (deepSearch) deepSearch.onclick = () => void this.runDeepSearch();
    const deepResults = document.getElementById('ai-deep-results');
    if (deepResults) {
      deepResults.onclick = (e) => {
        const target = e.target as HTMLElement;
        if (target.closest('#ai-deep-clear')) {
          this.clearDeepSearch();
          return;
        }
        const hit = target.closest<HTMLElement>('[data-deep-id]');
        if (!hit) return;
        const provider = hit.dataset.deepProvider ?? '';
        const id = hit.dataset.deepId ?? '';
        const seq = Number(hit.dataset.deepSeq);
        if (provider && id) {
          // A hit knows its event seq: open the window around it, not the tail.
          void this.openSession(provider, id, Number.isFinite(seq) && seq >= 0 ? { aroundSeq: seq } : {});
        }
      };
    }
    const unreadToggle = document.getElementById('ai-unread-toggle');
    if (unreadToggle) {
      unreadToggle.onclick = () => {
        this.st.unreadOnly = !this.st.unreadOnly;
        this.st.listWindow = LIST_WINDOW;
        this.paintList();
      };
    }
    const listedToggle = document.getElementById('ai-listed-toggle');
    if (listedToggle) {
      listedToggle.onclick = () => {
        this.st.onlyListed = !this.st.onlyListed;
        try {
          window.localStorage.setItem('aiomne:ai:onlyListed', this.st.onlyListed ? '1' : '0');
        } catch {
          /* private mode: the filter still works for this page */
        }
        this.st.listWindow = LIST_WINDOW;
        this.paintList();
      };
    }
    this.startListPoll();
    this.startStatusPoll();
    const chips = document.getElementById('ai-prov-chips');
    if (chips) {
      chips.onclick = (e) => {
        const el = (e.target as HTMLElement).closest<HTMLElement>('[data-provider-filter]');
        if (!el) return;
        const value = el.dataset.providerFilter || '';
        this.st.providerFilter = value ? value : null;
        this.st.listWindow = LIST_WINDOW;
        this.paintChips();
        this.refilter();
      };
    }
    const list = document.getElementById('ai-list');
    if (list) {
      if (this.st.allMachines && this.listScrollTop) list.scrollTop = this.listScrollTop;
      list.onclick = (e) => {
        const edit = (e.target as HTMLElement).closest<HTMLElement>('button[data-rename]');
        if (edit) {
          this.voice.cancel();
          return renameFromList(edit, this.st.sessions, this.host.rename);
        }
        const retry = (e.target as HTMLElement).closest<HTMLElement>('[data-list-retry]');
        if (retry) {
          void this.loadSessions(true);
          return;
        }
        const more = (e.target as HTMLElement).closest<HTMLElement>('[data-list-more]');
        if (more) {
          this.st.listWindow += LIST_WINDOW;
          this.paintList();
          return;
        }
        const groupToggle = (e.target as HTMLElement).closest<HTMLElement>('[data-group-toggle]');
        if (groupToggle) {
          const key = groupToggle.dataset.groupToggle || '';
          if (key) {
            const next = new Set(this.st.collapsedGroups);
            if (next.has(key)) next.delete(key);
            else next.add(key);
            this.st.collapsedGroups = next;
            this.paintList();
          }
          return;
        }
        const el = (e.target as HTMLElement).closest<HTMLElement>('[data-sess-provider]');
        if (!el) return;
        const provider = el.dataset.sessProvider || '';
        const id = el.dataset.sessId || '';
        if (!provider || !id) return;
        const machineId = el.dataset.machineId;
        if (machineId && machineId !== this.host.selectedAgentId()) {
          if (!this.host.peers().some((peer) => peer.id === machineId)) return;
          this.host.selectAgent(machineId);
          if (this.host.selectedAgentId() !== machineId || !this.host.hasCap('ai')) return;
        }
        if (this.st.sel?.provider === provider && this.st.sel.id === id && !this.st.newOpen &&
            !this.st.detailError && (this.st.detail || this.st.detailLoading)) {
          this.revealSession(provider, id);
          this.attachWatchIfLive();
          return;
        }
        void this.openSession(provider, id);
      };
      list.onscroll = () => {
        if (list.scrollTop + list.clientHeight < list.scrollHeight - 140) return;
        if (this.st.listWindow >= this.st.sessions.length) return;
        this.st.listWindow += LIST_WINDOW;
        this.paintList();
      };
    }

    this.bindDetail();

    // A restored list can render immediately, but controls must use the
    // newly selected machine's capabilities, even before the next poll.
    if (!this.st.listLoading && (!this.st.listLoaded || (this.st.allMachines && !this.st.providersLoaded))) {
      void this.loadSessions(true);
    }
    if (projectSession) {
      this.st.view = 'conversation';
      this.st.kinds = new Set();
      this.st.search = '';
      this.st.onlyImportant = false;
      void this.openSession(projectSession.provider, projectSession.id);
      return;
    }
    if (this.st.sel && !this.st.newOpen && !this.st.detail && !this.st.detailLoading && !this.st.detailError) {
      void this.openSession(this.st.sel.provider, this.st.sel.id, { auto: true, aroundSeq: this.sessionRead?.aroundSeq });
    }
    this.attachWatchIfLive();
    this.paintWatchButton();
    this.updateDetailAttrs();
  }

  focusQuery(): void {
    const input = document.getElementById('ai-list-query') as HTMLInputElement | null;
    input?.focus();
    input?.select();
  }

  showList(): void {
    this.setMobileDetail(false);
    const back = document.getElementById('ai-back');
    if (!back) return;
    back.classList.remove('from-project');
    back.title = '返回列表';
    back.setAttribute('aria-label', back.title);
    back.onclick = () => this.setMobileDetail(false);
  }

  private revealSession(provider: string, id: string, auto = false): void {
    // A background retry on reconnect must not replace the phone's list URL.
    if (!auto) this.setMobileDetail(true);
    else if (!this.mobileDetail && window.matchMedia?.('(max-width: 900px)').matches) return;
    try {
      this.host.route(provider, id);
    } catch {
      /* routing is best effort */
    }
  }

  /** An explicit link reveals an already selected chat. A reconnect preserves the list. */
  selectSession(provider: string, id: string, reveal = false): void {
    if (!provider || !id || !this.host.agent() || !this.host.hasCap('ai')) return;
    // A reconnect may reapply the hash of the chat behind the creation form.
    if (!reveal && this.st.newOpen && this.st.sel?.provider === provider && this.st.sel.id === id) return;
    // Reconnecting the socket reapplies the URL. Keep the list visible if the
    // user went back, and never discard extra pages or a search window.
    const resume = this.st.sel?.provider === provider && this.st.sel.id === id && !this.st.newOpen;
    if (resume && (this.st.detailLoading || (this.st.detail && !this.st.detailError))) {
      if (reveal) this.revealSession(provider, id);
      if (!this.st.detailLoading) this.refreshNow();
    } else {
      void this.openSession(provider, id, { auto: resume && !reveal });
    }
  }

  /** Unlike a restored deep link, tapping an alert always reveals the conversation. */
  openApprovalSession(id: string): void {
    if (!id || !this.host.agent() || !this.host.hasCap('ai')) return;
    if (this.st.sel?.provider === 'codex' && this.st.sel.id === id && this.st.detail && !this.st.detailError && !this.st.newOpen) {
      this.revealSession('codex', id);
      this.attachWatchIfLive();
      void this.refreshApprovals(true);
    } else {
      void this.openSession('codex', id);
    }
  }

  /**
   * Shell hook: the tab became visible again. Background tabs have their timers
   * throttled, so pull the session index and the open session's status/transcript
   * immediately instead of waiting for the next poll tick.
   */
  refreshNow(source: 'explicit' | 'foreground' = 'explicit'): void {
    this.timelineScroll.visible();
    if (!this.host.agent() || !this.host.hasCap('ai')) return;
    // An index read already in flight serves a foreground event too. Explicit
    // refreshes, filter changes and writes can still queue a fresh index.
    if (source !== 'foreground' || !this.st.listLoading) void this.loadSessions(true);
    if (!this.st.sel || this.st.newOpen || this.st.detailLoading || this.st.eventsLoading) return;
    this.attachWatchIfLive();
    void this.refreshSelectedStatus(true);
  }

  /**
   * Compact state snapshot for the shell's "AI 概览" strip: session totals per
   * provider, pending approvals of the open session and the current selection.
   */
  overview(): AiExplorerOverview {
    const counts = new Map<string, number>();
    for (const p of this.st.providers) {
      if (Number.isFinite(p.count)) counts.set(p.id, Math.max(0, Number(p.count)));
    }
    if (!counts.size) {
      for (const s of this.st.sessions) counts.set(s.provider, (counts.get(s.provider) ?? 0) + 1);
    }
    const sel = this.st.sel;
    const summary = sel ? this.selectedSummary() : undefined;
    return {
      total: this.st.total || this.st.sessions.length,
      // The overview always counts user-visible threads, independent of the
      // list toggle (subagents are reported separately as `subagents`).
      visible: this.st.sessions.filter((s) => s.kind !== 'subagent').length,
      subagents: this.subagentSessions().length,
      providers: [...counts.entries()].map(([pid, count]) => ({ id: pid, count })),
      pendingApprovals: this.approvalCount(),
      listLoaded: this.st.listLoaded,
      listLoading: this.st.listLoading,
      selected: sel ? { provider: sel.provider, id: sel.id, status: summary?.status ?? '' } : null,
    };
  }

  /** Refresh the machine filter options / machine label after a peers update. */
  refreshMachines(): void {
    const sel = document.getElementById('ai-machine-filter') as HTMLSelectElement | null;
    if (sel) {
      sel.innerHTML = this.machineOptionsHtml();
      sel.value = this.st.allMachines ? '*' : (this.host.selectedAgentId() ?? '');
    }

  }

  private machineOptionsHtml(): string {
    const peers = this.host.peers();
    const selected = this.host.selectedAgentId();
    const all = `<option value="*" ${this.st.allMachines ? 'selected' : ''}>所有机器（合并列表）</option>`;
    if (!peers.length) return `${all}<option value="">暂无在线机器</option>`;
    return (
      all +
      peers
        .map(
          (p) =>
            `<option value="${esc(p.id)}" ${!this.st.allMachines && p.id === selected ? 'selected' : ''}>${esc(p.name)}${
              p.mode ? ` · ${p.mode === 'plan' ? '只读' : p.mode === 'edit' ? '可编辑' : '完全访问'}` : ''
            }</option>`,
        )
        .join('')
    );
  }

  /* --------------------------------------------------------------- providers */

  private providerCaps(provider: string | undefined): AiProviderCapabilities {
    const found = provider ? this.st.providers.find((p) => p.id === provider) : undefined;
    return (
      found?.capabilities ?? {
        read: false,
        watch: false,
        create: false,
        manage: false,
        fork: false,
        attach: false,
        modelSwitch: false,
        send: false,
        queue: false,
        steer: false,
        interrupt: false,
        approve: false,
      }
    );
  }

  private providerLabel(provider: string): string {
    return this.st.providers.find((p) => p.id === provider)?.label || provider;
  }

  private async loadProviders(force: boolean): Promise<void> {
    if (this.st.providersLoaded && !force) return;
    if (!this.host.hasCap('ai')) return;
    const scope = this.st;
    try {
      const res = await this.host.call<{ providers: AiProviderDescriptor[] }>('ai.providers', {}, 30_000);
      if (scope !== this.st || (!force && scope.providersLoaded)) return;
      this.st.providers = Array.isArray(res?.providers) ? res.providers : [];
      this.st.providersLoaded = true;
      this.st.providersError = '';
      if (!scope.listLoading && this.clearMissingProviderFilter()) this.refilter();
    } catch (e) {
      if (scope !== this.st) return;
      this.st.providersError = errorText(e);
      this.host.reportError('ai.providers', e);
    }
    this.paintChips();
    this.syncNewProvider();
    this.paintControls();
    if (this.st.detail) {
      if (this.st.runState === 'running') this.ensureApprovalPoll();
      this.attachWatchIfLive();
    }
  }

  private listClients(): Set<string> {
    const ids = new Set(this.st.providers.filter(hasClient).map(p => p.id));
    if (this.st.allMachines && this.st.peerClients) {
      for (const clients of this.st.peerClients.values()) {
        for (const id of clients ?? []) ids.add(id);
      }
    }
    // History can arrive before the control probe, or come from a read-only client.
    for (const row of this.st.sessions) ids.add(row.provider);
    return ids;
  }

  private clientsReady(): boolean {
    if (!this.st.providersLoaded) return false;
    if (!this.st.allMachines || !this.host.callAgent) return true;
    return !!this.st.peerClients && ![...this.st.peerClients.values()].includes(undefined);
  }

  private clearMissingProviderFilter(): boolean {
    const id = this.st.providerFilter;
    if (!id || !this.clientsReady() || this.listClients().has(id)) return false;
    this.st.providerFilter = null;
    this.st.listWindow = LIST_WINDOW;
    return true;
  }

  private providerTitle(p: AiProviderDescriptor): string {
    const caps = (['read', 'watch', 'send', 'queue', 'steer', 'interrupt', 'approve'] as const)
      .filter(key => p.capabilities[key]);
    return `${p.label} (${p.kind}) — ${p.status}${p.error ? `: ${p.error}` : ''}\ncapabilities: ${
      caps.join(', ') || 'none'
    }${p.roots?.length ? `\nroots: ${p.roots.join(', ')}` : ''}`;
  }

  private providerChipsHtml(): string {
    const parts: string[] = [];
    const allActive = this.st.providerFilter === null;
    parts.push(`<button class="ai-chip ${allActive ? 'on' : ''}" data-provider-filter="">全部</button>`);
    const ids = this.listClients();
    for (const id of ids) {
      const active = this.st.providerFilter === id;
      // A merged label must not report the selected machine's status for other machines.
      const p = this.st.allMachines ? undefined : this.st.providers.find(p => p.id === id);
      const status = !p || p.status === 'available' ? 'ok' : p.status === 'error' ? 'bad' : 'warn';
      const title = p ? this.providerTitle(p) : clientName(id);
      parts.push(
        `<button class="ai-chip prov p-${esc(providerKind(id))} ${active ? 'on' : ''}" data-provider-filter="${esc(
          id,
        )}" title="${esc(title)}">${status === 'ok' ? '' : `<span class="dot ${status}"></span>`}${
          esc(clientName(id))
        }</button>`,
      );
    }
    if (!ids.size && this.clientsReady()) {
      parts.push('<span class="muted tiny">未发现 AI 客户端</span>');
    }
    return parts.join('');
  }

  private groupOptionsHtml(): string {
    const opts: [GroupMode, string][] = [
      ['workspace', '按项目'],
      ['provider', '按客户端'],
      ['flat', '按时间'],
    ];
    return opts
      .map(([v, label]) => `<option value="${v}" ${this.st.group === v ? 'selected' : ''}>${esc(label)}</option>`)
      .join('');
  }

  /** Sessions the provider spawned on behalf of another thread. */
  private subagentSessions(): AiSessionSummary[] {
    return this.st.sessions.filter((s) => s.kind === 'subagent');
  }

  private subagentToggleHtml(): string {
    return `<button id="ai-sub-toggle" class="ghost sm" title="在父会话下方显示子智能体">子智能体</button>`;
  }

  private listStatusText(): string {
    if (this.st.listLoading && !this.st.listLoaded) return '正在同步…';
    if (this.st.listError) return '同步失败';
    if (!this.st.listLoaded) return '等待连接';
    const mode = this.st.archivedOnly ? '已归档' : this.st.unreadOnly ? '未读' : this.st.onlyListed ? '客户端和网页' : '全部';
    const partial = this.st.total > this.st.sessions.length ? ' · 部分' : '';
    return `${mode} · ${fmtNum(this.visibleSessions().length)}${partial}`;
  }

  private refilter(): void {
    this.st.listWindow = LIST_WINDOW;
    this.paintList();
    const list = document.getElementById('ai-list');
    if (list) list.scrollTop = 0;
    // For a truncated index the server still has to search beyond our window.
    if (this.partialIndex) void this.loadSessions(true);
  }

  private async loadSessions(force: boolean): Promise<void> {
    if (this.st.listLoading) {
      this.listPending ||= force;
      return;
    }
    if (this.st.listLoaded && !force) return;
    const token = ++this.st.listToken;
    const read = ++this.snapshotClock;
    this.st.listLoading = true;
    this.st.listStartedAt = Date.now();
    this.st.listError = '';
    this.startSlowTicker();
    this.paintStatus();
    if (!this.st.listLoaded) this.paintList();
    const args: Record<string, unknown> = { limit: 2000, deferProviders: true };
    if (this.partialIndex && this.st.providerFilter) args.provider = this.st.providerFilter;
    if (this.partialIndex && this.st.query) args.query = this.st.query;
    try {
      // A hung/unroutable op must never leave the list spinning forever: the
      // deadline turns it into a visible, retryable error state instead.
      const res: SessionIndex =
        this.st.allMachines && this.host.callAgent
          ? await this.loadAllMachines(args)
          : await this.withDeadline(
              this.host.call<AiSessionsData>('ai.sessions', args, 180_000),
              // Cold agent: the first call classifies every local transcript, which
              // takes far longer than a warm one (observed >30s with 100+ sessions).
              120_000,
              'ai.sessions',
            );
      if (token !== this.st.listToken) return;
      this.st.peerClients = res?.peerClients;
      this.st.sessions = Array.isArray(res?.sessions) ? res.sessions : [];
      // Read the receipt with its own turn, before a fresher detail snapshot
      // can replace that turn on the selected row.
      this.seedSeen(this.st.sessions);
      // A list has no reliable active turn ID. For the selected conversation,
      // keep the last detail snapshot and confirm a newer change on its own
      // channel. A delayed list may still update unrelated rows and titles.
      const current = this.st.detail?.summary;
      const selected = this.selectedSummary();
      if (current?.provider === 'codex' && selected && selected !== current && this.keyOf(current) === this.selectedKey()) {
        const verify = read > this.appliedTurnRead && !!selected.status &&
          (projectStatus(selected) !== projectStatus(current) ||
            (selected.activeTurnId && selected.activeTurnId !== current.activeTurnId) ||
            (selected.lastTurnEndedAt && selected.lastTurnEndedAt > (current.lastTurnEndedAt ?? 0)));
        copyTurnStatus(selected, current);
        if (verify) void this.refreshSelectedStatus();
      }
      this.st.total = Number.isFinite(res?.total) ? Number(res.total) : this.st.sessions.length;
      if (Array.isArray(res?.providers) && res.providers.length) this.st.providers = res.providers;
      this.st.providersLoaded ||= this.st.providers.length > 0;
      if (this.clearMissingProviderFilter() && args.provider) this.listPending = true;
      if (this.st.providersLoaded) this.attachWatchIfLive();
      if (this.st.providersLoaded) this.syncNewProvider();
      this.st.listLoaded = true;
      // Don't block history on a cold control channel or a legacy agent.
      if (!this.st.providersLoaded) void this.loadProviders(false);
      if (!args.provider && !args.query) {
        this.partialIndex = this.st.total > this.st.sessions.length;
        if (this.partialIndex && (this.st.query || this.st.providerFilter)) this.listPending = true;
      }
      this.st.listWindow = Math.min(Math.max(this.st.listWindow, LIST_WINDOW), Math.max(LIST_WINDOW, this.st.sessions.length));
    } catch (e) {
      if (token !== this.st.listToken) return;
      this.st.listError = errorText(e);
      this.host.reportError('ai.sessions', e);
    } finally {
      if (token === this.st.listToken) {
        this.st.listLoading = false;
        this.st.listStartedAt = 0;
        this.stopSlowTicker();
        if (this.listPending) {
          this.listPending = false;
          void this.loadSessions(true);
          return;
        }
        this.paintStatus();
        this.paintChips();
        this.paintList();
        // The list poll also carries the open session's status: keep the header
        // chip in sync even when the run was started outside this page.
        if (this.st.detail) {
          if ((this.selectedSummary()?.pendingApprovals ?? 0) !== this.approvalCount()) this.scheduleApprovalRefresh();
          this.paintControls();
        }
        else this.paintStatusChip();
      }
    }
    if (this.st.listLoaded && !this.st.sel && !this.st.newOpen && !this.st.allMachines && !this.st.listError &&
        !window.matchMedia?.('(max-width: 900px)').matches) {
      const first = this.visibleSessions().find((session) => session.kind !== 'subagent');
      if (first) void this.openSession(first.provider, first.id, { auto: true });
    }
  }

  private async loadAllMachines(args: Record<string, unknown>): Promise<SessionIndex> {
    const callAgent = this.host.callAgent;
    if (!callAgent) return this.host.call<AiSessionsData>('ai.sessions', args, 180_000);
    const peers = this.host.peers();
    const results = await Promise.all(
      peers.map(async (peer) => {
        try {
          const data = await callAgent<AiSessionsData>(peer.id, 'ai.sessions', args, 30_000);
          const sessions = (data?.sessions ?? []).map((session) => ({ ...session, machine: peer.name, machineId: peer.id }));
          return { machineId: peer.id, sessions, total: data?.total ?? sessions.length, providers: data?.providers };
        } catch {
          return { machineId: peer.id, sessions: [], total: 0 };
        }
      }),
    );
    const sessions = results.flatMap((page) => page.sessions);
    sessions.sort(compareListRows);
    // Controls target the selected host. Its deferred probe may complete on a later poll.
    const selected = this.host.selectedAgentId?.();
    const providers = results.find(page => page.machineId === selected)?.providers;
    const peerClients: PeerClients = new Map();
    for (const page of results) {
      if (page.machineId === selected) continue;
      peerClients.set(page.machineId, page.providers?.length
        ? page.providers.filter(hasClient).map(p => p.id)
        : this.st.peerClients?.get(page.machineId));
    }
    return { sessions, providers: providers?.length ? providers : this.st.providers, peerClients,
      total: results.reduce((sum, page) => sum + page.total, 0) };
  }

  /** Re-render the "loading sessions… Ns" label while a list load is in flight. */
  private startSlowTicker(): void {
    if (this.slowTimer !== undefined) return;
    this.slowTimer = window.setInterval(() => {
      if (!this.st.listLoading) {
        this.stopSlowTicker();
        return;
      }
      this.paintStatus();
    }, 500);
  }

  private stopSlowTicker(): void {
    if (this.slowTimer === undefined) return;
    window.clearInterval(this.slowTimer);
    this.slowTimer = undefined;
  }

  /** Reject with an actionable error when an op promise takes longer than `ms`. */
  private async withDeadline<T>(promise: Promise<T>, ms: number, label: string): Promise<T> {
    let timer: number | undefined;
    try {
      return await Promise.race([
        promise,
        new Promise<T>((_resolve, reject) => {
          timer = window.setTimeout(
            () => reject(new Error(label === 'ai.session'
              ? `读取会话超过 ${Math.round(ms / 1000)} 秒，请重新读取。`
              : `${label} did not answer within ${Math.round(ms / 1000)}s — retry, or check the hub/agent connection`)),
            ms,
          );
        }),
      ]);
    } finally {
      if (timer !== undefined) window.clearTimeout(timer);
    }
  }

  private paintStatus(): void {
    const el = document.getElementById('ai-list-status');
    if (el) el.textContent = this.listStatusText();
  }

  private paintChips(): void {
    const add = document.getElementById('ai-new-session');
    if (add) add.title = this.newSessionTitle();
    const el = document.getElementById('ai-prov-chips');
    if (el) el.innerHTML = this.providerChipsHtml();
  }

  private paintList(): void {
    const el = document.getElementById('ai-list');
    if (!el) return;
    // The list is re-painted by the background poll: never scroll the reader home.
    const html = this.listHtml();
    if (this.listPainted !== html) {
      const scrollTop = el.scrollTop;
      el.innerHTML = html;
      this.listPainted = html;
      el.scrollTop = scrollTop;
    }
    const count = document.getElementById('ai-unread-count');
    if (count) count.textContent = fmtNum(this.unreadCount());
    const toggle = document.getElementById('ai-unread-toggle');
    if (toggle) toggle.classList.toggle('on', this.st.unreadOnly);
    const listed = document.getElementById('ai-listed-toggle');
    if (listed) {
      listed.classList.toggle('on', this.st.onlyListed);
      const unlisted = this.unlistedCount();
      listed.title = `隐藏 ${unlisted} 个其他后台和未登记会话`;
    }
    const sub = document.getElementById('ai-sub-toggle');
    if (sub) sub.textContent = `子智能体 ${this.subagentSessions().length}`;
    for (const [id, on] of [
      ['ai-archive-toggle', this.st.archivedOnly], ['ai-unread-toggle', this.st.unreadOnly],
      ['ai-sub-toggle', this.st.showSubagents], ['ai-listed-toggle', this.st.onlyListed],
      ['ai-filter-toggle', this.st.archivedOnly || this.st.unreadOnly || this.st.showSubagents || !this.st.onlyListed],
    ] as const) {
      const btn = document.getElementById(id);
      btn?.classList.toggle('on', on);
      if (id !== 'ai-filter-toggle') btn?.setAttribute('aria-pressed', String(on));
    }
    this.paintStatus();
  }

  private selectedKey(): string {
    return this.st.sel ? this.keyOf(this.st.sel) : '';
  }

  /** Sessions shown in the list: subagent threads only when the toggle is on. */
  private inScopeSessions(): AiSessionSummary[] {
    const needle = this.st.query.trim().toLowerCase();
    let base = this.st.sessions.filter((s) =>
      !s.hidden && (this.st.showSubagents || s.kind !== 'subagent' || !!s.pendingApprovals) &&
      Boolean(s.archived) === this.st.archivedOnly &&
      (!this.st.providerFilter || this.st.providerFilter === s.provider) &&
      (!needle || [s.title, s.id, s.cwd, s.projectName].some((v) => v?.toLowerCase().includes(needle))),
    );
    if (this.st.onlyListed) base = base.filter((s) => !!s.pendingApprovals || s.kind === 'subagent' || isClientOrWebSession(s));
    base.sort(compareListRows);
    return base;
  }

  private visibleSessions(): AiSessionSummary[] {
    const base = this.inScopeSessions();
    return this.st.unreadOnly ? base.filter((s) => this.isUnread(s)) : base;
  }

  /** Other background sessions hidden by the default scope. */
  private unlistedCount(): number {
    return this.st.sessions.filter(
      (s) => s.kind !== 'subagent' && !isClientOrWebSession(s),
    ).length;
  }

  /** Session provenance is independent of desktop registration. */
  private originBadge(s: AiSessionSummary): string {
    if (isWebDshSession(s)) {
      return '<span class="ai-origin" title="通过 AIOmne 网页创建的 DSH 会话">网页新建</span>';
    }
    if (s.origin === 'headless') {
      return '<span class="ai-origin headless" title="由后台命令行任务创建，客户端可能不显示">headless</span>';
    }
    if (s.origin === 'unlisted') {
      return '<span class="ai-origin unlisted" title="会话文件在磁盘上，但不在 provider 应用的会话索引里（未登记 / 别的 workspace / 应用没登记），所以那个应用里看不到">未登记</span>';
    }
    return '';
  }

  /**
   * Flat row order with subagent rows placed directly after their parent thread
   * (recursively), so the parent/child relation survives workspace grouping.
   * Orphan subagents (parent filtered out by provider/query) stay visible at
   * depth 1 instead of disappearing silently.
   */
  private orderedRows(rows: AiSessionSummary[]): Array<{ session: AiSessionSummary; depth: number }> {
    if (!this.st.showSubagents) {
      return rows.filter((s) => s.kind !== 'subagent' || !!s.pendingApprovals)
        .map((session) => ({ session, depth: session.kind === 'subagent' ? 1 : 0 }));
    }
    const byId = new Set(rows.map((s) => this.keyOf(s)));
    const children = new Map<string, AiSessionSummary[]>();
    const roots: AiSessionSummary[] = [];
    for (const s of rows) {
      const parent = s.parentId && this.keyOf({ ...s, id: s.parentId });
      if (s.kind === 'subagent' && parent && byId.has(parent)) {
        const list = children.get(parent) ?? [];
        list.push(s);
        children.set(parent, list);
      } else {
        roots.push(s);
      }
    }
    const out: Array<{ session: AiSessionSummary; depth: number }> = [];
    const seen = new Set<string>();
    const push = (s: AiSessionSummary, depth: number): void => {
      if (seen.has(this.keyOf(s))) return;
      seen.add(this.keyOf(s));
      out.push({ session: s, depth });
      for (const c of children.get(this.keyOf(s)) ?? []) push(c, depth + 1);
    };
    for (const s of roots) push(s, 0);
    for (const s of rows) if (!seen.has(this.keyOf(s))) out.push({ session: s, depth: 1 });
    return out;
  }

  private listHtml(): string {
    if (this.st.listError) {
      return `<div class="muted pad">会话读取失败 · ${esc(
        this.st.listError,
      )}<div class="ai-retry-row"><button class="ghost sm" data-list-retry="1">重新加载</button></div></div>`;
    }
    if (this.st.listLoading && !this.st.sessions.length) {
      const secs = this.st.listStartedAt ? Math.round((Date.now() - this.st.listStartedAt) / 1000) : 0;
      return `<div class="muted pad">正在读取本地会话… ${secs ? `${secs}s` : ''}</div>`;
    }
    if (!this.st.listLoaded) return '<div class="muted pad">等待会话索引…</div>';
    if (!this.st.sessions.length) return this.emptyListHtml();

    const sessions = this.visibleSessions();
    if (!sessions.length) {
      return this.st.unreadOnly
        ? '<div class="muted pad">没有未读会话，可在筛选中关闭「未读」。</div>'
        : this.emptyListHtml();
    }
    const selKey = this.selectedKey();
    const rowHtml = (s: UiSession, depth = 0, inGroup = true): string => {
      const active = this.keyOf(s) === selKey;
      const unread = this.isUnread(s);
      const status = projectStatus(s);
      const label = sessionStatusLabel(status, s.lastTurnStatus);
      const approvals = active && !this.st.detailLoading ? this.approvalCount() : s.pendingApprovals;
      const questions = active && !this.st.detailLoading ? this.st.questionCards.length : s.pendingQuestions;
      const info = [s.machine, !inGroup && (s.projectName || s.cwd), s.kind === 'fork' && '分支', s.kind === 'subagent' && '子智能体',
        questions && `待回答 ${questions}`, s.waitingForWriter ? '等待桌面端' : s.queued ? `排队 ${s.queued}` : ''].filter(Boolean);
      return `<div class="ai-named-row"><button class="ai-sess${depth ? ' ai-sess-sub' : ''}${active ? ' on' : ''}${unread ? ' unread' : ''}"
        data-machine-id="${esc(s.machineId ?? '')}" data-sess-provider="${esc(s.provider)}" data-provider="${esc(s.provider)}"
        data-sess-id="${esc(s.id)}" data-session-id="${esc(s.id)}" data-events="${s.events}" data-turns="${s.turns}"
        data-subagents="${s.subagents}" data-queued="${s.queued}" data-unread="${unread ? '1' : '0'}" aria-current="${active}"
        data-status="${status}" title="${esc(s.title || s.id)} · ${label} · ${esc(s.cwd)}">
        <span class="ai-sess-top">
          ${status === 'active' ? '<span class="dot live" title="运行中"></span>' : unread ? '<span class="ai-unread-dot" title="未读"></span>' : ''}
          ${s.pinned ? icon('pin',14) : ''}${inGroup ? '' : providerBadge(s.provider)}${this.originBadge(s)}
          <span class="ai-sess-title truncate">${esc(s.title || s.id)}</span>
          ${approvals ? `<span class="ai-run-approvals">待审批 ${fmtNum(approvals)}</span>` : ''}
          ${!approvals && !questions && !s.queued && status !== 'idle' ? `<span class="session-outcome">${label}</span>` : ''}
          <span class="ai-sess-time muted tiny">${esc(fmtAgo(sessionActivityAt(s)))}</span>
        </span>
        ${info.length ? `<span class="session-note truncate">${esc(info.join(' · '))}</span>` : ''}
      </button>${renameButton('session', s)}</div>`;
    };

    if (this.st.group === 'flat') {
      let rendered = 0;
      const entries = this.orderedRows(sessions);
      const parts: string[] = ['<div class="ai-group"><div class="ai-group-body">'];
      for (const entry of entries) {
        if (rendered >= this.st.listWindow) break;
        parts.push(rowHtml(entry.session, entry.depth, false));
        rendered++;
      }
      parts.push('</div></div>');
      parts.push(this.moreRowHtml(rendered, entries.length));
      return parts.join('');
    }

    // workspace (default) = provider -> workspace, provider = provider only.
    interface Group {
      key: string;
      label: string;
      provider: string;
      cwd: string;
      rows: AiSessionSummary[];
    }
    const groups = new Map<string, Group>();
    for (const s of sessions) {
      const workspace = s.projectName || workspaceName(s.cwd);
      const key = this.st.group === 'workspace' ? JSON.stringify([s.provider, projectKey(s)]) : s.provider;
      let g = groups.get(key);
      if (!g) {
        g = { key, label: workspace, provider: s.provider, cwd: s.cwd, rows: [] };
        groups.set(key, g);
      }
      g.rows.push(s);
    }
    // Newest group first, whatever the provider: the session the user just
    // worked on must be at the top of the list, not buried under another
    // provider's older groups (that read as "my latest DSH session is missing").
    const newest = (g: Group): number =>
      g.rows.reduce((max, row) => Math.max(max, sessionActivityAt(row)), 0);
    const ordered = [...groups.values()].sort((a, b) => {
      const blocked = Number(b.rows.some(s => s.pendingApprovals)) - Number(a.rows.some(s => s.pendingApprovals));
      if (blocked) return blocked;
      const pinned = Number(b.rows.some((s) => s.pinned)) - Number(a.rows.some((s) => s.pinned));
      if (pinned) return pinned;
      const at = newest(a);
      const bt = newest(b);
      if (at !== bt) return bt - at;
      const ai = this.st.providers.findIndex((p) => p.id === a.provider);
      const bi = this.st.providers.findIndex((p) => p.id === b.provider);
      return (ai < 0 ? 999 : ai) - (bi < 0 ? 999 : bi);
    });
    let rendered = 0;
    const parts: string[] = [];
    for (const g of ordered) {
      if (rendered >= this.st.listWindow) break;
      const entries = this.orderedRows(g.rows);
      if (!entries.length) continue;
      // Use a path-based group key so a rename preserves collapsed groups.
      const groupKey = encodeURIComponent(g.key);
      const collapsed = this.st.collapsedGroups.has(groupKey);
      const approvals = entries.reduce((n, e) => n + (e.session.pendingApprovals ?? 0), 0);
      const unread = entries.filter((e) => this.isUnread(e.session)).length;
      const label = this.st.group === 'workspace' ? g.label : clientName(g.provider);
      const head = `<div class="ai-named-row"><button class="ai-group-h" data-group-toggle="${esc(groupKey)}" aria-expanded="${!collapsed}" title="${esc(g.cwd || label)}">
        ${icon('chevron', 13)}${icon(this.st.group === 'workspace' ? 'folder' : 'layers')}
        <span class="ai-ws truncate">${esc(label)}</span><span class="ai-gc">${entries.length}</span>
        ${collapsed && approvals ? `<span class="ai-run-approvals">待审批 ${fmtNum(approvals)}</span>` : ''}
        ${unread ? `<span class="ai-gunread">${unread} 未读</span>` : ''}<span class="spacer"></span>
        ${this.st.group === 'workspace' ? providerBadge(g.provider) : ''}
      </button>${this.st.group === 'workspace' ? renameButton('project', g.rows[0]!) : ''}</div>`;
      if (collapsed) {
        parts.push(`<div class="ai-group collapsed">${head}</div>`);
        rendered += entries.length;
        continue;
      }
      const rows: string[] = [];
      for (const entry of entries) {
        if (rendered >= this.st.listWindow) break;
        rows.push(rowHtml(entry.session, entry.depth, true));
        rendered++;
      }
      parts.push(`<div class="ai-group">${head}<div class="ai-group-body">${rows.join('')}</div></div>`);
    }
    parts.push(this.moreRowHtml(rendered, this.visibleSessions().length));
    return parts.join('') || this.emptyListHtml();
  }

  /**
   * Empty list text. A full-text search runs from the same box, so "no titles
   * match" must point at the hit list instead of looking broken.
   */
  private emptyListHtml(): string {
    if (this.st.deepHits.length) {
      return `<div class="muted pad">标题 / 路径里没有匹配「${esc(
        this.st.deepQuery || this.st.query,
      )}」，但全文命中了 ${fmtNum(this.st.deepHits.length)} 处 —— 见上方全文结果，点一条会跳到那个事件。</div>`;
    }
    return '<div class="muted pad">没有匹配这个筛选的会话。</div>';
  }

  private moreRowHtml(rendered: number, total: number): string {
    if (rendered >= total) return '';
    return `<button class="ai-list-more ghost sm" data-list-more="1">加载更多 (${fmtNum(rendered)} of ${fmtNum(
      total,
    )})</button>`;
  }

  /* ----------------------------------------------------------------- detail */

  private selectedSummary(): AiSessionSummary | undefined {
    const sel = this.st.sel;
    if (!sel) return undefined;
    return this.st.sessions.find((s) => this.keyOf(s) === this.keyOf(sel)) ?? this.st.detail?.summary;
  }

  private waitingForWriter(): boolean {
    return this.st.sel?.provider === 'codex' && this.st.detail?.summary.waitingForWriter === true;
  }

  /**
   * The status shown in the session header. The provider summary lags while a
   * turn runs (it only changes when the provider writes the turn end), so a run
   * this UI started overrides `idle`/`done` with `active` instead of leaving the
   * header on a stale "done" for the whole run.
   */
  private displayStatus(): { text: string; cls: string; title: string } {
    if (this.approvalCount()) return { text: '待审批', cls: 'warn', title: '等待审批，请查看会话顶部的请求' };
    const summary = this.selectedSummary();
    const status = summary ? projectStatus(summary) : 'idle';
    if (this.st.runState === 'running' && this.st.sel?.provider === 'codex') {
      return { text: '运行中', cls: 'live', title: this.st.queue.length ? '当前回合运行中，另有消息排队等待' : '当前回合运行中' };
    }
    if (this.waitingForWriter()) return { text: '等待桌面端', cls: 'idle', title: WRITER_WAIT_NOTE };
    if (this.st.runState === 'queued') return { text: '排队中', cls: 'idle', title: '消息已排队' };
    const live = this.st.runState === 'running' || this.st.runState === 'sending';
    if (live && status !== 'active') {
      return {
        text: '运行中',
        cls: 'live',
        title: '这一轮还在跑（由本页发起；provider 摘要要等这一轮结束才更新）',
      };
    }
    if (status === 'stopped') {
      const text = summary?.lastTurnStatus === 'failed' ? '失败' : '已中断';
      return { text, cls: 'error', title: text };
    }
    const text = ({ idle: '空闲', done: '已完成', active: '运行中', error: '异常', unknown: '状态未知' } as Record<string, string>)[status] ?? status;
    return { text, cls: stateClass(status), title: text };
  }

  /** Update just the header chip (no full detail repaint, keeps scroll/folds). */
  private paintStatusChip(): void {
    const el = document.querySelector<HTMLElement>('#ai-detail .ai-state');
    if (!el) return;
    const status = this.displayStatus();
    const title = document.querySelector<HTMLElement>('#ai-dh .ai-dh-title');
    const selected = this.selectedSummary();
    const name = selected?.title;
    if (title && name && title.textContent !== name) title.textContent = title.title = name;
    const project = document.getElementById('ai-project-name');
    if (project && selected) {
      const label = selected.projectName || workspaceName(selected.cwd);
      if (project.textContent !== label) project.textContent = label;
    }
    if (el.textContent !== status.text) el.textContent = status.text;
    el.className = `ai-state state-${status.cls}`;
    el.title = status.title;
    // Reflect the live start before the next list update.
    const summary = this.selectedSummary();
    if (summary && this.st.runState === 'running' && summary.status !== 'active') {
      summary.status = 'active';
      this.paintList();
    }
  }

  private readInfo(): string {
    const read = this.sessionRead;
    if (!read) return '';
    const elapsed = Math.max(0, Math.floor(((read.ended ?? Date.now()) - read.started) / 1000));
    const id = this.st.sel?.id ?? '';
    const suffix = this.st.sel?.provider === 'codex' && /^[0-9a-f-]{32,36}$/i.test(id) ? id.slice(-8) : '';
    return [`${elapsed} 秒`, read.limit ? `每页 ${read.limit} 条事件` : '', suffix ? `会话尾号 ${suffix}` : '']
      .filter(Boolean).join(' · ');
  }

  private stopReadTimer(): void {
    if (this.readTimer !== undefined) window.clearInterval(this.readTimer);
    this.readTimer = undefined;
  }

  private paintReadProgress(): void {
    const read = this.sessionRead;
    const phase = document.getElementById('ai-read-phase');
    if (!phase || !read || !this.st.detailLoading) {
      this.stopReadTimer();
      return;
    }
    const text = read.preview ? '正在同步历史和会话状态' : READ_PHASES[read.phase];
    if (phase.textContent !== text) phase.textContent = text;
    const info = document.getElementById('ai-read-info');
    if (info) info.textContent = this.readInfo();
    const retry = document.getElementById('ai-detail-retry');
    if (retry) retry.hidden = Date.now() - read.started < READ_RETRY_AFTER_MS;
  }

  private detailHtml(): string {
    if (this.st.newOpen) return this.newSessionHtml();
    const sel = this.st.sel;
    if (!sel) {
      return `<div class="ai-empty empty-state">${icon('chat', 32)}<strong>选择会话</strong><span>从左侧打开对话，或新建一个会话</span></div>`;
    }
    const back = `<button class="ghost ai-back" id="ai-back">${icon('back')} 返回列表</button>`;
    const detail = this.st.detail;
    const summary = this.selectedSummary();
    if (this.st.detailError || !detail || !summary) {
      const error = this.st.detailError;
      const read = this.sessionRead;
      const hideRetry = !error && (!read || Date.now() - read.started < READ_RETRY_AFTER_MS);
      if (read?.preview?.length && !read.notFound) {
        return `<div class="ai-preview-head">
          ${back}<strong class="truncate">${esc(summary?.title || 'Codex 会话')}</strong>
          <button class="ghost" id="ai-detail-retry"${hideRetry ? ' hidden' : ''}>重新读取</button>
        </div>
        <div class="ai-preview-body ai-timeline">
          <div>${read.preview.map(ev => this.chatMessageHtml(ev, -1, ev.control?.phase === 'commentary')).join('')}</div>
        </div>
        <div class="ai-preview-foot" role="status">
          ${error ? `<span class="err-text">仅显示最新消息 · ${esc(error)}</span>` :
            '<span id="ai-read-phase">正在同步历史和会话状态</span>'}
          <span id="ai-read-info">${esc(this.readInfo())}</span>
        </div>`;
      }
      return `<div class="ai-empty empty-state ai-reading">
        <strong>${error ? '无法读取' : '正在读取'} ${esc(clientName(sel.provider))} 会话</strong>
        ${error ? `<div class="err-text" role="alert">${esc(error)}</div>` : ''}
        ${error && (!read || read.notFound) ? '' :
          `<span id="ai-read-phase" role="status">${error ? '中断阶段 · ' : ''}${esc(READ_PHASES[read?.phase ?? 'preparing'])}</span>`}
        <span id="ai-read-info">${esc(this.readInfo())}</span>
        <div class="ai-reading-actions">${back}<button class="ghost primary" id="ai-detail-retry"${hideRetry ? ' hidden' : ''}>重新读取</button></div>
      </div>`;
    }
    const header = this.detailHeaderHtml(summary);
    return `${header}
      ${this.approvalsPanelHtml()}
      <div class="ai-detail-body">
        ${this.timelineCardHtml()}
        <button type="button" class="ai-side-backdrop" id="ai-side-backdrop" aria-label="关闭信息面板"></button>
        ${this.sideColumnHtml(detail)}
      </div>
      ${this.composerHtml()}`;
  }

  private detailHeaderHtml(s: AiSessionSummary): string {
    const status = this.displayStatus();
    return `<div class="ai-dh" id="ai-dh">
      <button id="ai-back" class="ghost mini-icon ai-back" title="返回列表" aria-label="返回列表">${icon('back',19)}</button>
      <div class="session-heading">
        <div class="ai-dh-row1">
          <span class="ai-dh-title truncate" title="${esc(s.title || s.id)}">${esc(s.title || s.id)}</span>
          ${renameButton('session', s)}
          ${this.originBadge(s)}
          <span class="ai-state state-${esc(status.cls)}" title="${esc(status.title)}">${esc(status.text)}</span>
        </div>
        <div class="session-path">
          ${providerBadge(s.provider)}
          <span class="truncate" id="ai-project-name" title="${esc(s.cwd)}">${esc(s.projectName || workspaceName(s.cwd))}</span>
          <span id="ai-session-model">${this.modelButtonHtml(s)}</span>
          <span class="truncate session-machine">${esc(this.host.machineName())}</span>
          ${s.provider === 'codex' ? `<button type="button" id="ai-approval-settings" class="ghost sm" aria-haspopup="dialog"
            title="查看或修改本会话的审批设置">${icon('settings', 15)}<span>${approvalMode(this.codexSettings).label}</span></button>` : ''}
        </div>
      </div>
      ${this.host.shareSession ? `<button id="ai-share" class="ghost" title="分享会话" aria-label="分享会话">${icon('link',17)}<span>分享</span></button>` : ''}
      <button id="ai-side-toggle" class="ghost ai-side-toggle" aria-label="会话管理与信息" title="会话管理、统计、子智能体与队列">${icon('panel',17)}<span>会话信息</span></button>
    </div>`;
  }

  /* ------------------------------------------------------- user questions */

  private currentQuestion(): QuestionCard | undefined {
    return this.st.questionCards.find((card) => card.request.requestId === this.st.questionRequest);
  }

  private syncQuestions(requests: AiPendingQuestion[] | undefined, read: number): void {
    if (read < this.appliedQuestionRead) return;
    this.appliedQuestionRead = read;
    const state = this.st;
    const previous = state.questionCards;
    const cards: QuestionCard[] = [];
    let edited = false;
    for (const request of requests ?? []) {
      if (!request.requestId || !request.questions?.length) continue;
      const old = previous.find((card) => card.request.requestId === request.requestId &&
        card.request.turnId === request.turnId);
      if (!old) {
        cards.push({ request, index: 0, busy: false, error: '', fields: request.questions.map(() => ({ text: '' })) });
        continue;
      }
      cards.push(old);
      const sameQuestions = JSON.stringify(old.request.questions) === JSON.stringify(request.questions);
      if (sameQuestions && old.request.mode === request.mode && old.request.canSkip === request.canSkip) continue;
      // Desktop can answer one question at a time. Keep the other drafts only
      // for unchanged prompts and choices, along with any in-flight submit.
      edited = true;
      if (!sameQuestions) {
        const current = old.fields[old.index];
        old.fields = request.questions.map((q) => {
          const i = old.request.questions.findIndex((prior) => prior.id === q.id && JSON.stringify(prior) === JSON.stringify(q));
          return old.fields[i] ?? { text: '' };
        });
        old.index = old.fields.findIndex((field) => field === current);
      }
      old.request = request;
      old.error = '';
      if (!sameQuestions) {
        const missing = old.fields.findIndex((_, i) => !questionAnswer(old, i).trim());
        if (old.index < 0 || (missing >= 0 && missing < old.index)) old.index = Math.max(missing, 0);
      }
    }
    // Replacing live inputs on a timer breaks typing, selection and IME composition.
    if (!edited && cards.length === previous.length && cards.every((card, i) => card === previous[i])) return;
    state.questionCards = cards;
    if (!this.currentQuestion()) {
      state.questionRequest = cards[0]?.request.requestId ?? '';
      // A new question must not hide the voice preview or cancel a pending
      // final result in the ordinary composer.
      state.questionsCollapsed = cards.length > 0 && this.voice.dictatingDraft;
    }
    if (state.detail) {
      state.detail.pendingQuestions = cards.map((card) => card.request);
      state.detail.summary.pendingQuestions = cards.length;
    }
    const summary = this.selectedSummary();
    if (summary) summary.pendingQuestions = cards.length;
    if (cards.length) this.ensureApprovalPoll();
    this.paintQuestions();
    this.paintList();
  }

  private questionGate(card: QuestionCard): string {
    if (card.request.mode === 'desktop') return '此问题需要在原 Codex 客户端回答。回答后这里会自动更新。';
    if (!this.host.hasCap('ai') || !this.host.canWrite()) return '当前连接只读，请在原客户端回答。';
    return '';
  }

  private canSkipQuestion(card: QuestionCard): boolean {
    if (this.st.sel?.provider !== 'codex' || card.request.canSkip !== true || this.questionGate(card)) return false;
    const agent = this.host.agent?.();
    const caps = agent?.caps as Record<string, unknown> | undefined;
    return !!agent && agent.id === this.host.selectedAgentId?.() && caps?.['ai.skipQuestion'] === 1;
  }

  private questionsHtml(): string {
    const card = this.currentQuestion();
    if (!card) return '';
    const { request, index, fields, busy } = card;
    const q = request.questions[index]!;
    const field = fields[index]!;
    const total = request.questions.length;
    const cards = this.st.questionCards;
    const gate = this.questionGate(card);
    const disabled = gate || busy ? 'disabled' : '';
    const heading = `<div class="ai-question-head">
      <button type="button" data-question-toggle aria-expanded="${!this.st.questionsCollapsed}" aria-controls="ai-question-content"
        title="${this.st.questionsCollapsed ? '展开提问' : '收起提问，稍后回答'}">
        ${icon('chevron', 15)}<strong>${esc(clientName(this.st.sel?.provider ?? 'AI'))} 待回答</strong>
        <span>${index + 1} / ${total}</span>
      </button>
      ${cards.length > 1 ? `<select data-question-request aria-label="选择待回答请求">${cards.map(({ request: r }, i) =>
        `<option value="${esc(r.requestId)}" ${r === request ? 'selected' : ''}>${i + 1}. ${esc(clip(r.questions[0]?.header || r.questions[0]?.question || '提问', 40))}</option>`,
      ).join('')}</select>` : ''}
    </div>`;
    if (this.st.questionsCollapsed) return heading;
    const options = q.options ?? [];
    const choice = (i: number, name: string, description?: string) => {
      const label = name.replace(/\s*[(（]\s*(?:recommended|推荐)\s*[)）]\s*$/i, '');
      return `<label class="ai-question-choice">
        <input type="radio" name="ai-answer-choice" data-question-choice value="${i}" ${field.choice === i ? 'checked' : ''} ${disabled} />
        <span>${esc(label)}${name !== label ? '<small>推荐</small>' : ''}${description ? `<span class="ai-question-desc">${esc(description)}</span>` : ''}</span>
      </label>`;
    };
    const allowText = !options.length || q.isOther;
    const prompt = options.length ? '输入其他回答' : '输入你的回答';
    const input = `data-question-text aria-label="${prompt}" placeholder="${prompt}" ${disabled}`;
    const canSkip = this.canSkipQuestion(card);
    const localSkip = canSkip && (request.mode === 'queue' || request.mode === 'steer');
    const submitLabel = request.mode === 'queue' ? (canSkip ? '排队回答' : '排队提交答案（下一轮）') : '提交答案';
    const last = index === total - 1;
    const valid = last ? request.questions.every((_, i) => questionAnswer(card, i).trim()) : questionAnswer(card, index).trim();
    const note = gate || (request.mode === 'queue' ? '回答会排在下一轮发送，不会打断当前任务。'
      : request.mode === 'steer' ? '回答会补充到当前回合。' : '');
    return heading + `<div id="ai-question-content">
      <div class="ai-question-body" role="group" aria-labelledby="ai-question-prompt">
        ${q.header && !q.question.includes(q.header) ? `<div class="ai-question-label">${esc(q.header)}</div>` : ''}
        <div id="ai-question-prompt">${esc(q.question)}</div>
        ${options.map((o, i) => choice(i, o.label, o.description)).join('')}
        ${options.length && q.isOther && !gate ? choice(-1, '其他') : ''}
        ${allowText && !gate ? (q.isSecret ? `<input type="password" autocomplete="off" ${input}>` :
          voiceField('ai-question-text', `<textarea id="ai-question-text" rows="2" ${input}>${esc(field.text)}</textarea>`, busy, this.voice.available)) : ''}
        ${note ? `<div class="ai-question-desc">${esc(note)}${localSkip ? '跳过仅在 AIOmne 中隐藏提问，不会发送消息。' : ''}</div>` : ''}
        ${card.error ? `<div class="err-text" role="alert">${esc(card.error)}</div>` : ''}
      </div>
      <div class="ai-question-actions">
        ${canSkip ? `<button type="button" class="ghost" data-question-skip ${busy ? 'disabled' : ''}
          title="不提交回答，跳过${total > 1 ? '本组全部 ' + total + ' 个问题' : '这个问题'}">${card.skipping ? '跳过中…' : total > 1 ? '跳过本组' : '跳过'}</button>` : ''}
        ${index ? `<button type="button" class="ghost" data-question-prev ${busy ? 'disabled' : ''}>上一题</button>` : ''}
        ${!last ? `<button type="button" class="ghost primary" data-question-next ${busy || (!gate && !valid) ? 'disabled' : ''}>下一题</button>`
          : gate ? '' : `<button type="button" class="ghost primary" data-question-submit ${busy || !valid ? 'disabled' : ''}>${busy && !card.skipping ? '提交中…' : submitLabel}</button>`}
      </div>
    </div>`;
  }

  private restoreSecretInput(container: HTMLElement): void {
    // Never put a password into generated markup or an HTML attribute.
    const input = container.querySelector<HTMLInputElement>('input[type="password"][data-question-text]');
    const card = this.currentQuestion();
    if (input && card) input.value = card.fields[card.index]?.text ?? '';
  }

  private paintQuestions(): void {
    const container = document.getElementById('ai-questions');
    if (!container) return;
    container.dataset.open = String(Boolean(this.st.questionCards.length && !this.st.questionsCollapsed));
    container.innerHTML = this.questionsHtml();
    this.restoreSecretInput(container);
    this.voice.bind(container);
  }

  private async answerCurrent(skip = false): Promise<void> {
    const sel = this.st.sel;
    const card = this.currentQuestion();
    if (!sel || !card || card.busy || this.questionGate(card)) return;
    if (skip && (this.st.questionsCollapsed || !this.canSkipQuestion(card))) return;
    if (this.voice.stopBeforeSubmit()) return;
    const request = card.request;
    const { requestId, mode, questions } = request;
    if (skip && card.fields.some(f => f.text || (f.choice ?? -1) >= 0) &&
        !window.confirm(`跳过${questions.length > 1 ? '本组全部 ' + questions.length + ' 个问题' : '这个问题'}？已填的回答将被丢弃。`)) return;
    // Skipping resolves one request, without sending partial answers or a draft.
    const answers = skip ? [] : questions.map((q, index) => ({ questionId: q.id, answer: questionAnswer(card, index) }));
    if (answers.some(({ answer }) => !answer.trim())) return;
    card.busy = true;
    card.skipping = skip;
    card.error = '';
    this.paintQuestions();
    try {
      const result = await this.host.call<AiAnswerData>('ai.answer', {
        provider: sel.provider, id: sel.id, requestId, mode, answers, ...(skip && { skip: true }),
      }, 60_000);
      if (this.st.sel !== sel) return;
      const confirmed = skip ? result?.skipped === true
        : result?.skipped !== true && (result?.answered === true || result?.queued === true);
      if (result?.requestId !== requestId || !confirmed) {
        throw new Error(skip ? '未收到跳过确认，请检查问题状态。' : '未收到本次回答的确认，请检查问题状态。');
      }
      // A poll can already have observed external removal while the positive
      // acknowledgement was in transit. Confirm it without hiding a new card.
      if (this.st.questionCards.includes(card) && (skip ? card.request === request :
          JSON.stringify(card.request.questions) === JSON.stringify(questions))) {
        const remaining = this.st.questionCards.filter((item) => item !== card);
        this.syncQuestions(remaining.map((item) => item.request), ++this.snapshotClock);
      }
      this.host.toast(skip ? (mode !== 'direct' ? '已在 AIOmne 中跳过提问' : questions.length > 1 ? '已跳过本组问题' : '已跳过问题')
        : result.queued ? '答案已排队，将在下一轮发送' : '已提交回答');
      this.catchUpSoon(500);
      this.scheduleApprovalRefresh(300);
    } catch (error) {
      if (this.st.sel !== sel || !this.st.questionCards.includes(card)) return;
      card.error = questions.some((q) => q.isSecret) ? '提交未确认，请检查问题状态后重试。' : errorText(error);
      this.scheduleApprovalRefresh(300);
    } finally {
      card.busy = false;
      card.skipping = false;
      if (this.st.sel === sel && this.currentQuestion() === card) this.paintQuestions();
    }
  }

  /* ------------------------------------------------------------- approvals */

  private approvalCount(): number {
    return this.st.approvals.length || Number(this.st.approvalNotice);
  }

  private approvalsPanelHtml(): string {
    const count = this.approvalCount();
    return `<section class="ai-approvals-wrap${count ? '' : ' hidden'}" aria-label="待审批" id="ai-approvals" data-count="${count}">${this.approvalListHtml()}</section>`;
  }

  private approvalListHtml(): string {
    const { approvals, approvalNotice, approvalBusy, approvalNote, approvalError } = this.st;
    if (!this.approvalCount()) return '';
    const gate = approvals.length ? this.controlReasons('approve').join(' · ') : '';
    const auto = approvalMode(this.codexSettings).mode === 'auto';
    const machine = this.desktopMachine();
    const connected = machine ? this.desktopConnected(machine) : this.st.detail?.summary.desktopApprovalsConnected;
    const note = approvalNotice
      ? (connected === false ? '桌面审批未连接。' : '') + '网页尚未收到可操作的请求，请回发起任务的 Codex 客户端确认。'
      : '';
    return `<div class="ai-approvals-h">
        <span class="ai-approvals-title" role="alert">${auto ? '自动审批已开启，本次仍需人工确认' : '等待审批'}</span>
        <span class="ai-approvals-count">${this.approvalCount()}</span>
        ${approvalNote ? `<span class="ai-approval-note muted tiny" role="status">${esc(approvalNote)}</span>` : ''}
        <span class="spacer"></span>
        <button type="button" class="ghost sm" id="ai-approvals-refresh">刷新</button>
      </div>
      ${note ? `<div class="ai-approval-gate">${note}</div>` : ''}
      ${gate ? `<div class="ai-approval-gate" id="ai-approval-gate">${esc(gate)}</div>` : ''}
      ${approvalError ? `<div class="ai-approval-err" role="alert" id="ai-approval-err">${esc(approvalError)}</div>` : ''}
      <div class="ai-approvals-list">${approvals.map(a => approvalRow(a, approvalBusy, gate)).join('')}</div>`;
  }

  private paintApprovals(): void {
    const wrap = document.getElementById('ai-approvals');
    if (!wrap) return;
    const html = this.approvalListHtml();
    // A streamed token or an unchanged poll must not replace a command the
    // user is scrolling through or a button under their pointer.
    if (this.approvalMarkup.get(wrap) === html) return;
    this.approvalMarkup.set(wrap, html);
    wrap.classList.toggle('hidden', this.approvalCount() === 0);
    wrap.dataset.count = String(this.approvalCount());
    wrap.innerHTML = html;
  }

  /** Merge every detail snapshot, including status polls and history pages.
   * Never let an older response resurrect a resolved request. */
  private syncApprovals(detail: AiSessionDetail, read: number): void {
    const state = this.st;
    const sel = state.sel;
    if (!sel || detail.summary?.id !== sel.id || detail.summary.provider !== sel.provider) return;
    if (sel.provider === 'codex' || sel.provider === 'dsh') this.syncModel(detail, read);
    if (sel.provider === 'codex') this.syncApprovalSettings(detail.summary, read);
    const old = state.approvals;
    const machine = this.desktopMachine();
    const attempt = this.desktopAttempt;
    const connected = detail.summary.desktopApprovalsConnected;
    if (machine && connected !== undefined && (!attempt || attempt.machine !== machine)) {
      this.desktopAttempt = { machine, connected, pending: false, message: '', read };
      this.paintDesktopApprovals();
    } else if (machine && connected !== undefined && attempt && !attempt.pending && read > attempt.read) {
      attempt.read = read;
      if (attempt.connected !== connected) {
        attempt.message = '';
      }
      attempt.connected = connected;
      this.paintDesktopApprovals();
    }
    let changed = false;
    if (read >= this.appliedApprovalRead) {
      this.appliedApprovalRead = read;
      if (state.detail && connected !== undefined) state.detail.summary.desktopApprovalsConnected = connected;
      const next = (detail.pendingApprovals ?? []).filter(a => a.requestId && a.provider === sel.provider && a.id === sel.id);
      // A policy event or an automatic denial is not an invitation to approve.
      const notice = sel.provider === 'codex' && !next.length && detail.summary.approvalNotice === true;
      changed = notice !== state.approvalNotice || JSON.stringify(old) !== JSON.stringify(next);
      if (changed) {
        state.approvals = next;
        state.approvalNotice = notice;
        state.approvalNote = state.approvalError = '';
      }
    }
    for (const summary of [state.detail?.summary, detail.summary, this.selectedSummary()]) {
      if (!summary) continue;
      summary.pendingApprovals = this.approvalCount();
      summary.approvalNotice = state.approvalNotice;
    }
    if (state.detail) state.detail.pendingApprovals = state.approvals;
    detail.pendingApprovals = state.approvals;
    if (this.approvalCount()) this.ensureApprovalPoll();
    if (changed) {
      this.paintList();
      this.paintControls();
      this.host.onSessionsChanged?.();
    }
  }

  private async refreshApprovals(manual: boolean): Promise<void> {
    const sel = this.st.sel;
    if (!sel || !this.host.hasCap('ai')) return;
    if (this.approvalRequest?.sel === sel) {
      this.approvalRequest.manual ||= manual;
      return;
    }
    const request = this.approvalRequest = { sel, manual };
    const read = ++this.snapshotClock;
    try {
      const detail = await this.withDeadline(
        this.host.call<AiSessionDetail>('ai.session', { provider: sel.provider, id: sel.id, limit: 1, tail: true, withRaw: false }, 20_000),
        20_000,
        'ai.session (pending approvals)',
      );
      if (this.approvalRequest !== request || this.st.sel !== sel) return;
      const previousProgress = this.progressTurn();
      this.syncApprovals(detail, read);
      this.syncQuestions(detail.pendingQuestions, read);
      const queueChanged = this.syncQueue(detail, read);
      const turnChanged = !this.st.busyOp && this.syncCodexTurn(detail.summary, read);
      if (previousProgress !== this.progressTurn()) this.paintTimeline();
      if (queueChanged || turnChanged) {
        this.paintList();
        this.paintSide();
      }
      if (request.manual && read === this.appliedApprovalRead) {
        this.st.approvalNote = '已刷新';
        this.st.approvalError = '';
      }
      this.paintControls();
    } catch (e) {
      if (this.approvalRequest !== request || this.st.sel !== sel || read < this.appliedApprovalRead) return;
      if (request.manual) this.host.reportError('ai.session (pending approvals)', e);
      this.st.approvalError = '审批状态刷新失败，请重试。' + errorText(e);
      this.paintApprovals();
    } finally {
      if (this.approvalRequest === request) this.approvalRequest = undefined;
    }
  }

  /** Settings have their own read barrier. Saving must not consume or dismiss
   * a pending request returned by an overlapping approval poll. */
  private syncApprovalSettings(summary: AiSessionSummary, read: number): void {
    let changed = false;
    if (read >= this.settingsRead) {
      this.settingsRead = read;
      const settings = approvalSettings(summary.control);
      changed = !sameSettings(settings, this.codexSettings);
      if (changed) this.codexSettings = settings;
    }
    const settings = this.codexSettings;
    for (const row of [summary, this.st.detail?.summary, this.selectedSummary()]) {
      if (!row || row.provider !== 'codex' || row.id !== summary.id) continue;
      row.control = { ...row.control, approvalPolicy: settings.approvalPolicy, approvalsReviewer: settings.approvalsReviewer,
        permissionPreset: settings.permissionPreset, sandboxMode: settings.sandboxMode };
    }
    if (!changed) return;
    const label = document.querySelector('#ai-approval-settings span');
    if (label) label.textContent = approvalMode(settings).label;
    const info = document.getElementById('ai-control-info');
    if (info && this.st.detail) info.innerHTML = this.controlInfoHtml(this.st.detail);
    this.settingsEditor?.sync();
    this.paintApprovals();
    this.paintDesktopApprovals();
  }

  private currentModel: ModelChoice = {};
  private readonly modelMarkup = new WeakMap<HTMLElement, string>();

  private draftModel(): ModelChoice {
    const model = this.st.modelOverride.trim();
    return { ...(model && { model }), ...(this.st.effort && { effort: this.st.effort }) };
  }

  private supportsModelPicker(provider: string, creating: boolean): boolean {
    const caps = this.providerCaps(provider);
    if (provider === 'dsh') {
      if (!this.host.hasCap('ai.models')) return false;
      if (creating) return caps.createModelSwitch === true;
      return this.host.hasCap('ai.setModel') && this.st.controls.sessionModelSwitch === true;
    }
    return creating ? caps.createModelSwitch ?? caps.modelSwitch : caps.modelSwitch ||
      (!!caps.sessionModelSwitch && this.host.hasCap('ai.setModel'));
  }

  private modelButtonHtml(summary: AiSessionSummary): string {
    const id = this.currentModel.model || summary.model;
    const label = modelLabel({ ...this.currentModel, model: id }, '跟随客户端');
    if (!this.supportsModelPicker(summary.provider, false) || !this.host.canWrite()) {
      return id ? `<span class="truncate">${esc(label)}</span>` : '';
    }
    return `<button type="button" class="ghost sm" aria-haspopup="dialog" aria-label="切换模型，当前为${esc(label)}"
        title="切换模型 · ${esc(label)}"><span>模型</span><span class="truncate">${esc(label)}</span>${icon('chevron', 13)}</button>`;
  }

  private draftModelHtml(): string {
    const choice = this.draftModel();
    if (!choice.model && !choice.effort) return '';
    const disabled = this.st.busyOp ? 'disabled' : '';
    return `<button type="button" class="ghost sm truncate" ${disabled}>下条消息 · ${esc(modelLabel(choice))}</button>
      <button type="button" data-model-clear class="ghost sm" aria-label="清除下条消息的模型设置" ${disabled}>${icon('close', 14)}</button>`;
  }

  private paintModel(): void {
    const update = (id: string, html: () => string) => {
      const el = document.getElementById(id);
      if (!el) return;
      const next = html();
      if (this.modelMarkup.get(el) !== next) {
        this.modelMarkup.set(el, next);
        el.innerHTML = next;
      }
    };
    const summary = this.st.detail?.summary;
    if (summary) update('ai-session-model', () => this.modelButtonHtml(summary));
    update('ai-draft-model', () => this.draftModelHtml());
  }

  // Model confirmations and detail polls may arrive in either order.
  private syncModel(detail: AiSessionDetail, read: number): void {
    const controls = detail.controls ?? {};
    if (read >= this.modelRead) {
      this.modelRead = read;
      const dsh = detail.summary.provider === 'dsh';
      if (dsh && typeof controls.sessionModelSwitch === 'boolean') {
        this.st.controls.sessionModelSwitch = controls.sessionModelSwitch;
        if (this.st.detail?.controls) this.st.detail.controls.sessionModelSwitch = controls.sessionModelSwitch;
      }
      const model = (dsh && typeof controls.modelId === 'string' && dshModelRoute(controls.modelId) && controls.modelId)
        || detail.summary.model || (typeof controls.model === 'string' ? controls.model : undefined);
      if (model) this.currentModel = { model, effort: typeof controls.reasoningEffort === 'string' ? controls.reasoningEffort : undefined };
    }
    const { model, effort } = this.currentModel;
    if (!model) return this.paintModel();
    const route = dshModelRoute(model);
    const display = route?.model ?? model;
    for (const row of [detail.summary, this.st.detail?.summary, this.selectedSummary()]) {
      if (row && row.id === detail.summary.id && row.provider === detail.summary.provider) row.model = display;
    }
    for (const c of [detail.controls, this.st.detail?.controls, this.st.controls]) {
      if (!c) continue;
      c.model = display;
      c.reasoningEffort = effort;
      if (detail.summary.provider === 'dsh') c.modelId = route ? model : undefined;
    }
    this.paintModel();
    const info = document.getElementById('ai-control-info');
    if (info && this.st.detail) info.innerHTML = this.controlInfoHtml(this.st.detail);
  }

  private openModelPicker(creating: boolean): void {
    const state = this.st;
    const sel = state.sel;
    const provider = creating ? state.newProvider : sel?.provider;
    if (!provider || this.modelEditor || creating !== state.newOpen || !this.host.canWrite() ||
        !this.supportsModelPicker(provider, creating) || (!creating && (!state.detail || !sel))) return;
    const machine = this.host.selectedAgentId();
    const dsh = provider === 'dsh';
    const canSave = !creating && this.host.hasCap('ai.setModel') &&
      (dsh || (this.providerCaps(provider).sessionModelSwitch ?? provider === 'codex'));
    const initial = creating ? {} : this.currentModel;
    let closed = false;
    const connected = () => !closed && this.st === state && this.st.sel === sel && this.st.newOpen === creating &&
      (!creating || state.newProvider === provider) && this.host.selectedAgentId() === machine;
    const check = () => {
      if (!connected()) return '会话或电脑已切换，请重新选择。';
      if (!this.host.canWrite() || !this.supportsModelPicker(provider, creating)) return '这台电脑当前不允许修改模型。';
      if (creating ? state.newBusy : state.busyOp || state.manageBusy || state.detailLoading) return '请等待当前操作完成。';
      return '';
    };
    const apply = async (choice: ModelChoice, target: ModelTarget) => {
      const problem = check();
      if (problem) return problem;
      if (target === 'new' && creating) {
        state.newModel = choice;
        const label = document.querySelector('#ai-new-model span');
        if (label) label.textContent = modelLabel(choice);
        return '';
      }
      if (target === 'message' && !creating && this.providerCaps(provider).modelSwitch) {
        state.modelOverride = choice.model || '';
        state.effort = choice.effort || '';
        this.paintControls();
        return '';
      }
      if (!sel || !canSave || !choice.model || !this.host.hasCap('ai.setModel')) return '当前连接不支持保存到会话。';
      if (this.currentModel.model !== initial.model || this.currentModel.effort !== initial.effort) {
        return '当前模型已变化，请关闭后重新选择。';
      }
      try {
        const saved = await this.host.call<AiSetModelData>('ai.setModel', { provider, id: sel.id, ...choice }, 32_000);
        if (!connected() || !state.detail) return '会话已切换，请回原会话核对。';
        if (saved?.id !== sel.id || saved.provider !== provider || saved.appliesFrom !== (dsh ? 'nextStep' : 'nextTurn') ||
            saved.model !== choice.model || (choice.effort && choice.effort !== saved.effort)) {
          return '客户端未确认所选模型，请刷新会话后核对。';
        }
        state.modelOverride = state.effort = '';
        const display = dshModelRoute(saved.model)?.model ?? saved.model;
        this.syncModel({ ...state.detail, summary: { ...state.detail.summary, model: display },
          controls: { ...state.controls, model: display, ...(dsh && { modelId: saved.model }), reasoningEffort: saved.effort } }, ++this.snapshotClock);
        this.paintControls();
        this.host.toast(dsh ? `已保存 ${modelLabel(saved)}，从下一次模型调用生效` : `已保存 ${saved.model}，从下一轮生效`);
        return '';
      } catch (e) {
        return errorText(e) + (dsh ? ' 请核对当前会话的模型。' : ' 也可以选择「随消息提交」。');
      }
    };
    this.modelEditor = showModelPicker({
      title: creating ? this.providerLabel(provider) : state.detail?.summary.title || provider,
      provider, creating, canSave, current: initial, draft: creating ? state.newModel : this.draftModel(),
      canQueue: !!this.providerCaps(provider).queueModelSwitch,
      load: this.host.hasCap('ai.models') ? async () => {
        const result = await this.host.call<AiModelsData>('ai.models', { provider, ...(dsh && !creating && sel && { id: sel.id }) }, 22_000);
        if (!Array.isArray(result?.models)) throw new Error('无效的模型列表');
        return result.models;
      } : undefined,
      check, apply, closed: () => { closed = true; this.modelEditor = undefined; },
    });
  }

  private openApprovalSettings(): void {
    const sel = this.st.sel;
    if (sel?.provider !== 'codex' || !this.st.detail || this.st.newOpen || this.settingsEditor) return;
    const machine = this.host.selectedAgentId();
    const settings = this.codexSettings;
    let closed = false;
    const current = () => !closed && this.st.sel === sel && !this.st.newOpen && this.host.selectedAgentId() === machine &&
      this.host.agent()?.id === machine;
    const check = () => {
      if (!current() || !this.host.hasCap('ai')) return '连接已断开或会话已切换，请重新打开。';
      if (this.host.mode() === 'plan' || !this.host.canWrite()) return '机器为只读模式，请在本机开启编辑权限。';
      const caps = this.host.agent()?.caps as Record<string, unknown> | undefined;
      if (caps?.['ai.codexApprovalSettings'] !== 1) return '当前机器暂不支持修改审批设置，请更新 AIOmne 客户端。';
      if (this.st.detailLoading || this.st.detailError) return '正在读取会话，请稍后重试。';
      if (this.st.detail?.summary.steerTarget === 'desktop' && this.st.detail.summary.desktopApprovalsConnected === false &&
          this.hasActiveTurn()) return '这个会话正在未连接的 Codex 桌面端运行。请在电脑上调整，或等它释放会话后再保存。';
      if (this.codexSettings !== settings) return '会话审批设置已变化，请关闭后重新查看。';
      return '';
    };
    const save = async (mode: AiCodexApprovalMode): Promise<string> => {
      const problem = check();
      if (problem) return problem;
      try {
        const result = await this.host.call<AiSetCodexApprovalData>('ai.setCodexApproval', { provider: 'codex', id: sel.id, mode }, 30_000);
        if (!current() || !this.st.detail) return '会话已切换，请回原会话查看。';
        const updated = approvalSettings(result?.settings);
        if (result?.provider !== 'codex' || result.id !== sel.id || result.appliesFrom !== 'nextTurn' ||
            !result.via || approvalMode(updated).mode !== mode) {
          return '未收到与本会话匹配的保存结果，请刷新核对。';
        }
        this.syncApprovalSettings({ ...this.st.detail.summary, control: updated }, ++this.snapshotClock);
        this.host.toast(`已保存「${approvalMode(updated).label}」，从下一轮开始生效`);
        return '';
      } catch (e) {
        if (current()) this.host.reportError('ai.setCodexApproval', e);
        return '未能确认保存。' + errorText(e);
      } finally {
        if (current()) {
          this.approvalRequest = undefined;
          void this.refreshApprovals(false);
        }
      }
    };
    this.settingsEditor = showApprovalEditor(settings, this.st.detail.summary.title || sel.id, check, save,
      () => { closed = true; this.settingsEditor = undefined; });
  }

  private desktopMachine(): string | undefined {
    if (this.st.sel?.provider !== 'codex') return;
    const agent = this.host.agent?.();
    const caps = agent?.caps as Record<string, unknown> | undefined;
    if (!agent?.id || caps?.['ai.codexDesktopApprovals'] !== 1 || agent.id !== this.host.selectedAgentId?.()) return;
    return agent.id;
  }

  private desktopConnected(machine: string): boolean {
    const attempt = this.desktopAttempt;
    return (attempt?.machine === machine ? attempt.connected : undefined) ??
      (this.st.detail?.summary.desktopApprovalsConnected === true);
  }

  private desktopInterruptHint(): string {
    const summary = this.st.detail?.summary;
    if (this.st.sel?.provider !== 'codex' || !summary ||
        !(summary.nativeQueued || (summary.steerTarget === 'desktop' && this.hasActiveTurn()))) return '';
    const machine = this.desktopMachine();
    const connected = machine ? this.desktopConnected(machine) : summary.desktopApprovalsConnected;
    if (!connected) return '桌面端接手的任务需在原客户端中断，或先开启桌面联动。';
    if (!this.host.canWrite() || !this.providerCaps('codex').interrupt) return '';
    return '桌面已联动，网页可中断桌面任务，引导仍需在桌面端操作。';
  }

  private desktopApprovalsHtml(): string {
    const machine = this.desktopMachine();
    if (!machine) return '';
    const attempt = this.desktopAttempt?.machine === machine ? this.desktopAttempt : undefined;
    const connected = this.desktopConnected(machine);
    const pending = attempt?.pending;
    if (this.codexSettings.approvalPolicy === 'never' && !this.approvalCount() && !pending && !attempt?.message &&
        !this.desktopInterruptHint()) return '';
    const writable = this.host.hasCap('ai') && this.host.canWrite();
    const status = connected ? '已连接' : pending ? '连接中…' : '未连接';
    const label = esc(this.host.machineName?.() || machine);
    const description = connected
      ? `已连接「${label}」的 Codex 桌面端。需要人工确认的请求会显示在会话顶部。联动后可在网页中断桌面任务，引导仍需在桌面端操作。`
      : `通过 AIOmne 启动「${label}」的 Codex。若已打开，请等任务结束后正常退出再连接。不会强制重启或自动批准。从原版入口启动时，审批无法同步到网页，桌面任务需在原客户端中断。`;
    return `<details class="desktop-approvals" data-connected="${connected}"${pending || (!connected && attempt?.message) ? ' open' : ''}>
      <summary>桌面审批 <span>${status}</span></summary>
      <div class="desktop-approvals-body">
        <div id="ai-desktop-info">${description}</div>
        ${attempt?.message ? `<div role="status" class="desktop-result">${esc(attempt.message)}</div>` : ''}
        ${connected ? '' : writable
          ? `<button type="button" class="ghost sm" aria-describedby="ai-desktop-info" data-connect-desktop="${esc(machine)}"${pending ? ' disabled' : ''}>${pending ? '正在连接…' : '连接桌面审批'}</button>`
          : '<span>请在本机开启编辑权限后连接。</span>'}
      </div>
    </details>`;
  }

  private paintDesktopApprovals(): void {
    const root = document.getElementById('ai-desktop-approvals');
    if (!root) return;
    const html = this.desktopApprovalsHtml();
    if (this.desktopMarkup.get(root) === html) return;
    const open = root.querySelector('details')?.open;
    this.desktopMarkup.set(root, html);
    root.innerHTML = html;
    if (open) root.querySelector('details')?.setAttribute('open', '');
  }

  private async connectCodexDesktop(machine: string): Promise<void> {
    if (!machine || this.desktopMachine() !== machine || this.desktopConnected(machine) ||
        !this.host.hasCap('ai') || !this.host.canWrite() || this.desktopAttempt?.pending) return;
    const attempt: NonNullable<typeof this.desktopAttempt> = { machine, pending: true, message: '', read: this.snapshotClock };
    this.desktopAttempt = attempt;
    const current = () => this.desktopAttempt === attempt && this.host.agent?.()?.id === machine &&
      this.host.selectedAgentId?.() === machine;
    this.paintDesktopApprovals();
    try {
      const result = await this.host.call<{ connected: boolean; message: string }>('ai.connectCodexDesktop', {}, 120_000);
      if (!current()) return;
      attempt.connected = result?.connected === true;
      attempt.message = result?.message || (attempt.connected ? '' : '桌面审批尚未连接，请检查 Codex 状态。');
    } catch (error) {
      if (!current()) return;
      attempt.connected = false;
      attempt.message = '未能确认连接。' + errorText(error);
    } finally {
      if (this.desktopAttempt === attempt && !current()) this.desktopAttempt = undefined;
      if (current()) {
        attempt.pending = false;
        attempt.read = ++this.snapshotClock;
        if (this.desktopMachine() === machine) {
          this.paintControls();
          if (attempt.connected) this.scheduleApprovalRefresh(100);
        }
      }
    }
  }

  /** Reload pending approvals after `delayMs` (debounced; live events + control ops). */
  private scheduleApprovalRefresh(delayMs = 150): void {
    if (this.approvalTimer !== undefined) window.clearTimeout(this.approvalTimer);
    this.approvalTimer = window.setTimeout(() => {
      this.approvalTimer = undefined;
      if (this.st.sel) void this.refreshApprovals(false);
    }, delayMs);
  }

  /** True while the provider has a turn that a steer could target. */
  private hasActiveTurn(): boolean {
    if (this.st.runState === 'running' || this.st.runState === 'sending') return true;
    // A pending approval blocks a live provider turn, and the provider reports an
    // active session summary while its turn is open.
    if (this.approvalCount()) return true;
    return this.st.detail?.summary.status === 'active' || Boolean(this.st.detail?.summary.activeTurnId);
  }

  /**
   * While a turn is live, poll `ai.session` for pending approvals. Approval
   * prompts are server requests (not transcript lines), so the durable event
   * stream cannot see them; the poll stops as soon as the run is over.
   */
  private ensureApprovalPoll(): void {
    if (this.approvalPoll !== undefined) return;
    const sel = this.st.sel;
    if (!sel || (!this.providerCaps(sel.provider).approve && !this.st.questionCards.length && !this.approvalCount())) return;
    this.approvalPoll = window.setInterval(() => {
      if (document.visibilityState === 'hidden' || this.st.newOpen) return;
      if (!this.st.sel || (!this.hasActiveTurn() && !this.st.questionCards.length)) {
        this.stopApprovalPoll();
        return;
      }
      void this.refreshApprovals(false);
    }, APPROVAL_POLL_MS);
  }

  private stopApprovalPoll(): void {
    if (this.approvalPoll === undefined) return;
    window.clearInterval(this.approvalPoll);
    this.approvalPoll = undefined;
  }

  private activeKinds(): AiEventKind[] {
    if (this.st.view === 'conversation') return CHAT_KINDS;
    return this.st.kinds.size ? [...this.st.kinds] : [];
  }

  private timelineCountText(): string {
    const visible = this.visibleEvents().length;
    const loaded = this.st.events.length;
    const total = this.st.eventsTotal || loaded;
    const kindFiltered = this.activeKinds().length > 0;
    const liveBits = this.st.live && this.st.liveAppended ? ` · 实时新增 ${fmtNum(this.st.liveAppended)} 条` : '';
    return `${kindFiltered ? '筛选结果' : '全部事件'} · 已显示 ${fmtNum(visible)} / ${fmtNum(total)}${liveBits}`;
  }

  private timelineCardHtml(): string {
    const detail = this.st.view === 'detail';
    return `<div class="ai-tl-card ${detail ? 'show-log' : 'show-chat'}">
      <div class="ai-tl-toolbar">
        <div class="ai-tl-row1">
          <span class="ai-view-switch" id="ai-view-switch">
            <button class="ai-chip ${detail ? '' : 'on'}" data-view="conversation" title="和桌面端一样的对话视图（工具/推理折叠成一行，点开看细节）">对话</button>
            <button class="ai-chip ${detail ? 'on' : ''}" data-view="detail" title="完整分类时间线：逐条事件、按类型筛选">事件</button>
          </span>
          ${detail
            ? `<button class="ai-chip ${this.st.onlyImportant ? 'on' : ''}" id="ai-preset-important" title="preset: conversation, reasoning, tool calls/errors, subagents, turns, errors">仅重要</button>
          <button class="ai-chip ${!this.st.onlyImportant && !this.st.kinds.size ? 'on' : ''}" id="ai-kinds-clear" title="clear the kind filter">全部</button>
          <span class="ai-kind-chips" id="ai-kinds">${this.kindChipsHtml()}</span>`
            : ''}
          <span class="spacer"></span>
          <input id="ai-tl-search" class="ai-tl-search" placeholder="搜索已加载内容" spellcheck="false" autocomplete="off" value="${esc(
            this.st.search,
          )}" />
          <button class="ghost sm ai-live-btn${this.st.watchState === 'connected' ? ' on' : ''}" id="ai-live" aria-pressed="${this.st.live}" title="开关实时订阅，关闭后仍会定期检查新消息">${this.liveButtonLabel()}</button>
        </div>
        <div class="ai-tl-row2" id="ai-preset-row">
          <span class="muted tiny">快捷筛选</span>
          ${this.presetChipsHtml()}
        </div>
        <div class="muted tiny" id="ai-tl-count">${esc(this.timelineCountText())}</div>
      </div>
      <div class="ai-timeline" id="ai-timeline">
        <div class="ai-tl-top" id="ai-tl-top">${this.earlierHtml()}</div>
        <div id="ai-tl-rows">${this.timelineRowsHtml(true)}</div>
        <div class="ai-tl-foot" id="ai-tl-foot">${this.timelineFootHtml()}</div>
      </div>
      <button class="ghost mini-icon hidden" id="ai-to-bottom" aria-label="回到底部" title="回到底部">${icon('down')}</button>
    </div>`;
  }

  /**
   * Bar above the timeline telling the reader which window of the transcript is
   * loaded (newest page by default, or the window around a search hit) and
   * offering the page before it.
   */
  private earlierHtml(): string {
    if (!this.st.events.length || (!this.st.hasEarlier && !this.st.loadedFrom)) return '';
    const older = this.st.loadedFrom;
    const next = Math.min(PAGE_SIZE, older);
    const newer = Math.max(0, (this.st.eventsTotal || this.st.loadedCount) - this.st.nextOffset);
    return `<div class="ai-tl-top-row">
      ${
        this.st.hasEarlier
          ? `<button class="ghost sm" id="ai-tl-earlier" title="载入更早的事件（时间线默认从最新开始）">↑ 载入更早${next ? ` (${fmtNum(next)})` : ''}</button>`
          : '<span class="muted tiny">↑ 这是会话的开头</span>'
      }
      <span class="muted tiny">显示 ${fmtNum(this.st.loadedCount)} / ${fmtNum(
        this.st.eventsTotal || this.st.loadedCount,
      )} 条事件${older ? ` · 更早 ${fmtNum(older)} 条未载入` : ''}${
        newer ? ` · 更新 ${fmtNum(newer)} 条未载入（时间线在下方继续）` : ''
      }</span>
    </div>`;
  }

  private paintEarlier(): void {
    const el = document.getElementById('ai-tl-top');
    if (el) el.innerHTML = this.earlierHtml();
  }

  /** Quick-filter presets: one click picks a kind set (and switches to detail). */
  private static readonly PRESETS: Record<string, readonly AiEventKind[]> = {
    all: [],
    tools: ['tool.call', 'tool.result', 'tool.error'],
    errors: ['error', 'tool.error'],
    subagents: ['subagent.start', 'subagent.progress', 'subagent.catalog'],
    control: ['turn.start', 'turn.end', 'step.start', 'step.end', 'queue.enqueue', 'queue.dequeue', 'steer', 'approval.policy'],
    queue: ['queue.enqueue', 'queue.dequeue', 'steer'],
  };

  private presetChipsHtml(): string {
    const active = [...this.st.kinds].sort().join(',');
    return Object.entries(AiExplorer.PRESETS)
      .map(([name, kinds]) => {
        const on = [...kinds].sort().join(',') === active;
        const label = name === 'all' ? '全部' : name === 'tools' ? '工具' : name === 'errors' ? '错误' : name === 'subagents' ? '子智能体' : name === 'control' ? '控制' : '队列';
        return `<button class="ai-chip ai-preset ${on ? 'on' : ''}" data-preset="${name}" title="快捷筛选：${label}">${label}</button>`;
      })
      .join('');
  }

  private kindChipsHtml(): string {
    const order = [...KIND_ORDER, ...extraKinds()];
    const active = this.st.kinds;
    return order
      .map((kind) => {
        const meta = KIND_META[kind];
        const on = active.has(kind);
        const label = kind.replace(/\./g, '.');
        return `<button class="ai-kind-chip cat-${meta.cat} ${on ? 'on' : ''}" data-kind-chip="${esc(kind)}" title="filter timeline: ${esc(
          label,
        )}">${meta.icon} ${esc(label)}</button>`;
      })
      .join('');
  }

  private liveButtonLabel(): string {
    if (this.st.live) {
      if (this.st.watchState === 'connected') return '实时中';
      if (this.st.watchState === 'polling' || this.st.watchState === 'error') return '定时更新';
      return '同步中';
    }
    return '实时';
  }

  private visibleEvents(): { ev: AiEvent; idx: number }[] {
    const needle = this.st.search.trim().toLowerCase();
    const out: { ev: AiEvent; idx: number }[] = [];
    for (let idx = 0; idx < this.st.events.length; idx++) {
      const ev = this.st.events[idx];
      if (!ev) continue;
      if (needle && !eventSearchText(ev).toLowerCase().includes(needle)) continue;
      out.push({ ev, idx });
    }
    return out;
  }

  private timelineRowsHtml(full: boolean): string {
    if (this.st.view === 'conversation') return this.conversationRowsHtml();
    const items = this.visibleEvents();
    const parts: string[] = [];
    if (!items.length) {
      parts.push(
        `<div class="muted pad">${
          this.st.events.length
            ? '没有匹配的记录'
            : this.activeKinds().length
              ? '没有选中类型的事件'
              : 'no events'
        }</div>`,
      );
    } else {
      let lastTurn: number | undefined;
      for (const { ev, idx } of items) {
        const turnMark =
          ev.kind === 'turn.start' && ev.turn !== undefined && ev.turn !== lastTurn
            ? `<div class="ev-turnsplit">turn ${ev.turn}</div>`
            : '';
        if (ev.turn !== undefined) lastTurn = ev.turn;
        if (full) parts.push(turnMark);
        parts.push(this.eventRowHtml(ev, idx));
      }
    }
    return parts.join('');
  }

  private chatMessageHtml(ev: AiEvent, idx: number, progress = false): string {
    const user = ev.kind === 'message.user';
    const text = ev.text ?? '';
    const search = this.st.search.trim();
    const name = clientName(this.st.sel?.provider ?? 'AI');
    const clock = ev.time ? new Date(ev.time).toLocaleString('zh-CN', { month:'numeric', day:'numeric', hour:'2-digit', minute:'2-digit' }) : '';
    let html = user ? esc(text) : renderMarkdown(text, text.length);
    for (const q of messageQuestions(ev)) {
      const title = q.header && !text.includes(q.header) ? `<strong>${esc(q.header)}</strong>` : '';
      const prompt = text.includes(q.question) ? '' : esc(q.question);
      if (title || prompt) html += `<div class="ai-question-history">${title}${title && prompt ? ' · ' : ''}${prompt}</div>`;
    }
    return `<article class="chat-entry ${user ? 'from-me' : 'from-ai'}${progress ? ' progress-note' : ''}" data-kind="${ev.kind}" data-seq="${ev.seq}">
      <div class="chat-meta">
        ${progress ? '<strong>进度</strong>' : user ? '' : `<span class="client-avatar p-${esc(providerKind(this.st.sel?.provider ?? ''))}">${icon('code')}</span><strong>${esc(name)}</strong>`}
        <time>${esc(clock)}</time>${ev.control?.pending ? '<span>发送中…</span>' : ''}
        ${idx < 0 ? '' : `<button class="copy-message" data-copy="${idx}" title="复制消息" aria-label="复制消息">${icon('copy',14)}</button>`}
      </div>
      <div class="chat-content${user ? '' : ' ev-md'}">${search ? highlightInHtml(html, search) : html}</div>
    </article>`;
  }

  private activityRowsHtml(indices: number[]): string {
    return indices.map((idx) => {
      const ev = this.st.events[idx];
      if (!ev) return '';
      return ev.kind === 'message.assistant' && ev.text?.trim()
        ? this.chatMessageHtml(ev, idx, true)
        : this.eventRowHtml(ev, idx);
    }).join('');
  }

  /** An empty ID means the client reports a running turn without its ID.
   * A history window away from the tail can never contain the live edge. */
  private progressTurn(): string | undefined {
    if (this.st.view !== 'conversation' || this.st.sel?.provider !== 'codex' || this.st.hasMore) return;
    const summary = this.st.detail?.summary;
    if (summary?.activeTurnId) return summary.activeTurnId;
    if (summary?.status === 'active' || (this.st.runState === 'running' && !summary?.lastTurnStatus)) return '';
  }

  private conversationRowsHtml(): string {
    const parts: string[] = [];
    const activity: number[] = [];
    const search = this.st.search.trim();
    const progress = progressIndices(this.st.events);
    const active = this.progressTurn();
    const runningFrom = active === undefined ? this.st.events.length : runningTurnStart(this.st.events, active);
    const flush = (interrupted = false): void => {
      if (!activity.length) return;
      const events = activity.map((idx) => this.st.events[idx]!);
      const errors = events.filter((ev) => ev.kind.includes('error') || ev.tool?.status === 'error').length;
      const tools = events.filter((ev) => ev.kind === 'tool.call').length;
      const notes = activity.filter((idx) => progress.has(idx)).length;
      const label = [notes && `${notes} 条进度`, tools && `${tools} 次工具调用`, errors && `${errors} 个错误`,
        interrupted && '已中断'].filter(Boolean).join(' · ') || '执行过程';
      // Search opens matching groups temporarily. Prepending history can change
      // the first index or extend the group, but its existing sequences survive.
      const running = activity[0]! >= runningFrom;
      const expanded = running ? this.st.expandedRunningTools : this.st.expandedActivity;
      const open = search || events.some((ev) => expanded.has(ev.seq));
      const process = notes && this.st.sel?.provider === 'codex'
        ? '<span class="activity-action"><span>查看过程</span><span>收起过程</span></span>' : '';
      const anchors = notes ? ` data-folded-seqs="${events.map(ev => ev.seq).join(' ')}"` : '';
      parts.push(`<details class="ev-activity" data-indices="${activity.join(',')}" data-count="${activity.length}" data-seq="${events[0]!.seq}"${anchors}${running ? ' data-running="true"' : ''}${open ? ' open' : ''}>
        <summary>${icon('chevron',14)}${icon('activity',15)}${process}<span class="${errors ? 'err-text' : ''}">${label}</span></summary>
        <div class="ev-activity-rows">${open ? this.activityRowsHtml(activity) : ''}</div></details>`);
      activity.length = 0;
    };
    let turn: number | undefined;
    const shown = new Set<string>();
    for (const { ev, idx } of this.visibleEvents()) {
      if (isLiveChunk(ev)) continue;
      if (ev.turn !== undefined && turn !== undefined && ev.turn !== turn) {
        flush();
        shown.clear();
      }
      if (ev.turn !== undefined) turn = ev.turn;
      if (ev.kind === 'turn.start' || ev.kind === 'message.user') shown.clear();
      if (ev.kind === 'turn.start' || ev.kind === 'turn.end') {
        const missingCredential = ev.kind === 'turn.end' && this.st.sel?.provider === 'dsh' && ev.control?.errorCode === 'MISSING_CREDENTIAL';
        flush(!missingCredential && (ev.control?.aborted === true || ev.control?.interrupted === true || ev.control?.status === 'interrupted'));
        // DSH can end its very first turn before emitting an assistant message.
        // Render only the agent's user-facing credential error, never raw terminal payloads.
        if (missingCredential) {
          const reason = ev.text?.trim() || '请先为 DSH 配置模型密钥。';
          if (!shown.has(reason)) {
            const html = esc(reason);
            parts.push(`<div class="chat-entry from-ai" data-kind="turn.end" data-seq="${ev.seq}">
              <div class="chat-content err-text" role="status">${search ? highlightInHtml(html, search) : html}</div></div>`);
            shown.add(reason);
          }
        }
        continue;
      }
      // Native tool answers have no separate user message. Keep the pair in
      // the conversation, and leave the original tool event in the event view.
      const replies = ev.control?.questionReplies;
      if (ev.kind === 'tool.result' && Array.isArray(replies) && replies.length) {
        flush();
        for (const row of replies) {
          parts.push(`<article class="chat-entry from-ai ai-question-history" data-seq="${ev.seq}">
            <div class="chat-content">${esc(String(row.question))}</div></article>
            <article class="chat-entry from-me"><div class="chat-content">${esc(String(row.answer))}</div></article>`);
        }
        continue;
      }
      const text = ev.text ?? '';
      const user = ev.kind === 'message.user';
      if (user && /^(?:<system-reminder>|Time sampled while preparing)/i.test(text.trim())) continue;
      if (progress.has(idx) && idx >= runningFrom && !search) {
        flush();
        parts.push(this.chatMessageHtml(ev, idx, true));
        continue;
      }
      if (progress.has(idx) || (!user && ev.kind !== 'message.assistant') || (!text.trim() && !messageQuestions(ev).length)) {
        if (progress.has(idx) || search || ev.tool || ev.subagent || /^(tool\.|reasoning|error|job\.|subagent\.)/.test(ev.kind)) activity.push(idx);
        continue;
      }
      flush();
      parts.push(this.chatMessageHtml(ev, idx));
      if (!user && this.st.sel?.provider === 'dsh') shown.add(text.trim());
    }
    flush();
    return parts.join('') || `<div class="muted pad">${search ? '未找到匹配内容' : '这一页还没有消息'}</div>`;
  }

  private eventRowHtml(ev: AiEvent, idx: number): string {
    const meta = KIND_META[ev.kind] ?? { icon: '•', cat: 'raw' };
    const bits: string[] = [];
    if (ev.turn !== undefined) bits.push(`t${ev.turn}`);
    if (ev.step !== undefined) bits.push(`s${ev.step}`);
    const clock = fmtClock(ev.time);
    if (clock) bits.push(clock);
    bits.push(`#${ev.seq}`);
    const search = this.st.search.trim();
    const pending = ev.control?.pending === true;
    return `<div class="ev cat-${esc(meta.cat)}${pending ? ' ev-pending' : ''}" data-kind="${esc(ev.kind)}" data-event-kind="${esc(
      ev.kind,
    )}" data-seq="${ev.seq}" data-event-seq="${ev.seq}" data-ev="${idx}">
      <span class="ev-ico" title="${esc(ev.kind)}">${meta.icon}</span>
      <div class="ev-body">
        <div class="ev-head">
          <span class="ev-kind">${esc(ev.kind)}</span>
          <span class="ev-bits">${esc(bits.join(' · '))}${pending ? ' · 发送中…' : ''}</span>
          ${this.eventBadgesHtml(ev)}
        </div>
        ${this.eventBodyHtml(ev, search)}
        <details class="ev-payload" data-ev="${idx}"><summary>payload</summary><pre class="mono"></pre></details>
      </div>
    </div>`;
  }

  private eventBadgesHtml(ev: AiEvent): string {
    const bits: string[] = [];
    const usage = usageBits(ev.usage);
    for (const u of usage) bits.push(`<span class="ev-badge usage">${esc(u)}</span>`);
    if (ev.tool?.status) bits.push(`<span class="ev-badge tool-${esc(ev.tool.status)}">${esc(ev.tool.status)}</span>`);
    if (ev.tool?.durationMs !== undefined) bits.push(`<span class="ev-badge">${fmtCompact(ev.tool.durationMs)}ms</span>`);
    if (ev.subagent?.depth !== undefined) bits.push(`<span class="ev-badge sub">d${ev.subagent.depth}</span>`);
    if (ev.control?.live === true) bits.push('<span class="ev-badge live">live</span>');
    return bits.join('');
  }

  private eventBodyHtml(ev: AiEvent, search: string): string {
    const parts: string[] = [];
    const tool = ev.tool;
    if (tool) {
      const status = tool.status ? ` ev-tool-${esc(tool.status)}` : '';
      const input = tool.input !== undefined ? clip(typeof tool.input === 'string' ? tool.input : JSON.stringify(tool.input), 240) : '';
      const output = tool.output ? clip(tool.output, 500) : '';
      parts.push(`<div class="ev-tool${status}">
        <span class="ev-tool-name">${esc(tool.name || 'tool')}</span>
        ${tool.id ? `<span class="ev-tool-id mono tiny">${esc(tool.id)}</span>` : ''}
        ${input ? `<div class="ev-tool-io mono"><span class="io-label">in</span> ${esc(clip(input, 200))}</div>` : ''}
        ${output ? `<div class="ev-tool-io mono"><span class="io-label">out</span> ${esc(clip(output, 400))}</div>` : ''}
      </div>`);
    }
    if (ev.subagent) {
      const name = ev.subagent.name || ev.subagent.id;
      parts.push(
        `<div class="ev-sub">${esc(name)}${ev.subagent.status ? ` <span class="ev-badge">${esc(ev.subagent.status)}</span>` : ''}${
          ev.subagent.parentId ? ` <span class="muted tiny mono">parent ${esc(ev.subagent.parentId.slice(0, 12))}</span>` : ''
        }${ev.subagent.progress ? ` <span class="muted tiny">${esc(clip(ev.subagent.progress, 160))}</span>` : ''}</div>`,
      );
    }
    if (ev.kind === 'token.usage' && ev.usage) {
      parts.push(
        `<div class="ev-usage">input ${fmtNum(ev.usage.input)} · output ${fmtNum(ev.usage.output)} · cached ${fmtNum(
          ev.usage.cached ?? 0,
        )}${ev.usage.total !== undefined ? ` · total ${fmtNum(ev.usage.total)}` : ''}</div>`,
      );
    }
    if (ev.control && isControlKind(ev.kind)) {
      const rows: string[] = [];
      for (const [k, v] of Object.entries(ev.control)) {
        const text = scalarText(v);
        if (text === undefined) continue;
        rows.push(`<span class="ev-kv"><b>${esc(k)}</b>=${esc(clip(text, 120))}</span>`);
        if (rows.length >= 6) break;
      }
      if (rows.length) parts.push(`<div class="ev-control">${rows.join(' ')}</div>`);
    }
    const text = typeof ev.text === 'string' && ev.text ? ev.text : ev.kind === 'raw' ? rawText(ev) : '';
    if (text) {
      if (isMarkdownKind(ev.kind)) {
        // Provider replies are Markdown: render it instead of showing `**bold**`
        // and ``` fences literally. Escaped-first rendering, no raw HTML.
        const html = renderMarkdown(clip(text, 12000), 12000);
        parts.push(
          `<div class="ev-text ev-md" title="点击展开/收起">${search ? highlightInHtml(html, search) : html}</div>`,
        );
      } else {
        const escaped = esc(clip(text, 2200));
        parts.push(`<div class="ev-text">${highlightHtml(escaped, search)}</div>`);
      }
    }
    return parts.join('');
  }

  private timelineFootHtml(): string {
    const parts: string[] = [];
    if (this.st.eventsLoading) parts.push('<span class="dot live"></span> 正在加载…');
    else if (this.st.hasMore) {
      parts.push(
        `<button class="ghost sm" id="ai-tl-more">载入更新的 ${fmtNum(
          Math.min(PAGE_SIZE, Math.max(0, this.st.eventsTotal - this.st.nextOffset)),
        )} 条</button>`,
        '<span class="muted tiny">下方还有更新记录</span>',
      );
    } else if (this.st.events.length && this.st.view === 'detail') {
      parts.push(`<span class="muted tiny">已到末尾 · ${fmtNum(this.st.eventsTotal)} 条事件</span>`);
    }
    if (this.st.live && (this.st.view === 'detail' || this.st.watchError)) {
      const cls = this.st.watchState === 'connected' ? 'live' : this.st.watchState === 'error' ? 'bad' : 'warn';
      const note = this.st.watchError || this.liveButtonLabel();
      parts.push(`<span class="dot ${cls}"></span><span class="muted tiny">${esc(note)}</span>`);
    }
    return parts.join(' ');
  }

  private sideColumnHtml(detail: AiSessionDetail): string {
    return `<aside class="ai-side">
      <div class="side-heading"><strong>会话信息</strong><button class="ghost mini-icon" id="ai-side-close" aria-label="关闭">${icon('close',18)}</button></div>
      <div class="ai-dh-actions" id="ai-dh-actions">${this.manageActionsHtml(this.selectedSummary() ?? detail.summary)}</div>
      <div class="muted tiny mono session-id">${esc(detail.summary.id)}</div>
      <div class="card ai-card mu-card">
        <div class="card-h"><span>额度与用量</span><button type="button" id="ai-usage-refresh" class="ghost right" aria-label="刷新额度和用量">${icon('refresh',15)}</button></div>
        <div class="mu-body" id="ai-account-quota"></div>
        <div class="mu-body" id="ai-model-usage"></div>
      </div>
      <div class="card ai-card"><div class="card-h"><span>运行环境</span></div><div id="ai-control-info">${this.controlInfoHtml(
        detail,
      )}</div></div>
      <div class="card ai-card"><div class="card-h"><span>统计</span></div><div id="ai-stats">${this.statsHtml()}</div></div>
      <div class="card ai-card"><div class="card-h"><span>子智能体</span><span class="right muted tiny" id="ai-sub-count">${esc(
        this.subagentCountText(),
      )}</span></div><div id="ai-subagents">${this.subagentsHtml()}</div></div>
      <div class="card ai-card"><div class="card-h"><span>消息队列</span><span class="right muted tiny" id="ai-q-count">${fmtNum(
        this.st.queue.length,
      )} 条</span></div><div id="ai-queue">${this.queueHtml()}</div></div>
    </aside>`;
  }

  private controlInfoHtml(detail: AiSessionDetail): string {
    const rows: [string, string][] = [];
    const controls = { ...(detail.controls ?? {}), ...(this.st.controls ?? {}) };
    const push = (label: string, value: unknown): void => {
      const text = scalarText(value);
      if (text !== undefined && text !== '') rows.push([label, text]);
    };
    const access = detail.summary.provider === 'codex' ? detail.summary.control : controls;
    push('权限预设', access.permissionPreset ?? detail.summary.control.permissionPreset);
    push('沙箱', access.sandboxMode ?? detail.summary.control.sandboxMode);
    push('审批', access.approvalPolicy ?? detail.summary.control.approvalPolicy);
    push('审批人', access.approvalsReviewer);
    push('agent preset', controls.agentPreset ?? detail.summary.control.agentPreset);
    const depth = controls.delegationDepth ?? detail.summary.control.delegationDepth;
    if (typeof depth === 'number') rows.push(['delegation depth', String(depth)]);
    push('模型', detail.summary.model ?? controls.model);
    push('推理强度', controls.reasoningEffort);
    push('项目目录', controls.cwd ?? detail.summary.cwd);
    for (const key of ['source', 'originator', 'cliVersion', 'threadSource', 'historyMode', 'agentPath', 'parentThreadId'] as const) {
      push(key.replace(/([A-Z])/g, ' $1').toLowerCase(), controls[key]);
    }
    if (typeof controls.contextWindow === 'number') rows.push(['context window', fmtNum(controls.contextWindow)]);
    const goal = controls.goal;
    const goalRow =
      isRecord(goal) && (scalarText(goal.objective) || scalarText(goal.phase))
        ? `<div class="ai-goal" title="${esc(scalarText(goal.objective) ?? '')}"><span class="muted tiny">goal · ${esc(
            scalarText(goal.phase) ?? '',
          )}</span><div class="truncate">${esc(clip(scalarText(goal.objective) ?? '', 160))}</div></div>`
        : '';
    return `<dl class="kv compact">${rows
      .map(([k, v]) => `<dt>${esc(k)}</dt><dd title="${esc(v)}">${esc(v)}</dd>`)
      .join('')}</dl>
      <div class="ai-prov-row"><span class="muted tiny">客户端</span> ${(detail.providers ?? [detail.summary.provider])
        .map((p) => providerBadge(p))
        .join('')}</div>
      ${goalRow}`;
  }

  private statsHtml(): string {
    const stats = this.st.stats;
    if (!stats) return '<div class="muted pad tiny">暂无统计</div>';
    return `<div class="ai-stat-grid">
      <div class="ai-stat-cell"><b>${fmtNum(stats.turns)}</b><span>轮次</span></div>
      <div class="ai-stat-cell"><b>${fmtNum(stats.steps)}</b><span>步骤</span></div>
      <div class="ai-stat-cell"><b>${fmtNum(stats.toolCalls)}</b><span>工具调用</span></div>
    </div>`;
  }

  private subagentCountText(): string {
    const nodes = this.st.subagents;
    const jobs = this.st.jobs;
    const running = nodes.filter((n) => isRunningStatus(n.status)).length + jobs.filter((j) => isRunningStatus(j.status)).length;
    const bits: string[] = [];
    bits.push(`${nodes.length} 个`);
    if (jobs.length) bits.push(`${jobs.length} 项任务`);
    if (running) bits.push(`${running} 运行中`);
    return bits.join(' · ');
  }

  private subagentsHtml(): string {
    const nodes = this.st.subagents;
    const jobs = this.st.jobs;
    if (!nodes.length && !jobs.length) {
      return '<div class="muted tiny pad">没有子智能体任务</div>';
    }
    const sel = this.st.sel;
    const sorted = [...nodes].sort((a, b) => (a.startedAt ?? 0) - (b.startedAt ?? 0));
    const nodeHtml = sorted
      .map((n) => {
        const depth = Math.max(0, Math.min(6, n.depth ?? 1) - 1);
        const status = n.status || 'unknown';
        const canOpen = Boolean(n.sessionId && sel);
        return `<div class="ai-sub d${depth}" ${
          canOpen ? `data-sub-session="${esc(n.sessionId ?? '')}"` : ''
        } title="${esc(controlTitle(n))}">
          <span class="ai-sub-indent">${'└'.repeat(depth ? 1 : 0)}</span>
          <span class="ai-sub-name truncate">${esc(n.name || n.label || n.id.slice(0, 12))}</span>
          <span class="ai-sub-status s-${esc(isRunningStatus(status) ? 'running' : status === 'done' ? 'done' : 'idle')}">${esc(
            status,
          )}</span>
          <span class="ai-sub-meta muted tiny">${esc(fmtAgo(n.startedAt ?? n.endedAt))}${
            n.events !== undefined ? ` · ${fmtCompact(n.events)} ev` : ''
          }${depth ? ` · depth ${depth + 1}` : ''}${n.progress ? ` · ${esc(clip(n.progress, 70))}` : ''}</span>
        </div>`;
      })
      .join('');
    const runningJobs = jobs.filter((j) => isRunningStatus(j.status)).length;
    const jobHtml = jobs.length
      ? `<details class="ai-jobs">
          <summary>background jobs · ${jobs.length}${runningJobs ? ` · ${runningJobs} running` : ''}</summary>
          <div class="ai-jobs-list">${[...jobs]
            .sort((a, b) => (b.startedAt ?? 0) - (a.startedAt ?? 0))
            .slice(0, 40)
            .map(
              (j) => `<div class="ai-job" title="${esc(j.label ?? j.id)}">
                <span class="ai-sub-status s-${esc(isRunningStatus(j.status) ? 'running' : 'done')}">${esc(
                  j.status ?? 'unknown',
                )}</span>
                <span class="ai-job-name truncate">${esc(j.label || j.id)}</span>
                <span class="muted tiny">${esc(j.kind ?? '')}${
                  j.durationMs !== undefined ? ` · ${fmtCompact(j.durationMs)}ms` : ''
                }</span>
              </div>`,
            )
            .join('')}${jobs.length > 40 ? `<div class="muted tiny">… ${jobs.length - 40} more</div>` : ''}</div>
        </details>`
      : '';
    return `<div class="ai-subs">${nodeHtml}${
      nodes.length ? '' : '<div class="muted tiny">暂无子智能体</div>'
    }<div class="muted tiny ai-subs-foot">from subagent.* / job.* events and the provider's subagent index</div>${jobHtml}</div>`;
  }

  private canPromote(item: AiQueuedItem): item is AiQueuedItem & { id: string } {
    return this.st.sel?.provider === 'codex' && isWaiting(item) && item.canSteer === true &&
      typeof item.id === 'string' && item.id.trim().length > 0 && item.id !== this.st.detail?.summary.pendingId;
  }

  private usesQueueSnapshot(): boolean {
    const provider = this.st.sel?.provider;
    return provider === 'codex' || provider === 'dsh' || this.providerCaps(provider).queueAttachments === true;
  }

  private syncQueue(detail: AiSessionDetail, read: number): boolean {
    const state = this.st;
    const current = state.detail?.summary;
    const summary = detail.summary;
    const changing = ['send', 'queue', 'updateQueue', 'steer', 'forkPending', 'cancelQueued'].includes(state.busyOp);
    if (current && (read < this.appliedQueueRead || changing || !Array.isArray(detail.queue))) {
      // History can arrive after a write or a newer short poll. Accept its
      // transcript but keep the current queue and writer ticket together.
      detail.queue = state.queue.slice();
      summary.queued = current.queued;
      summary.waitingForWriter = current.waitingForWriter;
      summary.pendingId = current.pendingId;
      summary.nativeQueued = current.nativeQueued;
      return false;
    }
    this.appliedQueueRead = read;
    const previous = state.queue;
    const items = Array.isArray(detail.queue) ? detail.queue.filter(isWaiting) : [];
    const changed = items.length !== previous.length || items.some((item, i) => {
      const old = previous[i];
      return !old || old.id !== item.id || old.seq !== item.seq || old.text !== item.text || old.time !== item.time ||
        old.queueGroup !== item.queueGroup || old.queueVersion !== item.queueVersion || old.canEditText !== item.canEditText ||
        old.model !== item.model || old.effort !== item.effort ||
        old.status !== item.status || old.target !== item.target || old.images !== item.images || old.canSteer !== item.canSteer;
    });
    const writerChanged = current?.pendingId !== summary.pendingId || current?.waitingForWriter !== summary.waitingForWriter ||
      current?.nativeQueued !== summary.nativeQueued;
    if (changed) {
      const open = state.expandedQueue;
      if (open) {
        const candidate = open.id ? items.find((item) => item.id === open.id && item.queueGroup === open.queueGroup) : items[previous.indexOf(open)];
        state.expandedQueue = candidate?.id === open.id && candidate?.seq === open.seq &&
          candidate?.text === open.text && candidate.images === open.images ? candidate : undefined;
      }
      state.queue = items;
    }
    summary.queued = items.length;
    detail.queue = items;
    if (state.detail) state.detail.queue = items;
    for (const target of [current, this.selectedSummary()]) {
      if (!target) continue;
      target.queued = items.length;
      target.waitingForWriter = summary.waitingForWriter;
      target.pendingId = summary.pendingId;
      target.nativeQueued = summary.nativeQueued;
    }
    if ((changed || writerChanged) && current && (state.runState === 'queued' || state.runState === 'idle')) {
      state.runState = sessionRunState(current);
      if (!items.length) state.runNote = '';
    }
    return changed || writerChanged;
  }

  private queueSteerButton(item: AiQueuedItem): string {
    if (!this.canPromote(item) || !this.host.canWrite() || !this.host.hasCap('ai') || !this.providerCaps('codex').steer) return '';
    const reasons = this.controlReasons('steer', true);
    const disabled = reasons.length || this.st.busyOp;
    const title = disabled ? this.steerTitle(reasons) : QUEUE_STEER_NOTE;
    return `<button type="button" class="ghost sm" data-steer-queue="${esc(item.id)}" title="${esc(title)}"${disabled ? ' disabled=""' : ''}>立即引导</button>`;
  }

  private queueRowHtml(item: AiQueuedItem, index: number, side: boolean, position?: QueuePosition): string {
    const summary = this.st.detail?.summary;
    const held = item.queueGroup === 'waiting' || (!item.queueGroup && this.waitingForWriter() && item.id && item.id === summary?.pendingId);
    // Codex returns the native queue first, followed by the held write and
    // local FIFO. An absent ticket is still a real, visible queue entry.
    const native = item.queueGroup === 'native' ||
      (!item.queueGroup && this.st.sel?.provider === 'codex' && index < (summary?.nativeQueued ?? 0) && !item.canSteer);
    const state = held ? 'waiting' : native ? 'native' : 'queued';
    const label = held ? '等待写入' : native ? 'Codex 排队' : item.target === 'next-step' ? '下一步' : '排队中';
    const expanded = this.st.expandedQueue === item;
    const preview = esc(queuePreview(item, side ? 260 : 160));
    const text = item.text?.trim() ? `<button type="button" data-queue-preview="${index}" aria-expanded="${expanded}" title="${expanded ? '收起全文' : '查看完整消息'}"><span class="truncate${side ? ' ai-q-text' : ''}">${expanded ? '收起全文' : preview}</span>${icon('chevron', 13)}</button>`
      : `<span class="truncate${side ? ' ai-q-text' : ''}">${preview}</span>`;
    const full = expanded ? `<div class="ai-queue-full">${esc(queuePreview(item, Infinity))}</div>` : '';
    const time = side && item.time ? `<span class="muted tiny right">${esc(fmtAgo(item.time))}</span>` : '';
    const { attrs, buttons } = queueActions(position, !!(this.st.busyOp || this.st.manageBusy));
    return `<div class="${side ? 'ai-q' : 'ai-steer-item'}" data-queue-state="${state}"${attrs}><div class="ai-queue-row"><span class="ai-queue-label">${label}</span>${text}${time}${this.queueSteerButton(item)}${buttons}</div>${full}</div>`;
  }

  private queueRows(items: AiQueuedItem[], side: boolean, shown = items.length): string {
    const positions = this.host.canWrite() && this.host.hasCap('ai') ? queuePositions(items) : undefined;
    return items.slice(0, shown).map((item, index) => this.queueRowHtml(item, index, side, positions?.get(item))).join('');
  }

  private steerQueueHtml(): string {
    return this.queueRows(this.st.queue.filter(isWaiting), false);
  }

  private queueHtml(): string {
    const items = this.st.queue.filter(isWaiting);
    if (!items.length) return '<div class="muted tiny pad">目前没有排队消息</div>';
    const total = items.length;
    const shown = Math.min(Math.max(QUEUE_WINDOW, this.st.queueWindow), total);
    const list = this.queueRows(items, true, shown);
    const footer = shown < total
      ? `<button class="ghost sm ai-q-older" data-queue-older="1">加载更多（${fmtNum(shown)} / ${fmtNum(total)}）</button>` : '';
    return `<div class="ai-queue">${list}${footer}</div>`;
  }

  private writerWaitHtml(): string {
    if (!this.waitingForWriter()) return '';
    const pendingId = this.st.detail?.summary.pendingId;
    const canManage = pendingId && this.host.canWrite() && this.host.hasCap('ai');
    const canFork = canManage && this.providerCaps('codex').fork;
    const disabled = this.st.busyOp ? ' disabled' : '';
    return `<details class="ai-wait-body">
      <summary><strong>等待 Codex 桌面端释放会话</strong></summary>
      <span>当前版本或本回合的自定义设置无法使用原生队列。可先在桌面端离开此会话，释放后会自动发送。等待最长 6 小时，重启 AIOmne Agent 会清空待发消息。</span>
      ${canFork ? '<span>分支会带上原会话历史。待发消息将移到新分支，原会话不会重发。</span>' : ''}
    </details>
    ${canManage ? `<div class="ai-wait-actions">
      ${canFork ? `<button type="button" class="ghost primary" id="ai-fork-pending"${disabled}>${this.st.busyOp === 'forkPending' ? '正在创建分支…' : '在分支继续'}</button>` : ''}
      <button type="button" class="ghost" id="ai-cancel-queued"${disabled}>${this.st.busyOp === 'cancelQueued' ? '正在取消…' : '取消等待'}</button>
    </div>` : ''}`;
  }

  private paintQueue(): void {
    this.queueEditor?.sync();
    // Avoid replacing a focused preview, selected text or scroll position
    // whenever the run status changes or an identical queue is polled.
    for (const id of ['ai-steer-queue', 'ai-queue', 'ai-writer-wait']) {
      const el = document.getElementById(id);
      if (!el) continue;
      const html = id === 'ai-queue' ? this.queueHtml() : id === 'ai-steer-queue' ? this.steerQueueHtml() : this.writerWaitHtml();
      if (this.queueMarkup.get(el) === html) continue;
      const scroll = () => id === 'ai-queue' ? el.querySelector('.ai-queue') : el;
      const top = scroll()?.scrollTop ?? 0;
      this.queueMarkup.set(el, html);
      el.innerHTML = html;
      const list = scroll();
      if (list) list.scrollTop = top;
    }
  }

  private steerTitle(reasons: string[]): string {
    if (this.st.busyOp === 'steer') return '正在向当前回合提交引导…';
    if (this.st.busyOp) return '请等待当前操作完成';
    if (reasons.length) return reasons.join(' · ');
    return this.providerCaps(this.st.sel?.provider ?? '').steerMode === 'interrupt-resume'
      ? '中断当前任务，再用输入的文字继续会话'
      : '将输入的文字补充到当前回合，不会改动已排队的消息';
  }

  private interruptTitle(reasons: string[]): string {
    if (reasons.length) return reasons.join(' · ');
    return this.st.sel?.provider === 'codex' ? '中断当前任务及本轮创建且仍在运行的子任务' : '中断当前任务';
  }

  private draftPlaceholder(canSend: boolean, canSteer: boolean): string {
    if (canSend && this.st.attachments.length && !this.controlReasons('queue').length) return '图片可直接发送或排队，文字选填';
    if (canSend) return '输入消息，Ctrl / ⌘ + Enter 发送';
    if (canSteer) return '输入补充说明，点击「引导」发送到当前回合';
    return this.waitingForWriter() ? '等待桌面端处理待发消息' : '此会话当前只读';
  }

  private composerHtml(): string {
    const sendReasons = this.controlReasons('send');
    const queueReasons = this.controlReasons('queue');
    const steerReasons = this.controlReasons('steer');
    const interruptReasons = this.controlReasons('interrupt');
    const canSend = sendReasons.length === 0;
    const canQueue = queueReasons.length === 0;
    const canSteer = steerReasons.length === 0;
    const canInterrupt = interruptReasons.length === 0;
    const anyControl = canSend || canQueue || canSteer;
    const busy = this.st.busyOp !== '';
    const canAttach = this.providerCaps(this.st.sel?.provider ?? '').attach && canSend && !busy;
    return `<div class="ai-composer${this.advOpen ? ' adv-open' : ''}">
      <div class="ai-steer-queue" id="ai-steer-queue" role="region" aria-label="待发消息">${this.steerQueueHtml()}</div>
      <div id="ai-questions" data-open="${Boolean(this.st.questionCards.length && !this.st.questionsCollapsed)}">${this.questionsHtml()}</div>
      <div class="ai-writer-wait" id="ai-writer-wait" aria-live="polite">${this.writerWaitHtml()}</div>
      <div class="ai-compose-main">
        ${voiceField('ai-draft', `<textarea id="ai-draft" aria-label="输入消息" rows="2" placeholder="${this.draftPlaceholder(canSend, canSteer)}"
          spellcheck="false" ${anyControl && !busy ? '' : 'disabled'}>${esc(this.st.draft)}</textarea>`, !anyControl || busy, this.voice.available)}
        <span class="ai-attach-list" id="ai-attach-list">${this.attachmentsHtml()}</span>
        <div id="ai-draft-model">${this.draftModelHtml()}</div>
        ${this.st.sel?.provider === 'codex' ? '' : `<div class="ai-compose-opts" id="ai-opt-row">
          <input id="ai-opt-permission" class="ai-opt" value="${esc(this.st.permissionMode)}" placeholder="权限模式" spellcheck="false" ${
            canSend && !busy ? '' : 'disabled'
          } />
          <select id="ai-opt-approval" class="ai-opt" ${canSend && !busy ? '' : 'disabled'}>
            <option value="" ${this.st.approvalPolicy === '' ? 'selected' : ''}>审批跟随客户端</option>
            <option value="ask" ${this.st.approvalPolicy === 'ask' ? 'selected' : ''}>请求审批</option>
            <option value="never" ${this.st.approvalPolicy === 'never' ? 'selected' : ''}>从不请求审批</option>
          </select>
        </div>`}
      </div>
      <div class="ai-compose-side">
        <div class="ai-buttons">
          <label aria-label="添加附件" id="ai-attach-btn" class="ghost sm ai-attach-btn" title="${esc(
            this.attachmentTitle(),
          )}">${icon('paperclip')}<span>附件</span>
            <input id="ai-attach-input" type="file" accept="image/*" multiple hidden ${canAttach ? '' : 'disabled'} />
          </label>
          <button id="ai-btn-send" class="ghost primary" ${canSend && !busy ? '' : 'disabled'} title="${esc(
            canSend ? '发送消息（Ctrl / ⌘ + Enter）' : sendReasons.join(' · '),
          )}">发送 ${icon('send',15)}</button>
          <button id="ai-btn-queue" class="ghost" ${canQueue && !busy ? '' : 'disabled'} title="${esc(
            canQueue ? this.queueTitle() : queueReasons.join(' · '),
          )}">排队</button>
          <button id="ai-btn-steer" class="ghost" aria-describedby="ai-runline" ${canSteer && !busy ? '' : 'disabled'}
            title="${esc(this.steerTitle(steerReasons))}">引导</button>
          <button id="ai-btn-interrupt" aria-describedby="ai-runline" class="ghost danger" ${canInterrupt && !busy ? '' : 'disabled'} title="${esc(
            this.interruptTitle(interruptReasons),
          )}">中断</button>
          <button id="ai-adv-toggle" aria-label="会话设置" type="button" class="ghost sm ai-adv-toggle"
            title="${this.st.sel?.provider === 'codex' ? '操作说明，模型和审批设置在会话顶部' : '权限和审批选项'}">${icon('settings')}<span>设置</span></button>
        </div>
        <div class="ai-runline" id="ai-runline" aria-live="polite">${this.runLineHtml()}</div>
        <div id="ai-desktop-approvals">${this.desktopApprovalsHtml()}</div>
        <div class="ai-control-notes" id="ai-control-notes">${this.controlNotesHtml(
          sendReasons,
          queueReasons,
          steerReasons,
          interruptReasons,
        )}</div>
      </div>
    </div>`;
  }

  private runLineHtml(): string {
    const cls =
      this.st.runState === 'running'
        ? 'live'
        : this.st.runState === 'sending'
          ? 'warn'
          : this.st.runState === 'error'
            ? 'bad'
            : this.st.runState === 'queued'
              ? 'warn'
              : 'idle';
    const bits: string[] = [];
    if (this.st.runState !== 'idle') {
      const label = { running: '执行中', queued: '已排队', sending: '发送中', error: '出现错误' }[this.st.runState];
      bits.push(`<span class="dot ${cls}"></span><b>${label}</b>`);
    }
    if (this.st.queue.length) bits.push(`<span>队列 ${fmtNum(this.st.queue.length)}</span>`);
    if (this.approvalCount()) bits.push(`<span class="ai-run-approvals">待审批 ${fmtNum(this.approvalCount())}</span>`);
    else if (this.codexSettings.approvalPolicy !== 'never' && !this.desktopMachine() && this.st.sel?.provider === 'codex' && this.hasActiveTurn() && this.st.detail?.summary.steerTarget === 'desktop' &&
        this.st.detail.summary.desktopApprovalsConnected !== true) {
      bits.push('<span class="muted">桌面审批未连接，如有请求请在 Codex 桌面端确认。</span>');
    }
    if (this.st.detail?.summary.nativeQueued) bits.push(`<span class="ai-native-queue">${NATIVE_QUEUE_NOTE}</span>`);
    else if (this.st.runNote && this.st.runState !== 'idle') bits.push(`<span class="muted tiny">${esc(this.st.runNote)}</span>`);
    const desktopHint = this.desktopInterruptHint();
    if (desktopHint) bits.push(`<span class="muted">${esc(desktopHint)}</span>`);
    if (this.st.busyOp === 'steer') bits.push('<span>正在提交引导…</span>');
    else if (this.st.busyOp === 'interrupt') bits.push(this.st.sel?.provider === 'codex'
      ? '<span>正在中断并检查会话占用…</span>' : '<span>正在确认任务是否已中断…</span>');
    else if (this.st.busyOp === 'attach') bits.push('<span>正在读取附件…</span>');
    else if (!this.st.busyOp && this.st.attachments.length && this.controlReasons('queue').includes(IMAGE_QUEUE_UNAVAILABLE)) {
      bits.push(`<span class="muted">${IMAGE_QUEUE_UNAVAILABLE}</span>`);
    } else if (!this.st.busyOp && this.st.sel?.provider === 'codex' && this.host.canWrite()) {
      const reason = this.controlReasons('steer')[0];
      if (reason) bits.push(`<span class="muted">引导不可用 · ${esc(reason)}</span>`);
    }
    if (this.st.lastError) bits.push(`<span class="ai-run-err" title="${esc(this.st.lastError)}">${esc(this.st.lastError)}</span>`);
    return bits.join(' ');
  }

  private controlNotesHtml(send: string[], queue: string[], steer: string[], interrupt: string[]): string {
    const bits: string[] = [];
    const note = (label: string, reasons: string[]): void => {
      if (!reasons.length) return;
      bits.push(`<span class="ai-note" title="${esc(reasons.join(' · '))}">${esc(label)}不可用 · ${esc(reasons[0])}</span>`);
    };
    const approveReasons = this.controlReasons('approve');
    note('发送', send);
    note('排队', queue);
    note('引导', steer);
    note('中断', interrupt);
    note('审批', approveReasons);
    if (!bits.length) bits.push('<span class="ai-note ok" title="ai.providers advertises these capabilities and the agent is writable">所有操作均可用</span>');
    return bits.join('');
  }

  private controlReasons(action: 'send' | 'queue' | 'interrupt' | 'steer' | 'approve', fromQueue = false): string[] {
    const reasons: string[] = [];
    const sel = this.st.sel;
    if (!sel) return ['请选择会话'];
    if (!this.host.hasCap('ai')) reasons.push('当前机器未启用 AI 会话功能');
    const caps = this.providerCaps(sel.provider);
    if (action === 'steer' && sel.provider === 'codex' && this.hasActiveTurn()) {
      const summary = this.st.detail?.summary;
      if (summary?.steerTarget === 'desktop') {
        const next = summary.nativeQueued ? '请回桌面端对排队消息点击「引导」' :
          this.waitingForWriter() || !caps.queue ? '请回桌面端补充说明' : '可先点「排队」，再回桌面端对该消息点「引导」';
        reasons.push(`当前回合由 Codex 桌面端执行，网页无法直接引导。${next}`);
      } else if (summary?.steerTarget === 'cli') {
        reasons.push('命令行回合无法中途引导，可等待本轮结束后发送' + (caps.queue ? '，或选择「排队」' : ''));
      }
    }
    if (!caps[action]) reasons.push(`${clientName(sel.provider)} 暂不支持此操作`);
    if ((action === 'send' || action === 'queue') && (this.st.modelOverride || this.st.effort) && !caps.modelSwitch) {
      reasons.push('当前连接已无法使用所选模型，请重连或清除下条消息的模型设置');
    } else if (action === 'queue' && (this.st.modelOverride || this.st.effort) && !caps.queueModelSwitch) {
      reasons.push('当前客户端不能保留排队消息的模型，请直接发送或更新 AIOmne 客户端');
    }
    if (action === 'queue' && !caps.queue && caps.steer) reasons.push('(steering is advertised instead, but ai.queue is not)');
    if (!this.host.canWrite()) {
      reasons.push('机器为只读模式，请在本机开启编辑权限');
    }
    if (this.waitingForWriter() && (action === 'send' || action === 'queue')) {
      reasons.push('已有一条消息在等待桌面端释放会话');
    }
    if (action === 'steer' && !fromQueue && this.st.attachments.length) {
      reasons.push(caps.queue && caps.queueAttachments === true && sel.provider === 'codex'
        ? '图片请先排队，再点该消息的「立即引导」'
        : '引导只支持文字，请先移除附件');
    }
    if (action === 'send' && !caps.attach && this.st.attachments.length) reasons.push('当前连接不支持附件，请重新连接或先移除附件');
    if (action === 'queue' && this.st.attachments.length && (!caps.attach || caps.queueAttachments !== true)) {
      reasons.push(IMAGE_QUEUE_UNAVAILABLE);
    }
    if (action === 'steer' && this.st.manageBusy) reasons.push('请等待会话管理操作完成');
    if (action === 'steer' && caps.steer && this.host.canWrite() && !this.hasActiveTurn()) {
      // Providers without a mid-turn channel (dsh) implement steer as
      // "interrupt the run + resume with this text", which only needs a run we
      // started (runState tracks that) instead of a provider-reported turn id.
      const restarting = caps.steerMode === 'interrupt-resume' && (this.st.runState === 'running' || this.st.runState === 'sending');
      if (!restarting) reasons.push('当前没有运行中的回合');
    }
    return reasons;
  }

  /* -------------------------------------------------------------- timeline */

  private lastDurableSeq(): number {
    for (let i = this.st.events.length - 1; i >= 0; i--) {
      const ev = this.st.events[i];
      if (ev && ev.seq >= 0 && !isLiveChunk(ev)) return ev.seq;
    }
    return -1;
  }

  private timelineFootPaint(): void {
    const foot = document.getElementById('ai-tl-foot');
    if (foot) foot.innerHTML = this.timelineFootHtml();
    const more = document.getElementById('ai-tl-more');
    if (more) more.onclick = () => void this.loadMore();
  }

  private paintTimeline(): void {
    const rows = document.getElementById('ai-tl-rows');
    this.timelineScroll.capture();
    if (rows) {
      rows.innerHTML = this.timelineRowsHtml(true);
      this.resources?.observe(document.getElementById('ai-timeline') ?? undefined);
    }
    this.timelineFootPaint();
    this.paintEarlier();
    this.timelineScroll.restore();
    const count = document.getElementById('ai-tl-count');
    if (count) count.textContent = this.timelineCountText();
    const live = document.getElementById('ai-live');
    if (live) live.textContent = this.liveButtonLabel();
    this.updateDetailAttrs();
  }

  private appendTimelineEvents(events: AiEvent[]): void {
    // Conversation mode folds non-message events into activity blocks: a plain
    // append would split those blocks, so repaint instead.
    if (this.st.view === 'conversation') {
      this.paintTimeline();
      return;
    }
    const rows = document.getElementById('ai-tl-rows');
    if (!rows) return;
    if (this.st.search.trim()) {
      this.paintTimeline();
      return;
    }
    // Follow the live tail only while the reader is already at the bottom;
    // scrolling up to read history is never yanked back down.
    const timeline = document.getElementById('ai-timeline');
    this.timelineScroll.capture();
    const base = this.st.events.length - events.length;
    const html = events
      .map((ev, i) => {
        const idx = base + i;
        if (idx < 0) return '';
        return this.eventRowHtml(ev, idx);
      })
      .join('');
    if (html) {
      rows.insertAdjacentHTML('beforeend', html);
      this.resources?.observe(timeline ?? undefined);
    }
    this.timelineFootPaint();
    this.timelineScroll.restore();
    const count = document.getElementById('ai-tl-count');
    if (count) count.textContent = this.timelineCountText();
    const total = document.getElementById('ai-detail-total');
    if (total) total.textContent = fmtNum(this.st.eventsTotal);
    this.updateDetailAttrs();
  }

  private async loadMore(): Promise<void> {
    if (!this.st.detail || this.st.detailLoading || this.st.eventsLoading || !this.st.hasMore || !this.st.sel) return;
    await this.loadSessionPage(false);
  }

  /** Prepend the previous page of older events (the timeline opens at the newest). */
  private async loadEarlier(): Promise<void> {
    const sel = this.st.sel;
    if (!sel || !this.st.detail || this.st.detailLoading || this.st.eventsLoading || !this.st.hasEarlier || this.st.loadedFrom <= 0) return;
    const token = ++this.st.loadToken;
    this.st.eventsLoading = true;
    this.timelineFootPaint();
    this.paintEarlier();
    const limit = Math.min(PAGE_SIZE, this.st.loadedFrom);
    const offset = Math.max(0, this.st.loadedFrom - limit);
    try {
      const detail = await this.callSession(sel.provider, sel.id, offset, limit);
      if (token !== this.st.loadToken) return;
      const page = Array.isArray(detail.events) ? detail.events : [];
      if (!page.length || detail.offset + page.length !== this.st.loadedFrom) return;
      const fresh: AiEvent[] = [];
      for (const ev of page) {
        const key = dedupeKey(ev);
        if (this.st.seen.has(key)) continue;
        this.st.seen.add(key);
        fresh.push(ev);
      }
      this.st.steers += countSteers(fresh);
      this.st.events = [...fresh, ...this.st.events];
      this.st.loadedCount += fresh.length;
      this.st.loadedFrom = Number.isFinite(detail.offset) ? Number(detail.offset) : offset;
      this.st.hasEarlier = this.st.loadedFrom > 0;
      this.st.eventsTotal = Number.isFinite(detail.total) ? detail.total : this.st.eventsTotal;
      this.mergeSideEvents(page);
      this.paintTimeline();
      this.paintSide();
    } catch (e) {
      if (token !== this.st.loadToken) return;
      this.st.lastError = errorText(e);
      this.host.reportError('ai.session (earlier page)', e);
      this.paintControls();
    } finally {
      if (token === this.st.loadToken) {
        this.st.eventsLoading = false;
        this.timelineFootPaint();
        this.paintEarlier();
      }
    }
  }

  /** One `ai.session` page (the active kind filter is applied when set). */
  private callSession(provider: string, id: string, offset: number, limit: number, tail = false, preview = false): Promise<AiSessionDetail> {
    const args: Record<string, unknown> = { provider, id, offset, limit, withRaw: this.st.view === 'detail', ...(tail ? { tail: true } : {}) };
    if (preview) args.acceptPreview = true;
    const kinds = this.activeKinds();
    if (kinds.length) args.kinds = kinds;
    const read = this.st.detailLoading && this.st.sel?.provider === provider && this.st.sel.id === id ? this.sessionRead : undefined;
    if (read) {
      read.limit = limit;
      read.phase = 'preparing';
      this.paintReadProgress();
    }
    return this.withDeadline(
      this.host.call<AiSessionDetail>('ai.session', args, 45_000, read ? phase => {
        if (read.ended !== undefined || !this.st.detailLoading) return;
        read.phase = phase;
        if (this.sessionRead === read) this.paintReadProgress();
      } : undefined),
      45_000,
      'ai.session',
    );
  }

  /**
   * The page a freshly-opened session shows: the NEWEST one. A user clicking a
   * session wants the last turn, not the oldest 500 events — a 28k-event
   * transcript used to open at seq 0 and needed dozens of "load more" clicks to
   * reach the answer.
   */
  private fetchNewestPage(provider: string, id: string): Promise<AiSessionDetail> {
    if (this.st.view !== 'conversation') return this.requestNewestPage(provider, id);
    const key = this.keyOf({ provider, id });
    const existing = this.openingPages.get(key);
    if (existing) {
      if (existing.read && this.st.detailLoading && this.selectedKey() === key) {
        this.sessionRead = existing.read;
        this.paintReadProgress();
      }
      return existing.promise;
    }
    const read = this.st.detailLoading ? this.sessionRead : undefined;
    const pending = this.requestNewestPage(provider, id).finally(() => {
      if (this.openingPages.get(key)?.promise === pending) this.openingPages.delete(key);
    });
    this.openingPages.set(key, { promise: pending, read });
    return pending;
  }

  private async requestNewestPage(provider: string, id: string): Promise<AiSessionDetail> {
    const scope = this.st;
    const view = scope.view;
    const read = scope.detailLoading ? this.sessionRead : undefined;
    const compact = view === 'conversation' && window.matchMedia?.('(max-width: 900px)').matches;
    const retry = view === 'conversation' && read?.retry;
    const limit = retry ? RETRY_TAIL_SIZE : compact ? PHONE_TAIL_SIZE : PAGE_SIZE;
    const preview = !!read && !scope.detail && !retry && view === 'conversation' && provider === 'codex' &&
      this.host.hasCap('ai.sessionPreview');
    let first = await this.callSession(provider, id, 0, limit, true, preview);
    if (first?.preview) {
      if (!preview || !read || first.summary?.provider !== provider || first.summary.id !== id) {
        throw new Error('会话预览与当前会话不符，请重新读取。');
      }
      if (scope !== this.st || read !== this.sessionRead || scope.sel?.id !== id || scope.sel.provider !== provider ||
          this.st.view !== view || !scope.detailLoading || scope.newOpen) return first;
      const entries = first.events.filter(ev => (ev.kind === 'message.user' || ev.kind === 'message.assistant') &&
        typeof ev.text === 'string' && Number.isSafeInteger(ev.seq)).slice(-2);
      if (entries.length) {
        read.preview = entries;
        this.paintDetail();
      }
      // Fetch the authoritative page once. Never start watches or advance
      // read receipts from an approximate tail position.
      first = await this.callSession(provider, id, 0, limit, true);
      if (first?.preview) throw new Error('会话历史尚未就绪，请重新读取。');
    }
    // An older agent ignores tail and starts at zero. Only it needs a second call.
    if (scope !== this.st || this.st.view !== view || (read && read !== this.sessionRead)) return first;
    return first.hasMore && first.total > limit
      ? this.callSession(provider, id, first.total - limit, limit)
      : first;
  }

  /** A new ID can arrive before the first transcript header reaches disk. */
  private async readCreatedSession(provider: string, id: string, token: number): Promise<AiSessionDetail> {
    const delays = [250, 500, 1000, 2000];
    for (let attempt = 0; ; attempt++) {
      try {
        return await this.fetchNewestPage(provider, id);
      } catch (error) {
        if ((error as { code?: string } | null)?.code !== 'NOT_FOUND' || this.st.loadToken !== token) throw error;
        const delay = delays[attempt];
        if (delay === undefined) throw new Error('会话已创建，记录暂时无法读取。点「重试」重新读取，无需再次创建。');
        await new Promise<void>(resolve => window.setTimeout(resolve, delay));
        if (this.st.loadToken !== token || this.st.newOpen) throw error;
      }
    }
  }

  /** Render the answer first. Backfill a tool-heavy turn without blocking open. */
  private async fillLatestTurn(): Promise<void> {
    const sel = this.st.sel;
    for (let n = 0; sel && n < 3 && this.st.sel === sel && this.st.view === 'conversation' &&
      this.st.hasEarlier && !this.st.eventsLoading && !this.st.busyOp; n++) {
      if (this.st.events.some((e) => e.kind === 'message.user' && e.text?.trim())) return;
      const from = this.st.loadedFrom;
      await this.loadEarlier();
      if (this.st.loadedFrom >= from) return;
    }
  }

  /**
   * A page centred on one event (search hit): one cheap probe learns the total,
   * then a normal page is requested so the match sits in the middle of it.
   */
  private async fetchWindowAround(provider: string, id: string, seq: number): Promise<AiSessionDetail> {
    const probe = await this.callSession(provider, id, 0, 1);
    const total = Number.isFinite(probe.total) ? Number(probe.total) : 0;
    const offset = Math.max(
      0,
      Math.min(seq - Math.floor(PAGE_SIZE / 2), Math.max(0, total - PAGE_SIZE)),
    );
    if (offset === 0) return total > 1 ? await this.callSession(provider, id, 0, PAGE_SIZE) : probe;
    return await this.callSession(provider, id, offset, PAGE_SIZE);
  }

  private async loadSessionPage(replace: boolean): Promise<void> {
    const sel = this.st.sel;
    if (!sel || this.st.detailLoading) return;
    if (this.st.eventsLoading) return;
    const token = ++this.st.loadToken;
    const read = ++this.snapshotClock;
    this.st.eventsLoading = true;
    if (replace) {
      this.st.detailLoading = !this.st.detail;
      if (!this.st.detail) this.paintDetail();
    }
    this.timelineFootPaint();
    try {
      const detail = replace
        ? await this.fetchNewestPage(sel.provider, sel.id)
        : await this.callSession(sel.provider, sel.id, this.st.nextOffset, PAGE_SIZE);
      if (token !== this.st.loadToken) return;
      this.st.detailError = '';
      this.syncQueue(detail, read);
      if (this.syncCodexTurn(detail.summary, read)) this.paintList();
      this.st.detail = detail;
      this.st.stats = detail.stats ?? null;
      this.st.controls = detail.controls ?? {};
      this.syncApprovals(detail, read);
      this.syncQuestions(detail.pendingQuestions, read);
      if (replace) {
        this.st.subagents = Array.isArray(detail.subagents) ? [...detail.subagents] : [];
        this.st.jobs = [];
      } else if (!this.st.subagents.length && Array.isArray(detail.subagents) && detail.subagents.length) {
        this.st.subagents = [...detail.subagents];
      }
      this.st.eventsTotal = Number.isFinite(detail.total) ? detail.total : 0;
      this.st.hasMore = Boolean(detail.hasMore);
      const pageOffset = Number.isFinite(detail.offset) ? Number(detail.offset) : 0;
      // Appending a newer page must not move the start of the loaded window.
      if (replace) this.st.loadedFrom = pageOffset;
      this.st.hasEarlier = this.st.loadedFrom > 0;
      const page = Array.isArray(detail.events) ? detail.events : [];
      this.st.nextOffset = pageOffset + page.length;
      this.mergeSideEvents(page);
      if (replace) {
        this.st.events = [];
        this.st.seen = new Set();
        for (const ev of page) {
          this.st.events.push(ev);
          this.st.seen.add(dedupeKey(ev));
        }
        this.st.loadedCount = page.length;
        this.st.liveAppended = 0;
        this.st.liveDupes = 0;
        this.st.steers = countSteers(this.st.events);
        this.st.detailLoading = false;
        if (this.st.live && this.st.hasMore) {
          // Live tailing through a huge transcript: jump to the newest page so
          // the watch does not have to replay the entire history into the DOM.
          await this.jumpToTail(token);
          return;
        }
        this.paintDetail();
      } else {
        const fresh: AiEvent[] = [];
        for (const ev of page) {
          const key = dedupeKey(ev);
          if (this.st.seen.has(key)) continue;
          this.st.seen.add(key);
          this.st.events.push(ev);
          fresh.push(ev);
        }
        this.st.loadedCount += page.length;
        this.st.steers += countSteers(fresh);
        if (fresh.length) this.appendTimelineEvents(fresh);
        else this.paintTimeline();
        this.paintSide();
      }
      if (this.isReadingDetail()) this.markSeen(detail.summary);
      this.attachWatchIfLive();
    } catch (e) {
      if (token !== this.st.loadToken) return;
      this.st.detailLoading = false;
      if (replace) {
        this.showReadError(e);
      } else {
        this.st.lastError = errorText(e);
        this.host.reportError('ai.session', e);
        this.paintControls();
      }
    } finally {
      if (token === this.st.loadToken) {
        this.st.eventsLoading = false;
        this.timelineFootPaint();
      }
    }
  }

  /** Load the newest page for live tailing (used when the transcript is huge). */
  private async jumpToTail(token: number): Promise<void> {
    const sel = this.st.sel;
    if (!sel) return;
    const read = ++this.snapshotClock;
    const offset = Math.max(0, this.st.eventsTotal - PAGE_SIZE);
    try {
      const detail = await this.withDeadline(
        this.host.call<AiSessionDetail>(
          'ai.session',
          { provider: sel.provider, id: sel.id, offset, limit: PAGE_SIZE, withRaw: this.st.view === 'detail', ...(this.activeKinds().length ? { kinds: this.activeKinds() } : {}) },
          180_000,
        ),
        45_000,
        'ai.session',
      );
      if (token !== this.st.loadToken) return;
      this.syncQueue(detail, read);
      if (this.syncCodexTurn(detail.summary, read)) this.paintList();
      this.st.detail = detail;
      this.st.stats = detail.stats ?? null;
      this.st.controls = detail.controls ?? {};
      this.syncApprovals(detail, read);
      this.syncQuestions(detail.pendingQuestions, read);
      this.st.subagents = Array.isArray(detail.subagents) ? [...detail.subagents] : [];
      this.st.jobs = [];
      this.st.events = Array.isArray(detail.events) ? detail.events : [];
      this.st.seen = new Set(this.st.events.map((ev) => dedupeKey(ev)));
      this.st.loadedCount = this.st.events.length;
      this.st.eventsTotal = Number.isFinite(detail.total) ? detail.total : this.st.eventsTotal;
      this.st.hasMore = Boolean(detail.hasMore);
      this.st.loadedFrom = Number.isFinite(detail.offset) ? Number(detail.offset) : offset;
      this.st.hasEarlier = this.st.loadedFrom > 0;
      this.st.nextOffset = this.st.loadedFrom + this.st.events.length;
      this.st.steers = countSteers(this.st.events);
      this.mergeSideEvents(this.st.events);
      this.st.runNote = `共 ${fmtNum(this.st.eventsTotal)} 条事件，已显示最新 ${fmtNum(this.st.loadedCount)} 条`;
      this.st.detailLoading = false;
      if (this.isReadingDetail()) this.markSeen(detail.summary);
      this.paintDetail();
      this.attachWatchIfLive();
    } catch (e) {
      if (token !== this.st.loadToken) return;
      this.st.detailLoading = false;
      this.st.lastError = errorText(e);
      this.host.reportError('ai.session', e);
      this.paintDetail();
    }
  }

  /* ------------------------------------------------------------ new session */

  /** True when the agent mode and at least one provider allow `ai.new`. */
  private canCreateSession(): boolean {
    return this.host.canWrite() && this.st.providers.some((p) => p.capabilities.create);
  }

  private newSessionTitle(): string {
    if (!this.host.canWrite()) return '请在本机开启编辑权限后新建会话';
    const capable = this.st.providers.filter((p) => p.capabilities.create);
    if (!capable.length) return '暂时没有支持新建会话的客户端';
    return supportsProjectCreation(this.host.agent()) ? '新建项目，或在已有目录中创建会话' : '在已有目录中创建会话';
  }

  /** A board shortcut can arrive before the first ai.providers response. */
  private syncNewProvider(): void {
    if (!this.st.newOpen || this.st.newBusy) return;
    const capable = this.st.providers.filter(p => p.capabilities.create);
    const current = capable.find(p => p.id === this.st.newProvider);
    if (current && document.getElementById('ai-new-provider') &&
        !!document.getElementById('ai-new-model') === this.supportsModelPicker(current.id, true)) return;
    if (!current || !this.supportsModelPicker(current.id, true)) this.modelEditor?.close();
    if (!current && !this.st.newModel.model && !this.st.newModel.effort) this.st.newProvider = capable[0]?.id ?? '';
    this.paintDetail();
  }

  openNewSession(fromBoard?: { cwd?: string; provider?: string }): void {
    if (this.st.newBusy) return;
    this.host.routeList?.();
    this.settingsEditor?.close();
    this.modelEditor?.close();
    this.queueEditor?.close();
    this.voice.cancel();
    this.setMobileDetail(true);
    const capable = this.st.providers.filter((p) => p.capabilities.create);
    const current = fromBoard?.provider ?? this.st.providerFilter ?? this.st.sel?.provider;
    this.st.newOpen = true;
    this.st.newModel = {};
    this.detachWatch();
    this.st.newFromBoard = Boolean(fromBoard);
    this.st.newProvider = current && (!capable.length || capable.some(p => p.id === current)) ? current : (capable[0]?.id ?? '');
    this.st.newMode = fromBoard?.cwd === undefined && supportsProjectCreation(this.host.agent()) ? 'project' : 'existing';
    // Only a deliberate project shortcut may choose a directory. The selected
    // conversation may merely be the first entry auto-opened on desktop.
    this.st.newCwd = fromBoard?.cwd ?? '';
    this.st.newName = '';
    this.st.newParent = '';
    this.st.newText = '';
    this.st.newError = '';
    this.st.newBusy = false;
    this.paintDetail();
    if (!this.st.providersLoaded && !capable.length) void this.loadProviders(false);
    if (!window.matchMedia?.('(max-width: 900px)').matches) {
      document.getElementById(this.st.newMode === 'project' ? 'ai-new-name' : this.st.newCwd ? 'ai-new-text' : 'ai-new-cwd')?.focus();
    }
  }

  private closeNewSession(): void {
    if (this.st.newBusy) return;
    this.modelEditor?.close();
    this.st.newOpen = false;
    this.setMobileDetail(false);
    this.st.newError = '';
    if (this.st.newFromBoard) {
      this.st.newFromBoard = false;
      this.host.returnToProject?.();
      return;
    }
    this.paintDetail();
  }

  /**
   * `ai.new`: both shipped providers need a first task to create a session, so
   * the message is required. On success the explorer reloads the index and opens
   * the new session, whose transcript the caller can then watch/follow.
   */
  private async createSession(): Promise<void> {
    if (this.voice.stopBeforeSubmit()) return;
    if (!this.st.newOpen || this.st.newBusy || !this.canCreateSession()) return;
    const scope = this.st;
    const provider = this.st.newProvider.trim();
    const text = this.st.newText.trim();
    if (!provider || !this.providerCaps(provider).create) {
      this.st.newError = '请选择客户端';
      this.paintDetail();
      return;
    }
    if ((scope.newModel.model || scope.newModel.effort) && !this.supportsModelPicker(provider, true)) {
      this.st.newError = '客户端已无法使用所选模型。请恢复连接，或清除模型设置后再试。';
      this.paintDetail();
      return;
    }
    const location = creationArgs(scope.newMode === 'project'
      ? { mode: 'project', name: scope.newName, parent: scope.newParent }
      : { mode: 'existing', cwd: scope.newCwd }, this.host.agent());
    if (location.error) {
      if (scope.newMode === 'project' && !supportsProjectCreation(this.host.agent())) {
        scope.newMode = 'existing';
        scope.newCwd = '';
      }
      scope.newError = location.error;
      this.paintDetail();
      return;
    }
    if (!text) {
      this.st.newError = '请输入第一条消息以创建会话';
      this.paintDetail();
      return;
    }
    this.st.newBusy = true;
    this.st.newError = '';
    this.paintDetail();
    try {
      const res = await this.host.call<AiNewData>('ai.new', { provider, text, ...location, ...scope.newModel }, 300_000);
      if (this.st !== scope) return;
      const id = typeof res?.id === 'string' ? res.id : '';
      this.st.newBusy = false;
      // A late create response must not replace a different conversation.
      if (!scope.newOpen) {
        void this.loadSessions(true);
        return;
      }
      this.st.newOpen = false;
      if (id) {
        if (scope.newMode === 'project' && res.cwd) this.host.toast(`已创建项目 · ${res.cwd}`);
        await this.openCreatedSession(provider, res);
        return;
      }
      await this.loadSessions(true);
      if (this.st !== scope) return;
      this.paintDetail();
    } catch (e) {
      if (this.st !== scope) return;
      this.st.newBusy = false;
      this.st.newError = errorText(e);
      this.host.reportError('ai.new', e);
      this.paintDetail();
    }
  }

  private async openCreatedSession(provider: string, created: AiNewData): Promise<void> {
    const { id } = created;
    const scope = this.st;
    const machine = this.host.selectedAgentId();
    if (machine) {
      const cwd = created.cwd || (scope.newMode === 'existing' ? scope.newCwd : undefined);
      if (scope.newFromBoard) this.host.onSessionCreated?.(machine, { provider, id, cwd });
      else this.host.onSessionCreated?.(machine);
    }
    scope.newFromBoard = false;
    if (this.queryTimer !== undefined) {
      window.clearTimeout(this.queryTimer);
      this.queryTimer = undefined;
    }
    const query = document.getElementById('ai-list-query') as HTMLInputElement | null;
    if (query) query.value = '';
    scope.query = '';
    if (scope.providerFilter) scope.providerFilter = provider;
    scope.unreadOnly = scope.archivedOnly = false;
    this.clearDeepSearch();
    this.paintChips();
    // Open by the returned ID first. A list read started before ai.new may
    // still be in flight, or the transcript may not yet exist on disk.
    await this.openSession(provider, id, { created });
    if (this.st !== scope) return;
    this.invalidateListRequest();
    // Returning to the list should work even while another machine's index is slow.
    this.revealCreatedSession(provider, id, machine);
    await this.loadSessions(true);
    if (this.st === scope) this.revealCreatedSession(provider, id, machine);
  }

  private revealCreatedSession(provider: string, id: string, machine: string | null): void {
    const scope = this.st;
    if (scope.sel?.id !== id || scope.sel.provider !== provider || scope.newOpen) return;
    const summary = scope.detail?.summary;
    if (!summary || summary.hidden || summary.archived) return;
    const key = this.keyOf(summary);
    let row: UiSession | undefined = scope.sessions.find(s => this.keyOf(s) === key);
    if (!row) {
      // The detail can lead a stale/truncated index. Keep the confirmed row
      // until the next authoritative refresh, without persisting chat data.
      row = { ...summary, ...(scope.allMachines && machine ? { machineId: machine, machine: this.host.machineName() } : {}) };
      scope.sessions.unshift(row);
      scope.total = Math.max(scope.total, scope.sessions.length);
      scope.listLoaded = true;
    }
    scope.collapsedGroups.delete(encodeURIComponent(JSON.stringify([provider, projectKey(row)])));
    scope.collapsedGroups.delete(encodeURIComponent(provider));
    this.paintList();
    const list = document.getElementById('ai-list');
    if (list) {
      // Pinned groups can fill a whole page even when the new row is recent.
      const visible = this.visibleSessions();
      if (!visible.includes(row)) return;
      if (visible.length > scope.listWindow && !list.querySelector('[aria-current="true"]')) {
        scope.listWindow = visible.length;
        this.paintList();
      }
      list.scrollTop = 0;
      list.querySelector<HTMLElement>('[aria-current="true"]')?.scrollIntoView({ block: 'nearest' });
    }
  }

  private invalidateListRequest(): void {
    this.st.listToken++;
    this.st.listLoading = false;
    this.listPending = false;
    this.stopSlowTicker();
  }

  private defaultProjectRoot(): string {
    return this.st.providers.find(p => p.id === this.st.newProvider)?.projectRoot ?? '';
  }

  private projectPreview(): string {
    const parent = this.st.newParent.trim() || this.defaultProjectRoot();
    const name = this.st.newName.trim();
    if (!parent) return name ? `在目标电脑的默认项目目录下新建「${name}」` : '默认使用目标电脑的项目目录。';
    return name ? `新建目录 · ${previewProjectPath(parent, name)}` : `父目录 · ${parent}`;
  }

  private creationFieldsHtml(): string {
    const s = this.st;
    const disabled = s.newBusy ? 'disabled' : '';
    const supports = supportsProjectCreation(this.host.agent());
    const project = s.newMode === 'project' && supports;
    const mode = supports ? `<div class="ai-location-modes" role="group" aria-label="项目位置">
      <button type="button" data-new-mode="project" aria-pressed="${project}" ${disabled}>新建项目</button>
      <button type="button" data-new-mode="existing" aria-pressed="${!project}" ${disabled}>已有目录</button>
    </div>` : '<div class="muted tiny">这台电脑仅支持在已有目录中创建会话。升级电脑端 AIOmne 后可直接新建项目。</div>';
    if (project) {
      return `${mode}
        <label class="ai-new-field">项目名称
          <input id="ai-new-name" value="${esc(s.newName)}" placeholder="新文件夹名称" maxlength="255" required autocomplete="off" spellcheck="false" ${disabled} />
        </label>
        <label class="ai-new-field">父目录（可选）
          <input id="ai-new-parent" value="${esc(s.newParent)}" placeholder="${esc(this.defaultProjectRoot() || '留空使用默认项目目录')}" autocomplete="off" spellcheck="false" ${disabled} />
        </label>
        <div id="ai-project-preview" class="ai-project-preview" role="status">${esc(this.projectPreview())}</div>`;
    }
    const machine = this.host.selectedAgentId();
    const paths = new Set<string>();
    for (const row of s.sessions) {
      if (row.cwd && !row.hidden && (!row.machineId || row.machineId === machine)) paths.add(row.cwd);
    }
    const example = this.host.agent()?.os === 'win32' ? 'D:\\Projects\\example' : '/home/user/projects/example';
    return `${mode}
      <label class="ai-new-field">已有目录
        <input id="ai-new-cwd" value="${esc(s.newCwd)}" list="ai-new-paths" placeholder="${example}" required spellcheck="false" autocomplete="off" ${disabled} />
        <span class="muted tiny">选择已有项目，或填写目标电脑上的绝对路径。可以使用空文件夹。</span>
      </label>
      <datalist id="ai-new-paths">${[...paths].map(path => `<option value="${esc(path)}"></option>`).join('')}</datalist>`;
  }

  private newSessionHtml(): string {
    const capable = this.st.providers.filter((p) => p.capabilities.create);
    if (!this.canCreateSession()) {
      const loading = this.host.canWrite() && !this.st.providersLoaded && !this.st.providersError;
      const why = !this.host.canWrite()
        ? '当前机器为只读模式，请在本机开启编辑权限。'
        : loading ? '正在读取这台电脑可用的客户端…'
        : '请检查本机 Codex 或 DSH 命令行工具，然后刷新会话列表。';
      return `<div class="ai-empty"><div class="muted pad">${loading ? '' : '当前无法新建会话。<br /><br />'}${esc(
        why,
      )}</div><div class="pad"><button class="ghost sm" id="ai-new-cancel">关闭</button></div></div>`;
    }
    const selectedUnavailable = this.st.newProvider && !capable.some(p => p.id === this.st.newProvider) &&
      (this.st.newModel.model || this.st.newModel.effort);
    const options = (selectedUnavailable ? `<option value="" disabled selected>${esc(this.st.newProvider)} 暂不可用</option>` : '') + capable
      .map(
        (p) =>
          `<option value="${esc(p.id)}" ${p.id === this.st.newProvider ? 'selected' : ''}>${esc(p.label)}</option>`,
      )
      .join('');
    const project = this.st.newMode === 'project' && supportsProjectCreation(this.host.agent());
    return `<div class="ai-new">
      <div class="ai-dh">
        <div class="ai-dh-row1"><b>${project ? '新建项目' : '新建会话'}</b><span class="spacer"></span><span class="muted truncate">目标电脑 · ${esc(this.host.machineName())}</span></div>
      </div>
      <div class="ai-new-form">
        <label class="ai-new-field">客户端
          <select id="ai-new-provider" ${this.st.newBusy ? 'disabled' : ''}>${options}</select>
          ${this.st.newProvider === 'dsh' ? '<span class="muted tiny">使用桌面桥接时，请保持 DSH 桌面端运行。未安装桥接的电脑上，新会话可能仅在网页显示。</span>' : ''}
        </label>
        ${this.creationFieldsHtml()}
        ${this.supportsModelPicker(this.st.newProvider, true) ? `<div class="ai-new-field">模型与推理强度
          <button type="button" id="ai-new-model" aria-haspopup="dialog" class="ghost" ${this.st.newBusy ? 'disabled' : ''}>
            <span class="truncate">${esc(modelLabel(this.st.newModel))}</span>${icon('chevron', 15)}</button></div>`
          : this.st.newModel.model || this.st.newModel.effort ? `<div class="ai-new-field">所选模型暂不可用 · ${esc(modelLabel(this.st.newModel))}
            <button type="button" id="ai-new-model-clear" class="ghost" ${this.st.newBusy ? 'disabled' : ''}>清除模型设置</button></div>` : ''}
        <div class="ai-new-field">
          <label for="ai-new-text">第一条消息 <span class="muted tiny">提交后开始执行任务</span></label>
          ${voiceField('ai-new-text', `<textarea id="ai-new-text" placeholder="这个会话要做什么？" spellcheck="false" ${
            this.st.newBusy ? 'disabled' : ''
          }>${esc(this.st.newText)}</textarea>`, this.st.newBusy, this.voice.available)}
        </div>
        ${this.st.newError ? `<div class="err-text pad" id="ai-new-error">${esc(this.st.newError)}</div>` : ''}
        <div class="ai-buttons">
          <button id="ai-new-create" class="ghost primary" ${this.st.newBusy ? 'disabled' : ''}>${
            this.st.newBusy ? '创建中…' : project ? '创建项目并发送' : '创建会话并发送'
          }</button>
          <button id="ai-new-cancel" class="ghost" ${this.st.newBusy ? 'disabled' : ''}>取消</button>
        </div>
      </div>
    </div>`;
  }

  /* --------------------------------------------------- session management */

  /** Header action bar: rename / pin / archive / fork / export / delete. */
  private manageActionsHtml(s: AiSessionSummary): string {
    const caps = this.providerCaps(s.provider);
    const busy = this.st.manageBusy !== '';
    const btn = (id: string, label: string, title: string, enabled: boolean, cls = 'ghost sm'): string =>
      `<button id="${id}" class="${cls}" ${enabled && !busy ? '' : 'disabled'} title="${esc(title)}">${esc(label)}</button>`;
    return [
      this.host.shareSession ? btn('ai-act-share', '分享会话', '生成一次性限时链接', true) : '',
      btn('ai-act-rename', '重命名对话', '修改当前对话的标题', this.host.canWrite()),
      s.cwd ? btn('ai-act-project-rename', '重命名项目', '修改当前项目的显示名称', this.host.canWrite()) : '',
      btn('ai-act-pin', s.pinned ? '取消置顶' : '置顶', 'pin/unpin via ai.meta', true),
      btn('ai-act-archive', s.archived ? '取消归档' : '归档', 'archive via ai.meta（overlay；codex 同时 thread/archive）', true),
      btn('ai-act-fork', '创建分支', 'fork 成新线程（ai.fork）', caps.fork && !this.waitingForWriter()),
      btn('ai-act-export', '导出', '下载 markdown（ai.export）', true),
      btn('ai-act-delete', '隐藏', '从 AIOmne 隐藏会话，按住 Shift 点击可请求永久删除', true, 'ghost danger sm'),
      this.st.manageNote ? `<span class="muted tiny ai-manage-note">${esc(this.st.manageNote)}</span>` : '',
    ].join('');
  }

  private async runManage(action: string, fn: () => Promise<void>): Promise<void> {
    if (this.st.manageBusy) return;
    this.st.manageBusy = action;
    this.st.manageNote = `${action}…`;
    this.paintDetail();
    try {
      await fn();
    } catch (e) {
      this.st.manageNote = '';
      this.host.reportError(`ai.${action}`, e);
      this.host.toast(errorText(e));
    } finally {
      this.st.manageBusy = '';
      if (this.st.sel && !this.st.newOpen) this.paintDetail();
      else if (this.st.newOpen) this.paintDetail();
    }
  }

  namesChanged(change: NameChange): void {
    const machine = this.host.selectedAgentId();
    for (const row of this.st.sessions) applyName(row, change, machine);
    if (this.st.detail) applyName(this.st.detail.summary, change, machine);
    if (machine === change.machineId) {
      this.statusRequest = undefined;
      for (const { page } of this.recentPages.values()) applyName(page.summary, change, machine);
      if (change.kind === 'session') {
        for (const hit of this.st.deepHits) {
          if (hit.provider === change.provider && hit.id === change.id) hit.title = change.name;
        }
        this.paintDeep();
      }
    }
    this.paintList();
    this.paintStatusChip();
    if (this.st.listLoading) {
      this.invalidateListRequest();
      void this.loadSessions(true);
    }
  }

  private async togglePin(): Promise<void> {
    const sel = this.st.sel;
    if (!sel) return;
    const pinned = this.selectedSummary()?.pinned !== true;
    await this.runManage('pin', async () => {
      await this.host.call('ai.meta', { provider: sel.provider, id: sel.id, pinned }, 30_000);
      this.st.manageNote = pinned ? '已置顶' : '已取消置顶';
      await this.loadSessions(true);
      this.paintDetail();
    });
  }

  private async toggleArchive(): Promise<void> {
    const sel = this.st.sel;
    if (!sel) return;
    const archived = this.selectedSummary()?.archived !== true;
    await this.runManage('archive', async () => {
      await this.host.call('ai.meta', { provider: sel.provider, id: sel.id, archived }, 30_000);
      this.st.manageNote = archived ? '已归档' : '已取消归档';
      await this.loadSessions(true);
      this.paintDetail();
    });
  }

  private async forkSession(): Promise<void> {
    if (this.voice.stopBeforeSubmit()) return;
    const sel = this.st.sel;
    if (!sel || this.waitingForWriter() || this.st.busyOp) return;
    const text = this.st.draft.trim();
    await this.runManage('fork', async () => {
      const res = await this.host.call<{ id?: string }>(
        'ai.fork',
        { provider: sel.provider, id: sel.id, ...(text ? { text } : {}) },
        120_000,
      );
      const id = typeof res?.id === 'string' ? res.id : '';
      this.st.manageNote = id ? '已 fork' : 'fork 返回空 id';
      await this.loadSessions(true);
      if (id) this.selectSession(sel.provider, id);
    });
  }

  private async exportSession(): Promise<void> {
    const sel = this.st.sel;
    if (!sel) return;
    await this.runManage('export', async () => {
      const res = await this.host.call<{ text?: string; events?: number }>(
        'ai.export',
        { provider: sel.provider, id: sel.id, format: 'markdown' },
        120_000,
      );
      const text = typeof res?.text === 'string' ? res.text : '';
      const safe = `${sel.provider}-${sel.id}`.replace(/[^A-Za-z0-9._-]+/g, '_').slice(0, 80);
      this.downloadText(`${safe}.md`, text);
      this.st.manageNote = `已导出 ${res?.events ?? 0} 条事件`;
    });
  }

  private async deleteSession(event?: MouseEvent): Promise<void> {
    const sel = this.st.sel;
    if (!sel) return;
    const deleteFiles = event?.shiftKey === true;
    const summary = this.selectedSummary();
    const label = summary?.title || sel.id;
    const okay = window.confirm(
      deleteFiles
        ? `彻底删除「${label}」？\n\n将请求永久删除本地客户端记录，不可恢复。`
        : `隐藏「${label}」？\n\n只从 AIOmne 列表隐藏，本地客户端仍会保留对话。`,
    );
    if (!okay) return;
    await this.runManage('delete', async () => {
      const res = await this.host.call<{ files?: number; via?: string }>('ai.delete', { provider: sel.provider, id: sel.id, deleteFiles }, 60_000);
      this.st.manageNote = res?.via === 'codex.appserver' ? '已由 Codex 删除' :
        res?.files ? `已删除 ${res.files} 个文件` : '已隐藏';
      this.host.toast(this.st.manageNote);
      this.setMobileDetail(false);
      document.getElementById('ai-detail')?.classList.remove('side-open');
      this.timelineScroll.reset();
      this.clearResources();
      this.st.sel = null;
      this.st.detail = null;
      this.st.events = [];
      this.detachWatch();
      await this.loadSessions(true);
      this.paintList();
      this.paintDetail();
    });
  }

  private downloadText(name: string, text: string): void {
    const blob = new Blob([text], { type: 'text/markdown;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.href = url;
    link.download = name;
    link.rel = 'noopener';
    document.body.appendChild(link);
    link.click();
    link.remove();
    window.setTimeout(() => URL.revokeObjectURL(url), 2000);
  }

  /* --------------------------------------------------------- full-text search */

  private async runDeepSearch(): Promise<void> {
    if (this.st.deepBusy) return;
    const q = (this.st.query || this.st.deepQuery).trim();
    if (!q) {
      this.host.toast('先在筛选框输入搜索词');
      return;
    }
    const scope = this.st;
    const token = ++this.deepSearchToken;
    this.st.deepBusy = true;
    this.st.deepQuery = q;
    this.paintDeep();
    try {
      const args: Record<string, unknown> = { q, limit: 50 };
      if (this.st.providerFilter) args.provider = this.st.providerFilter;
      const res = await this.host.call<{ hits?: AiSearchHit[]; scanned?: number; truncated?: boolean }>('ai.search', args, 120_000);
      if (this.st !== scope || token !== this.deepSearchToken) return;
      this.st.deepHits = Array.isArray(res?.hits) ? res.hits : [];
      this.st.deepScanned = res?.scanned ?? 0;
      this.st.deepTruncated = res?.truncated === true;
    } catch (e) {
      if (this.st !== scope || token !== this.deepSearchToken) return;
      this.st.deepHits = [];
      this.host.reportError('ai.search', e);
      this.host.toast(errorText(e));
    } finally {
      if (this.st === scope && token === this.deepSearchToken) {
        this.st.deepBusy = false;
        this.paintDeep();
      }
    }
  }

  private clearDeepSearch(): void {
    this.deepSearchToken++;
    this.st.deepBusy = false;
    this.st.deepHits = [];
    this.st.deepQuery = '';
    this.st.deepScanned = 0;
    this.st.deepTruncated = false;
    this.paintDeep();
  }

  private paintDeep(): void {
    const el = document.getElementById('ai-deep-results');
    if (el) el.innerHTML = this.deepResultsHtml();
  }

  private deepResultsHtml(): string {
    if (this.st.deepBusy) return '<div class="ai-deep-box"><span class="muted tiny">全文检索中…</span></div>';
    if (!this.st.deepHits.length) return '';
    const rows = this.st.deepHits
      .slice(0, 40)
      .map(
        (hit) =>
          `<button class="ai-deep-hit" data-deep-provider="${esc(hit.provider)}" data-deep-id="${esc(hit.id)}" data-deep-seq="${
            hit.seq ?? ''
          }" title="${esc(
            `${hit.provider}/${hit.id}${hit.kind ? ` · ${hit.kind}#${hit.seq}` : ''}`,
          )}"><span class="ai-deep-prov">${esc(hit.provider)}</span><span class="ai-deep-title truncate">${esc(
            hit.title || hit.id,
          )}</span><span class="ai-deep-snippet truncate">${esc(hit.snippet)}</span></button>`,
      )
      .join('');
    return `<div class="ai-deep-box">
      <div class="ai-deep-head"><b>全文：${esc(this.st.deepQuery)}</b>
        <span class="muted tiny">${fmtNum(this.st.deepHits.length)} 命中 / 扫描 ${fmtNum(this.st.deepScanned)} 会话${
          this.st.deepTruncated ? '（已截断）' : ''
        }</span>
        <span class="spacer"></span>
        <button class="ghost sm" id="ai-deep-clear">清除</button>
      </div>
      ${rows}
    </div>`;
  }

  /* ------------------------------------------------------------------ usage */

  private refreshSessionQuota(force = false): boolean {
    const id = this.host.selectedAgentId?.();
    const el = document.getElementById('ai-account-quota');
    if (!el || !id || this.st.sel?.provider !== 'codex' || !this.host.hasCap('ai.codexRateLimits')) return false;
    const machines = [{ id, name: this.host.machineName() }];
    const paint = () => {
      if (this.host.selectedAgentId() !== id || el !== document.getElementById('ai-account-quota')) return;
      const limits = this.quota.resolve(machines, []);
      const status = this.quota.status(id);
      const reason = status === 'loading' ? '正在查询额度…' : status === 'failed'
        ? '实时查询失败，请检查 Codex 登录和网络' : '当前账号未提供可用额度';
      const html = quotaHtml(limits) || `<div class="mu-note">${reason}</div>`;
      if (el.innerHTML !== html) el.innerHTML = html;
    };
    this.quota.load(machines, (_, refresh) => this.host.call('ai.codexRateLimits', { refresh }, 45_000), paint, force);
    paint();
    return true;
  }

  private async loadSessionUsage(force = false): Promise<void> {
    const sel = this.st.sel;
    const el = document.getElementById('ai-model-usage');
    const refresh = document.getElementById('ai-usage-refresh') as HTMLButtonElement | null;
    const session = this.st.detail?.summary;
    if (!sel || !session || !el || !refresh) return;
    const account = this.refreshSessionQuota(force);
    if (refresh.disabled) return;
    refresh.disabled = true;
    if (!el.innerHTML) el.innerHTML = '<div class="mu-note">正在读取额度和用量…</div>';
    const machineId = this.host.selectedAgentId?.() ?? undefined;
    const current = { ...session, machineId };
    const recent = !account && sel.provider === 'codex' ? quotaSources(this.st.sessions.filter(s =>
      !s.machineId || s.machineId === machineId)) : [];
    const sources = [current, ...recent.filter(s => s.id !== sel.id).map(s => ({ ...s, machineId }))];
    let result: AiUsageData | undefined;
    try {
      result = await this.host.call<AiUsageData>('ai.usage', {
        sessionIds: sources.map(({ id, provider }) => ({ id, provider })),
      }, 90000);
    } catch { /* Show a local retry without breaking the open conversation. */ }
    if (el !== document.getElementById('ai-model-usage') || this.st.sel !== sel) return;
    refresh.disabled = false;
    const limits = account ? [] : currentLimits(sources, s => result?.modelsBySession?.find(r => r.provider === s.provider && r.id === s.id));
    const detail = result?.modelsBySession?.find(s => s.provider === sel.provider && s.id === sel.id);
    const report = usageReport([current], () => detail ?? (result && !result.modelsBySession ? 'unsupported' : 'failed'), Date.now(), limits);
    const note = account || limits.length || !detail ? '' : sel.provider === 'codex' ? '暂无有效额度快照' : '该客户端未提供额度数据';
    el.innerHTML = (note ? `<div class="mu-note">${note}</div>` : '') + usageHtml(report, { single: true });
    // A legacy agent may know the session totals without any per-model data.
    const stats = this.st.stats;
    if (report.unsupported && stats && (stats.inputTokens || stats.outputTokens || stats.cachedTokens)) {
      el.insertAdjacentHTML('beforeend', `<div class="mu-foot">本会话合计 · 输入 ${fmtNum(stats.inputTokens)} · 输出 ${fmtNum(stats.outputTokens)} · 缓存读取 ${fmtNum(stats.cachedTokens)}</div>`);
    }
  }

  /* ------------------------------------------------------------- attachments */

  private attachmentTitle(): string {
    const caps = this.providerCaps(this.st.sel?.provider);
    if (!caps.attach) return '当前连接不支持添加图片';
    return `可选择图片或在输入框粘贴截图，${IMAGE_LIMITS}。${caps.queue && caps.queueAttachments === true ? '支持直接发送和排队' : '仅支持随文字直接发送'}`;
  }

  private queueTitle(): string {
    const count = this.st.attachments.length;
    return count ? `将 ${count} 张图片随消息排队，不打断当前任务` : '排队发送，保留正在执行的任务';
  }

  private attachmentsHtml(): string {
    if (!this.st.attachments.length) return '';
    return this.st.attachments
      .map(
        (attachment, index) =>
          `<button type="button" class="ai-attach-chip" data-attach-remove="${index}" title="移除 ${esc(attachment.name)}"><span class="truncate">${esc(
            attachment.name,
          )}</span> ×</button>`,
      )
      .join(' ');
  }

  private paintAttachList(): void {
    const el = document.getElementById('ai-attach-list');
    if (el) el.innerHTML = this.attachmentsHtml();
  }

  private async addAttachments(files: FileList | File[] | null): Promise<void> {
    const sel = this.st.sel;
    if (!files?.length || !sel || this.st.busyOp) return;
    if (!this.providerCaps(this.st.sel?.provider ?? '').attach) {
      this.host.toast('当前连接不支持添加图片');
      return;
    }
    const selected = Array.from(files);
    let total = this.st.attachments.reduce((sum, { dataBase64 }) =>
      sum + Math.floor(dataBase64.replace(/=+$/, '').length * 3 / 4), 0);
    this.st.busyOp = 'attach';
    this.paintControls();
    try {
      for (const file of selected) {
        if (this.st.attachments.length >= 8) {
          this.host.toast(IMAGE_LIMITS);
          break;
        }
        if (!file.size || (file.type ? !file.type.startsWith('image/') : !/\.(?:jpe?g|png|gif|bmp|webp)$/i.test(file.name))) {
          this.host.toast(`${file.name} 不是可用的图片`);
          continue;
        }
        if (file.size > 8 * 1024 * 1024) {
          this.host.toast(`${file.name} 超过 8 MiB`);
          continue;
        }
        if (total + file.size > 20 * 1024 * 1024) {
          this.host.toast(`未添加 ${file.name}，图片合计不能超过 20 MiB`);
          continue;
        }
        const dataBase64 = await readFileBase64(file);
        if (this.st.sel !== sel) return;
        total += file.size;
        this.st.attachments.push({ name: file.name, mime: file.type || undefined, dataBase64 });
      }
    } catch (error) {
      if (this.st.sel === sel) this.st.lastError = `附件读取失败。${errorText(error)}`;
    } finally {
      if (this.st.sel === sel) {
        this.st.busyOp = '';
        this.paintAttachList();
        this.paintControls();
      }
    }
  }

  private removeAttachment(index: number): void {
    if (index < 0 || index >= this.st.attachments.length) return;
    this.st.attachments.splice(index, 1);
    this.paintAttachList();
    this.paintControls();
  }

  /** Retain only completed conversations in memory, never queued or live input. */
  private rememberPage(): void {
    const s = this.st;
    if (s.view !== 'conversation' || !s.sel || !s.detail || s.detailLoading || s.eventsLoading ||
        s.hasMore || s.busyOp || s.runState !== 'idle' || this.approvalCount() || s.questionCards.length || s.queue.length ||
        s.detailError || s.lastError || s.detail.summary.queued || sessionRunState(s.detail.summary) !== 'idle' ||
        s.events.some((ev) => ev.control?.pending)) return;
    const events = s.events.filter((ev) => ev.seq >= 0 && !isLiveChunk(ev)).slice(-PAGE_SIZE);
    if (!events.length || s.nextOffset !== s.eventsTotal || s.nextOffset < events.length) return;
    const key = this.selectedKey();
    const page = { ...s.detail, summary: { ...s.detail.summary }, events, offset: s.nextOffset - events.length,
      total: s.nextOffset, hasMore: false, queue: [], pendingApprovals: [], pendingQuestions: [] };
    this.recentPages.delete(key);
    // Large tool outputs may dwarf the rest of the chat. Skip oversized pages.
    let chars = 0;
    for (const event of events) {
      chars += (event.text?.length ?? 0) + (event.tool?.output?.length ?? 0);
      if (event.tool?.input != null) chars += JSON.stringify(event.tool.input).length;
      if (chars > 2_000_000 || event.raw != null) return;
    }
    this.recentPages.set(key, { at: Date.now(), page });
    if (this.recentPages.size > 4) this.recentPages.delete(this.recentPages.keys().next().value!);
  }

  private takeRecentPage(): AiSessionDetail | undefined {
    const key = this.selectedKey();
    const cached = this.recentPages.get(key);
    this.recentPages.delete(key);
    if (!cached || Date.now() - cached.at > 45_000) return undefined;
    const summary = this.selectedSummary();
    const old = cached.page.summary;
    if (!summary || summary.updatedAt !== old.updatedAt || summary.events !== old.events ||
        summary.lastTurnStatus !== old.lastTurnStatus || summary.lastTurnEndedAt !== old.lastTurnEndedAt ||
        summary.status !== old.status || summary.queued || summary.pendingQuestions || summary.pendingApprovals ||
        summary.waitingForWriter || summary.hidden) return undefined;
    return { ...cached.page, summary: { ...old, ...summary } };
  }

  /**
   * Open a session. By default the timeline lands on the newest page; a search
   * hit passes `aroundSeq` so the view opens on a window around the matched
   * event instead (and scrolls/flashes it). `auto` marks the automatic
   * "show something useful" selection, which must not steal the mobile list.
   */
  private async openSession(
    provider: string,
    id: string,
    opts: { aroundSeq?: number; auto?: boolean; created?: AiNewData; retry?: boolean } = {},
  ): Promise<void> {
    this.settingsEditor?.close();
    this.modelEditor?.close();
    this.queueEditor?.close();
    if (this.isReadingDetail()) this.markSeen(this.st.detail?.summary);
    this.revealSession(provider, id, opts.auto);
    const same = this.st.sel?.provider === provider && this.st.sel.id === id;
    if (!same) {
      this.voice.cancel();
      this.timelineScroll.reset();
      this.clearResources();
      this.rememberPage();
    }
    // A manual pause belongs to this selection. Opening another chat always
    // follows its latest messages, even after browsing an older search result.
    if (!same || this.pausedForSearch) this.st.live = true;
    this.pausedForSearch = opts.aroundSeq !== undefined && this.st.live;
    if (opts.aroundSeq !== undefined) {
      this.st.view = 'detail';
      this.st.live = false;
    }
    // Opening a session leaves the new-session form (if it was open).
    this.st.newOpen = false;
    this.stopCatchUp();
    this.statusRequest = undefined;
    this.detachWatch();
    this.stopApprovalPoll();
    if (this.approvalTimer !== undefined) {
      window.clearTimeout(this.approvalTimer);
      this.approvalTimer = undefined;
    }
    this.approvalRequest = undefined;
    this.st.approvalBusy = '';
    // A late reply belongs to the old selection, even on a round trip
    // back to the same thread. It must not block or unlock the new composer.
    if (['steer', 'attach', 'send', 'queue', 'updateQueue', 'interrupt'].includes(this.st.busyOp)) this.st.busyOp = '';
    this.st.sel = { provider, id };
    this.stopReadTimer();
    if (opts.retry) this.openingPages.delete(this.selectedKey());
    if (!same) {
      this.closedTurns.clear();
      this.st.expandedActivity.clear();
      this.st.expandedRunningTools.clear();
      this.st.detail = null;
      this.st.detailError = '';
      this.st.events = [];
      this.st.seen = new Set();
      this.st.loadedCount = 0;
      this.st.eventsTotal = 0;
      this.st.hasMore = false;
      this.st.loadedFrom = 0;
      this.st.hasEarlier = false;
      this.st.nextOffset = 0;
      this.st.kinds = new Set();
      this.st.onlyImportant = false;
      this.st.search = '';
      this.st.stats = null;
      this.st.controls = {};
      this.st.subagents = [];
      this.st.jobs = [];
      this.st.queue = [];
      this.st.queueWindow = QUEUE_WINDOW;
      this.st.expandedQueue = undefined;
      this.st.approvals = [];
      this.st.approvalNotice = false;
      this.codexSettings = {};
      this.st.approvalError = '';
      this.st.approvalNote = '';
      this.st.questionCards = [];
      this.st.questionRequest = '';
      this.st.questionsCollapsed = false;
      this.st.steers = 0;
      this.st.lastError = '';
      this.st.runNote = '';
      this.st.permissionMode = '';
      this.st.approvalPolicy = '';
      this.st.permissionTouched = false;
      this.st.approvalTouched = false;
      this.modelRead = 0;
      this.currentModel = {};
      this.st.modelOverride = '';
      this.st.effort = '';
      this.st.attachments = [];
      this.st.draft = '';
      this.st.liveAppended = 0;
      this.st.liveDupes = 0;
    }
    if (opts.created) {
      // Creation succeeded even if the first message was not acknowledged.
      // Preserve the exact input through a delayed transcript read and manual retry.
      if (opts.created.started === false) {
        this.st.draft = this.st.newText;
        if (this.providerCaps(provider).modelSwitch) {
          this.st.modelOverride = this.st.newModel.model ?? '';
          this.st.effort = this.st.newModel.effort ?? '';
        }
        this.st.lastError = opts.created.warning || '首条消息未确认送达，已保留草稿。请核对会话后手动发送。';
        if (provider === 'dsh' && this.st.newModel.model) this.st.lastError += ' 请先核对会话模型，再发送。';
      }
      this.st.newText = '';
    }
    const cached = !same && opts.aroundSeq === undefined && this.st.view === 'conversation'
      ? this.takeRecentPage() : undefined;
    this.sessionRead = { started: Date.now(), phase: 'preparing', aroundSeq: opts.aroundSeq, retry: opts.retry };
    if (this.st.detailError) this.st.detail = null;
    this.st.detailError = '';
    this.st.detailLoading = true;
    if (!cached) {
      this.paintList();
      // A reconnect can reapply the open deep link. Leave the readable
      // conversation mounted while we fetch a fresh snapshot.
      if (!same || !this.st.detail) this.paintDetail();
    }
    this.st.runState = 'idle';
    const token = ++this.st.loadToken;
    const read = ++this.snapshotClock;
    this.st.eventsLoading = false;
    try {
      // Open on the newest page: the user came for the latest turn. A search hit
      // asks for a window around its event instead.
      const detail = opts.created
        ? await this.readCreatedSession(provider, id, token)
        : opts.aroundSeq !== undefined
          ? await this.fetchWindowAround(provider, id, opts.aroundSeq)
          : cached ?? await this.fetchNewestPage(provider, id);
      if (token !== this.st.loadToken || this.st.sel?.provider !== provider || this.st.sel.id !== id) return;
      this.sessionRead.phase = 'render';
      this.paintReadProgress();
      if (!detail?.summary || detail.preview) throw new Error('电脑返回的会话记录不完整，请重新读取。');
      if (opts.created?.cwd && !detail.summary.cwd) detail.summary.cwd = opts.created.cwd;
      this.syncQueue(detail, read);
      this.syncCodexTurn(detail.summary, read);
      this.st.detail = detail;
      this.st.detailError = '';
      this.st.detailLoading = false;
      this.stopReadTimer();
      this.st.stats = detail.stats ?? null;
      this.st.controls = detail.controls ?? {};
      this.st.subagents = Array.isArray(detail.subagents) ? [...detail.subagents] : [];
      this.st.jobs = [];
      this.st.events = Array.isArray(detail.events) ? [...detail.events] : [];
      this.st.seen = new Set(this.st.events.map((ev) => dedupeKey(ev)));
      this.st.loadedCount = this.st.events.length;
      this.syncApprovals(detail, read);
      this.syncQuestions(detail.pendingQuestions, read);
      this.st.steers = countSteers(this.st.events);
      this.mergeSideEvents(this.st.events);
      this.st.eventsTotal = Number.isFinite(detail.total) ? detail.total : 0;
      this.st.hasMore = Boolean(detail.hasMore);
      this.st.loadedFrom = Number.isFinite(detail.offset) ? Number(detail.offset) : 0;
      this.st.hasEarlier = this.st.loadedFrom > 0;
      this.st.nextOffset = this.st.loadedFrom + this.st.events.length;
      this.st.runState = sessionRunState(detail.summary);
      // The session is on screen now: it is read up to this point.
      if (this.isReadingDetail()) this.markSeen(detail.summary);
      if (this.st.runState === 'running') this.ensureApprovalPoll();
      this.prefillSendOptions(detail);
      this.paintDetail();
      this.sessionRead = undefined;
      if (opts.aroundSeq !== undefined) this.timelineScroll.jump(opts.aroundSeq);
      this.paintList();
      if (cached) void this.refreshSelectedStatus(true);
      if (this.st.live) {
        if (this.st.hasMore) await this.jumpToTail(token);
        else this.attachWatchIfLive();
      }
      if (token === this.st.loadToken) void this.fillLatestTurn();
    } catch (e) {
      if (token !== this.st.loadToken) return;
      this.stopReadTimer();
      if (this.sessionRead) this.sessionRead.ended = Date.now();
      this.st.detailLoading = false;
      this.showReadError(e);
    }
  }

  private showReadError(e: unknown): void {
    const code = (e as { code?: string } | null)?.code;
    if (code === 'NOT_FOUND') {
      // The agent answered. The last transport phase is not the cause of this failure.
      if (this.sessionRead) this.sessionRead.notFound = true;
      this.st.detailError = `在「${this.host.machineName()}」上未找到此会话。请确认原设备在线，返回列表后在「所有机器」中查找。`;
    } else {
      const message = errorText(e);
      this.st.detailError = code === 'TIMEOUT'
        ? '读取会话超时，请重新读取。'
        : message.includes('connection closed while reading AI page') ? '与电脑的连接已断开，请在重连后重新读取。' : message;
      this.host.reportError('ai.session', e);
    }
    this.paintDetail();
  }

  private prefillSendOptions(detail: AiSessionDetail): void {
    if (detail.summary.provider === 'codex') return;
    const controls = { ...(this.st.controls ?? {}), ...(detail.controls ?? {}) };
    const permission = scalarText(controls.permissionPreset) ?? scalarText(detail.summary.control.permissionPreset) ?? '';
    if (!this.st.permissionMode) this.st.permissionMode = permission;
    const approval = scalarText(controls.approvalPolicy) ?? scalarText(detail.summary.control.approvalPolicy) ?? '';
    if (!this.st.approvalPolicy && (approval === 'ask' || approval === 'never')) this.st.approvalPolicy = approval;
  }

  private paintDetail(): void {
    const el = document.getElementById('ai-detail');
    if (!el) return;
    this.timelineScroll.detach();
    el.innerHTML = this.detailHtml();
    this.updateDetailAttrs();
    this.bindDetail();
    this.attachWatchIfLive();
  }

  /** Mirror the explorer state onto `#ai-detail` data-* attributes (also used by e2e/CDP tests). */
  private updateDetailAttrs(): void {
    const el = document.getElementById('ai-detail');
    if (!el) return;
    const sel = this.st.sel;
    el.dataset.selProvider = sel?.provider ?? '';
    el.dataset.selId = sel?.id ?? '';
    el.dataset.total = String(this.st.eventsTotal);
    el.dataset.loaded = String(this.st.events.length);
    el.dataset.hasMore = this.st.hasMore ? '1' : '0';
    el.dataset.hasEarlier = this.st.hasEarlier ? '1' : '0';
    el.dataset.loadedFrom = String(this.st.loadedFrom);
    el.dataset.kinds = this.activeKinds().join(',');
    el.dataset.live = this.st.live ? '1' : '0';
    el.dataset.watch = this.st.watchState;
    el.dataset.send = this.controlReasons('send').length ? '0' : '1';
    el.dataset.queue = this.controlReasons('queue').length ? '0' : '1';
    el.dataset.steer = this.controlReasons('steer').length ? '0' : '1';
    el.dataset.interrupt = this.controlReasons('interrupt').length ? '0' : '1';
    el.dataset.approve = this.controlReasons('approve').length ? '0' : '1';
    el.dataset.approvals = String(this.approvalCount());
    el.dataset.questions = String(this.st.questionCards.length);
    el.dataset.create = this.canCreateSession() ? '1' : '0';
    el.dataset.newOpen = this.st.newOpen ? '1' : '0';
    el.dataset.steers = String(this.st.steers);
    el.dataset.subagents = String(this.st.subagents.length);
    el.dataset.jobs = String(this.st.jobs.length);
    el.dataset.queued = String(this.st.queue.length);
    el.dataset.runState = this.st.runState;
    el.dataset.liveAppended = String(this.st.liveAppended);
    const tlRows = document.querySelectorAll('#ai-timeline .ev, #ai-timeline .chat-entry').length;
    el.dataset.rendered = String(tlRows);
  }

  private paintSide(): void {
    const info = document.getElementById('ai-control-info');
    if (info && this.st.detail) info.innerHTML = this.controlInfoHtml(this.st.detail);
    const stats = document.getElementById('ai-stats');
    if (stats) stats.innerHTML = this.statsHtml();
    const subs = document.getElementById('ai-subagents');
    if (subs) subs.innerHTML = this.subagentsHtml();
    const subCount = document.getElementById('ai-sub-count');
    if (subCount) subCount.textContent = this.subagentCountText();
    const qCount = document.getElementById('ai-q-count');
    if (qCount) qCount.textContent = `${fmtNum(this.st.queue.length)} 条`;
    const headerQueue = document.getElementById('ai-detail-queued');
    if (headerQueue && this.st.sel?.provider === 'codex') headerQueue.textContent = `⇥ ${fmtCompact(this.st.queue.length)} queued`;
    this.paintControls();
  }

  private schedulePaintSide(): void {
    if (this.sideTimer !== undefined) return;
    this.sideTimer = window.setTimeout(() => {
      this.sideTimer = undefined;
      this.paintSide();
    }, SIDE_PAINT_MS);
  }

  /* ------------------------------------------------------------ filters */

  private applyKindFilter(reload: boolean): void {
    if (!reload || !this.st.sel) {
      this.paintDetail();
      return;
    }
    this.detachWatch();
    if (this.pausedForSearch) {
      this.pausedForSearch = false;
      this.st.live = true;
    }
    this.statusRequest = undefined;
    this.st.events = [];
    this.st.seen = new Set();
    this.st.loadedCount = 0;
    this.st.eventsTotal = 0;
    this.st.hasMore = false;
    this.st.loadedFrom = 0;
    this.st.hasEarlier = false;
    this.st.nextOffset = 0;
    this.st.liveAppended = 0;
    this.st.liveDupes = 0;
    this.st.eventsLoading = false;
    this.timelineScroll.latest();
    void this.loadSessionPage(true);
  }

  private kindChipEvent(target: HTMLElement): void {
    const kind = target.dataset.kindChip as AiEventKind | undefined;
    if (!kind) return;
    this.st.onlyImportant = false;
    if (this.st.kinds.has(kind)) this.st.kinds.delete(kind);
    else this.st.kinds.add(kind);
    this.applyKindFilter(true);
  }

  /* --------------------------------------------------------------- watch */

  private attachWatchIfLive(): void {
    if (this.watchSuspended || this.st.newOpen || !this.st.sel || !this.st.detail ||
        this.st.detailLoading || this.st.detailError || this.st.hasMore ||
        (!this.mobileDetail && window.matchMedia?.('(max-width: 900px)').matches)) return;
    if (this.st.live && !this.st.watch) this.attachWatch();
    else this.paintWatchButton();
  }

  private attachWatch(): void {
    this.detachWatch();
    const sel = this.st.sel;
    if (!sel || !this.st.live || this.watchSuspended) return;
    if (this.st.hasMore) {
      // The transcript is not fully loaded: attaching now would replay the
      // whole backlog through the watch. Wait for the tail reload instead.
      this.st.watchState = 'off';
      this.st.watchError = '正在加载最新记录';
      return;
    }
    if (!this.host.hasCap('ai.watch') || !this.providerCaps(sel.provider).watch) {
      if (this.st.providersLoaded || this.st.providersError || !this.host.hasCap('ai.watch')) this.st.watchState = 'polling';
      this.timelineFootPaint();
      this.paintWatchButton();
      return;
    }
    const since = this.lastDurableSeq();
    const epoch = this.watchEpoch;
    try {
      const sub = this.host.subscribe<AiEvent>(
        'ai.session',
        { provider: sel.provider, id: sel.id },
        {
          since: since >= 0 ? since : 0,
          onEvent: (ev) => {
            if (epoch === this.watchEpoch && this.st.sel === sel) this.onLiveEvent(ev);
          },
          onGap: (from, to) => {
            if (epoch !== this.watchEpoch || this.st.sel !== sel) return;
            this.detachWatch();
            this.st.watchState = 'gap';
            this.st.watchError = `正在补齐缺失的消息（${from}–${to}）`;
            this.paintWatchButton();
            this.timelineFootPaint();
            void this.refreshSelectedStatus().finally(() => {
              if (this.st.sel === sel && this.st.watchState === 'gap') this.attachWatchIfLive();
            });
          },
        },
      );
      this.st.watch = sub;
      this.st.watchState = 'connected';
      this.st.watchError = '';
    } catch (e) {
      this.st.watchState = 'error';
      this.st.watchError = errorText(e);
      this.host.reportError('ai.session watch', e);
    }
    this.timelineFootPaint();
    this.paintWatchButton();
  }

  private detachWatch(): void {
    this.watchEpoch++;
    const sub = this.st.watch;
    this.st.watch = null;
    if (sub) {
      try {
        sub.close();
      } catch {
        /* ignore */
      }
    }
    this.st.watchState = 'off';
    this.st.watchError = '';
  }

  private paintWatchButton(): void {
    const detail = document.getElementById('ai-detail');
    if (detail) {
      detail.dataset.live = this.st.live ? '1' : '0';
      detail.dataset.watch = this.st.watchState;
    }
    const el = document.getElementById('ai-live');
    if (el) {
      el.textContent = this.liveButtonLabel();
      el.classList.toggle('on', this.st.watchState === 'connected');
      el.setAttribute('aria-pressed', String(this.st.live));
    }
  }

  private onLiveEvent(ev: AiEvent): void {
    if (!ev || typeof ev !== 'object' || !ev.kind) return;
    const key = dedupeKey(ev);
    if (this.st.seen.has(key)) {
      this.st.liveDupes++;
      const count = document.getElementById('ai-tl-count');
      if (count) count.textContent = this.timelineCountText();
      return;
    }
    this.st.seen.add(key);
    const kinds = this.activeKinds();
    const kindAllowed = !kinds.length || kinds.includes(ev.kind);
    const previousProgress = this.progressTurn();
    this.updateRunFromEvent(ev);
    if (kindAllowed) {
      this.st.events.push(ev);
      if (ev.seq >= 0 && !isLiveChunk(ev)) this.st.eventsTotal += 1;
      this.st.liveAppended++;
      const search = this.st.search.trim();
      const searchOk = !search || eventSearchText(ev).toLowerCase().includes(search.toLowerCase());
      if (this.st.view === 'conversation' && this.isDurableUser(ev)) this.dropPendingEchoes();
      if (this.st.view === 'detail' || !isLiveChunk(ev)) {
        if (searchOk) this.appendTimelineEvents([ev]);
        else this.paintTimeline();
      } else if (previousProgress !== this.progressTurn()) {
        // A live turn/completed can precede the durable turn.end marker.
        this.paintTimeline();
      }
    }
    // Approval prompts are server requests, not transcript lines: the live
    // `approval.policy` event is a hint to reload `pendingApprovals` from the agent.
    if (ev.kind === 'approval.policy' || ev.kind === 'user.input' || messageQuestions(ev).length ||
      ev.tool?.name === 'request_user_input' || (ev.kind === 'message.user' && this.st.questionCards.length)) {
      this.scheduleApprovalRefresh(120);
    }
    this.schedulePaintSide();
    this.paintControls();
  }

  private updateRunFromEvent(ev: AiEvent): void {
    // An enqueue event and its RPC response refer to the same message. The
    // agent's queue snapshot also covers delivery from another browser.
    if ((ev.kind === 'queue.enqueue' || ev.kind === 'queue.dequeue') && this.usesQueueSnapshot()) {
      void this.refreshSelectedStatus();
      return;
    }
    if (this.st.sel?.provider !== 'codex' && ev.kind === 'turn.start') this.turnStartClock++;
    if (this.st.sel?.provider === 'codex') {
      const completed = ev.kind === 'turn.end' || (ev.kind === 'error' &&
        (ev.control?.method === 'turn/completed' || ev.control?.turnFailed === true));
      if (ev.kind === 'turn.start' || completed) {
        const summary = this.st.detail?.summary;
        const turnId = scalarText(ev.control?.turnId);
        // Watch events and the durable transcript have different sequences.
        // A delayed copy of a settled or superseded turn belongs in history
        // but cannot restart it or replace a newer turn's outcome.
        if (turnId && this.closedTurns.has(turnId)) return;
        if (completed && turnId && summary?.activeTurnId && turnId !== summary.activeTurnId) return;
        if (completed) this.rememberClosedTurn(turnId ?? summary?.activeTurnId);
        else if (turnId && turnId !== summary?.activeTurnId) this.rememberClosedTurn(summary?.activeTurnId);
        this.appliedTurnRead = ++this.snapshotClock;
        if (completed) this.turnEndClock++;
        else if (!turnId || turnId !== summary?.activeTurnId) this.turnStartClock++;
        this.statusRequest = undefined;
        if (summary) {
          if (completed || !turnId || turnId !== summary.activeTurnId) summary.steerTarget = undefined;
          summary.activeTurnId = ev.kind === 'turn.start' ? turnId : undefined;
          summary.status = ev.kind === 'turn.start' ? 'active' : 'idle';
          const c = ev.control;
          summary.lastTurnEndedAt = completed && typeof c?.completedAt === 'number' && c.completedAt > 0
            ? c.completedAt : ev.kind === 'turn.end' && ev.seq >= 0 && !isLiveChunk(ev) && ev.time > 0
              ? ev.time : undefined;
          summary.lastTurnStatus = !completed ? 'inProgress'
            : c?.interrupted || c?.aborted || c?.status === 'interrupted' ? 'interrupted'
            : ev.kind === 'error' || c?.status === 'failed' || c?.appServerClosed ||
              (typeof c?.exitCode === 'number' && c.exitCode !== 0) ? 'failed'
            : c?.status === 'completed' || c?.exitCode === 0 ? 'completed' : 'unknown';
          if (ev.kind === 'turn.start' && ev.control?.source === 'codex.appserver') summary.steerTarget = 'agent';
          if (completed && this.isReadingDetail()) this.markSeen(summary);
          const selected = this.selectedSummary();
          if (selected) {
            copyTurnStatus(selected, summary);
            this.paintList();
          }
        }
      }
    }
    switch (ev.kind) {
      case 'turn.start':
        this.st.runState = 'running';
        this.st.runNote = `turn ${ev.turn ?? '?'} started ${fmtClock(ev.time) || 'now'}`;
        this.ensureApprovalPoll();
        this.scheduleApprovalRefresh(300);
        break;
      case 'turn.end':
        this.st.runState = this.st.queue.some(isWaiting) ? 'queued' : 'idle';
        this.st.runNote = `turn ${ev.turn ?? '?'} finished ${fmtClock(ev.time) || 'now'}`;
        if (!this.st.questionCards.length && !this.approvalCount()) this.stopApprovalPoll();
        this.scheduleApprovalRefresh(250);
        break;
      case 'error':
        this.st.runState = 'error';
        this.st.lastError = ev.text ? clip(ev.text, 220) : 'provider error event';
        break;
      case 'queue.enqueue': {
        const target = scalarText(ev.control?.target) ?? scalarText(ev.control?.queueTarget) ?? 'queued';
        this.st.queue.push({
          text: ev.text || '(queued message)',
          time: ev.time || undefined,
          target: target === 'next-step' ? 'next-step' : target === 'steer' ? 'steer' : 'next-turn',
          status: target === 'steer' ? 'steered' : 'queued',
          seq: ev.seq,
        });
        if (this.st.runState === 'idle') this.st.runState = 'queued';
        break;
      }
      case 'queue.dequeue':
        this.markQueueDelivered(ev.seq);
        break;
      case 'steer':
        this.st.steers += 1;
        if (this.st.sel?.provider === 'codex') void this.refreshSelectedStatus();
        else this.markQueueDelivered(ev.seq, 'steered');
        break;
      case 'token.usage': {
        const stats = this.st.stats;
        if (stats && ev.usage) {
          stats.inputTokens += ev.usage.input || 0;
          stats.outputTokens += ev.usage.output || 0;
          stats.cachedTokens += ev.usage.cached || 0;
        }
        break;
      }
      case 'subagent.start':
      case 'subagent.progress':
      case 'subagent.result':
      case 'subagent.catalog':
        this.mergeSubagentEvent(ev);
        break;
      case 'job.registered':
      case 'job.settled':
        this.mergeJobEvent(ev);
        break;
      default:
        break;
    }
  }

  /** Merge subagent and job information contained in a batch of loaded events. */
  private mergeSideEvents(events: readonly AiEvent[]): void {
    const sel = this.st.sel;
    for (const ev of events) {
      if (!ev || !ev.kind) continue;
      if (sel?.provider === 'codex' && ev.kind === 'turn.end') {
        const id = scalarText(ev.control?.turnId);
        if (id !== this.st.detail?.summary.activeTurnId) this.rememberClosedTurn(id);
      }
      if (ev.kind.startsWith('subagent.')) {
        if (sel && ev.subagent?.id === sel.id) continue; // a subagent log records itself
        this.mergeSubagentEvent(ev);
      } else if (ev.kind === 'job.registered' || ev.kind === 'job.settled') {
        this.mergeJobEvent(ev);
      }
    }
  }
  private markQueueDelivered(seq: number, status: 'delivered' | 'steered' = 'delivered'): void {
    for (let i = this.st.queue.length - 1; i >= 0; i--) {
      const item = this.st.queue[i];
      if (!item) continue;
      if (item.status === 'queued' && (item.seq === seq || seq < 0)) {
        item.status = status;
        break;
      }
    }
  }

  private mergeSubagentEvent(ev: AiEvent): void {
    const info = ev.subagent;
    const control = ev.control ?? {};
    const id = info?.id ?? scalarText(control.agentThreadId) ?? scalarText(control.toolCallId) ?? scalarText(control.taskId);
    if (!id) return;
    if (this.st.sel && id === this.st.sel.id) return; // self reference (subagent's own header)
    const status =
      info?.status ??
      (ev.kind === 'subagent.result' ? 'done' : ev.kind === 'subagent.start' ? 'started' : scalarText(control.status));
    let node = this.st.subagents.find((n) => n.id === id);
    if (!node) {
      node = { id };
      this.st.subagents.push(node);
    }
    if (info) {
      if (info.name) node.name = info.name;
      if (info.parentId) node.parentId = info.parentId;
      if (info.depth !== undefined) node.depth = info.depth;
      if (info.progress) node.progress = info.progress;
    }
    if (status) node.status = status;
    if (!node.startedAt && ev.time) node.startedAt = ev.time;
    if (ev.kind === 'subagent.result') node.endedAt = ev.time || undefined;
    if (ev.kind === 'subagent.catalog' && typeof control.childCreatedAt === 'number') node.startedAt = control.childCreatedAt;
  }

  /** Merge a `job.*` event into the background-job list of the subagent panel. */
  private mergeJobEvent(ev: AiEvent): void {
    const control = ev.control ?? {};
    const id = scalarText(control.jobId) ?? scalarText(control.id);
    if (!id) return;
    let job = this.st.jobs.find((j) => j.id === id);
    if (!job) {
      job = { id };
      this.st.jobs.push(job);
    }
    const label = scalarText(control.label);
    if (label && !job.label) job.label = clip(label, 160);
    const kind = scalarText(control.jobKind) ?? scalarText(control.tool);
    if (kind && !job.kind) job.kind = kind;
    const startedAt = control.startedAt;
    if (typeof startedAt === 'number' && !job.startedAt) job.startedAt = startedAt;
    if (ev.kind === 'job.settled') {
      job.status = scalarText(control.status) ?? scalarText(control.detail) ?? 'settled';
      job.endedAt = ev.time || undefined;
      const duration = control.durationMs;
      if (typeof duration === 'number') job.durationMs = duration;
    } else if (!job.status) {
      job.status = 'running';
    }
  }

  /* -------------------------------------------------------------- control ops */

  private queueProblem(item: ManagedItem, move?: QueueMove): string {
    if (!this.host.canWrite() || !this.host.hasCap('ai')) return '当前连接只读，无法修改排队消息。';
    if (this.st.busyOp || this.st.manageBusy) return '请等待当前操作完成。';
    const row = this.st.queue.find(q => q.queueGroup === item.queueGroup && q.id === item.id);
    if (!row || row.status !== 'queued' || row.queueVersion !== item.queueVersion ||
        row.text !== item.text || row.images !== item.images || (!move && row.canEditText === false)) {
      return move ? '队列已变化，请核对最新顺序。' : '队列已变化或消息已开始发送。请先复制修改后的文字，再关闭并核对队列。';
    }
    return '';
  }

  private editQueued(item: ManagedItem): void {
    const sel = this.st.sel;
    if (!sel || this.queueEditor || this.queueProblem(item) || this.voice.stopBeforeSubmit()) return;
    const machine = this.host.selectedAgentId?.();
    this.queueEditor = showQueueEditor(item,
      () => this.st.sel !== sel || this.host.selectedAgentId?.() !== machine ? '会话已切换。' : this.queueProblem(item),
      text => this.updateQueue(item, { text }),
      () => { this.queueEditor = undefined; });
  }

  private async updateQueue(item: ManagedItem, change: { text: string } | { move: QueueMove }): Promise<string> {
    const state = this.st;
    const sel = state.sel;
    const machine = this.host.selectedAgentId?.();
    const current = () => this.st.sel === sel && this.host.selectedAgentId?.() === machine;
    const move = 'move' in change ? change.move : undefined;
    const problem = this.queueProblem(item, move);
    if (problem) return problem;
    const rows = state.queue.filter(row => row.queueGroup === item.queueGroup);
    const index = rows.findIndex(row => row.id === item.id);
    const position = queuePositions(rows).get(rows[index]!);
    if (!sel || !state.detail || !position || (move && !canMove(position, move))) return '无法移动或修改这条排队消息。';
    if ('text' in change) {
      const invalid = queueTextError(change.text, item.images);
      if (invalid) return invalid;
    }
    const { id: queueId, queueVersion, queueGroup } = item;
    this.statusRequest = undefined;
    state.busyOp = 'updateQueue';
    this.paintControls();
    try {
      const result = await this.host.call<AiUpdateQueueData>('ai.updateQueue',
        { provider: sel.provider, id: sel.id, queueId, queueVersion, queueGroup, ...change }, 60_000);
      if (!current() || !state.detail) return '会话已切换。';
      if (result?.provider !== sel.provider || result.id !== sel.id || !Array.isArray(result.queue) ||
          result.queue.some(row => !row || typeof row.text !== 'string' || row.status !== 'queued')) {
        throw new Error('未收到有效的队列，请核对修改结果。');
      }
      const group = result.queue.filter(row => row.queueGroup === queueGroup);
      const updated = group.find(row => row.id === queueId);
      const destination = move === 'up' ? index - 1 : move === 'down' ? index + 1 : move === 'top' ? 0 : group.length - 1;
      if (!updated || updated.queueVersion === queueVersion || !queuePositions(group).has(updated) ||
          (updated.images ?? 0) !== (item.images ?? 0) ||
          ('text' in change ? updated.text !== change.text : group[destination] !== updated)) {
        throw new Error('未确认修改结果，请核对最新队列。');
      }
      const summary = { ...state.detail.summary };
      if (sel.provider === 'codex') {
        const held = result.queue.find(row => row.queueGroup === 'waiting' ||
          (!row.queueGroup && summary.pendingId && row.id === summary.pendingId));
        // Native rows without usable IDs still appear before the writer/local queues.
        summary.nativeQueued = result.queue.filter((row, i) => row.queueGroup === 'native' ||
          (!row.queueGroup && row !== held && i < (summary.nativeQueued ?? 0))).length;
        summary.waitingForWriter = !!held;
        summary.pendingId = held?.id;
      }
      // Apply only the acknowledged snapshot, ordered after all earlier reads.
      state.busyOp = '';
      this.syncQueue({ ...state.detail, summary, queue: result.queue }, ++this.snapshotClock);
      this.paintList();
      this.paintOverview();
      return '';
    } catch (error) {
      return `队列修改未确认。${errorText(error)}`;
    } finally {
      if (this.st.sel === sel) {
        state.busyOp = '';
        this.paintSide();
      }
    }
  }

  private async moveQueued(item: ManagedItem, move: QueueMove, container: HTMLElement): Promise<void> {
    if (this.voice.stopBeforeSubmit()) return;
    const sel = this.st.sel;
    const problem = await this.updateQueue(item, { move });
    if (this.st.sel !== sel) return;
    if (problem) return this.host.toast(problem);
    // Follow the moved row, even when the destination was outside the viewport.
    if (container.id === 'ai-queue' && this.st.queue.findIndex(row =>
      row.id === item.id && row.queueGroup === item.queueGroup) >= this.st.queueWindow) {
      this.st.queueWindow = this.st.queue.length;
      this.paintQueue();
    }
    const row = Array.from(container.querySelectorAll<HTMLElement>('[data-queue-id]')).find(el =>
      el.dataset.queueId === item.id && el.dataset.queueGroup === item.queueGroup);
    const focus = row?.querySelector<HTMLButtonElement>(`[data-queue-move="${move}"]:enabled`) ??
      row?.querySelector<HTMLButtonElement>('[data-queue-move]:enabled');
    focus?.focus({ preventScroll: true });
    row?.scrollIntoView({ block: 'nearest' });
  }

  private updateCodexQueue(waitingForWriter: boolean, pendingId?: string, nativeQueued = 0): void {
    this.appliedQueueRead = ++this.snapshotClock;
    if (this.st.detail) this.st.detail.queue = this.st.queue.slice();
    if (this.st.expandedQueue && !this.st.queue.includes(this.st.expandedQueue)) this.st.expandedQueue = undefined;
    for (const summary of [this.st.detail?.summary, this.selectedSummary()]) {
      if (!summary) continue;
      summary.queued = this.st.queue.length;
      summary.waitingForWriter = waitingForWriter;
      summary.pendingId = pendingId;
      summary.nativeQueued = nativeQueued;
    }
    this.paintList();
  }

  private recordQueuedMessage(text: string, data: Partial<AiSendData | AiQueueData>, waiting: boolean, images: number): void {
    const queueId = !waiting && !data.nativeQueued && 'queueId' in data ? data.queueId : undefined;
    this.st.queue.push({
      id: queueId || data.pendingId, text, time: Date.now(), target: 'next-turn', status: 'queued',
      ...(images ? { images } : {}),
      ...(this.providerCaps(this.st.sel?.provider).modelSwitch && this.draftModel()),
      ...(queueId && !this.st.modelOverride && !this.st.effort ? { canSteer: true } : {}),
    });
    if (this.st.runState !== 'running') this.st.runState = 'queued';
    const nativeQueued = (this.st.detail?.summary.nativeQueued ?? 0) + (data.nativeQueued ? 1 : 0);
    this.updateCodexQueue(this.st.sel?.provider === 'codex' && waiting, data.pendingId, nativeQueued);
    // The enqueue receipt does not include the group's new version. Use the
    // debounced one-event snapshot to expose editing promptly after enqueue.
    if (this.usesQueueSnapshot()) this.scheduleApprovalRefresh();
  }

  private async sendCurrent(mode: 'send' | 'queue'): Promise<void> {
    if (this.voice.stopBeforeSubmit()) return;
    const state = this.st;
    const sel = state.sel;
    if (!sel || state.busyOp) return;
    const draft = state.draft;
    const text = draft.trim();
    const attachments = state.attachments.slice();
    const caps = this.providerCaps(sel.provider);
    if (!text && !attachments.length) {
      this.st.lastError = caps.attach ? '请输入消息或添加图片' : '请先输入消息';
      this.paintControls();
      return;
    }
    if (!text && mode === 'send' && caps.queueAttachments !== true) {
      this.st.lastError = '当前连接需要随图片一起发送文字，请补充说明';
      this.paintControls();
      return;
    }
    const reasons = this.controlReasons(mode);
    if (reasons.length) {
      this.st.lastError = reasons[0] ?? 'control unavailable';
      this.host.toast(reasons.join(' · '));
      this.paintControls();
      return;
    }
    const op = mode === 'send' ? 'ai.send' : 'ai.queue';
    const args: Record<string, unknown> = { provider: sel.provider, id: sel.id, text };
    if (attachments.length) args.attachments = attachments;
    // A later upload may have the same name or bytes. Only consume the exact
    // objects submitted in this request, and only after acknowledgement.
    const choice = caps.modelSwitch ? this.draftModel() : {};
    Object.assign(args, choice);
    const clearSubmitted = () => {
      if (state.modelOverride === (choice.model ?? '') && state.effort === (choice.effort ?? '')) {
        state.modelOverride = state.effort = '';
      }
      if (state.draft === draft) state.draft = '';
      if (attachments.length) {
        state.attachments = state.attachments.filter((file) => !attachments.includes(file));
        this.paintAttachList();
      }
    };
    if (mode === 'send') {
      // Send the overrides only when the user actually chose them: the composer's
      // auto-filled session defaults must not push every send onto a provider
      // path that exists only for per-turn overrides.
      if (sel.provider !== 'codex') {
        if (this.st.permissionTouched && this.st.permissionMode.trim()) args.permissionMode = this.st.permissionMode.trim();
        if (this.st.approvalTouched && this.st.approvalPolicy) args.approvalPolicy = this.st.approvalPolicy;
      }
    }
    this.statusRequest = undefined;
    this.st.busyOp = mode;
    this.st.lastError = '';
    // The provider may ask for a decision before acknowledging this send.
    if (sel.provider === 'codex') this.ensureApprovalPoll();
    if (sel.provider !== 'codex' || !this.hasActiveTurn()) this.st.runState = mode === 'send' ? 'sending' : 'queued';
    this.st.runNote = `正在提交到 ${clientName(sel.provider)}…`;
    // Echo text while waiting for the transcript. Image markers vary by
    // provider, so text-based reconciliation cannot match an image reliably.
    let echo: AiEvent | null = null;
    if (mode === 'send' && !attachments.length) {
      echo = { seq: -1, time: Date.now(), kind: 'message.user', text, control: { pending: true } };
      this.st.events.push(echo);
      this.appendTimelineEvents([echo]);
      this.timelineScroll.latest();
    }
    this.paintControls();
    const turnEndAtSubmit = this.turnEndClock;
    const previousEnd = state.detail?.summary.lastTurnEndedAt ?? 0;
    const previousSeq = sel.provider === 'codex' ? state.events.reduce(
      (seq, ev) => isLiveChunk(ev) ? seq : Math.max(seq, ev.seq), -1,
    ) : -1;
    try {
      const res = await this.host.call<Record<string, unknown>>(op, args, 120_000);
      if (this.st.sel !== sel) return;
      const turnId = sel.provider === 'codex' && typeof res.activeTurnId === 'string' ? res.activeTurnId : '';
      const endedLive = this.turnEndClock !== turnEndAtSubmit;
      const summary = this.st.detail?.summary;
      // An extremely fast turn can lose its active ID before the receipt.
      // Require a newer terminal snapshot and this exact new durable message.
      const endedInHistory = turnId ? this.closedTurns.has(turnId)
        : sel.provider === 'codex' && !!summary && !!text && !attachments.length &&
          (summary.lastTurnEndedAt ?? 0) > previousEnd &&
          (projectStatus(summary) === 'done' || projectStatus(summary) === 'stopped') &&
          state.events.some(ev => ev.seq > previousSeq && this.isDurableUser(ev) && ev.text?.trim() === text);
      const ended = endedLive || endedInHistory;
      // The transcript may already contain the end even if the watch missed
      // the entire turn. Replace the optimistic sending/queued state as well.
      if (summary && !endedLive && endedInHistory) {
        this.st.runState = sessionRunState(summary);
      } else if (turnId && this.st.detail && !ended) {
        this.syncCodexTurn({ ...this.st.detail.summary, status: 'active', activeTurnId: turnId,
          steerTarget: 'agent', lastTurnStatus: 'inProgress', lastTurnEndedAt: undefined }, ++this.snapshotClock);
        this.st.runState = 'running';
        this.paintList();
      }
      if (mode === 'send') {
        const data = res as Partial<AiSendData>;
        if (data.queued === true) {
          // An accepted wait belongs in the queue, not in the transcript's
          // 45-second watchdog for unacknowledged optimistic messages.
          if (echo) this.removeEcho(echo);
          this.recordQueuedMessage(text, data, !data.nativeQueued, attachments.length);
          this.st.runNote = '';
          clearSubmitted();
          this.refreshDetailAfterControl();
          this.host.toast(data.nativeQueued ? NATIVE_QUEUE_NOTE : WRITER_WAIT_NOTE);
          return;
        }
        if (attachments.length && data.started !== true) throw new Error('图片发送未确认，已保留草稿，请先检查会话');
        if (!ended) this.st.runState = data.started === false ? 'queued' : 'running';
        const bits: string[] = [];
        if (data.pid !== undefined) bits.push(`pid ${String(data.pid)}`);
        if (typeof data.via === 'string') bits.push(controlViaLabel(data.via));
        if (!ended) this.st.runNote = bits.length ? `已启动 · ${bits.join(' · ')}` : '已启动';
        // If the watchdog already failed this send (echo reaped, no transcript
        // write), keep the restored draft and stay in the error state.
        const echoGone = Boolean(echo && !this.st.events.includes(echo));
        const landed = this.st.events.some(
          (ev) => ev.control?.pending !== true && ev.kind === 'message.user' && (ev.text ?? '').trim() === text,
        );
        if (echoGone && !landed) {
          this.st.runState = 'error';
          this.st.lastError = '发送超时：host 没有把这条消息写进 transcript（会话可能被桌面应用占用）';
          this.paintControls();
          return;
        }
        clearSubmitted();
        this.refreshDetailAfterControl();
        this.host.toast('消息已发送至 ' + sel.provider);
        // Pull the provider's own copy of the turn (and its output) shortly after.
        this.catchUpDeadline = Date.now() + 30_000;
        this.catchUpEmpty = 0;
        this.catchUpSoon(1200);
        // A provider approval prompt normally arrives right after turn/start.
        if (!ended) {
          this.ensureApprovalPoll();
          this.scheduleApprovalRefresh(400);
        }
      } else {
        const data = res as Partial<AiQueueData>;
        if (data.dispatched === true) {
          if (!ended) {
            this.st.runState = 'running';
            this.st.runNote = '已启动新回合';
            this.ensureApprovalPoll();
            this.scheduleApprovalRefresh(400);
          }
          this.catchUpDeadline = Date.now() + 30_000;
          this.catchUpSoon(1200);
        } else {
          if (data.queued !== true) throw new Error('消息排队未确认，已保留草稿，请先检查队列');
          this.recordQueuedMessage(text, data, data.waitingForWriter === true, attachments.length);
          this.st.runNote = data.waitingForWriter || data.nativeQueued || data.queueId ? '' : '将在当前回合结束后发送';
        }
        clearSubmitted();
        this.refreshDetailAfterControl();
        this.host.toast(data.nativeQueued ? NATIVE_QUEUE_NOTE : data.waitingForWriter ? WRITER_WAIT_NOTE : data.dispatched ? '已启动新回合' : '消息已排队');
      }
    } catch (e) {
      if (this.st.sel !== sel) return;
      if (this.st.runState !== 'running') this.st.runState = 'error';
      this.st.runNote = '';
      this.st.lastError = errorText(e);
      // Keep the original draft and attachments on a refused send or queue.
      if (echo) this.removeEcho(echo);
      this.host.reportError(op, e);
    } finally {
      if (state.sel === sel) {
        state.busyOp = '';
        if (this.st === state) this.paintControls();
      }
    }
  }

  private async resolvePending(action: 'forkPending' | 'cancelQueued'): Promise<void> {
    const state = this.st;
    const sel = state.sel;
    const pendingId = state.detail?.summary.pendingId;
    if (!sel || !pendingId || state.busyOp || state.manageBusy || !this.waitingForWriter() ||
        !this.host.canWrite() || !this.host.hasCap('ai')) return;
    const fork = action === 'forkPending';
    if (fork && !this.providerCaps(sel.provider).fork) return;
    const pending = state.queue.find((item) => item.id === pendingId);
    // The agent atomically claims this exact message, including its attachments
    // and overrides. Never copy text into a second independent send.
    const args = { provider: sel.provider, id: sel.id, pendingId };
    this.statusRequest = undefined;
    state.busyOp = action;
    state.lastError = '';
    this.paintControls();
    try {
      let branch: AiForkData | undefined;
      if (fork) {
        branch = await this.host.call<AiForkData>('ai.fork', args, 120_000);
        if (!branch?.id) throw new Error('未能确认分支，请刷新会话列表检查');
      } else {
        const result = await this.host.call<AiCancelQueuedData>('ai.cancelQueued', args, 30_000);
        if (!result?.cancelled) throw new Error('未能取消等待，请检查会话状态');
      }
      if (this.st.sel !== sel) return;
      state.queue = state.queue.filter((item) => item !== pending);
      this.updateCodexQueue(false, undefined, state.detail?.summary.nativeQueued);
      state.runState = state.detail ? sessionRunState(state.detail.summary) : 'idle';
      if (!branch) {
        if (!state.draft.trim() && pending) state.draft = pending.text;
        state.runNote = '已取消等待';
        this.host.toast(state.runNote);
        this.refreshDetailAfterControl();
        return;
      }
      await this.openSession(sel.provider, branch.id);
      if (this.st !== state || state.sel?.id !== branch.id) return;
      void this.loadSessions(true);
      if (branch.started) {
        this.host.toast('已在新分支继续，原会话不会重发');
        this.catchUpDeadline = Date.now() + 30_000;
        this.catchUpSoon(1200);
      } else {
        state.lastError = '分支已创建，但首条消息尚未确认送达。请检查新分支，系统不会自动重发。';
        this.host.toast(state.lastError);
      }
    } catch (error) {
      if (this.st.sel !== sel) return;
      state.lastError = errorText(error);
      this.host.reportError(fork ? 'ai.fork' : 'ai.cancelQueued', error);
    } finally {
      state.busyOp = '';
      if (this.st === state) {
        this.paintControls();
        if (this.st.sel === sel && state.lastError) void this.refreshSelectedStatus();
      }
    }
  }

  private async interruptCurrent(): Promise<void> {
    const sel = this.st.sel;
    if (!sel || this.st.busyOp) return;
    const reasons = this.controlReasons('interrupt');
    if (reasons.length) {
      this.st.lastError = reasons[0] ?? 'interrupt unavailable';
      this.host.toast(reasons.join(' · '));
      this.paintControls();
      return;
    }
    this.statusRequest = undefined;
    this.st.busyOp = 'interrupt';
    const summary = this.st.detail?.summary;
    const target = summary?.activeTurnId;
    const expectedTurnId = sel.provider === 'codex' && summary?.steerTarget !== 'cli' ? target : undefined;
    const starts = this.turnStartClock;
    // An early turn.end clears the ID but the handoff result still matters.
    const current = () => this.st.sel === sel && this.turnStartClock === starts &&
      (!this.st.detail?.summary.activeTurnId || this.st.detail.summary.activeTurnId === target);
    this.st.lastError = '';
    this.paintControls();
    try {
      const res = await this.host.call<Partial<AiInterruptData>>('ai.interrupt', {
        provider: sel.provider, id: sel.id, ...(expectedTurnId ? { expectedTurnId } : {}),
        ...(sel.provider === 'codex' ? { includeSubagents: true } : {}),
      }, 60_000);
      if (!current()) return;
      const latest = this.st.detail?.summary;
      const observed = target && this.closedTurns.has(target) ? latest?.lastTurnStatus : undefined;
      const outcome = observed === 'interrupted' || observed === 'completed' || observed === 'failed' ? observed : res.outcome;
      if (latest && expectedTurnId && latest.activeTurnId === expectedTurnId && outcome && outcome !== 'notActive') {
        const changed = this.syncCodexTurn({ ...latest, status: 'idle', activeTurnId: undefined, steerTarget: undefined,
          lastTurnStatus: outcome, lastTurnEndedAt: undefined }, ++this.snapshotClock);
        if (changed) {
          this.paintList();
          this.paintTimeline();
          this.paintOverview();
        }
      }
      this.st.runNote = interruptNote({ ...res, outcome });
      const warning = res.subagentsUnconfirmed && res.subagentsUnconfirmed > 0
        ? `${res.subagentsUnconfirmed} 个子任务尚未确认停止，请检查子任务状态。` : '';
      if (warning) this.st.lastError = warning;
      this.host.toast(warning ? this.st.runNote + ' · ' + warning : this.st.runNote);
    } catch (e) {
      if (!current() || (sel.provider === 'codex' && target && this.closedTurns.has(target))) return;
      // A control error is not a provider failure. The original task may still be running.
      this.st.lastError = errorText(e);
      this.host.reportError('ai.interrupt', e);
    } finally {
      if (this.st.sel === sel) {
        this.st.busyOp = '';
        this.paintControls();
        if (current()) void this.refreshSelectedStatus();
      }
    }
  }

  /** A queued input is identified by its ticket, never by a preview or draft. */
  private async steerCurrent(queueId?: string): Promise<void> {
    if (this.voice.stopBeforeSubmit()) return;
    const state = this.st;
    const sel = state.sel;
    if (!sel || state.busyOp) return;
    const item = queueId === undefined ? undefined : state.queue.find((q) => q.id === queueId);
    if (queueId !== undefined && (!item || !this.canPromote(item))) return;
    const draft = state.draft;
    const text = item ? item.text : draft.trim();
    const reasons = this.controlReasons('steer', Boolean(item));
    if (reasons.length) {
      this.st.lastError = reasons[0] ?? 'steer unavailable';
      this.host.toast(reasons.join(' · '));
      this.paintControls();
      return;
    }
    if (!text.trim() && !(item?.images && item.images > 0)) {
      this.st.lastError = '请先输入引导内容';
      this.paintControls();
      return;
    }
    // Older agents do not return a turn ID. Let those resolve the active turn
    // themselves, but pin a known turn so input cannot spill into its successor.
    const expectedTurnId = sel.provider === 'codex' ? state.detail?.summary.activeTurnId : undefined;
    this.statusRequest = undefined;
    state.busyOp = 'steer';
    state.lastError = '';
    this.paintControls();
    try {
      const res = await this.host.call<Partial<AiSteerData>>(
        'ai.steer',
        { provider: sel.provider, id: sel.id, text, ...(item ? { queueId } : {}), ...(expectedTurnId ? { expectedTurnId } : {}) },
        60_000,
      );
      if (this.st.sel !== sel) return;
      if (res?.steered !== true) throw new Error('未收到当前回合的引导确认');
      if (item) {
        state.queue = state.queue.filter((q) => q.id !== queueId);
        const summary = state.detail?.summary;
        this.updateCodexQueue(this.waitingForWriter(), summary?.pendingId, summary?.nativeQueued);
      } else if (state.draft === draft) {
        state.draft = '';
      }
      this.host.toast(item ? '已将排队消息移入当前回合' : '已向当前回合发送引导');
      this.catchUpSoon(500);
      this.ensureApprovalPoll();
      this.scheduleApprovalRefresh(250);
    } catch (e) {
      if (this.st.sel !== sel) return;
      const hint = item ? '请检查消息队列' : this.controlReasons('queue').length
        ? '已保留草稿，请检查当前回合' : '已保留草稿，请先检查对话，再决定是否排队';
      state.lastError = `引导未确认。${hint}。${errorText(e)}`;
      this.host.reportError('ai.steer', e);
    } finally {
      if (this.st.sel === sel) {
        state.busyOp = '';
        this.refreshDetailAfterControl();
        if (item) void this.refreshSelectedStatus();
      }
    }
  }

  /**
   * `ai.approve` — answer one pending provider approval request with the exact
   * requestId/decision/scope. Optimistic: the row is removed only after the
   * agent confirms delivery; errors keep the row and surface inside the panel.
   */
  private async approveCurrent(requestId: string, decision: 'allow' | 'deny', scope: AiApproveScope): Promise<void> {
    const state = this.st;
    const { sel } = state;
    if (!sel || state.approvalBusy) return;
    const approval = state.approvals.find(a => a.requestId === requestId && a.provider === sel.provider && a.id === sel.id);
    if (!approval || !canDecide(approval, decision, scope)) {
      state.approvalError = '审批选项已变化，请刷新后重新确认。';
      this.paintApprovals();
      this.scheduleApprovalRefresh(80);
      return;
    }
    const reasons = this.controlReasons('approve');
    if (reasons.length) {
      state.approvalError = reasons.join(' · ');
      this.paintApprovals();
      return;
    }
    // A send or queue call may itself be waiting for this decision. Keep
    // approval state separate so either call can finish first.
    state.approvalBusy = requestId;
    state.approvalNote = state.approvalError = '';
    this.paintApprovals();
    try {
      const res = await this.host.call<AiApproveData>(
        'ai.approve', { provider: sel.provider, id: sel.id, requestId, decision, scope }, 60_000,
      );
      if (this.st.sel !== sel) return;
      if (res?.answered !== true || res.requestId !== requestId || res.provider !== sel.provider ||
          res.id !== sel.id || res.decision !== decision || res.scope !== scope) {
        throw new Error('未收到这项审批的送达确认，请刷新检查。');
      }
      if (state.detail) {
        const remaining = state.approvals.filter(a => a.requestId !== requestId || a.turnId !== approval.turnId || a.time !== approval.time);
        this.syncApprovals({ ...state.detail, summary: { ...state.detail.summary, desktopApprovalsConnected: undefined },
          pendingApprovals: remaining }, ++this.snapshotClock);
      }
      const text = decision === 'deny' ? '已拒绝请求' : scope === 'session' ? '本会话已允许' :
        approval.kind === 'permissions' ? '本轮已允许' : '已允许一次';
      this.host.toast(text);
      this.scheduleApprovalRefresh(250);
    } catch (e) {
      if (this.st.sel !== sel) return;
      if (state.approvals.includes(approval)) state.approvalError = errorText(e);
      this.host.reportError('ai.approve', e);
      this.scheduleApprovalRefresh(400);
    } finally {
      if (this.st.sel === sel) {
        state.approvalBusy = '';
        this.paintControls();
      }
    }
  }

  private refreshDetailAfterControl(): void {
    // The agent may have appended live events; refresh header/side/composer state.
    this.paintControls();
    this.paintSide();
    const draft = document.getElementById('ai-draft') as HTMLTextAreaElement | null;
    if (draft) draft.value = this.st.draft;
  }

  private paintControls(): void {
    const sendReasons = this.controlReasons('send');
    const queueReasons = this.controlReasons('queue');
    const steerReasons = this.controlReasons('steer');
    const interruptReasons = this.controlReasons('interrupt');
    const busy = this.st.busyOp !== '';
    const setBtn = (id: string, enabled: boolean, title: string): void => {
      const el = document.getElementById(id) as HTMLButtonElement | null;
      if (!el) return;
      el.disabled = !enabled || busy;
      el.title = title;
    };
    setBtn('ai-btn-send', sendReasons.length === 0, sendReasons.length ? sendReasons.join(' · ') : '发送消息（Ctrl / ⌘ + Enter）');
    setBtn('ai-btn-queue', queueReasons.length === 0, queueReasons.length ? queueReasons.join(' · ') : this.queueTitle());
    setBtn('ai-btn-steer', steerReasons.length === 0, this.steerTitle(steerReasons));
    setBtn(
      'ai-btn-interrupt',
      interruptReasons.length === 0,
      this.interruptTitle(interruptReasons),
    );
    const runline = document.getElementById('ai-runline');
    if (runline) runline.innerHTML = this.runLineHtml();
    this.paintQueue();
    const notes = document.getElementById('ai-control-notes');
    if (notes) notes.innerHTML = this.controlNotesHtml(sendReasons, queueReasons, steerReasons, interruptReasons);
    const draft = document.getElementById('ai-draft') as HTMLTextAreaElement | null;
    if (draft) {
      const anyControl = sendReasons.length === 0 || queueReasons.length === 0 || steerReasons.length === 0;
      draft.disabled = !anyControl || busy;
      this.voice.sync(draft);
      draft.placeholder = this.draftPlaceholder(sendReasons.length === 0, steerReasons.length === 0);
      if (document.activeElement !== draft && draft.value !== this.st.draft) draft.value = this.st.draft;
    }
    // The status chip follows the run state too: a live turn shows `active`
    // immediately instead of the status the summary had when it was opened.
    this.paintStatusChip();
    const permission = document.getElementById('ai-opt-permission') as HTMLInputElement | null;
    if (permission) permission.disabled = sendReasons.length !== 0 || busy;
    const caps = this.providerCaps(this.st.sel?.provider ?? '');
    const fork = document.getElementById('ai-act-fork') as HTMLButtonElement | null;
    if (fork) fork.disabled = !caps.fork || this.waitingForWriter() || Boolean(this.st.manageBusy) || busy;
    const attach = document.getElementById('ai-attach-input') as HTMLInputElement | null;
    if (attach) attach.disabled = !caps.attach || sendReasons.length !== 0 || busy;
    const attachButton = document.getElementById('ai-attach-btn');
    if (attachButton) attachButton.title = this.attachmentTitle();
    this.paintModel();
    this.modelEditor?.sync();
    const approval = document.getElementById('ai-opt-approval') as HTMLSelectElement | null;
    if (approval) {
      approval.disabled = sendReasons.length !== 0 || busy;
      approval.value = this.st.approvalPolicy;
    }
    this.paintApprovals();
    this.paintDesktopApprovals();
    this.settingsEditor?.sync();
    this.updateDetailAttrs();
  }

  /* ---------------------------------------------------------------- binding */

  private async copyMessage(text: string): Promise<void> {
    try {
      await navigator.clipboard.writeText(text);
      this.host.toast('已复制消息');
    } catch {
      this.host.toast('浏览器未开放剪贴板，请选中文字复制');
    }
  }

  private bindQuestions(container: HTMLElement): void {
    this.restoreSecretInput(container);
    const updateValidity = (card: QuestionCard): void => {
      const next = container.querySelector<HTMLButtonElement>('[data-question-next]');
      if (next) next.disabled = !questionAnswer(card, card.index).trim();
      const submit = container.querySelector<HTMLButtonElement>('[data-question-submit]');
      if (submit) submit.disabled = !card.request.questions.every((_, i) => questionAnswer(card, i).trim());
    };
    container.onclick = (event) => {
      const button = (event.target as HTMLElement).closest<HTMLButtonElement>('button');
      const card = this.currentQuestion();
      if (!button || button.disabled || !card) return;
      if (button.hasAttribute('data-question-next') && this.voice.stopBeforeSubmit()) return;
      if (button.hasAttribute('data-question-toggle') && this.voice.stopBeforeSubmit()) return;
      if (button.hasAttribute('data-question-toggle')) this.st.questionsCollapsed = !this.st.questionsCollapsed;
      else if (button.hasAttribute('data-question-submit') || button.hasAttribute('data-question-skip')) {
        void this.answerCurrent(button.hasAttribute('data-question-skip'));
        return;
      } else if (button.hasAttribute('data-question-prev') && card.index > 0) card.index--;
      else if (button.hasAttribute('data-question-next') && card.index < card.fields.length - 1) card.index++;
      else return;
      this.paintQuestions();
    };
    container.onchange = (event) => {
      const el = event.target as HTMLInputElement;
      if (el.hasAttribute('data-question-request')) {
        this.st.questionRequest = el.value;
        this.st.questionsCollapsed = false;
        this.paintQuestions();
        return;
      }
      const card = this.currentQuestion();
      if (!el.hasAttribute('data-question-choice') || !card || card.busy || this.questionGate(card)) return;
      this.voice.cancel();
      card.fields[card.index]!.choice = Number(el.value);
      updateValidity(card);
      if (el.value === '-1') container.querySelector<HTMLElement>('[data-question-text]')?.focus();
    };
    container.oninput = (event) => {
      const el = event.target as HTMLInputElement;
      const card = this.currentQuestion();
      if (!el.hasAttribute('data-question-text') || !card || card.busy || this.questionGate(card)) return;
      const field = card.fields[card.index]!;
      field.text = el.value;
      field.choice = -1;
      const other = container.querySelector<HTMLInputElement>('[data-question-choice][value="-1"]');
      if (other) other.checked = true;
      updateValidity(card);
    };
  }

  private bindDetail(): void {
    this.voice.bind(document.getElementById('ai-detail'));
    const questions = document.getElementById('ai-questions');
    if (questions) this.bindQuestions(questions);
    const writerWait = document.getElementById('ai-writer-wait');
    if (writerWait) {
      writerWait.onclick = (event) => {
        const button = (event.target as HTMLElement).closest('button');
        if (button?.id === 'ai-fork-pending') void this.resolvePending('forkPending');
        if (button?.id === 'ai-cancel-queued') void this.resolvePending('cancelQueued');
      };
    }
    // Phone layout: back to the list + the "info" sheet with the side column.
    const back = document.getElementById('ai-back');
    if (back) {
      if (this.host.fromProject?.()) {
        back.classList.add('from-project');
        back.title = '返回项目会话';
        back.setAttribute('aria-label', back.title);
        if (!back.querySelector('svg')) back.textContent = back.title;
        back.onclick = () => this.host.returnToProject?.();
      } else back.onclick = () => this.setMobileDetail(false);
    }
    const usageRefresh = document.getElementById('ai-usage-refresh');
    if (usageRefresh) {
      usageRefresh.onclick = () => void this.loadSessionUsage(true);
      if (document.getElementById('ai-detail')?.classList.contains('side-open')) void this.loadSessionUsage();
    }
    const sideToggle = document.getElementById('ai-side-toggle');
    if (sideToggle) {
      sideToggle.onclick = () => {
        if (document.getElementById('ai-detail')?.classList.toggle('side-open')) {
          this.voice.cancel();
          void this.loadSessionUsage();
        }
      };
    }
    const close = document.getElementById('ai-side-close');
    if (close) close.onclick = () => {
      document.getElementById('ai-detail')?.classList.remove('side-open');
      sideToggle?.focus();
    };
    const sideBackdrop = document.getElementById('ai-side-backdrop');
    if (sideBackdrop) {
      sideBackdrop.onclick = () => document.getElementById('ai-detail')?.classList.remove('side-open');
    }
    const advToggle = document.getElementById('ai-adv-toggle');
    if (advToggle) {
      advToggle.onclick = () => {
        this.advOpen = !this.advOpen;
        document.querySelector('.ai-composer')?.classList.toggle('adv-open', this.advOpen);
        advToggle.classList.toggle('on', this.advOpen);
      };
    }
    this.stopReadTimer();
    if (this.st.detailLoading && document.getElementById('ai-read-phase') && !this.watchSuspended) {
      this.paintReadProgress();
      this.readTimer = window.setInterval(() => this.paintReadProgress(), 1000);
    }
    const retry = document.getElementById('ai-detail-retry');
    if (retry && this.st.sel) {
      retry.onclick = () => {
        const sel = this.st.sel;
        if (!sel || retry.hidden) return;
        retry.hidden = true;
        void this.openSession(sel.provider, sel.id, { retry: true, aroundSeq: this.sessionRead?.aroundSeq });
      };
    }
    // View switch: conversation (desktop-like) vs the classified timeline.
    const viewSwitch = document.getElementById('ai-view-switch');
    if (viewSwitch) {
      viewSwitch.onclick = (e) => {
        const el = (e.target as HTMLElement).closest<HTMLElement>('[data-view]');
        if (!el) return;
        const view = el.dataset.view === 'detail' ? 'detail' : 'conversation';
        if (view === this.st.view) return;
        this.st.view = view;
        this.st.onlyImportant = false;
        try {
          localStorage.setItem('aiomne:ai:view', view);
        } catch {
          /* private mode */
        }
        // Each view has its own pagination offsets.
        this.st.kinds = new Set();
        this.applyKindFilter(true);
      };
    }
    // Quick-filter presets: pick a kind set (detail view) in one click.
    const presetRow = document.getElementById('ai-preset-row');
    if (presetRow) {
      presetRow.onclick = (e) => {
        const el = (e.target as HTMLElement).closest<HTMLElement>('[data-preset]');
        const name = el?.dataset.preset;
        if (!name) return;
        const kinds = AiExplorer.PRESETS[name] ?? [];
        this.st.view = 'detail';
        this.st.onlyImportant = false;
        this.st.kinds = new Set(kinds);
        try {
          localStorage.setItem('aiomne:ai:view', 'detail');
        } catch {
          /* private mode */
        }
        this.applyKindFilter(true);
      };
    }
    const kinds = document.getElementById('ai-kinds');
    if (kinds) {
      kinds.onclick = (e) => {
        const el = (e.target as HTMLElement).closest<HTMLElement>('[data-kind-chip]');
        if (!el) return;
        this.kindChipEvent(el);
      };
    }
    const preset = document.getElementById('ai-preset-important');
    if (preset) {
      preset.onclick = () => {
        this.st.onlyImportant = !this.st.onlyImportant;
        this.st.kinds = new Set(this.st.onlyImportant ? IMPORTANT_KINDS : []);
        this.applyKindFilter(true);
      };
    }
    const clear = document.getElementById('ai-kinds-clear');
    if (clear) {
      clear.onclick = () => {
        if (!this.st.kinds.size && !this.st.onlyImportant) return;
        this.st.onlyImportant = false;
        this.st.kinds = new Set();
        this.applyKindFilter(true);
      };
    }
    const live = document.getElementById('ai-live');
    if (live) {
      live.onclick = () => {
        this.pausedForSearch = false;
        this.st.live = !this.st.live;
        if (this.st.live) {
          // Tail mode: when the transcript is not fully loaded, jump to the
          // newest page first so the watch never has to replay all history.
          if (this.st.hasMore) {
            this.timelineScroll.latest();
            void this.loadSessionPage(true);
          } else this.attachWatchIfLive();
        } else {
          this.detachWatch();
          this.st.runNote = '';
        }
        this.paintWatchButton();
        this.timelineFootPaint();
        this.paintControls();
      };
    }
    const search = document.getElementById('ai-tl-search') as HTMLInputElement | null;
    if (search) {
      search.oninput = () => {
        this.st.search = search.value;
        if (this.searchTimer !== undefined) window.clearTimeout(this.searchTimer);
        this.searchTimer = window.setTimeout(() => {
          this.searchTimer = undefined;
          this.paintTimeline();
        }, 160);
      };
    }
    const timeline = document.getElementById('ai-timeline');
    if (timeline) {
      const key = this.selectedKey();
      const cwd = this.st.detail?.summary.cwd ?? this.selectedSummary()?.cwd;
      if (!this.resources || this.resources.session !== key || this.resources.cwd !== cwd) {
        this.clearResources();
        this.resources = new ResourceViewer(this.host, key, cwd);
      }
      this.resources.observe(timeline);
      this.timelineScroll.bind(timeline);
      const bottom = document.getElementById('ai-to-bottom');
      if (bottom) bottom.onclick = () => timeline.scrollTo({ top: timeline.scrollHeight, behavior: 'smooth' });
      timeline.onscroll = () => {
        const delta = this.timelineScroll.scrolled(timeline);
        if (!delta) return;
        const gap = timeline.scrollHeight - timeline.clientHeight - timeline.scrollTop;
        bottom?.classList.toggle('hidden', gap < 160);
        if (delta < 0 && timeline.scrollTop < 80 && this.st.hasEarlier) void this.loadEarlier();
        else if (delta > 0 && gap < 320) void this.loadMore();
      };
      timeline.addEventListener('click', (e) => {
        const target = e.target as HTMLElement;
        const resource = target.closest<HTMLButtonElement>('button.md-resource');
        if (resource) {
          if (resource.isConnected && this.resources?.session === this.selectedKey()) this.resources.open(resource);
          return;
        }
        const copy = target.closest<HTMLButtonElement>('[data-copy]');
        if (copy) {
          const text = this.st.events[Number(copy.dataset.copy)]?.text;
          if (text) void this.copyMessage(text);
          return;
        }
        const earlier = target.closest<HTMLElement>('#ai-tl-earlier');
        if (earlier) {
          void this.loadEarlier();
          return;
        }
        const more = target.closest<HTMLElement>('#ai-tl-more');
        if (more) {
          void this.loadMore();
          return;
        }
        const sub = target.closest<HTMLElement>('[data-sub-session]');
        if (sub) {
          const provider = this.st.sel?.provider;
          const childId = sub.dataset.subSession;
          if (provider && childId) void this.openSession(provider, childId);
          return;
        }
        // Links open in a tab and code/tables need selection + scrolling: those
        // clicks must not collapse the message they live in.
        if (target.closest('a, pre, code, table, .md-table')) return;
        const text = target.closest<HTMLElement>('.ev-text');
        if (text) text.classList.toggle('open');
      });
      // `toggle` does not bubble, but it does capture: fill payload lazily.
      timeline.addEventListener(
        'toggle',
        (e) => {
          const el = e.target as HTMLElement;
          if (el.classList?.contains('ev-activity')) {
            if (!el.isConnected || !el.dataset.indices) return;
            const indices = el.dataset.indices.split(',').map(Number);
            const open = (el as HTMLDetailsElement).open;
            if (!this.st.search.trim()) {
              const expanded = el.dataset.running ? this.st.expandedRunningTools : this.st.expandedActivity;
              const first = this.st.events[indices[0]!];
              if (open && first) expanded.add(first.seq);
              else for (const idx of indices) {
                const ev = this.st.events[idx];
                if (ev) expanded.delete(ev.seq);
              }
            }
            const rows = el.querySelector('.ev-activity-rows');
            if (open && rows && !rows.childElementCount) {
              rows.innerHTML = this.activityRowsHtml(indices);
              this.resources?.observe(timeline);
            }
            return;
          }
          if (!el.classList?.contains('ev-payload')) return;
          const details = el as HTMLDetailsElement;
          if (!details.open) return;
          const pre = details.querySelector('pre');
          if (!pre || pre.dataset.filled === '1') return;
          const idx = Number(details.dataset.ev);
          const ev = this.st.events[idx];
          if (!ev) return;
          pre.textContent = clip(JSON.stringify(ev, null, 2), 200_000);
          pre.dataset.filled = '1';
        },
        true,
      );
    }
    const send = document.getElementById('ai-btn-send');
    if (send) send.onclick = () => void this.sendCurrent('send');
    const queue = document.getElementById('ai-btn-queue');
    if (queue) queue.onclick = () => void this.sendCurrent('queue');
    const steer = document.getElementById('ai-btn-steer');
    if (steer) steer.onclick = () => void this.steerCurrent();
    const interrupt = document.getElementById('ai-btn-interrupt');
    if (interrupt) interrupt.onclick = () => void this.interruptCurrent();
    // New-session panel: fields mirror into state (no repaint while typing).
    for (const mode of document.getElementById('ai-detail')?.querySelectorAll<HTMLButtonElement>('[data-new-mode]') ?? []) {
      mode.onclick = () => {
        if (this.st.newBusy || this.st.newMode === mode.dataset.newMode) return;
        this.voice.cancel();
        this.st.newMode = mode.dataset.newMode === 'project' ? 'project' : 'existing';
        this.st.newError = '';
        this.paintDetail();
        document.getElementById(this.st.newMode === 'project' ? 'ai-new-name' : 'ai-new-cwd')?.focus();
      };
    }
    for (const [id, prop] of [['ai-new-name', 'newName'], ['ai-new-parent', 'newParent']] as const) {
      const input = document.getElementById(id) as HTMLInputElement | null;
      if (input) input.oninput = () => {
        this.st[prop] = input.value;
        const preview = document.getElementById('ai-project-preview');
        if (preview) preview.textContent = this.projectPreview();
      };
    }
    const clearNewModel = document.getElementById('ai-new-model-clear');
    if (clearNewModel) clearNewModel.onclick = () => {
      if (this.st.newBusy) return;
      this.st.newModel = {};
      this.st.newError = '';
      this.syncNewProvider();
      this.paintDetail();
    };
    const newProvider = document.getElementById('ai-new-provider') as HTMLSelectElement | null;
    if (newProvider) {
      newProvider.onchange = () => {
        this.voice.cancel();
        this.modelEditor?.close();
        this.st.newProvider = newProvider.value;
        this.st.newModel = {};
        this.st.newError = '';
        this.paintDetail();
        document.getElementById('ai-new-provider')?.focus({ preventScroll: true });
      };
    }
    const newCwd = document.getElementById('ai-new-cwd') as HTMLInputElement | null;
    if (newCwd) newCwd.oninput = () => (this.st.newCwd = newCwd.value);
    const newText = document.getElementById('ai-new-text') as HTMLTextAreaElement | null;
    if (newText) newText.oninput = () => (this.st.newText = newText.value);
    const newCreate = document.getElementById('ai-new-create');
    if (newCreate) newCreate.onclick = () => void this.createSession();
    const newCancel = document.getElementById('ai-new-cancel');
    if (newCancel) newCancel.onclick = () => this.closeNewSession();
    // Session management actions (ai.meta / ai.delete / ai.fork / ai.export).
    const edit = (kind: 'project' | 'session') => {
      const summary = this.selectedSummary();
      this.voice.cancel();
      if (summary) this.host.rename?.(kind, summary);
    };
    for (const button of [document.getElementById('ai-act-rename'), document.querySelector<HTMLElement>('#ai-dh [data-rename]')]) {
      if (button) button.onclick = () => edit('session');
    }
    for (const share of [document.getElementById('ai-share'), document.getElementById('ai-act-share')]) {
      if (share) share.onclick = () => {
        const summary = this.selectedSummary();
        if (summary) this.host.shareSession?.(summary, this.providerCaps(summary.provider).send);
      };
    }
    const projectRename = document.getElementById('ai-act-project-rename');
    if (projectRename) projectRename.onclick = () => edit('project');
    const pin = document.getElementById('ai-act-pin');
    if (pin) pin.onclick = () => void this.togglePin();
    const archive = document.getElementById('ai-act-archive');
    if (archive) archive.onclick = () => void this.toggleArchive();
    const fork = document.getElementById('ai-act-fork');
    if (fork) fork.onclick = () => void this.forkSession();
    const exportBtn = document.getElementById('ai-act-export');
    if (exportBtn) exportBtn.onclick = () => void this.exportSession();
    const deleteBtn = document.getElementById('ai-act-delete');
    if (deleteBtn) deleteBtn.onclick = (e) => void this.deleteSession(e);
    for (const id of ['ai-session-model', 'ai-new-model']) {
      const control = document.getElementById(id);
      if (control) control.onclick = () => this.openModelPicker(id === 'ai-new-model');
    }
    const staged = document.getElementById('ai-draft-model');
    if (staged) staged.onclick = e => {
      if (this.st.busyOp) return;
      if ((e.target as HTMLElement).closest('[data-model-clear]')) {
        this.st.modelOverride = this.st.effort = '';
        this.paintControls();
      } else this.openModelPicker(false);
    };
    const attach = document.getElementById('ai-attach-input') as HTMLInputElement | null;
    if (attach) {
      attach.onchange = () => {
        void this.addAttachments(attach.files);
        attach.value = '';
      };
    }
    const attachList = document.getElementById('ai-attach-list');
    if (attachList) {
      attachList.onclick = (e) => {
        const chip = (e.target as HTMLElement).closest<HTMLElement>('[data-attach-remove]');
        if (chip) this.removeAttachment(Number(chip.dataset.attachRemove));
      };
    }
    const settings = document.getElementById('ai-approval-settings');
    if (settings) settings.onclick = () => this.openApprovalSettings();
    const desktop = document.getElementById('ai-desktop-approvals');
    if (desktop) desktop.onclick = (event) => {
      const button = (event.target as HTMLElement).closest<HTMLButtonElement>('button[data-connect-desktop]');
      if (button && !button.disabled) void this.connectCodexDesktop(button.dataset.connectDesktop || '');
    };
    // Delegated: the approvals panel re-renders its rows in place on refresh.
    const approvals = document.getElementById('ai-approvals');
    if (approvals) {
      approvals.onclick = (e) => {
        const target = e.target as HTMLElement;
        if (target.closest('#ai-approvals-refresh')) {
          void this.refreshApprovals(true);
          return;
        }
        const btn = target.closest<HTMLElement>('[data-approve-request]');
        if (!btn || btn.hasAttribute('disabled')) return;
        const { approveRequest: requestId, approveDecision: decision, approveScope: scope } = btn.dataset;
        if (!requestId || (decision !== 'deny' && decision !== 'allow') || (scope !== 'session' && scope !== 'once')) return;
        void this.approveCurrent(requestId, decision, scope);
      };
    }
    const draft = document.getElementById('ai-draft') as HTMLTextAreaElement | null;
    if (draft) {
      draft.onpaste = (event) => {
        const clipboard = event.clipboardData;
        if (!clipboard || draft.disabled || this.st.busyOp) return;
        const images = Array.from(clipboard.files).filter((file) => file.type.startsWith('image/'));
        if (!images.length) return;
        event.preventDefault();
        const text = clipboard.getData('text/plain');
        if (text) {
          draft.setRangeText(text, draft.selectionStart, draft.selectionEnd, 'end');
          this.st.draft = draft.value;
        }
        void this.addAttachments(images);
      };
      draft.oninput = () => {
        this.st.draft = draft.value;
      };
      draft.onkeydown = (e) => {
        if (!e.isComposing && e.key === 'Enter' && (e.ctrlKey || e.metaKey)) {
          e.preventDefault();
          void this.sendCurrent('send');
        }
      };
    }
    const permission = document.getElementById('ai-opt-permission') as HTMLInputElement | null;
    if (permission) {
      permission.oninput = () => {
        this.st.permissionMode = permission.value;
        // Only an explicit edit is sent: the auto-filled session default must
        // not force provider paths that exist only for per-turn overrides.
        this.st.permissionTouched = true;
      };
    }
    const approval = document.getElementById('ai-opt-approval') as HTMLSelectElement | null;
    if (approval) {
      approval.onchange = () => {
        this.st.approvalPolicy = approval.value;
        this.st.approvalTouched = true;
      };
    }
    for (const id of ['ai-queue', 'ai-steer-queue']) {
      const queueEl = document.getElementById(id);
      if (!queueEl) continue;
      queueEl.onclick = (e) => {
        const preview = (e.target as HTMLElement).closest<HTMLButtonElement>('[data-queue-preview]');
        if (preview) {
          const index = Number(preview.dataset.queuePreview);
          const row = this.st.queue.filter(isWaiting)[index];
          if (!row) return;
          this.st.expandedQueue = this.st.expandedQueue === row ? undefined : row;
          this.paintQueue();
          const next = queueEl.querySelector<HTMLButtonElement>(`[data-queue-preview="${index}"]`);
          next?.focus({ preventScroll: true });
          next?.scrollIntoView({ block: 'nearest' });
          return;
        }
        const item = (e.target as HTMLElement).closest<HTMLButtonElement>('[data-steer-queue]');
        if (item?.dataset.steerQueue && !item.disabled) {
          void this.steerCurrent(item.dataset.steerQueue);
          return;
        }
        const button = (e.target as HTMLElement).closest<HTMLButtonElement>('[data-queue-edit], [data-queue-move]');
        if (button) {
          const ticket = button.closest<HTMLElement>('[data-queue-id]')?.dataset;
          if (!ticket || button.disabled) return;
          const row = this.st.queue.find(q => q.id === ticket.queueId && q.queueGroup === ticket.queueGroup &&
            q.queueVersion === ticket.queueVersion);
          const position = row && queuePositions(this.st.queue).get(row);
          if (!position) return;
          const move = button.dataset.queueMove;
          if (button.hasAttribute('data-queue-edit')) this.editQueued(position.item);
          else if (move && canMove(position, move)) void this.moveQueued(position.item, move, queueEl);
          return;
        }
        const older = (e.target as HTMLElement).closest<HTMLElement>('[data-queue-older]');
        if (!older) return;
        this.st.queueWindow += QUEUE_WINDOW;
        this.paintSide();
      };
    }
    const side = document.getElementById('ai-subagents');
    if (side) {
      side.onclick = (e) => {
        const el = (e.target as HTMLElement).closest<HTMLElement>('[data-sub-session]');
        if (!el) return;
        const provider = this.st.sel?.provider;
        const childId = el.dataset.subSession;
        if (provider && childId) void this.openSession(provider, childId);
      };
    }
    this.paintWatchButton();
  }

  /* ---------------------------------------------------------------- timers */

  private clearTimers(): void {
    this.stopReadTimer();
    this.statusRequest = undefined;
    this.approvalRequest = undefined;
    if (this.queryTimer !== undefined) {
      window.clearTimeout(this.queryTimer);
      this.queryTimer = undefined;
    }
    if (this.searchTimer !== undefined) {
      window.clearTimeout(this.searchTimer);
      this.searchTimer = undefined;
    }
    if (this.sideTimer !== undefined) {
      window.clearTimeout(this.sideTimer);
      this.sideTimer = undefined;
    }
    this.stopSlowTicker();
    if (this.approvalTimer !== undefined) {
      window.clearTimeout(this.approvalTimer);
      this.approvalTimer = undefined;
    }
    if (this.listPoll !== undefined) {
      window.clearInterval(this.listPoll);
      this.listPoll = undefined;
    }
    if (this.statusPoll !== undefined) {
      window.clearInterval(this.statusPoll);
      this.statusPoll = undefined;
    }
    this.stopCatchUp();
    this.stopApprovalPoll();
  }
}

/* ------------------------------------------------------------- module utils */

function workspaceName(cwd: string): string {
  const norm = String(cwd || '').replace(/[\\/]+$/, '');
  const i = Math.max(norm.lastIndexOf('\\'), norm.lastIndexOf('/'));
  const base = i >= 0 ? norm.slice(i + 1) : norm;
  return base || cwd || '(unknown workspace)';
}

function isRunningStatus(status: string | undefined): boolean {
  if (!status) return false;
  return /run|start|progress|active|busy|pending|working|queued/i.test(status);
}

/** Tooltip for a subagent row: id, parent, child session, progress and provider extras. */
function controlTitle(node: AiSubagentNode): string {
  const bits: string[] = [node.id];
  if (node.parentId) bits.push(`parent: ${node.parentId}`);
  if (node.sessionId) bits.push(`session: ${node.sessionId}`);
  if (node.progress) bits.push(`progress: ${node.progress}`);
  if (node.control) {
    try {
      bits.push(JSON.stringify(node.control).slice(0, 300));
    } catch {
      /* ignore */
    }
  }
  return bits.join('\n');
}

function isControlKind(kind: AiEventKind): boolean {
  return (
    kind === 'permission.preset' ||
    kind === 'sandbox.mode' ||
    kind === 'approval.policy' ||
    kind === 'session.meta' ||
    kind === 'goal.change' ||
    kind === 'workspace.changes' ||
    kind === 'queue.enqueue' ||
    kind === 'queue.dequeue' ||
    kind === 'steer' ||
    kind === 'job.registered' ||
    kind === 'job.settled' ||
    kind === 'compaction'
  );
}

function rawText(ev: AiEvent): string {
  if (ev.raw === undefined) return '';
  if (typeof ev.raw === 'string') return ev.raw;
  try {
    return JSON.stringify(ev.raw);
  } catch {
    return String(ev.raw);
  }
}

/** Text used for in-session search + highlight (everything readable about the event). */
function eventSearchText(ev: AiEvent): string {
  const parts: string[] = [ev.kind];
  if (ev.text) parts.push(ev.text);
  if (ev.tool) {
    parts.push(ev.tool.name);
    if (ev.tool.id) parts.push(ev.tool.id);
    if (ev.tool.input !== undefined) {
      try {
        parts.push(typeof ev.tool.input === 'string' ? ev.tool.input : JSON.stringify(ev.tool.input));
      } catch {
        /* ignore */
      }
    }
    if (ev.tool.output) parts.push(ev.tool.output);
  }
  if (ev.subagent) parts.push(ev.subagent.id, ev.subagent.name ?? '', ev.subagent.status ?? '');
  if (ev.control) {
    try {
      parts.push(JSON.stringify(ev.control));
    } catch {
      /* ignore */
    }
  }
  return parts.join(' ');
}

/** Count `steer` events in a batch of handled events (run-state line). */
function countSteers(events: readonly AiEvent[]): number {
  let n = 0;
  for (const ev of events) if (ev?.kind === 'steer') n++;
  return n;
}

function errorText(e: unknown): string {
  const err = e as { code?: unknown; message?: unknown } | null;
  const raw = err && typeof err === 'object' ? err : {};
  const code = typeof raw.code === 'string' ? raw.code : '';
  const msg = String((raw.message as string | undefined) ?? e ?? 'unknown error');
  return code ? `${code}: ${msg}` : msg;
}

/** Factory used by the shell. */
export function createAiExplorer(host: AiExplorerHost): AiExplorer {
  return new AiExplorer(host);
}
