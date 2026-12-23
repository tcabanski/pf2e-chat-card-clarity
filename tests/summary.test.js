import test from 'node:test';
import assert from 'node:assert/strict';
import { parseTags, validateSummary, effectiveSummaryPrompt, DEFAULT_SUMMARY_PROMPT } from '../scripts/summary.js';
import { requestClauses } from '../scripts/provider.js';

test('balanced tags retain all labels and nested formulas in order', () => {
  const parts = parseTags('A @UUID[Compendium.pf2e.Item.Test]{Target} @Damage[(2d6[fire]+1d6[good])[persistent]]{Damage} @Check[reflex|dc:15]{Save} @Template[cone|distance:15]{Cone} @Other[foo]{Other} [[/r 1d6[fire]]]{Roll}.');
  assert.deepEqual(parts.filter(p => typeof p !== 'string').map(p => [p.type, p.label]), [['UUID', 'Target'], ['Damage', 'Damage'], ['Check', 'Save'], ['Template', 'Cone'], ['Other', 'Other'], ['Roll', 'Roll']]);
  assert.equal(parts[3].value, '(2d6[fire]+1d6[good])[persistent]');
  for (const bad of ['@Damage[2d6[fire]', '@Check[]', '[[/r 1d6]', '@UUID[x]{Label', '{{0}}']) assert.throws(() => parseTags(bad));
});

test('summary output requires ordered exact tokens and plain nonempty strings', () => {
  const text = 'A {{0}} B {{1}}.';
  assert.deepEqual(validateSummary(['Use {{0}}.', 'Then {{1}}.'], text), ['Use {{0}}.', 'Then {{1}}.']);
  assert.deepEqual(validateSummary(['Lasts 1 round.'], 'It lasts 1 round.'), ['Lasts 1 round.']);
  for (const bad of [[], null, {}, 'abc', [null], [' '], ['{{0}}'], ['{{1}} {{0}}'], ['{{0}} {{0}} {{1}}'], ['{{0}} {{1}} {{2}}'], ['{{0}} {{01}}'], ['{{0}} {{1}} {2}'], ['{{0}} {{1}} <img>'], ['{{0}} {{1}} @Check[x]'], ['{{0}} {{1}} [[/r 1d6]]']]) assert.throws(() => validateSummary(bad, text));
});

test('provider reports missing, duplicate and reordered placeholders without revealing output', async t => {
  const text = 'Use {{0}} then {{1}}.';
  let output;
  t.mock.method(globalThis, 'fetch', async () => Response.json({ choices: [{ message: { content: JSON.stringify(output) } }] }));
  for (const [bullets, reason] of [
    [['{{0}} private detail'], /1 missing, 0 duplicate/],
    [['{{0}} {{0}} {{1}}'], /0 missing, 1 duplicate/],
    [['{{1}} {{0}}'], /Placeholders reordered/],
  ]) {
    output = bullets;
    await assert.rejects(requestClauses(text, { url: 'https://example.invalid', model: 'synthetic', prompt: DEFAULT_SUMMARY_PROMPT }, undefined, { context: [] }), error => {
      assert.equal(error.category, 'placeholders');
      assert.match(error.message, reason);
      assert.doesNotMatch(error.message, /private detail|\{\{/);
      return true;
    });
  }
});

test('nested summary qualifications allow siblings but reject orphan, empty, deeper and unsafe bullets', () => {
  const bullets = ['Chain: {{0}}', '> Target: {{1}}', '> Range: ≤30 ft.', 'Damage: +1d12'];
  assert.deepEqual(validateSummary(bullets, '{{0}} {{1}}'), bullets);
  assert.deepEqual(validateSummary(bullets), bullets);
  for (const bad of [['> Orphan'], ['Parent', '> '], ['Parent', '> > Deep'], ['Parent', '>  Space'], ['Parent', '> <img>'], ['Parent', '> @Foo-bar[x]'], ['Parent', '> **Bold**'], ['Parent', '> {{1}}']]) assert.throws(() => validateSummary(bad));
  assert.equal(effectiveSummaryPrompt('  '), effectiveSummaryPrompt(DEFAULT_SUMMARY_PROMPT));
});

test('summary request uses custom style with fixed guardrails and sends only descriptor and context', async t => {
  const text = 'Use {{0}}.';
  const context = [{ id: '{{0}}', type: 'Check', value: 'reflex' }];
  let result = ['Attempt {{0}}.'];
  t.mock.method(globalThis, 'fetch', async (_url, options) => {
    const { messages } = JSON.parse(options.body);
    assert.match(messages[0].content, /^Custom style\n\nReturn only a JSON array/);
    assert.match(messages[0].content, /Preserve ALL mechanical effects/);
    assert.match(messages[0].content, /exactly once in original order/);
    assert.deepEqual(JSON.parse(messages[1].content), { description: text, context });
    return Response.json({ choices: [{ message: { content: JSON.stringify(result) } }] });
  });
  const config = { url: 'https://example.invalid/chat', model: 'mock', prompt: 'Custom style' };
  assert.deepEqual(await requestClauses(text, config, undefined, { context, tokens: ['private data'] }), result);
  result = ['Omitted token.'];
  await assert.rejects(requestClauses(text, config, undefined, { context }));
});
