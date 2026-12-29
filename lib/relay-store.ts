import crypto from 'node:crypto';
import {
  DEFAULT_BLOCKED_PATTERNS,
  HOST_HEARTBEAT_TTL_MS,
  HostInfo,
  PermissionMode,
  SessionSnapshot,
  ToolCallArgs,
  ToolCallRecord,
  ToolCallResult,
  ToolName,
} from './protocol';
import { evaluatePolicy, safeTokenEqual } from './security';

export interface StoredSession {
  id: string;
  name: string;
  pairingCode: string;
  hostToken: string;
  agentToken: string;
  permissionMode: PermissionMode;
  blockedPatterns: string[];
  revoked: boolean;
  createdAt: number;
  updatedAt: number;
  host: HostInfo | null;
  calls: ToolCallRecord[];
}

export type RelayEvent =
  | { type: 'snapshot'; session: SessionSnapshot }
  | { type: 'call_created'; call: ToolCallRecord }
  | { type: 'call_updated'; call: ToolCallRecord }
  | { type: 'host_heartbeat'; host: HostInfo }
  | { type: 'session_updated'; session: SessionSnapshot };

type Listener = (event: RelayEvent) => void;
type CallWaiter = (call: ToolCallRecord) => void;

const MAX_SESSIONS = 120;
const MAX_CALLS_PER_SESSION = 200;

class RelayStore {
  private sessions = new Map<string, StoredSession>();
  private listeners = new Map<string, Set<Listener>>();
  private waiters = new Map<string, Set<CallWaiter>>();

  private makeId(bytes = 9): string {
    return crypto.randomBytes(bytes).toString('base64url');
  }

  private makeToken(): string {
    return crypto.randomBytes(24).toString('base64url');
  }

  private makePairingCode(): string {
    const alphabet = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
    const bytes = crypto.randomBytes(4);
    let suffix = '';
    for (let i = 0; i < 4; i++) {
      suffix += alphabet[bytes[i] % alphabet.length];
    }
    return `DESK-${suffix}`;
  }

  private evictOldestIfNeeded() {
    if (this.sessions.size < MAX_SESSIONS) return;
    let oldestKey: string | null = null;
    let oldestTime = Infinity;
    for (const [id, session] of this.sessions.entries()) {
      if (session.updatedAt < oldestTime) {
        oldestTime = session.updatedAt;
        oldestKey = id;
      }
    }
    if (oldestKey) {
      this.sessions.delete(oldestKey);
      this.listeners.delete(oldestKey);
    }
  }

  createSession(input?: {
    name?: string;
    permissionMode?: PermissionMode;
    blockedPatterns?: string[];
  }): { session: StoredSession; snapshot: SessionSnapshot } {
    this.evictOldestIfNeeded();
    const now = Date.now();
    const id = this.makeId();
    const permissionMode: PermissionMode =
      input?.permissionMode === 'ask' ||
      input?.permissionMode === 'auto_safe' ||
      input?.permissionMode === 'full_access'
        ? input.permissionMode
        : 'auto_safe';

    const session: StoredSession = {
      id,
      name: (input?.name || '').trim().slice(0, 60) || 'Primary Workstation',
      pairingCode: this.makePairingCode(),
      hostToken: this.makeToken(),
      agentToken: this.makeToken(),
      permissionMode,
      blockedPatterns: Array.isArray(input?.blockedPatterns)
        ? input.blockedPatterns.map((p) => String(p).trim()).filter(Boolean)
        : [...DEFAULT_BLOCKED_PATTERNS],
      revoked: false,
      createdAt: now,
      updatedAt: now,
      host: null,
      calls: [],
    };
    this.sessions.set(id, session);
    return { session, snapshot: this.toSnapshot(session, 'host') };
  }

  getSession(id: string): StoredSession | null {
    return this.sessions.get(id) ?? null;
  }

  authenticate(
    id: string,
    token: string | null
  ): { session: StoredSession; role: 'host' | 'agent' } | null {
    const session = this.sessions.get(id);
    if (!session || !token) return null;
    if (safeTokenEqual(token, session.hostToken)) {
      return { session, role: 'host' };
    }
    if (safeTokenEqual(token, session.agentToken)) {
      return { session, role: 'agent' };
    }
    return null;
  }

  isHostOnline(session: StoredSession, now = Date.now()): boolean {
    if (!session.host || session.revoked) return false;
    return now - session.host.lastHeartbeatAt <= HOST_HEARTBEAT_TTL_MS;
  }

  toSnapshot(session: StoredSession, role: 'host' | 'agent'): SessionSnapshot {
    const counts = {
      total: session.calls.length,
      pending: 0,
      running: 0,
      completed: 0,
      blockedOrDenied: 0,
      errors: 0,
    };
    for (const c of session.calls) {
      if (c.status === 'pending_approval' || c.status === 'queued') counts.pending += 1;
      else if (c.status === 'running') counts.running += 1;
      else if (c.status === 'completed') counts.completed += 1;
      else if (c.status === 'denied' || c.status === 'blocked') counts.blockedOrDenied += 1;
      else if (c.status === 'error') counts.errors += 1;
    }

    return {
      id: session.id,
      name: session.name,
      pairingCode: session.pairingCode,
      permissionMode: session.permissionMode,
      blockedPatterns: [...session.blockedPatterns],
      revoked: session.revoked,
      createdAt: session.createdAt,
      updatedAt: session.updatedAt,
      host: session.host ? { ...session.host } : null,
      hostOnline: this.isHostOnline(session),
      calls: session.calls.map((c) => ({ ...c })),
      role,
      ...(role === 'host' ? { agentToken: session.agentToken } : {}),
      counts,
    };
  }

  subscribe(sessionId: string, listener: Listener): () => void {
    let set = this.listeners.get(sessionId);
    if (!set) {
      set = new Set();
      this.listeners.set(sessionId, set);
    }
    set.add(listener);
    return () => {
      set?.delete(listener);
      if (set && set.size === 0) {
        this.listeners.delete(sessionId);
      }
    };
  }

  private emit(sessionId: string, event: RelayEvent) {
    const set = this.listeners.get(sessionId);
    if (!set) return;
    for (const listener of set) {
      try {
        listener(event);
      } catch {
        // Ignore closed stream listener errors
      }
    }
  }

  private notifyWaiters(call: ToolCallRecord) {
    const terminal =
      call.status === 'completed' ||
      call.status === 'denied' ||
      call.status === 'blocked' ||
      call.status === 'error';
    if (!terminal) return;
    const set = this.waiters.get(call.id);
    if (!set) return;
    this.waiters.delete(call.id);
    for (const resolve of set) {
      resolve({ ...call });
    }
  }

  waitForCall(callId: string, timeoutMs = 45_000): Promise<ToolCallRecord | null> {
    return new Promise((resolve) => {
      let set = this.waiters.get(callId);
      if (!set) {
        set = new Set();
        this.waiters.set(callId, set);
      }
      const timer = setTimeout(() => {
        set?.delete(handler);
        if (set && set.size === 0) this.waiters.delete(callId);
        resolve(null);
      }, timeoutMs);

      const handler: CallWaiter = (call) => {
        clearTimeout(timer);
        resolve(call);
      };
      set.add(handler);
    });
  }

  recordHeartbeat(
    session: StoredSession,
    info: {
      transport: 'desktop' | 'daemon' | 'browser';
      hostname?: string;
      platform?: string;
      workspaceRoot?: string;
      fullAccess?: boolean;
      nodeVersion?: string;
      gitBranch?: string;
    }
  ): HostInfo {
    const now = Date.now();
    const host: HostInfo = {
      transport: info.transport,
      hostname: (info.hostname || 'local-host').slice(0, 80),
      platform: (info.platform || 'local').slice(0, 60),
      workspaceRoot: (info.workspaceRoot || '.').slice(0, 260),
      fullAccess: Boolean(info.fullAccess),
      connectedAt: session.host?.connectedAt ?? now,
      lastHeartbeatAt: now,
      nodeVersion: info.nodeVersion?.slice(0, 40),
      gitBranch: info.gitBranch?.slice(0, 80),
    };
    session.host = host;
    session.updatedAt = now;
    this.emit(session.id, { type: 'host_heartbeat', host });
    return host;
  }

  updateSession(
    session: StoredSession,
    patch: {
      name?: string;
      permissionMode?: PermissionMode;
      blockedPatterns?: string[];
      revoked?: boolean;
      rotateAgentToken?: boolean;
    }
  ): SessionSnapshot {
    if (typeof patch.name === 'string' && patch.name.trim()) {
      session.name = patch.name.trim().slice(0, 60);
    }
    if (
      patch.permissionMode === 'ask' ||
      patch.permissionMode === 'auto_safe' ||
      patch.permissionMode === 'full_access'
    ) {
      session.permissionMode = patch.permissionMode;
    }
    if (Array.isArray(patch.blockedPatterns)) {
      session.blockedPatterns = patch.blockedPatterns
        .map((p) => String(p).trim())
        .filter(Boolean)
        .slice(0, 60);
    }
    if (patch.revoked === true) {
      session.revoked = true;
      for (const call of session.calls) {
        if (call.status === 'pending_approval' || call.status === 'queued' || call.status === 'running') {
          call.status = 'denied';
          call.reason = 'Session revoked by host.';
          call.updatedAt = Date.now();
          call.completedAt = Date.now();
          this.notifyWaiters(call);
        }
      }
    }
    if (patch.rotateAgentToken) {
      session.agentToken = this.makeToken();
    }
    session.updatedAt = Date.now();
    const snapshot = this.toSnapshot(session, 'host');
    this.emit(session.id, { type: 'session_updated', session: snapshot });
    return snapshot;
  }

  enqueueCall(
    session: StoredSession,
    tool: ToolName,
    args: ToolCallArgs,
    source = 'cloud-agent'
  ): ToolCallRecord {
    const now = Date.now();
    const decision = evaluatePolicy(tool, args, session.permissionMode, session.blockedPatterns);
    const status =
      decision.action === 'blocked'
        ? 'blocked'
        : decision.action === 'auto_approve'
          ? 'queued'
          : 'pending_approval';

    const record: ToolCallRecord = {
      id: this.makeId(8),
      tool,
      args,
      source: source.slice(0, 48) || 'cloud-agent',
      status,
      createdAt: now,
      updatedAt: now,
      reason: decision.reason,
      ...(status === 'blocked'
        ? {
            completedAt: now,
            durationMs: 0,
            result: { error: decision.reason },
          }
        : {}),
    };

    session.calls.unshift(record);
    if (session.calls.length > MAX_CALLS_PER_SESSION) {
      session.calls.length = MAX_CALLS_PER_SESSION;
    }
    session.updatedAt = now;
    this.emit(session.id, { type: 'call_created', call: { ...record } });
    return record;
  }

  decideCall(
    session: StoredSession,
    callId: string,
    approve: boolean,
    reason?: string
  ): ToolCallRecord | null {
    const call = session.calls.find((c) => c.id === callId);
    if (!call) return null;
    if (call.status !== 'pending_approval') {
      return call;
    }
    const now = Date.now();
    call.status = approve ? 'queued' : 'denied';
    call.updatedAt = now;
    if (!approve) {
      call.reason = reason?.trim() || 'Denied by host.';
      call.completedAt = now;
      call.durationMs = now - call.createdAt;
      call.result = { error: call.reason };
      this.notifyWaiters(call);
    } else {
      call.reason = 'Approved by host.';
    }
    session.updatedAt = now;
    this.emit(session.id, { type: 'call_updated', call: { ...call } });
    return call;
  }

  claimQueuedCalls(session: StoredSession, limit = 5): ToolCallRecord[] {
    const claimed: ToolCallRecord[] = [];
    const now = Date.now();
    // Claim oldest queued calls first (FIFO)
    for (let i = session.calls.length - 1; i >= 0 && claimed.length < limit; i--) {
      const call = session.calls[i];
      if (call.status === 'queued') {
        call.status = 'running';
        call.startedAt = now;
        call.updatedAt = now;
        this.emit(session.id, { type: 'call_updated', call: { ...call } });
        claimed.push({ ...call });
      }
    }
    if (claimed.length > 0) {
      session.updatedAt = now;
    }
    return claimed;
  }

  appendCallChunk(
    session: StoredSession,
    callId: string,
    stream: 'stdout' | 'stderr',
    data: string
  ): ToolCallRecord | null {
    const call = session.calls.find((c) => c.id === callId);
    if (!call) return null;
    const prev = call.result ?? {};
    const existing = (stream === 'stderr' ? prev.stderr : prev.stdout) || '';
    const merged = (existing + data).slice(-120_000);
    call.result = {
      ...prev,
      ...(stream === 'stderr' ? { stderr: merged } : { stdout: merged }),
    };
    call.updatedAt = Date.now();
    session.updatedAt = call.updatedAt;
    this.emit(session.id, { type: 'call_updated', call: { ...call } });
    return call;
  }

  completeCall(
    session: StoredSession,
    callId: string,
    ok: boolean,
    result: ToolCallResult
  ): ToolCallRecord | null {
    const call = session.calls.find((c) => c.id === callId);
    if (!call) return null;
    const now = Date.now();
    call.status = ok ? 'completed' : 'error';
    call.result = result;
    call.completedAt = now;
    call.updatedAt = now;
    call.durationMs = Math.max(0, now - (call.startedAt ?? call.createdAt));
    session.updatedAt = now;
    this.emit(session.id, { type: 'call_updated', call: { ...call } });
    this.notifyWaiters(call);
    return call;
  }
}

const globalForRelay = globalThis as typeof globalThis & {
  __desklineRelayStore?: RelayStore;
};

export function getRelayStore(): RelayStore {
  if (!globalForRelay.__desklineRelayStore) {
    globalForRelay.__desklineRelayStore = new RelayStore();
  }
  return globalForRelay.__desklineRelayStore;
}
