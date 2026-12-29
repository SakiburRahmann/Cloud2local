import test from 'node:test';
import assert from 'node:assert/strict';
import {
  computeLineDiff,
  evaluatePolicy,
  extractBearerToken,
  isPathInsideRoot,
  matchesBlockedPattern,
  normalizeToolCall,
  safeTokenEqual,
} from './security';
import { DEFAULT_BLOCKED_PATTERNS } from './protocol';

test('safeTokenEqual handles matching, mismatching, and empty tokens', () => {
  assert.equal(safeTokenEqual('secret-abc', 'secret-abc'), true);
  assert.equal(safeTokenEqual('secret-abc', 'secret-abd'), false);
  assert.equal(safeTokenEqual('secret-abc', 'short'), false);
  assert.equal(safeTokenEqual(null, 'secret-abc'), false);
});

test('extractBearerToken parses Authorization Bearer header cleanly', () => {
  assert.equal(extractBearerToken('Bearer tok_123'), 'tok_123');
  assert.equal(extractBearerToken('bearer   tok_xyz  '), 'tok_xyz');
  assert.equal(extractBearerToken('Basic abc'), null);
  assert.equal(extractBearerToken(undefined), null);
});

test('matchesBlockedPattern catches destructive commands regardless of extra spaces or case', () => {
  assert.equal(matchesBlockedPattern('sudo RM   -RF /', DEFAULT_BLOCKED_PATTERNS), 'rm -rf /');
  assert.equal(matchesBlockedPattern('npm run build', DEFAULT_BLOCKED_PATTERNS), null);
});

test('evaluatePolicy enforces ask, auto_safe, full_access, and blocked rules', () => {
  assert.equal(
    evaluatePolicy('read_file', { path: 'README.md' }, 'ask', DEFAULT_BLOCKED_PATTERNS).action,
    'require_approval'
  );
  assert.equal(
    evaluatePolicy('read_file', { path: 'README.md' }, 'auto_safe', DEFAULT_BLOCKED_PATTERNS).action,
    'auto_approve'
  );
  assert.equal(
    evaluatePolicy('shell_exec', { command: 'npm test' }, 'auto_safe', DEFAULT_BLOCKED_PATTERNS).action,
    'require_approval'
  );
  assert.equal(
    evaluatePolicy('shell_exec', { command: 'npm test' }, 'full_access', DEFAULT_BLOCKED_PATTERNS).action,
    'auto_approve'
  );
  assert.equal(
    evaluatePolicy('shell_exec', { command: 'rm -rf /' }, 'full_access', DEFAULT_BLOCKED_PATTERNS).action,
    'blocked'
  );
  assert.equal(
    evaluatePolicy('pty_start', { command: 'rm -rf /' }, 'full_access', DEFAULT_BLOCKED_PATTERNS).action,
    'blocked'
  );
  assert.equal(
    evaluatePolicy('pty_write', { ptyId: '1', data: 'rm -rf /\n' }, 'full_access', DEFAULT_BLOCKED_PATTERNS).action,
    'blocked'
  );
});

test('normalizeToolCall validates allowed tools and rejects invalid payloads', () => {
  const validShell = normalizeToolCall('shell_exec', { command: 'ls -la', timeoutMs: 999999 });
  assert.equal(validShell.ok, true);
  if (validShell.ok) {
    assert.equal(validShell.args.timeoutMs, 300_000);
  }

  assert.equal(normalizeToolCall('unknown_tool', {}).ok, false);
  assert.equal(normalizeToolCall('shell_exec', { command: '   ' }).ok, false);
  assert.equal(normalizeToolCall('edit_file', { path: 'a.ts', oldText: '', newText: 'b' }).ok, false);
});

test('isPathInsideRoot prevents directory traversal', () => {
  assert.equal(isPathInsideRoot('/workspace/project', 'src/index.ts'), true);
  assert.equal(isPathInsideRoot('/workspace/project', '.'), true);
  assert.equal(isPathInsideRoot('/workspace/project', '../other/secret.env'), false);
  assert.equal(isPathInsideRoot('/workspace/project', '/workspace/project-other/file.ts'), false);
});

test('computeLineDiff marks removed and added lines', () => {
  const diff = computeLineDiff('const a = 1;\nconst b = 2;', 'const a = 1;\nconst b = 3;');
  assert.ok(diff.includes('  const a = 1;'));
  assert.ok(diff.includes('- const b = 2;'));
  assert.ok(diff.includes('+ const b = 3;'));
});
