import type { DeviceIdentity, FleetClient } from '@aiomne/client';
import { deriveE2eKey, open, seal, type Sealed } from '@aiomne/protocol/crypto';

type Permission = 'read' | 'write';
export type DeviceConnection = { url: string; device: DeviceIdentity };
export type ShareTarget = { agentId: string; provider: string; sessionId: string; title: string; canWrite: boolean };
export type LinkRecord = {
  id: string; kind: 'share'; title: string; createdAt: number; expiresAt: number;
  usedAt?: number; revokedAt?: number; permission: Permission; canWrite: boolean; writeLimited?: boolean;
};
export type LinkManagerApi = {
  readonly deviceLabel: string;
  list(): Promise<LinkRecord[]>;
  create(target: ShareTarget, minutes: number, permission: Permission): Promise<{ url: string; record: LinkRecord }>;
  update(id: string, changes: { minutes?: number; permission?: Permission }): Promise<void>;
  revoke(id: string): Promise<void>;
};
export type GuestStatus = {
  permission: Permission; expiresAt: number; title: string; state: 'online' | 'reconnecting' | 'expired' | 'revoked';
};
export type GuestPage = {
  messages: Array<{ role: 'user' | 'assistant'; text: string; ts?: number; key?: string }>;
  before?: number; running: boolean; canSend: boolean;
};
export type GuestClient = {
  status: GuestStatus; onStatus: (s: GuestStatus) => void;
  read(before?: number): Promise<GuestPage>; send(text: string): Promise<void>; close(): void;
};

type StoredLink = Omit<LinkRecord, 'title'> & { label: Sealed; grant?: Sealed };
const encode = (bytes: Uint8Array) => btoa(String.fromCharCode(...bytes)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
const random = (size: number) => encode(crypto.getRandomValues(new Uint8Array(size)));
async function proofOf(id: string, secret: string) {
  const data = new TextEncoder().encode('aiomne.claim.v1/' + id + '/' + secret);
  return encode(new Uint8Array(await crypto.subtle.digest('SHA-256', data)));
}

function hubUrl(base: string) {
  const url = new URL(base.replace(/^http/, 'ws'));
  const local = ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname);
  if ((url.protocol !== 'wss:' && !(url.protocol === 'ws:' && local)) || url.username || url.password || url.search || url.hash)
    throw new Error('请通过 HTTPS 连接服务器后生成链接。');
  return url.href.replace(/\/$/, '');
}

export function createLinkManager(client: FleetClient, creds: DeviceConnection): LinkManagerApi {
  const owner = creds.device.key;
  const call = <T>(op: string, args = {}) => client.call<T>('hub', 'hub.link.' + op, args, 12000);
  const deadline = async (minutes: number) => {
    if (!Number.isInteger(minutes) || minutes < 1 || minutes > 10080) throw new Error('有效期须为 1 至 10080 分钟。');
    const { at } = await client.call<{ at: number }>('hub', 'hub.ping', {}, 8000);
    return at + minutes * 60000;
  };
  const toRecord = async ({ label, grant: _, ...row }: StoredLink): Promise<LinkRecord> => {
    let title = '加密会话';
    try {
      const info = await open(owner, label) as { id: string; title: string };
      if (info.id === row.id) title = info.title;
    } catch { /* Revocation must still work after key rotation. */ }
    return { ...row, title };
  };
  return {
    deviceLabel: creds.device.id.slice(0, 6),
    async list() { return Promise.all((await call<StoredLink[]>('list')).map(toRecord)); },
    async create(target, minutes, permission) {
      if (!crypto.subtle) throw new Error('请使用 HTTPS 打开网页。');
      if (!client.encrypted) throw new Error('会话分享需要启用端到端加密。');
      if (!target?.sessionId || !target.agentId || !target.provider) throw new Error('请先打开要分享的会话。');
      if (!target.canWrite && permission === 'write') throw new Error('此会话仅支持只读分享。');
      const hub = hubUrl(creds.url);
      const origin = hubUrl(location.origin);
      const id = random(16), secret = random(32);
      const title = target.title.slice(0, 500);
      const [guest, proof, expiresAt] = await Promise.all([deriveE2eKey(secret), proofOf(id, secret), deadline(minutes)]);
      const label = await seal(owner, { id, title });
      const box = await seal(guest, { kind: 'share.v1', linkId: id, title });
      const grant = await seal(owner, {
        kind: 'session.v1', linkId: id, agentId: target.agentId, provider: target.provider,
        sessionId: target.sessionId, secret, permission, expiresAt,
      });
      const row = await call<StoredLink>('create', { id, kind: 'share', proof, label, box, expiresAt, grant,
        agentId: target.agentId, canWrite: target.canWrite, permission });
      const frag = '#share/' + id + '.' + secret;
      const url = location.origin + location.pathname + frag + (hub === origin ? '' : '/' + encodeURIComponent(hub));
      return { url, record: await toRecord(row) };
    },
    async update(id, changes) {
      const row = (await call<StoredLink[]>('list')).find(item => item.id === id);
      if (!row?.grant) throw new Error('分享已失效。');
      const grant = await open(owner, row.grant) as Record<string, unknown>;
      if (grant.linkId !== id || grant.kind !== 'session.v1') throw new Error('无法验证原会话。');
      const permission = changes.permission ?? row.permission;
      const expiresAt = changes.minutes === undefined ? row.expiresAt : await deadline(changes.minutes);
      await call('update', { id, permission, expiresAt, grant: await seal(owner, { ...grant, permission, expiresAt }) });
    },
    async revoke(id) { await call('revoke', { id }); },
  };
}

type Ticket = { id: string; hub: string; secret: string; title: string; ticket: string; expiresAt: number };
type Ready = { type: 'link.ready'; id: string; kind: 'pair' | 'share'; permission: Permission; expiresAt: number; box?: Sealed; ticket?: string };
const storageKey = (id: string) => 'aiomne.guest.' + id;
const invalid = '链接已使用、已过期或已撤销。请向分享者索取新链接。';
const network = '暂时无法连接服务器，请检查网络后重试。';
export const isLinkRoute = () => /^#(?:connect|share|shared)\//.test(location.hash);
class LinkEnded extends Error {
  readonly code: number;
  constructor(code: number) { super(invalid); this.code = code; }
}

function handshake(hub: string, id: string, kind: 'pair' | 'share', auth: { proof: string; publicKey?: string } | { ticket: string }) {
  return new Promise<{ ws: WebSocket; ready: Ready }>((resolve, reject) => {
    const ws = new WebSocket(hub + '/ws');
    const timer = window.setTimeout(() => { reject(new Error(network)); ws.close(); }, 12000);
    ws.onopen = () => ws.send(JSON.stringify({ type: 'link.open', id, kind, ...auth }));
    ws.onclose = event => {
      clearTimeout(timer);
      reject([4100, 4101].includes(event.code) ? new LinkEnded(event.code) : new Error(network));
    };
    ws.onmessage = event => {
      clearTimeout(timer);
      try {
        const ready = JSON.parse(event.data) as Ready;
        if (ready.type === 'link.ready' && ready.kind === kind && ready.id === id &&
            Number.isSafeInteger(ready.expiresAt) && ['read', 'write'].includes(ready.permission)) {
          ws.onmessage = null;
          resolve({ ws, ready });
          return;
        }
      } catch { /* unknown endpoint */ }
      ws.close();
      reject(new Error(invalid));
    };
  });
}

const linkPattern = /^#(connect|share)\/([\w-]{22})\.([\w-]{43})(?:\/(.+))?$/;

/** Pasting uses only the pairing fragment. Never navigate to a supplied page. */
export function pairingFragment(input: string): string {
  const url = new URL(input.trim(), location.href);
  const match = linkPattern.exec(url.hash);
  if (!match || match[1] !== 'connect' || url.search || url.username || url.password ||
      !/^https?:$/.test(url.protocol)) throw new Error('请粘贴本地客户端生成的设备配对链接。');
  if (match[4] || url.origin === location.origin) return url.hash;
  return url.hash + '/' + encodeURIComponent(hubUrl(url.origin));
}

type PairingCheck = (privateKey: CryptoKey, key: CryptoKey) => Promise<void>;
export async function acceptLink(checkStorage?: PairingCheck, hash = location.hash): Promise<{ creds: DeviceConnection } | { guest: GuestClient }> {
  const match = linkPattern.exec(hash);
  const restore = /^#shared\/([\w-]{22})$/.exec(hash);
  const id = (match?.[2] || restore?.[1]) ?? '';
  const pair = match?.[1] === 'connect';
  const path = location.pathname;
  history.replaceState(null, '', path + (!pair && id ? '#shared/' + id : '#connect/invalid'));
  if (!crypto.subtle) throw new Error('请通过 HTTPS 打开此链接。');
  if (!id) throw new Error(invalid);
  let saved: Ticket | undefined;
  if (restore) {
    try { saved = JSON.parse(sessionStorage.getItem(storageKey(id)) || 'null'); } catch { /* unavailable */ }
    if (!saved || saved.id !== id) throw new Error(invalid);
  }
  const hub = hubUrl(saved?.hub || (match?.[4] ? decodeURIComponent(match[4]) : location.origin));
  if (!saved && hub !== hubUrl(location.origin) && !confirm('此链接将连接其他服务器 ' + hub + '，请确认来源可信。'))
    throw new Error('已取消连接。');
  const secret = saved?.secret || match![3]!;
  const key = await deriveE2eKey(secret);
  const identity = pair ? await crypto.subtle.generateKey(
    { name: 'ECDSA', namedCurve: 'P-256' }, false, ['sign', 'verify'],
  ) : undefined;
  if (identity) await checkStorage?.(identity.privateKey, key);
  const publicKey = identity && encode(new Uint8Array(await crypto.subtle.exportKey('spki', identity.publicKey)));
  const auth = saved ? { ticket: saved.ticket } : { proof: await proofOf(id, secret), publicKey };
  const { ws, ready } = await handshake(hub, id, pair ? 'pair' : 'share', auth).catch(error => {
    if (error instanceof LinkEnded && pair) throw new Error('配对链接已使用、过期或撤销。请在本地客户端重新生成。');
    if (error instanceof LinkEnded && saved) try { sessionStorage.removeItem(storageKey(id)); } catch { /* unavailable */ }
    throw error;
  });
  try {
    if (!saved) {
      if (!ready.box) throw new Error(invalid);
      const box = await open(key, ready.box) as { kind: string; linkId: string; title: string; secret: string };
      if (box.linkId !== id) throw new Error(invalid);
      if (pair) {
        ws.close();
        if (!identity || box.kind !== 'device.v2' || typeof box.secret !== 'string' || !/^[\w-]{43}$/.test(box.secret) ||
            Object.keys(box).some(k => !['kind', 'linkId', 'secret'].includes(k))) throw new Error(invalid);
        return { creds: { url: hub, device: { id, privateKey: identity.privateKey, key: await deriveE2eKey(box.secret) } } };
      }
      if (box.kind !== 'share.v1' || !ready.ticket) throw new Error(invalid);
      saved = { id, secret, hub, title: box.title, ticket: ready.ticket, expiresAt: ready.expiresAt };
    }
    return { guest: new SharedSession(saved, key, ws, ready) };
  } catch {
    ws.close();
    throw new Error(invalid);
  }
}

class SharedSession implements GuestClient {
  status: GuestStatus;
  private access: Ticket;
  private key: CryptoKey;
  onStatus = (_status: GuestStatus) => {};
  private socket?: WebSocket;
  private stopped = false;
  private retry?: number;
  private pending = new Map<string, { resolve: (data: Sealed) => void; reject: (err: Error) => void }>();

  constructor(access: Ticket, key: CryptoKey, ws: WebSocket, ready: Ready) {
    this.access = access;
    this.key = key;
    this.status = { title: access.title, state: 'online', expiresAt: ready.expiresAt, permission: ready.permission };
    this.bind(ws, ready);
  }

  private update(state: GuestStatus['state'], patch?: Pick<Ready, 'expiresAt' | 'permission'>) {
    if (this.stopped) return;
    this.status = { ...this.status, state, expiresAt: patch?.expiresAt ?? this.status.expiresAt,
      permission: patch?.permission ?? this.status.permission };
    if (state === 'online') {
      this.access.expiresAt = this.status.expiresAt;
      try { sessionStorage.setItem(storageKey(this.access.id), JSON.stringify(this.access)); } catch { /* no refresh */ }
    }
    this.onStatus(this.status);
    if (state === 'revoked' || state === 'expired') this.close();
  }

  private bind(ws: WebSocket, ready: Ready) {
    if (this.stopped) { ws.close(); return; }
    this.socket = ws;
    ws.onmessage = event => {
      if (this.socket !== ws || this.stopped) return;
      const frame = JSON.parse(event.data);
      if (frame.type === 'link.status') {
        if (frame.state === 'online') this.update('online', frame);
        else this.update(frame.state === 'expired' ? 'expired' : 'revoked');
      } else if (frame.type === 'result') {
        const pending = this.pending.get(frame.id);
        if (!pending) return;
        if (frame.ok) pending.resolve(frame.data);
        else pending.reject(new Error(frame.error));
      }
    };
    ws.onclose = event => {
      if (this.socket !== ws || this.stopped) return;
      this.socket = undefined;
      this.disconnect();
      this.reconnect(event.code);
    };
    this.update('online', ready);
    if (ws.readyState !== WebSocket.OPEN) { this.socket = undefined; this.reconnect(); }
  }

  private reconnect(code?: number) {
    if (this.stopped) return;
    if (code === 4101 || this.status.expiresAt <= Date.now()) return this.update('expired');
    if (code === 4100) return this.update('revoked');
    this.update('reconnecting');
    const { id, hub, ticket } = this.access;
    this.retry = window.setTimeout(() => {
      void handshake(hub, id, 'share', { ticket }).then(({ ws, ready }) => this.bind(ws, ready))
        .catch(error => this.reconnect(error instanceof LinkEnded ? error.code : undefined));
    }, 2500);
  }

  private disconnect() {
    for (const pending of this.pending.values()) pending.reject(new Error(network));
    this.pending.clear();
  }

  close() {
    this.stopped = true;
    clearTimeout(this.retry);
    this.disconnect();
    this.socket?.close();
    try { sessionStorage.removeItem(storageKey(this.access.id)); } catch { /* unavailable */ }
  }

  private async request(op: 'share.read' | 'share.send', args: object) {
    const nonce = random(16), linkId = this.access.id;
    const body = await seal(this.key, { linkId, op, nonce, ...args });
    const ws = this.socket;
    if (this.stopped || ws?.readyState !== WebSocket.OPEN || this.status.expiresAt <= Date.now() ||
        (op === 'share.send' && this.status.permission !== 'write')) throw new Error(network);
    let timer: number | undefined;
    try {
      const data = await new Promise<Sealed>((resolve, reject) => {
        timer = window.setTimeout(() => { reject(new Error(network)); ws.close(); }, 48000);
        this.pending.set(nonce, { resolve, reject });
        ws.send(JSON.stringify({ type: 'cmd', id: nonce, op, body }));
      });
      const result = await open(this.key, data) as GuestPage & { linkId: string; nonce: string; sent?: boolean };
      if (this.stopped || result.linkId !== linkId || result.nonce !== nonce || this.status.expiresAt <= Date.now())
        throw new Error(invalid);
      return result;
    } finally { clearTimeout(timer); this.pending.delete(nonce); }
  }
  read(before?: number) { return this.request('share.read', { before }); }
  async send(text: string) {
    if (!(await this.request('share.send', { text })).sent) throw new Error(network);
  }
}
