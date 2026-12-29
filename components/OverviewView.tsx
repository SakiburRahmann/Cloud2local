'use client';

import { useState } from 'react';
import {
  Download,
  FolderOpen,
  Terminal,
  ArrowRight,
  ShieldAlert,
  Play,
} from 'lucide-react';
import {
  PERMISSION_MODE_LABELS,
  PermissionMode,
  SessionSnapshot,
  ToolCallArgs,
  ToolName,
} from '@/lib/protocol';
import {
  buildCurlSnippet,
  buildDaemonRunCommand,
  buildMcpConfigSnippet,
  buildPythonSnippet,
  buildSystemPromptSnippet,
  SnippetContext,
} from '@/lib/snippets';
import { CodeSnippetBlock } from './CodeSnippetBlock';
import { CallRow } from './CallRow';

interface OverviewViewProps {
  session: SessionSnapshot;
  snippetCtx: SnippetContext;
  browserFolderName: string | null;
  browserFsSupported: boolean;
  onMountBrowserFolder: () => Promise<void>;
  onUpdateMode: (mode: PermissionMode) => Promise<void>;
  onRevoke: () => Promise<void>;
  onApprove: (callId: string) => Promise<void>;
  onDeny: (callId: string) => Promise<void>;
  onDispatch: (tool: ToolName, args: ToolCallArgs, source?: string) => Promise<void>;
  onNavigate: (tab: 'desktop' | 'queue' | 'workspace' | 'connect' | 'permissions') => void;
}

type SnippetTab = 'prompt' | 'mcp' | 'curl' | 'python';

export function OverviewView({
  session,
  snippetCtx,
  browserFolderName,
  browserFsSupported,
  onMountBrowserFolder,
  onUpdateMode,
  onRevoke,
  onApprove,
  onDeny,
  onDispatch,
  onNavigate,
}: OverviewViewProps) {
  const [snippetTab, setSnippetTab] = useState<SnippetTab>('prompt');
  const [fullAccessFlag, setFullAccessFlag] = useState(session.permissionMode === 'full_access');
  const [testingCall, setTestingCall] = useState(false);

  const daemonCommand = buildDaemonRunCommand(snippetCtx, fullAccessFlag);
  const activeSnippet =
    snippetTab === 'prompt'
      ? buildSystemPromptSnippet(snippetCtx)
      : snippetTab === 'mcp'
        ? buildMcpConfigSnippet(snippetCtx)
        : snippetTab === 'curl'
          ? buildCurlSnippet(snippetCtx)
          : buildPythonSnippet(snippetCtx);

  const activeSnippetLabel =
    snippetTab === 'prompt'
      ? 'Paste into any cloud coding agent'
      : snippetTab === 'mcp'
        ? 'Remote MCP HTTP config (Claude.ai, ChatGPT web, MCP clients)'
        : snippetTab === 'curl'
          ? 'Shell / curl invocation'
          : 'Python helper client';

  const hostStatusText = session.revoked
    ? 'Session revoked'
    : session.hostOnline
      ? session.host?.transport === 'desktop'
        ? `Desktop app connected (${session.host.hostname})`
        : session.host?.transport === 'daemon'
          ? `Daemon connected (${session.host.hostname})`
          : `Browser folder mounted (${browserFolderName || session.host?.workspaceRoot})`
      : 'Waiting for local host';

  const hostStatusClass = session.revoked
    ? 'text-[#B91C1C] dark:text-[#F87171]'
    : session.hostOnline
      ? 'text-[#15803D] dark:text-[#4ADE80]'
      : 'text-[#B45309] dark:text-[#FBBF24]';

  async function handleSendTestCall() {
    setTestingCall(true);
    try {
      await onDispatch('system_info', {}, 'console-test');
    } finally {
      setTestingCall(false);
    }
  }

  const recentCalls = session.calls.slice(0, 6);

  return (
    <div className="space-y-8">
      {/* Intro & Live Session Strip */}
      <section className="space-y-5">
        <div className="flex flex-col lg:flex-row lg:items-end justify-between gap-4">
          <div className="space-y-1.5 max-w-2xl">
            <h1 className="text-2xl sm:text-[28px] font-semibold tracking-tight text-[#0F172A] dark:text-[#F8FAFC] text-balance">
              Route cloud coding agents straight to your laptop
            </h1>
            <p className="text-sm leading-relaxed text-[#475569] dark:text-[#94A3B8]">
              Connect Z.ai GLM cloud sandboxes, Manus, Devin, or any remote MCP agent to your local
              terminal and project files with zero API keys and live approval control.
            </p>
          </div>
          <div className="flex items-center gap-2.5 shrink-0">
            <button
              type="button"
              onClick={() => onNavigate('connect')}
              className="px-4 py-2 text-xs font-medium rounded-md border border-[#E2E6EC] dark:border-[#334155] bg-white dark:bg-[#111827] text-[#0F172A] dark:text-[#E2E8F0] hover:bg-[#F1F5F9] dark:hover:bg-[#1E293B] transition-colors whitespace-nowrap shrink-0 cursor-pointer"
            >
              Agent Guides
            </button>
            {!session.revoked && (
              <button
                type="button"
                onClick={onRevoke}
                className="inline-flex items-center gap-1.5 px-4 py-2 text-xs font-medium rounded-md border border-[#FECACA] dark:border-[#7F1D1D] bg-[#FEF2F2] dark:bg-[#450A0A]/40 text-[#B91C1C] dark:text-[#FCA5A5] hover:bg-[#FEE2E2] dark:hover:bg-[#7F1D1D]/50 transition-colors whitespace-nowrap shrink-0 cursor-pointer"
              >
                <ShieldAlert className="w-3.5 h-3.5" aria-hidden="true" />
                Kill Switch
              </button>
            )}
          </div>
        </div>

        {/* Hairline summary row (tabular numerals, zero pills) */}
        <div className="grid grid-cols-2 lg:grid-cols-4 border border-[#E2E6EC] dark:border-[#1E293B] rounded-lg bg-white dark:bg-[#0F172A] divide-y lg:divide-y-0 lg:divide-x divide-[#E2E6EC] dark:divide-[#1E293B]">
          <div className="p-4">
            <p className="text-xs text-[#64748B] dark:text-[#94A3B8]">Host status</p>
            <p className={`mt-1 text-sm font-medium truncate ${hostStatusClass}`}>{hostStatusText}</p>
            <p className="mt-0.5 text-xs text-[#64748B] dark:text-[#94A3B8] font-mono">
              {session.pairingCode}
            </p>
          </div>
          <div className="p-4">
            <p className="text-xs text-[#64748B] dark:text-[#94A3B8]">Active policy</p>
            <p className="mt-1 text-sm font-medium text-[#0F172A] dark:text-[#F1F5F9]">
              {PERMISSION_MODE_LABELS[session.permissionMode].label}
            </p>
            <button
              type="button"
              onClick={() => onNavigate('permissions')}
              className="mt-0.5 text-xs text-[#2563EB] dark:text-[#60A5FA] hover:underline cursor-pointer"
            >
              Adjust rules
            </button>
          </div>
          <div className="p-4">
            <p className="text-xs text-[#64748B] dark:text-[#94A3B8]">Pending / queued</p>
            <p className="mt-1 text-xl font-semibold text-[#0F172A] dark:text-[#F8FAFC] tabular-nums">
              {session.counts.pending}
            </p>
            <p className="mt-0.5 text-xs text-[#64748B] dark:text-[#94A3B8] tabular-nums">
              {session.counts.running} running now
            </p>
          </div>
          <div className="p-4">
            <p className="text-xs text-[#64748B] dark:text-[#94A3B8]">Total actions</p>
            <p className="mt-1 text-xl font-semibold text-[#0F172A] dark:text-[#F8FAFC] tabular-nums">
              {session.counts.total}
            </p>
            <p className="mt-0.5 text-xs text-[#64748B] dark:text-[#94A3B8] tabular-nums">
              {session.counts.completed} completed · {session.counts.blockedOrDenied} blocked
            </p>
          </div>
        </div>
      </section>

      {/* 2-Step Pairing Workbench */}
      <section className="grid grid-cols-1 xl:grid-cols-2 gap-6 items-stretch">
        {/* Step 1: Attach local computer */}
        <div className="border border-[#E2E6EC] dark:border-[#1E293B] rounded-lg bg-white dark:bg-[#0F172A] p-5 flex flex-col gap-4">
          <div className="flex items-start justify-between gap-4">
            <div>
              <h2 className="text-base font-semibold text-[#0F172A] dark:text-[#F8FAFC]">
                1. Connect your computer
              </h2>
              <p className="mt-1 text-xs leading-relaxed text-[#475569] dark:text-[#94A3B8]">
                Run the zero-dependency Node.js daemon for full terminal and filesystem control, or
                mount a local folder directly in this browser for file-only edits.
              </p>
            </div>
            <Terminal className="w-4 h-4 text-[#64748B] shrink-0 mt-1" aria-hidden="true" />
          </div>

          <div className="flex flex-wrap items-center gap-2.5">
            <a
              href="/api/desktop/download"
              download="deskline-desktop-tauri.zip"
              className="inline-flex items-center gap-1.5 px-3.5 py-2 text-xs font-medium rounded-md bg-[#2563EB] text-white hover:bg-[#1D4ED8] transition-colors whitespace-nowrap shrink-0"
            >
              <Download className="w-3.5 h-3.5" aria-hidden="true" />
              Download Desktop App
            </a>
            <a
              href="/api/daemon/download"
              download="deskline-agent.mjs"
              className="inline-flex items-center gap-1.5 px-3.5 py-2 text-xs font-medium rounded-md border border-[#E2E6EC] dark:border-[#334155] text-[#0F172A] dark:text-[#E2E8F0] hover:bg-[#F1F5F9] dark:hover:bg-[#1E293B] transition-colors whitespace-nowrap shrink-0"
            >
              <Download className="w-3.5 h-3.5" aria-hidden="true" />
              Node daemon
            </a>
            <button
              type="button"
              onClick={onMountBrowserFolder}
              disabled={!browserFsSupported || session.revoked}
              className="inline-flex items-center gap-1.5 px-3.5 py-2 text-xs font-medium rounded-md border border-[#E2E6EC] dark:border-[#334155] text-[#0F172A] dark:text-[#E2E8F0] hover:bg-[#F1F5F9] dark:hover:bg-[#1E293B] disabled:opacity-50 transition-colors whitespace-nowrap shrink-0 cursor-pointer"
            >
              <FolderOpen className="w-3.5 h-3.5" aria-hidden="true" />
              {browserFolderName ? `Mounted: ${browserFolderName}` : 'Mount folder'}
            </button>
          </div>

          <label className="flex items-center gap-2 text-xs text-[#475569] dark:text-[#94A3B8] cursor-pointer select-none">
            <input
              type="checkbox"
              checked={fullAccessFlag}
              onChange={(e) => {
                const next = e.target.checked;
                setFullAccessFlag(next);
                if (next && session.permissionMode !== 'full_access') {
                  void onUpdateMode('full_access');
                }
              }}
              className="rounded border-[#CBD5E1] accent-[#2563EB]"
            />
            Include <span className="font-mono text-[#0F172A] dark:text-[#E2E8F0]">--full-access</span>{' '}
            (allow paths outside the launch directory)
          </label>

          <CodeSnippetBlock
            code={daemonCommand}
            label="Run on macOS, Linux, or Windows (Node 18+)"
            ariaLabel="Copy daemon startup command"
            maxHeightClass="max-h-40"
            wrapLongLines
          />

          <p className="text-xs text-[#64748B] dark:text-[#94A3B8] mt-auto">
            Outbound HTTPS only · no port forwarding or static IP needed · stop anytime with Ctrl+C.
          </p>
        </div>

        {/* Step 2: Hand snippet to cloud agent */}
        <div className="border border-[#E2E6EC] dark:border-[#1E293B] rounded-lg bg-white dark:bg-[#0F172A] p-5 flex flex-col gap-4">
          <div className="space-y-3">
            <div>
              <h2 className="text-base font-semibold text-[#0F172A] dark:text-[#F8FAFC]">
                2. Pair any cloud agent
              </h2>
              <p className="mt-1 text-xs leading-relaxed text-[#475569] dark:text-[#94A3B8]">
                Give your cloud coding agent the relay instructions below so it works on your local
                machine instead of its own cloud sandbox.
              </p>
            </div>
            <div
              role="tablist"
              aria-label="Integration snippet format"
              className="inline-flex items-center gap-1 p-1 bg-[#F1F5F9] dark:bg-[#1E293B] rounded-md"
            >
              {(
                [
                  ['prompt', 'Prompt'],
                  ['mcp', 'Remote MCP'],
                  ['curl', 'curl'],
                  ['python', 'Python'],
                ] as Array<[SnippetTab, string]>
              ).map(([key, label]) => (
                <button
                  key={key}
                  type="button"
                  role="tab"
                  aria-selected={snippetTab === key}
                  onClick={() => setSnippetTab(key)}
                  className={`px-2.5 py-1 text-xs font-medium rounded transition-colors whitespace-nowrap shrink-0 cursor-pointer ${
                    snippetTab === key
                      ? 'bg-white dark:bg-[#0F172A] text-[#0F172A] dark:text-[#F8FAFC] shadow-xs'
                      : 'text-[#475569] dark:text-[#94A3B8] hover:text-[#0F172A] dark:hover:text-[#F8FAFC]'
                  }`}
                >
                  {label}
                </button>
              ))}
            </div>
          </div>

          <CodeSnippetBlock
            code={activeSnippet}
            label={activeSnippetLabel}
            ariaLabel={`Copy ${snippetTab} snippet`}
            maxHeightClass="max-h-56"
            wrapLongLines={snippetTab === 'prompt'}
          />

          <div className="flex items-center justify-between gap-3 text-xs text-[#64748B] dark:text-[#94A3B8] mt-auto">
            <span>Authenticated with session-scoped bearer token.</span>
            <button
              type="button"
              onClick={() => onNavigate('connect')}
              className="inline-flex items-center gap-1 font-medium text-[#2563EB] dark:text-[#60A5FA] hover:underline whitespace-nowrap shrink-0 cursor-pointer"
            >
              More agent setups
              <ArrowRight className="w-3.5 h-3.5" aria-hidden="true" />
            </button>
          </div>
        </div>
      </section>

      {/* Recent Tool Activity */}
      <section className="space-y-3">
        <div className="flex items-center justify-between gap-4">
          <div>
            <h2 className="text-base font-semibold text-[#0F172A] dark:text-[#F8FAFC]">
              Live activity feed
            </h2>
            <p className="text-xs text-[#64748B] dark:text-[#94A3B8]">
              Every command and file edit sent by your cloud agent streams here in real time.
            </p>
          </div>
          <div className="flex items-center gap-2 shrink-0">
            <button
              type="button"
              disabled={testingCall || session.revoked}
              onClick={handleSendTestCall}
              className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium rounded-md border border-[#E2E6EC] dark:border-[#334155] bg-white dark:bg-[#111827] text-[#0F172A] dark:text-[#E2E8F0] hover:bg-[#F1F5F9] dark:hover:bg-[#1E293B] disabled:opacity-50 transition-colors whitespace-nowrap shrink-0 cursor-pointer"
            >
              <Play className="w-3.5 h-3.5" aria-hidden="true" />
              {testingCall ? 'Sending...' : 'Send test call'}
            </button>
            {session.calls.length > 0 && (
              <button
                type="button"
                onClick={() => onNavigate('queue')}
                className="text-xs font-medium text-[#2563EB] dark:text-[#60A5FA] hover:underline whitespace-nowrap shrink-0 cursor-pointer"
              >
                View all ({session.calls.length})
              </button>
            )}
          </div>
        </div>

        <div className="border border-[#E2E6EC] dark:border-[#1E293B] rounded-lg bg-white dark:bg-[#0F172A] overflow-hidden">
          {recentCalls.length === 0 ? (
            <div className="px-6 py-10 text-center space-y-3">
              <p className="text-sm font-medium text-[#0F172A] dark:text-[#F1F5F9]">
                No tool calls received yet
              </p>
              <p className="text-xs text-[#64748B] dark:text-[#94A3B8] max-w-md mx-auto">
                Start the local daemon or mount a folder above, then send a command from your cloud
                agent — or run a test call to verify the relay queue.
              </p>
              <button
                type="button"
                disabled={testingCall || session.revoked}
                onClick={handleSendTestCall}
                className="inline-flex items-center gap-1.5 px-4 py-2 text-xs font-medium rounded-md bg-[#2563EB] text-white hover:bg-[#1D4ED8] disabled:opacity-50 transition-colors cursor-pointer"
              >
                <Play className="w-3.5 h-3.5" aria-hidden="true" />
                Send test system_info call
              </button>
            </div>
          ) : (
            recentCalls.map((call) => (
              <CallRow key={call.id} call={call} onApprove={onApprove} onDeny={onDeny} />
            ))
          )}
        </div>
      </section>
    </div>
  );
}
