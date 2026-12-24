import test from 'node:test';
import assert from 'node:assert/strict';
import { shared, hasToken, saveToken, service, remoteGet, remoteGenerate, toItem, invalidateSharedAccess, remoteStatus, sharedInventoryRevision } from '../scripts/remote.js';
import { ProviderError, transport } from '../scripts/provider.js';

const ID = 'pf2e-chat-card-clarity';
const base = 'https://shared.invalid/base';
const token = 'synthetic-service-token';
const content = {
  hash: 's4:' + '1'.repeat(64), legacyHash: 's3:' + 'a'.repeat(16),
  sections: [{ id: 0, kind: 'common', title: '', text: 'Use {{0}}.' }],
  context: [{ id: '{{0}}', type: 'UUID', label: 'Shield' }],
  tokens: [{ type: 'UUID', value: 'Compendium.synthetic.Item.abcdefghijklmnop' }],
  text: 'private-source', secret: 'private-data',
};
const summary = { sections: [{ id: 0, bullets: ['Use {{0}}.'] }] };
const hit = () => Response.json({ hash: content.hash, summary });
const miss = () => Response.json({ error: 'Cache entry not found' }, { status: 404 });
const category = expected => error => error instanceof ProviderError && error.category === expected && !/synthetic-service-token|private-detail|provider-key/.test(error.message);
const clearReceipt = rows => { for (const key of rows.keys()) if (key.includes('.receipt.')) rows.delete(key); };
function setup(t) {
  invalidateSharedAccess();
  const settings = { backend: 'shared', serviceUrl: base + '/' };
  const game = { user: { id: 'gm', isGM: true }, world: { id: 'world' }, settings: { get: (id, key) => { assert.equal(id, ID); return settings[key]; } } };
  const rows = new Map([[`${ID}.apiKey.${JSON.stringify(['world', 'gm'])}`, JSON.stringify({ url: base, key: 'provider-key' })]]);
  const localStorage = { getItem: key => rows.get(key) ?? null, setItem: (key, value) => rows.set(key, value), removeItem: key => rows.delete(key) };
  for (const [key, value] of Object.entries({ game, localStorage })) {
    const old = Object.getOwnPropertyDescriptor(globalThis, key);
    Object.defineProperty(globalThis, key, { configurable: true, value });
    t.after(() => { if (old) Object.defineProperty(globalThis, key, old); else delete globalThis[key]; });
  }
  let respond = () => { throw new Error('Unexpected request'); };
  const fetch = t.mock.method(globalThis, 'fetch', (...args) => respond(...args));
  return { game, settings, rows, fetch, respond: fn => { respond = fn; } };
}

test('status exposes only a safe readiness code and invalidates inventory on observed cache writes', async t => {
  const { respond } = setup(t);
  saveToken(base, token);
  let total = 10, added = 0, providerReason = 'private-detail';
  respond(async url => url.endsWith('/v1/import') ? Response.json({ added })
    : Response.json({ ready: false, admin: false, total, providerReason }));
  const initial = sharedInventoryRevision();
  assert.equal((await remoteStatus()).providerReason, 'unknown');
  providerReason = 'prices';
  assert.equal((await remoteStatus()).providerReason, 'prices');
  assert.equal(sharedInventoryRevision(), initial, 'readiness alone is not inventory');
  total++;
  await remoteStatus();
  const afterStatus = sharedInventoryRevision();
  assert.ok(afterStatus > initial);
  await service('/v1/import', { method: 'POST', body: {} });
  assert.equal(sharedInventoryRevision(), afterStatus);
  added = 1;
  await service('/v1/import', { method: 'POST', body: {} });
  assert.ok(sharedInventoryRevision() > afterStatus);
});

test('GM token is isolated, exact normalized URL bound, draft requests explicit and never persisted', async t => {
  const { game, settings, rows, fetch, respond } = setup(t);
  assert.equal(shared(), true);
  settings.backend = 'local';
  assert.equal(shared(), false);
  assert.equal(hasToken(base), false, 'provider key is never read as service token');
  saveToken('https://SHARED.invalid:443/base///', token);
  assert.equal(hasToken(base), true);
  assert.equal(hasToken('https://shared.invalid'), false);
  assert.equal(hasToken('https://other.invalid/base'), false);
  respond(async (url, options) => {
    assert.equal(options.credentials, 'omit');
    assert.equal(options.redirect, 'manual');
    assert.equal(options.cache, 'no-store');
    assert.equal(options.referrerPolicy, 'no-referrer');
    assert.ok(options.signal instanceof AbortSignal);
    return Response.json({ ok: true });
  });
  assert.deepEqual(await service('/v1/settings'), { ok: true });
  assert.equal(fetch.mock.calls.at(-1).arguments[0], base + '/v1/settings');
  assert.equal(fetch.mock.calls.at(-1).arguments[1].headers.Authorization, `Bearer ${token}`);
  await assert.rejects(service('/v1/settings', { url: 'https://other.invalid/base' }), category('auth'));
  await service('/v1/test', { method: 'POST', body: {}, url: 'https://other.invalid/', token: 'draft-token' });
  assert.equal(fetch.mock.calls.at(-1).arguments[0], 'https://other.invalid/v1/test');
  assert.equal(fetch.mock.calls.at(-1).arguments[1].headers.Authorization, 'Bearer draft-token');
  assert.equal(hasToken('https://other.invalid'), false);
  await service('/health', { url: 'http://127.0.0.1:8080/' });
  assert.equal(fetch.mock.calls.at(-1).arguments[1].headers.Authorization, undefined);
  assert.equal(hasToken(base), true);
  saveToken(base, '');
  assert.equal(hasToken(base), true);
  game.user.id = 'otherGM';
  assert.equal(hasToken(base), false);
  game.user.id = 'gm';
  game.world.id = 'otherworld';
  assert.equal(hasToken(base), false);
  game.world.id = 'world';
  game.user.isGM = false;
  assert.equal(hasToken(base), false);
  assert.throws(() => saveToken(base, token), category('config'));
  const calls = fetch.mock.callCount();
  await assert.rejects(service('/health', { url: base, token }), category('config'));
  await assert.rejects(remoteGet(content), category('config'));
  await assert.rejects(remoteGenerate(content), category('config'));
  assert.equal(fetch.mock.callCount(), calls);
  game.user.isGM = true;
  saveToken('https://other.invalid', '');
  assert.equal(hasToken(base), false);
  saveToken(base, token);
  saveToken('', '', true);
  assert.equal(hasToken(base), false);
  assert.equal(rows.size, 1, 'provider key untouched');
});

test('unsafe URL, paths, credentials, invalid requests and role changes fail closed', async t => {
  const { game, fetch, respond } = setup(t);
  saveToken(base, token);
  for (const url of ['http://shared.invalid', 'http://localhost.invalid', 'https://u:private-detail@shared.invalid', 'https://shared.invalid/?q=private-detail', 'https://shared.invalid/#private-detail', 'file:///private-detail', 'invalid']) {
    assert.equal(hasToken(url), false);
    assert.throws(() => saveToken(url, token), category('config'));
    await assert.rejects(service('/v1/settings', { url, token }), category('config'));
  }
  for (const path of ['https://other.invalid/v1/settings', '//other.invalid', '/v1/../health', '/v1/%2e%2e/health', '/v1/settings?private-detail', '/v1/settings\n']) {
    await assert.rejects(service(path), category('config'));
  }
  assert.throws(() => saveToken(base, 'bad\nprivate-detail'), category('config'));
  await assert.rejects(service('/v1/test', { method: 'POST', body: { data: 'x'.repeat(32 * 1024 * 1024) } }), category('oversized'));
  await assert.rejects(service('/v1/test', { method: 'POST', body: [] }), category('structure'));
  assert.equal(fetch.mock.callCount(), 0);
  respond(async () => { game.user.isGM = false; return hit(); });
  await assert.rejects(remoteGet(content), error => error instanceof ProviderError);
  assert.equal(fetch.mock.callCount(), 1);
});

test('remote cache distinguishes confirmed miss, network mirror, and all other faults', async t => {
  const { settings, fetch, respond } = setup(t);
  saveToken(base, token);
  const outage = async () => { throw new TypeError('private-detail'); };
  respond(outage);
  await assert.rejects(remoteGet(content), category('network'));
  respond(async (url, options) => {
    assert.equal(url, `${base}/v1/cache/${content.hash}`);
    assert.equal(options.method, 'GET');
    return hit();
  });
  assert.deepEqual(await remoteGet(content), summary);
  respond(outage);
  assert.deepEqual(await remoteGet(content), summary);
  await assert.rejects(remoteGet({ ...content, sections: [{ ...content.sections[0], text: 'No placeholders.' }] }), category('network'));
  settings.serviceUrl = 'https://other.invalid';
  saveToken(settings.serviceUrl, 'other-token');
  await assert.rejects(remoteGet(content), category('network'));
  settings.serviceUrl = base;
  saveToken(base, token);
  for (const [handler, expected] of [
    [async () => Response.json({ error: 'private-detail' }, { status: 401 }), 'auth'],
    [async () => Response.json({ error: 'private-detail' }, { status: 403 }), 'auth'],
    [async () => Response.json({ error: 'private-detail' }, { status: 500 }), 'server'],
    [async () => Response.json({ error: 'private-detail' }, { status: 429 }), 'rate'],
    [async () => Response.redirect('https://other.invalid'), 'http'],
    [async () => new Response('private-detail', { status: 404 }), 'json'],
    [async () => Response.json({ error: 'private-detail', extra: true }, { status: 404 }), 'structure'],
    [async () => Response.json({ error: 404 }, { status: 404 }), 'structure'],
    [async () => Response.json({ error: ' ' }, { status: 404 }), 'structure'],
    [async () => Response.json({ allowed: true }, { status: 404 }), 'structure'],
    [async () => new Response('private-detail'), 'json'],
    [async () => Response.json([]), 'structure'],
    [async () => Response.json({ hash: 's4:' + '2'.repeat(64), summary }), 'structure'],
    [async () => Response.json({ hash: content.hash, summary: { sections: [{ id: 0, bullets: ['Wrong {{1}}.'] }] } }), 'structure'],
    [async () => Response.json({ hash: content.hash, summary, secret: 'private-detail' }), 'structure'],
    [async () => new Response(new Uint8Array(32 * 1024 * 1024 + 1)), 'oversized'],
  ]) {
    respond(handler);
    await assert.rejects(remoteGet(content), category(expected));
  }
  const timeout = t.mock.method(AbortSignal, 'timeout', () => AbortSignal.abort('private-detail'));
  await assert.rejects(remoteGet(content), category('timeout'));
  timeout.mock.restore();
  const controller = new AbortController();
  controller.abort('private-detail');
  await assert.rejects(remoteGet(content, controller.signal), category('cancelled'));
  const before = fetch.mock.callCount();
  await assert.rejects(remoteGet({ ...content, hash: content.legacyHash }), category('structure'));
  assert.equal(fetch.mock.callCount(), before);
  respond(miss);
  assert.equal(await remoteGet(content), null);
  respond(outage);
  await assert.rejects(remoteGet(content), category('network'), 'confirmed miss clears stale mirror');
});

test('remote job sends semantic content only, polls one job and fetches matching summary', async t => {
  const { fetch, respond } = setup(t);
  saveToken(base, token);
  const item = toItem({ ...content, sections: [{ ...content.sections[0], private: 'private-data' }], context: [{ ...content.context[0], private: 'private-data' }] }, 'Synthetic Spell');
  const { sections, context } = transport(content);
  assert.deepEqual(item, { hash: content.hash, name: 'Synthetic Spell', sections, context });
  assert.doesNotMatch(JSON.stringify(item), /private-|abcdefghijklmnop|s3:|\{\{/);
  let submitted;
  const job = (state, completed = 0) => Response.json({ id: submitted.id, kind: submitted.kind, force: submitted.force, state, total: 1, pending: 1 - completed, skipped: 0, failed: 0, completed, uncertain: 0 });
  respond(async (url, options) => {
    assert.equal(options.headers.Authorization, `Bearer ${token}`);
    if (url === base + '/v1/jobs') {
      assert.equal(options.method, 'POST');
      submitted = JSON.parse(options.body);
      assert.match(submitted.id, /^[0-9a-f-]{36}$/);
      assert.equal(submitted.kind, 'manual');
      assert.equal(submitted.force, true);
      assert.deepEqual(submitted.items, [JSON.parse(JSON.stringify(item))]);
      return job('running');
    }
    if (url === `${base}/v1/jobs/${submitted.id}`) return job('completed', 1);
    assert.equal(url, `${base}/v1/cache/${content.hash}`);
    return hit();
  });
  assert.deepEqual(await remoteGenerate(content, { force: true, name: 'Synthetic Spell' }), summary);
  assert.equal(fetch.mock.callCount(), 3);
});

test('live job failures, invalid job shape, cancellation and post-job cache outage never generate locally', async t => {
  const { respond, fetch, rows } = setup(t);
  saveToken(base, token);
  respond(hit);
  assert.deepEqual(await remoteGet(content), summary); // Existing mirror may not substitute for generated result.
  let mode = 'failed';
  respond(async (url, options) => {
    if (url !== base + '/v1/jobs') {
      if (mode === 'completed') throw new TypeError('private-detail');
      if (mode === 'missing') return miss();
      assert.fail('Unexpected job/cache request');
    }
    const { id, kind, force } = JSON.parse(options.body);
    assert.equal(kind, 'live');
    assert.equal(force, false);
    if (mode === 'bad') return Response.json({ id, state: 'completed' });
    const state = mode === 'missing' ? 'completed' : mode;
    return Response.json({ id, kind, force, state, total: 1, pending: Number(state === 'running'), skipped: 0, failed: Number(state === 'failed'), completed: Number(state === 'completed'), uncertain: Number(state === 'uncertain') });
  });
  for (const [state, expected] of [['failed', 'server'], ['uncertain', 'server'], ['paused', 'server'], ['bad', 'structure'], ['completed', 'network'], ['missing', 'structure']]) {
    mode = state;
    clearReceipt(rows); // Each iteration models an independent spell submission.
    const before = fetch.mock.callCount();
    await assert.rejects(remoteGenerate(content), category(expected));
    assert.equal(fetch.mock.callCount() - before, ['completed', 'missing'].includes(state) ? 2 : 1);
  }
  mode = 'running';
  clearReceipt(rows);
  const controller = new AbortController();
  const pending = remoteGenerate(content, { signal: controller.signal });
  setTimeout(() => controller.abort('private-detail'), 10);
  await assert.rejects(pending, category('cancelled'));
  const before = fetch.mock.callCount();
  await assert.rejects(remoteGenerate({ ...content, hash: content.legacyHash }), category('structure'));
  assert.equal(fetch.mock.callCount(), before);
});

function singleJob({ id, kind, force }, state, counts = {}) {
  return Response.json({ id, kind, force, state, total: 1, pending: Number(['pending', 'running', 'paused'].includes(state)), skipped: 0, failed: 0, completed: 0, uncertain: 0, ...counts });
}

test('force job skipped by another world only succeeds with a fresh validated cache entry', async t => {
  const { respond, fetch, rows } = setup(t);
  saveToken(base, token);
  respond(hit);
  await remoteGet(content); // Mirror must not satisfy a generated result.
  for (const [cache, expected] of [
    [hit, null], [miss, 'structure'],
    [() => Response.json({ hash: 's4:' + '2'.repeat(64), summary }), 'structure'],
    [() => Response.json({ hash: content.hash, summary: { sections: [] } }), 'structure'],
    [() => { throw new TypeError('private-detail'); }, 'network'],
  ]) {
    clearReceipt(rows);
    const before = fetch.mock.callCount();
    respond(async (url, options) => {
      if (url === base + '/v1/jobs') {
        assert.equal(options.method, 'POST');
        const job = JSON.parse(options.body);
        assert.equal(job.kind, 'manual');
        assert.equal(job.force, true);
        return singleJob(job, 'completed', { skipped: 1 });
      }
      assert.equal(url, `${base}/v1/cache/${content.hash}`);
      assert.equal(options.method, 'GET');
      return cache();
    });
    const pending = remoteGenerate(content, { force: true });
    if (expected) await assert.rejects(pending, category(expected));
    else assert.deepEqual(await pending, summary);
    assert.equal(fetch.mock.callCount() - before, 2);
  }
});

test('paused during polling releases the live slot without retrying or controlling the job', async t => {
  const { respond, fetch } = setup(t);
  saveToken(base, token);
  let job;
  respond(async (url, options) => {
    if (url === base + '/v1/jobs') {
      assert.equal(options.method, 'POST');
      job = JSON.parse(options.body);
      return singleJob(job, 'running');
    }
    assert.equal(url, `${base}/v1/jobs/${job.id}`);
    assert.equal(options.method, 'GET');
    return singleJob(job, 'paused', { reason: 'private-detail' });
  });
  await assert.rejects(remoteGenerate(content), category('server'));
  assert.equal(fetch.mock.callCount(), 2);
});

test('lost paid receipt is reconciled by ID after reload without another POST', async t => {
  const { respond, rows } = setup(t);
  saveToken(base, token);
  let accepted, charges = 0;
  respond(async (url, options) => {
    if (url === `${base}/v1/jobs`) {
      accepted = JSON.parse(options.body);
      charges++;
      throw new TypeError('Lost response');
    }
    if (url === `${base}/v1/jobs/${accepted.id}`) return singleJob(accepted, 'completed', { completed: 1 });
    assert.equal(url, `${base}/v1/cache/${content.hash}`);
    return hit();
  });
  await assert.rejects(remoteGenerate(content, { force: true }), category('network'));
  assert.ok([...rows.keys()].some(key => key.includes('.receipt.')));
  invalidateSharedAccess();
  assert.deepEqual(await remoteGenerate(content, { force: true }), summary);
  assert.equal(charges, 1);
  assert.ok(![...rows.keys()].some(key => key.includes('.receipt.')));
});

test('legacy detection is authenticated, never uses health as readiness or reports unknown total as zero', async t => {
  const { respond } = setup(t);
  saveToken(base, token);
  respond(async (url, options) => {
    assert.equal(options.headers.Authorization, `Bearer ${token}`);
    if (url === `${base}/v1/status`) return miss();
    assert.equal(url, `${base}/v1/settings`);
    return Response.json({ admin: false, hasKey: false, providerUrl: 'http://127.0.0.1:1234/chat/completions', model: 'fake' });
  });
  assert.deepEqual(await remoteStatus(), { admin: false, ready: true, providerReason: '', total: null, legacy: true });
});

test('overall polling timeout leaves the submitted server job running until explicit controls', async t => {
  const { respond, fetch } = setup(t);
  saveToken(base, token);
  const deadline = new AbortController();
  const timeout = AbortSignal.timeout;
  const clock = t.mock.method(AbortSignal, 'timeout', ms => ms > 60_000 ? deadline.signal : timeout(ms));
  let job, state = 'running', submits = 0;
  respond(async (url, options) => {
    if (url === base + '/v1/jobs') {
      assert.equal(options.method, 'POST');
      submits++;
      job = JSON.parse(options.body);
      setTimeout(() => deadline.abort('private-detail'), 10);
    } else if (url === `${base}/v1/jobs/${job.id}/cancel`) {
      assert.equal(options.method, 'POST');
      state = 'cancelled';
    } else {
      assert.equal(url, `${base}/v1/jobs/${job.id}`);
      assert.equal(options.method, 'GET');
    }
    return singleJob(job, state);
  });
  await assert.rejects(remoteGenerate(content), category('timeout'));
  assert.equal(clock.mock.calls[0].arguments[0], 5 * 60_000);
  assert.equal(fetch.mock.callCount(), 1, 'client timeout issues no control or resubmission');
  assert.equal((await service(`/v1/jobs/${job.id}`)).state, 'running');
  assert.equal((await service(`/v1/jobs/${job.id}/cancel`, { method: 'POST', body: {} })).state, 'cancelled');
  assert.equal(submits, 1);
});

test('default remote cache operations fail closed after backend changes, even on miss or mirror outage', async t => {
  const { settings, rows, fetch, respond } = setup(t);
  saveToken(base, token);
  respond(hit);
  await remoteGet(content);
  const prior = [...rows];
  settings.backend = 'local';
  const before = fetch.mock.callCount();
  await assert.rejects(remoteGet(content), category('changed'));
  await assert.rejects(remoteGenerate(content), category('changed'));
  assert.equal(fetch.mock.callCount(), before);
  for (const cache of [hit, miss, () => { throw new TypeError('private-detail'); }]) {
    settings.backend = 'shared';
    respond(async () => {
      settings.backend = 'local';
      return cache();
    });
    await assert.rejects(remoteGet(content), category('changed'));
    assert.deepEqual([...rows], prior, 'stale response cannot update or return the mirror');
  }
});

test('backend switch during submission, poll wait, poll response or final cache read prevents stale completion', async t => {
  const { settings, rows, fetch, respond } = setup(t);
  saveToken(base, token);
  for (const [phase, calls] of [['submit', 1], ['wait', 1], ['poll', 2], ['cache', 2]]) {
    clearReceipt(rows);
    settings.backend = 'shared';
    const before = fetch.mock.callCount();
    let job;
    respond(async (url, options) => {
      if (url === base + '/v1/jobs') {
        job = JSON.parse(options.body);
        if (phase === 'submit') settings.backend = 'local';
        if (phase === 'wait') setTimeout(() => { settings.backend = 'local'; }, 10);
        return ['submit', 'cache'].includes(phase) ? singleJob(job, 'completed', { completed: 1 }) : singleJob(job, 'running');
      }
      if (url === `${base}/v1/jobs/${job.id}` && phase === 'poll') {
        settings.backend = 'local';
        return singleJob(job, 'completed', { completed: 1 });
      }
      assert.equal(phase, 'cache');
      assert.equal(url, `${base}/v1/cache/${content.hash}`);
      settings.backend = 'local';
      return hit();
    });
    await assert.rejects(remoteGenerate(content), category('changed'));
    assert.equal(fetch.mock.callCount() - before, calls);
    assert.ok(![...rows.keys()].some(key => key.includes('.serviceMirror.')));
  }
});
