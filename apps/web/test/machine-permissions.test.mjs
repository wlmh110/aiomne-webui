import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import vm from 'node:vm';
import ts from 'typescript';

// Exercise the shell's actual renderers and handlers without starting the browser or a real PTY.
const source = ts.createSourceFile('main.ts', readFileSync(new URL('../src/main.ts', import.meta.url), 'utf8'),
  ts.ScriptTarget.Latest, true);
const declarations = source.statements.filter(s => ts.isFunctionDeclaration(s) ||
  (ts.isVariableStatement(s) && ['esc', 'SERVICE_ACTION', 'SERVICE_LABELS'].includes(s.declarationList.declarations[0].name.text)));
const shell = new vm.Script(ts.transpileModule(declarations.map(s => s.getText(source)).join('\n'), {
  compilerOptions: { target: ts.ScriptTarget.ES2022 },
}).outputText);

function fixture(mode) {
  const agent = { id: 'one', name: 'Example', mode, caps: {
    proc: 1, svc: 1, pty: 1, ai: 1, 'fs.read': 1, 'fs.write': 1, 'fs.manage': 1,
  } };
  const calls = [];
  const client = {
    async call(_, op) {
      calls.push(op);
      if (op === 'proc.list') return { processes: [{ pid: 42, name: 'example-process' }] };
      if (op === 'svc.list') return { services: [{ name: 'example-service', state: 'running' }] };
      if (op === 'pty.create') return { id: 'shell' };
      return {};
    },
    subscribe() { calls.push('subscribe'); return { close() {} }; },
  };
  const ui = vm.createContext({
    state: { connected: true, client, peers: [agent], agentId: agent.id, section: 'machines', tab: 'terminal', busy: 0 },
    document: { getElementById: () => null, querySelector: () => null },
    window: { confirm: () => true, setTimeout: () => 1, clearTimeout() {} },
    xterm: null, icon: () => '', ptyDecoder: null, TextDecoder, calls, agent,
  });
  shell.runInContext(ui);
  ui.procs = ui.freshProcs();
  ui.svc = ui.freshServices();
  ui.term = ui.freshTerminal();
  ui.files = ui.freshFiles();
  return ui;
}

for (const mode of ['plan', 'edit', 'bypass']) {
  test(mode + ' separates AI and file writes from terminal, process and service controls', async () => {
    const ui = fixture(mode);
    const { agent, calls } = ui;
    const full = mode === 'bypass';
    assert.equal(ui.canWrite(agent), mode !== 'plan');
    assert.equal(/id="fs-mkdir"[^>]+disabled/.test(ui.renderFiles(agent)), mode === 'plan');
    assert.equal(ui.availableTabs(agent).includes('terminal'), full);
    assert.equal(ui.renderTerminal(agent).includes('term-host'), full);
    await ui.loadProcs(agent, true);
    await ui.loadServices(agent, true);
    assert.match(ui.renderProcesses(), /example-process/);
    assert.match(ui.renderServices(), /example-service/);
    assert.equal(ui.renderProcesses().includes('data-kill='), full);
    assert.equal(ui.renderServices().includes('data-svc='), full);
    assert.deepEqual(calls, ['proc.list', 'svc.list']);
    calls.length = 0;
    await ui.killProc(agent, 42, 'example-process');
    await ui.controlService(agent, 'example-service', 'restart');
    await ui.sendTerminal(agent, 'example');
    await ui.killPty(agent);
    assert.deepEqual(calls, full ? ['proc.kill', 'proc.list', 'svc.control', 'svc.list',
      'pty.create', 'subscribe', 'pty.write', 'pty.kill'] : []);
    if (!full) assert.match(ui.state.lastError.detail, /完全访问/);
  });
}

test('a downgrade discards pending input and prevents stale process and service actions', async () => {
  const ui = fixture('bypass');
  const { agent, state, calls } = ui;
  const pending = Promise.withResolvers();
  const call = state.client.call;
  state.client.call = (machine, op) => op === 'pty.create' ? pending.promise : call(machine, op);
  const typing = ui.sendTerminal(agent, 'buffered input');
  state.peers = [{ ...agent, mode: 'edit' }];
  pending.resolve({ id: 'late-shell' });
  await typing;
  assert.equal(ui.term.id, null);
  await ui.killProc(agent, 42, 'example-process');
  await ui.controlService(agent, 'example-service', 'stop');
  assert.deepEqual(calls, []);
});
