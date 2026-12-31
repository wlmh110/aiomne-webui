import test from 'node:test';
import assert from 'node:assert/strict';
import { setImmediate } from 'node:timers/promises';
import { ProjectBoard } from '../src/project-board.ts';

const row = (id, fields = {}) => ({ id, provider: 'codex', cwd: '/app', status: 'idle', updatedAt: 1, queued: 0, ...fields });
const page = (...sessions) => ({ sessions, total: sessions.length, providers: [] });

// Keep the real selection handlers and refresh lifecycle, without a browser or a polling timer.
function fixture(t, replies, current = 'a', { render = false, create, canCreateProject, usage, quota, live = [] } = {}) {
  const calls = [];
  const board = new ProjectBoard({
    machines: () => [{ id: 'a', name: 'Alpha' }, { id: 'b', name: 'Beta' }].map(machine =>
      live.includes(machine.id) ? { ...machine, caps: { 'ai.codexRateLimits': 1 } } : machine),
    current: () => current,
    create, canCreateProject, usage, quota,
    async list(id) {
      calls.push(id);
      if (replies[id] instanceof Error) throw replies[id];
      return replies[id];
    },
    open: () => assert.fail('indexing must not open sessions'),
  });
  const controls = {};
  const root = {
    dataset: {}, scrollTop: 0,
    querySelector(id) { return controls[id] ??= { setAttribute() {}, before() {}, after() {}, contains() { return false; } }; },
  };
  const previous = globalThis.window, previousDocument = globalThis.document;
  globalThis.document = { activeElement: null };
  globalThis.window = { setInterval: () => 1, clearInterval() {} };
  t.after(() => {
    board.unmount();
    if (previousDocument === undefined) delete globalThis.document;
    else globalThis.document = previousDocument;
    if (previous === undefined) delete globalThis.window;
    else globalThis.window = previous;
  });
  if (!render) board.paint = () => {};
  const refresh = t.mock.method(board, 'refresh');
  board.mount(root);
  return {
    board, calls, root,
    get request() { return refresh.mock.calls.at(-1).result; },
    ids: () => board.groups.flatMap(g => g.sessions.map(s => s.id)).sort(),
    createButton: () => root.querySelector('#project-count').innerHTML
      .match(/<button\b[^>]*id="project-create"[^>]*>.*?<\/button>/s)?.[0] ?? '',
    click(id, dataset = {}) {
      root.onclick({ target: { closest: () => ({ id, dataset }) } });
    },
    select(name, value) {
      const target = controls['#project-' + name];
      target.value = value;
      target.onchange({ target });
    },
  };
}

test('account balances refresh without any Mac session activity or token scan', async t => {
  const calls = [], reads = [];
  let percent = 9;
  const sample = usedPercent => ({ limitId: 'codex', updatedAt: Date.now(),
    windows: [{ windowMinutes: 10080, usedPercent, resetsAt: Date.now() + 600000 }] });
  const f = fixture(t, { a: page(row('old')), b: page() }, '*', {
    render: true, live: ['a','b'],
    async quota(id, force) { calls.push([id,force]); return { limits: [sample(id === 'a' ? 16 : percent)] }; },
    async usage(id) { reads.push(id); return { modelsBySession: [] }; },
  });
  await f.request;
  await setImmediate();
  const html = () => f.root.querySelector('#project-quota').innerHTML;
  assert.match(html(), /Alpha.*84%.*Beta.*91%/s);
  assert.deepEqual(calls, [['a', false], ['b', false]]);
  await f.board.refresh();
  assert.equal(calls.length, 2);
  percent = 12;
  f.click('project-usage-refresh');
  await setImmediate();
  assert.match(html(), /Beta.*实时查询.*88%/s);
  assert.deepEqual(calls.slice(-2), [['a',true], ['b',true]]);
  f.select('machine','b');
  await f.request;
  f.click('project-refresh');
  await f.request;
  assert.equal(calls.length, 5);
  assert.deepEqual(calls.at(-1), ['b',true]);
  assert.doesNotMatch(html(), /Alpha|84%/);
  assert.deepEqual(reads, []);
});

test('an unsupported machine keeps historical data while a supported account has no quota', async t => {
  const reads = [];
  const f = fixture(t, { a: page(row('a')), b: page(row('b')) }, '*', {
    render: true, live: ['a'], async quota() { return { limits: [] }; },
    async usage(id, rows) {
      reads.push(id);
      return { modelsBySession: rows.map(r => ({ ...r, models: [], limits: [{ limitId: 'codex',
        updatedAt: Date.now()-86400000, windows: [{ windowMinutes: 10080, usedPercent: 0, resetsAt: Date.now()+360000 }] }] })) };
    },
  });
  await f.request;
  await setImmediate();
  const html = () => f.root.querySelector('#project-quota').innerHTML;
  assert.deepEqual(reads, ['b']);
  assert.match(html(), /Beta.*历史快照.*100%/s);
  assert.match(html(), /Alpha · 当前账号未提供可用额度/);
  f.click('project-usage-toggle');
  await setImmediate();
  assert.equal(html().match(/100%/g).length, 1);
});
