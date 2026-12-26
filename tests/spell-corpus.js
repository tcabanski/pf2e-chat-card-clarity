// Short paraphrased and synthetic examples, not rules references. Each expectation names a DOM
// location and a mechanical distinction that must survive the round trip.
export const glyph = cost => `<span class="action-glyph">${cost}</span>`;
const wave = `<p>${glyph(2)} <strong>(somatic, verbal)</strong> Save: @Check[reflex]{Reflex}. On failure, slide 5 feet.</p>` +
  `<p>${glyph(3)} <strong>(somatic, verbal)</strong> Use @Template[cone|distance:15]{Cone}; save: @Check[fortitude]{Fortitude}.</p>` +
  '<p><strong>Two Rounds</strong> Mark all targets until dawn.</p>';
const lantern = `<ol><li><p>${glyph('A')} <strong>(verbal)</strong> Light once.</p><p>Optional @Check[will]{Will} to dim.</p></li>` +
  `<li>${glyph('D')} <strong>(somatic, verbal)</strong> Light twice.</li><li>${glyph('T')} Light three times.</li></ol>`;
export const actionNegatives = [
  `<p>Spend ${glyph(2)} to ring.</p><p>${glyph(3)} Ring twice.</p>`,
  `<p><strong>${glyph(2)}</strong> Ring.</p><p>${glyph(3)} Ring twice.</p>`,
  `<p>${glyph(2)}</p><p>Ring.</p><p>${glyph(3)} Ring twice.</p>`,
  `<p>${glyph(2)} <strong>(verbal)</strong></p><p>${glyph(3)} Ring twice.</p>`,
  `<p>${glyph(2)} Ring.</p><p>${glyph('D')} Ring twice.</p>`,
  `<p>${glyph('R')} Ring.</p><p>${glyph(3)} Ring twice.</p>`,
  `<p><span class="action-glyph" data-action="roll">2</span> Roll.</p><p>${glyph(3)} Ring twice.</p>`,
  `<p><button class="action-glyph">2</button> Ring.</p><p>${glyph(3)} Ring twice.</p>`,
  `<p><strong>Failure</strong> ${glyph(2)} Ring.</p><p>${glyph(3)} Ring twice.</p>`,
  `<p>${glyph(2)} Ring.</p><ul><li>${glyph(3)} Ring twice.</li></ul>`,
  `<ul><li><p>Start here.</p><p>${glyph(2)} Ring.</p></li><li><p>${glyph(3)} Ring twice.</p></li></ul>`,
  `<ul><li>Start here.<ul><li>${glyph(2)} Ring.</li><li>${glyph(3)} Ring twice.</li></ul></li></ul>`,
];
export const spells = [
  ['Elemental Annihilation Wave (synthetic)', wave,
    [['choice', '[ACTION_GLYPH_0_2]', '(somatic, verbal); save: [CHECK_1_REFLEX]', '> Failure: slide 5 ft.'],
      ['choice', '[ACTION_GLYPH_2_3] (somatic, verbal); [TEMPLATE_3_CONE]; save: [CHECK_4_FORTITUDE]'],
      ['choice', 'Mark all targets until dawn']],
    [['ul ul li', 'Failure: slide 5 ft.'], ['li a', 'Cone'], ['summary', 'Two Rounds']]],
  ['Signal Lantern (synthetic)', lantern,
    [['choice', '[ACTION_GLYPH_0_A]', '(verbal); light once'], ['mechanics', 'Optional [CHECK_1_WILL] to dim'],
      ['choice', '[ACTION_GLYPH_2_D]', '(somatic, verbal); light twice'], ['choice', '[ACTION_GLYPH_3_T]', 'Light three times']],
    [['details:first-of-type li a', 'Will'], ['summary .action-glyph', 'A'], ['summary .action-glyph', 'T']]],
  ['Blur', '<p>Gain @UUID[Item.Mist]{Concealment} for one round.</p>',
    [['mechanics', ' \u2002[LINK_0_CONCEALMENT] for 1 round\u00a0 ']], [['li', 'Concealment for 1 round']]],
  ['Call Spirit', '<p>Call a spirit within 30 feet unless warded. Attempt @Check[will]{Will}.</p>' +
    '<p><b>Success</b> Remain calm.</p><p><b>Failure</b> Flee for one round.</p>',
    [['mechanics', '  Call spirit within 30 ft.  ', '  > Unless warded ', 'Save: [CHECK_0_WILL]'],
      ['outcome', 'Remain calm'], ['outcome', 'Flee 1 round']],
    [['ul ul li', 'Unless warded'], ['li a', 'Will'], ['tbody tr:first-child td', 'Remain calm'], ['tbody tr:last-child td', 'Flee 1 round']]],
  ['Far Sight', '<p>See only beyond 30 feet and below 300 feet.</p>',
    [['restriction', 'Distance > 30 ft, < 300 ft']], [['li', 'Distance ＞ 30 ft, ＜ 300 ft']]],
  ['Wish Market', '<p>Roll [[/r 1d4]]{Offer} once.</p>' +
    '<table><thead><tr><th>1d4</th><th>Offer</th></tr></thead><tbody>' +
    '<tr><td>1</td><td>Receive @UUID[Item.Key]{Key}</td></tr><tr><td>2</td><td>Pay silver</td></tr>' +
    '<tr><td>3</td><td>Attempt @Check[will]{Will}</td></tr><tr><td>4</td><td>Roll again</td></tr></tbody></table>' +
    '<p><b>Heightened (+1)</b> Add @Damage[1d6]{Fire}.</p>',
    [['mechanics', 'Once: [ROLL_0_OFFER]'], ['outcome', '1 [LINK_1_KEY], 2 silver, 3 [CHECK_2_WILL], 4 reroll'],
      ['heightening', '+[DAMAGE_3_FIRE]']],
    [['li', 'Once: Offer'], ['thead th', '1d4'], ['tbody tr:first-child a', 'Key'], ['tbody tr:nth-child(2)', 'Pay silver'],
      ['tbody tr:nth-child(3) a', 'Will'], ['tbody tr:last-child', 'Roll again'], ['li', 'Heightened (+1): +Fire']]],
  ['The Unseeing Blade Master',
    '<p>Sword masters tell of a path beyond sight.</p>' +
    '<p>If you Strike a foe you can see, the benefits end immediately. You must @UUID[Item.Atone]{Atone} before repeating the ritual.</p>' +
    '<p><b>Critical Success</b> Follow the success path or defeat a higher-level sword user in single combat.</p>' +
    '<p><b>Success</b> Use the sword against 20 foes worth XP to gain @UUID[Item.BlindFight]{Blind-Fight}.</p>' +
    '<p><b>Failure</b> The incense is wasted.</p>' +
    '<p><b>Critical Failure</b> Your sword breaks or, if you are not permanently blind, you are @UUID[Compendium.synthetic.conditionitems.Item.Blinded]{Blinded} for one month and cannot repeat the ritual that month.</p>',
    [['flavor'], ['restriction', 'Strike a visible foe: benefits end immediately. [LINK_0_ATONE] required before repeating the ritual'],
      ['outcome', 'As success OR defeat a higher-level sword user in single combat'],
      ['outcome', 'Use the sword against 20 XP-worthy foes: gain [LINK_1_BLIND_FIGHT]'],
      ['outcome', 'Incense lost'],
      ['outcome', 'Sword breaks OR, if not permanently blind, [CONDITION_2_BLINDED] for 1 month and no repeat that month']],
    [['li', 'Strike a visible foe: benefits end immediately. Atone required before repeating the ritual'], ['li a', 'Atone'],
      ['tbody tr:nth-child(1) td', 'As success OR defeat a higher-level sword user in single combat'],
      ['tbody tr:nth-child(2) td', 'Use the sword against 20 XP-worthy foes: gain Blind-Fight'], ['tbody tr:nth-child(2) a', 'Blind-Fight'],
      ['tbody tr:nth-child(3) td', 'Incense lost'],
      ['tbody tr:nth-child(4) td', 'Sword breaks OR, if not permanently blind, Blinded for 1 month and no repeat that month'], ['tbody tr:nth-child(4) a', 'Blinded']]],
  ['Footholds and Foothills',
    '<p>The ground ripples like fabric.</p><p>Pick one change in the marked area.</p>' +
    '<p><b>Add</b> Create a low ridge.</p><p><b>Remove</b> Clear loose stone.</p>' +
    '<p><b>Roughen:</b> Make the ground difficult terrain.</p><p><b>Smooth:</b> Remove difficult terrain.</p>' +
    '<p><b>Heightened (+1)</b> Extend the area by five feet.</p>',
    [['flavor'], ['restriction', 'Pick one change in the area'], ['choice', 'Raise a low ridge'], ['choice', 'Clear loose stone'],
      ['choice', 'Create difficult terrain'], ['choice', 'Remove difficult terrain'], ['heightening', 'Area +5 ft.']],
    [['.psh-summary > ul li', 'Pick one change'], ['details:nth-of-type(1) summary', 'Add'], ['details:nth-of-type(1) li', 'Raise a low ridge'],
      ['details:nth-of-type(2) li', 'Clear loose stone'], ['details:nth-of-type(3) li', 'Create difficult terrain'],
      ['details:nth-of-type(4) li', 'Remove difficult terrain'], ['.psh-summary > ul li', 'Heightened (+1): Area +5 ft.']]],
  ...['choice', 'outcome'].map(role => {
    const effects = [['Air', 'Push one foe'], ['Earth', 'Raise a dust screen'], ['Fire', 'Deal fire damage'],
      ['Metal', 'Dull one blade'], ['Water', 'Douse a flame'], ['Wood', 'Scatter thorns']];
    return [role === 'choice' ? 'Elemental Breath' : 'Sixfold Breath (random results)',
      '<p>Roll [[/r 1d6]]{Element} for the effect.</p><p>' +
        (role === 'choice' ? 'With three actions, pick a result instead.' : 'Use the same result for every target.') + '</p><ol>' +
        effects.map(([title, text]) => `<li><b>${title}</b> ${text}.</li>`).join('') +
        '</ol><p><b>Heightened (+1)</b> Add one damage die.</p>',
      [['mechanics', 'Roll [ROLL_0_ELEMENT] for the effect'], ['restriction', role === 'choice' ? '3 actions: choose instead' : 'One result for all targets'],
        ...effects.map(([, text]) => [role, text]), ['heightening', '+1 damage die']],
      [['.psh-summary > ul li', 'Roll Element'], ['.psh-summary > ul li', role === 'choice' ? '3 actions: choose instead' : 'One result for all targets'],
        ...effects.flatMap(([title, text], i) => role === 'choice'
          ? [[`details:nth-of-type(${i + 1}) summary`, `${i + 1}. ${title}`], [`details:nth-of-type(${i + 1}) li`, text]]
          : [[`tbody tr:nth-child(${i + 1}) th`, `${i + 1}. ${title}`], [`tbody tr:nth-child(${i + 1}) td`, text]]),
        ['.psh-summary > ul li', 'Heightened (+1): +1 damage die']]];
  }),
  ['Animate Rope', '<p>The rope obeys these commands.</p><ul><li><b>Coil</b> Wrap one object.</li><li><b>Climb</b> Rise ten feet.</li></ul>',
    [['mechanics', 'Issue one command'], ['choice', 'Wrap 1 object'], ['choice', 'Rise 10 ft.']], [['details summary', 'Coil'], ['details:last-child li', 'Rise 10 ft.']]],
  ['Force Barrage', '<p>Each action sends a shard that hits automatically.</p><p><strong>Heightened (+2)</strong> Each action fires one more.</p>',
    [['mechanics', 'Auto-hit: 1 shard/action'], ['heightening', '+1 shard per action']], [['li', 'Auto-hit: 1 shard/action'], ['li', 'Heightened (+2): +1 shard per action']]],
  ['Fireball', '<p>All in the burst attempt @Check[reflex]{Reflex} against @Damage[6d6[fire]]{6d6 fire}.</p>',
    [['mechanics', 'Damage: [DAMAGE_1_6D6_FIRE]', 'All in burst: [CHECK_0_REFLEX]']], [['li:first-child', 'Damage: 6d6 fire'], ['li:last-child', 'All in burst: Reflex']]],
  ['Slow', '<p>Clocks sigh.</p><p><strong>Success</strong> Slowed for one round.</p><p><strong>Failure</strong> Slowed for one minute.</p>',
    [['flavor'], ['outcome', 'Slowed 1 round'], ['outcome', 'Slowed 1 minute']], [['tr:first-child td', 'Slowed 1 round'], ['tr:last-child td', 'Slowed 1 minute']]],
  ['Heal', '<p>Touch restores 1d8 to a living creature.</p><p><b>Two actions</b> Range becomes 30 feet and add 8 healing.</p>',
    [['mechanics', 'Touch: living, heal 1d8'], ['mechanics', '30 ft., +8 healing']], [['li', 'Two actions: 30 ft., +8 healing']]],
  ['Animal Form', '<ul><li><b>Otter</b> Small with a swim speed of 40 feet.</li><li><b>Cat</b> Medium and climbs 20 feet.</li></ul>',
    [['choice', 'Small, swim 40 ft.'], ['choice', 'Medium, climb 20 ft.']], [['details:first-of-type li', 'Small, swim 40 ft.'], ['details:last-child li', 'Medium, climb 20 ft.']]],
  ['Dinosaur Form (synthetic)',
    '<p>Pick one mock form.</p><ul><li><strong>@UUID[Compendium.synthetic.forms.Item.A]{Quartz Runner}</strong><ul>' +
    '<li>Speed 35 feet.</li><li>Jab @Damage[1d4]{1d4}; <b>Arrive</b> brace.</li></ul></li>' +
    '<li><strong>@UUID[Compendium.synthetic.forms.Item.B]{Moss Glider}</strong><ul><li>Glide 20 feet.</li></ul></li></ul>',
    [['restriction', 'Pick one form'], ['choice', '[LINK_0_QUARTZ_RUNNER]'], ['mechanics', 'Speed: 35 ft.'],
      ['mechanics', 'Jab: [DAMAGE_1_1D4]'], ['phase', 'Brace', 'Hold stance'], ['choice', '[LINK_2_MOSS_GLIDER]'], ['mechanics', 'Glide: 20 ft.']],
    [['details:first-of-type summary > a', 'Quartz Runner'], ['details:first-of-type li', 'Speed: 35 ft.'],
      ['details:first-of-type li a', '1d4'], ['details:first-of-type h4', 'Arrive'], ['details:last-child summary > a', 'Moss Glider'],
      ['details:last-child li', 'Glide: 20 ft.']]],
  ['Element Embodied (synthetic)',
    '<ul><li><p><strong>@UUID[Compendium.synthetic.elements.Item.A]{Tinsel Shell}</strong> Speed 17 feet.</p>' +
    '<ul><li><p>Latch one paper cog with @Check[crafting]{Cog Test}.</p></li></ul></li>' +
    '<li><p><strong>@UUID[Compendium.synthetic.elements.Item.B]{Velvet Coil}</strong> Speed 23 feet.</p>' +
    '<ul><li><p>Flip two felt tiles with @Check[acrobatics]{Tile Test}.</p></li></ul></li></ul>' +
    '<p>Both forms end at the third chime.</p>',
    [['choice', '[LINK_0_TINSEL_SHELL]', 'Speed: 17 ft.'], ['mechanics', 'Latch one paper cog: [CHECK_1_COG_TEST]'],
      ['choice', '[LINK_2_VELVET_COIL]', 'Speed: 23 ft.'], ['mechanics', 'Flip two felt tiles: [CHECK_3_TILE_TEST]'],
      ['restriction', 'Both forms end at the third chime']],
    [['details:first-of-type > summary > a[data-uuid="Compendium.synthetic.elements.Item.A"]', 'Tinsel Shell'],
      ['details:first-of-type > summary + ul > li', 'Speed: 17 ft.'],
      ['details:first-of-type > ul + ul > li', 'Latch one paper cog: Cog Test'],
      ['details:first-of-type > ul + ul > li > a[data-pf2-check="crafting"]', 'Cog Test'],
      ['details:nth-of-type(2) > summary > a[data-uuid="Compendium.synthetic.elements.Item.B"]', 'Velvet Coil'],
      ['details:nth-of-type(2) > summary + ul > li', 'Speed: 23 ft.'],
      ['details:nth-of-type(2) > ul + ul > li', 'Flip two felt tiles: Tile Test'],
      ['details:nth-of-type(2) > ul + ul > li > a[data-pf2-check="acrobatics"]', 'Tile Test'],
      ['.psh-summary > ul > li', 'Both forms end at the third chime']]],
  ['Summon Warden of the Wild (synthetic)',
    '<ul><li><strong>@UUID[Compendium.synthetic.wardens.Actor.A]{Spool Sentinel}:</strong> Speed 31 feet. ' +
    '<strong>Arrive</strong> Pin a ribbon with @Check[thievery]{Ribbon Test}. <strong>Depart</strong> Unwind three spools.</li>' +
    '<li><strong>@UUID[Compendium.synthetic.wardens.Actor.B]{Button Keeper}:</strong> Speed 13 feet. ' +
    '<strong>Arrive</strong> Stack four buttons. <strong>Depart</strong> Ring a thimble with @Check[performance]{Thimble Test}.</li></ul>',
    [['choice', '[LINK_0_SPOOL_SENTINEL]', 'Speed: 31 ft.'], ['phase', 'Pin a ribbon: [CHECK_1_RIBBON_TEST]'],
      ['phase', 'Unwind three spools'], ['choice', '[LINK_2_BUTTON_KEEPER]', 'Speed: 13 ft.'],
      ['phase', 'Stack four buttons'], ['phase', 'Ring a thimble: [CHECK_3_THIMBLE_TEST]']],
    [['details:first-of-type > summary > a[data-uuid="Compendium.synthetic.wardens.Actor.A"]', 'Spool Sentinel'],
      ['details:first-of-type > summary', 'Spool Sentinel:'],
      ['details:first-of-type > summary + ul > li', 'Speed: 31 ft.'],
      ['details:first-of-type > h4:first-of-type', 'Arrive'],
      ['details:first-of-type > h4:first-of-type + ul > li', 'Pin a ribbon: Ribbon Test'],
      ['details:first-of-type > h4:nth-of-type(2)', 'Depart'],
      ['details:first-of-type > h4:nth-of-type(2) + ul > li', 'Unwind three spools'],
      ['details:nth-of-type(2) > summary > a[data-uuid="Compendium.synthetic.wardens.Actor.B"]', 'Button Keeper'],
      ['details:nth-of-type(2) > summary', 'Button Keeper:'],
      ['details:nth-of-type(2) > summary + ul > li', 'Speed: 13 ft.'],
      ['details:nth-of-type(2) > h4:first-of-type', 'Arrive'],
      ['details:nth-of-type(2) > h4:first-of-type + ul > li', 'Stack four buttons'],
      ['details:nth-of-type(2) > h4:nth-of-type(2)', 'Depart'],
      ['details:nth-of-type(2) > h4:nth-of-type(2) + ul > li', 'Ring a thimble: Thimble Test']]],
  ['Glass Routes',
    '<p><em><b><em>Via @UUID[Item.A]{North Gate}</em> / <i>@UUID[Item.B]{East Gate}</i>:</b></em> Move once.</p>' +
    '<p><b><a class="content-link" data-uuid="Item.C" href="#glassway">Glassway</a></b> Move twice.</p>',
    [['choice', 'Via [LINK_0_NORTH_GATE] / [LINK_1_EAST_GATE]: Move once', '> Allies only'], ['choice', '[LINK_2_GLASSWAY]', 'Move twice']],
    [['details:first-of-type summary', 'Via North Gate / East Gate:'], ['details:first-of-type li', 'Move once'],
      ['details:first-of-type ul ul li', 'Allies only'], ['details:last-child summary > a', 'Glassway'], ['details:last-child li', 'Move twice']]],
  ['Painted Lots',
    '<p>Draw one lot.</p><ol><li><strong>Mark @UUID[Item.A]{Blue Reed}</strong><ul><li>Raise one shield.</li></ul></li>' +
    '<li><strong>@UUID[Item.B]{Red Thread}</strong> Lower two shields.</li></ol>',
    [['restriction', 'Draw one lot'], ['outcome', '[LINK_0_BLUE_REED]'], ['mechanics', 'Raise 1 shield'], ['outcome', '[LINK_1_RED_THREAD] Lower 2 shields']],
    [['th[scope=row]', '1. Mark Blue Reed'], ['td', 'Raise 1 shield'], ['th[scope=row]', '2. Red Thread'], ['td', 'Lower 2 shields']]],
  ['Summon Animal', '<p>Summon one ordinary animal.</p><p><b>Heightened (3rd)</b> Its level cannot exceed 2.</p>',
    [['mechanics', '1 ordinary animal'], ['heightening', 'Max level 2']], [['li', 'Heightened (3rd): Max level 2']]],
  ['Darkness', '<p>Light is counteracted only where the two areas intersect.</p>',
    [['restriction', 'Counteract light only in overlap']], [['li', 'Counteract light only in overlap']]],
  ['Gale Gate', '<ol><li>Mark a door.</li><li>Step through it.</li><li>Erase the first mark.</li></ol>',
    [['step', 'Mark door'], ['step', 'Cross threshold'], ['step', 'Erase first mark']], [['ol > li:nth-child(2)', 'Cross threshold'], ['ol > li:last-child', 'Erase first mark']]],
  ['Lantern Host', '<ul><li><p><b>Amber</b> Warm light.</p><p><b>Kindle</b> Emit bright light.</p><p><b>Fade</b> Dim at dusk.</p></li><li><b>Ice</b> Glow blue.</li></ul>',
    [['choice', 'Warm glow'], ['phase', 'Bright light'], ['phase', 'Dim at dusk'], ['choice', 'Blue glow']], [['details h4', 'Kindle'], ['details:first-of-type li', 'Dim at dusk']]],
  ['Mirror Ward', '<p>Unlike @UUID[Item.A]{Glass}, only @UUID[Item.B]{Steel} turns this aside.</p><p>Ends at noon.</p>',
    [['original'], ['mechanics', 'Ends: noon']], [['p', 'Unlike Glass, only Steel turns this aside.'], ['li', 'Ends: noon']]],
  ['Feather Fall', '<p><b>Trigger:</b> An ally begins falling.</p><p>That ally descends slowly.</p>',
    [['trigger', 'Ally starts falling'], ['mechanics', 'Slow descent']], [['strong.psh-trigger', 'Trigger:'], ['li', 'Slow descent']]],
  ['Echo Step', '<p>Where no foot has trod, the caster may move 5 feet without triggering reactions.</p>',
    [['mixed', 'Caster may move 5 ft. into untrodden space', '> No reactions']], [['ul ul li', 'No reactions']]],
  ['Veil of Dust', '<p>Dust swirls and grants concealment until you move.</p>',
    [['mixed', 'Concealed until you move']], [['li', 'Concealed until you move']]],
  ['Gravity Well', '<p>Pull foes toward the center, never toward the caster.</p>',
    [['mechanics', 'Foes: pull to center, never caster']], [['li', 'Foes: pull to center, never caster']]],
  ['Fleet Signal', '<p>The recipient, not the sender, chooses when to run.</p>',
    [['restriction', 'Recipient alone chooses when to run']], [['li', 'Recipient alone chooses when to run']]],
  ['Stone Pact', '<p><strong>Price</strong> Give up a gem unless underground.</p>',
    [['restriction', 'Spend gem unless underground']], [['li', 'Price: Spend gem unless underground']]],
  ['Lucky Bones', '<p>Roll [[/r 1d6]]{Fate} once for all targets.</p>',
    [['mechanics', 'Once for all: [ROLL_0_FATE]']], [['li', 'Once for all: Fate'], ['a.inline-roll', 'Fate']]],
  ['Chill Cone', '<p>Freeze only foes in @Template[cone|distance:15]{Cone}.</p>',
    [['mechanics', 'Freeze foes only: [TEMPLATE_0_CONE]']], [['li', 'Freeze foes only: Cone']]],
  ['Ghost Sound', '<p>Make a noise. It cannot contain speech.</p>',
    [['mechanics', 'Create noise', '> Speech forbidden']], [['ul ul li', 'Speech forbidden']]],
  ['Recall Thread', '<p>Return to the point where you began your previous turn.</p>',
    [['mechanics', 'Return to previous turn’s starting point']], [['li', 'previous turn’s starting point']]],
  ['Brine Curse', '<p><b>Failure</b> Lose 10 feet of speed until dry.</p><p><b>Critical Failure</b> Instead become immobilized until dry.</p>',
    [['outcome', 'Speed: −10 ft. until dry'], ['outcome', 'Instead immobilized until dry']], [['tr:last-child td', 'Instead immobilized until dry']]],
  ['Blind Passage', '<p>No passage except in the absence of daylight.</p>',
    [['restriction', 'Pass only without daylight']], [['li', 'Pass only without daylight']]],
  ['Cinder Relay', '<p>The next target must be within 30 feet of the last one. No repeats.</p>',
    [['mechanics', 'Next: within 30 ft. of previous', '> No repeats']], [['li', 'Next: within 30 ft. of previous'], ['ul ul li', 'No repeats']]],
  ['Blinking Rune', '<p>Only once per turn.</p>',
    [['restriction', 'Once per turn only']], [['li', 'Once per turn only']]],
  ['Twin Moons', '<ul><li><b>Wax</b> Increase reach by 5 feet.</li><li><b>Wane</b> Reduce reach by 5 feet instead.</li></ul>',
    [['choice', 'Reach +5 ft.'], ['choice', 'Instead reach −5 ft.']], [['details:last-child li', 'Instead reach −5 ft.']]],
  ['Briar Prison', '<p>The victim may attempt @Check[fortitude]{Fortitude} at the end of each turn.</p>',
    [['mechanics', 'Optional [CHECK_0_FORTITUDE] each turn end']], [['li', 'Optional Fortitude each turn end']]],
  ['Ashen Oath', '<p>Embers remember.</p><p><b>Taboo</b> Never extinguish a hearth.</p>',
    [['flavor'], ['restriction', 'Never douse a hearth']], [['li', 'Taboo: Never douse a hearth']]],
  ['Compass Rose', '<p>North means down only if facing east.</p><p>Roll [[/r 1d4]]{Turns} for duration.</p>',
    [['original'], ['mechanics', 'Duration: [ROLL_0_TURNS]']], [['p', 'North means down only if facing east.'], ['li', 'Duration: Turns']]],
  ['Frost Brand', '<p>Mark @UUID[Item.C]{Ice} until sunrise.</p><p><b>Exception</b> Snow does not end it.</p>',
    [['original'], ['restriction', 'Snow never ends mark']], [['p a', 'Ice'], ['li', 'Exception: Snow never ends mark']]],
  ['River Clock', '<p>At dawn remove the oldest token.</p><p>At dusk replace only that token.</p>',
    [['phase', 'Dawn: remove oldest token'], ['phase', 'Dusk: replace only that token']], [['ul:last-child li', 'Dusk: replace only that token']]],
];

export function reply(rows) {
  const sections = rows.map(([role, ...bullets], id) => ({ id, role, bullets }));
  return Response.json({ choices: [{ message: { content: JSON.stringify({ sections }) } }] });
}
