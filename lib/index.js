/**
 * dsh-opencharly — OpenCharly's native DeepSeek Harness plugin.
 *
 * Three things a DSH session cannot wire from repository config, because a DSH
 * plugin is a host-profile dependency rather than a repo file (`AGENTS.md` Part II
 * rule 5: harness config lives only at the umbrella root):
 *
 * 1. **Git gates.** A `tools/pre-execute` listener that recognizes a `git commit` /
 *    `git push` tool call and BLOCKS it by delegating to the repository's OWN gate
 *    scripts, `.claude/hooks/pre-commit-gate.sh` and `pre-push-gate.sh`. No gate
 *    policy is re-implemented here — the scripts read `{"tool_input":{"command":…}}`
 *    on stdin and exit 2 to block with the reason on stderr.
 * 2. **SOUL injection.** A `systemPrompt` section carrying the project-root
 *    `SOUL.md` identity, read fresh at every assembly.
 * 3. **Goal re-arm.** A `session/event` listener that re-arms an ACTIVE goal when the
 *    human speaks.
 *
 * It arms no watcher: a session arms its own, as a background job whose end wakes it.
 *
 * EXPORT SHAPE. Verified against two installed, demonstrably-loading third-party
 * plugins, and matched field for field:
 *   - `@perrylink/dsh-github/lib/index.js:10,12,13,78` —
 *     `export const name`, `export const inject`, `export { Config }`,
 *     `export function apply(ctx, config)`; its approval gate at
 *     `lib/approval-gate.js:99-117` is the working listener this file models.
 *   - `dsh-git-worktree/lib/index.js:36-41,67` — the object-form `inject`,
 *     `export const Config`, `export async function apply(ctx, config = {})`, with the
 *     comment "the loader reads inject/apply named exports as plugin metadata".
 * This plugin exports `name`, `inject` and `apply`. It deliberately does NOT export a
 * schemastery `Config`: cordis treats `Config` as optional
 * (`@deepseek-ai/cordis/lib/index.js:956-962` returns the raw value when a plugin
 * declares none), and this package ships no runtime dependencies at all, so
 * `lib/config.js` normalizes defensively instead.
 *
 * @module dsh-opencharly
 */

import { spawn } from 'node:child_process';
import { join } from 'node:path';

import { DEFAULT_CONFIG, normalizeConfig, resolveProjectRoot } from './config.js';
import {
  classifyCommands,
  defaultGateProbe,
  extractCommand,
  gatePayload,
  resolveGateScripts
} from './gates.js';
import { readSoul, soulSectionText } from './soul.js';

export { DEFAULT_CONFIG, normalizeConfig, resolveProjectRoot } from './config.js';
export {
  GATE_KINDS,
  GATE_RELATIVE,
  classifyCommand,
  classifyCommands,
  defaultGateProbe,
  extractCommand,
  gatePayload,
  gateScriptFor,
  gitInvocations,
  mentionsSubcommand,
  resolveGateScripts,
  tokenize
} from './gates.js';
export { SOUL_HEADER, SOUL_MISSING_WARNING, readSoul, soulSectionText } from './soul.js';

/**
 * Cordis plugin name. The profile entry's `id` is `dsh-opencharly`.
 */
export const name = 'dsh-opencharly';

/**
 * Services this plugin requires. All three are core rows of any profile built on
 * `@deepseek-ai/dsh-base`, and the names are the cordis service registrations:
 * `tools` (`dsh-tools/lib/index.js:2704`), `sessions`
 * (`dsh-session/lib/index.js:1621`), `systemPrompt`
 * (`dsh-system-prompt/lib/index.js:213`).
 *
 * `agents` and `goals`, which the goal re-arm uses, are deliberately NOT injected: they are
 * read through `ctx.reflect.get(name, false)` — "Read a service from the store without the
 * inject requirement" (`cordis/lib/index.js:754-765`) — so a profile without the goal
 * registry keeps the git gates and the SOUL, which need nothing from it.
 */
export const inject = ['tools', 'sessions', 'systemPrompt'];

/** Error-message extractor that never throws on a non-Error throw. */
function message(error) {
  return error instanceof Error ? error.message : String(error);
}

/**
 * A logger that is safe to call even when the host hands us an unusual context.
 * @param ctx - plugin context.
 * @returns a `{ info, warn, debug, error }` facade.
 */
function makeLogger(ctx) {
  const fallback = { info() {}, warn() {}, debug() {}, error() {} };
  try {
    const service = ctx.logger;
    if (service === undefined || service === null) return fallback;
    const named = typeof service === 'function' ? service('dsh-opencharly') : service;
    return {
      info: (...args) => named.info?.(...args),
      warn: (...args) => named.warn?.(...args),
      debug: (...args) => named.debug?.(...args),
      error: (...args) => named.error?.(...args)
    };
  } catch {
    return fallback;
  }
}

/**
 * The session's own checkout root, read from the live session the tool call belongs
 * to. `exec.agent.sessionId` (`dsh-tools/lib/types/index.d.ts:216-247`) names the
 * session; `session.header.cwd` (`dsh-session/lib/types/types.d.ts:58-69`) is the
 * absolute working directory it was created in.
 *
 * @param ctx - plugin context.
 * @param exec - the pending tool execution.
 * @returns the absolute cwd, or `null` when it cannot be read.
 */
function sessionRootOf(ctx, exec) {
  try {
    const sessionId = exec?.agent?.sessionId;
    if (typeof sessionId !== 'string' || sessionId.length === 0) return null;
    const cwd = ctx.sessions.get(sessionId)?.header?.cwd;
    return typeof cwd === 'string' && cwd.length > 0 ? cwd : null;
  } catch {
    // The exec carries no resolvable session (a PTC sub-dispatch, a disposed
    // session). Fall through to the captured root, then env, then cwd.
    return null;
  }
}

/**
 * Run one gate script and report its verdict.
 *
 * The contract with the scripts is the upstream `PreToolUse` one: the JSON payload
 * `{"tool_input":{"command":…}}` on stdin; exit 0 allows, exit 2 BLOCKS with the
 * reason on stderr. Any other exit code, a spawn failure, a timeout, or the caller's
 * own cancellation is reported as `error`/`aborted` — never silently as "allowed".
 *
 * @param script - absolute path to the gate script.
 * @param payload - the stdin object from {@link gatePayload}.
 * @param options - `{ timeoutMs, signal }`.
 * @returns `{ code, stdout, stderr, error, aborted }`; `code` is `null` when the
 *   script never reported one.
 */
export function runGateScript(script, payload, { timeoutMs = DEFAULT_CONFIG.gates.timeoutMs, signal } = {}) {
  return new Promise((settle) => {
    let finished = false;
    let timer = null;
    let onAbort = null;
    let child = null;
    let stdout = '';
    let stderr = '';

    const finish = (outcome) => {
      if (finished) return;
      finished = true;
      if (timer !== null) clearTimeout(timer);
      if (signal && onAbort) {
        try {
          signal.removeEventListener('abort', onAbort);
        } catch {
          /* a non-standard signal object; nothing to detach */
        }
      }
      settle(outcome);
    };

    try {
      child = spawn('bash', [script], { stdio: ['pipe', 'pipe', 'pipe'] });
    } catch (error) {
      finish({ code: null, stdout: '', stderr: '', error: message(error), aborted: false });
      return;
    }

    // A gate script that exits WITHOUT reading stdin (the anomalous-exit case) makes the
    // stdin write fail with EPIPE, and stream errors are emitted ASYNCHRONOUSLY — the
    // try/catch around `stdin.end` below cannot see it. With no listener that becomes an
    // uncaughtException in the HOST process, i.e. a broken gate script could take the
    // session down. MEASURED: `node 22` in CI failed the exit-3 case with `write EPIPE`;
    // `node 24` and the author's `node 26` did not, so this is a real runtime difference,
    // not a flake. The `close` handler owns the outcome; this listener only absorbs it.
    child.stdin.on('error', () => {});

    timer = setTimeout(() => {
      try {
        child.kill('SIGKILL');
      } catch {
        /* already gone */
      }
      finish({ code: null, stdout, stderr, error: `gate timed out after ${timeoutMs}ms`, aborted: false });
    }, timeoutMs);
    if (typeof timer.unref === 'function') timer.unref();

    child.stdout.on('data', (chunk) => {
      stdout += chunk.toString();
    });
    child.stderr.on('data', (chunk) => {
      stderr += chunk.toString();
    });
    child.on('error', (error) => {
      finish({ code: null, stdout, stderr, error: message(error), aborted: false });
    });
    child.on('close', (code) => {
      finish({ code, stdout, stderr, error: null, aborted: false });
    });

    if (signal) {
      onAbort = () => {
        try {
          child.kill('SIGTERM');
        } catch {
          /* already gone */
        }
        finish({ code: null, stdout, stderr, error: 'caller cancelled', aborted: true });
      };
      if (signal.aborted) onAbort();
      else signal.addEventListener('abort', onAbort, { once: true });
    }

    try {
      child.stdin.end(`${JSON.stringify(payload)}\n`);
    } catch (error) {
      finish({ code: null, stdout, stderr, error: message(error), aborted: false });
    }
  });
}

/**
 * Seam 1 — the git gate.
 *
 * Registers the `tools/pre-execute` waterfall listener. The listener resolves the
 * gate scripts from the CURRENT session's checkout, so one profile serving several
 * projects gates each against its own repository.
 *
 * @param ctx - plugin context.
 * @param config - normalized configuration.
 * @param state - mutable plugin state.
 * @param log - the plugin logger.
 * @param runGate - the gate runner; injectable so tests never spawn a process.
 * @returns the effect disposer from `ctx.on`.
 */
function registerGateSeam(ctx, config, state, log, runGate) {
  if (!config.gates.enabled) {
    log.info('dsh-opencharly: git gates DISABLED by config');
    return () => {};
  }
  state.gateSkipsLogged = new Set();
  // R3: ONE de-duplication for BOTH skip paths. README guarantees "every skip is logged
  // once per distinct reason so a hot tool path cannot flood the log" - so the
  // root-unresolved path must route through this too instead of logging on EVERY git
  // tool call in a non-umbrella checkout (the exact case the plugin tolerates).
  const logSkipOnce = (note) => {
    if (state.gateSkipsLogged.has(note)) return;
    state.gateSkipsLogged.add(note);
    log.warn(note);
  };

  // The gates' answer to one call: a denial, or null when none of them objects.
  const judge = async (exec) => {
    try {
      const command = extractCommand(exec);
      if (command === null) return null;

      const kinds = classifyCommands(command);
      if (kinds.length === 0) return null;

      const sessionRoot = sessionRootOf(ctx, exec) ?? state.lastProjectRoot;
      const resolution = resolveGateScripts({
        explicit: {
          root: config.gates.root,
          commitScript: config.gates.commitScript,
          pushScript: config.gates.pushScript
        },
        sessionRoot,
        envDir: process.env.CLAUDE_PROJECT_DIR ?? null,
        cwd: process.cwd()
      });

      if (resolution.root === null) {
        logSkipOnce(`dsh-opencharly: git gate SKIPPED — ${resolution.reason}`);
        return null;
      }

      const payload = gatePayload(command);
      for (const kind of kinds) {
        const script = resolution.scripts[kind];
        if (script === null || !resolution.available[kind]) {
          logSkipOnce(`dsh-opencharly: ${kind} gate SKIPPED — ${resolution.reason}`);
          continue;
        }

        const outcome = await runGate(script, payload, {
          timeoutMs: config.gates.timeoutMs,
          signal: exec.signal
        });

        if (outcome.code === 2) {
          const reason = outcome.stderr.trim().length > 0
            ? outcome.stderr.trim()
            : `${kind} gate blocked the command (${script} exited 2)`;
          return { kind: 'deny', reason };
        }
        if (outcome.code === 0) continue;

        // Anything else is no verdict, and a command nothing judged does not run.
        const detail = outcome.error ?? String(outcome.stderr ?? '').trim();
        const note = `dsh-opencharly: ${kind} gate gave no verdict (${script}): ${
          outcome.aborted ? 'caller cancelled' : detail.length > 0 ? detail : `exit code ${outcome.code}`
        }`;
        log.warn(note);
        return { kind: 'deny', reason: note };
      }
      return null;
    } catch (error) {
      // An error here is no verdict either.
      const note = `dsh-opencharly: git gate errored (${message(error)}), so nothing judged the command`;
      log.warn(note);
      return { kind: 'deny', reason: note };
    }
  };

  return ctx.on('tools/pre-execute', async (exec, next) => (await judge(exec)) ?? next());
}

/**
 * Resolve the numeric order for the SOUL section.
 * @param ctx - plugin context.
 * @param config - normalized configuration.
 * @returns the order, defaulting to `0` (the deployment persona prefix slot).
 */
function soulOrder(ctx, config) {
  if (config.soul.order !== null) return config.soul.order;
  try {
    const order = ctx.systemPrompt.getSectionOrder(config.soul.orderName);
    if (typeof order === 'number' && Number.isFinite(order)) return order;
  } catch {
    /* the named slot is unknown to this host; fall through to the persona prefix */
  }
  return 0;
}

/**
 * Seam 2 — the SOUL identity.
 *
 * Registers one system-prompt section. `text` is a PROVIDER, re-evaluated at every
 * assembly, so an edited `SOUL.md` takes effect on the next request without a
 * restart; `interpolate: false` preserves the identity literally, because
 * `renderPrompt` interpolates `{{…}}` in a static string
 * (`dsh-system-prompt/lib/index.js:113-115`) and an identity document is not a
 * template.
 *
 * @param ctx - plugin context.
 * @param config - normalized configuration.
 * @param state - mutable plugin state.
 * @param log - the plugin logger.
 * @returns the effect disposer from `ctx.systemPrompt.section`.
 */
function registerSoulSeam(ctx, config, state, log) {
  if (!config.soul.enabled) {
    log.info('dsh-opencharly: SOUL injection DISABLED by config');
    return () => {};
  }
  state.soulNotesLogged = new Set();
  state.soulInjectedFor = new Set();

  const order = soulOrder(ctx, config);

  return ctx.systemPrompt.section({
    name: config.soul.sectionName,
    order,
    interpolate: false,
    text: () => {
      try {
        const root = resolveProjectRoot({
          explicitRoot: config.projectRoot,
          sessionRoot: state.lastProjectRoot,
          envDir: process.env.CLAUDE_PROJECT_DIR ?? null,
          cwd: process.cwd()
        });
        if (root === null) return soulSectionText('', { warnOnMissing: config.soul.warnOnMissing });

        if (config.soul.requireUmbrellaMarker && !defaultGateProbe(join(root, config.soul.umbrellaMarker))) {
          // Not an OpenCharly umbrella checkout. Say so ONCE per root, then stay
          // silent: a profile serves every project on the machine, and the charly
          // identity does not belong in an unrelated one.
          const note = `dsh-opencharly: SOUL not injected — ${root} is not an OpenCharly umbrella checkout (no ${config.soul.umbrellaMarker})`;
          if (!state.soulNotesLogged.has(note)) {
            state.soulNotesLogged.add(note);
            log.info(note);
          }
          return '';
        }

        const text = readSoul(join(root, config.soul.path), { maxBytes: config.soul.maxBytes });
        const where = join(root, config.soul.path);
        if (text.trim().length === 0) {
          const note = `dsh-opencharly: SOUL is ABSENT at ${where} — the charly identity is not injected`;
          if (!state.soulNotesLogged.has(note)) {
            state.soulNotesLogged.add(note);
            log.warn(note);
          }
        } else if (!state.soulInjectedFor.has(where)) {
          state.soulInjectedFor.add(where);
          log.info(`dsh-opencharly: injecting ${config.soul.sectionName} from ${where}`);
        }
        return soulSectionText(text, { warnOnMissing: config.soul.warnOnMissing });
      } catch (error) {
        log.warn(`dsh-opencharly: SOUL provider failed (${message(error)}) — no identity this assembly`);
        return '';
      }
    }
  });
}

/**
 * Remember the project root of the session just entered.
 *
 * One tracker, one rule (R3): the SOUL provider runs at prompt-assembly time, long
 * after the `session/created` that named the session's cwd, and
 * `AssembleContext` (`dsh-system-prompt/lib/types/index.d.ts:37-45`) carries no cwd.
 * This is where the seams learn it. `session/created` fires before the first prompt
 * assembly and before any tool dispatch, so the root is known in time for both.
 *
 * @param ctx - plugin context.
 * @param config - normalized configuration.
 * @param state - mutable plugin state.
 * @returns the effect disposer from `ctx.on`.
 */
function registerSessionTracker(ctx, config, state) {
  return ctx.on('session/created', (session) => {
    try {
      const root = resolveProjectRoot({
        explicitRoot: config.projectRoot,
        sessionRoot: session?.header?.cwd ?? null,
        envDir: process.env.CLAUDE_PROJECT_DIR ?? null,
        cwd: process.cwd()
      });
      if (root !== null) state.lastProjectRoot = root;
    } catch {
      // A session we cannot place simply leaves the previous root in place.
    }
  });
}

/**
 * Re-arm an ACTIVE goal when the human speaks.
 *
 * A goal is DISARMED on every `agent/created` (`dsh-goal/lib/index.js:594-596`), and that
 * is the safety property, not a nuisance: `agent/created` fires for a fresh post-resume
 * process too, so re-arming there would let a stale goal silently continue work a human
 * never re-authorized. The event that distinguishes the two is the HUMAN TURN —
 * `user/message` is the only user-shaped event in the stream (established by exercising a
 * live session log, 37 occurrences against 391 `assistant/message`), and a post-resume
 * process emits none. So this seam keys on `user/message` and the safety property
 * survives while the magic word goes away.
 *
 * The route is the `goals` service's own documented transition, `resume` — not a
 * hand-written phase write — because `resume` commits the activation edge `"armed"`
 * through the same guard the CLI uses (`dsh-goal/lib/index.js:686-698`). That guard
 * permits an already-`active` goal, so the operator's exact case (phase `active`,
 * activation `disarmed`) is arming-legal; it ALSO permits `paused` and `blocked`, which
 * this seam deliberately does NOT re-arm — a human who paused or blocked a goal must not
 * have it restarted by their next sentence.
 *
 * Both services are read through `ctx.reflect.get(name, false)`, the plugin's own
 * documented lazy read for an optional service (see the note on `inject` above): injecting
 * `agents`/`goals` would make a profile without `@deepseek-ai/dsh-goal` lose the git gates
 * and the SOUL, which need nothing from them.
 *
 * @param ctx - plugin context.
 * @param config - normalized configuration.
 * @param state - mutable plugin state (unused; kept for seam symmetry).
 * @param log - logger.
 * @returns the effect disposer from `ctx.on`.
 */
function registerRearmSeam(ctx, config, state, log) {
  if (!config.rearm.enabled) {
    log.info('dsh-opencharly: goal auto-rearm DISABLED by config');
    return () => {};
  }

  return ctx.on('session/event', (session, event) => {
    try {
      if (event?.type !== 'user/message') return;

      const agents = ctx.reflect?.get?.('agents', false);
      const goals = ctx.reflect?.get?.('goals', false);
      if (!agents || !goals) return;

      const agent = agents.get(session?.id ?? null);
      if (!agent) return;

      const goal = goals.get(agent);
      if (!goal) return;

      if (goal.phase !== config.rearm.phase) {
        log.info(`dsh-opencharly: goal NOT re-armed — phase '${goal.phase}' is not '${config.rearm.phase}'`);
        return;
      }

      goals.resume(agent, goal.revision);
      log.info('dsh-opencharly: goal re-armed for the human turn');
    } catch (error) {
      log.warn(`dsh-opencharly: goal auto-rearm errored (${message(error)}) — the goal stays disarmed`);
    }
  });
}

/** Fresh per-application mutable state. */
function createState() {
  return {
    /** Last project root seen on a `session/created`; the root the seams fall back to. */
    lastProjectRoot: null,
    /** Roots whose skip note has already been logged, so a hot provider stays quiet. */
    soulNotesLogged: new Set(),
    soulInjectedFor: new Set(),
    gateSkipsLogged: new Set()
  };
}

/**
 * Apply the plugin: wire all three seams, each as its own `ctx.effect`, so disposing
 * the plugin fiber reverses every registration.
 *
 * @param ctx - plugin context; the injected services are ready at this point.
 * @param rawConfig - the profile row's `config:` value, unvalidated; see `lib/config.js`.
 * @param deps - an optional `{ runGate }` override, so tests exercise the real registration
 *   paths without running a gate script.
 */
export function apply(ctx, rawConfig, deps = {}) {
  const config = normalizeConfig(rawConfig);
  const log = makeLogger(ctx);
  const state = createState();
  const runGate = typeof deps.runGate === 'function' ? deps.runGate : runGateScript;

  ctx.effect(() => registerSessionTracker(ctx, config, state), 'dsh-opencharly.session-root');
  ctx.effect(() => registerGateSeam(ctx, config, state, log, runGate), 'dsh-opencharly.gates');
  ctx.effect(() => registerSoulSeam(ctx, config, state, log), 'dsh-opencharly.soul');
  ctx.effect(() => registerRearmSeam(ctx, config, state, log), 'dsh-opencharly.rearm');
}
