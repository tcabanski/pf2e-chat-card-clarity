import { clearSummary, clearSummaries, showSummary, validateSummary, DEFAULT_SUMMARY_PROMPT } from './summary.js';
import { createSharing, publicSpellSource } from './sharing.js';
import { spellContent } from './content.js';
import { SpellCache } from './storage.js';
import { shared, remoteGet, remoteGenerate, remoteStatus, sharedProviderReady, scheduleSharedSync, startSharedSync, invalidateSharedAccess } from './remote.js';
import { requestSummary, validateProviderConfig, validateProviderUrl, validateProviderKey, ProviderAuthError, ProviderError, safeReason, timeoutSeconds, REASONING_EFFORTS } from './provider.js';

export const ID = 'pf2e-chat-card-clarity';
export const cache = new SpellCache();
const setting = name => game.settings.get(ID, name);
// Fixed v0.3.0/v0.3.1 defaults, not the default of whatever version runs next.
const legacyDefaults = new Set([
  `Write a PF2e GM combat reference card in terse stat-block fragments, not full sentences. Completeness and accuracy first, scanability second, brevity third. Use plain mechanical labels (Damage, Chain, Limits, Ends), semicolons, ft., Fort, Ref, Will and compact heightening notation (+1d12). Combine related facts; omit flavor and decorative ability names. Never repeat section.title or other headers already shown, including Heightened (+1); give only the mechanics under them. Separate save outcomes, restrictions, triggers, termination and heightening. Keep ALL traits and every mechanical exception with the effect it qualifies. Before returning, check every source section for missing mechanics.`,
  `Write a PF2e GM combat reference card in terse stat-block fragments, not full sentences. Completeness and accuracy first, scanability second, brevity third. Use plain mechanical labels (Damage, Chain, Limits, Ends), semicolons, ft., Fort, Ref, Will and compact heightening notation (+1d12). Combine related facts; omit flavor and decorative ability names. Never invent a Form: label for choice descriptions. Never repeat section.title or other headers already shown, including Heightened (+1); give only the mechanics under them. Separate save outcomes, restrictions, triggers, termination and heightening. Keep ALL traits and every mechanical exception with the effect it qualifies. Before returning, check every source section for missing mechanics.`
]);
export function summaryPromptOverride() {
  const stored = setting('summaryPromptOverride');
  if (stored === 'legacy') {
    const old = setting('summaryPrompt');
    return old?.trim() && !legacyDefaults.has(old) ? old : '';
  }
  // One atomic string setting: empty follows; JSON snapshots cannot collide with the migration marker.
  try { const text = JSON.parse(stored); return typeof text === 'string' && text.trim() ? text : ''; }
  catch { return ''; }
}
export function summaryPrompt(defaultPrompt = DEFAULT_SUMMARY_PROMPT) {
  return summaryPromptOverride() || defaultPrompt;
}
let activeStyle;
const summaryStyle = () => (activeStyle = summaryPrompt().trim());
export function onSummaryPromptChange() {
  if (!game.user?.isGM || shared()) return;
  const previous = activeStyle;
  if (summaryStyle() !== previous) onDesignationChange();
}
let session = new AbortController();
const sharing = createSharing({ eligible, changed: onDesignationChange, lookup, receive, revoked: revokeCards });
export function initSharing() { sharing.init(); }
let watchingSync = false;
export function startSharing() {
  sharing.start();
  if (globalThis.document && !watchingSync) {
    watchingSync = true;
    startSharedSync(isDesignatedGM);
    document.addEventListener('psh-shared-token-change', () => { if (shared()) onDesignationChange(); });
    globalThis.addEventListener?.('storage', event => {
      if (shared() && (event.key === null || event.key.startsWith(`${ID}.serviceToken.`))) onDesignationChange();
    });
    document.addEventListener('psh-shared-access-change', () => {
      if (!shared()) return;
      resetCards(false);
    });
    let ready = false;
    document.addEventListener('psh-shared-sync', () => {
      const previous = ready;
      ready = shared() && isDesignatedGM() && canGenerate();
      if (!ready && previous) refreshActions();
      if (ready && !previous) {
        for (const ref of cards) {
          const root = ref.deref(), message = root && tracked.get(root), section = root?.querySelector(CARD);
          if (!section || !visibleSpell(message) || !paintable(section) || !packSource(message.item) || buttons.get(section)?.button.parentElement) continue;
          onRenderMessage(message, root, true);
        }
      }
    });
  }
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
  invalidateSharedAccess();
  resetCards(true);
  queueMicrotask(scheduleSharedSync);
}
function resetCards(refresh) {
  sharing.invalidate();
  recent.clear();
  failedHashes.clear();
  refreshActions(true);
  liveNotices.clear();
  clearSummaries();
  rendered.clear();
  sharedRequests.clear();
  if (refresh) refreshCards(true);
}
const model = () => String(setting('model') ?? '').trim();
const effort = () => String(setting('reasoningEffort') ?? '').trim();
const contentConfig = () => ({ user: game.user?.id, world: game.world?.id, ...(shared()
  ? { remote: true, serviceUrl: setting('serviceUrl') }
  : { summaryPrompt: summaryStyle(), model: model(), reasoningEffort: effort() }) });
const contentFor = (item, config = contentConfig()) => spellContent(item, config.summaryPrompt, config.model, config.reasoningEffort);
function debugEnabled() { return isDesignatedGM() && setting('debugLogging') === true; }
function requestConfig(config) {
  const user = game.user?.id, world = game.world?.id, enabled = debugEnabled();
  return { ...config, get debugLogging() { return enabled && debugEnabled() && game.user?.id === user && game.world?.id === world; } };
}
export function localConfig() {
  requireProviderGM();
  if (shared()) throw new ProviderError('config');
  const url = setting('providerUrl');
  return { ...contentConfig(), url, key: savedKey(url), requestTimeout: setting('requestTimeout') };
}
export function canGenerate() {
  if (!game.user?.isGM) return false;
  try {
    if (shared()) return sharedProviderReady();
    validateProviderConfig(localConfig());
    return true;
  } catch { return false; }
}
const generationConfig = () => shared() ? contentConfig() : localConfig();
const sameConfig = (a, b) => ['remote', 'serviceUrl', 'url', 'key', 'model', 'reasoningEffort', 'summaryPrompt', 'user', 'world'].every(key => a[key] === b[key]);
const localGet = content => cache.get(content.hash, content.sections, content.legacyHash);
function safeLabel(value, key, fallback, pattern) {
  let text = String(value ?? '').replace(/<[^>]*>|\b[\w+.-]+:\/\/\S+|\bwww\.\S+|\S+@\S+/gi, ' ');
  if (key) text = text.replaceAll(key, ' ');
  return text.replace(pattern, ' ').replace(/\s+/g, ' ').trim().slice(0, 80) || fallback;
}
function outcome(item, config, cacheStatus, status) {
  if (!game.user?.isGM || config?.remote || shared() || !debugEnabled() || (config && (config.user !== game.user?.id || config.world !== game.world?.id))) return;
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
function concurrency() { return !game.user?.isGM ? 1 : shared() ? 2 : Math.min(4, Math.max(1, Math.trunc(Number(setting('concurrency'))) || 1)); }

// One queue for live and bulk work. A hash has at most one outstanding request.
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
const queue = new RequestQueue(concurrency, refreshActions);
let bulk = false;
let forceBulk = false;
let forceRun;
let maintenance = false;
let manual = false;
let confirming = false;
let localBatch = false, batchRevision = 0;
export function beginLocalBatch() {
  if (!isDesignatedGM() || shared() || localBatch || bulk || queue.busy || maintenance || manual) return false;
  localBatch = true;
  batchRevision++;
  refreshActions();
  return true;
}
export function endLocalBatch() { localBatch = false; refreshActions(); }
function requireGM() { if (!isDesignatedGM()) throw new Error('Only the elected processing GM can manage summaries.'); }
async function maintain(task) {
  requireGM();
  if (localBatch || bulk || queue.busy || maintenance || manual) throw new Error('Wait for active requests or cancel processing, then try again.');
  maintenance = true;
  refreshActions();
  try { return await task(); } finally { maintenance = false; refreshActions(); }
}
export const clearCache = () => maintain(async () => { await cache.clear(); forceRun = undefined; });
export const saveImport = data => maintain(() => cache.importData(data));

// A short, cancellable wait occupies the same queue slot; never schedule a later retry.
function backoff(ms, signal) {
  return new Promise(resolve => {
    const done = () => { clearTimeout(timer); signal.removeEventListener('abort', done); resolve(); };
    const timer = setTimeout(done, ms);
    signal.addEventListener('abort', done, { once: true });
    if (signal.aborted) done();
  });
}

function obtain(content, config, { force = false, signal, liveCheck, contentCheck, remoteName } = {}) {
  const sessionSignal = session.signal;
  signal = signal ? AbortSignal.any([signal, sessionSignal]) : sessionSignal;
  const active = () => { if (signal.aborted) throw new ProviderError('cancelled'); };
  if (localBatch) throw new ProviderError('cancelled');
  return queue.run(content.hash, async () => {
    active();
    requireGM();
    if (maintenance || manual) throw new ProviderError('cancelled');
    const check = async () => {
      if ((liveCheck && !await liveCheck()) || (contentCheck && !await contentCheck())) throw new ProviderError('cancelled');
      active();
      requireGM();
      let current;
      try { current = generationConfig(); } catch { throw new ProviderError('config'); }
      if (!sameConfig(current, config) || !canGenerate()) throw new ProviderError(liveCheck ? 'cancelled' : 'changed');
      return config.remote ? current : requestConfig({ ...current, requestTimeout: config.requestTimeout });
    };
    if (config.remote) {
      await check();
      if (!remoteName) throw new ProviderError('cancelled');
      if (!force) {
        const hit = await remoteGet(content, signal);
        await check();
        if (hit !== null) return hit;
      }
      try {
        if (!(await remoteStatus(signal)).ready) throw new ProviderError('config');
        await check();
        const summary = await remoteGenerate(content, { force, signal, name: remoteName });
        await check();
        failedHashes.delete(content.hash);
        return summary;
      } catch (error) {
        if (!signal.aborted && isDesignatedGM() && providerFailed(error)) failedHashes.add(content.hash);
        throw error;
      }
    }
    if (!force) {
      const hit = await localGet(content).catch(() => { throw new ProviderError('cache'); });
      if (hit !== null) { await check(); return hit; }
    }
    let summary;
    try {
      try {
        summary = await requestSummary(content, await check(), signal);
      } catch (error) {
        // A transport timeout, 5xx or lost response can already have been billed.
      if (!liveCheck || signal.aborted || !isDesignatedGM() || setting('retryOnce') !== true || !(error instanceof ProviderError)
        || !['rate', 'placeholders'].includes(error.category) || error.retryAfter > 2000) throw error;
        await backoff(Math.max(250, error.retryAfter), signal);
        const current = await check();
        if (setting('retryOnce') === false) throw error;
        summary = await requestSummary(content, current, signal, 2, error.category === 'placeholders');
      }
    } catch (error) {
      if (!signal.aborted && isDesignatedGM() && providerFailed(error)) failedHashes.add(content.hash);
      throw error;
    }
    await check();
    failedHashes.delete(content.hash);
    active();
    requireGM();
    await cache.put(content.hash, content.sections, summary).catch(() => { throw new ProviderError('cache'); });
    return summary;
  });
}

export async function processCompendium({ force = false, signal, onProgress = () => {} } = {}) {
  requireGM();
  if (localBatch || bulk || maintenance || manual || (force && queue.busy)) throw new Error('Another cache operation is in progress.');
  let config;
  try { config = localConfig(); validateProviderConfig(config); } catch { throw new ProviderError('config'); }
  const stop = new AbortController();
  signal = AbortSignal.any([session.signal, stop.signal, ...(signal ? [signal] : [])]);
  bulk = true;
  forceBulk = force;
  refreshActions();
  try {
    const pack = game.packs.get('pf2e.spells-srd');
    if (!pack) throw new Error('The PF2e spells compendium is unavailable.');
    const index = await pack.getIndex();
    const entries = Array.from(index.values());
    const progress = { total: entries.length, pending: entries.length, skipped: 0, failed: 0, completed: 0 };
    const publish = () => onProgress({ ...progress });
    publish();
    let next = 0;
    const seen = new Set();
    // ponytail: force-run checkpoints survive menu closure but not page reload.
    // Persist a processing revision only if cross-session force resume is needed.
    if (force) {
      const revision = JSON.stringify([config.url, config.model, config.reasoningEffort, config.summaryPrompt]);
      if (forceRun?.revision !== revision) {
        forceRun = { revision, completed: new Set() };
      }
    }
    const worker = async () => {
      while (!signal?.aborted && isDesignatedGM() && next < entries.length) {
        const entry = entries[next++];
        let result = 'skipped', item, cacheStatus = force ? 'refresh' : 'miss', stage = 'render-failure';
        try {
          item = await pack.getDocument(entry._id);
          signal?.throwIfAborted();
          const content = await contentFor(item, config);
          if (content && !seen.has(content.hash)) {
            seen.add(content.hash);
            stage = 'cache-failure';
            const cached = await localGet(content);
            signal.throwIfAborted();
            requireGM();
            if (!sameConfig(localConfig(), config)) throw new ProviderError('changed');
            if (cached === null || (force && !forceRun.completed.has(content.hash))) {
              const summary = await obtain(content, config, { force, signal, contentCheck: async () =>
                (await contentFor(await pack.getDocument(entry._id), config))?.hash === content.hash });
              if (force) forceRun.completed.add(content.hash);
              result = 'completed';
              outcome(item, config, cacheStatus, summary.original ? 'model-original' : 'cached');
            } else {
              outcome(item, config, 'hit', cached.original ? 'model-original' : 'cached');
            }
          }
        } catch (error) {
          outcome(item, config, cacheStatus, signal.aborted ? 'stale' : error instanceof ProviderError ? failureStatus(error) : stage);
          if (signal.aborted || !isDesignatedGM()) return; // Keep unfinished entries pending for rerun.
          progress.lastFailure = safeReason(error);
          if (error instanceof ProviderAuthError) {
            progress.authFailed = true;
            stop.abort();
          }
          result = 'failed';
        }
        progress[result]++;
        progress.pending--;
        publish();
      }
    };
    await Promise.all(Array.from({ length: concurrency() }, worker));
    if (force && !progress.failed && !progress.pending) forceRun = undefined;
    return { ...progress };
  } finally { bulk = false; forceBulk = false; refreshActions(); }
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
function blockedAction(hash) {
  if (hash && manual?.hash === hash && manual.signal === session.signal) return ['Reprocessing spell…', 'This spell is already being reprocessed. Please wait.'];
  if (hash && queue.has(hash)) return ['Summarizing spell…', 'This spell is already being summarized. Please wait.'];
  if (localBatch || bulk) return ['Waiting for compendium processing…', 'Please wait for compendium processing to finish.'];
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
}
function refreshActions(reset = false) {
  for (const ref of actions) {
    const state = ref.deref();
    if (!state?.button.parentElement) { actions.delete(ref); continue; }
    if (!isDesignatedGM() || !canGenerate()) { state.button.remove(); actions.delete(ref); continue; }
    if (reset) {
      state.hash = undefined;
      state.pending = false;
      const { id } = state;
      const signal = session.signal, token = generation.get(state.section);
      const message = game.messages?.get(id);
      if (visibleSpell(message)) {
        const source = message.item.system?.description?.value;
        contentFor(message.item).then(content => {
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
  const reason = safeReason(error);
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
  return message?.visible && message.isContentVisible && !message.isRoll && message.item?.type === 'spell';
}
function publicSpell(message) {
  return spellVisible(message) && !message.blind && !message.whisper?.length && !message.isPrivate
    && (!message.rollMode || message.rollMode === 'publicroll');
}
function visibleSpell(message) { return isDesignatedGM() && spellVisible(message); }
function mayReceive(message) {
  return !isDesignatedGM() && publicSpell(message) && (game.user?.isGM ||
    (setting('visibility') === 'all' && setting('showSummaries') === true));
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
      generation.delete(section); clearSummary(section); painted.delete(section); buttons.get(section)?.button.remove();
    }
  }
}
export function refreshVisibility() {
  sharedRequests.clear();
  refreshCards();
}
const sourceOf = message => message?.item?.system?.description?.value;
const packId = 'pf2e.spells-srd';
function packSource(item) {
  return [item?.uuid, item?._stats?.compendiumSource, item?.flags?.core?.sourceId]
    .map(uuid => typeof uuid === 'string' && /^Compendium\.pf2e\.spells-srd\.(?:Item\.)?([\w-]+)$/.exec(uuid)?.[1])
    .find(Boolean) || (item?.pack === packId && /^[\w-]+$/.test(item.id ?? '') ? item.id : null);
}
// A claimed source UUID alone is not proof: actor spells can be edited or private.
async function publicPackSpell(currentMessage, valid, section) {
  const message = currentMessage(), source = sourceOf(message), id = packSource(message?.item);
  const allowed = () => valid() && publicSpell(currentMessage()) && sourceOf(currentMessage()) === source
    && packSource(currentMessage()?.item) === id && (!section || sharedPaintable(section));
  if (!id || !allowed() || !publicSpellSource(source)) return null;
  try {
    const item = await game.packs.get(packId)?.getDocument(id);
    return allowed() && item?.type === 'spell' && item.system?.description?.value === source ? { name: item.name || 'Spell' } : null;
  } catch { return null; }
}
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
    const shared = await sharedContent(id, message => isDesignatedGM() && publicSpell(message));
    if (!shared || signal.aborted || !shared.valid()) return null;
    const content = await contentFor(game.messages.get(id).item);
    if (!content || signal.aborted || !shared.valid()) return null;
    const backend = contentConfig();
    const valid = () => !signal.aborted && shared.valid() && sameConfig(backend, contentConfig());
    const current = () => game.messages.get(id);
    const remote = backend.remote && await publicPackSpell(current, valid);
    if (!valid()) return null;
    const summary = remote ? await remoteGet(content, signal) : await localGet(content);
    if (remote && !await publicPackSpell(current, valid)) return null;
    if (!summary || !valid() || (await contentFor(game.messages.get(id)?.item))?.hash !== content.hash
      || signal.aborted || !shared.valid()) return null;
    return { sourceHash: shared.content.hash, summary };
  } catch { return null; }
}
async function publish(id, content, summary, valid) {
  try {
    const shared = await sharedContent(id, message => isDesignatedGM() && publicSpell(message));
    if (!shared || !valid() || !shared.valid()) return;
    if ((await contentFor(game.messages.get(id)?.item))?.hash !== content.hash || !valid() || !shared.valid()) return;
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
  existing?.button.remove();
  const button = section.ownerDocument.createElement('button');
  button.type = 'button';
  button.className = 'psh-reprocess';
  button.setAttribute('aria-live', 'polite');
  button.setAttribute('aria-atomic', 'true');
  const state = { button, section, id: message.id, pending: true };
  button.hidden = shared();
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
    const valid = () => !signal.aborted && game.user?.id === user && game.world?.id === world && sourceOf(currentMessage()) === source
      && visibleSpell(currentMessage()) && currentMessage()?.id === id && (currentMessage()?.item?.uuid ?? currentMessage()?.item?.id) === itemIdentity
      && (!root.dataset.messageId || root.dataset.messageId === id) && root.querySelector(CARD) === section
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
    let config = contentConfig(), content, previous, showingOriginal, changed = false, locked = false, stage = 'provider-config-failure';
    const feedback = (text, warning = false) => {
      if (isDesignatedGM() && game.user?.id === user && game.world?.id === world) globalThis.ui?.notifications?.[warning ? 'warn' : 'info']?.(`PF2e Chat Card Clarity — ${text}`);
    };
    const check = async () => {
      if (!valid() || !canGenerate() || !sameConfig(generationConfig(), config) || (await contentFor(currentMessage()?.item))?.hash !== content?.hash
        || !valid() || !sameConfig(generationConfig(), config)) throw new ProviderError('cancelled');
      const remote = config.remote ? await publicPackSpell(currentMessage, valid, section) : null;
      if (!valid() || !sameConfig(generationConfig(), config) || (config.remote && !remote)) throw new ProviderError('cancelled');
      return remote;
    };
    try {
      config = generationConfig();
      stage = 'render-failure';
      content = await contentFor(currentMessage()?.item, config);
      if (!content) throw new ProviderError('render');
      await check();
      state.hash = content.hash;
      updateAction(state);
      if (!await foundry.applications.api.DialogV2.confirm({
        window: { title: 'Reprocess spell?' },
        content: '<p>Send this spell description to the configured AI provider again? The request and any configured retries may cost money. A successful result replaces the saved summary.</p>',
        modal: true, rejectClose: false,
        yes: { label: 'Reprocess spell', default: false }, no: { label: 'Cancel', default: true }
      })) return;
      await check();
      if (localBatch || bulk || maintenance || queue.busy || manual) {
        feedback(blockedAction(content.hash)[1], true);
        return;
      }
      operation.hash = content.hash;
      manual = operation;
      locked = true;
      state.pending = false;
      refreshActions();
      generation.set(section, {}); // Invalidate any outstanding cache-only render.
      const live = recent.get(message.id);
      if (live) { live.attempted = true; live.request = undefined; }
      previous = painted.get(section);
      showingOriginal = section.querySelector('.psh-summary-toggle')?.textContent === 'Show summary';
      if (config.remote && !(await remoteStatus(signal)).ready) throw new ProviderError('config');
      const remote = await check();
      stage = 'provider-failure';
      const summary = config.remote
        ? await remoteGenerate(content, { force: true, signal, name: remote.name })
        : await requestSummary(content, requestConfig(config), signal);
      await check();
      failedHashes.delete(content.hash);
      stage = 'render-failure';
      changed = true;
      const status = paint(section, content, summary);
      await check();
      stage = 'cache-failure';
      if (!config.remote) await cache.put(content.hash, content.sections, summary);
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
      if (stage === 'provider-failure' && providerFailed(error) && !signal.aborted && valid()) failedHashes.add(content.hash);
      const status = error instanceof ProviderError ? failureStatus(error) : stage;
      outcome(diagnosticItem, config, 'refresh', status);
      const recover = config?.remote && stage === 'provider-failure' && ['network', 'timeout', 'server', 'structure'].includes(error?.category)
        ? ' Check the job in Spell Cache before trying again; the provider may already have accepted it.' : '';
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
  if (!visibleSpell(message) || !isNewMessage(message, now, started)) return;
  if (recent.has(message.id)) return;
  const config = contentConfig();
  // Casts overlapping a local batch stay cache-only, even if rendering finishes after release.
  recent.set(message.id, { expires: now + LIVE_MS, attempted: localBatch, batchRevision, autoRequest: setting('autoRequest'),
    content: contentFor(message.item, config).catch(() => { outcome(message.item, config, 'miss', 'render-failure'); return null; }) });
  // Creation and chat rendering may arrive in either order.
  const root = rendered.get(message.id)?.root.deref();
  if (root) onRenderMessage(message, root);
}
export function onRenderMessage(message, root, cacheOnly = false) {
  const section = root.querySelector(CARD);
  if (section) track(message, root);
  if (!visibleSpell(message) || !paintable(section)) {
    if (section) {
      buttons.get(section)?.button.remove();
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
  if (!canGenerate()) state.button.remove();
  else state.button.hidden = shared();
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
  let diagnosticConfig = contentConfig();
  const currentMessage = () => game.messages ? game.messages.get(id) : message;
  const source = sourceOf(message), backend = diagnosticConfig;
  const backendValid = () => !signal.aborted && visibleSpell(currentMessage()) && sourceOf(currentMessage()) === source
    && sameConfig(backend, contentConfig());
  const valid = () => generation.get(section) === token && backendValid()
    && (!root.dataset.messageId || root.dataset.messageId === id) && currentMessage()?.id === id
    && root.querySelector(CARD) === section;
  let cacheStatus = 'miss';
  const diagnosticItem = { name: message.item.name };
  const finish = status => outcome(diagnosticItem, diagnosticConfig, cacheStatus, status);
  void (async () => {
    const live = cacheOnly ? undefined : recent.get(message.id);
    let content;
    const source = message.item.system?.description?.value;
    try { content = await contentFor(message.item, diagnosticConfig); } catch {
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
      && (await contentFor(currentMessage()?.item))?.hash === content.hash && valid();
    const notice = async error => {
      if (await eligibleLive() && section.isConnected) warnLive(live, currentMessage(), error);
    };
    const remote = backend.remote ? await publicPackSpell(currentMessage, valid, section) : null;
    if (!valid()) { finish('stale'); return; }
    if (backend.remote) state.button.hidden = !remote;
    let summary;
    try {
      summary = remote ? await remoteGet(content, signal) : await localGet(content);
      if (remote && !await publicPackSpell(currentMessage, valid, section)) { finish('stale'); return; }
    } catch {
      finish('cache-failure');
      await notice(new ProviderError('cache'));
      return;
    }
    cacheStatus = summary === null ? 'miss' : 'hit';
    if (!valid()) { finish('stale'); return; }
    if (await eligibleLive()) {
      if (!valid() || !paintable(section)) { finish('stale'); return; }
      if (!live.attempted) {
        live.attempted = true;
        if (summary === null && canGenerate() && (!backend.remote || remote) && !localBatch && batchRevision === live.batchRevision && !maintenance && !forceBulk && !manual && !failedHashes.has(content.hash) && live.autoRequest && setting('autoRequest')) {
          live.request = Promise.resolve().then(() => {
            let config;
            if (!backendValid() || !canGenerate()) throw new ProviderError('cancelled');
            try { config = generationConfig(); } catch { throw new ProviderError('config'); }
            diagnosticConfig = config;
            if (localBatch || batchRevision !== live.batchRevision || maintenance || forceBulk || manual) throw new ProviderError('cancelled');
            let admitted = false;
            return obtain(content, config, { remoteName: remote?.name, liveCheck: async () => {
              const eligibleCard = () => {
                const current = currentMessage();
                const root = rendered.get(message.id)?.root.deref(), card = root?.querySelector(CARD);
                return backendValid() && setting('autoRequest') && live.expires >= Date.now() && current?.id === id
                  && tracked.get(root)?.id === id && (!root.dataset.messageId || root.dataset.messageId === id)
                  && paintable(card) ? card : null;
              };
              if (!await waitForConnection(eligibleCard)) return false;
              const current = currentMessage();
              if (!current || (await contentFor(current.item))?.hash !== content.hash || !eligibleCard()?.isConnected) return false;
              if (config.remote && !await publicPackSpell(currentMessage, () => Boolean(eligibleCard()?.isConnected), eligibleCard())) return false;
              if (!eligibleCard()?.isConnected) return false;
              if (!admitted) {
                // Long attempts must not expire merely because the initial new-cast window elapsed.
                admitted = true;
                live.expires = Math.max(live.expires, Date.now() + 2 * timeoutSeconds(config.requestTimeout) * 1000 + 3000);
                rendered.get(message.id).expires = live.expires;
              }
              return true;
            } });
          });
        }
      }
      if (summary === null && live.request) {
        try { summary = await live.request; } catch (error) {
          finish(failureStatus(error));
          if (valid() && setting('autoRequest')) await notice(error);
          return;
        }
      }
    }
    if (!valid() || !paintable(section) || (await contentFor(currentMessage()?.item))?.hash !== content.hash
      || (remote && !await publicPackSpell(currentMessage, valid, section)) || !valid() || !paintable(section)) {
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
    if (!isDesignatedGM() || !canGenerate() || state.button.hidden) state.button.remove();
    else updateAction(state);
  });
}
