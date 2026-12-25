import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { summarySource } from '../scripts/summary.js';
import { requestSummary, safeReason } from '../scripts/provider.js';
import { SpellCache, parseLibrary } from '../scripts/storage.js';
import { worldFixture } from './world-fixture.js';
import { spells, reply } from './spell-corpus.js';

// Minimal tree for the corpus's fixed subset of author markup. The browser
// fixture independently uses the HTML parser, enrichment and real DOM nodes.
function source(html) {
  const root = { childNodes: [] }, stack = [root];
  for (const part of html.match(/<[^>]+>|[^<]+/g)) {
    const parent = stack.at(-1);
    if (part.startsWith('</')) assert.equal(stack.pop().name, part.slice(2, -1));
    else if (part.startsWith('<')) {
      const name = part.slice(1, -1);
      assert.ok(['li', 'ul', 'ol', 'p', 'strong', 'b', 'h2'].includes(name));
      const node = { name, nodeType: 1, childNodes: [], matches: selector => selector.split(', ').includes(name),
        get children() { return this.childNodes.filter(n => n.nodeType === 1); } };
      parent.childNodes.push(node);
      stack.push(node);
    } else parent.childNodes.push({ nodeType: 3, data: part });
  }
  assert.equal(stack.length, 1);
  return summarySource(root);
}

const config = { url: 'https://offline.invalid', model: 'fixture' };
test('distinct offline spell corpus', () => {
  assert.ok(spells.length >= 30);
  for (const i of [0, 1]) assert.equal(new Set(spells.map(row => row[i])).size, spells.length);
});
for (const [name, html, rows, checks] of spells) test(name, async t => {
  const content = source(html);
  const fetch = t.mock.method(globalThis, 'fetch', async () => reply(rows));
  const result = await requestSummary(content, config);
  assert.equal(fetch.mock.callCount(), 1);
  const hash = 's4:' + createHash('sha256').update(JSON.stringify(['spell', html])).digest('hex');
  const world = id => worldFixture(globalThis.game = { world: { id }, user: { id: 'gm', isGM: true }, packs: new Map() });
  t.after(() => { delete globalThis.game; delete globalThis.foundry; });
  world('source');
  const cache = new SpellCache(() => true);
  await cache.put(hash, content.sections, result);
  const entries = parseLibrary(JSON.stringify(await cache.exportData()));
  world('destination');
  const dest = new SpellCache(() => true);
  assert.equal((await dest.applyImport(await dest.planImport({ version: 4, entries }))).added, 1);
  const saved = await dest.get(hash, content.sections);
  assert.deepEqual(saved, result);
  assert.deepEqual(saved.sections.map(e => e.role), rows.map(row => row[0]));
  const rules = saved.sections.map(({ id, role, bullets }) => {
    const { title, text } = content.sections[id];
    if (role === 'original') return text;
    if (role === 'flavor') { assert.deepEqual(bullets, []); return ''; }
    return [title && title.replace(/:$/, '') + ':', ...bullets].filter(Boolean).join(' ');
  }).join(' ').replace(/\{\{(\d+)\}\}/g, (_, i) => content.context[i].label);
  if (name === 'The Unseeing Blade Master') {
    assert.deepEqual(content.sections.map(s => s.title), ['', '', 'Critical Success', 'Success', 'Failure', 'Critical Failure']);
    assert.deepEqual(content.context.map(c => c.label), ['Atone', 'Blind-Fight', 'Blinded']);
    assert.ok(!rules.includes(content.sections[0].text));
  }
  for (const [, expected] of checks) assert.ok(rules.includes(expected.replace(/^\d+\. /, '')), expected);
});

test('malformed decisions fail safely with the final observed status', async t => {
  let rows;
  t.mock.method(globalThis, 'fetch', async () => reply(rows));
  for (rows of [
    [['mixed'], ['restriction', 'Never look']],
    [['flavor', 'Discard me'], ['mechanics', 'Never look']],
    [['original', 'Discard me'], ['mechanics', 'Never look']],
    [['mechanics', 'Move'], ['flavor']],
    [['choice', 'No title'], ['mechanics', 'Stop']],
    [['private-detail', 'Move'], ['mechanics', 'Stop']],
    [['mechanics', '<img src=x>'], ['mechanics', 'Stop']],
    [[undefined, 'Legacy'], [undefined, 'Stop']],
  ]) await assert.rejects(requestSummary(source('<p>Move.</p><p><b>Law</b> Never look.</p>'), config), e => {
    assert.match(safeReason(e), /^HTTP 200: .* \(\d+ ms\)$/);
    assert.doesNotMatch(safeReason(e), /private-detail|img|Discard/);
    return e.category === 'structure';
  });
});

test('legacy s4 section indices and original token positions survive new titles and grouping', () => {
  const { sections } = source('<p>Choose one form.</p><ul><li><b>Sun</b> Fast. <b>Arrive</b> @Check[will] <b>Depart</b> Wait.</li><li><b>Moon</b> Slow. <b>Arrive</b> Move.</li></ul><p><b>Failure</b></p><p>Fall.</p><p><b>Heightened (+1)</b> Add @Damage[1d6].</p>');
  assert.deepEqual(sections.map(s => [s.id, s.text, s.group]), [
    [0, 'Choose one form.', undefined], [1, 'Sun Fast.', 1], [2, 'Arrive {{0}}', 1],
    [3, 'Depart Wait.', 1], [4, 'Moon Slow.', 4], [5, 'Arrive Move.', 4],
    [6, 'Failure Fall.', undefined], [7, 'Heightened (+1) Add {{1}}.', undefined],
  ]);
  const { sections: plain } = source('<p><b>Introduction</b></p><p>Rules follow.</p><ul><li><b>Range</b> 5 feet.</li><li><b>Cost</b> None.</li></ul>');
  assert.deepEqual(plain.map(s => [s.id, s.title]), [[0, 'Introduction'], [1, ''], [2, 'Range'], [3, 'Cost']]);
});

test('s4 joins a standalone heading to a bold field with an inline control', () => {
  const { sections } = source('<p>Start here.</p><h2>Travel</h2><p><b>Terrain</b> Roll @Check[athletics].</p><p>Take @Damage[1d6].</p>');
  assert.deepEqual(sections.map(({ id, title, text }) => [id, title, text]), [
    [0, '', 'Start here.'], [1, 'Travel', 'Travel Terrain Roll {{0}}.'], [2, '', 'Take {{1}}.'],
  ]);
});
