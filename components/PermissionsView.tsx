'use client';

import { useState } from 'react';
import { RefreshCw, ShieldAlert, Plus, Trash2, Link2 } from 'lucide-react';
import { PERMISSION_MODE_LABELS, PermissionMode, SessionSnapshot } from '@/lib/protocol';

interface PermissionsViewProps {
  session: SessionSnapshot;
  hostToken: string;
  onUpdateMode: (mode: PermissionMode) => Promise<void>;
  onUpdateBlocked: (patterns: string[]) => Promise<void>;
  onRotateAgentToken: () => Promise<void>;
  onRevoke: () => Promise<void>;
  onJoinSession: (sessionId: string, hostToken: string) => Promise<void>;
}

const MODES: PermissionMode[] = ['ask', 'auto_safe', 'full_access'];

export function PermissionsView({
  session,
  hostToken,
  onUpdateMode,
  onUpdateBlocked,
  onRotateAgentToken,
  onRevoke,
  onJoinSession,
}: PermissionsViewProps) {
  const [newPattern, setNewPattern] = useState('');
  const [joinId, setJoinId] = useState('');
  const [joinToken, setJoinToken] = useState('');
  const [joinError, setJoinError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [feedback, setFeedback] = useState<string | null>(null);

  async function handleAddPattern(e: React.FormEvent) {
    e.preventDefault();
    const trimmed = newPattern.trim();
    if (!trimmed) return;
    if (session.blockedPatterns.includes(trimmed)) {
      setNewPattern('');
      return;
    }
    setBusy(true);
    try {
      await onUpdateBlocked([...session.blockedPatterns, trimmed]);
      setNewPattern('');
      setFeedback(`Added blocked pattern "${trimmed}".`);
    } finally {
      setBusy(false);
    }
  }

  async function handleRemovePattern(pattern: string) {
    setBusy(true);
    try {
      await onUpdateBlocked(session.blockedPatterns.filter((p) => p !== pattern));
      setFeedback(`Removed blocked pattern "${pattern}".`);
    } finally {
      setBusy(false);
    }
  }

  async function handleRotate() {
    setBusy(true);
    try {
      await onRotateAgentToken();
      setFeedback('Rotated agent token. Previous agent credentials are now invalid.');
    } finally {
      setBusy(false);
    }
  }

  async function handleJoinSubmit(e: React.FormEvent) {
    e.preventDefault();
    setJoinError(null);
    if (!joinId.trim() || !joinToken.trim()) {
      setJoinError('Enter both a Session ID and Host Token.');
      return;
    }
    setBusy(true);
    try {
      await onJoinSession(joinId.trim(), joinToken.trim());
      setJoinId('');
      setJoinToken('');
      setFeedback('Connected to existing session.');
    } catch (err) {
      setJoinError(err instanceof Error ? err.message : 'Unable to connect to session.');
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="space-y-8">
      <div>
        <h1 className="text-xl font-semibold tracking-tight text-[#0F172A] dark:text-[#F8FAFC]">
          Permissions & Security
        </h1>
        <p className="mt-1 text-xs text-[#64748B] dark:text-[#94A3B8]">
          Control how autonomously cloud agents can run commands and edit files on your machine.
        </p>
      </div>

      {feedback && (
        <div className="px-4 py-2.5 rounded-md border border-[#BFDBFE] dark:border-[#1E3A8A] bg-[#EFF6FF] dark:bg-[#172554]/40 text-xs text-[#1D4ED8] dark:text-[#93C5FD]">
          {feedback}
        </div>
      )}

      {/* Permission modes */}
      <section className="space-y-3">
        <h2 className="text-sm font-semibold text-[#0F172A] dark:text-[#F8FAFC]">
          Execution mode
        </h2>
        <div className="grid grid-cols-1 md:grid-cols-3 gap-4">
          {MODES.map((mode) => {
            const active = session.permissionMode === mode;
            const info = PERMISSION_MODE_LABELS[mode];
            return (
              <button
                key={mode}
                type="button"
                disabled={session.revoked}
                onClick={async () => {
                  await onUpdateMode(mode);
                  setFeedback(`Execution mode set to "${info.label}".`);
                }}
                className={`text-left p-4 rounded-lg border transition-colors cursor-pointer disabled:opacity-50 ${
                  active
                    ? 'border-[#2563EB] bg-[#EFF6FF]/60 dark:bg-[#1E3A8A]/20'
                    : 'border-[#E2E6EC] dark:border-[#1E293B] bg-white dark:bg-[#0F172A] hover:bg-[#F8FAFC] dark:hover:bg-[#111827]'
                }`}
              >
                <div className="flex items-center justify-between gap-2">
                  <span className="text-sm font-semibold text-[#0F172A] dark:text-[#F8FAFC]">
                    {info.label}
                  </span>
                  {active && (
                    <span className="text-xs font-medium text-[#2563EB] dark:text-[#60A5FA]">
                      Active
                    </span>
                  )}
                </div>
                <p className="mt-1.5 text-xs leading-relaxed text-[#475569] dark:text-[#94A3B8]">
                  {info.summary}
                </p>
              </button>
            );
          })}
        </div>
      </section>

      {/* Blocked patterns */}
      <section className="border border-[#E2E6EC] dark:border-[#1E293B] rounded-lg bg-white dark:bg-[#0F172A] p-5 space-y-4">
        <div>
          <h2 className="text-sm font-semibold text-[#0F172A] dark:text-[#F8FAFC]">
            Blocked command patterns
          </h2>
          <p className="mt-1 text-xs text-[#64748B] dark:text-[#94A3B8]">
            Any <span className="font-mono">shell_exec</span> command containing one of these
            substrings is rejected immediately by the relay, even in Full access mode.
          </p>
        </div>

        <form onSubmit={handleAddPattern} className="flex flex-col sm:flex-row gap-2">
          <input
            type="text"
            value={newPattern}
            onChange={(e) => setNewPattern(e.target.value)}
            aria-label="Blocked command pattern"
            placeholder="Add pattern (for example: drop table)"
            className="flex-1 px-3 py-2 text-xs font-mono rounded-md border border-[#E2E6EC] dark:border-[#334155] bg-[#F8FAFC] dark:bg-[#111827] text-[#0F172A] dark:text-[#F8FAFC]"
          />
          <button
            type="submit"
            disabled={!newPattern.trim() || busy || session.revoked}
            className="inline-flex items-center justify-center gap-1.5 px-4 py-2 text-xs font-medium rounded-md bg-[#2563EB] text-white hover:bg-[#1D4ED8] disabled:opacity-50 transition-colors whitespace-nowrap shrink-0 cursor-pointer"
          >
            <Plus className="w-3.5 h-3.5" aria-hidden="true" />
            Add Rule
          </button>
        </form>

        <div className="divide-y divide-[#E2E6EC] dark:divide-[#1E293B] border-t border-[#E2E6EC] dark:border-[#1E293B]">
          {session.blockedPatterns.length === 0 ? (
            <p className="py-4 text-xs text-[#64748B] dark:text-[#94A3B8]">
              No blocked patterns configured.
            </p>
          ) : (
            session.blockedPatterns.map((pattern) => (
              <div
                key={pattern}
                className="py-2.5 flex items-center justify-between gap-4 text-xs"
              >
                <span className="font-mono text-[#0F172A] dark:text-[#E2E8F0]">{pattern}</span>
                <button
                  type="button"
                  disabled={busy || session.revoked}
                  onClick={() => handleRemovePattern(pattern)}
                  aria-label={`Remove blocked pattern ${pattern}`}
                  className="inline-flex items-center gap-1 text-[#64748B] hover:text-[#B91C1C] dark:hover:text-[#F87171] disabled:opacity-50 transition-colors cursor-pointer"
                >
                  <Trash2 className="w-3.5 h-3.5" aria-hidden="true" />
                  Remove
                </button>
              </div>
            ))
          )}
        </div>
      </section>

      {/* Session credentials & Kill Switch */}
      <section className="grid grid-cols-1 lg:grid-cols-2 gap-6">
        <div className="border border-[#E2E6EC] dark:border-[#1E293B] rounded-lg bg-white dark:bg-[#0F172A] p-5 space-y-4">
          <div>
            <h2 className="text-sm font-semibold text-[#0F172A] dark:text-[#F8FAFC]">
              Session credentials
            </h2>
            <p className="mt-1 text-xs text-[#64748B] dark:text-[#94A3B8]">
              Credentials live in memory for this browser tab only. Rotate the agent token to
              disconnect a cloud agent without restarting your local daemon.
            </p>
          </div>
          <dl className="space-y-2.5 text-xs">
            <div>
              <dt className="text-[#64748B] dark:text-[#94A3B8]">Session ID</dt>
              <dd className="font-mono text-[#0F172A] dark:text-[#F8FAFC] break-all">{session.id}</dd>
            </div>
            <div>
              <dt className="text-[#64748B] dark:text-[#94A3B8]">Agent token (for cloud agent)</dt>
              <dd className="font-mono text-[#0F172A] dark:text-[#F8FAFC] break-all">
                {session.agentToken || 'Hidden'}
              </dd>
            </div>
            <div>
              <dt className="text-[#64748B] dark:text-[#94A3B8]">Host token (for local daemon only)</dt>
              <dd className="font-mono text-[#0F172A] dark:text-[#F8FAFC] break-all">{hostToken}</dd>
            </div>
          </dl>
          <div className="flex flex-wrap items-center gap-2.5 pt-2">
            <button
              type="button"
              disabled={busy || session.revoked}
              onClick={handleRotate}
              className="inline-flex items-center gap-1.5 px-3.5 py-2 text-xs font-medium rounded-md border border-[#E2E6EC] dark:border-[#334155] text-[#0F172A] dark:text-[#E2E8F0] hover:bg-[#F1F5F9] dark:hover:bg-[#1E293B] disabled:opacity-50 cursor-pointer"
            >
              <RefreshCw className="w-3.5 h-3.5" aria-hidden="true" />
              Rotate agent token
            </button>
            <button
              type="button"
              disabled={busy || session.revoked}
              onClick={onRevoke}
              className="inline-flex items-center gap-1.5 px-3.5 py-2 text-xs font-medium rounded-md border border-[#FECACA] dark:border-[#7F1D1D] bg-[#FEF2F2] dark:bg-[#450A0A]/40 text-[#B91C1C] dark:text-[#FCA5A5] hover:bg-[#FEE2E2] dark:hover:bg-[#7F1D1D]/50 disabled:opacity-50 cursor-pointer"
            >
              <ShieldAlert className="w-3.5 h-3.5" aria-hidden="true" />
              {session.revoked ? 'Session revoked' : 'Revoke session'}
            </button>
          </div>
        </div>

        <form
          onSubmit={handleJoinSubmit}
          className="border border-[#E2E6EC] dark:border-[#1E293B] rounded-lg bg-white dark:bg-[#0F172A] p-5 space-y-4"
        >
          <div>
            <h2 className="text-sm font-semibold text-[#0F172A] dark:text-[#F8FAFC]">
              Reconnect existing session
            </h2>
            <p className="mt-1 text-xs text-[#64748B] dark:text-[#94A3B8]">
              Paste a Session ID and Host Token from an earlier tab to resume monitoring the same
              local daemon.
            </p>
          </div>
          <div className="space-y-1.5">
            <label htmlFor="join-session-id" className="block text-xs font-medium text-[#334155] dark:text-[#CBD5E1]">
              Session ID
            </label>
            <input
              id="join-session-id"
              type="text"
              value={joinId}
              onChange={(e) => setJoinId(e.target.value)}
              className="w-full px-3 py-2 text-xs font-mono rounded-md border border-[#E2E6EC] dark:border-[#334155] bg-[#F8FAFC] dark:bg-[#111827] text-[#0F172A] dark:text-[#F8FAFC]"
            />
          </div>
          <div className="space-y-1.5">
            <label htmlFor="join-host-token" className="block text-xs font-medium text-[#334155] dark:text-[#CBD5E1]">
              Host Token
            </label>
            <input
              id="join-host-token"
              type="password"
              value={joinToken}
              onChange={(e) => setJoinToken(e.target.value)}
              className="w-full px-3 py-2 text-xs font-mono rounded-md border border-[#E2E6EC] dark:border-[#334155] bg-[#F8FAFC] dark:bg-[#111827] text-[#0F172A] dark:text-[#F8FAFC]"
            />
          </div>
          {joinError && (
            <p className="text-xs text-[#B91C1C] dark:text-[#F87171]">{joinError}</p>
          )}
          <button
            type="submit"
            disabled={busy}
            className="inline-flex items-center gap-1.5 px-4 py-2 text-xs font-medium rounded-md border border-[#E2E6EC] dark:border-[#334155] text-[#0F172A] dark:text-[#E2E8F0] hover:bg-[#F1F5F9] dark:hover:bg-[#1E293B] disabled:opacity-50 cursor-pointer"
          >
            <Link2 className="w-3.5 h-3.5" aria-hidden="true" />
            Attach Session
          </button>
        </form>
      </section>
    </div>
  );
}
