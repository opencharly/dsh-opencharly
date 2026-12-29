/**
 * dsh-opencharly — OpenCharly's native DeepSeek Harness plugin.
 *
 * 1. **Hooks.** Mounts dsh's Claude Code hooks bridge with this package's `hooks/hooks.json`, which
 *    runs the session checkout's own `.claude/hooks` scripts: the commit and push gates, the
 *    session-start control and the stop control. No gate policy lives here.
 * 2. **SOUL injection.** A `systemPrompt` section carrying the checkout's `SOUL.md`.
 * 3. **Goal re-arm.** A `session/event` listener that re-arms an ACTIVE goal when the human speaks.
 *
 * It arms no watcher: a session arms its own, as a background job whose end wakes it.
 *
 * @module dsh-opencharly
 */

import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import * as hooksBridge from '@deepseek-ai/dsh-hooks-claude-code';

import { DEFAULT_CONFIG, normalizeConfig } from './config.js';
import { umbrellaRoot } from './root.js';
import { readSoul, soulSectionText } from './soul.js';

export { umbrellaRoot } from './root.js';
export { DEFAULT_CONFIG, normalizeConfig } from './config.js';
export { SOUL_HEADER, SOUL_MISSING_WARNING, readSoul, soulSectionText } from './soul.js';

/** Cordis plugin name. The profile entry's `id` is `dsh-opencharly`. */
export const name = 'dsh-opencharly';

/**
 * `agents` and `goals`, which the goal re-arm uses, are deliberately NOT injected: they are read
 * through `ctx.reflect.get(name, false)`, so a profile without the goal registry keeps the hooks
 * and the SOUL, which need nothing from it. The bridge declares its own services.
 */
export const inject = ['systemPrompt'];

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
    text: (assembly) => {
      try {
        // The session this prompt belongs to names the checkout; no other session's does.
        const cwd = assembly?.session?.header?.cwd ?? null;
        const found = umbrellaRoot(cwd);
        if (found === null && config.soul.requireUmbrellaMarker) {
          const note = `dsh-opencharly: SOUL not injected — ${cwd} is not in an OpenCharly umbrella checkout`;
          if (cwd !== null && !state.soulNotesLogged.has(note)) {
            state.soulNotesLogged.add(note);
            log.info(note);
          }
          return '';
        }
        const root = found ?? cwd;
        if (root === null) return soulSectionText('', { warnOnMissing: config.soul.warnOnMissing });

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
 * Re-arm an ACTIVE goal when the human speaks.
 *
 * dsh disarms a goal on every `agent/created`, so that a resumed process does not continue work
 * no human re-authorized. This seam keeps that property: it acts only on a message whose source
 * is `user`, which a resume alone never produces. It uses the `goals` service's own `resume`
 * transition, and only for an `active` goal: a paused or blocked one stays stopped.
 *
 * Both services are read through `ctx.reflect.get(name, false)` (see the note on `inject`).
 *
 * @param ctx - plugin context.
 * @param config - normalized configuration.
 * @param state - mutable plugin state (unused).
 * @param log - logger.
 * @returns the effect disposer from `ctx.on`.
 */
function registerRearmSeam(ctx, config, state, log) {
  if (!config.rearm.enabled) {
    log.info('dsh-opencharly: goal auto-rearm DISABLED by config');
    return () => {};
  }

  const rearm = (session) => {
    try {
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
      if (goal.activation === 'armed') return;

      goals.resume(agent, { id: goal.id, revision: goal.revision });
      log.info('dsh-opencharly: goal re-armed for the human turn');
    } catch (error) {
      log.warn(`dsh-opencharly: goal auto-rearm errored (${message(error)}) — the goal stays disarmed`);
    }
  };

  return ctx.on('session/event', (session, event) => {
    // Hook output, goal rounds and runtime notes are `user/message` events too; only the
    // human's own message carries the source `user`.
    if (event?.type !== 'user/message' || event.data?.source?.kind !== 'user') return;
    // The listener runs while the message is being appended, and `resume` appends too, which
    // dsh refuses until that append is published.
    queueMicrotask(() => rearm(session));
  });
}

/**
 * Apply the plugin: mount the hooks bridge and wire the two seams.
 *
 * @param ctx - plugin context.
 * @param rawConfig - the profile row's `config:` value; see `lib/config.js`.
 */
export function apply(ctx, rawConfig) {
  const config = normalizeConfig(rawConfig);
  const log = makeLogger(ctx);
  const at = (path) => fileURLToPath(new URL(path, import.meta.url));

  ctx.plugin(hooksBridge, { configPath: at('../hooks/hooks.json'), pluginRoot: at('..') });
  ctx.effect(() => registerSoulSeam(ctx, config, {}, log), 'dsh-opencharly.soul');
  ctx.effect(() => registerRearmSeam(ctx, config, {}, log), 'dsh-opencharly.rearm');
}
