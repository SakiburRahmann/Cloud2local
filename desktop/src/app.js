const tauri = window.__TAURI__;
const invoke = tauri?.core?.invoke;
const listen = tauri?.event?.listen;
const openDialog = tauri?.dialog?.open;

const relayInput = document.getElementById('relay-url');
const sessionInput = document.getElementById('session-id');
const tokenInput = document.getElementById('host-token');
const workspaceInput = document.getElementById('workspace-root');
const fullAccessInput = document.getElementById('full-access');
const connectBtn = document.getElementById('connect-btn');
const disconnectBtn = document.getElementById('disconnect-btn');
const browseBtn = document.getElementById('browse-btn');
const statusLabel = document.getElementById('status-label');
const logOutput = document.getElementById('log-output');

function appendLog(line) {
  const stamp = new Date().toLocaleTimeString();
  const prev = logOutput.textContent === 'Ready to connect.' ? '' : logOutput.textContent + '\n';
  logOutput.textContent = prev + `[${stamp}] ${line}`;
  logOutput.scrollTop = logOutput.scrollHeight;
}

function setConnectedUI(connected) {
  connectBtn.disabled = connected;
  disconnectBtn.disabled = !connected;
  statusLabel.textContent = connected ? 'Connected' : 'Disconnected';
  statusLabel.className = connected ? 'status connected' : 'status idle';
}

function applyDeepLink(rawUrl) {
  try {
    const parsed = new URL(rawUrl);
    if (parsed.protocol !== 'deskline:') return;
    const url = parsed.searchParams.get('url');
    const session = parsed.searchParams.get('session');
    const token = parsed.searchParams.get('token');
    if (url) relayInput.value = url;
    if (session) sessionInput.value = session;
    if (token) tokenInput.value = token;
    appendLog(`Loaded pairing parameters for session ${session || ''}`);
  } catch {
    // Ignore malformed links
  }
}

async function init() {
  if (!invoke) {
    appendLog('Run inside the Tauri desktop shell (npm run dev).');
    return;
  }

  try {
    workspaceInput.value = await invoke('default_workspace');
  } catch {
    workspaceInput.value = '.';
  }

  await listen('deskline-log', (event) => {
    const msg = event.payload?.message || JSON.stringify(event.payload);
    appendLog(msg);
  });

  await listen('deskline-status', (event) => {
    setConnectedUI(Boolean(event.payload?.connected));
  });

  if (tauri?.deepLink?.onOpenUrl) {
    await tauri.deepLink.onOpenUrl((urls) => {
      if (Array.isArray(urls) && urls[0]) applyDeepLink(urls[0]);
    });
  }

  browseBtn.addEventListener('click', async () => {
    if (!openDialog) return;
    const picked = await openDialog({ directory: true, multiple: false });
    if (typeof picked === 'string') {
      workspaceInput.value = picked;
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
      appendLog('Enter Relay URL, Session ID, and Host Token.');
      return;
    }
    try {
      await invoke('start_host', { config });
      setConnectedUI(true);
    } catch (err) {
      appendLog(`Error: ${err}`);
    }
  });

  disconnectBtn.addEventListener('click', async () => {
    await invoke('stop_host');
    setConnectedUI(false);
    appendLog('Disconnected from relay.');
  });
}

void init();
