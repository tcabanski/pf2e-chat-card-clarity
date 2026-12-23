import test from 'node:test';
import assert from 'node:assert/strict';
import { parseTags, validateSummary, effectiveSummaryPrompt, DEFAULT_SUMMARY_PROMPT, SummaryPlaceholderError } from '../scripts/summary.js';

const response = (...bullets) => ({ sections: bullets.map((bullets, id) => ({ id, bullets })) });
const source = (...texts) => texts.map((text, id) => ({ id, kind: 'common', title: '', text }));

test('balanced tags retain labels and nested formulas in order', () => {
  const parts = parseTags('A @UUID[Compendium.pf2e.Item.Test]{Target} @Damage[(2d6[fire]+1d6[good])[persistent]]{Damage} @Check[reflex|dc:15]{Save} @Template[cone|distance:15]{Cone} @Other[foo]{Other} [[/r 1d6[fire]]]{Roll}.');
  assert.deepEqual(parts.filter(p => typeof p !== 'string').map(p => [p.type, p.label]), [['UUID', 'Target'], ['Damage', 'Damage'], ['Check', 'Save'], ['Template', 'Cone'], ['Other', 'Other'], ['Roll', 'Roll']]);
  assert.equal(parts[3].value, '(2d6[fire]+1d6[good])[persistent]');
  for (const bad of ['@Damage[2d6[fire]', '@Check[]', '[[/r 1d6]', '@UUID[x]{Label', '{{0}}']) assert.throws(() => parseTags(bad));
});

test('accept structured output with exact section placeholders, and untagged prose variations', () => {
  const sections = source('Use {{0}}.', 'A restriction. {{1}} and {{2}}.', 'Lasts 1 round.');
  const value = response(['Use {{0}}.'], ['Restriction: {{1}}', '> Also {{2}}'], ['Duration: 1 rd.']);
  assert.equal(validateSummary(value, sections), value);
  assert.equal(validateSummary(value), value);
  assert.deepEqual(validateSummary(response(['Allies only.']), source('Only allies are affected.')), response(['Allies only.']));
});

test('reject missing, duplicate, reordered, and cross-section placeholders without exposing content', () => {
  const sections = source('Use {{0}}.', 'Then {{1}}.');
  for (const [value, counts] of [
    [response(['Private detail'], ['{{1}}']), { missing: 1, duplicate: 0, unexpected: 0 }],
    [response(['{{0}} {{0}}'], ['{{1}}']), { missing: 0, duplicate: 1, unexpected: 0 }],
    [response(['{{0}}'], ['{{2}}']), { missing: 1, duplicate: 0, unexpected: 1 }],
    [response(['{{1}}'], ['{{0}}']), { missing: 1, duplicate: 0, unexpected: 1 }],
    [response(['{{0}} {{1}}'], ['Other effect']), { missing: 0, duplicate: 0, unexpected: 1 }],
    [response(['Other effect'], ['{{0}} {{1}}']), { missing: 1, duplicate: 0, unexpected: 0 }]
  ]) {
    assert.throws(() => validateSummary(value, sections), error => {
      assert.ok(error instanceof SummaryPlaceholderError);
      assert.deepEqual(error.counts, counts);
      assert.doesNotMatch(error.message, /Private detail|\{\{/);
      return true;
    });
  }
  for (const value of [response(['{{1}}']), response(['{{0}}'], ['{{0}}']), response(['{{0}} {{2}}']), response(['{{00}}'])]) {
    assert.throws(() => validateSummary(value), SummaryPlaceholderError);
  }
});

test('reject missing sections, extra keys, empty and unsafe bullets, and malformed shapes', () => {
  for (const bad of [null, [], {}, ['Flat legacy output'], { sections: [] }, { sections: Array(1) }, { ...response(['A']), title: 'Extra' }, { sections: [{ id: 1, bullets: ['A'] }] }, { sections: [{ id: 0, bullets: ['A'], title: 'Extra' }] }, { sections: [{ id: 0, bullets: ['A'] }, { id: 0, bullets: ['B'] }] }, response([]), response(Array(1)), response(['A'.repeat(2049)]), response(Array(257).fill('A'))]) {
    assert.throws(() => validateSummary(bad), TypeError);
  }
  for (const bullet of [null, {}, 1, '', ' ', ' Leading', 'Trailing ', '\ud800', 'A\nB', '<img>', '@Foo-bar[x]', '[[/r 1d6]]', '{{bad}}', '**Bold**', '[link](url)', '- List', '1. List', '`code`', '> > Deep', '> ']) {
    assert.throws(() => validateSummary(response(['Parent', bullet])), TypeError);
  }
  assert.throws(() => validateSummary(response(['Parent'], ['> Orphan'])), TypeError);
  assert.throws(() => validateSummary(response(['One']), source('First', 'Second')), TypeError);
  assert.throws(() => validateSummary(response(['One'], ['Two']), source('First')), TypeError);
  assert.throws(() => validateSummary(response(['One']), 'Old flat source'), TypeError);
  const valid = response(['Parent', '> First', '> Second', 'Another ruling']);
  assert.equal(validateSummary(valid), valid);
});

test('default style separates linked comparison roles from damage and uses compact labels', () => {
  assert.match(DEFAULT_SUMMARY_PROMPT, /linked comparisons[^.]*damage/i);
  assert.match(DEFAULT_SUMMARY_PROMPT, /Effect:.*Size:.*Speed:.*Trigger:/);
  assert.match(DEFAULT_SUMMARY_PROMPT, /Failure.*Critical Failure/);
});

test('custom style cannot replace structured output and mechanics guardrails', () => {
  assert.equal(effectiveSummaryPrompt(' '), effectiveSummaryPrompt(DEFAULT_SUMMARY_PROMPT));
  const prompt = effectiveSummaryPrompt('Custom style');
  assert.match(prompt, /^Custom style\n\nReturn only JSON/);
  assert.match(prompt, /Preserve ALL mechanical effects/);
  assert.match(prompt, /exactly once in its own source section/);
  assert.match(prompt, /\{"sections":\[\{"id":0,"bullets":/);
});

test('reordering within a section and explicit original are valid', () => {
  const value = response(['{{1}} then {{0}}']);
  assert.equal(validateSummary(value, source('Use {{0}} then {{1}}.')), value);
  assert.equal(validateSummary(value), value);
  assert.deepEqual(validateSummary({ original: true }, source('Unsafe to shorten.')), { original: true });
});

test('empty sections only for unmistakable descriptive prose', () => {
  const intro = 'You distort time itself.';
  assert.deepEqual(validateSummary(response([], ['Target: 1 creature.']), source(intro, 'Target one creature.')), response([], ['Target: 1 creature.']));
  for (const text of ['You distort time for 1 round.', 'You distort time for one round.', 'You summon a Large creature.', 'You distort time only for foes.', 'You distort time. {{0}}', 'Choose one form.', 'You distort time until the target moves.', 'You create difficult terrain.', 'You create darkness.', 'You alter the target’s attitude.', 'You bend light to become invisible.']) assert.throws(() => validateSummary(response([]), source(text)));
  for (const kind of ['outcome', 'choice', 'phase', 'step']) assert.throws(() => validateSummary(response([]), [{ id: 0, kind, title: '', text: intro }]));
  assert.throws(() => validateSummary(response([]), [{ id: 0, kind: 'common', title: 'Heightened (+1)', text: intro }]));
});
