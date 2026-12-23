import test from 'node:test';
import assert from 'node:assert/strict';
import { spellContent, validateClauses } from '../scripts/content.js';

const text = 'You can move 10 feet. Only allies can pass. The effect lasts 1 round 🐉.';

test('accept exact fragments, including punctuation and astral characters; deduplicate', () => {
  assert.deepEqual(validateClauses(['10 feet', 'Only allies can pass.', '10 feet', 'round 🐉'], text), ['10 feet', 'Only allies can pass.', 'round 🐉']);
  assert.deepEqual(validateClauses([], text), []);
});

test('reject malformed response or any non-exact clause instead of silently accepting a partial result', () => {
  for (const bad of [null, '10 feet', {}, [''], [' '], [' 10 feet'], ['10 feet '], ['10  feet'], ['only allies'], ['10 feet', 'invented clause'], [1], [null], [true], [[]], Array(1), ['\ud83d']]) {
    assert.throws(() => validateClauses(bad, text), TypeError);
  }
  assert.throws(() => validateClauses([], null), TypeError);
});

test('missing, empty or nonspell source needs no DOM or enrichment', async () => {
  for (const item of [undefined, {}, { type: 'feat', system: { description: { value: 'not a spell' } } }, { type: 'spell' }, { type: 'spell', system: { description: { value: '   ' } } }, { type: 'spell', system: { description: { value: 42 } } }]) {
    assert.equal(await spellContent(item), null);
  }
});
