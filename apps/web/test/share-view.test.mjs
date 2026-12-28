// node --test apps/web/test/share-view.test.mjs
// Offline shell fixture. Exercise the real Markdown, guest bindings, reader,
// dialog and sandbox setup without starting a browser or opening a socket.
import assert from 'node:assert/strict';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';
import { build } from 'esbuild';

const bundle = await build({
  entryPoints: [fileURLToPath(new URL('../src/share-view.ts', import.meta.url))],
  bundle: true, write: false, format: 'iife', globalName: 'share', loader: { '.css': 'empty' },
  plugins: [{ name: 'document-stub', setup(api) {
    api.onResolve({ filter: /document-preview\.js$/ }, () => ({ path: 'doc', namespace: 'stub' }));
    api.onLoad({ filter: /.*/, namespace: 'stub' }, () => ({
      contents: 'export function mountDocument(stage,blob,kind,signal) { stage.document = {blob,kind,signal}; }',
    }));
  } }],
});
const script = new vm.Script(bundle.outputFiles[0].text);
const tick = () => new Promise(resolve => setImmediate(resolve));
const noop = () => {};
const grant = (name, id = 'a') => ({ href: 'E:/Project/' + name, name, ref: id.repeat(22) });
const message = (file, text = '[打开](' + file.href + ')') => ({ key: '1', role: 'assistant', text, files: [file] });

function fixture(messages, payload = 'data') {
  const made = [], events = {}, calls = [], removed = [], saves = [];
  class Node {
    dataset = {};
    attrs = {};
    style = {};
    slots = {};
    classList = { add: noop, toggle: noop };
    constructor(tag = '') { this.tagName = tag.toUpperCase(); made.push(this); }
    append(...nodes) { this.children = nodes; }
    replaceChildren(...nodes) { this.children = nodes; }
    replaceWith(...parts) { this.replacement = parts.length === 1 ? parts[0] : parts; }
    remove() { this.removed = true; }
    before(el) { this.previous = el; }
    click() { if (this.tagName === 'A') saves.push(this); else this.onclick?.(); }
    addEventListener() {}
    close() {}
    showModal() {}
    cloneNode() { return new Node(this.tagName); }
    get outerHTML() { return this.srcdoc; }
    setAttribute(k, v) { this.attrs[k] = v; }
    getAttribute(k) { return this.attrs[k]; }
    hasAttribute(k) { return k in this.attrs; }
    getAttributeNames() { return Object.keys(this.attrs); }
    querySelector(key) { return this.slots[key] ??= new Node(); }
    querySelectorAll() { return this.controls ?? []; }
    set innerHTML(text) {
      this.html = text;
      if (this.tagName !== 'TEMPLATE') return;
      this.content = new Node();
      // Only inspect the renderer's fixed control vocabulary, never run HTML.
      this.content.controls = [...text.matchAll(/<(button|a) ([^>]+)>(.*?)<\/\1>/gs)].map(([, tag, attrs, html]) => {
        const control = new Node(tag);
        for (const [, key, value] of attrs.matchAll(/([\w-]+)="([^"]*)"/g)) control.setAttribute(key, value);
        control.querySelector('.md-resource-label').textContent = html.match(/md-resource-label">([^<]*)/)?.[1];
        control.textContent = html;
        return control;
      });
      for (const [, tag, content] of text.matchAll(/<(p|code)(?: [^>]*)?>([^<]*)<\/\1>/g)) {
        const parent = new Node(tag), node = new Node('#text');
        node.nodeType = 3;
        node.textContent = content.replaceAll('&lt;', '<').replaceAll('&gt;', '>').replaceAll('&amp;', '&');
        parent.childNodes = [node];
        this.content.controls.push(parent);
      }
    }
    get innerHTML() { return this.html; }
  }
  const on = (event, fn) => { events[event] = fn; };
  const context = vm.createContext({
    AbortController, Blob, atob, URL: class extends URL {
      static createObjectURL() { return 'blob:mock'; }
      static revokeObjectURL(url) { removed.push(url); }
    },
    Image: class extends Node { constructor() { super('img'); } async decode() {} },
    ResizeObserver: class { observe() {} disconnect() {} },
    document: { createElement: tag => new Node(tag), createDocumentFragment: () => new Node(), body: new Node(),
      querySelectorAll: () => [], addEventListener: on, hidden: false },
    navigator: { onLine: true },
    window: { addEventListener: on, setTimeout: () => 1, clearTimeout: noop },
  });
  script.runInContext(context);
  const client = {
    status: { state: 'online', permission: 'read', expiresAt: Date.now() + 600000 },
    async read() { return { messages, running: false, canSend: false }; },
    close() { this.closed = true; },
    async file(ref, offset, len, version) {
      calls.push({ ref, offset, len, version });
      const file = messages.flatMap(row => row.files ?? []).find(f => f.ref === ref);
      const bytes = Buffer.from(payload);
      return { ref, name: file.name, size: bytes.length, mtimeMs: 1, version: 'v'.repeat(43), offset,
        data: bytes.subarray(offset, offset + len).toString('base64') };
    },
  };
  const dispose = context.share.mountShareView(new Node(), client);
  return { client, dispose, made, events, calls, removed, saves,
    buttons: () => made.filter(el => el.className === 'md-resource'),
    dialog: () => made.findLast(el => el.tagName === 'DIALOG'),
    stage: () => made.findLast(el => el.tagName === 'DIALOG').querySelector('.ai-resource-stage'),
  };
}

test('only exact assistant grants become actions, including PDF citations, never anchors or raw HTML', async () => {
  const pdf = grant('Demo-Assembly.pdf'), image = grant('photo.png', 'b');
  const text = ':codex-file-citation{path="' + pdf.href + '" purpose="output"}\n\n' +
    '![封面](' + image.href + ') [未授权](E:/Other/photo.png) [网址](https://example.org/)\n\n' +
    '```html\n<script>example()</script>\n```';
  const f = fixture([{ ...message(pdf, text), files: [pdf, image] }, { ...message(pdf), key: '2', role: 'user' },
    { key: '3', role: 'assistant', text: '[同名](' + pdf.href + ')' }]);
  await tick();
  assert.deepEqual(f.buttons().map(button => button.dataset.resourceType), ['pdf', 'image']);
  assert.ok(f.buttons().every(button => !button.dataset.resource && !button.attrs.href));
  assert.equal(f.calls.length, 0);
  assert.ok(f.made.some(el => el.className === 'shared-file-denied' && el.textContent.includes('未获分享授权')));
  assert.ok(f.made.some(el => el.tagName === 'A' && typeof el.replacement === 'string'));
  assert.ok(f.made.some(el => el.hasAttribute('data-html-preview') && el.removed));
  f.buttons()[0].click();
  await tick();
  const preview = f.stage().document;
  assert.equal(preview.kind, 'pdf');
  assert.equal(preview.blob.type, 'application/pdf');
  assert.deepEqual(f.calls.map(c => c.ref), [pdf.ref, pdf.ref]);
  f.buttons()[1].click();
  await tick();
  assert.ok(preview.signal.aborted);
  assert.equal(f.stage().children[0].children[0].src, 'blob:mock');
  f.client.onStatus({ ...f.client.status, state: 'revoked' });
  assert.ok(f.dialog().removed && f.client.closed);
  assert.deepEqual(f.removed, ['blob:mock']);
});

test('an attachment change closes a preview and invalidates earlier pages before the next poll', async () => {
  const entry = message(grant('part.step'));
  const f = fixture([entry]);
  await tick();
  const first = f.buttons()[0];
  const row = f.made.find(node => node.tagName === 'ARTICLE');
  row.controls = [first];
  first.click();
  await tick();
  let reads = 0;
  f.client.read = async () => ({ messages: ++reads === 1 ? [] : [{ ...entry, files: [grant('part.step', 'b')] }] });
  f.client.onStatus({ ...f.client.status, expiresAt: Date.now() + 120000 });
  assert.equal(reads, 0);
  assert.ok(!f.dialog().removed);
  f.client.onStatus({ ...f.client.status, attachmentsRevision: 1 });
  assert.equal(f.dialog().removed, true);
  assert.equal(reads, 1);
  first.click();
  assert.equal(f.calls.length, 2);
  await tick();
  assert.match(first.replacement.textContent, /刷新/);
  first.replacement.click();
  await tick();
  assert.equal(reads, 2);
  f.buttons().at(-1).click();
  await tick();
  assert.equal(f.calls.at(-1).ref, 'b'.repeat(22));
  f.dispose();
});

test('unchanged text with new refs, names or removed grants invalidates stale file buttons and previews', async () => {
  const entry = message(grant('part.step'));
  const f = fixture([entry]);
  await tick();
  const first = f.buttons()[0];
  first.click();
  await tick();
  entry.files = [grant('part.step', 'b')];
  f.events.online();
  await tick();
  assert.equal(f.dialog().removed, true);
  first.click();
  assert.equal(f.calls.length, 2);
  f.buttons().at(-1).click();
  await tick();
  assert.equal(f.calls.at(-1).ref, entry.files[0].ref);
  entry.files = [{ ...entry.files[0], name: 'new.dxf' }];
  f.events.online();
  await tick();
  assert.equal(f.buttons().at(-1).getAttribute('aria-label'), '下载 new.dxf');
  entry.files = [];
  f.events.online();
  await tick();
  f.buttons().at(-1).click();
  assert.equal(f.calls.length, 4);
  f.dispose();
});

for (const href of ['X:/Projects/原型 (V2)/CAD/Modules/', 'X:\\Projects\\CAD\\Modules\\', './CAD/Modules/',
  'X:/Projects/原型 (V2)/CAD/Modules', './CAD/Modules', '/Users/test/CAD/Modules']) {
  test('a directory link offers only individually granted STEP files for ' + href, async () => {
    const files = ['Left.step', 'Right.step', 'Base.step'].map((name, i) => ({ ...grant(name, String(i)), href }));
    const msg = { key: 'dir', role: 'assistant', text: '[三份 STEP](' + href + ')',
      files: [...files, files[0], grant('other.step'), { ...files[0], ref: 'no-grant', name: 'hidden.step' }] };
    const f = fixture([msg]);
    await tick();
    const group = f.made.find(el => el.className === 'shared-directory');
    assert.equal(group.children[0].textContent, '三份 STEP');
    assert.deepEqual(f.buttons().map(el => el.attrs['aria-label']), files.map(file => '下载 ' + file.name));
    assert.equal(f.calls.length, 0);
    for (const [index, button] of f.buttons().entries()) {
      button.click();
      await tick();
      assert.equal(f.calls.at(-1).ref, files[index].ref);
    }
    const stale = f.buttons()[2];
    msg.files = [files[0]];
    f.events.online();
    await tick();
    assert.equal(f.dialog().removed, true);
    stale.click();
    assert.equal(f.calls.length, 6);
    f.dispose();
  });
}

test('directory and file denials explain how to opt in without a path or directory listing', async () => {
  const href = 'X:/Projects/Private/CAD/';
  const f = fixture([
    { key: 'dir', role: 'assistant', text: '请看 [三份 STEP](' + href + ') 。' },
    { key: 'file', role: 'assistant', text: '[图纸](' + href + 'Plan.pdf)' },
    { key: 'example', role: 'assistant', text: '\x60[例子](' + href + ')\x60', files: [{ ...grant('part.step'), href }] },
    { key: 'web', role: 'assistant', text: '[网页](https://example.org/)' },
  ]);
  await tick();
  const hints = f.made.filter(el => el.className === 'shared-file-denied');
  assert.equal(hints.length, 2);
  for (const hint of hints) {
    assert.match(hint.textContent, /请分享者在分享设置中勾选项目外附件/);
    assert.doesNotMatch(hint.textContent, /Projects|Private/);
  }
  const node = f.made.find(el => el.tagName === '#TEXT' && el.textContent.startsWith('请看'));
  assert.equal(node.replacement[0], '请看 ');
  assert.equal(node.replacement[1], hints[0]);
  assert.equal(node.replacement[2], ' 。');
  assert.equal(f.buttons().length, 0);
  assert.equal(f.calls.length, 0);
  f.dispose();
});

for (const ext of ['step', 'dxf', 'zip']) {
  test('guest ' + ext + ' download waits for a save gesture and expires with the view', async () => {
    const file = grant('assembly.' + ext);
    const f = fixture([message(file)]);
    await tick();
    f.buttons()[0].click();
    await tick();
    const download = f.dialog().querySelector('[data-resource-download]');
    assert.equal(download.textContent, '保存文件');
    assert.equal(f.saves.length, 0);
    download.click();
    assert.equal(f.saves[0].download, file.name);
    assert.equal(f.saves[0].referrerPolicy, 'no-referrer');
    f.client.onStatus({ ...f.client.status, expiresAt: 0 });
    assert.ok(f.dialog().removed);
    assert.deepEqual(f.removed, ['blob:mock']);
    download.click();
    assert.equal(f.saves.length, 1);
  });
}

test('Markdown children cannot use grants from their parent message', async () => {
  const doc = grant('notes.md'), other = grant('sibling.png', 'b');
  const f = fixture([{ ...message(doc), files: [doc, other] }], '[图片](' + other.href + ')');
  await tick();
  f.buttons()[0].click();
  await tick();
  assert.equal(f.buttons().length, 1);
  assert.ok(f.made.some(el => el.className === 'shared-file-denied' && el.textContent.includes('不打开其他文件')));
  assert.ok(f.calls.every(c => c.ref === doc.ref));
  f.dispose();
});

test('self-contained HTML starts static and runs only in isolated frames without sibling reads', async () => {
  const doc = grant('Assembly.html');
  const html = '<script src="sibling.js"></script><canvas></canvas><script>' + ' '.repeat(6250000) + '</script>';
  const f = fixture([message(doc, '[交互式三维模型](' + doc.href + ')')], html);
  await tick();
  f.buttons()[0].click();
  await tick();
  const stage = f.stage();
  assert.equal(stage.children[0].attrs.sandbox, '');
  const count = f.calls.length;
  assert.ok(count > 15);
  stage.previous.querySelector('[data-html-run]').click();
  await tick();
  const frame = stage.children[0];
  assert.equal(frame.attrs.sandbox, 'allow-scripts');
  assert.equal(frame.referrerPolicy, 'no-referrer');
  assert.match(frame.srcdoc, /base href="about:srcdoc"/);
  assert.match(frame.srcdoc, /frame-src 'none'; connect-src 'none'/);
  assert.equal(f.calls.length, count);
  f.events.pagehide();
  assert.ok(frame.removed && f.dialog().removed);
  f.dispose();
});
