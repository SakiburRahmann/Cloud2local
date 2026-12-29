import test from 'node:test';
import assert from 'node:assert/strict';
import { getRelayStore } from './relay-store';

test('relay store runs full create -> auth -> enqueue -> approve -> poll -> result lifecycle', async () => {
  const store = getRelayStore();
  const { session } = store.createSession({ name: 'Test Box', permissionMode: 'auto_safe' });

  // Auth separation: agent token vs host token
  assert.equal(store.authenticate(session.id, session.hostToken)?.role, 'host');
  assert.equal(store.authenticate(session.id, session.agentToken)?.role, 'agent');
  assert.equal(store.authenticate(session.id, 'wrong-token'), null);

  // Agent snapshot never leaks agentToken
  assert.equal(store.toSnapshot(session, 'agent').agentToken, undefined);
  assert.equal(store.toSnapshot(session, 'host').agentToken, session.agentToken);

  // Enqueue mutating command -> pending_approval under auto_safe
  const call = store.enqueueCall(session, 'shell_exec', { command: 'echo hello' }, 'unit-test');
  assert.equal(call.status, 'pending_approval');

  // Cannot claim before approval
  assert.equal(store.claimQueuedCalls(session).length, 0);

  // Start waiter before completing
  const waiter = store.waitForCall(call.id, 3000);

  // Host approves
  const approved = store.decideCall(session, call.id, true);
  assert.equal(approved?.status, 'queued');

  // Host daemon polls & claims
  const claimed = store.claimQueuedCalls(session);
  assert.equal(claimed.length, 1);
  assert.equal(claimed[0].status, 'running');

  // Host daemon submits result
  const done = store.completeCall(session, call.id, true, { stdout: 'hello\n', exitCode: 0 });
  assert.equal(done?.status, 'completed');

  const waited = await waiter;
  assert.equal(waited?.result?.stdout, 'hello\n');
});

test('relay store blocks forbidden commands even in full_access mode and enforces revocation', () => {
  const store = getRelayStore();
  const { session } = store.createSession({ name: 'Auto Box', permissionMode: 'full_access' });

  const blocked = store.enqueueCall(session, 'shell_exec', { command: 'rm -rf /' });
  assert.equal(blocked.status, 'blocked');

  const oldAgentToken = session.agentToken;
  store.updateSession(session, { rotateAgentToken: true });
  assert.equal(store.authenticate(session.id, oldAgentToken), null);
  assert.equal(store.authenticate(session.id, session.agentToken)?.role, 'agent');

  const pending = store.enqueueCall(session, 'read_file', { path: 'package.json' });
  assert.equal(pending.status, 'queued');

  store.updateSession(session, { revoked: true });
  assert.equal(store.isHostOnline(session), false);
  const afterRevoke = session.calls.find((c) => c.id === pending.id);
  assert.equal(afterRevoke?.status, 'denied');
});
