import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import * as plugin from '../lib/index.js';

function makeFakeCtx() {
  const record = { mounted: [], listeners: [], sections: [], logs: [] };
  const makeLog = (level) => (...args) => record.logs.push({ level, text: args.map(String).join(' ') });
  const named = { info: makeLog('info'), warn: makeLog('warn'), debug: makeLog('debug'), error: makeLog('error') };
  const ctx = {
    logger: () => named,
    effect: (fn) => fn(),
    plugin: (module, config) => record.mounted.push({ module, config }),
    on(event, handler) {
      record.listeners.push({ event, handler });
      return () => {};
    },
    systemPrompt: {
      section(section) {
        record.sections.push(section);
        return () => {};
      },
      getSectionOrder: () => 0
    },
    reflect: { get: () => undefined }
  };
  return { ctx, record };
}

/** A temp checkout with the gate script that marks an umbrella, and an optional SOUL.md. */
function tempCheckout(soul) {
  const root = mkdtempSync(join(tmpdir(), 'dsh-opencharly-wiring-'));
  mkdirSync(join(root, '.claude/hooks'), { recursive: true });
  mkdirSync(join(root, 'sub/dir'), { recursive: true });
  writeFileSync(join(root, '.claude/hooks/pre-push-gate.sh'), 'exit 0\n');
  if (soul !== null) writeFileSync(join(root, 'SOUL.md'), soul);
  return root;
}

const prompt = (record, cwd) => record.sections[0].text({ session: { header: { cwd } } });

test('apply() mounts the hooks bridge on the package\'s own hooks file', () => {
  const { ctx, record } = makeFakeCtx();
  plugin.apply(ctx);
  assert.equal(record.mounted.length, 1);
  const { module, config } = record.mounted[0];
  assert.equal(module.name, 'hooks-claude-code');
  const hooks = JSON.parse(readFileSync(config.configPath, 'utf8')).hooks;
  // dsh names the tool `bash`, and the bridge matches it case-sensitively.
  assert.equal(hooks.PreToolUse[0].matcher, 'bash');
  for (const point of ['PreToolUse', 'SessionStart', 'Stop']) {
    for (const { command } of hooks[point][0].hooks) {
      assert.match(command, /^node "\$\{CLAUDE_PLUGIN_ROOT\}\/hooks\/run\.mjs" [a-z-]+\.sh$/);
    }
  }
  assert.ok(readFileSync(join(config.pluginRoot, 'hooks/run.mjs'), 'utf8').length > 0);
  assert.ok(record.listeners.some((l) => l.event === 'session/event'), 'the goal re-arm');
});

test('the SOUL comes from the checkout of the session the prompt is for', () => {
  const one = tempCheckout('one\n');
  const two = tempCheckout('two\n');
  const { ctx, record } = makeFakeCtx();
  plugin.apply(ctx);
  try {
    assert.equal(record.sections[0].interpolate, false);
    assert.equal(prompt(record, one), '## Who you are — SOUL.md\n\none\n');
    assert.equal(prompt(record, join(two, 'sub/dir')), '## Who you are — SOUL.md\n\ntwo\n');
    assert.equal(prompt(record, one), '## Who you are — SOUL.md\n\none\n');
    assert.equal(record.logs.filter((l) => /injecting/.test(l.text)).length, 2, 'once per SOUL.md');
  } finally {
    for (const root of [one, two]) rmSync(root, { recursive: true, force: true });
  }
});

test('a checkout without SOUL.md gets the visible warning', () => {
  const root = tempCheckout(null);
  const { ctx, record } = makeFakeCtx();
  plugin.apply(ctx);
  try {
    assert.match(prompt(record, root), /SOUL\.md is NOT present/);
    prompt(record, root);
    assert.equal(record.logs.filter((l) => l.level === 'warn' && /SOUL is ABSENT/.test(l.text)).length, 1);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('a session outside an umbrella checkout gets no SOUL', () => {
  const plain = mkdtempSync(join(tmpdir(), 'dsh-opencharly-plain-'));
  writeFileSync(join(plain, 'SOUL.md'), 'someone else\n');
  const { ctx, record } = makeFakeCtx();
  plugin.apply(ctx);
  try {
    assert.equal(prompt(record, plain), '');
    assert.equal(record.sections[0].text({}), '');
    prompt(record, plain);
    const notes = record.logs.filter((l) => /SOUL not injected/.test(l.text));
    assert.equal(notes.length, 1, 'the reason is logged once per directory');
    assert.ok(!record.logs.some((l) => /provider failed/.test(l.text)), 'the provider did not throw');
  } finally {
    rmSync(plain, { recursive: true, force: true });
  }
});

test('without the marker requirement any directory gives its SOUL, and no directory the warning', () => {
  const plain = mkdtempSync(join(tmpdir(), 'dsh-opencharly-nomarker-'));
  writeFileSync(join(plain, 'SOUL.md'), 'mine\n');
  const { ctx, record } = makeFakeCtx();
  plugin.apply(ctx, { soul: { requireUmbrellaMarker: false } });
  try {
    assert.equal(prompt(record, plain), '## Who you are — SOUL.md\n\nmine\n');
    assert.match(record.sections[0].text({}), /SOUL\.md is NOT present/);
  } finally {
    rmSync(plain, { recursive: true, force: true });
  }
});

test('the SOUL seam is off by config', () => {
  const { ctx, record } = makeFakeCtx();
  plugin.apply(ctx, { soul: { enabled: false } });
  assert.equal(record.sections.length, 0);
});

test('a broken session header never breaks prompt assembly', () => {
  const { ctx, record } = makeFakeCtx();
  plugin.apply(ctx);
  const session = { header: { get cwd() { throw new Error('poisoned'); } } };
  assert.equal(record.sections[0].text({ session }), '');
});
