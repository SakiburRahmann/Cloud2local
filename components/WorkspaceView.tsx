'use client';

import { useState } from 'react';
import {
  FileText,
  Folder,
  FolderOpen,
  RefreshCw,
  Save,
  Plus,
} from 'lucide-react';
import { SessionSnapshot, ToolCallArgs, ToolCallResult, ToolName } from '@/lib/protocol';

interface WorkspaceEntry {
  name: string;
  path: string;
  type: 'file' | 'directory';
  size?: number;
}

interface WorkspaceViewProps {
  session: SessionSnapshot;
  browserFolderName: string | null;
  browserFsSupported: boolean;
  onMountBrowserFolder: () => Promise<void>;
  onListBrowser: (path: string) => Promise<WorkspaceEntry[]>;
  onReadBrowser: (path: string) => Promise<string>;
  onWriteBrowser: (path: string, content: string) => Promise<void>;
  onDispatchWait: (tool: ToolName, args: ToolCallArgs) => Promise<ToolCallResult | null>;
}

export function WorkspaceView({
  session,
  browserFolderName,
  browserFsSupported,
  onMountBrowserFolder,
  onListBrowser,
  onReadBrowser,
  onWriteBrowser,
  onDispatchWait,
}: WorkspaceViewProps) {
  const [currentDir, setCurrentDir] = useState('.');
  const [entries, setEntries] = useState<WorkspaceEntry[]>([]);
  const [selectedPath, setSelectedPath] = useState<string | null>(null);
  const [editorText, setEditorText] = useState('');
  const [originalText, setOriginalText] = useState('');
  const [newFileName, setNewFileName] = useState('');
  const [loading, setLoading] = useState(false);
  const [saving, setSaving] = useState(false);
  const [statusMessage, setStatusMessage] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const daemonConnected = session.hostOnline && session.host?.transport === 'daemon';
  const canBrowse = Boolean(browserFolderName) || daemonConnected;
  const dirty = selectedPath !== null && editorText !== originalText;

  async function loadDirectory(targetDir: string) {
    setLoading(true);
    setError(null);
    setStatusMessage(null);
    try {
      if (browserFolderName) {
        const list = await onListBrowser(targetDir);
        setEntries(list);
        setCurrentDir(targetDir);
      } else if (daemonConnected) {
        const result = await onDispatchWait('list_dir', { path: targetDir });
        if (result?.entries) {
          setEntries(result.entries);
          setCurrentDir(targetDir);
        } else {
          setError(result?.error || 'Timed out waiting for daemon response.');
        }
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Unable to read directory.');
    } finally {
      setLoading(false);
    }
  }

  async function openFile(filePath: string) {
    setLoading(true);
    setError(null);
    setStatusMessage(null);
    try {
      if (browserFolderName) {
        const text = await onReadBrowser(filePath);
        setSelectedPath(filePath);
        setEditorText(text);
        setOriginalText(text);
      } else if (daemonConnected) {
        const result = await onDispatchWait('read_file', { path: filePath });
        if (typeof result?.content === 'string') {
          setSelectedPath(filePath);
          setEditorText(result.content);
          setOriginalText(result.content);
        } else {
          setError(result?.error || 'Unable to read file from host daemon.');
        }
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Unable to open file.');
    } finally {
      setLoading(false);
    }
  }

  async function handleSaveFile() {
    if (!selectedPath) return;
    setSaving(true);
    setError(null);
    setStatusMessage(null);
    try {
      if (browserFolderName) {
        await onWriteBrowser(selectedPath, editorText);
        setOriginalText(editorText);
        setStatusMessage(`Saved ${selectedPath} to local disk.`);
      } else if (daemonConnected) {
        const result = await onDispatchWait('write_file', {
          path: selectedPath,
          content: editorText,
        });
        if (!result?.error) {
          setOriginalText(editorText);
          setStatusMessage(result?.message || `Saved ${selectedPath}.`);
        } else {
          setError(result.error);
        }
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to save file.');
    } finally {
      setSaving(false);
    }
  }

  async function handleCreateFile(e: React.FormEvent) {
    e.preventDefault();
    const cleaned = newFileName.trim().replace(/^\/+/, '');
    if (!cleaned) return;
    const fullPath = currentDir === '.' ? cleaned : `${currentDir}/${cleaned}`;
    setSaving(true);
    setError(null);
    try {
      if (browserFolderName) {
        await onWriteBrowser(fullPath, '');
      } else if (daemonConnected) {
        const res = await onDispatchWait('write_file', { path: fullPath, content: '' });
        if (res?.error) throw new Error(res.error);
      }
      setNewFileName('');
      await loadDirectory(currentDir);
      await openFile(fullPath);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not create file.');
    } finally {
      setSaving(false);
    }
  }

  async function handleMountAndLoad() {
    await onMountBrowserFolder();
    setTimeout(() => {
      void loadDirectory('.');
    }, 100);
  }

  const parentDir =
    currentDir === '.'
      ? null
      : currentDir.includes('/')
        ? currentDir.split('/').slice(0, -1).join('/') || '.'
        : '.';

  return (
    <div className="space-y-6">
      <div className="flex flex-col sm:flex-row sm:items-end justify-between gap-4">
        <div>
          <h1 className="text-xl font-semibold tracking-tight text-[#0F172A] dark:text-[#F8FAFC]">
            Workspace Bridge
          </h1>
          <p className="mt-1 text-xs text-[#64748B] dark:text-[#94A3B8]">
            Browse and edit real files on your computer via a mounted browser folder or your
            connected Node.js daemon.
          </p>
        </div>
        <div className="flex items-center gap-2 shrink-0">
          <button
            type="button"
            onClick={handleMountAndLoad}
            disabled={!browserFsSupported || session.revoked}
            className="inline-flex items-center gap-1.5 px-3.5 py-2 text-xs font-medium rounded-md bg-[#2563EB] text-white hover:bg-[#1D4ED8] disabled:opacity-50 transition-colors whitespace-nowrap shrink-0 cursor-pointer"
          >
            <FolderOpen className="w-3.5 h-3.5" aria-hidden="true" />
            {browserFolderName ? 'Switch Local Folder' : 'Mount Local Folder'}
          </button>
          {canBrowse && (
            <button
              type="button"
              onClick={() => loadDirectory(currentDir)}
              disabled={loading}
              aria-label="Refresh directory"
              className="inline-flex items-center gap-1.5 px-3 py-2 text-xs font-medium rounded-md border border-[#E2E6EC] dark:border-[#334155] bg-white dark:bg-[#111827] text-[#0F172A] dark:text-[#E2E8F0] hover:bg-[#F1F5F9] dark:hover:bg-[#1E293B] disabled:opacity-50 transition-colors cursor-pointer"
            >
              <RefreshCw className={`w-3.5 h-3.5 ${loading ? 'animate-spin' : ''}`} aria-hidden="true" />
              Refresh
            </button>
          )}
        </div>
      </div>

      {!canBrowse ? (
        <div className="border border-[#E2E6EC] dark:border-[#1E293B] rounded-lg bg-white dark:bg-[#0F172A] px-6 py-14 text-center space-y-3">
          <p className="text-sm font-medium text-[#0F172A] dark:text-[#F8FAFC]">
            No local workspace connected
          </p>
          <p className="text-xs text-[#64748B] dark:text-[#94A3B8] max-w-md mx-auto">
            Mount a project folder directly in Chrome or Edge using the File System Access API, or
            start the local <span className="font-mono">deskline-agent.mjs</span> daemon to inspect
            and edit files across your machine.
          </p>
          {!browserFsSupported && (
            <p className="text-xs text-[#B45309] dark:text-[#FBBF24]">
              Your browser does not support direct folder mounting; use the local Node.js daemon.
            </p>
          )}
        </div>
      ) : (
        <div className="space-y-4">
          {error && (
            <div className="px-4 py-2.5 rounded-md border border-[#FECACA] dark:border-[#7F1D1D] bg-[#FEF2F2] dark:bg-[#450A0A]/40 text-xs text-[#B91C1C] dark:text-[#FCA5A5]">
              {error}
            </div>
          )}
          {statusMessage && (
            <div className="px-4 py-2.5 rounded-md border border-[#BBF7D0] dark:border-[#14532D] bg-[#F0FDF4] dark:bg-[#052E16]/40 text-xs text-[#15803D] dark:text-[#86EFAC]">
              {statusMessage}
            </div>
          )}

          <div className="grid grid-cols-1 lg:grid-cols-12 border border-[#E2E6EC] dark:border-[#1E293B] rounded-lg bg-white dark:bg-[#0F172A] overflow-hidden min-h-[480px]">
            {/* File tree */}
            <div className="lg:col-span-4 border-b lg:border-b-0 lg:border-r border-[#E2E6EC] dark:border-[#1E293B] flex flex-col">
              <div className="px-3.5 py-2.5 border-b border-[#E2E6EC] dark:border-[#1E293B] flex items-center justify-between gap-2 text-xs">
                <span className="font-mono text-[#475569] dark:text-[#94A3B8] truncate">
                  {browserFolderName || session.host?.workspaceRoot}/{currentDir === '.' ? '' : currentDir}
                </span>
                {parentDir !== null && (
                  <button
                    type="button"
                    onClick={() => loadDirectory(parentDir)}
                    className="text-[#2563EB] dark:text-[#60A5FA] hover:underline whitespace-nowrap shrink-0 cursor-pointer"
                  >
                    Up
                  </button>
                )}
              </div>

              <div className="flex-1 overflow-y-auto divide-y divide-[#F1F5F9] dark:divide-[#1E293B]/60">
                {entries.length === 0 ? (
                  <div className="px-4 py-8 text-center space-y-2">
                    <p className="text-xs text-[#64748B] dark:text-[#94A3B8]">
                      Click Refresh to load files in this directory.
                    </p>
                  </div>
                ) : (
                  entries.map((entry) => (
                    <button
                      key={entry.path}
                      type="button"
                      onClick={() =>
                        entry.type === 'directory'
                          ? loadDirectory(entry.path)
                          : openFile(entry.path)
                      }
                      className={`w-full flex items-center justify-between gap-2 px-3.5 py-2 text-left text-xs transition-colors cursor-pointer ${
                        selectedPath === entry.path
                          ? 'bg-[#EFF6FF] dark:bg-[#1E3A8A]/30 text-[#1D4ED8] dark:text-[#93C5FD] font-medium'
                          : 'text-[#0F172A] dark:text-[#E2E8F0] hover:bg-[#F8FAFC] dark:hover:bg-[#111827]'
                      }`}
                    >
                      <span className="flex items-center gap-2 min-w-0">
                        {entry.type === 'directory' ? (
                          <Folder className="w-3.5 h-3.5 text-[#64748B] shrink-0" aria-hidden="true" />
                        ) : (
                          <FileText className="w-3.5 h-3.5 text-[#64748B] shrink-0" aria-hidden="true" />
                        )}
                        <span className="truncate font-mono">{entry.name}</span>
                      </span>
                      {entry.type === 'file' && typeof entry.size === 'number' && (
                        <span className="text-[11px] text-[#64748B] tabular-nums shrink-0">
                          {entry.size} B
                        </span>
                      )}
                    </button>
                  ))
                )}
              </div>

              <form
                onSubmit={handleCreateFile}
                className="p-2.5 border-t border-[#E2E6EC] dark:border-[#1E293B] flex items-center gap-2"
              >
                <input
                  type="text"
                  value={newFileName}
                  onChange={(e) => setNewFileName(e.target.value)}
                  aria-label="New file name"
                  placeholder="new-file.ts"
                  className="flex-1 min-w-0 px-2.5 py-1.5 text-xs font-mono rounded border border-[#E2E6EC] dark:border-[#334155] bg-[#F8FAFC] dark:bg-[#111827] text-[#0F172A] dark:text-[#F8FAFC]"
                />
                <button
                  type="submit"
                  disabled={!newFileName.trim() || saving}
                  aria-label="Create file"
                  className="inline-flex items-center gap-1 px-2.5 py-1.5 text-xs font-medium rounded border border-[#E2E6EC] dark:border-[#334155] text-[#0F172A] dark:text-[#E2E8F0] hover:bg-[#F1F5F9] dark:hover:bg-[#1E293B] disabled:opacity-50 cursor-pointer"
                >
                  <Plus className="w-3.5 h-3.5" aria-hidden="true" />
                  Add
                </button>
              </form>
            </div>

            {/* Editor */}
            <div className="lg:col-span-8 flex flex-col">
              <div className="px-4 py-2.5 border-b border-[#E2E6EC] dark:border-[#1E293B] flex items-center justify-between gap-3">
                <span className="text-xs font-mono text-[#0F172A] dark:text-[#E2E8F0] truncate">
                  {selectedPath ? `${selectedPath}${dirty ? ' (unsaved)' : ''}` : 'Select a file to inspect or edit'}
                </span>
                {selectedPath && (
                  <button
                    type="button"
                    onClick={handleSaveFile}
                    disabled={!dirty || saving}
                    className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium rounded-md bg-[#2563EB] text-white hover:bg-[#1D4ED8] disabled:opacity-50 transition-colors whitespace-nowrap shrink-0 cursor-pointer"
                  >
                    <Save className="w-3.5 h-3.5" aria-hidden="true" />
                    {saving ? 'Saving...' : 'Save'}
                  </button>
                )}
              </div>

              {selectedPath ? (
                <textarea
                  value={editorText}
                  onChange={(e) => setEditorText(e.target.value)}
                  aria-label={`Editor for ${selectedPath}`}
                  spellCheck={false}
                  className="flex-1 w-full p-4 text-xs leading-relaxed font-mono bg-[#F8FAFC] dark:bg-[#0B0F17] text-[#0F172A] dark:text-[#E2E8F0] resize-none focus:outline-none min-h-[380px]"
                />
              ) : (
                <div className="flex-1 flex items-center justify-center p-8 text-xs text-[#64748B] dark:text-[#94A3B8]">
                  Choose a file from the left tree to view or edit it directly on your computer.
                </div>
              )}
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
