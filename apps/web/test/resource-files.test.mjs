import test from 'node:test';
import assert from 'node:assert/strict';
import { canInline, ResourceFiles, DOWNLOAD_LIMIT, prepareGuestFile, resourceMessage } from '../src/resource-files.ts';
import { resolveResourcePath } from '../src/md.ts';

const cwd = String.raw`\\?\E:\设计\工作 #2\100%3a`;
const path = resolveResourcePath('./图.png', cwd);

test('inline previews only load project-local raster files, including extended Windows cwd', () => {
  assert.equal(canInline(path, cwd), true);
  assert.equal(canInline(path.replace('E:', 'e:'), cwd), true);
  for (const name of ['../外部.png', '../100%253a-other/图.jpg', '源.psd', '.git/图.png', './.h.jpg', 'vector.svg', 'src.ts']) {
    assert.equal(canInline(resolveResourcePath(name, cwd), cwd), false, name);
  }
  assert.equal(canInline('/project/image.webp', '/project/'), true);
  assert.equal(canInline('/Project/image.webp', '/project'), false);
  assert.equal(canInline('/project/image.webp', '/'), false);
  assert.equal(canInline(path, 'E:\\'), false);
  assert.equal(canInline(path), false);
});

function make(bytes = Buffer.alloc(10)) {
  const calls = [];
  const host = {
    selectedAgentId: () => 'A',
    agent: () => ({ id: 'A' }),
    hasCap: (cap) => cap === 'fs.read',
    async callAgent(id, op, args) {
      calls.push({ id, op, ...args });
      if (op === 'fs.stat') return { path: args.path, size: bytes.length, mtimeMs: 42, isFile: true, isDir: false };
      assert.equal(op, 'fs.read');
      const slice = bytes.subarray(args.offset, args.offset + args.len);
      return { path: args.path, size: bytes.length, data: slice.toString('base64'), eof: args.offset + slice.length === bytes.length };
    },
  };
  return { calls, host, files: new ResourceFiles(host, 'A'), signal: new AbortController().signal };
}

test('ordered chunks reconstruct binary files and validate mtime on completion', async () => {
  const bytes = Buffer.alloc(1300011);
  for (let i = 0; i < bytes.length; i++) bytes[i] = i % 251;
  const { files, signal, calls } = make(bytes);
  const progress = [];
  const file = await files.stat(path, signal);
  const blob = await files.read(file, DOWNLOAD_LIMIT, signal, n => progress.push(n));
  assert.equal(blob.type, 'image/png');
  assert.deepEqual(Buffer.from(await blob.arrayBuffer()), bytes);
  assert.ok(progress.length > 1);
  assert.equal(progress.at(-1), bytes.length);
  assert.equal(calls.at(-1).op, 'fs.stat');
  assert.ok(calls.every(c => c.id === 'A' && c.path === path));
  const count = calls.length;
  assert.equal(await files.read(file, DOWNLOAD_LIMIT, signal), blob);
  assert.equal(calls.length, count);
  await assert.rejects(files.read(file, 1024, signal));
});

test('empty files, invalid metadata, directories and size limits never cause an unnecessary read', async () => {
  const { files, signal, host, calls } = make(Buffer.alloc(0));
  const info = await files.stat(path, signal);
  assert.equal((await files.read(info, DOWNLOAD_LIMIT, signal)).size, 0);
  await assert.rejects(files.read({ ...info, size: DOWNLOAD_LIMIT + 1 }, Infinity, signal));
  assert.equal(calls.length, 1);
  for (const diff of [{ path: 'elsewhere' }, { size: -1 }, { size: NaN }, { isDir: true }, { isFile: false }]) {
    host.callAgent = async () => ({ ...info, ...diff });
    await assert.rejects(files.stat(path, signal));
  }
});

test('no truncated result, wrong file or changed multi-part file is cached', async () => {
  for (const diff of [{ data: '' }, { data: '%%%%' }, { eof: false }, { size: 9 }, { path: 'other' }]) {
    const { host, files, signal } = make();
    const info = await files.stat(path, signal);
    const normal = host.callAgent;
    host.callAgent = async (...args) => ({ ...await normal(...args), ...diff });
    await assert.rejects(files.read(info, DOWNLOAD_LIMIT, signal));
    host.callAgent = normal;
    assert.equal((await files.read(info, DOWNLOAD_LIMIT, signal)).size, 10);
  }
  const { files, signal } = make(Buffer.alloc(510000));
  const info = await files.stat(path, signal);
  await assert.rejects(files.read({ ...info, mtimeMs: 1 }, DOWNLOAD_LIMIT, signal), /更新/);
});

test('switching machines, revoking read access or closing a dialog stops a multi-chunk read', async () => {
  for (const action of ['switch', 'revoke', 'cancel']) {
    const { host, files, calls, signal } = make(Buffer.alloc(810000));
    const file = await files.stat(path, signal);
    const controller = new AbortController();
    const normal = host.callAgent;
    host.callAgent = async (...args) => {
      if (action === 'switch') host.selectedAgentId = () => 'B';
      if (action === 'revoke') host.hasCap = () => false;
      if (action === 'cancel') controller.abort();
      return normal(...args);
    };
    await assert.rejects(files.read(file, DOWNLOAD_LIMIT, controller.signal));
    assert.equal(calls.length, 2);
    await assert.rejects(files.stat(path, controller.signal));
    assert.equal(calls.length, 2);
  }
});

test('repainting avoids network calls for recent thumbnails and evicts older entries', async () => {
  const { files, host, calls, signal } = make();
  const first = await files.thumbnail(path, signal);
  assert.equal(await files.thumbnail(path, signal), first);
  assert.equal(calls.length, 2);
  for (let i = 0; i < 12; i++) await files.thumbnail(path + i + '.png', signal);
  assert.notEqual(await files.thumbnail(path, signal), first);
  host.hasCap = () => false;
  await assert.rejects(files.thumbnail(path, signal));
});

test('read failures do not repeat machine paths or internal errors in the UI', () => {
  for (const msg of ['EACCES', 'ENOENT', 'EPERM', 'timeout', 'offline']) {
    assert.ok(!resourceMessage(Error(msg + ' secret/path')).includes('secret'));
  }
});

const grant = { ref: 'g'.repeat(22), href: 'E:/Project/Assembly.zip', name: 'Assembly.zip' };
const version = 'v'.repeat(43);
const chunkSize = 384 * 1024;

function guestSource(size, patch = () => ({})) {
  const calls = [];
  const controller = new AbortController();
  let inflight = 0, peak = 0, current = true;
  const client = {
    async file(ref, offset, len, fileVersion) {
      calls.push({ ref, offset, len, fileVersion });
      peak = Math.max(peak, ++inflight);
      // Deliver the second chunk before the first.
      if (len && !offset) await new Promise(resolve => setImmediate(resolve));
      inflight--;
      return { ref, name: grant.name, offset, size, version, mtimeMs: 1,
        data: Buffer.alloc(len, offset / chunkSize).toString('base64'), ...patch(offset, len) };
    },
  };
  return {
    calls, peak: () => peak, stop: () => controller.abort(), expire: () => { current = false; },
    prepare: (file = grant) => prepareGuestFile(client, file, controller.signal, () => current),
  };
}

test('a 45.5 MiB guest archive uses only its pinned ref, version and two ordered chunk buffers', async () => {
  const size = 45.5 * 1024 * 1024;
  const f = guestSource(size);
  const info = await f.prepare();
  assert.deepEqual(f.calls, [{ ref: grant.ref, offset: 0, len: 0, fileVersion: undefined }]);
  let progress = 0;
  const blob = await info.read(bytes => { assert.ok(bytes > progress); progress = bytes; });
  assert.equal(progress, size);
  assert.equal(blob.size, size);
  assert.equal(blob.type, 'application/octet-stream');
  assert.equal(f.peak(), 2);
  assert.equal(f.calls.length, 1 + Math.ceil(size / chunkSize));
  for (let offset = 0; offset < size; offset += chunkSize) {
    const index = offset / chunkSize;
    assert.deepEqual(f.calls[index + 1], { ref: grant.ref, offset, len: Math.min(chunkSize, size - offset), fileVersion: version });
    assert.equal(new Uint8Array(await blob.slice(offset, offset + 1).arrayBuffer())[0], index);
  }
});

test('invalid grants and oversized guest files do not trigger content requests', async () => {
  const f = guestSource(DOWNLOAD_LIMIT + 1);
  for (const diff of [{ ref: '../x' }, { name: '../x' }, { name: 'C:\\path' }, { href: '' }, { name: 'a\u202eb' }]) {
    await assert.rejects(f.prepare({ ...grant, ...diff }), /未授权/);
  }
  assert.equal(f.calls.length, 0);
  await assert.rejects(f.prepare(), /64 MB/);
  assert.equal(f.calls.length, 1);
});

test('guest transfer rejects mismatched metadata and stops both workers on close or expiry', async () => {
  for (const diff of [{ ref: 'other' }, { name: 'other' }, { offset: -1 }, { version: 'w'.repeat(43) },
    { size: 2 }, { mtimeMs: 2 }, { data: '' }]) {
    const f = guestSource(4 * chunkSize, (_, len) => len ? diff : {});
    const info = await f.prepare();
    await assert.rejects(info.read(() => assert.fail('invalid progress')));
    assert.equal(f.calls.length, 3);
  }
  for (const method of ['stop', 'expire']) {
    const f = guestSource(4 * chunkSize);
    const info = await f.prepare();
    const reading = info.read(() => assert.fail('stale progress'));
    f[method]();
    await assert.rejects(reading);
    assert.equal(f.calls.length, 3);
  }
});
