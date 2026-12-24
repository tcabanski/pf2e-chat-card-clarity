import { ID, cache, localConfig, isDesignatedGM, beginLocalBatch, endLocalBatch } from './runtime.js';
import { shared, service, toItem, remoteStatus, scheduleSharedSync, sharedInventoryRevision } from './remote.js';
import { spellContent } from './content.js';
import { publicSpellSource } from './sharing.js';
import { requestSummary, validateProviderConfig, ProviderError, safeReason } from './provider.js';
import { validateSummary } from './summary.js';

const PACK = 'pf2e.spells-srd';
export const MAX_ITEMS = 5000;
const MAX_BYTES = 32 * 1024 * 1024, BATCH = 100, MAX_ACTIVITY = 30;
const hashPattern = /^s4:[a-f0-9]{64}$/;
const setting = name => game.settings.get(ID, name);
const changed = 'Processing permission or settings changed. Resume explicitly.';
const interrupted = 'Interrupted provider request; charge is unknown. Retry explicitly.';
const cacheFailure = 'Spell cache unavailable. Resume after storage is restored.';
const active = state => state === 'pending' || state === 'running';
const pending = item => ['pending', 'calling', 'saving'].includes(item.state);
const number = value => Number.isFinite(Number(value)) ? Math.max(0, Number(value)) : 0;
const scans = new WeakMap(), runs = new Map();
let db, timer, listening = false, ticking = false, generation = 0;

function scope() {
  if (!game.user?.isGM || !isDesignatedGM() || !game.world?.id || !game.user.id) throw new Error('Only the elected processing GM can manage jobs.');
  const remote = shared();
  return JSON.stringify([game.world.id, game.user.id, remote ? 'shared' : 'local', remote ? setting('serviceUrl') : '']);
}
function check(expected) {
  if (scope() !== expected) throw new ProviderError('changed');
}

const activityEvents = new Set(['scan-started', 'scan-completed', 'scan-cancelled', 'scan-failed', 'confirming', 'not-confirmed', 'nothing-selected',
  'preparing', 'sending', 'submitted', 'submission-unconfirmed', 'submission-failed', 'submission-rejected', 'submission-storage',
  'submission-stale', 'submission-config', 'submission-prices', 'submission-circuit', 'submission-rate', 'submission-offline', 'submission-auth', 'pause', 'resume', 'cancel', 'retry', 'action-failed', 'job-attention',
  'pending', 'running', 'paused', 'completed', 'failed', 'uncertain', 'cancelled']);
const jobStates = new Set(['pending', 'running', 'paused', 'completed', 'failed', 'uncertain', 'cancelled']);
const jobId = id => typeof id === 'string' && /^[a-f0-9-]{36}$/i.test(id);
function validRemoteJob(job) {
  return jobId(job?.id) && jobStates.has(job.state) && ['bulk', 'live', 'manual'].includes(job.kind) && typeof job.force === 'boolean' &&
    ['total', 'pending', 'skipped', 'completed', 'failed', 'uncertain', 'inputTokens', 'outputTokens', 'elapsedMs'].every(key => Number.isSafeInteger(job[key]) && job[key] >= 0) &&
    ['pending', 'skipped', 'completed', 'failed', 'uncertain'].reduce((sum, key) => sum + job[key], 0) <= job.total &&
    typeof job.usageKnown === 'boolean' && Number.isFinite(job.cost) && job.cost >= 0 &&
    (job.failures == null || Array.isArray(job.failures) && job.failures.every(row => typeof row?.reason === 'string'));
}
export const activityScope = scope;
const tokenSlot = () => `${ID}.serviceToken.${JSON.stringify([game.world?.id, game.user?.id])}`;
function tokenGuard() {
  const key = tokenSlot(), store = globalThis.localStorage, saved = store.getItem(key);
  // Check the stored value before the queued cross-tab storage notification arrives.
  return () => store.getItem(key) === saved;
}
export function workflowGuard() {
  watchPermissions();
  const identity = scope(), epoch = generation;
  let tokenCurrent;
  try { tokenCurrent = shared() ? tokenGuard() : () => true; } catch { return () => false; }
  return () => { try { return generation === epoch && scope() === identity && tokenCurrent(); } catch { return false; } };
}
// Recent activity is not an audit trail; the job store remains authoritative.
const activityKey = async identity => `${ID}.activity.${await digest(identity)}`;
function readActivity(key) {
  const stored = localStorage.getItem(key);
  let entries;
  try { entries = JSON.parse(stored); } catch { return []; }
  return Array.isArray(entries) ? entries.slice(0, MAX_ACTIVITY).filter(row => row && activityEvents.has(row.event) &&
    Number.isSafeInteger(row.at) && (row.id === undefined || jobId(row.id))).map(({ at, event, id }) => ({ at, event, id })) : [];
}
export async function listActivity(identity = scope()) {
  const key = await activityKey(identity);
  check(identity);
  return readActivity(key);
}
export async function recordActivity(identity, event, id) {
  if (!activityEvents.has(event) || id !== undefined && !jobId(id)) return;
  try {
    const at = Date.now(), key = await activityKey(identity);
    check(identity);
    const rows = readActivity(key);
    if (id && rows.find(row => row.id === id)?.event === event) return;
    localStorage.setItem(key, JSON.stringify([{ at, event, id }, ...rows].slice(0, MAX_ACTIVITY)));
  } catch { /* Activity storage never blocks jobs or creates another paid request. */ }
}
async function digest(text) {
  return Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text))), b => b.toString(16).padStart(2, '0')).join('');
}
const inventoryVersion = remote => remote ? sharedInventoryRevision() : cache.inventoryRevision;
const missingPrices = ({ maxCost, inputPrice, outputPrice }) => maxCost > 0 && !(inputPrice > 0 && outputPrice > 0);
const priceMessage = 'Both input and output prices are required for a cost budget.';
export function localReadiness(context) {
  try {
    validateProviderConfig(context?.config ?? localConfig());
    const limits = context?.limits ?? Object.fromEntries(['maxCost', 'inputPrice', 'outputPrice'].map(k => [k, number(setting(k))]));
    return missingPrices(limits) ? { ready: false, providerReason: 'prices' } : { ready: true, providerReason: '' };
  } catch { return { ready: false, providerReason: 'config' }; }
}
export function requireLocalReady(context) {
  const { ready, providerReason } = localReadiness(context);
  if (!ready) {
    throw Object.assign(providerReason === 'prices' ? new Error(priceMessage) : new ProviderError('config'), { providerReason });
  }
}
function snapshot(inventory = false) {
  watchPermissions();
  const identity = scope(), remote = shared();
  const inventoryRevision = inventory ? inventoryVersion(remote) : undefined;
  if (remote) return { identity, remote, generation, tokenCurrent: tokenGuard(), inventoryRevision };
  const config = localConfig();
  const limits = Object.fromEntries(['rpm', 'maxTokens', 'maxCost', 'inputPrice', 'outputPrice', 'maxMinutes'].map(k => [k, number(setting(k))]));
  limits.concurrency = Math.min(4, Math.max(1, Math.trunc(number(setting('concurrency'))) || 1));
  limits.retryOnce = setting('retryOnce') !== false;
  return { identity, generation, remote, config, limits, inventoryRevision, revision: JSON.stringify([config.url, config.key, config.model, config.reasoningEffort, config.summaryPrompt, config.requestTimeout, limits]) };
}
function verify(context, inventory = false) {
  check(context.identity);
  if (context.generation !== generation || (context.remote ? !context.tokenCurrent() : snapshot().revision !== context.revision)
    || (inventory && context.inventoryRevision !== inventoryVersion(context.remote))) throw new ProviderError('changed');
}
function valid(context, inventory = false) { try { verify(context, inventory); return true; } catch { return false; } }
function pack() {
  const result = game.packs.get(PACK);
  if (!result || result.collection && result.collection !== PACK || result.metadata?.packageName && result.metadata.packageName !== 'pf2e') throw new Error('The PF2e spells compendium is unavailable.');
  return result;
}
async function readSource(item, id, context, expected) {
  verify(context);
  if (!item || (item.id ?? item._id) !== id || item.pack && item.pack !== PACK) return null;
  if (context.remote && !publicSpellSource(item.system?.description?.value)) return null;
  const c = context.config;
  let content;
  try { content = await spellContent(item, c?.summaryPrompt, c?.model, c?.reasoningEffort); }
  catch { /* Unsupported spell markup: do not submit it. */ }
  verify(context);
  if (!content || !hashPattern.test(content.hash) || expected && content.hash !== expected) return null;
  return { item, content };
}
async function source(id, context, expected) {
  verify(context);
  return readSource(await pack().getDocument(id), id, context, expected);
}
const cacheGet = content => cache.get(content.hash, content.sections, content.legacyHash);
async function batchDocuments(compendium, ids) {
  const query = [...new Set(ids.filter(id => typeof id === 'string' && id))];
  const docs = query.length ? await compendium.getDocuments({ _id__in: query }) : [];
  return new Map(docs.map(doc => [doc.id ?? doc._id, doc]));
}

async function lookup(hashes, context, signal) {
  const response = await service('/v1/lookup', { method: 'POST', body: { hashes }, signal });
  verify(context);
  const requested = new Set(hashes);
  if (!Array.isArray(response?.hits) || response.hits.some(hash => !requested.has(hash))) throw new Error('Invalid cache lookup response.');
  return new Set(response.hits);
}

export async function scan({ force = false, signal, onProgress, current = () => true } = {}) {
  const context = snapshot(true), compendium = pack();
  const checkScan = () => {
    signal?.throwIfAborted();
    if (!current()) throw new ProviderError('changed');
    verify(context, true);
  };
  const entries = Array.from((await compendium.getIndex()).values());
  checkScan();
  const seen = new Set(), candidates = [], missing = [], cached = [];
  let duplicate = 0, unsupported = 0;
  for (let offset = 0; offset < entries.length; offset += BATCH) {
    onProgress?.(offset, entries.length);
    checkScan();
    const ids = entries.slice(offset, offset + BATCH).map(entry => entry._id ?? entry.id);
    const byId = await batchDocuments(compendium, ids);
    checkScan();
    const batch = [];
    for (const id of ids) {
      const found = await readSource(byId.get(id), id, context);
      checkScan();
      if (!found) { unsupported++; continue; }
      const { content } = found;
      if (seen.has(content.hash)) { duplicate++; continue; }
      seen.add(content.hash);
      const entry = { id, hash: content.hash };
      candidates.push(entry);
      if (context.remote) batch.push(entry);
      else if (await cacheGet(content) !== null) cached.push(entry);
      else missing.push(entry);
      checkScan();
    }
    if (batch.length) {
      const hits = await lookup(batch.map(item => item.hash), context, signal);
      checkScan();
      for (const item of batch) {
        if (hits.has(item.hash)) cached.push(item);
        else missing.push(item);
      }
    }
  }
  onProgress?.(entries.length, entries.length);
  checkScan();
  const items = force ? candidates : missing;
  const result = Object.freeze({ total: entries.length, skipped: entries.length - items.length,
    eligible: candidates.length, cached: cached.length, missing: missing.length, duplicate, unsupported,
    items: Object.freeze(items.map(item => Object.freeze({ ...item }))) });
  scans.set(result, { context, candidates, missing, cached });
  return result;
}

export function scanCurrent(result) {
  const saved = scans.get(result);
  return Boolean(saved && valid(saved.context, true));
}

export async function sharedImportEntries(result, data, { signal, current = () => true } = {}) {
  const saved = scans.get(result);
  if (!saved?.context.remote || !Array.isArray(data) || data.length > 50_000) throw new Error('Scan the shared cache and choose a valid export.');
  const { context, missing } = saved;
  const input = new Map(data.filter(entry => typeof entry?.hash === 'string' && hashPattern.test(entry.hash)).map(entry => [entry.hash, entry.summary]));
  const candidates = missing.filter(entry => input.has(entry.hash)), eligible = [];
  await readBatchSources(candidates, context, (entry, found) => {
    if (!found) return;
    try { eligible.push({ hash: entry.hash, summary: validateSummary(input.get(entry.hash), found.content.sections) }); }
    catch { /* Invalid or mismatched summaries are never transferred. */ }
  }, () => { signal?.throwIfAborted(); return current(); });
  return eligible;
}

async function readBatchSources(items, context, use, current) {
  const compendium = pack();
  const checkBatch = () => {
    verify(context);
    if (!current()) throw new ProviderError('changed');
  };
  checkBatch();
  for (let i = 0; i < items.length; i += BATCH) {
    const batch = items.slice(i, i + BATCH), docs = await batchDocuments(compendium, batch.map(item => item.id));
    checkBatch();
    for (const entry of batch) {
      const found = await readSource(docs.get(entry.id), entry.id, context, entry.hash);
      checkBatch();
      use(entry, found);
    }
  }
}

function open() {
  if (!db) db = new Promise((resolve, reject) => {
    const request = indexedDB.open(`${ID}-jobs`, 1);
    request.onupgradeneeded = () => request.result.createObjectStore('jobs', { keyPath: 'id' });
    request.onsuccess = () => {
      const connection = request.result;
      connection.onversionchange = () => { connection.close(); db = undefined; };
      resolve(connection);
    };
    request.onerror = () => reject(new Error('Job storage unavailable.'));
  }).catch(error => { db = undefined; throw error; });
  return db;
}
async function transaction(mode, operation, id) {
  const connection = await open();
  return new Promise((resolve, reject) => {
    const tx = connection.transaction('jobs', mode);
    let result, failure;
    tx.oncomplete = () => resolve(result);
    tx.onabort = () => reject(failure ?? new Error('Job storage transaction failed.'));
    const store = tx.objectStore('jobs');
    const read = id === undefined ? store.getAll() : store.get(id);
    read.onsuccess = () => {
      try { result = operation(id === undefined ? read.result : read.result ? [read.result] : [], store); }
      catch (error) { failure = error; tx.abort(); }
    };
  });
}
const records = key => transaction('readonly', rows => rows.filter(row => row.scope === key));
const update = (key, id, change, all = false) => transaction('readwrite', (rows, store) => {
  const job = rows.find(row => row.id === id && row.scope === key);
  if (!job) throw new Error('Job not found.');
  change(job, rows);
  job.updatedAt = Date.now();
  store.put(job);
  return job;
}, all ? undefined : id);
function stop(job, state, reason = '') {
  if (job.started) job.elapsedMs += Math.max(0, Date.now() - job.started);
  job.started = 0;
  job.state = state;
  job.reason = reason;
}
function finish(job) {
  if (job.items.some(pending)) return;
  const uncertain = job.items.some(item => item.state === 'uncertain');
  const failed = job.items.some(item => item.state === 'failed');
  if (!active(job.state) && !(job.state === 'paused' && !uncertain && !failed)) return;
  stop(job, uncertain ? 'uncertain' : failed ? 'failed' : 'completed', uncertain ? interrupted : failed ? 'Some spells failed. Retry explicitly.' : '');
}
function publicJob(job) {
  const counts = { pending: 0, skipped: 0, failed: 0, completed: 0, uncertain: 0 };
  for (const item of job.items) counts[job.remote && job.state === 'uncertain' ? 'uncertain' : pending(item) ? 'pending' : item.state]++;
  return { id: job.id, kind: 'bulk', force: job.force, state: job.state, total: job.items.length, ...counts,
    submissionUnconfirmed: Boolean(job.remote && job.state === 'uncertain'), inFlight: job.items.filter(item => item.state === 'calling').length,
    inputTokens: job.inputTokens, outputTokens: job.outputTokens, usageKnown: job.usageKnown, costKnown: job.costKnown === true, cost: job.cost,
    elapsedMs: job.elapsedMs + (job.started ? Math.max(0, Date.now() - job.started) : 0), reason: job.reason,
    failures: job.items.filter(item => ['failed', 'uncertain'].includes(item.state)).map(item => ({ name: item.name ?? 'Spell', reason: item.reason })) };
}
function newJob(key, items, force, remote = false) {
  return { id: crypto.randomUUID(), scope: key, created: Date.now(), remote, force, state: 'pending', reason: '',
    items: items.map(item => ({ ...item, state: 'pending' })),
    inputTokens: 0, outputTokens: 0, usageKnown: true, costKnown: true, cost: 0, elapsedMs: 0, started: 0, calls: [], streak: 0, nextAt: 0 };
}
function choose(items, limit) {
  if (!Number.isSafeInteger(limit) || limit < 0 || limit > MAX_ITEMS) throw new Error('Invalid job limit.');
  const count = limit ? Math.min(limit, items.length) : items.length;
  if (count > MAX_ITEMS) throw new Error('Select a limit of at most 5000 spells.');
  // Midpoints of evenly spaced strata across the original full pack, not just its first page.
  return Array.from({ length: count }, (_, i) => items[Math.floor((i + 0.5) * items.length / count)]);
}
async function remoteBody(job, context, current) {
  const items = [];
  await readBatchSources(job.items, context, (_, found) => {
    if (!found) throw new Error('Compendium changed. Scan again before submitting.');
    items.push(toItem(found.content, found.item.name));
  }, current);
  const body = { id: job.id, kind: 'bulk', force: job.force, items };
  if (new TextEncoder().encode(JSON.stringify(body)).byteLength > MAX_BYTES) throw new Error('Job exceeds 32 MiB. Select a smaller limit.');
  return body;
}
class SubmissionError extends Error {
  constructor(event) { super(event); this.event = event; }
}

async function sendRemote(job, context, body, replay = false) {
  try { verify(context); } catch (error) {
    if (!replay) await transaction('readwrite', (_, store) => store.delete(job.id)).catch(() => {});
    throw error;
  }
  // The receipt is durable before POST. Only a definite initial rejection releases its ID.
  let result;
  try {
    result = await service('/v1/jobs', { method: 'POST', body });
    if (!validRemoteJob(result) || result.id !== job.id || result.kind !== 'bulk' || result.force !== job.force || result.total !== body.items.length) throw new Error('Invalid job response.');
  } catch (error) {
    if (!replay && error instanceof ProviderError && [400, 401, 403, 404, 405, 413, 415, 422, 429].includes(error.status)) {
      await transaction('readwrite', (_, store) => store.delete(job.id));
      throw new SubmissionError(error.category === 'auth' ? 'submission-auth' : 'submission-rejected');
    }
    return publicJob(job);
  }
  // A known acceptance is still an acceptance if browser cleanup fails.
  await transaction('readwrite', (_, store) => store.delete(job.id)).catch(() => {});
  if (valid(context)) scheduleSharedSync();
  return result;
}
async function requireRemoteReady(context, resume = false) {
  verify(context);
  const status = await remoteStatus();
  verify(context);
  if (!status.ready && !(resume && status.providerReason === 'circuit')) {
    throw Object.assign(new ProviderError('config'), { providerReason: status.providerReason });
  }
}

export async function submit(scanResult, { force = false, overwriteOnly = false, limit = 0, current = () => true } = {}) {
  const saved = scans.get(scanResult);
  if (!saved) throw new ProviderError('changed');
  const { context } = saved;
  verify(context, true);
  const items = choose(force ? overwriteOnly ? saved.cached : saved.candidates : saved.missing, limit);
  if (!items.length) throw new Error('No spells selected.');
  if (!context.remote) {
    if (!navigator.locks) throw new Error('Browser job locking unavailable.');
    requireLocalReady(context);
  }
  const key = await digest(context.identity);
  const job = newJob(key, items, Boolean(force), context.remote);
  const body = context.remote ? await remoteBody(job, context, current) : null;
  if (body) await requireRemoteReady(context);
  verify(context, true);
  if (!current()) throw new ProviderError('changed');
  if (context.remote) stop(job, 'uncertain', 'Submission not confirmed. Check server jobs or retry the same submission.');
  await recordActivity(context.identity, 'preparing', job.id);
  try {
    await transaction('readwrite', (rows, store) => {
      verify(context, true);
      if (!current()) throw new ProviderError('changed');
      const hashes = new Set(items.map(item => item.hash));
      if (rows.some(row => row.scope === key && row.items.some(item => hashes.has(item.hash) && (pending(item) && row.state !== 'cancelled' || item.state === 'uncertain')))) {
        throw new SubmissionError('submission-failed');
      }
      store.add(job);
    });
  } catch (error) {
    if (error instanceof ProviderError || error instanceof SubmissionError) throw error;
    throw new SubmissionError('submission-storage');
  }
  scans.delete(scanResult);
  if (context.remote) {
    await recordActivity(context.identity, 'sending', job.id);
    try {
      const result = await sendRemote(job, context, body);
      await recordActivity(context.identity, result.submissionUnconfirmed ? 'submission-unconfirmed' : 'submitted', job.id);
      return result;
    } catch (error) {
      if (error instanceof SubmissionError) await recordActivity(context.identity, error.event, job.id);
      throw error;
    }
  }
  await recordActivity(context.identity, 'submitted', job.id);
  if (valid(context)) {
    runs.set(job.id, context);
    startJobs();
  }
  return publicJob(job);
}

function budget(job, limits) {
  if (limits.maxCost && (!limits.inputPrice || !limits.outputPrice)) return 'Both input and output prices are required for a cost budget.';
  if ((limits.maxTokens || limits.maxCost) && !job.usageKnown) return 'Provider usage is unknown. Cannot enforce token or cost budgets.';
  if (limits.maxTokens && job.inputTokens + job.outputTokens >= limits.maxTokens) return 'Token budget reached.';
  if (limits.maxCost && job.cost >= limits.maxCost) return 'Cost budget reached.';
  if (limits.maxMinutes && job.elapsedMs + (job.started ? Date.now() - job.started : 0) >= limits.maxMinutes * 60000) return 'Time budget reached.';
  return '';
}
function account(job, usage, estimate, limits) {
  const known = usage && Number.isSafeInteger(usage.inputTokens) && usage.inputTokens >= 0 && Number.isSafeInteger(usage.outputTokens) && usage.outputTokens >= 0;
  const input = known ? usage.inputTokens : estimate.inputTokens, output = known ? usage.outputTokens : estimate.outputTokens;
  job.usageKnown &&= Boolean(known);
  job.costKnown = job.costKnown === true && limits.inputPrice > 0 && limits.outputPrice > 0;
  job.inputTokens += input;
  job.outputTokens += output;
  job.cost += (input * limits.inputPrice + output * limits.outputPrice) / 1000000;
}
function pause(job, reason) { if (active(job.state)) stop(job, 'paused', reason); }
async function work(key, job, entry, context) {
  const change = fn => update(key, job.id, row => fn(row, row.items.find(item => item.id === entry.id)));
  let found;
  try { found = await source(entry.id, context, entry.hash); }
  catch { await change(row => pause(row, valid(context) ? 'Compendium unavailable. Resume to try again.' : changed)); return; }
  if (!found) {
    await change((row, item) => {
      if (item.state === 'saving') pause(row, 'Spell source changed; saved response cannot be applied.');
      else { item.state = 'failed'; item.reason = 'Spell source changed or is unavailable.'; finish(row); }
    });
    return;
  }
  const { content } = found;
  const { limits } = context;
  const save = async summary => {
    try {
      verify(context);
      validateSummary(summary, content.sections);
      await cache.put(content.hash, content.sections, summary);
      await change((row, item) => { item.state = 'completed'; delete item.summary; delete item.reason; finish(row); });
    } catch { await change(row => pause(row, valid(context) ? cacheFailure : changed)); }
  };
  if (entry.state === 'saving') { await save(entry.summary); return; }
  let hit;
  try { hit = await cacheGet(content); verify(context); }
  catch { await change(row => pause(row, valid(context) ? cacheFailure : changed)); return; }
  if (!job.force && hit !== null) {
    await change((row, item) => { if (active(row.state) && item.state === 'pending') { item.state = 'skipped'; finish(row); } });
    return;
  }
  const estimate = { inputTokens: Math.ceil((JSON.stringify([content.sections, content.context]).length + (context.config.summaryPrompt?.length ?? 0) + 4000) / 4), outputTokens: 8192 };
  let claimed = false;
  await change((row, item) => {
    if (!active(row.state) || item.state !== 'pending') return;
    if (!valid(context)) { pause(row, changed); return; }
    const reason = budget(row, limits);
    if (reason) { pause(row, reason); return; }
    const now = Date.now();
    row.calls = row.calls.filter(time => time > now - 60000);
    if (row.nextAt > now || limits.rpm && row.calls.length >= Math.max(1, Math.floor(limits.rpm))) return;
    row.calls.push(now);
    item.state = 'calling';
    item.estimate = estimate;
    claimed = true;
  });
  if (!claimed) return;
  // The durable calling marker precedes the only paid boundary. Never auto-replay it.
  if (!valid(context)) {
    await change((row, item) => { item.state = 'pending'; delete item.estimate; pause(row, changed); });
    return;
  }
  const controller = new AbortController();
  const watch = setInterval(() => { if (!valid(context)) controller.abort(); }, 100);
  let summary, usage, failure;
  try {
    summary = validateSummary(await requestSummary(content, { ...context.config, debugLogging: false, onUsage: value => { usage = value; } }, controller.signal), content.sections);
    estimate.outputTokens = Math.ceil(JSON.stringify(summary).length / 4);
  } catch (error) { failure = error; }
  finally { clearInterval(watch); }
  await change((row, item) => {
    const authorized = valid(context);
    const category = failure?.category;
    const rate = failure instanceof ProviderError && failure.status === 429;
    const auth = failure instanceof ProviderError && category === 'auth';
    if (!rate && !auth) account(row, usage, estimate, limits);
    delete item.estimate;
    if (!failure) {
      item.state = 'saving'; item.summary = summary; row.streak = 0; delete item.reason;
      if (!authorized) pause(row, changed);
      else if (!row.usageKnown && (limits.maxTokens || limits.maxCost)) pause(row, budget(row, limits));
      return;
    }
    if (!authorized || ['timeout', 'network', 'server', 'cancelled'].includes(category) || !(failure instanceof ProviderError)) {
      item.state = 'uncertain'; item.reason = interrupted;
      if (active(row.state)) stop(row, 'uncertain', authorized ? interrupted : changed);
      return;
    }
    row.streak++;
    const delay = Math.min(30000, Math.max(500 * 2 ** Math.min(row.streak - 1, 6), number(failure.retryAfter)));
    row.nextAt = Math.max(row.nextAt, Date.now() + delay);
    if (auth) { item.state = 'failed'; item.reason = safeReason(failure); pause(row, item.reason); }
    else if (rate && limits.retryOnce && !item.retried && failure.retryAfter <= 30000) { item.retried = true; item.state = 'pending'; }
    else { item.state = 'failed'; item.reason = safeReason(failure, 'structure'); }
    if (rate && failure.retryAfter > 30000) pause(row, 'Provider requested a longer rate-limit delay. Resume explicitly after waiting.');
    if (row.streak >= 3) pause(row, 'Provider failure circuit opened. Retry or resume explicitly.');
    if (!row.usageKnown && (limits.maxTokens || limits.maxCost)) pause(row, budget(row, limits));
    if (item.state === 'failed') {
      let name = String(found.item.name ?? 'Spell');
      if (context.config.key) name = name.replaceAll(context.config.key, ' ');
      item.name = name.replace(/<[^>]*>|\b[\w+.-]+:\/\/\S+|\S+@\S+/g, ' ').replace(/[^\p{L}\p{N}\p{M} '\-–]/gu, ' ').slice(0, 80).trim() || 'Spell';
    }
    finish(row);
  });
  if (!failure && valid(context)) await save(summary);
}

async function recover(key) {
  await transaction('readwrite', (rows, store) => {
    for (const job of rows) {
      if (job.scope !== key || job.remote || runs.has(job.id)) continue;
      const calling = job.items.filter(item => item.state === 'calling');
      if (!active(job.state) && !calling.length) continue;
      for (const item of calling) {
        item.state = 'uncertain'; item.reason = interrupted;
        // A crash loses reported usage; retain an estimate, never claim known zero.
        account(job, null, item.estimate ?? { inputTokens: 0, outputTokens: 8192 }, job.prices ?? { inputPrice: 0, outputPrice: 0 });
        delete item.estimate;
      }
      if (job.started) job.elapsedMs += Math.max(0, (job.updatedAt ?? job.started) - job.started);
      job.started = 0;
      stop(job, calling.length ? 'uncertain' : 'paused', calling.length ? interrupted : 'Page restarted. Resume explicitly.');
      store.put(job);
    }
  });
}
async function tick() {
  if (ticking) return;
  ticking = true;
  try {
    const identity = scope();
    if (shared() || !navigator.locks) return;
    const key = await digest(identity);
    await navigator.locks.request(`${ID}-jobs:${key}`, { ifAvailable: true }, async lock => {
      if (!lock) return;
      check(identity);
      await recover(key);
      for (const job of (await records(key)).sort((a, b) => a.created - b.created)) {
        if (!active(job.state) || !runs.has(job.id)) { if (!job.items.some(item => item.state === 'calling')) runs.delete(job.id); continue; }
        const context = runs.get(job.id);
        if (!valid(context)) { await update(key, job.id, row => pause(row, changed)); runs.delete(job.id); continue; }
        const row = await update(key, job.id, current => {
          if (current.state === 'pending') { current.state = 'running'; current.started = Date.now(); }
          current.prices = { inputPrice: context.limits.inputPrice, outputPrice: context.limits.outputPrice };
          finish(current);
        });
        if (!active(row.state)) continue;
        const { limits } = context;
        // Budgeted jobs use a single slot: reported usage is only available after a request.
        const count = limits.maxTokens || limits.maxCost || limits.maxMinutes ? 1 : limits.concurrency;
        const workItems = row.items.filter(item => item.state === 'saving' || item.state === 'pending').slice(0, count);
        if (workItems.length && valid(context) && beginLocalBatch()) {
          try {
            const results = await Promise.allSettled(workItems.map(item => work(key, row, item, context)));
            if (results.some(result => result.status === 'rejected')) {
              runs.delete(job.id);
              await recover(key);
            }
          } finally { endLocalBatch(); }
        }
        break; // One bulk job at a time; no competing provider batches.
      }
    });
  } catch { /* Fail closed; no paid request without a durable claim. */ }
  finally {
    for (const [id, context] of runs) {
      if (valid(context)) continue;
      runs.delete(id);
      try { await update(await digest(context.identity), id, row => pause(row, changed)); } catch { /* Recovered on next access. */ }
    }
    ticking = false;
    if (!runs.size) { clearInterval(timer); timer = undefined; }
  }
}
export function sharedTokenStorageChanged(event) {
  return shared() && event.storageArea === globalThis.localStorage && (event.key === null || event.key === tokenSlot());
}
function watchPermissions() {
  const doc = globalThis.document;
  if (listening || !doc?.defaultView) return;
  listening = true;
  doc.addEventListener('psh-processor-change', () => { generation++; });
  // Credentials change in the current tab; a storage event handles other tabs.
  for (const event of ['psh-shared-token-change', 'psh-shared-access-change']) {
    doc.addEventListener(event, () => { if (shared()) generation++; });
  }
  doc.defaultView.addEventListener('storage', event => { if (sharedTokenStorageChanged(event)) generation++; });
}
export function startJobs() {
  if (!globalThis.document?.defaultView) return;
  watchPermissions();
  if (!runs.size) return;
  if (timer === undefined) timer = setInterval(() => void tick(), 250);
  void tick();
}

export async function listJobs() {
  const identity = scope(), context = shared() ? snapshot() : null, key = await digest(identity);
  check(identity);
  if (context) {
    verify(context);
    const result = await service('/v1/jobs');
    verify(context);
    if (!Array.isArray(result?.jobs) || !result.jobs.every(validRemoteJob)) throw new Error('Invalid job list.');
    const rows = await records(key);
    verify(context);
    const ids = new Set(result.jobs.map(job => job.id));
    if (rows.some(row => ids.has(row.id))) await transaction('readwrite', (all, store) => {
      verify(context);
      for (const row of all) if (row.scope === key && ids.has(row.id)) store.delete(row.id);
    });
    verify(context);
    return [...rows.filter(row => !ids.has(row.id)).sort((a, b) => b.created - a.created).map(publicJob), ...result.jobs];
  }
  if (navigator.locks) await navigator.locks.request(`${ID}-jobs:${key}`, { ifAvailable: true }, async lock => { if (lock) { check(identity); await recover(key); } });
  const rows = await records(key);
  check(identity);
  return rows.sort((a, b) => b.created - a.created).map(publicJob);
}

export async function action(id, verb, { current = () => true, reconcileOnly = false } = {}) {
  if (!['pause', 'resume', 'cancel', 'retry'].includes(verb) || !jobId(id)) throw new Error('Invalid job action.');
  const identity = scope(), remoteContext = shared() ? snapshot() : null, key = await digest(identity);
  const checkAction = () => {
    check(identity);
    if (remoteContext) verify(remoteContext);
    if (!current()) throw new ProviderError('changed');
  };
  checkAction();
  if (remoteContext) {
    const context = remoteContext;
    const local = (await records(key)).find(row => row.id === id);
    verify(context);
    if (local?.state === 'completed') return publicJob(local);
    if (local || reconcileOnly) {
      if (verb !== 'retry') throw new Error('Check job status before changing an unconfirmed submission.');
      // Check the exact ID, including archived jobs. Only a confirmed miss allows same-ID replay.
      let existing;
      try {
        existing = await service(`/v1/jobs/${id}`);
        if (!validRemoteJob(existing) || existing.id !== id || existing.kind !== 'bulk') throw new Error('Invalid job response.');
      } catch (error) { if (error.status !== 404) throw error; }
      checkAction();
      if (!existing) {
        if (!local) throw new Error('Submission not found. Refresh job status.');
        const body = await remoteBody(local, context, current);
        await requireRemoteReady(context);
        checkAction();
        return sendRemote(local, context, body, true);
      }
      await transaction('readwrite', (_, store) => store.delete(id));
      verify(context);
      return existing;
    }
    if (verb === 'resume' || verb === 'retry') await requireRemoteReady(context, true);
    verify(context);
    checkAction();
    const result = await service(`/v1/jobs/${id}/${verb}`, { method: 'POST', body: {} });
    if (!validRemoteJob(result) || result.id !== id) throw new Error('Invalid job response.');
    scheduleSharedSync();
    verify(context);
    return result;
  }
  if (!navigator.locks) throw new Error('Browser job locking unavailable.');
  const context = verb === 'resume' || verb === 'retry' ? snapshot() : null;
  if (context) requireLocalReady(context);
  await navigator.locks.request(`${ID}-jobs:${key}`, { ifAvailable: true }, async lock => { if (lock) { check(identity); await recover(key); } });
  const row = await update(key, id, (job, rows) => {
    checkAction();
    if (context) verify(context);
    if (verb === 'pause' && active(job.state)) stop(job, 'paused', 'Paused.');
    if (verb === 'cancel' && job.state !== 'completed') stop(job, 'cancelled', 'Cancelled.');
    if (!context) return;
    if (job.items.some(item => item.state === 'calling')) throw new Error('Wait for in-flight requests to settle.');
    if (active(job.state) || job.state === 'completed' || job.state === 'cancelled' && verb !== 'retry') throw new Error('Job cannot be resumed or retried in its current state.');
    if (verb === 'retry') for (const item of job.items) {
      if (['failed', 'uncertain'].includes(item.state)) { item.state = 'pending'; delete item.reason; delete item.name; delete item.retried; }
    }
    if (!job.items.some(pending)) throw new Error('No pending spells. Retry failures explicitly.');
    const hashes = new Set(job.items.filter(pending).map(item => item.hash));
    if (rows.some(other => other.id !== id && other.scope === key && other.items.some(item => hashes.has(item.hash) && (pending(item) && other.state !== 'cancelled' || item.state === 'uncertain')))) throw new Error('Another unfinished job contains these spells.');
    job.streak = 0; job.nextAt = 0;
    stop(job, 'pending');
  }, true);
  check(identity);
  if (context) { runs.set(id, context); startJobs(); }
  return publicJob(row);
}
