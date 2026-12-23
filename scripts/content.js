const BLOCK = "address, article, aside, blockquote, br, dd, div, dl, dt, figcaption, figure, footer, h1, h2, h3, h4, h5, h6, header, hr, li, main, ol, p, pre, section, table, td, th, tr, ul";
const HIDDEN = "script, style, template, noscript, [hidden], [aria-hidden='true']";
const INTERACTIVE = "a, button, input, select, textarea, label, summary, svg, math, [role='button'], [role='link'], [contenteditable]:not([contenteditable='false']), [tabindex], [data-action], [data-roll], [data-pf2-check], [data-pf2-effect-area], [data-effect-area], [data-damage-roll], [draggable='true'], .inline-roll, .content-link, .action-glyph";
const MARKER = "span.psh-highlight";

// Keep labels deterministic: never resolve UUIDs, evaluate rolls or use actor-specific DCs.
function plainEnrichers(text) {
  return text
    .replace(/@([A-Za-z]+)\[((?:[^\[\]]|\[[^\[\]]*\])*)\](?:\{([^{}]*)\})?/g, (token, type, value, label) => {
      if (label) return label;
      if (type === "UUID") {
        const name = /^Compendium\..+\.Item\.([^.]+)$/.exec(value)?.[1];
        if (name && !/^[a-zA-Z0-9]{16}$/.test(name)) return name;
      }
      // ponytail: leave unlabelled dynamic enrichers literal; skip matches that need their evaluated values.
      return token;
    })
    .replace(/\[\[(?:(?!\]\])[\s\S])*\]\]\{([^{}]+)\}/g, "$1");
}

// Flatten text without inserting spaces at inline markup boundaries. Record raw offsets
// for rendered text nodes so a match can be painted without moving any existing elements.
function textRuns(root, rendered = false) {
  let raw = "";
  const runs = [];
  function walk(node, paintable) {
    if (node.nodeType === 3) {
      if (node.data.length) {
        if (rendered) runs.push({ node, start: raw.length, end: raw.length + node.data.length, paintable });
        raw += node.data;
      }
      return;
    }
    if (node.nodeType !== 1) return;
    if (node.matches(HIDDEN)) return;
    // Match the same prose before insertion and under collapsed chat tabs.
    const block = node.matches(BLOCK);
    // A replaced element or opaque widget is not joinable prose.
    if (node.matches("img, iframe, object, canvas, video, audio, input, select, textarea, svg, math")) {
      raw += rendered ? "\0" : " ";
      return;
    }
    if (block) raw += " ";
    for (const child of node.childNodes) walk(child, paintable && !node.matches(INTERACTIVE));
    if (block) raw += " ";
  }

  // PF2e spell-description-prepend.hbs ends generated stats with this divider.
  const divider = rendered ? root.querySelector(":scope > hr.item-block-divider") : null;
  let started = !divider;
  for (const child of root.childNodes) {
    if (started) walk(child, true);
    else if (child === divider) started = true;
  }
  return { raw, runs };
}

import { summarySource, effectiveSummaryPrompt } from './summary.js';

export async function spellContent(item, summary = false, style) {
  if (item?.type !== "spell") return null;
  const source = item.system?.description?.value;
  if (typeof source !== "string" || !source.trim()) return null;
  // Template contents are inert: no executable elements are inserted into the live DOM.
  const template = document.createElement("template");
  template.innerHTML = source;
  const summaryData = summary ? summarySource(template.content) : null;
  const text = summaryData?.text ?? plainEnrichers(textRuns(template.content).raw).replace(/\s+/g, " ").trim();
  if (!text) return null;

  // FNV-1a 64-bit cache fingerprint of the raw source, including markup/enricher changes.
  // Works on non-HTTPS Foundry servers too; this is not an authentication hash.
  let hash = 0xcbf29ce484222325n;
  for (const byte of new TextEncoder().encode(summary ? JSON.stringify([effectiveSummaryPrompt(style), source]) : source)) hash = BigInt.asUintN(64, (hash ^ BigInt(byte)) * 0x100000001b3n);
  return { hash: (summary ? 's1:' : '') + hash.toString(16).padStart(16, "0"), text, ...summaryData };
}

export function validateClauses(value, text) {
  if (!Array.isArray(value) || typeof text !== "string") throw new TypeError("Expected an array of exact spell clauses");
  const clauses = new Set();
  for (const clause of value) {
    if (typeof clause !== "string" || !clause || clause !== clause.trim() || !clause.isWellFormed() || !text.includes(clause)) {
      throw new TypeError("Clause is not an exact, non-empty substring of the spell text");
    }
    clauses.add(clause);
  }
  return [...clauses];
}

export function clearHighlights(contentElement) {
  for (const span of contentElement.querySelectorAll(MARKER)) span.replaceWith(...span.childNodes);
}

export function highlightClauses(contentElement, clauses) {
  clearHighlights(contentElement);
  if (!Array.isArray(clauses) || !clauses.length || contentElement.isContentEditable || contentElement.matches(INTERACTIVE)) return;
  const { raw, runs } = textRuns(contentElement, true);
  // No Unicode regex flag: indexing must stay in UTF-16 code units, just like DOM
  // Text.splitText and String.indexOf (even for astral characters).
  const chars = [...raw.matchAll(/\s+|[^\s]/g)];
  const text = chars.map(([value]) => /^\s/.test(value) ? " " : value).join("");
  const matches = [];
  for (const clause of new Set(clauses)) {
    if (typeof clause !== "string" || !clause || clause !== clause.trim() || !clause.isWellFormed() || clause.includes("\0")) continue;
    const start = text.indexOf(clause);
    if (start < 0 || text.indexOf(clause, start + 1) !== -1) continue;
    const last = chars[start + clause.length - 1];
    matches.push([chars[start].index, last.index + last[0].length]);
  }

  // Union overlaps before splitting any nodes. Work backwards within each original text
  // node so earlier offsets remain valid even when several clauses match the same node.
  const merged = [];
  for (const range of matches.sort((a, b) => a[0] - b[0])) {
    const previous = merged.at(-1);
    if (previous && range[0] <= previous[1]) previous[1] = Math.max(previous[1], range[1]);
    else merged.push(range);
  }
  for (const { node, start, end, paintable } of runs) {
    if (!paintable) continue;
    for (const [from, to] of merged.toReversed()) {
      if (from >= end || to <= start) continue;
      const left = Math.max(from - start, 0);
      const right = Math.min(to - start, end - start);
      if (right < node.length) node.splitText(right);
      const selected = left > 0 ? node.splitText(left) : node;
      // Do not wrap whitespace-only runs or any interactive text (e.g. linked conditions).
      if (!selected.data.trim()) continue;
      const span = contentElement.ownerDocument.createElement("span");
      span.className = "psh-highlight";
      selected.before(span);
      span.append(selected);
    }
  }
}
