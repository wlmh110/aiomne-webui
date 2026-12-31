import test from 'node:test';
import assert from 'node:assert/strict';
import { setImmediate } from 'node:timers/promises';
import { CodexQuotaStore, ModelUsageStore, usageHtml, usageReport, usageKey, currentLimits, quotaHtml, quotaSources } from '../src/model-usage.ts';

const session = (id, provider = 'codex', machineId = 'one') => ({ id, provider, machineId, status: 'idle', updatedAt: 1 });
const model = (name, n) => ({ model: name, tokens: { input: n, output: 2, cached: 5, total: n + 7 } });
const report = (s, ...models) => ({ id: s.id, provider: s.provider, models });
const records = (ids, n = 1) => ({ modelsBySession: ids.map(s => report(s, model('first', n))) });

test('model membership survives a model switch and shared names across clients and machines', () => {
  const a = session('x'), b = session('x','dsh'), c = session('x','codex','two');
  const data = new Map([[a, report(a, model('alpha',2), model('beta',10),model('alpha',20))],
    [b, report(b, model('alpha',3))], [c, report(c, model('alpha',4))]]);
  const r = usageReport([a,a,b,c], s => data.get(s));
  assert.equal(r.sessions, 3);
  assert.equal(r.covered, 3);
  assert.deepEqual(r.tokens, { input: 39, output: 10, cached: 25, total: 74 });
  assert.deepEqual([...r.rows[0].providers], ['codex','dsh']);
  assert.deepEqual([...r.rows[0].sessions], [a,b,c].map(usageKey));
  assert.equal(r.rows[0].total, 57);
  assert.equal(r.rows[1].sessions.size, 1);
  assert.deepEqual(r.clients.map(c => [c.provider, c.covered, c.tokens.total]), [['codex', 2, 64], ['dsh', 1, 10]]);
  const [codex, dsh] = r.clients;
  assert.deepEqual(codex.tokens, { input: 36, output: 8, cached: 20, total: 64 });
  assert.equal(codex.rows[0].name, 'alpha');
  assert.equal(codex.rows[0].total, 47);
  assert.deepEqual([...codex.rows[0].sessions], [a,c].map(usageKey));
  assert.deepEqual([...dsh.rows[0].sessions], [usageKey(b)]);
});

test('only client summaries render initially, with independent disclosures and client-scoped model selection', () => {
  const a = session('a'), b = session('b', 'dsh'), c = session('c', 'claude');
  const r = usageReport([a,b,c], s => s === c ? report(c) : report(s, model('same', s === a ? 14 : 0)));
  assert.equal(r.clients.length, 2);
  assert.equal(r.rows.length, 1);
  assert.equal(r.covered, 2);
  const html = usageHtml(r);
  assert.match(html, /data-usage-client="codex" aria-expanded="false"/);
  assert.match(html, /data-usage-client="dsh" aria-expanded="false"/);
  assert.doesNotMatch(html, /data-usage-model=|NaN/);
  const expanded = new Set(['dsh']);
  const selected = { provider: 'dsh', name: 'same' };
  const one = usageHtml(r, { expanded, selected });
  assert.match(one, /data-usage-client="dsh" aria-expanded="true"/);
  assert.match(one, /aria-pressed="true" data-usage-provider="dsh" data-usage-model="same" data-total="7"/);
  assert.doesNotMatch(one, /data-usage-provider="codex"/);
  assert.doesNotMatch(one, /%|mu-bar|mu-share|<progress|占比/);
  expanded.add('codex');
  const both = usageHtml(r, { expanded, selected });
  assert.match(both, /aria-pressed="false" data-usage-provider="codex" data-usage-model="same" data-total="21"/);
  assert.equal(both.match(/aria-pressed="true"/g).length, 1);
  const single = usageHtml(usageReport([a], s => report(s, model('same', 3))), { single: true });
  assert.match(single, /data-usage-model="same"/);
  assert.doesNotMatch(single, /data-usage-client|<button/);
});

test('only a model with siblings has an inline comparison within the same client', () => {
  const a = session('a'), b = session('b', 'dsh');
  const read = s => s === a ? report(s,model('A',23),model('B',3)) : report(s,model('C',53));
  const r = usageReport([a,b],read);
  assert.doesNotMatch(usageHtml(r), /%|占比|mu-bar|<progress/);
  const html = usageHtml(r, { expanded: new Set(['codex','dsh']) });
  assert.match(html, /占 Codex 用量 75%/);
  assert.match(html, /占 Codex 用量 25%/);
  assert.equal(html.match(/%/g).length, 2);
  assert.doesNotMatch(html, /占 DSH|mu-share|mu-bar|<progress/);
  assert.doesNotMatch(usageHtml(usageReport([a],read),{single:true}), /%|占比|mu-bar/);
});

test('unknown and partial costs are explicit, malicious model text is escaped and empty reads stay empty', () => {
  const s = session('x');
  const r = usageReport([s,session('y'),session('z')], row => row === s ? { partial:true,
    ...report(s, { tokens: { input: 2, output: 3, cached: 4 } }, { ...model('"><img src=x>',9), estimated:true }) }
    : row.id === 'y' ? report(row) : 'failed');
  assert.equal(r.tokens.total, 25);
  assert.deepEqual([r.covered,r.partial,r.failed], [1,1,1]);
  const html = usageHtml(r, { expanded: new Set([s.provider]) });
  assert.match(html,/未知模型/);
  assert.match(html,/估算/);
  assert.doesNotMatch(html, /<img/);
  const bad = session('bad', '"><img src=x>');
  const unknown = usageReport([bad], () => report(bad, model('alpha', 1)));
  assert.doesNotMatch(usageHtml(unknown, { expanded: new Set([bad.provider]) }), /<img/);
  assert.match(usageHtml(usageReport([s], () => report(s))), /暂无可用/);
});

test('shared quotas show the newest snapshot per machine and never resurrect an expired window', () => {
  const sessions = [session('a'),session('b'),session('c','codex','two')];
  const snapshots = sessions.map((s, i) => ({ ...report(s), limits: [
    { limitId: 'codex', updatedAt: 1 + i, windows: [
      { windowMinutes: 60, usedPercent: i, resetsAt: 5 },
      { windowMinutes: 10080, usedPercent: i + 20, resetsAt: i === 1 ? 8 : 12 },
    ] },
  ] }));
  const r = usageReport(sessions, s => snapshots[sessions.indexOf(s)], 9);
  assert.deepEqual(r.limits.map(s => s.windows.map(w => w.usedPercent)), [[22]]);
  assert.equal(r.clients.length, 1);
  assert.equal(r.clients[0].covered, 0);
  assert.match(usageHtml(r), /7 天剩余 <b>78%/);
  const html = usageHtml(r, { expanded: new Set(['codex']) });
  assert.match(html, /7 天剩余 <b>78%/);
  assert.doesNotMatch(html, /NaN|Infinity|<progress|已用|暂无可用|data-usage-client/);
});

test('quotas belong to one client with no duplicate heading or token double counting', () => {
  const a = session('a'), b = session('b','dsh');
  const codex = { ...report(a, model('one',4)), limits: ['codex', 'codex_spark', 'codex_<bad>'].map((limitId,i) => ({
    limitId, updatedAt: 1, windows: [{ windowMinutes: 60, usedPercent: 15+i, resetsAt: 15 }],
  })) };
  const r = usageReport([a,b], s => s === a ? codex : report(b,model('two',5)), 10);
  assert.equal(r.tokens.total, 23);
  assert.equal(r.clients.length, 2);
  assert.match(usageHtml(r, { expanded: new Set(['dsh']) }), /共享额度/);
  const html = usageHtml(r, { expanded: new Set(['codex']) });
  assert.equal(html.match(/data-usage-client="codex"/g).length, 1);
  assert.equal(html.match(/class="mu-window"/g).length, 3);
  assert.ok(html.indexOf('共享额度') < html.indexOf('累计'));
  assert.match(html, /1 小时剩余 <b>85%/);
  assert.match(html, /共享额度 · spark/);
  assert.match(html, /共享额度 · &lt;bad&gt;/);
  assert.doesNotMatch(html, /<bad>|codex_spark/);
  const single = usageHtml(usageReport([a], () => codex, 10), { single: true });
  assert.equal(single.match(/class="mu-window"/g).length, 3);
  assert.doesNotMatch(single, /<button|mu-bar|<progress/);
});

test('available, low, exhausted, invalid and expired windows are distinct', () => {
  const a = session('a');
  const windows = [0, 91.3, 100, 99.99, .01, NaN, Infinity, 101, -1, null].map((usedPercent, i) =>
    ({ usedPercent, windowMinutes: 60 * (i+1), resetsAt: 200 }));
  windows.push({ usedPercent: 3, windowMinutes: 45, resetsAt: 100 });
  const data = { ...report(a), limits: [{ limitId: 'codex', updatedAt: 10, windows }] };
  const html = usageHtml(usageReport([a], () => data, 100));
  assert.match(html, /1 小时剩余 <b>100%/);
  assert.match(html, /data-level="low">\s*<span>2 小时剩余 <b>8.7%/);
  assert.match(html, /data-level="empty">\s*<span>3 小时剩余 <b>0%/);
  assert.match(html, /4 小时剩余 <b>&lt;0.1%/);
  assert.match(html, /5 小时剩余 <b>&gt;99.9%/);
  assert.equal(html.match(/重置/g).length, 5);
  assert.doesNotMatch(html, /NaN|Infinity|45 分钟|已用|<progress|mu-bar/);
  assert.equal(currentLimits([a], () => data, 200).length, 0);
});

test('quota preview uses up to three recent visible main Codex sessions per machine', () => {
  const sources = [1, 2, 3, 4, 5].map(n => ({ ...session(String(n)), updatedAt: n }));
  const other = session('6','codex','two');
  const list = quotaSources([...sources, other, { ...session('old'), updatedAt: 99, lastTurnEndedAt: 1 },
    { ...session('hidden'), hidden: true, updatedAt: 100 },
    { ...session('child'), kind: 'subagent', updatedAt: 100 },
    { ...session('archive'), archived: true, updatedAt: 100 }, session('d','dsh')]);
  assert.deepEqual(list.map(s => s.id), ['5','4','3','6']);
});

const mac = { id: 'm', name: 'Mac' }, pc = { id: 'w', name: 'Windows' };
const lastRead = Date.parse('2026-12-31T09:22:00+08:00');
const weekly = (usedPercent, updatedAt = lastRead, limitId = 'codex') => ({
  limitId, updatedAt,
  windows: [{ windowMinutes: 10080, usedPercent, resetsAt: lastRead + 6 * 86_400_000 }],
});
const oldLog = (...machines) => currentLimits(
  machines.map(m => ({ ...session('same', 'codex', m.id), machine: m.name })),
  s => ({ ...report(s), limits: [weekly(0, lastRead - 23 * 3_600_000)] }), lastRead);

test('an idle Mac gets its own account reading without a new transcript, and legacy machines stay historical', async t => {
  t.mock.method(Date, 'now', () => lastRead);
  const store = new CodexQuotaStore(), log = oldLog(mac, pc);
  const before = quotaHtml(log);
  assert.equal(before.match(/历史快照/g).length, 2);
  assert.doesNotMatch(before, /实时查询/);
  store.load([mac], async id => {
    assert.equal(id, mac.id);
    return { limits: [weekly(9)] };
  }, () => {});
  assert.equal(store.status(mac.id), 'loading');
  assert.equal(store.status(pc.id), undefined);
  assert.deepEqual(store.resolve([mac], log).map(s => s.machineId), [pc.id]);
  await setImmediate();
  const rows = store.resolve([mac], log);
  assert.deepEqual(rows.map(s => [s.machineId, s.source, s.windows[0].usedPercent]), [
    [mac.id, 'live', 9], [pc.id, 'history', 0],
  ]);
  const html = quotaHtml(rows);
  assert.match(html, /data-source="live".*Mac · 实时查询 .*更新.*91%/s);
  assert.match(html, /data-source="history".*Windows · 历史快照 .*100%/s);
  assert.match(usageHtml(usageReport([], () => {}, lastRead, rows), { single: true }), /91%/);
  assert.equal(store.resolve([mac], [], rows[0].windows[0].resetsAt).length, 0);
});

test('queries run once per machine, refresh on an idle clock and let manual refresh bypass the TTL', async t => {
  let now = lastRead;
  t.mock.method(Date, 'now', () => now);
  const store = new CodexQuotaStore(), pending = Promise.withResolvers(), calls = [], paints = [];
  const request = async (id, force) => {
    calls.push([id, force]);
    return id === pc.id ? pending.promise : { limits: [weekly(10, now)] };
  };
  store.load([mac, pc, mac], request, () => paints.push('first'));
  store.load([mac, pc], request, () => paints.push('latest'), true);
  await setImmediate();
  assert.deepEqual(paints, ['latest']);
  assert.equal(store.status(pc.id), 'loading');
  assert.equal(store.status(mac.id), 'ready');
  now += 59_999;
  store.load([mac, pc], request, () => {});
  assert.deepEqual(calls, [['m', false], ['w', false]]);
  now++;
  store.load([mac, pc], request, () => {});
  await setImmediate();
  store.load([mac, pc], request, () => {}, true);
  await setImmediate();
  assert.deepEqual(calls.slice(2), [['m', false], ['m', true]]);
  pending.resolve({ limits: [weekly(45, now)] });
  await setImmediate();
  assert.deepEqual(store.resolve([mac, pc], []).map(s => s.windows[0].usedPercent), [10, 45]);
  assert.deepEqual(store.resolve([pc], []).map(s => s.machineId), [pc.id]);
});

test('network errors mark the last account reading or log as historical and back off before retrying', async t => {
  let now = lastRead;
  t.mock.method(Date, 'now', () => now);
  const store = new CodexQuotaStore(), log = oldLog(mac, pc);
  const fail = t.mock.fn(async () => { throw new Error('private details'); });
  store.load([mac], async () => ({ limits: [weekly(42)] }), () => {});
  await setImmediate();
  store.load([mac, pc], fail, () => {}, true);
  await setImmediate();
  assert.equal(store.status(mac.id), 'failed');
  const rows = store.resolve([mac, pc], log);
  assert.deepEqual(rows.map(s => [s.source, s.windows[0].usedPercent]), [['failed', 42], ['failed', 0]]);
  assert.match(quotaHtml(rows), /刷新失败 · 历史快照/);
  assert.doesNotMatch(quotaHtml(rows), /实时查询|private details/);
  now += 14_999;
  store.load([mac], fail, () => {});
  assert.equal(fail.mock.calls.length, 2);
  now++;
  store.load([mac], async () => ({ limits: [weekly(43, now)] }), () => {});
  await setImmediate();
  assert.equal(store.status(mac.id), 'ready');
  assert.match(quotaHtml(store.resolve([mac], log)), /57%/);
});

test('an empty account response drops all previous limits and late pre-clear replies cannot restore them', async t => {
  t.mock.method(Date, 'now', () => lastRead);
  const store = new CodexQuotaStore(), pending = Promise.withResolvers(), paints = [];
  store.load([mac], () => pending.promise, () => paints.push('old'));
  store.clear();
  assert.equal(store.status(mac.id), undefined);
  store.load([mac], async () => ({ limits: [weekly(1), weekly(12, lastRead, 'codex_spark')] }), () => paints.push('new'));
  await setImmediate();
  assert.equal(store.resolve([mac], oldLog(mac)).length, 2);
  store.load([mac], async () => ({ limits: [] }), () => paints.push('empty'), true);
  await setImmediate();
  pending.resolve({ limits: [weekly(50)] });
  await setImmediate();
  assert.equal(store.status(mac.id), 'ready');
  assert.deepEqual(store.resolve([mac], oldLog(mac)), []);
  assert.deepEqual(paints, ['new', 'empty']);
});

test('an old account response stays historical and invalid or expired windows never replace it', async t => {
  t.mock.method(Date, 'now', () => lastRead);
  const store = new CodexQuotaStore();
  const yesterday = lastRead - 23 * 3_600_000;
  const expired = weekly(10, lastRead, 'other');
  expired.windows[0].resetsAt = lastRead;
  const limits = [weekly(0, yesterday), weekly(34, yesterday, 'other'), expired, weekly(101, lastRead, 'bad')];
  store.load([mac], async () => ({ limits }), () => {});
  await setImmediate();
  const rows = store.resolve([mac], []);
  assert.deepEqual(rows.map(r => [r.source, r.limitId, r.updatedAt]), [['history', 'codex', yesterday]]);
  assert.doesNotMatch(quotaHtml(rows), /data-source="live"|实时查询/);
});

test('preview polling is bounded and opening full usage can fetch the changed record', async t => {
  const store = new ModelUsageStore(), a = { ...session('a'), status: 'active' };
  const call = t.mock.fn(async (_,ids) => records(ids));
  const load = async preview => { store.load([a],call,()=>{},preview); await setImmediate(); };
  await load(true);
  a.updatedAt++;
  await load(true);
  assert.equal(call.mock.calls.length, 1);
  await load(false);
  assert.equal(call.mock.calls.length, 2);
});

test('cache coalesces per machine, preserves fresh data on reset, and refetches only changed sessions', async () => {
  const cache = new ModelUsageStore();
  const a = session('a'), b = session('b'), late = Promise.withResolvers();
  let calls = 0;
  const old = () => { calls++; return late.promise; };
  const ignore = () => {};
  cache.load([a,b], old, ignore);
  cache.load([a,b], old, ignore);
  await setImmediate();
  assert.equal(calls, 1);
  cache.clear();
  cache.load([a,b], (_, ids) => records(ids, 10), ignore);
  late.resolve(records([a,b], 50));
  await setImmediate();
  assert.equal(cache.read(a).models[0].tokens.input,10);
  const batches = [];
  const track = (_, ids) => { batches.push(ids.map(s => s.id)); return records(ids); };
  cache.load([a,b], track, ignore);
  await setImmediate();
  cache.load([{ ...a, updatedAt: 2 }, b], track, ignore);
  await setImmediate();
  assert.deepEqual(batches, [['a']]);
});

test('an in-flight request repaints the latest dashboard selection without fetching twice', async () => {
  const cache = new ModelUsageStore();
  const a = session('a'), pending = Promise.withResolvers();
  const paints = [];
  let requests = 0;
  const fetch = () => { requests++; return pending.promise; };
  cache.load([a], fetch, () => paints.push('projects'));
  await setImmediate();
  cache.load([a], fetch, () => paints.push('detail'));
  pending.resolve(records([a], 7));
  await setImmediate();
  assert.equal(requests, 1);
  assert.deepEqual(paints, ['detail']);
  assert.equal(cache.read(a).models[0].tokens.input, 7);
});

test('a machine that only supports legacy totals is probed once, even across multiple pages', async () => {
  const cache = new ModelUsageStore();
  const rows = Array.from({ length: 100 }, (_, i) => session(String(i)));
  let n = 0;
  const load = () => cache.load(rows, (_,ids) => {
    assert.equal(ids.length, 24);
    n++;
    return { tokens: { input: 1000, output: 0 } };
  },load);
  load();
  await setImmediate();
  assert.equal(n, 1);
  const r = usageReport(rows, s => cache.read(s));
  assert.deepEqual([r.tokens.total,r.unsupported,r.failed,r.pending], [0,100,0,0]);
});
