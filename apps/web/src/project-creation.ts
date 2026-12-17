import { normalizeProjectCwd } from '@aiomne/protocol';

/** Old agents ignore unknown ai.new fields and would silently use their own cwd. */
export function supportsProjectCreation(machine?: { caps?: unknown } | null): boolean {
  const caps = machine?.caps as Record<string, unknown> | undefined;
  return caps?.['ai.createProject'] === 1;
}

function absolute(path: string, os?: string): boolean {
  if (!path || path.length > 4096 || path.includes('\0')) return false;
  const windows = /^(?:[a-z]:[\\/]|[\\/]{2}[^\\/]+[\\/][^\\/]+)/i.test(path);
  return os === 'win32' ? windows : path.startsWith('/') || (!os && windows);
}

export type CreationLocation =
  | { mode: 'project'; name: string; parent: string }
  | { mode: 'existing'; cwd: string };

/** Paths belong to the selected computer, regardless of the browser platform. */
export function creationArgs(input: CreationLocation, machine: { os?: string; caps?: unknown } | null) {
  if (input.mode === 'existing') {
    const cwd = input.cwd.trim();
    if (!absolute(cwd, machine?.os)) return { error: '请填写目标电脑上已有目录的绝对路径。' };
    return { cwd };
  }
  if (!supportsProjectCreation(machine)) return { error: '这台电脑暂不支持新建项目，请选择已有目录。' };
  const name = input.name.trim();
  const parent = input.parent.trim();
  if (!name) return { error: '请填写项目名称。' };
  if (name.length > 255 || /^\.\.?$|[\\/\x00-\x1f]/.test(name) || (machine?.os === 'win32' &&
      (/[<>:"|?*]|\.$/.test(name) || /^(con|prn|aux|nul|conin\$|conout\$|(?:com|lpt)[0-9¹²³]) *(?:\.|$)/i.test(name)))) {
    return { error: '请使用单个文件夹名称，不要包含路径或特殊字符。' };
  }
  if (parent && !absolute(parent, machine?.os)) return { error: '请填写父目录的绝对路径，或留空使用默认目录。' };
  return { createProject: { name, ...(parent ? { parent } : {}) } };
}

export function previewProjectPath(parent: string, name: string): string {
  if (!parent.trim()) return '';
  const root = normalizeProjectCwd(parent.trim()).cwd;
  const separator = root.startsWith('/') ? '/' : '\\';
  return root + (root.endsWith(separator) ? '' : separator) + name.trim();
}
