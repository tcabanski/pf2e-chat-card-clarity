import { validateSummary } from './summary.js';
import { validateClauses } from './content.js';

const DB_NAME = 'pf2e-spell-highlighter';
const STORE = 'clauses';
// FNV-1a 64-bit fingerprint of the source, not an authentication hash.
const isHash = hash => typeof hash === 'string' && [16, 19].includes(hash.length) && /^(?:s1:)?[a-f0-9]{16}$/.test(hash);
const MAX_ENTRIES = 50_000;
const MAX_ENTRY_CHARS = 128 * 1024;
const MAX_IMPORT_CHARS = 32 * 1024 * 1024;
const hasShape = (value, keys) => value !== null && typeof value === 'object'
  && !Array.isArray(value) && Object.keys(value).length === keys.length
  && keys.every(key => Object.hasOwn(value, key));

const isSummary = hash => hash.startsWith('s1:');
const validate = (hash, clauses, text) => isSummary(hash) ? validateSummary(clauses, text) : validateClauses(clauses, text);

function validRecord(record) {
  if (!hasShape(record, ['hash', 'clauses']) || !isHash(record.hash) || !Array.isArray(record.clauses)
    || record.clauses.length > 4096) return false;
  let chars = 0;
  for (const clause of record.clauses) {
    if (typeof clause !== 'string' || !clause || clause !== clause.trim() || !clause.isWellFormed() || clause.includes('\0')) return false;
    chars += clause.length;
    if (chars > MAX_ENTRY_CHARS) return false;
  }
  if (isSummary(record.hash)) {
    try { validateSummary(record.clauses); return true; } catch { return false; }
  }
  return new Set(record.clauses).size === record.clauses.length;
}

// Imports cannot validate exact substrings without the source narrative. Every read does so.
function validateImport(data) {
  if (!hasShape(data, ['version', 'entries']) || ![1, 2].includes(data.version) || !Array.isArray(data.entries)) {
    throw new Error('Invalid spell cache export format.');
  }
  if (data.entries.length > MAX_ENTRIES) throw new Error('Spell cache import is too large.');
  const hashes = new Set();
  let chars = 0;
  return Array.from(data.entries, record => {
    if (!validRecord(record) || (data.version === 1 && isSummary(record.hash)) || hashes.has(record.hash)) throw new Error('Invalid spell cache entry.');
    hashes.add(record.hash);
    chars += record.clauses.reduce((sum, clause) => sum + clause.length, record.hash.length);
    if (chars > MAX_IMPORT_CHARS) throw new Error('Spell cache import is too large.');
    return { hash: record.hash, clauses: [...record.clauses] };
  });
}

export class SpellCache {
  #db;

  #open() {
    if (!this.#db) {
      this.#db = new Promise((resolve, reject) => {
        const request = indexedDB.open(DB_NAME, 1);
        request.onupgradeneeded = () => request.result.createObjectStore(STORE, { keyPath: 'hash' });
        request.onsuccess = () => {
          const db = request.result;
          db.onversionchange = () => {
            db.close();
            this.#db = undefined;
          };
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

  async get(hash, text) {
    if (!isHash(hash) || typeof text !== 'string') return null;
    const record = await this.#transaction('readonly', (store, done) => {
      const request = store.get(hash);
      request.onsuccess = () => done(request.result);
    });
    if (!validRecord(record) || record.hash !== hash) return null;
    try {
      const clauses = validate(hash, record.clauses, text);
      return Array.isArray(clauses) ? clauses : null;
    } catch {
      return null;
    }
  }

  async put(hash, text, clauses) {
    if (!isHash(hash) || typeof text !== 'string') throw new Error('Invalid spell cache entry.');
    const record = { hash, clauses: validate(hash, clauses, text) };
    if (!validRecord(record)) throw new Error('Invalid spell cache entry.');
    await this.#transaction('readwrite', store => store.put(record));
  }

  async clear(summary) {
    await this.#transaction('readwrite', store => {
      if (summary === undefined) return store.clear();
      const request = store.getAll();
      request.onsuccess = () => {
        for (const record of request.result) if (isSummary(record.hash) === summary) store.delete(record.hash);
      };
    });
  }

  async exportData() {
    const entries = await this.#transaction('readonly', (store, done) => {
      const request = store.getAll();
      request.onsuccess = () => done(request.result.filter(validRecord));
    });
    return { version: entries.some(record => isSummary(record.hash)) ? 2 : 1, entries };
  }

  async importData(data) {
    const entries = validateImport(data);
    return this.#transaction('readwrite', (store, done) => {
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
  }

  async count(summary) {
    return this.#transaction('readonly', (store, done) => {
      const request = store.getAll();
      request.onsuccess = () => done(request.result.filter(record => validRecord(record) && (summary === undefined || isSummary(record.hash) === summary)).length);
    });
  }
}
