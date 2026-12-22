/**
 * B12 — coverage for the function that actually RUNS things.
 *
 * Every seam test in `test/wiring.test.js` injects `runGate`, so a break in the stdin
 * payload, the exit-code handling or the timeout/abort path would pass CI. These tests
 * execute the real implementation against fixture scripts, so each one fails if that path
 * breaks.
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, readFileSync, chmodSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { runGateScript, gatePayload } from '../lib/index.js';

/** Write an executable fixture script and return its path. */
function fixture(dir, name, body) {
  const path = join(dir, name);
  writeFileSync(path, `#!/usr/bin/env bash\n${body}\n`);
  chmodSync(path, 0o755);
  return path;
}

function workspace() {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-opencharly-runner-'));
  return { dir, done: () => rmSync(dir, { recursive: true, force: true }) };
}

test('runGateScript: exit 0 is an allow, and the payload reaches stdin as {tool_input:{command}}', async () => {
  const ws = workspace();
  try {
    const seen = join(ws.dir, 'seen.json');
    const script = fixture(ws.dir, 'allow.sh', `cat > "${seen}"\nexit 0`);
    const outcome = await runGateScript(script, gatePayload('git status'));

    assert.equal(outcome.code, 0);
    assert.equal(outcome.error, null);
    assert.equal(outcome.aborted, false);
    // The payload contract the committed gate scripts parse.
    assert.deepEqual(JSON.parse(readFileSync(seen, 'utf8')), {
      tool_input: { command: 'git status' }
    });
  } finally {
    ws.done();
  }
});

test('runGateScript: exit 2 is a block, and the reason is the script stderr', async () => {
  const ws = workspace();
  try {
    const script = fixture(
      ws.dir,
      'block.sh',
      'echo "BLOCKED: --no-verify bypasses the gate" >&2\nexit 2'
    );
    const outcome = await runGateScript(script, gatePayload('git commit --no-verify'));

    assert.equal(outcome.code, 2);
    assert.match(outcome.stderr, /BLOCKED: --no-verify/);
    assert.equal(outcome.error, null);
  } finally {
    ws.done();
  }
});

test('runGateScript: an anomalous exit is surfaced, never treated as an allow', async () => {
  const ws = workspace();
  try {
    const script = fixture(ws.dir, 'weird.sh', 'exit 3');
    const outcome = await runGateScript(script, gatePayload('git push origin main'));

    assert.equal(outcome.code, 3);
    assert.equal(outcome.error, null); // the code is the signal; the CALLER decides
  } finally {
    ws.done();
  }
});

test('runGateScript: a missing script settles with an error instead of hanging', async () => {
  const ws = workspace();
  try {
    const outcome = await runGateScript(
      join(ws.dir, 'does-not-exist.sh'),
      gatePayload('git push')
    );
    // bash runs and fails to find the script, so code is non-zero with stderr set;
    // either way it must SETTLE and must not look like an allow.
    assert.notEqual(outcome.code, 0);
  } finally {
    ws.done();
  }
});

test('runGateScript: a timeout kills the child and reports it as such', async () => {
  const ws = workspace();
  try {
    const script = fixture(ws.dir, 'slow.sh', 'sleep 30\nexit 0');
    const outcome = await runGateScript(script, gatePayload('git push'), { timeoutMs: 250 });

    assert.equal(outcome.code, null);
    assert.match(outcome.error, /timed out after 250ms/);
    assert.equal(outcome.aborted, false);
  } finally {
    ws.done();
  }
});

test('runGateScript: an abort settles with aborted=true and does not wait for the child', async () => {
  const ws = workspace();
  try {
    const script = fixture(ws.dir, 'forever.sh', 'sleep 30\nexit 0');
    const controller = new AbortController();
    setTimeout(() => controller.abort(), 120);
    const outcome = await runGateScript(script, gatePayload('git push'), {
      signal: controller.signal,
      timeoutMs: 30000
    });

    assert.equal(outcome.aborted, true);
    assert.equal(outcome.code, null);
    assert.match(outcome.error, /cancelled/);
  } finally {
    ws.done();
  }
});
