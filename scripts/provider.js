import { effectiveSummaryPrompt, validateSummary, SummaryPlaceholderError } from './summary.js';

const MAX_RESPONSE_BYTES = 128 * 1024;
export const REASONING_EFFORTS = ['low', 'medium', 'high', 'xhigh', 'max'];
const reasons = {
  timeout: 'Provider timed out. Increase Request timeout or try again.',
  auth: 'Provider denied access. Check the API key and model permissions.',
  http: 'Provider rejected the request. Check provider settings.',
  effort: 'Provider rejected the request and may not support the selected reasoning effort level. Try Provider default.',
  rate: 'Provider rate limit reached. Wait before trying again.',
  server: 'Provider service failed. Try again later.',
  network: 'Provider network request failed. Check connection, URL and CORS settings.',
  json: 'Provider returned malformed JSON. Check model compatibility.',
  incomplete: 'Provider reply incomplete or truncated. Check model output limits.',
  oversized: 'Provider reply exceeded the size limit. Check model settings.',
  structure: 'Invalid model output structure. Check model and prompt settings.',
  placeholders: 'Invalid model placeholders. Check model and prompt settings.',
  cancelled: 'Provider request cancelled.',
  config: 'Check provider URL, model, reasoning effort, prompt and API key settings.',
  changed: 'Provider settings changed. Try again with current settings.',
  cache: 'Spell Library is unavailable. Check the private world compendium and unlock it before writing.',
  render: 'Summary controls do not match the spell card. Use the original rules.',
};

export class ProviderError extends Error {
  constructor(category, status, retryAfter = 0, counts) {
    category = Object.hasOwn(reasons, category) ? category : 'structure';
    status = Number.isInteger(status) && status >= 100 && status <= 599 ? status : undefined;
    let detail = '';
    if (category === 'placeholders' && counts) {
      const values = ['missing', 'duplicate', 'unexpected'].map(key => counts[key]);
      if (values.every(value => Number.isSafeInteger(value) && value >= 0)) {
        detail = values.some(Boolean) ? ` (${values[0]} missing, ${values[1]} duplicate, ${values[2]} unexpected).` : ' Placeholders in wrong section.';
      }
    }
    super(`${status ? `HTTP ${status}: ` : ''}${reasons[category]}${detail}`);
    this.category = category;
    this.status = status;
    this.retryAfter = retryAfter;
    this.counts = counts;
  }
  get retryable() {
    return ['timeout', 'rate', 'server', 'network', 'json', 'incomplete', 'structure', 'placeholders', 'oversized'].includes(this.category) || this.status === 408;
  }
}
export class ProviderAuthError extends ProviderError {
  constructor(status) { super('auth', status); }
}
export const safeReason = (error, fallback = 'cache') => error instanceof ProviderError
  ? new ProviderError(error.category, error.status, 0, error.counts).message : new ProviderError(fallback).message;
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
  const decode = (value, options) => {
    try { return decoder.decode(value, options); } catch { throw new ProviderError('json'); }
  };
  let bytes = 0;
  let body = '';
  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) return body + decode();
      bytes += value.byteLength;
      if (bytes > MAX_RESPONSE_BYTES) throw new ProviderError('oversized');
      body += decode(value, { stream: true });
    }
  } finally {
    // Do not wait for a remote stream to acknowledge cancellation.
    void reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}

function parseJSON(text) {
  try { return JSON.parse(text); } catch { throw new ProviderError('json'); }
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
  if (!Array.isArray(content?.context) || !Array.isArray(content.sections) || !content.sections.length) throw new ProviderError('structure');
  const context = Array.from(content.context, (entry, i) => {
    if (!entry || entry.id !== `{{${i}}}` || typeof entry.type !== 'string'
      || [entry.value, entry.label].some(value => value !== undefined && typeof value !== 'string')) throw new ProviderError('structure');
    const source = content.tokens?.[i];
    const isCondition = /(?:^|\.)condition(?:s|items)(?:-srd)?\./i.test(source?.type === 'UUID' ? source.value : source?.node?.getAttribute('data-uuid') ?? '');
    const type = isCondition ? 'CONDITION' : /^(?:UUID|a)$/i.test(entry.type) ? 'LINK' : slug(entry.type) || 'CONTROL';
    const label = slug(entry.label) || (['UUID', 'Check', 'Damage', 'Template', 'Roll', 'Action glyph'].includes(entry.type) ? slug(entry.value) : '') || type;
    return { id: `[${type}_${i}_${label}]`, type: entry.type,
      ...(Object.hasOwn(entry, 'value') ? { value: entry.value } : {}), ...(Object.hasOwn(entry, 'label') ? { label: entry.label } : {}) };
  });
  const map = new Map(context.map((entry, i) => [entry.id, `{{${i}}}`]));
  const encode = text => text.replace(/\{\{(\d+)\}\}/g, (_, i) => {
    if (!context[Number(i)]) throw new ProviderError('structure');
    return context[Number(i)].id;
  });
  const sections = Array.from(content.sections, (section, i) => {
    const { id, kind, title, text, group } = section ?? {};
    if (id !== i || typeof kind !== 'string' || typeof title !== 'string' || typeof text !== 'string'
      || (group !== undefined && (!Number.isInteger(group) || group < 0))) throw new ProviderError('structure');
    return { id, kind, title, text: encode(text), ...(group === undefined ? {} : { group }) };
  });
  return { sections, context, map };
}

function decodeSummary(value, map, sections) {
  if (Array.isArray(value?.sections)) for (const section of value.sections) {
    if (!Array.isArray(section?.bullets)) continue;
    section.bullets = section.bullets.map(bullet => {
      if (typeof bullet !== 'string') return bullet;
      if (/@[\w-]+\[|\]\(/.test(bullet)) throw new SummaryPlaceholderError(0, 0, 1);
      const leftover = bullet.replace(/\[[^\[\]]*\]/g, token => map.has(token) ? '' : token);
      if (/[\[\]{}]|\b[A-Z][A-Z_]*_\d+_[A-Z0-9_]+\b/i.test(leftover)) throw new SummaryPlaceholderError(0, 0, 1);
      return bullet.replace(/\[[^\[\]]*\]/g, token => map.get(token));
    });
  }
  return validateSummary(value, sections);
}

export async function requestSummary(content, config, signal, attempt = 1, correctPlaceholders = false) {
  const started = performance.now();
  let status, failure;
  const timeout = AbortSignal.timeout(Math.round(timeoutSeconds(config?.requestTimeout) * 1000));
  const requestSignal = signal ? AbortSignal.any([signal, timeout]) : timeout;
  try {
    requestSignal.throwIfAborted();
    let validated;
    try { validated = validateProviderConfig(config); } catch { throw new ProviderError('config'); }
    const { url, model, key, summaryPrompt, reasoningEffort } = validated;
    if (!Array.isArray(content?.sections) || !content.sections.length) throw new ProviderError('structure');
    const { sections, context, map } = transport(content);
    const correction = correctPlaceholders ? '\n\nCorrect placeholder mistakes. Return every expected token exactly once in its source section (none where empty): ' + JSON.stringify(content.sections.map(({ id, text }) => ({ id, tokens: [...text.matchAll(/\{\{(\d+)\}\}/g)].map(match => context[Number(match[1])].id) }))) : '';
    const response = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...(key ? { Authorization: `Bearer ${key}` } : {}) },
      body: JSON.stringify({
        model,
        ...(reasoningEffort ? { reasoning_effort: reasoningEffort } : {}),
        messages: [{ role: 'system', content: effectiveSummaryPrompt(summaryPrompt) + correction }, { role: 'user', content: JSON.stringify({ sections, context }) }],
        max_tokens: 8192,
        stream: false,
      }),
      signal: requestSignal,
      redirect: 'error',
      credentials: 'omit',
      cache: 'no-store',
      referrerPolicy: 'no-referrer',
    });
    status = response.status;
    requestSignal.throwIfAborted();
    if (!response.ok || response.redirected) {
      void response.body?.cancel().catch(() => {});
      throw response.redirected ? new ProviderError('network') : httpError(response, reasoningEffort);
    }
    const payload = parseJSON(await readBody(response));
    requestSignal.throwIfAborted();
    const inputTokens = payload?.usage?.prompt_tokens, outputTokens = payload?.usage?.completion_tokens;
    if ([inputTokens, outputTokens].every(n => Number.isSafeInteger(n) && n >= 0)) {
      config.onUsage?.({ inputTokens, outputTokens });
    }
    const choice = Array.isArray(payload?.choices) ? payload.choices[0] : null;
    if (choice?.finish_reason != null && choice.finish_reason !== 'stop') throw new ProviderError('incomplete');
    if (!choice) throw new ProviderError('structure');
    if (typeof choice.message?.content !== 'string' || !choice.message.content.trim()) throw new ProviderError('incomplete');
    const value = parseJSON(choice.message.content);
    try {
      return decodeSummary(value, map, content.sections);
    } catch (error) {
      if (error instanceof SummaryPlaceholderError) throw new ProviderError('placeholders', undefined, 0, error.counts);
      throw new ProviderError('structure');
    }
  } catch (error) {
    failure = signal?.aborted ? new ProviderError('cancelled') : timeout.aborted ? new ProviderError('timeout')
      : error instanceof ProviderError ? error : new ProviderError('network');
    throw failure;
  } finally {
    if (config?.debugLogging === true) console.debug('PF2e Chat Card Clarity', {
      category: failure?.category ?? 'success',
      status: Number.isInteger(status) && status >= 100 && status <= 599 ? status : undefined,
      attempt, elapsedMs: Math.round(performance.now() - started),
    });
  }
}
