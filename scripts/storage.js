import { validateSummary } from './summary.js';

const ID = 'pf2e-chat-card-clarity';
const NAME = `${ID}-library`;
export const LIBRARY = `world.${NAME}`;
const OWNERSHIP = Object.freeze({ GAMEMASTER: 'OWNER', ASSISTANT: 'OWNER', TRUSTED: 'NONE', PLAYER: 'NONE' });
const MAX_ENTRIES = 50_000, MAX_ENTRY_BYTES = 128 * 1024, BATCH = 16;
export const MAX_IMPORT_BYTES = 32 * 1024 * 1024;
const encoder = new TextEncoder();
const isHash = hash => typeof hash === 'string' && /^s4:[a-f0-9]{64}$/.test(hash);
const isLegacyHash = hash => typeof hash === 'string' && /^s3:[a-f0-9]{16}$/.test(hash);
const emptyExportBytes = '{"version":4,"entries":[]}'.length;
const sizeOf = data => encoder.encode(JSON.stringify(data)).length;
const idFor = hash => hash.slice(3, 19);
const shape = (value, keys) => value !== null && typeof value === 'object' && !Array.isArray(value)
  && Object.keys(value).length === keys.length && keys.every(key => Object.hasOwn(value, key));
export class LibraryError extends Error {
  constructor(message, code) { super(message); this.code = code; }
}
const unsafe = () => new LibraryError('Spell Library storage is unavailable or unsafe. Check the private world JournalEntry compendium and its permissions.');
const locked = () => new LibraryError('Unlock the private Spell Library compendium before writing.');
const conflict = () => new LibraryError('The Spell Library changed. Refresh and review the current entries before trying again.', 'conflict');
const collision = () => new LibraryError('Different description hashes map to the same Spell Library document ID. No conflicting entry was replaced.');
const unverified = () => new LibraryError('World write could not be verified. Review the library before retrying; the latest write may have landed.');
const strictOwnership = value => shape(value, Object.keys(OWNERSHIP)) && Object.entries(OWNERSHIP).every(([role, level]) => value[role] === level);

function record(hash, summary, sections, legacy = false) {
  if (!(legacy ? isLegacyHash(hash) : isHash(hash))) throw new Error('Invalid description hash.');
  validateSummary(summary, sections);
  const clean = summary.original ? { original: true } : {
    sections: summary.sections.map(({ id, role, bullets }) =>
      role === undefined ? { id, bullets: [...bullets] } : { id, role, bullets: [...bullets] }),
  };
  if (encoder.encode(JSON.stringify(clean)).length > MAX_ENTRY_BYTES) throw new Error('Spell summary is too large.');
  return { hash, summary: clean };
}
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
export async function summaryVersion(summary) {
  if (summary === null) return null;
  const bytes = await crypto.subtle.digest('SHA-256', encoder.encode(JSON.stringify(summary)));
  return Array.from(new Uint8Array(bytes), b => b.toString(16).padStart(2, '0')).join('');
}

export function parseLibrary(text) {
  if (typeof text !== 'string' || text.length > MAX_IMPORT_BYTES || encoder.encode(text).length > MAX_IMPORT_BYTES) throw new LibraryError('Choose a JSON file of at most 32 MiB.');
  let data;
  try { data = JSON.parse(text); } catch { throw new LibraryError('The selected file is not valid JSON.'); }
  const entries = importEntries(data);
  // JSON.parse alone silently accepts duplicate object keys (including escaped spellings).
  const objects = [];
  for (const [token, quoted, colon] of text.matchAll(/("(?:[^"\\]|\\.)*")(\s*:)?|[{}]/gs)) {
    if (token === '{') objects.push(new Set());
    else if (token === '}') objects.pop();
    else if (colon) {
      const keys = objects.at(-1), key = JSON.parse(quoted);
      if (keys.has(key)) throw new LibraryError('Duplicate JSON field. No entries were written.');
      keys.add(key);
    }
  }
  return entries;
}

function importEntries(data) {
  if (!shape(data, ['version', 'entries']) || data.version !== 4 || !Array.isArray(data.entries) || data.entries.length > MAX_ENTRIES) {
    throw new LibraryError('Choose a v4 Spell Library export with at most 50,000 entries.');
  }
  const hashes = new Set(), ids = new Set();
  let bytes = emptyExportBytes - 1;
  return data.entries.map(entry => {
    const legacy = isLegacyHash(entry?.hash);
    let next;
    try {
      if (!shape(entry, ['hash', 'summary'])) throw new Error();
      next = record(entry.hash, entry.summary, undefined, legacy);
    } catch { throw new LibraryError('Invalid or oversized library entry. No entries were written.'); }
    const id = idFor(next.hash);
    if (hashes.has(next.hash)) throw new LibraryError('Duplicate description hash. No entries were written.');
    if (!legacy && ids.has(id)) throw new LibraryError('Different description hashes map to the same document ID. No entries were written.');
    hashes.add(next.hash);
    if (!legacy) ids.add(id);
    bytes += sizeOf(next) + 1;
    if (bytes > MAX_IMPORT_BYTES) throw new LibraryError('Choose a JSON file of at most 32 MiB. No entries were written.');
    return next;
  });
}

export class SpellCache {
  #revision = 0;
  #creating;
  #tail = Promise.resolve();
  #plans = new WeakMap();
  #clearPlans = new WeakMap();
  constructor(canWrite) { this.canWrite = canWrite; }
  get inventoryRevision() { return this.#revision; }
  invalidate() {
    this.#revision++;
    globalThis.document?.dispatchEvent(new Event('psh-inventory-change'));
  }
  #scope() {
    if (game.ready !== true || !game.user?.isGM || !game.user.id || !game.world?.id || typeof game.packs?.get !== 'function') throw unsafe();
    return JSON.stringify([game.world.id, game.user.id]);
  }
  #guard(write, current = () => true) {
    const scope = this.#scope();
    const check = () => {
      if (this.#scope() !== scope || !current() || write && !this.canWrite()) throw new LibraryError('World or GM access changed. Reopen Spell Library and try again.');
    };
    check();
    return check;
  }
  #verify(pack, write, ownership = true) {
    if (!pack || pack.collection !== LIBRARY || pack.metadata?.packageType !== 'world' || pack.documentName !== 'JournalEntry'
      || ownership && !strictOwnership(pack.ownership)) throw unsafe();
    if (write && pack.locked !== false) throw locked();
    return pack;
  }
  async #pack(check, write = false, create = false) {
    check();
    let pack = game.packs.get(LIBRARY);
    if (this.#creating) {
      pack = await this.#creating;
      check();
    }
    if (!pack && create) {
      this.#creating = (async () => {
        try {
          const collection = foundry.documents.collections.CompendiumCollection;
          const created = await collection.createCompendium({ name: NAME, label: 'Spell Library (PF2e Chat Card Clarity)', type: 'JournalEntry', ownership: { ...OWNERSHIP } });
          check();
          this.#verify(created, false, false);
          if (!strictOwnership(created.ownership)) {
            const index = await created.getIndex();
            check();
            if (game.packs.get(LIBRARY) !== created || index?.size !== 0) throw unsafe();
            await created.configure({ ownership: { ...OWNERSHIP } });
          }
          return created;
        } catch { throw unsafe(); }
      })();
      try { pack = await this.#creating; this.invalidate(); }
      finally { this.#creating = undefined; }
      check();
    }
    if (pack && game.packs.get(LIBRARY) !== pack) throw unsafe();
    return pack ? this.#verify(pack, write) : null;
  }
  async prepare(current) { await this.#pack(this.#guard(true, current), true, true); }
  #checkPack(pack, check, write = false) {
    check();
    if (game.packs.get(LIBRARY) !== pack) throw conflict();
    this.#verify(pack, write);
  }
  async #read(pack, ids, check, cached = false) {
    this.#checkPack(pack, check);
    if (!ids.length) return new Map();
    let docs;
    try {
      const [id] = ids;
      docs = cached && ids.length === 1 && pack.index?.has(id) && pack.has(id)
        ? [await pack.getDocument(id)] : await pack.getDocuments({ _id__in: ids });
    } catch { throw unsafe(); }
    this.#checkPack(pack, check);
    if (!Array.isArray(docs) || docs.length > ids.length) throw unsafe();
    const result = new Map();
    for (const doc of docs) {
      if (!doc || !ids.includes(doc.id) || result.has(doc.id) || doc.pack !== LIBRARY) throw unsafe();
      const entry = this.#entry(doc);
      result.set(doc.id, { doc, entry });
    }
    if (ids.some(id => !result.has(id) && pack.index?.has(id))) throw unsafe();
    return result;
  }
  #entry(doc) {
    try {
      if (!doc.pages || doc.pages.size !== 0 || !shape(doc.flags?.[ID], ['summary']) || idFor(doc.name) !== doc.id) throw unsafe();
      return record(doc.name, doc.flags[ID].summary);
    } catch { throw unsafe(); }
  }
  async getMany(hashes, cached = false) {
    if (!hashes.every(isHash)) throw new Error('Invalid v4 description hash.');
    const check = this.#guard(false), result = new Map();
    const pack = await this.#pack(check);
    if (!pack) return result;
    for (let i = 0; i < hashes.length; i += BATCH) {
      const batch = hashes.slice(i, i + BATCH);
      const rows = await this.#read(pack, [...new Set(batch.map(idFor))], check, cached);
      for (const hash of batch) {
        const row = rows.get(idFor(hash));
        if (row && row.entry.hash !== hash) throw collision();
        if (row) result.set(hash, row.entry.summary);
      }
    }
    return result;
  }
  async get(hash, sections) {
    const summary = (await this.getMany([hash], true)).get(hash);
    if (!summary) return null;
    try { return validateSummary(summary, sections); }
    catch { throw new LibraryError('Saved summary does not match the spell controls. Review or explicitly replace it.'); }
  }
  #serialize(task) {
    const result = this.#tail.then(task);
    this.#tail = result.catch(() => {});
    return result;
  }
  async #writeBatch(pack, changes, check, replace, counted) {
    this.#checkPack(pack, check, true);
    const revision = this.#revision;
    const rows = await this.#read(pack, changes.map(({ entry }) => idFor(entry.hash)), check);
    const wanted = new Map();
    for (const { entry, expected } of changes) {
      const id = idFor(entry.hash), row = rows.get(id);
      if (row && row.entry.hash !== entry.hash) throw collision();
      const old = row?.entry.summary ?? null;
      if (same(old, entry.summary)) { counted('unchanged'); continue; }
      if (await summaryVersion(old) !== expected) throw conflict();
      wanted.set(id, entry);
    }
    this.#checkPack(pack, check, true);
    if (revision !== this.#revision) throw conflict();
    if (!wanted.size) return;
    try {
      const Journal = foundry.documents.JournalEntry;
      // Replace only our summary, not the parent flags object (non-recursive root replacement would clobber it).
      const data = Array.from(wanted, ([_id, { hash, summary }]) => ({ _id,
        ...(replace ? {} : { name: hash }),
        flags: { [ID]: { summary: replace ? foundry.data.operators.ForcedReplacement.create(summary) : summary } },
      }));
      const options = { pack: LIBRARY, render: false };
      const saved = replace ? await Journal.updateDocuments(data, { ...options, diff: false })
        : await Journal.createDocuments(data, { ...options, keepId: true });
      this.#checkPack(pack, check);
      if (!Array.isArray(saved)) throw unverified();
      for (const [_id, entry] of wanted) {
        const matches = saved.filter(doc => doc?.id === _id);
        if (matches.length !== 1 || matches[0].pack !== LIBRARY) continue;
        try { if (!same(this.#entry(matches[0]), entry)) continue; } catch { continue; }
        wanted.delete(_id);
        counted(replace ? 'replaced' : 'added');
      }
      if (wanted.size || saved.length !== data.length) throw unverified();
    } catch { throw unverified(); }
    finally { this.invalidate(); }
  }
  async put(hash, sections, summary, { expected = null, current } = {}) {
    const entry = record(hash, summary, sections), check = this.#guard(true, current);
    return this.#serialize(async () => {
      let result;
      await this.#writeBatch(await this.#pack(check, true, true), [{ entry, expected }], check, expected !== null, value => { result = value; });
      return result;
    });
  }
  async exportData() {
    const check = this.#guard(false), pack = await this.#pack(check), entries = [];
    if (!pack) return { version: 4, entries };
    const revision = this.#revision;
    let index;
    try { index = await pack.getIndex(); } catch { throw unsafe(); }
    check();
    if (!index || typeof index.keys !== 'function') throw unsafe();
    const tooLarge = () => new LibraryError('Spell Library exceeds the JSON transfer limit (50,000 entries or 32 MiB). Use a Foundry world backup.');
    const ids = [...index.keys()];
    if (ids.length > MAX_ENTRIES) throw tooLarge();
    let bytes = emptyExportBytes - 1;
    for (let i = 0; i < ids.length; i += BATCH) {
      const batch = ids.slice(i, i + BATCH), rows = await this.#read(pack, batch, check);
      if (rows.size !== batch.length || revision !== this.#revision) throw conflict();
      for (const { entry } of rows.values()) {
        bytes += sizeOf(entry) + 1;
        if (bytes > MAX_IMPORT_BYTES) throw tooLarge();
        entries.push(entry);
      }
    }
    return { version: 4, entries };
  }
  // Unlike reads by hash, a clear can encounter unrelated journals. Never
  // treat their presence (or a malformed module flag) as permission to delete.
  async #clearRows(pack, ids, check) {
    this.#checkPack(pack, check, true);
    let docs;
    try { docs = await pack.getDocuments({ _id__in: ids }); } catch { throw unsafe(); }
    this.#checkPack(pack, check, true);
    if (!Array.isArray(docs)) throw unsafe();
    const rows = new Map();
    for (const doc of docs) {
      if (!doc || !ids.includes(doc.id) || rows.has(doc.id) || doc.pack !== LIBRARY) throw unsafe();
      rows.set(doc.id, null);
      if (doc.folder || Object.keys(doc.flags ?? {}).some(key => key !== ID)) continue;
      try { this.#entry(doc); } catch { continue; }
      rows.set(doc.id, JSON.stringify(doc.toObject?.() ?? doc));
    }
    if (ids.some(id => !rows.has(id) && pack.index?.has(id))) throw conflict();
    return rows;
  }

  async #clearSnapshot(pack, check) {
    const rows = new Map();
    if (!pack) return rows;
    this.#checkPack(pack, check, true);
    const index = await pack.getIndex().catch(() => { throw unsafe(); });
    if (typeof index?.keys !== 'function') throw unsafe();
    const ids = [...index.keys()];
    for (let i = 0; i < ids.length; i += BATCH) {
      for (const [id, value] of await this.#clearRows(pack, ids.slice(i, i + BATCH), check)) {
        if (value !== null) rows.set(id, value);
      }
    }
    return rows;
  }

  async planClear(current) {
    const check = this.#guard(true, current), revision = this.#revision;
    const pack = await this.#pack(check, true), rows = await this.#clearSnapshot(pack, check);
    check();
    if (game.packs.get(LIBRARY) !== (pack ?? undefined) || revision !== this.#revision) throw conflict();
    const plan = Object.freeze({ count: rows.size, world: game.world.id });
    this.#clearPlans.set(plan, { check, revision, pack, rows });
    return plan;
  }

  async applyClear(plan) {
    const prepared = this.#clearPlans.get(plan);
    if (!prepared) throw conflict();
    this.#clearPlans.delete(plan);
    const { check, revision, pack, rows } = prepared;
    return this.#serialize(async () => {
      check();
      if (revision !== this.#revision || await this.#pack(check, true) !== pack) throw conflict();
      const fresh = await this.#clearSnapshot(pack, check);
      check();
      if (pack) this.#checkPack(pack, check, true);
      if (revision !== this.#revision || fresh.size !== rows.size || [...rows].some(([id, value]) => fresh.get(id) !== value)) throw conflict();
      const outcome = { deleted: 0, remaining: rows.size, attempted: false, reason: '' };
      const ids = [...rows.keys()];
      for (let i = 0; i < ids.length; i += BATCH) {
        const batch = ids.slice(i, i + BATCH), before = this.#revision;
        try {
          const current = await this.#clearRows(pack, batch, check);
          this.#checkPack(pack, check, true);
          if (before !== this.#revision || batch.some(id => current.get(id) !== rows.get(id))) throw conflict();
          outcome.attempted = true;
          // ponytail: Foundry deletes by ID, not by expected revision. Keep the
          // check adjacent; atomic compare-and-delete would need server support.
          // A failed request can still have deleted some documents. Count only
          // confirmed absences from both the fresh document query and the index.
          let rejected = false;
          try { await foundry.documents.JournalEntry.deleteDocuments(batch, { pack: LIBRARY, render: false }); }
          catch { rejected = true; }
          finally { this.invalidate(); }
          const after = await this.#clearRows(pack, batch, check);
          const removed = batch.filter(id => !after.has(id)).length;
          outcome.deleted += removed;
          outcome.remaining -= removed;
          if (rejected || removed !== batch.length) throw unverified();
        } catch (error) {
          outcome.reason = error instanceof LibraryError ? error.message : unverified().message;
          break;
        }
      }
      return outcome;
    });
  }

  async planImport(data, current) {
    const all = importEntries(data), entries = all.filter(entry => isHash(entry.hash));
    const check = this.#guard(true, current);
    if (entries.length) await this.#pack(check, true);
    const revision = this.#revision;
    const stored = entries.length ? await this.getMany(entries.map(entry => entry.hash)) : new Map();
    check();
    const plan = { added: 0, replaced: 0, unchanged: 0, legacySkipped: all.length - entries.length };
    const changes = [];
    for (const entry of entries) {
      const old = stored.get(entry.hash) ?? null;
      if (same(old, entry.summary)) plan.unchanged++;
      else { plan[old ? 'replaced' : 'added']++; changes.push({ entry, expected: await summaryVersion(old) }); }
    }
    check();
    if (revision !== this.#revision) throw conflict();
    this.#plans.set(plan, { changes, revision, check });
    return Object.freeze(plan);
  }
  async applyImport(plan, onProgress) {
    const prepared = this.#plans.get(plan);
    if (!prepared) throw conflict();
    this.#plans.delete(plan);
    const { changes, revision, check } = prepared;
    return this.#serialize(async () => {
      check();
      if (revision !== this.#revision) throw conflict();
      const outcome = { ...plan, added: 0, replaced: 0, remaining: changes.length, reason: '' };
      if (!changes.length) return outcome;
      try {
        const pack = await this.#pack(check, true, true);
        for (const replace of [false, true]) {
          const group = changes.filter(change => (change.expected !== null) === replace);
          for (let i = 0; i < group.length; i += BATCH) {
            await this.#writeBatch(pack, group.slice(i, i + BATCH), check, replace, value => {
              outcome[value]++;
              outcome.remaining--;
            });
            onProgress?.({ ...outcome });
          }
        }
      } catch (error) { outcome.reason = error instanceof LibraryError ? error.message : unverified().message; }
      return outcome;
    });
  }
}
