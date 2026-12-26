import { effectiveSummaryPrompt, validateSummary, SummaryPlaceholderError, SummaryStructureError, sectionContext, safeHeading, safeKind, safeRole, linkedTitle, actionChoice, hasSourceTable } from './summary.js';

const MAX_RESPONSE_BYTES = 128 * 1024;
export const REASONING_EFFORTS = ['low', 'medium', 'high', 'xhigh', 'max'];
const reasons = {
  timeout: 'Local request timed out. Check provider activity and the Request timeout setting.',
  auth: 'Provider denied access. Check the API key and model permissions.',
  http: 'Provider rejected the request. Check provider settings.',
  effort: 'Provider rejected the request and may not support the selected reasoning effort level. Try Provider default.',
  rate: 'Provider rate limit reached. Wait before trying again.',
  server: 'Provider server error. Check provider service status.',
  network: 'Fetch failed without an HTTP response. Check your connection and provider availability.',
  json: 'Provider returned malformed JSON. Check model compatibility.',
  incomplete: 'Provider reply incomplete or truncated. Check model output limits.',
  oversized: 'Provider reply exceeded the size limit. Check model settings.',
  structure: 'Invalid model output structure. Check model and prompt settings.',
  placeholders: 'Invalid model placeholders. Check model and prompt settings.',
  cancelled: 'Provider request cancelled. Check provider activity before retrying.',
  config: 'Provider setup was invalid before sending. Check provider settings.',
  changed: 'Processing permission or settings changed. Check both before retrying.',
  unexpected: 'Unexpected interruption. Check job and provider activity before retrying.',
  cache: 'Spell Library is unavailable. Check the private world compendium and unlock it before writing.',
  render: 'Summary controls do not match the spell card. Use the original rules.',
};

const details = {
  input: 'Spell input was invalid before sending. Check the original spell.',
  inputControl: 'Spell input has an invalid control slot before sending.',
  inputSection: 'Spell input has an invalid section before sending.',
  envelope: 'Malformed provider response JSON. Check endpoint compatibility.',
  encoding: 'Provider response is not valid UTF-8.',
  modelJson: 'Malformed model JSON. Check model and prompt settings.',
  choices: 'Provider response missing a completion choice. Check endpoint compatibility.',
  message: 'Provider response missing text in the completion message. Check model compatibility.',
  emptyMessage: 'Provider returned an empty completion message. Check model output settings.',
  sectionsShape: 'Model output must contain a sections array or request original rules.',
  sectionCount: 'Wrong model section count. Keep one section per source section.',
  sectionShape: 'Invalid model section fields. Each section needs an ID, role and bullets.',
  sectionId: 'Invalid model section ID. Keep the original section IDs and order.',
  sourceMismatch: 'Model output could not be matched to the original spell sections.',
  bulletList: 'Invalid model bullet list. Check the list format and bullet count.',
  bulletText: 'Invalid model bullet text or nesting. Check the summary prompt.',
  unsafe: 'Unsafe model output. Use plain text without markup.',
  emptySection: 'This role requires nonempty bullets. Keep all mechanics.',
  empty: 'Model output is empty. Check model and prompt settings.',
  responseLost: 'Provider response could not be read. Check connection and provider activity.',
  redirect: 'Unexpected provider redirect. Check endpoint settings.',
  sectionRole: 'Invalid model section role. Use an allowed role.',
  bulletLimit: 'Too many bullets across the model response (limit 256).',
  originalBullets: 'The original role requires zero bullets.',
  flavorSection: 'Flavor requires zero bullets and an untitled first paragraph without controls or list grouping, followed by rules.',
  titleRequired: 'A choice or outcome requires a source title.',
  choiceGroup: 'A grouped choice must start its own source group.',
  unexpected: reasons.unexpected,
};
const httpStatus = value => Number.isInteger(value) && value >= 100 && value <= 599 ? value : undefined;

export class ProviderError extends Error {
  constructor(category, status, retryAfter = 0, counts, subreason, context) {
    category = Object.hasOwn(reasons, category) ? category : 'structure';
    status = httpStatus(status);
    const label = Object.hasOwn(details, subreason) ? details[subreason]
      : category === 'timeout' && status === 408 ? 'Provider reported a request timeout. Check provider activity.' : reasons[category];
    let detail = '';
    if (category === 'placeholders' && counts) {
      const values = ['missing', 'duplicate', 'unexpected'].map(key => counts[key]);
      if (values.every(value => Number.isSafeInteger(value) && value >= 0)) {
        detail = values.some(Boolean) ? ` (${values[0]} missing, ${values[1]} duplicate, ${values[2]} unexpected).` : ' Placeholders in wrong section.';
      }
    }
    super(`${status ? `HTTP ${status}: ` : ''}${label}${detail}`);
    this.category = category;
    this.status = status;
    this.retryAfter = retryAfter;
    this.counts = counts;
    this.subreason = Object.hasOwn(details, subreason) ? subreason : undefined;
    this.context = cleanContext(context);
  }
  get retryable() {
    return ['timeout', 'rate', 'server', 'network', 'json', 'incomplete', 'structure', 'placeholders', 'oversized'].includes(this.category) || this.status === 408;
  }
}
export class ProviderAuthError extends ProviderError {
  constructor(status) { super('auth', status); }
}
const number = value => Number.isSafeInteger(value) && value >= 0 ? value : undefined;
const pick = (value, keys) => Object.fromEntries(keys.flatMap(key => number(value?.[key]) === undefined ? [] : [[key, value[key]]]));
const issues = ['not text', 'blank', 'malformed Unicode', 'too long', 'outer whitespace', 'whitespace, Unicode or length', 'invalid nesting', 'markup', 'control character',
  'placeholder syntax', 'Markdown', 'missing', 'duplicate', 'unexpected', 'wrong section', 'duplicate ID', 'wrong ID', 'out of order', 'angle syntax', 'executable command'];
const finishes = ['length', 'max_tokens', 'content_filter', 'tool_calls', 'function_call', 'error', 'unknown'];
const known = (table, key) => typeof key === 'string' && Object.hasOwn(table, key);
function cleanContext(context) {
  const result = pick(context, ['section', 'bullet', 'expected', 'actual', 'placeholder', 'expectedSection', 'actualSection', 'length', 'bytes', 'offset', 'inputTokens', 'outputTokens']);
  if (result.section !== undefined) {
    result.kind = safeKind(context.kind);
    result.role = safeRole(context.role);
    if (safeHeading(context.heading)) result.heading = context.heading;
  }
  if (Array.isArray(context?.missingIds)) result.missingIds = context.missingIds.slice(0, 8).filter(n => number(n) !== undefined && n < 256);
  if (['wire', 'slots', 'sections', 'bullets'].includes(context?.stage)) result.stage = context.stage;
  if (issues.includes(context?.issue)) result.issue = context.issue;
  if (finishes.includes(context?.finish)) result.finish = context.finish;
  return result;
}

// Receipts contain enums and bounded structural data only. Rebuild even on read/copy.
export function sanitizeFailure(value, extended = false) {
  if (value?.version !== 1 || !known(reasons, value.category)) return undefined;
  const result = { version: 1, category: value.category, status: httpStatus(value.status),
    observedStatus: httpStatus(value.observedStatus), elapsedMs: number(value.elapsedMs),
    subreason: known(details, value.subreason) ? value.subreason : undefined,
    counts: pick(value.counts, ['missing', 'duplicate', 'unexpected']), context: cleanContext(value.context) };
  // Bound the section sample to 16; context keeps the failed location even outside that sample.
  if (extended && Array.isArray(value.sections)) result.sections = value.sections.slice(0, 16).flatMap(row => {
    if (number(row?.section) === undefined || row.section >= 256) return [];
    return [{ section: row.section, kind: safeKind(row.kind), role: safeRole(row.role),
      ...pick(row, ['bullets', 'placeholders', 'expectedPlaceholders']) }];
  });
  return result;
}

export function failureReceipt(error, fallback = 'cache', override, extended = false) {
  const provider = error instanceof ProviderError ? error : undefined;
  return sanitizeFailure({ version: 1, ...provider, category: override ?? provider?.category ?? fallback,
    ...(override ? { status: undefined, observedStatus: provider?.observedStatus ?? provider?.status,
      subreason: undefined, counts: undefined, context: undefined, sections: undefined } : {}) }, extended);
}

export function failureReason(value) {
  const receipt = sanitizeFailure(value);
  if (!receipt) return reasons.unexpected;
  const { category, status, observedStatus, elapsedMs, counts, subreason, context: c } = receipt;
  const unidentified = category === 'placeholders' && c.placeholder === undefined && c.issue !== undefined;
  const reason = new ProviderError(category, status, 0, !unidentified && Object.values(counts).some(Boolean) ? counts : undefined, subreason);
  const fields = [];
  if (category === 'placeholders' || category === 'structure' && !['input', 'inputControl', 'inputSection', 'choices', 'unexpected'].includes(subreason)) fields.push(c.stage ? `validation (${c.stage})` : 'validation');
  if (c.section !== undefined) fields.push(`section ${c.section}${c.heading ? ` (${c.heading})` : ''} [kind ${c.kind}, role ${c.role}]`);
  const issue = unidentified && c.issue === 'unexpected' ? 'placeholder syntax' : c.issue;
  const problem = c.placeholder !== undefined
    ? `${issue ? `${issue === 'wrong section' ? 'misplaced' : issue} ` : ''}placeholder ${c.placeholder}` : issue;
  if (c.bullet !== undefined) fields.push(`bullet ${c.bullet}${problem ? `: ${problem}` : ''}`);
  else if (problem) fields.push(problem);
  if (!unidentified && (c.expectedSection !== undefined || c.actualSection !== undefined)) fields.push(`expected section ${c.expectedSection ?? 'none'}, actual section ${c.actualSection ?? 'none'}`);
  if (!unidentified && (c.expected !== undefined || c.actual !== undefined || subreason === 'sectionId')) fields.push(`expected ${c.expected ?? 'unknown'}, actual ${c.actual ?? 'invalid'}`);
  if (c.missingIds?.length) fields.push(`missing IDs: ${c.missingIds.join(', ')}`);
  if (c.length !== undefined) fields.push(`length ${c.length} chars${c.offset === undefined ? '' : `, offset ${c.offset}`}`);
  if (c.bytes !== undefined) fields.push(`${c.bytes} bytes read`);
  if (c.finish) fields.push(`finish ${c.finish}`);
  if (c.inputTokens !== undefined) fields.push(`${c.inputTokens} input tokens`);
  if (c.outputTokens !== undefined) fields.push(`${c.outputTokens} output tokens`);
  return `${observedStatus && !status ? `HTTP ${observedStatus}: ` : ''}${reason.message}${fields.length ? ` [${fields.join('; ')}]` : ''}${elapsedMs === undefined ? '' : ` (${elapsedMs} ms)`}`;
}

export function safeReason(error, fallback = 'cache', override) {
  return failureReason(failureReceipt(error, fallback, override));
}

export function failureStructure(value) {
  const receipt = sanitizeFailure(value, true);
  if (!receipt?.sections) return '';
  const rows = receipt.sections.map(({ section, kind, role, bullets, placeholders, expectedPlaceholders }) =>
    `#${section} ${kind}/${role}, bullets ${bullets ?? 'unknown'}, placeholders ${placeholders ?? 'unknown'}/${expectedPlaceholders ?? 'unknown'}`);
  return `Structure (up to 16 source sections; placeholders actual/expected) — rule ${receipt.subreason ?? receipt.context.issue ?? receipt.category}: ${rows.join('; ') || 'no sections'}`;
}

// Older checkpoints stored generated strings. Permit only the former fixed labels and numeric suffixes.
export function legacyFailureReason(value) {
  if (typeof value !== 'string' || value.length > 512) return reasons.unexpected;
  const body = value.replace(/^HTTP [1-5]\d\d: /, '').replace(/ Charge is unknown\. Retry explicitly\.$/, '').replace(/ \(\d{1,16} ms\)$/, '')
    .replace(/ \(\d{1,16} missing, \d{1,16} duplicate, \d{1,16} unexpected\)\.$| Placeholders (?:in wrong|are in the wrong) section\.$/, '');
  const labels = [...Object.values(reasons), ...Object.values(details), 'Provider reported a request timeout. Check provider activity.',
    'Invalid model placeholders. Check the model and prompt settings.',
    'Model output omitted a required rules section. Keep all mechanics.', 'Spell source changed or is unavailable.',
    'Interrupted provider request; charge is unknown. Retry explicitly.',
    'Interrupted provider request; charge unknown. Retry explicitly.', 'Interrupted provider request.',
    'Checkpoint recovery found an unfinished request. Check provider activity.'];
  return labels.includes(body) ? value : reasons.unexpected;
}
export function timeoutSeconds(value) {
  const seconds = Number(value ?? 60);
  return Number.isFinite(seconds) ? Math.min(180, Math.max(5, seconds)) : 60;
}

export function validateProviderUrl(url) {
  if (typeof url !== 'string' || !url.trim()) {
    throw new Error('Set a provider URL.');
  }
  let endpoint;
  try {
    endpoint = new URL(url);
  } catch {
    throw new Error('Enter a valid provider URL.');
  }
  const loopback = endpoint.hostname === 'localhost' || endpoint.hostname === '[::1]'
    || /^127\.\d+\.\d+\.\d+$/.test(endpoint.hostname);
  if (endpoint.protocol !== 'https:' && !(endpoint.protocol === 'http:' && loopback)) {
    throw new Error('Provider URL must use HTTPS or local loopback HTTP.');
  }
  if (endpoint.username || endpoint.password || endpoint.hash) {
    throw new Error('Provider URL must not contain credentials or a fragment.');
  }
  return endpoint.href;
}

export function validateProviderKey(key) {
  if (key != null && (typeof key !== 'string' || /[^\x20-\x7e]/.test(key))) {
    throw new Error('Enter a valid provider API key.');
  }
  return key?.trim() ?? '';
}

export function validateProviderConfig(config) {
  const url = validateProviderUrl(config?.url);
  if (typeof config.model !== 'string' || !config.model.trim()) throw new Error('Set a provider model.');
  if (config.summaryPrompt != null && typeof config.summaryPrompt !== 'string') throw new Error('Enter a valid summary prompt.');
  const { reasoningEffort = '' } = config;
  if (reasoningEffort !== '' && !REASONING_EFFORTS.includes(reasoningEffort)) throw new Error('Select a valid reasoning effort or Provider default.');
  return { url, model: config.model.trim(), key: validateProviderKey(config.key), summaryPrompt: config.summaryPrompt, reasoningEffort };
}

async function readBody(response) {
  if (!response.body) throw new ProviderError('incomplete');
  const reader = response.body.getReader();
  const decoder = new TextDecoder('utf-8', { fatal: true });
  let bytes = 0;
  const decode = (value, options) => {
    try { return decoder.decode(value, options); }
    catch { throw new ProviderError('json', undefined, 0, undefined, 'encoding', { bytes }); }
  };
  let body = '';
  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) return body + decode();
      bytes += value.byteLength;
      if (bytes > MAX_RESPONSE_BYTES) throw new ProviderError('oversized', undefined, 0, undefined, undefined, { bytes, expected: MAX_RESPONSE_BYTES });
      body += decode(value, { stream: true });
    }
  } finally {
    // Do not wait for a remote stream to acknowledge cancellation.
    void reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}

function parseJSON(text, subreason) {
  try { return JSON.parse(text); }
  catch (error) {
    const position = /\bat position (\d+)(?: \(line \d+ column \d+\))?$/.exec(error.message);
    const lineColumn = /\bat line (\d+) column (\d+) of the JSON data$/.exec(error.message);
    let offset = position ? Number(position[1]) : undefined;
    if (lineColumn) {
      const lines = text.split('\n').slice(0, Number(lineColumn[1]) - 1);
      offset = lines.reduce((n, line) => n + line.length + 1, 0) + Number(lineColumn[2]) - 1;
    }
    throw new ProviderError('json', undefined, 0, undefined, subreason, { length: text.length, offset: offset <= text.length ? offset : undefined });
  }
}

function httpError(response, reasoningEffort) {
  const { status } = response;
  if (status === 401 || status === 403) return new ProviderAuthError(status);
  if (reasoningEffort && (status === 400 || status === 422)) return new ProviderError('effort', status);
  const header = response.headers.get('Retry-After');
  const delay = header == null ? 0 : /^\d+$/.test(header) ? Number(header) * 1000 : Date.parse(header) - Date.now();
  return new ProviderError(status === 408 ? 'timeout' : status === 429 ? 'rate' : status >= 500 ? 'server' : 'http', status, Math.max(0, delay || 0));
}

// Only semantic display labels cross the provider boundary; raw matching and
// cache IDs remain internal. Brackets/braces are reserved in model output.
export function transport(content) {
  const slug = value => String(value ?? '').replace(/\b[a-zA-Z0-9]{16}\b/g, '').toUpperCase().replace(/[^A-Z0-9]+/g, '_').replace(/^_|_$/g, '').slice(0, 64);
  if (!Array.isArray(content?.context) || !Array.isArray(content.sections) || !content.sections.length) throw new ProviderError('structure', undefined, 0, undefined, 'input');
  const context = Array.from(content.context, (entry, i) => {
    if (!entry || entry.id !== `{{${i}}}` || typeof entry.type !== 'string'
      || [entry.value, entry.label].some(value => value !== undefined && typeof value !== 'string')) {
      throw new ProviderError('structure', undefined, 0, undefined, 'inputControl', { placeholder: i });
    }
    const source = content.tokens?.[i];
    const isCondition = /(?:^|\.)condition(?:s|items)(?:-srd)?\./i.test(source?.type === 'UUID' ? source.value : source?.node?.getAttribute('data-uuid') ?? '');
    const type = isCondition ? 'CONDITION' : /^(?:UUID|a)$/i.test(entry.type) ? 'LINK' : slug(entry.type) || 'CONTROL';
    const label = slug(entry.label) || (['UUID', 'Check', 'Damage', 'Template', 'Roll', 'Action glyph'].includes(entry.type) ? slug(entry.value) : '') || type;
    return { id: `[${type}_${i}_${label}]`, type: entry.type,
      ...(Object.hasOwn(entry, 'value') ? { value: entry.value } : {}), ...(Object.hasOwn(entry, 'label') ? { label: entry.label } : {}) };
  });
  const map = new Map(context.map((entry, i) => [entry.id, `{{${i}}}`]));
  const sections = Array.from(content.sections, (section, i) => {
    const { id, kind, title, text, group, ordinal } = section ?? {};
    if (id !== i || typeof kind !== 'string' || typeof title !== 'string' || typeof text !== 'string'
      || (group !== undefined && (!Number.isInteger(group) || group < 0))) {
      throw new ProviderError('structure', undefined, 0, undefined, 'inputSection', { ...sectionContext(section, null, i), expected: i, actual: id });
    }
    const encode = value => value.replace(/\{\{(\d+)\}\}/g, (_, index) => {
      const slot = Number(index);
      if (!context[slot]) throw new ProviderError('structure', undefined, 0, undefined, 'inputControl', {
        ...sectionContext(section, null, i), issue: 'missing', placeholder: slot,
      });
      return context[slot].id;
    });
    const linked = linkedTitle(section), cost = actionChoice(section);
    return { id, kind, title: linked ? encode(linked) : title, text: encode(text), ...(group === undefined ? {} : { group }),
      ...(cost ? { actionCost: encode(cost) } : {}),
      ...(hasSourceTable(section) ? { table: true } : {}), ...(Number.isSafeInteger(ordinal) ? { ordinal } : {}) };
  });
  return { sections, context, map };
}

const sourceSlots = text => [...text.matchAll(/\{\{\d+\}\}/g)].length;
const wireSlots = bullet => typeof bullet === 'string' ? [...bullet.matchAll(/\[[A-Z][A-Z_]*_\d+_[A-Z0-9_]+\]/gi)].length : 0;
function snapshotSections(sections, value) {
  return sections.slice(0, 16).map((source, section) => {
    const row = Array.isArray(value?.sections) ? value.sections[section] : undefined;
    return { section, kind: safeKind(source.kind), role: safeRole(row?.role),
      expectedPlaceholders: sourceSlots(source.text),
      ...(Array.isArray(row?.bullets) ? { bullets: row.bullets.length, placeholders: row.bullets.reduce((n, b) => n + wireSlots(b), 0) } : {}) };
  });
}

// Each independent bound must have a complete operand. Never translate a
// fragment of a tag, chained comparison or second nesting marker.
function comparison(clause, shorthand) {
  const matches = [...clause.matchAll(/[<>]=?|[≤≥＜＞=]/g)];
  if (matches.length !== 1) return clause;
  const [{ index, 0: op }] = matches;
  const left = clause.slice(0, index), right = clause.slice(index + op.length);
  if (!/^[<>]/.test(op) || (left.trim() && !/[\p{L}\d}):%] *$/u.test(left))) return clause;
  if (!left.trim() && !shorthand) return clause;
  const numeric = /^ *[+−-]?\d+(?:\.\d+)?(?=$|[ %.,;:)])/u.test(right);
  const named = /(?:\b[A-Za-z]{2,}|\d|\}\}) *$/.test(left) && /^ *[A-Za-z]{2,}\b/.test(right)
    && (op.endsWith('=') || left.endsWith(' ') && right.startsWith(' '));
  if (!numeric && !named) return clause;
  return left + ({ '<': '＜', '>': '＞', '<=': '≤', '>=': '≥' })[op] + right;
}

function normalizeBullet(text) {
  const bullet = text.replace(/^\p{Zs}+|\p{Zs}+$/gu, '');
  // A sign before a number may be mechanical. Strip at most one list
  // marker, on either side of the optional nesting prefix.
  const marker = /^(?:- (?=(?:> )?(?:[A-Za-z]|\{\{|\*\*[A-Za-z]|__[A-Za-z]))|[*•] (?=(?:> )?[\p{L}\d{_*]))/u;
  const outer = bullet.replace(marker, '');
  const prefix = outer.startsWith('> ') ? '> ' : '';
  let body = outer.slice(prefix.length);
  if (prefix && outer === bullet) body = body.replace(marker, '');
  body = body.replace(/^(\*\*|__)([A-Za-z]+(?: [A-Za-z]+)*)(?::\1|\1:)(?= \S|$)/, '$2:');
  if (!(prefix && body.startsWith('>'))) {
    let shorthand = true;
    body = body.split(/(,|;| (?:or|and) )/i).map((part, i) => {
      if (i % 2) return part;
      const normalized = comparison(part, shorthand);
      shorthand = normalized !== part && /[≤≥＜＞] *[+−-]?\d+(?:\.\d+)?(?: ft\.?| feet| %)? *$/.test(normalized);
      return normalized;
    }).join('');
  }
  return prefix + body;
}

function decodeSummary(value, map, sections) {
  const decoded = Array.isArray(value?.sections) ? { ...value, sections: value.sections.map((entry, i) => {
    if (!Array.isArray(entry?.bullets)) return entry;
    return { ...entry, bullets: entry.bullets.map((bullet, j) => {
      if (typeof bullet !== 'string') return bullet;
      const leftover = bullet.replace(/\[[^\[\]]*\]/g, token => map.has(token) ? '' : token);
      const issue = /[\p{Cc}\p{Bidi_Control}\u200b\u2028\u2029\ufeff]/u.test(bullet) ? 'control character'
        : /@[\w-]+\[|\[\[/.test(bullet) ? 'executable command' : /\]\(|`/.test(bullet) ? 'Markdown' : undefined;
      if (issue) throw new SummaryStructureError('unsafe', {
        ...sectionContext(sections[i], entry, i), stage: issue === 'control character' ? 'bullets' : 'wire', issue, bullet: j + 1,
      });
      if (/[\[\]{}]|\b[A-Z][A-Z_]*_\d+_[A-Z0-9_]+\b/i.test(leftover)) {
        const source = sections[i];
        const index = /(?:\b[A-Z][A-Z_]*_|\{\{)(\d{1,9})(?:_|\}\})/i.exec(leftover);
        // Keep the established placeholder retry category for wire-format failures.
        throw new SummaryPlaceholderError(0, 0, 1, { ...sectionContext(source, entry, i), bullet: j + 1,
          stage: 'wire', issue: 'unexpected', placeholder: index ? Number(index[1]) : undefined, actualSection: i,
          expected: source ? sourceSlots(source.text) : undefined, actual: entry.bullets.reduce((n, b) => n + wireSlots(b), 0) });
      }
      return normalizeBullet(bullet.replace(/\[[^\[\]]*\]/g, token => map.get(token)));
    }) };
  }) } : value;
  return validateSummary(decoded, sections, true);
}

// A completed validation rejection is distinct from a transport interruption.
// Only these bounded fields can enter a corrective system instruction.
export function retryPlan(error, maxDelay) {
  if (!(error instanceof ProviderError)) return;
  if (error.category === 'rate' && error.status === 429 && error.retryAfter <= maxDelay) return { delay: error.retryAfter };
  const { stage, issue } = error.context;
  if (!(error.observedStatus >= 200 && error.observedStatus < 300) || !stage) return;
  if (error.category === 'structure') {
    if (error.subreason === 'unsafe') {
      if (!['Markdown', 'angle syntax'].includes(issue)) return;
    } else if (!['sectionsShape', 'sectionCount', 'sectionShape', 'sectionId', 'sectionRole', 'bulletList', 'bulletText',
      'emptySection', 'empty', 'bulletLimit', 'originalBullets', 'flavorSection', 'titleRequired', 'choiceGroup'].includes(error.subreason)
      || issue === 'malformed Unicode') return;
  } else if (error.category !== 'placeholders' || issue === 'executable command') return;
  return { delay: 0, correction: correctionFrom(error) };
}

export function correctionFrom(error) {
  const { stage, issue, section, bullet } = cleanContext(error.context);
  return { stage, rule: known(details, error.subreason) ? error.subreason : 'placeholders', issue, section, bullet };
}

function correctionHint(correction, sections) {
  if (!correction) return '';
  // Refer to the source context by index. Never echo labels or rejected text.
  const slots = sections.map(({ id, text }) => ({ id, slots: [...text.matchAll(/\{\{(\d+)\}\}/g)].map(match => Number(match[1])) }));
  return '\n\nCorrect this validation error: ' + JSON.stringify(correctionFrom({ context: correction, subreason: correction.rule }))
    + '. Return the complete card using plain text. Keep original and flavor bullets empty. For other roles copy each indicated context ID exactly once in its source section, preserving document link order. Zero-based context indices by section: ' + JSON.stringify(slots);
}

export async function requestSummary(content, config, signal, attempt = 1, correction) {
  const started = performance.now();
  let status, failure, sentAt, diagnosticSource, modelValue, interruption = 'unexpected';
  const timeout = AbortSignal.timeout(Math.round(timeoutSeconds(config?.requestTimeout) * 1000));
  const requestSignal = signal ? AbortSignal.any([signal, timeout]) : timeout;
  try {
    requestSignal.throwIfAborted();
    let validated;
    try { validated = validateProviderConfig(config); } catch { throw new ProviderError('config'); }
    const { url, model, key, summaryPrompt, reasoningEffort } = validated;
    if (!Array.isArray(content?.sections) || !content.sections.length) throw new ProviderError('structure', undefined, 0, undefined, 'input');
    const { sections, context, map } = transport(content);
    if (config.failureDiagnostics === true) diagnosticSource = content.sections;
    const options = {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...(key ? { Authorization: `Bearer ${key}` } : {}) },
      body: JSON.stringify({
        model,
        ...(reasoningEffort ? { reasoning_effort: reasoningEffort } : {}),
        messages: [{ role: 'system', content: effectiveSummaryPrompt(summaryPrompt) + correctionHint(correction, content.sections) }, { role: 'user', content: JSON.stringify({ sections, context }) }],
        max_tokens: 8192,
        stream: false,
      }),
      signal: requestSignal,
      redirect: 'error',
      credentials: 'omit',
      cache: 'no-store',
      referrerPolicy: 'no-referrer',
    };
    config.onAttempt?.();
    sentAt = performance.now();
    interruption = undefined; // A fetch rejection has no response to inspect.
    const response = await fetch(url, options);
    interruption = 'unexpected';
    status = response.status;
    requestSignal.throwIfAborted();
    if (!response.ok || response.redirected) {
      void response.body?.cancel().catch(() => {});
      throw response.redirected ? new ProviderError('network', undefined, 0, undefined, 'redirect') : httpError(response, reasoningEffort);
    }
    interruption = 'responseLost';
    const body = await readBody(response);
    interruption = 'unexpected';
    const payload = parseJSON(body, 'envelope');
    requestSignal.throwIfAborted();
    const inputTokens = payload?.usage?.prompt_tokens, outputTokens = payload?.usage?.completion_tokens;
    if ([inputTokens, outputTokens].every(n => Number.isSafeInteger(n) && n >= 0)) {
      config.onUsage?.({ inputTokens, outputTokens });
    }
    const choice = Array.isArray(payload?.choices) ? payload.choices[0] : null;
    if (choice?.finish_reason != null && choice.finish_reason !== 'stop') {
      const finish = finishes.includes(choice.finish_reason) ? choice.finish_reason : 'unknown';
      throw new ProviderError('incomplete', undefined, 0, undefined, undefined, { finish, inputTokens, outputTokens });
    }
    if (!choice) throw new ProviderError('structure', undefined, 0, undefined, 'choices', { expected: 1, actual: 0 });
    if (typeof choice.message?.content !== 'string') throw new ProviderError('incomplete', undefined, 0, undefined, 'message');
    if (!choice.message.content.trim()) throw new ProviderError('incomplete', undefined, 0, undefined, 'emptyMessage', { length: choice.message.content.length });
    modelValue = parseJSON(choice.message.content, 'modelJson');
    try {
      return decodeSummary(modelValue, map, content.sections);
    } catch (error) {
      if (error instanceof SummaryPlaceholderError) throw new ProviderError('placeholders', undefined, 0, error.counts, undefined, { stage: 'slots', ...error.context });
      throw new ProviderError('structure', undefined, 0, undefined, error instanceof SummaryStructureError ? error.detail : 'unexpected',
        { stage: error.context?.bullet ? 'bullets' : 'sections', ...error.context });
    }
  } catch (error) {
    failure = signal?.aborted ? new ProviderError('cancelled') : timeout.aborted ? new ProviderError('timeout')
      : error instanceof ProviderError ? error : new ProviderError('network', undefined, 0, undefined, interruption);
    if (diagnosticSource && config.failureDiagnostics === true && !requestSignal.aborted) failure.sections = snapshotSections(diagnosticSource, modelValue);
    failure.observedStatus = httpStatus(status);
    if (sentAt !== undefined) failure.elapsedMs = Math.round(performance.now() - sentAt);
    throw failure;
  } finally {
    if (config?.debugLogging === true) console.debug('PF2e Chat Card Clarity', {
      category: failure?.category ?? 'success',
      status: Number.isInteger(status) && status >= 100 && status <= 599 ? status : undefined,
      attempt, elapsedMs: Math.round(performance.now() - started),
    });
  }
}
