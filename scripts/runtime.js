import { clearSummary, clearSummaries, showSummary, originalOnly, validateSummary, DEFAULT_SUMMARY_PROMPT } from './summary.js';
import { createSharing } from './sharing.js';
import { isEligibleSpell, spellContent } from './content.js';
import { LibraryError, SpellCache, LIBRARY, summaryVersion } from './storage.js';
import { requestSummary, retryPlan, validateProviderConfig, validateProviderUrl, validateProviderKey, ProviderError, safeReason, failureReceipt, failureReason, failureStructure, timeoutSeconds, REASONING_EFFORTS } from './provider.js';

export const ID = 'pf2e-chat-card-clarity';
export const cache = new SpellCache(isDesignatedGM);
const setting = name => game.settings.get(ID, name);
export function summaryPromptOverride() {
  const stored = setting('summaryPromptOverride');
  try { const text = JSON.parse(stored); return typeof text === 'string' && text.trim() ? text : ''; }
  catch { return ''; }
}
export function summaryPrompt(defaultPrompt = DEFAULT_SUMMARY_PROMPT) {
  return summaryPromptOverride() || defaultPrompt;
}
let activeStyle;
const summaryStyle = () => (activeStyle = summaryPrompt().trim());
export function onSummaryPromptChange() {
  if (!game.user?.isGM) return;
  const previous = activeStyle;
  if (summaryStyle() !== previous) onDesignationChange();
}
let session = new AbortController();
const sharing = createSharing({ eligible, changed: onDesignationChange, lookup, receive, revoked: revokeCards });
export function initSharing() { sharing.init(); }
export function startSharing() {
  sharing.start();
  const invalidate = doc => { if (doc.pack === LIBRARY) cache.invalidate(); };
  for (const verb of ['create', 'update', 'delete']) globalThis.Hooks?.on?.(`${verb}JournalEntry`, invalidate);
  globalThis.Hooks?.on?.('deleteJournalEntry', doc => {
    if (doc.pack === LIBRARY && !maintenance) libraryCleared();
  });
  const inventoryChanged = pack => { if (pack.collection === LIBRARY) cache.invalidate(); };
  for (const verb of ['create', 'update', 'delete']) globalThis.Hooks?.on?.(`${verb}Compendium`, inventoryChanged);
}
export function processingGM() { return sharing.processor() ?? null; }
export function isDesignatedGM() {
  return Boolean(game.user?.isGM && setting('processHere') === true && processingGM()?.id === game.user.id);
}
function eligible() {
  return Boolean(game.user?.isGM && setting('processHere') === true);
}
export function refreshSharing() {
  onDesignationChange();
  sharing.refresh();
}
// Credential configuration is independent of the designated automation GM.
function requireProviderGM() { if (!game.user?.isGM) throw new Error('Only GMs can configure or test the provider.'); }
// One browser-local credential per world and GM; never a Foundry setting.
function keySlot() {
  requireProviderGM();
  if (!game.world?.id || !game.user.id) throw new Error('Provider key storage needs a world and GM identity.');
  return `${ID}.apiKey.${JSON.stringify([game.world.id, game.user.id])}`;
}
function readKey(slot) {
  try { return JSON.parse(localStorage.getItem(slot)); }
  catch { throw new Error('Browser API key storage is unavailable. Check browser storage permissions.'); }
}
function savedKey(url) {
  if (!game.user?.isGM) return '';
  const record = readKey(keySlot());
  return record?.url === url && typeof record.key === 'string' ? validateProviderKey(record.key) : '';
}
export function hasProviderKey(url) { return Boolean(savedKey(url)); }
export function saveProviderKey(url, value, clear = false) {
  const slot = keySlot();
  const key = clear ? '' : validateProviderKey(value);
  if (key) validateProviderUrl(url);
  const record = clear || key ? null : readKey(slot);
  try {
    if (key) localStorage.setItem(slot, JSON.stringify({ url, key }));
    else if (clear || (record && record.url !== url)) localStorage.removeItem(slot);
  } catch { throw new Error('Could not save or clear the browser API key. Check browser storage permissions.'); }
}
export async function testProviderConnection(url, model, value, clear = false, requestTimeout, reasoningEffort = '') {
  requireProviderGM();
  if (requestTimeout === undefined) requestTimeout = setting('requestTimeout');
  let key;
  try { key = clear ? '' : validateProviderKey(value) || savedKey(url); } catch { throw new ProviderError('config'); }
  await requestSummary({ sections: [{ id: 0, kind: 'common', title: '', text: 'The target can move only once per turn.' }], context: [] },
    requestConfig({ url, model, reasoningEffort, key, summaryPrompt: DEFAULT_SUMMARY_PROMPT, requestTimeout }));
  requireProviderGM();
}
export function onDesignationChange() {
  session.abort();
  session = new AbortController();
  resetCards(true);
}
function resetCards(refresh) {
  sharing.invalidate();
  recent.clear();
  failedHashes.clear();
  liveFailures.clear();
  refreshActions(true);
  liveNotices.clear();
  clearSummaries();
  rendered.clear();
  sharedRequests.clear();
  if (refresh) refreshCards(true);
}
const model = () => String(setting('model') ?? '').trim();
const effort = () => String(setting('reasoningEffort') ?? '').trim();
const identity = () => ({ user: game.user?.id, world: game.world?.id });
const autoEnabled = () => setting('autoWorldLibrary') === true;
function debugEnabled() { return isDesignatedGM() && setting('debugLogging') === true; }
export function failureDiagnosticsEnabled() { return isDesignatedGM() && setting('failureDiagnostics') === true; }
function requestConfig(config) {
  const user = game.user?.id, world = game.world?.id, enabled = debugEnabled(), diagnostics = failureDiagnosticsEnabled();
  const same = () => game.user?.id === user && game.world?.id === world;
  return { ...config, get debugLogging() { return enabled && same() && debugEnabled(); },
    get failureDiagnostics() { return diagnostics && same() && failureDiagnosticsEnabled(); } };
}
export function localConfig() {
  requireProviderGM();
  const url = setting('providerUrl');
  return { ...identity(), model: model(), reasoningEffort: effort(), summaryPrompt: summaryStyle(), url, key: savedKey(url), requestTimeout: setting('requestTimeout') };
}
export function canGenerate() {
  if (!game.user?.isGM) return false;
  try {
    validateProviderConfig(localConfig());
    return true;
  } catch { return false; }
}
const sameConfig = (a, b) => ['url', 'key', 'model', 'reasoningEffort', 'summaryPrompt', 'requestTimeout', 'user', 'world'].every(key => a[key] === b[key]);
const libraryGet = content => cache.get(content.hash, content.sections);
function safeLabel(value, key, fallback, pattern) {
  let text = String(value ?? '').replace(/<[^>]*>|\b[\w+.-]+:\/\/\S+|\bwww\.\S+|\S+@\S+/gi, ' ');
  if (key) text = text.replaceAll(key, ' ');
  return text.replace(pattern, ' ').replace(/\s+/g, ' ').trim().slice(0, 80) || fallback;
}
function outcome(item, config, cacheStatus, status) {
  if (!game.user?.isGM || !debugEnabled() || (config && (config.user !== game.user?.id || config.world !== game.world?.id))) return;
  // No raw provider errors, URLs, credentials or description text in this channel.
  let key = config?.key;
  if (key === undefined) { try { key = savedKey(setting('providerUrl')); } catch { /* No readable key. */ } }
  console.debug('PF2e Chat Card Clarity outcome', {
    spell: safeLabel(item?.name, key, 'Spell', /[^\p{L}\p{N}\p{M} '\-–]/gu),
    model: safeLabel(config?.model ?? model(), key, '(unset)', /[^\p{L}\p{N}._:/\-]/gu),
    reasoningEffort: REASONING_EFFORTS.includes(config?.reasoningEffort ?? effort()) ? (config?.reasoningEffort ?? effort()) : 'provider default',
    cache: cacheStatus, status
  });
}
const failureStatus = error => error instanceof ProviderError
  ? (['cancelled', 'changed'].includes(error.category) ? 'stale' : `${['cache', 'render'].includes(error.category) ? error.category : `provider-${error.category}`}-failure`)
  : 'cache-failure';
export const CONCURRENCY = { default: 4, range: { min: 1, max: 32, step: 1 } };
export function concurrency(value = setting('concurrency')) {
  const count = value == null || value === '' ? CONCURRENCY.default : Number(value);
  const { min, max } = CONCURRENCY.range;
  return Number.isFinite(count) ? Math.min(max, Math.max(min, Math.trunc(count))) : CONCURRENCY.default;
}

// A description hash has at most one outstanding live request in this session.
export class RequestQueue {
  #jobs = new Map();
  #waiting = [];
  #active = 0;
  constructor(limit, onChange = () => {}) { this.limit = limit; this.onChange = onChange; }
  get busy() { return this.#jobs.size > 0; }
  has(hash) { return this.#jobs.has(hash); }
  run(hash, task) {
    if (this.#jobs.has(hash)) return this.#jobs.get(hash);
    const job = new Promise((resolve, reject) => this.#waiting.push({ task, resolve, reject }));
    this.#jobs.set(hash, job);
    const done = () => { this.#jobs.delete(hash); this.onChange(); };
    job.then(done, done);
    this.onChange();
    this.#drain();
    return job;
  }
  #drain() {
    while (this.#active < this.limit() && this.#waiting.length) {
      const { task, resolve, reject } = this.#waiting.shift();
      this.#active++;
      Promise.resolve().then(task).then(resolve, reject).finally(() => {
        this.#active--;
        this.#drain();
      });
    }
  }
}
const queue = new RequestQueue(() => game.user?.isGM ? concurrency() : 1, refreshActions);
let maintenance = false;
let manual = false;
let confirming = false;
let localBatch = false, batchRevision = 0;
export function beginLocalBatch() {
  if (!isDesignatedGM() || localBatch || queue.busy || maintenance || manual) return false;
  localBatch = true;
  batchRevision++;
  refreshActions();
  return true;
}
export function endLocalBatch() { localBatch = false; refreshActions(); }
function requireGM() { if (!isDesignatedGM()) throw new Error('Only the elected processing GM can manage summaries.'); }
export const libraryMaintenanceActive = () => maintenance;
export async function maintain(task) {
  requireGM();
  if (localBatch || queue.busy || maintenance || manual || confirming) throw new LibraryError('Finish or cancel pending work and wait for active requests to settle, then try again.');
  maintenance = true;
  batchRevision++;
  refreshActions();
  try { return await task(); } finally { maintenance = false; refreshActions(); }
}
function backoff(ms, signal) {
  return new Promise(resolve => {
    const done = () => { clearTimeout(timer); signal.removeEventListener('abort', done); resolve(); };
    const timer = setTimeout(done, ms);
    signal.addEventListener('abort', done, { once: true });
    if (signal.aborted) done();
  });
}

async function requestCard(content, config, signal, check, expected = null) {
  const enabled = setting('retryOnce') === true;
  await check();
  try {
    return await requestSummary(content, requestConfig(config), signal);
  } catch (error) {
    const plan = enabled && retryPlan(error, 2000);
    if (!plan || signal.aborted || !isDesignatedGM() || setting('retryOnce') !== true) throw error;
    await backoff(Math.max(250, plan.delay), signal);
    await check('retry');
    if (setting('retryOnce') !== true) throw error;
    // Another writer may have filled the miss or replaced the confirmed entry.
    try {
      const saved = (await cache.getMany([content.hash])).get(content.hash) ?? null;
      if (await summaryVersion(saved) !== expected) throw new ProviderError('changed');
      await cache.prepare(() => !signal.aborted && isDesignatedGM());
    } catch (failure) {
      throw failure instanceof ProviderError ? failure : new ProviderError('cache');
    }
    await check('retry');
    if (setting('retryOnce') !== true || localBatch || maintenance) throw error;
    return requestSummary(content, requestConfig(config), signal, 2, plan.correction);
  }
}

function obtain(content, config, { signal, liveCheck, storageCheck }) {
  const sessionSignal = session.signal;
  signal = signal ? AbortSignal.any([signal, sessionSignal]) : sessionSignal;
  const active = () => { if (signal.aborted) throw new ProviderError('cancelled'); };
  if (localBatch) throw new ProviderError('cancelled');
  return queue.run(content.hash, async () => {
    active();
    requireGM();
    if (maintenance || manual) throw new ProviderError('cancelled');
    const check = async phase => {
      const card = await liveCheck(phase);
      if (!card) throw new ProviderError('cancelled');
      active();
      requireGM();
      let current;
      try { current = localConfig(); } catch { throw new ProviderError('config'); }
      if (!sameConfig(current, config) || !canGenerate()) throw new ProviderError('cancelled');
      return card;
    };
    if (!storageCheck()) throw new ProviderError('cancelled');
    const hit = await libraryGet(content).catch(() => { throw new ProviderError('cache'); });
    if (hit !== null) { await check(); return hit; }
    if (!storageCheck()) throw new ProviderError('cancelled');
    await cache.prepare(() => !signal.aborted && storageCheck());
    let summary;
    try {
      summary = await requestCard(content, config, signal, check);
    } catch (error) {
      if (!signal.aborted && isDesignatedGM() && providerFailed(error)) {
        failedHashes.add(content.hash);
        rememberFailure(content.hash, error);
      }
      throw error;
    }
    const current = () => !signal.aborted && isDesignatedGM() && storageCheck() && sameConfig(localConfig(), config);
    if (!current()) throw new ProviderError('cancelled');
    if (summary.sections?.some(row => row.role === 'original')) {
      const card = await check();
      try { showSummary(card, content, summary, true); }
      catch { throw new ProviderError('render'); }
    }
    try { await cache.put(content.hash, content.sections, summary, { current }); }
    catch (error) {
      if (current()) failedHashes.add(content.hash);
      throw error instanceof LibraryError ? error : new ProviderError('cache');
    }
    failedHashes.delete(content.hash);
    liveFailures.delete(content.hash);
    return summary;
  });
}

const CARD = '.pf2e.chat-card.item-card[data-cast-rank] > section.card-content';
const SECRET = '.secret, [data-visibility]:not([data-visibility="all"])';
const recent = new Map();
const rendered = new Map();
const tracked = new WeakMap();
const cards = new Set();
const sharedRequests = new Map();
const generation = new WeakMap();
const painted = new WeakMap();
const buttons = new WeakMap();
// Include detached cards awaiting Foundry insertion without retaining chat DOM.
const actions = new Set();
// Retry labels are session-local; persist only if retry history across reloads is needed.
const failedHashes = new Set();
// Live receipts follow the current GM session; bulk checkpoints retain their own receipts.
const liveFailures = new Map();
function rememberFailure(hash, error, fallback) {
  liveFailures.delete(hash);
  liveFailures.set(hash, failureReceipt(error, fallback, undefined, failureDiagnosticsEnabled()));
  if (liveFailures.size > 64) liveFailures.delete(liveFailures.keys().next().value);
}

export function bindFailureCopy(button, feedback, fallback, current, report) {
  let copying = false;
  button.onclick = async event => {
    event.stopPropagation();
    if (copying || !current()) return;
    copying = true;
    feedback.textContent = fallback.value = '';
    fallback.hidden = true;
    try {
      const text = report();
      try {
        await navigator.clipboard.writeText(text);
        if (current()) feedback.textContent = 'Failure details copied.';
      } catch {
        if (!current()) return;
        feedback.textContent = 'Could not copy automatically. Press Ctrl+C or Cmd+C to copy selected text.';
        fallback.value = report(); // Recheck opt-in if it changed during the clipboard request.
        fallback.hidden = false;
        fallback.focus(); fallback.select(); fallback.scrollTop = 0;
      }
    } finally { copying = false; }
  };
}

function removeAction(state) {
  state?.button.remove();
  state?.failurePanel?.remove();
}

function updateFailureCopy(state) {
  const receipt = liveFailures.get(state.hash);
  if (receipt === state.receipt) return;
  state.failurePanel?.remove();
  state.receipt = receipt;
  if (!receipt || !isDesignatedGM()) return;
  const { button, id } = state, doc = button.ownerDocument, signal = session.signal, { user, world } = identity();
  const message = game.messages?.get(id), source = sourceOf(message);
  const panel = state.failurePanel = doc.createElement('div');
  panel.className = 'psh-live-failure';
  const copy = doc.createElement('button'), feedback = doc.createElement('p'), fallback = doc.createElement('textarea');
  copy.type = 'button'; copy.className = 'psh-reprocess'; copy.dataset.copyFailures = ''; copy.textContent = 'Copy failure details';
  feedback.setAttribute('role', 'status');
  fallback.setAttribute('aria-label', 'Failure details to copy');
  fallback.readOnly = fallback.hidden = true;
  panel.append(copy, feedback, fallback);
  button.after(panel);
  const current = () => !signal.aborted && panel.isConnected && !panel.closest('[hidden]') && connectedCard(state.section) && isDesignatedGM()
    && game.user?.id === user && game.world?.id === world && liveFailures.get(state.hash) === receipt
    && visibleSpell(game.messages?.get(id)) && sourceOf(game.messages?.get(id)) === source;
  bindFailureCopy(copy, feedback, fallback, current, () => [failureReason(receipt), failureDiagnosticsEnabled() && failureStructure(receipt)].filter(Boolean).join('\n'));
}
function blockedAction(hash) {
  if (hash && manual?.hash === hash && manual.signal === session.signal) return ['Reprocessing spell…', 'This spell is already being reprocessed. Please wait.'];
  if (hash && queue.has(hash)) return ['Summarizing spell…', 'This spell is already being summarized. Please wait.'];
  if (localBatch) return ['Waiting for compendium processing…', 'Please wait for compendium processing to finish.'];
  if (maintenance) return ['Waiting for saved summaries to update…', 'Please wait for the saved summaries to finish updating.'];
  if (manual || queue.busy) return ['Waiting for another spell…', 'Please wait for the other spell to finish.'];
  if (confirming) return ['Waiting for confirmation…', 'Please finish the open confirmation first.'];
  return null;
}
function updateAction(state) {
  const { button, hash, pending, section } = state;
  const label = failedHashes.has(hash) ? 'Retry summary' : 'Reprocess spell';
  const blocked = blockedAction(hash);
  const text = confirming?.section === section && blocked?.[0] === 'Waiting for confirmation…'
    ? label : blocked?.[0] ?? (pending ? 'Checking spell…' : label);
  button.disabled = Boolean(blocked || pending);
  if (button.textContent !== text) button.textContent = text;
  updateFailureCopy(state);
}
function refreshActions(reset = false) {
  for (const ref of actions) {
    const state = ref.deref();
    if (!state?.button.parentElement) { actions.delete(ref); continue; }
    if (!isDesignatedGM() || !canGenerate()) { removeAction(state); actions.delete(ref); continue; }
    if (reset) {
      state.hash = undefined;
      state.pending = false;
      const { id } = state;
      const signal = session.signal, token = generation.get(state.section);
      const message = game.messages?.get(id);
      if (visibleSpell(message)) {
        const source = message.item.system?.description?.value;
        spellContent(message.item).then(content => {
          const current = ref.deref(), latest = game.messages?.get(id);
          if (!content || signal.aborted || !current?.button.parentElement || generation.get(current.section) !== token
            || buttons.get(current.section) !== current || !paintable(current.section) || !visibleSpell(latest)
            || latest.item.system?.description?.value !== source) return;
          current.hash = content.hash;
          updateAction(current);
        }).catch(() => { /* Leave the hash unset. */ });
      }
    }
    updateAction(state);
  }
}
const providerFailed = error => error instanceof ProviderError && !['cancelled', 'changed', 'config', 'cache', 'render'].includes(error.category);
const LIVE_MS = 120_000;
let started = Infinity;
const liveNotices = new Map();
function warnLive(live, message, error) {
  if (live.warned || error?.category === 'cancelled') return;
  live.warned = true;
  const reason = error instanceof LibraryError ? error.message : safeReason(error);
  const category = error instanceof ProviderError ? error.category : 'cache';
  const now = Date.now();
  if (now - (liveNotices.get(category) ?? -Infinity) < 30_000) return;
  liveNotices.set(category, now);
  const name = String(message.item.name ?? '').slice(0, 256).replace(/<[^>]*>/g, '')
    .replace(/[^\p{L}\p{N}\p{M} '\-–]/gu, ' ').replace(/\s+/g, ' ').trim().slice(0, 80) || 'Spell';
  globalThis.ui?.notifications?.warn(`PF2e Chat Card Clarity — ${name}: ${reason} Original spell text shown.`);
}
export function startLiveClock() { started = Date.now(); }
function prune(now) {
  for (const [id, record] of recent) if (record.expires < now) recent.delete(id);
  for (const [id, record] of rendered) if (record.expires < now) rendered.delete(id);
  for (const ref of actions) if (!ref.deref()?.button.parentElement) actions.delete(ref);
}
export function isNewMessage(message, now, readyAt) {
  const stamp = message.timestamp;
  return Number.isFinite(stamp) && stamp >= readyAt && stamp >= now - LIVE_MS && stamp <= now + 5000;
}
function spellVisible(message) {
  return message?.visible && message.isContentVisible && !message.isRoll && isEligibleSpell(message.item);
}
function publicSpell(message) {
  return spellVisible(message) && !message.blind && !message.whisper?.length && !message.isPrivate
    && (!message.rollMode || message.rollMode === 'publicroll');
}
function visibleSpell(message) { return game.user?.isGM && spellVisible(message); }
function mayReceive(message) {
  return !game.user?.isGM && publicSpell(message) && setting('visibility') === 'all' && setting('showSummaries') === true;
}
function paintable(section) {
  return section && !section.closest('[hidden], [aria-hidden="true"]');
}
function visiblyPaintable(section) {
  if (!paintable(section)) return false;
  for (let node = section; node; node = node.parentElement) {
    const style = getComputedStyle(node);
    if (style.display === 'none' || style.visibility === 'hidden' || style.visibility === 'collapse' || style.opacity === '0') return false;
  }
  return true;
}
// Weak roots include cards rendered before insertion and history outside the live window.
function track(message, root) {
  const previous = tracked.get(root);
  if (!previous) {
    for (const ref of cards) if (!ref.deref()) cards.delete(ref);
    cards.add(new WeakRef(root));
  } else if (previous.id !== message.id) {
    const section = root.querySelector(CARD);
    clearSummary(section);
    painted.delete(section);
  }
  tracked.set(root, message);
}
function refreshCards(includeProcessor = false) {
  if (!includeProcessor && isDesignatedGM()) return;
  for (const ref of cards) {
    const root = ref.deref();
    if (!root) { cards.delete(ref); continue; }
    const message = tracked.get(root);
    const section = root.querySelector(CARD);
    if (includeProcessor && section) painted.delete(section);
    const current = game.messages ? game.messages.get(message.id) : message;
    if (current) onRenderMessage(current, root, true);
    else if (section) {
      generation.delete(section); clearSummary(section); painted.delete(section); removeAction(buttons.get(section));
    }
  }
}
export function libraryCleared() {
  session.abort();
  session = new AbortController();
  sharing.invalidate();
  sharedRequests.clear();
  recent.clear();
  if (game.user?.isGM) refreshCards(true);
}
export function refreshVisibility() {
  sharedRequests.clear();
  refreshCards();
}
const sourceOf = message => message?.item?.system?.description?.value;
async function sharedContent(id, permitted) {
  const message = game.messages?.get(id);
  if (message?.id !== id || !permitted(message)) return null;
  const source = sourceOf(message), user = game.user?.id, role = game.user?.isGM, world = game.world?.id;
  if (typeof source !== 'string') return null;
  const template = document.createElement('template');
  template.innerHTML = source;
  if (template.content.querySelector(SECRET)) return null;
  const valid = () => {
    const current = game.messages?.get(id);
    return game.user?.id === user && game.user?.isGM === role && game.world?.id === world &&
      current?.id === id && permitted(current) && sourceOf(current) === source;
  };
  const content = await spellContent(message.item);
  return content && valid() ? { content, valid } : null;
}
async function lookup(id) {
  try {
    const signal = session.signal;
    const shared = await sharedContent(id, message => !maintenance && isDesignatedGM() && publicSpell(message));
    if (!shared || signal.aborted || !shared.valid()) return null;
    const summary = await libraryGet(shared.content);
    if (!summary || signal.aborted || !shared.valid()) return null;
    return { sourceHash: shared.content.hash, summary };
  } catch { return null; }
}
async function publish(id, content, summary, valid) {
  try {
    const shared = await sharedContent(id, message => !maintenance && isDesignatedGM() && publicSpell(message));
    if (!shared || !valid() || !shared.valid()) return;
    if ((await spellContent(game.messages.get(id)?.item))?.hash !== content.hash || !valid() || !shared.valid()) return;
    await sharing.publish(id, shared.content.hash, summary);
  } catch { /* Sharing never affects local rendering or cache. */ }
}
function connectedCard(section) { return section?.isConnected && visiblyPaintable(section); }
function sharedPaintable(section) {
  return visiblyPaintable(section) && !section.closest(SECRET) && !section.querySelector(SECRET);
}
function revokeCards(sender) {
  sharedRequests.clear();
  for (const ref of cards) {
    const section = ref.deref()?.querySelector(CARD);
    if (section && painted.get(section)?.sender === sender) { clearSummary(section); painted.delete(section); }
  }
}
async function receive(id, payload, sender, permitted = () => true) {
  try {
    const shared = await sharedContent(id, mayReceive);
    if (!shared || !shared.valid() || !permitted()) return null;
    const { content } = shared;
    if (payload === undefined) return content.hash;
    if (payload?.sourceHash !== content.hash) return null;
    validateSummary(payload.summary, content.sections);
    for (const ref of cards) {
      const root = ref.deref();
      if (!root) { cards.delete(ref); continue; }
      if (tracked.get(root)?.id !== id || (root.dataset.messageId && root.dataset.messageId !== id)) continue;
      const section = root.querySelector(CARD);
      if (!shared.valid() || !permitted() || !sharedPaintable(section)) continue;
      const previous = painted.get(section);
      if (previous?.sender === sender && previous?.content.hash === content.hash && JSON.stringify(previous.summary) === JSON.stringify(payload.summary)) continue;
      const original = section.querySelector('.psh-summary-toggle')?.textContent === 'Show summary';
      try {
        paint(section, content, payload.summary, sender);
        if (original) section.querySelector('.psh-summary-toggle')?.click();
      } catch { painted.delete(section); clearSummary(section); }
    }
    return content.hash;
  } catch { return null; }
}
async function requestShared(id, root, section, token) {
  try {
    const shared = await sharedContent(id, mayReceive);
    if (generation.get(section) !== token || root.querySelector(CARD) !== section || (root.dataset.messageId && root.dataset.messageId !== id)) return;
    if (!shared || !shared.valid() || !sharedPaintable(section)) { clearSummary(section); painted.delete(section); return; }
    const hash = shared.content.hash;
    if (painted.get(section)?.content.hash === hash) return;
    clearSummary(section);
    painted.delete(section);
    // A second render of the same message can reuse an already validated live result.
    for (const ref of cards) {
      const other = ref.deref();
      if (!other || other === root || tracked.get(other)?.id !== id) continue;
      const previous = painted.get(other.querySelector(CARD));
      if (previous?.content.hash === hash) { paint(section, shared.content, previous.summary, previous.sender); return; }
    }
    const key = JSON.stringify([id, hash]);
    const now = Date.now();
    if (now - (sharedRequests.get(key) ?? -Infinity) < 30_000) return;
    for (const [key, time] of sharedRequests) if (now - time >= 30_000) sharedRequests.delete(key);
    if (sharedRequests.size >= 256) return;
    sharedRequests.set(key, now);
    await sharing.request(id, hash);
  } catch { /* Original remains usable. */ }
}
function paint(section, content, summary, sender) {
  const status = showSummary(section, content, summary);
  painted.set(section, { content, summary, sender, signal: session.signal });
  return status;
}
function reprocessButton(message, root, section) {
  const existing = buttons.get(section);
  if (existing?.button.parentElement && existing.id === message.id) return existing;
  removeAction(existing);
  const button = section.ownerDocument.createElement('button');
  button.type = 'button';
  button.className = 'psh-reprocess';
  button.setAttribute('aria-live', 'polite');
  button.setAttribute('aria-atomic', 'true');
  const state = { button, section, id: message.id, pending: true };
  buttons.set(section, state);
  actions.add(new WeakRef(state));
  updateAction(state);
  const card = section.parentElement;
  card.insertBefore(button, card.querySelector(':scope > :is(footer, .card-footer)'));
  button.addEventListener('click', async event => {
    event.preventDefault();
    event.stopPropagation();
    if (button.disabled) return;
    const signal = session.signal;
    const user = game.user?.id, world = game.world?.id, id = message.id;
    const currentMessage = () => game.messages ? game.messages.get(id) : message;
    const itemIdentity = currentMessage()?.item?.uuid ?? currentMessage()?.item?.id;
    const source = sourceOf(currentMessage());
    const authorized = () => !signal.aborted && isDesignatedGM() && game.user?.id === user && game.world?.id === world && sourceOf(currentMessage()) === source
      && visibleSpell(currentMessage()) && currentMessage()?.id === id && (currentMessage()?.item?.uuid ?? currentMessage()?.item?.id) === itemIdentity;
    const valid = () => authorized() && (!root.dataset.messageId || root.dataset.messageId === id) && root.querySelector(CARD) === section
      && buttons.get(section)?.button === button && button.isConnected && connectedCard(section);
    if (!valid() || !canGenerate() || button.hidden) return;
    const blocked = blockedAction(state.hash);
    if (blocked) {
      globalThis.ui?.notifications?.warn(`PF2e Chat Card Clarity — ${blocked[1]}`);
      updateAction(state);
      return;
    }
    const diagnosticItem = { name: currentMessage().item.name };
    const operation = { section, hash: state.hash, signal };
    confirming = operation;
    refreshActions();
    let config, content, previous, showingOriginal, changed = false, locked = false, stage = 'provider-config-failure';
    const feedback = (text, warning = false) => {
      if (isDesignatedGM() && game.user?.id === user && game.world?.id === world) globalThis.ui?.notifications?.[warning ? 'warn' : 'info']?.(`PF2e Chat Card Clarity — ${text}`);
    };
    const check = async () => {
      if (!valid() || !canGenerate() || !sameConfig(localConfig(), config) || (await spellContent(currentMessage()?.item))?.hash !== content?.hash
        || !valid() || !sameConfig(localConfig(), config)) throw new ProviderError('cancelled');
    };
    try {
      config = localConfig();
      stage = 'render-failure';
      content = await spellContent(currentMessage()?.item);
      if (!content) throw new ProviderError('render');
      await check();
      state.hash = content.hash;
      updateAction(state);
      if (!await foundry.applications.api.DialogV2.confirm({
        window: { title: 'Reprocess spell?' },
        content: '<p>Send this spell description to the configured AI provider again? This request and one optional retry for a short rate limit or invalid reply may cost money. A successful result replaces the saved summary.</p>',
        modal: true, rejectClose: false,
        yes: { label: 'Reprocess spell', default: false }, no: { label: 'Cancel', default: true }
      })) return;
      await check();
      if (localBatch || maintenance || queue.busy || manual) {
        feedback(blockedAction(content.hash)[1], true);
        return;
      }
      operation.hash = content.hash;
      liveFailures.delete(content.hash);
      manual = operation;
      locked = true;
      state.pending = false;
      refreshActions();
      generation.set(section, {}); // Invalidate any outstanding cache-only render.
      const live = recent.get(message.id);
      if (live) { live.attempted = true; live.request = undefined; }
      previous = painted.get(section);
      showingOriginal = section.querySelector('.psh-summary-toggle')?.textContent === 'Show summary';
      stage = 'cache-failure';
      const saved = (await cache.getMany([content.hash])).get(content.hash) ?? null;
      const expected = await summaryVersion(saved);
      if (!valid()) throw new ProviderError('cancelled');
      await cache.prepare(valid);
      stage = 'provider-failure';
      const summary = await requestCard(content, config, signal, check, expected);
      await check();
      if (saved && !originalOnly(saved) && originalOnly(summary)) {
        outcome(diagnosticItem, config, 'refresh', 'model-original');
        feedback('No usable summary. Previous rules retained.');
        return;
      }
      const current = () => authorized() && sameConfig(localConfig(), config);
      if (!current()) throw new ProviderError('cancelled');
      // Prove the native controls can be restored before replacing a good entry.
      stage = 'render-failure';
      changed = true;
      const status = paint(section, content, summary);
      stage = 'cache-failure';
      await cache.put(content.hash, content.sections, summary, { expected, current });
      failedHashes.delete(content.hash);
      await check();
      void publish(id, content, summary, valid);
      outcome(diagnosticItem, config, 'refresh', status);
      feedback(status === 'displayed' ? 'Spell summary refreshed.' : status === 'partial-original' ? 'Spell refreshed; some original rules retained.' : 'Spell refreshed; original rules retained.');
    } catch (error) {
      if (changed && painted.get(section)?.signal === signal) {
        clearSummary(section);
        painted.delete(section);
        if (previous?.signal === signal && previous.content.hash === content?.hash) {
          try {
            await check();
            paint(section, previous.content, previous.summary);
            if (showingOriginal) section.querySelector('.psh-summary-toggle')?.click();
          } catch { /* Original rules remain. */ }
        }
      }
      if (content && valid()) {
        if (stage === 'provider-failure' && providerFailed(error)) failedHashes.add(content.hash);
        if (!['cancelled', 'changed'].includes(error?.category)) {
          rememberFailure(content.hash, error, stage === 'cache-failure' ? 'cache' : stage === 'render-failure' ? 'render' : 'config');
        }
      }
      const status = error instanceof ProviderError ? failureStatus(error) : stage;
      outcome(diagnosticItem, config, 'refresh', status);
      const recover = stage === 'provider-failure' && ['network', 'timeout', 'server', 'structure'].includes(error?.category)
        ? ' The provider may already have charged; check before trying again.' : '';
      feedback(status === 'stale' ? 'Spell or settings changed. Try again.' : `Could not refresh spell. ${safeReason(error, stage === 'cache-failure' ? 'cache' : stage === 'render-failure' ? 'render' : 'config')} Previous rules retained.${recover}`, true);
    } finally {
      if (locked) manual = false;
      confirming = false;
      refreshActions();
      updateAction(state);
      if (valid()) button.focus();
    }
  });
  return state;
}
async function waitForConnection(card) {
  // ponytail: poll briefly for Foundry's batched insertion; later renders can use cache.
  const deadline = Date.now() + 1000;
  for (let section; Date.now() <= deadline && (section = card());) {
    if (section.isConnected) return true;
    await new Promise(resolve => setTimeout(resolve, 25));
  }
  return false;
}
export function onCreateMessage(message) {
  const now = Date.now();
  prune(now);
  if (!isDesignatedGM() || !visibleSpell(message) || !isNewMessage(message, now, started)) return;
  if (recent.has(message.id)) return;
  // Casts overlapping a local batch stay cache-only, even if rendering finishes after release.
  recent.set(message.id, { expires: now + LIVE_MS, attempted: localBatch || maintenance, batchRevision, autoRequest: autoEnabled(),
    content: spellContent(message.item).catch(() => { outcome(message.item, null, 'miss', 'render-failure'); return null; }) });
  // Creation and chat rendering may arrive in either order.
  const root = rendered.get(message.id)?.root.deref();
  if (root) onRenderMessage(message, root);
}
export function onRenderMessage(message, root, cacheOnly = false) {
  const section = root.querySelector(CARD);
  if (section) track(message, root);
  if (!visibleSpell(message) || !paintable(section)) {
    if (section) {
      removeAction(buttons.get(section));
      const token = {};
      generation.set(section, token);
      if (mayReceive(message) && sharedPaintable(section)) void requestShared(message.id, root, section, token);
      else { clearSummary(section); painted.delete(section); }
    }
    if (!isDesignatedGM()) refreshActions();
    return;
  }
  const state = reprocessButton(message, root, section);
  if (manual?.section === section && manual.signal === session.signal) return;
  if (!isDesignatedGM() || !canGenerate()) removeAction(state);
  state.pending = true;
  state.hash = undefined;
  updateAction(state);
  const now = Date.now();
  prune(now);
  // Weak references cover render-before-create without retaining old chat HTML.
  rendered.set(message.id, { root: new WeakRef(root), expires: Math.max(now + LIVE_MS, recent.get(message.id)?.expires ?? 0) });
  const token = {};
  generation.set(section, token);
  clearSummary(section);
  painted.delete(section);
  const signal = session.signal, id = message.id;
  let diagnosticConfig;
  const currentMessage = () => game.messages ? game.messages.get(id) : message;
  const source = sourceOf(message), { user, world } = identity();
  const itemIdentity = message.item.uuid ?? message.item.id;
  const messageValid = () => !signal.aborted && visibleSpell(currentMessage()) && sourceOf(currentMessage()) === source
    && (currentMessage().item.uuid ?? currentMessage().item.id) === itemIdentity
    && game.user?.id === user && game.world?.id === world;
  const valid = () => generation.get(section) === token && messageValid()
    && (!root.dataset.messageId || root.dataset.messageId === id) && currentMessage()?.id === id
    && root.querySelector(CARD) === section;
  let cacheStatus = 'miss';
  const diagnosticItem = { name: message.item.name };
  const finish = status => outcome(diagnosticItem, diagnosticConfig, cacheStatus, status);
  void (async () => {
    const live = cacheOnly ? undefined : recent.get(message.id);
    let content;
    const source = message.item.system?.description?.value;
    try { content = await spellContent(message.item); } catch {
      finish('render-failure');
      if (live && live.expires >= Date.now() && valid() && paintable(section) && section.isConnected
        && currentMessage()?.item.system?.description?.value === source) warnLive(live, currentMessage(), new ProviderError('render'));
      return;
    }
    if (!content || !valid()) { finish(content ? 'stale' : 'render-failure'); return; }
    state.hash = content.hash;
    updateAction(state);
    const eligibleLive = async () => live && recent.get(message.id) === live && live.expires >= Date.now()
      && (await live.content)?.hash === content.hash && valid() && paintable(section)
      && (await spellContent(currentMessage()?.item))?.hash === content.hash && valid();
    const notice = async error => {
      if (!await eligibleLive() || !section.isConnected) return;
      if (['cache', 'render'].includes(error?.category)) rememberFailure(content.hash, error);
      warnLive(live, currentMessage(), error);
    };
    let summary;
    try {
      summary = await libraryGet(content);
    } catch (error) {
      finish('cache-failure');
      if (valid() && section.isConnected) {
        rememberFailure(content.hash, error);
        warnLive(live ?? {}, currentMessage(), error instanceof LibraryError ? error : new ProviderError('cache'));
      }
      return;
    }
    cacheStatus = summary === null ? 'miss' : 'hit';
    if (!valid()) { finish('stale'); return; }
    if (await eligibleLive()) {
      if (!valid() || !paintable(section)) { finish('stale'); return; }
      if (!live.attempted) {
        live.attempted = true;
        if (summary === null && canGenerate() && !localBatch && batchRevision === live.batchRevision && !maintenance && !manual && !failedHashes.has(content.hash) && live.autoRequest && autoEnabled()) {
          live.request = Promise.resolve().then(() => {
            let config;
            if (!messageValid() || !canGenerate()) throw new ProviderError('cancelled');
            try { config = localConfig(); } catch { throw new ProviderError('config'); }
            diagnosticConfig = config;
            if (localBatch || batchRevision !== live.batchRevision || maintenance || manual) throw new ProviderError('cancelled');
            let admitted = false;
            return obtain(content, config, { storageCheck: messageValid, liveCheck: async phase => {
              const eligibleCard = () => {
                const current = currentMessage();
                const root = rendered.get(message.id)?.root.deref(), card = root?.querySelector(CARD);
                return messageValid() && autoEnabled() && live.expires >= Date.now() && current?.id === id
                  && tracked.get(root)?.id === id && (!root.dataset.messageId || root.dataset.messageId === id)
                  && (phase === 'retry' ? visiblyPaintable(card) : paintable(card)) ? card : null;
              };
              if (!await waitForConnection(eligibleCard)) return false;
              const current = currentMessage();
              if (!current || (await spellContent(current.item))?.hash !== content.hash || !eligibleCard()?.isConnected) return false;
              if (!admitted) {
                // Long attempts must not expire merely because the initial new-cast window elapsed.
                admitted = true;
                live.expires = Math.max(live.expires, Date.now() + 2 * timeoutSeconds(config.requestTimeout) * 1000 + 3000);
                rendered.get(message.id).expires = live.expires;
              }
              return eligibleCard();
            } });
          });
        }
      }
      if (summary === null && live.request) {
        try { summary = await live.request; } catch (error) {
          finish(failureStatus(error));
          if (valid() && autoEnabled()) await notice(error);
          return;
        }
      }
    }
    if (!valid() || !paintable(section) || (await spellContent(currentMessage()?.item))?.hash !== content.hash
      || !valid() || !paintable(section)) {
      finish('stale');
      return;
    }
    if (summary) {
      try {
        finish(paint(section, content, summary));
        void publish(id, content, summary, valid);
      } catch {
        finish('render-failure');
        await notice(new ProviderError('render'));
      }
    } else finish('original');
  })().catch(() => {
    finish('render-failure'); // Chat remains usable; never log the swallowed exception.
  }).finally(() => {
    if (generation.get(section) !== token || signal.aborted) return;
    state.pending = false;
    if (!isDesignatedGM() || !canGenerate() || state.button.hidden) removeAction(state);
    else updateAction(state);
  });
}
