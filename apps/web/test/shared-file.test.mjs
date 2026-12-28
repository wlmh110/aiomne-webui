// node --import tsx --test apps/web/test/shared-file.test.mjs
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import test from 'node:test';
import { deriveE2eKey, open, seal } from '@aiomne/protocol/crypto';
import { acceptLink } from '../src/link-client.ts';

const random = n => randomBytes(n).toString('base64url');
const ref = random(16), version = random(32);
const attachment = { ref, name: '项目.zip', href: './项目.zip' };
const chunk = 384 * 1024;
const file = { ref, name: attachment.name, size: chunk + 2, mtimeMs: 1234.5, offset: 0, data: '', version };

// In-memory owner response and untrusted relay. No real links, sockets or files.
async function fixture(t, permission = 'read') {
  const id = random(16), secret = random(32), key = await deriveE2eKey(secret);
  const box = await seal(key, { kind: 'share.v1', linkId: id, title: 'sample' });
  const location = new URL('https://web.example.org/#share/' + id + '.' + secret);
  const history = { replaceState(_, __, url) { location.href = new URL(url, location.href).href; } };
  const requests = [];
  let reply, socket;
  class Socket {
    static OPEN = 1;
    readyState = 1;
    constructor() {
      socket = this;
      queueMicrotask(() => this.onopen());
    }
    deliver(frame) { this.onmessage({ data: JSON.stringify(frame) }); }
    send(wire) {
      const frame = JSON.parse(wire);
      if (frame.type === 'link.open') return this.deliver({
        type: 'link.ready', id, kind: 'share', permission, ticket: random(32), expiresAt: Date.now() + 60000, box,
      });
      assert.deepEqual(Object.keys(frame).sort(), ['body', 'id', 'op', 'type']);
      for (const value of [ref, version, attachment.name, secret]) assert.ok(!wire.includes(value));
      void open(key, frame.body).then(async request => {
        assert.equal(request.nonce, frame.id);
        assert.equal(request.linkId, id);
        assert.equal(request.op, frame.op);
        const { nonce, linkId, ...args } = request;
        requests.push(args);
        const data = await seal(key, { nonce, linkId, ...reply });
        this.deliver({ type: 'result', ok: true, data, id: nonce });
      });
    }
    close() { this.readyState = 3; }
  }
  for (const [name, value] of Object.entries({ location, history, window: { setTimeout }, WebSocket: Socket })) {
    const previous = Object.getOwnPropertyDescriptor(globalThis, name);
    Object.defineProperty(globalThis, name, { configurable: true, value });
    t.after(() => previous ? Object.defineProperty(globalThis, name, previous) : Reflect.deleteProperty(globalThis, name));
  }
  const { guest } = await acceptLink();
  t.after(() => guest.close());
  return { guest, requests, socket, respond(data) { reply = data; } };
}

for (const permission of ['read', 'write']) {
  test(permission + ' guest can stat and read encrypted project attachments without disclosing a path to the relay', async t => {
    const { guest, requests, respond } = await fixture(t, permission);
    respond({ running: false, canSend: permission === 'write',
      messages: [{ role: 'assistant', text: '附件', files: [attachment] }] });
    assert.deepEqual((await guest.read()).messages[0].files, [attachment]);
    respond({ file });
    assert.deepEqual(await guest.file(ref, 0, 0), file);
    const data = randomBytes(chunk).toString('base64');
    respond({ file: { ...file, data } });
    assert.equal((await guest.file(ref, 0, chunk, version)).data, data);
    respond({ file: { ...file, offset: chunk, data: 'YWI=' } });
    assert.equal((await guest.file(ref, chunk, 2, version)).data, 'YWI=');
    assert.deepEqual(requests, [
      { op: 'share.read' }, { op: 'share.file', ref, offset: 0, len: 0 },
      { op: 'share.file', ref, offset: 0, len: chunk, version },
      { op: 'share.file', ref, offset: chunk, len: 2, version },
    ]);
  });
}

test('stat and chunk arguments are bounded and the encrypted answer must match the request and version', async t => {
  const { guest, respond, requests, socket } = await fixture(t);
  for (const args of [
    ['./file', 0, 0], [ref, 1, 0], [ref, -1, 1, version], [ref, 0, -1, version],
    [ref, 0, 0, version], [ref, 0, 1], [ref, 0, chunk + 1, version], [ref, 0, 1, 'abc'],
  ]) await assert.rejects(guest.file(...args), { code: 'unavailable' });
  assert.equal(requests.length, 0);
  for (const code of ['changed', 'tooLarge', 'unavailable']) {
    respond({ fileError: code });
    await assert.rejects(guest.file(ref, 0, 0), { code });
  }
  for (const patch of [{ ref: random(16) }, { offset: 1 }, { size: -1 }, { mtimeMs: '1' }, { name: '../x' },
    { version: 'bad' }, { data: 'YQ==' }]) {
    respond({ file: { ...file, ...patch } });
    await assert.rejects(guest.file(ref, 0, 0), { code: 'unavailable' });
  }
  respond({ file: { ...file, data: 'YQ==', version: random(32) } });
  await assert.rejects(guest.file(ref, 0, 1, version), { code: 'changed' });
  for (const data of ['', 'YQ==', 'YWJj', '$%%%']) {
    respond({ file: { ...file, data } });
    await assert.rejects(guest.file(ref, 0, 2, version), { code: 'unavailable' });
  }
  for (const patch of [{ nonce: random(16) }, { linkId: random(16) }]) {
    respond({ file, ...patch });
    await assert.rejects(guest.file(ref, 0, 0));
  }
  socket.deliver({ type: 'link.status', state: 'revoked' });
  await assert.rejects(guest.file(ref, 0, 0));
  assert.equal(socket.readyState, 3);
});
