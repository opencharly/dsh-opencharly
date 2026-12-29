import test from 'node:test';
import assert from 'node:assert/strict';

import * as plugin from '../lib/index.js';

/**
 * A fake cordis context shaped like the one `test/wiring.test.js` uses: `effect(fn)`
 * RUNS `fn` and records the disposer, exactly as cordis does, so the plugin's own
 * registration path is what the test exercises. The two services this seam reads are
 * OPTIONAL and therefore resolved through `ctx.reflect.get(name, false)`.
 */
function makeCtx({ agent = {}, goal, withAgents = true, withGoals = true } = {}) {
  const record = { listeners: [], logs: [], resumed: [] };
  const makeLog = (level) => (...args) => record.logs.push({ level, text: args.map(String).join(' ') });
  const named = {
    info: makeLog('info'),
    warn: makeLog('warn'),
    debug: makeLog('debug'),
    error: makeLog('error')
  };

  const ctx = {
    logger: () => named,
    plugin() {},
    effect(fn) {
      const dispose = fn();
      return () => {
        if (typeof dispose === 'function') dispose();
      };
    },
    on(event, handler) {
      record.listeners.push({ event, handler });
      return () => {};
    },
    sessions: { get: () => undefined },
    reflect: {
      get(name) {
        if (name === 'agents') {
          return withAgents ? { get: (id) => (id === 's1' ? agent : undefined) } : undefined;
        }
        if (name === 'goals') {
          return withGoals
            ? {
                get: () => goal,
                // As dsh's `resume(agent, ref)`: a ref that is not the current goal's is stale.
                resume: (a, ref) => {
                  if (record.appending) throw new Error('session append cannot reenter');
                  if (ref?.id !== goal.id || ref?.revision !== goal.revision) throw new Error('stale goal ref');
                  record.resumed.push({ agent: a, ref });
                }
              }
            : undefined;
        }
        return undefined;
      }
    }
  };
  return { ctx, record };
}

const HUMAN = { type: 'user/message', data: { source: { kind: 'user' } } };

/** Apply the plugin with the SOUL seam disabled, then hand back the rearm listener. */
function rearmListener(options) {
  const { ctx, record } = makeCtx(options);
  plugin.apply(ctx, { soul: { enabled: false } });
  const entry = record.listeners.find((l) => l.event === 'session/event');
  assert.ok(entry, 'the plugin registered a session/event listener');
  // The seam acts after the event is published: deliver it, then let that happen.
  const listener = {
    handler: async (session, event) => {
      entry.handler(session, event);
      await null;
    }
  };
  return { listener, record };
}

// ── branch 1: an ACTIVE goal is re-armed on the human turn ───────────────────────

test("rearm: the human's message re-arms an ACTIVE goal through goals.resume", async () => {
  const { listener, record } = rearmListener({ goal: { phase: 'active', revision: 7, id: 'g1' } });
  await listener.handler({ id: 's1' }, HUMAN);

  assert.equal(record.resumed.length, 1, 'goals.resume was called exactly once');
  assert.deepEqual(record.resumed[0].ref, { id: 'g1', revision: 7 }, 'the current goal is named');
  assert.ok(
    record.logs.some((l) => l.text.includes('goal re-armed for the human turn')),
    'the seam says what it did'
  );
});

test('rearm: the resume waits until the event is published', async () => {
  const { record } = rearmListener({ goal: { id: 'g1', phase: 'active', revision: 1 } });
  const entry = record.listeners.find((l) => l.event === 'session/event');
  record.appending = true;
  entry.handler({ id: 's1' }, HUMAN);
  record.appending = false;
  await null;
  assert.equal(record.resumed.length, 1);
});

// ── branch 2: every non-active phase is LEFT DISARMED, with one line ─────────────

test('rearm: paused / blocked / complete goals are NOT re-armed, and the reason is named', async () => {
  for (const phase of ['paused', 'blocked', 'complete']) {
    const { listener, record } = rearmListener({ goal: { phase, revision: 3 } });
    await listener.handler({ id: 's1' }, HUMAN);

    assert.equal(record.resumed.length, 0, `${phase} must not be resumed`);
    assert.ok(
      record.logs.some((l) => l.text.includes(`phase '${phase}' is not 'active'`)),
      `${phase} is named in the one-line notice`
    );
  }
});

// ── the event choice IS the safety property: only user/message re-arms ───────────

test('rearm: a non-human event does not re-arm anything', async () => {
  for (const type of ['assistant/message', 'turn/start', 'step/start', 'tool/call']) {
    const { listener, record } = rearmListener({ goal: { phase: 'active', revision: 1 } });
    await listener.handler({ id: 's1' }, { type, data: HUMAN.data });
    assert.equal(record.resumed.length, 0, `${type} must not re-arm`);
  }
});

test('rearm: a user/message the human did not write does not re-arm', async () => {
  for (const kind of ['hooks-claude-code', 'goal', 'runtime-context', undefined]) {
    const { listener, record } = rearmListener({ goal: { id: 'g1', phase: 'active', revision: 1 } });
    await listener.handler({ id: 's1' }, { type: 'user/message', data: { source: { kind } } });
    assert.equal(record.resumed.length, 0, `${kind} must not re-arm`);
  }
});

test('rearm: a goal that is already armed is left alone', async () => {
  const { listener, record } = rearmListener({ goal: { id: 'g1', phase: 'active', revision: 1, activation: 'armed' } });
  await listener.handler({ id: 's1' }, HUMAN);
  assert.equal(record.resumed.length, 0);
  assert.ok(!record.logs.some((l) => l.text.includes('re-armed')));
});

test('rearm: a session with no agent, or no goal, is a silent no-op', async () => {
  const noAgent = rearmListener({ goal: { phase: 'active', revision: 1 } });
  await noAgent.listener.handler({ id: 'other-session' }, HUMAN);
  assert.equal(noAgent.record.resumed.length, 0);

  const noGoal = rearmListener({ goal: undefined });
  await noGoal.listener.handler({ id: 's1' }, HUMAN);
  assert.equal(noGoal.record.resumed.length, 0);
  for (const { logs } of [noAgent.record, noGoal.record]) assert.ok(!logs.some((l) => l.level === 'warn'), 'silent');
});

// ── a profile without dsh-goal must keep working ─────────────────────────────────

test('rearm: absent agents/goals services are tolerated, never thrown on', async () => {
  for (const opts of [{ withAgents: false }, { withGoals: false }]) {
    const { listener, record } = rearmListener({ goal: { phase: 'active', revision: 1 }, ...opts });
    await assert.doesNotReject(listener.handler({ id: 's1' }, HUMAN));
    assert.equal(record.resumed.length, 0);
    assert.ok(!record.logs.some((l) => l.level === 'warn'), 'silent, not a caught error');
  }
});

// ── the toggle ──────────────────────────────────────────────────────────────────

test('rearm: the seam is off by config and registers no session/event listener', () => {
  const { ctx, record } = makeCtx({ goal: { phase: 'active', revision: 1 } });
  plugin.apply(ctx, { rearm: { enabled: false }, soul: { enabled: false } });
  assert.equal(record.listeners.filter((l) => l.event === 'session/event').length, 0);
});
