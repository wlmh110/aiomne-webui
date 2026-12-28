import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import vm from 'node:vm';
import ts from 'typescript';

// Run the shell's actual lifecycle, listeners and RPC handlers with delayed replies.
const source = ts.createSourceFile('main.ts', readFileSync(new URL('../src/main.ts', import.meta.url), 'utf8'),
  ts.ScriptTarget.Latest, true);
const names = ['freshOverview', 'currentOverview', 'wireOverview', 'loadSystemInfo', 'refreshSnapshot',
  'startMetrics', 'onMetricSample', 'disposePane', 'refreshActiveView', 'callOp', 'currentAgent', 'capsOf', 'hasCap'];
const declarations = source.statements.filter(s => (ts.isFunctionDeclaration(s) && names.includes(s.name.text)) ||
  (ts.isExpressionStatement(s) && /^(?:document|window)\.addEventListener\('(?:visibilitychange|focus)'/.test(s.getText(source))));
const script = new vm.Script(ts.transpileModule(declarations.map(s => s.getText(source)).join('\n'), {
  compilerOptions: { target: ts.ScriptTarget.ES2022 },
}).outputText);
const flush = () => new Promise(resolve => setImmediate(resolve));
const sample = ts => ({ ts, mem: { usage: 0.3 }, cpu: { usage: 0.6 } });

function fixture() {
  const noop = () => {};
  const a = { id: 'a', caps: { 'sys.info': 1, metrics: 1, 'metrics.stream': 1 } };
  const b = { id: 'b', caps: { 'sys.info': 1, metrics: 1 } };
  const calls = [], errors = [], streams = [], listeners = {}, refresh = {};
  const client = {
    call(id, op) {
      const task = Promise.withResolvers();
      calls.push({ id, op, ...task });
      return task.promise;
    },
    subscribe(id, topic, args, handlers) {
      const sub = { id, topic, ...handlers, closed: false, close() { this.closed = true; } };
      streams.push(sub);
      return sub;
    },
  };
  const addEventListener = (event, handler) => { listeners[event] = handler; };
  const ui = vm.createContext({
    state: { connected: true, client, peers: [a, b], agentId: a.id, section: 'machines', tab: 'overview' },
    document: { getElementById: id => id === 'ov-refresh' ? refresh : null, hidden: false, addEventListener },
    window: { addEventListener }, Date: { now: () => 1000 }, CHART_POINTS: 60,
    fileDocumentViewer: null, disposeFilePreview: null, closeRename: noop, activeBoard: noop,
    term: {}, disposeTerminal: noop, setBusy: noop, updateMetricDom: noop, drawChart: noop,
    updateSysState: noop, updateSysDom: noop, updateLiveStatus: noop, reportError: op => errors.push(op),
    aiExplorer: { deactivate: noop, refreshNow: source => calls.push(source) },
    codexInbox: { refresh: () => calls.push('inbox') },
  });
  script.runInContext(ui);
  ui.ov = ui.freshOverview();
  return { ui, a, b, calls, errors, streams, listeners, refresh };
}

test('overview starts metrics immediately and cannot reopen a stream after navigating to AI', async () => {
  const { ui, a, calls, errors, streams, refresh } = fixture();
  ui.wireOverview(a);
  ui.wireOverview(a);
  assert.deepEqual(calls.map(c => c.op), ['sys.info']);
  assert.equal(streams.length, 1);
  streams[0].onEvent(sample(2));
  assert.equal(ui.ov.sample.ts, 2);
  refresh.onclick();
  refresh.onclick();
  assert.deepEqual(calls.map(c => c.op), ['sys.info', 'metrics.snapshot']);
  ui.disposePane();
  ui.state.section = 'ai'; // the shell still keeps tab === 'overview'
  assert.equal(streams[0].closed, true);
  streams[0].onEvent(sample(3));
  calls[0].resolve({ hostname: 'old' });
  calls[1].reject(new Error('too late'));
  await flush();
  assert.equal(ui.ov.sys, null);
  assert.equal(ui.ov.sample.ts, 2);
  assert.equal(ui.ov.sub, null);
  assert.equal(streams.length, 1);
  assert.deepEqual(errors, []);
  ui.state.section = 'machines';
  ui.wireOverview(a);
  assert.equal(streams.length, 2);
  assert.equal(calls[2].op, 'sys.info');
  calls[2].resolve({ hostname: 'new' });
  await flush();
  assert.equal(ui.ov.sys.hostname, 'new');
});

test('switching machines isolates pending snapshots, system info and late subscription events', async () => {
  const { ui, a, b, calls, streams, refresh } = fixture();
  ui.wireOverview(a);
  refresh.onclick();
  ui.disposePane();
  ui.state.agentId = b.id;
  ui.ov = ui.freshOverview();
  ui.wireOverview(b);
  assert.deepEqual(calls.map(c => [c.id, c.op]), [
    ['a', 'sys.info'], ['a', 'metrics.snapshot'], ['b', 'sys.info'], ['b', 'metrics.snapshot'],
  ]);
  calls[3].resolve(sample(2));
  await flush();
  assert.equal(ui.ov.sample.ts, 2);
  assert.equal(ui.ov.loading, true);
  calls[0].resolve({ hostname: 'a' });
  calls[1].resolve(sample(3));
  streams[0].onEvent(sample(4));
  await flush();
  assert.equal(ui.ov.sys, null);
  assert.equal(ui.ov.loading, true);
  assert.equal(ui.ov.sample.ts, 2);
  assert.equal(streams.length, 1);
  calls[2].resolve({ hostname: 'b' });
  await flush();
  assert.equal(ui.ov.sys.hostname, 'b');
  assert.equal(ui.ov.loading, false);
});

test('a visibility and focus pair triggers one refresh, a new foreground visit still refreshes', () => {
  const { ui, calls, listeners } = fixture();
  ui.state.section = 'ai';
  listeners.visibilitychange();
  listeners.focus();
  assert.deepEqual(calls, ['inbox', 'foreground']);
  ui.document.hidden = true;
  listeners.visibilitychange();
  listeners.focus();
  assert.equal(calls.length, 2);
  ui.document.hidden = false;
  listeners.focus();
  listeners.visibilitychange();
  assert.deepEqual(calls, ['inbox', 'foreground', 'inbox', 'foreground']);
});
