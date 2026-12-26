import assert from 'node:assert/strict';
import test from 'node:test';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import ts from 'typescript';

// Run the real startup, disconnect and cleanup handlers without opening a browser.
const source = ts.createSourceFile('main.ts', readFileSync(new URL('../src/main.ts', import.meta.url), 'utf8'),
  ts.ScriptTarget.Latest, true);
const selected = ['boot', 'login', 'logout', 'clearWorkspace', 'connectWith', 'onSocketClose', 'attemptReconnect', 'DeviceRevoked'];
const handlers = source.statements.filter(s => s.name && selected.includes(s.name.text));
const script = new vm.Script(ts.transpileModule(handlers.map(s => s.getText(source)).join('\n'),
  { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText);

function shell({ credential = { url: 'wss://test.invalid', device: { id: 'local' } }, failure } = {}) {
  const calls = [], deleted = [], renders = [];
  const legacy = new Set(['aiomne.creds', 'aiomne.creds.paired']);
  class Client {
    constructor(opts) { this.opts = opts; calls.push(this); }
    async connect() {
      if (!failure) return [];
      this.opts.onClose('failed', failure);
      throw new Error('offline');
    }
    close() {}
  }
  const noop = () => {};
  const context = vm.createContext({
    state: {}, legacy, renders, calls, deleted, connectionGeneration: 0,
    localStorage: { getItem: key => legacy.has(key), removeItem: key => legacy.delete(key) },
    linkPage: false, location: { hash: '', pathname: '/' }, history: { replaceState: noop },
    savedDevice: async () => credential, forgetDevice: async id => { deleted.push(id); },
    FleetClient: Client, window: { setTimeout, clearTimeout }, document: { querySelector: noop },
    linkNotice: noop, render: () => renders.push('app'), renderLogin: retry => renders.push({ retry }),
    app: { replaceChildren: () => renders.push('clear') }, toastHost: { replaceChildren: noop },
    projectBoard: { reset: () => renders.push('reset') },
    peersFingerprint: noop, agentFingerprint: noop, parseHashRoute: noop, currentAgent: noop,
    canControlMachine: noop, freshTerminal: noop, availableTabs: () => [], hasAi: noop,
    syncCodexInbox: noop, disposePane: noop, resetHostState: noop, updateConnStatus: noop, scheduleReconnect: noop,
  });
  script.runInContext(context);
  return context;
}

test('old credentials are removed without attempting a token login', async () => {
  const ui = shell({ credential: null });
  await ui.boot();
  assert.equal(ui.legacy.size, 0);
  assert.equal(ui.calls.length, 0);
  assert.match(ui.state.loginError, /重新配对/);
});

test('only an explicit authorization rejection clears a device during startup', async () => {
  for (const failure of [1006, 4001, 4003]) {
    const ui = shell({ failure });
    await ui.boot();
    assert.equal(ui.calls.length, 1);
    assert.deepEqual(ui.deleted, failure === 4003 ? ['local'] : []);
    if (failure === 4003) assert.match(ui.state.loginError, /重新配对/);
    else assert.deepEqual(ui.renders, [{ retry: true }]);
  }
});

test('live changes drop visible data, re-authenticate on downgrade and forget the device on revocation', async () => {
  const ui = shell();
  await ui.boot();
  const [first] = ui.calls;
  assert.equal(ui.state.connected, true);
  assert.equal('token' in first.opts || 'room' in first.opts || 'e2e' in first.opts, false);
  first.opts.onClose('permissions changed', 4102);
  assert.equal(ui.state.connected, false);
  assert.deepEqual(ui.renders.slice(-2), ['reset', 'clear']);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(ui.calls.length, 2);
  assert.equal(ui.state.connected, true);
  first.opts.onClose('late rejection', 4003);
  assert.deepEqual(ui.deleted, []);
  ui.calls[1].opts.onClose('revoked', 4003);
  assert.equal(ui.state.connected, false);
  assert.equal(ui.state.cfg, null);
  assert.equal(ui.state.client, null);
  assert.deepEqual(ui.deleted, ['local']);
  assert.match(ui.state.loginError, /重新配对/);
});
