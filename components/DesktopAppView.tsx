'use client';

import { useState } from 'react';
import { Download, ExternalLink, Monitor, ShieldCheck, Terminal } from 'lucide-react';
import { buildDesktopDeepLink, SnippetContext } from '@/lib/snippets';
import { CodeSnippetBlock } from './CodeSnippetBlock';

interface DesktopAppViewProps {
  snippetCtx: SnippetContext;
  hostConnectedDesktop: boolean;
}

type OsTab = 'macos' | 'windows' | 'linux';

const BUILD_COMMANDS: Record<OsTab, string> = {
  macos: `# 1. Install prerequisites (once)
xcode-select --install
curl --proto '=https' --tlsv1.2 -sSf https://sh.rustup.rs | sh

# 2. Unzip & run Deskline Desktop Host
unzip deskline-desktop-tauri.zip
cd deskline-desktop
npm install
npm run dev     # Live desktop window
npm run build   # Builds Deskline.dmg installer`,
  windows: `# 1. Install Rust (https://rustup.rs) and Microsoft C++ Build Tools (Desktop C++ workload)
# 2. Extract deskline-desktop-tauri.zip and run in PowerShell:
cd deskline-desktop
npm install
npm run dev     # Live desktop window
npm run build   # Builds Deskline .msi / .exe installer`,
  linux: `# 1. Install WebKitGTK & system tray deps (Ubuntu / Debian)
sudo apt update && sudo apt install -y libwebkit2gtk-4.1-dev build-essential curl wget file libxdo-dev libssl-dev libayatana-appindicator3-dev librsvg2-dev libxcb1-dev libxrandr2-dev
curl --proto '=https' --tlsv1.2 -sSf https://sh.rustup.rs | sh

# 2. Unzip & run Deskline Desktop Host
unzip deskline-desktop-tauri.zip
cd deskline-desktop
npm install
npm run dev     # Live desktop window
npm run build   # Builds .AppImage and .deb packages`,
};

const CAPABILITY_ROWS: Array<[string, string, string, string]> = [
  ['Streaming shell (shell_exec)', 'Live chunked', 'Buffered', 'Not available'],
  ['Persistent interactive PTY sessions', 'Full (portable-pty)', 'Not available', 'Not available'],
  ['Filesystem read / write / edit / move', 'Yes (scoped or full)', 'Yes (scoped or full)', 'Yes (folder only)'],
  ['Recursive search & directory tree', 'Yes (native Rust)', 'Yes', 'Yes'],
  ['Git status & diff helpers', 'Built-in', 'Via shell_exec', 'Not available'],
  ['Process list & kill', 'Built-in (sysinfo)', 'Via shell_exec', 'Not available'],
  ['Clipboard read / write', 'Built-in (arboard)', 'Not available', 'Not available'],
  ['Open URLs / local apps', 'Built-in', 'Via shell_exec', 'Not available'],
  ['Desktop screen capture metadata', 'Built-in', 'Not available', 'Not available'],
  ['Deep-link pairing (deskline://)', 'Yes', 'No', 'No'],
  ['System tray & OS notifications', 'Yes (Tauri v2)', 'No', 'No'],
];

export function DesktopAppView({
  snippetCtx,
  hostConnectedDesktop,
}: DesktopAppViewProps) {
  const [osTab, setOsTab] = useState<OsTab>('macos');
  const deepLink = buildDesktopDeepLink(snippetCtx);

  return (
    <div className="space-y-8">
      {/* Header */}
      <section className="flex flex-col lg:flex-row lg:items-end justify-between gap-4">
        <div className="space-y-1.5 max-w-2xl">
          <h1 className="text-2xl font-semibold tracking-tight text-[#0F172A] dark:text-[#F8FAFC] text-balance">
            Deskline Desktop App (Tauri v2 + Rust)
          </h1>
          <p className="text-sm leading-relaxed text-[#475569] dark:text-[#94A3B8]">
            The native desktop host gives cloud coding agents the full power of local Claude Code or
            Codex—persistent PTY shells, live streaming output, filesystem &amp; git control,
            process management, clipboard access, and screen capture—while staying a lightweight
            Tauri binary.
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2.5 shrink-0">
          <a
            href="/api/desktop/download"
            download="deskline-desktop-tauri.zip"
            className="inline-flex items-center gap-1.5 px-4 py-2 text-xs font-medium rounded-md bg-[#2563EB] text-white hover:bg-[#1D4ED8] transition-colors whitespace-nowrap shrink-0"
          >
            <Download className="w-3.5 h-3.5" aria-hidden="true" />
            Download Desktop Source (.zip)
          </a>
          <a
            href={deepLink}
            className="inline-flex items-center gap-1.5 px-4 py-2 text-xs font-medium rounded-md border border-[#E2E6EC] dark:border-[#334155] bg-white dark:bg-[#111827] text-[#0F172A] dark:text-[#E2E8F0] hover:bg-[#F1F5F9] dark:hover:bg-[#1E293B] transition-colors whitespace-nowrap shrink-0"
          >
            <ExternalLink className="w-3.5 h-3.5" aria-hidden="true" />
            Open in Deskline Desktop
          </a>
        </div>
      </section>

      {/* Architecture overview strip */}
      <section className="grid grid-cols-1 md:grid-cols-3 border border-[#E2E6EC] dark:border-[#1E293B] rounded-lg bg-white dark:bg-[#0F172A] divide-y md:divide-y-0 md:divide-x divide-[#E2E6EC] dark:divide-[#1E293B]">
        <div className="p-5 space-y-1.5">
          <div className="flex items-center gap-2 text-sm font-semibold text-[#0F172A] dark:text-[#F8FAFC]">
            <Monitor className="w-4 h-4 text-[#2563EB]" aria-hidden="true" />
            Native Rust host
          </div>
          <p className="text-xs leading-relaxed text-[#475569] dark:text-[#94A3B8]">
            Runs natively on macOS, Windows, or Linux with zero Node.js runtime required after
            building. Connects outbound over HTTPS only.
          </p>
        </div>
        <div className="p-5 space-y-1.5">
          <div className="flex items-center gap-2 text-sm font-semibold text-[#0F172A] dark:text-[#F8FAFC]">
            <Terminal className="w-4 h-4 text-[#2563EB]" aria-hidden="true" />
            21 local tools + live PTY
          </div>
          <p className="text-xs leading-relaxed text-[#475569] dark:text-[#94A3B8]">
            Persistent shell sessions (<span className="font-mono">portable-pty</span>), chunked
            stdout/stderr streaming, git, processes, clipboard, app launcher, and screen capture.
          </p>
        </div>
        <div className="p-5 space-y-1.5">
          <div className="flex items-center gap-2 text-sm font-semibold text-[#0F172A] dark:text-[#F8FAFC]">
            <ShieldCheck className="w-4 h-4 text-[#2563EB]" aria-hidden="true" />
            Same relay &amp; Kill Switch
          </div>
          <p className="text-xs leading-relaxed text-[#475569] dark:text-[#94A3B8]">
            {hostConnectedDesktop
              ? 'Desktop App is connected right now and streaming heartbeats.'
              : 'Uses this exact session token and honors your blocked rules and Kill Switch immediately.'}
          </p>
        </div>
      </section>

      {/* Pairing & Build instructions */}
      <section className="grid grid-cols-1 xl:grid-cols-2 gap-6 items-stretch">
        <div className="border border-[#E2E6EC] dark:border-[#1E293B] rounded-lg bg-white dark:bg-[#0F172A] p-5 flex flex-col gap-4">
          <div className="space-y-2">
            <h2 className="text-base font-semibold text-[#0F172A] dark:text-[#F8FAFC]">
              1. Build &amp; launch on your computer
            </h2>
            <p className="text-xs leading-relaxed text-[#475569] dark:text-[#94A3B8]">
              Download the complete Tauri v2 project bundle (<span className="font-mono">desktop/</span>{' '}
              inside the zip) and compile your native installer locally.
            </p>
            <div
              role="tablist"
              aria-label="Operating system build steps"
              className="inline-flex items-center gap-1 p-1 bg-[#F1F5F9] dark:bg-[#1E293B] rounded-md"
            >
              {(
                [
                  ['macos', 'macOS'],
                  ['windows', 'Windows'],
                  ['linux', 'Linux'],
                ] as Array<[OsTab, string]>
              ).map(([key, label]) => (
                <button
                  key={key}
                  type="button"
                  role="tab"
                  aria-selected={osTab === key}
                  onClick={() => setOsTab(key)}
                  className={`px-3 py-1 text-xs font-medium rounded transition-colors whitespace-nowrap shrink-0 cursor-pointer ${
                    osTab === key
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
            code={BUILD_COMMANDS[osTab]}
            label={`Build steps for ${osTab === 'macos' ? 'macOS' : osTab === 'windows' ? 'Windows' : 'Linux'}`}
            ariaLabel={`Copy ${osTab} build steps`}
            maxHeightClass="max-h-64"
          />
        </div>

        <div className="border border-[#E2E6EC] dark:border-[#1E293B] rounded-lg bg-white dark:bg-[#0F172A] p-5 flex flex-col gap-4">
          <div className="space-y-1">
            <h2 className="text-base font-semibold text-[#0F172A] dark:text-[#F8FAFC]">
              2. Pair the desktop window
            </h2>
            <p className="text-xs leading-relaxed text-[#475569] dark:text-[#94A3B8]">
              Click <strong>Open in Deskline Desktop</strong> once installed, or paste these session
              credentials directly into the Deskline Host app.
            </p>
          </div>

          <CodeSnippetBlock
            code={`Relay URL:   ${snippetCtx.origin}\nSession ID:  ${snippetCtx.sessionId}\nHost Token:  ${snippetCtx.hostToken}`}
            label="Session pairing credentials (host only)"
            ariaLabel="Copy desktop pairing credentials"
            maxHeightClass="max-h-32"
          />

          <CodeSnippetBlock
            code={deepLink}
            label="One-click deep link (deskline://)"
            ariaLabel="Copy desktop deep link"
            maxHeightClass="max-h-24"
            wrapLongLines
          />

          <p className="text-xs text-[#64748B] dark:text-[#94A3B8] mt-auto">
            Keep your Host Token private. Cloud agents only ever receive your separate Agent Token
            from the Connect Agent tab.
          </p>
        </div>
      </section>

      {/* Capability matrix */}
      <section className="space-y-3">
        <div>
          <h2 className="text-sm font-semibold text-[#0F172A] dark:text-[#F8FAFC]">
            Host capability comparison
          </h2>
          <p className="text-xs text-[#64748B] dark:text-[#94A3B8]">
            Choose the lightest host transport that matches what your cloud agent needs to do.
          </p>
        </div>
        <div className="border border-[#E2E6EC] dark:border-[#1E293B] rounded-lg bg-white dark:bg-[#0F172A] overflow-x-auto">
          <table className="w-full text-left text-xs border-collapse">
            <thead>
              <tr className="border-b border-[#E2E6EC] dark:border-[#1E293B] text-[#64748B] dark:text-[#94A3B8]">
                <th className="py-2.5 px-4 font-medium">Capability</th>
                <th className="py-2.5 px-4 font-medium text-[#2563EB] dark:text-[#60A5FA]">
                  Desktop App (Tauri + Rust)
                </th>
                <th className="py-2.5 px-4 font-medium">Node Daemon</th>
                <th className="py-2.5 px-4 font-medium">Browser Folder</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-[#E2E6EC] dark:divide-[#1E293B]">
              {CAPABILITY_ROWS.map(([cap, desktop, daemon, browser]) => (
                <tr key={cap} className="hover:bg-[#F8FAFC] dark:hover:bg-[#111827]/70">
                  <td className="py-2.5 px-4 font-medium text-[#0F172A] dark:text-[#F1F5F9]">
                    {cap}
                  </td>
                  <td className="py-2.5 px-4 text-[#15803D] dark:text-[#4ADE80] font-medium whitespace-nowrap">
                    {desktop}
                  </td>
                  <td className="py-2.5 px-4 text-[#475569] dark:text-[#94A3B8] whitespace-nowrap">
                    {daemon}
                  </td>
                  <td className="py-2.5 px-4 text-[#64748B] dark:text-[#94A3B8] whitespace-nowrap">
                    {browser}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </section>
    </div>
  );
}
