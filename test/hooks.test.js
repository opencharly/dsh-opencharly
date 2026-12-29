/**
 * `hooks/run.mjs` as the bridge runs it. The gate cases run the REAL scripts of an umbrella
 * checkout named by `CHARLY_UMBRELLA` (CI checks one out) and are skipped visibly without it.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const run = fileURLToPath(new URL('../hooks/run.mjs', import.meta.url));
const umbrella = process.env.CHARLY_UMBRELLA;
const real = { skip: umbrella ? false : 'CHARLY_UMBRELLA names no umbrella checkout' };

function hook(script, payload) {
  const env = { ...process.env };
  for (const key of Object.keys(env)) if (/^(COORD_|CLAUDE|DSH_)/.test(key)) delete env[key];
  return spawnSync(process.execPath, [run, script], { input: JSON.stringify(payload), env, encoding: 'utf8' });
}

const bash = (command, cwd, extra = {}) => ({ cwd, tool_name: 'bash', tool_input: { command, ...extra } });

/** A checkout whose hook scripts are the given stand-ins. */
function fixture(scripts) {
  const root = mkdtempSync(join(tmpdir(), 'dsh-opencharly-hooks-'));
  mkdirSync(join(root, '.claude/hooks'), { recursive: true });
  for (const [name, body] of Object.entries({ 'pre-push-gate.sh': 'exit 0', ...scripts })) {
    writeFileSync(join(root, '.claude/hooks', name), `${body}\n`);
  }
  return root;
}

test('gates: the push gate refuses a force push and a gh pr create', real, () => {
  for (const command of ['git push --force origin x', 'gh pr create --title x']) {
    const result = hook('pre-push-gate.sh', bash(command, umbrella));
    assert.equal(result.status, 2, `${command}: ${result.stderr}`);
    assert.match(result.stderr, /pre-push-gate BLOCKED/);
  }
  assert.equal(hook('pre-push-gate.sh', bash('git status', umbrella)).status, 0);
});

test('gates: the commit gate refuses --no-verify', real, () => {
  const result = hook('pre-commit-gate.sh', bash('git commit --no-verify -m x', umbrella));
  assert.equal(result.status, 2);
  assert.match(result.stderr, /pre-commit-gate BLOCKED/);
});

test('gates: a call\'s workdir is where the commit is judged', real, () => {
  // An umbrella clone without its git hooks installed, which the commit gate refuses.
  const clone = join(mkdtempSync(join(tmpdir(), 'dsh-opencharly-clone-')), 'u');
  try {
    execFileSync('git', ['clone', '-q', '--depth=1', `file://${umbrella}`, clone]);
    const elsewhere = mkdtempSync(join(tmpdir(), 'dsh-opencharly-else-'));
    const result = hook('pre-commit-gate.sh', bash('git commit -m x', elsewhere, { workdir: clone }));
    assert.equal(result.status, 2);
    assert.match(result.stderr, /git hooks are not installed/);
    rmSync(elsewhere, { recursive: true, force: true });
  } finally {
    rmSync(clone, { recursive: true, force: true });
  }
});

test('outside a checkout every hook is silent', () => {
  const plain = mkdtempSync(join(tmpdir(), 'dsh-opencharly-plain-'));
  // Even when the hook process itself starts inside a checkout: only the call's directory counts.
  const checkout = fixture({ 'pre-push-gate.sh': 'exit 2' });
  const result = spawnSync(process.execPath, [run, 'pre-push-gate.sh'], {
    input: JSON.stringify(bash('git push --force', plain)), cwd: checkout, encoding: 'utf8'
  });
  rmSync(checkout, { recursive: true, force: true });
  assert.deepEqual([result.status, result.stdout, result.stderr], [0, '', '']);
  rmSync(plain, { recursive: true, force: true });
});

test('session start: plain output becomes the context the bridge reads, with the session id', () => {
  const root = fixture({ 'session-start.sh': 'echo "owned: $DSH_SESSION_ID in $CLAUDE_PROJECT_DIR"' });
  const result = hook('session-start.sh', { cwd: root, session_id: 's-1' });
  assert.deepEqual(JSON.parse(result.stdout).hookSpecificOutput, {
    hookEventName: 'SessionStart', additionalContext: `owned: s-1 in ${root}`
  });
  rmSync(root, { recursive: true, force: true });
});

test('stop: a block holds once, then the gate hears that the session is continuing', () => {
  const root = fixture({
    'stop-gate.sh': 'grep -q \'"stop_hook_active":true\' && exit 0\necho owed >&2; exit 2'
  });
  const payload = { cwd: root, session_id: `t-${process.pid}-${Date.now()}`, stop_hook_active: false };
  const first = hook('stop-gate.sh', payload);
  assert.deepEqual([first.status, first.stderr], [2, 'owed\n']);
  assert.equal(hook('stop-gate.sh', payload).status, 0);
  // Allowed once, so the next stop is judged afresh.
  assert.equal(hook('stop-gate.sh', payload).status, 2);
  assert.equal(hook('stop-gate.sh', payload).status, 0);
  rmSync(root, { recursive: true, force: true });
});

test('a script that cannot run holds a command, and never a turn', () => {
  const root = fixture({ 'stop-gate.sh': 'exit 0', 'pre-push-gate.sh': 'kill -9 $$' });
  for (const payload of [bash('git push', root), bash('git push', root, { workdir: 'no-such-dir' })]) {
    const gate = hook('pre-push-gate.sh', payload);
    assert.equal(gate.status, 2);
    assert.match(gate.stderr, /pre-push-gate\.sh could not judge/);
  }
  assert.equal(hook('stop-gate.sh', { cwd: join(root, 'gone'), session_id: 'x' }).status, 1);
  writeFileSync(join(root, '.claude/hooks/stop-gate.sh'), 'kill -9 $$\n');
  assert.equal(hook('stop-gate.sh', { cwd: root, session_id: 'x' }).status, 1);
  rmSync(root, { recursive: true, force: true });
});

test('session start: a script that prints nothing adds no context', () => {
  const root = fixture({ 'session-start.sh': 'exit 0' });
  assert.equal(hook('session-start.sh', { cwd: root, session_id: 's-2' }).stdout, '');
  rmSync(root, { recursive: true, force: true });
});

test('stop: any session id makes a usable marker, and one that cannot be written ends the turn', () => {
  const root = fixture({ 'stop-gate.sh': 'exit 2' });
  const id = `a/b-${process.pid}-${Date.now()}`;
  assert.equal(hook('stop-gate.sh', { cwd: root, session_id: id }).status, 2);
  const blocked = `blocked-${process.pid}-${Date.now()}`;
  const marker = join(tmpdir(), `dsh-opencharly-stop-${blocked}`);
  mkdirSync(marker);
  const result = hook('stop-gate.sh', { cwd: root, session_id: blocked });
  assert.equal(result.status, 1);
  assert.match(result.stderr, /cannot remember this Stop block/);
  rmSync(marker, { recursive: true, force: true });
  rmSync(join(tmpdir(), `dsh-opencharly-stop-${id.replace(/[^\w-]/g, '')}`), { force: true });
  rmSync(root, { recursive: true, force: true });
});

test('a gate that ends with neither verdict, or a wrapper error, holds the command', () => {
  for (const code of [1, 3, 127]) {
    const root = fixture({ 'pre-push-gate.sh': `echo broken >&2; exit ${code}`, 'session-start.sh': `exit ${code}` });
    const gate = hook('pre-push-gate.sh', bash('git push', root));
    assert.equal(gate.status, 2);
    assert.match(gate.stderr, new RegExp(`broken\\n.*could not judge: exit ${code}`));
    assert.equal(hook('session-start.sh', { cwd: root }).status, code);
    rmSync(root, { recursive: true, force: true });
  }
  const root = fixture({});
  assert.equal(hook('pre-push-gate.sh', bash('git push', root, { workdir: 5 })).status, 2);
  assert.equal(hook('stop-gate.sh', { cwd: root, tool_input: { workdir: 5 } }).status, 1);
  rmSync(root, { recursive: true, force: true });
});
