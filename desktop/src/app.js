const tauri = window.__TAURI__;
const invoke = tauri?.core?.invoke;
const listen = tauri?.event?.listen;
const openDialog = tauri?.dialog?.open;

const statusLabel = document.getElementById('status-label');
const workspaceInput = document.getElementById('workspace-root');
const browseBtn = document.getElementById('browse-btn');
const permissionSelect = document.getElementById('permission-mode');
const fullAccessInput = document.getElementById('full-access');
const startOnlineBtn = document.getElementById('start-online-btn');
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

// Advanced legacy relay elements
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
  running: false,
  localUrl: '',
  publicUrl: null,
  tunnelProvider: null,
  tunnelState: 'stopped', // 'stopped' | 'downloading' | 'starting' | 'verifying' | 'online'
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

function isTunnelBusy() {
  return (
    state.tunnelState === 'downloading' ||
    state.tunnelState === 'starting' ||
    state.tunnelState === 'verifying'
  );
}

function isPublicOnline() {
  return state.tunnelState === 'online' && Boolean(state.publicUrl);
}

function getEffectiveUrl() {
  return state.publicUrl || state.localUrl || 'http://127.0.0.1:47831';
}

function buildSnippet() {
  const url = getEffectiveUrl();
  const tok = state.agentToken || '<token>';
  const isLocal = !state.publicUrl;

  if (state.activeTab === 'mcp') {
    return JSON.stringify(
      {
        mcpServers: {
          deskline: {
            type: 'http',
            url: `${url}/api/mcp`,
            headers: { Authorization: `Bearer ${tok}` },
          },
        },
      },
      null,
      2
    );
  }

  if (state.activeTab === 'curl') {
    return `export DESKLINE_URL="${url}"
export DESKLINE_AGENT_TOKEN="${tok}"

# 1. Reachability check
curl -fsSL "$DESKLINE_URL/health"

# 2. Run system_info on the laptop via Deskline
curl -sS -X POST "$DESKLINE_URL/api/call" \\
  -H "Authorization: Bearer $DESKLINE_AGENT_TOKEN" \\
  -H "Content-Type: application/json" \\
  -d '{"tool":"system_info","args":{}}'`;
  }

  return `You can operate on my laptop through my Deskline HTTPS bridge (your own shell runs in a cloud sandbox, NOT on my laptop, so always send file/shell operations to the Deskline URL below).${
    isLocal
      ? '\n\nNOTE: This is a localhost URL and only works if your shell runs directly on my laptop.'
      : ''
  }

export DESKLINE_URL="${url}"
export DESKLINE_AGENT_TOKEN="${tok}"

Step 1 — Verify reachability first (if this fails, STOP and tell me immediately):
curl -fsSL -m 15 "$DESKLINE_URL/health"

Step 2 — Optional helper script:
curl -fsSL -m 15 "$DESKLINE_URL/desk" -o /tmp/desk && chmod +x /tmp/desk
/tmp/desk info
/tmp/desk ls .

Or call the API directly:
POST $DESKLINE_URL/api/call
Authorization: Bearer $DESKLINE_AGENT_TOKEN
Content-Type: application/json
Body: { "tool": "<tool_name>", "args": { ... } }

Available tools:
- system_info / list_dir / search_files / read_file
- write_file / edit_file / move_file / delete_file
- shell_exec ({ "command": "..." })
- pty_start / pty_write / pty_read / pty_kill
- git_status / git_diff / process_list / process_kill
- clipboard_read / clipboard_write / open_app / screenshot

Always run Step 1 first, inspect the workspace with list_dir or system_info before editing, and report exact errors if unreachable.`;
}

function render() {
  const busy = isTunnelBusy();
  const online = isPublicOnline();

  startOnlineBtn.disabled = busy || online;
  startLocalBtn.disabled = state.running || busy;
  stopBtn.disabled = !state.running && !busy;

  if (busy) {
    startOnlineBtn.textContent =
      state.tunnelState === 'downloading'
        ? 'Downloading tunnel...'
        : state.tunnelState === 'verifying'
          ? 'Verifying public link...'
          : 'Opening Cloud Link...';
  } else if (online) {
    startOnlineBtn.textContent = 'Online ✓';
  } else if (state.running) {
    startOnlineBtn.textContent = 'Go Online (Cloud Link)';
  } else {
    startOnlineBtn.textContent = 'Start & Go Online (1 Click)';
  }

  if (!state.running && !busy) {
    statusLabel.textContent = 'Stopped';
    statusLabel.className = 'status stopped';
    tunnelHint.innerHTML =
      'Click <strong>Start &amp; Go Online</strong> for cloud AIs (Z.ai, Manus, Devin, Claude web). Use <strong>Local Only</strong> only for tools running directly on this laptop.';
  } else if (online) {
    statusLabel.textContent = 'Online for Cloud AIs';
    statusLabel.className = 'status online';
    const expNote =
      state.tunnelProvider === 'pinggy'
        ? ' (free Pinggy tunnel — ~60 min per link; click Stop & restart anytime)'
        : '';
    tunnelHint.innerHTML =
      `Public HTTPS link <strong>verified live</strong>${expNote}. Click <strong>Copy Cloud AI Prompt</strong> below and paste it into Z.ai / Manus / Devin / Claude.`;
  } else if (state.tunnelState === 'downloading') {
    statusLabel.textContent = 'Downloading tunnel...';
    statusLabel.className = 'status busy';
    tunnelHint.textContent =
      'One-time download of Cloudflare Quick Tunnel (~53 MB, free, no account needed).';
  } else if (state.tunnelState === 'verifying') {
    statusLabel.textContent = 'Verifying link...';
    statusLabel.className = 'status busy';
    tunnelHint.textContent =
      'Cloudflare created the HTTPS link. Waiting a few seconds for DNS so it is ready to paste...';
  } else if (state.tunnelState === 'starting') {
    statusLabel.textContent = 'Opening link...';
    statusLabel.className = 'status busy';
    tunnelHint.textContent = 'Requesting a free HTTPS link from Cloudflare...';
  } else {
    statusLabel.textContent = 'Running locally';
    statusLabel.className = 'status local';
    tunnelHint.innerHTML =
      'Running on this laptop only (<code>127.0.0.1</code>). Click <strong>Go Online (Cloud Link)</strong> if you want to connect a cloud AI on the internet.';
  }

  // Only reveal the prompt box once running, and warn clearly if local-only or still opening
  if (state.running) {
    connectPanel.classList.remove('hidden');
    activeUrlEl.textContent = busy ? 'Creating public HTTPS link...' : getEffectiveUrl();
    snippetOutput.textContent = busy
      ? 'Please wait a few seconds for your public https://...trycloudflare.com link to be ready...'
      : buildSnippet();

    copySnippetBtn.disabled = busy;
    if (busy) {
      copySnippetBtn.textContent = 'Wait...';
    } else if (online) {
      copySnippetBtn.textContent =
        state.activeTab === 'prompt' ? 'Copy Cloud AI Prompt' : 'Copy';
    } else {
      copySnippetBtn.textContent =
        state.activeTab === 'prompt' ? 'Copy Local Prompt' : 'Copy';
    }

    if (!busy && !online) {
      localWarning.classList.remove('hidden');
    } else {
      localWarning.classList.add('hidden');
    }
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
        await invoke('resolve_approval', { callId: id, approve: true });
      };
      const deny = document.createElement('button');
      deny.type = 'button';
      deny.className = 'btn danger btn-sm';
      deny.textContent = 'Deny';
      deny.onclick = async () => {
        await invoke('resolve_approval', { callId: id, approve: false });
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
  if (state.running && invoke) {
    await invoke('update_standalone_config', { config: cfg }).catch(() => {});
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
    if (savedRelay) relayInput.value = savedRelay;
  } catch {
    workspaceInput.value = await invoke('default_workspace').catch(() => '.');
  }

  try {
    const st = await invoke('standalone_status');
    state.running = Boolean(st.running);
    state.localUrl = st.local_url || '';
    state.agentToken = st.agent_token || '';
    const tst = await invoke('tunnel_status');
    if (tst.active && tst.public_url) {
      state.tunnelState = 'online';
      state.publicUrl = tst.public_url;
      state.tunnelProvider = tst.provider || null;
    }
  } catch {
    // ignore
  }

  await listen('deskline-log', (event) => {
    const msg = event.payload?.message || JSON.stringify(event.payload);
    appendLog(msg);
  });

  await listen('deskline-server-status', (event) => {
    state.running = Boolean(event.payload?.running);
    if (event.payload?.local_url) state.localUrl = event.payload.local_url;
    render();
  });

  await listen('deskline-tunnel', (event) => {
    const st = event.payload?.status || 'stopped';
    state.tunnelState = st;
    state.publicUrl = event.payload?.public_url || null;
    state.tunnelProvider = event.payload?.provider || null;
    render();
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

  await listen('deskline-status', (event) => {
    const connected = Boolean(event.payload?.connected);
    relayConnectBtn.disabled = connected;
    relayDisconnectBtn.disabled = !connected;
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

  // ONE-CLICK: start bridge + open Cloudflare public HTTPS link + verify reachability
  startOnlineBtn.addEventListener('click', async () => {
    try {
      const cfg = currentConfig();
      savePreferences(cfg);
      state.tunnelState = 'starting';
      render();
      const st = await invoke('start_online', { config: cfg });
      state.running = true;
      state.localUrl = st.local_url;
      state.agentToken = st.agent_token;
      render();
    } catch (err) {
      state.tunnelState = 'stopped';
      appendLog(`Error starting online bridge: ${err}`);
      render();
    }
  });

  startLocalBtn.addEventListener('click', async () => {
    try {
      const cfg = currentConfig();
      savePreferences(cfg);
      const st = await invoke('start_standalone', { config: cfg });
      state.running = true;
      state.localUrl = st.local_url;
      state.agentToken = st.agent_token;
      render();
    } catch (err) {
      appendLog(`Error starting local bridge: ${err}`);
    }
  });

  stopBtn.addEventListener('click', async () => {
    await invoke('stop_standalone');
    state.running = false;
    state.tunnelState = 'stopped';
    state.publicUrl = null;
    state.tunnelProvider = null;
    state.approvals.clear();
    render();
  });

  rotateTokenBtn.addEventListener('click', async () => {
    state.agentToken = await invoke('rotate_agent_token');
    appendLog('Generated a new token. Old token is no longer valid.');
    render();
  });

  copySnippetBtn.addEventListener('click', async () => {
    if (isTunnelBusy()) return;
    try {
      await navigator.clipboard.writeText(snippetOutput.textContent || '');
      const old = copySnippetBtn.textContent;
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

  // Legacy external relay helpers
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
