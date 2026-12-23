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

  // FNV-1a 64-bit cache fingerprint, including prompt, raw source, model and effort.
  let hash = 0xcbf29ce484222325n;
  for (const byte of new TextEncoder().encode(JSON.stringify([effectiveSummaryPrompt(style), source, model.trim(), reasoningEffort]))) {
    hash = BigInt.asUintN(64, (hash ^ BigInt(byte)) * 0x100000001b3n);
  }
  return { hash: 's3:' + hash.toString(16).padStart(16, '0'), ...content };
}
