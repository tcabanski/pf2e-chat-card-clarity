import assert from 'node:assert/strict';
import test from 'node:test';
import { effectiveSummaryPrompt } from '../scripts/summary.js';
import { SpellCache } from '../scripts/storage.js';
import { requestSummary, validateProviderConfig, ProviderAuthError, ProviderError, safeReason, timeoutSeconds, REASONING_EFFORTS } from '../scripts/provider.js';

const sections = [
  { id: 0, kind: 'common', title: '', text: 'Use {{0}}.' },
  { id: 1, kind: 'outcome', title: 'Failure', text: 'Use {{1}}.' },
];
const content = { sections, context: [{ id: '{{0}}', type: 'UUID', label: 'Force Barrage' }, { id: '{{1}}', type: 'UUID', label: 'Shield' }], tokens: ['private-token'], hash: 'private-hash', text: 'private-source' };
const value = { sections: [{ id: 0, bullets: ['Use {{0}}.'] }, { id: 1, bullets: ['Use {{1}}.'] }] };
const wire = { sections: [{ id: 0, bullets: ['Use [LINK_0_FORCE_BARRAGE].'] }, { id: 1, bullets: ['Use [LINK_1_SHIELD].'] }] };
const swapped = { sections: [{ id: 0, bullets: ['Both {{0}} {{1}}.'] }, { id: 1, bullets: ['Failure.'] }] };
const hash = n => `s3:${n.toString(16).padStart(16, '0')}`;
const config = { url: 'https://example.invalid/v1/chat/completions', model: 'synthetic', key: 'synthetic-secret', summaryPrompt: 'Use short bullets.' };
const response = (content, finish_reason = 'stop') => Response.json({ choices: [{ message: { content }, finish_reason }] });

// ponytail: asynchronous in-memory IDB subset for exercising the cache API without a browser.
// Replace with browser integration coverage when running against Foundry is available.
function memoryIDB() {
  const rows = new Map();
  return {
    open(name, version) {
      assert.equal(name, 'pf2e-chat-card-clarity');
      assert.equal(version, 1);
      const request = { result: {
        createObjectStore(name) { assert.equal(name, 'summaries'); }, close() {},
        transaction() {
          const tx = { objectStore: () => store };
          let pending = 0;
          const operation = action => {
            pending++;
            const req = {};
            queueMicrotask(() => {
              req.result = structuredClone(action());
              req.onsuccess?.();
              if (--pending === 0) tx.oncomplete?.();
            });
            return req;
          };
          const store = {
            get: key => operation(() => rows.get(key)),
            put: row => operation(() => rows.set(row.hash, structuredClone(row)).size),
            getAll: () => operation(() => Array.from(rows.values())),
            count: () => operation(() => rows.size),
            clear: () => operation(() => rows.clear()),
            delete: key => operation(() => rows.delete(key)),
          };
          return tx;
        },
      } };
      queueMicrotask(() => { request.onupgradeneeded?.(); request.onsuccess?.(); });
      return request;
    },
  };
}

test('cache is lazy, persistent, minimal, source-bound and merges imports atomically', async t => {
  const lazy = new SpellCache(); // No indexedDB access at construction.
  const original = globalThis.indexedDB;
  globalThis.indexedDB = memoryIDB();
  t.after(() => { if (original === undefined) delete globalThis.indexedDB; else globalThis.indexedDB = original; });
  assert.equal(await lazy.get(hash(1), sections), null);
  const initial = lazy.inventoryRevision;
  await lazy.put(hash(1), sections, value);
  assert.ok(lazy.inventoryRevision > initial);
  assert.deepEqual(await new SpellCache().get(hash(1), sections), value);
  assert.equal(await lazy.get(hash(1), [sections[0]]), null);
  assert.equal(await lazy.get(hash(1)), null);
  await assert.rejects(lazy.put(hash(1), sections, swapped));
  await assert.rejects(lazy.put(hash(1), undefined, value));
  assert.deepEqual(await lazy.get(hash(1), sections), value);
  const exported = { version: 4, entries: [{ hash: hash(1), summary: value }] };
  assert.deepEqual(await lazy.exportData(), exported);
  for (const version of [1, 2]) await assert.rejects(lazy.importData({ ...exported, version }));
  for (const invalid of [
    { hash: 'invalid', summary: value }, { hash: hash(4) + '\n', summary: value },
    { hash: hash(4).replace('s3:', 's1:'), summary: value },
    { hash: hash(4), clauses: [] }, { hash: hash(4), summary: value, text: content.text },
    { hash: hash(3), summary: value }, { hash: hash(4), summary: [] },
    ...[[' '], ['> Orphan'], ['<img>'], ['{{1}}'], ['x'.repeat(128 * 1024 + 1)], [1], Array(1)].map(bullets => ({ hash: hash(4), summary: { sections: [{ id: 0, bullets }] } })),
    { hash: hash(4), summary: { sections: [{ id: 1, bullets: ['Rule.'] }] } },
  ]) await assert.rejects(lazy.importData({ version: 3, entries: [{ hash: hash(3), summary: value }, invalid] }));
  assert.equal(await lazy.count(), 1);
  assert.equal(await lazy.importData({ version: 3, entries: [
    { hash: hash(1), summary: swapped }, { hash: hash(3), summary: swapped },
  ] }), 1);
  assert.deepEqual(await lazy.get(hash(1), sections), value);
  assert.equal(await lazy.get(hash(3), sections), null, 'imported section mismatch rejected on use');
  await lazy.clear();
  assert.equal(await lazy.count(), 0);
  assert.equal(await lazy.importData(exported), 1);
  assert.deepEqual(await lazy.get(hash(1), sections), value);
});

test('committed local writes and cross-tab notifications advance inventory, not reads or no-op imports', async t => {
  const peers = [];
  const originalIDB = globalThis.indexedDB, originalChannel = globalThis.BroadcastChannel;
  globalThis.indexedDB = memoryIDB();
  globalThis.BroadcastChannel = class {
    constructor() { peers.push(this); }
    postMessage() { for (const peer of peers) if (peer !== this) peer.onmessage(); }
  };
  t.after(() => { globalThis.indexedDB = originalIDB; globalThis.BroadcastChannel = originalChannel; });
  const first = new SpellCache(), second = new SpellCache();
  await second.count();
  await first.put(hash(1), sections, value);
  assert.ok(first.inventoryRevision > 0 && second.inventoryRevision > 0);
  const revision = second.inventoryRevision;
  assert.equal(await first.importData(await first.exportData()), 0);
  assert.equal(second.inventoryRevision, revision);
  await first.clear();
  assert.ok(second.inventoryRevision > revision);
});

test('v3 migration validates matching source, preserves unmatched backups, and prefers v4', async t => {
  const original = globalThis.indexedDB;
  globalThis.indexedDB = memoryIDB();
  t.after(() => { if (original === undefined) delete globalThis.indexedDB; else globalThis.indexedDB = original; });
  const cache = new SpellCache();
  const modern = n => `s4:${n.toString(16).padStart(64, '0')}`;
  const entries = [{ hash: hash(1), summary: value }, { hash: hash(2), summary: swapped }, { hash: hash(3), summary: value }];
  assert.equal(await cache.importData({ version: 3, entries }), 3);
  assert.equal(await cache.get(modern(2), sections, hash(2)), null);
  assert.equal(await cache.get(modern(1), sections, hash(99)), null);
  assert.equal(await cache.get(modern(1), sections, modern(2)), null);
  assert.deepEqual(await cache.get(modern(1), sections, hash(1)), value);
  assert.deepEqual(await cache.get(modern(1), sections), value);
  assert.equal(await cache.get(hash(1), sections), null);
  await cache.put(modern(4), sections, { original: true });
  assert.deepEqual(await cache.get(modern(4), sections, hash(3)), { original: true });
  const backup = await cache.exportData();
  assert.equal(backup.version, 4);
  assert.deepEqual(new Set(backup.entries.map(entry => entry.hash)), new Set([modern(1), modern(4), hash(2), hash(3)]));
  await cache.clear();
  assert.equal(await cache.importData(backup), 4);
  assert.equal(await cache.importData(backup), 0);
  assert.deepEqual(await cache.get(modern(3), sections, hash(3)), value);
  assert.equal(await cache.get(modern(2), sections, hash(2)), null);
  for (const invalid of [
    { version: 3, entries: [{ hash: modern(9), summary: value }] },
    { version: 4, entries: [{ hash: modern(9), summary: value }, { hash: modern(9), summary: value }] },
    { version: 4, entries: [{ hash: 's4:' + 'A'.repeat(64), summary: value }] },
    { version: 4, entries: [{ hash: modern(9), summary: value, extra: 1 }] },
  ]) await assert.rejects(cache.importData(invalid));
  assert.equal(await cache.count(), 4);
});

test('provider usage is reported only for valid token counts, including unsuccessful model replies', async t => {
  let usage, finish = 'stop';
  const calls = [];
  t.mock.method(globalThis, 'fetch', async () => Response.json({ usage, choices: [{ message: { content: JSON.stringify(wire) }, finish_reason: finish }] }));
  const settings = { ...config, onUsage: counts => calls.push(counts) };
  for (usage of [undefined, {}, { prompt_tokens: 2 }, { prompt_tokens: -1, completion_tokens: 1 }, { prompt_tokens: 2, completion_tokens: '3' }]) {
    assert.deepEqual(await requestSummary(content, settings), value);
  }
  assert.deepEqual(calls, []);
  usage = { prompt_tokens: 0, completion_tokens: 8, total_tokens: 8 };
  assert.deepEqual(await requestSummary(content, settings), value);
  finish = 'length';
  await assert.rejects(requestSummary(content, settings), error => error.category === 'incomplete');
  assert.deepEqual(calls, [{ inputTokens: 0, outputTokens: 8 }, { inputTokens: 0, outputTokens: 8 }]);
});

test('provider config accepts only safe endpoints and does not expose invalid values', () => {
  for (const url of ['https://example.invalid/v1/chat/completions', 'http://localhost:8080/chat', 'http://127.2.3.4/chat', 'http://[::1]:8080/chat']) {
    assert.equal(validateProviderConfig({ ...config, url }).url, url);
  }
  for (const url of ['http://example.invalid', 'http://localhost.example.invalid', 'http://192.168.1.1', 'https://user:secret@example.invalid', 'file:///secret', 'not a url', 'https://example.invalid/#secret']) {
    assert.throws(() => validateProviderConfig({ ...config, url }), error => !error.message.includes('secret') && !error.message.includes(url));
  }
  assert.throws(() => validateProviderConfig({ ...config, key: 'secret\n' }), /valid provider API key/);
  assert.throws(() => validateProviderConfig({ ...config, model: ' ' }), /provider model/);
  assert.throws(() => validateProviderConfig({ ...config, summaryPrompt: 42 }), /prompt/);
});

test('provider omits default effort and passes every supported explicit effort', async t => {
  assert.deepEqual(REASONING_EFFORTS, ['low', 'medium', 'high', 'xhigh', 'max']);
  const fetch = t.mock.method(globalThis, 'fetch', async () => response(JSON.stringify(wire)));
  for (const reasoningEffort of [undefined, '', ...REASONING_EFFORTS]) {
    const settings = { ...config, reasoningEffort };
    assert.equal(validateProviderConfig(settings).reasoningEffort || '', reasoningEffort || '');
    assert.deepEqual(await requestSummary(content, settings), value);
    const body = JSON.parse(fetch.mock.calls.at(-1).arguments[1].body);
    assert.equal(Object.hasOwn(body, 'reasoning_effort'), Boolean(reasoningEffort));
    assert.equal(body.reasoning_effort, reasoningEffort || undefined);
    assert.doesNotMatch(JSON.stringify(body), /synthetic-secret|private-token|private-hash|private-source|https:\/\//);
  }
});

test('invalid reasoning effort is rejected before fetch without revealing its value', async t => {
  const fetch = t.mock.method(globalThis, 'fetch', () => { throw new Error('Must not fetch'); });
  for (const reasoningEffort of ['synthetic-secret', 'LOW', ' low ', ' ', null, 1, {}, ['low']]) {
    const settings = { ...config, reasoningEffort };
    assert.throws(() => validateProviderConfig(settings), error => /effort/i.test(error.message) && !error.message.includes('synthetic-secret'));
    await assert.rejects(requestSummary(content, settings), error => error instanceof ProviderError && !error.retryable && !error.message.includes('synthetic-secret'));
  }
  assert.equal(fetch.mock.callCount(), 0);
});

test('explicit effort rejection is safe, actionable and never retryable', async t => {
  let status;
  const fetch = t.mock.method(globalThis, 'fetch', async () => new Response('synthetic-secret hidden-server-detail', { status, headers: { 'Retry-After': '3' } }));
  const debug = t.mock.method(console, 'debug', () => {});
  for (status of [400, 422]) {
    await assert.rejects(requestSummary(content, { ...config, reasoningEffort: 'max', debugLogging: true }), error => {
      assert.ok(error instanceof ProviderError);
      assert.equal(error.category, 'effort');
      assert.equal(error.status, status);
      assert.equal(error.retryable, false);
      assert.match(safeReason(error), /may not support/i);
      assert.match(safeReason(error), /Provider default/);
      assert.doesNotMatch(error.message + safeReason(error), /synthetic-secret|hidden-server-detail/);
      return true;
    });
    assert.equal(JSON.parse(fetch.mock.calls.at(-1).arguments[1].body).reasoning_effort, 'max');
    assert.deepEqual(Object.keys(debug.mock.calls.at(-1).arguments[1]), ['category', 'status', 'attempt', 'elapsedMs']);
    assert.equal(debug.mock.calls.at(-1).arguments[1].category, 'effort');
    await assert.rejects(requestSummary(content, config), error => error.category === 'http' && !error.retryable);
  }
  assert.equal(fetch.mock.callCount(), 4, 'no retry or fallback requests');
  assert.doesNotMatch(JSON.stringify(debug.mock.calls.map(call => call.arguments)), /synthetic-secret|hidden-server-detail/);
});

test('provider sends only safe sections and context with effective prompt, validates section boundaries', async t => {
  let result = wire;
  const fetch = t.mock.method(globalThis, 'fetch', async (url, options) => {
    assert.equal(url, config.url);
    assert.equal(options.method, 'POST');
    assert.equal(options.redirect, 'error');
    assert.equal(options.credentials, 'omit');
    assert.equal(options.headers.Authorization, `Bearer ${config.key}`);
    assert.ok(options.signal instanceof AbortSignal);
    const body = JSON.parse(options.body);
    assert.equal(body.model, config.model);
    assert.deepEqual(body.messages, [{ role: 'system', content: effectiveSummaryPrompt(config.summaryPrompt) }, { role: 'user', content: JSON.stringify({ sections: sections.map((s, i) => ({ ...s, text: wire.sections[i].bullets[0] })), context: content.context.map((c, i) => ({ ...c, id: i === 0 ? '[LINK_0_FORCE_BARRAGE]' : '[LINK_1_SHIELD]' })) }) }]);
    assert.equal(body.max_tokens, 8192);
    return response(JSON.stringify(result));
  });
  assert.deepEqual(await requestSummary(content, config), value);
  for (const token of ['[LINK_1_SHIELD]', '[LINK_0_SHIELD]', '{{0}}', '[LINK_0_FORCE_BARRAGE', 'LINK_0_FORCE_BARRAGE', '[LINK_9_INVENTED]', '[LINK_0_FORCE_BARRAGE](url)', '@UUID[LINK_0_FORCE_BARRAGE]', '[LINK_0_FORCE_BARRAGE] [LINK_0_FORCE_BARRAGE]', '']) {
    result = { sections: [{ id: 0, bullets: [`Use ${token}.`] }, wire.sections[1]] };
    await assert.rejects(requestSummary(content, config), error => error.category === 'placeholders');
  }
  assert.equal(fetch.mock.callCount(), 11);
});

test('semantic transport reverses only within a section and keeps source IDs private', async t => {
  const raw = { sections: [{ id: 0, kind: 'common', title: '', text: 'Like {{0}}, blocked by {{1}}. {{2}}.' }],
    context: [...content.context, { id: '{{2}}', type: 'UUID', label: 'Slowed 1' }],
    tokens: [{ type: 'UUID', value: 'Compendium.synthetic.Item.Force Barrage' }, { type: 'UUID', value: 'Compendium.synthetic.Item.Shield' }, { type: 'UUID', value: 'Compendium.synthetic.conditionitems.Item.abcdefghijklmnop' }] };
  t.mock.method(globalThis, 'fetch', async (_, options) => {
    const { messages } = JSON.parse(options.body);
    const data = JSON.parse(messages[1].content);
    assert.deepEqual(data.context.map(c => c.id), ['[LINK_0_FORCE_BARRAGE]', '[LINK_1_SHIELD]', '[CONDITION_2_SLOWED_1]']);
    assert.doesNotMatch(JSON.stringify(data), /\{\{|abcdefghijklmnop|Compendium/);
    return response(JSON.stringify({ sections: [{ id: 0, bullets: ['Blocked by [LINK_1_SHIELD] like [LINK_0_FORCE_BARRAGE]. [CONDITION_2_SLOWED_1].'] }] }));
  });
  assert.deepEqual(await requestSummary(raw, config), { sections: [{ id: 0, bullets: ['Blocked by {{1}} like {{0}}. {{2}}.'] }] });
});

test('29 missing semantic tokens report counts only and permit one corrected result', async t => {
  const context = Array.from({ length: 29 }, (_, i) => ({ id: `{{${i}}}`, type: 'UUID', label: `Rule ${i}` }));
  const sections = [{ id: 0, kind: 'common', title: '', text: context.map(c => c.id).join(' ') }];
  let calls = 0;
  t.mock.method(globalThis, 'fetch', async (_, options) => {
    const { messages, reasoning_effort } = JSON.parse(options.body);
    assert.equal(reasoning_effort, 'high');
    const data = JSON.parse(messages[1].content);
    if (++calls === 1) return response(JSON.stringify({ sections: [{ id: 0, bullets: ['Private model prose.'] }] }));
    assert(messages[0].content.endsWith(JSON.stringify([{ id: 0, tokens: data.context.map(c => c.id) }])));
    assert(!messages[0].content.includes('Private model prose.'));
    return response(JSON.stringify({ sections: [{ id: 0, bullets: [data.sections[0].text] }] }));
  });
  const settings = { ...config, reasoningEffort: 'high' };
  await assert.rejects(requestSummary({ sections, context }, settings), error => {
    assert.deepEqual(error.counts, { missing: 29, duplicate: 0, unexpected: 0 });
    assert.doesNotMatch(error.message, /Private model prose/);
    return error.category === 'placeholders';
  });
  assert.equal(calls, 1, 'provider never retries on its own');
  assert.deepEqual(await requestSummary({ sections, context }, settings, undefined, 2, true), { sections: [{ id: 0, bullets: [sections[0].text] }] });
});

test('provider rejects malformed, ungrounded, redirected, oversized and failed responses without leaking details', async t => {
  const secretFreeError = error => error instanceof Error && !/synthetic-secret|hidden-server-detail/.test(error.message);
  let send;
  const fetch = t.mock.method(globalThis, 'fetch', () => send());
  for (const malformed of ['```json\n[]\n```', '"hidden-server-detail"', '["not in narrative"]', '[null]', '[{"clause":"x"}]']) {
    send = () => response(malformed);
    await assert.rejects(requestSummary(content, config), secretFreeError);
  }
  for (const handler of [
    () => response('[]', 'length'),
    () => new Response('hidden-server-detail', { status: 401 }),
    () => new Response('hidden-server-detail'),
    () => Response.json({ choices: { 0: { message: { content: '[]' } } } }),
    () => new Response('x'.repeat(128 * 1024 + 1)),
    () => ({ ok: true, redirected: true }),
    () => { throw new Error('synthetic-secret hidden-server-detail'); },
  ]) {
    send = handler;
    await assert.rejects(requestSummary(content, config), secretFreeError);
  }
  const calls = fetch.mock.callCount();
  await assert.rejects(requestSummary(content, { ...config, url: 'http://example.invalid' }));
  assert.equal(fetch.mock.callCount(), calls);
});

test('provider key is optional and authentication failures are safe and distinguishable', async t => {
  let status = 200;
  t.mock.method(globalThis, 'fetch', async (_url, options) => {
    assert.equal(options.headers.Authorization, undefined);
    return status === 200 ? response(JSON.stringify(wire)) : new Response('hidden-server-detail', { status });
  });
  const noKey = { ...config, key: undefined };
  assert.deepEqual(await requestSummary(content, noKey), value);
  for (status of [401, 403]) {
    await assert.rejects(requestSummary(content, noKey), error => error instanceof ProviderAuthError && !error.message.includes('hidden-server-detail'));
  }
});

test('typed provider reasons, timeout bounds and metadata-only diagnostics', async t => {
  assert.deepEqual([undefined, 1, 60, 999, NaN].map(timeoutSeconds), [60, 5, 60, 180, 60]);
  let send;
  t.mock.method(globalThis, 'fetch', () => send());
  const debug = t.mock.method(console, 'debug', () => {});
  const detail = '<img src=x> hidden-server-detail synthetic-secret https://example.invalid';
  const cases = [
    ...[401, 403, 400, 408, 429, 502].map((status, i) => [() => new Response(detail, { status, headers: { 'Retry-After': '3' } }), ['auth', 'auth', 'http', 'timeout', 'rate', 'server'][i], i >= 3, status]),
    [() => { throw new Error(detail); }, 'network', true],
    [() => new Response(detail), 'json', true],
    [() => response('['), 'json', true],
    [() => response('[]', 'length'), 'incomplete', true],
    [() => new Response('x'.repeat(128 * 1024 + 1)), 'oversized', true],
    [() => response(JSON.stringify([detail])), 'structure', true],
  ];
  for (const [handler, category, retryable, status] of cases) {
    send = handler;
    await assert.rejects(requestSummary(content, { ...config, debugLogging: true }), error => {
      assert.ok(error instanceof ProviderError);
      assert.equal(error.category, category);
      assert.equal(error.status, status);
      assert.equal(error.retryable, retryable);
      if (status === 429) assert.equal(error.retryAfter, 3000);
      assert.doesNotMatch(safeReason(error), /<|hidden-server-detail|synthetic-secret|https:\/\//);
      return true;
    });
  }
  assert.equal(debug.mock.callCount(), cases.length);
  for (const { arguments: args } of debug.mock.calls) {
    assert.equal(args[0], 'PF2e Chat Card Clarity');
    assert.deepEqual(Object.keys(args[1]), ['category', 'status', 'attempt', 'elapsedMs']);
    assert.doesNotMatch(JSON.stringify(args), /hidden-server-detail|synthetic-secret|https:\/\//);
  }
  send = () => response(JSON.stringify(wire));
  await requestSummary(content, config);
  assert.equal(debug.mock.callCount(), cases.length);
});

test('provider cancels and times out without exposing abort reasons', async t => {
  t.mock.method(AbortSignal, 'timeout', () => AbortSignal.abort(new Error('synthetic-secret')));
  const fetch = t.mock.method(globalThis, 'fetch', () => { throw new Error('Must not fetch'); });
  await assert.rejects(requestSummary(content, config), /timed out/);
  const controller = new AbortController();
  controller.abort(new Error('synthetic-secret'));
  await assert.rejects(requestSummary(content, config, controller.signal), /cancelled/);
  assert.equal(fetch.mock.callCount(), 0);
});
