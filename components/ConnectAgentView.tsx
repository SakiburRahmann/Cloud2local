'use client';

import { useState } from 'react';
import { Download } from 'lucide-react';
import {
  buildCurlSnippet,
  buildDeskWrapperInstallCommand,
  buildMcpConfigSnippet,
  buildPythonSnippet,
  buildSystemPromptSnippet,
  buildZaiPromptSnippet,
  SnippetContext,
} from '@/lib/snippets';
import { CodeSnippetBlock } from './CodeSnippetBlock';

interface ConnectAgentViewProps {
  snippetCtx: SnippetContext;
}

type ProviderKey = 'zai' | 'universal' | 'mcp' | 'cli';

const PROVIDERS: Array<{ key: ProviderKey; label: string; description: string }> = [
  {
    key: 'zai',
    label: 'Z.ai / GLM Cloud',
    description:
      'Give a GLM cloud coding agent the Deskline bash helper so every command runs on your physical computer instead of the Z.ai container.',
  },
  {
    key: 'universal',
    label: 'Manus / Devin / Any Agent',
    description:
      'Drop this system prompt into any cloud-hosted coding agent that has outbound HTTP or terminal access.',
  },
  {
    key: 'mcp',
    label: 'Remote MCP',
    description:
      'Streamable HTTP JSON-RPC 2.0 MCP endpoint for Claude.ai, ChatGPT web, OpenCode, or any MCP-compatible cloud client.',
  },
  {
    key: 'cli',
    label: 'curl & Python',
    description:
      'Minimal direct HTTP calls with zero SDK installation required.',
  },
];

export function ConnectAgentView({ snippetCtx }: ConnectAgentViewProps) {
  const [provider, setProvider] = useState<ProviderKey>('zai');
  const current = PROVIDERS.find((p) => p.key === provider) ?? PROVIDERS[0];

  return (
    <div className="space-y-6">
      <div className="flex flex-col sm:flex-row sm:items-end justify-between gap-4">
        <div>
          <h1 className="text-xl font-semibold tracking-tight text-[#0F172A] dark:text-[#F8FAFC]">
            Connect Agent
          </h1>
          <p className="mt-1 text-xs text-[#64748B] dark:text-[#94A3B8]">
            Copy ready-to-use pairing instructions tailored to the cloud agent you are using.
          </p>
        </div>
        <a
          href="/api/daemon/desk"
          download="desk"
          className="inline-flex items-center gap-1.5 px-3.5 py-2 text-xs font-medium rounded-md border border-[#E2E6EC] dark:border-[#334155] bg-white dark:bg-[#111827] text-[#0F172A] dark:text-[#E2E8F0] hover:bg-[#F1F5F9] dark:hover:bg-[#1E293B] transition-colors whitespace-nowrap shrink-0"
        >
          <Download className="w-3.5 h-3.5" aria-hidden="true" />
          Download desk wrapper
        </a>
      </div>

      {/* Segmented provider switch */}
      <div
        role="tablist"
        aria-label="Cloud agent platform"
        className="flex flex-wrap items-center gap-1 p-1 bg-[#EAEFF5] dark:bg-[#1E293B] rounded-md self-start inline-flex"
      >
        {PROVIDERS.map((p) => (
          <button
            key={p.key}
            type="button"
            role="tab"
            aria-selected={provider === p.key}
            onClick={() => setProvider(p.key)}
            className={`px-3 py-1.5 text-xs font-medium rounded transition-colors whitespace-nowrap shrink-0 cursor-pointer ${
              provider === p.key
                ? 'bg-white dark:bg-[#0F172A] text-[#0F172A] dark:text-[#F8FAFC] shadow-xs'
                : 'text-[#475569] dark:text-[#94A3B8] hover:text-[#0F172A] dark:hover:text-[#F8FAFC]'
            }`}
          >
            {p.label}
          </button>
        ))}
      </div>

      <div className="border border-[#E2E6EC] dark:border-[#1E293B] rounded-lg bg-white dark:bg-[#0F172A] p-5 space-y-5">
        <div>
          <h2 className="text-base font-semibold text-[#0F172A] dark:text-[#F8FAFC]">
            {current.label}
          </h2>
          <p className="mt-1 text-xs leading-relaxed text-[#475569] dark:text-[#94A3B8]">
            {current.description}
          </p>
        </div>

        {provider === 'zai' && (
          <div className="space-y-4">
            <CodeSnippetBlock
              code={buildZaiPromptSnippet(snippetCtx)}
              label="Prompt to paste into Z.ai / GLM cloud agent"
              ariaLabel="Copy Z.ai prompt"
              maxHeightClass="max-h-96"
              wrapLongLines
            />
            <CodeSnippetBlock
              code={buildDeskWrapperInstallCommand(snippetCtx)}
              label="Direct cloud sandbox setup"
              ariaLabel="Copy sandbox setup commands"
              maxHeightClass="max-h-56"
            />
          </div>
        )}

        {provider === 'universal' && (
          <CodeSnippetBlock
            code={buildSystemPromptSnippet(snippetCtx)}
            label="Universal system / task prompt"
            ariaLabel="Copy universal system prompt"
            maxHeightClass="max-h-96"
            wrapLongLines
          />
        )}

        {provider === 'mcp' && (
          <div className="space-y-4">
            <div className="grid grid-cols-1 md:grid-cols-2 gap-4 text-xs">
              <div className="p-3.5 rounded-md border border-[#E2E6EC] dark:border-[#1E293B] bg-[#F8FAFC] dark:bg-[#111827]">
                <p className="text-[#64748B] dark:text-[#94A3B8]">MCP Endpoint URL</p>
                <p className="mt-1 font-mono text-[#0F172A] dark:text-[#F8FAFC] break-all">
                  {snippetCtx.origin}/api/relay/{snippetCtx.sessionId}/mcp
                </p>
              </div>
              <div className="p-3.5 rounded-md border border-[#E2E6EC] dark:border-[#1E293B] bg-[#F8FAFC] dark:bg-[#111827]">
                <p className="text-[#64748B] dark:text-[#94A3B8]">Supported JSON-RPC Methods</p>
                <p className="mt-1 font-mono text-[#0F172A] dark:text-[#F8FAFC]">
                  initialize · tools/list · tools/call
                </p>
              </div>
            </div>
            <CodeSnippetBlock
              code={buildMcpConfigSnippet(snippetCtx)}
              label="MCP server JSON config"
              ariaLabel="Copy MCP JSON config"
              maxHeightClass="max-h-72"
            />
          </div>
        )}

        {provider === 'cli' && (
          <div className="space-y-4">
            <CodeSnippetBlock
              code={buildCurlSnippet(snippetCtx)}
              label="curl example"
              ariaLabel="Copy curl example"
              maxHeightClass="max-h-60"
            />
            <CodeSnippetBlock
              code={buildPythonSnippet(snippetCtx)}
              label="Python example (standard library only)"
              ariaLabel="Copy Python example"
              maxHeightClass="max-h-80"
            />
          </div>
        )}
      </div>

      {/* Tool reference table */}
      <section className="space-y-3">
        <h2 className="text-sm font-semibold text-[#0F172A] dark:text-[#F8FAFC]">
          Exposed local toolbelt
        </h2>
        <div className="border border-[#E2E6EC] dark:border-[#1E293B] rounded-lg bg-white dark:bg-[#0F172A] overflow-x-auto">
          <table className="w-full text-left text-xs border-collapse">
            <thead>
              <tr className="border-b border-[#E2E6EC] dark:border-[#1E293B] text-[#64748B] dark:text-[#94A3B8]">
                <th className="py-2.5 px-4 font-medium">Tool</th>
                <th className="py-2.5 px-4 font-medium">Access</th>
                <th className="py-2.5 px-4 font-medium">Capability</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-[#E2E6EC] dark:divide-[#1E293B]">
              {[
                ['shell_exec', 'Write / Exec', 'Run terminal commands with live stdout/stderr chunk streaming'],
                ['pty_start / write / read / kill', 'PTY Sessions', 'Persistent interactive terminals (dev servers, REPLs, SSH) — Desktop App'],
                ['read_file', 'Read-only', 'Read text files with optional line range'],
                ['write_file', 'Write / Exec', 'Create or overwrite files and return unified line diff'],
                ['edit_file', 'Write / Exec', 'Replace an exact text block and return unified line diff'],
                ['move_file / delete_file', 'Write / Exec', 'Rename, move, or delete files inside workspace or full-access scope'],
                ['list_dir / search_files', 'Read-only', 'Inspect directories and run case-insensitive text search'],
                ['git_status / git_diff', 'Read-only', 'Inspect branch status and unstaged git diffs — Desktop App'],
                ['process_list / process_kill', 'OS Control', 'List active OS processes or terminate by PID — Desktop App'],
                ['clipboard_read / write', 'Desktop', 'Read or write desktop clipboard text — Desktop App'],
                ['open_app / screenshot', 'Desktop', 'Launch URLs/apps and capture display metadata — Desktop App'],
                ['system_info', 'Read-only', 'Inspect OS, CPU/RAM, runtime, workspace root, and git branch'],
              ].map(([name, access, desc]) => (
                <tr key={name} className="hover:bg-[#F8FAFC] dark:hover:bg-[#111827]/70">
                  <td className="py-2.5 px-4 font-mono font-medium text-[#0F172A] dark:text-[#F8FAFC] whitespace-nowrap">
                    {name}
                  </td>
                  <td className="py-2.5 px-4 text-[#475569] dark:text-[#94A3B8] whitespace-nowrap">
                    {access}
                  </td>
                  <td className="py-2.5 px-4 text-[#475569] dark:text-[#94A3B8]">{desc}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </section>
    </div>
  );
}
