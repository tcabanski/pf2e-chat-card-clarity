import test from 'node:test';
import assert from 'node:assert/strict';
import { ID, RequestQueue, isNewMessage, isDesignatedGM, processingGM, initSharing, startSharing, refreshSharing, saveProviderKey, hasProviderKey, testProviderConnection, processCompendium, clearCache, saveImport, summaryPrompt, summaryPromptOverride, canGenerate, localConfig } from '../scripts/runtime.js';

import { localReadiness, requireLocalReady } from '../scripts/jobs.js';

test('local cost cap requires both prices before starting paid work', () => {
  const context = { config: { url: 'https://example.invalid/v1/chat/completions', model: 'synthetic' },
    limits: { maxCost: 1, inputPrice: 1, outputPrice: 0 } };
  assert.deepEqual(localReadiness(context), { ready: false, providerReason: 'prices' });
  assert.throws(() => requireLocalReady(context), { providerReason: 'prices' });
  context.limits.outputPrice = 2;
  assert.deepEqual(localReadiness(context), { ready: true, providerReason: '' });
  context.limits.maxCost = context.limits.outputPrice = 0;
  assert.doesNotThrow(() => requireLocalReady(context));
});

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
  assert.equal(queue.has('a'), true);
  assert.equal(queue.has('c'), true, 'queued hash is already busy');
  assert.equal(queue.has('other'), false);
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
  assert.equal(queue.has('a'), false);
  assert.equal(queue.has('b'), false);
  assert.equal(queue.has('c'), false);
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

test('browser key persists for exact endpoint, world and GM independent of designation; blank keeps, clear removes', async t => {
  const url = 'https://example.invalid/v1/chat/completions';
  const other = 'http://localhost:1234/v1/chat/completions';
  const rows = new Map();
  const descriptor = Object.getOwnPropertyDescriptor(globalThis, 'localStorage');
  Object.defineProperty(globalThis, 'localStorage', { configurable: true, value: {
    getItem: key => rows.get(key) ?? null, setItem: (key, value) => rows.set(key, value), removeItem: key => rows.delete(key)
  } });
  t.after(() => descriptor ? Object.defineProperty(globalThis, 'localStorage', descriptor) : delete globalThis.localStorage);
  globalThis.game = { world: { id: 'world-a' }, user: { id: 'gm-a', isGM: true }, settings: { get: () => false } };
  t.after(() => { delete globalThis.game; });
  assert.equal(isDesignatedGM(), false);
  assert.equal(hasProviderKey(url), false);
  saveProviderKey(url, 'synthetic-key');
  assert.equal(hasProviderKey(url), true);
  assert.equal(rows.size, 1);
  assert.equal(ID, 'pf2e-chat-card-clarity');
  assert.ok([...rows.keys()][0].startsWith(`${ID}.apiKey.`));
  // Fresh module instance reads persisted browser storage, not a module variable.
  const reloaded = await import('../scripts/runtime.js?reload');
  assert.equal(reloaded.hasProviderKey(url), true);
  saveProviderKey(url, '');
  assert.equal(hasProviderKey(url), true);
  assert.equal(hasProviderKey(other), false);
  game.world.id = 'world-b';
  assert.equal(hasProviderKey(url), false);
  game.world.id = 'world-a';
  game.user.id = 'gm-b';
  assert.equal(hasProviderKey(url), false);
  saveProviderKey(other, 'synthetic-other-gm');
  game.user.id = 'gm-a';
  assert.equal(hasProviderKey(url), true);
  game.user.id = 'gm-b';
  assert.equal(hasProviderKey(other), true);
  saveProviderKey(other, '', true);
  game.user.id = 'gm-a';
  assert.equal(hasProviderKey(url), true);
  assert.equal(hasProviderKey(other), false);
  game.user.isGM = false;
  assert.equal(hasProviderKey(url), false);
  assert.throws(() => saveProviderKey(url, '', true), /Only GMs/);
  assert.throws(() => saveProviderKey(other, 'synthetic-new'), /Only GMs/);
  game.user.isGM = true;
  assert.equal(hasProviderKey(url), true);
  assert.throws(() => saveProviderKey('http://example.invalid/', 'synthetic-new'), /HTTPS/);
  assert.equal(hasProviderKey(url), true);
  saveProviderKey(other, 'synthetic-new');
  assert.equal(hasProviderKey(url), false);
  assert.equal(hasProviderKey(other), true);
  saveProviderKey(other, '', true);
  assert.equal(rows.size, 0);
  saveProviderKey(url, 'synthetic-key');
  saveProviderKey(other, '');
  assert.equal(rows.size, 0);
});

test('test connection uses current values, never sends a saved key to a different URL or changes storage', async t => {
  const url = 'https://example.invalid/v1/chat/completions';
  const other = 'http://localhost:1234/v1/chat/completions';
  const rows = new Map();
  const descriptor = Object.getOwnPropertyDescriptor(globalThis, 'localStorage');
  Object.defineProperty(globalThis, 'localStorage', { configurable: true, value: {
    getItem: key => rows.get(key) ?? null, setItem: (key, value) => rows.set(key, value), removeItem: key => rows.delete(key)
  } });
  t.after(() => descriptor ? Object.defineProperty(globalThis, 'localStorage', descriptor) : delete globalThis.localStorage);
  const settings = { processHere: false, debugLogging: true, providerUrl: url, model: 'synthetic', reasoningEffort: '' };
  globalThis.game = { world: { id: 'world' }, user: { id: 'gm', isGM: true, active: true }, settings: { get: (_, key) => settings[key] }, socket: { on() {}, emit() {} } };
  game.users = Object.assign([game.user], {
    get(id) { return this.find(user => user.id === id); },
    getDesignatedUser(predicate) { return this.filter(predicate).find(user => user.active && user.isGM); }
  });
  const nav = Object.getOwnPropertyDescriptor(globalThis, 'navigator');
  Object.defineProperty(globalThis, 'navigator', { configurable: true, value: { locks: { request: async (name, options, callback) => callback({ name }) } } });
  t.after(() => nav ? Object.defineProperty(globalThis, 'navigator', nav) : delete globalThis.navigator);
  globalThis.Hooks = { on() {}, once() {} };
  t.after(() => { delete globalThis.Hooks; });
  initSharing();
  startSharing();
  const elect = async expected => {
    refreshSharing();
    for (let i = 0; i < 100 && isDesignatedGM() !== expected; i++) await new Promise(resolve => setTimeout(resolve, 20));
    assert.equal(isDesignatedGM(), expected);
  };
  const debug = t.mock.method(console, 'debug', () => {});
  t.after(() => { delete globalThis.game; });
  const calls = [];
  let status = 200;
  t.mock.method(globalThis, 'fetch', async (endpoint, options) => {
    calls.push([endpoint, options.headers.Authorization, JSON.parse(options.body)]);
    return status === 200 ? Response.json({ choices: [{ message: { content: JSON.stringify({ sections: [{ id: 0, bullets: ['Movement: Once per turn.'] }] }) } }] }) : new Response('private detail', { status });
  });
  saveProviderKey(url, 'synthetic-key');
  const original = [...rows];
  await testProviderConnection(url, 'unsaved-model', '');
  settings.processHere = false;
  await elect(false);
  await testProviderConnection(other, 'local-model', '');
  await testProviderConnection(other, 'local-model', 'synthetic-new', false, 60, 'high');
  await testProviderConnection(url, 'unsaved-model', '', true);
  assert.deepEqual(calls.map(([endpoint, authorization]) => [endpoint, authorization]), [
    [url, 'Bearer synthetic-key'], [other, undefined], [other, 'Bearer synthetic-new'], [url, undefined]
  ]);
  assert.equal(calls[0][2].model, 'unsaved-model');
  assert.equal(Object.hasOwn(calls[0][2], 'reasoning_effort'), false);
  assert.equal(calls[2][2].reasoning_effort, 'high');
  assert.deepEqual(JSON.parse(calls[0][2].messages[1].content), { sections: [{ id: 0, kind: 'common', title: '', text: 'The target can move only once per turn.' }], context: [] });
  assert.deepEqual([...rows], original);
  status = 429;
  const timeout = t.mock.method(AbortSignal, 'timeout', () => new AbortController().signal);
  await assert.rejects(testProviderConnection(url, 'model', '', false, 999), /HTTP 429/);
  assert.equal(calls.length, 5);
  assert.equal(timeout.mock.calls[0].arguments[0], 180000);
  assert.equal(debug.mock.calls.length, 0, 'non-designated GM connection tests do not log');
  settings.processHere = true;
  await elect(true);
  assert.equal(processingGM(), game.user);
  status = 400;
  await assert.rejects(testProviderConnection(url, 'model', '', false, 60, 'max'), error => error.category === 'effort');
  assert.equal(debug.mock.calls.length, 1);
  assert.equal(debug.mock.calls[0].arguments[1].category, 'effort');
  assert.doesNotMatch(JSON.stringify(debug.mock.calls[0].arguments), /synthetic-key|private detail|example.invalid/);
  settings.processHere = false;
  await elect(false);
  await assert.rejects(processCompendium(), /elected processing GM/);
  await assert.rejects(clearCache(), /elected processing GM/);
  await assert.rejects(saveImport({ version: 4, entries: [] }), /elected processing GM/);
  Object.assign(settings, { processHere: true, model: '' });
  await elect(true);
  assert.equal(canGenerate(), false);
  await assert.rejects(processCompendium(), error => error.category === 'config');
  settings.backend = 'shared';
  assert.equal(canGenerate(), false, 'shared generation requires authenticated provider readiness');
  assert.throws(localConfig, error => error.category === 'config');
  settings.backend = 'local';
  Object.assign(settings, { processHere: true, model: 'synthetic' });
  await elect(true);
  game.user.isGM = false;
  await elect(false);
  const reads = t.mock.method(localStorage, 'getItem', () => assert.fail('player read a provider key'));
  const getSetting = game.settings.get;
  game.settings.get = (_, name) => {
    assert(['visibility', 'showSummaries', 'processHere'].includes(name), `player read processor setting ${name}`);
    return getSetting(_, name);
  };
  assert.equal(hasProviderKey(url), false);
  assert.equal(canGenerate(), false);
  assert.throws(localConfig, /Only GMs/);
  await assert.rejects(testProviderConnection(url, 'model', 'synthetic-new'), /Only GMs/);
  assert.equal(reads.mock.calls.length, 0);
  await assert.rejects(processCompendium(), /elected processing GM/);
  await assert.rejects(clearCache(), /elected processing GM/);
  await assert.rejects(saveImport({ version: 4, entries: [] }), /elected processing GM/);
  assert.equal(calls.length, 6);
  assert.equal(debug.mock.calls.length, 1, 'unauthorized actions do not log');
});

test('Foundry settings and hooks register only on supported version, with opt-in defaults', async () => {
  const once = new Map(), on = new Map(), settings = new Map(), menus = [];
  globalThis.Hooks = { once: (name, cb) => once.set(name, cb), on: (name, cb) => on.set(name, cb) };
  globalThis.foundry = {
    applications: { api: { ApplicationV2: class {}, HandlebarsApplicationMixin: Base => Base } },
    data: { fields: { StringField: class { constructor(options) { this.options = options; } } } }
  };
  globalThis.game = {
    release: { generation: 14 }, system: { id: 'pf2e', version: '9.0.0' },
    settings: { register: (_, key, config) => settings.set(key, config), registerMenu: (_, key, config) => menus.push({ key, ...config }) }
  };
  try {
    await import('../scripts/main.js');
    once.get('init')();
    assert.equal(settings.size, 0);
    game.system.version = '8.7.2';
    once.get('init')();
    assert.equal(settings.has('gmId'), false);
    for (const [name, scope, type, value] of [['processHere', 'client', Boolean, false], ['visibility', 'world', String, 'gm'], ['showSummaries', 'user', Boolean, true]]) {
      const config = settings.get(name);
      assert.equal(config.scope, scope);
      assert.equal(config.type, type);
      assert.equal(config.default, value);
      assert.equal(typeof config.onChange, 'function');
    }
    assert.deepEqual(Object.keys(settings.get('visibility').choices), ['gm', 'all']);
    game.user = { id: 'gm', name: 'GM', isGM: true, active: true };
    game.users = Object.assign([game.user], {
      get(id) { return this.find(user => user.id === id); },
      getDesignatedUser(predicate) { return this.filter(predicate).find(user => user.active && user.isGM); }
    });
    game.world = { id: 'world' };
    game.socket = { on() {}, emit() {} };
    game.settings.get = (_, name) => settings.get(name)?.default;
    assert.equal(on.has('renderSettingsConfig'), true);
    for (const name of ['summaryMode', 'prompt', 'color', 'opacity']) assert.equal(settings.has(name), false);
    assert.equal(settings.get('summaryPrompt').scope, 'client');
    assert.equal(settings.get('summaryPrompt').config, false);
    assert.equal(settings.get('summaryPrompt').default, '');
    assert.equal(settings.get('summaryPromptOverride').scope, 'client');
    assert.equal(settings.get('summaryPromptOverride').name, 'Summary prompt');
    assert.equal(settings.get('summaryPromptOverride').default, 'legacy');
    for (const [name, value] of [['requestTimeout', 60], ['retryOnce', true], ['debugLogging', false]]) {
      assert.equal(settings.get(name).default, value);
      assert.equal(settings.get(name).scope, 'client');
    }
    assert.equal(settings.get('autoRequest').default, false);
    assert.equal(settings.get('autoRequest').scope, 'world');
    assert.equal(settings.get('providerUrl').scope, 'client');
    assert.equal(settings.get('model').scope, 'client');
    assert.equal(settings.get('reasoningEffort').scope, 'client');
    assert.equal(settings.get('reasoningEffort').default, '');
    assert.deepEqual(Object.keys(settings.get('reasoningEffort').choices), ['', 'low', 'medium', 'high', 'xhigh', 'max']);
    assert.equal(settings.get('reasoningEffort').type, String);
    assert.equal(settings.has('key'), false);
    assert.deepEqual(menus.map(({ key, label, restricted }) => [key, label, restricted]).sort(), [
      ['cache', 'Open Spell Cache', true], ['limits', 'Configure Processing Limits', true], ['provider', 'Configure AI Provider', true]
    ]);
    assert.equal(menus.find(menu => menu.key === 'cache').type, (await import('../scripts/menu.js')).CacheMenu);
    for (const key of ['backend', 'serviceUrl', 'providerUrl', 'model', 'reasoningEffort', 'summaryPromptOverride', 'requestTimeout', 'retryOnce', 'concurrency', 'rpm', 'maxTokens', 'maxCost', 'inputPrice', 'outputPrice', 'maxMinutes']) {
      assert.equal(settings.get(key).config, false, key);
    }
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


test('legacy prompt classification and explicit snapshots across versions', t => {
  const settings = { summaryPromptOverride: 'legacy' };
  globalThis.game = { settings: { get: (_, key) => settings[key] } };
  t.after(() => { delete globalThis.game; });
  const defaults = ['new default', 'next default'];
  const legacy = [undefined, '', ' \n ',
    `Write a PF2e GM combat reference card in terse stat-block fragments, not full sentences. Completeness and accuracy first, scanability second, brevity third. Use plain mechanical labels (Damage, Chain, Limits, Ends), semicolons, ft., Fort, Ref, Will and compact heightening notation (+1d12). Combine related facts; omit flavor and decorative ability names. Never repeat section.title or other headers already shown, including Heightened (+1); give only the mechanics under them. Separate save outcomes, restrictions, triggers, termination and heightening. Keep ALL traits and every mechanical exception with the effect it qualifies. Before returning, check every source section for missing mechanics.`,
    `Write a PF2e GM combat reference card in terse stat-block fragments, not full sentences. Completeness and accuracy first, scanability second, brevity third. Use plain mechanical labels (Damage, Chain, Limits, Ends), semicolons, ft., Fort, Ref, Will and compact heightening notation (+1d12). Combine related facts; omit flavor and decorative ability names. Never invent a Form: label for choice descriptions. Never repeat section.title or other headers already shown, including Heightened (+1); give only the mechanics under them. Separate save outcomes, restrictions, triggers, termination and heightening. Keep ALL traits and every mechanical exception with the effect it qualifies. Before returning, check every source section for missing mechanics.`,
  ];
  for (const old of legacy) {
    settings.summaryPrompt = old;
    assert.equal(summaryPromptOverride(), '');
    for (const current of defaults) assert.equal(summaryPrompt(current), current);
  }
  for (const custom of ['legacy', 'Custom style\nWith punctuation: "yes".', defaults[0], legacy.at(-1) + ' ']) {
    settings.summaryPrompt = custom;
    assert.equal(summaryPromptOverride(), custom);
    for (const current of defaults) assert.equal(summaryPrompt(current), custom);
  }
  settings.summaryPromptOverride = JSON.stringify(legacy.at(-1));
  for (const current of defaults) assert.equal(summaryPrompt(current), legacy.at(-1));
  settings.summaryPromptOverride = '';
  for (const current of defaults) assert.equal(summaryPrompt(current), current);
});
