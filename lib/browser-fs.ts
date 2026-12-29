import { ToolCallRecord, ToolCallResult } from './protocol';

export interface BrowserDirectoryHandleLike {
  kind: 'directory';
  name: string;
  entries: () => AsyncIterable<[string, BrowserEntryHandleLike]>;
  getDirectoryHandle: (name: string, opts?: { create?: boolean }) => Promise<BrowserDirectoryHandleLike>;
  getFileHandle: (name: string, opts?: { create?: boolean }) => Promise<BrowserFileHandleLike>;
  removeEntry: (name: string, opts?: { recursive?: boolean }) => Promise<void>;
}

export interface BrowserFileHandleLike {
  kind: 'file';
  name: string;
  getFile: () => Promise<File>;
  createWritable: () => Promise<{
    write: (data: string) => Promise<void>;
    close: () => Promise<void>;
  }>;
}

export type BrowserEntryHandleLike = BrowserDirectoryHandleLike | BrowserFileHandleLike;

const IGNORED_DIRS = new Set(['node_modules', '.git', '.next', 'dist', 'build', '.turbo']);

export function isFileSystemAccessSupported(): boolean {
  return typeof window !== 'undefined' && typeof (window as unknown as { showDirectoryPicker?: unknown }).showDirectoryPicker === 'function';
}

export async function pickLocalDirectory(): Promise<BrowserDirectoryHandleLike> {
  const picker = (window as unknown as {
    showDirectoryPicker: (opts?: { mode?: 'read' | 'readwrite' }) => Promise<BrowserDirectoryHandleLike>;
  }).showDirectoryPicker;
  return await picker({ mode: 'readwrite' });
}

function splitCleanPath(rawPath: string): string[] {
  const normalized = rawPath.replace(/\\/g, '/').replace(/^\/+/, '');
  const parts = normalized.split('/').filter((segment) => segment.length > 0 && segment !== '.');
  for (const part of parts) {
    if (part === '..') {
      throw new Error('Parent path traversal ("..") is blocked in browser workspace mode.');
    }
  }
  return parts;
}

async function resolveDirectory(
  root: BrowserDirectoryHandleLike,
  rawPath: string,
  create = false
): Promise<BrowserDirectoryHandleLike> {
  let current = root;
  for (const segment of splitCleanPath(rawPath)) {
    current = await current.getDirectoryHandle(segment, { create });
  }
  return current;
}

async function resolveParentAndName(
  root: BrowserDirectoryHandleLike,
  rawPath: string,
  createDirs = false
): Promise<{ parent: BrowserDirectoryHandleLike; name: string }> {
  const parts = splitCleanPath(rawPath);
  if (parts.length === 0) {
    throw new Error('A valid file path is required.');
  }
  const name = parts.pop()!;
  let parent = root;
  for (const segment of parts) {
    parent = await parent.getDirectoryHandle(segment, { create: createDirs });
  }
  return { parent, name };
}

export async function listBrowserDir(
  root: BrowserDirectoryHandleLike,
  relPath = '.',
  recursive = false,
  depth = 0,
  out: NonNullable<ToolCallResult['entries']> = []
): Promise<NonNullable<ToolCallResult['entries']>> {
  const dir = await resolveDirectory(root, relPath, false);
  const basePrefix = splitCleanPath(relPath).join('/');
  for await (const [name, handle] of dir.entries()) {
    if (IGNORED_DIRS.has(name)) continue;
    const itemPath = basePrefix ? `${basePrefix}/${name}` : name;
    if (handle.kind === 'directory') {
      out.push({ name, path: itemPath, type: 'directory' });
      if (recursive && depth < 3 && out.length < 200) {
        await listBrowserDir(root, itemPath, true, depth + 1, out);
      }
    } else {
      const file = await handle.getFile().catch(() => null);
      out.push({ name, path: itemPath, type: 'file', size: file?.size });
    }
    if (out.length >= 200) break;
  }
  out.sort((a, b) => {
    if (a.type !== b.type) return a.type === 'directory' ? -1 : 1;
    return a.name.localeCompare(b.name);
  });
  return out;
}

export async function readBrowserFile(
  root: BrowserDirectoryHandleLike,
  relPath: string
): Promise<string> {
  const { parent, name } = await resolveParentAndName(root, relPath, false);
  const handle = await parent.getFileHandle(name);
  const file = await handle.getFile();
  return await file.text();
}

export async function writeBrowserFile(
  root: BrowserDirectoryHandleLike,
  relPath: string,
  content: string
): Promise<void> {
  const { parent, name } = await resolveParentAndName(root, relPath, true);
  const handle = await parent.getFileHandle(name, { create: true });
  const writable = await handle.createWritable();
  await writable.write(content);
  await writable.close();
}

export async function deleteBrowserFile(
  root: BrowserDirectoryHandleLike,
  relPath: string
): Promise<void> {
  const { parent, name } = await resolveParentAndName(root, relPath, false);
  await parent.removeEntry(name);
}

async function searchBrowserDir(
  root: BrowserDirectoryHandleLike,
  query: string,
  relPath: string,
  maxResults: number,
  matches: NonNullable<ToolCallResult['matches']> = [],
  depth = 0
): Promise<NonNullable<ToolCallResult['matches']>> {
  if (matches.length >= maxResults || depth > 4) return matches;
  const dir = await resolveDirectory(root, relPath, false);
  const basePrefix = splitCleanPath(relPath).join('/');
  const needle = query.toLowerCase();

  for await (const [name, handle] of dir.entries()) {
    if (matches.length >= maxResults) return matches;
    if (IGNORED_DIRS.has(name)) continue;
    const itemPath = basePrefix ? `${basePrefix}/${name}` : name;
    if (handle.kind === 'directory') {
      await searchBrowserDir(root, query, itemPath, maxResults, matches, depth + 1);
    } else {
      const file = await handle.getFile().catch(() => null);
      if (!file || file.size > 512_000) continue;
      const text = await file.text().catch(() => '');
      const lines = text.split('\n');
      for (let i = 0; i < lines.length; i++) {
        if (lines[i].toLowerCase().includes(needle)) {
          matches.push({
            path: itemPath,
            line: i + 1,
            preview: lines[i].trim().slice(0, 160),
          });
          if (matches.length >= maxResults) return matches;
        }
      }
    }
  }
  return matches;
}

export async function executeBrowserToolCall(
  root: BrowserDirectoryHandleLike,
  call: ToolCallRecord
): Promise<{ ok: boolean; result: ToolCallResult }> {
  try {
    switch (call.tool) {
      case 'list_dir': {
        const entries = await listBrowserDir(root, call.args.path || '.', Boolean(call.args.recursive));
        return { ok: true, result: { entries } };
      }
      case 'read_file': {
        const raw = await readBrowserFile(root, call.args.path || '');
        if (call.args.startLine || call.args.endLine) {
          const lines = raw.split('\n');
          const start = Math.max(1, call.args.startLine ?? 1) - 1;
          const end = call.args.endLine ? Math.min(lines.length, call.args.endLine) : lines.length;
          return { ok: true, result: { content: lines.slice(start, end).join('\n') } };
        }
        return { ok: true, result: { content: raw } };
      }
      case 'write_file': {
        await writeBrowserFile(root, call.args.path || '', call.args.content ?? '');
        return {
          ok: true,
          result: { message: `Wrote ${(call.args.content ?? '').length} chars to ${call.args.path}` },
        };
      }
      case 'edit_file': {
        const prev = await readBrowserFile(root, call.args.path || '');
        const oldText = call.args.oldText ?? '';
        if (!prev.includes(oldText)) {
          return { ok: false, result: { error: `oldText not found in ${call.args.path}` } };
        }
        const next = prev.replace(oldText, call.args.newText ?? '');
        await writeBrowserFile(root, call.args.path || '', next);
        return { ok: true, result: { message: `Updated ${call.args.path}` } };
      }
      case 'delete_file': {
        await deleteBrowserFile(root, call.args.path || '');
        return { ok: true, result: { message: `Deleted ${call.args.path}` } };
      }
      case 'search_files': {
        const matches = await searchBrowserDir(
          root,
          call.args.query || '',
          call.args.path || '.',
          call.args.maxResults || 50
        );
        return { ok: true, result: { matches } };
      }
      case 'system_info': {
        return {
          ok: true,
          result: {
            system: {
              hostname: 'Browser Bridge',
              platform: typeof navigator !== 'undefined' ? navigator.platform || 'browser' : 'browser',
              arch: 'web',
              nodeVersion: 'File System Access API',
              cwd: root.name,
              workspaceRoot: root.name,
              fullAccess: false,
            },
          },
        };
      }
      case 'shell_exec': {
        return {
          ok: false,
          result: {
            error:
              'Terminal commands require the Deskline Desktop App (Tauri) or local Node.js daemon. Browser folder mode handles file operations only.',
          },
        };
      }
      default: {
        return {
          ok: false,
          result: {
            error: `Tool "${call.tool}" requires the Deskline Desktop App (Tauri v2 + Rust). Download it from the Desktop App tab.`,
          },
        };
      }
    }
  } catch (err) {
    return {
      ok: false,
      result: { error: err instanceof Error ? err.message : String(err) },
    };
  }
}
