import { summarySource, effectiveSummaryPrompt } from './summary.js';

export async function spellContent(item, style, model = '', reasoningEffort = '') {
  if (item?.type !== 'spell') return null;
  const source = item.system?.description?.value;
  if (typeof source !== 'string' || !source.trim()) return null;
  // Template contents are inert: no executable elements inserted into live DOM.
  const template = document.createElement('template');
  template.innerHTML = source;
  const content = summarySource(template.content);
  if (!content.text) return null;

  // Match old local cache entries; never send this fingerprint to the shared service.
  const encoder = new TextEncoder();
  let legacy = 0xcbf29ce484222325n;
  for (const byte of encoder.encode(JSON.stringify([effectiveSummaryPrompt(style), source, model.trim(), reasoningEffort]))) {
    legacy = BigInt.asUintN(64, (legacy ^ BigInt(byte)) * 0x100000001b3n);
  }
  const legacyHash = 's3:' + legacy.toString(16).padStart(16, '0');
  let hash = legacyHash;
  // Insecure contexts retain local v3 compatibility; shared requires native SHA-256.
  if (globalThis.crypto?.subtle) {
    try {
      const digest = await globalThis.crypto.subtle.digest('SHA-256', encoder.encode(JSON.stringify(['spell', source])));
      hash = 's4:' + Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, '0')).join('');
    } catch { /* Native hashing unavailable; local cache only. */ }
  }
  return { hash, legacyHash, ...content };
}
