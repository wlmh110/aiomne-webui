import { unzipSync } from 'fflate';
import { ResourceError } from './resource-files.js';

const MiB = 1024 * 1024;
const large = () => new ResourceError('文档内容过大或过于复杂，请下载原文件查看');

// Only extract parts the read-only renderers consume. Never interpret macros,
// embedded objects, external relationships, HTML or stylesheet instructions.
export class OfficePackage {
  private readonly parts: Record<string, Uint8Array>;
  private readonly relations = new Map<string, Map<string, string>>();
  private readonly images = new Map<string, string>();
  private readonly measured = new Set<string>();
  private nodes = 0;

  constructor(bytes: Uint8Array, private signal: AbortSignal) {
    let total = 0;
    let entries = 0;
    const seen = new Set<string>();
    this.parts = unzipSync(bytes, {
      filter: ({ name, originalSize }) => {
        if (++entries > 4096) throw large();
        if (!/^(?:word|ppt|xl)\/(?:[\w.-]+\/)*[^/\\:?#]+\.(?:xml|rels|png|jpe?g|gif|webp)$/i.test(name)) return false;
        if (name.includes('../') || seen.has(name)) throw new Error('Invalid document path');
        seen.add(name);
        total += originalSize;
        if (total > 40 * MiB || originalSize > 12 * MiB) throw large();
        return true;
      },
    });
    signal.addEventListener('abort', () => {
      for (const url of this.images.values()) URL.revokeObjectURL(url);
      this.images.clear();
    }, { once: true });
  }

  xml(path: string): XMLDocument | undefined {
    this.signal.throwIfAborted();
    const data = this.parts[path];
    if (!data || !/\.(xml|rels)$/.test(path)) return;
    const source = new TextDecoder().decode(data);
    if (/<!DOCTYPE|<!ENTITY|<\?xml-stylesheet/i.test(source)) throw new Error('Unexpected XML instructions');
    // Bound DOM allocations before parsing even a very highly compressed XML part.
    if (!this.measured.has(path)) {
      let i = -1, count = 0;
      while ((i = source.indexOf('<', i + 1)) >= 0) {
        if (source[i + 1] !== '/' && this.nodes + ++count > 180000) throw large();
      }
      this.nodes += count;
      this.measured.add(path);
    }
    const xml = new DOMParser().parseFromString(source, 'application/xml');
    if (xml.getElementsByTagName('parsererror').length) throw new Error('Malformed document');
    return xml;
  }

  related(path: string, id: string): string | undefined {
    if (!id) return;
    let links = this.relations.get(path);
    if (!links) {
      links = new Map();
      const folder = path.slice(0, path.lastIndexOf('/') + 1);
      const data = this.xml(folder + '_rels/' + path.slice(folder.length) + '.rels');
      if (data) for (const item of data.getElementsByTagNameNS('*', 'Relationship')) {
        const target = item.getAttribute('Target');
        const key = item.getAttribute('Id');
        if (!target || !key || (item.getAttribute('TargetMode') || 'Internal') !== 'Internal') continue;
        if (/[:\\?#]|^\/\//.test(target)) continue;
        // URL is only used to normalize relative ZIP paths, never for network I/O.
        try {
          const file = decodeURIComponent(new URL(target, 'https://local.invalid/' + folder).pathname.slice(1));
          if (Object.hasOwn(this.parts, file)) links.set(key, file);
        } catch { /* ignore invalid relationships */ }
      }
      this.relations.set(path, links);
    }
    return links.get(id);
  }

  image(path: string, id: string): HTMLImageElement | undefined {
    const file = this.related(path, id);
    if (!file || !/^(word|ppt|xl)\/media\//.test(file)) return;
    const data = this.parts[file]!;
    let url = this.images.get(file);
    if (!url) {
      if (this.images.size >= 80) return;
      const header = String.fromCharCode(...data.subarray(0, 12));
      const format = header.startsWith('\x89PNG\r\n\x1a\n') ? 'png' : header.startsWith('\xff\xd8\xff') ? 'jpeg'
        : /^GIF8[79]a/.test(header) ? 'gif' : /^RIFF....WEBP$/s.test(header) ? 'webp' : undefined;
      if (!format) return;
      url = URL.createObjectURL(new Blob([new Uint8Array(data)], { type: 'image/' + format }));
      this.images.set(file, url);
    }
    const image = new Image();
    image.alt = '文档插图';
    image.loading = this.images.size <= 3 ? 'eager' : 'lazy';
    image.decoding = 'async';
    image.src = url;
    return image;
  }
}
