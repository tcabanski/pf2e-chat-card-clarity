import { validateSummary } from './summary.js';

import { isEligibleSpell } from './content.js';

const ID = 'pf2e-chat-card-clarity';
const QUERY = `${ID}.sharing`;
const token = value => typeof value === 'string' && /^[\w:-]{1,128}$/.test(value);
const gm = user => user?.active === true && user.isGM === true;
const safe = async task => { try { return await task(); } catch { return null; } };
const query = (user, data) => safe(() => user.query(QUERY, data, { timeout: 3000 }));

function result(value, hash) {
  try {
    if (!value || !token(hash) || value.sourceHash !== hash) return null;
    return { sourceHash: hash, summary: validateSummary(value.summary) };
  } catch { return null; }
}

const restriction = /secret|hidden|redact|visibility|invisible|private|conceal|mask|not[-_\s]*for[-_\s]*players|\bgm\b|gmonly|gm[-_]?only|\bowner\b|owner[-_\s]*only|\b(?:hide|d-none|display-none|sr-only|collapsed)\b/i;
const restrictedData = /^data-(?:gm|owner|whose|permission|role|user)/i;
const unsafeTag = /^(?:style|script|template|iframe|object|embed|link|meta|base|noscript)$/i;
const voidTag = /^(?:area|base|br|col|embed|hr|img|input|link|meta|param|source|track|wbr)$/i;

function parseOriginal(html) {
  const template = document.createElement('template');
  template.innerHTML = html;
  const root = template.content, elements = [...root.querySelectorAll('*')];
  const stack = [];
  let end = 0, index = 0;
  // HTML parsing silently repairs malformed markup. Require the parsed tree to
  // agree with the original tag nesting and reject duplicate/malformed attributes.
  const tags = /<\/([a-z][\w:-]*)\s*>|<([a-z][\w:-]*)((?:\s+[^\s"'<>/=]+(?:\s*=\s*(?:"[^"]*"|'[^']*'|[^\s"'`=<>]+))?)*)\s*(\/?)>/gi;
  for (const match of html.matchAll(tags)) {
    if (html.slice(end, match.index).includes('<')) return null;
    end = match.index + match[0].length;
    const [, close, open, attrs, slash] = match;
    if (close) {
      if (stack.pop()?.localName !== close.toLowerCase()) return null;
      continue;
    }
    const name = open.toLowerCase(), element = elements[index++];
    const count = [...attrs.matchAll(/\s+([^\s"'<>/=]+)(?:\s*=\s*(?:"[^"]*"|'[^']*'|[^\s"'`=<>]+))?/g)].length;
    if (unsafeTag.test(name) || element?.localName !== name || element.parentNode !== (stack.at(-1) ?? root)
      || element.attributes.length !== count || (slash && !voidTag.test(name))) return null;
    if (!voidTag.test(name)) stack.push(element);
  }
  return !stack.length && index === elements.length && !html.slice(end).includes('<') ? root : null;
}

function restrictedElement(element) {
  if (restriction.test(element.localName) || /^(?:input|textarea|select|details|dialog|canvas|audio|video|svg|math)$/i.test(element.localName)) return true;
  const decorative = element.localName === 'i' && !element.childNodes.length;
  return [...element.attributes].some(({ name, value }) => {
    if (name === 'aria-hidden') return value.toLowerCase() !== 'false' && !(decorative && value.toLowerCase() === 'true');
    if (name === 'inert') return !decorative || (value !== '' && value.toLowerCase() !== 'inert');
    // Inline CSS and visibility-related data can have viewer-dependent effects.
    return name === 'style' || restriction.test(name) || restrictedData.test(name)
      || ((name === 'class' || name === 'id' || name.startsWith('data-')) && restriction.test(value));
  });
}

export function publicSpellSource(html) {
  if (typeof html !== 'string' || !html.trim()) return false;
  try {
    const root = parseOriginal(html);
    return Boolean(root && ![...root.querySelectorAll('*')].some(restrictedElement));
  } catch { return false; }
}

const publicMarkup = new WeakMap();

function publicOriginal(message) {
  const source = message.item?.system?.description?.value, content = message.content, flavor = message.flavor ?? '';
  if (typeof source !== 'string' || !source.trim() || typeof content !== 'string' || typeof flavor !== 'string') return false;
  if (!globalThis.document?.createElement) {
    // Without a DOM, retain the conservative check for plain synthetic messages.
    return [source, content, flavor].every(html => !html.replace(/<\/?[a-z][\w:-]*(?:[^"'<>]|"[^"]*"|'[^']*')*>/gi,
      tag => restriction.test(tag) || /data-(?:gm|owner|whose|permission|role|user)|\bstyle\s*=|\binert\b|&|<\/?(?:style|script|template|iframe|object|input|details|dialog|noscript)\b/i.test(tag) ? '<' : '').includes('<'));
  }
  const previous = publicMarkup.get(message);
  if (previous?.source === source && previous.content === content && previous.flavor === flavor) return previous.allowed;
  const allowed = publicCard(source, content, flavor);
  publicMarkup.set(message, { source, content, flavor, allowed });
  return allowed;
}

function publicCard(source, content, flavor) {
  try {
    if (!publicSpellSource(source) || (flavor.trim() && !publicSpellSource(flavor))) return false;
    const root = parseOriginal(content);
    if (!root) return false;
    const cards = root.querySelectorAll('.chat-card, .item-card'), sections = root.querySelectorAll('.card-content');
    if (cards.length !== 1 || sections.length !== 1 || !cards[0].matches('.pf2e.chat-card.item-card[data-cast-rank]')
      || !sections[0].matches('section.card-content') || sections[0].parentElement !== cards[0]) return false;
    for (let element = sections[0]; element; element = element.parentElement) {
      if (restrictedElement(element)) return false;
    }
    return ![...sections[0].querySelectorAll('*')].some(restrictedElement);
  } catch { return false; }
}

export function createSharing({ eligible, changed, lookup, receive, revoked = () => {} }) {
  let game, started = false, paused = false, elected = null;
  let locks, lease, epoch = 0, sweeping = false, dirty = false;
  const readiness = new Map(), disconnected = new Set(), history = new Map(), publishing = new Map();
  const viewers = new Set(), receiptEpochs = new Map();
  let sharingRevision = 0;
  const revokeFrom = id => { receiptEpochs.set(id, (receiptEpochs.get(id) ?? 0) + 1); revoked(id); };
  const self = () => game?.user;
  const current = id => game?.users?.get?.(id);
  const active = user => user?.active === true && !disconnected.has(user.id);
  const activeGM = user => active(user) && gm(user);
  const peers = () => game?.users?.filter?.(user => activeGM(user) && user.id !== self()?.id) ?? [];
  const localGM = () => started && !paused && activeGM(self()) && activeGM(current(self().id));
  const authoritative = () => localGM() && (!locks || lease?.held === true);
  const willing = () => {
    try { return authoritative() && eligible() === true; } catch { return false; }
  };
  const choose = predicate => game?.users?.getDesignatedUser?.(predicate) ?? null;

  function setElected(id) {
    if (elected === id) return;
    if (elected === self()?.id) invalidate();
    elected = id;
    try { changed(); } catch { /* Do not break election or chat. */ }
    try { globalThis.document?.dispatchEvent(new Event('psh-processor-change')); } catch { /* No DOM. */ }
  }

  function candidate() {
    if (!authoritative() || dirty || sweeping || peers().some(user => !readiness.has(user.id))) return null;
    return choose(user => activeGM(user) && (user.id === self().id ? willing() : readiness.get(user.id)?.ready === true));
  }
  function settle() { setElected(candidate()?.id ?? null); }
  function processor() {
    // Never grant work from an old snapshot, even before a hook fires.
    const next = candidate();
    if (next?.id !== elected) setElected(null);
    return elected === null ? null : next;
  }

  function releaseLease() {
    const old = lease;
    lease = undefined;
    old?.controller.abort();
    old?.release?.();
  }
  function acquireLease() {
    if (!locks || lease || !localGM()) return;
    const entry = lease = { controller: new AbortController(), held: false };
    void safe(() => locks.request(`${ID}:${game.world?.id}:${self().id}`, { signal: entry.controller.signal }, async () => {
      if (lease !== entry || !localGM()) return;
      entry.held = true;
      await new Promise(resolve => { entry.release = resolve; refresh(); });
    })).then(() => {
      if (lease !== entry) return;
      // Unsupported or blocked Web Locks must not prevent use of Foundry.
      lease = undefined;
      locks = null;
      refresh();
    });
  }

  function refresh() {
    epoch++;
    dirty = true;
    readiness.clear();
    setElected(null);
    if (!localGM()) { releaseLease(); return; }
    acquireLease();
    if (authoritative() && !sweeping) void sweep();
  }

  async function sweep() {
    if (sweeping || !authoritative()) return;
    sweeping = true;
    try {
      // Serialize announcements so an older settings change cannot overtake a new one.
      while (dirty && authoritative()) {
        dirty = false;
        const generation = epoch, ready = willing();
        await Promise.all(peers().map(async peer => {
          const before = readiness.get(peer.id);
          const answer = await query(peer, { op: 'ready', ready });
          if (generation === epoch && activeGM(current(peer.id)) && readiness.get(peer.id) === before) {
            if (typeof answer === 'boolean') readiness.set(peer.id, { ready: answer });
            else readiness.delete(peer.id);
          }
        }));
      }
    } finally {
      sweeping = false;
      settle();
    }
  }

  function start() {
    if (started) return;
    game = globalThis.game;
    started = true;
    locks = globalThis.navigator?.locks;
    if (typeof locks?.request !== 'function' || !game?.world?.id) locks = null;
    globalThis.Hooks?.on?.('userConnected', (user, connected) => {
      if (!user?.id) return;
      if (connected) disconnected.delete(user.id);
      else { disconnected.add(user.id); if (user.isGM) revokeFrom(user.id); }
      if (user.isGM || user.id === self()?.id || readiness.has(user.id)) refresh();
    });
    globalThis.Hooks?.on?.('updateUser', (user, changes) => {
      if (!changes || !Object.hasOwn(changes, 'role')) return;
      const previous = elected;
      revokeFrom(user.id);
      refresh();
      // A non-processing GM may already have private world results on screen.
      if (user.id === self()?.id && elected === previous) changed();
    });
    globalThis.addEventListener?.('pagehide', () => { paused = true; refresh(); });
    globalThis.addEventListener?.('pageshow', () => { if (paused) { paused = false; refresh(); } });
    refresh();
  }

  function message(id) {
    if (!token(id)) return null;
    const doc = game?.messages?.get?.(id);
    return doc?.id === id && doc.visible === true && doc.isContentVisible === true && doc.isRoll === false
      && doc.blind === false && isEligibleSpell(doc.item) && Array.isArray(doc.whisper) ? doc : null;
  }
  function allowed(id, viewer) {
    if (!active(viewer)) return false;
    const doc = message(id);
    if (!doc) return false;
    if (viewer.isGM === true) return !doc.whisper.length || doc.whisper.includes(viewer.id) || doc.author?.id === viewer.id;
    if (doc.whisper.length) return false;
    return game.settings?.get?.(ID, 'visibility') === 'all' && publicOriginal(doc);
  }
  const processing = () => processor()?.id === self()?.id && willing();
  const localViewer = id => started && !paused && active(self()) && allowed(id, current(self().id));
  const gmViewer = (id, user) => activeGM(current(user.id)) && allowed(id, current(user.id));
  const localHash = async id => {
    if (!localViewer(id)) return null;
    const hash = await receive(id);
    return localViewer(id) && token(hash) ? hash : null;
  };
  async function accept(id, value, sender, epoch = receiptEpochs.get(sender.id) ?? 0) {
    const validated = result(value, value?.sourceHash);
    const permitted = () => (receiptEpochs.get(sender.id) ?? 0) === epoch && gmViewer(id, sender) && localViewer(id);
    if (!validated || !permitted() || await localHash(id) !== validated.sourceHash || !permitted()) return null;
    await receive(id, validated, sender.id, permitted);
    return null;
  }

  function invalidate() {
    sharingRevision++;
    // Only notify recipients that already received a summary; no document identities in the notice.
    for (const id of viewers) {
      const user = current(id);
      if (active(user)) void query(user, { op: 'invalidate' });
    }
    viewers.clear();
  }

  async function handle(data, user) {
    if (!started || paused || !user?.id || user.id === self()?.id || !active(user)) return null;
    const sender = current(user.id);
    if (!active(sender) || !active(self())) return null;
    const fromGM = user.isGM === true && activeGM(sender);
    if (data?.op === 'ready') {
      if (!fromGM || !authoritative() || typeof data.ready !== 'boolean') return null;
      readiness.set(sender.id, { ready: data.ready });
      settle(); // Revoke a losing processor before acknowledging the new GM.
      return willing();
    }
    if (data?.op === 'probe') {
      if (!fromGM || !gmViewer(data.id, sender)) return null;
      const hash = await localHash(data.id);
      return gmViewer(data.id, sender) ? hash : null;
    }
    if (data?.op === 'invalidate' && fromGM) { revokeFrom(sender.id); return null; }
    if (data?.op === 'push') return fromGM ? accept(data.id, data, sender) : null;
    if (data?.op !== 'request' || !token(data.sourceHash) || !processing() || !allowed(data.id, sender)) return null;
    const revision = sharingRevision;
    const value = result(await lookup(data.id), data.sourceHash);
    if (!value || sharingRevision !== revision || !processing() || !allowed(data.id, current(sender.id))) return null;
    viewers.add(sender.id);
    return value;
  }

  function init() {
    if (!globalThis.CONFIG) return;
    globalThis.CONFIG.queries ??= {};
    globalThis.CONFIG.queries[QUERY] = (data, { user } = {}) => safe(() => handle(data, user));
  }

  async function send(id, hash, summary) {
    if (!processing() || !message(id) || !result({ sourceHash: hash, summary }, hash)) return;
    const revision = sharingRevision;
    const targets = game.users?.filter?.(user => user.id !== self().id && allowed(id, user)) ?? [];
    const matched = (await Promise.all(targets.map(async user => await query(user, { op: 'probe', id }) === hash ? user.id : null))).filter(Boolean);
    if (!matched.length || !processing() || !message(id)) return;
    const value = result(await lookup(id), hash);
    if (!value || sharingRevision !== revision || !processing()) return;
    await Promise.all(matched.map(target => {
      const user = current(target);
      if (processing() && allowed(id, user)) {
        viewers.add(target);
        return query(user, { op: 'push', id, ...value });
      }
    }));
  }

  function publish(id, sourceHash, summary) {
    if (!token(id) || !token(sourceHash) || publishing.has(id)) return;
    const task = Promise.resolve().then(() => safe(() => send(id, sourceHash, summary)));
    publishing.set(id, task);
    void task.finally(() => publishing.delete(id));
  }

  async function fetchHistory(id, hash) {
    if (await localHash(id) !== hash) return;
    const known = processor();
    if (known?.id === self()?.id) return;
    const first = known ?? choose(user => activeGM(user) && user.id !== self()?.id && allowed(id, user));
    const targets = known ? [known] : [first, ...peers().filter(user => user.id !== first?.id)].filter(Boolean);
    for (const target of targets) {
      const user = current(target.id);
      if (!user || !gmViewer(id, user) || !localViewer(id)) continue;
      const epoch = receiptEpochs.get(user.id) ?? 0;
      const value = result(await query(user, { op: 'request', id, sourceHash: hash }), hash);
      if (value) { await accept(id, value, user, epoch); return; }
    }
  }

  function request(id, sourceHash) {
    if (!token(id) || !token(sourceHash)) return Promise.resolve(null);
    const key = JSON.stringify([id, sourceHash]);
    if (!history.has(key)) {
      const task = Promise.resolve().then(() => safe(() => fetchHistory(id, sourceHash))).finally(() => history.delete(key));
      history.set(key, task);
    }
    return history.get(key);
  }

  return { init, start, refresh, processor, publish, request, invalidate };
}