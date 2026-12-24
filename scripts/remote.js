import { ProviderError, ProviderAuthError, transport, validateProviderUrl, validateProviderKey } from './provider.js';
import { validateSummary } from './summary.js';
import { SpellCache } from './storage.js';

const ID = 'pf2e-chat-card-clarity';
const MAX_BYTES = 32 * 1024 * 1024;
const SYNC_MS = 30_000;
const hashOK = hash => typeof hash === 'string' && hash.length === 67 && /^s4:[a-f0-9]{64}$/.test(hash);
const setting = key => globalThis.game?.settings?.get(ID, key);
const object = value => value !== null && typeof value === 'object' && !Array.isArray(value);
function identity() {
  const { user, world } = globalThis.game ?? {};
  if (user?.isGM !== true || !user.id || !world?.id) throw new ProviderError('config');
  return JSON.stringify([world.id, user.id]);
}
function normalize(url) {
  try {
    const endpoint = new URL(validateProviderUrl(url));
    if (endpoint.search || endpoint.href.includes('?') || endpoint.href.includes('#')) throw new Error();
    return endpoint.href.replace(/\/+$/, '');
  } catch { throw new ProviderError('config'); }
}
function tokenValue(value) {
  try { return validateProviderKey(value); } catch { throw new ProviderError('config'); }
}
const slot = who => `${ID}.serviceToken.${who}`;
function savedToken(url, who) {
  try {
    const record = JSON.parse(localStorage.getItem(slot(who)));
    return record?.url === url && typeof record.token === 'string' ? tokenValue(record.token) : '';
  } catch { throw new ProviderError('config'); }
}
export function shared() { return setting('backend') === 'shared'; }
export function hasToken(url = setting('serviceUrl')) {
  try { return Boolean(savedToken(normalize(url), identity())); } catch { return false; }
}
export function saveToken(url, value, clear = false) {
  const who = identity();
  const token = clear ? '' : tokenValue(value);
  try {
    const key = slot(who), before = localStorage.getItem(key);
    if (clear) localStorage.removeItem(key);
    else {
      const base = normalize(url);
      if (token) localStorage.setItem(key, JSON.stringify({ url: base, token }));
      else if (!savedToken(base, who)) localStorage.removeItem(key);
    }
    if (before !== localStorage.getItem(key)) globalThis.document?.dispatchEvent(new Event('psh-shared-token-change'));
  } catch { throw new ProviderError('config'); }
}
function connection(url = setting('serviceUrl'), token) {
  const who = identity(), base = normalize(url);
  return { who, url: base, token: token === undefined ? savedToken(base, who) : tokenValue(token) };
}
function checkIdentity(who) {
  if (identity() !== who) throw new ProviderError('changed');
}
async function readJSON(response, signal, maxBytes = MAX_BYTES) {
  if (!response.body) throw new ProviderError('json');
  const reader = response.body.getReader(), decoder = new TextDecoder('utf-8', { fatal: true });
  let bytes = 0, text = '';
  try {
    while (true) {
      const { done, value } = await reader.read();
      signal.throwIfAborted();
      if (done) break;
      bytes += value.byteLength;
      if (bytes > maxBytes) throw new ProviderError('oversized');
      text += decoder.decode(value, { stream: true });
    }
    const data = JSON.parse(text + decoder.decode());
    if (!object(data)) throw new ProviderError('structure');
    return data;
  } catch (error) {
    throw error instanceof ProviderError ? error : new ProviderError('json');
  } finally {
    void reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}

const cursorOK = value => typeof value === 'string' && /^[A-Za-z0-9:._~-]{0,512}$/.test(value);
export async function service(path, { method = 'GET', body, signal, url, token, cursor } = {}) {
  const conn = connection(url, token);
  const checkAccess = () => {
    checkIdentity(conn.who);
    if (url === undefined && token === undefined && !sameConnection(conn, connection())) throw new ProviderError('changed');
  };
  // Only API paths, never absolute/encoded paths or traversal; credentials never follow redirects.
  if (typeof path !== 'string' || !/^(?:\/health|\/v1(?:\/[A-Za-z0-9:_-]+)+)$/.test(path) || /\s/.test(path)
    || !['GET', 'POST', 'PUT'].includes(method) || (method === 'GET' && body !== undefined)) throw new ProviderError('config');
  if (path !== '/health' && !conn.token) throw new ProviderAuthError(401);
  let payload;
  if (body !== undefined) {
    if (!object(body)) throw new ProviderError('structure');
    try { payload = JSON.stringify(body); } catch { throw new ProviderError('structure'); }
    if (!payload || new TextEncoder().encode(payload).byteLength > MAX_BYTES) throw new ProviderError('oversized');
  }
  const timeout = AbortSignal.timeout(60_000);
  const requestSignal = signal ? AbortSignal.any([signal, timeout]) : timeout;
  if (cursor !== undefined && (path !== '/v1/changes' || method !== 'GET' || !cursorOK(cursor))) throw new ProviderError('config');
  const endpoint = conn.url + path + (cursor ? `?cursor=${encodeURIComponent(cursor)}` : '');
  try {
    requestSignal.throwIfAborted();
    let response;
    try {
      response = await fetch(endpoint, {
        method, body: payload, signal: requestSignal, redirect: 'manual', credentials: 'omit',
        cache: 'no-store', referrerPolicy: 'no-referrer',
        headers: { ...(payload === undefined ? {} : { 'Content-Type': 'application/json' }),
          ...(conn.token && path !== '/health' ? { Authorization: `Bearer ${conn.token}` } : {}) },
      });
    } catch { throw new ProviderError('network'); }
    requestSignal.throwIfAborted();
    checkAccess();
    // A redirect is a fault, not a network outage or a cache miss.
    if (response.type === 'opaqueredirect' || response.redirected || (response.url && response.url !== endpoint)
      || (response.status >= 300 && response.status < 400)) throw new ProviderError('http');
    if (!response.ok) {
      const { status } = response;
      // /v1 connection faults (network, auth, HTTP, malformed JSON/structure) stay distinct.
      // A client HTTP 404 is allowed as a cache miss only with the API error envelope;
      // no malformed response may authorize a paid cache fill.
      if (status === 404) {
        const data = await readJSON(response, requestSignal);
        requestSignal.throwIfAborted();
        checkAccess();
        if (Object.keys(data).length !== 1 || typeof data.error !== 'string' || !data.error.trim()) throw new ProviderError('structure');
      } else void response.body?.cancel().catch(() => {});
      if (status === 401 || status === 403) {
        // Admin-only denial does not revoke a use-only token's cache access.
        if (status === 401 || !(method === 'PUT' || ['/v1/import', '/v1/test'].includes(path))) denyAccess(conn);
        throw new ProviderAuthError(status);
      }
      throw new ProviderError(status === 408 ? 'timeout' : status === 429 ? 'rate' : status >= 500 ? 'server' : 'http', status);
    }
    const result = await readJSON(response, requestSignal, path === '/v1/changes' ? 4 * 1024 * 1024 + 1024 : MAX_BYTES);
    requestSignal.throwIfAborted();
    checkAccess();
    if (method === 'POST' && path === '/v1/import' && Number.isSafeInteger(result.added) && result.added > 0
      && shared() && sameConnection(copy?.conn, conn)) {
      copy.revision++;
      copy.memory.clear();
      noteSharedInventoryWrite();
    }
    return result;
  } catch (error) {
    throw signal?.aborted ? new ProviderError('cancelled') : timeout.aborted ? new ProviderError('timeout')
      : error instanceof ProviderError ? error : new ProviderError('structure');
  }
}

function requireContent(content) {
  if (!hashOK(content?.hash) || !Array.isArray(content.sections) || !content.sections.length || content.sections.length > 256
    || Array.from(content.sections).some((section, i) => !object(section) || section.id !== i
      || typeof section.text !== 'string' || typeof section.title !== 'string' || typeof section.kind !== 'string')) throw new ProviderError('structure');
}
function checkedSummary(record, content) {
  if (!object(record) || Object.keys(record).length !== 2 || record.hash !== content.hash || !Object.hasOwn(record, 'summary')) throw new ProviderError('structure');
  try { return validateSummary(record.summary, content.sections); } catch { throw new ProviderError('structure'); }
}
function checkCurrent(conn) {
  checkIdentity(conn.who);
  if (!shared() || normalize(setting('serviceUrl')) !== conn.url || savedToken(conn.url, conn.who) !== conn.token) throw new ProviderError('changed');
}
const sameConnection = (a, b) => a?.who === b.who && a.url === b.url && a.token === b.token;
const accessEvent = () => globalThis.document?.dispatchEvent(new Event('psh-shared-access-change'));
let copy, syncTimer, elected = () => false, inventoryRevision = 0;

function inventoryChanged() {
  inventoryRevision++;
  globalThis.document?.dispatchEvent(new Event('psh-inventory-change'));
}
export function sharedInventoryRevision() {
  scope();
  return inventoryRevision;
}
// Observed job completions also cover legacy services without a change feed.
export function noteSharedInventoryWrite() {
  inventoryChanged();
  scheduleSharedSync();
}

export function invalidateSharedAccess() {
  if (copy) inventoryRevision++;
  copy?.controller.abort();
  copy = undefined;
  clearTimeout(syncTimer);
  syncTimer = undefined;
}
function scope() {
  const conn = connection();
  if (!shared()) throw new ProviderError('changed');
  if (!conn.token) throw new ProviderAuthError(401);
  if (!sameConnection(copy?.conn, conn)) {
    invalidateSharedAccess();
    copy = { conn, controller: new AbortController(), memory: new Map(), reads: new Map(), revision: 0, access: 0, state: 'unknown' };
  }
  return copy;
}
function current(ctx, access = ctx.access) {
  checkCurrent(ctx.conn);
  if (ctx !== copy || ctx.controller.signal.aborted || access !== ctx.access) throw new ProviderError('changed');
}
function denyAccess(conn) {
  const ctx = copy;
  if (!sameConnection(ctx?.conn, conn)) return;
  try { current(ctx); } catch { return; }
  if (ctx.state !== 'denied') {
    ctx.access++;
    ctx.status = undefined;
    ctx.state = 'denied';
    ctx.authorized = ctx.usable = false;
    ctx.memory.clear();
    ctx.reads.clear();
    ctx.lastSync = undefined;
    accessEvent();
  }
}
const is404 = error => error?.status === 404 && error.category === 'http';
const offline = error => ['network', 'timeout', 'server'].includes(error?.category);
function markFault(ctx, error) {
  if (ctx !== copy || ctx.state === 'denied' || ['changed', 'cancelled'].includes(error?.category)) return;
  ctx.state = offline(error) ? 'offline' : 'error';
  ctx.status = undefined;
}
const combined = (ctx, signal) => signal ? AbortSignal.any([ctx.controller.signal, signal]) : ctx.controller.signal;
async function database(ctx) {
  ctx.db ??= (async () => {
    const tuple = JSON.stringify([ctx.conn.who, ctx.conn.url, ctx.conn.token]);
    const bytes = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(tuple));
    return new SpellCache(`${ID}.shared.${Array.from(new Uint8Array(bytes), byte => byte.toString(16).padStart(2, '0')).join('')}`);
  })();
  return ctx.db;
}
function legacyReady(data) {
  if (typeof data.providerUrl !== 'string' || typeof data.model !== 'string' || !data.model.trim()) return false;
  try {
    const url = new URL(data.providerUrl);
    // Old servers already validated their allowlist at save time, and recheck before accepting work.
    return ['https:', 'http:'].includes(url.protocol) && !url.username && !url.password && !url.hash;
  } catch { return false; }
}
export async function remoteStatus(signal) {
  const ctx = scope(), access = ctx.access;
  const options = { ...ctx.conn, signal: combined(ctx, signal) };
  try {
    let data, status;
    try { data = await service('/v1/status', options); }
    catch (error) {
      if (!is404(error)) throw error;
      data = await service('/v1/settings', options);
      if (typeof data.admin !== 'boolean') throw new ProviderError('structure');
      const providerReason = !legacyReady(data) ? 'config'
        : data.maxCost > 0 && !(data.inputPrice > 0 && data.outputPrice > 0) ? 'prices' : '';
      status = { admin: data.admin, ready: !providerReason, providerReason, total: null, legacy: true };
    }
    if (!status) {
      if (typeof data.admin !== 'boolean' || typeof data.ready !== 'boolean' || !Number.isSafeInteger(data.total) || data.total < 0) throw new ProviderError('structure');
      const providerReason = data.ready ? '' : ['config', 'prices', 'circuit', 'rate'].includes(data.providerReason) ? data.providerReason : 'unknown';
      status = { admin: data.admin, ready: data.ready, providerReason, total: data.total, legacy: false };
    }
    current(ctx, access);
    const inventoryStale = ctx.total !== undefined && ctx.total !== status.total;
    ctx.total = status.total;
    if (ctx.status?.legacy !== status.legacy) ctx.memory.clear();
    if (status.legacy) ctx.usable = false;
    ctx.status = status;
    ctx.modern = !status.legacy;
    if (!ctx.authorized) ctx.rebuild = true;
    ctx.authorized = true;
    if (status.legacy) ctx.state = 'legacy';
    else if (ctx.state !== 'syncing') ctx.state = 'online';
    if (inventoryStale) inventoryChanged();
    return status;
  } catch (error) { markFault(ctx, error); throw error; }
}
export function sharedProviderReady() {
  try { return scope().status?.ready === true; } catch { return false; }
}
export function sharedSyncStatus() {
  try {
    const { state, lastSync } = scope();
    return { state, lastSync, stale: lastSync !== undefined && (state !== 'online' || Date.now() - lastSync > 2 * SYNC_MS) };
  } catch { return { state: 'not-configured' }; }
}

function validatePage(data, previous) {
  const { cursor, more, reset, entries } = data;
  if (!cursor || !cursorOK(cursor) || typeof more !== 'boolean' || typeof reset !== 'boolean'
    || !Array.isArray(entries) || entries.length > 128 || (cursor === previous && (more || reset || entries.length))
    || (!previous && !reset)) throw new ProviderError('structure');
  const hashes = new Set();
  for (const entry of entries) {
    if (!object(entry) || Object.keys(entry).length !== 2 || !hashOK(entry.hash) || hashes.has(entry.hash)) throw new ProviderError('structure');
    hashes.add(entry.hash);
    try { if (entry.summary !== null) validateSummary(entry.summary); } catch { throw new ProviderError('structure'); }
  }
  return { cursor, more, reset, entries };
}
export async function syncSharedCache() {
  const ctx = scope();
  if (ctx.sync) return ctx.sync;
  const sync = async () => {
    const access = ctx.access, status = await remoteStatus(ctx.controller.signal);
    if (status.legacy) return;
    ctx.state = 'syncing';
    const db = await database(ctx);
    const checkpoint = await db.sharedCheckpoint();
    let cursor = checkpoint.cursor;
    if (!ctx.rebuild || ctx.access === 0) ctx.lastSync ??= checkpoint.lastSync;
    // On startup authenticate, then resume a trusted cursor from the same credential scope.
    // After a denial, require a new snapshot before the persisted copy is usable again.
    let rebuild = ctx.access > 0 && ctx.rebuild;
    for (let i = 0; i < 8; i++) {
      current(ctx, access);
      const requested = rebuild ? '' : cursor;
      const page = validatePage(await service('/v1/changes', { ...ctx.conn, signal: ctx.controller.signal, cursor: requested }), requested);
      current(ctx, access);
      const applied = await db.applyChanges(cursor, page);
      current(ctx, access);
      const changed = page.reset || page.entries.length > 0;
      if (applied && (changed || ctx.usable !== applied.usable)) { ctx.revision++; ctx.memory.clear(); }
      if (changed) inventoryChanged();
      if (!applied) throw new ProviderError('changed');
      ctx.usable = applied.usable;
      ctx.rebuild = rebuild = false;
      cursor = page.cursor;
      if (!page.more) {
        ctx.lastSync = applied.lastSync; ctx.state = 'online';
        return;
      }
    }
    // Yield between groups so sync does not monopolize the UI thread.
    ctx.again = true;
  };
  ctx.sync = sync().catch(error => { markFault(ctx, error); throw error; }).finally(() => {
    ctx.sync = undefined;
    if (ctx === copy && ctx.again) { ctx.again = false; scheduleSharedSync(); }
    if (ctx === copy) globalThis.document?.dispatchEvent(new Event('psh-shared-sync'));
  });
  return ctx.sync;
}
export function scheduleSharedSync() {
  if (!elected() || !shared() || !hasToken()) return;
  const ctx = scope();
  if (ctx.sync) { ctx.again = true; return; }
  if (syncTimer !== undefined) return;
  syncTimer = setTimeout(() => {
    syncTimer = undefined;
    if (elected() && shared() && hasToken()) void syncSharedCache().catch(() => {});
  }, 100);
}
export function startSharedSync(isElected) {
  elected = isElected;
  globalThis.addEventListener?.('online', scheduleSharedSync);
  const timer = setInterval(scheduleSharedSync, SYNC_MS);
  timer?.unref?.();
  scheduleSharedSync();
}

async function fetchRecord(content, ctx, signal) {
  try {
    const record = await service(`/v1/cache/${content.hash}`, { ...ctx.conn, signal });
    return { hash: content.hash, summary: checkedSummary(record, content) };
  } catch (error) { if (is404(error)) return null; throw error; }
}
function remember(ctx, record) {
  ctx.memory.delete(record.hash);
  if (ctx.memory.size >= 512) ctx.memory.delete(ctx.memory.keys().next().value);
  ctx.memory.set(record.hash, record);
}
async function resolvedRead(content, ctx, access) {
  const fast = ctx.modern && ctx.authorized && ctx.state !== 'error';
  if (fast) {
    const revision = ctx.revision;
    const memory = ctx.memory.get(content.hash);
    const saved = memory?.summary ?? (ctx.usable ? await database(ctx).then(db => db.getShared(content.hash, content.sections)).catch(() => null) : null);
    current(ctx, access);
    if (revision !== ctx.revision) return resolvedRead(content, ctx, access);
    if (saved) {
      const record = { hash: content.hash, summary: checkedSummary({ hash: content.hash, summary: saved }, content) };
      remember(ctx, record);
      return record.summary;
    }
  }
  // Old services stay server-first. Use an in-session mirror only for network failures,
  // and never after denied access. No full exports or warm-hit requests on new servers.
  const revision = ctx.revision;
  let record;
  try { record = await fetchRecord(content, ctx, ctx.controller.signal); }
  catch (error) {
    if (error.category === 'auth') throw error;
    current(ctx, access);
    if (error.category === 'network' && ctx.state !== 'denied' && !ctx.modern && ctx.memory.has(content.hash)) {
      try { return checkedSummary(ctx.memory.get(content.hash), content); } catch { /* Unusable mirror. */ }
    }
    markFault(ctx, error);
    throw error;
  }
  current(ctx, access);
  if (revision !== ctx.revision) return resolvedRead(content, ctx, access);
  if (!record) ctx.memory.delete(content.hash);
  else if (ctx.state !== 'denied') remember(ctx, record);
  // Cold hits will be persisted by the feed. Avoid racing a change-page transaction.
  return record?.summary ?? null;
}
export async function remoteGet(content, signal) {
  requireContent(content);
  const ctx = scope(), access = ctx.access;
  if (signal?.aborted) throw new ProviderError('cancelled');
  let pending = ctx.reads.get(content.hash);
  if (!pending) {
    pending = resolvedRead(content, ctx, access).finally(() => {
      if (ctx.reads.get(content.hash) === pending) ctx.reads.delete(content.hash);
    });
    ctx.reads.set(content.hash, pending);
  }
  const summary = await pending;
  current(ctx, access);
  if (signal?.aborted) throw new ProviderError('cancelled');
  return summary === null ? null : checkedSummary({ hash: content.hash, summary }, content);
}
export function toItem(content, name = '') {
  requireContent(content);
  if (typeof name !== 'string') throw new ProviderError('structure');
  try {
    const { sections, context } = transport(content);
    return { hash: content.hash, name, sections, context };
  } catch { throw new ProviderError('structure'); }
}
function jobState(job, id, force) {
  const counts = ['pending', 'skipped', 'failed', 'completed', 'uncertain'].map(key => job[key]);
  if (job.id !== id || job.kind !== (force ? 'manual' : 'live') || job.force !== force
    || !['pending', 'running', 'paused', 'completed', 'failed', 'cancelled', 'uncertain'].includes(job.state)
    || job.total !== 1 || !counts.every(n => Number.isInteger(n) && n >= 0 && n <= 1)
    || counts.reduce((a, b) => a + b, 0) > 1) throw new ProviderError('structure');
  return job.state;
}
function wait(signal) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(new ProviderError('cancelled'));
    const abort = () => { clearTimeout(timer); reject(new ProviderError('cancelled')); };
    const timer = setTimeout(() => { signal?.removeEventListener('abort', abort); resolve(); }, 1000);
    signal?.addEventListener('abort', abort, { once: true });
  });
}
export async function remoteGenerate(content, { force = false, signal, name = '' } = {}) {
  const ctx = scope(), conn = ctx.conn, access = ctx.access;
  const item = toItem(content, name);
  if (typeof force !== 'boolean' || !globalThis.crypto?.randomUUID) throw new ProviderError('config');
  const key = `${ID}.receipt.${JSON.stringify([conn.who, conn.url, content.hash])}`;
  const timeout = AbortSignal.timeout(5 * 60_000);
  const jobSignal = AbortSignal.any([combined(ctx, signal), timeout]);
  try {
    current(ctx, access);
    jobSignal.throwIfAborted();
    let receipt;
    try { receipt = JSON.parse(localStorage.getItem(key)); } catch { throw new ProviderError('cache'); }
    if (receipt !== null && (!/^[a-f0-9-]{36}$/.test(receipt?.id) || typeof receipt.force !== 'boolean')) throw new ProviderError('cache');
    const { id, force: submittedForce } = receipt ?? { id: crypto.randomUUID(), force };
    const poll = () => service(`/v1/jobs/${id}`, { ...conn, signal: jobSignal });
    const post = () => service('/v1/jobs', { ...conn, method: 'POST', body: { id, kind: submittedForce ? 'manual' : 'live', force: submittedForce, items: [item] }, signal: jobSignal });
    let job;
    if (receipt) {
      try { job = await poll(); }
      catch (error) {
        if (!is404(error) || !force) throw error;
        // Explicitly confirmed recovery may reuse the lost submission's ID, never a new ID.
        current(ctx, access);
      }
    } else {
      // Fail closed if the recovery receipt cannot be persisted before charging.
      try { localStorage.setItem(key, JSON.stringify({ id, force: submittedForce })); }
      catch { throw new ProviderError('cache'); }
    }
    if (!job) job = await post();
    while (true) {
      current(ctx, access);
      jobSignal.throwIfAborted();
      const state = jobState(job, id, submittedForce);
      if (state === 'completed' && job.completed + job.skipped === 1) {
        if (job.completed) inventoryChanged();
        scheduleSharedSync();
        const record = await fetchRecord(content, ctx, jobSignal);
        current(ctx, access);
        jobSignal.throwIfAborted();
        if (!record) throw new ProviderError('structure');
        localStorage.removeItem(key);
        ctx.revision++;
        remember(ctx, record);
        return record.summary;
      }
      // Ambiguous and paused outcomes require existing job controls, never another charge.
      if (!['pending', 'running'].includes(state)) {
        if (['failed', 'cancelled'].includes(state) && job.uncertain === 0) localStorage.removeItem(key);
        throw new ProviderError(state === 'cancelled' ? 'cancelled' : 'server');
      }
      await wait(jobSignal);
      current(ctx, access);
      jobSignal.throwIfAborted();
      job = await poll();
    }
  } catch (error) {
    if (signal?.aborted) throw new ProviderError('cancelled');
    if (timeout.aborted) throw new ProviderError('timeout');
    if (error?.category === 'auth') throw error;
    checkCurrent(conn);
    throw error instanceof ProviderError ? error : new ProviderError('cache');
  }
}
