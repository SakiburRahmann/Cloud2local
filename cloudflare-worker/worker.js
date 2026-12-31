// Deskline Relay — Cloudflare Worker + SQLite Durable Object
// Zero external dependencies, permanent HTTPS endpoint, per-session strong consistency.

const READ_ONLY_TOOLS = new Set([
  'read_file',
  'list_dir',
  'glob_files',
  'search_files',
  'git_status',
  'git_diff',
  'process_list',
  'pty_read',
  'clipboard_read',
  'screenshot',
  'system_info',
  'web_fetch',
]);

const DEFAULT_BLOCKED_PATTERNS = [
  'rm -rf /',
  'rm -rf ~',
  'mkfs',
  'dd if=/dev/',
  ':(){:|:&};:',
  'shutdown -h',
  'reboot now',
  'chmod -R 777 /',
];

const HOST_HEARTBEAT_TTL_MS = 45_000;
const STALE_RUNNING_CALL_MS = 11 * 60 * 1000; // Auto-fail calls stuck running > 11 min
const MAX_CALLS_PER_SESSION = 150;
const MAX_FULL_PAYLOAD_CALLS = 25; // Keep full multi-MB args/results only for recent finished calls
const MAX_BODY_BYTES = 10 * 1024 * 1024; // 10 MB for large files & patches
const CHUNK_CHARS = 300_000; // Worst-case 900 KB UTF-8 per DO SQLite value (hard limit is 2 MB)
const STORAGE_PUT_BATCH = 24;
const INLINE_CALL_MAX_CHARS = 300_000;
const TERMINAL_STATUSES = new Set(['completed', 'error', 'denied', 'blocked']);

const TOOL_SPECS = [
  {
    name: 'shell_exec',
    description: 'Execute a shell command on the user local machine inside the active workspace directory.',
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
    description: 'Start a persistent interactive terminal session on the desktop host.',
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
    description: 'Send stdin input or keystrokes to an active persistent PTY session.',
    inputSchema: {
      type: 'object',
      properties: {
        ptyId: { type: 'string', description: 'PTY session identifier.' },
        data: { type: 'string', description: 'Text/keystrokes to write.' },
      },
      required: ['ptyId', 'data'],
    },
  },
  {
    name: 'pty_read',
    description: 'Read buffered output from an active persistent PTY session.',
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
    description: 'Terminate an active persistent PTY session.',
    inputSchema: {
      type: 'object',
      properties: { ptyId: { type: 'string', description: 'PTY session identifier.' } },
      required: ['ptyId'],
    },
  },
  {
    name: 'read_file',
    description: 'Read text contents from a file on the user local machine.',
    inputSchema: {
      type: 'object',
      properties: {
        path: { type: 'string', description: 'File path.' },
        startLine: { type: 'number', description: 'Optional 1-indexed starting line.' },
        endLine: { type: 'number', description: 'Optional 1-indexed ending line.' },
      },
      required: ['path'],
    },
  },
  {
    name: 'write_file',
    description: 'Create or overwrite a file on the user local machine.',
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
    description: 'Replace an exact text match inside an existing local file.',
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
    name: 'multi_edit',
    description: 'Apply multiple exact text replacements atomically in a single file.',
    inputSchema: {
      type: 'object',
      properties: {
        path: { type: 'string', description: 'Target file path.' },
        edits: {
          type: 'array',
          description: 'List of { oldText, newText } replacements applied in order.',
        },
      },
      required: ['path', 'edits'],
    },
  },
  {
    name: 'move_file',
    description: 'Move or rename a file or directory on the local machine.',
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
    description: 'Delete a single file from the local workspace.',
    inputSchema: {
      type: 'object',
      properties: { path: { type: 'string', description: 'File path to delete.' } },
      required: ['path'],
    },
  },
  {
    name: 'list_dir',
    description: 'List files and subdirectories in a local directory.',
    inputSchema: {
      type: 'object',
      properties: {
        path: { type: 'string', description: 'Directory path (defaults to workspace root).' },
        recursive: { type: 'boolean', description: 'Set true to walk nested directories.' },
      },
    },
  },
  {
    name: 'glob_files',
    description: 'Find files matching a glob pattern (e.g. **/*.ts, src/*.rs) in the workspace.',
    inputSchema: {
      type: 'object',
      properties: {
        pattern: { type: 'string', description: 'Glob pattern such as **/*.tsx or *.json.' },
        path: { type: 'string', description: 'Optional subdirectory to search.' },
        maxResults: { type: 'number', description: 'Maximum results (default 200).' },
      },
      required: ['pattern'],
    },
  },
  {
    name: 'search_files',
    description: 'Search text across files inside the local workspace.',
    inputSchema: {
      type: 'object',
      properties: {
        query: { type: 'string', description: 'Text query to find.' },
        path: { type: 'string', description: 'Optional subdirectory to scope search.' },
        filePattern: { type: 'string', description: 'Optional filename glob filter (e.g. *.ts).' },
        caseSensitive: { type: 'boolean', description: 'Set true for case-sensitive search.' },
        maxResults: { type: 'number', description: 'Maximum matches to return (default 100).' },
      },
      required: ['query'],
    },
  },
  { name: 'git_status', description: 'Inspect git branch and working tree status.', inputSchema: { type: 'object', properties: {} } },
  { name: 'git_diff', description: 'Summarize unstaged changes in the git repository.', inputSchema: { type: 'object', properties: {} } },
  { name: 'process_list', description: 'List active OS processes sorted by memory usage.', inputSchema: { type: 'object', properties: {} } },
  {
    name: 'process_kill',
    description: 'Terminate a running OS process by numeric PID.',
    inputSchema: {
      type: 'object',
      properties: { pid: { type: 'number', description: 'Process ID to terminate.' } },
      required: ['pid'],
    },
  },
  { name: 'clipboard_read', description: 'Read plain text from the desktop clipboard.', inputSchema: { type: 'object', properties: {} } },
  {
    name: 'clipboard_write',
    description: 'Write plain text to the desktop clipboard.',
    inputSchema: {
      type: 'object',
      properties: { content: { type: 'string', description: 'Text to copy into the clipboard.' } },
      required: ['content'],
    },
  },
  {
    name: 'open_app',
    description: 'Open a URL, file, or application using the operating system default handler.',
    inputSchema: {
      type: 'object',
      properties: { target: { type: 'string', description: 'URL, file path, or app name.' } },
      required: ['target'],
    },
  },
  { name: 'screenshot', description: 'Capture screen as a JPEG base64 image.', inputSchema: { type: 'object', properties: {} } },
  { name: 'system_info', description: 'Inspect local OS, CPU/RAM, workspace root, and git branch.', inputSchema: { type: 'object', properties: {} } },
  {
    name: 'web_fetch',
    description: 'Fetch a URL via HTTP GET from the local computer.',
    inputSchema: {
      type: 'object',
      properties: {
        url: { type: 'string', description: 'HTTP/HTTPS URL to fetch.' },
        maxChars: { type: 'number', description: 'Maximum characters to return (default 100000).' },
      },
      required: ['url'],
    },
  },
];

const TOOL_NAME_SET = new Set(TOOL_SPECS.map((t) => t.name));

const CORS_HEADERS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'Authorization, Content-Type, Accept',
  'Access-Control-Allow-Methods': 'GET, POST, PATCH, OPTIONS',
};

function jsonResp(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', ...CORS_HEADERS },
  });
}

function makeRandomB64(bytes) {
  const arr = new Uint8Array(bytes);
  crypto.getRandomValues(arr);
  let s = '';
  for (const b of arr) s += String.fromCharCode(b);
  return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function makePairingCode() {
  const alphabet = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  const arr = new Uint8Array(4);
  crypto.getRandomValues(arr);
  let suffix = '';
  for (let i = 0; i < 4; i++) suffix += alphabet[arr[i] % alphabet.length];
  return `DESK-${suffix}`;
}

function ctEqual(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string' || a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

function extractBearer(req) {
  const auth = req.headers.get('authorization') || '';
  if (auth.length > 7 && auth.slice(0, 7).toLowerCase() === 'bearer ') {
    const tok = auth.slice(7).trim();
    return tok.length > 0 ? tok : null;
  }
  return null;
}

function evaluatePolicy(tool, args, mode, blockedPatterns) {
  const candidate =
    tool === 'shell_exec'
      ? args?.command
      : tool === 'pty_start'
        ? args?.command
        : tool === 'pty_write'
          ? args?.data
          : null;
  if (typeof candidate === 'string' && candidate.trim()) {
    const norm = candidate.toLowerCase().replace(/\s+/g, ' ').trim();
    for (const raw of blockedPatterns) {
      const pat = String(raw).toLowerCase().replace(/\s+/g, ' ').trim();
      if (pat && norm.includes(pat)) {
        return { action: 'blocked', reason: `Command matched blocked pattern "${raw}".` };
      }
    }
  }
  if (mode === 'full_access') return { action: 'auto_approve' };
  if (mode === 'auto_safe' && READ_ONLY_TOOLS.has(tool)) return { action: 'auto_approve' };
  return {
    action: 'require_approval',
    reason: mode === 'ask' ? 'Approval required by Ask every action policy.' : 'Action requires host approval.',
  };
}

function deskHelperScript() {
  return `#!/usr/bin/env bash
# Deskline Cloud Agent Helper (no dependencies beyond python3)
# Set DESKLINE_URL, DESKLINE_SESSION, and DESKLINE_AGENT_TOKEN in your environment.
set -euo pipefail
: "\${DESKLINE_URL:?Set DESKLINE_URL}"
: "\${DESKLINE_SESSION:?Set DESKLINE_SESSION}"
: "\${DESKLINE_AGENT_TOKEN:?Set DESKLINE_AGENT_TOKEN}"

CMD="\${1:-info}"
shift || true

python3 - "$CMD" "$@" <<'PY'
import json, os, sys, time, urllib.error, urllib.request

url = os.environ["DESKLINE_URL"].rstrip("/")
sid = os.environ["DESKLINE_SESSION"]
tok = os.environ["DESKLINE_AGENT_TOKEN"]
cmd = sys.argv[1]
rest = sys.argv[2:]
headers = {"Authorization": f"Bearer {tok}", "Content-Type": "application/json", "User-Agent": "Deskline-CLI/2.0"}

if cmd == "run":
    tool, args = "shell_exec", {"command": " ".join(rest), "timeoutMs": 600000}
elif cmd == "read":
    args = {"path": rest[0]}
    if len(rest) > 1:
        args["startLine"] = int(rest[1])
    if len(rest) > 2:
        args["endLine"] = int(rest[2])
    tool = "read_file"
elif cmd == "ls":
    tool, args = "list_dir", {"path": rest[0] if rest else "."}
elif cmd == "glob":
    tool, args = "glob_files", {"pattern": rest[0], "path": rest[1] if len(rest) > 1 else "."}
elif cmd == "search":
    tool, args = "search_files", {"query": rest[0], "path": rest[1] if len(rest) > 1 else "."}
elif cmd == "write":
    tool, args = "write_file", {"path": rest[0], "content": sys.stdin.read()}
elif cmd == "edit":
    tool, args = "edit_file", {"path": rest[0], "oldText": rest[1], "newText": rest[2]}
elif cmd == "mv":
    tool, args = "move_file", {"path": rest[0], "destination": rest[1]}
elif cmd == "rm":
    tool, args = "delete_file", {"path": rest[0]}
elif cmd == "fetch":
    tool, args = "web_fetch", {"url": rest[0]}
elif cmd == "info":
    tool, args = "system_info", {}
elif cmd == "status":
    tool, args = "git_status", {}
elif cmd == "diff":
    tool, args = "git_diff", {}
else:
    sys.stderr.write("Usage: desk {info|ls|glob|read|write|edit|mv|rm|search|run|status|diff|fetch} [args]\\n")
    sys.exit(1)

req = urllib.request.Request(
    f"{url}/api/relay/{sid}/call?wait=true",
    data=json.dumps({"tool": tool, "args": args, "source": "desk-cli"}).encode("utf-8"),
    headers=headers,
    method="POST",
)
def _req_json(request, timeout, retries=4):
    last_err = None
    for attempt in range(retries):
        try:
            with urllib.request.urlopen(request, timeout=timeout) as res:
                raw = res.read().decode("utf-8", errors="replace")
                return res.status, json.loads(raw)
        except urllib.error.HTTPError as err:
            raw = err.read().decode("utf-8", errors="replace")
            if err.code in (429, 500, 502, 503, 504) and attempt + 1 < retries:
                time.sleep(min(2 ** attempt, 8))
                last_err = f"HTTP {err.code}: {raw[:300]}"
                continue
            try:
                return err.code, json.loads(raw)
            except Exception:
                return err.code, {"ok": False, "error": f"HTTP {err.code}", "body": raw[:500]}
        except Exception as err:
            last_err = str(err)
            if attempt + 1 < retries:
                time.sleep(min(2 ** attempt, 8))
                continue
    return 0, {"ok": False, "error": last_err or "Request failed"}

status_code, payload = _req_json(req, timeout=60, retries=3)

# Auto-poll for long-running commands (>40s) up to 10 minutes
if payload.get("timeout") and payload.get("call", {}).get("id"):
    call_id = payload["call"]["id"]
    deadline = time.time() + 600
    while time.time() < deadline:
        time.sleep(2)
        poll_req = urllib.request.Request(f"{url}/api/relay/{sid}/calls/{call_id}", headers=headers, method="GET")
        pcode, pbody = _req_json(poll_req, timeout=30, retries=4)
        st = pbody.get("call", {}).get("status")
        if st in ("completed", "error", "denied", "blocked"):
            payload = {"ok": st == "completed", "call": pbody["call"], "polled": True}
            break

print(json.dumps(payload, indent=2))
PY
`;
}

function landingHtml(origin) {
  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width,initial-scale=1" />
<title>Deskline Relay</title>
<style>
  body{font-family:-apple-system,BlinkMacSystemFont,"Segoe UI",sans-serif;background:#f5f7fb;color:#0f172a;margin:0;padding:40px 20px}
  .card{max-width:620px;margin:0 auto;background:#fff;border:1px solid #e2e6ec;border-radius:12px;padding:28px;box-shadow:0 1px 3px rgba(15,23,42,.04)}
  h1{margin:0 0 8px;font-size:22px}
  .badge{display:inline-block;padding:4px 10px;border-radius:999px;background:#dcfce7;color:#15803d;font-size:12px;font-weight:600;margin-bottom:16px}
  p{font-size:14px;line-height:1.55;color:#475569}
  code{background:#f1f5f9;padding:2px 6px;border-radius:4px;font-family:ui-monospace,Menlo,monospace;font-size:12px;color:#0f172a}
  pre{background:#0f172a;color:#e2e8f0;padding:12px;border-radius:8px;overflow:auto;font-size:12px}
</style>
</head>
<body>
  <div class="card">
    <h1>Deskline Relay</h1>
    <div class="badge">Online · Cloudflare Workers</div>
    <p>This HTTPS relay connects the <strong>Deskline Desktop Host</strong> app on your laptop with cloud coding AIs (Z.ai / GLM, Manus, Devin, Claude MCP, curl/Python) with zero tunnels required.</p>
    <p>Open <strong>Deskline Host</strong> on your laptop and click <strong>Start &amp; Go Online</strong> — it pairs automatically with this relay.</p>
    <pre>Relay URL: ${origin}
Health:    ${origin}/health
Tools:     21 (shell, PTY, files, git, processes, clipboard, screenshot)</pre>
  </div>
</body>
</html>`;
}


function splitUtf16Safe(str, maxChars = CHUNK_CHARS) {
  const parts = [];
  let offset = 0;
  while (offset < str.length) {
    let end = Math.min(offset + maxChars, str.length);
    if (end < str.length) {
      const code = str.charCodeAt(end - 1);
      if (code >= 0xd800 && code <= 0xdbff) end -= 1; // avoid splitting surrogate pair
    }
    if (end <= offset) end = Math.min(offset + 2, str.length);
    parts.push(str.slice(offset, end));
    offset = end;
  }
  return parts;
}

function summarizeCall(call) {
  return {
    id: call.id,
    tool: call.tool,
    source: call.source,
    status: call.status,
    createdAt: call.createdAt,
    updatedAt: call.updatedAt,
    ...(call.startedAt !== undefined ? { startedAt: call.startedAt } : {}),
    ...(call.completedAt !== undefined ? { completedAt: call.completedAt } : {}),
    ...(call.durationMs !== undefined ? { durationMs: call.durationMs } : {}),
    ...(call.reason !== undefined ? { reason: call.reason } : {}),
    trimmed: Boolean(call.trimmed),
  };
}

function trimCallRecord(call) {
  return {
    ...summarizeCall(call),
    args: {},
    result: call.result && typeof call.result === 'object' && call.result.error
      ? { error: String(call.result.error).slice(0, 500), trimmed: true }
      : { trimmed: true, message: 'Payload pruned to keep relay storage lightweight.' },
    trimmed: true,
  };
}

export class RelaySessionDO {
  constructor(state) {
    this.state = state;
    this.session = null;       // Tiny metadata ONLY (never stores calls array)
    this.callOrder = [];       // Newest-first array of call IDs (max MAX_CALLS_PER_SESSION)
    this.callMeta = new Map(); // id -> lightweight summary (no args/result blobs)
    this.callParts = new Map(); // id -> number of chunk keys (0 if inline)
    this.loaded = false;
    this.waiters = new Map();  // callId -> Set<resolve>
    this.pollWaiters = new Set(); // active long-poll waiters
  }

  callKey(id) {
    return `call:${id}`;
  }

  partKey(id, index) {
    return `call:${id}:p${index}`;
  }

  async putBatched(entries) {
    const keys = Object.keys(entries);
    for (let i = 0; i < keys.length; i += STORAGE_PUT_BATCH) {
      const batch = {};
      const slice = keys.slice(i, i + STORAGE_PUT_BATCH);
      for (const k of slice) batch[k] = entries[k];
      await this.state.storage.put(batch);
    }
  }

  async deleteParts(id, count) {
    if (!count || count <= 0) return;
    const keys = [];
    for (let i = 0; i < count; i++) keys.push(this.partKey(id, i));
    for (let i = 0; i < keys.length; i += STORAGE_PUT_BATCH) {
      await this.state.storage.delete(keys.slice(i, i + STORAGE_PUT_BATCH));
    }
  }

  async ensureLoaded() {
    if (this.loaded) return;
    const storedSession = (await this.state.storage.get('session')) || null;
    if (!storedSession) {
      this.session = null;
      this.callOrder = [];
      this.callMeta.clear();
      this.callParts.clear();
      this.loaded = true;
      return;
    }

    // Seamless one-time migration from legacy v2.0 single-key session.calls format
    if (Array.isArray(storedSession.calls)) {
      const legacyCalls = storedSession.calls.slice(0, MAX_CALLS_PER_SESSION);
      delete storedSession.calls;
      this.session = storedSession;
      this.callOrder = [];
      this.callMeta.clear();
      this.callParts.clear();

      for (let i = 0; i < legacyCalls.length; i++) {
        const c = legacyCalls[i];
        if (!c || !c.id) continue;
        // Trim older finished calls during migration to stay lightweight
        const toSave =
          i >= MAX_FULL_PAYLOAD_CALLS && TERMINAL_STATUSES.has(c.status) ? trimCallRecord(c) : c;
        this.callOrder.push(toSave.id);
        await this.writeCall(toSave);
      }
      await this.saveSessionMeta();
      await this.saveCallIndex();
      this.loaded = true;
      return;
    }

    this.session = storedSession;
    const idx = (await this.state.storage.get('call_index')) || [];
    this.callOrder = [];
    this.callMeta.clear();
    this.callParts.clear();
    for (const entry of idx) {
      if (!entry || !entry.id) continue;
      this.callOrder.push(entry.id);
      this.callMeta.set(entry.id, summarizeCall(entry));
      this.callParts.set(entry.id, Number(entry.parts || 0));
    }
    this.loaded = true;
  }

  async saveSessionMeta() {
    if (this.session) {
      await this.state.storage.put('session', this.session);
    }
  }

  async saveCallIndex() {
    const idx = [];
    for (const id of this.callOrder) {
      const meta = this.callMeta.get(id);
      if (!meta) continue;
      idx.push({
        ...meta,
        parts: this.callParts.get(id) || 0,
      });
    }
    await this.state.storage.put('call_index', idx);
  }

  async writeCall(call) {
    const oldParts = this.callParts.get(call.id) || 0;
    const serialized = JSON.stringify(call);
    let newParts = 0;

    if (serialized.length <= INLINE_CALL_MAX_CHARS) {
      await this.state.storage.put(this.callKey(call.id), call);
      if (oldParts > 0) await this.deleteParts(call.id, oldParts);
    } else {
      const chunks = splitUtf16Safe(serialized, CHUNK_CHARS);
      newParts = chunks.length;
      const entries = {};
      for (let i = 0; i < chunks.length; i++) {
        entries[this.partKey(call.id, i)] = chunks[i];
      }
      entries[this.callKey(call.id)] = {
        ...summarizeCall(call),
        _chunked: true,
        parts: newParts,
        byteChars: serialized.length,
      };
      await this.putBatched(entries);
      if (oldParts > newParts) {
        const extra = [];
        for (let i = newParts; i < oldParts; i++) extra.push(this.partKey(call.id, i));
        await this.state.storage.delete(extra);
      }
    }

    this.callMeta.set(call.id, summarizeCall(call));
    this.callParts.set(call.id, newParts);
  }

  async readCall(id) {
    const rec = await this.state.storage.get(this.callKey(id));
    if (!rec) return null;
    if (!rec._chunked) return rec;
    const keys = [];
    for (let i = 0; i < rec.parts; i++) keys.push(this.partKey(id, i));
    let combined = '';
    for (let i = 0; i < keys.length; i += STORAGE_PUT_BATCH) {
      const slice = keys.slice(i, i + STORAGE_PUT_BATCH);
      const map = await this.state.storage.get(slice);
      for (const k of slice) {
        const chunk = map.get(k);
        if (typeof chunk !== 'string') {
          return {
            ...summarizeCall(rec),
            status: TERMINAL_STATUSES.has(rec.status) ? rec.status : 'error',
            result: { error: 'Stored call chunk missing; payload was pruned or incomplete.' },
          };
        }
        combined += chunk;
      }
    }
    try {
      return JSON.parse(combined);
    } catch {
      return {
        ...summarizeCall(rec),
        result: { error: 'Corrupted stored call payload.' },
      };
    }
  }

  async deleteCallById(id) {
    const parts = this.callParts.get(id) || 0;
    const keys = [this.callKey(id)];
    for (let i = 0; i < parts; i++) keys.push(this.partKey(id, i));
    for (let i = 0; i < keys.length; i += STORAGE_PUT_BATCH) {
      await this.state.storage.delete(keys.slice(i, i + STORAGE_PUT_BATCH));
    }
    this.callMeta.delete(id);
    this.callParts.delete(id);
  }

  async pruneCalls() {
    let changed = false;

    // 1. Trim payloads on older completed calls so SQLite stays tiny across hours of work
    let finishedSeen = 0;
    for (const id of this.callOrder) {
      const meta = this.callMeta.get(id);
      if (!meta || !TERMINAL_STATUSES.has(meta.status)) continue;
      finishedSeen += 1;
      if (finishedSeen > MAX_FULL_PAYLOAD_CALLS && !meta.trimmed) {
        const full = await this.readCall(id);
        if (full && !full.trimmed) {
          await this.writeCall(trimCallRecord(full));
          changed = true;
        }
      }
    }

    // 2. Evict oldest finished calls when exceeding MAX_CALLS_PER_SESSION
    if (this.callOrder.length > MAX_CALLS_PER_SESSION) {
      for (let i = this.callOrder.length - 1; i >= 0 && this.callOrder.length > MAX_CALLS_PER_SESSION; i--) {
        const id = this.callOrder[i];
        const meta = this.callMeta.get(id);
        if (!meta || TERMINAL_STATUSES.has(meta.status)) {
          this.callOrder.splice(i, 1);
          await this.deleteCallById(id);
          changed = true;
        }
      }
    }

    return changed;
  }

  async getPendingApprovals() {
    const list = [];
    for (const id of this.callOrder) {
      const meta = this.callMeta.get(id);
      if (meta && meta.status === 'pending_approval') {
        const full = await this.readCall(id);
        if (full) list.push(full);
      }
    }
    return list;
  }

  auth(req) {
    const tok = extractBearer(req);
    if (!this.session || !tok) return null;
    if (ctEqual(tok, this.session.hostToken)) return 'host';
    if (ctEqual(tok, this.session.agentToken)) return 'agent';
    return null;
  }

  isHostOnline() {
    if (!this.session || !this.session.host || this.session.revoked) return false;
    return Date.now() - this.session.host.lastHeartbeatAt <= HOST_HEARTBEAT_TTL_MS;
  }

  async snapshot(role) {
    const s = this.session;
    const pendingApprovals = await this.getPendingApprovals();
    return {
      id: s.id,
      name: s.name,
      pairingCode: s.pairingCode,
      permissionMode: s.permissionMode,
      blockedPatterns: s.blockedPatterns,
      revoked: s.revoked,
      createdAt: s.createdAt,
      updatedAt: s.updatedAt,
      host: s.host,
      hostOnline: this.isHostOnline(),
      pendingApprovals,
      role,
      ...(role === 'host' ? { agentToken: s.agentToken } : {}),
    };
  }

  notifyPollWaiters() {
    if (this.pollWaiters.size === 0) return;
    const list = [...this.pollWaiters];
    this.pollWaiters.clear();
    for (const wake of list) wake();
  }

  waitForWork(timeoutMs = 25_000) {
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        this.pollWaiters.delete(wake);
        resolve();
      }, timeoutMs);
      const wake = () => {
        clearTimeout(timer);
        this.pollWaiters.delete(wake);
        resolve();
      };
      this.pollWaiters.add(wake);
    });
  }

  async claimQueuedCalls(now) {
    const claimed = [];
    let indexDirty = false;
    for (let i = this.callOrder.length - 1; i >= 0; i--) {
      const id = this.callOrder[i];
      const meta = this.callMeta.get(id);
      if (!meta) continue;
      if (meta.status === 'running' && now - (meta.startedAt || meta.updatedAt || meta.createdAt) > STALE_RUNNING_CALL_MS) {
        const stale = await this.readCall(id);
        if (stale && stale.status === 'running') {
          stale.status = 'error';
          stale.result = { error: 'Tool call timed out without a result from Deskline Host.' };
          stale.completedAt = now;
          stale.updatedAt = now;
          stale.durationMs = Math.max(0, now - (stale.startedAt || stale.createdAt));
          await this.writeCall(stale);
          this.notifyCallDone(stale);
          indexDirty = true;
        }
        continue;
      }
      if (meta.status === 'queued' && claimed.length < 5) {
        const c = await this.readCall(id);
        if (c && c.status === 'queued') {
          c.status = 'running';
          c.startedAt = now;
          c.updatedAt = now;
          await this.writeCall(c);
          claimed.push({ ...c });
          indexDirty = true;
        }
      }
    }
    return { claimed, indexDirty };
  }

  notifyCallDone(call) {
    const set = this.waiters.get(call.id);
    if (!set) return;
    this.waiters.delete(call.id);
    for (const resolve of set) resolve({ ...call });
  }

  async waitForCall(callId, timeoutMs = 40_000) {
    const meta = this.callMeta.get(callId);
    if (meta && TERMINAL_STATUSES.has(meta.status)) {
      return await this.readCall(callId);
    }
    return new Promise((resolve) => {
      let set = this.waiters.get(callId);
      if (!set) {
        set = new Set();
        this.waiters.set(callId, set);
      }
      const timer = setTimeout(() => {
        set.delete(handler);
        if (set.size === 0) this.waiters.delete(callId);
        resolve(null);
      }, timeoutMs);
      const handler = (call) => {
        clearTimeout(timer);
        resolve(call);
      };
      set.add(handler);
    });
  }

  async fetch(req) {
    try {
      return await this.handleFetch(req);
    } catch (err) {
      console.error('RelaySessionDO error:', err?.stack || err);
      return jsonResp(
        {
          ok: false,
          error: err?.message ? `Relay error: ${err.message}` : 'Internal relay error.',
          code: 'RELAY_DO_ERROR',
        },
        500
      );
    }
  }

  async handleFetch(req) {
    const url = new URL(req.url);
    const parts = url.pathname.split('/').filter(Boolean); // ['api','relay',id,action?]
    const action = parts[3] || '';
    const method = req.method.toUpperCase();

    if (method === 'OPTIONS') return new Response(null, { status: 204, headers: CORS_HEADERS });

    await this.ensureLoaded();

    // Internal init from Worker router on POST /api/relay/sessions
    if (action === '__init' && method === 'POST') {
      const body = await req.json();
      const now = Date.now();
      const mode =
        body.permissionMode === 'ask' || body.permissionMode === 'auto_safe' || body.permissionMode === 'full_access'
          ? body.permissionMode
          : 'auto_safe';
      this.session = {
        id: body.id,
        name: String(body.name || 'Deskline Host').slice(0, 60),
        pairingCode: makePairingCode(),
        hostToken: makeRandomB64(24),
        agentToken: makeRandomB64(24),
        permissionMode: mode,
        blockedPatterns: [...DEFAULT_BLOCKED_PATTERNS],
        revoked: false,
        createdAt: now,
        updatedAt: now,
        host: null,
      };
      this.callOrder = [];
      this.callMeta.clear();
      this.callParts.clear();
      await this.saveSessionMeta();
      await this.saveCallIndex();
      return jsonResp(
        {
          session: await this.snapshot('host'),
          hostToken: this.session.hostToken,
          agentToken: this.session.agentToken,
        },
        201
      );
    }

    if (!this.session) {
      return jsonResp({ error: 'Session not found.' }, 404);
    }

    const role = this.auth(req);
    if (!role) {
      if (action === 'mcp') {
        return jsonResp({ jsonrpc: '2.0', id: null, error: { code: -32001, message: 'Unauthorized.' } }, 401);
      }
      return jsonResp({ error: 'Unauthorized.' }, 401);
    }

    // GET /api/relay/:id
    if (action === '' && method === 'GET') {
      return jsonResp({ session: await this.snapshot(role) });
    }

    // PATCH /api/relay/:id (host only)
    if (action === '' && method === 'PATCH') {
      if (role !== 'host') return jsonResp({ error: 'Host authorization required.' }, 403);
      const patch = await req.json().catch(() => ({}));
      if (typeof patch.name === 'string' && patch.name.trim()) this.session.name = patch.name.trim().slice(0, 60);
      if (patch.permissionMode === 'ask' || patch.permissionMode === 'auto_safe' || patch.permissionMode === 'full_access') {
        this.session.permissionMode = patch.permissionMode;
      }
      if (Array.isArray(patch.blockedPatterns)) {
        this.session.blockedPatterns = patch.blockedPatterns.map((p) => String(p).trim()).filter(Boolean).slice(0, 60);
      }
      if (patch.rotateAgentToken === true) {
        this.session.agentToken = makeRandomB64(24);
      }
      let indexDirty = false;
      if (patch.revoked === true) {
        this.session.revoked = true;
        const now = Date.now();
        for (const id of this.callOrder) {
          const meta = this.callMeta.get(id);
          if (meta && (meta.status === 'pending_approval' || meta.status === 'queued' || meta.status === 'running')) {
            const c = await this.readCall(id);
            if (c) {
              c.status = 'denied';
              c.reason = 'Session revoked by host.';
              c.updatedAt = now;
              c.completedAt = now;
              c.result = { error: c.reason };
              await this.writeCall(c);
              this.notifyCallDone(c);
              indexDirty = true;
            }
          }
        }
      }
      this.session.updatedAt = Date.now();
      await this.saveSessionMeta();
      if (indexDirty) await this.saveCallIndex();
      if (patch.revoked === true) this.notifyPollWaiters();
      return jsonResp({ session: await this.snapshot('host') });
    }

    if (this.session.revoked && action !== 'heartbeat' && action !== 'poll' && action !== 'result' && action !== 'mcp') {
      return jsonResp({ error: 'Session has been revoked.' }, 410);
    }

    // POST /api/relay/:id/heartbeat (host only) — writes ONLY tiny session metadata
    if (action === 'heartbeat' && method === 'POST') {
      if (role !== 'host') return jsonResp({ error: 'Host authorization required.' }, 403);
      if (this.session.revoked) return jsonResp({ error: 'Session has been revoked.' }, 410);
      const body = await req.json().catch(() => ({}));
      const now = Date.now();
      this.session.host = {
        transport: body.transport === 'desktop' ? 'desktop' : body.transport === 'browser' ? 'browser' : 'daemon',
        hostname: String(body.hostname || 'local-host').slice(0, 80),
        platform: String(body.platform || 'local').slice(0, 60),
        workspaceRoot: String(body.workspaceRoot || '.').slice(0, 260),
        fullAccess: Boolean(body.fullAccess),
        connectedAt: this.session.host?.connectedAt || now,
        lastHeartbeatAt: now,
        nodeVersion: body.nodeVersion ? String(body.nodeVersion).slice(0, 40) : undefined,
        gitBranch: body.gitBranch ? String(body.gitBranch).slice(0, 80) : undefined,
      };
      this.session.updatedAt = now;
      await this.saveSessionMeta();
      const pendingApprovals = await this.getPendingApprovals();
      return jsonResp({ ok: true, host: this.session.host, pendingApprovals });
    }

    // GET /api/relay/:id/poll (host only, supports ?wait=25000 long-polling)
    if (action === 'poll' && method === 'GET') {
      if (role !== 'host') return jsonResp({ error: 'Host authorization required.' }, 403);
      if (this.session.revoked) return jsonResp({ error: 'Session has been revoked.' }, 410);
      const waitMs = Math.min(25_000, Math.max(0, Number(url.searchParams.get('wait') || 0) || 0));
      let now = Date.now();
      let { claimed, indexDirty } = await this.claimQueuedCalls(now);

      if (claimed.length === 0 && waitMs > 0 && !this.session.revoked) {
        await this.waitForWork(waitMs);
        if (this.session.revoked) return jsonResp({ error: 'Session has been revoked.' }, 410);
        now = Date.now();
        const second = await this.claimQueuedCalls(now);
        claimed = second.claimed;
        indexDirty = indexDirty || second.indexDirty;
      }

      // Refresh host liveness on poll return so long-polling keeps the host online with fewer requests
      if (this.session.host) {
        this.session.host.lastHeartbeatAt = now;
        await this.saveSessionMeta();
      }
      if (indexDirty) {
        this.session.updatedAt = now;
        if (!this.session.host) await this.saveSessionMeta();
        await this.saveCallIndex();
      }
      const pendingApprovals = await this.getPendingApprovals();
      return jsonResp({ calls: claimed, pendingApprovals });
    }

    // POST /api/relay/:id/approve (host only)
    if (action === 'approve' && method === 'POST') {
      if (role !== 'host') return jsonResp({ error: 'Host authorization required.' }, 403);
      if (this.session.revoked) return jsonResp({ error: 'Session has been revoked.' }, 410);
      const body = await req.json().catch(() => ({}));
      const callId = typeof body.callId === 'string' ? body.callId : '';
      if (!callId || !this.callMeta.has(callId)) return jsonResp({ error: 'Tool call not found.' }, 404);
      const call = await this.readCall(callId);
      if (!call) return jsonResp({ error: 'Tool call not found.' }, 404);
      if (call.status === 'pending_approval') {
        const now = Date.now();
        call.status = body.approve ? 'queued' : 'denied';
        call.updatedAt = now;
        if (!body.approve) {
          call.reason = String(body.reason || 'Denied by host.');
          call.completedAt = now;
          call.durationMs = now - call.createdAt;
          call.result = { error: call.reason };
          await this.writeCall(call);
          this.notifyCallDone(call);
        } else {
          call.reason = 'Approved by host.';
          await this.writeCall(call);
        }
        this.session.updatedAt = now;
        await this.saveSessionMeta();
        await this.saveCallIndex();
        if (body.approve) this.notifyPollWaiters();
      }
      return jsonResp({ call });
    }

    // POST /api/relay/:id/chunk (host only) — updates ONLY that single call
    if (action === 'chunk' && method === 'POST') {
      if (role !== 'host') return jsonResp({ error: 'Host authorization required.' }, 403);
      if (this.session.revoked) return jsonResp({ error: 'Session has been revoked.' }, 410);
      const body = await req.json().catch(() => ({}));
      const callId = typeof body.callId === 'string' ? body.callId : '';
      if (!callId || !this.callMeta.has(callId)) return jsonResp({ error: 'Tool call not found.' }, 404);
      const call = await this.readCall(callId);
      if (!call) return jsonResp({ error: 'Tool call not found.' }, 404);
      if (!TERMINAL_STATUSES.has(call.status)) {
        const prevParts = this.callParts.get(callId) || 0;
        const stream = body.stream === 'stderr' ? 'stderr' : 'stdout';
        const prev = call.result || {};
        const existing = prev[stream] || '';
        call.result = { ...prev, [stream]: (existing + String(body.data || '')).slice(-512_000) };
        call.updatedAt = Date.now();
        await this.writeCall(call);
        const nextParts = this.callParts.get(callId) || 0;
        if (nextParts !== prevParts) {
          await this.saveCallIndex();
        }
      }
      return jsonResp({ ok: true });
    }

    // GET /api/relay/:id/calls/:callId (agent or host — poll long-running calls)
    if (action === 'calls' && parts[4] && method === 'GET') {
      const callId = parts[4];
      if (!this.callMeta.has(callId)) return jsonResp({ error: 'Tool call not found.' }, 404);
      const call = await this.readCall(callId);
      if (!call) return jsonResp({ error: 'Tool call not found.' }, 404);
      return jsonResp({ call });
    }

    // POST /api/relay/:id/result (host only)
    if (action === 'result' && method === 'POST') {
      if (role !== 'host') return jsonResp({ error: 'Host authorization required.' }, 403);
      if (this.session.revoked) return jsonResp({ error: 'Session has been revoked.' }, 410);
      const raw = await req.text();
      if (raw.length > MAX_BODY_BYTES + 1024 * 1024) {
        return jsonResp({ error: 'Result payload exceeds limit.' }, 413);
      }
      let body = {};
      try {
        body = JSON.parse(raw);
      } catch {
        return jsonResp({ error: 'Invalid JSON body.' }, 400);
      }
      const callId = typeof body.callId === 'string' ? body.callId : '';
      if (!callId || !this.callMeta.has(callId)) return jsonResp({ error: 'Tool call not found.' }, 404);
      const call = await this.readCall(callId);
      if (!call) return jsonResp({ error: 'Tool call not found.' }, 404);
      const now = Date.now();
      call.status = body.ok === false ? 'error' : 'completed';
      call.result = body.result && typeof body.result === 'object' ? body.result : { message: String(body.result ?? '') };
      call.completedAt = now;
      call.updatedAt = now;
      call.durationMs = Math.max(0, now - (call.startedAt || call.createdAt));
      call.trimmed = false;
      this.session.updatedAt = now;
      await this.writeCall(call);
      await this.pruneCalls();
      await this.saveSessionMeta();
      await this.saveCallIndex();
      this.notifyCallDone(call);
      return jsonResp({ ok: true, call: summarizeCall(call) });
    }

    // POST /api/relay/:id/call (agent or host)
    if (action === 'call' && method === 'POST') {
      if (this.session.revoked) return jsonResp({ error: 'Session has been revoked.' }, 410);
      const raw = await req.text();
      if (raw.length > MAX_BODY_BYTES) return jsonResp({ error: 'Payload exceeds 10 MB limit.' }, 413);
      let body;
      try {
        body = JSON.parse(raw);
      } catch {
        return jsonResp({ error: 'Invalid JSON body.' }, 400);
      }
      const tool = typeof body.tool === 'string' ? body.tool : '';
      if (!TOOL_NAME_SET.has(tool)) {
        return jsonResp({ error: `Unsupported tool "${tool}".` }, 400);
      }
      const args = body.args && typeof body.args === 'object' && !Array.isArray(body.args) ? body.args : {};
      const source = typeof body.source === 'string' && body.source.trim() ? body.source.trim().slice(0, 48) : 'cloud-agent';

      const decision = evaluatePolicy(tool, args, this.session.permissionMode, this.session.blockedPatterns);
      const status =
        decision.action === 'blocked'
          ? 'blocked'
          : decision.action === 'auto_approve'
            ? 'queued'
            : 'pending_approval';
      const now = Date.now();
      const record = {
        id: makeRandomB64(8),
        tool,
        args,
        source,
        status,
        createdAt: now,
        updatedAt: now,
        reason: decision.reason,
        ...(status === 'blocked' ? { completedAt: now, durationMs: 0, result: { error: decision.reason } } : {}),
      };
      this.callOrder.unshift(record.id);
      this.session.updatedAt = now;
      await this.writeCall(record);
      await this.pruneCalls();
      await this.saveSessionMeta();
      await this.saveCallIndex();
      if (status === 'queued') this.notifyPollWaiters();

      const wait = url.searchParams.get('wait') === 'true';
      if (wait && status !== 'blocked') {
        const resolved = await this.waitForCall(record.id, 40_000);
        if (resolved) return jsonResp({ ok: resolved.status === 'completed', call: resolved, waited: true });
        return jsonResp(
          {
            ok: false,
            call: summarizeCall(record),
            waited: true,
            timeout: true,
            note: 'Still pending approval or waiting for Deskline Host to respond.',
          },
          202
        );
      }
      return jsonResp({ ok: status !== 'blocked', call: record }, status === 'blocked' ? 403 : 201);
    }

    // POST /api/relay/:id/mcp (JSON-RPC 2.0)
    if (action === 'mcp' && method === 'POST') {
      if (this.session.revoked) {
        return jsonResp({ jsonrpc: '2.0', id: null, error: { code: -32002, message: 'Session revoked.' } }, 410);
      }
      let rpc;
      try {
        rpc = await req.json();
      } catch {
        return jsonResp({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error.' } }, 400);
      }
      const rpcId = rpc.id ?? null;
      const rpcMethod = rpc.method;
      if (rpcMethod === 'initialize') {
        return jsonResp({
          jsonrpc: '2.0',
          id: rpcId,
          result: {
            protocolVersion: '2025-03-26',
            serverInfo: { name: 'deskline-relay-cf', version: '2.2.0' },
            capabilities: { tools: {} },
          },
        });
      }
      if (rpcMethod === 'notifications/initialized' || (typeof rpcMethod === 'string' && rpcMethod.startsWith('notifications/'))) {
        return new Response(null, { status: 202, headers: CORS_HEADERS });
      }
      if (rpcMethod === 'ping') {
        return jsonResp({ jsonrpc: '2.0', id: rpcId, result: {} });
      }
      if (rpcMethod === 'tools/list') {
        return jsonResp({ jsonrpc: '2.0', id: rpcId, result: { tools: TOOL_SPECS } });
      }
      if (rpcMethod === 'tools/call') {
        const params = rpc.params || {};
        const tool = typeof params.name === 'string' ? params.name : '';
        if (!TOOL_NAME_SET.has(tool)) {
          return jsonResp({ jsonrpc: '2.0', id: rpcId, error: { code: -32602, message: `Unsupported tool "${tool}".` } });
        }
        const args = params.arguments && typeof params.arguments === 'object' ? params.arguments : {};
        const decision = evaluatePolicy(tool, args, this.session.permissionMode, this.session.blockedPatterns);
        if (decision.action === 'blocked') {
          return jsonResp({
            jsonrpc: '2.0',
            id: rpcId,
            result: { isError: true, content: [{ type: 'text', text: decision.reason }] },
          });
        }
        const now = Date.now();
        const record = {
          id: makeRandomB64(8),
          tool,
          args,
          source: 'mcp-client',
          status: decision.action === 'auto_approve' ? 'queued' : 'pending_approval',
          createdAt: now,
          updatedAt: now,
          reason: decision.reason,
        };
        this.callOrder.unshift(record.id);
        this.session.updatedAt = now;
        await this.writeCall(record);
        await this.pruneCalls();
        await this.saveSessionMeta();
        await this.saveCallIndex();
        if (record.status === 'queued') this.notifyPollWaiters();

        const resolved = await this.waitForCall(record.id, 40_000);
        if (!resolved) {
          return jsonResp({
            jsonrpc: '2.0',
            id: rpcId,
            result: {
              isError: false,
              content: [{ type: 'text', text: JSON.stringify({ callId: record.id, status: record.status, message: 'Waiting for Deskline Host approval or execution.' }, null, 2) }],
            },
          });
        }
        return jsonResp({
          jsonrpc: '2.0',
          id: rpcId,
          result: {
            isError: resolved.status !== 'completed',
            content: [{ type: 'text', text: JSON.stringify(resolved.result ?? { status: resolved.status }, null, 2) }],
          },
        });
      }
      return jsonResp({ jsonrpc: '2.0', id: rpcId, error: { code: -32601, message: `Method "${String(rpcMethod)}" not found.` } });
    }

    return jsonResp({ error: 'Not found.' }, 404);
  }
}

export default {
  async fetch(req, env) {
    try {
      const url = new URL(req.url);
      const method = req.method.toUpperCase();

      if (method === 'OPTIONS') return new Response(null, { status: 204, headers: CORS_HEADERS });

      if (method === 'GET' && url.pathname === '/') {
        return new Response(landingHtml(url.origin), {
          headers: { 'Content-Type': 'text/html; charset=utf-8', ...CORS_HEADERS },
        });
      }

      if (method === 'GET' && (url.pathname === '/health' || url.pathname === '/api/health')) {
        return jsonResp({ ok: true, name: 'Deskline Relay (Cloudflare Workers)', version: '2.2.0', toolCount: TOOL_SPECS.length });
      }

      if (method === 'GET' && (url.pathname === '/desk' || url.pathname === '/api/daemon/desk')) {
        return new Response(deskHelperScript(), {
          headers: { 'Content-Type': 'text/x-shellscript; charset=utf-8', ...CORS_HEADERS },
        });
      }

      if (method === 'POST' && url.pathname === '/api/relay/sessions') {
        const body = await req.json().catch(() => ({}));
        const id = makeRandomB64(9);
        const stub = env.RELAY_SESSIONS.get(env.RELAY_SESSIONS.idFromName(id));
        const initReq = new Request(`${url.origin}/api/relay/${id}/__init`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ id, name: body.name, permissionMode: body.permissionMode }),
        });
        return await stub.fetch(initReq);
      }

      const parts = url.pathname.split('/').filter(Boolean);
      if (parts[0] === 'api' && parts[1] === 'relay' && parts[2]) {
        const id = parts[2];
        const stub = env.RELAY_SESSIONS.get(env.RELAY_SESSIONS.idFromName(id));
        return await stub.fetch(req);
      }

      return jsonResp({ error: 'Not found.' }, 404);
    } catch (err) {
      console.error('Worker fetch error:', err?.stack || err);
      return jsonResp(
        {
          ok: false,
          error: err?.message ? `Worker error: ${err.message}` : 'Internal worker error.',
          code: 'RELAY_WORKER_ERROR',
        },
        500
      );
    }
  },
};
