const tauri = window.__TAURI__;
const invoke = tauri?.core?.invoke;
const listen = tauri?.event?.listen;
const openDialog = tauri?.dialog?.open;

const DEFAULT_RELAY = 'https://deskline-relay.deskline-sakib.workers.dev';

const statusLabel = document.getElementById('status-label');
const workspaceInput = document.getElementById('workspace-root');
const browseBtn = document.getElementById('browse-btn');
const permissionSelect = document.getElementById('permission-mode');
const fullAccessInput = document.getElementById('full-access');
const startOnlineBtn = document.getElementById('start-online-btn');
const startTailscaleBtn = document.getElementById('start-tailscale-btn');
const startLocalBtn = document.getElementById('start-local-btn');
const stopBtn = document.getElementById('stop-btn');
const tunnelHint = document.getElementById('tunnel-hint');

const approvalsPanel = document.getElementById('approvals-panel');
const approvalsList = document.getElementById('approvals-list');

const connectPanel = document.getElementById('connect-panel');
const localWarning = document.getElementById('local-warning');
const activeUrlEl = document.getElementById('active-url');
const rotateTokenBtn = document.getElementById('rotate-token-btn');
const copySnippetBtn = document.getElementById('copy-snippet-btn');
const snippetOutput = document.getElementById('snippet-output');
const tabButtons = Array.from(document.querySelectorAll('.tab'));

const logOutput = document.getElementById('log-output');
const clearLogBtn = document.getElementById('clear-log-btn');

// Advanced manual relay elements
const quickPasteInput = document.getElementById('quick-paste');
const applyPasteBtn = document.getElementById('apply-paste-btn');
const relayInput = document.getElementById('relay-url');
const sessionInput = document.getElementById('session-id');
const tokenInput = document.getElementById('host-token');
const relayConnectBtn = document.getElementById('relay-connect-btn');
const relayDisconnectBtn = document.getElementById('relay-disconnect-btn');

const STORAGE_WORKSPACE = 'deskline-last-workspace';
const STORAGE_MODE = 'deskline-permission-mode';
const STORAGE_RELAY = 'deskline-last-relay-url';

const state = {
  mode: 'idle', // 'idle' | 'connecting' | 'relay_online' | 'tailscale_online' | 'local_running'
  relayUrl: DEFAULT_RELAY,
  sessionId: '',
  localUrl: '',
  publicUrl: '',
  agentToken: '',
  activeTab: 'prompt',
  approvals: new Map(),
};

function appendLog(line) {
  const stamp = new Date().toLocaleTimeString();
  const base = logOutput.textContent.startsWith('Ready.') ? '' : logOutput.textContent + '\n';
  logOutput.textContent = base + `[${stamp}] ${line}`;
  logOutput.scrollTop = logOutput.scrollHeight;
}

function buildSnippet() {
  const tok = state.agentToken || '<token>';

  if (state.mode === 'relay_online') {
    const base = state.relayUrl;
    const sid = state.sessionId;
    const callUrl = `${base}/api/relay/${sid}/call?wait=true`;
    const mcpUrl = `${base}/api/relay/${sid}/mcp`;

    if (state.activeTab === 'mcp') {
      return JSON.stringify(
        {
          mcpServers: {
            deskline: {
              type: 'http',
              url: mcpUrl,
              headers: { Authorization: `Bearer ${tok}` },
            },
          },
        },
        null,
        2
      );
    }

    if (state.activeTab === 'curl') {
      return `export DESKLINE_URL="${base}"
export DESKLINE_SESSION="${sid}"
export DESKLINE_AGENT_TOKEN="${tok}"

# 1. Reachability check
curl -fsSL -m 15 "$DESKLINE_URL/health"

# 2. Run system_info on the laptop
curl -sS -X POST "$DESKLINE_URL/api/relay/$DESKLINE_SESSION/call?wait=true" \\
  -H "Authorization: Bearer $DESKLINE_AGENT_TOKEN" \\
  -H "Content-Type: application/json" \\
  -d '{"tool":"system_info","args":{}}'`;
    }

    return `You can operate on my laptop through my permanent Cloudflare Deskline relay (your own shell runs in a cloud sandbox, NOT on my laptop, so always send file/shell commands to the Deskline endpoint below).

export DESKLINE_URL="${base}"
export DESKLINE_SESSION="${sid}"
export DESKLINE_AGENT_TOKEN="${tok}"

Step 1 — Verify reachability first (if this fails, STOP and tell me):
curl -fsSL -m 15 "$DESKLINE_URL/health"

Step 2 — Optional helper script (works anywhere with bash + python3):
curl -fsSL -m 15 "$DESKLINE_URL/desk" -o /tmp/desk && chmod +x /tmp/desk
/tmp/desk info
/tmp/desk ls .

Or call the API directly:
POST $DESKLINE_URL/api/relay/$DESKLINE_SESSION/call?wait=true
Authorization: Bearer $DESKLINE_AGENT_TOKEN
Content-Type: application/json
Body: { "tool": "<tool_name>", "args": { ... } }

Available tools (24 total — supports large files up to 10 MB & long commands up to 10 min):
- system_info / list_dir / glob_files / search_files / read_file (supports startLine/endLine)
- write_file / edit_file / multi_edit / move_file / delete_file
- shell_exec ({ "command": "...", "timeoutMs": 600000 }) — if wait=true returns HTTP 202, poll GET $DESKLINE_URL/api/relay/$DESKLINE_SESSION/calls/<callId> (or use /tmp/desk run which auto-polls)
- pty_start / pty_write / pty_read / pty_kill
- git_status / git_diff / process_list / process_kill
- clipboard_read / clipboard_write / open_app / screenshot / web_fetch

Always run Step 1 first and inspect the workspace with list_dir or system_info before editing.`;
  }

  // Direct standalone mode (Tailscale Funnel public URL or 127.0.0.1 local-only)
  const directBase = state.mode === 'tailscale_online' && state.publicUrl
    ? state.publicUrl
    : (state.localUrl || 'http://127.0.0.1:47831');

  if (state.activeTab === 'mcp') {
    return JSON.stringify(
      {
        mcpServers: {
          deskline: {
            type: 'http',
            url: `${directBase}/api/mcp`,
            headers: { Authorization: `Bearer ${tok}` },
          },
        },
      },
      null,
      2
    );
  }
  if (state.activeTab === 'curl') {
    return `export DESKLINE_URL="${directBase}"
export DESKLINE_AGENT_TOKEN="${tok}"

curl -fsSL -m 15 "$DESKLINE_URL/health"
curl -sS -X POST "$DESKLINE_URL/api/call" \\
  -H "Authorization: Bearer $DESKLINE_AGENT_TOKEN" \\
  -H "Content-Type: application/json" \\
  -d '{"tool":"system_info","args":{}}'`;
  }
  if (state.mode === 'tailscale_online' && state.publicUrl) {
    return `You can operate on my laptop directly via my Tailscale Funnel HTTPS bridge (no Cloudflare limits; your own shell runs in a cloud sandbox, NOT on my laptop).

export DESKLINE_URL="${directBase}"
export DESKLINE_AGENT_TOKEN="${tok}"

Step 1 — Verify reachability first (if this fails, STOP and tell me):
curl -fsSL -m 15 "$DESKLINE_URL/health"

Step 2 — Optional helper script (works anywhere with bash + python3):
curl -fsSL -m 15 "$DESKLINE_URL/desk" -o /tmp/desk && chmod +x /tmp/desk
/tmp/desk info
/tmp/desk ls .

Or call the API directly:
POST $DESKLINE_URL/api/call
Authorization: Bearer $DESKLINE_AGENT_TOKEN
Content-Type: application/json
Body: { "tool": "<tool_name>", "args": { ... } }

Available tools (24 total — large files up to 10 MB & long commands up to 10 min):
- system_info / list_dir / glob_files / search_files / read_file (supports startLine/endLine)
- write_file / edit_file / multi_edit / move_file / delete_file
- shell_exec ({ "command": "...", "timeoutMs": 600000 })
- pty_start / pty_write / pty_read / pty_kill
- git_status / git_diff / process_list / process_kill
- clipboard_read / clipboard_write / open_app / screenshot / web_fetch

Always run Step 1 first and inspect the workspace with list_dir or system_info before editing.`;
  }
  return `Local-only endpoint (ONLY for tools running directly on this laptop):
POST ${directBase}/api/call
Authorization: Bearer ${tok}
Content-Type: application/json
Body: { "tool": "system_info", "args": {} }`;
}

function render() {
  const isIdle = state.mode === 'idle';
  const isConnecting = state.mode === 'connecting';
  const isOnline = state.mode === 'relay_online';
  const isTailscale = state.mode === 'tailscale_online';
  const isLocal = state.mode === 'local_running';

  startOnlineBtn.disabled = !isIdle;
  startTailscaleBtn.disabled = !isIdle;
  startLocalBtn.disabled = !isIdle;
  stopBtn.disabled = isIdle;

  if (isConnecting) {
    statusLabel.textContent = 'Connecting...';
    statusLabel.className = 'status busy';
    tunnelHint.textContent = 'Connecting... (if Tailscale opens a browser approval page, click Enable, or click Stop to cancel)';
  } else if (isOnline) {
    startOnlineBtn.textContent = 'Online ✓';
    statusLabel.textContent = 'Online (Cloudflare Relay)';
    statusLabel.className = 'status online';
    tunnelHint.innerHTML =
      'Connected to your <strong>Cloudflare HTTPS relay</strong> (25s long-polling enabled to save free quota). Click <strong>Copy Cloud AI Prompt</strong> below.';
  } else if (isTailscale) {
    startTailscaleBtn.textContent = 'Tailscale Live ✓';
    statusLabel.textContent = 'Online (Tailscale Funnel)';
    statusLabel.className = 'status online';
    tunnelHint.innerHTML =
      'Direct <strong>Tailscale Funnel</strong> HTTPS bridge active (zero Cloudflare limits). Click <strong>Copy Cloud AI Prompt</strong> below.';
  } else if (isLocal) {
    startOnlineBtn.textContent = 'Start & Go Online (1 Click)';
    startTailscaleBtn.textContent = 'Tailscale Funnel (No Limit)';
    statusLabel.textContent = 'Running locally';
    statusLabel.className = 'status local';
    tunnelHint.innerHTML =
      'Running on this laptop only (<code>127.0.0.1</code>). Click <strong>Stop</strong> then <strong>Tailscale Funnel</strong> or <strong>Start &amp; Go Online</strong> for cloud AIs.';
  } else {
    startOnlineBtn.textContent = 'Start & Go Online (1 Click)';
    startTailscaleBtn.textContent = 'Tailscale Funnel (No Limit)';
    statusLabel.textContent = 'Stopped';
    statusLabel.className = 'status stopped';
    tunnelHint.innerHTML =
      'Click <strong>Start &amp; Go Online</strong> (Cloudflare relay, optimized with 25s long-polling), or <strong>Tailscale Funnel</strong> for unlimited direct laptop access without Cloudflare.';
  }

  if (isOnline || isTailscale || isLocal) {
    connectPanel.classList.remove('hidden');
    activeUrlEl.textContent = isOnline
      ? `${state.relayUrl} (session ${state.sessionId})`
      : isTailscale
        ? state.publicUrl
        : state.localUrl;
    snippetOutput.textContent = buildSnippet();
    copySnippetBtn.disabled = false;
    copySnippetBtn.textContent =
      (isOnline || isTailscale) && state.activeTab === 'prompt'
        ? 'Copy Cloud AI Prompt'
        : isLocal && state.activeTab === 'prompt'
          ? 'Copy Local Prompt'
          : 'Copy';
    if (isLocal) localWarning.classList.remove('hidden');
    else localWarning.classList.add('hidden');
  } else {
    connectPanel.classList.add('hidden');
    localWarning.classList.add('hidden');
  }

  // Approvals
  if (state.approvals.size === 0) {
    approvalsPanel.classList.add('hidden');
    approvalsList.innerHTML = '';
  } else {
    approvalsPanel.classList.remove('hidden');
    approvalsList.innerHTML = '';
    for (const [id, item] of state.approvals.entries()) {
      const row = document.createElement('div');
      row.className = 'approval-item';

      const detail = document.createElement('div');
      detail.className = 'approval-detail';
      const title = document.createElement('strong');
      title.textContent = `${item.tool} (from ${item.source || 'agent'})`;
      const argsEl = document.createElement('code');
      const summary =
        item.args?.command ||
        item.args?.path ||
        item.args?.target ||
        JSON.stringify(item.args || {});
      argsEl.textContent = String(summary).slice(0, 300);
      detail.appendChild(title);
      detail.appendChild(argsEl);

      const btns = document.createElement('div');
      btns.className = 'row-tight';
      const allow = document.createElement('button');
      allow.type = 'button';
      allow.className = 'btn success btn-sm';
      allow.textContent = 'Approve';
      allow.onclick = async () => {
        await invoke('resolve_approval', { callId: id, approve: true, via: item.via || null });
      };
      const deny = document.createElement('button');
      deny.type = 'button';
      deny.className = 'btn danger btn-sm';
      deny.textContent = 'Deny';
      deny.onclick = async () => {
        await invoke('resolve_approval', { callId: id, approve: false, via: item.via || null });
      };
      btns.appendChild(allow);
      btns.appendChild(deny);

      row.appendChild(detail);
      row.appendChild(btns);
      approvalsList.appendChild(row);
    }
  }
}

function currentConfig() {
  return {
    workspace_root: workspaceInput.value.trim() || '.',
    full_access: Boolean(fullAccessInput.checked),
    permission_mode: permissionSelect.value || 'auto_safe',
    port: 47831,
  };
}

function savePreferences(cfg) {
  try {
    window.localStorage.setItem(STORAGE_WORKSPACE, cfg.workspace_root);
    window.localStorage.setItem(STORAGE_MODE, cfg.permission_mode);
  } catch {
    // ignore
  }
}

async function syncConfigIfRunning() {
  const cfg = currentConfig();
  savePreferences(cfg);
  if (!invoke) return;
  if (state.mode === 'local_running' || state.mode === 'tailscale_online') {
    await invoke('update_standalone_config', { config: cfg }).catch(() => {});
  } else if (state.mode === 'relay_online') {
    await invoke('update_relay_permission_mode', { mode: cfg.permission_mode }).catch(() => {});
  }
}

async function init() {
  if (!invoke) {
    appendLog('Please open inside the Deskline desktop app.');
    return;
  }

  try {
    const savedWs = window.localStorage.getItem(STORAGE_WORKSPACE);
    workspaceInput.value = savedWs || (await invoke('default_workspace'));
    const savedMode = window.localStorage.getItem(STORAGE_MODE);
    if (savedMode && ['auto_safe', 'ask', 'full_access'].includes(savedMode)) {
      permissionSelect.value = savedMode;
    }
    const savedRelay = window.localStorage.getItem(STORAGE_RELAY);
    relayInput.value = savedRelay || DEFAULT_RELAY;
  } catch {
    workspaceInput.value = await invoke('default_workspace').catch(() => '.');
    relayInput.value = DEFAULT_RELAY;
  }

  await listen('deskline-log', (event) => {
    const msg = event.payload?.message || JSON.stringify(event.payload);
    appendLog(msg);
  });

  await listen('deskline-status', (event) => {
    const connected = Boolean(event.payload?.connected);
    relayConnectBtn.disabled = connected;
    relayDisconnectBtn.disabled = !connected;
    if (!connected && (state.mode === 'relay_online' || state.mode === 'connecting')) {
      state.mode = 'idle';
      state.approvals.clear();
      render();
    }
  });

  await listen('deskline-relay-online', (event) => {
    if (event.payload?.connected) {
      if (event.payload.relay_url) state.relayUrl = event.payload.relay_url;
      if (event.payload.session_id) state.sessionId = event.payload.session_id;
      state.mode = 'relay_online';
      render();
    }
  });

  await listen('deskline-tunnel', (event) => {
    const st = event.payload?.status;
    if (st === 'online' && event.payload?.provider === 'tailscale' && event.payload?.public_url) {
      state.publicUrl = event.payload.public_url;
      state.mode = 'tailscale_online';
      render();
    }
  });

  await listen('deskline-approval', (event) => {
    const item = event.payload;
    if (item?.id) {
      state.approvals.set(item.id, item);
      render();
    }
  });

  await listen('deskline-approval-resolved', (event) => {
    if (event.payload?.id) {
      state.approvals.delete(event.payload.id);
      render();
    }
  });

  browseBtn.addEventListener('click', async () => {
    if (!openDialog) return;
    const picked = await openDialog({ directory: true, multiple: false });
    if (typeof picked === 'string') {
      workspaceInput.value = picked;
      await syncConfigIfRunning();
    }
  });

  workspaceInput.addEventListener('change', syncConfigIfRunning);
  permissionSelect.addEventListener('change', syncConfigIfRunning);
  fullAccessInput.addEventListener('change', syncConfigIfRunning);

  // TRUE 1-CLICK: auto-creates session on permanent Cloudflare Workers relay & connects outbound
  startOnlineBtn.addEventListener('click', async () => {
    try {
      const cfg = currentConfig();
      savePreferences(cfg);
      state.mode = 'connecting';
      state.relayUrl = DEFAULT_RELAY;
      render();
      const session = await invoke('start_online', {
        relayUrl: DEFAULT_RELAY,
        workspaceRoot: cfg.workspace_root,
        fullAccess: cfg.full_access,
        permissionMode: cfg.permission_mode,
      });
      state.relayUrl = session.relay_url;
      state.sessionId = session.session_id;
      state.agentToken = session.agent_token;
      state.mode = 'relay_online';
      render();
    } catch (err) {
      state.mode = 'idle';
      appendLog(`Error connecting to Cloudflare relay: ${err}`);
      render();
    }
  });

  startTailscaleBtn.addEventListener('click', async () => {
    try {
      const cfg = currentConfig();
      savePreferences(cfg);
      state.mode = 'connecting';
      state.publicUrl = '';
      render();
      const st = await invoke('start_tailscale_funnel', { config: cfg });
      state.localUrl = st.local_url;
      state.agentToken = st.agent_token;
      const tst = await invoke('tunnel_status');
      state.publicUrl = tst.public_url || '';
      state.mode = state.publicUrl ? 'tailscale_online' : 'local_running';
      render();
    } catch (err) {
      state.mode = 'idle';
      appendLog(`Tailscale Funnel: ${err}`);
      render();
    }
  });

  startLocalBtn.addEventListener('click', async () => {
    try {
      const cfg = currentConfig();
      savePreferences(cfg);
      const st = await invoke('start_standalone', { config: cfg });
      state.localUrl = st.local_url;
      state.agentToken = st.agent_token;
      state.mode = 'local_running';
      render();
    } catch (err) {
      appendLog(`Error starting local bridge: ${err}`);
    }
  });

  stopBtn.addEventListener('click', async () => {
    await invoke('stop_standalone');
    state.mode = 'idle';
    state.sessionId = '';
    state.publicUrl = '';
    state.agentToken = '';
    state.approvals.clear();
    render();
    appendLog('Stopped.');
  });

  rotateTokenBtn.addEventListener('click', async () => {
    try {
      if (state.mode === 'relay_online') {
        state.agentToken = await invoke('rotate_relay_agent_token');
      } else {
        state.agentToken = await invoke('rotate_agent_token');
      }
      appendLog('Generated a new Agent Token. Old token is no longer valid.');
      render();
    } catch (err) {
      appendLog(`Token rotation failed: ${err}`);
    }
  });

  copySnippetBtn.addEventListener('click', async () => {
    try {
      await navigator.clipboard.writeText(snippetOutput.textContent || '');
      copySnippetBtn.textContent = 'Copied!';
      setTimeout(() => render(), 1500);
    } catch {
      appendLog('Select the text in the box and press Ctrl+C to copy.');
    }
  });

  tabButtons.forEach((btn) => {
    btn.addEventListener('click', () => {
      tabButtons.forEach((b) => b.classList.remove('active'));
      btn.classList.add('active');
      state.activeTab = btn.dataset.tab || 'prompt';
      render();
    });
  });

  clearLogBtn.addEventListener('click', () => {
    logOutput.textContent = 'Ready.';
  });

  // Optional manual relay connection
  function applyPaste(text) {
    const t = (text || '').trim();
    if (!t) return false;
    if (t.startsWith('deskline://')) {
      try {
        const u = new URL(t);
        if (u.searchParams.get('url')) relayInput.value = u.searchParams.get('url');
        if (u.searchParams.get('session')) sessionInput.value = u.searchParams.get('session');
        if (u.searchParams.get('token')) tokenInput.value = u.searchParams.get('token');
        return true;
      } catch {
        return false;
      }
    }
    const urlM = t.match(/Relay URL:\s*(\S+)/i);
    const sidM = t.match(/Session ID:\s*(\S+)/i);
    const tokM = t.match(/Host Token:\s*(\S+)/i);
    if (urlM || sidM || tokM) {
      if (urlM) relayInput.value = urlM[1];
      if (sidM) sessionInput.value = sidM[1];
      if (tokM) tokenInput.value = tokM[1];
      return true;
    }
    return false;
  }

  applyPasteBtn.addEventListener('click', () => {
    if (applyPaste(quickPasteInput.value)) quickPasteInput.value = '';
  });

  if (tauri?.deepLink?.onOpenUrl) {
    await tauri.deepLink.onOpenUrl((urls) => {
      if (Array.isArray(urls) && urls[0]) applyPaste(urls[0]);
    });
  }

  relayConnectBtn.addEventListener('click', async () => {
    const config = {
      relay_url: relayInput.value.trim(),
      session_id: sessionInput.value.trim(),
      host_token: tokenInput.value.trim(),
      workspace_root: workspaceInput.value.trim() || '.',
      full_access: Boolean(fullAccessInput.checked),
    };
    if (!config.relay_url || !config.session_id || !config.host_token) {
      appendLog('Enter Relay URL, Session ID, and Host Token.');
      return;
    }
    try {
      window.localStorage.setItem(STORAGE_RELAY, config.relay_url);
    } catch {
      // ignore
    }
    await invoke('start_host', { config });
  });

  relayDisconnectBtn.addEventListener('click', async () => {
    await invoke('stop_host');
  });

  render();
}

void init();
