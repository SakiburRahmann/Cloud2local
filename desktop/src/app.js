const tauri = window.__TAURI__;
const invoke = tauri?.core?.invoke;
const listen = tauri?.event?.listen;
const openDialog = tauri?.dialog?.open;

const statusLabel = document.getElementById('status-label');
const workspaceInput = document.getElementById('workspace-root');
const browseBtn = document.getElementById('browse-btn');
const permissionSelect = document.getElementById('permission-mode');
const fullAccessInput = document.getElementById('full-access');
const startBtn = document.getElementById('start-btn');
const onlineBtn = document.getElementById('online-btn');
const stopBtn = document.getElementById('stop-btn');
const tunnelHint = document.getElementById('tunnel-hint');

const approvalsPanel = document.getElementById('approvals-panel');
const approvalsList = document.getElementById('approvals-list');

const connectPanel = document.getElementById('connect-panel');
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
  tunnelState: 'stopped', // 'stopped' | 'downloading' | 'starting' | 'online'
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

function getEffectiveUrl() {
  return state.publicUrl || state.localUrl || 'http://127.0.0.1:47831';
}

function buildSnippet() {
  const url = getEffectiveUrl();
  const tok = state.agentToken || '<token>';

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
    return `# Test connection from anywhere:
curl -sS -X POST "${url}/api/call" \\
  -H "Authorization: Bearer ${tok}" \\
  -H "Content-Type: application/json" \\
  -d '{"tool":"system_info","args":{}}'

# Or run a shell command:
curl -sS -X POST "${url}/api/call" \\
  -H "Authorization: Bearer ${tok}" \\
  -H "Content-Type: application/json" \\
  -d '{"tool":"list_dir","args":{"path":"."}}'`;
  }

  return `You have direct access to my local computer through Deskline (running directly on my laptop).
Do NOT edit files or run project commands in your cloud sandbox — execute them on my computer via this endpoint:

Endpoint: POST ${url}/api/call
Authorization: Bearer ${tok}
Content-Type: application/json
Body: { "tool": "<tool_name>", "args": { ... } }

Useful tools:
- system_info / list_dir / search_files / read_file
- write_file / edit_file / move_file / delete_file
- shell_exec ({ "command": "..." })
- pty_start / pty_write / pty_read / pty_kill
- git_status / git_diff / process_list / process_kill
- clipboard_read / clipboard_write / open_app / screenshot

Quick helper (if you have bash + python3):
curl -fsSL "${url}/desk" -o /tmp/desk && chmod +x /tmp/desk
export DESKLINE_URL="${url}"
export DESKLINE_AGENT_TOKEN="${tok}"
/tmp/desk ls .

Always inspect the workspace first with list_dir or system_info before editing.`;
}

function render() {
  startBtn.disabled = state.running;
  stopBtn.disabled = !state.running;
  onlineBtn.disabled =
    !state.running ||
    state.tunnelState === 'downloading' ||
    state.tunnelState === 'starting';

  if (state.tunnelState === 'online') {
    onlineBtn.textContent = 'Close Cloud Link';
    onlineBtn.className = 'btn secondary';
  } else if (state.tunnelState === 'downloading') {
    onlineBtn.textContent = 'Downloading...';
    onlineBtn.className = 'btn success';
  } else if (state.tunnelState === 'starting') {
    onlineBtn.textContent = 'Opening Link...';
    onlineBtn.className = 'btn success';
  } else {
    onlineBtn.textContent = 'Go Online (Cloud Link)';
    onlineBtn.className = 'btn success';
  }

  if (!state.running) {
    statusLabel.textContent = 'Stopped';
    statusLabel.className = 'status stopped';
    tunnelHint.innerHTML =
      'Click <strong>Start Bridge</strong> to run locally. Click <strong>Go Online (Cloud Link)</strong> when you want a cloud AI (Z.ai, Manus, Devin, Claude) on the internet to reach this laptop.';
  } else if (state.tunnelState === 'online' && state.publicUrl) {
    statusLabel.textContent = 'Online for Cloud AIs';
    statusLabel.className = 'status online';
    tunnelHint.innerHTML =
      'Your laptop is reachable at the public HTTPS link below. Paste the prompt into any cloud AI. Click <strong>Stop</strong> anytime to cut access immediately.';
  } else if (state.tunnelState === 'downloading') {
    statusLabel.textContent = 'Downloading tunnel...';
    statusLabel.className = 'status busy';
    tunnelHint.textContent =
      'One-time download of Cloudflare Quick Tunnel (~53 MB, free, no account needed).';
  } else if (state.tunnelState === 'starting') {
    statusLabel.textContent = 'Opening public link...';
    statusLabel.className = 'status busy';
    tunnelHint.textContent = 'Requesting a temporary HTTPS link from Cloudflare...';
  } else {
    statusLabel.textContent = 'Running locally';
    statusLabel.className = 'status local';
    tunnelHint.innerHTML =
      'Ready on this PC only. Click <strong>Go Online (Cloud Link)</strong> to get an HTTPS link for cloud AIs on the internet.';
  }

  if (state.running) {
    connectPanel.classList.remove('hidden');
    activeUrlEl.textContent = getEffectiveUrl();
    snippetOutput.textContent = buildSnippet();
  } else {
    connectPanel.classList.add('hidden');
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

async function syncConfigIfRunning() {
  const cfg = currentConfig();
  try {
    window.localStorage.setItem(STORAGE_WORKSPACE, cfg.workspace_root);
    window.localStorage.setItem(STORAGE_MODE, cfg.permission_mode);
  } catch {
    // ignore
  }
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

  // Restore live status if already running
  try {
    const st = await invoke('standalone_status');
    state.running = Boolean(st.running);
    state.localUrl = st.local_url || '';
    state.agentToken = st.agent_token || '';
    const tst = await invoke('tunnel_status');
    if (tst.active && tst.public_url) {
      state.tunnelState = 'online';
      state.publicUrl = tst.public_url;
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

  startBtn.addEventListener('click', async () => {
    try {
      const cfg = currentConfig();
      const st = await invoke('start_standalone', { config: cfg });
      state.running = true;
      state.localUrl = st.local_url;
      state.agentToken = st.agent_token;
      try {
        window.localStorage.setItem(STORAGE_WORKSPACE, cfg.workspace_root);
        window.localStorage.setItem(STORAGE_MODE, cfg.permission_mode);
      } catch {
        // ignore
      }
      render();
    } catch (err) {
      appendLog(`Error starting bridge: ${err}`);
    }
  });

  onlineBtn.addEventListener('click', async () => {
    try {
      if (state.tunnelState === 'online') {
        await invoke('stop_tunnel');
        state.tunnelState = 'stopped';
        state.publicUrl = null;
        appendLog('Closed public cloud link.');
        render();
      } else {
        await invoke('start_tunnel');
      }
    } catch (err) {
      state.tunnelState = 'stopped';
      appendLog(`Cloud link error: ${err}`);
      render();
    }
  });

  stopBtn.addEventListener('click', async () => {
    await invoke('stop_standalone');
    state.running = false;
    state.tunnelState = 'stopped';
    state.publicUrl = null;
    state.approvals.clear();
    render();
  });

  rotateTokenBtn.addEventListener('click', async () => {
    state.agentToken = await invoke('rotate_agent_token');
    appendLog('Generated a new token. Old token is no longer valid.');
    render();
  });

  copySnippetBtn.addEventListener('click', async () => {
    try {
      await navigator.clipboard.writeText(snippetOutput.textContent || '');
      const old = copySnippetBtn.textContent;
      copySnippetBtn.textContent = 'Copied!';
      setTimeout(() => (copySnippetBtn.textContent = old), 1500);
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
