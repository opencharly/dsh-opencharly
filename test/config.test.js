import test from 'node:test';
import assert from 'node:assert/strict';

import { DEFAULT_CONFIG, normalizeConfig } from '../lib/config.js';

test('normalizeConfig fills every default when config is absent', () => {
  assert.deepEqual(normalizeConfig(undefined), {
    soul: { ...DEFAULT_CONFIG.soul },
    rearm: { ...DEFAULT_CONFIG.rearm }
  });
});

test('normalizeConfig accepts null, arrays, scalars and empty objects', () => {
  for (const raw of [null, [], 7, 'nope', true, {}]) {
    assert.deepEqual(normalizeConfig(raw), normalizeConfig(undefined), `raw=${JSON.stringify(raw)}`);
  }
});

test('normalizeConfig keeps a well-formed override and defaults the rest', () => {
  const config = normalizeConfig({ soul: { order: -500, maxBytes: 1024 } });
  assert.equal(config.soul.order, -500);
  assert.equal(config.soul.maxBytes, 1024);
  assert.equal(config.soul.sectionName, DEFAULT_CONFIG.soul.sectionName);
});

test('normalizeConfig replaces a wrong-typed value with its default instead of throwing', () => {
  const config = normalizeConfig({ soul: { enabled: 0, path: [], order: 'first', maxBytes: 'lots' } });
  assert.deepEqual(config.soul, DEFAULT_CONFIG.soul);
});

test('normalizeConfig drops unknown keys, the hooks have no setting that turns a gate off', () => {
  const config = normalizeConfig({ gates: { enabled: false }, watch: { enabled: true } });
  assert.equal('gates' in config, false);
  assert.equal('watch' in config, false);
});

test('normalizeConfig never mutates the frozen defaults', () => {
  const before = JSON.stringify(DEFAULT_CONFIG);
  normalizeConfig({}).soul.enabled = false;
  assert.equal(JSON.stringify(DEFAULT_CONFIG), before);
  assert.equal(Object.isFrozen(DEFAULT_CONFIG), true);
});
