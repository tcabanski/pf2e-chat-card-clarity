// Synthetic Foundry database, shared by independently constructed client collections.
export function worldFixture(game, database = new Map()) {
  const ownership = { GAMEMASTER: 'OWNER', ASSISTANT: 'OWNER', TRUSTED: 'NONE', PLAYER: 'NONE' };
  const state = { writes: 0, reads: 0, cacheHits: 0, denyRead: false, denyAt: 0, omitResult: false, createWithoutOwnership: false };
  const world = game.world.id, id = 'pf2e-chat-card-clarity';
  class ForcedReplacement {
    static create(value) { return new this(value); }
    constructor(value) { this.value = value; }
  }
  const doc = (collection, row) => ({ ...structuredClone(row), id: row._id, pack: collection, pages: new Map() });
  const attach = (collection, stored) => {
    const cached = new Map();
    const pack = { collection, documentName: 'JournalEntry', metadata: { packageType: 'world' }, locked: false,
      get ownership() { return stored.ownership; },
      async configure(config) { stored.ownership = structuredClone(config.ownership); },
      get index() { return new Map([...stored.rows.keys()].map(_id => [_id, { _id }])); },
      async getIndex() { return this.index; },
      has(key) { return cached.has(key); },
      async getDocument(key) { state.cacheHits++; return cached.get(key); },
      async getDocuments({ _id__in: ids }) {
        state.reads++;
        if (state.denyRead || ids.length > 16) throw new Error('Synthetic read failure');
        return ids.filter(key => stored.rows.has(key)).map(key => {
          const loaded = doc(collection, stored.rows.get(key));
          if (!cached.has(key)) cached.set(key, loaded);
          return loaded;
        });
      },
      save(row) {
        stored.rows.set(row._id, structuredClone(row));
        const saved = doc(collection, row);
        cached.set(row._id, saved);
        return saved;
      },
    };
    game.packs.set(collection, pack);
    return pack;
  };
  function write(data, options, replace) {
    const { pack, keepId, diff, render, recursive } = options, stored = database.get(world);
    if (render !== false || pack !== stored.collection || !data.length || data.length > 16 || (replace ? diff !== false : !keepId)) throw new Error('Incorrect batch options');
    if (++state.writes === state.denyAt) throw new Error('Synthetic write failure');
    const results = data.map(row => {
      const old = stored.rows.get(row._id);
      if (Boolean(old) !== replace) throw new Error('Unexpected document ID');
      if (!replace) return game.packs.get(pack).save(row);
      const update = row.flags[id].summary;
      // v14 replaces a root flags object on recursive:false. A nested operator only replaces its own value.
      const summary = update instanceof ForcedReplacement ? update.value : { ...old.flags[id].summary, ...update };
      const flags = recursive === false ? { [id]: { summary } } : { ...old.flags, [id]: { ...old.flags[id], summary } };
      return game.packs.get(pack).save({ ...old, flags });
    });
    if (state.omitResult) results.pop();
    return results;
  }
  const stored = database.get(world);
  if (stored) attach(stored.collection, stored);
  game.ready = true;
  globalThis.foundry ??= {};
  foundry.data = { operators: { ForcedReplacement } };
  foundry.documents = {
    collections: { CompendiumCollection: { async createCompendium({ name, type, ownership: roles }) {
      if (type !== 'JournalEntry' || JSON.stringify(roles) !== JSON.stringify(ownership) || database.has(world)) throw new Error('Incorrect compendium creation');
      const collection = `world.${name}`;
      const stored = { collection, ownership: state.createWithoutOwnership ? {} : structuredClone(roles), rows: new Map() };
      database.set(world, stored);
      return attach(collection, stored);
    } } },
    JournalEntry: {
      async createDocuments(data, options) { return write(data, options, false); },
      async updateDocuments(data, options) { return write(data, options, true); },
      async deleteDocuments(ids, { pack, render }) {
        const stored = database.get(world);
        if (pack !== stored.collection || render !== false || !ids.length || ids.length > 16) throw new Error('Incorrect delete options');
        const removed = ids.slice(0, state.deleteLimit ?? ids.length);
        for (const key of removed) {
          if (!stored.rows.delete(key)) throw new Error('Unexpected delete');
        }
        if (state.deleteLimit != null) throw new Error('Synthetic partial delete');
        return removed;
      },
    },
  };
  return Object.assign(state, { database, reset: () => database.get(world)?.rows.clear() });
}
