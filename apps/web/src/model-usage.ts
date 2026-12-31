import type { AiRateLimitSnapshot, AiSessionUsage, AiUsageArgs, AiUsageData } from '@aiomne/protocol';
import { clientName, esc, fmtCompact, fmtNum } from './ai-format.js';
import { icon } from './icons.js';
import { compareSessionActivity, type ProjectSession } from './project-index.js';

export type UsageRequest = (machineId: string, ids: NonNullable<AiUsageArgs['sessionIds']>) => Promise<AiUsageData>;
export type QuotaRequest = (machineId: string, refresh: boolean) => Promise<{ limits: AiRateLimitSnapshot[] }>;
export type QuotaMachine = { id: string; name: string };
type Reference = Pick<ProjectSession, 'provider' | 'id' | 'machineId'>;
export const usageKey = (s: Reference) => JSON.stringify([s.machineId, s.provider, s.id]);
const stamp = (s: ProjectSession) => [s.updatedAt, s.events, s.turns, s.status].join('/');
const BATCH_SIZE = 24;
const empty = () => ({ input: 0, output: 0, cached: 0, total: 0 });
type Totals = ReturnType<typeof empty>;
export interface UsageSelection { provider: string; name: string }
interface ModelRow extends Totals {
  name: string;
  providers: Set<string>;
  sessions: Set<string>;
  estimated: boolean;
}
type Snapshot = AiRateLimitSnapshot & {
  provider: string; machine?: string; machineId?: string;
  source: 'live' | 'history' | 'failed' | 'loading';
};
type Result = AiSessionUsage | 'unsupported' | 'failed';
interface Entry { stamp: string; result: Result; at: number }

/** Machine-scoped, lazy and bounded. Finishing one batch asks the board to
 * re-evaluate the visible selection before it schedules another batch. */
export class ModelUsageStore {
  private entries = new Map<string, Entry>();
  private requests = new Map<string, Promise<void>>();
  private legacy = new Map<string, number>();
  private repaint?: () => void;

  clear(): void {
    this.entries.clear();
    this.requests.clear();
    this.legacy.clear();
    this.repaint = undefined;
  }

  read(s: ProjectSession): Result | undefined {
    if (this.legacy.has(s.machineId!)) return 'unsupported';
    return this.entries.get(usageKey(s))?.result;
  }

  load(sessions: ProjectSession[], request: UsageRequest, onChange: () => void, preview = false): void {
    // Refresh the latest selection if it changed during a batch.
    this.repaint = onChange;
    const batches = new Map<string, ProjectSession[]>();
    const now = Date.now();
    for (const s of sessions) {
      const id = s.machineId!;
      if (this.requests.has(id)) continue;
      if ((this.legacy.get(id) ?? 0) > now) continue;
      this.legacy.delete(id);
      const cached = this.entries.get(usageKey(s));
      if (cached && now - cached.at < 60000 &&
        (preview || typeof cached.result === 'string' || cached.stamp === stamp(s))) continue;
      if (cached && cached.stamp === stamp(s) && s.status !== 'active' && typeof cached.result !== 'string' && !cached.result.partial) continue;
      const batch = batches.get(id) ?? [];
      if (batch.length < BATCH_SIZE) batch.push(s);
      batches.set(id, batch);
    }
    for (const [id, batch] of batches) {
      const job = Promise.resolve().then(async () => {
        let data: AiUsageData | undefined;
        try {
          data = await request(id, batch.map(({ provider, id }) => ({ provider, id })));
        } catch { /* Only this machine's batch failed. */ }
        if (this.requests.get(id) !== job) return;
        this.requests.delete(id);
        if (data && !data.modelsBySession) {
          this.legacy.set(id, Date.now() + 60000);
          this.repaint?.();
          return;
        }
        const records = new Map((data?.modelsBySession ?? []).map(s => [usageKey({ ...s, machineId: id }), s]));
        for (const s of batch) {
          const key = usageKey(s);
          const result = records.get(key) ?? 'failed';
          this.entries.set(key, { stamp: stamp(s), result, at: Date.now() });
        }
        this.repaint?.();
      });
      this.requests.set(id, job);
    }
  }
}

/** Legacy agents only expose limits recorded in the transcript. */
export function quotaSources(sessions: readonly ProjectSession[]): ProjectSession[] {
  const byMachine = new Map<string, ProjectSession[]>();
  for (const s of sessions) {
    if (s.provider !== 'codex' || s.hidden || s.archived || s.kind === 'subagent') continue;
    const id = s.machineId ?? '';
    const rows = byMachine.get(id) ?? [];
    rows.push(s);
    byMachine.set(id, rows);
  }
  return [...byMachine.values()].flatMap(rows => rows.sort(compareSessionActivity).slice(0, 3));
}

/** Every transcript reading is historical, even just after a manual refresh. */
export function currentLimits(sessions: readonly ProjectSession[], read: (s: ProjectSession) => Result | undefined,
  now = Date.now()): Snapshot[] {
  const rows: Snapshot[] = [];
  for (const s of sessions) {
    if (s.hidden) continue;
    const result = read(s);
    if (!result || typeof result === 'string') continue;
    for (const snapshot of result.limits ?? []) {
      rows.push({ ...snapshot, machineId: s.machineId, machine: s.machine, provider: s.provider, source: 'history' });
    }
  }
  return activeLimits(rows, now);
}

/** Select the latest reading before checking the windows. An expired window
 * must never bring an older quota back, even on an idle machine. */
function activeLimits(rows: Snapshot[], now: number): Snapshot[] {
  const snapshots = new Map<string, Snapshot>();
  for (const row of rows) {
    if (typeof row.limitId !== 'string' || !row.limitId || !Array.isArray(row.windows)) continue;
    const id = JSON.stringify([row.machineId, row.provider, row.limitId]);
    if (Number.isFinite(row.updatedAt) && row.updatedAt > (snapshots.get(id)?.updatedAt ?? 0)) {
      snapshots.set(id, row);
    }
  }
  return [...snapshots.values()].map(s => ({ ...s, windows: s.windows.filter(w =>
    w && Number.isFinite(w.resetsAt) && w.resetsAt > now && Number.isFinite(w.windowMinutes) && w.windowMinutes > 0 &&
    Number.isFinite(w.usedPercent) && w.usedPercent >= 0 && w.usedPercent <= 100)
    .sort((a, b) => a.windowMinutes - b.windowMinutes) })).filter(s => s.windows.length)
    .sort((a, b) => (a.machine ?? '').localeCompare(b.machine ?? '') || a.limitId.localeCompare(b.limitId));
}

interface QuotaEntry {
  status: 'loading' | 'ready' | 'failed';
  nextRead: number;
  limits?: AiRateLimitSnapshot[];
}
const QUOTA_REFRESH_MS = 60_000;

/** The dashboard's existing refresh cycle drives load(). No background
 * requests when the view is closed, and no dependency on session activity. */
export class CodexQuotaStore {
  private entries = new Map<string, QuotaEntry>();
  private repaint?: () => void;

  clear(): void {
    this.entries.clear();
    this.repaint = undefined;
  }

  status(machineId: string): QuotaEntry['status'] | undefined {
    return this.entries.get(machineId)?.status;
  }

  load(machines: readonly QuotaMachine[], request: QuotaRequest, onChange: () => void, force = false): void {
    this.repaint = onChange;
    const now = Date.now();
    for (const { id } of machines) {
      const previous = this.entries.get(id);
      if (previous && (previous.status === 'loading' || (!force && now < previous.nextRead))) continue;
      const entry: QuotaEntry = { status: 'loading', nextRead: 0, limits: previous?.limits };
      this.entries.set(id, entry);
      void this.read(id, entry, request, force);
    }
  }

  private async read(id: string, entry: QuotaEntry, request: QuotaRequest, force: boolean): Promise<void> {
    try {
      const { limits } = await request(id, force);
      if (!Array.isArray(limits)) throw new Error('Invalid quota response');
      entry.limits = limits;
      entry.status = 'ready';
      entry.nextRead = Date.now() + QUOTA_REFRESH_MS;
    } catch {
      entry.status = 'failed';
      entry.nextRead = Date.now() + 15_000;
    }
    if (this.entries.get(id) === entry) this.repaint?.();
  }

  resolve(machines: readonly QuotaMachine[], fallback: readonly Snapshot[], now = Date.now()): Snapshot[] {
    const targets = new Map(machines.map(m => [m.id, m]));
    const rows: Snapshot[] = [];
    for (const s of fallback) {
      const entry = s.provider === 'codex' && s.machineId && targets.has(s.machineId)
        ? this.entries.get(s.machineId) : undefined;
      // A successful empty result is authoritative. Older log entries may
      // refer to a different account or limits the account no longer has.
      if (entry?.limits || entry?.status === 'loading') continue;
      rows.push({ ...s, source: entry?.status === 'failed' ? 'failed' : 'history' });
    }
    for (const { id, name } of targets.values()) {
      const entry = this.entries.get(id);
      if (!entry?.limits) continue;
      for (const limit of entry.limits) {
        // A delayed or cached RPC is not evidence of a fresh observation.
        if (!limit) continue;
        const fresh = now <= entry.nextRead && now - limit.updatedAt <= 2 * QUOTA_REFRESH_MS;
        const source = entry.status === 'ready' ? (fresh ? 'live' : 'history') : entry.status;
        rows.push({ ...limit, provider: 'codex', machineId: id, machine: name, source });
      }
    }
    return activeLimits(rows, now);
  }
}

function bucket() {
  return { tokens: empty(), rows: new Map<string, ModelRow>(), covered: 0 };
}

function sortedRows(rows: Map<string, ModelRow>) {
  return [...rows.values()].sort((a, b) => b.total - a.total || a.name.localeCompare(b.name));
}

/** Retain membership so a model can be used to drill into a session even
 * when its *current* model differs from the one that consumed the tokens. */
export function usageReport(sessions: ProjectSession[], read: (s: ProjectSession) => Result | undefined,
  now = Date.now(), limits = currentLimits(sessions, read, now)) {
  const all = bucket();
  const byProvider = new Map<string, ReturnType<typeof bucket>>();
  let failed = 0, unsupported = 0, partial = 0, pending = 0;
  const seen = new Set<string>();
  for (const s of sessions) {
    const key = usageKey(s);
    if (seen.has(key)) continue;
    seen.add(key);
    const result = read(s);
    if (!result) { pending++; continue; }
    if (result === 'unsupported') { unsupported++; continue; }
    if (result === 'failed') { failed++; continue; }
    if (result.partial) partial++;
    let client: ReturnType<typeof bucket> | undefined;
    for (const { model, tokens: t, estimated } of result.models) {
      const name = model?.trim() || '未知模型';
      const cached = t.cached ?? 0;
      const total = t.total || t.input + t.output + cached;
      if (![t.input, t.output, cached, total].every(n => Number.isFinite(n) && n >= 0) || !total) continue;
      if (!client) {
        client = byProvider.get(s.provider) ?? bucket();
        byProvider.set(s.provider, client);
        client.covered++;
        all.covered++;
      }
      // The headline counts distinct model names. Drill-down always uses the
      // client-specific row, including when two clients share a model name.
      for (const { rows, tokens } of [all, client]) {
        const row: ModelRow = rows.get(name) ?? {
          ...empty(), name, sessions: new Set(), providers: new Set(), estimated: false,
        };
        row.sessions.add(key);
        row.providers.add(s.provider);
        row.estimated ||= !!estimated;
        for (const sum of [tokens, row]) {
          sum.input += t.input;
          sum.output += t.output;
          sum.cached += cached;
          sum.total += total;
        }
        rows.set(name, row);
      }
    }
  }
  // A limit snapshot is account information, not another client or billable
  // call. Keep it under the client even if no session reports tokens yet.
  for (const { provider } of limits) {
    if (!byProvider.has(provider)) byProvider.set(provider, bucket());
  }
  const clients = [...byProvider].map(([provider, { tokens, rows, covered }]) =>
    ({ provider, tokens, rows: sortedRows(rows), covered, limits: limits.filter(s => s.provider === provider) }))
    .sort((a, b) => b.tokens.total - a.tokens.total || a.provider.localeCompare(b.provider));
  return { clients, rows: sortedRows(all.rows), tokens: all.tokens, covered: all.covered,
    limits, sessions: seen.size, pending, failed, unsupported, partial };
}

type Report = ReturnType<typeof usageReport>;
const date = (ms: number) => new Date(ms).toLocaleString('zh-CN',
  { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit', hour12: false });
function limitHtml(s: Snapshot): string {
  const prefix = s.provider + '_';
  const label = s.limitId === s.provider ? '' : s.limitId.startsWith(prefix) ? s.limitId.slice(prefix.length) : s.limitId;
  const state = s.source === 'failed' ? '刷新失败 · ' : s.source === 'loading' ? '刷新中 · ' : '';
  const time = s.source === 'live' ? `实时查询 · ${date(s.updatedAt)} 更新` : `${state}历史快照 · ${date(s.updatedAt)}`;
  return `<section class="mu-limit" data-source="${s.source}"><div class="mu-limit-name"><strong>${esc(clientName(s.provider))} 共享额度${label ? ' · ' + esc(label) : ''}</strong>
    <small>${s.machine ? esc(s.machine) + ' · ' : ''}${time}</small></div>
    ${s.windows.map(w => {
      const n = w.windowMinutes;
      const label = n % 1440 === 0 ? `${n / 1440} 天` : n % 60 === 0 ? `${n / 60} 小时` : `${n} 分钟`;
      const left = 100 - w.usedPercent;
      const pct = left > 0 && left < .1 ? '&lt;0.1' : left < 100 && left > 99.9 ? '&gt;99.9' : +left.toFixed(2);
      return `<div class="mu-window" data-level="${left === 0 ? 'empty' : left <= 10 ? 'low' : 'normal'}">
        <span>${label}剩余 <b>${pct}%</b></span><small>${date(w.resetsAt)} 重置</small></div>`;
    }).join('')}</section>`;
}

export function quotaHtml(limits: Snapshot[]): string {
  return limits.length ? `<div class="mu-quotas">${limits.map(limitHtml).join('')}</div>` : '';
}

function parts(t: Totals): string {
  return (['input','output','cached'] as const).map((k,i) =>
    `<span class="mu-value"><small>${['输入','输出','缓存读取'][i]}</small>${fmtNum(t[k])}</span>`).join('');
}

function amounts(t: Totals) {
  return `data-total="${t.total}" data-input="${t.input}" data-output="${t.output}" data-cached="${t.cached}"`;
}

function tokenTotal(t: Totals, client?: Report['clients'][number]) {
  let comparison = '';
  if (client && client.rows.length > 1) {
    const pct = t.total / client.tokens.total * 100;
    const value = pct < .1 ? '&lt;0.1' : pct > 99.9 ? '&gt;99.9' : +pct.toFixed(1);
    comparison = `<small>占 ${esc(clientName(client.provider))} 用量 ${value}%</small>`;
  }
  return `<span class="mu-total"><b>${fmtNum(t.total)}<span> Token</span></b>${comparison}</span>`;
}

interface UsageOptions {
  expanded?: ReadonlySet<string>;
  selected?: UsageSelection | null;
  single?: boolean;
}

function clientHtml(client: Report['clients'][number], index: number, options: UsageOptions) {
  const { provider, tokens, rows, covered } = client;
  if (!rows.length) return '';
  const { single, selected, expanded } = options;
  const name = clientName(provider);
  const open = single || expanded?.has(provider) === true;
  const active = selected?.provider === provider;
  const list = open ? rows.map(r => {
    const tag = single ? 'div' : 'button';
    const pressed = single ? '' : ` type="button" aria-pressed="${active && selected.name === r.name}"`;
    return `<${tag} class="mu-row"${pressed} data-usage-provider="${esc(provider)}" data-usage-model="${esc(r.name)}" ${amounts(r)} data-sessions="${r.sessions.size}">
      <span class="mu-name"><strong>${esc(r.name)}</strong>${r.estimated ? '<em>估算</em>' : ''}
        ${single ? '' : `<small>${r.sessions.size} 个会话</small>`}</span>
      ${tokenTotal(r, single ? undefined : client)}${parts(r)}</${tag}>`;
  }).join('') : '';
  if (single) return list;
  const id = 'mu-models-' + index;
  return `<div class="mu-client">
    <button class="mu-row mu-client-head" type="button" data-usage-client="${esc(provider)}" aria-expanded="${open}"
      aria-controls="${id}" ${amounts(tokens)} data-sessions="${covered}" data-models="${rows.length}">
      <span class="mu-client-name">${icon('chevron', 16)}<span><strong>${esc(name)}</strong>
        <small>${rows.length} 个模型 · ${fmtNum(covered)} 个会话</small></span></span>
      ${tokenTotal(tokens)}${parts(tokens)}
    </button>
    <div id="${id}" class="mu-models" role="group" aria-label="${esc(name)} 的模型"${open ? '' : ' hidden'}>${list}</div>
  </div>`;
}

export function usageHtml(report: Report, options: UsageOptions = {}): string {
  const { clients, rows, tokens, covered, sessions, pending, failed, unsupported, partial } = report;
  const { single } = options;
  const notes = [
    pending && `统计中 ${sessions - pending} / ${sessions}`,
    failed && `${failed} 个会话读取失败`,
    unsupported && `${unsupported} 个会话所在机器需更新 AIOmne 服务`,
    partial && `${partial} 个会话记录不完整`,
  ].filter(Boolean).join(' · ');
  const headline = rows.length ? `<div class="mu-summary">
    <span>累计 <b title="${fmtNum(tokens.total)}">${fmtCompact(tokens.total)}</b> Token</span>
    <small>${single ? '' : `${clients.length} 个客户端 · `}${rows.length} 个模型${single ? '' : ` · ${covered} / ${sessions} 个会话有用量记录`}</small></div>` : '';
  const list = clients.map((client, index) => clientHtml(client, index, options)).join('');
  const emptyText = !sessions ? '当前筛选下没有会话' : '暂无可用的模型用量记录';
  const help = single ? '' : '展开客户端查看模型，点击模型筛选下方列表。';
  return `${quotaHtml(report.limits)}${headline}
    ${notes ? `<div class="mu-note" role="status">${notes}</div>` : ''}
    ${rows.length ? `<div class="mu-table"><div class="mu-labels"><span>${single ? '模型' : '客户端 / 模型'}</span><span>总 Token</span><span>输入</span><span>输出</span><span>缓存读取</span></div>
      ${list}${!single ? `<div class="mu-sum"><b>合计</b><b>${fmtNum(tokens.total)}</b>${parts(tokens)}</div>` : ''}</div>
      <div class="mu-foot">${help}输入不含缓存读取。${rows.some(r => r.estimated) ? '估算按会话模型归类。' : ''}</div>` :
      (!report.limits.length && !pending && !failed && !unsupported ? `<div class="mu-empty">${emptyText}</div>` : '')}`;
}
