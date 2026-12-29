export type PermissionMode = 'ask' | 'auto_safe' | 'full_access';

export type ToolName =
  | 'shell_exec'
  | 'read_file'
  | 'write_file'
  | 'edit_file'
  | 'delete_file'
  | 'move_file'
  | 'list_dir'
  | 'search_files'
  | 'git_status'
  | 'git_diff'
  | 'process_list'
  | 'process_kill'
  | 'pty_start'
  | 'pty_write'
  | 'pty_read'
  | 'pty_kill'
  | 'clipboard_read'
  | 'clipboard_write'
  | 'open_app'
  | 'screenshot'
  | 'system_info';

export type CallStatus =
  | 'pending_approval'
  | 'queued'
  | 'running'
  | 'completed'
  | 'denied'
  | 'blocked'
  | 'error';

export type HostTransport = 'none' | 'desktop' | 'daemon' | 'browser';

export interface ToolCallArgs {
  command?: string;
  cwd?: string;
  timeoutMs?: number;
  path?: string;
  destination?: string;
  content?: string;
  startLine?: number;
  endLine?: number;
  oldText?: string;
  newText?: string;
  query?: string;
  maxResults?: number;
  recursive?: boolean;
  pid?: number;
  ptyId?: string;
  data?: string;
  clear?: boolean;
  target?: string;
}

export interface ToolCallResult {
  stdout?: string;
  stderr?: string;
  exitCode?: number | null;
  content?: string;
  ptyId?: string;
  entries?: Array<{
    name: string;
    path: string;
    type: 'file' | 'directory';
    size?: number;
  }>;
  matches?: Array<{
    path: string;
    line: number;
    preview: string;
  }>;
  processes?: Array<{
    pid: number;
    name: string;
    memoryBytes?: number;
    cpuPercent?: number;
  }>;
  diff?: string;
  screenshot?: {
    width: number;
    height: number;
    format: string;
    previewBytes: number;
    mimeType?: string;
    dataBase64?: string;
  };
  system?: {
    hostname: string;
    platform: string;
    arch: string;
    nodeVersion: string;
    cwd: string;
    workspaceRoot: string;
    fullAccess: boolean;
    gitBranch?: string;
    totalMemoryMb?: number;
    cpuCount?: number;
  };
  message?: string;
  error?: string;
}

export interface ToolCallRecord {
  id: string;
  tool: ToolName;
  args: ToolCallArgs;
  source: string;
  status: CallStatus;
  createdAt: number;
  updatedAt: number;
  startedAt?: number;
  completedAt?: number;
  durationMs?: number;
  reason?: string;
  result?: ToolCallResult;
}

export interface HostInfo {
  transport: HostTransport;
  hostname: string;
  platform: string;
  workspaceRoot: string;
  fullAccess: boolean;
  connectedAt: number;
  lastHeartbeatAt: number;
  nodeVersion?: string;
  gitBranch?: string;
}

export interface SessionSnapshot {
  id: string;
  name: string;
  pairingCode: string;
  permissionMode: PermissionMode;
  blockedPatterns: string[];
  revoked: boolean;
  createdAt: number;
  updatedAt: number;
  host: HostInfo | null;
  hostOnline: boolean;
  calls: ToolCallRecord[];
  role: 'host' | 'agent';
  agentToken?: string;
  counts: {
    total: number;
    pending: number;
    running: number;
    completed: number;
    blockedOrDenied: number;
    errors: number;
  };
}

export interface ToolSpec {
  name: ToolName;
  label: string;
  description: string;
  readOnly: boolean;
  inputSchema: {
    type: 'object';
    properties: Record<string, { type: string; description: string }>;
    required?: string[];
  };
}

export const READ_ONLY_TOOLS: ReadonlySet<ToolName> = new Set([
  'read_file',
  'list_dir',
  'search_files',
  'git_status',
  'git_diff',
  'process_list',
  'pty_read',
  'clipboard_read',
  'screenshot',
  'system_info',
]);

export const DEFAULT_BLOCKED_PATTERNS: string[] = [
  'rm -rf /',
  'rm -rf ~',
  'mkfs',
  'dd if=/dev/',
  ':(){:|:&};:',
  'shutdown -h',
  'reboot now',
  'chmod -R 777 /',
];

export const TOOL_SPECS: ToolSpec[] = [
  {
    name: 'shell_exec',
    label: 'Run command',
    description:
      'Execute a shell command on the user local machine inside the active workspace directory with live stdout/stderr streaming.',
    readOnly: false,
    inputSchema: {
      type: 'object',
      properties: {
        command: { type: 'string', description: 'Shell command to execute.' },
        cwd: { type: 'string', description: 'Optional relative or absolute working directory.' },
        timeoutMs: { type: 'number', description: 'Optional timeout in milliseconds (default 60000).' },
      },
      required: ['command'],
    },
  },
  {
    name: 'pty_start',
    label: 'Start interactive PTY',
    description: 'Start a persistent interactive terminal session (dev server, REPL, SSH, etc.) on the desktop host.',
    readOnly: false,
    inputSchema: {
      type: 'object',
      properties: {
        command: { type: 'string', description: 'Optional initial command to run in the PTY.' },
        cwd: { type: 'string', description: 'Optional working directory.' },
      },
    },
  },
  {
    name: 'pty_write',
    label: 'Write to PTY',
    description: 'Send stdin input or keystrokes to an active persistent PTY session.',
    readOnly: false,
    inputSchema: {
      type: 'object',
      properties: {
        ptyId: { type: 'string', description: 'PTY session identifier.' },
        data: { type: 'string', description: 'Text/keystrokes to write (include \\n for Enter).' },
      },
      required: ['ptyId', 'data'],
    },
  },
  {
    name: 'pty_read',
    label: 'Read PTY output',
    description: 'Read buffered output from an active persistent PTY session.',
    readOnly: true,
    inputSchema: {
      type: 'object',
      properties: {
        ptyId: { type: 'string', description: 'PTY session identifier.' },
        clear: { type: 'boolean', description: 'Clear the output buffer after reading.' },
      },
      required: ['ptyId'],
    },
  },
  {
    name: 'pty_kill',
    label: 'Kill PTY',
    description: 'Terminate an active persistent PTY session.',
    readOnly: false,
    inputSchema: {
      type: 'object',
      properties: {
        ptyId: { type: 'string', description: 'PTY session identifier.' },
      },
      required: ['ptyId'],
    },
  },
  {
    name: 'read_file',
    label: 'Read file',
    description: 'Read text contents from a file on the user local machine.',
    readOnly: true,
    inputSchema: {
      type: 'object',
      properties: {
        path: { type: 'string', description: 'Relative path inside workspace or absolute path in full-access mode.' },
        startLine: { type: 'number', description: 'Optional 1-indexed starting line.' },
        endLine: { type: 'number', description: 'Optional 1-indexed ending line.' },
      },
      required: ['path'],
    },
  },
  {
    name: 'write_file',
    label: 'Write file',
    description: 'Create or overwrite a file on the user local machine.',
    readOnly: false,
    inputSchema: {
      type: 'object',
      properties: {
        path: { type: 'string', description: 'Target file path.' },
        content: { type: 'string', description: 'Complete file contents to write.' },
      },
      required: ['path', 'content'],
    },
  },
  {
    name: 'edit_file',
    label: 'Edit file',
    description: 'Replace an exact text match inside an existing local file.',
    readOnly: false,
    inputSchema: {
      type: 'object',
      properties: {
        path: { type: 'string', description: 'Target file path.' },
        oldText: { type: 'string', description: 'Exact existing text to replace.' },
        newText: { type: 'string', description: 'Replacement text.' },
      },
      required: ['path', 'oldText', 'newText'],
    },
  },
  {
    name: 'move_file',
    label: 'Move or rename file',
    description: 'Move or rename a file or directory on the local machine.',
    readOnly: false,
    inputSchema: {
      type: 'object',
      properties: {
        path: { type: 'string', description: 'Source path.' },
        destination: { type: 'string', description: 'Destination path.' },
      },
      required: ['path', 'destination'],
    },
  },
  {
    name: 'delete_file',
    label: 'Delete file',
    description: 'Delete a single file from the local workspace.',
    readOnly: false,
    inputSchema: {
      type: 'object',
      properties: {
        path: { type: 'string', description: 'File path to delete.' },
      },
      required: ['path'],
    },
  },
  {
    name: 'list_dir',
    label: 'List directory',
    description: 'List files and subdirectories in a local directory.',
    readOnly: true,
    inputSchema: {
      type: 'object',
      properties: {
        path: { type: 'string', description: 'Directory path (defaults to workspace root).' },
        recursive: { type: 'boolean', description: 'Set true to walk nested directories.' },
      },
    },
  },
  {
    name: 'search_files',
    label: 'Search files',
    description: 'Search text across files inside the local workspace.',
    readOnly: true,
    inputSchema: {
      type: 'object',
      properties: {
        query: { type: 'string', description: 'Case-insensitive text query to find.' },
        path: { type: 'string', description: 'Optional subdirectory to scope search.' },
        maxResults: { type: 'number', description: 'Maximum matches to return (default 50).' },
      },
      required: ['query'],
    },
  },
  {
    name: 'git_status',
    label: 'Git status',
    description: 'Inspect git branch and working tree status.',
    readOnly: true,
    inputSchema: { type: 'object', properties: {} },
  },
  {
    name: 'git_diff',
    label: 'Git diff',
    description: 'Summarize unstaged changes in the git repository.',
    readOnly: true,
    inputSchema: { type: 'object', properties: {} },
  },
  {
    name: 'process_list',
    label: 'List processes',
    description: 'List active OS processes sorted by memory usage.',
    readOnly: true,
    inputSchema: { type: 'object', properties: {} },
  },
  {
    name: 'process_kill',
    label: 'Kill process',
    description: 'Terminate a running OS process by numeric PID.',
    readOnly: false,
    inputSchema: {
      type: 'object',
      properties: {
        pid: { type: 'number', description: 'Process ID to terminate.' },
      },
      required: ['pid'],
    },
  },
  {
    name: 'clipboard_read',
    label: 'Read clipboard',
    description: 'Read plain text from the desktop clipboard.',
    readOnly: true,
    inputSchema: { type: 'object', properties: {} },
  },
  {
    name: 'clipboard_write',
    label: 'Write clipboard',
    description: 'Write plain text to the desktop clipboard.',
    readOnly: false,
    inputSchema: {
      type: 'object',
      properties: {
        content: { type: 'string', description: 'Text to copy into the clipboard.' },
      },
      required: ['content'],
    },
  },
  {
    name: 'open_app',
    label: 'Open app or URL',
    description: 'Open a URL, file, or application using the operating system default handler.',
    readOnly: false,
    inputSchema: {
      type: 'object',
      properties: {
        target: { type: 'string', description: 'URL, file path, or app name.' },
      },
      required: ['target'],
    },
  },
  {
    name: 'screenshot',
    label: 'Capture screen',
    description: 'Capture display dimensions and screenshot preview metadata from the desktop host.',
    readOnly: true,
    inputSchema: { type: 'object', properties: {} },
  },
  {
    name: 'system_info',
    label: 'System info',
    description: 'Inspect local OS, architecture, CPU/RAM, runtime, workspace root, and git branch.',
    readOnly: true,
    inputSchema: { type: 'object', properties: {} },
  },
];

export const TOOL_NAME_SET: ReadonlySet<string> = new Set(TOOL_SPECS.map((t) => t.name));

export const PERMISSION_MODE_LABELS: Record<PermissionMode, { label: string; summary: string }> = {
  ask: {
    label: 'Ask every action',
    summary: 'Every command, file read, and edit pauses for your explicit approval before reaching your computer.',
  },
  auto_safe: {
    label: 'Auto-approve reads',
    summary: 'Read-only inspection runs automatically while shell commands and file edits wait for approval.',
  },
  full_access: {
    label: 'Full access',
    summary: 'Agents run commands and edit files immediately like local Claude Code or Codex, except blocked rules.',
  },
};

export const CALL_STATUS_META: Record<CallStatus, { label: string; className: string }> = {
  pending_approval: {
    label: 'Pending approval',
    className: 'text-[#B45309] dark:text-[#FBBF24]',
  },
  queued: {
    label: 'Queued for host',
    className: 'text-[#1D4ED8] dark:text-[#60A5FA]',
  },
  running: {
    label: 'Running',
    className: 'text-[#1D4ED8] dark:text-[#60A5FA]',
  },
  completed: {
    label: 'Completed',
    className: 'text-[#15803D] dark:text-[#4ADE80]',
  },
  denied: {
    label: 'Denied',
    className: 'text-[#B91C1C] dark:text-[#F87171]',
  },
  blocked: {
    label: 'Blocked by rule',
    className: 'text-[#B91C1C] dark:text-[#F87171]',
  },
  error: {
    label: 'Error',
    className: 'text-[#B91C1C] dark:text-[#F87171]',
  },
};

export const HOST_HEARTBEAT_TTL_MS = 18_000;
export const MAX_PAYLOAD_BYTES = 512_000;

export function summarizeToolCall(tool: ToolName, args: ToolCallArgs): string {
  switch (tool) {
    case 'shell_exec':
      return args.command || 'Run shell command';
    case 'pty_start':
      return args.command ? `Start PTY: ${args.command}` : 'Start interactive PTY shell';
    case 'pty_write':
      return `Send input to PTY ${args.ptyId ?? ''}`.trim();
    case 'pty_read':
      return `Read PTY ${args.ptyId ?? ''}`.trim();
    case 'pty_kill':
      return `Stop PTY ${args.ptyId ?? ''}`.trim();
    case 'read_file':
      return args.path
        ? args.startLine || args.endLine
          ? `${args.path} (${args.startLine ?? 1}–${args.endLine ?? 'end'})`
          : args.path
        : 'Read file';
    case 'write_file':
      return `${args.path ?? 'file'} (${(args.content ?? '').length} chars)`;
    case 'edit_file':
      return args.path ?? 'Edit file';
    case 'move_file':
      return `${args.path ?? ''} -> ${args.destination ?? ''}`;
    case 'list_dir':
      return args.path || '.';
    case 'search_files':
      return `"${args.query ?? ''}" in ${args.path || '.'}`;
    case 'delete_file':
      return args.path ?? 'Delete file';
    case 'git_status':
      return 'Inspect git branch and working tree status';
    case 'git_diff':
      return 'Summarize unstaged git changes';
    case 'process_list':
      return 'List running OS processes';
    case 'process_kill':
      return `Terminate PID ${args.pid ?? ''}`.trim();
    case 'clipboard_read':
      return 'Read desktop clipboard';
    case 'clipboard_write':
      return `Copy ${(args.content ?? '').length} chars to clipboard`;
    case 'open_app':
      return args.target || 'Open app or URL';
    case 'screenshot':
      return 'Capture display preview metadata';
    case 'system_info':
      return 'Inspect host OS, CPU/RAM, runtime, and git branch';
  }
}
