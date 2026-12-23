import assert from 'node:assert/strict';
import test from 'node:test';
import { locateSession, parseHashRoute, sessionHash } from '../src/session-route.ts';

const link = { provider: 'codex', id: 'a/b ?#%' };

test('chat links round-trip the exact machine, provider and ID through a URL fragment', () => {
  const machineId = 'Mac / #1';
  const url = new URL(sessionHash(link.provider, link.id, machineId), 'https://example.org/');
  assert.equal(url.pathname + url.search, '/');
  assert.deepEqual(parseHashRoute(url.hash), { section: 'ai', session: { ...link, machineId } });
  assert.equal(parseHashRoute('#ai/codex/old').session.machineId, undefined);
  assert.deepEqual(parseHashRoute('#ai'), { section: 'ai' });
  assert.deepEqual(parseHashRoute('#usage'), { section: 'projects', usage: true });
  assert.deepEqual(parseHashRoute('#machines'), { section: 'machines' });
  assert.equal(parseHashRoute('#ai/codex/%XX'), null);
});

test('an old link checks exact IDs in the correct client even when title searches have hits elsewhere', async () => {
  for (const machines of [['pc', 'mac'], ['mac', 'pc']]) {
    const result = await locateSession(link, machines, async (machine, args) => {
      assert.deepEqual(args, { provider: link.provider, query: link.id, limit: 50, deferProviders: true });
      const sessions = machine === 'mac' ? [link] : [
        { ...link, id: 'different', title: link.id }, { ...link, provider: 'dsh' },
      ];
      return { sessions, total: sessions.length };
    });
    assert.deepEqual(result, { matches: ['mac'], incomplete: false });
  }
});

test('multiple matches, a timeout or a truncated search do not give a false unique match', async () => {
  const hit = { sessions: [link], total: 1 };
  const machines = ['pc', 'mac'];
  assert.deepEqual(await locateSession(link, machines, async () => hit), { matches: machines, incomplete: false });
  for (const other of [() => { throw new Error('offline'); }, () => ({ sessions: [], total: 100 })]) {
    const result = await locateSession(link, machines, async machine => machine === 'pc' ? hit : other());
    assert.deepEqual(result, { matches: ['pc'], incomplete: true });
  }
});
