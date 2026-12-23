import test from 'node:test';
import assert from 'node:assert/strict';
import { spellContent } from '../scripts/content.js';
import { effectiveSummaryPrompt } from '../scripts/summary.js';

const item = value => ({ type: 'spell', system: { description: { value } } });

test('missing, empty or nonspell source needs no DOM or enrichment', async () => {
  for (const value of [undefined, {}, { type: 'feat', system: { description: { value: 'not a spell' } } }, { type: 'spell' }, item('   '), item(42)]) {
    assert.equal(await spellContent(value), null);
  }
});

test('summary fingerprint uses effective style, raw source, model and effort, not other metadata', async t => {
  // Real DOM extraction is covered by content.browser.html; a text-only node is enough for hashing.
  t.mock.method(globalThis, 'fetch', () => { throw new Error('Unexpected request'); });
  const document = { createElement: () => ({ content: { childNodes: [{ nodeType: 3, data: 'A spell.' }] } }) };
  globalThis.document = document;
  t.after(() => { delete globalThis.document; });
  const first = await spellContent(item('A spell.'));
  assert.deepEqual(first.sections, [{ id: 0, kind: 'common', title: '', text: 'A spell.' }]);
  let hash = 0xcbf29ce484222325n;
  for (const byte of new TextEncoder().encode(JSON.stringify([effectiveSummaryPrompt(), 'A spell.']))) hash = BigInt.asUintN(64, (hash ^ BigInt(byte)) * 0x100000001b3n);
  const oldHash = 's3:' + hash.toString(16).padStart(16, '0');
  assert.match(first.hash, /^s3:[0-9a-f]{16}$/);
  assert.notEqual(first.hash, oldHash);
  const hashes = new Set();
  for (const model of ['', 'model-a', 'model-b']) {
    for (const effort of ['', 'low', 'medium', 'high', 'xhigh', 'max']) {
      const result = await spellContent(item('A spell.'), '', model, effort);
      assert.match(result.hash, /^s3:[0-9a-f]{16}$/);
      assert.notEqual(result.hash, oldHash);
      hashes.add(result.hash);
    }
  }
  assert.equal(hashes.size, 18);
  assert.ok(hashes.has(first.hash));
  const explicit = await spellContent(item('A spell.'), '', 'model-a', 'high');
  const metadata = { ...item('A spell.'), url: 'https://example.invalid/private', key: 'synthetic-secret', actor: { level: 20 } };
  assert.deepEqual(await spellContent(metadata, ' ', ' model-a ', 'high'), explicit);
  assert.doesNotMatch(JSON.stringify(explicit), /model-a|synthetic-secret|example\.invalid/);
  assert.equal((await spellContent({ ...item('A spell.'), actor: { level: 20 } }, ' ')).hash, first.hash);
  assert.notEqual((await spellContent(item('<p>A spell.</p>'))).hash, first.hash);
  assert.notEqual((await spellContent(item('A spell.'), 'Custom')).hash, first.hash);
});
