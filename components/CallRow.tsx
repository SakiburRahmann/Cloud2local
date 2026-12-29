'use client';

import { useState } from 'react';
import { ChevronDown, ChevronRight, Check, X } from 'lucide-react';
import { CALL_STATUS_META, ToolCallRecord, summarizeToolCall } from '@/lib/protocol';

interface CallRowProps {
  call: ToolCallRecord;
  onApprove?: (callId: string) => Promise<void>;
  onDeny?: (callId: string) => Promise<void>;
  defaultExpanded?: boolean;
}

function formatTime(ts: number): string {
  return new Date(ts).toLocaleTimeString([], {
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
  });
}

export function CallRow({
  call,
  onApprove,
  onDeny,
  defaultExpanded = false,
}: CallRowProps) {
  const [expanded, setExpanded] = useState(defaultExpanded || call.status === 'pending_approval');
  const [busy, setBusy] = useState<'approve' | 'deny' | null>(null);
  const statusMeta = CALL_STATUS_META[call.status];
  const summary = summarizeToolCall(call.tool, call.args);

  async function handleDecision(approve: boolean) {
    if (busy) return;
    setBusy(approve ? 'approve' : 'deny');
    try {
      if (approve && onApprove) await onApprove(call.id);
      if (!approve && onDeny) await onDeny(call.id);
    } finally {
      setBusy(null);
    }
  }

  return (
    <div className="border-b border-[#E2E6EC] dark:border-[#1E293B] last:border-b-0">
      <div className="flex flex-col sm:flex-row sm:items-center gap-3 px-4 py-3 hover:bg-[#F8FAFC] dark:hover:bg-[#111827]/70 transition-colors">
        <button
          type="button"
          onClick={() => setExpanded((prev) => !prev)}
          aria-expanded={expanded}
          aria-label={`Toggle details for ${call.tool} ${summary}`}
          className="flex items-start sm:items-center gap-2.5 flex-1 min-w-0 text-left cursor-pointer"
        >
          {expanded ? (
            <ChevronDown className="w-4 h-4 text-[#64748B] shrink-0 mt-0.5 sm:mt-0" aria-hidden="true" />
          ) : (
            <ChevronRight className="w-4 h-4 text-[#64748B] shrink-0 mt-0.5 sm:mt-0" aria-hidden="true" />
          )}
          <div className="min-w-0 flex-1">
            <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5">
              <span className="text-xs font-mono font-semibold text-[#0F172A] dark:text-[#F1F5F9]">
                {call.tool}
              </span>
              <span className="text-[#CBD5E1] dark:text-[#334155]" aria-hidden="true">·</span>
              <span className="text-xs text-[#475569] dark:text-[#94A3B8] truncate max-w-md font-mono">
                {summary}
              </span>
            </div>
            <div className="mt-0.5 flex flex-wrap items-center gap-x-2 gap-y-0.5 text-xs text-[#64748B] dark:text-[#94A3B8] tabular-nums">
              <span className={`font-medium ${statusMeta.className}`}>{statusMeta.label}</span>
              <span aria-hidden="true">·</span>
              <span>{call.source}</span>
              <span aria-hidden="true">·</span>
              <span>{formatTime(call.createdAt)}</span>
              {typeof call.durationMs === 'number' && (
                <>
                  <span aria-hidden="true">·</span>
                  <span>{call.durationMs} ms</span>
                </>
              )}
              {typeof call.result?.exitCode === 'number' && (
                <>
                  <span aria-hidden="true">·</span>
                  <span>exit {call.result.exitCode}</span>
                </>
              )}
            </div>
          </div>
        </button>

        {call.status === 'pending_approval' && onApprove && onDeny && (
          <div className="flex items-center gap-2 shrink-0 pl-6 sm:pl-0">
            <button
              type="button"
              disabled={busy !== null}
              onClick={() => handleDecision(true)}
              aria-label={`Approve ${call.tool} call`}
              className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium rounded-md bg-[#2563EB] text-white hover:bg-[#1D4ED8] disabled:opacity-50 transition-colors whitespace-nowrap shrink-0 cursor-pointer"
            >
              <Check className="w-3.5 h-3.5" aria-hidden="true" />
              {busy === 'approve' ? 'Approving...' : 'Approve'}
            </button>
            <button
              type="button"
              disabled={busy !== null}
              onClick={() => handleDecision(false)}
              aria-label={`Deny ${call.tool} call`}
              className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium rounded-md border border-[#E2E6EC] dark:border-[#334155] text-[#0F172A] dark:text-[#E2E8F0] hover:bg-[#FEE2E2] hover:text-[#B91C1C] dark:hover:bg-[#7F1D1D]/40 dark:hover:text-[#FCA5A5] disabled:opacity-50 transition-colors whitespace-nowrap shrink-0 cursor-pointer"
            >
              <X className="w-3.5 h-3.5" aria-hidden="true" />
              {busy === 'deny' ? 'Denying...' : 'Deny'}
            </button>
          </div>
        )}
      </div>

      {expanded && (
        <div className="px-4 pb-4 pt-1 pl-10 space-y-3 bg-[#F8FAFC]/60 dark:bg-[#0B0F17]/50">
          {call.reason && (
            <p className="text-xs text-[#475569] dark:text-[#94A3B8]">
              Policy note: <span className="text-[#0F172A] dark:text-[#E2E8F0]">{call.reason}</span>
            </p>
          )}

          <div>
            <p className="text-xs font-medium text-[#64748B] dark:text-[#94A3B8] mb-1">Arguments</p>
            <pre className="p-3 rounded-md border border-[#E2E6EC] dark:border-[#1E293B] bg-white dark:bg-[#0F172A] text-xs font-mono text-[#0F172A] dark:text-[#E2E8F0] overflow-x-auto max-h-48">
              <code>{JSON.stringify(call.args, null, 2)}</code>
            </pre>
          </div>

          {call.result?.diff && (
            <div>
              <p className="text-xs font-medium text-[#64748B] dark:text-[#94A3B8] mb-1">Diff</p>
              <pre className="p-3 rounded-md border border-[#E2E6EC] dark:border-[#1E293B] bg-white dark:bg-[#0F172A] text-xs font-mono text-[#0F172A] dark:text-[#E2E8F0] overflow-x-auto max-h-60">
                <code>{call.result.diff}</code>
              </pre>
            </div>
          )}

          {(call.result?.stdout || call.result?.stderr) && (
            <div className="space-y-2">
              {call.result.stdout && (
                <div>
                  <p className="text-xs font-medium text-[#64748B] dark:text-[#94A3B8] mb-1">Stdout</p>
                  <pre className="p-3 rounded-md border border-[#E2E6EC] dark:border-[#1E293B] bg-white dark:bg-[#0F172A] text-xs font-mono text-[#0F172A] dark:text-[#E2E8F0] overflow-x-auto max-h-60 whitespace-pre-wrap">
                    <code>{call.result.stdout}</code>
                  </pre>
                </div>
              )}
              {call.result.stderr && (
                <div>
                  <p className="text-xs font-medium text-[#B91C1C] dark:text-[#F87171] mb-1">Stderr</p>
                  <pre className="p-3 rounded-md border border-[#FECACA] dark:border-[#7F1D1D] bg-[#FEF2F2] dark:bg-[#450A0A]/40 text-xs font-mono text-[#991B1B] dark:text-[#FCA5A5] overflow-x-auto max-h-48 whitespace-pre-wrap">
                    <code>{call.result.stderr}</code>
                  </pre>
                </div>
              )}
            </div>
          )}

          {call.result?.content !== undefined && (
            <div>
              <p className="text-xs font-medium text-[#64748B] dark:text-[#94A3B8] mb-1">File content</p>
              <pre className="p-3 rounded-md border border-[#E2E6EC] dark:border-[#1E293B] bg-white dark:bg-[#0F172A] text-xs font-mono text-[#0F172A] dark:text-[#E2E8F0] overflow-x-auto max-h-60 whitespace-pre-wrap">
                <code>{call.result.content}</code>
              </pre>
            </div>
          )}

          {call.result?.entries && (
            <div>
              <p className="text-xs font-medium text-[#64748B] dark:text-[#94A3B8] mb-1">
                Directory entries ({call.result.entries.length})
              </p>
              <pre className="p-3 rounded-md border border-[#E2E6EC] dark:border-[#1E293B] bg-white dark:bg-[#0F172A] text-xs font-mono text-[#0F172A] dark:text-[#E2E8F0] overflow-x-auto max-h-48">
                <code>
                  {call.result.entries
                    .map((e) => `${e.type === 'directory' ? '[dir]' : '     '} ${e.path}`)
                    .join('\n')}
                </code>
              </pre>
            </div>
          )}

          {call.result?.matches && (
            <div>
              <p className="text-xs font-medium text-[#64748B] dark:text-[#94A3B8] mb-1">
                Matches ({call.result.matches.length})
              </p>
              <pre className="p-3 rounded-md border border-[#E2E6EC] dark:border-[#1E293B] bg-white dark:bg-[#0F172A] text-xs font-mono text-[#0F172A] dark:text-[#E2E8F0] overflow-x-auto max-h-48">
                <code>
                  {call.result.matches.map((m) => `${m.path}:${m.line}  ${m.preview}`).join('\n')}
                </code>
              </pre>
            </div>
          )}

          {call.result?.processes && (
            <div>
              <p className="text-xs font-medium text-[#64748B] dark:text-[#94A3B8] mb-1">
                Processes ({call.result.processes.length})
              </p>
              <pre className="p-3 rounded-md border border-[#E2E6EC] dark:border-[#1E293B] bg-white dark:bg-[#0F172A] text-xs font-mono text-[#0F172A] dark:text-[#E2E8F0] overflow-x-auto max-h-48">
                <code>
                  {call.result.processes
                    .map(
                      (p) =>
                        `${String(p.pid).padStart(7)}  ${p.name.padEnd(28)} ${Math.round(
                          (p.memoryBytes ?? 0) / 1_048_576
                        )} MB`
                    )
                    .join('\n')}
                </code>
              </pre>
            </div>
          )}

          {call.result?.screenshot && (
            <div>
              <p className="text-xs font-medium text-[#64748B] dark:text-[#94A3B8] mb-1">
                Screen capture metadata
              </p>
              <pre className="p-3 rounded-md border border-[#E2E6EC] dark:border-[#1E293B] bg-white dark:bg-[#0F172A] text-xs font-mono text-[#0F172A] dark:text-[#E2E8F0] overflow-x-auto">
                <code>{JSON.stringify(call.result.screenshot, null, 2)}</code>
              </pre>
            </div>
          )}

          {call.result?.system && (
            <div>
              <p className="text-xs font-medium text-[#64748B] dark:text-[#94A3B8] mb-1">Host info</p>
              <pre className="p-3 rounded-md border border-[#E2E6EC] dark:border-[#1E293B] bg-white dark:bg-[#0F172A] text-xs font-mono text-[#0F172A] dark:text-[#E2E8F0] overflow-x-auto">
                <code>{JSON.stringify(call.result.system, null, 2)}</code>
              </pre>
            </div>
          )}

          {call.result?.message && !call.result?.diff && (
            <p className="text-xs font-mono text-[#15803D] dark:text-[#4ADE80]">{call.result.message}</p>
          )}

          {call.result?.error && (
            <p className="text-xs font-mono text-[#B91C1C] dark:text-[#F87171]">{call.result.error}</p>
          )}
        </div>
      )}
    </div>
  );
}
