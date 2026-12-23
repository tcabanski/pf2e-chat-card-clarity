import { clearSummary, clearSummaries, showSummary, DEFAULT_SUMMARY_PROMPT } from './summary.js';
import { spellContent } from './content.js';
import { SpellCache } from './storage.js';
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
  const previous = activeStyle;
  if (summaryStyle() !== previous) onDesignationChange();
}
let session = new AbortController();
export function isDesignatedGM() {
  return Boolean(game.user?.isGM && game.user.id === setting('gmId') && setting('gmId'));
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
export async function testProviderConnection(url, model, value, clear = false, requestTimeout = setting('requestTimeout'), reasoningEffort = '') {
  requireProviderGM();
  let key;
  try { key = clear ? '' : validateProviderKey(value) || savedKey(url); } catch { throw new ProviderError('config'); }
  await requestSummary({ sections: [{ id: 0, kind: 'common', title: '', text: 'The target can move only once per turn.' }], context: [] },
    requestConfig({ url, model, reasoningEffort, key, summaryPrompt: DEFAULT_SUMMARY_PROMPT, requestTimeout }));
  requireProviderGM();
}
export function onDesignationChange() {
  session.abort();
  session = new AbortController();
  recent.clear();
  liveNotices.clear();
  clearSummaries();
  rendered.clear();
  if (!isDesignatedGM()) globalThis.document?.querySelectorAll('.psh-reprocess').forEach(button => button.remove());
}
const model = () => String(setting('model') ?? '').trim();
const effort = () => String(setting('reasoningEffort') ?? '').trim();
const contentConfig = () => ({ summaryPrompt: summaryStyle(), model: model(), reasoningEffort: effort(), user: game.user?.id, world: game.world?.id });
const contentFor = (item, config = contentConfig()) => spellContent(item, config.summaryPrompt, config.model, config.reasoningEffort);
function debugEnabled() { return isDesignatedGM() && setting('debugLogging') === true; }
function requestConfig(config) {
  const user = game.user?.id, world = game.world?.id, enabled = debugEnabled();
  return { ...config, get debugLogging() { return enabled && debugEnabled() && game.user?.id === user && game.world?.id === world; } };
}
function providerConfig() {
  const url = setting('providerUrl');
  return { ...contentConfig(), url, key: savedKey(url), requestTimeout: setting('requestTimeout') };
}
const sameConfig = (a, b) => ['url', 'key', 'model', 'reasoningEffort', 'summaryPrompt', 'user', 'world'].every(key => a[key] === b[key]);
function safeLabel(value, key, fallback, pattern) {
  let text = String(value ?? '').replace(/<[^>]*>|\b[\w+.-]+:\/\/\S+|\bwww\.\S+|\S+@\S+/gi, ' ');
  if (key) text = text.replaceAll(key, ' ');
  return text.replace(pattern, ' ').replace(/\s+/g, ' ').trim().slice(0, 80) || fallback;
}
function outcome(item, config, cacheStatus, status) {
  if (!debugEnabled() || (config && (config.user !== game.user?.id || config.world !== game.world?.id))) return;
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
function concurrency() { return Math.min(4, Math.max(1, Math.trunc(Number(setting('concurrency'))) || 1)); }

// One queue for live and bulk work. A hash has at most one outstanding request.
export class RequestQueue {
  #jobs = new Map();
  #waiting = [];
  #active = 0;
  constructor(limit) { this.limit = limit; }
  get busy() { return this.#jobs.size > 0; }
  run(hash, task) {
    if (this.#jobs.has(hash)) return this.#jobs.get(hash);
    const job = new Promise((resolve, reject) => this.#waiting.push({ task, resolve, reject }));
    this.#jobs.set(hash, job);
    job.then(() => this.#jobs.delete(hash), () => this.#jobs.delete(hash));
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
const queue = new RequestQueue(concurrency);
let bulk = false;
let forceBulk = false;
let forceRun;
let maintenance = false;
let manual = false;
let confirming = false;
function requireGM() { if (!isDesignatedGM()) throw new Error('Select this GM in world settings first.'); }
async function maintain(task) {
  requireGM();
  if (bulk || queue.busy || maintenance || manual) throw new Error('Wait for active requests or cancel processing, then try again.');
  maintenance = true;
  try { return await task(); } finally { maintenance = false; }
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

function obtain(content, config, { force = false, signal, liveCheck, contentCheck } = {}) {
  const sessionSignal = session.signal;
  signal = signal ? AbortSignal.any([signal, sessionSignal]) : sessionSignal;
  const active = () => { if (signal.aborted) throw new ProviderError('cancelled'); };
  return queue.run(content.hash, async () => {
    active();
    requireGM();
    if (maintenance || manual) throw new ProviderError('cancelled');
    const check = async () => {
      if ((liveCheck && !await liveCheck()) || (contentCheck && !await contentCheck())) throw new ProviderError('cancelled');
      active();
      requireGM();
      let current;
      try { current = providerConfig(); } catch { throw new ProviderError('config'); }
      if (!sameConfig(current, config)) throw new ProviderError(liveCheck ? 'cancelled' : 'changed');
      return requestConfig({ ...current, requestTimeout: config.requestTimeout });
    };
    if (!force) {
      const hit = await cache.get(content.hash, content.sections).catch(() => { throw new ProviderError('cache'); });
      if (hit !== null) { await check(); return hit; }
    }
    let summary;
    try {
      summary = await requestSummary(content, await check(), signal);
    } catch (error) {
      if (!liveCheck || setting('retryOnce') === false || signal.aborted || !(error instanceof ProviderError) || !error.retryable || error.retryAfter > 2000) throw error;
      await backoff(Math.max(250, error.retryAfter), signal);
      const current = await check();
      if (setting('retryOnce') === false) throw error;
      summary = await requestSummary(content, current, signal, 2, error.category === 'placeholders');
    }
    await check();
    active();
    requireGM();
    await cache.put(content.hash, content.sections, summary).catch(() => { throw new ProviderError('cache'); });
    return summary;
  });
}

export async function processCompendium({ force = false, signal, onProgress = () => {} } = {}) {
  requireGM();
  if (bulk || maintenance || manual || (force && queue.busy)) throw new Error('Another cache operation is in progress.');
  let config;
  try { config = providerConfig(); validateProviderConfig(config); } catch { throw new ProviderError('config'); }
  const stop = new AbortController();
  signal = AbortSignal.any([session.signal, stop.signal, ...(signal ? [signal] : [])]);
  bulk = true;
  forceBulk = force;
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
            const cached = await cache.get(content.hash, content.sections);
            signal.throwIfAborted();
            requireGM();
            if (!sameConfig(providerConfig(), config)) throw new ProviderError('changed');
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
  } finally { bulk = false; forceBulk = false; }
}

const CARD = '.pf2e.chat-card.item-card[data-cast-rank] > section.card-content';
const recent = new Map();
const rendered = new Map();
const generation = new WeakMap();
const painted = new WeakMap();
const buttons = new WeakMap();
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
}
export function isNewMessage(message, now, readyAt) {
  const stamp = message.timestamp;
  return Number.isFinite(stamp) && stamp >= readyAt && stamp >= now - LIVE_MS && stamp <= now + 5000;
}
function visibleSpell(message) {
  return isDesignatedGM() && message?.visible && message.isContentVisible && !message.isRoll && message.item?.type === 'spell';
}
function paintable(section) {
  return section && !section.closest('[hidden], [aria-hidden="true"]');
}
function connectedCard(section) {
  if (!paintable(section) || !section.isConnected) return false;
  for (let node = section; node; node = node.parentElement) {
    const style = getComputedStyle(node);
    if (style.display === 'none' || style.visibility === 'hidden' || style.visibility === 'collapse' || style.opacity === '0') return false;
  }
  return true;
}
function paint(section, content, summary) {
  const status = showSummary(section, content, summary);
  painted.set(section, { content, summary, signal: session.signal });
  return status;
}
function reprocessButton(message, root, section) {
  const existing = buttons.get(section);
  if (existing?.button.parentElement && existing.id === message.id) return;
  existing?.button.remove();
  const button = section.ownerDocument.createElement('button');
  button.type = 'button';
  button.className = 'psh-reprocess';
  button.textContent = 'Reprocess spell';
  const card = section.parentElement;
  card.insertBefore(button, card.querySelector(':scope > :is(footer, .card-footer)'));
  buttons.set(section, { button, id: message.id });
  button.addEventListener('click', async event => {
    event.preventDefault();
    event.stopPropagation();
    if (button.disabled) return;
    const signal = session.signal;
    const user = game.user?.id, world = game.world?.id, id = message.id;
    const currentMessage = () => game.messages ? game.messages.get(id) : message;
    const itemIdentity = currentMessage()?.item?.uuid ?? currentMessage()?.item?.id;
    const valid = () => !signal.aborted && game.user?.id === user && game.world?.id === world
      && visibleSpell(currentMessage()) && currentMessage()?.id === id && (currentMessage()?.item?.uuid ?? currentMessage()?.item?.id) === itemIdentity
      && (!root.dataset.messageId || root.dataset.messageId === id) && root.querySelector(CARD) === section
      && buttons.get(section)?.button === button && button.isConnected && connectedCard(section);
    if (!valid()) return;
    if (bulk || maintenance || queue.busy || manual || confirming) {
      globalThis.ui?.notifications?.warn('PF2e Chat Card Clarity — Wait for active cache operations, then try again.');
      return;
    }
    const diagnosticItem = { name: currentMessage().item.name };
    confirming = true;
    button.disabled = true;
    button.textContent = 'Reprocessing…';
    let config = contentConfig(), content, previous, showingOriginal, changed = false, locked = false, stage = 'provider-config-failure';
    const feedback = (text, warning = false) => {
      if (isDesignatedGM() && game.user?.id === user && game.world?.id === world) globalThis.ui?.notifications?.[warning ? 'warn' : 'info']?.(`PF2e Chat Card Clarity — ${text}`);
    };
    const check = async () => {
      if (!valid() || !sameConfig(providerConfig(), config) || (await contentFor(currentMessage()?.item))?.hash !== content?.hash
        || !valid() || !sameConfig(providerConfig(), config)) throw new ProviderError('cancelled');
    };
    try {
      config = providerConfig();
      stage = 'render-failure';
      content = await contentFor(currentMessage()?.item, config);
      if (!content) throw new ProviderError('render');
      await check();
      if (!await foundry.applications.api.DialogV2.confirm({
        window: { title: 'Reprocess spell?' },
        content: '<p>Send this spell description to the configured AI provider again? This may cost money and replace its cached summary.</p>',
        modal: true, rejectClose: false,
        yes: { label: 'Reprocess spell', default: false }, no: { label: 'Cancel', default: true }
      })) return;
      await check();
      if (bulk || maintenance || queue.busy || manual) {
        feedback('Wait for active cache operations, then try again.', true);
        return;
      }
      manual = section;
      locked = true;
      generation.set(section, {}); // Invalidate any outstanding cache-only render.
      const live = recent.get(message.id);
      if (live) { live.attempted = true; live.request = undefined; }
      previous = painted.get(section);
      showingOriginal = section.querySelector('.psh-summary-toggle')?.textContent === 'Show summary';
      await check();
      stage = 'provider-failure';
      const summary = await requestSummary(content, requestConfig(config), signal);
      await check();
      stage = 'render-failure';
      changed = true;
      const status = paint(section, content, summary);
      await check();
      stage = 'cache-failure';
      await cache.put(content.hash, content.sections, summary);
      await check();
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
      const status = error instanceof ProviderError ? failureStatus(error) : stage;
      outcome(diagnosticItem, config, 'refresh', status);
      feedback(status === 'stale' ? 'Spell or settings changed. Try again.' : `Could not refresh spell. ${safeReason(error, stage === 'cache-failure' ? 'cache' : stage === 'render-failure' ? 'render' : 'config')} Previous rules retained.`, true);
    } finally {
      if (locked) manual = false;
      confirming = false;
      button.disabled = false;
      button.textContent = 'Reprocess spell';
      if (valid()) button.focus();
    }
  });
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
  recent.set(message.id, { expires: now + LIVE_MS, attempted: false, autoRequest: setting('autoRequest'),
    content: contentFor(message.item, config).catch(() => { outcome(message.item, config, 'miss', 'render-failure'); return null; }) });
  // Creation and chat rendering may arrive in either order.
  const root = rendered.get(message.id)?.root.deref();
  if (root) onRenderMessage(message, root);
}
export function onRenderMessage(message, root) {
  const section = root.querySelector(CARD);
  if (!visibleSpell(message) || !paintable(section)) {
    if (section) { buttons.get(section)?.button.remove(); clearSummary(section); }
    return;
  }
  reprocessButton(message, root, section);
  if (manual === section) return;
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
  const valid = () => !signal.aborted && generation.get(section) === token
    && game.user?.id === diagnosticConfig.user && game.world?.id === diagnosticConfig.world
    && (!root.dataset.messageId || root.dataset.messageId === id) && currentMessage()?.id === id
    && root.querySelector(CARD) === section && visibleSpell(currentMessage());
  let cacheStatus = 'miss';
  const diagnosticItem = { name: message.item.name };
  const finish = status => outcome(diagnosticItem, diagnosticConfig, cacheStatus, status);
  void (async () => {
    const live = recent.get(message.id);
    let content;
    const source = message.item.system?.description?.value;
    try { content = await contentFor(message.item, diagnosticConfig); } catch {
      finish('render-failure');
      if (live && live.expires >= Date.now() && valid() && paintable(section) && section.isConnected
        && currentMessage()?.item.system?.description?.value === source) warnLive(live, currentMessage(), new ProviderError('render'));
      return;
    }
    if (!content || !valid()) { finish(content ? 'stale' : 'render-failure'); return; }
    const eligibleLive = async () => live && recent.get(message.id) === live && live.expires >= Date.now()
      && (await live.content)?.hash === content.hash && valid() && paintable(section)
      && (await contentFor(currentMessage()?.item))?.hash === content.hash && valid();
    const notice = async error => {
      if (await eligibleLive() && section.isConnected) warnLive(live, currentMessage(), error);
    };
    let summary;
    try { summary = await cache.get(content.hash, content.sections); } catch {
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
        if (summary === null && !maintenance && !forceBulk && !manual && live.autoRequest && setting('autoRequest')) {
          live.request = Promise.resolve().then(() => {
            let config;
            try { config = providerConfig(); } catch { throw new ProviderError('config'); }
            diagnosticConfig = config;
            if (manual) throw new ProviderError('cancelled');
            let admitted = false;
            return obtain(content, config, { liveCheck: async () => {
              const eligibleCard = () => {
                const current = currentMessage();
                const card = rendered.get(message.id)?.root.deref()?.querySelector(CARD);
                return !signal.aborted && setting('autoRequest') && live.expires >= Date.now() && current && visibleSpell(current)
                  && paintable(card) ? card : null;
              };
              if (!await waitForConnection(eligibleCard)) return false;
              const current = currentMessage();
              if (!current || (await contentFor(current.item))?.hash !== content.hash || !eligibleCard()?.isConnected) return false;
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
          if (setting('autoRequest')) await notice(error);
          return;
        }
      }
    }
    if (!valid() || !paintable(section) || (await contentFor(currentMessage()?.item))?.hash !== content.hash || !valid() || !paintable(section)) {
      finish('stale');
      return;
    }
    if (summary) {
      try { finish(paint(section, content, summary)); } catch {
        finish('render-failure');
        await notice(new ProviderError('render'));
      }
    } else finish('original');
  })().catch(() => {
    finish('render-failure'); // Chat remains usable; never log the swallowed exception.
  });
}
