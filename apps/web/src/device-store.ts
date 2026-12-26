import type { DeviceConnection } from './link-client.js';

// IndexedDB structured-clones CryptoKeys without exporting their key material.
// Keep one active identity per WebUI origin. Guest links never use this store.
const storeName = 'connections';
const active = 'active';

// The keys are origin-wide. A tab that was already open must not keep using
// an in-memory copy after the owner logs out or replaces the pairing elsewhere.
let updates: BroadcastChannel | undefined;
let stopWatching: (() => void) | undefined;
const fallbackKey = 'aiomne.device-change';

export function watchDevice(onChange: (id?: string, revoked?: boolean) => void): void {
  stopWatching?.();
  updates = undefined;
  try {
    updates = new BroadcastChannel('aiomne.devices');
    updates.onmessage = event => onChange(event.data?.id, event.data?.revoked);
    stopWatching = () => updates?.close();
  } catch {
    // Some WebViews support IndexedDB but do not expose BroadcastChannel.
    // Store a wake-up signal only. Look up the current identity in IndexedDB.
    const wake = (event: StorageEvent) => {
      if (event.key !== fallbackKey || !event.newValue) return;
      void savedDevice().then(current => onChange(current?.device.id, event.newValue === 'revoked'))
        .catch(() => onChange());
    };
    window.addEventListener('storage', wake);
    stopWatching = () => window.removeEventListener('storage', wake);
  }
}

function notifyChange(id?: string, revoked = false) {
  try {
    if (updates) { updates.postMessage({ id, revoked }); return; }
    localStorage.setItem(fallbackKey, revoked ? 'revoked' : 'changed');
    localStorage.removeItem(fallbackKey);
  } catch { /* The IndexedDB change has already been committed. */ }
}

function transact(mode: IDBTransactionMode, run: (store: IDBObjectStore) => void): Promise<void> {
  return new Promise((resolve, reject) => {
    const request = indexedDB.open('aiomne.devices', 1);
    request.onblocked = () => {
      request.onsuccess = () => request.result.close();
      reject(new Error('device storage unavailable'));
    };
    request.onupgradeneeded = () => request.result.createObjectStore(storeName);
    request.onerror = () => reject(request.error);
    request.onsuccess = () => {
      const db = request.result;
      try {
        const tx = db.transaction(storeName, mode);
        tx.oncomplete = () => resolve();
        tx.onabort = () => reject(tx.error);
        run(tx.objectStore(storeName));
      } catch (error) {
        reject(error);
      } finally {
        db.close();
      }
    };
  });
}

// Test both key types before consuming a one-use invitation. The probe is
// removed within the same transaction, even on a browser shared by two tabs.
export async function checkDeviceStore(privateKey: CryptoKey, key: CryptoKey): Promise<void> {
  try {
    let restored: { privateKey: CryptoKey; key: CryptoKey } | undefined;
    await transact('readwrite', store => {
      store.put({ privateKey, key }, 'probe');
      const read = store.get('probe');
      read.onsuccess = () => { restored = read.result; };
      store.delete('probe');
    });
    // Storage can accept a structured clone but return unusable keys. Check
    // real operations on the clone before the server consumes the invitation.
    if (!restored || restored.privateKey.extractable || restored.key.extractable) throw new Error();
    const restoredKey = restored.key;
    const iv = crypto.getRandomValues(new Uint8Array(12));
    await Promise.all([
      crypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, restored.privateKey, iv),
      crypto.subtle.encrypt({ name: 'AES-GCM', iv }, restoredKey, iv)
        .then(ct => crypto.subtle.decrypt({ name: 'AES-GCM', iv }, restoredKey, ct)),
    ]);
  } catch {
    throw new Error('浏览器无法保存设备密钥。请允许本站存储数据，或用普通窗口重新打开配对链接。');
  }
}

export async function savedDevice(): Promise<DeviceConnection | undefined> {
  let saved: DeviceConnection | undefined;
  await transact('readonly', store => {
    const read = store.get(active);
    read.onsuccess = () => { saved = read.result; };
  });
  return saved;
}

export async function saveDevice({ url, device: { id, privateKey, key } }: DeviceConnection) {
  await transact('readwrite', store => { store.put({ url, device: { id, privateKey, key } }, active); });
  notifyChange(id);
}

export async function forgetDevice(id: string, revoked = false) {
  let removed = false;
  await transact('readwrite', store => {
    const read = store.get(active);
    // Another tab may have already completed a new pairing.
    read.onsuccess = () => {
      if (read.result?.device?.id !== id) return;
      store.delete(active);
      removed = true;
    };
  });
  if (removed) notifyChange(undefined, revoked);
}
