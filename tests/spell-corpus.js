// Short paraphrased and synthetic examples, not rules references. Each expectation names a DOM
// location and a mechanical distinction that must survive the round trip.
export const spells = [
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
