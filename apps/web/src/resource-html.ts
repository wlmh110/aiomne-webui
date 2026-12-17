import { resolveResourcePath } from './md.js';

// A script-enabled frame can navigate itself even with a restrictive connect-src.
// Keep the frame opaque and scriptless, and omit navigation and form elements.
const policy = "default-src 'none'; base-uri 'none'; form-action 'none'; script-src 'none'; " +
  "object-src 'none'; frame-src 'none'; connect-src 'none'; img-src data:; style-src 'unsafe-inline'";
const tags = new Set((
  'a abbr address article aside b bdi bdo blockquote br button caption cite code col colgroup ' +
  'dd del details dfn div dl dt em figcaption figure footer h1 h2 h3 h4 h5 h6 header hgroup hr ' +
  'i img ins kbd label li main mark meter nav ol p picture pre progress q rp rt ruby s samp section ' +
  'small span strong style sub summary sup table tbody td tfoot th thead time tr u ul var wbr'
).split(' '));
const shapes = new Set('svg g path circle ellipse rect line polygon polyline text tspan'.split(' '));
const attrs = new Set((
  'id class style dir lang title alt width height role open colspan rowspan start reversed ' +
  'viewBox d fill stroke stroke-width stroke-linejoin stroke-linecap transform points x y x1 y1 x2 y2 r rx ry cx cy'
).split(' '));
const raster = /^data:image\/(?:png|gif|jpe?g|webp|avif);base64,[a-z0-9+/]+={0,2}$/i;

// Accept only a leaf name. Check the decoded spelling as well as the resolver's
// result, including Windows separators, drive letters and alternate streams.
function siblingFile(raw: string, path: string, extensions: RegExp): string | undefined {
  const parent = path.replaceAll('\\', '/').replace(/[^/]+$/, '');
  if (!parent) return;
  let name: string;
  try {
    name = decodeURIComponent(raw.replace(/^\.[/\\]/, ''));
  } catch {
    return;
  }
  if (!/^[^\\/:*?"<>|%#\x00-\x1f]+$/.test(name) || !extensions.test(name) ||
      /^(?:[.\s]|(?:con|prn|aux|nul|com[\d¹²³]|lpt[\d¹²³])\s*\.)/i.test(name)) return;
  const file = resolveResourcePath('./' + name, parent);
  return file?.replaceAll('\\', '/') === parent + name ? file : undefined;
}

const imageExtensions = /\.(?:png|gif|jpe?g|webp|avif)$/i;

export function imageDataUrl(blob: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result));
    reader.onerror = () => reject(reader.error);
    reader.readAsDataURL(blob);
  });
}

// Cache repeated references per render, but charge every copy against the
// srcdoc budget. Missing or oversized assets must not hide the whole page.
function assetReader(read: (file: string) => Promise<Blob>, signal: AbortSignal) {
  const files = new Map<string, string>();
  let remaining = 16 * 1024 * 1024;
  return async (file: string): Promise<string | undefined> => {
    if (!files.has(file) && files.size < 32 && remaining > 0) {
      files.set(file, '');
      try {
        const blob = await read(file);
        signal.throwIfAborted();
        if (blob.size && 4 * Math.ceil(blob.size / 3) <= remaining) {
          const ext = file.split('.').pop()!.toLowerCase().replace(/^jpg$/, 'jpeg');
          const type = ext === 'css' ? 'text/css' : /^(?:js|mjs)$/.test(ext) ? 'text/javascript' : 'image/' + ext;
          files.set(file, await imageDataUrl(blob.slice(0, blob.size, type)));
        }
      } catch {
        // Leave this resource unavailable, including subsequent references.
      }
      signal.throwIfAborted();
    }
    const url = files.get(file);
    if (url && url.length <= remaining) {
      remaining -= url.length;
      return url;
    }
  };
}

/** Render a single explicitly opened document. Its scripts, stylesheets and
 * links have no authority to request another document from the agent. */
export async function mountHtmlPreview(
  container: HTMLElement, source: string, path: string,
  read: (path: string) => Promise<Blob>, signal: AbortSignal,
): Promise<() => void> {
  signal.throwIfAborted();
  // Template contents are inert. Never insert any of these nodes into the host.
  const template = document.createElement('template');
  template.innerHTML = source;
  const root = template.content;
  const embedded = new Set<string>();
  const asset = assetReader(read, signal);
  for (const node of root.querySelectorAll('*')) {
    if (!root.contains(node)) continue;
    const tag = node.localName;
    // Some self-contained prototypes keep screens as image literals in JS.
    // Extract only the image bytes, never evaluate expressions or read paths.
    if (tag === 'script') {
      for (const match of (node.textContent ?? '').matchAll(/data:image\/(?:png|gif|jpe?g|webp|avif);base64,[a-z0-9+/]+={0,2}/gi)) {
        if (embedded.size >= 128) break;
        embedded.add(match[0]);
      }
    }
    const svg = node.namespaceURI === 'http://www.w3.org/2000/svg';
    if (!(svg ? shapes : tags).has(tag)) {
      node.remove();
      continue;
    }
    const src = node.getAttribute('src')?.trim();
    for (const attr of [...node.attributes]) {
      if (attr.namespaceURI || (!attrs.has(attr.name) && !attr.name.startsWith('aria-'))) node.removeAttributeNode(attr);
    }
    if (tag === 'button') node.setAttribute('disabled', '');
    if (tag !== 'img' || !src) continue;
    if (raster.test(src)) {
      node.setAttribute('src', src);
      continue;
    }
    const file = siblingFile(src, path, imageExtensions);
    if (!file) continue;
    const url = await asset(file);
    if (url) node.setAttribute('src', url);
  }

  let gallery = '';
  if (embedded.size) {
    gallery = '<details style="padding:12px"><summary style="cursor:pointer">内嵌图片（' +
      embedded.size + '）</summary><div style="display:grid;gap:12px;padding-top:12px;max-height:68vh;overflow:auto;' +
      'grid-template-columns:repeat(auto-fill,minmax(min(100%,240px),1fr))">' +
      [...embedded].map((url, i) => '<img alt="图片 ' + (i + 1) + '" src="' + url +
        '" style="display:block;width:100%;max-height:65vh;object-fit:contain">').join('') + '</div></details>';
  }
  const frame = document.createElement('iframe');
  frame.className = 'ai-resource-html';
  frame.title = 'HTML 静态预览';
  frame.style.cssText = 'display:block;width:100%;height:100%;border:0;background:white';
  frame.setAttribute('sandbox', '');
  frame.referrerPolicy = 'no-referrer';
  frame.srcdoc = '<!doctype html><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="' +
    policy + '"><meta name="viewport" content="width=device-width,initial-scale=1"><body>' +
    template.innerHTML + gallery + '</body>';
  container.replaceChildren(frame);
  const dispose = () => {
    signal.removeEventListener('abort', dispose);
    frame.remove();
  };
  signal.addEventListener('abort', dispose, { once: true });
  return dispose;
}

// Only the host can resolve files, once, before an explicitly requested run.
// Never service requests from a running page or resolve paths from a code block.
async function inlineDependencies(
  source: string, path: string, read: (path: string) => Promise<Blob>, signal: AbortSignal,
): Promise<string> {
  if (!path || !/<(?:script|img|link)\s/i.test(source)) return source;
  // An inert document has no browsing context. Preserve the HTML/body attributes,
  // execution order and script contents when rewriting local resource addresses.
  const doc = document.implementation.createHTMLDocument('');
  doc.open();
  doc.write(source);
  doc.close();
  const asset = assetReader(read, signal);
  let changed = false;
  for (const node of doc.querySelectorAll('script[src],link[rel~="stylesheet" i][href],img[src]')) {
    if (node.namespaceURI !== 'http://www.w3.org/1999/xhtml') continue;
    const css = node.localName === 'link';
    const js = node.localName === 'script';
    const attr = css ? 'href' : 'src';
    const raw = node.getAttribute(attr)!.trim();
    if (/^data:/i.test(raw)) continue;
    const file = siblingFile(raw.split(/[?#]/, 1)[0]!, path, css ? /\.css$/i : js ? /\.m?js$/i : imageExtensions);
    if (!file) continue;
    const url = await asset(file);
    if (url) {
      node.setAttribute(attr, url);
      changed = true;
    }
  }
  return changed ? doc.documentElement.outerHTML : source;
}

// An opaque origin cannot use the browser's Storage. Give prototypes that rely
// on getItem/setItem a fresh in-memory store for this run only.
const bootstrap = `<script>
(() => {
  for (const key of ['localStorage', 'sessionStorage']) {
    try {
      const values = new Map();
      Object.defineProperty(window, key, { configurable: true, value: {
        get length() { return values.size },
        key(i) { return [...values.keys()][i] ?? null },
        getItem(k) { return values.get(String(k)) ?? null },
        setItem(k, v) { values.set(String(k), String(v)) },
        removeItem(k) { values.delete(String(k)) },
        clear() { values.clear() }
      }});
    } catch {}
  }
  let shown = false;
  addEventListener('error', event => {
    const failed = event.target instanceof HTMLScriptElement ||
      (event.target instanceof HTMLLinkElement && event.target.relList.contains('stylesheet'));
    if (shown || (!event.message && !failed)) return;
    shown = true;
    const note = document.createElement('button');
    note.textContent = (failed ? '脚本或样式未加载，请检查同目录文件或外部依赖' :
      '网页运行出错 · ' + event.message.slice(0,160)) + '　×';
    note.style.cssText = 'position:fixed;bottom:10px;left:3%;max-width:94%;z-index:2147483647;padding:10px 14px;border:none;border-radius:8px;background:#58231e;color:white;font:14px/1.5 system-ui;overflow-wrap:anywhere;cursor:pointer';
    note.onclick = () => note.remove();
    if (document.body) document.body.append(note);
    else addEventListener('DOMContentLoaded', () => document.body.append(note), {once:true});
  }, true);
})();
</script>`;

// The outer document is trusted and contains only a nested srcdoc. Its frame-src
// also governs navigations of that child (connect-src alone cannot stop a script
// assigning location). The child inherits the policy and neither has our origin.
const sandboxHead = '<!doctype html><meta charset="utf-8"><meta name="referrer" content="no-referrer">' +
  '<base href="about:srcdoc"><meta http-equiv="Content-Security-Policy" content="' +
  "default-src 'none'; base-uri 'none'; form-action 'none'; object-src 'none'; " +
  "frame-src 'none'; connect-src 'none'; worker-src 'none'; script-src 'unsafe-inline' data: blob:; " +
  "style-src 'unsafe-inline' data:; img-src data: blob:; font-src data: blob:; media-src data: blob:" +
  '"><meta name="viewport" content="width=device-width,initial-scale=1">';

export async function mountInteractiveHtml(
  container: HTMLElement, source: string, path: string,
  read: (path: string) => Promise<Blob>, signal: AbortSignal,
): Promise<void> {
  signal.throwIfAborted();
  const html = await inlineDependencies(source, path, read, signal);
  signal.throwIfAborted();
  const frame = document.createElement('iframe');
  frame.className = 'ai-resource-html';
  frame.title = 'HTML 交互预览';
  frame.style.cssText = 'display:block;width:100%;height:100%;border:0;background:white';
  frame.setAttribute('sandbox', 'allow-scripts');
  frame.setAttribute('allow', "camera 'none'; microphone 'none'; geolocation 'none'; clipboard-read 'none'; clipboard-write 'none'");
  frame.referrerPolicy = 'no-referrer';
  const page = frame.cloneNode(false) as HTMLIFrameElement;
  // Serialize via the DOM so quotes or closing tags cannot escape the attribute.
  page.srcdoc = sandboxHead + bootstrap + html;
  frame.srcdoc = sandboxHead + '<body style="margin:0;height:100vh">' + page.outerHTML + '</body>';
  container.replaceChildren(frame);
  signal.addEventListener('abort', () => frame.remove(), { once: true });
}
