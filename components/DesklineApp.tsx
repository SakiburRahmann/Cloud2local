'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import {
  Activity,
  FolderGit2,
  LayoutDashboard,
  Menu,
  Monitor,
  Moon,
  Plus,
  Plug,
  Shield,
  Sun,
  X,
} from 'lucide-react';
import {
  PermissionMode,
  SessionSnapshot,
  ToolCallArgs,
  ToolCallRecord,
  ToolCallResult,
  ToolName,
} from '@/lib/protocol';
import {
  BrowserDirectoryHandleLike,
  executeBrowserToolCall,
  isFileSystemAccessSupported,
  listBrowserDir,
  pickLocalDirectory,
  readBrowserFile,
  writeBrowserFile,
} from '@/lib/browser-fs';
import { SnippetContext } from '@/lib/snippets';
import { OverviewView } from './OverviewView';
import { CommandQueueView } from './CommandQueueView';
import { WorkspaceView } from './WorkspaceView';
import { ConnectAgentView } from './ConnectAgentView';
import { PermissionsView } from './PermissionsView';
import { DesktopAppView } from './DesktopAppView';

type NavTab = 'overview' | 'desktop' | 'queue' | 'workspace' | 'connect' | 'permissions';

const NAV_ITEMS: Array<{ key: NavTab; label: string; icon: typeof LayoutDashboard }> = [
  { key: 'overview', label: 'Overview', icon: LayoutDashboard },
  { key: 'desktop', label: 'Desktop App', icon: Monitor },
  { key: 'queue', label: 'Command Queue', icon: Activity },
  { key: 'workspace', label: 'Workspace Bridge', icon: FolderGit2 },
  { key: 'connect', label: 'Connect Agent', icon: Plug },
  { key: 'permissions', label: 'Permissions', icon: Shield },
];

export function DesklineApp() {
  const [activeTab, setActiveTab] = useState<NavTab>('overview');
  const [mobileMenuOpen, setMobileMenuOpen] = useState(false);
  const [darkMode, setDarkMode] = useState(false);
  const [origin, setOrigin] = useState('http://localhost:3000');

  const [session, setSession] = useState<SessionSnapshot | null>(null);
  const [hostToken, setHostToken] = useState<string>('');
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);

  const [browserFsSupported, setBrowserFsSupported] = useState(false);
  const [browserFolderName, setBrowserFolderName] = useState<string | null>(null);
  const dirHandleRef = useRef<BrowserDirectoryHandleLike | null>(null);

  // Sync theme preference only (never store secret tokens in localStorage)
  useEffect(() => {
    const id = window.requestAnimationFrame(() => {
      setOrigin(window.location.origin);
      setBrowserFsSupported(isFileSystemAccessSupported());
      const storedTheme = window.localStorage.getItem('deskline-theme');
      if (storedTheme === 'dark') {
        document.documentElement.classList.add('dark');
        setDarkMode(true);
      }
    });
    return () => window.cancelAnimationFrame(id);
  }, []);

  function toggleTheme() {
    const next = !darkMode;
    setDarkMode(next);
    if (next) {
      document.documentElement.classList.add('dark');
      window.localStorage.setItem('deskline-theme', 'dark');
    } else {
      document.documentElement.classList.remove('dark');
      window.localStorage.setItem('deskline-theme', 'light');
    }
  }

  const createNewSession = useCallback(async () => {
    setLoading(true);
    setLoadError(null);
    try {
      const res = await fetch('/api/relay/sessions', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: 'Primary Workstation', permissionMode: 'auto_safe' }),
      });
      if (!res.ok) {
        throw new Error(`Failed to initialize relay session (${res.status}).`);
      }
      const data = await res.json();
      setSession(data.session);
      setHostToken(data.hostToken);
      try {
        window.sessionStorage.setItem(
          'deskline-active-session',
          JSON.stringify({ sessionId: data.session.id, hostToken: data.hostToken })
        );
      } catch {
        // Ignore storage errors
      }
    } catch (err) {
      setLoadError(err instanceof Error ? err.message : 'Unable to create session.');
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    let cancelled = false;
    async function init() {
      try {
        // Restore this tab's active session across accidental reloads
        try {
          const savedRaw = window.sessionStorage.getItem('deskline-active-session');
          if (savedRaw) {
            const saved = JSON.parse(savedRaw) as { sessionId?: string; hostToken?: string };
            if (saved.sessionId && saved.hostToken) {
              const check = await fetch(`/api/relay/${saved.sessionId}`, {
                headers: { Authorization: `Bearer ${saved.hostToken}` },
              });
              if (check.ok) {
                const checkData = await check.json();
                if (checkData.session?.role === 'host' && !checkData.session.revoked) {
                  if (!cancelled) {
                    setSession(checkData.session);
                    setHostToken(saved.hostToken);
                    setLoading(false);
                  }
                  return;
                }
              }
            }
          }
        } catch {
          // Fall through to creating a fresh session
        }

        const res = await fetch('/api/relay/sessions', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ name: 'Primary Workstation', permissionMode: 'auto_safe' }),
        });
        if (!res.ok) {
          throw new Error(`Failed to initialize relay session (${res.status}).`);
        }
        const data = await res.json();
        if (!cancelled) {
          setSession(data.session);
          setHostToken(data.hostToken);
          try {
            window.sessionStorage.setItem(
              'deskline-active-session',
              JSON.stringify({ sessionId: data.session.id, hostToken: data.hostToken })
            );
          } catch {
            // Ignore storage errors
          }
        }
      } catch (err) {
        if (!cancelled) {
          setLoadError(err instanceof Error ? err.message : 'Unable to create session.');
        }
      } finally {
        if (!cancelled) setLoading(false);
      }
    }
    void init();
    return () => {
      cancelled = true;
    };
  }, []);

  // Live SSE subscription using fetch ReadableStream so Bearer token stays out of URLs
  useEffect(() => {
    if (!session?.id || !hostToken) return;
    const sessionId = session.id;
    const token = hostToken;
    const controller = new AbortController();

    async function connectStream() {
      try {
        const res = await fetch(`/api/relay/${sessionId}/stream`, {
          headers: { Authorization: `Bearer ${token}` },
          signal: controller.signal,
        });
        if (!res.ok || !res.body) return;
        const reader = res.body.getReader();
        const decoder = new TextDecoder();
        let buffer = '';

        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          buffer += decoder.decode(value, { stream: true });
          const frames = buffer.split('\n\n');
          buffer = frames.pop() ?? '';

          for (const frame of frames) {
            const line = frame
              .split('\n')
              .find((l) => l.startsWith('data: '));
            if (!line) continue;
            try {
              const event = JSON.parse(line.slice(6));
              if (event.type === 'snapshot' || event.type === 'session_updated') {
                setSession(event.session);
              } else if (event.type === 'host_heartbeat') {
                setSession((prev) =>
                  prev ? { ...prev, host: event.host, hostOnline: !prev.revoked } : prev
                );
              } else if (event.type === 'call_created' || event.type === 'call_updated') {
                const incoming = event.call as ToolCallRecord;
                setSession((prev) => {
                  if (!prev) return prev;
                  const exists = prev.calls.some((c) => c.id === incoming.id);
                  const calls = exists
                    ? prev.calls.map((c) => (c.id === incoming.id ? incoming : c))
                    : [incoming, ...prev.calls];
                  const counts = {
                    total: calls.length,
                    pending: 0,
                    running: 0,
                    completed: 0,
                    blockedOrDenied: 0,
                    errors: 0,
                  };
                  for (const c of calls) {
                    if (c.status === 'pending_approval' || c.status === 'queued') counts.pending += 1;
                    else if (c.status === 'running') counts.running += 1;
                    else if (c.status === 'completed') counts.completed += 1;
                    else if (c.status === 'denied' || c.status === 'blocked') counts.blockedOrDenied += 1;
                    else if (c.status === 'error') counts.errors += 1;
                  }
                  return { ...prev, calls, counts };
                });
              }
            } catch {
              // Skip malformed frames
            }
          }
        }
      } catch {
        // Stream aborted or disconnected
      }
    }

    void connectStream();
    return () => controller.abort();
  }, [session?.id, hostToken]);

  // Browser File System Access host bridge loop (heartbeat + execute queued file calls)
  useEffect(() => {
    if (!session?.id || !hostToken || !browserFolderName || session.revoked) return;
    const sessionId = session.id;
    const token = hostToken;
    let cancelled = false;

    async function sendHeartbeat() {
      const handle = dirHandleRef.current;
      if (!handle) return;
      await fetch(`/api/relay/${sessionId}/heartbeat`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${token}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          transport: 'browser',
          hostname: 'Browser Bridge',
          platform: navigator.platform || 'browser',
          workspaceRoot: handle.name,
          fullAccess: false,
        }),
      }).catch(() => {});
    }

    async function pollLoop() {
      await sendHeartbeat();
      while (!cancelled) {
        try {
          const handle = dirHandleRef.current;
          if (!handle) break;
          const res = await fetch(`/api/relay/${sessionId}/poll`, {
            headers: { Authorization: `Bearer ${token}` },
          });
          if (res.ok) {
            const data = await res.json();
            const calls: ToolCallRecord[] = Array.isArray(data.calls) ? data.calls : [];
            for (const call of calls) {
              const outcome = await executeBrowserToolCall(handle, call);
              await fetch(`/api/relay/${sessionId}/result`, {
                method: 'POST',
                headers: {
                  Authorization: `Bearer ${token}`,
                  'Content-Type': 'application/json',
                },
                body: JSON.stringify({
                  callId: call.id,
                  ok: outcome.ok,
                  result: outcome.result,
                }),
              });
            }
          }
        } catch {
          // Ignore transient poll errors
        }
        await new Promise((r) => setTimeout(r, 900));
      }
    }

    const hbTimer = setInterval(() => {
      if (!cancelled) void sendHeartbeat();
    }, 8000);
    void pollLoop();

    return () => {
      cancelled = true;
      clearInterval(hbTimer);
    };
  }, [session?.id, hostToken, browserFolderName, session?.revoked]);

  async function handleMountBrowserFolder() {
    if (!browserFsSupported) return;
    try {
      const handle = await pickLocalDirectory();
      dirHandleRef.current = handle;
      setBrowserFolderName(handle.name);
    } catch {
      // User cancelled picker
    }
  }

  async function patchSession(patch: Record<string, unknown>) {
    if (!session || !hostToken) return;
    const res = await fetch(`/api/relay/${session.id}`, {
      method: 'PATCH',
      headers: {
        Authorization: `Bearer ${hostToken}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify(patch),
    });
    if (!res.ok) {
      const data = await res.json().catch(() => ({}));
      throw new Error(data.error || 'Failed to update session.');
    }
    const data = await res.json();
    setSession(data.session);
  }

  async function handleApproveOrDeny(callId: string, approve: boolean) {
    if (!session || !hostToken) return;
    await fetch(`/api/relay/${session.id}/approve`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${hostToken}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ callId, approve }),
    });
  }

  async function handleDispatch(tool: ToolName, args: ToolCallArgs, source = 'console-test') {
    if (!session || !hostToken) return;
    const res = await fetch(`/api/relay/${session.id}/call`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${hostToken}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ tool, args, source }),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok && res.status !== 403) {
      throw new Error(data.error || 'Unable to send tool call.');
    }
  }

  async function handleDispatchWait(tool: ToolName, args: ToolCallArgs): Promise<ToolCallResult | null> {
    if (!session || !hostToken) return null;
    const res = await fetch(`/api/relay/${session.id}/call?wait=true`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${hostToken}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ tool, args, source: 'workspace-ui' }),
    });
    const data = await res.json().catch(() => ({}));
    return data.call?.result ?? null;
  }

  async function handleJoinSession(sessionId: string, token: string) {
    const res = await fetch(`/api/relay/${sessionId}`, {
      headers: { Authorization: `Bearer ${token}` },
    });
    if (!res.ok) {
      throw new Error('Could not authenticate with that Session ID and Host Token.');
    }
    const data = await res.json();
    if (data.session?.role !== 'host') {
      throw new Error('Provide the Host Token, not the Agent Token.');
    }
    setSession(data.session);
    setHostToken(token);
    try {
      window.sessionStorage.setItem(
        'deskline-active-session',
        JSON.stringify({ sessionId, hostToken: token })
      );
    } catch {
      // Ignore storage errors
    }
  }

  const currentTabLabel = NAV_ITEMS.find((i) => i.key === activeTab)?.label || 'Overview';

  const snippetCtx: SnippetContext | null = session
    ? {
        origin,
        sessionId: session.id,
        pairingCode: session.pairingCode,
        hostToken,
        agentToken: session.agentToken || '',
        workspaceRoot: session.host?.workspaceRoot,
      }
    : null;

  return (
    <div className="min-h-screen flex bg-[#F7F8FA] dark:bg-[#0B0F17] text-[#0F172A] dark:text-[#E6ECF5]">
      {/* Desktop Sidebar */}
      <aside className="hidden lg:flex lg:flex-col lg:w-60 shrink-0 border-r border-[#E2E6EC] dark:border-[#1E293B] bg-white dark:bg-[#0F172A]">
        <div className="h-14 px-5 flex items-center border-b border-[#E2E6EC] dark:border-[#1E293B]">
          <span className="text-base font-bold tracking-tight text-[#0F172A] dark:text-[#F8FAFC] whitespace-nowrap shrink-0">
            Deskline
          </span>
        </div>

        <nav aria-label="Workspace navigation" className="flex-1 p-3 space-y-1">
          {NAV_ITEMS.map(({ key, label, icon: Icon }) => {
            const active = activeTab === key;
            return (
              <button
                key={key}
                type="button"
                onClick={() => setActiveTab(key)}
                className={`w-full flex items-center justify-between gap-2 px-3 py-2 text-xs font-medium rounded-md transition-colors whitespace-nowrap shrink-0 cursor-pointer ${
                  active
                    ? 'bg-[#EFF6FF] dark:bg-[#1E3A8A]/30 text-[#1D4ED8] dark:text-[#93C5FD]'
                    : 'text-[#475569] dark:text-[#94A3B8] hover:bg-[#F1F5F9] dark:hover:bg-[#1E293B] hover:text-[#0F172A] dark:hover:text-[#F8FAFC]'
                }`}
              >
                <span className="flex items-center gap-2.5">
                  <Icon className="w-4 h-4 shrink-0" aria-hidden="true" />
                  {label}
                </span>
                {key === 'queue' && session && session.counts.pending > 0 && (
                  <span className="text-[11px] font-mono tabular-nums text-[#B45309] dark:text-[#FBBF24]">
                    {session.counts.pending}
                  </span>
                )}
              </button>
            );
          })}
        </nav>

        <div className="p-4 border-t border-[#E2E6EC] dark:border-[#1E293B] space-y-1 text-xs">
          {session && (
            <>
              <p className="text-[#64748B] dark:text-[#94A3B8]">Pairing code</p>
              <p className="font-mono font-semibold text-[#0F172A] dark:text-[#F1F5F9]">
                {session.pairingCode}
              </p>
              <p className="pt-1 text-[11px] text-[#64748B] dark:text-[#94A3B8]">
                {session.hostOnline
                  ? `Host active · ${session.host?.transport}`
                  : 'Waiting for local host'}
              </p>
            </>
          )}
        </div>
      </aside>

      {/* Mobile navigation drawer */}
      {mobileMenuOpen && (
        <div className="fixed inset-0 z-50 lg:hidden flex">
          <div
            className="fixed inset-0 bg-black/40"
            onClick={() => setMobileMenuOpen(false)}
            aria-hidden="true"
          />
          <aside className="relative w-64 max-w-[82vw] bg-white dark:bg-[#0F172A] border-r border-[#E2E6EC] dark:border-[#1E293B] flex flex-col z-10">
            <div className="h-14 px-4 flex items-center justify-between border-b border-[#E2E6EC] dark:border-[#1E293B]">
              <span className="text-base font-bold tracking-tight text-[#0F172A] dark:text-[#F8FAFC]">
                Deskline
              </span>
              <button
                type="button"
                onClick={() => setMobileMenuOpen(false)}
                aria-label="Close navigation menu"
                className="p-2 rounded-md text-[#475569] dark:text-[#94A3B8] hover:bg-[#F1F5F9] dark:hover:bg-[#1E293B] cursor-pointer"
              >
                <X className="w-4 h-4" aria-hidden="true" />
              </button>
            </div>
            <nav aria-label="Mobile workspace navigation" className="flex-1 p-3 space-y-1">
              {NAV_ITEMS.map(({ key, label, icon: Icon }) => (
                <button
                  key={key}
                  type="button"
                  onClick={() => {
                    setActiveTab(key);
                    setMobileMenuOpen(false);
                  }}
                  className={`w-full flex items-center gap-2.5 px-3 py-2.5 text-sm font-medium rounded-md transition-colors cursor-pointer ${
                    activeTab === key
                      ? 'bg-[#EFF6FF] dark:bg-[#1E3A8A]/30 text-[#1D4ED8] dark:text-[#93C5FD]'
                      : 'text-[#475569] dark:text-[#94A3B8] hover:bg-[#F1F5F9] dark:hover:bg-[#1E293B]'
                  }`}
                >
                  <Icon className="w-4 h-4 shrink-0" aria-hidden="true" />
                  {label}
                </button>
              ))}
            </nav>
          </aside>
        </div>
      )}

      {/* Main Content Area */}
      <div className="flex-1 flex flex-col min-w-0">
        {/* Top Bar */}
        <header className="h-14 px-4 sm:px-6 border-b border-[#E2E6EC] dark:border-[#1E293B] bg-white dark:bg-[#0F172A] flex items-center justify-between gap-4 shrink-0">
          <div className="flex items-center gap-3 min-w-0">
            <button
              type="button"
              onClick={() => setMobileMenuOpen(true)}
              aria-label="Open navigation menu"
              className="lg:hidden p-2 -ml-2 rounded-md text-[#475569] dark:text-[#94A3B8] hover:bg-[#F1F5F9] dark:hover:bg-[#1E293B] cursor-pointer"
            >
              <Menu className="w-4 h-4" aria-hidden="true" />
            </button>
            <span className="lg:hidden text-sm font-bold text-[#0F172A] dark:text-[#F8FAFC] whitespace-nowrap shrink-0">
              Deskline
            </span>
            <span className="hidden sm:inline text-xs text-[#64748B] dark:text-[#94A3B8] truncate">
              {session ? `${session.name} / ${currentTabLabel}` : currentTabLabel}
            </span>
          </div>

          <div className="flex items-center gap-2 shrink-0">
            <button
              type="button"
              onClick={toggleTheme}
              aria-label={darkMode ? 'Switch to light mode' : 'Switch to dark mode'}
              className="p-2 rounded-md border border-[#E2E6EC] dark:border-[#334155] text-[#475569] dark:text-[#CBD5E1] hover:bg-[#F1F5F9] dark:hover:bg-[#1E293B] transition-colors cursor-pointer"
            >
              {darkMode ? (
                <Sun className="w-4 h-4" aria-hidden="true" />
              ) : (
                <Moon className="w-4 h-4" aria-hidden="true" />
              )}
            </button>
            <button
              type="button"
              onClick={createNewSession}
              className="inline-flex items-center gap-1.5 px-3.5 py-2 text-xs font-medium rounded-md bg-[#2563EB] text-white hover:bg-[#1D4ED8] transition-colors whitespace-nowrap shrink-0 cursor-pointer"
            >
              <Plus className="w-3.5 h-3.5" aria-hidden="true" />
              New Session
            </button>
          </div>
        </header>

        {/* Scrollable Workspace Viewport */}
        <main className="flex-1 p-4 sm:p-6 lg:p-8 max-w-[1220px] w-full mx-auto">
          {loading && !session ? (
            <div className="space-y-4">
              <div className="h-8 w-72 rounded bg-[#E2E6EC]/70 dark:bg-[#1E293B]" />
              <div className="h-24 rounded-lg bg-[#E2E6EC]/50 dark:bg-[#1E293B]/60" />
              <div className="grid grid-cols-1 xl:grid-cols-2 gap-6">
                <div className="h-72 rounded-lg bg-[#E2E6EC]/50 dark:bg-[#1E293B]/60" />
                <div className="h-72 rounded-lg bg-[#E2E6EC]/50 dark:bg-[#1E293B]/60" />
              </div>
            </div>
          ) : loadError && !session ? (
            <div className="border border-[#FECACA] dark:border-[#7F1D1D] rounded-lg bg-[#FEF2F2] dark:bg-[#450A0A]/40 p-6 space-y-3">
              <p className="text-sm font-medium text-[#B91C1C] dark:text-[#FCA5A5]">{loadError}</p>
              <button
                type="button"
                onClick={createNewSession}
                className="px-4 py-2 text-xs font-medium rounded-md bg-[#2563EB] text-white hover:bg-[#1D4ED8] cursor-pointer"
              >
                Retry
              </button>
            </div>
          ) : session && snippetCtx ? (
            <>
              {activeTab === 'overview' && (
                <OverviewView
                  session={session}
                  snippetCtx={snippetCtx}
                  browserFolderName={browserFolderName}
                  browserFsSupported={browserFsSupported}
                  onMountBrowserFolder={handleMountBrowserFolder}
                  onUpdateMode={async (mode: PermissionMode) => patchSession({ permissionMode: mode })}
                  onRevoke={async () => patchSession({ revoked: true })}
                  onApprove={async (callId) => handleApproveOrDeny(callId, true)}
                  onDeny={async (callId) => handleApproveOrDeny(callId, false)}
                  onDispatch={handleDispatch}
                  onNavigate={(tab) => setActiveTab(tab)}
                />
              )}

              {activeTab === 'desktop' && (
                <DesktopAppView
                  snippetCtx={snippetCtx}
                  hostConnectedDesktop={
                    session.hostOnline && session.host?.transport === 'desktop'
                  }
                />
              )}

              {activeTab === 'queue' && (
                <CommandQueueView
                  session={session}
                  onApprove={async (callId) => handleApproveOrDeny(callId, true)}
                  onDeny={async (callId) => handleApproveOrDeny(callId, false)}
                  onDispatch={handleDispatch}
                />
              )}

              {activeTab === 'workspace' && (
                <WorkspaceView
                  session={session}
                  browserFolderName={browserFolderName}
                  browserFsSupported={browserFsSupported}
                  onMountBrowserFolder={handleMountBrowserFolder}
                  onListBrowser={async (path) => {
                    if (!dirHandleRef.current) return [];
                    return await listBrowserDir(dirHandleRef.current, path, false);
                  }}
                  onReadBrowser={async (path) => {
                    if (!dirHandleRef.current) throw new Error('No folder mounted.');
                    return await readBrowserFile(dirHandleRef.current, path);
                  }}
                  onWriteBrowser={async (path, content) => {
                    if (!dirHandleRef.current) throw new Error('No folder mounted.');
                    await writeBrowserFile(dirHandleRef.current, path, content);
                  }}
                  onDispatchWait={handleDispatchWait}
                />
              )}

              {activeTab === 'connect' && <ConnectAgentView snippetCtx={snippetCtx} />}

              {activeTab === 'permissions' && (
                <PermissionsView
                  session={session}
                  hostToken={hostToken}
                  onUpdateMode={async (mode: PermissionMode) => patchSession({ permissionMode: mode })}
                  onUpdateBlocked={async (patterns) => patchSession({ blockedPatterns: patterns })}
                  onRotateAgentToken={async () => patchSession({ rotateAgentToken: true })}
                  onRevoke={async () => patchSession({ revoked: true })}
                  onJoinSession={handleJoinSession}
                />
              )}
            </>
          ) : null}
        </main>
      </div>
    </div>
  );
}
