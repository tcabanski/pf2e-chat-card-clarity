import { summarySource } from './summary.js';

export function isRitual(item) {
  const ritual = item?.system?.ritual;
  return item?.isRitual === true || (ritual !== null && typeof ritual === 'object' && !Array.isArray(ritual));
}

export const isEligibleSpell = item => item?.type === 'spell' && !isRitual(item);

export async function spellContent(item) {
  if (!isEligibleSpell(item)) return null;
  const source = item.system?.description?.value;
  if (typeof source !== 'string' || !source.trim()) return null;
  // Template contents are inert: no executable elements inserted into live DOM.
  const template = document.createElement('template');
  template.innerHTML = source;
  const content = summarySource(template.content);
  if (!content.text) return null;
  return { hash: await rawDescriptionHash(source), ...content };
}

export async function rawDescriptionHash(source) {
  if (!globalThis.crypto?.subtle) throw new Error('Spell Library requires HTTPS or HTTP on loopback for description hashing.');
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(JSON.stringify(['spell', source])));
  return 's4:' + Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, '0')).join('');
}
