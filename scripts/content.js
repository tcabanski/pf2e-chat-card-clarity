import { summarySource } from './summary.js';

export async function spellContent(item) {
  if (item?.type !== 'spell') return null;
  const source = item.system?.description?.value;
  if (typeof source !== 'string' || !source.trim()) return null;
  // Template contents are inert: no executable elements inserted into live DOM.
  const template = document.createElement('template');
  template.innerHTML = source;
  const content = summarySource(template.content);
  if (!content.text) return null;
  if (!globalThis.crypto?.subtle) throw new Error('Spell Library requires HTTPS or HTTP on loopback for description hashing.');
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(JSON.stringify(['spell', source])));
  return { hash: 's4:' + Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, '0')).join(''), ...content };
}
