// Run from the repo root with node --import tsx --test apps/web/test/ai-explorer.test.mjs
import assert from 'node:assert/strict';
import test from 'node:test';
import { AiExplorer } from '../src/ai-explorer.ts';

// Exercise the explorer's state transitions with an unmounted pane and a
// deterministic host. No real browser, Codex process or transcript is used.
globalThis.document = { getElementById: () => null, querySelector: () => null };
globalThis.window = { setTimeout: () => 1, clearTimeout() {}, setInterval: () => 2, clearInterval() {} };

const thread = { provider: 'codex', id: 'original' };
const parked = { waitingForWriter: true, pendingId: 'ticket-1' };
function detail(extra = {}, queue = []) {
  return {
    summary: { ...thread, status: 'idle', control: { approvalPolicy: 'ask' }, queued: queue.length, ...extra },
    queue, events: [], total: 0, offset: 0, hasMore: false,
  };
}

async function fixture(snapshot = detail()) {
  const calls = [];
  const messages = [];
  const replies = { 'ai.session': snapshot, 'ai.sessions': { sessions: [] } };
  const ui = new AiExplorer({
    hasCap: () => true, canWrite: () => true, route() {}, reportError() {},
    toast: (msg) => messages.push(msg),
    async call(op, args) {
      calls.push([op, args]);
      const reply = replies[op];
      if (reply instanceof Error) throw reply;
      return structuredClone(await reply);
    },
  });
  ui.st.providers = [{ id: 'codex', capabilities: { send: true, queue: true, steer: true, fork: true, attach: true, modelSwitch: true } }];
  await ui.openSession(snapshot.summary.provider, snapshot.summary.id);
  assert.equal(ui.st.detailError, '');
  calls.length = 0;
  return { ui, replies, calls, messages };
}

test('the session drawer queries account limits separately from token totals and can refresh them', async t => {
  const { ui, calls, replies } = await fixture();
  const el = { innerHTML: '' }, quota = { innerHTML: '' }, refresh = { disabled: false };
  t.mock.method(document, 'getElementById', id => ({ 'ai-account-quota': quota, 'ai-model-usage': el, 'ai-usage-refresh': refresh })[id] ?? null);
  ui.host.selectedAgentId = () => 'mine';
  ui.host.machineName = () => 'Mac';
  ui.st.sessions = [{ ...thread, id: 'other', machineId: 'mine' }];
  const sample = usedPercent => ({ limitId: 'codex', updatedAt: Date.now(),
    windows: [{ windowMinutes: 10080, usedPercent, resetsAt: Date.now() + 60000 }] });
  replies['ai.codexRateLimits'] = { limits: [sample(9)] };
  replies['ai.usage'] = { modelsBySession: [{ ...thread, models: [], limits: [sample(0)] }] };
  await ui.loadSessionUsage();
  assert.deepEqual(calls, [['ai.codexRateLimits', {refresh:false}], ['ai.usage', {sessionIds:[thread]}]]);
  assert.match(quota.innerHTML, /Mac.*实时查询.*91%/s);
  assert.doesNotMatch(el.innerHTML, /共享额度|100%/);
  replies['ai.codexRateLimits'] = { limits: [sample(12)] };
  await ui.loadSessionUsage(true);
  assert.deepEqual(calls[2], ['ai.codexRateLimits', {refresh:true}]);
  assert.match(quota.innerHTML, /88%/);
});

test('the session drawer uses a recent quota on this machine and only counts the opened session', async t => {
  const { ui, calls, replies } = await fixture();
  const el = { innerHTML: '' }, refresh = { disabled: false };
  t.mock.method(document, 'getElementById', id => id === 'ai-model-usage' ? el : id === 'ai-usage-refresh' ? refresh : null);
  ui.host.selectedAgentId = () => 'mine';
  ui.st.sessions = [ { ...thread, machineId: 'mine' }, { ...thread, id: 'new', machineId: 'mine', updatedAt: 2 },
    { ...thread, id: 'foreign', machineId: 'away', updatedAt: 3 }, { ...thread, id: 'hidden', hidden: true } ];
  const now = Date.now();
  replies['ai.usage'] = { modelsBySession: ['original','new','foreign'].map((id,i) => ({
    id, provider: 'codex', models: [{ model: id + '-model', tokens: { input: 20, output: 2 } }],
    limits: [{ limitId: 'codex', updatedAt: now - 3 + i, windows: [
      { windowMinutes: 300, usedPercent: 10 + i, resetsAt: now + 60000 },
    ] }],
  })) };
  await ui.loadSessionUsage();
  assert.deepEqual(calls[0], ['ai.usage',{sessionIds:[thread,{ ...thread, id: 'new' }]}]);
  assert.equal(refresh.disabled,false);
  assert.match(el.innerHTML,/5 小时剩余 <b>89%/);
  assert.match(el.innerHTML,/original-model/);
  assert.doesNotMatch(el.innerHTML,/foreign-model|new-model|88%|90%|mu-bar/);
});

test('shared Codex dictation is available in every client only when the selected computer supports it', async t => {
  const { ui, calls } = await fixture();
  const original = globalThis.window;
  let available = true;
  class Audio {
    createMediaStreamSource() {}
    createScriptProcessor() {}
    resume() {}
    close() {}
  }
  globalThis.window = {
    ...original, isSecureContext: true, AudioContext: Audio,
    navigator: { mediaDevices: { getUserMedia() { assert.fail('permission prompt'); } } },
  };
  t.after(() => { globalThis.window = original; });
  ui.host.speechTarget = () => available ? { machine: 'one', transcribe() { assert.fail('upload'); } } : undefined;
  assert.equal(ui.voice.available, true);
  for (const provider of ['dsh', 'claude', 'codex']) {
    ui.st.newOpen = false;
    ui.st.sel = { ...thread, provider };
    assert.equal(ui.voice.available, true);
    ui.st.newOpen = true;
    ui.st.newProvider = provider;
    assert.equal(ui.voice.available, true);
  }
  available = false;
  assert.equal(ui.voice.available, false);
  assert.equal(calls.length, 0);
});

for (const mode of ['send', 'queue']) {
  test(`Codex ${mode} hands native input to the original thread without writer actions`, async () => {
    const { ui, replies, calls } = await fixture();
    ui.st.draft = 'continue';
    replies[`ai.${mode}`] = { queued: true, nativeQueued: true };
    await ui.sendCurrent(mode);
    assert.deepEqual(calls[0], [`ai.${mode}`, { ...thread, text: 'continue' }]);
    assert.equal(ui.st.draft, '');
    assert.equal(ui.st.events.length, 0);
    assert.match(ui.runLineHtml(), /原会话会自动继续/);
    assert.equal(ui.writerWaitHtml(), '');
    replies['ai.session'] = detail({ nativeQueued: 1 }, [{ text: 'continue', status: 'queued' }]);
    await ui.refreshSelectedStatus();
    assert.equal(ui.st.runState, 'queued');
    assert.equal(ui.st.queue.length, 1);
    replies['ai.session'] = detail({ status: 'active' });
    await ui.refreshSelectedStatus();
    assert.equal(ui.st.runState, 'running');
    assert.equal(ui.st.queue.length, 0);
    assert.doesNotMatch(ui.runLineHtml(), /原会话会自动继续/);
  });
}

test('a writer wait survives a stale poll, a desktop turn, and reopening the thread', async () => {
  const { ui, replies, calls } = await fixture();
  const stale = Promise.withResolvers();
  replies['ai.session'] = stale.promise;
  const poll = ui.refreshSelectedStatus();
  ui.st.draft = 'one message';
  replies['ai.send'] = { queued: true, pendingId: parked.pendingId };
  await ui.sendCurrent('send');
  stale.resolve(detail());
  await poll;
  assert.match(ui.writerWaitHtml(), /在分支继续/);
  assert.equal(ui.st.events.length, 0);
  replies['ai.session'] = detail({ ...parked, status: 'active' }, [{ id: parked.pendingId, text: 'one message' }]);
  await ui.refreshSelectedStatus();
  assert.equal(ui.st.runState, 'running');
  assert.equal(ui.st.queue.length, 1);
  assert.equal(ui.displayStatus().text, '运行中');
  assert.equal(ui.st.lastError, '');
  await ui.openSession(thread.provider, thread.id);
  assert.match(ui.writerWaitHtml(), /取消等待/);
  assert.doesNotMatch(ui.composerHtml(), /release-writer/);
  ui.st.draft = 'new draft';
  replies['ai.cancelQueued'] = { cancelled: true };
  await ui.resolvePending('cancelQueued');
  assert.deepEqual(calls.at(-1), ['ai.cancelQueued', { ...thread, pendingId: parked.pendingId }]);
  assert.equal(ui.st.draft, 'new draft');
  assert.equal(ui.writerWaitHtml(), '');
});

const active = { status: 'active', activeTurnId: 'turn-A', steerTarget: 'agent' };

const approval = (requestId, props = {}) => ({
  ...thread, requestId, kind: 'command', method: 'item/commandExecution/requestApproval',
  source: 'agent', command: 'npm run test', reason: '运行测试', time: 42, turnId: active.activeTurnId, ...props,
});
const blocked = (...requests) => ({ ...detail({ ...active, pendingApprovals: requests.length }), pendingApprovals: requests });
const approved = (requestId, fields = {}) => ({
  ...thread, requestId, answered: true, decision: 'allow', scope: 'once', ...fields,
});
async function approvalFixture(...requests) {
  const result = await fixture(blocked(...requests));
  result.ui.st.providers[0].capabilities.approve = true;
  result.ui.st.sessions = [{ ...result.ui.st.detail.summary }];
  result.ui.st.listLoaded = true;
  return result;
}

async function desktopFixture() {
  const f = await fixture(detail());
  const machine = { id: 'one', caps: { 'ai.codexDesktopApprovals': 1 } };
  f.ui.host.agent = () => machine;
  f.ui.host.selectedAgentId = () => machine.id;
  f.ui.host.machineName = () => 'PC <1>';
  return { ...f, machine };
}

test('connecting desktop approvals requires explicit action, the exact machine capability and write access', async () => {
  const { ui, calls, machine } = await desktopFixture();
  const html = ui.composerHtml();
  assert.match(html, /桌面审批.*未连接.*AIOmne.*PC &lt;1&gt;.*正常退出.*不会强制重启或自动批准.*原版入口.*无法同步.*连接桌面审批/s);
  ui.paintControls();
  await ui.connectCodexDesktop('other');
  for (const value of [0, undefined, true, '1', 2]) {
    machine.caps['ai.codexDesktopApprovals'] = value;
    assert.doesNotMatch(ui.composerHtml(), /data-connect-desktop=/);
    await ui.connectCodexDesktop('one');
  }
  machine.caps['ai.codexDesktopApprovals'] = 1;
  ui.st.sel.provider = 'dsh';
  assert.doesNotMatch(ui.composerHtml(), /data-connect-desktop=/);
  await ui.connectCodexDesktop('one');
  ui.st.sel.provider = 'codex';
  ui.host.canWrite = () => false;
  assert.match(ui.composerHtml(), /开启编辑权限后连接/);
  assert.doesNotMatch(ui.composerHtml(), /data-connect-desktop=/);
  await ui.connectCodexDesktop('one');
  assert.deepEqual(calls, []);
});

test('the desktop connection button submits once without touching the composer and stale status cannot undo success', async () => {
  const { ui, replies, calls } = await desktopFixture();
  ui.st.draft = '保留输入';
  const before = Promise.withResolvers();
  replies['ai.session'] = before.promise;
  const poll = ui.refreshSelectedStatus();
  const gate = Promise.withResolvers();
  const transport = ui.host.call;
  let timeout;
  ui.host.call = (op, args, ms) => { timeout = ms; return transport(op, args, ms); };
  replies['ai.connectCodexDesktop'] = gate.promise;
  const connecting = ui.connectCodexDesktop('one');
  assert.match(ui.composerHtml(), /data-connect-desktop="one" disabled/);
  await ui.connectCodexDesktop('one');
  gate.resolve({ connected: true, message: '连接完成' });
  await connecting;
  before.resolve(detail({ desktopApprovalsConnected: false }));
  await poll;
  assert.equal(timeout, 120_000);
  assert.match(ui.desktopApprovalsHtml(), /已连接.*连接完成/s);
  assert.doesNotMatch(ui.desktopApprovalsHtml(), /data-connect-desktop=/);
  await ui.connectCodexDesktop('one');
  assert.deepEqual(calls.filter(([op]) => op === 'ai.connectCodexDesktop'), [['ai.connectCodexDesktop', {}]]);
  assert.equal(ui.st.draft, '保留输入');
  assert.equal(ui.st.busyOp, '');
  replies['ai.session'] = detail({ desktopApprovalsConnected: false });
  await ui.refreshSelectedStatus();
  assert.match(ui.desktopApprovalsHtml(), /未连接.*连接桌面审批/s);
  assert.doesNotMatch(ui.desktopApprovalsHtml(), /连接完成/);
});

test('declined desktop launch and transport errors show escaped guidance and wait for another explicit click', async () => {
  const { ui, replies, calls } = await desktopFixture();
  replies['ai.connectCodexDesktop'] = { connected: false, message: '先退出 <old>' };
  await ui.connectCodexDesktop('one');
  assert.match(ui.desktopApprovalsHtml(), /先退出 &lt;old&gt;.*连接桌面审批/s);
  replies['ai.connectCodexDesktop'] = new Error('offline');
  await ui.connectCodexDesktop('one');
  assert.match(ui.desktopApprovalsHtml(), /未能确认连接.*offline.*连接桌面审批/s);
  replies['ai.session'] = detail({ desktopApprovalsConnected: true });
  await ui.refreshSelectedStatus();
  assert.match(ui.desktopApprovalsHtml(), /已连接/);
  assert.doesNotMatch(ui.desktopApprovalsHtml(), /offline|data-connect-desktop=/);
  assert.equal(calls.filter(([op]) => op === 'ai.connectCodexDesktop').length, 2);
});

test('approval polling tracks external desktop changes without a local connect attempt', async () => {
  const { ui, replies, calls } = await desktopFixture();
  for (const connected of [true, false, true]) {
    replies['ai.session'] = detail({ desktopApprovalsConnected: connected });
    await ui.refreshApprovals(false);
    assert.equal(ui.desktopApprovalsHtml().includes('已连接'), connected);
    assert.equal(ui.desktopApprovalsHtml().includes('data-connect-desktop='), !connected);
  }
  assert.ok(calls.every(([op]) => op === 'ai.session'));
});

test('switching machines discards late desktop receipts without unlocking a newer request', async () => {
  const { ui, machine, replies } = await desktopFixture();
  const first = Promise.withResolvers();
  replies['ai.connectCodexDesktop'] = first.promise;
  const old = ui.connectCodexDesktop('one');
  ui.reset();
  machine.id = 'two';
  await ui.openSession('codex', thread.id);
  const second = Promise.withResolvers();
  replies['ai.connectCodexDesktop'] = second.promise;
  const next = ui.connectCodexDesktop('two');
  first.resolve({ connected: true, message: 'stale' });
  await old;
  assert.match(ui.desktopApprovalsHtml(), /data-connect-desktop="two" disabled/);
  assert.doesNotMatch(ui.desktopApprovalsHtml(), /stale/);
  second.resolve({ connected: true, message: 'ready' });
  await next;
  assert.match(ui.desktopApprovalsHtml(), /已连接.*ready/s);
});

test('desktop approval connectivity changes update the hint without implying a pending request', async () => {
  const desktop = { ...active, steerTarget: 'desktop' };
  const { ui, replies } = await fixture(detail(desktop));
  assert.match(ui.runLineHtml(), /桌面审批未连接.*如有请求请在 Codex 桌面端确认/);
  assert.doesNotMatch(ui.runLineHtml(), /待审批/);
  assert.equal(ui.displayStatus().text, '运行中');
  const painted = [];
  ui.paintControls = () => painted.push(ui.runLineHtml());
  replies['ai.session'] = detail({ ...desktop, desktopApprovalsConnected: true });
  await ui.refreshSelectedStatus();
  assert.ok(painted.length);
  assert.doesNotMatch(painted.at(-1), /桌面审批未连接/);
  replies['ai.session'] = detail({ ...desktop, desktopApprovalsConnected: false });
  await ui.refreshSelectedStatus();
  assert.match(painted.at(-1), /桌面审批未连接/);
  replies['ai.session'].pendingApprovals = [approval('desktop-visible', { source: 'desktop' })];
  await ui.refreshSelectedStatus();
  assert.doesNotMatch(ui.runLineHtml(), /桌面审批未连接/);
  assert.match(ui.runLineHtml(), /待审批 1/);
  for (const summary of [active, { ...active, steerTarget: 'cli' }, { steerTarget: 'desktop' }]) {
    const other = await fixture(detail(summary));
    assert.doesNotMatch(other.ui.runLineHtml(), /桌面审批未连接/);
  }
});

test('status-only refresh surfaces and clears approvals even without a live event or a running status', async () => {
  const { ui, replies, calls } = await approvalFixture();
  const snapshot = detail();
  snapshot.pendingApprovals = [approval('ask')];
  replies['ai.session'] = snapshot;
  await ui.refreshSelectedStatus();
  assert.equal(ui.displayStatus().text, '待审批');
  assert.equal(ui.selectedSummary().pendingApprovals, 1);
  assert.equal(ui.overview().pendingApprovals, 1);
  assert.match(ui.listHtml(), /待审批 1/);
  assert.match(ui.approvalsPanelHtml(), /data-approve-request="ask"/);
  assert.ok(ui.approvalPoll);
  replies['ai.session'] = detail();
  await ui.refreshSelectedStatus();
  assert.equal(ui.st.approvals.length, 0);
  assert.equal(ui.selectedSummary().pendingApprovals, 0);
  assert.doesNotMatch(ui.listHtml(), /待审批/);
  assert.equal(calls.filter(([op]) => op === 'ai.approve').length, 0);
});

for (const first of ['count', 'status']) {
  test('chat status and transcript count share a read, starting with ' + first, async () => {
    const { ui, replies, calls } = await approvalFixture();
    const pending = Promise.withResolvers();
    replies['ai.session'] = pending.promise;
    const status = () => ui.refreshSelectedStatus();
    const count = () => ui.catchUpTranscript();
    const reads = first === 'count' ? [count(), status()] : [status(), count()];
    assert.deepEqual(calls.map(([op, args]) => [op, args.limit]), [['ai.session', 1]]);
    replies['ai.session'] = { ...blocked(approval('new')), pendingQuestions: [question('new question')] };
    await ui.refreshApprovals(true);
    assert.equal(calls.length, 2);
    pending.resolve(detail(active));
    await Promise.all(reads);
    assert.equal(ui.st.approvals[0].requestId, 'new');
    assert.equal(ui.currentQuestion().request.requestId, 'new question');
    assert.equal(ui.st.approvalNote, '已刷新');
    await ui.refreshSelectedStatus();
    assert.equal(calls.length, 3);
  });
}

test('raw event counts never substitute for an ordinary status probe', async () => {
  const { ui, calls } = await approvalFixture();
  ui.st.view = 'detail';
  await Promise.all([ui.catchUpTranscript(), ui.refreshSelectedStatus()]);
  assert.deepEqual(calls.map(([, args]) => args.withRaw), [true, false]);
});

test('foreground refresh reuses an index already loading, explicit reload can queue one more', async () => {
  const { ui, replies, calls } = await fixture();
  ui.host.agent = () => ({ id: 'one' });
  ui.st.newOpen = true;
  const pending = Promise.withResolvers();
  replies['ai.sessions'] = pending.promise;
  const first = ui.loadSessions(true);
  ui.refreshNow('foreground');
  ui.refreshNow('foreground');
  assert.equal(ui.listPending, false);
  assert.deepEqual(calls.map(([op]) => op), ['ai.sessions']);
  ui.refreshNow();
  assert.equal(ui.listPending, true);
  pending.resolve({ sessions: [], providers: ui.st.providers });
  await first;
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(calls.map(([op]) => op), ['ai.sessions', 'ai.sessions']);
  assert.equal(ui.st.newOpen, true);
});

test('poll ticks cannot starve a slow approvals read and older status pages cannot erase its result', async () => {
  const { ui, replies, calls } = await approvalFixture();
  const status = Promise.withResolvers(), slow = Promise.withResolvers();
  replies['ai.session'] = status.promise;
  const older = ui.refreshSelectedStatus();
  replies['ai.session'] = slow.promise;
  const first = ui.refreshApprovals(false);
  await ui.refreshApprovals(false);
  await ui.refreshApprovals(false);
  assert.equal(calls.filter(([op]) => op === 'ai.session').length, 2);
  slow.resolve(blocked(approval('slow')));
  await first;
  status.resolve(detail());
  await older;
  assert.equal(ui.st.detail.summary.pendingApprovals, 1);
  assert.equal(ui.st.approvals[0].requestId, 'slow');
});

test('a decision while ai.send waits uses its own lock, keeps the draft and cannot be double submitted', async () => {
  const { ui, replies, calls } = await approvalFixture();
  const send = Promise.withResolvers(), ack = Promise.withResolvers();
  replies['ai.send'] = send.promise;
  ui.st.draft = '待确认消息';
  const sending = ui.sendCurrent('send');
  assert.equal(ui.st.busyOp, 'send');
  assert.ok(ui.approvalPoll);
  replies['ai.session'] = blocked(approval('held'));
  await ui.refreshApprovals(false);
  assert.match(ui.approvalListHtml(), /data-approve-scope="once">允许一次/);
  replies['ai.approve'] = ack.promise;
  const answering = ui.approveCurrent('held', 'allow', 'once');
  assert.match(ui.approvalListHtml(), /data-approve-scope="once" disabled/);
  await ui.approveCurrent('held', 'deny', 'once');
  assert.deepEqual(calls.filter(([op]) => op === 'ai.approve'), [
    ['ai.approve', { ...thread, requestId: 'held', decision: 'allow', scope: 'once' }],
  ]);
  ack.resolve(approved('held'));
  await answering;
  assert.equal(ui.st.approvals.length, 0);
  assert.equal(ui.st.busyOp, 'send');
  assert.equal(ui.st.draft, '待确认消息');
  send.resolve({ started: true });
  await sending;
  assert.equal(ui.st.busyOp, '');
  assert.equal(ui.st.draft, '');
});

test('late history cannot restore an approval after a confirmed response or replace another prompt', async () => {
  const ask = approval('first'), next = approval('next');
  const { ui, replies, messages } = await approvalFixture(ask, next);
  const stale = Promise.withResolvers();
  replies['ai.session'] = stale.promise;
  const read = ui.refreshApprovals(false);
  replies['ai.approve'] = approved('first', { decision: 'deny' });
  await ui.approveCurrent('first', 'deny', 'once');
  stale.resolve(blocked(ask));
  await read;
  assert.match(messages[0], /已拒绝/);
  assert.deepEqual(ui.st.approvals, [next]);
  assert.equal(ui.st.detail.summary.pendingApprovals, 1);
  assert.equal(ui.selectedSummary().pendingApprovals, 1);
});

test('missing or mismatched receipts leave the request visible and never report success', async () => {
  for (const fields of [{ answered: false }, { id: 'wrong' }, { requestId: 'wrong' }, { decision: 'deny' }, { scope: 'session' }]) {
    const { ui, replies, messages } = await approvalFixture(approval('ask'));
    replies['ai.approve'] = approved('ask', fields);
    await ui.approveCurrent('ask', 'allow', 'once');
    assert.match(ui.approvalListHtml(), /送达确认/);
    assert.equal(ui.st.approvals.length, 1);
    assert.equal(ui.st.approvalBusy, '');
    assert.deepEqual(messages, []);
  }
});

test('a late success or rejection after switching threads cannot mutate the other approval with the same ID', async () => {
  for (const fails of [false, true]) {
    const { ui, replies, messages } = await approvalFixture(approval('ask'));
    const slow = Promise.withResolvers();
    replies['ai.approve'] = slow.promise;
    const sending = ui.approveCurrent('ask', 'allow', 'once');
    const next = blocked(approval('ask', { id: 'other' }));
    next.summary.id = 'other';
    replies['ai.session'] = next;
    await ui.openSession('codex', 'other');
    ui.st.approvalBusy = 'ask';
    ui.st.busyOp = 'send';
    if (fails) slow.reject(new Error('old error'));
    else slow.resolve(approved('ask'));
    await sending;
    assert.equal(ui.st.busyOp, 'send');
    assert.equal(ui.st.approvalBusy, 'ask');
    assert.equal(ui.st.approvalError, '');
    assert.equal(ui.st.approvals[0].id, 'other');
    assert.deepEqual(messages, []);
  }
});

test('desktop-only and read-only requests are visible but cannot be approved, including direct dispatch', async () => {
  const { ui, calls } = await approvalFixture(
    approval('desk', { source: 'desktop', canRespond: false, details: '变更 <abc>' }),
    approval('foreign', { id: 'foreign' }),
  );
  assert.match(ui.approvalListHtml(), /Codex 桌面端.*变更 &lt;abc&gt;.*桌面端处理/s);
  assert.doesNotMatch(ui.approvalListHtml(), /data-approve-request=|foreign/);
  await ui.approveCurrent('desk', 'allow', 'once');
  await ui.approveCurrent('foreign', 'allow', 'once');
  ui.host.canWrite = () => false;
  ui.syncApprovals(blocked(approval('writable')), ++ui.snapshotClock);
  assert.match(ui.approvalListHtml(), /只读.*data-approve-request="writable"[^>]*disabled/s);
  await ui.approveCurrent('writable', 'deny', 'once');
  assert.deepEqual(calls, []);
});

test('permission scope, session choice and denial follow the offered actions with a full, escaped command', async () => {
  const command = 'a'.repeat(1024) + '\n<script>last line</script>';
  const { ui, calls, replies } = await approvalFixture(approval('p', {
    source: 'desktop', kind: 'permissions', command, canDeny: false, canAllowSession: false, details: '/work/<folder>',
  }));
  const html = ui.approvalListHtml();
  assert.match(html, /本轮允许/);
  assert.match(html, /a{1024}\n&lt;script&gt;last line&lt;\/script&gt;/);
  assert.match(html, /\/work\/&lt;folder&gt;/);
  assert.doesNotMatch(html, /本会话允许|允许一次|>拒绝|<script>/);
  await ui.approveCurrent('p', 'allow', 'session');
  await ui.approveCurrent('p', 'deny', 'once');
  assert.deepEqual(calls, []);
  replies['ai.approve'] = approved('p');
  await ui.approveCurrent('p', 'allow', 'once');
  assert.deepEqual(calls, [['ai.approve', { ...thread, requestId: 'p', decision: 'allow', scope: 'once' }]]);
});

test('a session-only offer never implies one-time permission or a cancel decision', async () => {
  const { ui, replies, calls } = await approvalFixture(approval('session-only', {
    canAllow: false, canAllowSession: true, canDeny: false,
  }));
  assert.match(ui.approvalListHtml(), /本会话允许/);
  assert.doesNotMatch(ui.approvalListHtml(), /允许一次|拒绝/);
  await ui.approveCurrent('session-only', 'allow', 'once');
  await ui.approveCurrent('session-only', 'deny', 'once');
  assert.deepEqual(calls, []);
  replies['ai.approve'] = approved('session-only', { scope: 'session' });
  await ui.approveCurrent('session-only', 'allow', 'session');
  assert.deepEqual(calls, [['ai.approve', { ...thread, requestId: 'session-only', decision: 'allow', scope: 'session' }]]);
});

test('repeated snapshots keep the same approval controls and scrollable command in the DOM', async t => {
  const { ui } = await approvalFixture(approval('ask'));
  let replacements = 0;
  const wrap = { dataset: {}, classList: { toggle() {} }, set innerHTML(_) { replacements++; } };
  t.mock.method(document, 'getElementById', id => id === 'ai-approvals' ? wrap : null);
  ui.paintApprovals();
  await ui.refreshApprovals(false);
  ui.paintControls();
  assert.equal(replacements, 1);
  ui.host.canWrite = () => false;
  ui.paintControls();
  assert.equal(replacements, 2);
});

test('the default explorer surfaces blocked background subagents and marks collapsed groups', async () => {
  const { ui } = await approvalFixture();
  ui.st.sessions.push(
    { ...thread, id: 'unrelated', kind: 'subagent', origin: 'headless' },
    { ...thread, id: 'held', kind: 'subagent', origin: 'headless', pendingApprovals: 2 },
  );
  const html = ui.listHtml();
  assert.match(html, /data-session-id="held".*待审批 2/s);
  assert.doesNotMatch(html, /data-session-id="unrelated"/);
  const key = html.match(/data-group-toggle="([^"]+)"/)[1];
  ui.st.collapsedGroups.add(key);
  assert.match(ui.listHtml(), /待审批 2/);
});

const queueItem = { id: 'item-A', text: '  queued <text> ' + '字'.repeat(300) + ' end  ', status: 'queued', canSteer: true };

test('Codex explains when steering is unavailable and checks write permission again at dispatch', async () => {
  const { ui, calls } = await fixture();
  assert.match(ui.composerHtml(), /id="ai-btn-steer"[^>]*disabled/);
  assert.match(ui.runLineHtml(), /当前没有运行中的回合/);
  ui.st.detail.summary = { ...ui.st.detail.summary, ...active };
  ui.st.draft = 'do something';
  assert.deepEqual(ui.controlReasons('steer'), []);
  ui.host.canWrite = () => false;
  await ui.steerCurrent();
  assert.match(ui.st.lastError, /只读/);
  assert.equal(ui.st.draft, 'do something');
  assert.deepEqual(calls, []);
});

for (const [owner, hint] of [['desktop', /桌面端.*排队.*引导/], ['cli', /命令行.*排队/]]) {
  test(`a ${owner} turn explains the alternative without automatically queueing input`, async () => {
    const { ui, calls } = await fixture(detail({ ...active, steerTarget: owner }));
    ui.st.draft = 'do not queue';
    assert.match(ui.runLineHtml(), hint);
    assert.match(ui.composerHtml(), /id="ai-btn-steer"[^>]*disabled/);
    assert.deepEqual(ui.controlReasons('queue'), []);
    await ui.steerCurrent();
    assert.equal(ui.st.runState, 'running');
    assert.equal(ui.st.draft, 'do not queue');
    assert.deepEqual(calls, []);
  });
}

test('a waiting submission cannot block a separate active turn or be consumed by a draft steer', async () => {
  const held = { id: parked.pendingId, text: 'waiting', status: 'queued' };
  const { ui, replies, calls } = await fixture(detail({ ...active, ...parked }, [held]));
  ui.st.draft = '  direction  ';
  replies['ai.steer'] = { steered: true, turnId: active.activeTurnId };
  assert.match(ui.composerHtml(), /点击「引导」/);
  assert.doesNotMatch(ui.composerHtml(), /id="ai-btn-steer"[^>]*disabled|data-steer-queue/);
  assert.ok(ui.controlReasons('send').length && ui.controlReasons('queue').length);
  await ui.steerCurrent();
  assert.deepEqual(calls, [['ai.steer', { ...thread, text: 'direction', expectedTurnId: active.activeTurnId }]]);
  assert.equal(ui.st.draft, '');
  assert.deepEqual(ui.st.queue, [held]);
  assert.equal(ui.st.runState, 'running');
  assert.match(ui.writerWaitHtml(), /取消等待/);
});

test('legacy agents still receive text only, and only a positive acknowledgement clears a draft', async () => {
  const { ui, replies, calls } = await fixture(detail({ status: 'active' }));
  ui.st.draft = '  unchanged  ';
  for (const reply of [new Error('BUSY'), undefined, { steered: false }, { steered: 'true' }]) {
    replies['ai.steer'] = reply;
    await ui.steerCurrent();
    assert.equal(ui.st.draft, '  unchanged  ');
    assert.equal(ui.st.runState, 'running');
    assert.match(ui.st.lastError, /保留草稿.*排队/);
    assert.equal(ui.st.busyOp, '');
  }
  replies['ai.steer'] = { steered: true };
  await ui.steerCurrent();
  assert.equal(ui.st.draft, '');
  assert.equal(ui.st.lastError, '');
  assert.deepEqual(calls, Array(5).fill(['ai.steer', { ...thread, text: 'unchanged' }]));
});

test('steering and queueing a draft never silently discard an attachment', async () => {
  const { ui, calls } = await fixture(detail(active));
  ui.st.draft = 'with image';
  ui.st.attachments = [{ name: 'file.png' }];
  assert.match(ui.composerHtml(), /引导只支持文字/);
  await ui.steerCurrent();
  await ui.sendCurrent('queue');
  assert.equal(ui.st.draft, 'with image');
  assert.equal(ui.st.attachments.length, 1);
  assert.deepEqual(calls, []);
  ui.removeAttachment(0);
  assert.deepEqual(ui.controlReasons('steer'), []);
});

const screenshot = { name: 'screen.png', mime: 'image/png', dataBase64: 'AQIDBA==' };

async function imageFixture(provider = 'codex', extra = active) {
  const result = await fixture(detail({ provider, ...extra }));
  const [descriptor] = result.ui.st.providers;
  descriptor.id = provider;
  descriptor.capabilities.queueAttachments = true;
  result.ui.st.attachments = [{ ...screenshot }];
  return result;
}

for (const provider of ['codex', 'dsh']) {
  test(`${provider} sends text and all images through ai.queue and keeps only counts in queue previews`, async () => {
    const { ui, calls, replies } = await imageFixture(provider);
    ui.st.draft = '  text <tag>  ';
    ui.st.providers[0].capabilities.modelSwitch = provider === 'codex';
    ui.st.providers[0].capabilities.queueModelSwitch = provider === 'codex';
    if (provider === 'codex') ui.st.modelOverride = 'queued-model';
    ui.st.attachments.push({ ...screenshot, name: 'second.png' });
    const attachments = structuredClone(ui.st.attachments);
    assert.deepEqual(ui.controlReasons('queue'), []);
    assert.match(ui.composerHtml(), /id="ai-btn-queue"[^>]*title="将 2 张图片/);
    replies['ai.queue'] = { queued: true };
    const pending = ui.sendCurrent('queue');
    ui.onLiveEvent({ seq: 1e12 + 1, kind: 'queue.enqueue', text: 'text <tag>', control: { images: 2, live: true } });
    await pending;
    assert.deepEqual(calls, [['ai.queue', { ...thread, provider, text: 'text <tag>', attachments,
      ...(provider === 'codex' && { model: 'queued-model' }) }]]);
    assert.equal(ui.st.draft, '');
    assert.deepEqual(ui.st.attachments, []);
    assert.equal(ui.st.queue.length, 1);
    assert.equal(ui.st.queue[0].images, 2);
    assert.doesNotMatch(JSON.stringify(ui.st.queue), /screen\.png|AQIDBA==/);
    assert.match(ui.queueHtml(), /2 张图片 · text &lt;tag&gt;/);
    assert.doesNotMatch(ui.queueHtml(), /立即引导/);
    replies['ai.session'] = detail({ provider, ...active }, [{ text: '', images: 3, status: 'queued' }]);
    await ui.refreshSelectedStatus();
    assert.match(ui.queueHtml(), /3 张图片/);
  });

  test(`${provider} accepts just an image for direct send and idle queue dispatch`, async () => {
    for (const mode of ['send', 'queue']) {
      const { ui, calls, replies } = await imageFixture(provider, {});
      ui.st.draft = '  ';
      replies['ai.' + mode] = mode === 'send' ? { started: true } : { queued: false, dispatched: true };
      await ui.sendCurrent(mode);
      assert.deepEqual(calls, [['ai.' + mode, { ...thread, provider, text: '', attachments: [screenshot] }]]);
      assert.equal(ui.st.runState, 'running');
      assert.deepEqual(ui.st.queue, []);
      assert.deepEqual(ui.st.events, []);
      assert.deepEqual(ui.st.attachments, []);
      await ui.sendCurrent(mode);
      assert.equal(calls.length, 1);
    }
  });

  test(`${provider} checks explicit image queue support at dispatch and retains legacy direct send`, async () => {
    const { ui, calls, replies } = await imageFixture(provider);
    const caps = ui.st.providers[0].capabilities;
    ui.st.draft = 'with image';
    for (const supported of [undefined, false, 'true']) {
      caps.queueAttachments = supported;
      assert.match(ui.composerHtml(), /id="ai-btn-queue"[^>]*disabled[^>]*不支持图片排队/);
      assert.match(ui.runLineHtml(), /不支持图片排队/);
      await ui.sendCurrent('queue');
    }
    ui.st.draft = '';
    await ui.sendCurrent('send');
    assert.deepEqual(calls, []);
    assert.deepEqual(ui.st.attachments, [screenshot]);
    ui.st.draft = 'text required';
    replies['ai.send'] = { started: true };
    await ui.sendCurrent('send');
    assert.deepEqual(calls, [['ai.send', { ...thread, provider, text: 'text required', attachments: [screenshot] }]]);
  });
}

test('an image-only Codex queue item moves by ticket without copying another image or requiring text', async () => {
  const { ui, calls, replies } = await imageFixture();
  await ui.steerCurrent();
  assert.deepEqual(calls, []);
  replies['ai.queue'] = { queued: true, queueId: 'image-ticket' };
  await ui.sendCurrent('queue');
  assert.match(ui.steerQueueHtml(), /1 张图片.*data-steer-queue="image-ticket"/);
  assert.match(ui.queueHtml(), /1 张图片.*立即引导/);
  ui.st.attachments = [{ ...screenshot, name: 'unrelated.png' }];
  ui.st.draft = 'next draft';
  replies['ai.steer'] = { steered: true };
  await ui.steerCurrent('image-ticket');
  assert.deepEqual(calls[1], ['ai.steer', { ...thread, text: '', queueId: 'image-ticket', expectedTurnId: active.activeTurnId }]);
  assert.equal(ui.st.attachments[0].name, 'unrelated.png');
  assert.equal(ui.st.draft, 'next draft');
  assert.equal(ui.st.queue.length, 0);
});

test('an unconfirmed image never disappears or creates a phantom queue entry', async () => {
  const { ui, replies } = await imageFixture();
  ui.st.draft = '  draft  ';
  for (const mode of ['send', 'queue']) {
    for (const failure of [new Error('busy'), undefined, {}, { queued: false }, { queued: 'true', dispatched: 'true' }]) {
      replies['ai.' + mode] = failure;
      await ui.sendCurrent(mode);
      assert.ok(ui.st.lastError);
      assert.equal(ui.st.draft, '  draft  ');
      assert.deepEqual(ui.st.attachments, [screenshot]);
      assert.deepEqual(ui.st.queue, []);
      assert.deepEqual(ui.st.events, []);
    }
  }
  replies['ai.send'] = { queued: true, ...parked };
  await ui.sendCurrent('send');
  assert.match(ui.steerQueueHtml(), /1 张图片 · draft/);
  assert.doesNotMatch(ui.writerWaitHtml(), /1 张图片 · draft/);
  assert.deepEqual(ui.st.attachments, []);
});

test('a late image acknowledgement clears only the submitted files, even if names and bytes match', async () => {
  for (const mode of ['send', 'queue']) {
    const { ui, replies, calls } = await imageFixture();
    const response = Promise.withResolvers();
    replies['ai.' + mode] = response.promise;
    ui.st.draft = 'first';
    const pending = ui.sendCurrent(mode);
    await ui.sendCurrent(mode);
    const next = { ...screenshot };
    ui.st.attachments.push(next);
    ui.st.draft = 'later';
    response.resolve(mode === 'send' ? { started: true } : { queued: true });
    await pending;
    assert.deepEqual(calls, [['ai.' + mode, { ...thread, text: 'first', attachments: [screenshot] }]]);
    assert.equal(ui.st.draft, 'later');
    assert.equal(ui.st.attachments.length, 1);
    assert.equal(ui.st.attachments[0], next);
  }
});

test('switching sessions while an image queues cannot clear or unlock the next upload', async () => {
  const { ui, replies } = await imageFixture();
  const response = Promise.withResolvers();
  replies['ai.queue'] = response.promise;
  const pending = ui.sendCurrent('queue');
  replies['ai.session'] = detail({ id: 'another' });
  await ui.openSession('codex', 'another');
  assert.equal(ui.st.busyOp, '');
  ui.st.busyOp = 'attach';
  ui.st.attachments = [{ ...screenshot }];
  response.resolve({ queued: true });
  await pending;
  assert.equal(ui.st.busyOp, 'attach');
  assert.deepEqual(ui.st.attachments, [screenshot]);
  assert.deepEqual(ui.st.queue, []);
});

test('image selection respects 8 MiB per file, 20 MiB combined and at most eight images', async (t) => {
  const { ui, messages } = await imageFixture();
  const previous = globalThis.FileReader;
  globalThis.FileReader = class {
    readAsDataURL() { this.result = 'data:image/png;base64,AQIDBA=='; this.onload(); }
  };
  t.after(() => { if (previous) globalThis.FileReader = previous; else delete globalThis.FileReader; });
  const MiB = 1024 * 1024;
  const file = (size) => ({ name: 'screen.png', type: 'image/png', size });
  await ui.addAttachments([file(8 * MiB + 1), file(8 * MiB), file(8 * MiB), file(4 * MiB), file(4 * MiB - 4)]);
  assert.equal(ui.st.attachments.length, 4);
  assert.match(messages[0], /8 MiB/);
  assert.match(messages[1], /20 MiB/);
  await ui.addAttachments(Array.from({ length: 5 }, () => file(10)));
  assert.equal(ui.st.attachments.length, 8);
  assert.match(messages.at(-1), /最多 8 张图片/);
});

test('pasting a screenshot keeps ordinary paste intact and waits for the image read before queueing', async (t) => {
  const { ui, calls, replies } = await imageFixture();
  ui.st.attachments = [];
  ui.st.draft = 'see this';
  const draft = { value: ui.st.draft };
  t.mock.method(document, 'getElementById', (id) => id === 'ai-draft' ? draft : null);
  ui.bindDetail();
  const previous = globalThis.FileReader;
  let finish;
  globalThis.FileReader = class {
    readAsDataURL() { finish = () => { this.result = 'data:image/png;base64,AQIDBA=='; this.onload(); }; }
  };
  t.after(() => { if (previous) globalThis.FileReader = previous; else delete globalThis.FileReader; });
  let prevented = 0;
  const paste = (files) => draft.onpaste({ clipboardData: { files, getData: () => '' }, preventDefault() { prevented++; } });
  paste([]);
  assert.equal(prevented, 0);
  paste([{ name: screenshot.name, type: screenshot.mime, size: 4 }]);
  assert.equal(prevented, 1);
  await ui.sendCurrent('queue');
  assert.deepEqual(calls, []);
  finish();
  await new Promise((resolve) => setImmediate(resolve));
  replies['ai.queue'] = { queued: true };
  await ui.sendCurrent('queue');
  assert.deepEqual(calls, [['ai.queue', { ...thread, text: 'see this', attachments: [screenshot] }]]);
});

test('guidance waits for a pending attachment read and the file cannot leak to a new selection', async (t) => {
  const { ui, calls, replies } = await fixture(detail(active));
  const previous = globalThis.FileReader;
  let finish;
  globalThis.FileReader = class {
    readAsDataURL() {
      finish = () => { this.result = 'data:image/png;base64,AA=='; this.onload(); };
    }
  };
  t.after(() => {
    if (previous) globalThis.FileReader = previous;
    else delete globalThis.FileReader;
  });
  ui.st.draft = 'keep me';
  const adding = ui.addAttachments([{ name: 'image.png', type: 'image/png', size: 1 }]);
  await ui.steerCurrent();
  assert.deepEqual(calls, []);
  replies['ai.session'] = detail({ ...active, id: 'new' });
  await ui.openSession('codex', 'new');
  finish();
  await adding;
  assert.equal(ui.st.busyOp, '');
  assert.deepEqual(ui.st.attachments, []);
});

test('a successful promotion sends the entire matching item once, preserves other items and ignores the new draft', async () => {
  const other = { ...queueItem, id: 'item-B' };
  const native = { id: 'native-C', text: 'external', status: 'queued' };
  const status = { ...active, nativeQueued: 1 };
  const { ui, replies, calls } = await fixture(detail(status, [queueItem, other, native]));
  ui.st.draft = 'unsent input';
  ui.st.attachments = [{ name: 'new.png' }];
  for (const html of [ui.queueHtml(), ui.composerHtml()]) {
    assert.match(html, /data-steer-queue="item-A"[^>]*>立即引导/);
    assert.doesNotMatch(html, /data-steer-queue="native-C"|<text>/);
  }
  replies['ai.steer'] = { steered: true };
  replies['ai.session'] = detail(status, [other, native]);
  await Promise.all([ui.steerCurrent(queueItem.id), ui.steerCurrent(other.id), ui.sendCurrent('send')]);
  assert.deepEqual(calls[0], ['ai.steer', { ...thread, text: queueItem.text, queueId: queueItem.id, expectedTurnId: active.activeTurnId }]);
  assert.deepEqual(calls.map(([op]) => op), ['ai.steer', 'ai.session']);
  assert.equal(ui.st.draft, 'unsent input');
  assert.deepEqual(ui.st.attachments, [{ name: 'new.png' }]);
  assert.deepEqual(ui.st.queue, [other, native]);
  assert.equal(ui.st.detail.summary.queued, 2);
  assert.equal(ui.st.detail.summary.nativeQueued, 1);
  assert.equal(ui.st.runState, 'running');
});

test('a failed promotion leaves the queue and draft intact and cannot promote unidentified or stale items', async () => {
  const items = [queueItem, { ...queueItem, id: 'finished', status: 'delivered' },
    { ...queueItem, id: 'external', canSteer: false }, { ...queueItem, id: undefined }];
  const { ui, replies, calls } = await fixture(detail(active, items));
  ui.st.draft = 'new draft';
  for (const id of ['finished', 'external', 'missing', '']) await ui.steerCurrent(id);
  assert.deepEqual(calls, []);
  assert.equal(ui.queueHtml().match(/立即引导/g)?.length, 1);
  replies['ai.steer'] = new Error('turn changed');
  await ui.steerCurrent(queueItem.id);
  assert.deepEqual(ui.st.queue, items.filter((item) => item.status === 'queued'));
  assert.equal(ui.st.draft, 'new draft');
  assert.equal(ui.st.runState, 'running');
  assert.match(ui.st.lastError, /turn changed/);
});

test('local queue acknowledgements supply an immediate promotion handle while native queues never do', async () => {
  for (const nativeQueued of [false, true]) {
    const { ui, replies } = await fixture(detail(active));
    ui.st.draft = 'next';
    replies['ai.queue'] = { queued: true, queueId: 'local', nativeQueued };
    await ui.sendCurrent('queue');
    assert.equal(ui.st.runState, 'running');
    assert.equal(ui.st.queue.length, 1);
    assert.equal(ui.composerHtml().includes('data-steer-queue="local"'), !nativeQueued);
    assert.equal(ui.queueHtml().includes('立即引导'), !nativeQueued);
  }
});

test('native, held and local FIFO entries are visible in order, even with no ticket or no text', async () => {
  const rows = [
    { id: 'native', status: 'queued', images: 2, text: 'native <message>' },
    { images: 1, text: '' },
    { id: parked.pendingId, text: 'held message', canSteer: true, status: 'queued' },
    { ...queueItem, text: 'only local' },
    { text: 'already sent', status: 'delivered' }, { text: 'already moved', status: 'steered' },
  ];
  const { ui } = await fixture(detail({ ...active, ...parked, nativeQueued: 2 }, rows));
  for (const html of [ui.steerQueueHtml(), ui.queueHtml()]) {
    assert.match(html, /2 张图片 · native &lt;message&gt;.*1 张图片.*held message.*only local/s);
    assert.equal(html.match(/data-queue-state="native"/g).length, 2);
    assert.equal(html.match(/data-queue-state="waiting"/g).length, 1);
    assert.deepEqual(html.match(/data-steer-queue="[^"]+"/g), ['data-steer-queue="item-A"']);
    assert.doesNotMatch(html, /already sent|already moved/);
  }
  assert.match(ui.runLineHtml(), /队列 4/);
  assert.equal(ui.composerHtml().match(/held message/g).length, 1);
  ui.host.canWrite = () => false;
  assert.match(ui.composerHtml(), /held message/);
  assert.doesNotMatch(ui.composerHtml() + ui.queueHtml(), /data-steer-queue|在分支继续|取消等待/);
});

test('long queues keep FIFO order in both views and later items are accessible', async () => {
  const items = Array.from({ length: 35 }, (_, i) => ({ text: 'entry ' + (i + 1), status: 'queued' }));
  const { ui } = await fixture(detail({}, items));
  assert.equal(ui.steerQueueHtml().match(/class="ai-steer-item"/g).length, 35);
  assert.match(ui.queueHtml(), /entry 1<.*entry 20<.*加载更多/s);
  assert.doesNotMatch(ui.queueHtml(), /entry 35/);
  ui.st.queueWindow = 40;
  assert.match(ui.queueHtml(), /entry 1<.*entry 35</s);
  assert.doesNotMatch(ui.queueHtml(), /加载更多/);
});

function managed(id, queueGroup = 'local', extra = {}) {
  return { id, status: 'queued', text: id, queueGroup, queueVersion: queueGroup + '-1', ...extra };
}

test('both queue views expose only versioned, unambiguous items and keep movement inside the full group', async () => {
  const rows = [
    managed('only', 'native'), managed('a', 'local', { canEditText: false }), managed('b'),
    { ...queueItem, id: 'old' }, managed('unidentified', 'waiting', { id: '' }),
    managed('1', 'acp'), managed('2', 'acp', { queueVersion: 'different' }),
    managed('same', 'cli'), managed('same', 'cli'), managed('x', 'unknown'),
  ];
  const { ui } = await fixture(detail(active, rows));
  for (const html of [ui.steerQueueHtml(), ui.queueHtml()]) {
    assert.equal(html.match(/data-queue-edit/g).length, 2);
    assert.deepEqual(html.match(/data-queue-id="[^"]+"/g), ['data-queue-id="only"', 'data-queue-id="a"', 'data-queue-id="b"']);
    const [only, first, last] = html.split('data-queue-id=').slice(1);
    assert.doesNotMatch(only, /data-queue-move/);
    assert.doesNotMatch(first, /data-queue-edit/);
    for (const move of ['top', 'up', 'down', 'bottom']) {
      const disabled = new RegExp(`data-queue-move="${move}"[^>]*disabled`);
      assert.equal(disabled.test(first), ['top', 'up'].includes(move));
      assert.equal(disabled.test(last), ['bottom', 'down'].includes(move));
    }
  }
  ui.st.queue = Array.from({ length: 21 }, (_, i) => managed('id-' + i));
  const lastShown = ui.queueHtml().split('data-queue-id="id-19"')[1];
  assert.doesNotMatch(lastShown, /data-queue-move="(down|bottom)"[^>]*disabled/);
  ui.host.canWrite = () => false;
  assert.doesNotMatch(ui.steerQueueHtml() + ui.queueHtml(), /data-queue-(edit|move|id)/);
  ui.host.canWrite = () => true;
  ui.host.hasCap = () => false;
  assert.doesNotMatch(ui.steerQueueHtml() + ui.queueHtml(), /data-queue-(edit|move|id)/);
});

test('queue edits wait for the complete acknowledgement, preserve images and drafts, and outrank stale polls', async () => {
  const native = managed('a', 'native');
  const held = managed(parked.pendingId, 'waiting');
  const local = managed('a', 'local', { images: 2 });
  const rows = [native, held, local];
  const before = detail({ ...active, ...parked, nativeQueued: 1 }, rows);
  const { ui, calls, replies } = await fixture(before);
  ui.st.draft = 'draft';
  ui.st.attachments = [{ name: 'another.png' }];
  const stale = Promise.withResolvers();
  replies['ai.session'] = stale.promise;
  const status = ui.refreshSelectedStatus();
  const history = ui.loadSessionPage(true);
  const pending = Promise.withResolvers();
  replies['ai.updateQueue'] = pending.promise;
  const text = '  你好\n\n<keep>  ';
  const save = ui.updateQueue(local, { text });
  assert.deepEqual(ui.st.queue, rows);
  assert.match(await ui.updateQueue(local, { text }), /请等待/);
  assert.deepEqual(calls.filter(([op]) => op === 'ai.updateQueue'), [
    ['ai.updateQueue', { ...thread, queueId: 'a', queueGroup: 'local', queueVersion: 'local-1', text }],
  ]);
  const after = [native, held, { ...local, queueVersion: 'local-2', text }];
  pending.resolve({ ...thread, queue: after });
  assert.equal(await save, '');
  stale.resolve(before);
  await Promise.all([status, history]);
  assert.deepEqual(ui.st.queue, after);
  assert.deepEqual(ui.st.detail.queue, after);
  assert.equal(ui.st.detail.summary.nativeQueued, 1);
  assert.equal(ui.st.detail.summary.pendingId, parked.pendingId);
  assert.match(ui.writerWaitHtml(), /取消等待/);
  assert.equal(ui.st.draft, 'draft');
  assert.deepEqual(ui.st.attachments, [{ name: 'another.png' }]);
  assert.equal(ui.st.busyOp, '');
});

for (const [provider, queueGroup, move, target, order] of [
  ['codex', 'native', 'up', 'b', 'bac'], ['codex', 'local', 'down', 'b', 'acb'],
  ['dsh', 'acp', 'top', 'c', 'cab'], ['dsh', 'cli', 'bottom', 'a', 'bca'],
]) {
  test(`${provider} ${queueGroup} can move ${move} by ticket, with no implicit send or steer`, async () => {
    const rows = [...'abc'].map(id => managed(id, queueGroup, { canEditText: false }));
    const { ui, calls, replies } = await fixture(detail({ provider }, rows));
    const item = rows.find(row => row.id === target);
    const queue = [...order].map(id => ({ ...rows.find(row => row.id === id), queueVersion: 'v2' }));
    replies['ai.updateQueue'] = { ...thread, provider, queue };
    assert.equal(await ui.updateQueue(item, { move }), '');
    assert.deepEqual(calls, [['ai.updateQueue', { ...thread, provider, queueGroup, queueId: target, queueVersion: item.queueVersion, move }]]);
    assert.deepEqual(ui.st.queue, queue);
    assert.equal(ui.st.detail.summary.queued, 3);
    assert.equal(ui.st.runState, 'queued');
  });
}

test('dispatch rechecks versions, editability, write access, text and group boundaries', async () => {
  const item = managed('hold', 'waiting');
  const { ui, replies, calls } = await fixture(detail({}, [item, managed('other')]));
  for (const change of [{ move: 'up' }, { move: 'bottom' }, { text: ' \n' }, { text: '\0' }, { text: 'x'.repeat(262145) }]) {
    assert.ok(await ui.updateQueue(item, change));
  }
  ui.host.canWrite = () => false;
  assert.match(await ui.updateQueue(item, { text: 'x' }), /只读/);
  ui.host.canWrite = () => true;
  for (const delta of [{ canEditText: false }, { queueVersion: 'v2' }, { queueGroup: 'native' }]) {
    replies['ai.session'] = detail({}, [{ ...item, ...delta }, managed('other')]);
    await ui.refreshSelectedStatus();
    assert.deepEqual(ui.st.queue[0], { ...item, ...delta });
    assert.ok(await ui.updateQueue(item, { text: 'x' }));
  }
  assert.deepEqual(calls.map(([op]) => op), ['ai.session', 'ai.session', 'ai.session']);
});

test('a refused, missing, mismatched or incomplete queue receipt never changes the local row', async () => {
  const item = managed('a', 'local', { images: 1 });
  const edited = { ...item, text: '', queueVersion: 'v2' };
  const { ui, replies } = await fixture(detail({}, [item]));
  for (const reply of [new Error('BUSY'), undefined, { ...thread, queue: [] }, { ...thread, queue: [item] },
    { ...thread, id: 'wrong', queue: [edited] }, { ...thread, queue: [{ ...edited, images: 0 }] }]) {
    replies['ai.updateQueue'] = reply;
    assert.ok(await ui.updateQueue(item, { text: '' }));
    assert.deepEqual(ui.st.queue, [item]);
    assert.equal(ui.st.busyOp, '');
  }
  replies['ai.updateQueue'] = { ...thread, queue: [edited] };
  assert.equal(await ui.updateQueue(item, { text: '' }), '');
  assert.match(ui.queueHtml(), /1 张图片/);
});

function queueEditorDom(t) {
  const original = globalThis.document;
  const input = Object.assign(new EventTarget(), { focus() {} });
  const save = {}, cancel = {}, error = {};
  const elements = { '#ai-queue-edit-text': input, '#ai-queue-edit-save': save, '#ai-queue-edit-cancel': cancel, '#ai-queue-edit-error': error };
  const dialog = {
    setAttribute() {}, showModal() {}, close() {}, remove() { this.isConnected = false; },
    querySelector: key => elements[key],
  };
  globalThis.document = { ...original, createElement: () => dialog, body: { append(el) { el.isConnected = true; } } };
  t.after(() => { globalThis.document = original; });
  return { input, save, cancel, error, dialog };
}

test('queue editor keeps IME text and line breaks through failed saves and live version conflicts', async t => {
  const item = managed('q', 'local', { text: '<old>\nnext', images: 2 });
  const { ui, replies, calls } = await fixture(detail({}, [item]));
  const { input, save, cancel, error, dialog } = queueEditorDom(t);
  ui.editQueued(item);
  assert.equal(input.value, item.text);
  assert.match(dialog.innerHTML, /2 张图片/);
  assert.doesNotMatch(dialog.innerHTML, /<old>|<form/);
  assert.equal(save.disabled, true);
  input.dispatchEvent(new Event('compositionstart'));
  const text = '  第一行\n第二行  ';
  input.value = text;
  input.oninput();
  await save.onclick();
  assert.deepEqual(calls, []);
  input.dispatchEvent(new Event('compositionend'));
  assert.equal(save.disabled, false);
  replies['ai.updateQueue'] = new Error('QUEUE_CONFLICT');
  await save.onclick();
  assert.match(error.textContent, /QUEUE_CONFLICT/);
  assert.equal(input.value, text);
  assert.equal(dialog.isConnected, true);
  assert.equal(ui.st.busyOp, '');
  replies['ai.session'] = detail({}, [{ ...item, queueVersion: 'v2' }]);
  await ui.refreshSelectedStatus();
  assert.match(error.textContent, /队列已变化/);
  assert.equal(save.disabled, true);
  await save.onclick();
  assert.equal(input.value, text);
  assert.equal(calls[0][1].text, text);
  assert.deepEqual(calls.map(([op]) => op), ['ai.updateQueue', 'ai.session']);
  cancel.onclick();
  assert.equal(dialog.isConnected, false);
});

test('switching threads during save closes the editor and a late result cannot change or unlock a new session', async t => {
  const item = managed('q');
  const { ui, replies } = await fixture(detail({}, [item]));
  const { input, save, dialog } = queueEditorDom(t);
  ui.editQueued(item);
  input.value = 'updated';
  input.oninput();
  const pending = Promise.withResolvers();
  replies['ai.updateQueue'] = pending.promise;
  const saveOld = save.onclick();
  assert.equal(input.readOnly, true);
  replies['ai.session'] = detail({ id: 'other' }, [managed('another')]);
  await ui.openSession('codex', 'other');
  assert.equal(dialog.isConnected, false);
  assert.equal(ui.st.busyOp, '');
  ui.st.busyOp = 'send';
  pending.resolve({ ...thread, queue: [{ ...item, text: 'updated', queueVersion: 'v2' }] });
  await saveOld;
  assert.deepEqual(ui.st.queue, [managed('another')]);
  assert.equal(ui.st.busyOp, 'send');
});

test('editing an image-only message ignores whitespace and the editor closes on machine reset', async t => {
  const item = managed('q', 'native', { images: 1, text: '' });
  const { ui, calls } = await fixture(detail({}, [item]));
  const { input, save, dialog } = queueEditorDom(t);
  ui.editQueued(item);
  input.value = ' \n';
  input.oninput();
  assert.equal(save.disabled, true);
  input.value = 'caption';
  input.oninput();
  assert.equal(save.disabled, false);
  ui.reset();
  assert.equal(dialog.isConnected, false);
  assert.equal(ui.queueEditor, undefined);
  assert.deepEqual(calls, []);
});

test('full multiline queue text stays open across refreshes and follows just its own ticket', async (t) => {
  const row = { id: 'a', text: 'first\n' + 'x'.repeat(280) + '\nlast <script> &', images: 1, status: 'queued' };
  const another = { id: 'b', text: 'different', status: 'queued' };
  const { ui, replies } = await fixture(detail(active, [row]));
  const el = { innerHTML: '', scrollTop: 0, querySelector: () => null };
  t.mock.method(document, 'getElementById', (id) => id === 'ai-steer-queue' ? el : null);
  ui.bindDetail();
  ui.paintQueue();
  assert.doesNotMatch(el.innerHTML, /last/);
  const clickPreview = (index) => el.onclick({ target: { closest: () => ({ dataset: { queuePreview: String(index) } }) } });
  clickPreview(0);
  assert.match(el.innerHTML, /ai-queue-full">1 张图片 · first\nx+\nlast &lt;script&gt; &amp;/);
  const expanded = ui.st.expandedQueue;
  await ui.refreshSelectedStatus();
  assert.equal(ui.st.expandedQueue, expanded);
  replies['ai.session'] = detail(active, [another, row]);
  await ui.refreshSelectedStatus();
  assert.match(el.innerHTML, /data-queue-preview="1" aria-expanded="true"/);
  clickPreview(1);
  assert.doesNotMatch(el.innerHTML, /ai-queue-full/);
  clickPreview(1);
  replies['ai.session'] = detail(active, [another, { ...row, text: 'replaced' }]);
  await ui.refreshApprovals(false);
  assert.match(el.innerHTML, /replaced/);
  assert.doesNotMatch(el.innerHTML, /ai-queue-full|first/);
});

test('DSH queues refresh and drain even without image support, a queue count or an active turn', async () => {
  const dsh = { provider: 'dsh' };
  const { ui, replies } = await fixture(detail(dsh));
  ui.st.draft = 'do not touch';
  replies['ai.session'] = detail({ ...dsh, queued: 0 }, [{ text: 'from desktop' }]);
  await ui.refreshSelectedStatus();
  assert.match(ui.steerQueueHtml(), /from desktop/);
  assert.equal(ui.st.runState, 'queued');
  replies['ai.session'] = detail(dsh, [{ text: '', images: 3, target: 'next-step' }]);
  ui.onLiveEvent({ seq: 1e12 + 3, kind: 'queue.enqueue', text: 'event is not a second item', control: { live: true } });
  await new Promise((resolve) => setImmediate(resolve));
  assert.match(ui.steerQueueHtml(), /下一步.*3 张图片/s);
  assert.doesNotMatch(ui.steerQueueHtml(), /from desktop|second item|立即引导/);
  replies['ai.session'] = detail(dsh);
  await ui.refreshSelectedStatus();
  assert.equal(ui.steerQueueHtml(), '');
  assert.equal(ui.st.runState, 'idle');
  assert.equal(ui.st.draft, 'do not touch');
});

test('a late transcript cannot hide a newly acknowledged message or restore a cancelled ticket', async () => {
  const { ui, replies } = await fixture();
  const old = Promise.withResolvers();
  replies['ai.session'] = old.promise;
  const loading = ui.loadSessionPage(true);
  ui.st.draft = 'queued while reading';
  replies['ai.queue'] = { queued: true, ...parked };
  await ui.sendCurrent('queue');
  old.resolve(detail());
  await loading;
  assert.match(ui.steerQueueHtml(), /queued while reading/);
  assert.equal(ui.st.detail.summary.queued, 1);
  assert.equal(ui.st.detail.summary.pendingId, parked.pendingId);
  const stale = Promise.withResolvers();
  replies['ai.session'] = stale.promise;
  const poll = ui.refreshApprovals(false);
  replies['ai.cancelQueued'] = { cancelled: true };
  await ui.resolvePending('cancelQueued');
  stale.resolve(detail(parked, [{ id: parked.pendingId, text: 'cancelled' }]));
  await poll;
  assert.equal(ui.steerQueueHtml(), '');
  assert.equal(ui.writerWaitHtml(), '');
  assert.equal(ui.st.detail.summary.queued, 0);
});

test('a newer queue snapshot survives an old poll and switching sessions drops the expansion', async () => {
  const row = { id: 'q', text: 'queued', status: 'queued' };
  const { ui, replies } = await fixture(detail({}, [row]));
  ui.st.expandedQueue = ui.st.queue[0];
  const old = Promise.withResolvers();
  replies['ai.session'] = old.promise;
  const poll = ui.refreshSelectedStatus();
  replies['ai.session'] = detail({}, [{ id: 'r', text: 'new item' }]);
  await ui.refreshApprovals(false);
  old.resolve(detail({}, [row]));
  await poll;
  assert.match(ui.steerQueueHtml(), /new item/);
  assert.equal(ui.st.expandedQueue, undefined);
  ui.st.expandedQueue = ui.st.queue[0];
  replies['ai.session'] = detail({ id: 'different' }, [{ id: 'r', text: 'new item' }]);
  await ui.openSession('codex', 'different');
  assert.equal(ui.st.expandedQueue, undefined);
  assert.doesNotMatch(ui.steerQueueHtml(), /ai-queue-full/);
});

const finishedTurn = { status: 'idle', lastTurnStatus: 'completed', lastTurnEndedAt: 1_790_000_000_000 };

test('Codex receipts seed unread badges and a newer result at unchanged sidebar recency is unread', async t => {
  t.mock.method(Date, 'now', () => finishedTurn.lastTurnEndedAt + 1000);
  const { ui } = await fixture();
  const row = { ...thread, ...finishedTurn, id: 'elsewhere', updatedAt: finishedTurn.lastTurnEndedAt - 30_000, desktopUnread: true };
  ui.seedSeen([row]);
  assert.equal(ui.isUnread(row), true);
  ui.markSeen(row);
  assert.equal(ui.isUnread({ ...row }), false);
  const next = { ...row, lastTurnEndedAt: row.lastTurnEndedAt + 60_000 };
  assert.equal(ui.isUnread(next), true);
  assert.equal(ui.isUnread({ ...next, desktopUnread: false }), false);
  assert.equal(row.desktopUnread, true);
  const legacy = { ...row, id: 'legacy', desktopUnread: undefined };
  ui.seedSeen([legacy]);
  assert.equal(ui.isUnread(legacy), false);
  assert.equal(ui.isUnread({ ...legacy, lastTurnEndedAt: next.lastTurnEndedAt }), true);
});

test('opening a conversation or changing metadata does not bump it or generate a result', async () => {
  const { ui, replies } = await fixture();
  const old = { ...thread, ...finishedTurn, id: 'old', updatedAt: 90, lastTurnEndedAt: 100, cwd: '/old' };
  const recent = { ...old, id: 'recent', updatedAt: 190, lastTurnEndedAt: 200, cwd: '/recent' };
  ui.st.sessions = [old, recent];
  ui.st.listLoaded = true;
  ui.seedSeen(ui.st.sessions);
  replies['ai.session'] = detail({ ...old, updatedAt: 900 });
  await ui.openSession(old.provider, old.id);
  old.updatedAt = 900;
  old.title = 'renamed';
  await ui.openSession(recent.provider, recent.id);
  assert.equal(ui.isUnread(old), false);
  for (const group of ['flat', 'workspace']) {
    ui.st.group = group;
    const html = ui.listHtml();
    assert.match(html, /data-session-id="recent"[\s\S]*data-session-id="old"/);
  }
  // The next real result still counts even if it predates an inflated file time.
  old.lastTurnEndedAt = 300;
  assert.equal(ui.isUnread(old), true);
  assert.equal(ui.inScopeSessions()[0], old);
});

test('stale imported native receipts are suppressed but genuinely new unread results do not age out', async t => {
  let now = finishedTurn.lastTurnEndedAt;
  t.mock.method(Date, 'now', () => now);
  const { ui } = await fixture();
  const row = { ...thread, ...finishedTurn, id: 'archival', updatedAt: now, desktopUnread: true,
    lastTurnEndedAt: now - 60 * 86400000 };
  ui.seedSeen([row]);
  assert.equal(ui.isUnread(row), false);
  row.lastTurnEndedAt = now;
  ui.seedSeen([row]);
  assert.equal(ui.isUnread(row), true);
  now += 30 * 86400000;
  ui.seedSeen([row]);
  assert.equal(ui.isUnread(row), true);
  ui.seedSeen([{ ...row, desktopUnread: false }]);
  assert.equal(ui.isUnread(row), false);
  assert.equal(ui.isUnread({ ...row, desktopUnread: undefined, updatedAt: now }), false);
  assert.equal(ui.isUnread({ ...row, lastTurnEndedAt: now }), true);
});

test('idle timeout, cached history backfill and active sessions do not create unread completions', async () => {
  const { ui } = await fixture();
  const idle = { id: 'archived', provider: 'dsh', status: 'idle', updatedAt: 10 };
  ui.seedSeen([idle]);
  assert.equal(ui.isUnread({ ...idle, status: 'done', updatedAt: Date.now() + 100 }), false);
  assert.equal(ui.isUnread({ ...idle, ...finishedTurn, lastTurnEndedAt: 20 }), false);
  assert.equal(ui.isUnread({ ...idle, ...active, lastTurnEndedAt: Date.now() + 100 }), false);
  assert.equal(ui.isUnread({ ...idle, ...finishedTurn, lastTurnEndedAt: Date.now() + 100 }), true);
});

test('background status updates stay unread until a visible result is loaded', async () => {
  const { ui, replies } = await fixture(detail(active));
  ui.st.sessions = [{ ...ui.st.detail.summary }];
  replies['ai.session'] = detail({ ...finishedTurn, desktopUnread: true });
  ui.watchSuspended = true;
  await ui.refreshSelectedStatus();
  assert.equal(ui.unreadCount(), 1);
  ui.watchSuspended = false;
  ui.st.detailLoading = true;
  assert.equal(ui.unreadCount(), 1);
  ui.st.detailLoading = false;
  await ui.refreshSelectedStatus();
  ui.watchSuspended = true;
  assert.equal(ui.unreadCount(), 0);
});

test('metadata events cannot consume a later unread answer', async () => {
  const { ui } = await fixture(detail({ ...finishedTurn, lastTurnEndedAt: 100 }));
  ui.onLiveEvent({ seq: 1, time: 900, kind: 'token.usage' });
  ui.watchSuspended = true;
  assert.equal(ui.isUnread({ ...thread, ...finishedTurn, lastTurnEndedAt: 200 }), true);
});

test('a visible durable turn end is read, but a synthetic event clock never counts as a result', async () => {
  const { ui } = await fixture(detail(active));
  ui.onLiveEvent({ seq: 10, time: 200, kind: 'turn.end', control: { turnId: 'turn-A', status: 'completed' } });
  assert.equal(ui.st.detail.summary.lastTurnEndedAt, 200);
  ui.watchSuspended = true;
  assert.equal(ui.isUnread(ui.st.detail.summary), false);
  ui.onLiveEvent({ seq: 11, time: 900, kind: 'turn.end', control: { live: true, turnId: 'turn-B', status: 'completed' } });
  assert.equal(ui.st.detail.summary.lastTurnEndedAt, undefined);
  assert.equal(ui.isUnread({ ...thread, ...finishedTurn, lastTurnEndedAt: 300 }), true);
});

test('time ordering and read positions stay separate across machines sharing a session id', async () => {
  const { ui } = await fixture();
  ui.host.peers = () => [{ id: 'A' }, { id: 'B' }];
  ui.host.callAgent = async machine => ({ total: 1, sessions: [{
    ...thread, ...finishedTurn, updatedAt: machine === 'A' ? 900 : 20, lastTurnEndedAt: machine === 'A' ? 100 : 200,
  }] });
  const { sessions } = await ui.loadAllMachines({});
  assert.deepEqual(sessions.map(s => s.machineId), ['B', 'A']);
  ui.seedSeen(sessions);
  for (const row of sessions) row.lastTurnEndedAt = 300;
  ui.markSeen(sessions[0]);
  assert.deepEqual(sessions.map(s => ui.isUnread(s)), [false, true]);
});

test('a completed Codex turn stays unread while the phone shows the session list', async t => {
  const original = globalThis.window;
  globalThis.window = { ...original, matchMedia: () => ({ matches: true }) };
  t.after(() => { globalThis.window = original; });
  const data = { updatedAt: finishedTurn.lastTurnEndedAt - 30_000 };
  const { ui, replies } = await fixture(detail({ ...active, ...data }));
  ui.st.sessions = [{ ...ui.st.detail.summary }];
  ui.st.listLoaded = true;
  ui.setMobileDetail(false);
  replies['ai.session'] = detail({ ...data, ...finishedTurn, desktopUnread: true });
  await ui.refreshSelectedStatus();
  assert.equal(ui.unreadCount(), 1);
  assert.match(ui.listHtml(), /data-unread="1"/);
  assert.match(ui.listHtml(), /session-outcome">已完成/);
  await ui.openSession(thread.provider, thread.id);
  ui.setMobileDetail(false);
  assert.equal(ui.unreadCount(), 0);
  assert.doesNotMatch(ui.listHtml(), /data-unread="1"/);
});

test('Codex list badges distinguish a completed result, interruption and failure', async () => {
  const { ui } = await fixture();
  ui.st.listLoaded = true;
  ui.st.sessions = ['completed', 'interrupted', 'failed'].map(lastTurnStatus => ({
    ...thread, ...finishedTurn, id: lastTurnStatus, lastTurnStatus, status: 'done', updatedAt: finishedTurn.lastTurnEndedAt,
  }));
  const html = ui.listHtml();
  for (const label of ['已完成', '已中断', '失败']) assert.ok(html.includes('session-outcome">' + label));
});

test('an open Codex page supersedes an active list row without changing local names or machine identity', async () => {
  const { ui, replies } = await fixture();
  const row = { ...detail(active).summary, title: 'custom title', machineId: 'pc' };
  ui.host.selectedAgentId = () => 'pc';
  ui.st.sessions = [row];
  replies['ai.session'] = detail(finishedTurn);
  await ui.openSession('codex', thread.id);
  assert.equal(ui.displayStatus().text, '已完成');
  assert.equal(row.activeTurnId, undefined);
  assert.equal(row.lastTurnEndedAt, finishedTurn.lastTurnEndedAt);
  assert.equal(row.title, 'custom title');
  assert.equal(row.machineId, 'pc');
});

test('a delayed list page cannot restart a completed Codex turn and a newer index change still refreshes it', async () => {
  const { ui, replies, calls } = await fixture(detail(active));
  const page = Promise.withResolvers();
  replies['ai.sessions'] = page.promise;
  const loading = ui.loadSessions(true);
  ui.onLiveEvent({ seq: 1e12, kind: 'turn.end', control: { live: true, turnId: active.activeTurnId, status: 'completed' } });
  page.resolve({ sessions: [{ ...detail(active).summary, title: 'native title' }], providers: ui.st.providers });
  await loading;
  assert.equal(ui.displayStatus().text, '已完成');
  assert.equal(ui.st.sessions[0].title, 'native title');
  assert.equal(ui.st.sessions[0].activeTurnId, undefined);
  assert.equal(calls.filter(([op]) => op === 'ai.session').length, 0);
  replies['ai.sessions'] = { sessions: [detail({ status: 'active', lastTurnStatus: 'inProgress' }).summary], providers: ui.st.providers };
  replies['ai.session'] = detail({ ...active, activeTurnId: 'B' });
  await ui.loadSessions(true);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(ui.st.detail.summary.activeTurnId, 'B');
  assert.equal(ui.st.sessions[0].activeTurnId, 'B');
  assert.equal(ui.displayStatus().text, '运行中');
});

test('an older history page can append text without restoring the previous Codex turn over the latest status', async () => {
  const { ui, replies } = await fixture(detail(active));
  ui.st.sessions = [structuredClone(ui.st.detail.summary)];
  const old = Promise.withResolvers();
  replies['ai.session'] = old.promise;
  const loading = ui.loadSessionPage(false);
  replies['ai.session'] = detail(finishedTurn);
  await ui.refreshSelectedStatus();
  old.resolve({ ...detail(active), events: [{ seq: 100, kind: 'message.assistant', text: 'new output' }], total: 1 });
  await loading;
  assert.equal(ui.st.events[0].text, 'new output');
  assert.equal(ui.st.detail.summary.activeTurnId, undefined);
  assert.equal(ui.st.detail.summary.lastTurnEndedAt, finishedTurn.lastTurnEndedAt);
  assert.equal(ui.st.sessions[0].lastTurnStatus, 'completed');
  assert.equal(ui.hasActiveTurn(), false);
  assert.equal(ui.displayStatus().text, '已完成');
});

test('Codex approval snapshots cannot be rewound by an older status read or a repeated active ID', async () => {
  const { ui, replies } = await fixture(detail(active));
  const old = Promise.withResolvers();
  replies['ai.session'] = old.promise;
  const poll = ui.refreshSelectedStatus();
  replies['ai.session'] = detail(finishedTurn);
  await ui.refreshApprovals(false);
  assert.equal(ui.displayStatus().text, '已完成');
  old.resolve(detail(active));
  await poll;
  replies['ai.session'] = detail(active);
  await ui.loadSessionPage(true);
  assert.equal(ui.displayStatus().text, '已完成');
  assert.equal(ui.hasActiveTurn(), false);
  replies['ai.session'] = detail({ ...active, activeTurnId: 'new' });
  await ui.loadSessionPage(true);
  assert.equal(ui.displayStatus().text, '运行中');
  assert.equal(ui.st.detail.summary.activeTurnId, 'new');
});

test('late durable start and completion stay in history without changing the current outcome', async () => {
  const { ui, replies } = await fixture(detail(active));
  ui.onLiveEvent({ seq: 1e12, kind: 'turn.start', control: { turnId: 'B', live: true } });
  ui.onLiveEvent({ seq: 1e12 + 1, kind: 'turn.end', control: { turnId: 'B', status: 'completed', live: true } });
  ui.onLiveEvent({ seq: 33, kind: 'turn.end', control: { turnId: active.activeTurnId, status: 'interrupted' } });
  ui.onLiveEvent({ seq: 34, kind: 'turn.start', control: { turnId: 'B' } });
  assert.equal(ui.displayStatus().text, '已完成');
  assert.equal(ui.lastDurableSeq(), 34);
  ui.onLiveEvent({ seq: 35, kind: 'turn.start', control: { turnId: 'C' } });
  assert.equal(ui.st.detail.summary.activeTurnId, 'C');
  replies['ai.session'] = detail({ id: 'other' });
  await ui.openSession('codex', 'other');
  ui.onLiveEvent({ seq: 36, kind: 'turn.start', control: { turnId: 'B' } });
  assert.equal(ui.st.detail.summary.activeTurnId, 'B');
});

function watchFixture(t, { agentWatch = true, providerWatch = true } = {}) {
  const subscriptions = [];
  const pages = new Map(['a', 'b'].map((id, index) => {
    const page = chatPage(id, 'chat ' + id);
    page.events[0].seq = 70 + index;
    return [id, page];
  }));
  const ui = new AiExplorer({
    agent: () => ({ id: 'one' }), selectedAgentId: () => 'one',
    hasCap: cap => cap !== 'ai.watch' || agentWatch, canWrite: () => true,
    route() {}, toast() {}, reportError() {},
    async call(op, args) {
      assert.equal(op, 'ai.session');
      return structuredClone(pages.get(args.id));
    },
    subscribe(topic, args, handlers) {
      const subscription = { topic, args, handlers, close: t.mock.fn() };
      subscriptions.push(subscription);
      return subscription;
    },
  });
  ui.st.listLoaded = ui.st.providersLoaded = true;
  ui.st.providers = [{ id: 'codex', capabilities: { watch: providerWatch } }];
  ui.st.sessions = [...pages.values()].map(page => ({ ...page.summary }));
  const button = { classList: { toggle() {} }, setAttribute() {}, dataset: {} };
  t.mock.method(document, 'getElementById', id => id === 'ai-live' ? button : null);
  const intervals = new Map();
  t.mock.method(window, 'setInterval', callback => {
    const id = intervals.size + 1;
    intervals.set(id, callback);
    return id;
  });
  t.after(() => ui.deactivate());
  const connected = () => subscriptions.filter(sub => !sub.close.mock.callCount());
  return { ui, pages, button, intervals, subscriptions, connected };
}

test('painting a mounted chat starts a single watch only after the newest page arrives', async t => {
  const { ui, subscriptions, button } = watchFixture(t);
  const panel = { dataset: {}, classList: { remove() {} }, querySelectorAll: () => [] };
  const original = globalThis.document;
  globalThis.document = { ...original, querySelectorAll: () => [],
    getElementById: id => id === 'ai-detail' ? panel : id === 'ai-live' ? button : null };
  t.after(() => { globalThis.document = original; });
  ui.host.machineName = () => 'PC';
  const page = Promise.withResolvers();
  ui.host.call = () => page.promise;
  const opening = ui.openSession('codex', 'a');
  assert.equal(subscriptions.length, 0, 'the loading placeholder must not replay the transcript from seq 0');
  const latest = chatPage('a', 'newest');
  latest.events[0].seq = 515;
  page.resolve(latest);
  await opening;
  assert.equal(ui.st.detailError, '');
  assert.equal(panel.dataset.live, '1');
  assert.equal(panel.dataset.watch, 'connected');
  assert.equal(button.textContent, '实时中');
  ui.paintDetail();
  assert.deepEqual(subscriptions.map(sub => sub.handlers.since), [515]);
});

test('late provider capabilities start the selected conversation once', async t => {
  const { ui, subscriptions, button } = watchFixture(t);
  const providers = ui.st.providers;
  ui.st.providers = [];
  ui.st.providersLoaded = false;
  await ui.openSession('codex', 'a');
  assert.equal(subscriptions.length, 0);
  assert.equal(button.textContent, '同步中');
  ui.host.call = async () => ({ providers });
  await ui.loadProviders(false);
  await ui.loadProviders(true);
  assert.deepEqual(subscriptions.map(s => s.handlers.since), [70]);
  assert.equal(button.textContent, '实时中');
});

test('a transport gap resumes from the last durable conversation event', async t => {
  const { ui, connected, button } = watchFixture(t);
  await ui.openSession('codex', 'a');
  const first = connected()[0];
  first.handlers.onEvent({ seq: 73, kind: 'message.assistant', text: 'answer' });
  first.handlers.onGap(500, 520);
  assert.equal(first.close.mock.callCount(), 1);
  assert.equal(button.textContent, '同步中');
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(connected().map(s => s.handlers.since), [73]);
  assert.equal(button.textContent, '实时中');
});

test('a late page cannot reopen a subscription after leaving the pane', async t => {
  const { ui, pages, subscriptions } = watchFixture(t);
  const response = Promise.withResolvers();
  ui.host.call = () => response.promise;
  const opening = ui.openSession('codex', 'a');
  ui.deactivate();
  response.resolve(pages.get('a'));
  await opening;
  assert.equal(subscriptions.length, 0);
  ui.wire();
  assert.deepEqual(subscriptions.map(s => s.handlers.since), [70]);
});

for (const late of ['result', 'error']) {
  test('reconnecting immediately rereads a loading chat and ignores the old socket’s late ' + late, async t => {
    const { ui, connected } = watchFixture(t);
    const previous = Promise.withResolvers();
    const read = ui.host.call;
    ui.host.call = () => previous.promise;
    const opening = ui.openSession('codex', 'a');
    ui.deactivate('disconnect');
    ui.host.call = t.mock.fn(read);
    ui.wire();
    ui.selectSession('codex', 'a');
    await new Promise(resolve => setImmediate(resolve));
    const visible = ui.st.events[0]?.text;
    if (late === 'error') previous.reject(new Error('lost socket'));
    else previous.resolve(chatPage('a', 'stale'));
    await opening;
    assert.equal(visible, 'chat a', 'the new connection must not wait for the old timeout');
    assert.equal(ui.host.call.mock.calls.filter(c => c.arguments[1].tail).length, 1);
    assert.equal(ui.st.detailLoading, false);
    assert.equal(ui.st.detailError, '');
    assert.equal(ui.st.events[0]?.text, 'chat a');
    assert.deepEqual(connected().map(s => s.handlers.since), [70]);
  });
}

test('navigating to a search hit pauses live events only while reading the result', async t => {
  const { ui, connected } = watchFixture(t);
  await ui.openSession('codex', 'a', { aroundSeq: 70 });
  assert.equal(connected().length, 0);
  assert.equal(ui.st.live, false);
  ui.st.view = 'conversation';
  ui.applyKindFilter(true);
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(connected().map(s => s.handlers.since), [70]);
});

test('live updates start at the durable tail by default and follow only the selected chat, including cache hits', async t => {
  const { ui, subscriptions, connected } = watchFixture(t);
  await ui.openSession('codex', 'a');
  assert.equal(subscriptions.length, 1);
  const first = subscriptions[0];
  assert.equal(first.topic, 'ai.session');
  assert.deepEqual(first.args, { provider: 'codex', id: 'a' });
  assert.equal(first.handlers.since, 70);
  assert.equal(ui.st.watchState, 'connected');
  await ui.openSession('codex', 'b');
  assert.equal(first.close.mock.callCount(), 1);
  assert.deepEqual(connected().map(sub => sub.args.id), ['b']);
  assert.equal(connected()[0].handlers.since, 71);
  const returning = ui.openSession('codex', 'a');
  assert.equal(ui.st.events[0]?.text, 'chat a', 'the cache restored the page synchronously');
  await returning;
  assert.deepEqual(connected().map(sub => sub.args.id), ['a']);
  assert.equal(connected()[0].handlers.since, 70);
  first.handlers.onEvent({ seq: 73, kind: 'message.assistant', text: 'stale' });
  first.handlers.onGap(73, 74);
  assert.equal(ui.st.watchState, 'connected');
  connected()[0].handlers.onEvent({ seq: 73, kind: 'message.assistant', text: 'current' });
  assert.deepEqual(ui.st.events.map(ev => ev.text), ['chat a', 'current']);
});

test('a phone stops watching on return to the list and resumes when tapping the same chat', async t => {
  const { ui, connected, subscriptions, button, intervals } = watchFixture(t);
  const original = globalThis.window;
  const originalDocument = globalThis.document;
  globalThis.window = { ...original, matchMedia: () => ({ matches: true }) };
  t.after(() => { globalThis.window = original; globalThis.document = originalDocument; });
  await ui.openSession('codex', 'a');
  assert.equal(connected().length, 1);
  const list = {};
  globalThis.document = { ...originalDocument, getElementById: id =>
    id === 'ai-list' ? list : originalDocument.getElementById(id) };
  ui.wire();
  ui.showList();
  intervals.get(ui.statusPoll)();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(connected().length, 0);
  list.onclick({ target: { closest: selector => selector === '[data-sess-provider]'
    ? { dataset: { sessProvider: 'codex', sessId: 'a' } } : null } });
  assert.deepEqual(connected().map(s => s.handlers.since), [70]);
  assert.equal(subscriptions.length, 2);
  assert.equal(button.textContent, '实时中');
  button.onclick();
  assert.equal(connected().length, 0);
  button.onclick();
  assert.deepEqual(connected().map(s => s.handlers.since), [70]);
});

test('turning off live updates survives reconnect for this selection and does not disable the next chat', async t => {
  const { ui, button, subscriptions, connected } = watchFixture(t);
  await ui.openSession('codex', 'a');
  ui.bindDetail();
  assert.equal(connected().length, 1);
  button.onclick();
  assert.equal(connected().length, 0);
  assert.equal(ui.st.live, false);
  ui.deactivate('disconnect');
  ui.wire();
  ui.selectSession('codex', 'a');
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(subscriptions.length, 1, 'reconnect must not override a manual pause');
  await ui.openSession('codex', 'b');
  assert.deepEqual(connected().map(sub => sub.args.id), ['b']);
  ui.deactivate('disconnect');
  assert.equal(connected().length, 0);
  ui.wire();
  ui.selectSession('codex', 'b');
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(connected().map(sub => sub.args.id), ['b']);
  assert.equal(connected()[0].handlers.since, 71);
});

for (const missing of ['agentWatch', 'providerWatch']) {
  test('an unavailable ' + missing + ' falls back to the status poll without a live subscription', async t => {
    const { ui, subscriptions, intervals, pages } = watchFixture(t, { [missing]: false });
    await ui.openSession('codex', 'a');
    ui.wire();
    assert.equal(subscriptions.length, 0);
    assert.notEqual(ui.st.watchState, 'connected');
    Object.assign(pages.get('a').summary, active);
    intervals.get(ui.statusPoll)();
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(ui.displayStatus().text, '运行中');
    assert.equal(subscriptions.length, 0);
  });
}

test('a detached watch cannot stop a new selection or introduce a gap after reconnect', async () => {
  const { ui } = await fixture(detail(active));
  ui.st.providers[0].capabilities.watch = true;
  ui.st.live = true;
  const subscriptions = [];
  ui.host.subscribe = (_topic, _args, handlers) => {
    subscriptions.push(handlers);
    return { close() {} };
  };
  ui.attachWatch();
  ui.attachWatch();
  const old = subscriptions[0], current = subscriptions[1];
  const end = { seq: 412, kind: 'turn.end', control: { turnId: active.activeTurnId, status: 'completed' } };
  old.onEvent(end);
  old.onGap(1, 2);
  assert.equal(ui.displayStatus().text, '运行中');
  assert.equal(ui.st.watchState, 'connected');
  current.onEvent(end);
  assert.equal(ui.displayStatus().text, '已完成');
});

test('a Codex interruption can report release after the terminal event clears the turn ID', async () => {
  const { ui, replies, messages } = await fixture(detail(active));
  ui.st.providers[0].capabilities.interrupt = true;
  const response = Promise.withResolvers();
  replies['ai.interrupt'] = response.promise;
  const interrupt = ui.interruptCurrent();
  assert.match(ui.runLineHtml(), /检查会话占用/);
  ui.onLiveEvent({ seq: 301, kind: 'turn.end', control: { turnId: active.activeTurnId, status: 'interrupted' } });
  assert.equal(ui.st.detail.summary.activeTurnId, undefined);
  response.resolve({ interrupted: true, writerStatus: 'released', queuedDropped: 2 });
  await interrupt;
  assert.match(messages.at(-1), /已中断.*网页端已释放会话.*已取消 2 条排队消息/);
  assert.equal(ui.st.runState, 'idle');
  assert.equal(ui.st.busyOp, '');
  assert.equal(ui.st.detail.summary.lastTurnStatus, 'interrupted');
});

test('Codex interrupt distinguishes an idle writer, pending release and a different owner', async () => {
  for (const [interrupted, writerStatus, expected] of [
    [false, 'released', /已释放空闲会话/],
    [true, 'pending', /已请求中断.*等待释放/],
    [false, 'pending', /等待释放/],
    [false, 'notOwned', /网页端未占用/],
    [true, undefined, /已请求中断/],
  ]) {
    const { ui, replies, messages } = await fixture(detail(interrupted ? active : {}));
    ui.st.providers[0].capabilities.interrupt = true;
    replies['ai.interrupt'] = { interrupted, writerStatus };
    await ui.interruptCurrent();
    assert.match(messages.at(-1), expected);
    if (writerStatus !== 'released') assert.doesNotMatch(messages.at(-1), /已释放|已解锁/);
    assert.equal(ui.st.runState, interrupted ? 'running' : 'idle');
    assert.equal(ui.st.busyOp, '');
  }
});

test('interrupt targets the observed Codex turn, but a legacy release alone cannot mark it stopped', async () => {
  const { ui, replies, messages, calls } = await fixture(detail(active));
  ui.st.providers[0].capabilities.interrupt = true;
  replies['ai.interrupt'] = { interrupted: true, writerStatus: 'released' };
  await ui.interruptCurrent();
  assert.deepEqual(calls[0], ['ai.interrupt', { ...thread, expectedTurnId: active.activeTurnId, includeSubagents: true }]);
  assert.equal(calls[1][0], 'ai.session');
  assert.match(messages.at(-1), /已请求中断.*等待确认.*已释放会话/);
  assert.doesNotMatch(messages.at(-1), /已中断/);
  assert.equal(ui.st.runState, 'running');
  assert.equal(ui.st.detail.summary.activeTurnId, active.activeTurnId);
});

test('an interrupt may lose the race to completion or failure, and does not clear queued messages', async () => {
  for (const [outcome, label] of [['completed', '完成'], ['failed', '失败'], ['interrupted', '已中断']]) {
    const queue = [{ id: 'queued', text: 'keep me', status: 'queued' }];
    const { ui, replies, messages } = await fixture(detail(active, queue));
    ui.st.providers[0].capabilities.interrupt = true;
    replies['ai.interrupt'] = { interrupted: outcome === 'interrupted', outcome, writerStatus: 'released' };
    // The immediate re-read still sees the old active turn.
    await ui.interruptCurrent();
    await new Promise(resolve => setImmediate(resolve));
    assert.ok(messages.at(-1).includes(label));
    if (outcome !== 'interrupted') assert.doesNotMatch(messages.at(-1), /已中断/);
    assert.equal(ui.st.detail.summary.activeTurnId, undefined);
    assert.equal(ui.st.detail.summary.lastTurnStatus, outcome);
    assert.equal(ui.st.runState, 'queued');
    assert.equal(ui.st.queue[0].text, 'keep me');
  }
});

test('Codex interrupt describes its scope and reports stopped and unconfirmed children separately', async () => {
  const { ui, replies, messages } = await fixture(detail(active));
  ui.st.providers[0].capabilities.interrupt = true;
  assert.match(ui.composerHtml(), /id="ai-btn-interrupt"[^>]*title="中断当前任务及本轮创建且仍在运行的子任务"/);
  replies['ai.interrupt'] = { interrupted: true, outcome: 'interrupted', subagentsStopped: 2, subagentsUnconfirmed: 1 };
  await ui.interruptCurrent();
  assert.match(messages.at(-1), /当前任务已中断.*已中断 2 个子任务.*1 个子任务尚未确认停止/);
  assert.match(ui.runLineHtml(), /1 个子任务尚未确认停止/);
  replies['ai.interrupt'] = { interrupted: false, outcome: 'notActive', subagentsStopped: 0, subagentsUnconfirmed: 0 };
  await ui.interruptCurrent();
  assert.doesNotMatch(messages.at(-1), /子任务/);
  assert.doesNotMatch(ui.runLineHtml(), /尚未确认停止/);
});

test('Codex desktop tasks and native queues distinguish linked interrupt support from desktop-only steering', async () => {
  for (const target of [{ ...active, steerTarget: 'desktop' }, { nativeQueued: 1 }]) {
    const queue = target.nativeQueued ? [{ id: 'n', text: 'pending', queueGroup: 'native' }] : [];
    const { ui, replies } = await fixture(detail({ ...target, desktopApprovalsConnected: false }, queue));
    ui.st.providers[0].capabilities.interrupt = true;
    assert.match(ui.runLineHtml(), /桌面端接手.*原客户端中断.*开启桌面联动/);
    replies['ai.session'] = detail({ ...target, desktopApprovalsConnected: true }, queue);
    await ui.refreshSelectedStatus();
    assert.match(ui.runLineHtml(), /桌面已联动.*网页可中断.*引导仍需在桌面端/);
    assert.doesNotMatch(ui.runLineHtml(), /开启桌面联动/);
    assert.deepEqual(ui.controlReasons('interrupt'), []);
    assert.ok(ui.controlReasons('steer').length);
  }
});

test('a failed desktop interrupt rechecks the session without turning a live task into an error', async () => {
  const { ui, replies, calls } = await fixture(detail({ ...active, steerTarget: 'desktop' }));
  ui.st.providers[0].capabilities.interrupt = true;
  replies['ai.interrupt'] = new Error('桌面端未连接');
  await ui.interruptCurrent();
  assert.deepEqual(calls[0], ['ai.interrupt', { ...thread, expectedTurnId: active.activeTurnId, includeSubagents: true }]);
  assert.equal(calls[1][0], 'ai.session');
  assert.equal(ui.st.runState, 'running');
  assert.match(ui.runLineHtml(), /桌面端未连接/);
  assert.equal(ui.st.busyOp, '');
});

test('CLI and DSH interrupt responses wait for actual status, including a rejected cancellation', async () => {
  for (const provider of ['codex', 'dsh']) {
    for (const interrupted of [true, false]) {
      const { ui, replies, calls, messages } = await fixture(detail({ ...active, provider, steerTarget: 'cli' }));
      ui.st.providers[0] = { id: provider, capabilities: { interrupt: true } };
      replies['ai.interrupt'] = { interrupted };
      const status = Promise.withResolvers();
      replies['ai.session'] = status.promise;
      await ui.interruptCurrent();
      assert.deepEqual(calls[0], ['ai.interrupt', { ...thread, provider, ...(provider === 'codex' ? { includeSubagents: true } : {}) }]);
      assert.equal(calls[1][0], 'ai.session');
      assert.equal(ui.st.runState, 'running');
      assert.match(messages.at(-1), interrupted ? /已请求中断/ : /没有可中断/);
      status.resolve(detail({ provider, lastTurnStatus: 'interrupted' }));
      await new Promise(resolve => setImmediate(resolve));
      assert.equal(ui.st.runState, 'idle');
      assert.equal(ui.displayStatus().text, '已中断');
    }
  }
});

test('a DSH interruption cannot change a newer live turn', async () => {
  const { ui, replies, messages } = await fixture(detail({ status: 'active', provider: 'dsh' }));
  ui.st.providers[0] = { id: 'dsh', capabilities: { interrupt: true } };
  const response = Promise.withResolvers();
  replies['ai.interrupt'] = response.promise;
  const pending = ui.interruptCurrent();
  ui.onLiveEvent({ seq: 1, kind: 'turn.end' });
  ui.onLiveEvent({ seq: 2, kind: 'turn.start' });
  response.resolve({ interrupted: true, outcome: 'interrupted' });
  await pending;
  assert.deepEqual(messages, []);
  assert.equal(ui.st.runState, 'running');
});

test('a stale writer release cannot change another Codex selection or a newer finished turn', async () => {
  for (const switchThread of [true, false]) {
    const { ui, replies, messages } = await fixture(detail(active));
    ui.st.providers[0].capabilities.interrupt = true;
    const response = Promise.withResolvers();
    replies['ai.interrupt'] = response.promise;
    const interrupt = ui.interruptCurrent();
    if (switchThread) {
      replies['ai.session'] = detail({ id: 'other' });
      await ui.openSession('codex', 'other');
    } else {
      ui.onLiveEvent({ seq: 301, kind: 'turn.end', control: { turnId: active.activeTurnId, status: 'interrupted' } });
      ui.onLiveEvent({ seq: 302, kind: 'turn.start', control: { turnId: 'B' } });
      ui.onLiveEvent({ seq: 303, kind: 'turn.end', control: { turnId: 'B', status: 'completed' } });
    }
    const note = ui.st.runNote;
    response.resolve({ interrupted: true, writerStatus: 'released' });
    await interrupt;
    assert.equal(ui.st.runNote, note);
    assert.deepEqual(messages, []);
    assert.equal(ui.st.busyOp, '');
  }
});

test('late interrupted requests do not overwrite the replacement Codex turn or its controls', async () => {
  const { ui, replies, calls, messages } = await fixture(detail(active));
  ui.st.providers[0].capabilities.interrupt = true;
  const response = Promise.withResolvers();
  replies['ai.interrupt'] = response.promise;
  const interrupt = ui.interruptCurrent();
  assert.equal(calls[0][0], 'ai.interrupt');
  ui.onLiveEvent({ seq: 301, kind: 'turn.end', control: {
    turnId: active.activeTurnId, aborted: true, completedAt: finishedTurn.lastTurnEndedAt,
  } });
  assert.equal(ui.st.detail.summary.lastTurnEndedAt, finishedTurn.lastTurnEndedAt);
  ui.onLiveEvent({ seq: 302, kind: 'turn.start', control: { turnId: 'B' } });
  response.resolve({ interrupted: true, writerStatus: 'released' });
  await interrupt;
  assert.deepEqual(messages, []);
  assert.equal(ui.st.detail.summary.lastTurnEndedAt, undefined);
  assert.equal(ui.st.detail.summary.activeTurnId, 'B');
  assert.equal(ui.st.runState, 'running');
  assert.equal(ui.st.busyOp, '');
});

test('a reopened Codex transcript remembers terminal IDs before the watch starts', async () => {
  const { ui } = await fixture({
    ...detail(finishedTurn),
    events: [{ seq: 5, kind: 'turn.end', control: { turnId: 'closed', status: 'completed' } }],
    total: 1,
  });
  ui.onLiveEvent({ seq: 1e12, kind: 'turn.start', control: { turnId: 'closed', live: true } });
  assert.equal(ui.displayStatus().text, '已完成');
});

test('a send acknowledgement pins an immediate steer before the first status poll', async () => {
  const { ui, replies, calls } = await fixture();
  ui.st.draft = 'first message';
  replies['ai.send'] = { started: true, activeTurnId: 't-42' };
  await ui.sendCurrent('send');
  assert.equal(ui.st.detail.summary.steerTarget, 'agent');
  ui.st.draft = 'guidance';
  replies['ai.steer'] = { steered: true, turnId: 't-42' };
  await ui.steerCurrent();
  assert.deepEqual(calls.at(-1), ['ai.steer', { ...thread, text: 'guidance', expectedTurnId: 't-42' }]);
});

for (const mode of ['send', 'queue']) {
  for (const [liveStart, turnId] of [[true, 'quick'], [false, 'quick'], [false, undefined]]) {
    test(`a late Codex ${mode} receipt respects completed history (live start ${liveStart}, receipt ID ${turnId})`, async () => {
      const { ui, replies } = await fixture();
      ui.st.sessions = [structuredClone(ui.st.detail.summary)];
      const receipt = Promise.withResolvers();
      replies[`ai.${mode}`] = receipt.promise;
      ui.st.draft = 'quick turn';
      const sending = ui.sendCurrent(mode);
      if (liveStart) ui.updateRunFromEvent({ kind: 'turn.start', control: { turnId: 'quick' } });
      replies['ai.session'] = {
        ...detail(finishedTurn),
        events: [
          { seq: 1, kind: 'message.user', text: 'quick turn' },
          { seq: 2, kind: 'turn.end', control: { turnId: 'quick', status: 'completed' } },
        ],
        total: 2,
      };
      await ui.loadSessionPage(true);
      receipt.resolve({ activeTurnId: turnId, ...(mode === 'send' ? { started: true } : { dispatched: true }) });
      await sending;
      assert.equal(ui.st.draft, '');
      assert.equal(ui.st.runState, 'idle');
      assert.equal(ui.displayStatus().text, '已完成');
      for (const summary of [ui.st.sessions[0], ui.st.detail.summary]) {
        assert.equal(summary.status, 'idle');
        assert.equal(summary.activeTurnId, undefined);
        assert.equal(summary.lastTurnEndedAt, finishedTurn.lastTurnEndedAt);
      }
    });
  }
}

test('an old identical prompt in a refreshed transcript cannot complete an unidentified new send', async () => {
  const prior = { events: [{ seq: 1, kind: 'message.user', text: 'go' }], total: 1 };
  const { ui, replies } = await fixture({ ...detail(), ...prior });
  const receipt = Promise.withResolvers();
  replies['ai.send'] = receipt.promise;
  ui.st.draft = 'go';
  const pending = ui.sendCurrent('send');
  replies['ai.session'] = { ...detail(finishedTurn), ...prior };
  await ui.loadSessionPage(true);
  receipt.resolve({ started: true });
  await pending;
  assert.equal(ui.st.runState, 'running');
});

test('a live turn change supersedes a stale status poll, ignores old completions and clears the final precondition', async () => {
  const { ui, replies, calls } = await fixture(detail({ ...active, steerTarget: 'desktop' }));
  const old = Promise.withResolvers();
  replies['ai.session'] = old.promise;
  const poll = ui.refreshSelectedStatus();
  ui.updateRunFromEvent({ kind: 'turn.start', control: { turnId: 'turn-B', source: 'codex.appserver' } });
  ui.updateRunFromEvent({ kind: 'turn.end', control: { turnId: 'turn-A' } });
  old.resolve(detail(active));
  await poll;
  ui.st.draft = 'target new turn';
  replies['ai.steer'] = { steered: true };
  await ui.steerCurrent();
  assert.equal(calls.at(-1)[1].expectedTurnId, 'turn-B');
  ui.updateRunFromEvent({ kind: 'turn.end', control: { turnId: 'turn-B' } });
  assert.equal(ui.st.detail.summary.activeTurnId, undefined);
  assert.equal(ui.st.detail.summary.steerTarget, undefined);
  assert.match(ui.runLineHtml(), /当前没有运行中的回合/);
});

for (const [control, kind, result, label] of [
  [{ status: 'completed' }, 'turn.end', 'completed', '已完成'],
  [{ aborted: true }, 'turn.end', 'interrupted', '已中断'],
  [{ method: 'turn/completed', status: 'failed' }, 'error', 'failed', '失败'],
  [{ appServerClosed: true }, 'turn.end', 'failed', '失败'],
  [{}, 'turn.end', 'unknown', '空闲'],
]) {
  test(`a quick Codex ${JSON.stringify(control)} finishes both copies before send returns`, async () => {
    const { ui, replies } = await fixture(detail({ lastTurnStatus: 'completed' }));
    ui.st.sessions = [structuredClone(ui.st.detail.summary)];
    const response = Promise.withResolvers();
    replies['ai.send'] = response.promise;
    ui.st.draft = 'start';
    const sending = ui.sendCurrent('send');
    ui.updateRunFromEvent({ kind: 'turn.start', control: { turnId: 'new-turn', source: 'codex.appserver' } });
    assert.equal(ui.st.sessions[0].activeTurnId, 'new-turn');
    assert.equal(ui.displayStatus().text, '运行中');
    ui.updateRunFromEvent({ kind, control: { ...control, turnId: 'new-turn' } });
    response.resolve({ started: true, activeTurnId: 'new-turn' });
    await sending;
    assert.equal(ui.st.draft, '');
    assert.equal(ui.displayStatus().text, label);
    for (const summary of [ui.st.sessions[0], ui.st.detail.summary]) {
      assert.equal(summary.activeTurnId, undefined);
      assert.equal(summary.lastTurnStatus, result);
      assert.equal(summary.status, 'idle');
    }
  });
}

test('old steering targets are dropped on a failed completion or the start of an unidentified turn', async () => {
  const { ui } = await fixture(detail(active));
  ui.updateRunFromEvent({ kind: 'error', control: { method: 'turn/completed', turnId: 'turn-A' } });
  assert.equal(ui.st.detail.summary.activeTurnId, undefined);
  assert.equal(ui.st.detail.summary.steerTarget, undefined);
  assert.equal(ui.hasActiveTurn(), false);
  ui.updateRunFromEvent({ kind: 'turn.start', control: { turnId: 'turn-B', source: 'codex.appserver' } });
  assert.equal(ui.st.detail.summary.activeTurnId, 'turn-B');
  ui.updateRunFromEvent({ kind: 'turn.start' });
  assert.equal(ui.st.detail.summary.activeTurnId, undefined);
  assert.equal(ui.st.detail.summary.steerTarget, undefined);
});

for (const success of [true, false]) {
  test(`a stale steer ${success ? 'success' : 'failure'} cannot affect a new selection or clear its busy state`, async () => {
    const { ui, replies, calls } = await fixture(detail(active));
    const first = Promise.withResolvers();
    ui.st.draft = 'first message';
    replies['ai.steer'] = first.promise;
    const firstRequest = ui.steerCurrent();
    await ui.steerCurrent();
    assert.equal(calls.length, 1);
    replies['ai.session'] = detail({ ...active, id: 'another' });
    await ui.openSession('codex', 'another');
    ui.st.draft = 'new message';
    const second = Promise.withResolvers();
    replies['ai.steer'] = second.promise;
    const secondRequest = ui.steerCurrent();
    if (success) first.resolve({ steered: true });
    else first.reject(new Error('stale failure'));
    await firstRequest;
    assert.equal(ui.st.busyOp, 'steer');
    assert.equal(ui.st.draft, 'new message');
    assert.equal(ui.st.lastError, '');
    second.resolve({ steered: true });
    await secondRequest;
    assert.equal(ui.st.busyOp, '');
    assert.equal(ui.st.draft, '');
  });
}

test('cancelling a queued message restores its text to an empty draft', async () => {
  const { ui, replies } = await fixture();
  ui.st.draft = 'restore me';
  replies['ai.queue'] = { queued: true, ...parked };
  await ui.sendCurrent('queue');
  assert.equal(ui.st.draft, '');
  replies['ai.cancelQueued'] = { cancelled: true };
  await ui.resolvePending('cancelQueued');
  assert.equal(ui.st.draft, 'restore me');
  assert.deepEqual(ui.st.queue, []);
});

test('only the matching agent-held input is cancelled when a native message is also queued', async () => {
  const native = { id: 'native', text: 'handled by Codex' };
  const held = { id: parked.pendingId, text: 'waiting for the writer' };
  const { ui, replies } = await fixture(detail({ ...parked, nativeQueued: 1 }, [native, held]));
  replies['ai.cancelQueued'] = { cancelled: true };
  await ui.resolvePending('cancelQueued');
  assert.equal(ui.st.draft, held.text);
  assert.deepEqual(ui.st.queue, [native]);
  assert.match(ui.runLineHtml(), /原会话会自动继续/);
});

test('a native turn completed between polls is still loaded into the original timeline', async () => {
  const { ui, replies } = await fixture(detail({ nativeQueued: 1 }, [{ text: 'hello' }]));
  const events = [{ seq: 1, kind: 'message.assistant', text: 'done' }, { seq: 2, kind: 'turn.end' }];
  replies['ai.session'] = { ...detail({ status: 'done', events: 2 }), events, total: 2 };
  await ui.refreshSelectedStatus();
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(ui.st.runState, 'idle');
  assert.deepEqual(ui.st.events, events);
  assert.equal(ui.st.queue.length, 0);
});

test('Queue on an idle session can immediately dispatch a run', async () => {
  const { ui, replies } = await fixture();
  ui.st.draft = 'run now';
  replies['ai.queue'] = { queued: false, dispatched: true };
  await ui.sendCurrent('queue');
  assert.equal(ui.st.runState, 'running');
  assert.equal(ui.st.queue.length, 0);
  assert.equal(ui.st.draft, '');
});

test('read-only hosts cannot move or cancel pending messages', async () => {
  const { ui, calls } = await fixture(detail(parked, [{ id: parked.pendingId, text: 'safe' }]));
  ui.host.canWrite = () => false;
  assert.doesNotMatch(ui.writerWaitHtml(), /在分支继续|取消等待/);
  await ui.resolvePending('forkPending');
  await ui.resolvePending('cancelQueued');
  assert.deepEqual(calls, []);
});

for (const started of [true, false]) {
  test(`pending fork claims a ticket once and never retries the prompt (started=${started})`, async () => {
    const { ui, replies, calls, messages } = await fixture(detail(parked, [{ id: parked.pendingId, text: 'fork me' }]));
    replies['ai.fork'] = { id: 'branch', started };
    replies['ai.session'] = detail({ id: 'branch', status: started ? 'active' : 'idle' });
    await Promise.all([ui.resolvePending('forkPending'), ui.resolvePending('forkPending'), ui.resolvePending('cancelQueued')]);
    assert.deepEqual(calls.filter(([op]) => ['ai.fork', 'ai.send', 'ai.cancelQueued'].includes(op)), [
      ['ai.fork', { ...thread, pendingId: parked.pendingId }],
    ]);
    assert.equal(ui.st.sel.id, 'branch');
    assert.match(messages.at(-1), started ? /原会话不会重发/ : /请检查新分支/);
  });
}

test('a refused send keeps the draft and attachments, without showing a writer action', async () => {
  const { ui, replies } = await fixture();
  ui.st.draft = '  keep this text  ';
  ui.st.attachments = [{ name: 'a.png', dataBase64: 'AA==' }];
  replies['ai.send'] = new Error('BUSY');
  await ui.sendCurrent('send');
  assert.equal(ui.st.draft, '  keep this text  ');
  assert.equal(ui.st.attachments.length, 1);
  assert.equal(ui.st.events.length, 0);
  assert.equal(ui.writerWaitHtml(), '');
});


test('client list excludes hidden sources and archives and keeps independent host and project identities', async () => {
  const { ui } = await fixture();
  const base = { ...thread, title: 'Title', cwd: '/a/repo', updatedAt: 100, status: 'idle' };
  ui.host.selectedAgentId = () => 'one';
  ui.st.listLoaded = true;
  ui.st.sessions = [base, { ...base, id: 'two', cwd: '/b/repo' },
    { ...base, id: '3', kind: 'subagent', parentId: base.id }, { ...base, id: '4', origin: 'headless' },
    { ...base, id: '5', archived: true }, { ...base, id: '6', origin: 'unlisted' }];
  assert.equal(ui.visibleSessions().length, 2);
  assert.equal(ui.listHtml().match(/data-group-toggle=/g).length, 2);
  ui.st.archivedOnly = true;
  assert.deepEqual(ui.visibleSessions().map((s) => s.id), ['5']);
  ui.st.archivedOnly = false;
  ui.st.showSubagents = true;
  assert.deepEqual(ui.orderedRows(ui.visibleSessions()).map((s) => s.depth), [0, 1, 0]);
  ui.st.onlyListed = false;
  assert.equal(ui.visibleSessions().length, 5);
  const other = { ...base, machineId: 'two' };
  assert.equal(ui.orderedRows([base, other]).length, 2);
  ui.st.sessions.unshift(other);
  assert.equal(ui.selectedSummary(), base);
});

test('web-created DSH sessions stay in the client list regardless of desktop registration', async () => {
  const { ui } = await fixture();
  const main = { provider: 'dsh', kind: 'main', cwd: '/web', status: 'idle', updatedAt: 100, createdByAiomne: true };
  const created = ['headless', 'unlisted', 'desktop'].map(origin => ({ ...main, id: origin, origin }));
  ui.st.listLoaded = true;
  ui.st.sessions = [
    ...created,
    { ...main, id: 'external', origin: 'headless', createdByAiomne: false },
    { ...main, id: 'orphan', origin: 'unlisted', createdByAiomne: undefined },
    { ...main, provider: 'codex', id: 'other', origin: 'unlisted' },
    { ...main, id: 'child', origin: 'headless', kind: 'subagent' },
    { ...main, id: 'archive', origin: 'headless', archived: true },
  ];
  assert.deepEqual(ui.visibleSessions().map(s => s.id), ['headless', 'unlisted', 'desktop']);
  assert.equal(ui.unlistedCount(), 3);
  const rows = ui.listHtml().match(/<button\b[^>]*data-session-id=[^>]*>.*?<\/button>/gs) ?? [];
  assert.equal(rows.length, 3);
  for (const row of rows) assert.match(row.replace(/<[^>]*>/g, ''), /网页新建/);
  ui.st.archivedOnly = true;
  assert.deepEqual(ui.visibleSessions().map(s => s.id), ['archive']);
  ui.st.archivedOnly = false;
  ui.st.onlyListed = false;
  assert.deepEqual(ui.visibleSessions().map(s => s.id), ['headless', 'unlisted', 'desktop', 'external', 'orphan', 'other']);
});

async function newDsh(t) {
  const f = await fixture();
  const { ui, replies } = f;
  ui.host.selectedAgentId = () => 'machine';
  ui.host.agent = () => ({ id: 'machine' });
  ui.host.machineName = () => 'Studio';
  ui.host.onSessionCreated = t.mock.fn();
  ui.st.providers.push({ id: 'dsh', capabilities: { create: true, send: true } });
  Object.assign(ui.st, { newOpen: true, newProvider: 'dsh', newCwd: '/new', newText: '  first task  ' });
  const snapshot = detail({ provider: 'dsh', id: 'fresh', kind: 'main', origin: 'headless',
    createdByAiomne: true, cwd: '/new', updatedAt: 100 });
  replies['ai.new'] = { provider: 'dsh', id: 'fresh', started: true };
  replies['ai.sessions'] = { sessions: [snapshot.summary], total: 1 };
  replies['ai.session'] = snapshot;
  // Advance only the short not-found backoffs, never the operation deadlines.
  t.mock.method(window, 'setTimeout', (fn, ms) => {
    if (ms < 5000) queueMicrotask(fn);
    return 1;
  });
  return f;
}

for (const provider of ['codex', 'dsh']) {
  test('new project never inherits the selected conversation or the agent working directory for ' + provider, async t => {
    const { ui, replies, calls, messages } = await newDsh(t);
    ui.host.agent = () => ({ id: 'machine', os: 'win32', caps: { 'ai.createProject': 1 } });
    ui.st.providers[0].capabilities.create = true;
    ui.st.providers.forEach(p => { p.projectRoot = 'X:\\Projects'; });
    ui.st.detail.summary.cwd = 'X:\\Projects\\demo';
    ui.st.providerFilter = provider;
    ui.openNewSession();
    assert.equal(ui.st.newMode, 'project');
    assert.equal(ui.st.newCwd, '');
    assert.match(ui.newSessionHtml(), /data-new-mode="project" aria-pressed="true"/);
    assert.match(ui.newSessionHtml(), /X:\\Projects/);
    assert.doesNotMatch(ui.newSessionHtml(), /X:\\Projects\\demo/);
    ui.st.newText = 'keep my task';
    for (const name of ['', '..', 'a\\b', 'a/b', 'X:\\Projects\\demo']) {
      ui.st.newName = name;
      await ui.createSession();
      assert.ok(ui.st.newError);
      assert.equal(calls.length, 0);
    }
    ui.st.newName = '  独立项目  ';
    assert.equal(ui.projectPreview(), '新建目录 · X:\\Projects\\独立项目');
    ui.st.newParent = 'relative';
    await ui.createSession();
    assert.equal(calls.length, 0);
    ui.st.newParent = provider === 'dsh' ? 'E:\\Work' : '';
    ui.st.newCwd = 'X:\\Projects\\demo'; // Inactive mode must never leak through.
    const cwd = (ui.st.newParent || 'X:\\Projects') + '\\独立项目';
    Object.assign(replies['ai.new'], { provider, cwd });
    Object.assign(replies['ai.session'].summary, { provider, cwd, origin: 'desktop' });
    await ui.createSession();
    assert.deepEqual(calls[0], ['ai.new', { provider, text: 'keep my task',
      createProject: { name: '独立项目', ...(provider === 'dsh' ? { parent: 'E:\\Work' } : {}) } }]);
    assert.equal(ui.st.sel.provider, provider);
    assert.equal(ui.selectedSummary().cwd, cwd);
    assert.ok(messages.some(message => message.includes(cwd)));
  });
}

test('old agents get only a selected, absolute existing directory and no new-project fields', async t => {
  const { ui, calls } = await newDsh(t);
  ui.st.detail.summary.cwd = '/projects/aiomne';
  ui.st.sessions = [{ cwd: '/other/private', machineId: 'other' }, { cwd: '/projects/existing', machineId: 'machine' }];
  ui.openNewSession();
  assert.equal(ui.st.newMode, 'existing');
  assert.equal(ui.st.newCwd, '');
  assert.match(ui.newSessionHtml(), /仅支持在已有目录/);
  assert.match(ui.newSessionHtml(), /projects\/existing/);
  assert.doesNotMatch(ui.newSessionHtml(), /other\/private|ai-new-name|data-new-mode/);
  ui.st.newText = 'first task';
  ui.st.newName = 'ignored';
  for (const cwd of ['', '   ', 'relative/path']) {
    ui.st.newCwd = cwd;
    await ui.createSession();
    assert.equal(calls.length, 0);
    assert.match(ui.st.newError, /绝对路径/);
  }
  ui.st.newCwd = '/projects/existing';
  await ui.createSession();
  assert.deepEqual(calls[0], ['ai.new', { provider: 'dsh', text: 'first task', cwd: '/projects/existing' }]);
});

test('losing project creation support after opening the form cannot send ai.new without a cwd', async t => {
  const { ui, calls } = await newDsh(t);
  let version = 1;
  ui.host.agent = () => ({ id: 'machine', caps: { 'ai.createProject': version } });
  ui.openNewSession();
  ui.st.newText = 'first task';
  ui.st.newName = 'private';
  version = 0;
  await ui.createSession();
  assert.equal(calls.length, 0);
  assert.match(ui.st.newError, /不支持新建项目/);
  ui.openNewSession();
  assert.equal(ui.st.newMode, 'existing');
});

test('board shortcuts preserve project intent while the provider list is still loading', async t => {
  const { ui, calls, replies } = await newDsh(t);
  const providers = Promise.withResolvers();
  ui.host.agent = () => ({ id: 'machine', caps: { 'ai.createProject': 1 } });
  ui.host.returnToProject = t.mock.fn();
  ui.st.providers = [];
  replies['ai.providers'] = providers.promise;
  ui.openNewSession({ provider: 'dsh', cwd: '/work/empty' });
  assert.match(ui.newSessionHtml(), /正在读取/);
  providers.resolve({ providers: ['codex', 'dsh'].map(id => ({ id, label: id, capabilities: { create: true } })) });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(ui.st.newProvider, 'dsh');
  assert.equal(ui.st.newMode, 'existing');
  assert.equal(ui.st.newCwd, '/work/empty');
  ui.closeNewSession();
  assert.equal(ui.host.returnToProject.mock.callCount(), 1);
  ui.openNewSession({ provider: 'dsh', cwd: '/work/empty' });
  ui.st.newText = 'first';
  await ui.createSession();
  assert.deepEqual(calls.find(([op]) => op === 'ai.new')[1], { provider: 'dsh', cwd: '/work/empty', text: 'first' });
  assert.deepEqual(ui.host.onSessionCreated.mock.calls[0].arguments, ['machine', { provider: 'dsh', id: 'fresh', cwd: '/work/empty' }]);
});

test('a new project uses the agent-confirmed cwd for the dashboard even after changing modes', async t => {
  const { ui, replies, calls } = await newDsh(t);
  ui.host.agent = () => ({ id: 'machine', os: 'linux', caps: { 'ai.createProject': 1 } });
  ui.st.providers[1].projectRoot = '/home/user/Projects';
  ui.openNewSession({ cwd: '/work/aiomne', provider: 'dsh' });
  ui.st.newMode = 'project';
  ui.st.newName = '日程';
  ui.st.newText = 'create the first page';
  assert.equal(ui.projectPreview(), '新建目录 · /home/user/Projects/日程');
  ui.selectSession('codex', 'original'); // reconnect with the previous deep link
  assert.equal(ui.st.newOpen, true);
  const cwd = '/mnt/disk/Projects/日程';
  replies['ai.new'].cwd = cwd;
  replies['ai.session'].summary.cwd = '';
  replies['ai.sessions'] = { sessions: [] };
  await ui.createSession();
  assert.deepEqual(calls[0], ['ai.new', { provider: 'dsh', text: 'create the first page', createProject: { name: '日程' } }]);
  assert.equal(ui.selectedSummary().cwd, cwd);
  assert.deepEqual(ui.host.onSessionCreated.mock.calls[0].arguments, ['machine', { provider: 'dsh', id: 'fresh', cwd }]);
});

test('a partial project creation failure keeps the form and never falls back to an implicit directory', async t => {
  const { ui, replies, calls } = await newDsh(t);
  ui.host.agent = () => ({ id: 'machine', os: 'linux', caps: { 'ai.createProject': 1 } });
  ui.openNewSession();
  ui.st.newParent = '/srv/projects';
  ui.st.newName = 'A&B';
  ui.st.newText = 'my task';
  replies['ai.new'] = new Error('项目目录已创建（/srv/projects/A&B）。请先检查会话列表。');
  await ui.createSession();
  assert.deepEqual(calls.map(([op]) => op), ['ai.new']);
  assert.equal(ui.st.newBusy, false);
  assert.equal(ui.st.newOpen, true);
  assert.equal(ui.st.newMode, 'project');
  assert.equal(ui.st.newText, 'my task');
  assert.match(ui.newSessionHtml(), /项目目录已创建（\/srv\/projects\/A&amp;B）/);
  assert.equal(ui.host.onSessionCreated.mock.callCount(), 0);
});

test('creating DSH retries only reads and reveals the new chat despite stale searches, filters and a pre-create list', async t => {
  const { ui, calls, replies } = await newDsh(t);
  const oldPage = Promise.withResolvers(), search = Promise.withResolvers();
  const fresh = replies['ai.sessions'];
  Object.assign(ui.st, { query: 'old', providerFilter: 'codex', group: 'provider', unreadOnly: true, archivedOnly: true });
  ui.partialIndex = true;
  ui.st.collapsedGroups.add('dsh');
  replies['ai.sessions'] = oldPage.promise;
  replies['ai.search'] = search.promise;
  const oldList = ui.loadSessions(true), pending = ui.runDeepSearch();
  replies['ai.sessions'] = fresh;
  const original = ui.host.call;
  let reads = 0;
  ui.host.call = async (op, args) => {
    if (op === 'ai.session' && ++reads <= 2) throw Object.assign(new Error('pending'), { code: 'NOT_FOUND' });
    return original(op, args);
  };
  const created = ui.createSession();
  ui.openNewSession();
  await Promise.all([created, ui.createSession()]);
  oldPage.resolve({ sessions: [] });
  search.resolve({ hits: [{ title: 'old result' }] });
  await Promise.all([oldList, pending]);
  assert.equal(reads, 3);
  assert.deepEqual(calls.filter(([op]) => op === 'ai.new'), [['ai.new', { provider: 'dsh', text: 'first task', cwd: '/new' }]]);
  assert.equal(ui.st.draft, '');
  assert.equal(ui.st.newError, '');
  assert.equal(ui.st.detailError, '');
  assert.equal(ui.st.sel.id, 'fresh');
  assert.equal(ui.st.providerFilter, 'dsh');
  assert.equal(ui.st.query, '');
  assert.equal(ui.st.deepBusy, false);
  assert.deepEqual(ui.st.deepHits, []);
  assert.equal(ui.st.onlyListed, true);
  assert.equal(ui.st.unreadOnly || ui.st.archivedOnly, false);
  assert.deepEqual(ui.host.onSessionCreated.mock.calls[0].arguments, ['machine']);
  ui.showList();
  assert.match(ui.listHtml(), /data-session-id="fresh"/);
  await ui.loadSessions(true);
  assert.deepEqual(ui.visibleSessions().map(s => s.id), ['fresh']);
});

test('an unconfirmed DSH first message stays in its original draft even when the index lags', async t => {
  const { ui, calls, replies } = await newDsh(t);
  Object.assign(replies['ai.new'], { started: false, warning: '请先核对 <投递状态>' });
  replies['ai.sessions'] = { sessions: [], total: 0 };
  await ui.createSession();
  assert.equal(ui.st.sel.id, 'fresh');
  assert.equal(ui.st.newOpen, false);
  assert.equal(ui.st.draft, '  first task  ');
  assert.match(ui.runLineHtml(), /请先核对 &lt;投递状态&gt;/);
  assert.match(ui.listHtml(), /data-session-id="fresh"/);
  await ui.openSession('dsh', 'fresh', { auto: true });
  assert.equal(ui.st.draft, '  first task  ');
  assert.equal(ui.st.lastError, replies['ai.new'].warning);
  assert.deepEqual(calls.map(([op]) => op), ['ai.new', 'ai.session', 'ai.sessions', 'ai.session']);
});

test('returning to the list before a slow all-machine refresh shows the right DSH session immediately', async t => {
  const { ui, replies } = await newDsh(t);
  const slow = Promise.withResolvers(), started = Promise.withResolvers();
  ui.st.allMachines = true;
  ui.host.peers = () => [{ id: 'machine', name: 'Studio' }, { id: 'other', name: 'Other' }];
  ui.host.callAgent = async id => {
    if (id === 'machine') return replies['ai.sessions'];
    started.resolve();
    return slow.promise;
  };
  const pending = ui.createSession();
  await started.promise;
  ui.showList();
  assert.match(ui.listHtml(), /data-machine-id="machine"[^>]*data-session-id="fresh"/);
  slow.resolve({ sessions: [], total: 0 });
  await pending;
  assert.deepEqual(ui.visibleSessions().map(s => [s.machineId, s.id]), [['machine', 'fresh']]);
});

test('an unreadable new DSH transcript offers read-only recovery without another create or send', async t => {
  const { ui, calls, replies } = await newDsh(t);
  const fresh = replies['ai.session'];
  replies['ai.session'] = Object.assign(new Error('pending'), { code: 'NOT_FOUND' });
  await ui.createSession();
  assert.match(ui.st.detailError, /已创建.*重新读取/);
  assert.equal(ui.st.newOpen, false);
  assert.ok(calls.filter(([op]) => op === 'ai.session').length <= 5);
  replies['ai.session'] = fresh;
  await ui.openSession('dsh', 'fresh');
  assert.equal(ui.st.detailError, '');
  assert.equal(ui.st.detail.summary.id, 'fresh');
  assert.deepEqual(calls.filter(([op]) => ['ai.new', 'ai.send'].includes(op)).map(([op]) => op), ['ai.new']);
});

test('a late DSH create cannot select its ID or restore the first message on another machine', async t => {
  const { ui, calls, replies } = await newDsh(t);
  const deferred = Promise.withResolvers();
  replies['ai.new'] = deferred.promise;
  const pending = ui.createSession();
  ui.reset();
  ui.host.selectedAgentId = () => 'other';
  deferred.resolve({ provider: 'dsh', id: 'wrong-machine', started: false, warning: 'not sent' });
  await pending;
  assert.deepEqual(calls.map(([op]) => op), ['ai.new']);
  assert.equal(ui.st.sel, null);
  assert.equal(ui.st.draft, '');
  assert.equal(ui.host.onSessionCreated.mock.callCount(), 0);
});

test('a missing DSH credential is visible once per failed turn in the ordinary conversation', async () => {
  const { ui } = await fixture(detail({ provider: 'dsh', lastTurnStatus: 'failed' }));
  const reason = '请先配置 DSH 密钥。';
  const failure = { kind: 'turn.end', text: reason, control: { status: 'failed', errorCode: 'MISSING_CREDENTIAL' } };
  ui.st.events = [
    { seq: 1, turn: 1, kind: 'message.user', text: '第一条任务' },
    { seq: 2, turn: 1, ...failure },
  ];
  const conversation = () => ui.conversationRowsHtml().replace(/<details\b.*?<\/details>/gs, '').replace(/<[^>]*>/g, '');
  assert.match(conversation(), /第一条任务.*请先配置 DSH 密钥。/s);
  assert.equal(conversation().split(reason).length - 1, 1);
  ui.st.events.push(
    { seq: 3, turn: 2, kind: 'message.user', text: '重试' },
    { seq: 4, turn: 2, kind: 'message.assistant', text: reason },
    { seq: 5, turn: 2, ...failure },
  );
  assert.equal(conversation().split(reason).length - 1, 2);
  ui.st.events.push(
    { seq: 6, turn: 3, kind: 'message.user', text: '再次重试' },
    { seq: 7, turn: 3, ...failure },
    { seq: 8, turn: 3, ...failure },
    { seq: 9, turn: 4, kind: 'turn.end', text: 'internal payload', control: { status: 'failed' } },
  );
  assert.equal(conversation().split(reason).length - 1, 3);
  assert.doesNotMatch(conversation(), /internal payload/);
});

test('conversation preserves progress, tool and reply order, long text and repeated prompts', async () => {
  const { ui } = await fixture();
  const prompt = { kind: 'message.user', text: 'same prompt' };
  ui.st.events = [
    { seq: 0, kind: 'message.system', text: 'hidden_context' },
    { seq: 1, ...prompt },
    { seq: 2, kind: 'message.assistant', text: 'working_note', control: { phase: 'commentary' } },
    { seq: 3, kind: 'tool.call', tool: { name: 'check' } },
    { seq: 4, kind: 'message.assistant', text: 'a'.repeat(13500) + ' last_word' },
    { seq: 5, ...prompt }, { seq: 6, kind:'message.assistant', text:'  ' },
    { seq: 1e12, kind: 'message.assistant', text:'live_fragment', control: { live: true } },
  ];
  const html = ui.conversationRowsHtml();
  assert.doesNotMatch(html, /live_fragment|hidden_context|message\.system/);
  assert.equal(html.match(/same prompt/g).length, 2);
  assert.equal(html.match(/class="chat-entry/g).length, 3);
  assert.ok(!html.includes('working_note') && html.includes('last_word'));
  assert.ok(html.includes('1 条进度 · 1 次工具调用'));
  ui.st.expandedActivity.add(2);
  const expanded = ui.conversationRowsHtml();
  assert.ok(expanded.indexOf('working_note') < expanded.indexOf('data-kind="tool.call"'));
  assert.ok(expanded.indexOf('data-kind="tool.call"') < expanded.indexOf('last_word'));
  assert.equal(ui.lastDurableSeq(), 6);
});

test('Codex folds commentary, preserves every final and async answer, and searches folded notes', async () => {
  const { ui } = await fixture();
  const assistant = (seq, text, phase, delivery) => ({
    seq, turn: 1, kind: 'message.assistant', text, control: { phase, delivery },
  });
  ui.st.events = [
    assistant(50, 'checking', 'commentary'),
    assistant(51, 'choose one', 'final_answer', 'async'),
    { seq: 52, turn: 1, kind: 'message.user', text: 'option A' },
    assistant(53, 'reading', 'commentary'),
    assistant(54, 'writing', 'commentary'),
    assistant(55, 'answer A', 'final_answer'),
    assistant(56, 'answer B', 'final_answer'),
  ];
  const html = ui.conversationRowsHtml();
  assert.equal(html.match(/<details class="ev-activity"/g).length, 2);
  assert.doesNotMatch(html, /checking|reading|writing|<details[^>]+ open/);
  assert.match(html, /choose one.*option A.*answer A.*answer B/s);
  ui.st.search = 'reading';
  assert.match(ui.conversationRowsHtml(), /<details[^>]+ open>.*<mark>reading<\/mark>/s);
  ui.st.search = '';
  assert.equal(ui.conversationRowsHtml(), html);
  ui.st.view = 'detail';
  assert.match(ui.timelineRowsHtml(true), /checking.*reading.*writing/s);
});

const progressEvent = (seq, turn, text = 'progress ' + seq) => ({
  seq, turn, kind: 'message.assistant', text, control: { phase: 'commentary', turnId: 'turn-' + turn },
});
const runningCodex = { status: 'active', lastTurnStatus: 'inProgress', activeTurnId: 'turn-2' };

test('Codex only inlines progress from the running turn and merges it into a lazy process when done', async () => {
  const { ui } = await fixture(detail(runningCodex));
  ui.st.events = [
    progressEvent(0, 1, 'past note'),
    { seq: 1, kind: 'message.assistant', turn: 1, text: 'past result', control: { phase: 'final_answer' } },
    { seq: 2, kind: 'turn.end', turn: 1, control: { turnId: 'turn-1' } },
    { seq: 3, kind: 'turn.start', turn: 2, control: { turnId: 'turn-2' } },
    { seq: 4, kind: 'message.user', turn: 2, text: 'current prompt' },
    progressEvent(5, 2),
    { seq: 6, kind: 'tool.call', tool: { name: 'read' } },
    { seq: 7, kind: 'tool.result', text: 'raw output' },
    progressEvent(8, 2),
  ];
  const active = ui.conversationRowsHtml();
  assert.doesNotMatch(active, /past note|raw output|data-kind="tool.call"/);
  assert.match(active, /past result.*current prompt.*progress 5.*1 次工具调用.*progress 8/s);
  assert.equal(active.match(/class="chat-entry from-ai progress-note"/g).length, 2);
  assert.equal(ui.st.expandedActivity.size, 0);
  ui.st.expandedRunningTools.add(6);
  assert.match(ui.conversationRowsHtml(), /progress 5.*raw output.*progress 8/s);
  ui.onLiveEvent({ seq: 9, turn: 2, kind: 'message.assistant', text: 'the answer', control: { phase: 'final_answer' } });
  ui.onLiveEvent({ seq: 10, turn: 2, kind: 'turn.end', control: { turnId: 'turn-2', status: 'completed' } });
  const ended = ui.conversationRowsHtml();
  assert.doesNotMatch(ended, /past note|progress 5|progress 8|raw output|<details[^>]* open/);
  assert.match(ended, /past result.*current prompt.*查看过程.*2 条进度 · 1 次工具调用.*the answer/s);
  ui.st.expandedActivity.add(5);
  assert.match(ui.conversationRowsHtml(), /progress 5.*raw output.*progress 8.*the answer/s);
  ui.onLiveEvent({ seq: 11, kind: 'turn.start', turn: 3, control: { turnId: 'turn-3' } });
  ui.onLiveEvent(progressEvent(12, 3));
  assert.match(ui.conversationRowsHtml(), /progress 5.*progress 8.*the answer.*progress 12/s);
  ui.st.expandedActivity.clear();
  assert.doesNotMatch(ui.conversationRowsHtml(), /progress 5|progress 8/);
});

test('progress stays visible across steering and questions in one Codex turn, with no stream duplicates', async () => {
  const { ui } = await fixture(detail({ ...runningCodex, queued: 1 }));
  ui.st.events = [
    progressEvent(1, 2),
    { ...progressEvent(2, 2, 'question'), control: { phase: 'commentary', delivery: 'async' } },
    { seq: 3, turn: 2, kind: 'message.user', text: 'clarification' },
    { seq: 4, kind: 'tool.result', control: { questionReplies: [{ question: 'which', answer: 'option A' }] } },
    { ...progressEvent(1e12, 2, 'duplicate'), control: { live: true } },
    progressEvent(5, 2),
  ];
  assert.match(ui.conversationRowsHtml(), /progress 1.*question.*clarification.*which.*option A.*progress 5/s);
  assert.doesNotMatch(ui.conversationRowsHtml(), /duplicate/);
  ui.onLiveEvent({ seq: 6, kind: 'turn.end', turn: 1, control: { turnId: 'turn-1' } });
  assert.match(ui.conversationRowsHtml(), /progress 1.*progress 5/s);
  ui.onLiveEvent({ seq: 7, kind: 'turn.end', turn: 2, control: { turnId: 'turn-2', aborted: true } });
  assert.doesNotMatch(ui.conversationRowsHtml(), /progress 1|progress 5|duplicate/);
  assert.match(ui.conversationRowsHtml(), /question.*clarification.*which.*option A/s);
});

test('Codex tail reads without a start marker respect turn IDs, numeric boundaries and history windows', async () => {
  const { ui } = await fixture(detail(runningCodex));
  ui.st.events = [progressEvent(600, 1)];
  assert.doesNotMatch(ui.conversationRowsHtml(), /progress 600/);
  ui.st.events.push(progressEvent(601, 2));
  ui.st.hasMore = true;
  assert.doesNotMatch(ui.conversationRowsHtml(), /progress 60/);
  ui.st.hasMore = false;
  assert.match(ui.conversationRowsHtml(), /progress 601/);
  assert.doesNotMatch(ui.conversationRowsHtml(), /progress 600/);
  ui.st.detail.summary.activeTurnId = undefined;
  for (const event of ui.st.events) delete event.control.turnId;
  assert.match(ui.conversationRowsHtml(), /progress 601/);
  assert.doesNotMatch(ui.conversationRowsHtml(), /progress 600/);
  ui.st.events.push({ seq: 602, turn: 2, kind: 'turn.end' });
  assert.doesNotMatch(ui.conversationRowsHtml(), /progress 60/);
});

test('a status-only transition repaints Codex progress once even if the page size never changes', async () => {
  const { ui, replies } = await fixture();
  ui.st.events = [progressEvent(10, 2)];
  const rendered = [];
  ui.paintTimeline = () => rendered.push(ui.conversationRowsHtml());
  replies['ai.session'] = detail(runningCodex);
  await ui.refreshSelectedStatus();
  await ui.refreshSelectedStatus();
  assert.equal(rendered.length, 1);
  assert.match(rendered[0], /progress 10/);
  replies['ai.session'] = detail({ status: 'done', lastTurnStatus: 'completed', waitingForWriter: true });
  await ui.refreshSelectedStatus();
  assert.equal(rendered.length, 2);
  assert.doesNotMatch(rendered[1], /progress 10/);
  assert.match(rendered[1], /查看过程/);
});

for (const [kind, status] of [['turn.end', 'completed'], ['error', 'failed'], ['turn.end', 'interrupted']]) {
  test('Codex live ' + status + ' immediately folds progress before history catches up', async () => {
    const { ui } = await fixture(detail(runningCodex));
    ui.st.events = [progressEvent(80, 2)];
    let html = ui.conversationRowsHtml();
    ui.paintTimeline = () => { html = ui.conversationRowsHtml(); };
    assert.match(html, /progress 80/);
    ui.onLiveEvent({ seq: 1e12, kind, control: { method: 'turn/completed', turnId: 'turn-2', status, live: true } });
    assert.doesNotMatch(html, /progress 80/);
    assert.match(html, /查看过程/);
  });
}

test('a running DSH session keeps the existing collapsed progress behavior', async () => {
  const { ui } = await fixture(detail({ status: 'active', provider: 'dsh' }));
  ui.st.events = [progressEvent(1, 1)];
  assert.doesNotMatch(ui.conversationRowsHtml(), /progress 1/);
});

test('an open group survives earlier pages and live updates but does not leak between sessions', async () => {
  const { ui } = await fixture();
  const note = (seq) => ({ seq, kind: 'message.assistant', control: { phase: 'commentary' }, text: 'note ' + seq });
  ui.st.events = [note(8)];
  assert.doesNotMatch(ui.conversationRowsHtml(), /note 8/);
  ui.st.expandedActivity.add(8);
  ui.st.events = [note(7), note(8), note(9), { seq: 10, kind: 'turn.end', control: { aborted: true } }];
  assert.match(ui.conversationRowsHtml(), /已中断.*note 7.*note 8.*note 9/s);
  await ui.openSession('codex', 'another-thread');
  ui.st.events = [note(8)];
  assert.doesNotMatch(ui.conversationRowsHtml(), /note 8/);
});

test('unmarked progress needs tools and a subsequent reply in the same turn and prompt', async () => {
  const { ui } = await fixture();
  const reply = (seq, turn, text, control) => ({ seq, turn, kind: 'message.assistant', text, control });
  ui.st.events = [
    reply(1, 1, 'before tool'), { seq: 2, kind: 'tool.call', turn: 1 },
    reply(3, 1, 'DSH step', { toolCalls: ['read'] }), reply(4, 1, 'first answer'),
    reply(5, 1, 'additional answer', { toolCalls: ['write'] }),
    reply(6, 2, 'interrupted text'), { seq: 7, turn: 2, kind: 'subagent.start' },
    { seq: 8, turn: 2, kind: 'message.user', text: 'continue' },
    reply(9, 2, 'last answer', { toolCalls: ['check'] }),
  ];
  const html = ui.conversationRowsHtml();
  assert.doesNotMatch(html, /before tool|DSH step/);
  assert.match(html, /first answer.*additional answer.*interrupted text.*continue.*last answer/s);
  assert.match(html, /2 条进度/);
});

// Legacy agents return the first page even when the client requests the tail.
async function pagedFixture({ legacy = false, promptAt = 900 } = {}) {
  const { ui } = await fixture();
  const requests = [];
  const rows = Array.from({ length: 1200 }, (_, seq) => ({ seq, kind: 'tool.call' }));
  rows[promptAt] = { seq: promptAt, kind: 'message.user', text: 'start' };
  ui.host.call = async (op, args) => {
    assert.equal(op, 'ai.session');
    assert.equal(args.withRaw, false);
    assert.ok(args.kinds.includes('message.user'));
    assert.ok(args.kinds.includes('tool.call'));
    const { limit, tail } = args;
    requests.push([args.offset, limit, !!tail]);
    const offset = tail && !legacy ? Math.max(0, rows.length - limit) : args.offset;
    return { ...detail(), events: rows.slice(offset, offset + limit), offset, total: rows.length, hasMore: offset + limit < rows.length };
  };
  return { ui, requests };
}

for (const legacy of [false, true]) {
  test(legacy ? 'an agent ignoring tail gets one offset fallback' : 'the newest page loads in one call without a size probe', async () => {
    const { ui, requests } = await pagedFixture({ legacy });
    const page = await ui.fetchNewestPage(thread.provider, thread.id);
    assert.deepEqual(requests, legacy ? [[0, 500, true], [700, 500, false]] : [[0, 500, true]]);
    assert.equal(page.offset, 700);
    assert.equal(page.events.length, 500);
    assert.equal(page.events.at(-1).seq, 1199);
    assert.equal(page.hasMore, false);
  });
}

test('tool-heavy turns render the latest page while loading the preceding user message', async () => {
  const { ui, requests } = await pagedFixture({ promptAt: 430 });
  const read = ui.host.call;
  const wait = Promise.withResolvers();
  ui.host.call = async (op, args) => {
    const result = await read(op, args);
    if (!args.tail) await wait.promise;
    return result;
  };
  await ui.openSession(thread.provider, thread.id);
  assert.equal(ui.st.detailLoading, false);
  assert.equal(ui.st.events.length, 500);
  assert.equal(ui.st.events.at(-1).seq, 1199);
  assert.deepEqual(requests, [[0, 500, true], [200, 500, false]]);
  wait.resolve();
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(ui.st.loadedFrom, 200);
  assert.equal(ui.st.events.length, 1000);
  assert.equal(ui.st.events.at(-1).seq, 1199);
  assert.equal(ui.st.events[230].text, 'start');
});

test('a short external turn that finishes between idle polls still refreshes the conversation', async () => {
  const { ui, replies } = await fixture();
  replies['ai.session'] = { ...detail(), total: 2, events: [
    { seq: 0, kind: 'message.user', text: 'external' }, { seq: 1, kind: 'message.assistant', text: 'response' },
  ] };
  await ui.refreshSelectedStatus();
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(ui.st.events.map((ev) => ev.text), ['external', 'response']);
});

function chatPage(id, text, overrides = {}) {
  return {
    ...detail({ id, updatedAt: 100, events: 1, ...overrides }),
    total: 1, events: [{ seq: 0, kind: 'message.user', text }],
  };
}

test('cold Codex opens with a read-only preview then starts a single watch at the real cursor',async t=>{
  const {ui,connected}=watchFixture(t);
  const full = Promise.withResolvers();
  const requests=[];
  ui.host.call=async (op,args)=>{
    assert.equal(op,'ai.session');
    requests.push(args);
    return args.acceptPreview ? {...chatPage('a','preview <tag>'),preview:true} : full.promise;
  };
  const opening=ui.openSession('codex','a');
  await new Promise(resolve=>setImmediate(resolve));
  assert.equal(ui.st.detailLoading,true);
  assert.equal(ui.st.detail,null);
  assert.equal(ui.st.events.length,0);
  assert.equal(connected().length,0);
  const html=ui.detailHtml();
  assert.match(html,/preview &lt;tag&gt;/);
  assert.match(html,/同步历史和会话状态/);
  assert.doesNotMatch(html,/data-copy=|ai-draft|<tag>/);
  assert.deepEqual(requests.map(r=>r.acceptPreview),[true,undefined]);
  const page=chatPage('a','live page');
  page.events[0].seq=833;
  full.resolve(page);
  await opening;
  assert.equal(ui.st.events[0]?.text,'live page');
  assert.equal(ui.st.nextOffset,1);
  assert.equal(ui.sessionRead,undefined);
  assert.equal(connected().length,1);
});

test('a late preview cannot reopen a previous conversation or request its full page',async t=>{
  const {ui,connected}=watchFixture(t);
  const delayed=Promise.withResolvers();
  const requests=[];
  ui.host.call=async (_op,args)=>{
    requests.push(args.id);
    return args.id==='a'?delayed.promise:chatPage('b','show b');
  };
  const opening=ui.openSession('codex','a');
  await ui.openSession('codex','b');
  delayed.resolve({...chatPage('a','a'),preview:true});
  await opening;
  assert.deepEqual(requests,['a','b']);
  assert.equal(ui.st.events[0]?.text,'show b');
  assert.equal(connected().length,1);
});

test('a previous turn’s catch-up timer cannot strand a slow chat on its loading screen', async t => {
  const { ui, replies, calls } = await fixture(detail(active));
  const timers = new Map();
  let id = 0;
  t.mock.method(window, 'setTimeout', callback => {
    timers.set(++id, callback);
    return id;
  });
  t.mock.method(window, 'clearTimeout', key => timers.delete(key));
  ui.catchUpSoon(3000);
  const previous = ui.catchUpTimer;
  const tail = Promise.withResolvers();
  replies['ai.session'] = tail.promise;
  const opening = ui.openSession('codex', 'slow');
  // A cheap count or an older page can arrive before the new chat's tail.
  replies['ai.session'] = chatPage('slow', 'older');
  timers.get(previous)?.();
  await new Promise(resolve => setImmediate(resolve));
  tail.resolve(chatPage('slow', 'latest'));
  await opening;
  assert.equal(ui.st.detailLoading, false);
  assert.equal(ui.st.events[0]?.text, 'latest');
  assert.deepEqual(calls.map(([, args]) => [args.id, args.tail]), [['slow', true]]);
});

test('a delayed first page cannot be replaced by pagination or a pending count from a different chat', async () => {
  const { ui, replies, calls } = await fixture(detail(active));
  const count = Promise.withResolvers();
  replies['ai.session'] = count.promise;
  const catchUp = ui.catchUpTranscript();
  const slow = Promise.withResolvers();
  replies['ai.session'] = slow.promise;
  const pending = ui.openSession('codex', 'next');
  count.resolve({ ...detail(active), total: 20 });
  await catchUp;
  await ui.catchUpTranscript(12);
  await ui.loadSessionPage(false);
  slow.resolve(chatPage('next', 'newest'));
  await pending;
  assert.equal(ui.st.detailLoading, false);
  assert.equal(ui.st.events[0].text, 'newest');
  assert.deepEqual(calls.map(([, args]) => [args.id, args.limit]), [[thread.id, 1], ['next', 500]]);
});

test('slow phone reads show real progress and retry a smaller tail without reusing the stalled operation', async t => {
  const { ui, intervals, connected } = watchFixture(t);
  const oldWindow = globalThis.window;
  const oldDocument = globalThis.document;
  globalThis.window = { ...oldWindow, matchMedia: () => ({ matches: true }) };
  const phase = {}, info = {}, retry = { hidden: true };
  globalThis.document = { ...oldDocument, getElementById: id =>
    ({ 'ai-read-phase': phase, 'ai-read-info': info, 'ai-detail-retry': retry })[id] ?? oldDocument.getElementById(id) };
  t.after(() => { globalThis.window = oldWindow; globalThis.document = oldDocument; });
  const clock = t.mock.method(Date, 'now', () => 1_000_000);
  const slow = Promise.withResolvers();
  const reads = [];
  ui.host.call = (op, args, timeout, progress) => {
    reads.push({ op, args, timeout, progress });
    progress('sent');
    return reads.length === 1 ? slow.promise : Promise.resolve(chatPage('a', 'fresh'));
  };
  const opening = ui.openSession('codex', 'a');
  ui.bindDetail();
  assert.match(phase.textContent, /等待电脑/);
  assert.match(info.textContent, /80 条事件/);
  assert.equal(retry.hidden, true);
  reads[0].progress('received');
  assert.match(phase.textContent, /解密/);
  reads[0].progress('decoded');
  assert.match(phase.textContent, /解析/);
  clock.mock.mockImplementation(() => 1_006_000);
  intervals.get(ui.readTimer)();
  assert.equal(retry.hidden, false);
  assert.match(info.textContent, /6 秒/);
  retry.onclick();
  assert.match(phase.textContent, /等待电脑/);
  reads[0].progress('decoded');
  assert.match(phase.textContent, /等待电脑/);
  await new Promise(resolve => setImmediate(resolve));
  slow.resolve(chatPage('a', 'stale'));
  await opening;
  assert.equal(ui.st.events[0]?.text, 'fresh');
  assert.equal(ui.st.detailLoading, false);
  assert.equal(ui.readTimer, undefined);
  assert.deepEqual(reads.map(r => [r.op, r.args.tail, r.args.limit, r.timeout]),
    [['ai.session', true, 80, 45000], ['ai.session', true, 40, 45000]]);
  assert.equal(connected().length, 1);
});

test('a timeout preserves the last confirmed stage and allows a fresh read', async () => {
  const { ui } = await fixture();
  ui.host.call = async (_op, _args, _timeout, progress) => {
    progress('sent');
    throw Object.assign(new Error('timeout: ai.session'), { code: 'TIMEOUT' });
  };
  await ui.openSession('codex', 'late');
  assert.equal(ui.st.detailLoading, false);
  assert.match(ui.detailHtml(), /读取会话超时/);
  assert.match(ui.detailHtml(), /等待电脑/);
  assert.match(ui.detailHtml(), /id="ai-detail-retry">重新读取/);
  const read = Promise.withResolvers();
  ui.host.call = () => read.promise;
  const opening = ui.openSession('codex', 'late', { retry: true });
  assert.doesNotMatch(ui.detailHtml(), /超时/);
  read.resolve(chatPage('late', 'recovered'));
  await opening;
  assert.equal(ui.st.events[0].text, 'recovered');
});

test('concurrent requests for one chat share a read, and a failed read can be retried', async () => {
  const { ui, replies, calls } = await fixture();
  const read = Promise.withResolvers();
  replies['ai.session'] = read.promise;
  const fetch = () => ui.fetchNewestPage(thread.provider, thread.id);
  const both = Promise.allSettled([fetch(), fetch()]);
  assert.equal(calls.length, 1);
  read.reject(new Error('offline'));
  assert.deepEqual((await both).map((r) => r.reason.message), ['offline', 'offline']);
  replies['ai.session'] = chatPage(thread.id, 'retry');
  assert.equal((await fetch()).events[0].text, 'retry');
  assert.equal(calls.length, 2);
});

test('a reset during a legacy request cannot follow up or replace the same chat on a new host', async () => {
  const { ui, replies, calls } = await fixture();
  const previous = Promise.withResolvers();
  replies['ai.session'] = previous.promise;
  const first = ui.openSession('codex', 'same-id');
  ui.reset();
  replies['ai.session'] = chatPage('same-id', 'new host');
  const second = ui.openSession('codex', 'same-id');
  previous.resolve({ ...chatPage('same-id', 'stale'), hasMore: true, total: 1200 });
  await Promise.all([first, second]);
  assert.deepEqual(calls.map(([, args]) => args.tail), [true, true]);
  assert.equal(ui.st.events[0].text, 'new host');
});

async function switchedChat() {
  const a = chatPage('a', 'original');
  const b = chatPage('b', 'another');
  const ctx = await fixture(a);
  ctx.ui.host.selectedAgentId = () => 'one';
  ctx.ui.st.sessions = [a.summary, b.summary];
  ctx.replies['ai.session'] = b;
  await ctx.ui.openSession('codex', 'b');
  ctx.calls.length = 0;
  return ctx;
}

test('returning to an unchanged idle chat renders immediately and coalesces background status checks', async () => {
  const { ui, replies, calls } = await switchedChat();
  const status = Promise.withResolvers();
  replies['ai.session'] = status.promise;
  const opening = ui.openSession('codex', 'a');
  assert.equal(ui.st.events[0]?.text, 'original');
  assert.equal(ui.st.detailLoading, false);
  const concurrent = ui.refreshSelectedStatus();
  assert.deepEqual(calls.map(([op, args]) => [op, args.id, args.limit]), [['ai.session', 'a', 1]]);
  status.resolve(chatPage('a', 'original'));
  await Promise.all([opening, concurrent]);
});

for (const [name, change] of [
  ['another machine', (ui) => { ui.host.selectedAgentId = () => 'two'; }],
  ['a new queued input', (ui) => { ui.st.sessions[0].queued = 1; }],
  ['a writer wait', (ui) => { ui.st.sessions[0].waitingForWriter = true; }],
  ['a newer transcript', (ui) => { ui.st.sessions[0].updatedAt++; }],
  ['a new completion with unchanged sidebar recency', (ui) => {
    ui.st.sessions[0].lastTurnEndedAt = finishedTurn.lastTurnEndedAt;
  }],
]) {
  test(`a recent chat is reloaded for ${name}`, async () => {
    const { ui, replies, calls } = await switchedChat();
    change(ui);
    replies['ai.session'] = chatPage('a', 'fresh', ui.st.sessions[0]);
    await ui.openSession('codex', 'a');
    assert.deepEqual(calls.map(([, args]) => [args.id, args.tail]), [['a', true]]);
    assert.equal(ui.st.events[0].text, 'fresh');
  });
}

test('complete indexes filter by provider, title, path and id without extra requests', async () => {
  const { ui, replies, calls } = await fixture();
  const sessions = [
    { ...thread, title: 'Search ABC', cwd: '/project/one' },
    { ...thread, id: 'other', title: 'Project', cwd: '/project/abc' },
    { ...thread, provider: 'claude', id: 'abc-3', title: 'Search', cwd: '/project/two' },
  ];
  replies['ai.sessions'] = { sessions, total: sessions.length, providers: ui.st.providers };
  await ui.loadSessions(true);
  ui.st.query = ' AbC ';
  ui.refilter();
  assert.equal(ui.visibleSessions().length, 3);
  ui.st.providerFilter = 'codex';
  ui.refilter();
  assert.deepEqual(ui.visibleSessions().map(s => s.id), [thread.id, 'other']);
  assert.deepEqual(calls, [['ai.sessions', { limit: 2000, deferProviders: true }]]);
});

test('a truncated index still sends search filters and reloads the full index when cleared', async () => {
  const { ui, replies, calls } = await fixture();
  const index = { sessions: [detail().summary], total: 3000, providers: ui.st.providers };
  replies['ai.sessions'] = index;
  await ui.loadSessions(true);
  ui.st.query = 'needle';
  ui.st.providerFilter = 'codex';
  replies['ai.sessions'] = { ...index, sessions: [{ ...thread, id: 'needle' }], total: 1 };
  ui.refilter();
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(ui.visibleSessions().map(s => s.id), ['needle']);
  ui.st.query = '';
  ui.st.providerFilter = null;
  replies['ai.sessions'] = index;
  ui.refilter();
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(calls, [
    ['ai.sessions', { limit: 2000, deferProviders: true }],
    ['ai.sessions', { limit: 2000, deferProviders: true, query: 'needle', provider: 'codex' }],
    ['ai.sessions', { limit: 2000, deferProviders: true }],
  ]);
  assert.equal(ui.visibleSessions()[0].id, thread.id);
});

test('a changed transcript of the same length is refreshed after a cached switch', async () => {
  const { ui, replies, calls } = await switchedChat();
  replies['ai.session'] = chatPage('a', 'edited', { updatedAt: 200 });
  await ui.openSession('codex', 'a');
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(calls.map(([, args]) => args.limit), [1, 500]);
  assert.equal(ui.st.events[0].text, 'edited');
});

test('all-machines search knows when just one host truncated its list', async () => {
  const { ui } = await fixture();
  ui.host.peers = () => [{ id: 'a', name: 'A' }, { id: 'b', name: 'B' }];
  ui.host.callAgent = async (id) => ({ sessions: [detail().summary], total: id === 'a' ? 2300 : 1 });
  const result = await ui.loadAllMachines({ limit: 2000 });
  assert.equal(result.total, 2301);
  assert.deepEqual(result.sessions.map(row => row.machineId), ['a', 'b']);
});

test('all-machines refresh restores Codex steering after the selected host finishes probing', async () => {
  const { ui, replies, calls } = await fixture(detail(active));
  const available = structuredClone(ui.st.providers);
  ui.st.providers[0].capabilities.steer = false;
  ui.st.providersLoaded = true;
  ui.st.allMachines = true;
  ui.host.selectedAgentId = () => 'b';
  ui.host.peers = () => [{ id: 'a', name: 'A' }, { id: 'b', name: 'B' }];
  let selected = [];
  ui.host.callAgent = async (id) => ({
    sessions: [detail(active).summary], total: 1, providers: id === 'b' ? selected : available,
  });
  await ui.loadSessions(true);
  assert.match(ui.composerHtml(), /id="ai-btn-steer"[^>]*disabled/);
  selected = available;
  await ui.loadSessions(true);
  assert.deepEqual(ui.controlReasons('steer'), []);
  selected = [];
  await ui.loadSessions(true);
  assert.deepEqual(ui.controlReasons('steer'), []);
  ui.st.draft = 'change direction';
  replies['ai.steer'] = { steered: true, turnId: active.activeTurnId };
  await ui.steerCurrent();
  assert.deepEqual(calls, [['ai.steer', { ...thread, text: 'change direction', expectedTurnId: active.activeTurnId }]]);
});

test('all-machines refresh never borrows another host’s Codex capabilities', async () => {
  const { ui } = await fixture(detail(active));
  const unavailable = structuredClone(ui.st.providers);
  unavailable[0].capabilities.steer = false;
  ui.st.allMachines = true;
  ui.host.selectedAgentId = () => 'first';
  ui.host.peers = () => [{ id: 'first', name: 'A' }, { id: 'second', name: 'B' }];
  ui.host.callAgent = async (id) => ({
    sessions: [], total: 0, providers: id === 'first' ? unavailable : ui.st.providers,
  });
  await ui.loadSessions(true);
  assert.match(ui.composerHtml(), /id="ai-btn-steer"[^>]*disabled/);
});

const choose = {
  id: 'language', header: '语言', question: '以哪种语言显示？', isOther: true,
  options: [{ label: '中文 (Recommended)', description: '默认语言' }, { label: '英文' }],
};
const free = { id: 'extra', question: '还有什么要求？', isOther: false };
const question = (requestId, mode = 'direct', questions = [free]) => ({
  requestId, mode, questions, time: 1, turnId: 'turn-A',
});
const asked = (...pendingQuestions) => ({ ...detail(active), pendingQuestions });

// Drive the same delegated controls the browser uses, without mounting a pane.
function questionControls(ui) {
  const buttons = { next: {}, submit: {} };
  const container = { querySelector: (selector) => selector.includes('next') ? buttons.next :
    selector.includes('submit') ? buttons.submit : null };
  ui.bindQuestions(container);
  function control(name, value) {
    return { value, hasAttribute: (key) => key === 'data-question-' + name };
  }
  return {
    buttons,
    click(name) { container.onclick({ target: { closest: () => control(name) } }); },
    change(name, value) { container.onchange({ target: control(name, value) }); },
    type(text) { container.oninput({ target: control('text', text) }); },
  };
}

async function skipFixture(...requests) {
  const result = await fixture(asked(...requests.map(r => ({ ...r, canSkip: true }))));
  const machine = { id: 'machine-a', caps: { 'ai.skipQuestion': 1 } };
  result.ui.host.agent = () => machine;
  result.ui.host.selectedAgentId = () => 'machine-a';
  return { ...result, machine, form: questionControls(result.ui) };
}

test('skip and collapse are distinct, empty answers never become a normal answer or a queued message', async () => {
  for (const mode of ['direct', 'steer', 'queue']) {
    const { ui, calls, replies, messages, form } = await skipFixture(question('request', mode));
    ui.st.draft = 'ordinary draft';
    ui.st.attachments = [{ name: 'unsent.png' }];
    const html = ui.questionsHtml();
    assert.match(html, /data-question-skip[^>]*>跳过<\/button>/);
    if (mode !== 'direct') assert.match(html, /仅在 AIOmne 中隐藏提问，不会发送消息/);
    form.click('toggle');
    assert.doesNotMatch(ui.questionsHtml(), /data-question-skip/);
    await ui.answerCurrent(true);
    assert.deepEqual(calls, []);
    form.click('toggle');
    const result = Promise.withResolvers();
    replies['ai.answer'] = result.promise;
    form.click('skip');
    form.click('skip');
    form.click('submit');
    assert.match(ui.questionsHtml(), /data-question-skip disabled[^>]*>跳过中/);
    assert.deepEqual(calls, [['ai.answer', { ...thread, requestId: 'request', mode, answers: [], skip: true }]]);
    result.resolve({ requestId: 'request', answered: false, skipped: true });
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(ui.questionsHtml(), '');
    assert.match(messages.at(-1), mode === 'direct' ? /已跳过问题/ : /AIOmne 中跳过/);
    assert.equal(ui.st.draft, 'ordinary draft');
    assert.deepEqual(ui.st.attachments, [{ name: 'unsent.png' }]);
  }
});

test('skip requires an explicit request and selected machine capability plus write access', async () => {
  for (const reason of ['readonly', 'old-peer', 'other-machine', 'desktop', 'unadvertised']) {
    const { ui, form, calls, machine } = await skipFixture(question('q', reason === 'desktop' ? 'desktop' : 'direct'));
    if (reason === 'readonly') ui.host.canWrite = () => false;
    if (reason === 'old-peer') machine.caps = {};
    if (reason === 'other-machine') machine.id = 'different';
    if (reason === 'unadvertised') delete ui.currentQuestion().request.canSkip;
    assert.doesNotMatch(ui.questionsHtml(), /data-question-skip/);
    form.click('skip');
    assert.deepEqual(calls, []);
  }
});

test('skip targets a whole question group and preserves all drafts on cancellation, errors and unrelated receipts', async t => {
  const { ui, calls, replies, form } = await skipFixture(question('q', 'direct', [choose, free]), question('other'));
  let allow = false;
  const previous = window.confirm;
  window.confirm = prompt => {
    assert.match(prompt, /本组全部 2 个问题/);
    assert.doesNotMatch(prompt, /draft/);
    return allow;
  };
  t.after(() => { window.confirm = previous; });
  form.change('choice', '0');
  form.click('next');
  form.type('unsent draft');
  assert.match(ui.questionsHtml(), /跳过本组/);
  form.click('skip');
  assert.deepEqual(calls, []);
  allow = true;
  for (const reply of [new Error('offline'), { requestId: 'q', answered: true }, { requestId: 'other', skipped: true }]) {
    replies['ai.answer'] = reply;
    await ui.answerCurrent(true);
    assert.match(ui.questionsHtml(), /unsent draft.*role="alert"/s);
    assert.equal(ui.currentQuestion().busy, false);
    assert.equal(ui.currentQuestion().fields[0].choice, 0);
  }
  const pending = Promise.withResolvers();
  replies['ai.answer'] = pending.promise;
  const request = ui.answerCurrent(true);
  form.change('request', 'other');
  form.type('other draft');
  pending.resolve({ requestId: 'q', skipped: true, answered: false });
  await request;
  assert.equal(ui.st.questionCards.length, 1);
  assert.equal(ui.st.questionRequest, 'other');
  assert.match(ui.questionsHtml(), /other draft/);
  assert.equal(calls.length, 4);
  for (const call of calls) assert.deepEqual(call, ['ai.answer', {
    ...thread, requestId: 'q', mode: 'direct', answers: [], skip: true,
  }]);
});

test('skip availability refreshes without dropping a draft and a late skip cannot close a revised question', async () => {
  const { ui, calls, replies, form } = await skipFixture(question('q'));
  form.type('typed');
  replies['ai.session'] = asked(question('q'));
  await ui.refreshApprovals(false);
  assert.match(ui.questionsHtml(), /typed/);
  assert.doesNotMatch(ui.questionsHtml(), /data-question-skip/);
  form.click('skip');
  assert.equal(calls.some(([op]) => op === 'ai.answer'), false);
  form.type('');
  replies['ai.session'] = asked({ ...question('q'), canSkip: true });
  await ui.refreshApprovals(false);
  const pending = Promise.withResolvers();
  replies['ai.answer'] = pending.promise;
  const request = ui.answerCurrent(true);
  replies['ai.session'] = asked({ ...question('q', 'direct', [choose]), canSkip: true });
  await ui.refreshApprovals(false);
  pending.resolve({ requestId: 'q', skipped: true, answered: false });
  await request;
  assert.match(ui.questionsHtml(), /以哪种语言显示/);
  assert.equal(ui.currentQuestion().busy, false);
});

test('question card has no default answer, preserves recommended labels and requires all answers', async () => {
  const request = question('exact', 'direct', [choose, free]);
  const { ui, replies, calls } = await fixture(asked(request));
  const form = questionControls(ui);
  ui.st.draft = 'ordinary draft';
  ui.st.attachments = [{ name: 'unsent.png' }];
  assert.match(ui.questionsHtml(), /推荐.*默认语言/s);
  assert.doesNotMatch(ui.questionsHtml(), /checked/);
  assert.match(ui.questionsHtml(), /data-question-next disabled/);
  form.change('choice', '0');
  assert.equal(form.buttons.next.disabled, false);
  form.click('next');
  assert.match(ui.questionsHtml(), /还有什么要求.*data-question-submit disabled/s);
  assert.doesNotMatch(ui.questionsHtml(), /data-voice-for="ai-question-text"/);
  form.type('  ');
  await ui.answerCurrent();
  assert.deepEqual(calls, []);
  form.type('第一行\n第二行');
  assert.equal(form.buttons.submit.disabled, false);
  form.click('prev');
  assert.match(ui.questionsHtml(), /value="0" checked/);
  form.click('next');
  form.click('toggle');
  assert.doesNotMatch(ui.questionsHtml(), /data-question-text/);
  form.click('toggle');
  assert.match(ui.questionsHtml(), /第一行\n第二行/);
  replies['ai.answer'] = { requestId: request.requestId, answered: true };
  await ui.answerCurrent();
  assert.deepEqual(calls, [['ai.answer', { ...thread, requestId: request.requestId, mode: 'direct', answers: [
    { questionId: 'language', answer: '中文 (Recommended)' }, { questionId: 'extra', answer: '第一行\n第二行' },
  ] }]]);
  assert.equal(ui.questionsHtml(), '');
  assert.equal(ui.st.draft, 'ordinary draft');
  assert.deepEqual(ui.st.attachments, [{ name: 'unsent.png' }]);
});

test('selection-only questions reject arbitrary text and Other selects the typed response', async () => {
  const first = question('one', 'direct', [{ ...choose, isOther: false }]);
  const second = question('two', 'steer', [choose]);
  const { ui, replies, calls } = await fixture(asked(first, second));
  const form = questionControls(ui);
  assert.match(ui.questionsHtml(), /data-question-request/);
  assert.doesNotMatch(ui.questionsHtml(), /data-question-text/);
  form.type('not allowed');
  await ui.answerCurrent();
  assert.deepEqual(calls, []);
  form.change('choice', '1');
  form.change('request', 'two');
  assert.match(ui.questionsHtml(), /补充到当前回合/);
  form.change('choice', '0');
  form.type('自定义回答');
  replies['ai.answer'] = { requestId: 'two', answered: true };
  await ui.answerCurrent();
  assert.deepEqual(calls, [['ai.answer', { ...thread, requestId: 'two', mode: 'steer',
    answers: [{ questionId: 'language', answer: '自定义回答' }] }]]);
  assert.equal(ui.st.questionRequest, 'one');
  assert.match(ui.questionsHtml(), /value="1" checked/);
});

test('queued answers require explicit submission and a positive acknowledgement for this request', async () => {
  const { ui, calls, replies, messages } = await fixture(asked(question('q', 'queue')));
  const form = questionControls(ui);
  form.type('  <answer>  ');
  assert.match(ui.questionsHtml(), /排队提交答案（下一轮）/);
  assert.deepEqual(calls, []);
  for (const reply of [undefined, { requestId: 'another', answered: true },
    { requestId: 'q', answered: false }, { requestId: 'q', queued: 'yes' }, new Error('暂时不可用')]) {
    replies['ai.answer'] = reply;
    await ui.answerCurrent();
    assert.match(ui.questionsHtml(), /&lt;answer&gt;.*role="alert"/s);
    assert.equal(ui.currentQuestion().busy, false);
  }
  const response = Promise.withResolvers();
  replies['ai.answer'] = response.promise;
  const pending = ui.answerCurrent();
  await ui.answerCurrent();
  assert.equal(calls.length, 6);
  assert.ok(calls.every(([op, args]) => op === 'ai.answer' && args.mode === 'queue'));
  assert.match(ui.questionsHtml(), /data-question-submit disabled>提交中/);
  response.resolve({ requestId: 'q', answered: false, queued: true });
  await pending;
  assert.equal(ui.questionsHtml(), '');
  assert.match(messages.at(-1), /已排队/);
});

test('desktop and read-only requests can be reviewed but never submitted', async () => {
  for (const mode of ['desktop', 'direct']) {
    const { ui, calls } = await fixture(asked(question('view', mode, [choose, free])));
    if (mode === 'direct') ui.host.canWrite = () => false;
    const form = questionControls(ui);
    assert.match(ui.questionsHtml(), mode === 'desktop' ? /原 Codex 客户端/ : /只读/);
    assert.match(ui.questionsHtml(), /data-question-choice[^>]*disabled/);
    form.click('next');
    assert.match(ui.questionsHtml(), /还有什么要求/);
    assert.doesNotMatch(ui.questionsHtml(), /data-question-text|data-question-submit/);
    await ui.answerCurrent();
    assert.deepEqual(calls, []);
  }
});

test('a question arriving as dictation ends stays collapsed until the draft can receive its text', async () => {
  const { ui, replies } = await fixture(detail(active));
  let stops = 0;
  ui.voice.active = { input: { id: 'ai-draft' }, stop() { stops++; }, cancel() { assert.fail('discarded dictation'); } };
  replies['ai.session'] = asked(question('during-dictation'));
  await ui.refreshSelectedStatus();
  assert.match(ui.questionsHtml(), /aria-expanded="false"/);
  questionControls(ui).click('toggle');
  assert.equal(stops, 1);
  assert.equal(ui.st.questionsCollapsed, true);
  ui.voice.active = undefined;
  questionControls(ui).click('toggle');
  assert.match(ui.questionsHtml(), /aria-expanded="true"/);
});

test('unchanged polls keep the same inputs and an external answer beats a late request snapshot', async () => {
  const snapshot = asked(question('pending'));
  const { ui, replies } = await fixture(snapshot);
  const card = ui.currentQuestion();
  questionControls(ui).type('still typing');
  let paints = 0;
  ui.paintQuestions = () => { paints++; };
  await ui.refreshApprovals(false);
  await ui.refreshSelectedStatus();
  assert.equal(ui.currentQuestion(), card);
  assert.equal(paints, 0);
  const old = Promise.withResolvers();
  replies['ai.session'] = old.promise;
  const status = ui.refreshSelectedStatus();
  replies['ai.session'] = detail(active);
  await ui.refreshApprovals(false);
  assert.equal(ui.questionsHtml(), '');
  old.resolve(snapshot);
  await status;
  assert.equal(ui.questionsHtml(), '');
  assert.equal(paints, 1);
});

test('partial desktop answers preserve the other drafts and only remaining questions are submitted', async () => {
  const { ui, replies, calls } = await fixture(asked(question('pending', 'steer', [choose, free])));
  const form = questionControls(ui);
  form.change('choice', '0');
  form.click('next');
  form.type('继续编辑');
  replies['ai.session'] = asked(question('pending', 'steer', [free]));
  await ui.refreshApprovals(false);
  assert.match(ui.questionsHtml(), /1 \/ 1.*继续编辑/s);
  replies['ai.answer'] = { requestId: 'pending', answered: true };
  await ui.answerCurrent();
  assert.deepEqual(calls.at(-1), ['ai.answer', { ...thread, requestId: 'pending', mode: 'steer',
    answers: [{ questionId: 'extra', answer: '继续编辑' }] }]);
});

test('a new prompt, a changed option or a different turn requires new answers', async () => {
  const { ui, replies, calls } = await fixture(asked(question('pending', 'steer', [choose, free])));
  const form = questionControls(ui);
  form.change('choice', '0');
  form.click('next');
  form.type('draft');
  const revised = question('pending', 'steer', [{ ...choose, options: [{ label: '改用英文' }] }, free]);
  replies['ai.session'] = asked(revised);
  await ui.refreshApprovals(false);
  assert.match(ui.questionsHtml(), /改用英文.*data-question-next disabled/s);
  form.change('choice', '0');
  form.click('next');
  assert.match(ui.questionsHtml(), /draft/);
  replies['ai.session'] = asked(question('pending', 'steer', [{ ...free, question: '新问题？' }]));
  await ui.refreshApprovals(false);
  assert.doesNotMatch(ui.questionsHtml(), /draft/);
  form.type('new draft');
  replies['ai.session'].pendingQuestions[0].turnId = 'another turn';
  await ui.refreshApprovals(false);
  assert.doesNotMatch(ui.questionsHtml(), /new draft/);
  await ui.answerCurrent();
  assert.equal(calls.filter(([op]) => op === 'ai.answer').length, 0);
});

test('a queue acknowledgement after a poll still confirms the answer without clearing another request', async () => {
  const other = question('other');
  const { ui, replies, messages } = await fixture(asked(question('pending', 'queue'), other));
  ui.st.sessions = [{ ...ui.st.detail.summary }];
  const response = Promise.withResolvers();
  replies['ai.answer'] = response.promise;
  const form = questionControls(ui);
  form.type('queued');
  const pending = ui.answerCurrent();
  replies['ai.session'] = asked(other);
  await ui.refreshApprovals(false);
  form.type('new draft');
  response.resolve({ requestId: 'pending', queued: true });
  await pending;
  assert.match(messages.at(-1), /已排队/);
  assert.equal(ui.selectedSummary().pendingQuestions, 1);
  assert.equal(ui.st.questionRequest, 'other');
  assert.match(ui.questionsHtml(), /new draft/);
});

test('a mode change cannot resubmit a pending answer or automatically fall back to queue', async () => {
  const { ui, replies, calls } = await fixture(asked(question('pending', 'steer')));
  const response = Promise.withResolvers();
  replies['ai.answer'] = response.promise;
  questionControls(ui).type('draft');
  const pending = ui.answerCurrent();
  replies['ai.session'] = asked(question('pending', 'queue'));
  await ui.refreshApprovals(false);
  await ui.answerCurrent();
  assert.match(ui.questionsHtml(), /data-question-submit disabled>提交中/);
  response.reject(new Error('提交方式已变化'));
  await pending;
  assert.match(ui.questionsHtml(), /draft.*提交方式已变化.*排队提交答案/s);
  assert.deepEqual(calls.filter(([op]) => op === 'ai.answer').map(([, args]) => args.mode), ['steer']);
});

test('late confirmation cannot clear another thread with the same question and request IDs', async () => {
  const snapshot = asked(question('same-id'));
  const { ui, replies, messages } = await fixture(snapshot);
  const old = Promise.withResolvers();
  replies['ai.answer'] = old.promise;
  questionControls(ui).type('first');
  const sending = ui.answerCurrent();
  replies['ai.session'] = { ...snapshot, summary: { ...snapshot.summary, id: 'another' } };
  await ui.openSession('codex', 'another');
  assert.doesNotMatch(ui.questionsHtml(), /first/);
  questionControls(ui).type('second');
  old.resolve({ requestId: 'same-id', answered: true });
  await sending;
  assert.match(ui.questionsHtml(), /second/);
  assert.equal(ui.currentQuestion().busy, false);
  assert.deepEqual(messages, []);
});

test('user.input triggers a snapshot without adding a control message to chat', async () => {
  const { ui, replies } = await fixture();
  let refresh = 0;
  ui.scheduleApprovalRefresh = () => { refresh++; };
  ui.onLiveEvent({ seq: 1e12 + 2, kind: 'user.input', control: { live: true } });
  assert.equal(refresh, 1);
  assert.equal(ui.st.events.length, 0);
  replies['ai.session'] = asked(question('new'));
  await ui.refreshApprovals(false);
  assert.match(ui.composerHtml(), /data-open="true".*还有什么要求/s);
});

test('secret answers are masked and never serialized in HTML or cached chat pages', async () => {
  const { ui, replies } = await fixture(asked(question('private', 'direct', [{ ...free, isSecret: true }])));
  questionControls(ui).type('hidden-value');
  replies['ai.answer'] = new Error('unexpected hidden-value');
  await ui.answerCurrent();
  assert.match(ui.questionsHtml(), /type="password"/);
  assert.doesNotMatch(ui.questionsHtml(), /data-voice-for/);
  assert.doesNotMatch(ui.composerHtml(), /hidden-value/);
  ui.st.runState = ui.st.detail.summary.status = 'idle';
  ui.rememberPage();
  assert.equal(ui.recentPages.size, 0);
});

test('historical assistant questions and the actual user answer stay visible outside activity groups', async () => {
  const { ui } = await fixture();
  ui.st.events = [
    { seq: 1, kind: 'message.assistant', text: choose.question, control: { phase: 'commentary', questions: [choose] } },
    { seq: 2, kind: 'tool.call', tool: { name: 'read' } },
    { seq: 3, kind: 'message.assistant', control: { phase: 'commentary', questions: [free] } },
    { seq: 4, kind: 'message.user', text: '我的回答' },
  ];
  const html = ui.conversationRowsHtml();
  assert.match(html, /以哪种语言显示.*<details.*<\/details>.*还有什么要求.*我的回答/s);
  assert.equal(html.match(/以哪种语言显示/g)?.length, 1);
  assert.equal(html.match(/class="chat-entry/g)?.length, 3);
});

test('native tool answers appear once without exposing raw HTML or tool output', async () => {
  const { ui } = await fixture();
  ui.st.events = [
    { seq: 1, kind: 'tool.call', tool: { name: 'request_user_input' } },
    { seq: 2, kind: 'tool.result', text: 'raw-payload', tool: { name: 'request_user_input' },
      control: { questionReplies: [{question: '请选择', answer: '<script>ok</script>'}] } },
  ];
  const html = ui.conversationRowsHtml();
  assert.match(html, /<\/details>.*请选择.*&lt;script&gt;ok&lt;\/script&gt;/s);
  assert.doesNotMatch(html, /<script>|raw-payload/);
  assert.equal(html.match(/请选择/g)?.length, 1);
});
