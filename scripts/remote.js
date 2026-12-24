import { ProviderError, ProviderAuthError, transport, validateProviderUrl, validateProviderKey } from './provider.js';
import { validateSummary } from './summary.js';

const ID = 'pf2e-chat-card-clarity';
const MAX_BYTES = 32 * 1024 * 1024;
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
    if (clear) localStorage.removeItem(slot(who));
    else {
      const base = normalize(url);
      if (token) localStorage.setItem(slot(who), JSON.stringify({ url: base, token }));
      else if (!savedToken(base, who)) localStorage.removeItem(slot(who));
    }
  } catch { throw new ProviderError('config'); }
}
function connection(url = setting('serviceUrl'), token) {
  const who = identity(), base = normalize(url);
  return { who, url: base, token: token === undefined ? savedToken(base, who) : tokenValue(token) };
}
function checkIdentity(who) {
  if (identity() !== who) throw new ProviderError('changed');
}
async function readJSON(response, signal) {
  if (!response.body) throw new ProviderError('json');
  const reader = response.body.getReader(), decoder = new TextDecoder('utf-8', { fatal: true });
  let bytes = 0, text = '';
  try {
    while (true) {
      const { done, value } = await reader.read();
      signal.throwIfAborted();
      if (done) break;
      bytes += value.byteLength;
      if (bytes > MAX_BYTES) throw new ProviderError('oversized');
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

export async function service(path, { method = 'GET', body, signal, url, token } = {}) {
  const conn = connection(url, token);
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
  const endpoint = conn.url + path;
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
    checkIdentity(conn.who);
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
        checkIdentity(conn.who);
        if (Object.keys(data).length !== 1 || typeof data.error !== 'string' || !data.error.trim()) throw new ProviderError('structure');
      } else void response.body?.cancel().catch(() => {});
      if (status === 401 || status === 403) throw new ProviderAuthError(status);
      throw new ProviderError(status === 408 ? 'timeout' : status === 429 ? 'rate' : status >= 500 ? 'server' : 'http', status);
    }
    const result = await readJSON(response, requestSignal);
    requestSignal.throwIfAborted();
    checkIdentity(conn.who);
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
// Browser-local, quota-bounded best-effort mirror, separate from local provider cache.
const mirrorKey = (conn, hash) => `${ID}.serviceMirror.${JSON.stringify([conn.who, conn.url, hash])}`;
function checkCurrent(conn) {
  checkIdentity(conn.who);
  if (!shared() || normalize(setting('serviceUrl')) !== conn.url || savedToken(conn.url, conn.who) !== conn.token) throw new ProviderError('changed');
}
async function getSummary(content, conn, signal, mirror) {
  checkCurrent(conn);
  const key = mirrorKey(conn, content.hash);
  const path = `/v1/cache/${content.hash}`;
  let record;
  try { record = await service(path, { ...conn, signal }); }
  catch (error) {
    checkCurrent(conn);
    if (error instanceof ProviderError && error.status === 404 && error.category === 'http') {
      try { localStorage.removeItem(key); } catch { /* Best effort. */ }
      return null;
    }
    if (mirror && error instanceof ProviderError && error.category === 'network' && !signal?.aborted) {
      try { return checkedSummary(JSON.parse(localStorage.getItem(key)), content); } catch { /* No valid mirror: propagate outage. */ }
    }
    throw error;
  }
  checkCurrent(conn);
  const summary = checkedSummary(record, content);
  try { localStorage.setItem(key, JSON.stringify({ hash: content.hash, summary })); } catch { /* Quota or storage unavailable. */ }
  return summary;
}
export async function remoteGet(content, signal) {
  requireContent(content);
  const conn = connection();
  const summary = await getSummary(content, conn, signal, true);
  checkCurrent(conn);
  if (signal?.aborted) throw new ProviderError('cancelled');
  return summary;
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
  const conn = connection();
  const item = toItem(content, name);
  if (typeof force !== 'boolean' || !globalThis.crypto?.randomUUID) throw new ProviderError('config');
  const id = crypto.randomUUID();
  checkCurrent(conn);
  // Bound the entire client wait, not the persistent server job. Only explicit job controls stop it.
  const timeout = AbortSignal.timeout(5 * 60_000);
  const jobSignal = signal ? AbortSignal.any([signal, timeout]) : timeout;
  try {
    let job = await service('/v1/jobs', { ...conn, method: 'POST', body: { id, kind: force ? 'manual' : 'live', force, items: [item] }, signal: jobSignal });
    while (true) {
      checkCurrent(conn);
      jobSignal.throwIfAborted();
      const state = jobState(job, id, force);
      // A concurrent world may fill the cache even for a forced job.
      if (state === 'completed' && job.completed + job.skipped === 1) {
        const summary = await getSummary(content, conn, jobSignal, false);
        checkCurrent(conn);
        jobSignal.throwIfAborted();
        if (summary) return summary;
        throw new ProviderError('structure');
      }
      // Paused jobs require explicit controls; never hold a live queue slot waiting for resume.
      if (!['pending', 'running'].includes(state)) throw new ProviderError(state === 'cancelled' ? 'cancelled' : 'server');
      await wait(jobSignal);
      checkCurrent(conn);
      jobSignal.throwIfAborted();
      job = await service(`/v1/jobs/${id}`, { ...conn, signal: jobSignal });
    }
  } catch (error) {
    checkCurrent(conn);
    if (signal?.aborted) throw new ProviderError('cancelled');
    if (timeout.aborted) throw new ProviderError('timeout');
    throw error;
  }
}
