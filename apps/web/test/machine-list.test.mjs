// From the repo root: npx tsx --test apps/web/test/machine-list.test.mjs
import assert from 'node:assert/strict';
import test from 'node:test';
import { AiExplorer } from '../src/ai-explorer.ts';

const peers = [{ id: 'a', name: 'Windows' }, { id: 'b', name: 'Mac' }];
const row = { provider: 'codex', id: 'same-id', title: 'example', cwd: '/project', status: 'idle' };
const flush = () => new Promise(resolve => setImmediate(resolve));

function fixture(phone, listPage) {
  let target = 'a', nodes;
  const reads = [], calls = [], routes = [];
  globalThis.document = { getElementById: key => nodes[key] ?? null, querySelector: () => null };
  globalThis.window = {
    matchMedia: () => ({ matches: phone }), setTimeout: () => 1, clearTimeout() {},
    setInterval: () => 2, clearInterval() {},
  };
  const page = listPage ?? (id => ({
    sessions: [{ ...row, updatedAt: id === 'a' ? 10 : 20 }], total: 1,
    providers: [{ id: 'codex', label: id, capabilities: { send: id === 'a' } }],
  }));
  const host = {
    peers: () => peers, selectedAgentId: () => target, agent: () => peers.find(p => p.id === target),
    machineName: () => target, canWrite: () => true, hasCap: () => true, toast() {},
    route(provider, id) { routes.push([target, provider, id]); },
    routeList() { routes.push('list'); },
    reportError(_, error) { throw error; },
    selectAgent(id) {
      // The shell changes the operation target and synchronously remounts the pane.
      target = id;
      explorer.deactivate();
      explorer.reset({ keepMergedList: true });
      mount();
    },
    async callAgent(id, op, args) {
      assert.equal(op, 'ai.sessions');
      reads.push(id);
      return page(id, args);
    },
    async call(op, args) {
      calls.push([target, op]);
      if (op === 'ai.sessions') return page(target, args);
      if (op === 'ai.providers') return { providers: page(target).providers };
      assert.equal(op, 'ai.session');
      return { summary: { ...row, title: target }, events: [], queue: [], total: 0, offset: 0, hasMore: false };
    },
  };
  const explorer = new AiExplorer(host);
  function mount() {
    nodes = {
      'ai-machine-filter': {}, 'ai-group': {}, 'ai-list': { scrollTop: 0 }, 'ai-prov-chips': {},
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
  return { explorer, host, calls, reads, routes, change, click, node };
}

test('phone back, machine selection and new chat clear the route, reopening the same chat restores it', async () => {
  const { explorer, routes, calls, change, click, node } = fixture(true);
  await flush();
  const chat = ['a', row.provider, row.id];
  click('a');
  await flush();
  node('ai-back').onclick();
  click('a');
  assert.deepEqual(routes, [chat, 'list', chat]);
  assert.equal(calls.filter(([, op]) => op === 'ai.session').length, 1);
  node('ai-back').onclick();
  explorer.openApprovalSession(row.id);
  assert.deepEqual(routes.slice(-2), ['list', chat]);
  await flush();
  change('ai-machine-filter', '*');
  await flush();
  change('ai-machine-filter', 'b');
  await flush();
  assert.deepEqual(routes.slice(-2), ['list', 'list']);
  click('b');
  await flush();
  explorer.openNewSession();
  assert.deepEqual(routes.slice(-2), [['b', row.provider, row.id], 'list']);
});

test('a hidden phone read can resume on reconnect without rewriting the list URL', async () => {
  const { explorer, host, routes, click, node } = fixture(true);
  await flush();
  const first = Promise.withResolvers();
  const call = host.call;
  host.call = () => first.promise;
  click('a');
  node('ai-back').onclick();
  explorer.deactivate('disconnect');
  host.call = call;
  explorer.wire();
  explorer.selectSession(row.provider, row.id);
  await flush();
  first.reject(Object.assign(new Error('old socket'), { code: 'NOT_FOUND' }));
  await flush();
  assert.equal(explorer.st.detail.summary.id, row.id);
  assert.equal(node('ai-pane').dataset.mobileView, 'list');
  assert.deepEqual(routes, [['a', row.provider, row.id], 'list']);
  explorer.selectSession(row.provider, row.id, true);
  assert.equal(node('ai-pane').dataset.mobileView, 'detail');
  assert.deepEqual(routes.at(-1), ['a', row.provider, row.id]);
  await flush();
});

test('NOT_FOUND names the device once without blaming decryption, and retry can recover', async () => {
  const { explorer, host } = fixture(true);
  await flush();
  host.machineName = () => 'Mac <studio>';
  const call = host.call;
  let attempts = 0;
  host.call = async (op, args, timeout, progress) => {
    attempts++;
    progress?.('received');
    throw Object.assign(new Error('missing transcript'), { code: 'NOT_FOUND' });
  };
  await explorer.openSession(row.provider, row.id);
  const html = explorer.detailHtml();
  assert.match(html, /Mac &lt;studio&gt;.*未找到.*所有机器/);
  assert.doesNotMatch(html, /正在解密|中断阶段|missing transcript/);
  assert.match(html, /id="ai-detail-retry">重新读取/);
  await explorer.refreshSelectedStatus();
  assert.equal(attempts, 1);
  host.call = call;
  await explorer.openSession(row.provider, row.id, { retry: true });
  assert.equal(explorer.st.detailError, '');
  assert.equal(explorer.st.detail.summary.id, row.id);
});

const chipIds = explorer => [...explorer.providerChipsHtml().matchAll(/data-provider-filter="([^"]+)"/g)]
  .map(match => match[1]).sort();

function provider(id, count, writable = false) {
  return {
    id, label: id, kind: 'local-file', count, status: count ? 'available' : 'unavailable',
    capabilities: { read: true, watch: true, create: writable, send: writable },
  };
}

for (const partial of [false, true]) {
  test('provider filters follow machine scope with a ' + (partial ? 'truncated' : 'complete') + ' index', async () => {
    const { explorer, change, node } = fixture(true, (id, args = {}) => {
      const windows = id === 'a';
      // Windows has read-only Claude history and a fresh DSH install without transcripts.
      const providers = [provider('codex', 1, windows), provider('claude', windows ? 1 : 0), provider('dsh', 0, windows)];
      const sessions = providers.filter(p => p.count && (!args.provider || args.provider === p.id))
        .map(p => ({ ...row, provider: p.id }));
      return { providers, sessions, total: partial && windows && !args.provider ? 2300 : sessions.length };
    });
    await flush();
    change('ai-machine-filter', 'b');
    await flush();
    assert.deepEqual(chipIds(explorer), ['codex']);
    change('ai-machine-filter', '*');
    await flush();
    assert.deepEqual(chipIds(explorer), ['claude', 'codex', 'dsh']);
    assert.equal(explorer.providerCaps('codex').send, false);
    assert.equal(explorer.canCreateSession(), false, 'Windows must not grant write access on Mac');
    node('ai-prov-chips').onclick({ target: { closest: () => ({ dataset: { providerFilter: 'claude' } }) } });
    await flush();
    assert.deepEqual(explorer.visibleSessions().map(s => s.provider), ['claude']);
    change('ai-machine-filter', 'b');
    await flush();
    assert.deepEqual(chipIds(explorer), ['codex']);
    assert.equal(explorer.st.providerFilter, null);
    assert.deepEqual(explorer.visibleSessions().map(s => s.provider), ['codex']);
  });
}

test('registered adapters without transcripts or a CLI leave no provider chips', async () => {
  const { explorer } = fixture(true, () => ({
    sessions: [], total: 0, providers: ['codex', 'claude', 'dsh'].map(id => provider(id, 0)),
  }));
  await flush();
  assert.deepEqual(chipIds(explorer), []);
  assert.match(explorer.providerChipsHtml(), /未发现 AI 客户端/);
});

test('a deferred probe preserves history and waits to clear an absent filter', async () => {
  const pending = Promise.withResolvers();
  const { explorer, host } = fixture(true, () => ({ sessions: [row], total: 1, providers: [] }));
  host.call = async op => {
    assert.equal(op, 'ai.providers');
    return pending.promise;
  };
  explorer.st.providerFilter = 'dsh';
  await flush();
  assert.deepEqual(chipIds(explorer), ['codex']);
  assert.equal(explorer.st.providerFilter, 'dsh');
  pending.resolve({ providers: [provider('codex', 0), provider('dsh', 0),
    { ...provider('claude', 0), status: 'available' }] });
  await flush();
  assert.deepEqual(chipIds(explorer), ['claude', 'codex']);
  assert.equal(explorer.st.providerFilter, null);
  assert.deepEqual(explorer.visibleSessions(), [row]);
});

test('a late merged response cannot restore remote chips after returning to the same Mac', async () => {
  const { explorer, host, change } = fixture(true);
  await flush();
  change('ai-machine-filter', 'b');
  await flush();
  const pending = Promise.withResolvers();
  host.callAgent = () => pending.promise;
  change('ai-machine-filter', '*');
  change('ai-machine-filter', 'b');
  await flush();
  pending.resolve({ sessions: [], providers: [provider('dsh', 1, true)] });
  await flush();
  assert.deepEqual(chipIds(explorer), ['codex']);
  assert.equal(explorer.canCreateSession(), false);
});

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
