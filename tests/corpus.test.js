import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { summarySource, linkedTitle, validateSummary } from '../scripts/summary.js';
import { requestSummary, safeReason, transport } from '../scripts/provider.js';
import { SpellCache, parseLibrary } from '../scripts/storage.js';
import { worldFixture } from './world-fixture.js';
import { spells, reply, glyph, actionNegatives } from './spell-corpus.js';

// Minimal tree for the corpus's fixed subset of author markup. The browser
// fixture independently uses the HTML parser, enrichment and real DOM nodes.
function source(html) {
  const root = { childNodes: [] }, stack = [root];
  for (const part of html.match(/<[^>]+>|[^<]+/g)) {
    const parent = stack.at(-1);
    if (part.startsWith('</')) assert.equal(stack.pop().name, part.slice(2, -1));
    else if (part.startsWith('<')) {
      const [name, ...attrs] = part.slice(1, -1).split(' ');
      assert.ok(['li', 'ul', 'ol', 'p', 'strong', 'b', 'h2', 'table', 'thead', 'tbody', 'tr', 'th', 'td', 'a', 'em', 'i', 'button', 'span'].includes(name));
      const attributes = new Map(attrs.map(attr => attr.split('=').map(value => value.replaceAll('"', ''))));
      const node = { name, localName: name, nodeType: 1, parentNode: parent, childNodes: [], matches: selector => selector.split(', ').some(rule =>
        rule === name || rule === 'a[data-uuid]' && name === 'a' && attributes.has('data-uuid') || rule.startsWith('.') && attributes.get('class') === rule.slice(1) || /^\[[\w-]+\]$/.test(rule) && attributes.has(rule.slice(1, -1))),
        getAttributeNames: () => [...attributes.keys()],
        classList: { contains: value => attributes.get('class') === value }, getAttribute: key => attributes.get(key) ?? null,
        hasAttribute: key => attributes.has(key),
        get textContent() { return this.childNodes.map(n => n.data ?? n.textContent).join(''); },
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
  assert.deepEqual(saved.sections.map(e => e.role), rows.map((row, i) => name === 'Wish Market' && i === 1 ? 'original' : row[0]));
  if (name === 'Wish Market') {
    assert.deepEqual(content.sections.map(s => [s.id, s.title, s.group, s.text]), [
      [0, '', undefined, 'Roll {{0}} once.'],
      [1, '', undefined, '1d4 Offer 1 Receive {{1}} 2 Pay silver 3 Attempt {{2}} 4 Roll again'],
      [2, 'Heightened (+1)', undefined, 'Heightened (+1) Add {{3}}.'],
    ]);
    assert.deepEqual(saved.sections[1], { id: 1, role: 'original', bullets: [] });
    const [system, user] = JSON.parse(fetch.mock.calls[0].arguments[1].body).messages;
    assert.match(system.content, /"table":true use role original/);
    assert.equal(JSON.parse(user.content).sections[1].table, true);
    assert.doesNotMatch(user.content, /<table|Item.Key/);
  }
  const rules = saved.sections.map(({ id, role, bullets }) => {
    const { title, text } = content.sections[id];
    if (role === 'original') return text;
    if (role === 'flavor') { assert.deepEqual(bullets, []); return ''; }
    return [linkedTitle(content.sections[id]) ?? (title && title.replace(/:$/, '') + ':'), ...bullets].filter(Boolean).join(' ');
  }).join(' ').replace(/\{\{(\d+)\}\}/g, (_, i) => content.context[i].label);
  if (name === 'The Unseeing Blade Master') {
    assert.deepEqual(content.sections.map(s => s.title), ['', '', 'Critical Success', 'Success', 'Failure', 'Critical Failure']);
    assert.deepEqual(content.context.map(c => c.label), ['Atone', 'Blind-Fight', 'Blinded']);
    assert.ok(!rules.includes(content.sections[0].text));
  }
  for (const [, expected] of checks) assert.ok(rules.includes(expected.replace(/^\d+\. /, '')), expected);
});

test('action choices add only wire hints and preserve s4 sections, groups and slots', async t => {
  const wave = source(spells[0][1]);
  const lantern = source(spells[1][1]);
  assert.deepEqual(wave.sections.map(({ title, text }) => [title, text]), [
    ['', '{{0}} (somatic, verbal) Save: {{1}}. On failure, slide 5 feet.'],
    ['', '{{2}} (somatic, verbal) Use {{3}}; save: {{4}}.'],
    ['Two Rounds', 'Two Rounds Mark all targets until dawn.'],
  ]);
  assert.deepEqual(transport(wave).sections.map(s => s.actionCost), ['[ACTION_GLYPH_0_2]', '[ACTION_GLYPH_2_3]', undefined]);
  assert.deepEqual(transport(lantern).sections.map(s => [s.group, s.ordinal, s.actionCost]), [
    [0, 1, '[ACTION_GLYPH_0_A]'], [0, undefined, undefined], [2, 2, '[ACTION_GLYPH_2_D]'], [3, 3, '[ACTION_GLYPH_3_T]'],
  ]);
  const mixed = transport(source(`<p>${glyph(1)} Ring.</p><p>${glyph('D')} Ring twice.</p>`));
  assert.deepEqual(mixed.context.map(c => c.value), ['1 action', '2 actions']);
  assert.deepEqual(mixed.sections.map(s => s.actionCost), mixed.context.map(c => c.id));
  let rows;
  t.mock.method(globalThis, 'fetch', async () => reply(rows));
  for (const html of actionNegatives) {
    const content = source(html), wire = transport(content);
    assert.ok(wire.sections.every(s => s.actionCost === undefined), html);
    rows = wire.sections.map(s => ['mechanics', s.text]);
    const target = wire.sections.find(s => s.text.includes(wire.context[0].id));
    if (!target.title) {
      rows[target.id][0] = 'choice';
      await assert.rejects(requestSummary(content, config), { subreason: 'titleRequired' }, html);
    }
  }
  rows = spells[0][2].map(row => [...row]);
  rows[0][0] = 'outcome';
  await assert.rejects(requestSummary(wave, config), { subreason: 'titleRequired' });
  rows[0][0] = 'choice';
  rows[0][1] = rows[1][1].split(' ')[0];
  await assert.rejects(requestSummary(wave, config), { category: 'placeholders' });
});

test('linked headings do not affect s4 partitions, joins or wire shape', () => {
  const content = source(spells.find(([name]) => name.startsWith('Dinosaur Form'))[1]);
  assert.deepEqual(content.sections.map(({ id, kind, title, text, group }) => [id, kind, title, text, group]), [
    [0, 'common', '', 'Pick one mock form.', undefined], [1, 'common', '', '{{0}}', 1],
    [2, 'common', '', 'Speed 35 feet.', 1], [3, 'common', '', 'Jab {{1}};', 1],
    [4, 'common', 'Arrive', 'Arrive brace.', 1], [5, 'common', '', '{{2}}', 5],
    [6, 'common', '', 'Glide 20 feet.', 5],
  ]);
  const wire = transport(content);
  assert.deepEqual(wire.sections.map(s => s.title), ['', '[LINK_0_QUARTZ_RUNNER]', '', '', 'Arrive', '[LINK_2_MOSS_GLIDER]', '']);
  assert.doesNotMatch(JSON.stringify(wire.sections), /Compendium|\{\{/);
  const joined = source('<h2>Travel</h2><p><strong>@UUID[Item.A]{Gate}</strong> Open once.</p>');
  assert.deepEqual(joined.sections, [{ id: 0, kind: 'common', title: 'Travel', text: 'Travel {{0}} Open once.' }]);
  assert.equal(linkedTitle(joined.sections[0]), undefined);
});

test('only authored document headings qualify and placeholders remain section-local', () => {
  for (const html of [
    '<p>@UUID[Item.A]{Gate} opens once.</p>', '<p><strong>@Check[will]{Will}</strong> Roll once.</p>',
    '<p><strong><button>Gate</button></strong> Open once.</p>', '<p><strong><a>Gate</a></strong> Open once.</p>',
    '<p><strong><a class="inline-roll" data-uuid="Item.A">Gate</a></strong> Roll once.</p>',
    '<p><strong>@UUID[Item.A]{Gate} @Damage[1d4]</strong> Open once.</p>',
    '<p><strong>@UUID[Item.A]</strong>{Gate} opens once.</p>',
  ]) {
    const content = source(html);
    for (const role of ['choice', 'outcome']) assert.throws(() => validateSummary({ sections: [{ id: 0, role, bullets: [content.text] }] }, content.sections),
      { detail: 'titleRequired' });
  }
  const { sections } = source('<ul><li><b>@UUID[Item.A]{Gate}</b><ul><li><b>@UUID[Item.B]{Lock}</b></li></ul></li></ul>');
  const value = (role, a, b) => ({ sections: [{ id: 0, role: 'choice', bullets: [a] }, { id: 1, role, bullets: [b] }] });
  assert.throws(() => validateSummary(value('choice', '{{0}}', '{{1}}'), sections), { detail: 'titleRequired' });
  for (const [a, b] of [['Open', '{{1}}'], ['{{0}} {{0}}', '{{1}}'], ['{{1}}', '{{0}}']]) {
    assert.throws(() => validateSummary(value('mechanics', a, b), sections), { name: 'TypeError', message: 'Invalid placeholder identity or count.' });
  }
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

test('table fallback is source-only and cannot mask foreign or missing non-table slots', async t => {
  const [, html, rows] = spells.find(([name]) => name === 'Wish Market');
  const content = source(html);
  let model;
  t.mock.method(globalThis, 'fetch', async () => reply(model));
  model = rows;
  assert.equal((await requestSummary(content, config)).sections[1].role, 'original');
  for (model of [
    [rows[0], ['outcome', 'Flattened'], rows[2]],
    [rows[0], ['outcome', '[ROLL_0_OFFER]'], rows[2]],
    [['mechanics', '[LINK_1_KEY]'], rows[1], rows[2]],
    [rows[0], rows[1], ['heightening', 'Missing']],
    [rows[0], ['outcome', '<table>'], rows[2]],
    [rows[0], ['outcome', '[LINK_1_KEY] [LINK_1_KEY]'], rows[2]],
  ]) await assert.rejects(requestSummary(content, config), e => ['structure', 'placeholders'].includes(e.category));
  const plain = source('<p>1d4 Offer 1 Receive key 2 Pay silver</p>');
  plain.sections[0].table = true;
  model = [['outcome', 'Flattened']];
  await assert.rejects(requestSummary(plain, config), { subreason: 'titleRequired' });
});

test('numeric operators and nesting are distinct, and padding cannot hide unsafe bullets', async t => {
  const content = source('<p>Test distances.</p>');
  let bullets;
  t.mock.method(globalThis, 'fetch', async () => reply([['mechanics', ...bullets]]));
  bullets = [' Range >=30, <=300 ', ' > Range <30 or >300 '];
  assert.deepEqual((await requestSummary(content, config)).sections[0].bullets, ['Range ≥30, ≤300', '> Range ＜30 or ＞300']);
  bullets = ['**bold**'];
  assert.deepEqual((await requestSummary(content, config)).sections, [{ id: 0, role: 'original', bullets: [] }]);
  for (bullets of [[' > 30 ft'], ['Parent', ' > > 30 '], ['Parent', ' > '], ['Parent', '>  two spaces'],
    ...['<script>30', 'a < b', 'a >> 2', 'A\nB', '\x00A', 'a\u007f', '\u202e30', '[[/r 1d4]]', '@UUID[Item.A]', '\tword'].map(b => [' ' + b + ' '])]) {
    await assert.rejects(requestSummary(content, config));
  }
});

test('authored table metadata preserves standalone heading joins and list grouping', async t => {
  const content = source('<h2>Offers</h2><table><tr><td>Take @UUID[Item.A]{Key}</td></tr></table>' +
    '<ol><li><p>Pay once.</p><table><tr><td>Gold</td></tr></table></li></ol><p>Leave.</p>');
  assert.deepEqual(content.sections.map(s => [s.id, s.group, s.text]), [
    [0, undefined, 'Offers Take {{0}}'], [1, 1, 'Pay once.'], [2, 1, 'Gold'], [3, undefined, 'Leave.'],
  ]);
  assert.deepEqual(transport(content).sections.map(s => s.table), [true, undefined, true, undefined]);
  t.mock.method(globalThis, 'fetch', async () => reply([['mechanics', 'Take [LINK_0_KEY]'], ['step', 'Pay once'], ['flavor'], ['mechanics', 'Leave']]));
  const result = await requestSummary(content, config);
  assert.deepEqual(result.sections.map(s => s.role), ['original', 'step', 'original', 'mechanics']);
});
