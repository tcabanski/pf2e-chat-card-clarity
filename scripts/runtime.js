import { clearSummary, clearSummaries, showSummary, DEFAULT_SUMMARY_PROMPT } from './summary.js';
import { spellContent } from './content.js';
import { SpellCache } from './storage.js';
import { requestSummary, validateProviderConfig, validateProviderUrl, validateProviderKey, ProviderAuthError, ProviderError, safeReason, timeoutSeconds } from './provider.js';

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
export async function testProviderConnection(url, model, value, clear = false, requestTimeout = setting('requestTimeout')) {
  requireProviderGM();
  let key;
  try { key = clear ? '' : validateProviderKey(value) || savedKey(url); } catch { throw new ProviderError('config'); }
  await requestSummary({ sections: [{ id: 0, kind: 'common', title: '', text: 'The target can move only once per turn.' }], context: [] },
    { url, model, key, summaryPrompt: DEFAULT_SUMMARY_PROMPT, requestTimeout, debugLogging: setting('debugLogging') === true });
  requireProviderGM();
}
export function onDesignationChange() {
  session.abort();
  session = new AbortController();
  recent.clear();
  liveNotices.clear();
  clearSummaries();
  rendered.clear();
}
function providerConfig() {
  const url = setting('providerUrl');
  return { url, model: setting('model'), summaryPrompt: summaryStyle(), key: savedKey(url),
    requestTimeout: setting('requestTimeout'), debugLogging: setting('debugLogging') === true };
}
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
function requireGM() { if (!isDesignatedGM()) throw new Error('Select this GM in world settings first.'); }
async function maintain(task) {
  requireGM();
  if (bulk || queue.busy || maintenance) throw new Error('Wait for active requests or cancel processing, then try again.');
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

function obtain(content, config, { force = false, signal, liveCheck } = {}) {
  const sessionSignal = session.signal;
  signal = signal ? AbortSignal.any([signal, sessionSignal]) : sessionSignal;
  const active = () => { if (signal.aborted) throw new ProviderError('cancelled'); };
  return queue.run(content.hash, async () => {
    active();
    requireGM();
    if (maintenance) throw new Error('Cache maintenance in progress.');
    if (!force) {
      const hit = await cache.get(content.hash, content.sections);
      if (hit !== null) return hit;
    }
    const check = async () => {
      if (liveCheck && !await liveCheck()) throw new ProviderError('cancelled');
      active();
      requireGM();
      const current = providerConfig();
      if (['url', 'key', 'model', 'summaryPrompt'].some(key => current[key] !== config[key])) throw new ProviderError(liveCheck ? 'cancelled' : 'changed');
      return { ...current, requestTimeout: config.requestTimeout };
    };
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
    await cache.put(content.hash, content.sections, summary);
    return summary;
  });
}

export async function processCompendium({ force = false, signal, onProgress = () => {} } = {}) {
  requireGM();
  if (bulk || maintenance || (force && queue.busy)) throw new Error('Another cache operation is in progress.');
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
      const revision = JSON.stringify([config.url, config.model, config.summaryPrompt]);
      if (forceRun?.revision !== revision) {
        forceRun = { revision, completed: new Set() };
      }
    }
    const worker = async () => {
      while (!signal?.aborted && isDesignatedGM() && next < entries.length) {
        const entry = entries[next++];
        let outcome = 'skipped';
        try {
          const item = await pack.getDocument(entry._id);
          signal?.throwIfAborted();
          const content = await spellContent(item, config.summaryPrompt);
          if (content && !seen.has(content.hash)) {
            seen.add(content.hash);
            const cached = await cache.get(content.hash, content.sections);
            if (cached === null || (force && !forceRun.completed.has(content.hash))) {
              await obtain(content, config, { force, signal });
              if (force) forceRun.completed.add(content.hash);
              outcome = 'completed';
            }
          }
        } catch (error) {
          if (signal.aborted || !isDesignatedGM()) return; // Keep unfinished entries pending for rerun.
          progress.lastFailure = safeReason(error);
          if (error instanceof ProviderAuthError) {
            progress.authFailed = true;
            stop.abort();
          }
          outcome = 'failed';
        }
        progress[outcome]++;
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
  recent.set(message.id, { expires: now + LIVE_MS, attempted: false, autoRequest: setting('autoRequest'),
    content: spellContent(message.item, summaryStyle()).catch(() => null) });
  // Creation and chat rendering may arrive in either order.
  const root = rendered.get(message.id)?.root.deref();
  if (root) onRenderMessage(message, root);
}
export function onRenderMessage(message, root) {
  if (!visibleSpell(message)) return;
  const section = root.querySelector(CARD);
  if (!paintable(section)) return;
  const now = Date.now();
  prune(now);
  // Weak references cover render-before-create without retaining old chat HTML.
  rendered.set(message.id, { root: new WeakRef(root), expires: Math.max(now + LIVE_MS, recent.get(message.id)?.expires ?? 0) });
  const token = {};
  generation.set(section, token);
  clearSummary(section);
  const signal = session.signal;
  const currentMessage = () => game.messages ? game.messages.get(message.id) : message;
  const valid = () => !signal.aborted && generation.get(section) === token
    && root.querySelector(CARD) === section && visibleSpell(currentMessage());
  void (async () => {
    const live = recent.get(message.id);
    let content;
    const source = message.item.system?.description?.value;
    try { content = await spellContent(message.item, summaryStyle()); } catch {
      if (live && live.expires >= Date.now() && valid() && paintable(section) && section.isConnected
        && currentMessage()?.item.system?.description?.value === source) warnLive(live, currentMessage(), new ProviderError('render'));
      return;
    }
    if (!content || !valid()) return;
    const eligibleLive = async () => live && recent.get(message.id) === live && live.expires >= Date.now()
      && (await live.content)?.hash === content.hash && valid() && paintable(section)
      && (await spellContent(currentMessage()?.item, summaryStyle()))?.hash === content.hash && valid();
    const notice = async error => {
      if (await eligibleLive() && section.isConnected) warnLive(live, currentMessage(), error);
    };
    let summary;
    try { summary = await cache.get(content.hash, content.sections); } catch {
      await notice(new ProviderError('cache'));
      return;
    }
    if (!valid()) return;
    if (await eligibleLive()) {
      if (!valid() || !paintable(section)) return;
      if (!live.attempted) {
        live.attempted = true;
        if (summary === null && !maintenance && !forceBulk && live.autoRequest && setting('autoRequest')) {
          live.request = Promise.resolve().then(() => {
            let config;
            try { config = providerConfig(); } catch { throw new ProviderError('config'); }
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
              if (!current || (await spellContent(current.item, summaryStyle()))?.hash !== content.hash || !eligibleCard()?.isConnected) return false;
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
          if (setting('autoRequest')) await notice(error);
          return;
        }
      }
    }
    if (summary && valid() && paintable(section) && (await spellContent(currentMessage()?.item, summaryStyle()))?.hash === content.hash && valid() && paintable(section)) {
      try { showSummary(section, content, summary); } catch { await notice(new ProviderError('render')); }
    }
  })().catch(() => {
    // Chat must always remain usable; details from a provider are never logged.
  });
}
