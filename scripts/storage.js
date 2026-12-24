import { validateSummary } from './summary.js';

const DB_NAME = 'pf2e-chat-card-clarity';
const STORE = 'summaries';
const isLegacyHash = hash => typeof hash === 'string' && hash.length === 19 && /^s3:[a-f0-9]{16}$/.test(hash);
const isContentHash = hash => typeof hash === 'string' && hash.length === 67 && /^s4:[a-f0-9]{64}$/.test(hash);
const isHash = hash => isContentHash(hash) || isLegacyHash(hash);
const MAX_ENTRIES = 50_000;
const MAX_ENTRY_CHARS = 128 * 1024;
const MAX_IMPORT_CHARS = 32 * 1024 * 1024;
const hasShape = (value, keys) => value !== null && typeof value === 'object'
  && !Array.isArray(value) && Object.keys(value).length === keys.length
  && keys.every(key => Object.hasOwn(value, key));

function isSummaryRecord(record) {
  if (!hasShape(record, ['hash', 'summary']) || !isHash(record.hash)) return false;
  try { validateSummary(record.summary); return true; } catch { return false; }
}
const validRecord = record => isSummaryRecord(record) && JSON.stringify(record.summary).length <= MAX_ENTRY_CHARS;

// Imports lack source boundaries. Every read validates them again.
function validateImport(data) {
  if (!hasShape(data, ['version', 'entries']) || ![3, 4].includes(data.version) || !Array.isArray(data.entries)) {
    throw new Error('Invalid spell cache export format.');
  }
  if (data.entries.length > MAX_ENTRIES) throw new Error('Spell cache import is too large.');
  const hashes = new Set();
  let chars = 0;
  return Array.from(data.entries, record => {
    if (!validRecord(record) || (data.version === 3 && !isLegacyHash(record.hash)) || hashes.has(record.hash)) throw new Error('Invalid spell cache entry.');
    hashes.add(record.hash);
    chars += JSON.stringify(record).length;
    if (chars > MAX_IMPORT_CHARS) throw new Error('Spell cache import is too large.');
    return { hash: record.hash, summary: validateSummary(record.summary) };
  });
}

export class SpellCache {
  #db;
  #name;
  #memory;
  #channel;
  #revision = 0;

  constructor(name = DB_NAME) {
    this.#name = name;
    if (name === DB_NAME) this.#memory = new Map();
  }

  get inventoryRevision() { return this.#revision; }

  #invalidateMemory(notify = false) {
    this.#revision++;
    this.#memory?.clear();
    if (notify) this.#channel?.postMessage(null);
    globalThis.document?.dispatchEvent(new Event('psh-inventory-change'));
  }

  #remember(hash, summary) {
    if (!this.#memory || !summary) return;
    if (this.#memory.size >= 512) this.#memory.delete(this.#memory.keys().next().value);
    this.#memory.set(hash, { hash, summary });
  }

  #open() {
    if (!this.#db) {
      this.#db = new Promise((resolve, reject) => {
        const request = indexedDB.open(this.#name, 1);
        request.onupgradeneeded = () => request.result.createObjectStore(STORE, { keyPath: 'hash' });
        request.onsuccess = () => {
          const db = request.result;
          db.onversionchange = () => {
            db.close();
            this.#db = undefined;
          };
          if (this.#memory && !this.#channel && globalThis.BroadcastChannel) {
            this.#channel = new BroadcastChannel(`${DB_NAME}.saved`);
            this.#channel.onmessage = () => this.#invalidateMemory();
            this.#channel.unref?.();
          }
          resolve(db);
        };
        request.onerror = () => reject(new Error('Unable to open spell cache.'));
      }).catch(error => {
        this.#db = undefined;
        throw error;
      });
    }
    return this.#db;
  }

  async #transaction(mode, run) {
    const db = await this.#open();
    return new Promise((resolve, reject) => {
      const transaction = db.transaction(STORE, mode);
      let result;
      transaction.oncomplete = () => resolve(result);
      transaction.onabort = () => reject(new Error('Spell cache transaction failed.'));
      run(transaction.objectStore(STORE), value => { result = value; });
    });
  }

  async get(hash, sections, legacyHash) {
    if (!isHash(hash) || !Array.isArray(sections) || !sections.length) return null;
    const migrate = isContentHash(hash) && isLegacyHash(legacyHash);
    const checked = (record, expected) => {
      if (!validRecord(record) || record.hash !== expected) return null;
      try { return validateSummary(record.summary, sections); } catch { return null; }
    };
    const hit = checked(this.#memory?.get(hash), hash);
    if (hit) return hit;
    const revision = this.#revision;
    const result = await this.#transaction(migrate ? 'readwrite' : 'readonly', (store, done) => {
      const request = store.get(hash);
      request.onsuccess = () => {
        if (request.result !== undefined || !migrate) return done(checked(request.result, hash));
        const old = store.get(legacyHash);
        old.onsuccess = () => {
          const summary = checked(old.result, legacyHash);
          if (summary) {
            // Migration preserves the source's cache hit and must not invalidate its scan.
            store.put({ hash, summary });
            store.delete(legacyHash);
          }
          done(summary);
        };
      };
    });
    if (revision !== this.#revision) return this.get(hash, sections, legacyHash);
    this.#remember(hash, result);
    return result;
  }

  async put(hash, sections, summary) {
    if (!isHash(hash) || !Array.isArray(sections) || !sections.length) throw new Error('Invalid spell cache entry.');
    const record = { hash, summary: validateSummary(summary, sections) };
    if (!validRecord(record)) throw new Error('Invalid spell cache entry.');
    await this.#transaction('readwrite', store => store.put(record));
    this.#invalidateMemory(true);
    this.#remember(hash, record.summary);
  }

  async clear() {
    await this.#transaction('readwrite', store => store.clear());
    this.#invalidateMemory(true);
  }

  // Only on a separate shared-copy database. Never change the local v1 schema.
  async sharedCheckpoint() {
    return this.#transaction('readonly', (store, done) => {
      const request = store.get('!cursor');
      request.onsuccess = () => done(request.result ?? { cursor: '' });
    });
  }

  async getShared(hash, sections) {
    return this.#transaction('readonly', (store, done) => {
      const meta = store.get('!cursor');
      meta.onsuccess = () => {
        if (!meta.result || meta.result.staging) return done(null);
        const row = store.get(`${meta.result.active}:${hash}`);
        row.onsuccess = () => {
          try { done(row.result ? validateSummary(row.result.summary, sections) : null); }
          catch { done(null); }
        };
      };
    });
  }

  async applyChanges(previous, { cursor, reset, more, entries }) {
    if (entries.some(record => !isContentHash(record.hash) || (record.summary !== null && !isSummaryRecord(record)))) {
      throw new Error('Invalid shared cache entry.');
    }
    const range = slot => IDBKeyRange.bound(`${slot}:`, `${slot};`, false, true);
    return this.#transaction('readwrite', (store, done) => {
      const request = store.get('!cursor');
      request.onsuccess = () => {
        let { cursor: saved = '', active = 'a', staging, lastSync } = request.result ?? {};
        // A stale request must not roll back a newer page (including across tabs).
        if (saved !== previous) return done(null);
        if (reset) {
          staging = active === 'a' ? 'b' : 'a';
          store.delete(range(staging));
        }
        for (const { hash, summary } of entries) {
          const key = `${staging ?? active}:${hash}`;
          if (summary === null) store.delete(key);
          else store.put({ hash: key, summary });
        }
        if (staging && !more) {
          store.delete(range(active));
          active = staging;
          staging = undefined;
        }
        if (!more) lastSync = Date.now();
        store.put({ hash: '!cursor', cursor, active, staging, lastSync });
        done({ usable: !staging, lastSync });
      };
    });
  }

  async exportData() {
    const entries = await this.#transaction('readonly', (store, done) => {
      const request = store.getAll();
      request.onsuccess = () => done(request.result.filter(validRecord));
    });
    // Local backups retain unmatched v3 entries alongside migrated v4 entries.
    return { version: 4, entries };
  }

  async importData(data) {
    const entries = validateImport(data);
    const count = await this.#transaction('readwrite', (store, done) => {
      const request = store.getAll();
      request.onsuccess = () => {
        const existing = new Set(request.result.filter(validRecord).map(record => record.hash));
        let count = 0;
        for (const record of entries) {
          if (existing.has(record.hash)) continue;
          store.put(record);
          count++;
        }
        done(count);
      };
    });
    if (count) this.#invalidateMemory(true);
    return count;
  }

  async count() {
    return this.#transaction('readonly', (store, done) => {
      const request = store.getAll();
      request.onsuccess = () => done(request.result.filter(validRecord).length);
    });
  }
}
