// Small, dependency-free Markdown renderer for AI replies.
//
// The provider transcripts carry Markdown (code fences, lists, tables, links,
// emphasis) but the timeline used to show it as escaped plain text, so replies
// read like `**bold**` and ``` fences. This module renders the common subset
// safely: plain runs and attributes are escaped, and generated markup uses a
// fixed tag set. Local file buttons have no URL, so parsing a transcript never
// fetches its resources. It is intentionally not a full CommonMark implementation.

const ESCAPES: Record<string, string> = {
  '&': '&amp;',
  '<': '&lt;',
  '>': '&gt;',
  '"': '&quot;',
  "'": '&#39;',
};

function escapeHtml(text: string): string {
  return text.replace(/[\u0000\u0001]/g, '').replace(/[&<>"']/g, (ch) => ESCAPES[ch] ?? ch);
}

export type DocumentType = 'pdf' | 'docx' | 'xlsx' | 'pptx';
export type ResourceType = 'image' | 'html' | DocumentType | 'markdown' | 'text' | 'file';

export function isDocument(type: string): type is DocumentType {
  return type === 'pdf' || type === 'docx' || type === 'xlsx' || type === 'pptx';
}

const IMAGE_EXTENSIONS = new Set('png jpg jpeg jfif gif webp avif bmp ico svg'.split(' '));
const TEXT_EXTENSIONS = new Set((
  'txt rst log csv tsv json jsonc jsonl xml yml yaml toml ini cfg conf env sql graphql ' +
  'js jsx mjs cjs ts tsx mts cts css scss sass less vue svelte py rb go rs java kt swift cs c cc cpp h hpp ' +
  'php sh bash zsh ps1 cmd bat lua r dart diff patch tex'
).split(' '));

function extension(path: string): string {
  return /\.([a-z0-9]+)$/i.exec(path)?.[1]?.toLowerCase() ?? '';
}

/** The preview also uses this classifier on the resolved, decoded path. */
export function resourceType(path: string): ResourceType {
  const ext = extension(path);
  if (IMAGE_EXTENSIONS.has(ext)) return 'image';
  if (ext === 'html' || ext === 'htm') return 'html';
  if (isDocument(ext)) return ext;
  if (/^(?:md|markdown|mdx|mdown|mkd|mkdn)$/.test(ext)) return 'markdown';
  if (TEXT_EXTENSIONS.has(ext) || /(?:^|[\\/])(?:readme|license|makefile|dockerfile|\.gitignore)$/i.test(path)) return 'text';
  return 'file';
}

const CONTROL = /[\u0000-\u001f\u007f-\u009f]/;
const DRIVE = /^[a-z]:\//i;
const DEVICE = /^(?:con(?:in\$|out\$)?|prn|aux|nul|clock\$|(?:com|lpt)[0-9¹²³]) *(?:\.|$)/i;

/** Parse paths for the remote host without applying browser URL or OS defaults.
 * A session cwd is already a filesystem path, so do not decode its literal % or #. */
function localPath(raw: string, directory = false): string | undefined {
  if (!raw || CONTROL.test(raw)) return;
  let value = raw.trim();
  // Codex records canonical Windows working directories with an extended
  // drive prefix. Only the session directory can supply that spelling.
  if (directory && /^\\\\\?\\[a-z]:[\\/]/i.test(value)) value = value.slice(4);
  const fileUrl = /^file:/i.test(value);
  if (fileUrl) {
    const match = /^file:(?:\/\/(?:localhost)?)?(\/(?!\/).*)$/i.exec(value);
    if (!match) return;
    value = match[1]!;
  }
  if (!directory || fileUrl) {
    // Strip URL suffixes before decoding. A literal # is also common in raw
    // project paths, e.g. E:/设计 #2/logo.png, unlike a link to file.ts#L4.
    value = value.split('?', 1)[0]!;
    const hash = value.indexOf('#');
    if (hash >= 0 && (fileUrl || !hash || extension(value.slice(0, hash)) || !extension(value))) {
      value = value.slice(0, hash);
    }
    try {
      value = decodeURIComponent(value.replace(/%(?![\da-f]{2})/gi, '%25'));
    } catch {
      return;
    }
  }
  if (!value || CONTROL.test(value) || value.startsWith('\\')) return;
  value = value.replace(/\\/g, '/');
  if (value.startsWith('//')) return; // includes UNC, devices and mixed separators
  if (/^\/[a-z]:\//i.test(value)) value = value.slice(1);
  const body = DRIVE.test(value) ? value.slice(3) : value;
  if (body.includes(':')) return; // URI schemes, drive-relative paths and alternate streams
  for (const part of body.split('/')) {
    if (part === '.' || part === '..') continue;
    if (DEVICE.test(part.trimStart()) || (DRIVE.test(value) && /[<>:"|?*]|[. ]$/.test(part))) return;
  }
  return value;
}

/** Resolve once at click time against the selected session, never the Web UI's origin. */
export function resolveResourcePath(raw: string, cwd?: string): string | undefined {
  let path = localPath(raw);
  if (!path) return;
  if (!DRIVE.test(path) && !path.startsWith('/')) {
    const base = cwd && localPath(cwd, true);
    if (!base || (!DRIVE.test(base) && !base.startsWith('/'))) return;
    path = localPath(base.replace(/\/$/, '') + '/' + path, true);
    if (!path) return;
  }
  const win = DRIVE.test(path);
  const segments: string[] = [];
  for (const part of path.slice(win ? 3 : 1).split('/')) {
    if (!part || part === '.') continue;
    if (part === '..') {
      if (!segments.length) return;
      segments.pop();
    } else segments.push(part);
  }
  if (!win && segments[0] === 'dev') return;
  return win ? path.slice(0, 2) + '\\' + segments.join('\\') : '/' + segments.join('/');
}

function resourceButton(href: string, label: string, image: boolean, path: string, visualization = false): string {
  const name = path.split('/').pop() || path;
  const title = label.trim().replace(/^`([^`]+)`$/, '$1');
  const caption = !title || title === href || title.length > 64 || /^(?:file:|[a-z]:[\\/]|\.{0,2}[\\/])/i.test(title) ||
    (/[\\/]/.test(title) && title.endsWith(name)) ? name : title;
  const type = resourceType(path);
  const kind = visualization ? '运行交互图' : extension(path).slice(0, 10).toUpperCase() || '文件';
  const action = visualization ? ' data-resource-visualize="true" title="在隔离预览中运行交互图"' : '';
  return `<button type="button" class="md-resource" data-resource="${escapeHtml(href)}" data-resource-type="${type}" data-resource-inline="${image && type === 'image'}"${action}><span class="md-resource-kind">${kind}</span><span class="md-resource-label">${escapeHtml(caption)}</span></button>`;
}

function attachmentPath(href: string): string | undefined {
  const path = localPath(href);
  if (!path || ((DRIVE.test(path) || path.startsWith('/')) && !resolveResourcePath(href))) return;
  return path;
}

// Codex delimits its inline visualization references with private-use
// characters. Only a local HTML attachment can become a run button.
function visualizationHtml(payload: string): string {
  let value: unknown;
  try {
    value = JSON.parse(payload);
  } catch {
    return '交互图引用格式有误';
  }
  if (!value || typeof value !== 'object' || !('path' in value) || typeof value.path !== 'string') {
    return '交互图缺少文件路径';
  }
  const path = attachmentPath(value.path);
  if (!path || resourceType(path) !== 'html') return '交互图需要本地 HTML 文件';
  return resourceButton(value.path, '', false, path, true);
}

function linkHtml(href: string, label: string, image: boolean): string | undefined {
  if (!href || CONTROL.test(href)) return;
  const web = /^https?:\/\//i.test(href);
  if (web) {
    try {
      if (!new URL(href).hostname) return;
    } catch {
      return;
    }
  } else if (!/^(?:mailto:|#)/i.test(href)) {
    const path = attachmentPath(href);
    if (!path) return;
    if (!path.endsWith('/') && (image || extension(path) || resourceType(path) !== 'file' ||
      DRIVE.test(path) || /^file:/i.test(href))) {
      return resourceButton(href, label, image, path);
    }
    // Preserve ordinary same-origin Markdown navigation, never //host links.
    if (!/^(?:\/|\.\/)/.test(href) || href.includes('\\')) return;
  }
  const title = image && web && (!label.trim() || label === href) ? '查看图片' :
    label.trim() ? renderInline(label, false) : escapeHtml(href);
  return `<a href="${escapeHtml(href)}" target="_blank" rel="noopener noreferrer">${title}</a>`;
}

const CODE_TOKEN = '\u0001';

/** Match balanced parentheses, including literal spaces in local filenames.
 * Windows separators before a parenthesized folder are not Markdown escapes. */
function destination(raw: string, start: number): { href: string; end: number } | undefined {
  while (raw[start] === ' ') start++;
  const angleEnd = raw[start] === '<' ? raw.indexOf('>', start + 1) : -1;
  const windows = /^[a-z]:\\/i.test(raw.slice(start, start + 3));
  let depth = 1;
  for (let i = angleEnd >= 0 ? angleEnd + 1 : start; i < raw.length; i++) {
    const ch = raw[i];
    if (!windows && ch === '\\' && (raw[i + 1] === '(' || raw[i + 1] === ')')) {
      i++;
      continue;
    }
    if (ch === '(') depth++;
    if (ch !== ')') continue;
    depth--;
    if (depth) continue;
    const body = raw.slice(start, i);
    let href = CONTROL.test(body) ? '' : body.trim().replace(/\s+(?:"[^"]*"|'[^']*')$/, '').trim();
    if (href.startsWith('<') && href.endsWith('>')) href = href.slice(1, -1);
    if (!windows && angleEnd < 0) href = href.replace(/\\([()])/g, '$1');
    return { href, end: i + 1 };
  }
  return;
}

// Codex file citations are structured local references, not Markdown links.
// Consume the entire directive before emphasis sees underscores in the path.
function fileCitation(raw: string, start: number, label: string): { html?: string; end: number } | undefined {
  const attribute = /\s*([\w-]+)\s*=\s*(?:"((?:\\.|[^"\\])*)"|'((?:\\.|[^'\\])*)'|([^\s"'{}=]+))(?=\s|})\s*/y;
  attribute.lastIndex = start;
  let href: string | undefined;
  while (raw[attribute.lastIndex] !== '}') {
    const item = attribute.exec(raw);
    if (!item) return;
    if (item[1] !== 'path') continue;
    if (href !== undefined) return;
    // Keep literal Windows separators, including \n and \t in folder names.
    href = (item[2] ?? item[3] ?? item[4] ?? '').replace(/\\(["'\\])/g, '$1');
  }
  const path = href && attachmentPath(href);
  const html = href && path && !path.endsWith('/') ? resourceButton(href, label, false, path) : undefined;
  return { html, end: attribute.lastIndex + 1 };
}

/** Stash generated markup so emphasis and auto-linking cannot rewrite attributes. */
function renderInline(raw: string, allowLinks = true): string {
  const tokens: string[] = [];
  const stash = (html: string): string => {
    tokens.push(html);
    return `${CODE_TOKEN}${tokens.length - 1}${CODE_TOKEN}`;
  };

  // Parse raw delimiters, then escape each plain run once. In particular an
  // ampersand in a local filename is not an HTML entity in data-resource.
  let text = '';
  let cursor = 0;
  const token = /(`+)|(!?)\[((?:\\[^\n]|[^\\[\]\n])*)\]\(|(:{1,2}codex-file-citation)(?:\[([^\]\n]*)\])?\{|\uE200visualize\uE202([^\uE200\uE201\n]*)\uE201/g;
  let match: RegExpExecArray | null;
  while ((match = token.exec(raw))) {
    const marker = match[1];
    if (marker) {
      const end = raw.indexOf(marker, token.lastIndex);
      if (end < 0) continue;
      text += escapeHtml(raw.slice(cursor, match.index));
      text += stash(`<code class="md-inline">${escapeHtml(raw.slice(token.lastIndex, end))}</code>`);
      cursor = token.lastIndex = end + marker.length;
      continue;
    }
    if (!allowLinks || raw[match.index - 1] === '\\') continue;
    if (match[6] !== undefined) {
      text += escapeHtml(raw.slice(cursor, match.index));
      text += stash(visualizationHtml(match[6]));
      cursor = token.lastIndex;
      continue;
    }
    if (match[4]) {
      const citation = fileCitation(raw, token.lastIndex, match[5] ?? '');
      if (!citation) continue;
      text += escapeHtml(raw.slice(cursor, match.index));
      text += stash(citation.html ?? escapeHtml(raw.slice(match.index, citation.end)));
      cursor = token.lastIndex = citation.end;
      continue;
    }
    const dest = destination(raw, token.lastIndex);
    if (!dest) break;
    const label = (match[3] ?? '').replace(/\\([\[\]])/g, '$1');
    const html = linkHtml(dest.href, label, Boolean(match[2]));
    text += escapeHtml(raw.slice(cursor, match.index));
    text += stash(html ?? escapeHtml(raw.slice(match.index, dest.end)));
    cursor = token.lastIndex = dest.end;
  }
  text += escapeHtml(raw.slice(cursor));
  // A line of delivered files often uses middle dots as separators. Let the
  // layout supply the gaps so a wrap never strands a dot on the next row.
  if (tokens.length >= 2 && tokens.every(t => t.startsWith('<button ') && t.includes('data-resource-inline="false"')) &&
      /^\u0001\d+\u0001(?:\s*(?:[·•]\s*)?\u0001\d+\u0001)+$/.test(text)) {
    return '<span class="md-resources">' + tokens.join('') + '</span>';
  }
  if (allowLinks) {
    text = text.replace(/(^|[\s(（])(https?:\/\/[^\s\u0001<>()（）"']+)/gi, (_m, lead: string, rawUrl: string) => {
      const trimmed = rawUrl.replace(/[.,;:!?，。！？]+$/, '');
      const tail = rawUrl.slice(trimmed.length);
      return `${lead}${stash(`<a href="${trimmed}" target="_blank" rel="noopener noreferrer">${trimmed}</a>`)}${tail}`;
    });
  }

  text = text
    .replace(/~~([^~\n]+)~~/g, '<del>$1</del>')
    .replace(/\*\*([^*\n]+)\*\*/g, '<strong>$1</strong>')
    .replace(/__([^_\n]+)__/g, '<strong>$1</strong>')
    .replace(/(^|[^*])\*([^*\n]+)\*/g, '$1<em>$2</em>')
    .replace(/(^|[^_])_([^_\n]+)_/g, '$1<em>$2</em>');

  return text.replace(new RegExp(`${CODE_TOKEN}(\\d+)${CODE_TOKEN}`, 'g'), (_m, index: string) => {
    return tokens[Number(index)] ?? '';
  });
}

interface ListItem {
  indent: number;
  ordered: boolean;
  text: string;
}

interface ListLevel {
  ordered: boolean;
  indent: number;
  open: boolean;
}

function renderList(items: ListItem[]): string {
  const out: string[] = [];
  const stack: ListLevel[] = [];
  const closeTop = (): void => {
    const top = stack.pop();
    if (!top) return;
    if (top.open) out.push('</li>');
    out.push(top.ordered ? '</ol>' : '</ul>');
  };
  for (const item of items) {
    while (stack.length && item.indent < (stack[stack.length - 1]?.indent ?? 0)) closeTop();
    const top = stack[stack.length - 1];
    if (!top) {
      out.push(item.ordered ? '<ol>' : '<ul>');
      stack.push({ ordered: item.ordered, indent: item.indent, open: false });
    } else if (item.indent > top.indent) {
      // Nested inside the item that is still open on the parent level.
      out.push(item.ordered ? '<ol>' : '<ul>');
      stack.push({ ordered: item.ordered, indent: item.indent, open: false });
    } else {
      if (top.open) {
        out.push('</li>');
        top.open = false;
      }
      if (item.ordered !== top.ordered) {
        closeTop();
        out.push(item.ordered ? '<ol>' : '<ul>');
        stack.push({ ordered: item.ordered, indent: item.indent, open: false });
      }
    }
    let body = item.text;
    let cls = '';
    let checkbox = '';
    const level = stack[stack.length - 1];
    const task = /^\[([ xX])\]\s+(.*)$/.exec(body);
    if (task) {
      const done = (task[1] ?? '').toLowerCase() === 'x';
      cls = ' class="md-task"';
      checkbox = `<span class="md-check">${done ? '☑' : '☐'}</span> `;
      body = task[2] ?? '';
    }
    out.push(`<li${cls}>${checkbox}${renderInline(body)}`);
    if (level) level.open = true;
  }
  while (stack.length) closeTop();
  return out.join('');
}

const LIST_ITEM = /^(\s*)([-*+]|\d{1,9}[.)])\s+(.*)$/;
const HEADING = /^\s{0,3}(#{1,6})\s+(.*)$/;
const FENCE = /^\s{0,3}(`{3,}|~{3,})[ \t]*([\w.+#-]*)[^`\n]*$/;
const RULE = /^\s{0,3}([-*_])(?:\s*\1){2,}\s*$/;
const QUOTE = /^\s{0,3}>\s?(.*)$/;
const TABLE_SEP = /^\s*\|?\s*:?-{2,}:?\s*(\|\s*:?-{2,}:?\s*)+\|?\s*$/;

function splitRow(line: string): string[] {
  let value = line.trim();
  if (value.startsWith('|')) value = value.slice(1);
  if (value.endsWith('|')) value = value.slice(0, -1);
  return value.split('|').map((cell) => cell.trim());
}

function startsBlock(line: string): boolean {
  return (
    FENCE.test(line) ||
    HEADING.test(line) ||
    RULE.test(line) ||
    QUOTE.test(line) ||
    LIST_ITEM.test(line)
  );
}

/**
 * Render Markdown to HTML. `maxChars` caps the work on very long transcripts
 * (the timeline clips huge payloads anyway).
 */
export function renderMarkdown(source: string, maxChars = 20000): string {
  const text = String(source ?? '');
  // Re-paints (live events, filter toggles) reuse the same message text; cache
  // the short ones so a live tail does not re-parse the whole page.
  const cacheable = text.length <= 4000 && maxChars >= text.length;
  if (cacheable) {
    const hit = markdownCache.get(text);
    if (hit !== undefined) return hit;
  }
  const html = renderMarkdownUncached(text, maxChars);
  if (cacheable) {
    if (markdownCache.size >= 500) markdownCache.clear();
    markdownCache.set(text, html);
  }
  return html;
}

const markdownCache = new Map<string, string>();

const HTML_DOCUMENT = /^\s*(?:<!doctype\s+html\b|<html(?:\s|>))/i;

function renderCode(source: string, language: string, complete: boolean): string {
  const html = /^html?$/i.test(language);
  const lang = html ? 'html' : language;
  // Keep the source in one escaped text node. The viewer reads it only when
  // the adjacent button is clicked, never as a URL or live transcript markup.
  const preview = html && complete && source.trim() &&
    (!HTML_DOCUMENT.test(source) || /<\/html\s*>\s*$/i.test(source))
    ? '<button type="button" class="md-resource md-html-preview" data-html-preview="true" data-resource-type="html"><span class="md-resource-kind">HTML</span><span class="md-resource-label">预览网页</span></button>'
    : '';
  return `${preview}<pre class="md-code"${lang ? ` data-lang="${escapeHtml(lang)}"` : ''}><code>${escapeHtml(source)}</code></pre>`;
}

/** Short-lived guest views must not retain a transcript in the shared cache. */
export function renderMarkdownUncached(source: string, maxChars: number): string {
  const clipped = source.length > maxChars;
  const text = (clipped ? `${source.slice(0, maxChars)}\n\n…` : source).replace(/\r\n?/g, '\n');
  if (HTML_DOCUMENT.test(text)) return renderCode(text, 'html', !clipped);
  const lines = text.split('\n');
  const out: string[] = [];
  let i = 0;

  while (i < lines.length) {
    const line = lines[i] ?? '';

    const fence = FENCE.exec(line);
    if (fence) {
      const marker = fence[1] ?? '```';
      const lang = (fence[2] ?? '').trim();
      const body: string[] = [];
      i++;
      const closing = new RegExp(`^\\s{0,3}${marker[0]}{${marker.length},}\\s*$`);
      while (i < lines.length && !closing.test(lines[i] ?? '')) {
        body.push(lines[i] ?? '');
        i++;
      }
      out.push(renderCode(body.join('\n'), lang, i < lines.length && !clipped));
      i++; // closing fence (or end of text)
      continue;
    }

    if (/^\s*$/.test(line)) {
      i++;
      continue;
    }

    const heading = HEADING.exec(line);
    if (heading) {
      const level = Math.min(6, (heading[1] ?? '#').length);
      out.push(`<h${level} class="md-h">${renderInline(heading[2] ?? '')}</h${level}>`);
      i++;
      continue;
    }

    if (RULE.test(line)) {
      out.push('<hr />');
      i++;
      continue;
    }

    if (QUOTE.test(line)) {
      const body: string[] = [];
      while (i < lines.length && QUOTE.test(lines[i] ?? '')) {
        body.push(QUOTE.exec(lines[i] ?? '')?.[1] ?? '');
        i++;
      }
      out.push(`<blockquote>${body.map((row) => renderInline(row)).join('<br />')}</blockquote>`);
      continue;
    }

    // Table: header row with pipes + a separator row with the same cell count.
    if (line.includes('|') && TABLE_SEP.test(lines[i + 1] ?? '')) {
      const header = splitRow(line);
      const width = header.length;
      i += 2;
      const rows: string[][] = [];
      while (i < lines.length && (lines[i] ?? '').includes('|') && !/^\s*$/.test(lines[i] ?? '')) {
        const cells = splitRow(lines[i] ?? '');
        rows.push(cells);
        i++;
      }
      const head = header.map((cell) => `<th>${renderInline(cell)}</th>`).join('');
      const body = rows
        .map((cells) => {
          // A wide header followed by many short rows must not amplify a
          // document into millions of empty DOM cells.
          return `<tr>${cells.slice(0, width).map((cell) => `<td>${renderInline(cell)}</td>`).join('')}</tr>`;
        })
        .join('');
      out.push(`<div class="md-table"><table><thead><tr>${head}</tr></thead><tbody>${body}</tbody></table></div>`);
      continue;
    }

    if (LIST_ITEM.test(line)) {
      const items: ListItem[] = [];
      while (i < lines.length) {
        const current = lines[i] ?? '';
        const item = LIST_ITEM.exec(current);
        if (item) {
          const indent = Math.floor((item[1] ?? '').replace(/\t/g, '  ').length / 2);
          items.push({
            indent,
            ordered: /\d/.test(item[2] ?? ''),
            text: item[3] ?? '',
          });
          i++;
          continue;
        }
        // A wrapped continuation line belongs to the previous item.
        if (/^\s{2,}\S/.test(current) && items.length && !startsBlock(current)) {
          const last = items[items.length - 1];
          if (last) last.text = `${last.text} ${current.trim()}`;
          i++;
          continue;
        }
        break;
      }
      out.push(renderList(items));
      continue;
    }

    // Paragraph: consecutive plain lines, single newlines kept as breaks.
    const paragraph: string[] = [line.trim()];
    i++;
    while (i < lines.length) {
      const next = lines[i] ?? '';
      if (/^\s*$/.test(next) || startsBlock(next)) break;
      paragraph.push(next.trim());
      i++;
    }
    out.push(`<p>${paragraph.map((row) => renderInline(row)).join('<br />')}</p>`);
  }

  return out.join('');
}
