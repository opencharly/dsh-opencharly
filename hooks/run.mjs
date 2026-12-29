/**
 * Runs one of the OpenCharly checkout's own hook scripts (`.claude/hooks/<script>`) for dsh's
 * Claude Code hooks bridge: `node run.mjs <script>`, the bridge's payload on stdin. The scripts
 * decide everything; this only fits dsh to the contract they were written for.
 */
import { spawnSync } from 'node:child_process';
import { existsSync, rmSync, writeFileSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

import { umbrellaRoot } from '../lib/root.js';

function main() {
  const script = process.argv[2];
  const payload = JSON.parse(readFileSync(0, 'utf8'));
  // A bash call's `workdir` is where its command runs; the gates read that from `cwd`.
  const workdir = payload.tool_input?.workdir;
  if (workdir) payload.cwd = resolve(payload.cwd ?? '.', workdir);
  const root = umbrellaRoot(payload.cwd) ?? umbrellaRoot(process.cwd());
  if (root === null) return 0;

  const session = String(payload.session_id ?? '');
  // The bridge always sends `stop_hook_active: false`, so a gate that blocks would block for
  // ever. Remember the block: the next Stop of this session says it is already continuing.
  const marker = join(tmpdir(), `dsh-opencharly-stop-${session.replace(/[^\w-]/g, '')}`);
  const stop = script === 'stop-gate.sh';
  if (stop && existsSync(marker)) payload.stop_hook_active = true;

  const gate = script.endsWith('-gate.sh') && !stop;
  const result = spawnSync('bash', [join(root, '.claude/hooks', script)], {
    input: `${JSON.stringify(payload)}\n`,
    cwd: existsSync(payload.cwd ?? '') ? payload.cwd : root,
    env: { ...process.env, CLAUDE_PROJECT_DIR: root, DSH_SESSION_ID: session },
    encoding: 'utf8'
  });
  // A gate that could not be run has judged nothing, so it holds the command.
  if (result.error || result.status === null) {
    process.stderr.write(`dsh-opencharly: ${script} could not run: ${result.error?.message ?? result.signal}\n`);
    return gate ? 2 : 1;
  }
  process.stderr.write(result.stderr);
  // The bridge reads SessionStart context from JSON only; plain output is dropped.
  if (script === 'session-start.sh' && result.stdout.trim()) {
    process.stdout.write(JSON.stringify({
      hookSpecificOutput: { hookEventName: 'SessionStart', additionalContext: result.stdout.trim() }
    }));
  } else {
    process.stdout.write(result.stdout);
  }
  if (stop) {
    if (result.status === 2) {
      try {
        writeFileSync(marker, '');
      } catch (error) {
        // Without the marker the block could repeat for ever: report it and let the turn end.
        process.stderr.write(`dsh-opencharly: cannot remember this Stop block (${error.message})\n`);
        return 1;
      }
    } else {
      rmSync(marker, { force: true });
    }
  }
  return result.status;
}

process.exitCode = main();
