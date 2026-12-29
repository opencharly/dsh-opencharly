import { existsSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';

/** The nearest directory at or above `start` that holds an OpenCharly checkout's hook scripts. */
export function umbrellaRoot(start) {
  if (!start) return null;
  for (let dir = resolve(start); ; dir = dirname(dir)) {
    if (existsSync(join(dir, '.claude/hooks/pre-push-gate.sh'))) return dir;
    if (dir === dirname(dir)) return null;
  }
}
