import assert from 'node:assert/strict';
import test from 'node:test';
import { SpellCache } from '../scripts/storage.js';
import { requestClauses, validateProviderConfig, ProviderAuthError, ProviderError, safeReason, timeoutSeconds } from '../scripts/provider.js';

const text = 'The target can move only once per turn. This effect ends at dawn.';
const clause = 'The target can move only once per turn.';
const other = 'This effect ends at dawn.';
const hash = n => n.toString(16).padStart(16, '0');
const config = { url: 'https://example.invalid/v1/chat/completions', model: 'synthetic', key: 'synthetic-secret', prompt: 'Return exact clauses.' };
const response = (content, finish_reason = 'stop') => Response.json({ choices: [{ message: { content }, finish_reason }] });

// ponytail: asynchronous in-memory IDB subset for exercising the cache API without a browser.
// Replace with browser integration coverage when running against Foundry is available.
function memoryIDB() {
  const rows = new Map();
  return {
    open() {
      const request = { result: {
        createObjectStore() {}, close() {},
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

test('cache is lazy, persistent, minimal, revalidated and merges imports atomically', async t => {
  const lazy = new SpellCache(); // No global indexedDB in Node at construction.
  const original = globalThis.indexedDB;
  globalThis.indexedDB = memoryIDB();
  t.after(() => { if (original === undefined) delete globalThis.indexedDB; else globalThis.indexedDB = original; });
  assert.equal(await lazy.get(hash(1), text), null);
  await lazy.put(hash(1), text, [clause]);
  await lazy.put(hash(2), text, []);
  assert.deepEqual(await new SpellCache().get(hash(1), text), [clause]);
  assert.deepEqual(await lazy.get(hash(2), text), []);
  assert.equal(await lazy.get(hash(1), 'Different narrative.'), null);
  await assert.rejects(lazy.put(hash(1), text, ['not present']));
  assert.deepEqual(await lazy.get(hash(1), text), [clause]);
  assert.deepEqual(await lazy.exportData(), { version: 1, entries: [
    { hash: hash(1), clauses: [clause] }, { hash: hash(2), clauses: [] },
  ] });
  for (const invalid of [
    { hash: 'invalid', clauses: [] }, { hash: hash(4) + '\n', clauses: [] },
    { hash: hash(4), clauses: [' '] }, { hash: hash(4), clauses: [` ${clause}`] }, { hash: hash(4), clauses: [1] },
    { hash: hash(4), clauses: [clause, clause] }, { hash: hash(4), clauses: Array(1) },
    { hash: hash(4), clauses: [], text }, { hash: hash(3), clauses: [] },
    { hash: hash(4), clauses: ['x'.repeat(128 * 1024 + 1)] },
  ]) {
    await assert.rejects(lazy.importData({ version: 1, entries: [{ hash: hash(3), clauses: [other] }, invalid] }));
    assert.equal(await lazy.count(), 2);
  }
  assert.equal(await lazy.importData({ version: 1, entries: [
    { hash: hash(1), clauses: [other] }, { hash: hash(3), clauses: [other] },
    { hash: hash(4), clauses: ['absent from narrative'] },
  ] }), 2);
  assert.deepEqual(await lazy.get(hash(1), text), [clause]);
  assert.deepEqual(await lazy.get(hash(3), text), [other]);
  assert.equal(await lazy.get(hash(4), text), null);
  await lazy.clear();
  assert.equal(await lazy.count(), 0);
});

test('summary keys roundtrip separately and revalidate against source tokens', async t => {
  const original = globalThis.indexedDB;
  globalThis.indexedDB = memoryIDB();
  t.after(() => { if (original === undefined) delete globalThis.indexedDB; else globalThis.indexedDB = original; });
  const cache = new SpellCache(), id = hash(1), summaryId = `s1:${id}`;
  await cache.put(id, text, [clause]);
  await cache.put(summaryId, 'Use {{0}}.', ['Use {{0}}.']);
  assert.equal(await cache.get(summaryId, 'Use {{0}} and {{1}}.'), null);
  const exported = await cache.exportData();
  assert.equal(exported.version, 2);
  assert.equal(await cache.count(true), 1);
  await cache.clear(true);
  assert.equal(await cache.count(false), 1);
  assert.equal(await cache.importData(exported), 1);
  assert.deepEqual(await cache.get(summaryId, 'Use {{0}}.'), ['Use {{0}}.']);
  for (const clauses of [['{{1}}'], ['> Orphan'], ['Parent', '> > Deep'], ['Parent', '> <img>']]) {
    await assert.rejects(cache.importData({ version: 2, entries: [{ hash: `s1:${hash(2)}`, clauses }] }));
  }
  assert.equal(await cache.importData({ version: 2, entries: [{ hash: `s1:${hash(2)}`, clauses: ['Parent', '> Use {{0}}'] }] }), 1);
  await assert.rejects(cache.importData({ version: 1, entries: [{ hash: summaryId, clauses: ['{{0}}'] }] }));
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
  assert.throws(() => validateProviderConfig({ ...config, prompt: '' }), /prompt/);
});

test('provider sends only expected request data and accepts strict exact arrays including empty', async t => {
  let result = [clause];
  const fetch = t.mock.method(globalThis, 'fetch', async (url, options) => {
    assert.equal(url, config.url);
    assert.equal(options.method, 'POST');
    assert.equal(options.redirect, 'error');
    assert.equal(options.credentials, 'omit');
    assert.equal(options.headers.Authorization, `Bearer ${config.key}`);
    assert.ok(options.signal instanceof AbortSignal);
    const body = JSON.parse(options.body);
    assert.equal(body.model, config.model);
    assert.deepEqual(body.messages, [{ role: 'system', content: config.prompt }, { role: 'user', content: text }]);
    return response(JSON.stringify(result));
  });
  assert.deepEqual(await requestClauses(text, config), [clause]);
  result = [];
  assert.deepEqual(await requestClauses(text, config), []);
  assert.equal(fetch.mock.callCount(), 2);
});

test('provider rejects malformed, ungrounded, redirected, oversized and failed responses without leaking details', async t => {
  const secretFreeError = error => error instanceof Error && !/synthetic-secret|hidden-server-detail/.test(error.message);
  let send;
  const fetch = t.mock.method(globalThis, 'fetch', () => send());
  for (const content of ['```json\n[]\n```', '"hidden-server-detail"', '["not in narrative"]', '[null]', '[{"clause":"x"}]']) {
    send = () => response(content);
    await assert.rejects(requestClauses(text, config), secretFreeError);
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
    await assert.rejects(requestClauses(text, config), secretFreeError);
  }
  const calls = fetch.mock.callCount();
  await assert.rejects(requestClauses(text, { ...config, url: 'http://example.invalid' }));
  assert.equal(fetch.mock.callCount(), calls);
});

test('provider key is optional and authentication failures are safe and distinguishable', async t => {
  let status = 200;
  t.mock.method(globalThis, 'fetch', async (_url, options) => {
    assert.equal(options.headers.Authorization, undefined);
    return status === 200 ? response('[]') : new Response('hidden-server-detail', { status });
  });
  const noKey = { ...config, key: undefined };
  assert.deepEqual(await requestClauses(text, noKey), []);
  for (status of [401, 403]) {
    await assert.rejects(requestClauses(text, noKey), error => error instanceof ProviderAuthError && !error.message.includes('hidden-server-detail'));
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
    await assert.rejects(requestClauses(text, { ...config, debugLogging: true }), error => {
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
    assert.deepEqual(Object.keys(args[1]), ['category', 'status', 'attempt', 'elapsedMs']);
    assert.doesNotMatch(JSON.stringify(args), /hidden-server-detail|synthetic-secret|https:\/\//);
  }
  send = () => response('[]');
  await requestClauses(text, config);
  assert.equal(debug.mock.callCount(), cases.length);
});

test('provider cancels and times out without exposing abort reasons', async t => {
  t.mock.method(AbortSignal, 'timeout', () => AbortSignal.abort(new Error('synthetic-secret')));
  const fetch = t.mock.method(globalThis, 'fetch', () => { throw new Error('Must not fetch'); });
  await assert.rejects(requestClauses(text, config), /timed out/);
  const controller = new AbortController();
  controller.abort(new Error('synthetic-secret'));
  await assert.rejects(requestClauses(text, config, controller.signal), /cancelled/);
  assert.equal(fetch.mock.callCount(), 0);
});
