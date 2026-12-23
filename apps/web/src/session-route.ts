import type { AiSessionsData } from '@aiomne/protocol';

export interface SessionLink {
  provider: string;
  id: string;
  /** Absent on bookmarks created before links included the machine. */
  machineId?: string;
}

interface Route {
  section: 'projects' | 'ai' | 'machines';
  session?: SessionLink;
  usage?: boolean;
}

export function sessionHash(provider: string, id: string, machineId: string): string {
  return '#ai/' + [provider, id, machineId].map(encodeURIComponent).join('/');
}

export function parseHashRoute(hash: string): Route | null {
  try {
    const [section, provider, id, machineId] = hash.replace(/^#/, '').trim().split('/').map(decodeURIComponent);
    if (section === 'machines' || section === 'projects') return { section };
    if (section === 'usage') return { section: 'projects', usage: true };
    if (section === 'ai') return provider && id
      ? { section, session: { provider, id, machineId: machineId || undefined } }
      : { section };
  } catch { /* Malformed URL escape. */ }
  return null;
}

/** Old URLs have no owner. Search the indexes, never request a transcript to guess its machine. */
export async function locateSession(
  { provider, id }: SessionLink,
  machines: string[],
  query: (machine: string, args: { provider: string; query: string; limit: number; deferProviders: true }) => Promise<AiSessionsData>,
): Promise<{ matches: string[]; incomplete: boolean }> {
  const results = await Promise.all(machines.map(async machine => {
    try {
      const page = await query(machine, { provider, query: id, limit: 50, deferProviders: true });
      if (page.sessions.some(s => s.provider === provider && s.id === id)) return true;
      // An ID may also occur in another session's title or path.
      return page.total > page.sessions.length ? undefined : false;
    } catch {
      return undefined;
    }
  }));
  return { matches: machines.filter((_, i) => results[i]), incomplete: results.includes(undefined) };
}
