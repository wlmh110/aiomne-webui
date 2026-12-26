import assert from 'node:assert/strict';
import test from 'node:test';
import { IDBFactory } from 'fake-indexeddb';
import { checkDeviceStore, forgetDevice, savedDevice, saveDevice, watchDevice } from '../src/device-store.ts';

function substitute(t, key, value) {
  const original = Object.getOwnPropertyDescriptor(globalThis, key);
  Object.defineProperty(globalThis, key, { value, configurable: true });
  t.after(() => {
    if (original) Object.defineProperty(globalThis, key, original);
    else delete globalThis[key];
  });
}

async function identity(id) {
  const { privateKey, publicKey } = await crypto.subtle.generateKey(
    { name: 'ECDSA', namedCurve: 'P-256' }, false, ['sign', 'verify']);
  const key = await crypto.subtle.generateKey({ name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt']);
  return { url: 'wss://hub.example.org', device: { id, privateKey, key }, publicKey };
}

test('a browser can load cloned non-exportable keys and a storage probe leaves the current pairing intact', async t => {
  substitute(t, 'indexedDB', new IDBFactory());
  const a = await identity('a'.repeat(22));
  const b = await identity('b'.repeat(22));
  assert.equal(await savedDevice(), undefined);
  await checkDeviceStore(a.device.privateKey, a.device.key);
  assert.equal(await savedDevice(), undefined);
  await saveDevice({ ...a, token: 'excluded', room: 'excluded', device: { ...a.device, secret: 'excluded' } });
  await checkDeviceStore(b.device.privateKey, b.device.key);
  const saved = await savedDevice();
  assert.deepEqual(Object.keys(saved).sort(), ['device', 'url']);
  assert.deepEqual(Object.keys(saved.device).sort(), ['id', 'key', 'privateKey']);
  assert.equal(saved.device.id, a.device.id);
  assert.notEqual(saved.device.privateKey, a.device.privateKey);
  assert.equal(saved.device.privateKey.extractable, false);
  assert.equal(saved.device.key.extractable, false);
  const data = new TextEncoder().encode('local device storage test');
  const alg = { name: 'ECDSA', hash: 'SHA-256' };
  const signature = await crypto.subtle.sign(alg, saved.device.privateKey, data);
  assert.ok(await crypto.subtle.verify(alg, a.publicKey, signature, data));
  await assert.rejects(checkDeviceStore(a.publicKey, a.device.key), /无法保存设备密钥/);
  assert.equal((await savedDevice()).device.id, a.device.id);
});

test('an old tab cannot delete a newer pairing, and only the changed device generates a notification', async t => {
  substitute(t, 'indexedDB', new IDBFactory());
  const messages = [];
  substitute(t, 'BroadcastChannel', class {
    postMessage(value) { messages.push(value); }
    close() {}
  });
  watchDevice(() => {});
  const a = await identity('a'.repeat(22)), b = await identity('b'.repeat(22));
  await saveDevice(a);
  await saveDevice(b);
  await forgetDevice(a.device.id, true);
  assert.equal((await savedDevice()).device.id, b.device.id);
  assert.equal(messages.length, 2);
  await forgetDevice(b.device.id, true);
  assert.equal(await savedDevice(), undefined);
  assert.deepEqual(messages, [{ id: a.device.id, revoked: false }, { id: b.device.id, revoked: false },
    { id: undefined, revoked: true }]);
});

test('when BroadcastChannel is unavailable only a credential-free wake-up marker goes to local storage', async t => {
  substitute(t, 'indexedDB', new IDBFactory());
  substitute(t, 'BroadcastChannel', undefined);
  const events = [];
  let listener;
  substitute(t, 'window', {
    addEventListener(name, fn) { if (name === 'storage') listener = fn; },
  });
  substitute(t, 'localStorage', {
    setItem(key, newValue) { events.push({ key, newValue }); },
    removeItem(key) { events.push({ key, newValue: null }); },
  });
  let changed = Promise.withResolvers();
  watchDevice((id, revoked) => changed.resolve({ id, revoked }));
  const a = await identity('s'.repeat(22));
  await saveDevice(a);
  assert.equal(JSON.stringify(events).includes(a.device.id), false);
  assert.equal(events[0].newValue, 'changed');
  listener(events[0]);
  assert.deepEqual(await changed.promise, { id: a.device.id, revoked: false });
  changed = Promise.withResolvers();
  await forgetDevice(a.device.id, true);
  assert.equal(events[2].newValue, 'revoked');
  listener(events[2]);
  assert.deepEqual(await changed.promise, { id: undefined, revoked: true });
});
