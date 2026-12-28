import type { OpMap } from '@aiomne/protocol';
import type { AiExplorerHost } from './ai-explorer.js';
import type { GuestClient, GuestFile, GuestFileData } from './link-client.js';
import { resolveResourcePath, resourceType } from './md.js';

const MiB = 1024 * 1024;
// Both the file and the encrypted envelope use base64. Stay below a 1 MiB frame.
const CHUNK = 384 * 1024;
export const DOWNLOAD_LIMIT = 64 * MiB;
export const PREVIEW_LIMIT = {
  image: 16 * MiB, html: 12 * MiB, markdown: 2 * MiB, text: 2 * MiB,
  pdf: 24 * MiB, docx: 16 * MiB, xlsx: 16 * MiB, pptx: 16 * MiB, file: 0,
};
export const INLINE_LIMIT = 4 * MiB;
type Stat = OpMap['fs.stat']['data'];

const types: Record<string, string> = {
  jpg: 'image/jpeg', jpeg: 'image/jpeg', jfif: 'image/jpeg', png: 'image/png', webp: 'image/webp', bmp: 'image/bmp',
  avif: 'image/avif', ico: 'image/x-icon', gif: 'image/gif', svg: 'image/svg+xml', pdf: 'application/pdf',
  docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  pptx: 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
};
function extension(path: string): string {
  return path.slice(path.lastIndexOf('.') + 1).toLowerCase();
}

function fileBlob(parts: BlobPart[], name: string): Blob {
  const ext = extension(name);
  const type = Object.hasOwn(types, ext) ? types[ext]! : 'application/octet-stream';
  return new Blob(parts, { type });
}

// Only auto-fetch explicit raster images within this conversation's project.
// Hidden paths, drive roots, and other locations always require a click.
export function canInline(path: string, cwd?: string): boolean {
  if (!cwd || resourceType(path) !== 'image' || !/^(png|jpe?g|webp|avif|gif|bmp|ico)$/.test(extension(path))) return false;
  const root = resolveResourcePath('.', cwd);
  if (!root) return false;
  const win = /^[A-Za-z]:\\/.test(root);
  const prefix = root.replace(/[\\/]+$/, '') + (win ? '\\' : '/');
  if (prefix === '/' || /^[A-Za-z]:\\$/.test(prefix)) return false;
  if (!(win ? path.toLowerCase().startsWith(prefix.toLowerCase()) : path.startsWith(prefix))) return false;
  return !/(^|[\\/])\./.test(path.slice(prefix.length));
}

export function formatSize(size: number): string {
  return size >= MiB ? `${(size / MiB).toFixed(1)} MB` : size >= 1024 ? `${Math.ceil(size / 1024)} KB` : `${size} B`;
}

export class ResourceError extends Error {}
export function resourceMessage(e: unknown): string {
  if (e instanceof ResourceError) return e.message;
  if (/ENOENT|not found/i.test(String(e))) return '找不到文件，可能已移动或删除';
  if (/EACCES|EPERM|denied|forbidden/i.test(String(e))) return '没有权限读取此文件';
  if (/timeout|timed out/i.test(String(e))) return '读取超时，请检查设备连接';
  return '无法读取文件，请检查设备连接和文件权限';
}

export type PreparedFile = {
  size: number;
  read(progress: (bytes: number) => void): Promise<Blob>;
};

export function validGuestFile(file: GuestFile): boolean {
  return !!file && typeof file.href === 'string' && !!file.href &&
    typeof file.ref === 'string' && /^[A-Za-z0-9_-]{22}$/.test(file.ref) &&
    typeof file.name === 'string' && !!file.name.trim() && !/^\.{1,2}$/.test(file.name) &&
    !/[\\/:\u0000-\u001f\u007f\u202a-\u202e\u2066-\u2069]/.test(file.name);
}

/** Only a capability from the current message can reach the guest transport.
 * There is no machine ID, filesystem operation, resolved path or thumbnail cache. */
export async function prepareGuestFile(
  client: Pick<GuestClient, 'file'>, file: GuestFile, signal: AbortSignal, current: () => boolean,
): Promise<PreparedFile> {
  const unavailable = '此文件未授权分享或已不可用，请联系分享者';
  const changed = '文件已更新，请重新打开';
  if (!validGuestFile(file)) throw new ResourceError(unavailable);
  const { ref, name } = file;
  const check = () => {
    signal.throwIfAborted();
    if (!current()) throw new ResourceError('分享已失效或连接已断开');
  };
  const request = async (offset: number, len: number, version?: string): Promise<GuestFileData> => {
    check();
    let part: GuestFileData;
    try {
      part = await client.file(ref, offset, len, version);
    } catch (error) {
      check();
      switch ((error as { code?: string })?.code) {
        case 'unavailable': throw new ResourceError(unavailable);
        case 'changed': throw new ResourceError(changed);
        case 'tooLarge': throw new ResourceError('文件超过 64 MB，请联系分享者');
        default: throw new ResourceError('读取分享文件失败，请检查网络后重试');
      }
    }
    check();
    if (!part || part.ref !== ref || part.name !== name || part.offset !== offset ||
        !Number.isSafeInteger(part.size) || part.size < 0 || !Number.isFinite(part.mtimeMs) ||
        typeof part.version !== 'string' || !/^[A-Za-z0-9_-]{43}$/.test(part.version) ||
        typeof part.data !== 'string' || part.data.length !== 4 * Math.ceil(len / 3)) {
      throw new ResourceError('分享文件信息不一致或内容不完整，请重试');
    }
    return part;
  };
  const info = await request(0, 0);
  if (info.size > DOWNLOAD_LIMIT) throw new ResourceError('文件超过 64 MB，请联系分享者');
  return {
    size: info.size,
    async read(progress) {
      check();
      // Keep at most two chunks in flight, leaving room for the chat poll and
      // any send. Assemble by offset, including when responses arrive reversed.
      const parts: BlobPart[] = [];
      let next = 0, done = 0, failed = false;
      const worker = async () => {
        try {
          while (!failed && next < info.size) {
            const offset = next;
            const len = Math.min(CHUNK, info.size - offset);
            next += len;
            const part = await request(offset, len, info.version);
            if (failed) return;
            if (part.version !== info.version || part.size !== info.size || part.mtimeMs !== info.mtimeMs) {
              throw new ResourceError(changed);
            }
            const binary = atob(part.data);
            if (binary.length !== len) throw new ResourceError('文件内容不完整，请重试');
            const bytes = new Uint8Array(len);
            for (let i = 0; i < len; i++) bytes[i] = binary.charCodeAt(i);
            parts[offset / CHUNK] = bytes;
            done += len;
            progress(done);
          }
        } catch (e) {
          failed = true;
          throw e;
        }
      };
      await Promise.all([worker(), worker()]);
      check();
      return fileBlob(parts, name);
    },
  };
}

/** A reader is scoped to one session on one machine. Never fall back to a different peer. */
export class ResourceFiles {
  private readonly cache = new Map<string, { blob: Blob; mtime: number; checked: number }>();
  private cachedBytes = 0;

  constructor(private host: AiExplorerHost, private machine: string) {}

  private check(signal: AbortSignal): void {
    signal.throwIfAborted();
    if (!this.machine || this.machine !== this.host.selectedAgentId() || this.host.agent()?.id !== this.machine) {
      throw new ResourceError('当前会话的设备未连接');
    }
    if (!this.host.hasCap('fs.read')) throw new ResourceError('设备未开启文件读取权限');
  }

  private async call<K extends 'fs.stat' | 'fs.read'>(op: K, args: OpMap[K]['args'], signal: AbortSignal): Promise<OpMap[K]['data']> {
    this.check(signal);
    const data = this.host.callAgent
      ? await this.host.callAgent<OpMap[K]['data']>(this.machine, op, args, 20000)
      : await this.host.call<OpMap[K]['data']>(op, args, 20000);
    this.check(signal);
    if (data.path !== args.path) throw new ResourceError('设备返回的文件路径不一致');
    return data;
  }

  async stat(path: string, signal: AbortSignal): Promise<Stat> {
    const info = await this.call('fs.stat', { path }, signal);
    if (!info.isFile || info.isDir) throw new ResourceError('此链接没有指向普通文件');
    if (!Number.isSafeInteger(info.size) || info.size < 0) throw new ResourceError('无法确定文件大小');
    return info;
  }

  /** Live events rebuild visible rows. Coalesce revalidation of identical
   * thumbnails during a burst, but always stat a file when opened explicitly. */
  async thumbnail(path: string, signal: AbortSignal): Promise<Blob | undefined> {
    this.check(signal);
    const cached = this.cache.get(path);
    if (cached && Date.now() - cached.checked < 30000) return cached.blob;
    const info = await this.stat(path, signal);
    if (info.size > INLINE_LIMIT) return;
    return this.read(info, INLINE_LIMIT, signal);
  }

  async read(info: Stat, limit: number, signal: AbortSignal, progress?: (bytes: number) => void): Promise<Blob> {
    this.check(signal);
    const { path, size, mtimeMs } = info;
    if (size > Math.min(limit, DOWNLOAD_LIMIT)) throw new ResourceError('文件过大');
    const cached = this.cache.get(path);
    if (cached && cached.blob.size === size && cached.mtime === mtimeMs) {
      cached.checked = Date.now();
      this.cache.delete(path);
      this.cache.set(path, cached);
      return cached.blob;
    }
    const parts: BlobPart[] = [];
    let offset = 0;
    while (offset < size) {
      const len = Math.min(CHUNK, size - offset);
      const chunk = await this.call('fs.read', { path, offset, len }, signal);
      if (chunk.size !== size || !chunk.data || chunk.data.length > 4 * Math.ceil(len / 3)) {
        throw new ResourceError('文件大小已变化或内容不完整，请重试');
      }
      const binary = atob(chunk.data);
      if (!binary.length || binary.length > len || chunk.eof !== (offset + binary.length === size)) {
        throw new ResourceError('文件内容不完整，请重试');
      }
      const bytes = new Uint8Array(binary.length);
      for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
      parts.push(bytes);
      offset += binary.length;
      progress?.(offset);
    }
    if (size > CHUNK && (await this.stat(path, signal)).mtimeMs !== mtimeMs) {
      throw new ResourceError('读取期间文件已更新，请重试');
    }
    const blob = fileBlob(parts, path);
    if (blob.type.startsWith('image/') && size <= INLINE_LIMIT && Number.isFinite(mtimeMs)) {
      this.drop(path);
      this.cache.set(path, { blob, mtime: mtimeMs, checked: Date.now() });
      this.cachedBytes += size;
      while (this.cache.size > 12 || this.cachedBytes > 16 * MiB) this.drop(this.cache.keys().next().value!);
    }
    return blob;
  }

  private drop(path: string): void {
    this.cachedBytes -= this.cache.get(path)?.blob.size ?? 0;
    this.cache.delete(path);
  }
}
