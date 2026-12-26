import { ID, CONCURRENCY, concurrency, cache, localConfig, isDesignatedGM, beginLocalBatch, endLocalBatch, failureDiagnosticsEnabled, libraryMaintenanceActive } from './runtime.js';
import { LibraryError, summaryVersion } from './storage.js';
import { isRitual, rawDescriptionHash, spellContent } from './content.js';
import { requestSummary, retryPlan, correctionFrom, validateProviderConfig, ProviderError, failureReceipt, failureReason, sanitizeFailure, legacyFailureReason } from './provider.js';
import { originalOnly, validateSummary } from './summary.js';

const PACK = 'pf2e.spells-srd';
export const MAX_ITEMS = 5000;
const BATCH = 100;
const hashPattern = /^s4:[a-f0-9]{64}$/;
const setting = name => game.settings.get(ID, name);
const changed = 'Processing permission or settings changed. Resume explicitly.';
const retryWarning = 'Charge is unknown. Retry explicitly.';
const interrupted = `Interrupted provider request. ${retryWarning}`;
const recovered = `Checkpoint recovery found an unfinished request. Check provider activity. ${retryWarning}`;
const cacheFailure = 'Spell Library could not be read or written. Check compendium ownership and unlock it, then resume.';
const active = state => state === 'pending' || state === 'running';
const settling = item => item.state === 'calling' || item.settling === true;
const blocksStart = job => active(job.state) || job.items.some(settling);
const waitForJob = () => new LibraryError('Pause or cancel the active job and wait for in-flight requests and saves to finish.');
const pending = item => ['pending', 'calling', 'saving'].includes(item.state);
const number = value => Number.isFinite(Number(value)) ? Math.max(0, Number(value)) : 0;
const scans = new WeakMap(), runs = new Map();
let db, timer, listening = false, ticking = false, generation = 0;

function scope() {
  if (!game.user?.isGM || !isDesignatedGM() || !game.world?.id || !game.user.id) throw new LibraryError('Only the elected processing GM can manage jobs.');
  return JSON.stringify([game.world.id, game.user.id, 'world-library']);
}
function check(expected) {
  if (scope() !== expected) throw new ProviderError('changed');
}

const jobId = id => typeof id === 'string' && /^[a-f0-9-]{36}$/i.test(id);
export function workflowGuard(paid = false) {
  watchPermissions();
  const context = paid ? snapshot() : { identity: scope(), generation };
  return () => valid(context);
}

async function digest(text) {
  return Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text))), b => b.toString(16).padStart(2, '0')).join('');
}
const missingPrices = ({ maxCost, inputPrice, outputPrice }) => maxCost > 0 && !(inputPrice > 0 && outputPrice > 0);
export function jobCostWarning() {
  const { rpm, maxTokens, maxCost, maxMinutes, inputPrice, outputPrice } = snapshot().limits;
  const limits = [rpm && `${rpm} requests/min`, maxTokens && `${maxTokens} tokens`, maxCost && `$${maxCost} USD`, maxMinutes && `${maxMinutes} min`].filter(Boolean);
  return `When enabled, one extra attempt per spell for a short rate limit or invalid reply may cost money. ${limits.length ? `Configured limits: ${limits.join(', ')}. Token, cost and time budgets are soft stop thresholds. All in-flight work can add charges past a limit.` : 'No job limits are configured.'} ${inputPrice && outputPrice ? 'Cost depends on reported usage.' : 'Cost is unknown without both token prices.'}`;
}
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
    throw Object.assign(providerReason === 'prices' ? new LibraryError(priceMessage) : new ProviderError('config'), { providerReason });
  }
}
function snapshot(inventory = false) {
  watchPermissions();
  const identity = scope();
  if (inventory) return { identity, generation, inventoryRevision: cache.inventoryRevision };
  const config = localConfig();
  const limits = Object.fromEntries(['rpm', 'maxTokens', 'maxCost', 'inputPrice', 'outputPrice', 'maxMinutes'].map(k => [k, number(setting(k))]));
  limits.concurrency = concurrency();
  limits.retryOnce = setting('retryOnce') === true;
  return { identity, generation, config, limits, revision: JSON.stringify([config.url, config.key, config.model, config.reasoningEffort, config.summaryPrompt, config.requestTimeout, limits]) };
}
function verify(context, inventory = false) {
  check(context.identity);
  if (context.generation !== generation || (context.config && snapshot().revision !== context.revision)
    || (inventory && context.inventoryRevision !== cache.inventoryRevision)) throw new ProviderError('changed');
}
function valid(context, inventory = false) { try { verify(context, inventory); return true; } catch { return false; } }
function pack() {
  const result = game.packs.get(PACK);
  if (!result || result.collection && result.collection !== PACK || result.metadata?.packageName && result.metadata.packageName !== 'pf2e') throw new LibraryError('The PF2e spells compendium is unavailable.');
  return result;
}
async function readSource(item, id, context, expected) {
  verify(context);
  if (!item || (item.id ?? item._id) !== id || item.pack && item.pack !== PACK) return null;
  if (isRitual(item)) return { ritual: true };
  const description = item.system?.description?.value;
  let content;
  try { content = await spellContent(item); }
  catch { /* Unsupported spell markup: do not submit it. */ }
  verify(context);
  if (isRitual(item)) return { ritual: true };
  if (!content || !hashPattern.test(content.hash) || expected && content.hash !== expected) return null;
  return { item, content, description };
}
async function source(id, context, expected) {
  verify(context);
  return readSource(await pack().getDocument(id), id, context, expected);
}
const cacheGet = content => cache.get(content.hash, content.sections);
async function batchDocuments(compendium, ids) {
  const query = [...new Set(ids.filter(id => typeof id === 'string' && id))];
  try {
    const docs = query.length ? await compendium.getDocuments({ _id__in: query }) : [];
    return new Map(docs.map(doc => [doc.id ?? doc._id, doc]));
  } catch { throw new LibraryError('Could not read PF2e spells. Check the compendium and scan again.'); }
}

async function packIndex(compendium) {
  try { return Array.from((await compendium.getIndex()).values()); }
  catch { throw new LibraryError('Could not read the PF2e spells index. Check the compendium and try again.'); }
}

export async function matchingRitualHashes(hashes, current) {
  // Legacy hashes cannot match the current raw-description hash.
  const wanted = new Set([...hashes].filter(hash => hashPattern.test(hash)));
  const matches = new Set();
  if (!wanted.size) return matches;
  const check = () => { if (!current()) throw new ProviderError('changed'); };
  check();
  const compendium = pack(), entries = await packIndex(compendium);
  check();
  // The default index doesn't guarantee ritual metadata or the raw description.
  for (let offset = 0; offset < entries.length && wanted.size; offset += BATCH) {
    const ids = entries.slice(offset, offset + BATCH).map(entry => entry._id ?? entry.id);
    const docs = await batchDocuments(compendium, ids);
    check();
    for (const id of ids) {
      const item = docs.get(id);
      if (!item || item.pack && item.pack !== PACK) throw new LibraryError('Could not verify PF2e rituals. Check the compendium and try importing again.');
      if (item.type !== 'spell' || !isRitual(item)) continue;
      const raw = item.system?.description?.value;
      if (typeof raw !== 'string' || !raw.trim()) continue;
      const hash = await rawDescriptionHash(raw);
      check();
      if (wanted.delete(hash)) matches.add(hash);
    }
  }
  return matches;
}

export async function scan({ signal, onProgress, current = () => true } = {}) {
  if (!globalThis.crypto?.subtle) throw new LibraryError('Use Foundry over HTTPS to scan descriptions.');
  const context = snapshot(true), compendium = pack();
  const checkScan = () => {
    signal?.throwIfAborted();
    if (!current()) throw new ProviderError('changed');
    verify(context, true);
  };
  const entries = await packIndex(compendium);
  checkScan();
  const seen = new Set(), missing = [], cached = [];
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
      if (!found?.content) { unsupported++; continue; }
      const { content } = found;
      if (seen.has(content.hash)) { duplicate++; continue; }
      seen.add(content.hash);
      const entry = { id, hash: content.hash };
      batch.push(entry);
    }
    if (!batch.length) continue;
    const hits = await cache.getMany(batch.map(item => item.hash));
    for (const item of batch) {
      const summary = hits.get(item.hash);
      if (summary) { item.expected = await summaryVersion(summary); cached.push(item); }
      else missing.push(item);
      checkScan();
    }
  }
  onProgress?.(entries.length, entries.length);
  checkScan();
  const result = Object.freeze({ total: entries.length, skipped: entries.length - missing.length,
    eligible: seen.size, cached: cached.length, missing: missing.length, duplicate, unsupported });
  scans.set(result, { context, missing, cached });
  return result;
}

export function scanCurrent(result) {
  const saved = scans.get(result);
  return Boolean(saved && valid(saved.context, true));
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
    request.onerror = () => reject(new LibraryError('Job storage unavailable.'));
  }).catch(error => { db = undefined; throw error; });
  return db;
}
async function transaction(mode, operation, id) {
  const connection = await open();
  return new Promise((resolve, reject) => {
    const tx = connection.transaction('jobs', mode);
    let result, failure;
    tx.oncomplete = () => resolve(result);
    tx.onabort = () => reject(failure ?? new LibraryError('Job storage transaction failed.'));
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
  if (!job) throw new LibraryError('Job not found.');
  if (change(job, rows) !== false) {
    job.updatedAt = Date.now();
    store.put(job);
  }
  return job;
}, all ? undefined : id);
function stop(job, state, reason = '') {
  // A second attempt belongs only to this uninterrupted run. Preserve the
  // first rejection so an explicit retry is still possible after a pause.
  for (const item of job.items) {
    if (item.state === 'pending' && item.retried) item.state = 'failed';
  }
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
  const retained = job.items.some(item => item.state === 'skipped' && item.retained);
  stop(job, uncertain ? 'uncertain' : failed ? 'failed' : 'completed', uncertain ? interrupted : failed ? 'Some spells failed. Retry explicitly.'
    : retained ? 'Previous summaries kept where no usable summary remained.' : '');
}
function spellName(value, key) {
  let name = String(value ?? '');
  if (key) name = name.replaceAll(key, ' ');
  return name.replace(/<[^>]*>|(?:\b[\w+.-]+:\/\/|\/\/|\bwww\.)\S+|\S+@\S+|\b(?:s[34]:)?[a-f\d]{64}\b/gi, ' ')
    .replace(/[^\p{L}\p{N}\p{M} '\-–]+/gu, ' ').replace(/ +/g, ' ').slice(0, 80).trim() || 'Spell';
}
function nextAttempt(job, rpm, now) {
  const limit = Math.max(1, Math.floor(rpm));
  const oldest = job.calls?.at(-limit);
  return Math.max(job.nextAt || 0, rpm && oldest > now - 60000 ? oldest + 60000 : 0);
}
export function jobFailureReason({ state, reason, receipt }) {
  const safe = sanitizeFailure(receipt);
  return safe ? `${failureReason(safe)}${state === 'uncertain' ? ` ${retryWarning}` : ''}` : legacyFailureReason(reason);
}

function publicJob(job) {
  const counts = { pending: 0, skipped: 0, failed: 0, completed: 0, uncertain: 0 };
  for (const item of job.items) counts[pending(item) ? 'pending' : item.state]++;
  const inFlight = job.items.filter(settling), extended = failureDiagnosticsEnabled();
  return { id: job.id, created: job.created, force: job.force, state: job.state, total: job.items.length, ...counts,
    inFlight: inFlight.length, capacity: job.capacity,
    activeSpells: inFlight.slice(0, CONCURRENCY.range.max).map(item => spellName(item.name)),
    waiting: active(job.state) && !inFlight.length && nextAttempt(job, job.prices?.rpm, Date.now()) > Date.now() ? 'Waiting before the next provider attempt.' : '',
    attempts: job.attempts, inputTokens: job.inputTokens, outputTokens: job.outputTokens, usageKnown: job.usageKnown,
    costKnown: job.costKnown === true && job.usageKnown && job.hasUsage === true && Number.isFinite(job.cost), cost: job.cost,
    elapsedMs: number(job.elapsedMs) + (job.started ? Math.max(0, Date.now() - job.started) : 0), reason: job.reason,
    failures: job.items.filter(item => ['failed', 'uncertain'].includes(item.state)).map(({ name, state, reason, receipt }) => {
      const safe = sanitizeFailure(receipt, extended);
      const failure = { name: spellName(name), state, receipt: safe, reason };
      return { ...failure, reason: jobFailureReason(failure) };
    }) };
}
function newJob(key, items, force, capacity) {
  return { id: crypto.randomUUID(), scope: key, created: Date.now(), force, capacity, state: 'pending', reason: '',
    items: items.map(item => ({ ...item, state: 'pending' })),
    attempts: 0, inputTokens: 0, outputTokens: 0, usageKnown: true, costKnown: true, cost: 0, elapsedMs: 0, started: 0, calls: [], streak: 0, nextAt: 0 };
}
function choose(items, limit) {
  if (!Number.isSafeInteger(limit) || limit < 0 || limit > MAX_ITEMS) throw new LibraryError('Invalid job limit.');
  const count = limit ? Math.min(limit, items.length) : items.length;
  if (count > MAX_ITEMS) throw new LibraryError('Select a limit of at most 5000 spells.');
  // Midpoints of evenly spaced strata across the original full pack, not just its first page.
  return Array.from({ length: count }, (_, i) => items[Math.floor((i + 0.5) * items.length / count)]);
}
export async function submit(scanResult, { force = false, limit = 0, current = () => true } = {}) {
  const saved = scans.get(scanResult);
  if (!saved) throw new ProviderError('changed');
  const { context } = saved;
  verify(context, true);
  const items = choose(force ? saved.cached : saved.missing, limit);
  if (!items.length) throw new LibraryError('No spells selected.');
  if (!navigator.locks) throw new LibraryError('Browser job locking unavailable.');
  const run = snapshot();
  requireLocalReady(run);
  const key = await digest(context.identity);
  const job = newJob(key, items, Boolean(force), run.limits.concurrency);
  job.runId = run.runId = job.id;
  verify(context, true);
  if (!current()) throw new ProviderError('changed');
  let rejected;
  try {
    await transaction('readwrite', (rows, store) => {
      verify(context, true);
      verify(run);
      if (!current()) throw new ProviderError('changed');
      if (libraryMaintenanceActive() || rows.some(row => row.scope === key && blocksStart(row))) throw (rejected = waitForJob());
      const hashes = new Set(items.map(item => item.hash));
      if (rows.some(row => row.scope === key && row.items.some(item => hashes.has(item.hash) && (pending(item) && row.state !== 'cancelled' || item.state === 'uncertain')))) {
        throw (rejected = new LibraryError('An unfinished job already contains selected spells. Resume or cancel it first.'));
      }
      store.add(job);
    });
  } catch (error) {
    if (error instanceof ProviderError || error === rejected) throw error;
    throw new LibraryError('Browser job storage could not save the checkpoint. No AI requests made. Check browser storage and try again.');
  }
  scans.delete(scanResult);
  if (valid(run)) { runs.set(job.id, run); startJobs(); }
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
  job.hasUsage ||= Boolean(known);
  job.costKnown = job.costKnown === true && Boolean(known) && limits.inputPrice > 0 && limits.outputPrice > 0;
  job.inputTokens += input;
  job.outputTokens += output;
  job.cost += (input * limits.inputPrice + output * limits.outputPrice) / 1000000;
}
function pause(job, reason) { if (active(job.state)) stop(job, 'paused', reason); }
async function work(job, entry, context, updateRow, dispatching) {
  let claimed = false, reservedAt;
  const change = fn => updateRow(row => {
    const item = row.items.find(item => item.id === entry.id);
    if (!claimed && (row.state !== 'running' || row.runId !== context.runId || item.state !== entry.state || !dispatching())) return false;
    return fn(row, item);
  });
  let found;
  try { found = await source(entry.id, context, entry.hash); }
  catch { await change(row => pause(row, valid(context) ? 'Compendium unavailable. Resume to try again.' : changed)); return; }
  const skipRitual = (row, item) => {
    item.state = 'skipped';
    delete item.summary;
    delete item.settling;
    delete item.estimate;
    item.reason = 'PF2e rituals are not summarized.';
    finish(row);
  };
  if (found?.ritual) { await change(skipRitual); return; }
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
      const latest = await source(entry.id, context, entry.hash);
      if (latest?.ritual) { await change(skipRitual); return; }
      if (!latest) throw new ProviderError('changed');
      validateSummary(summary, content.sections);
      await cache.put(content.hash, content.sections, summary, { expected: entry.expected ?? null, current: () => valid(context) && !isRitual(latest.item) });
      await change((row, item) => { item.state = 'completed'; delete item.summary; delete item.reason; delete item.settling; finish(row); });
    } catch (error) {
      await change((row, item) => {
        delete item.settling;
        if (error instanceof LibraryError && error.code === 'conflict') {
          item.state = 'skipped'; delete item.summary;
          finish(row);
          row.reason ||= 'A saved entry changed. The newer value was kept.';
        } else pause(row, valid(context) ? cacheFailure : changed);
      });
    }
  };
  if (entry.state === 'saving') {
    await change((row, item) => {
      if (item.state !== 'saving' || item.settling) return false;
      if (!valid(context)) { pause(row, changed); return; }
      claimed = item.settling = true;
      item.name = spellName(found.item.name, context.config.key);
    });
    if (claimed) await save(entry.summary);
    return;
  }
  let hit;
  try { hit = job.force ? (await cache.getMany([content.hash])).get(content.hash) ?? null : await cacheGet(content); verify(context); }
  catch { await change(row => pause(row, valid(context) ? cacheFailure : changed)); return; }
  if (!job.force && hit !== null) {
    await change((row, item) => { if (active(row.state) && item.state === 'pending') { item.state = 'skipped'; finish(row); } });
    return;
  }
  if (job.force && await summaryVersion(hit) !== (entry.expected ?? null)) {
    await change((row, item) => { item.state = 'skipped'; item.reason = 'Saved entry changed after confirmation.'; finish(row); });
    return;
  }
  try { await cache.prepare(() => valid(context)); }
  catch (error) {
    await change(row => pause(row, !valid(context) ? changed : error instanceof LibraryError ? error.message : cacheFailure));
    return;
  }
  const estimate = { inputTokens: Math.ceil((JSON.stringify([content.sections, content.context]).length + (context.config.summaryPrompt?.length ?? 0) + 4000) / 4), outputTokens: 8192 };
  await change((row, item) => {
    if (item.state !== 'pending') return false;
    if (!valid(context)) { pause(row, changed); return; }
    const reason = budget(row, limits);
    if (reason) { pause(row, reason); return; }
    const now = Date.now();
    if (nextAttempt(row, limits.rpm, now) > now) return false;
    row.calls = row.calls.filter(time => time > now - 60000);
    row.calls.push(now);
    reservedAt = now;
    item.state = 'calling';
    item.name = spellName(found.item.name, context.config.key);
    item.estimate = estimate;
    claimed = true;
  });
  if (!claimed) return;
  // The durable calling marker precedes the only paid boundary. Never auto-replay it.
  const releaseReservation = row => {
    const index = row.calls.indexOf(reservedAt);
    if (index >= 0) row.calls.splice(index, 1);
  };
  const latest = await transaction('readonly', rows => rows[0], job.id);
  const blocked = latest?.state !== 'running' || latest.runId !== context.runId
    || latest.nextAt > Date.now() || budget(latest, limits);
  const current = () => dispatching() && valid(context) && found.item.type === 'spell'
    && (found.item.id ?? found.item._id) === entry.id && (!found.item.pack || found.item.pack === PACK)
    && found.item.system?.description?.value === found.description;
  if (blocked || !current() || isRitual(found.item)) {
    await change((row, item) => {
      releaseReservation(row);
      delete item.estimate;
      if (isRitual(found.item)) return skipRitual(row, item);
      item.state = active(row.state) || !item.retried ? 'pending' : 'failed';
      if (!current()) pause(row, changed);
      else if (budget(row, limits)) pause(row, budget(row, limits));
    });
    return;
  }
  const controller = new AbortController();
  const watch = setInterval(() => { if (!valid(context)) controller.abort(); }, 100);
  let summary, usage, failure, sent = false;
  try {
    const diagnostics = failureDiagnosticsEnabled();
    const receipt = entry.retried && sanitizeFailure(entry.receipt);
    const correction = receipt && receipt.category !== 'rate' ? correctionFrom(receipt) : undefined;
    summary = validateSummary(await requestSummary(content, { ...context.config, debugLogging: false,
      get failureDiagnostics() { return diagnostics && valid(context) && failureDiagnosticsEnabled(); },
      onAttempt: () => { sent = true; },
      onUsage: value => { usage = value; } }, controller.signal, entry.retried ? 2 : 1, correction), content.sections);
    estimate.outputTokens = Math.ceil(JSON.stringify(summary).length / 4);
  } catch (error) { failure = error; }
  finally { clearInterval(watch); }
  let saveClaimed = false;
  await change((row, item) => {
    const authorized = valid(context);
    const category = failure?.category;
    const rate = failure instanceof ProviderError && failure.status === 429;
    const auth = failure instanceof ProviderError && category === 'auth';
    if (sent) {
      row.attempts = (row.attempts ?? 0) + 1;
      if (!rate && !auth) account(row, usage, estimate, limits);
    } else releaseReservation(row);
    delete item.estimate;
    if (!failure) {
      row.streak = 0; delete item.reason; delete item.receipt;
      if (hit && !originalOnly(hit) && originalOnly(summary)) {
        item.state = 'skipped';
        item.retained = true;
        finish(row);
        return;
      }
      item.state = 'saving'; item.summary = summary;
      if (!authorized) pause(row, changed);
      else {
        saveClaimed = item.settling = true;
        if (!row.usageKnown && (limits.maxTokens || limits.maxCost)) pause(row, budget(row, limits));
      }
      return;
    }
    if (!authorized || ['timeout', 'network', 'server', 'cancelled'].includes(category) || !(failure instanceof ProviderError)) {
      item.state = 'uncertain';
      item.receipt = failureReceipt(failure, 'unexpected', !authorized ? 'changed' : undefined, authorized && failureDiagnosticsEnabled());
      if (active(row.state)) stop(row, 'uncertain', authorized ? interrupted : changed);
      return;
    }
    row.streak++;
    const delay = Math.min(30000, Math.max(500 * 2 ** Math.min(row.streak - 1, 6), number(failure.retryAfter)));
    row.nextAt = Math.max(row.nextAt, Date.now() + delay);
    item.receipt = failureReceipt(failure, 'structure', undefined, failureDiagnosticsEnabled());
    if (row.state === 'running' && row.runId === context.runId && limits.retryOnce && !item.retried && retryPlan(failure, 30000)) {
      item.retried = true;
      item.state = 'pending';
    } else {
      item.state = 'failed';
      if (auth) pause(row, failureReason(item.receipt));
    }
    if (rate && failure.retryAfter > 30000) pause(row, 'Provider requested a longer rate-limit delay. Resume explicitly after waiting.');
    if (row.streak >= 3) pause(row, 'Provider failure circuit opened. Retry or resume explicitly.');
    if (!row.usageKnown && (limits.maxTokens || limits.maxCost)) pause(row, budget(row, limits));
    finish(row);
  });
  if (saveClaimed) await save(summary);
}

async function recover(key) {
  await transaction('readwrite', (rows, store) => {
    for (const job of rows) {
      const context = runs.get(job.id);
      if (job.scope !== key || context && context.runId === job.runId) continue;
      const calling = job.items.filter(item => item.state === 'calling');
      if (!blocksStart(job)) continue;
      for (const item of job.items) delete item.settling;
      if (!active(job.state) && !calling.length) { store.put(job); continue; }
      for (const item of calling) {
        item.state = 'uncertain'; item.reason = recovered;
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
async function roll(key, job, context) {
  const { limits } = context;
  const updateRow = change => update(key, job.id, change);
  const running = new Map();
  let wake, failed = false;
  try {
    for (;;) {
      const ready = Promise.withResolvers();
      wake = ready.resolve;
      if (failed || runs.get(job.id) !== context) break;
      if (!valid(context)) { await updateRow(row => { if (row.runId === context.runId) pause(row, changed); }); break; }
      const occupied = new Set(running.keys());
      const row = await transaction('readonly', rows => rows[0], job.id);
      if (runs.get(job.id) !== context || failed) break;
      if (row.state !== 'running' || row.runId !== context.runId) { runs.delete(job.id); break; }
      const now = Date.now(), next = nextAttempt(row, limits.rpm, now);
      const stopped = budget(row, limits);
      const throttle = !stopped && next > now;
      const free = limits.concurrency - running.size;
      const candidates = free ? row.items.filter(item => !occupied.has(item.id) &&
        (item.state === 'saving' || item.state === 'pending' && !throttle)).slice(0, free) : [];
      for (const item of candidates) {
        running.set(item.id, work(row, item, context, updateRow, () => !failed).catch(() => { failed = true; }).finally(() => {
          running.delete(item.id);
          wake();
        }));
      }
      const deadline = throttle && limits.maxMinutes
        ? Math.min(next, row.started + limits.maxMinutes * 60000 - row.elapsedMs) : next;
      if (!running.size) {
        if (occupied.size) continue; // A completion raced this read; recheck its checkpoint.
        if (throttle) context.nextAt = deadline;
        break;
      }
      // Only one wake-up per wave, even if several slots are idle or a call hangs.
      const delay = throttle && free ? setTimeout(wake, Math.max(1, deadline - now)) : undefined;
      await ready.promise;
      clearTimeout(delay);
    }
  } catch { failed = true; }
  finally {
    // ponytail: a slot covers prep through save; split stages only if save latency becomes a bottleneck.
    // Drain on shutdown only, while still holding the lock and live exclusion.
    await Promise.all(running.values());
  }
  if (failed) {
    if (runs.get(job.id) === context) runs.delete(job.id);
    await recover(key);
  }
}
async function tick() {
  if (ticking || ![...runs.values()].some(context => !valid(context) || !(context.nextAt > Date.now()))) return;
  ticking = true;
  try {
    const identity = scope();
    if (!navigator.locks) return;
    const key = await digest(identity);
    await navigator.locks.request(`${ID}-jobs:${key}`, { ifAvailable: true }, async lock => {
      if (!lock) return;
      check(identity);
      const authorized = new Map(runs);
      await recover(key);
      for (const job of (await records(key)).sort((a, b) => a.created - b.created)) {
        const context = authorized.get(job.id);
        if (!context || runs.get(job.id) !== context) continue;
        if (!active(job.state) || job.runId !== context.runId) {
          if (!job.items.some(settling)) runs.delete(job.id);
          continue;
        }
        if (!valid(context)) {
          await update(key, job.id, row => { if (row.runId === context.runId) pause(row, changed); });
          if (runs.get(job.id) === context) runs.delete(job.id);
          continue;
        }
        if (context.nextAt > Date.now() || !beginLocalBatch()) break;
        delete context.nextAt;
        try {
          if (job.state === 'pending') await update(key, job.id, current => {
            if (current.state !== 'pending' || current.runId !== context.runId || runs.get(job.id) !== context) return false;
            if (!valid(context)) { pause(current, changed); return; }
            current.state = 'running'; current.started = Date.now();
            const { inputPrice, outputPrice, rpm, concurrency } = context.limits;
            current.prices = { inputPrice, outputPrice, rpm };
            current.capacity = concurrency;
            finish(current);
          });
          await roll(key, job, context);
        } finally { endLocalBatch(); }
        break; // One bulk job at a time; no competing provider pools.
      }
    });
  } catch { /* Fail closed; no paid request without a durable claim. */ }
  finally {
    for (const [id, context] of runs) {
      if (valid(context)) continue;
      runs.delete(id);
      try { await update(await digest(context.identity), id, row => { if (row.runId === context.runId) pause(row, changed); }); } catch { /* Recovered on next access. */ }
    }
    ticking = false;
    if (!runs.size) { clearInterval(timer); timer = undefined; }
  }
}
function watchPermissions() {
  const doc = globalThis.document;
  if (listening || !doc?.defaultView) return;
  listening = true;
  doc.addEventListener('psh-processor-change', () => { generation++; });

}
export function startJobs() {
  if (!globalThis.document?.defaultView) return;
  watchPermissions();
  if (!runs.size) return;
  if (timer === undefined) timer = setInterval(() => void tick(), 250);
  void tick();
}

// Use the runner's lock without recovering or mutating any checkpoint.
export async function withIdleJobs(task) {
  const identity = scope(), key = await digest(identity);
  if (!navigator.locks) throw new LibraryError('Browser job locking unavailable.');
  return navigator.locks.request(`${ID}-jobs:${key}`, { ifAvailable: true }, async lock => {
    if (!lock || (await records(key)).some(blocksStart)) throw waitForJob();
    check(identity);
    return task();
  });
}

export async function listJobs() {
  const identity = scope(), key = await digest(identity);
  check(identity);
  if (navigator.locks) await navigator.locks.request(`${ID}-jobs:${key}`, { ifAvailable: true }, async lock => { if (lock) { check(identity); await recover(key); } });
  const rows = await records(key);
  check(identity);
  return rows.sort((a, b) => b.created - a.created).map(publicJob);
}

export async function action(id, verb, { current = () => true } = {}) {
  if (!['pause', 'resume', 'cancel', 'retry'].includes(verb) || !jobId(id)) throw new LibraryError('Invalid job action.');
  const identity = scope(), key = await digest(identity);
  const checkAction = () => { check(identity); if (!current()) throw new ProviderError('changed'); };
  checkAction();
  if (!navigator.locks) throw new LibraryError('Browser job locking unavailable.');
  const context = verb === 'resume' || verb === 'retry' ? snapshot() : null;
  if (context) {
    requireLocalReady(context);
    context.runId = crypto.randomUUID();
  }
  await navigator.locks.request(`${ID}-jobs:${key}`, { ifAvailable: true }, async lock => { if (lock) { check(identity); await recover(key); } });
  const row = await update(key, id, (job, rows) => {
    checkAction();
    if (context) verify(context);
    if (verb === 'pause' && active(job.state)) stop(job, 'paused');
    if (verb === 'cancel' && job.state !== 'completed') stop(job, 'cancelled');
    if (!context) return;
    if (libraryMaintenanceActive() || rows.some(row => row.scope === key && blocksStart(row))) throw waitForJob();
    if (active(job.state) || job.state === 'completed' || job.state === 'cancelled' && verb !== 'retry') throw new LibraryError('Job cannot be resumed or retried in its current state.');
    for (const item of job.items) if (item.state === 'pending' && item.retried) item.state = 'failed';
    if (verb === 'retry') for (const item of job.items) {
      if (['failed', 'uncertain'].includes(item.state)) { item.state = 'pending'; delete item.reason; delete item.receipt; delete item.name; delete item.retried; }
    }
    if (!job.items.some(pending)) throw new LibraryError('No pending spells. Retry failures explicitly.');
    const hashes = new Set(job.items.filter(pending).map(item => item.hash));
    if (rows.some(other => other.id !== id && other.scope === key && other.items.some(item => hashes.has(item.hash) && (pending(item) && other.state !== 'cancelled' || item.state === 'uncertain')))) throw new LibraryError('Another unfinished job contains these spells.');
    job.streak = 0; job.nextAt = 0;
    job.runId = context.runId;
    job.capacity = context.limits.concurrency;
    stop(job, 'pending');
  }, true);
  check(identity);
  if (context) { runs.set(id, context); startJobs(); }
  return publicJob(row);
}
