import type { OfficePackage } from './office-package.js';
import './office-extra.css';

function tag<K extends keyof HTMLElementTagNameMap>(name: K, text = ''): HTMLElementTagNameMap[K] {
  const el = document.createElement(name);
  el.textContent = text;
  return el;
}

// A slide has both a numeric id and a namespaced relationship id.
function rel(el: Element, name = 'id'): string {
  return Array.from(el.attributes).find(a => a.localName === name && a.namespaceURI?.endsWith('/relationships'))?.value ?? '';
}

function xmlPart(pkg: OfficePackage, file: string, root: string): Element {
  const el = pkg.xml(file)?.documentElement;
  if (el?.localName !== root) throw new Error('文件结构不完整');
  return el;
}

function cellValue(cell: Element, strings: HTMLCollectionOf<Element> | undefined): string {
  const type = cell.getAttribute('t');
  const value = cell.getElementsByTagNameNS('*', 'v')[0]?.textContent;
  if (type === 'inlineStr') return cell.getElementsByTagNameNS('*', 'is')[0]?.textContent ?? '';
  // Only use saved results. Never evaluate formulas or follow workbook links.
  if (!value) return cell.getElementsByTagNameNS('*', 'f').length ? '（未保存结果）' : '';
  if (type === 's') return strings?.[Number(value)]?.textContent ?? '';
  if (type === 'b') return value === '1' ? 'TRUE' : 'FALSE';
  return value;
}

function sheetTable(xml: Element, strings: HTMLCollectionOf<Element> | undefined): HTMLElement {
  const data = xml.getElementsByTagNameNS('*', 'sheetData')[0];
  if (!data) throw new Error('未找到工作表数据');
  const columns = new Set<string>();
  const rows: { label: string; cells: Map<string, string> }[] = [];
  let clipped = false;
  let remaining = 500_000;
  let rowIndex = 0;
  // Avoid allocating a rectangular matrix from potentially sparse coordinates.
  for (const row of data.children) {
    if (row.localName !== 'row') continue;
    rowIndex = Number(row.getAttribute('r')) || rowIndex + 1;
    if (/^(1|true)$/.test(row.getAttribute('hidden') ?? '')) continue;
    if (rows.length === 500 || remaining <= 0) { clipped = true; break; }
    const cells = new Map<string, string>();
    let index = 0;
    for (const cell of row.children) {
      if (cell.localName !== 'c') continue;
      if (++index > 64 || remaining <= 0) { clipped = true; break; }
      // Compact producers sometimes omit cell addresses.
      let key = /^([A-Z]{1,3})\d+$/.exec(cell.getAttribute('r') ?? '')?.[1] ?? '';
      if (!key) {
        for (let i = index; i > 0; i = Math.floor((i - 1) / 26)) key = String.fromCharCode(65 + (i - 1) % 26) + key;
      }
      const value = cellValue(cell, strings);
      if (!value) continue;
      if (!columns.has(key) && columns.size === 64) { clipped = true; continue; }
      const visible = value.slice(0, Math.min(4096, remaining));
      if (visible.length < value.length) clipped = true;
      remaining -= visible.length;
      columns.add(key);
      cells.set(key, visible.length < value.length ? visible + '…' : visible);
    }
    if (cells.size) rows.push({ label: String(rowIndex), cells });
  }

  const box = tag('div');
  if (clipped) box.append(tag('small', '内容较多，已截取部分数据。下载可查看完整表格。'));
  if (!rows.length) { box.append(tag('p', '此工作表没有可显示的数据')); return box; }
  const keys = [...columns].sort((a, b) => a.length - b.length || a.localeCompare(b));
  const table = tag('table');
  const header = table.createTHead().insertRow();
  header.append(tag('th', '＃'), ...keys.map(key => tag('th', key)));
  const body = table.createTBody();
  for (const { label, cells } of rows) {
    const row = body.insertRow();
    row.append(tag('th', label), ...keys.map(key => tag('td', cells.get(key))));
  }
  const scroll = tag('div');
  scroll.className = 'office-grid';
  scroll.tabIndex = 0;
  scroll.append(table);
  box.append(scroll);
  return box;
}

export function renderSheets(pkg: OfficePackage): HTMLElement {
  const src = 'xl/workbook.xml';
  const book = xmlPart(pkg, src, 'workbook');
  const strings = pkg.xml('xl/sharedStrings.xml')?.getElementsByTagNameNS('*', 'si');
  const root = tag('div');
  root.className = 'office-sheets';
  const select = tag('select');
  select.setAttribute('aria-label', '工作表');
  const paths: string[] = [];
  for (const sheet of book.getElementsByTagNameNS('*', 'sheet')) {
    if (sheet.hasAttribute('state') && sheet.getAttribute('state') !== 'visible') continue;
    const target = pkg.related(src, rel(sheet));
    if (!target?.startsWith('xl/worksheets/')) continue;
    paths.push(target);
    select.append(tag('option', sheet.getAttribute('name') || '工作表 ' + paths.length));
    if (paths.length === 100) break;
  }
  if (!paths.length) throw new Error('未找到可见的工作表');
  const pane = tag('div');
  const open = () => pane.replaceChildren(sheetTable(xmlPart(pkg, paths[select.selectedIndex]!, 'worksheet'), strings));
  open();
  select.onchange = () => {
    try { open(); } catch { pane.textContent = '此工作表无法预览，请下载后查看'; }
  };
  const limit = paths.length === 100 ? '最多预览 100 张工作表。' : '';
  root.append(select, tag('small', limit + '显示原始值和已保存的公式结果'), pane);
  return root;
}

export function renderSlides(pkg: OfficePackage): HTMLElement {
  const src = 'ppt/presentation.xml';
  const ids = xmlPart(pkg, src, 'presentation').getElementsByTagNameNS('*', 'sldId');
  if (!ids.length) throw new Error('未找到幻灯片');
  const root = tag('div');
  root.className = 'office-slides';
  root.append(tag('small', '内容预览 · 仅展示文字和内嵌图片'));
  let pages = 0;
  let paragraphs = 0;
  let images = 0;
  let remaining = 500_000;
  for (const id of ids) {
    if (pages >= 80 || paragraphs >= 2000 || images >= 64 || remaining <= 0) break;
    const file = pkg.related(src, rel(id));
    if (!file?.startsWith('ppt/slides/')) throw new Error('缺少幻灯片内容');
    const slide = xmlPart(pkg, file, 'sld');
    const page = tag('section');
    page.append(tag('small', '第 ' + (++pages) + ' / ' + ids.length + ' 页'));
    for (const item of slide.getElementsByTagNameNS('*', '*')) {
      if (item.localName === 'p') {
        const text = item.textContent?.trim();
        if (!text) continue;
        page.append(tag('p', text.slice(0, remaining)));
        remaining -= text.length;
        if (++paragraphs >= 2000 || remaining <= 0) break;
      } else if (item.localName === 'blip') {
        const embed = rel(item, 'embed');
        if (!embed) continue;
        const image = pkg.image(file, embed);
        if (image) page.append(image);
        if (++images >= 64) break;
      }
    }
    if (page.childElementCount === 1) page.append(tag('p', '此页没有可预览的内容'));
    root.append(page);
  }
  if (pages < ids.length || remaining <= 0 || paragraphs >= 2000 || images >= 64) {
    root.append(tag('small', '已截取部分内容，下载可查看完整演示文稿。'));
  }
  return root;
}
