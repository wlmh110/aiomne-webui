import type { OfficePackage } from './office-package.js';
import './office-word.css';

const PART = 'word/document.xml';
type Source = Element | undefined;

// Prefixes vary between producers, and Strict OOXML uses different namespace URIs.
function attr(node: Source, name: string): string {
  if (node) for (const item of node.attributes) if (item.localName === name) return item.value;
  return '';
}

function child(node: Source, name: string): Source {
  if (node) for (const item of node.children) if (item.localName === name) return item;
}

function val(node: Source, name: string): string {
  return attr(child(node, name), 'val');
}

function on(node: Source, name: string): boolean {
  const prop = child(node, name);
  return !!prop && !/^(0|off|false|none)$/i.test(attr(prop, 'val'));
}

function color(value: string): string {
  return /^[a-f\d]{6}$/i.test(value) ? '#' + value : '';
}

function format(target: HTMLElement, props: Source): void {
  if (!props) return;
  const { style } = target;
  if (on(props, 'b') || on(props, 'bCs')) style.fontWeight = 'bold';
  if (on(props, 'i') || on(props, 'iCs')) style.fontStyle = 'italic';
  const lines = [on(props, 'u') && 'underline', on(props, 'strike') && 'line-through'].filter(Boolean);
  if (lines.length) style.textDecorationLine = lines.join(' ');
  const size = Number(val(props, 'sz'));
  if (size > 0) style.fontSize = Math.min(2, Math.max(.85, size / 24)) + 'rem';
  const align = val(props, 'vertAlign');
  if (align === 'superscript' || align === 'subscript') {
    style.verticalAlign = align === 'superscript' ? 'super' : 'sub';
    style.fontSize = '.8em';
  }
  const fg = color(val(props, 'color'));
  if (fg) style.color = fg;
  const fill = color(attr(child(props, 'shd'), 'fill'));
  if (fill) style.backgroundColor = fill;
  if (on(props, 'highlight')) style.backgroundColor = '#fff1a6';
}

/** Reflow the document body for reading. Only copy literal text, safe formatting
 * and embedded pictures. Word fields, links and external objects stay inert. */
export function renderWord(pkg: OfficePackage): HTMLElement {
  const doc = pkg.xml(PART)?.documentElement;
  const body = child(doc, 'body');
  if (!body || doc?.localName !== 'document') throw new Error('未找到 Word 文档正文');
  const root = document.createElement('article');
  root.className = 'office-word';
  const styles = new Map<string, Element>();
  const levels = new Map<string, Element>();
  const listIds = new Map<string, string>();
  const counters = new Map<string, number>();
  let remaining = 60000;
  let pictures = 0;
  let characters = 0;
  const check = (depth: number) => {
    if (--remaining < 0 || depth > 24 || pictures > 120 || characters > 2_000_000) {
      throw new Error('Word 文档内容过多，请下载后查看');
    }
  };
  for (const entry of pkg.xml('word/styles.xml')?.documentElement.children ?? []) {
    check(0);
    if (entry.localName !== 'style') continue;
    // The same style can be consulted thousands of times while laying out runs.
    if (entry.childElementCount > 128 || (child(entry, 'rPr')?.childElementCount ?? 0) > 128 ||
        (child(entry, 'pPr')?.childElementCount ?? 0) > 128) continue;
    styles.set(attr(entry, 'styleId'), entry);
  }
  for (const entry of pkg.xml('word/numbering.xml')?.documentElement.children ?? []) {
    check(0);
    if (entry.localName === 'num') listIds.set(attr(entry, 'numId'), val(entry, 'abstractNumId'));
    if (entry.localName !== 'abstractNum') continue;
    const id = attr(entry, 'abstractNumId');
    for (const level of entry.children) {
      check(0);
      if (level.localName === 'lvl' && level.childElementCount <= 128) levels.set(id + ':' + attr(level, 'ilvl'), level);
    }
  }

  function picture(node: Element, parent: HTMLElement): void {
    pictures++;
    check(0);
    const first = (tag: string) => node.getElementsByTagNameNS('*', tag)[0];
    const id = attr(first('blip'), 'embed') || attr(first('imagedata'), 'id');
    const image = id && pkg.image(PART, id);
    if (!image) {
      const note = document.createElement('span');
      note.className = 'office-word-missing';
      note.textContent = '［图片未嵌入或格式不支持］';
      parent.append(note);
      return;
    }
    image.alt = attr(first('docPr'), 'descr') || '文档插图';
    const width = Number(attr(first('extent'), 'cx')) / 9525;
    if (width > 0 && width < 5000) image.width = Math.round(width);
    parent.append(image);
  }

  function inline(node: Element, target: HTMLElement, depth: number): void {
    check(depth);
    for (const item of node.children) {
      check(depth);
      switch (item.localName) {
        case 't': {
          const text = item.textContent || '';
          characters += text.length;
          target.append(document.createTextNode(text));
          break;
        }
        case 'tab': target.append('\t'); break;
        case 'br': case 'cr': target.append(document.createElement('br')); break;
        case 'noBreakHyphen': target.append('‑'); break;
        case 'softHyphen': target.append('\u00ad'); break;
        case 'drawing': case 'pict': picture(item, target); break;
        case 'r': {
          const props = child(item, 'rPr');
          if (on(props, 'vanish')) break;
          const span = document.createElement('span');
          format(span, child(styles.get(val(props, 'rStyle')), 'rPr'));
          format(span, props);
          inline(item, span, depth + 1);
          if (span.hasChildNodes()) target.append(span);
          break;
        }
        case 'AlternateContent': {
          const choice = child(item, 'Choice') ?? child(item, 'Fallback');
          if (choice) inline(choice, target, depth + 1);
          break;
        }
        case 'hyperlink': case 'fldSimple': case 'smartTag': case 'ins': case 'moveTo':
        case 'sdt': case 'sdtContent': case 'customXml': case 'oMath': case 'oMathPara':
          inline(item, target, depth + 1);
      }
    }
  }

  function table(node: Element, depth: number): HTMLElement {
    const wrap = document.createElement('div');
    wrap.className = 'office-word-table';
    const grid = document.createElement('table');
    const tbody = grid.createTBody();
    wrap.append(grid);
    let columns = 0;
    const merges = new Map<number, HTMLTableCellElement>();
    for (const row of node.children) {
      if (row.localName !== 'tr') continue;
      check(depth);
      const tr = document.createElement('tr');
      tbody.append(tr);
      const header = on(child(row, 'trPr'), 'tblHeader');
      let column = 0;
      for (const cell of row.children) {
        if (cell.localName !== 'tc') continue;
        const props = child(cell, 'tcPr');
        const span = Math.min(64, Math.max(1, parseInt(val(props, 'gridSpan'), 10) || 1));
        const merge = child(props, 'vMerge');
        const previous = merges.get(column);
        if (merge && attr(merge, 'val') !== 'restart' && previous) {
          previous.rowSpan++;
        } else {
          const td = document.createElement(header ? 'th' : 'td');
          if (merge) merges.set(column, td);
          else merges.delete(column);
          td.colSpan = span;
          td.style.backgroundColor = color(attr(child(props, 'shd'), 'fill'));
          blocks(cell, td, depth + 1);
          tr.append(td);
        }
        column += span;
        if (column > 128) throw new Error('Word 表格列数过多，请下载后查看');
      }
      columns = Math.max(columns, column);
    }
    grid.style.minWidth = columns * 5 + 'em';
    return wrap;
  }

  function blocks(node: Element, target: HTMLElement, depth: number): void {
    check(depth);
    let list: HTMLElement | undefined;
    let listKey = '';
    for (const item of node.children) {
      check(depth);
      if (item.localName !== 'p') {
        list = undefined;
        if (item.localName === 'tbl') target.append(table(item, depth + 1));
        if (['sdt', 'sdtContent', 'customXml', 'ins', 'moveTo'].includes(item.localName)) blocks(item, target, depth + 1);
        continue;
      }
      const props = child(item, 'pPr');
      const styleId = val(props, 'pStyle');
      const style = styles.get(styleId);
      const defaults = child(style, 'pPr');
      const name = val(style, 'name') || styleId;
      const outline = val(props, 'outlineLvl') || val(defaults, 'outlineLvl');
      const heading = /^(?:heading|标题)\s*([1-9])$/i.exec(name);
      const level = /^[0-8]$/.test(outline) ? Number(outline) + 1 : Number(heading?.[1]);
      const tag = /^(title|标题)$/i.test(name) ? 'h1' : level ? 'h' + Math.min(6, level) : 'p';
      const p = document.createElement(tag);
      const alignment = val(props, 'jc') || val(defaults, 'jc');
      if (['left', 'center', 'right', 'start', 'end'].includes(alignment)) p.style.textAlign = alignment;
      if (alignment === 'both') p.style.textAlign = 'justify';
      format(p, child(style, 'rPr'));
      inline(item, p, depth + 1);
      if (!p.hasChildNodes()) p.append(document.createElement('br'));
      const numbering = child(props, 'numPr') ?? child(defaults, 'numPr');
      const id = val(numbering, 'numId');
      if (!id || id === '0') {
        list = undefined;
        target.append(p);
        continue;
      }
      const index = val(numbering, 'ilvl');
      const indent = /^[0-8]$/.test(index) ? Number(index) : 0;
      const key = id + ':' + indent;
      if (!list || listKey !== key) {
        const level = levels.get(listIds.get(id) + ':' + indent);
        const kind = val(level, 'numFmt');
        list = document.createElement(kind === 'bullet' || /bullet|项目符号/i.test(name) ? 'ul' : 'ol');
        if (list instanceof HTMLOListElement) {
          const start = counters.get(key) ?? Number(val(level, 'start'));
          if (start > 1 && start < 100000) list.start = start;
          const types: Record<string, string> = { lowerLetter: 'a', upperLetter: 'A', lowerRoman: 'i', upperRoman: 'I' };
          if (Object.hasOwn(types, kind)) list.type = types[kind]!;
        }
        list.style.marginInlineStart = Math.min(indent, 4) * 1.1 + 'em';
        listKey = key;
        target.append(list);
      }
      const li = document.createElement('li');
      li.append(p);
      list.append(li);
      if (list instanceof HTMLOListElement) counters.set(key, list.start + list.childElementCount);
      for (let deeper = indent + 1; deeper <= 8; deeper++) counters.delete(id + ':' + deeper);
    }
  }
  blocks(body, root, 0);
  check(0);
  if (!root.hasChildNodes()) throw new Error('文档中没有可预览的正文');
  return root;
}
