'use client';

import { useMemo, useState } from 'react';
import { Plus, Search, Send, X } from 'lucide-react';
import {
  SessionSnapshot,
  TOOL_SPECS,
  ToolCallArgs,
  ToolName,
  summarizeToolCall,
} from '@/lib/protocol';
import { CallRow } from './CallRow';

interface CommandQueueViewProps {
  session: SessionSnapshot;
  onApprove: (callId: string) => Promise<void>;
  onDeny: (callId: string) => Promise<void>;
  onDispatch: (tool: ToolName, args: ToolCallArgs, source?: string) => Promise<void>;
}

type QueueFilter = 'all' | 'pending' | 'completed' | 'blocked' | 'error';

export function CommandQueueView({
  session,
  onApprove,
  onDeny,
  onDispatch,
}: CommandQueueViewProps) {
  const [filter, setFilter] = useState<QueueFilter>('all');
  const [query, setQuery] = useState('');
  const [showComposer, setShowComposer] = useState(false);

  const [tool, setTool] = useState<ToolName>('shell_exec');
  const [command, setCommand] = useState('git status');
  const [filePath, setFilePath] = useState('package.json');
  const [content, setContent] = useState('');
  const [oldText, setOldText] = useState('');
  const [newText, setNewText] = useState('');
  const [searchQuery, setSearchQuery] = useState('');
  const [sending, setSending] = useState(false);
  const [formError, setFormError] = useState<string | null>(null);

  const filteredCalls = useMemo(() => {
    const q = query.trim().toLowerCase();
    return session.calls.filter((call) => {
      if (filter === 'pending' && call.status !== 'pending_approval' && call.status !== 'queued' && call.status !== 'running') {
        return false;
      }
      if (filter === 'completed' && call.status !== 'completed') return false;
      if (filter === 'blocked' && call.status !== 'blocked' && call.status !== 'denied') return false;
      if (filter === 'error' && call.status !== 'error') return false;
      if (!q) return true;
      const summary = summarizeToolCall(call.tool, call.args).toLowerCase();
      return (
        call.tool.toLowerCase().includes(q) ||
        summary.includes(q) ||
        call.source.toLowerCase().includes(q)
      );
    });
  }, [session.calls, filter, query]);

  async function handleSubmit(e: React.FormEvent) {
    e.preventDefault();
    setFormError(null);
    let args: ToolCallArgs = {};

    if (tool === 'shell_exec') {
      if (!command.trim()) return setFormError('Enter a shell command.');
      args = { command: command.trim() };
    } else if (tool === 'read_file' || tool === 'delete_file') {
      if (!filePath.trim()) return setFormError('Enter a file path.');
      args = { path: filePath.trim() };
    } else if (tool === 'write_file') {
      if (!filePath.trim()) return setFormError('Enter a file path.');
      args = { path: filePath.trim(), content };
    } else if (tool === 'edit_file') {
      if (!filePath.trim() || !oldText) return setFormError('Enter a file path and existing text to replace.');
      args = { path: filePath.trim(), oldText, newText };
    } else if (tool === 'list_dir') {
      args = { path: filePath.trim() || '.' };
    } else if (tool === 'search_files') {
      if (!searchQuery.trim()) return setFormError('Enter a search query.');
      args = { query: searchQuery.trim(), path: filePath.trim() || '.' };
    }

    setSending(true);
    try {
      await onDispatch(tool, args, 'console-dispatch');
      setShowComposer(false);
    } catch (err) {
      setFormError(err instanceof Error ? err.message : 'Failed to dispatch tool call.');
    } finally {
      setSending(false);
    }
  }

  return (
    <div className="space-y-6">
      <div className="flex flex-col sm:flex-row sm:items-end justify-between gap-4">
        <div>
          <h1 className="text-xl font-semibold tracking-tight text-[#0F172A] dark:text-[#F8FAFC]">
            Command Queue
          </h1>
          <p className="mt-1 text-xs text-[#64748B] dark:text-[#94A3B8]">
            Inspect, approve, deny, or manually dispatch tool calls through the relay.
          </p>
        </div>
        <button
          type="button"
          onClick={() => setShowComposer((prev) => !prev)}
          disabled={session.revoked}
          className="inline-flex items-center gap-1.5 px-3.5 py-2 text-xs font-medium rounded-md bg-[#2563EB] text-white hover:bg-[#1D4ED8] disabled:opacity-50 transition-colors whitespace-nowrap shrink-0 cursor-pointer"
        >
          {showComposer ? (
            <>
              <X className="w-3.5 h-3.5" aria-hidden="true" />
              Close Composer
            </>
          ) : (
            <>
              <Plus className="w-3.5 h-3.5" aria-hidden="true" />
              Dispatch Tool Call
            </>
          )}
        </button>
      </div>

      {showComposer && (
        <form
          onSubmit={handleSubmit}
          className="border border-[#E2E6EC] dark:border-[#1E293B] rounded-lg bg-white dark:bg-[#0F172A] p-5 space-y-4"
        >
          <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2">
            <h2 className="text-sm font-semibold text-[#0F172A] dark:text-[#F8FAFC]">
              Dispatch tool call
            </h2>
            <p className="text-xs text-[#64748B] dark:text-[#94A3B8]">
              Evaluated against your current permission policy and blocked rules.
            </p>
          </div>

          <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
            <div className="space-y-1.5">
              <label
                htmlFor="dispatch-tool"
                className="block text-xs font-medium text-[#334155] dark:text-[#CBD5E1]"
              >
                Tool
              </label>
              <select
                id="dispatch-tool"
                value={tool}
                onChange={(e) => setTool(e.target.value as ToolName)}
                className="w-full px-3 py-2 text-sm rounded-md border border-[#E2E6EC] dark:border-[#334155] bg-white dark:bg-[#111827] text-[#0F172A] dark:text-[#F8FAFC]"
              >
                {TOOL_SPECS.map((spec) => (
                  <option key={spec.name} value={spec.name}>
                    {spec.name} — {spec.label}
                  </option>
                ))}
              </select>
            </div>

            {tool === 'shell_exec' && (
              <div className="space-y-1.5">
                <label
                  htmlFor="dispatch-command"
                  className="block text-xs font-medium text-[#334155] dark:text-[#CBD5E1]"
                >
                  Shell command
                </label>
                <input
                  id="dispatch-command"
                  type="text"
                  value={command}
                  onChange={(e) => setCommand(e.target.value)}
                  placeholder="npm test"
                  className="w-full px-3 py-2 text-sm font-mono rounded-md border border-[#E2E6EC] dark:border-[#334155] bg-white dark:bg-[#111827] text-[#0F172A] dark:text-[#F8FAFC]"
                />
              </div>
            )}

            {(tool === 'read_file' ||
              tool === 'write_file' ||
              tool === 'edit_file' ||
              tool === 'list_dir' ||
              tool === 'search_files' ||
              tool === 'delete_file') && (
              <div className="space-y-1.5">
                <label
                  htmlFor="dispatch-path"
                  className="block text-xs font-medium text-[#334155] dark:text-[#CBD5E1]"
                >
                  Path
                </label>
                <input
                  id="dispatch-path"
                  type="text"
                  value={filePath}
                  onChange={(e) => setFilePath(e.target.value)}
                  placeholder="."
                  className="w-full px-3 py-2 text-sm font-mono rounded-md border border-[#E2E6EC] dark:border-[#334155] bg-white dark:bg-[#111827] text-[#0F172A] dark:text-[#F8FAFC]"
                />
              </div>
            )}
          </div>

          {tool === 'search_files' && (
            <div className="space-y-1.5">
              <label
                htmlFor="dispatch-query"
                className="block text-xs font-medium text-[#334155] dark:text-[#CBD5E1]"
              >
                Search text
              </label>
              <input
                id="dispatch-query"
                type="text"
                value={searchQuery}
                onChange={(e) => setSearchQuery(e.target.value)}
                placeholder="TODO"
                className="w-full px-3 py-2 text-sm font-mono rounded-md border border-[#E2E6EC] dark:border-[#334155] bg-white dark:bg-[#111827] text-[#0F172A] dark:text-[#F8FAFC]"
              />
            </div>
          )}

          {tool === 'write_file' && (
            <div className="space-y-1.5">
              <label
                htmlFor="dispatch-content"
                className="block text-xs font-medium text-[#334155] dark:text-[#CBD5E1]"
              >
                File content
              </label>
              <textarea
                id="dispatch-content"
                rows={4}
                value={content}
                onChange={(e) => setContent(e.target.value)}
                className="w-full px-3 py-2 text-xs font-mono rounded-md border border-[#E2E6EC] dark:border-[#334155] bg-white dark:bg-[#111827] text-[#0F172A] dark:text-[#F8FAFC]"
              />
            </div>
          )}

          {tool === 'edit_file' && (
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
              <div className="space-y-1.5">
                <label
                  htmlFor="dispatch-old"
                  className="block text-xs font-medium text-[#334155] dark:text-[#CBD5E1]"
                >
                  Existing text
                </label>
                <textarea
                  id="dispatch-old"
                  rows={3}
                  value={oldText}
                  onChange={(e) => setOldText(e.target.value)}
                  className="w-full px-3 py-2 text-xs font-mono rounded-md border border-[#E2E6EC] dark:border-[#334155] bg-white dark:bg-[#111827] text-[#0F172A] dark:text-[#F8FAFC]"
                />
              </div>
              <div className="space-y-1.5">
                <label
                  htmlFor="dispatch-new"
                  className="block text-xs font-medium text-[#334155] dark:text-[#CBD5E1]"
                >
                  Replacement text
                </label>
                <textarea
                  id="dispatch-new"
                  rows={3}
                  value={newText}
                  onChange={(e) => setNewText(e.target.value)}
                  className="w-full px-3 py-2 text-xs font-mono rounded-md border border-[#E2E6EC] dark:border-[#334155] bg-white dark:bg-[#111827] text-[#0F172A] dark:text-[#F8FAFC]"
                />
              </div>
            </div>
          )}

          {formError && (
            <p className="text-xs font-medium text-[#B91C1C] dark:text-[#F87171]">{formError}</p>
          )}

          <div className="flex items-center justify-end gap-2">
            <button
              type="button"
              onClick={() => setShowComposer(false)}
              className="px-3.5 py-2 text-xs font-medium rounded-md border border-[#E2E6EC] dark:border-[#334155] text-[#475569] dark:text-[#CBD5E1] hover:bg-[#F1F5F9] dark:hover:bg-[#1E293B] cursor-pointer"
            >
              Cancel
            </button>
            <button
              type="submit"
              disabled={sending}
              className="inline-flex items-center gap-1.5 px-4 py-2 text-xs font-medium rounded-md bg-[#2563EB] text-white hover:bg-[#1D4ED8] disabled:opacity-50 transition-colors cursor-pointer"
            >
              <Send className="w-3.5 h-3.5" aria-hidden="true" />
              {sending ? 'Sending...' : 'Send Tool Call'}
            </button>
          </div>
        </form>
      )}

      {/* Filter & search bar */}
      <div className="flex flex-col md:flex-row md:items-center justify-between gap-3">
        <div
          role="tablist"
          aria-label="Filter tool calls"
          className="flex flex-wrap items-center gap-1 p-1 bg-[#EAEFF5] dark:bg-[#1E293B] rounded-md self-start"
        >
          {(
            [
              ['all', `All (${session.calls.length})`],
              ['pending', `Pending (${session.counts.pending + session.counts.running})`],
              ['completed', `Completed (${session.counts.completed})`],
              ['blocked', `Blocked (${session.counts.blockedOrDenied})`],
              ['error', `Errors (${session.counts.errors})`],
            ] as Array<[QueueFilter, string]>
          ).map(([key, label]) => (
            <button
              key={key}
              type="button"
              role="tab"
              aria-selected={filter === key}
              onClick={() => setFilter(key)}
              className={`px-3 py-1.5 text-xs font-medium rounded transition-colors whitespace-nowrap shrink-0 tabular-nums cursor-pointer ${
                filter === key
                  ? 'bg-white dark:bg-[#0F172A] text-[#0F172A] dark:text-[#F8FAFC] shadow-xs'
                  : 'text-[#475569] dark:text-[#94A3B8] hover:text-[#0F172A] dark:hover:text-[#F8FAFC]'
              }`}
            >
              {label}
            </button>
          ))}
        </div>

        <div className="relative w-full md:w-72">
          <Search
            className="w-4 h-4 text-[#64748B] absolute left-3 top-1/2 -translate-y-1/2 pointer-events-none"
            aria-hidden="true"
          />
          <input
            type="search"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            aria-label="Search tool calls"
            placeholder="Filter by command, path, or source"
            className="w-full pl-9 pr-3 py-2 text-xs rounded-md border border-[#E2E6EC] dark:border-[#334155] bg-white dark:bg-[#0F172A] text-[#0F172A] dark:text-[#F8FAFC]"
          />
        </div>
      </div>

      {/* Queue list */}
      <div className="border border-[#E2E6EC] dark:border-[#1E293B] rounded-lg bg-white dark:bg-[#0F172A] overflow-hidden">
        {filteredCalls.length === 0 ? (
          <div className="px-6 py-10 text-center space-y-2">
            <p className="text-sm font-medium text-[#0F172A] dark:text-[#F1F5F9]">
              {session.calls.length === 0 ? 'Queue is empty' : 'No matching tool calls'}
            </p>
            <p className="text-xs text-[#64748B] dark:text-[#94A3B8]">
              {session.calls.length === 0
                ? 'Use "Dispatch Tool Call" to send a command or connect your cloud agent.'
                : 'Try clearing the filter or search query.'}
            </p>
          </div>
        ) : (
          filteredCalls.map((call) => (
            <CallRow key={call.id} call={call} onApprove={onApprove} onDeny={onDeny} />
          ))
        )}
      </div>
    </div>
  );
}
