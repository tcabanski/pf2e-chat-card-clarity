import test from 'node:test';
import assert from 'node:assert/strict';
import { RequestQueue, isNewMessage, isDesignatedGM, setSessionKey, hasSessionKey } from '../scripts/runtime.js';

function deferred() {
  let resolve;
  const promise = new Promise(r => { resolve = r; });
  return { promise, resolve };
}

test('one shared hash request and bounded concurrency, including after failure', async () => {
  const queue = new RequestQueue(() => 2);
  const gates = Array.from({ length: 3 }, deferred);
  const calls = [];
  let active = 0;
  let peak = 0;
  const job = index => async () => {
    calls.push(index);
    peak = Math.max(peak, ++active);
    await gates[index].promise;
    active--;
    if (index === 1) throw new Error('synthetic failure');
    return index;
  };
  const first = queue.run('a', job(0));
  assert.equal(queue.run('a', () => assert.fail('duplicate task')), first);
  const failed = queue.run('b', job(1));
  const expectedFailure = assert.rejects(failed, /synthetic failure/);
  const third = queue.run('c', job(2));
  await Promise.resolve();
  assert.deepEqual(calls, [0, 1]);
  assert.equal(queue.busy, true);
  gates[1].resolve();
  await expectedFailure;
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(calls, [0, 1, 2]);
  gates[0].resolve();
  gates[2].resolve();
  assert.deepEqual(await Promise.all([first, third]), [0, 2]);
  assert.equal(await queue.run('b', () => 'retry'), 'retry');
  assert.equal(peak, 2);
  assert.equal(queue.busy, false);
});

test('freshness requires a post-ready, recent document timestamp (event gate is separate)', () => {
  const now = 1_000_000;
  assert.equal(isNewMessage({ timestamp: now }, now, now - 1000), true);
  assert.equal(isNewMessage({ timestamp: now - 1001 }, now, now - 1000), false);
  assert.equal(isNewMessage({ timestamp: now - 120001 }, now, 0), false);
  assert.equal(isNewMessage({ timestamp: now + 5001 }, now, 0), false);
  assert.equal(isNewMessage({ timestamp: String(now) }, now, 0), false);
  assert.equal(isNewMessage({}, now, 0), false);
});

test('GM designation is explicit and session key cannot be set by another user', () => {
  let gmId = '';
  globalThis.game = { user: { id: 'synthetic-gm', isGM: true }, settings: { get: () => gmId } };
  assert.equal(isDesignatedGM(), false);
  setSessionKey('synthetic-key');
  gmId = game.user.id;
  assert.equal(isDesignatedGM(), true);
  assert.equal(hasSessionKey(), false);
  setSessionKey('synthetic-key');
  assert.equal(hasSessionKey(), true);
  game.user.isGM = false;
  assert.equal(isDesignatedGM(), false);
  assert.equal(hasSessionKey(), false);
  setSessionKey('');
  game.user.isGM = true;
  assert.equal(hasSessionKey(), true);
  setSessionKey('');
  assert.equal(hasSessionKey(), false);
  delete globalThis.game;
});

test('Foundry settings and hooks register only on supported version, with opt-in defaults', async () => {
  const once = new Map(), on = new Map(), settings = new Map();
  let menu;
  globalThis.Hooks = { once: (name, cb) => once.set(name, cb), on: (name, cb) => on.set(name, cb) };
  globalThis.foundry = {
    applications: { api: { ApplicationV2: class {}, HandlebarsApplicationMixin: Base => Base } },
    data: { fields: { StringField: class { constructor(options) { this.options = options; } } } }
  };
  globalThis.game = {
    release: { generation: 14 }, system: { id: 'pf2e', version: '9.0.0' },
    settings: { register: (_, key, config) => settings.set(key, config), registerMenu: (_, key, config) => { menu = { key, config }; } }
  };
  try {
    await import('../scripts/main.js');
    once.get('init')();
    assert.equal(settings.size, 0);
    game.system.version = '8.7.2';
    once.get('init')();
    assert.equal(settings.get('gmId').scope, 'world');
    assert.equal(settings.get('gmId').default, '');
    const { choices } = settings.get('gmId').type.options;
    assert.deepEqual(choices(), { '': 'Disabled' });
    game.users = [{ id: 'gm', name: 'GM', isGM: true }, { id: 'player', name: 'Player', isGM: false }];
    assert.deepEqual(choices(), { '': 'Disabled', gm: 'GM' });
    game.users.push({ id: 'gm2', name: 'Second GM', isGM: true });
    assert.deepEqual(choices(), { '': 'Disabled', gm: 'GM', gm2: 'Second GM' });
    game.user = game.users[0];
    game.settings.get = () => 'gm';
    setSessionKey('synthetic-key');
    assert.equal(hasSessionKey(), true);
    settings.get('providerUrl').onChange('https://other.invalid/chat');
    assert.equal(hasSessionKey(), false);
    assert.equal(settings.get('autoRequest').default, false);
    assert.equal(settings.get('providerUrl').scope, 'client');
    assert.equal(settings.has('key'), false);
    assert.equal(menu.config.restricted, true);
    assert.equal(on.has('renderChatMessageHTML'), true);
    assert.equal(on.has('createChatMessage'), false);
    once.get('ready')();
    assert.equal(on.has('createChatMessage'), true);
  } finally {
    delete globalThis.game;
    delete globalThis.Hooks;
    delete globalThis.foundry;
  }
});
