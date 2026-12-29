const tauri = window.__TAURI__;
const invoke = tauri?.core?.invoke;
const listen = tauri?.event?.listen;
const openDialog = tauri?.dialog?.open;

const quickPasteInput = document.getElementById('quick-paste');
const applyPasteBtn = document.getElementById('apply-paste-btn');
const relayInput = document.getElementById('relay-url');
const sessionInput = document.getElementById('session-id');
const tokenInput = document.getElementById('host-token');
const workspaceInput = document.getElementById('workspace-root');
const fullAccessInput = document.getElementById('full-access');
const connectBtn = document.getElementById('connect-btn');
const disconnectBtn = document.getElementById('disconnect-btn');
const browseBtn = document.getElementById('browse-btn');
const clearLogBtn = document.getElementById('clear-log-btn');
const statusLabel = document.getElementById('status-label');
const logOutput = document.getElementById('log-output');

const STORAGE_RELAY_KEY = 'deskline-last-relay-url';
const STORAGE_WORKSPACE_KEY = 'deskline-last-workspace';

function appendLog(line) {
  const stamp = new Date().toLocaleTimeString();
  const prev = logOutput.textContent === 'Ready to connect.' ? '' : logOutput.textContent + '\n';
  logOutput.textContent = prev + `[${stamp}] ${line}`;
  logOutput.scrollTop = logOutput.scrollHeight;
}

function setConnectionState(state) {
  // state: 'idle' | 'connecting' | 'connected'
  connectBtn.disabled = state !== 'idle';
  disconnectBtn.disabled = state === 'idle';
  if (state === 'connected') {
    statusLabel.textContent = 'Connected';
    statusLabel.className = 'status connected';
  } else if (state === 'connecting') {
    statusLabel.textContent = 'Connecting...';
    statusLabel.className = 'status connecting';
  } else {
    statusLabel.textContent = 'Disconnected';
    statusLabel.className = 'status idle';
  }
}

function applyDeepLink(rawUrl) {
  try {
    const parsed = new URL(rawUrl);
    if (parsed.protocol !== 'deskline:') return false;
    const url = parsed.searchParams.get('url');
    const session = parsed.searchParams.get('session');
    const token = parsed.searchParams.get('token');
    if (url) relayInput.value = url;
    if (session) sessionInput.value = session;
    if (token) tokenInput.value = token;
    appendLog(`Loaded pairing parameters for session ${session || ''}`);
    return Boolean(url || session || token);
  } catch {
    return false;
  }
}

function applyQuickPaste(rawText) {
  const text = (rawText || '').trim();
  if (!text) return false;

  if (text.startsWith('deskline://')) {
    return applyDeepLink(text);
  }

  // Support pasting the 3-line credentials block from the Desktop App tab
  const urlMatch = text.match(/Relay URL:\s*(\S+)/i);
  const sessionMatch = text.match(/Session ID:\s*(\S+)/i);
  const tokenMatch = text.match(/Host Token:\s*(\S+)/i);
  if (urlMatch || sessionMatch || tokenMatch) {
    if (urlMatch) relayInput.value = urlMatch[1].trim();
    if (sessionMatch) sessionInput.value = sessionMatch[1].trim();
    if (tokenMatch) tokenInput.value = tokenMatch[1].trim();
    appendLog(`Auto-filled credentials for session ${sessionMatch?.[1] || ''}`);
    return true;
  }

  // Support pasting JSON { relay_url / url, session_id / session, host_token / token }
  try {
    const obj = JSON.parse(text);
    const url = obj.relay_url || obj.url;
    const session = obj.session_id || obj.session;
    const token = obj.host_token || obj.token;
    if (url || session || token) {
      if (url) relayInput.value = String(url);
      if (session) sessionInput.value = String(session);
      if (token) tokenInput.value = String(token);
      appendLog(`Loaded JSON credentials for session ${session || ''}`);
      return true;
    }
  } catch {
    // Not JSON
  }

  appendLog('Could not recognize pasted format. Paste a deskline:// link or the credentials block.');
  return false;
}

async function init() {
  if (!invoke) {
    appendLog('Run inside the Tauri desktop shell (npm run dev).');
    return;
  }

  // Restore non-secret preferences (never save Host Token in localStorage)
  try {
    const savedRelay = window.localStorage.getItem(STORAGE_RELAY_KEY);
    if (savedRelay) relayInput.value = savedRelay;
    const savedWorkspace = window.localStorage.getItem(STORAGE_WORKSPACE_KEY);
    workspaceInput.value = savedWorkspace || (await invoke('default_workspace'));
  } catch {
    try {
      workspaceInput.value = await invoke('default_workspace');
    } catch {
      workspaceInput.value = '.';
    }
  }

  await listen('deskline-log', (event) => {
    const msg = event.payload?.message || JSON.stringify(event.payload);
    appendLog(msg);
  });

  await listen('deskline-status', (event) => {
    setConnectionState(event.payload?.connected ? 'connected' : 'idle');
  });

  if (tauri?.deepLink?.onOpenUrl) {
    await tauri.deepLink.onOpenUrl((urls) => {
      if (Array.isArray(urls) && urls[0]) applyDeepLink(urls[0]);
    });
  }

  applyPasteBtn.addEventListener('click', () => {
    if (applyQuickPaste(quickPasteInput.value)) {
      quickPasteInput.value = '';
    }
  });

  quickPasteInput.addEventListener('paste', () => {
    setTimeout(() => {
      if (applyQuickPaste(quickPasteInput.value)) {
        quickPasteInput.value = '';
      }
    }, 0);
  });

  clearLogBtn.addEventListener('click', () => {
    logOutput.textContent = 'Ready to connect.';
  });

  browseBtn.addEventListener('click', async () => {
    if (!openDialog) return;
    const picked = await openDialog({ directory: true, multiple: false });
    if (typeof picked === 'string') {
      workspaceInput.value = picked;
      try {
        window.localStorage.setItem(STORAGE_WORKSPACE_KEY, picked);
      } catch {
        // Ignore storage errors
      }
    }
  });

  connectBtn.addEventListener('click', async () => {
    const config = {
      relay_url: relayInput.value.trim(),
      session_id: sessionInput.value.trim(),
      host_token: tokenInput.value.trim(),
      workspace_root: workspaceInput.value.trim() || '.',
      full_access: Boolean(fullAccessInput.checked),
    };
    if (!config.relay_url || !config.session_id || !config.host_token) {
      appendLog('Enter Relay URL, Session ID, and Host Token (or use Quick Paste above).');
      return;
    }
    try {
      window.localStorage.setItem(STORAGE_RELAY_KEY, config.relay_url);
      window.localStorage.setItem(STORAGE_WORKSPACE_KEY, config.workspace_root);
    } catch {
      // Ignore storage errors
    }
    try {
      setConnectionState('connecting');
      await invoke('start_host', { config });
    } catch (err) {
      setConnectionState('idle');
      appendLog(`Error: ${err}`);
    }
  });

  disconnectBtn.addEventListener('click', async () => {
    await invoke('stop_host');
    setConnectionState('idle');
    appendLog('Disconnected from relay.');
  });
}

void init();
