// From the repo root: npx tsx --test apps/web/test/machine-list.test.mjs
import assert from 'node:assert/strict';
import test from 'node:test';
import { AiExplorer } from '../src/ai-explorer.ts';

const peers = [{ id: 'a', name: 'Windows' }, { id: 'b', name: 'Mac' }];
const row = { provider: 'codex', id: 'same-id', title: 'example', cwd: '/project', status: 'idle' };
const flush = () => new Promise(resolve => setImmediate(resolve));

function fixture(phone) {
  let target = 'a', nodes;
  const reads = [], calls = [];
  globalThis.document = { getElementById: key => nodes[key] ?? null, querySelector: () => null };
  globalThis.window = {
    matchMedia: () => ({ matches: phone }), setTimeout: () => 1, clearTimeout() {},
    setInterval: () => 2, clearInterval() {},
  };
  const page = id => ({
    sessions: [{ ...row, updatedAt: id === 'a' ? 10 : 20 }], total: 1,
    providers: [{ id: 'codex', label: id, capabilities: { send: id === 'a' } }],
  });
  const host = {
    peers: () => peers, selectedAgentId: () => target, agent: () => peers.find(p => p.id === target),
    machineName: () => target, canWrite: () => true, hasCap: () => true, route() {}, toast() {},
    reportError(_, error) { throw error; },
    selectAgent(id) {
      // The shell changes the operation target and synchronously remounts the pane.
      target = id;
      explorer.deactivate();
      explorer.reset({ keepMergedList: true });
      mount();
    },
    async callAgent(id, op) {
      assert.equal(op, 'ai.sessions');
      reads.push(id);
      return page(id);
    },
    async call(op) {
      calls.push([target, op]);
      if (op === 'ai.sessions') return page(target);
      if (op === 'ai.providers') return { providers: page(target).providers };
      assert.equal(op, 'ai.session');
      return { summary: { ...row, title: target }, events: [], queue: [], total: 0, offset: 0, hasMore: false };
    },
  };
  const explorer = new AiExplorer(host);
  function mount() {
    nodes = {
      'ai-machine-filter': {}, 'ai-group': {}, 'ai-list': { scrollTop: 0 },
      'ai-pane': { dataset: {} }, 'ai-back': { classList: { remove() {} }, setAttribute() {} },
    };
    explorer.wire();
  }
  mount();
  const node = id => nodes[id];
  function change(id, value) {
    node(id).value = value;
    node(id).onchange();
  }
  function click(machineId) {
    const button = { dataset: { machineId, sessProvider: row.provider, sessId: row.id } };
    node('ai-list').onclick({ target: { closest: key => key === '[data-sess-provider]' ? button : null } });
  }
  return { explorer, host, calls, reads, change, click, node };
}

for (const phone of [true, false]) {
  test('merged time list survives opening either computer on ' + (phone ? 'mobile' : 'desktop'), async () => {
    const { explorer, host, calls, reads, change, click, node } = fixture(phone);
    await flush();
    change('ai-machine-filter', '*');
    change('ai-group', 'flat');
    await flush();
    const late = Promise.withResolvers();
    const normal = host.callAgent;
    host.callAgent = () => late.promise;
    const loading = explorer.loadSessions(true);
    host.callAgent = normal;
    Object.assign(explorer.st, { query: 'exam', providerFilter: 'codex', showSubagents: true, draft: 'private' });
    node('ai-list').scrollTop = 320;
    calls.length = reads.length = 0;
    click('b');
    assert.equal(node('ai-machine-filter').value, '*');
    assert.equal(node('ai-group').value, 'flat');
    assert.equal(explorer.st.draft, '');
    assert.equal(explorer.st.providers.length, 0);
    assert.equal(explorer.st.sessions.length, 2, 'the merged list remains visible while revalidating');
    late.resolve({ sessions: [{ ...row, id: 'stale' }], providers: [] });
    await loading;
    await flush();
    assert.deepEqual(reads, ['a', 'b']);
    assert.equal(calls.some(([, op]) => op === 'ai.sessions'), false);
    assert.equal(explorer.st.providers[0].label, 'b');
    for (const id of ['b', 'a', 'b']) {
      click(id);
      await flush();
      assert.equal(host.selectedAgentId(), id);
      assert.equal(explorer.st.detail.summary.title, id);
      assert.equal(explorer.selectedSummary().machineId, id);
      assert.equal(explorer.st.query, 'exam');
      assert.equal(explorer.st.providerFilter, 'codex');
      assert.equal(explorer.st.showSubagents, true);
      if (phone) {
        node('ai-list').scrollTop = 0; // hidden list while reading
        node('ai-back').onclick();
      } else explorer.showList();
      assert.equal(node('ai-list').scrollTop, 320);
      assert.equal(node('ai-machine-filter').value, '*');
      assert.equal(node('ai-group').value, 'flat');
      assert.deepEqual(explorer.st.sessions.map(s => [s.machineId, s.id]), [['b', row.id], ['a', row.id]]);
      assert.equal((node('ai-list').innerHTML.match(/aria-current="true"/g) ?? []).length, 1);
    }
    change('ai-machine-filter', 'a');
    await flush();
    assert.equal(explorer.st.allMachines, false);
    assert.equal(node('ai-machine-filter').value, 'a');
    assert.equal(explorer.st.sessions.length, 1);
    change('ai-machine-filter', '*');
    await flush();
    explorer.reset();
    assert.equal(explorer.st.allMachines, false);
    assert.equal(explorer.st.sessions.length, 0);
  });
}

test('a target change during the first merged request never adopts single-machine rows', async () => {
  const { explorer, host, change, node } = fixture(true);
  await flush();
  const late = Promise.withResolvers();
  const normal = host.callAgent;
  host.callAgent = () => late.promise;
  change('ai-machine-filter', '*');
  change('ai-group', 'flat');
  assert.equal(explorer.st.sessions[0].machineId, undefined);
  host.callAgent = normal;
  host.selectAgent('b');
  assert.equal(explorer.st.sessions.length, 0);
  assert.equal(node('ai-machine-filter').value, '*');
  assert.equal(node('ai-group').value, 'flat');
  await flush();
  late.resolve({ sessions: [{ ...row, id: 'stale' }] });
  await flush();
  assert.deepEqual(explorer.st.sessions.map(s => [s.machineId, s.id]), [['b', row.id], ['a', row.id]]);
});
