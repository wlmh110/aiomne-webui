// node --import tsx --test apps/web/test/share-owner.test.mjs
// In-memory agent and relay. No real device, session or file is accessed.
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';
import { build } from 'esbuild';
import { deriveE2eKey, open, seal } from '@aiomne/protocol/crypto';
import { createLinkManager, MAX_EXTRA_FILES } from '../src/link-client.ts';

const random = n => randomBytes(n).toString('base64url');
const target = { agentId: 'original', provider: 'codex', sessionId: 'owner-session', title: 'Demo', canWrite: true };
const a = { id: random(32), name: '机械模型.step', path: '/outside/模型/机械模型.step', group: '模型' };
const b = { id: random(32), name: '验收.pdf', path: '/outside/验收.pdf' };

async function fixture(t) {
  const before = Object.getOwnPropertyDescriptor(globalThis, 'location');
  Object.defineProperty(globalThis, 'location', { configurable: true, value: new URL('https://example.org/app/') });
  t.after(() => before ? Object.defineProperty(globalThis, 'location', before) : Reflect.deleteProperty(globalThis, 'location'));
  const key = await deriveE2eKey(random(32));
  const hub = [], agent = [], stored = {};
  const client = {
    encrypted: true, reply: { files: [a, b] },
    async call(to, op, args) {
      if (to !== 'hub') {
        agent.push({ to, op, args });
        if (this.error) throw this.error;
        return this.reply;
      }
      hub.push({ op, args: structuredClone(args) });
      if (op === 'hub.ping') return { at: Date.now() };
      if (op === 'hub.link.list') return [stored];
      if (op === 'hub.link.create' || op === 'hub.link.update') return Object.assign(stored, args);
      throw new Error('unexpected op');
    },
  };
  const manager = createLinkManager(client, { url: 'wss://example.org', device: { id: random(16), key } });
  return { client, manager, stored, agent, hub, key, grant: () => open(key, stored.grant) };
}

test('owner discovers files on the original session and grants only selected IDs inside the encrypted grant', async t => {
  const { client, manager, hub, agent, grant, stored } = await fixture(t);
  client.reply.files.push(a, { ...b, id: 'bad' }, { ...a, id: random(32), group: 123 }, null);
  assert.deepEqual(await manager.attachments(target), { state: 'ready', selected: [], files: [a, b] });
  const { url } = await manager.create(target, 20, 'read', [a.id]);
  const scope = await grant();
  assert.deepEqual(scope.extraFiles, [a.id]);
  assert.deepEqual(await manager.attachments(stored.id), { state: 'ready', selected: [a.id], files: [a, b] });
  const query = { to: 'original', op: 'ai.shareAttachments', args: { provider: 'codex', id: 'owner-session' } };
  assert.deepEqual(agent, [query, query]);
  const box = await open(await deriveE2eKey(scope.secret), stored.box);
  for (const value of [a.name, b.name, a.id, b.id, '/outside/', target.sessionId]) {
    assert.ok(!JSON.stringify([hub, url, box]).includes(value));
  }
  assert.ok(!JSON.stringify(scope).includes(a.name));
  assert.ok(!JSON.stringify(scope).includes(b.id));
});

test('legacy shares start empty, edits preserve the latest selection and explicit clearing affects this link only', async t => {
  const { manager, stored, grant } = await fixture(t);
  await manager.create(target, 10, 'read');
  assert.equal((await grant()).extraFiles, undefined);
  const { selected } = await manager.attachments(stored.id);
  assert.deepEqual(selected, []);
  await manager.update(stored.id, { extraFiles: [a.id], previousExtraFiles: selected });
  await manager.update(stored.id, { permission: 'write', minutes: 40 });
  const updated = await grant();
  assert.deepEqual(updated.extraFiles, [a.id]);
  assert.equal(updated.permission, 'write');
  assert.equal(updated.expiresAt, stored.expiresAt);
  await assert.rejects(manager.update(stored.id, { extraFiles: [b.id], previousExtraFiles: selected }), /其他页面/);
  assert.deepEqual((await grant()).extraFiles, [a.id]);
  await manager.update(stored.id, { extraFiles: [], previousExtraFiles: [a.id] });
  assert.deepEqual((await grant()).extraFiles, []);
  assert.equal((await grant()).permission, 'write');
});

test('updates bind to the last fetched grant and notify guests of additions and removals without exposing IDs', async t => {
  const { manager, stored, hub } = await fixture(t);
  await manager.create(target, 20, 'read');
  for (const changes of [
    { extraFiles: [a.id], previousExtraFiles: [] },
    { minutes: 30 },
    { permission: 'write' },
    { extraFiles: [b.id], previousExtraFiles: [a.id] },
    { extraFiles: [], previousExtraFiles: [b.id] },
  ]) {
    const before = stored.grant.enc.iv;
    await manager.update(stored.id, changes);
    const { op, args } = hub.at(-1);
    assert.equal(op, 'hub.link.update');
    assert.equal(args.prevGrantIv, before);
    assert.notEqual(args.grant.enc.iv, before);
    if ('extraFiles' in changes) assert.equal(args.attachmentsChanged, true);
    else assert.ok(!('attachmentsChanged' in args));
    for (const value of [a.id, b.id, a.name, b.name, 'extraFiles', 'previousExtraFiles']) {
      assert.ok(!JSON.stringify(args).includes(value));
    }
  }
});

test('unavailable and outdated agents still allow safe time edits and clearing known selections', async t => {
  const { manager, stored, client, grant } = await fixture(t);
  await manager.create(target, 10, 'read', [b.id]);
  for (const code of ['UNKNOWN_OP', 'UNSUPPORTED', 'TIMEOUT']) {
    client.error = Object.assign(new Error(), { code });
    assert.deepEqual(await manager.attachments(stored.id), {
      files: [], selected: [b.id], state: code === 'TIMEOUT' ? 'unavailable' : 'unsupported',
    });
  }
  await manager.update(stored.id, { minutes: 15 });
  assert.deepEqual((await grant()).extraFiles, [b.id]);
  await manager.update(stored.id, { extraFiles: [], previousExtraFiles: [b.id] });
  assert.deepEqual((await grant()).extraFiles, []);
});

test('invalid IDs, duplicates, excess files and mismatched grants never reach an agent or alter a grant', async t => {
  const { client, manager, hub, agent, stored, key, grant } = await fixture(t);
  const maximum = Array.from({ length: MAX_EXTRA_FILES }, () => random(32));
  const invalid = [[a.path], [a.id, a.id], [...maximum, b.id], [null], [a]];
  for (const extraFiles of invalid) await assert.rejects(manager.create(target, 10, 'read', extraFiles), /有效的/);
  assert.equal(hub.length, 0);
  await manager.create(target, 10, 'read', maximum);
  for (const extraFiles of invalid) await assert.rejects(manager.update(stored.id, { extraFiles }), /有效的/);
  assert.deepEqual((await grant()).extraFiles, maximum);
  stored.grant = await seal(key, { ...await grant(), linkId: random(16) });
  await assert.rejects(manager.attachments(stored.id), /无法验证/);
  client.encrypted = false;
  await assert.rejects(manager.attachments(target), /配对/);
  assert.equal(agent.length, 0);
  assert.ok(!hub.some(({ op }) => op === 'hub.link.update'));
});

// Exercise the private picker without a browser. Only inspect its own fixed
// button and checkbox markup. Never interpret any HTML from a file name.
const bundle = await build({
  stdin: {
    contents: readFileSync(new URL('../src/link-manager.ts', import.meta.url), 'utf8') + '\nexport { attachmentPicker };',
    resolveDir: fileURLToPath(new URL('../src/', import.meta.url)), loader: 'ts',
  },
  bundle: true, write: false, format: 'iife', globalName: 'ui', loader: { '.css': 'empty' },
});
const tick = () => new Promise(resolve => setImmediate(resolve));

async function picker(options, editing = false) {
  const count = {}, buttons = {};
  const body = {
    replaceChildren() { this.innerHTML = ''; },
    querySelector(key) {
      if (key.startsWith('.') && !this.innerHTML.includes(key.slice(1))) return null;
      return buttons[key] = {};
    },
    querySelectorAll() {
      return this.inputs = [...this.innerHTML.matchAll(/<input type="checkbox" value="([^"]*)" (checked)?>/g)]
        .map(([, value, checked]) => ({ value, checked: !!checked }));
    },
  };
  const panel = { querySelector: key => key === 'span' ? count : body };
  const form = { querySelector: () => null, insertBefore(el) { el.isConnected = true; } };
  const context = vm.createContext({ TextEncoder, TextDecoder, document: { createElement: () => panel } });
  vm.runInContext(bundle.outputFiles[0].text, context);
  const read = context.ui.attachmentPicker(form, { async attachments() { return options; } }, editing ? 'existing' : target);
  await tick();
  return { panel, body, buttons, count, changes: () => structuredClone(read()) };
}

test('picker starts unchecked, escapes names and allows selecting or resetting explicit directory members', async () => {
  const file = { ...a, group: '<dir>', name: 'A & B.step', path: '/test/<a>/A & B.step' };
  const { body, buttons, count, changes } = await picker({ files: [file, b], selected: [], state: 'ready' });
  assert.deepEqual(changes(), {});
  assert.match(body.innerHTML, /&lt;dir&gt;/);
  assert.match(body.innerHTML, /&lt;a&gt;\/A &amp; B.step/);
  assert.equal(buttons['.lm-clear-files'].disabled, true);
  buttons['.lm-select-all'].onclick();
  assert.deepEqual(changes(), { extraFiles: [a.id, b.id], previousExtraFiles: [] });
  assert.match(count.textContent, /2 \/ 2/);
  buttons['.lm-clear-files'].onclick();
  assert.deepEqual(changes(), {});
  body.inputs[1].checked = true;
  body.inputs[1].onchange();
  assert.deepEqual(changes().extraFiles, [b.id]);
});

test('picker preserves offline selections, disables retry on unsaved changes and recognizes reselected IDs', async () => {
  const options = { files: [], selected: [a.id], state: 'unavailable' };
  const { body, buttons, changes } = await picker(options, true);
  assert.deepEqual(changes(), {});
  assert.ok(body.inputs[0].checked);
  buttons['.lm-clear-files'].onclick();
  assert.deepEqual(changes(), { extraFiles: [], previousExtraFiles: [a.id] });
  assert.equal(buttons['.lm-retry-files'].disabled, true);
  body.inputs[0].checked = true;
  body.inputs[0].onchange();
  assert.deepEqual(changes(), {});
  assert.equal(buttons['.lm-retry-files'].disabled, false);
  Object.assign(options, { files: [b, a], state: 'ready' });
  buttons['.lm-retry-files'].onclick();
  await tick();
  assert.deepEqual(body.inputs.map(input => input.checked), [false, true]);
  assert.deepEqual(changes(), {});
});

test('picker hides only an empty successful result and explains unsupported agents', async () => {
  const empty = { files: [], selected: [] };
  assert.ok((await picker({ ...empty, state: 'ready' })).panel.hidden);
  const limited = await picker({ ...empty, state: 'ready', limited: true });
  assert.ok(!limited.panel.hidden);
  assert.match(limited.body.innerHTML, /仅列出部分候选/);
  const { panel, count, changes } = await picker({ ...empty, state: 'unsupported' });
  assert.ok(!panel.hidden);
  assert.match(count.textContent, /升级/);
  assert.deepEqual(changes(), {});
});
