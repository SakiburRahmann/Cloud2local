export interface SnippetContext {
  origin: string;
  sessionId: string;
  pairingCode: string;
  hostToken: string;
  agentToken: string;
  workspaceRoot?: string;
}

export function buildDaemonRunCommand(ctx: SnippetContext, fullAccess: boolean): string {
  const flag = fullAccess ? ' --full-access' : '';
  return [
    `curl -fsSL "${ctx.origin}/api/daemon/download" -o deskline-agent.mjs`,
    `DESKLINE_URL="${ctx.origin}" DESKLINE_SESSION="${ctx.sessionId}" DESKLINE_HOST_TOKEN="${ctx.hostToken}" node deskline-agent.mjs${flag}`,
  ].join(' && \\\n  ');
}

export function buildDeskWrapperInstallCommand(ctx: SnippetContext): string {
  return [
    `curl -fsSL "${ctx.origin}/api/daemon/desk" -o /tmp/desk && chmod +x /tmp/desk`,
    `export DESKLINE_URL="${ctx.origin}"`,
    `export DESKLINE_SESSION="${ctx.sessionId}"`,
    `export DESKLINE_AGENT_TOKEN="${ctx.agentToken}"`,
    `/tmp/desk info`,
  ].join('\n');
}

export function buildDesktopDeepLink(ctx: SnippetContext): string {
  const params = new URLSearchParams({
    url: ctx.origin,
    session: ctx.sessionId,
    token: ctx.hostToken,
  });
  return `deskline://pair?${params.toString()}`;
}

export function buildSystemPromptSnippet(ctx: SnippetContext): string {
  return `You have direct access to my local computer through a live Deskline bridge.
Do NOT edit files or run project commands in your own cloud sandbox when working on my project — execute them on my computer through the bridge endpoint below.

Relay endpoint: POST ${ctx.origin}/api/relay/${ctx.sessionId}/call?wait=true
Authorization: Bearer ${ctx.agentToken}
Content-Type: application/json

Request body:
{ "tool": "<tool_name>", "args": { ... }, "source": "cloud-agent" }

Available tools:
- shell_exec: { "command": "npm test", "cwd": "." } (streams stdout/stderr live)
- pty_start / pty_write / pty_read / pty_kill: persistent interactive shell sessions (Desktop App)
- read_file / write_file / edit_file / move_file / delete_file: full filesystem operations
- list_dir / search_files: inspect and search project files
- git_status / git_diff: inspect git repository state (Desktop App)
- process_list / process_kill: manage running OS processes (Desktop App)
- clipboard_read / clipboard_write / open_app / screenshot: desktop controls (Desktop App)
- system_info: inspect OS, CPU/RAM, runtime, workspace root, and git branch

Always inspect the workspace with list_dir or system_info first, read files before editing, and verify changes by running build or test commands via shell_exec.`;
}

export function buildCurlSnippet(ctx: SnippetContext): string {
  return `# Run a terminal command directly on the paired laptop
curl -sS -X POST "${ctx.origin}/api/relay/${ctx.sessionId}/call?wait=true" \\
  -H "Authorization: Bearer ${ctx.agentToken}" \\
  -H "Content-Type: application/json" \\
  -d '{
    "tool": "shell_exec",
    "args": { "command": "git status && ls -la" },
    "source": "curl-client"
  }'`;
}

export function buildPythonSnippet(ctx: SnippetContext): string {
  return `import urllib.request, json

RELAY = "${ctx.origin}/api/relay/${ctx.sessionId}/call?wait=true"
TOKEN = "${ctx.agentToken}"

def local(tool: str, **args):
    req = urllib.request.Request(
        RELAY,
        data=json.dumps({"tool": tool, "args": args, "source": "python-agent"}).encode(),
        headers={
            "Authorization": f"Bearer {TOKEN}",
            "Content-Type": "application/json",
            "User-Agent": "Deskline-CLI/2.0",
        },
        method="POST",
    )
    with urllib.request.urlopen(req, timeout=75) as res:
        return json.loads(res.read().decode())

print(local("system_info"))
print(local("list_dir", path="."))
print(local("shell_exec", command="npm test"))`;
}

export function buildMcpConfigSnippet(ctx: SnippetContext): string {
  return JSON.stringify(
    {
      mcpServers: {
        deskline: {
          type: 'http',
          url: `${ctx.origin}/api/relay/${ctx.sessionId}/mcp`,
          headers: {
            Authorization: `Bearer ${ctx.agentToken}`,
          },
        },
      },
    },
    null,
    2
  );
}

export function buildZaiPromptSnippet(ctx: SnippetContext): string {
  return `Connect to my local computer instead of your cloud container.
Pairing code: ${ctx.pairingCode}

In your cloud sandbox terminal, save this helper and use it for all file and shell operations on my laptop:

curl -fsSL "${ctx.origin}/api/daemon/desk" -o /tmp/desk && chmod +x /tmp/desk
export DESKLINE_URL="${ctx.origin}"
export DESKLINE_SESSION="${ctx.sessionId}"
export DESKLINE_AGENT_TOKEN="${ctx.agentToken}"

Usage examples:
  /tmp/desk info
  /tmp/desk ls .
  /tmp/desk read package.json
  /tmp/desk run "npm run test"
  /tmp/desk search "useState"

Every command returns real output from my physical computer.`;
}
