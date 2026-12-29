export function getDaemonScriptSource(): string {
  return `#!/usr/bin/env node
/**
 * Deskline Local Host Daemon (zero dependencies, Node.js 18+)
 * Connects outbound to your Deskline relay and executes approved tool calls
 * directly on your local computer.
 *
 * Usage:
 *   DESKLINE_URL="https://..." \\
 *   DESKLINE_SESSION="<session-id>" \\
 *   DESKLINE_HOST_TOKEN="<host-token>" \\
 *   node deskline-agent.mjs [--cwd ./my-project] [--full-access]
 */

import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { spawn, execSync } from 'node:child_process';
import readline from 'node:readline/promises';

const args = process.argv.slice(2);
function getFlagValue(flag) {
  const idx = args.indexOf(flag);
  return idx >= 0 && args[idx + 1] ? args[idx + 1] : undefined;
}

const RELAY_URL = (getFlagValue('--url') || process.env.DESKLINE_URL || '').replace(/\\/+$/, '');
const SESSION_ID = getFlagValue('--session') || process.env.DESKLINE_SESSION || '';
const HOST_TOKEN = getFlagValue('--token') || process.env.DESKLINE_HOST_TOKEN || '';
const FULL_ACCESS = args.includes('--full-access') || process.env.DESKLINE_FULL_ACCESS === '1';
const PROMPT_LOCAL = args.includes('--confirm-local');
const WORKSPACE_ROOT = path.resolve(getFlagValue('--cwd') || process.env.DESKLINE_CWD || process.cwd());

const IGNORED_DIRS = new Set(['node_modules', '.git', '.next', 'dist', 'build', '.turbo', '.cache']);
const MAX_OUTPUT_CHARS = 120_000;

if (!RELAY_URL || !SESSION_ID || !HOST_TOKEN) {
  console.error('Missing required configuration.');
  console.error('Provide DESKLINE_URL, DESKLINE_SESSION, and DESKLINE_HOST_TOKEN (or --url / --session / --token).');
  process.exit(1);
}

const HEADERS = {
  'Authorization': \`Bearer \${HOST_TOKEN}\`,
  'Content-Type': 'application/json',
};

let stopped = false;
process.on('SIGINT', () => {
  stopped = true;
  console.log('\\nDeskline daemon stopping...');
  process.exit(0);
});

function resolveSafePath(targetPath = '.') {
  const resolved = path.resolve(WORKSPACE_ROOT, targetPath);
  if (FULL_ACCESS) return resolved;
  if (resolved === WORKSPACE_ROOT || resolved.startsWith(WORKSPACE_ROOT + path.sep)) {
    return resolved;
  }
  throw new Error(\`Path "\${targetPath}" is outside workspace root "\${WORKSPACE_ROOT}". Restart with --full-access to allow system-wide access.\`);
}

function getGitBranch() {
  try {
    return execSync('git rev-parse --abbrev-ref HEAD', {
      cwd: WORKSPACE_ROOT,
      stdio: ['ignore', 'pipe', 'ignore'],
      timeout: 3000,
    }).toString().trim();
  } catch {
    return undefined;
  }
}

function trimOutput(text) {
  if (text.length <= MAX_OUTPUT_CHARS) return text;
  return text.slice(0, MAX_OUTPUT_CHARS) + \`\\n... [truncated \${text.length - MAX_OUTPUT_CHARS} chars]\`;
}

function buildLineDiff(before, after) {
  const aLines = before.split('\\n');
  const bLines = after.split('\\n');
  const out = [];
  const max = Math.max(aLines.length, bLines.length);
  for (let i = 0; i < max; i++) {
    if (aLines[i] === bLines[i]) {
      if (aLines[i] !== undefined) out.push('  ' + aLines[i]);
    } else {
      if (aLines[i] !== undefined) out.push('- ' + aLines[i]);
      if (bLines[i] !== undefined) out.push('+ ' + bLines[i]);
    }
  }
  return out.slice(0, 400).join('\\n');
}

async function postChunk(callId, stream, data) {
  if (!callId || !data) return;
  try {
    await fetch(\`\${RELAY_URL}/api/relay/\${SESSION_ID}/chunk\`, {
      method: 'POST',
      headers: HEADERS,
      body: JSON.stringify({ callId, stream, data: String(data).slice(0, 16_384) }),
    });
  } catch {
    // Best-effort live streaming
  }
}

async function execShell(command, cwd, timeoutMs = 60_000, callId = '') {
  const targetCwd = cwd ? resolveSafePath(cwd) : WORKSPACE_ROOT;
  const clampedTimeout = Math.max(1000, Math.min(300_000, Number(timeoutMs) || 60_000));
  return await new Promise((resolve) => {
    const child = spawn(command, {
      cwd: targetCwd,
      shell: true,
      env: process.env,
    });
    let stdout = '';
    let stderr = '';
    let timedOut = false;

    const timer = setTimeout(() => {
      timedOut = true;
      child.kill('SIGTERM');
      setTimeout(() => child.kill('SIGKILL'), 2000);
    }, clampedTimeout);

    child.stdout.on('data', (chunk) => {
      const text = chunk.toString('utf8');
      stdout = trimOutput(stdout + text);
      void postChunk(callId, 'stdout', text);
    });
    child.stderr.on('data', (chunk) => {
      const text = chunk.toString('utf8');
      stderr = trimOutput(stderr + text);
      void postChunk(callId, 'stderr', text);
    });
    child.on('error', (err) => {
      clearTimeout(timer);
      resolve({ stdout, stderr: err.message, exitCode: 1 });
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      if (timedOut) {
        stderr = (stderr ? stderr + '\\n' : '') + \`Command timed out after \${clampedTimeout}ms\`;
      }
      resolve({ stdout, stderr, exitCode: code ?? (timedOut ? 124 : 0) });
    });
  });
}

async function listDirectory(relPath = '.', recursive = false, out = [], depth = 0) {
  const abs = resolveSafePath(relPath);
  const dirents = await fs.readdir(abs, { withFileTypes: true });
  for (const dirent of dirents) {
    if (IGNORED_DIRS.has(dirent.name)) continue;
    const itemAbs = path.join(abs, dirent.name);
    const itemRel = path.relative(WORKSPACE_ROOT, itemAbs) || dirent.name;
    if (dirent.isDirectory()) {
      out.push({ name: dirent.name, path: itemRel, type: 'directory' });
      if (recursive && depth < 4 && out.length < 300) {
        await listDirectory(itemRel, true, out, depth + 1);
      }
    } else {
      const stat = await fs.stat(itemAbs).catch(() => null);
      out.push({ name: dirent.name, path: itemRel, type: 'file', size: stat?.size });
    }
    if (out.length >= 300) break;
  }
  return out;
}

async function searchInWorkspace(query, startPath = '.', maxResults = 50) {
  const needle = query.toLowerCase();
  const matches = [];
  async function walk(dirAbs, depth) {
    if (matches.length >= maxResults || depth > 6) return;
    const entries = await fs.readdir(dirAbs, { withFileTypes: true }).catch(() => []);
    for (const entry of entries) {
      if (matches.length >= maxResults) return;
      if (IGNORED_DIRS.has(entry.name)) continue;
      const full = path.join(dirAbs, entry.name);
      if (entry.isDirectory()) {
        await walk(full, depth + 1);
      } else if (entry.isFile()) {
        const stat = await fs.stat(full).catch(() => null);
        if (!stat || stat.size > 1_000_000) continue;
        const text = await fs.readFile(full, 'utf8').catch(() => null);
        if (!text || text.includes('\\u0000')) continue;
        const lines = text.split('\\n');
        for (let i = 0; i < lines.length; i++) {
          if (lines[i].toLowerCase().includes(needle)) {
            matches.push({
              path: path.relative(WORKSPACE_ROOT, full) || entry.name,
              line: i + 1,
              preview: lines[i].trim().slice(0, 180),
            });
            if (matches.length >= maxResults) return;
          }
        }
      }
    }
  }
  await walk(resolveSafePath(startPath), 0);
  return matches;
}

async function executeCall(call) {
  const { tool, args = {} } = call;
  if (PROMPT_LOCAL) {
    const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
    const answer = await rl.question(\`\\nAllow \${tool} \${JSON.stringify(args)}? [y/N] \`);
    rl.close();
    if (!answer.trim().toLowerCase().startsWith('y')) {
      return { error: 'Denied locally in daemon terminal.' };
    }
  }

  switch (tool) {
    case 'shell_exec':
      return await execShell(args.command, args.cwd, args.timeoutMs, call.id);
    case 'read_file': {
      const target = resolveSafePath(args.path);
      const raw = await fs.readFile(target, 'utf8');
      if (args.startLine || args.endLine) {
        const lines = raw.split('\\n');
        const start = Math.max(1, args.startLine || 1) - 1;
        const end = args.endLine ? Math.min(lines.length, args.endLine) : lines.length;
        return { content: trimOutput(lines.slice(start, end).join('\\n')) };
      }
      return { content: trimOutput(raw) };
    }
    case 'write_file': {
      const target = resolveSafePath(args.path);
      const previous = await fs.readFile(target, 'utf8').catch(() => '');
      await fs.mkdir(path.dirname(target), { recursive: true });
      await fs.writeFile(target, args.content, 'utf8');
      return {
        message: \`Wrote \${args.content.length} chars to \${args.path}\`,
        diff: buildLineDiff(previous, args.content),
      };
    }
    case 'edit_file': {
      const target = resolveSafePath(args.path);
      const previous = await fs.readFile(target, 'utf8');
      if (!previous.includes(args.oldText)) {
        throw new Error(\`oldText was not found in \${args.path}\`);
      }
      const next = previous.replace(args.oldText, args.newText);
      await fs.writeFile(target, next, 'utf8');
      return {
        message: \`Updated \${args.path}\`,
        diff: buildLineDiff(previous, next),
      };
    }
    case 'list_dir': {
      const entries = await listDirectory(args.path || '.', Boolean(args.recursive));
      return { entries };
    }
    case 'search_files': {
      const matches = await searchInWorkspace(args.query, args.path || '.', args.maxResults || 50);
      return { matches };
    }
    case 'move_file': {
      const src = resolveSafePath(args.path);
      const dst = resolveSafePath(args.destination);
      await fs.mkdir(path.dirname(dst), { recursive: true });
      await fs.rename(src, dst);
      return { message: \`Moved \${args.path} -> \${args.destination}\` };
    }
    case 'delete_file': {
      const target = resolveSafePath(args.path);
      await fs.unlink(target);
      return { message: \`Deleted \${args.path}\` };
    }
    case 'system_info': {
      return {
        system: {
          hostname: os.hostname(),
          platform: os.platform(),
          arch: os.arch(),
          nodeVersion: process.version,
          cwd: WORKSPACE_ROOT,
          workspaceRoot: WORKSPACE_ROOT,
          fullAccess: FULL_ACCESS,
          gitBranch: getGitBranch(),
        },
      };
    }
    default:
      throw new Error(\`Unknown tool: \${tool}\`);
  }
}

async function sendHeartbeat() {
  const res = await fetch(\`\${RELAY_URL}/api/relay/\${SESSION_ID}/heartbeat\`, {
    method: 'POST',
    headers: HEADERS,
    body: JSON.stringify({
      transport: 'daemon',
      hostname: os.hostname(),
      platform: \`\${os.platform()} (\${os.arch()})\`,
      workspaceRoot: WORKSPACE_ROOT,
      fullAccess: FULL_ACCESS,
      nodeVersion: process.version,
      gitBranch: getGitBranch(),
    }),
  });
  if (res.status === 401 || res.status === 403 || res.status === 410) {
    console.error('Session revoked or unauthorized. Exiting.');
    process.exit(1);
  }
}

async function pollLoop() {
  console.log(\`Deskline daemon connected to \${RELAY_URL}\`);
  console.log(\`Session:   \${SESSION_ID}\`);
  console.log(\`Workspace: \${WORKSPACE_ROOT}\`);
  console.log(\`Scope:     \${FULL_ACCESS ? 'Full filesystem access' : 'Scoped to workspace root'}\`);
  console.log('Press Ctrl+C anytime to disconnect immediately.\\n');

  await sendHeartbeat();
  setInterval(() => {
    if (!stopped) sendHeartbeat().catch(() => {});
  }, 8000).unref();

  while (!stopped) {
    try {
      const res = await fetch(\`\${RELAY_URL}/api/relay/\${SESSION_ID}/poll\`, {
        headers: HEADERS,
      });
      if (res.status === 410) {
        console.error('Session was revoked from the control console.');
        process.exit(0);
      }
      if (!res.ok) {
        await new Promise((r) => setTimeout(r, 2000));
        continue;
      }
      const data = await res.json();
      const calls = Array.isArray(data.calls) ? data.calls : [];
      for (const call of calls) {
        console.log(\`[run] \${call.tool} \${call.args?.command || call.args?.path || ''}\`);
        try {
          const result = await executeCall(call);
          await fetch(\`\${RELAY_URL}/api/relay/\${SESSION_ID}/result\`, {
            method: 'POST',
            headers: HEADERS,
            body: JSON.stringify({ callId: call.id, ok: !result.error, result }),
          });
        } catch (err) {
          await fetch(\`\${RELAY_URL}/api/relay/\${SESSION_ID}/result\`, {
            method: 'POST',
            headers: HEADERS,
            body: JSON.stringify({
              callId: call.id,
              ok: false,
              result: { error: err?.message || String(err) },
            }),
          });
        }
      }
    } catch (err) {
      console.error('[warn] Relay poll failed, retrying...', err?.message || err);
      await new Promise((r) => setTimeout(r, 2000));
    }
    await new Promise((r) => setTimeout(r, 650));
  }
}

pollLoop();
`;
}

export function getDeskBashHelperSource(): string {
  return `#!/usr/bin/env bash
# Deskline Cloud Agent Helper (no dependencies beyond curl + python3)
# Set DESKLINE_URL, DESKLINE_SESSION, and DESKLINE_AGENT_TOKEN in your environment.
set -euo pipefail

: "\${DESKLINE_URL:?Set DESKLINE_URL}"
: "\${DESKLINE_SESSION:?Set DESKLINE_SESSION}"
: "\${DESKLINE_AGENT_TOKEN:?Set DESKLINE_AGENT_TOKEN}"

CMD="\${1:-info}"
shift || true

python3 - "$CMD" "$@" <<'PY'
import json, os, sys, urllib.request

url = os.environ["DESKLINE_URL"].rstrip("/")
sid = os.environ["DESKLINE_SESSION"]
tok = os.environ["DESKLINE_AGENT_TOKEN"]
cmd = sys.argv[1]
rest = sys.argv[2:]

if cmd == "run":
    tool, args = "shell_exec", {"command": " ".join(rest)}
elif cmd == "read":
    tool, args = "read_file", {"path": rest[0]}
elif cmd == "ls":
    tool, args = "list_dir", {"path": rest[0] if rest else "."}
elif cmd == "search":
    tool, args = "search_files", {"query": rest[0], "path": rest[1] if len(rest) > 1 else "."}
elif cmd == "write":
    tool, args = "write_file", {"path": rest[0], "content": sys.stdin.read()}
elif cmd == "rm":
    tool, args = "delete_file", {"path": rest[0]}
elif cmd == "info":
    tool, args = "system_info", {}
else:
    sys.stderr.write("Usage: desk {info|ls|read|write|rm|search|run} [args]\\n")
    sys.exit(1)

req = urllib.request.Request(
    f"{url}/api/relay/{sid}/call?wait=true",
    data=json.dumps({"tool": tool, "args": args, "source": "desk-cli"}).encode("utf-8"),
    headers={"Authorization": f"Bearer {tok}", "Content-Type": "application/json", "User-Agent": "Deskline-CLI/2.0"},
    method="POST",
)
with urllib.request.urlopen(req, timeout=75) as res:
    payload = json.loads(res.read().decode("utf-8"))
    print(json.dumps(payload, indent=2))
PY
`;
}
