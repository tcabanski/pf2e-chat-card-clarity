import assert from 'node:assert/strict';
import test from 'node:test';
import { createSharing } from '../scripts/sharing.js';

const summary = { sections: [{ id: 0, bullets: ['Move 10 feet.'] }] };
const hash = 's3:0123456789abcdef';
const spell = () => ({ id: 'cast', visible: true, isContentVisible: true, isRoll: false, blind: false,
  whisper: [], content: '<p>Move 10 feet.</p>', flavor: '', item: { type: 'spell', system: { description: { value: '<p>Move 10 feet.</p>' } } } });
const flush = () => new Promise(resolve => setImmediate(resolve));

function world() {
  Object.defineProperty(globalThis, 'navigator', { configurable: true, value: {} });
  const clients = new Map(), users = new Map(), calls = [];
  const add = (id, role, options = {}) => {
    const user = { id, role, isGM: role >= 3, active: true };
    users.set(id, user);
    const handlers = {}, hooks = {}, messages = new Map([['cast', spell()]]), painted = [], changes = [], revoked = [];
    const state = { user, handlers, hooks, messages, painted, changes, revoked, enabled: true, visibility: 'all', hash, lookups: 0, ...options };
    // Each browser has its own User documents and query method, bound to its authenticated sender.
    const view = peer => peer && { ...peer, query: async (name, data, opts) => {
      assert.equal(opts.timeout, 3000);
      calls.push({ from: id, to: peer.id, name, data: structuredClone(data) });
      if (!peer.active || clients.get(peer.id)?.timeout) throw new Error('unreachable');
      const handler = clients.get(peer.id)?.handlers[name];
      if (!handler) throw new Error('unregistered');
      return structuredClone(await handler(structuredClone(data), { user }));
    } };
    const collection = {
      get: id => view(users.get(id)), filter: fn => [...users.values()].map(view).filter(fn),
      getDesignatedUser: fn => collection.filter(fn).sort((a, b) => b.role - a.role || a.id.localeCompare(b.id))[0]
    };
    state.game = globalThis.game = { user, users: collection, messages, world: { id: 'synthetic' }, settings: { get: () => state.visibility } };
    globalThis.CONFIG = { queries: handlers };
    globalThis.Hooks = { on: (name, fn) => (hooks[name] ??= []).push(fn) };
    state.sharing = createSharing({
      eligible: () => state.enabled,
      changed: () => changes.push(state.sharing.processor()?.id ?? null),
      lookup: async id => { state.lookups++; return messages.has(id) ? { sourceHash: state.hash, summary: state.summary ?? summary } : null; },
      revoked: id => revoked.push(id),
      receive: async (id, result) => {
        if (!state.enabled || !messages.has(id)) return null;
        if (result && result.sourceHash === state.hash) painted.push(result);
        return state.hash;
      }
    });
    // Init precedes availability of game.user.
    delete state.game.user;
    state.sharing.init();
    state.game.user = user;
    state.start = () => { globalThis.game = state.game; globalThis.Hooks = { on: (name, fn) => (hooks[name] ??= []).push(fn) }; state.sharing.start(); };
    state.call = (name, ...args) => { for (const fn of hooks[name] ?? []) fn(...args); };
    clients.set(id, state);
    return state;
  };
  function connect(state, active) {
    state.user.active = active;
    for (const client of clients.values()) client.call('userConnected', state.user, active);
  }
  return { add, connect, calls };
}

const elected = client => client.sharing.processor()?.id ?? null;

test('two active GMs elect once, fail over and re-elect when higher GM rejoins', async () => {
  const w = world(), a = w.add('a', 4), b = w.add('b', 3);
  a.start(); b.start();
  assert.equal(elected(a), null); assert.equal(elected(b), null);
  await flush();
  assert.equal(elected(a), 'a'); assert.equal(elected(b), 'a');
  w.connect(a, false);
  assert.equal(elected(a), null);
  await flush(); assert.equal(elected(b), 'b');
  w.connect(a, true);
  assert.equal(elected(b), null);
  await flush(); assert.equal(elected(a), 'a'); assert.equal(elected(b), 'a');
  a.enabled = false; a.sharing.refresh();
  assert.notEqual(elected(a), 'a');
  await flush(); assert.equal(elected(b), 'b');
  assert.ok(a.changes.includes(null));
});

test('unknown active GM blocks election; late GM start resolves readiness without polling', async () => {
  const w = world(), a = w.add('a', 4), b = w.add('b', 4, { timeout: true });
  a.start(); await flush(); assert.equal(elected(a), null);
  b.timeout = false; b.start(); await flush();
  assert.equal(elected(a), 'a'); assert.equal(elected(b), 'a');
  const count = w.calls.length; await flush(); assert.equal(w.calls.length, count);
  assert.ok(w.calls.every(call => !JSON.stringify(call.data).includes(hash)));
});

test('targeted live delivery probes viewers, verifies cached source and includes other GMs', async () => {
  const w = world(), gm = w.add('gm', 4), other = w.add('other', 3), player = w.add('p', 1), mismatch = w.add('m', 1, { hash: 'different' }), optedOut = w.add('off', 1, { enabled: false });
  for (const c of [gm, other, player, mismatch, optedOut]) c.start();
  await flush();
  gm.sharing.publish('cast', hash, summary); await flush();
  assert.deepEqual(player.painted, [{ sourceHash: hash, summary }]);
  assert.deepEqual(other.painted, player.painted);
  assert.equal(mismatch.painted.length, 0); assert.equal(optedOut.painted.length, 0);
  assert.equal(gm.lookups, 1);
  assert.ok(!w.calls.some(call => call.from === 'p'));
  gm.hash = 'new'; gm.sharing.publish('cast', hash, summary); await flush();
  assert.equal(player.painted.length, 1);
});

test('access invalidation names no spell and only notifies previous recipients', async () => {
  const w = world(), gm = w.add('gm', 4), p = w.add('p', 1), mismatch = w.add('m', 1, { hash: 'different' });
  for (const c of [gm, p, mismatch]) c.start();
  await flush();
  await p.sharing.request('cast', hash);
  gm.sharing.invalidate();
  await flush();
  assert.deepEqual(p.revoked, ['gm']);
  assert.deepEqual(mismatch.revoked, []);
  assert.deepEqual(w.calls.filter(call => call.data.op === 'invalidate').map(call => [call.to, call.data]), [['p', { op: 'invalidate' }]]);
});

test('ritual metadata blocks history lookup and live sharing even with a matching hash', async () => {
  const w = world(), gm = w.add('gm', 4), p = w.add('p', 1);
  gm.start(); p.start(); await flush();
  const item = gm.messages.get('cast').item;
  item.isRitual = true;
  await p.sharing.request('cast', hash);
  gm.sharing.publish('cast', hash, summary); await flush();
  assert.equal(gm.lookups, 0);
  assert.deepEqual(p.painted, []);
  item.isRitual = false;
  p.messages.get('cast').item.system.ritual = {};
  await p.sharing.request('cast', hash);
  gm.sharing.publish('cast', hash, summary); await flush();
  assert.deepEqual(p.painted, []);
});

test('public-only player sharing, authorized GM whispers, and blind denial', async () => {
  const w = world(), gm = w.add('gm', 4), other = w.add('other', 3), unlisted = w.add('unlisted', 3), p = w.add('p', 1);
  for (const c of [gm, other, unlisted, p]) c.start();
  await flush();
  for (const markup of ['<section class="secret">Hidden</section>', '<p data-visibility="gm">Hidden</p>', '<span class="gm-only">Hidden</span>', '<p hidden>Hidden</p>', '<p class="redacted">Hidden</p>', '<p style="display:none">Hidden</p>', '<p title=">" class="secret">Hidden</p>', '<p class="&#115;ecret">Hidden</p>']) {
    gm.messages.get('cast').item.system.description.value = markup;
    gm.sharing.publish('cast', hash, summary); await flush();
  }
  assert.equal(p.painted.length, 0);
  assert.ok(!w.calls.some(call => call.to === 'p'));
  for (const c of [gm, other, unlisted, p]) {
    c.messages.get('cast').whisper = ['other', 'p'];
    c.messages.get('cast').author = gm.user;
  }
  gm.messages.get('cast').item.system.description.value = '<p>Public</p>';
  const before = other.painted.length, excluded = unlisted.painted.length;
  gm.sharing.publish('cast', hash, summary); await flush();
  assert.equal(other.painted.length, before + 1); assert.equal(unlisted.painted.length, excluded);
  gm.messages.get('cast').blind = true;
  gm.sharing.publish('cast', hash, summary); await flush();
  assert.equal(other.painted.length, before + 1); assert.equal(p.painted.length, 0);
});

test('player cannot forge pushes or request invisible, restricted or mismatched message', async () => {
  const w = world(), gm = w.add('gm', 4), p = w.add('p', 1);
  gm.start(); p.start(); await flush();
  gm.sharing.publish('cast', hash, summary); await flush();
  const push = w.calls.find(call => call.to === 'p' && JSON.stringify(call.data).includes('sections'));
  assert.ok(push);
  await gm.handlers[push.name]({ ...push.data, user: gm.user.id }, { user: p.user });
  assert.equal(gm.painted.length, 0);
  p.messages.get('cast').isContentVisible = false;
  await p.sharing.request('cast', hash); assert.equal(p.painted.length, 1);
  p.messages.get('cast').isContentVisible = true;
  gm.visibility = 'gm';
  await p.sharing.request('cast', hash); assert.equal(p.painted.length, 1);
  gm.visibility = 'all'; gm.hash = 'changed';
  await p.sharing.request('cast', hash); assert.equal(p.painted.length, 1);
});

test('late join fetches only current cached summary, deduplicates concurrent history requests', async () => {
  const w = world(), gm = w.add('gm', 4), other = w.add('other', 3);
  gm.start(); other.start(); await flush();
  const p = w.add('p', 1); p.start();
  await Promise.all([p.sharing.request('cast', hash), p.sharing.request('cast', hash)]);
  assert.deepEqual(p.painted, [{ sourceHash: hash, summary }]);
  assert.equal(gm.lookups, 1); assert.equal(other.lookups, 0);
  p.enabled = false; await p.sharing.request('cast', hash); assert.equal(gm.lookups, 1);
  p.enabled = true; await p.sharing.request('cast', hash); assert.equal(p.painted.length, 2);
});

test('delivery rechecks rights after probe and rejects unstructured or stale results', async () => {
  const w = world(), gm = w.add('gm', 4), p = w.add('p', 1);
  gm.start(); p.start(); await flush();
  const name = Object.keys(p.handlers)[0], original = p.handlers[name];
  p.handlers[name] = async (data, context) => {
    const answer = await original(data, context);
    if (data.op === 'probe') gm.messages.get('cast').blind = true;
    return answer;
  };
  gm.sharing.publish('cast', hash, summary); await flush();
  assert.equal(p.painted.length, 0); assert.equal(gm.lookups, 0);
  gm.messages.get('cast').blind = false; p.handlers[name] = original;
  gm.summary = { sections: [{ id: 0, bullets: ['<b>Bad</b>'] }] };
  gm.sharing.publish('cast', hash, summary); await flush();
  assert.equal(p.painted.length, 0);
  await p.sharing.request('cast', hash); assert.equal(p.painted.length, 0);
  await original({ op: 'push', id: 'cast', sourceHash: 'old', summary }, { user: gm.user });
  assert.equal(p.painted.length, 0);
});

test('role changes and local eligibility loss revoke processing synchronously', async () => {
  const w = world(), a = w.add('a', 4), b = w.add('b', 3);
  a.start(); b.start(); await flush();
  a.user.role = 1; a.user.isGM = false;
  assert.equal(elected(a), null);
  for (const c of [a, b]) c.call('updateUser', a.user, { role: 1 });
  await flush(); assert.equal(elected(b), 'b');
  b.enabled = false; assert.equal(elected(b), null);
});

test('lease serializes same-GM tabs and releases on disconnect', async () => {
  const w = world(), a = w.add('gm', 4);
  let held = false, wait = Promise.resolve();
  globalThis.navigator.locks = { request: (_name, { signal }, task) => {
    const next = wait.then(async () => {
      if (signal.aborted) return;
      assert.equal(held, false); held = true;
      try { await task(); } finally { held = false; }
    });
    wait = next; return next;
  } };
  a.start(); await flush(); assert.equal(elected(a), 'gm');
  const b = w.add('gm', 4); b.start(); await flush();
  assert.equal(elected(b), null); assert.equal(elected(a), 'gm');
  a.user.active = false; a.call('userConnected', a.user, false);
  await flush(); assert.equal(elected(a), null); assert.equal(elected(b), 'gm');
  w.connect(b, false); await flush(); assert.equal(held, false);
});

const publicDescription = '<p>Move 10 feet &amp; then <a class="content-link" data-uuid="Compendium.pf2e.spells.Item.example" title="A &quot;link&quot;"><i class="fas fa-book" aria-hidden="true"></i>Stride</a>.</p>';
const controls = '<div class="card-buttons"><button data-action="spellSave" data-owner-title="Owner &quot;only&quot;" data-visibility="owner" style="display:none" role="button"><i aria-hidden="true" class="fas fa-dice"></i>Save</button></div>';
const card = (description = publicDescription, attrs = '', sectionAttrs = '') => `<div class="pf2e chat-card item-card" data-cast-rank="2" ${attrs}><section class="card-content" ${sectionAttrs}>${description}</section>${controls}</div>`;

async function checkSharing(cases) {
  const w = world(), gm = w.add('gm', 4), p = w.add('p', 1);
  gm.start(); p.start(); await flush();
  for (const [changes, allowed] of cases) {
    for (const client of [gm, p]) client.messages.set('cast', Object.assign(spell(), changes));
    const before = p.painted.length, calls = w.calls.length;
    gm.sharing.publish('cast', hash, summary); await flush();
    assert.equal(p.painted.length - before, Number(allowed), JSON.stringify(changes));
    if (!allowed) assert.ok(!w.calls.slice(calls).some(call => call.to === 'p'));
    else assert.deepEqual(p.painted.at(-1), { sourceHash: hash, summary });
  }
}

const rawDescription = value => ({ item: { type: 'spell', system: { description: { value } } } });
const restrictedMarkup = [
  '<section class="secret-homebrew">Secret rules</section>', '<section class="owner">Owner rules</section>',
  '<p class="gm-only">GM rules</p>', '<p hidden>Hidden rules</p>', '<p data-visibility="owner">Owner rules</p>',
  '<p data-gm="true">GM rules</p>', '<p style="visibility:hidden">Hidden rules</p>', '<p aria-hidden="true">Hidden rules</p>',
  '<p class="redacted">Redacted rules</p>', '<p class="invisible">Invisible rules</p>', '<p class="private">Private rules</p>',
  '<p data-owner-title="Private">Owner rules</p>', '<p class="concealed">Rules</p>', '<p class="masked">Rules</p>',
  '<p class="not-for-players">Rules</p>', '<p inert>Rules</p>'
];

test('without a DOM, restricted raw spell, flavor and message markup fail closed', async () => {
  await checkSharing([
    ...restrictedMarkup.flatMap(html => [[rawDescription(html), false], [{ flavor: html }, false], [{ content: html }, false]]),
    [{ content: card() }, false], [{ content: '<p class="secret&#45;homebrew">Hidden</p>' }, false],
    [{ content: '<p hidden="true>Hidden</p>' }, false], [{}, true]
  ]);
});

test('role decisions survive shared history, malformed roles stay private', async () => {
  const w = world(), gm = w.add('gm', 4), player = w.add('p', 1);
  gm.start(); player.start(); await flush();
  gm.summary = { sections: [{ id: 0, role: 'mechanics', bullets: ['Move 10 ft.'] }] };
  await player.sharing.request('cast', hash);
  assert.deepEqual(player.painted, [{ sourceHash: hash, summary: gm.summary }]);
  gm.summary.sections[0].role = 'unknown';
  await player.sharing.request('cast', hash);
  assert.equal(player.painted.length, 1);
});
