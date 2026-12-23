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

test('summary fingerprint uses effective style and raw source, not actor or item metadata', async t => {
  // Real DOM extraction is covered by content.browser.html; a text-only node is enough for hashing.
  t.mock.method(globalThis, 'fetch', () => { throw new Error('Unexpected request'); });
  const document = { createElement: () => ({ content: { childNodes: [{ nodeType: 3, data: 'A spell.' }] } }) };
  globalThis.document = document;
  t.after(() => { delete globalThis.document; });
  const first = await spellContent(item('A spell.'));
  assert.deepEqual(first.sections, [{ id: 0, kind: 'common', title: '', text: 'A spell.' }]);
  let hash = 0xcbf29ce484222325n;
  for (const byte of new TextEncoder().encode(JSON.stringify([effectiveSummaryPrompt(), 'A spell.']))) hash = BigInt.asUintN(64, (hash ^ BigInt(byte)) * 0x100000001b3n);
  assert.equal(first.hash, 's3:' + hash.toString(16).padStart(16, '0'));
  assert.equal((await spellContent({ ...item('A spell.'), actor: { level: 20 } }, ' ')).hash, first.hash);
  assert.notEqual((await spellContent(item('<p>A spell.</p>'))).hash, first.hash);
  assert.notEqual((await spellContent(item('A spell.'), 'Custom')).hash, first.hash);
});
