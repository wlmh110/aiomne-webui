import assert from 'node:assert/strict';
import test from 'node:test';
import { createHash, randomBytes } from 'node:crypto';
import { deriveE2eKey, open, seal } from '@aiomne/protocol/crypto';
import { acceptLink, createLinkManager, pairingFragment } from '../src/link-client.ts';

const random = n => randomBytes(n).toString('base64url');
function browser(t, onOpen) {
  const before = new Map();
  const frameLog = [];
  const location = new URL('https://web.example.org/app/');
  const history = { replaceState(_, __, url) { location.href = new URL(url, location.href).href; } };
  class Socket {
    static OPEN = 1;
    readyState = 1;
    constructor(url) {
      this.url = url;
      queueMicrotask(() => this.onopen());
    }
    send(raw) {
      const frame = JSON.parse(raw);
      frameLog.push(frame);
      this.onmessage({ data: JSON.stringify(onOpen(frame, this.url)) });
    }
    close() { this.readyState = 3; }
  }
  for (const [name, value] of Object.entries({ WebSocket: Socket, location, history, confirm: () => true, window: { setTimeout } })) {
    before.set(name, Object.getOwnPropertyDescriptor(globalThis, name));
    Object.defineProperty(globalThis, name, { value, configurable: true });
  }
  t.after(() => {
    for (const [name, desc] of before) {
      if (desc) Object.defineProperty(globalThis, name, desc);
      else delete globalThis[name];
    }
  });
  return { frameLog, location };
}

test('desktop invitation pairs with non-exportable keys, strips the secret and binds only the public SPKI', async t => {
  const id = random(16), invite = random(32), secret = random(32);
  const box = await seal(await deriveE2eKey(invite), { kind: 'device.v2', linkId: id, secret });
  const { frameLog, location } = browser(t, (_, url) => {
    assert.equal(url, 'wss://hub.example.org/ws');
    assert.equal(location.href.includes(invite), false);
    return { type: 'link.ready', kind: 'pair', id, permission: 'read', expiresAt: Date.now() + 600000, box };
  });
  const link = 'https://hub.example.org/#connect/' + id + '.' + invite;
  location.hash = pairingFragment(link);
  const { creds } = await acceptLink();
  const { publicKey } = frameLog[0];
  const proof = createHash('sha256').update('aiomne.claim.v1/' + id + '/' + invite).digest('base64url');
  assert.deepEqual(frameLog, [{ type: 'link.open', id, kind: 'pair', proof, publicKey }]);
  assert.deepEqual(Object.keys(creds).sort(), ['device', 'url']);
  assert.deepEqual(Object.keys(creds.device).sort(), ['id', 'key', 'privateKey']);
  assert.equal(creds.device.id, id);
  const { privateKey, key } = structuredClone(creds.device);
  assert.equal(privateKey.extractable, false);
  assert.equal(key.extractable, false);
  assert.equal(await open(key, await seal(await deriveE2eKey(secret), 'hello')), 'hello');
  const publicCryptoKey = await crypto.subtle.importKey('spki', Buffer.from(publicKey, 'base64url'),
    { name: 'ECDSA', namedCurve: 'P-256' }, false, ['verify']);
  const alg = { name: 'ECDSA', hash: 'SHA-256' };
  const bytes = Buffer.from('example');
  assert.equal(await crypto.subtle.verify(alg, publicCryptoKey, await crypto.subtle.sign(alg, privateKey, bytes), bytes), true);
});

test('legacy connections, insecure hosts, guest links and invalid boxes cannot sign in as a device', async t => {
  const id = random(16), secret = random(32);
  const box = await seal(await deriveE2eKey(secret), { kind: 'device.v1', linkId: id, token: 'test', room: 'example', e2e: 'test' });
  const { location, frameLog } = browser(t, () =>
    ({ type: 'link.ready', kind: 'pair', id, permission: 'read', expiresAt: Date.now() + 600000, box }));
  const hash = '#connect/' + id + '.' + secret;
  assert.throws(() => pairingFragment('aiomne://test.invalid?token=test'));
  assert.throws(() => pairingFragment('http://test.invalid/' + hash));
  assert.throws(() => pairingFragment(hash.replace('connect', 'share')));
  location.hash = hash;
  await assert.rejects(acceptLink(() => { throw new Error('storage disabled'); }), /storage disabled/);
  assert.equal(frameLog.length, 0);
  location.hash = hash;
  await assert.rejects(acceptLink());
  assert.equal(frameLog.length, 1);
});

test('WebUI creates only per-session guest links and protects owner grants using the device key', async t => {
  browser(t, () => { throw new Error('unexpected network'); });
  const key = await deriveE2eKey(random(32));
  let stored;
  const client = {
    encrypted: true,
    async call(to, op, args) {
      assert.equal(to, 'hub');
      if (op === 'hub.ping') return { at: Date.now() };
      if (op === 'hub.link.create') { stored = args; return args; }
      if (op === 'hub.link.list') return [stored];
      if (op === 'hub.link.update') { Object.assign(stored, args); return; }
      throw new Error('unexpected op');
    },
  };
  const id = random(16);
  const manager = createLinkManager(client, { url: 'wss://hub.example.org', device: { id, key } });
  assert.equal(manager.deviceLabel, id.slice(0, 6));
  await assert.rejects(manager.create(undefined, 10, 'read'));
  const session = { agentId: 'a', provider: 'codex', sessionId: 'chat', title: 'example', canWrite: true };
  const { url } = await manager.create(session, 20, 'read');
  assert.equal(stored.kind, 'share');
  const grant = await open(key, stored.grant);
  assert.equal(grant.sessionId, 'chat');
  assert.equal(grant.permission, 'read');
  assert.equal(url.includes('#share/' + stored.id + '.' + grant.secret), true);
  assert.deepEqual(await open(await deriveE2eKey(grant.secret), stored.box),
    { kind: 'share.v1', linkId: stored.id, title: 'example' });
  assert.equal((await manager.list())[0].title, 'example');
  await manager.update(stored.id, { permission: 'write', minutes: 40 });
  assert.equal((await open(key, stored.grant)).permission, 'write');
  Object.assign(stored, { permission: 'read', canWrite: false, writeLimited: true });
  assert.equal((await manager.list())[0].writeLimited, true);
  await manager.update(stored.id, { permission: 'read' });
  assert.equal((await open(key, stored.grant)).permission, 'read');
});
