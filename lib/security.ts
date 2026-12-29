import path from 'node:path';
import crypto from 'node:crypto';
import {
  MAX_PAYLOAD_BYTES,
  PermissionMode,
  READ_ONLY_TOOLS,
  TOOL_NAME_SET,
  ToolCallArgs,
  ToolName,
} from './protocol';

export interface NormalizedToolCall {
  ok: true;
  tool: ToolName;
  args: ToolCallArgs;
}

export interface InvalidToolCall {
  ok: false;
  error: string;
}

export type PolicyDecision =
  | { action: 'auto_approve'; reason?: string }
  | { action: 'require_approval'; reason: string }
  | { action: 'blocked'; reason: string };

export function safeTokenEqual(provided: string | null | undefined, expected: string): boolean {
  if (!provided || !expected) return false;
  const a = Buffer.from(provided, 'utf8');
  const b = Buffer.from(expected, 'utf8');
  if (a.length !== b.length) return false;
  return crypto.timingSafeEqual(a, b);
}

export function extractBearerToken(authHeader: string | null | undefined): string | null {
  if (!authHeader) return null;
  const trimmed = authHeader.trim();
  if (!trimmed.toLowerCase().startsWith('bearer ')) return null;
  const token = trimmed.slice(7).trim();
  return token.length > 0 ? token : null;
}

export function matchesBlockedPattern(command: string, patterns: string[]): string | null {
  const normalized = command.toLowerCase().replace(/\s+/g, ' ').trim();
  for (const raw of patterns) {
    const pattern = raw.toLowerCase().replace(/\s+/g, ' ').trim();
    if (!pattern) continue;
    if (normalized.includes(pattern)) {
      return raw;
    }
  }
  return null;
}

export function evaluatePolicy(
  tool: ToolName,
  args: ToolCallArgs,
  mode: PermissionMode,
  blockedPatterns: string[]
): PolicyDecision {
  const commandToCheck =
    tool === 'shell_exec'
      ? args.command
      : tool === 'pty_start'
        ? args.command
        : tool === 'pty_write'
          ? args.data
          : undefined;
  if (commandToCheck) {
    const hit = matchesBlockedPattern(commandToCheck, blockedPatterns);
    if (hit) {
      return {
        action: 'blocked',
        reason: `Command matched blocked pattern "${hit}".`,
      };
    }
  }

  if (mode === 'full_access') {
    return { action: 'auto_approve' };
  }

  if (mode === 'auto_safe' && READ_ONLY_TOOLS.has(tool)) {
    return { action: 'auto_approve' };
  }

  return {
    action: 'require_approval',
    reason:
      mode === 'ask'
        ? 'Approval required by Ask every action policy.'
        : 'Mutating or shell action requires explicit approval.',
  };
}

export function normalizeToolCall(
  rawTool: unknown,
  rawArgs: unknown
): NormalizedToolCall | InvalidToolCall {
  if (typeof rawTool !== 'string' || !TOOL_NAME_SET.has(rawTool)) {
    return { ok: false, error: `Unsupported tool "${String(rawTool)}".` };
  }
  const tool = rawTool as ToolName;
  const input = rawArgs && typeof rawArgs === 'object' && !Array.isArray(rawArgs)
    ? (rawArgs as Record<string, unknown>)
    : {};

  const serialized = JSON.stringify(input);
  if (serialized.length > MAX_PAYLOAD_BYTES) {
    return { ok: false, error: 'Tool call payload exceeds 512 KB limit.' };
  }

  switch (tool) {
    case 'shell_exec': {
      if (typeof input.command !== 'string' || !input.command.trim()) {
        return { ok: false, error: 'shell_exec requires a non-empty command string.' };
      }
      const timeoutMs =
        typeof input.timeoutMs === 'number' && Number.isFinite(input.timeoutMs)
          ? Math.max(1_000, Math.min(300_000, Math.floor(input.timeoutMs)))
          : 60_000;
      const cwd = typeof input.cwd === 'string' && input.cwd.trim() ? input.cwd.trim() : undefined;
      return { ok: true, tool, args: { command: input.command, cwd, timeoutMs } };
    }
    case 'read_file': {
      if (typeof input.path !== 'string' || !input.path.trim()) {
        return { ok: false, error: 'read_file requires a path string.' };
      }
      const startLine =
        typeof input.startLine === 'number' && Number.isInteger(input.startLine) && input.startLine >= 1
          ? input.startLine
          : undefined;
      const endLine =
        typeof input.endLine === 'number' && Number.isInteger(input.endLine) && input.endLine >= 1
          ? input.endLine
          : undefined;
      return { ok: true, tool, args: { path: input.path.trim(), startLine, endLine } };
    }
    case 'write_file': {
      if (typeof input.path !== 'string' || !input.path.trim()) {
        return { ok: false, error: 'write_file requires a path string.' };
      }
      if (typeof input.content !== 'string') {
        return { ok: false, error: 'write_file requires a content string.' };
      }
      return { ok: true, tool, args: { path: input.path.trim(), content: input.content } };
    }
    case 'edit_file': {
      if (typeof input.path !== 'string' || !input.path.trim()) {
        return { ok: false, error: 'edit_file requires a path string.' };
      }
      if (typeof input.oldText !== 'string' || !input.oldText.length) {
        return { ok: false, error: 'edit_file requires a non-empty oldText string.' };
      }
      if (typeof input.newText !== 'string') {
        return { ok: false, error: 'edit_file requires a newText string.' };
      }
      return {
        ok: true,
        tool,
        args: { path: input.path.trim(), oldText: input.oldText, newText: input.newText },
      };
    }
    case 'list_dir': {
      const targetPath = typeof input.path === 'string' && input.path.trim() ? input.path.trim() : '.';
      const recursive = Boolean(input.recursive);
      return { ok: true, tool, args: { path: targetPath, recursive } };
    }
    case 'search_files': {
      if (typeof input.query !== 'string' || !input.query.trim()) {
        return { ok: false, error: 'search_files requires a non-empty query string.' };
      }
      const targetPath = typeof input.path === 'string' && input.path.trim() ? input.path.trim() : '.';
      const maxResults =
        typeof input.maxResults === 'number' && Number.isFinite(input.maxResults)
          ? Math.max(1, Math.min(200, Math.floor(input.maxResults)))
          : 50;
      return { ok: true, tool, args: { query: input.query, path: targetPath, maxResults } };
    }
    case 'delete_file': {
      if (typeof input.path !== 'string' || !input.path.trim()) {
        return { ok: false, error: 'delete_file requires a path string.' };
      }
      return { ok: true, tool, args: { path: input.path.trim() } };
    }
    case 'move_file': {
      if (typeof input.path !== 'string' || !input.path.trim()) {
        return { ok: false, error: 'move_file requires a source path.' };
      }
      if (typeof input.destination !== 'string' || !input.destination.trim()) {
        return { ok: false, error: 'move_file requires a destination path.' };
      }
      return {
        ok: true,
        tool,
        args: { path: input.path.trim(), destination: input.destination.trim() },
      };
    }
    case 'pty_start': {
      const command = typeof input.command === 'string' && input.command.trim() ? input.command.trim() : undefined;
      const cwd = typeof input.cwd === 'string' && input.cwd.trim() ? input.cwd.trim() : undefined;
      return { ok: true, tool, args: { command, cwd } };
    }
    case 'pty_write': {
      if (typeof input.ptyId !== 'string' || !input.ptyId.trim()) {
        return { ok: false, error: 'pty_write requires a ptyId string.' };
      }
      if (typeof input.data !== 'string') {
        return { ok: false, error: 'pty_write requires a data string.' };
      }
      return { ok: true, tool, args: { ptyId: input.ptyId.trim(), data: input.data } };
    }
    case 'pty_read': {
      if (typeof input.ptyId !== 'string' || !input.ptyId.trim()) {
        return { ok: false, error: 'pty_read requires a ptyId string.' };
      }
      return { ok: true, tool, args: { ptyId: input.ptyId.trim(), clear: Boolean(input.clear) } };
    }
    case 'pty_kill': {
      if (typeof input.ptyId !== 'string' || !input.ptyId.trim()) {
        return { ok: false, error: 'pty_kill requires a ptyId string.' };
      }
      return { ok: true, tool, args: { ptyId: input.ptyId.trim() } };
    }
    case 'process_kill': {
      if (typeof input.pid !== 'number' || !Number.isInteger(input.pid) || input.pid <= 0) {
        return { ok: false, error: 'process_kill requires a positive integer pid.' };
      }
      return { ok: true, tool, args: { pid: input.pid } };
    }
    case 'clipboard_write': {
      if (typeof input.content !== 'string') {
        return { ok: false, error: 'clipboard_write requires a content string.' };
      }
      return { ok: true, tool, args: { content: input.content } };
    }
    case 'open_app': {
      if (typeof input.target !== 'string' || !input.target.trim()) {
        return { ok: false, error: 'open_app requires a target string.' };
      }
      return { ok: true, tool, args: { target: input.target.trim() } };
    }
    case 'git_status':
    case 'git_diff':
    case 'process_list':
    case 'clipboard_read':
    case 'screenshot':
    case 'system_info': {
      return { ok: true, tool, args: {} };
    }
  }
}

export function isPathInsideRoot(workspaceRoot: string, candidatePath: string): boolean {
  const root = path.resolve(workspaceRoot);
  const resolved = path.resolve(root, candidatePath);
  return resolved === root || resolved.startsWith(root + path.sep);
}

export { summarizeToolCall } from './protocol';

export function computeLineDiff(before: string, after: string): string {
  const aLines = before.split('\n');
  const bLines = after.split('\n');
  const out: string[] = [];
  const max = Math.max(aLines.length, bLines.length);

  for (let i = 0; i < max; i++) {
    const a = aLines[i];
    const b = bLines[i];
    if (a === b) {
      if (a !== undefined) out.push(`  ${a}`);
      continue;
    }
    if (a !== undefined) out.push(`- ${a}`);
    if (b !== undefined) out.push(`+ ${b}`);
  }
  return out.join('\n');
}
