import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { spellContent } from '../scripts/content.js';
import { effectiveSummaryPrompt } from '../scripts/summary.js';

const item = value => ({ type: 'spell', system: { description: { value } } });
const expected = source => 's4:' + createHash('sha256').update(JSON.stringify(['spell', source]), 'utf8').digest('hex');
function legacy(source, style, model = '', effort = '') {
  let hash = 0xcbf29ce484222325n;
  for (const byte of new TextEncoder().encode(JSON.stringify([effectiveSummaryPrompt(style), source, model.trim(), effort]))) {
    hash = BigInt.asUintN(64, (hash ^ BigInt(byte)) * 0x100000001b3n);
  }
  return 's3:' + hash.toString(16).padStart(16, '0');
}
function mockDOM(t) {
  // Real DOM extraction covered by content.browser.html; text-only node is enough for hashing.
  globalThis.document = { createElement: () => ({ content: { childNodes: [{ nodeType: 3, data: 'A spell.' }] } }) };
  t.after(() => { delete globalThis.document; });
  t.mock.method(globalThis, 'fetch', () => { throw new Error('Unexpected request'); });
}

test('missing, empty or nonspell source needs no DOM or enrichment', async () => {
  for (const value of [undefined, {}, { type: 'feat', system: { description: { value: 'not spell' } } }, { type: 'spell' }, item(' '), item(42)]) {
    assert.equal(await spellContent(value), null);
  }
});

test('s4 hashes exact raw UTF8 only; s3 retains effective style, model and effort', async t => {
  mockDOM(t);
  const digest = t.mock.method(crypto.subtle, 'digest');
  const first = await spellContent(item('A spell.'));
  assert.deepEqual(first.sections, [{ id: 0, kind: 'common', title: '', text: 'A spell.' }]);
  assert.equal(first.hash, expected('A spell.'));
  assert.equal(first.legacyHash, legacy('A spell.'));
  for (const [style, model, effort] of [['Custom', '', ''], ['', 'model-a', 'high'], [' ', ' model-a ', 'low']]) {
    const result = await spellContent({ ...item('A spell.'), name: 'Private', actor: { level: 20 } }, style, model, effort);
    assert.equal(result.hash, first.hash);
    assert.equal(result.legacyHash, legacy('A spell.', style, model, effort));
    assert.notEqual(result.legacyHash, first.legacyHash);
    assert.doesNotMatch(JSON.stringify(result), /model-a|Private/);
  }
  for (const raw of ['<p>A spell.</p>', 'A spell. 🐉', 'A spell. ']) {
    assert.equal((await spellContent(item(raw))).hash, expected(raw));
    assert.notEqual(expected(raw), first.hash);
  }
  assert.equal(digest.mock.calls[0].arguments[0], 'SHA-256');
});

test('missing or rejected subtle crypto falls back to legacy locally', async t => {
  mockDOM(t);
  const original = Object.getOwnPropertyDescriptor(globalThis, 'crypto');
  t.after(() => Object.defineProperty(globalThis, 'crypto', original));
  for (const crypto of [undefined, {}, { subtle: { digest: async () => { throw new Error('unavailable'); } } }]) {
    Object.defineProperty(globalThis, 'crypto', { configurable: true, value: crypto });
    const content = await spellContent(item('A spell.'), 'Custom', 'model-a', 'high');
    assert.equal(content.hash, legacy('A spell.', 'Custom', 'model-a', 'high'));
    assert.equal(content.legacyHash, content.hash);
  }
});
