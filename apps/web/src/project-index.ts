import { normalizeProjectCwd, type AiSessionSummary } from '@aiomne/protocol';

export type ProjectSession = AiSessionSummary & {
  machineId?: string;
  machine?: string;
};
export type ProjectStatus = ProjectSession['status'] | 'stopped';
export type ProjectFilter = 'all' | ProjectStatus | 'pending';
/** Only the visible screen polls. Keep list and dashboard transitions close
 * to the open conversation even for turns started in a different client. */
export const SESSION_POLL_MS = 6_000;
type ProjectLocation = Pick<ProjectSession, 'cwd' | 'machineId'>;

/** A web-created DSH chat may never appear in the desktop app's own index. */
export function isWebDshSession(session: ProjectSession): boolean {
  return session.provider === 'dsh' && session.kind !== 'subagent' && session.createdByAiomne === true;
}

export function isClientOrWebSession(session: ProjectSession): boolean {
  return isWebDshSession(session) || (session.origin !== 'headless' && session.origin !== 'unlisted');
}

export interface ProjectGroup<T extends ProjectSession = ProjectSession> {
  key: string;
  name: string;
  cwd: string;
  machineId: string;
  machine: string;
  providers: string[];
  updatedAt: number;
  total: number;
  active: number;
  done: number;
  idle: number;
  stopped: number;
  /** Sessions with outstanding work, counted once regardless of message/question totals. */
  pending: number;
  queued: number;
  pendingQuestions: number;
  pendingApprovals: number;
  sessions: T[];
}

export function projectStatus(session: Pick<ProjectSession, 'status' | 'activeTurnId' | 'lastTurnStatus'>): ProjectStatus {
  if (session.status === 'active' || session.activeTurnId) return 'active';
  switch (session.lastTurnStatus) {
    case 'completed': return 'done';
    case 'failed':
    case 'interrupted': return 'stopped';
    case undefined: return session.status; // Older agents only report the broad session status.
    default: return 'idle'; // Unknown or stale inProgress is not evidence of completion.
  }
}

export function sessionStatusLabel(status: ProjectStatus, lastTurnStatus?: ProjectSession['lastTurnStatus']): string {
  if (status === 'stopped') return lastTurnStatus === 'failed' ? '失败' : '已中断';
  return { active: '运行中', done: '已完成', idle: '空闲' }[status];
}

function isPending(session: ProjectSession): boolean {
  return (session.pendingApprovals ?? 0) > 0 || (session.pendingQuestions ?? 0) > 0 ||
    session.waitingForWriter === true || session.queued > 0;
}

// Infer path syntax from the remote cwd, regardless of the browser's OS.
function projectLocation(session: ProjectLocation, selectedMachineId?: string | null) {
  const machineId = session.machineId || selectedMachineId || '';
  const path = normalizeProjectCwd(session.cwd || '');
  const cwd = path.cwd;
  const key = JSON.stringify([machineId, path.key]);
  const name = path.name || '未指定项目';
  return { key, name, cwd, machineId };
}

export function projectKey(session: ProjectLocation, selectedMachineId?: string | null): string {
  return projectLocation(session, selectedMachineId).key;
}

function compare(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

/** Legacy agents may report a sidebar touch or a file write as updatedAt. */
export function sessionActivityAt(session: ProjectSession): number {
  if (projectStatus(session) !== 'active' && session.lastTurnEndedAt) return session.lastTurnEndedAt;
  return session.updatedAt || session.createdAt || 0;
}

export function compareSessionActivity(a: ProjectSession, b: ProjectSession): number {
  return sessionActivityAt(b) - sessionActivityAt(a) || (b.createdAt || 0) - (a.createdAt || 0) ||
    compare(a.provider, b.provider) || compare(a.id, b.id) || compare(a.machineId || '', b.machineId || '');
}

/** The caller controls visibility. Each supplied session belongs to exactly one project and status. */
export function buildProjects<T extends ProjectSession>(
  sessions: readonly T[], selectedMachineId?: string | null,
): ProjectGroup<T>[] {
  const projects = new Map<string, ProjectGroup<T>>();
  // Use the most recent spelling of a path, even when providers disagree on casing.
  const recent = [...sessions].sort(compareSessionActivity);
  for (const session of recent) {
    const location = projectLocation(session, selectedMachineId);
    let project = projects.get(location.key);
    if (!project) {
      project = {
        ...location, name: session.projectName || location.name, machine: '', providers: [], updatedAt: sessionActivityAt(session),
        total: 0, active: 0, done: 0, idle: 0, stopped: 0, pending: 0, queued: 0, pendingQuestions: 0, pendingApprovals: 0, sessions: [],
      };
      projects.set(location.key, project);
    }
    project.machine ||= session.machine || '';
    if (!project.providers.includes(session.provider)) project.providers.push(session.provider);
    project.total++;
    project[projectStatus(session)]++;
    if (isPending(session)) project.pending++;
    project.queued += session.queued ?? 0;
    project.pendingQuestions += session.pendingQuestions ?? 0;
    project.pendingApprovals += session.pendingApprovals ?? 0;
    project.sessions.push(session);
  }
  for (const project of projects.values()) {
    project.providers.sort();
    project.sessions.sort((a, b) => Number(!!b.pendingApprovals) - Number(!!a.pendingApprovals) ||
      Number(projectStatus(b) === 'active') - Number(projectStatus(a) === 'active'));
  }
  return [...projects.values()].sort((a, b) =>
    Number(!!b.pendingApprovals) - Number(!!a.pendingApprovals) ||
    Number(b.active > 0) - Number(a.active > 0) || b.updatedAt - a.updatedAt || compare(a.key, b.key));
}

export function filterProjects<T extends ProjectSession>(
  projects: readonly ProjectGroup<T>[], query: string,
): ProjectGroup<T>[] {
  const term = query.trim().toLowerCase().replaceAll('\\', '/');
  return projects.filter(({ name, cwd, machine }) =>
    [name, cwd, machine].some(value => value.toLowerCase().replaceAll('\\', '/').includes(term)));
}

export function filterProjectSessions<T extends ProjectSession>(project: ProjectGroup<T>, status: ProjectFilter): T[] {
  if (status === 'all') return project.sessions;
  if (status === 'pending') return project.sessions.filter(isPending);
  return project.sessions.filter(s => projectStatus(s) === status);
}
