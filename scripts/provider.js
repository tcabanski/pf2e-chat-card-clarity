import { effectiveSummaryPrompt, validateSummary, SummaryPlaceholderError } from './summary.js';
import { validateClauses } from './content.js';

const MAX_RESPONSE_BYTES = 128 * 1024;
const reasons = {
  timeout: 'Provider timed out. Increase Request timeout or try again.',
  auth: 'Provider denied access. Check the API key and model permissions.',
  http: 'Provider rejected the request. Check provider settings.',
  rate: 'Provider rate limit reached. Wait before trying again.',
  server: 'Provider service failed. Try again later.',
  network: 'Provider network request failed. Check connection, URL and CORS settings.',
  json: 'Provider returned malformed JSON. Check model compatibility.',
  incomplete: 'Provider reply incomplete or truncated. Check model output limits.',
  oversized: 'Provider reply exceeded the size limit. Check model settings.',
  structure: 'Invalid model output structure. Check model and prompt settings.',
  placeholders: 'Invalid model placeholders. Check model and prompt settings.',
  cancelled: 'Provider request cancelled.',
  config: 'Check provider URL, model, prompt and API key settings.',
  changed: 'Provider settings changed. Try again with current settings.',
  cache: 'Spell cache unavailable. Check browser storage permissions.',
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
        detail = values.some(Boolean) ? ` (${values[0]} missing, ${values[1]} duplicate, ${values[2]} unexpected).` : ' Placeholders reordered.';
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
  if (typeof config.prompt !== 'string' || !config.prompt.trim()) throw new Error('Set an extraction prompt.');
  return { url, model: config.model.trim(), key: validateProviderKey(config.key), prompt: config.prompt };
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

function httpError(response) {
  const { status } = response;
  if (status === 401 || status === 403) return new ProviderAuthError(status);
  const header = response.headers.get('Retry-After');
  const delay = header == null ? 0 : /^\d+$/.test(header) ? Number(header) * 1000 : Date.parse(header) - Date.now();
  return new ProviderError(status === 408 ? 'timeout' : status === 429 ? 'rate' : status >= 500 ? 'server' : 'http', status, Math.max(0, delay || 0));
}

export async function requestClauses(text, config, signal, summary, attempt = 1) {
  const started = performance.now();
  let status, failure;
  const timeout = AbortSignal.timeout(Math.round(timeoutSeconds(config?.requestTimeout) * 1000));
  const requestSignal = signal ? AbortSignal.any([signal, timeout]) : timeout;
  try {
    requestSignal.throwIfAborted();
    let validated;
    try { validated = validateProviderConfig(config); } catch { throw new ProviderError('config'); }
    const { url, model, key, prompt } = validated;
    if (typeof text !== 'string') throw new ProviderError('structure');
    const response = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...(key ? { Authorization: `Bearer ${key}` } : {}) },
      body: JSON.stringify({
        model,
        messages: [{ role: 'system', content: summary ? effectiveSummaryPrompt(prompt) : prompt }, { role: 'user', content: summary ? JSON.stringify({ description: text, context: summary.context }) : text }],
        max_tokens: summary ? 8192 : 4096,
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
      throw response.redirected ? new ProviderError('network') : httpError(response);
    }
    const payload = parseJSON(await readBody(response));
    requestSignal.throwIfAborted();
    const choice = Array.isArray(payload?.choices) ? payload.choices[0] : null;
    if (choice?.finish_reason != null && choice.finish_reason !== 'stop') throw new ProviderError('incomplete');
    if (!choice) throw new ProviderError('structure');
    if (typeof choice.message?.content !== 'string' || !choice.message.content.trim()) throw new ProviderError('incomplete');
    const value = parseJSON(choice.message.content);
    try {
      return (summary ? validateSummary : validateClauses)(value, text);
    } catch (error) {
      if (error instanceof SummaryPlaceholderError) throw new ProviderError('placeholders', undefined, 0, error.counts);
      throw new ProviderError('structure');
    }
  } catch (error) {
    failure = signal?.aborted ? new ProviderError('cancelled') : timeout.aborted ? new ProviderError('timeout')
      : error instanceof ProviderError ? error : new ProviderError('network');
    throw failure;
  } finally {
    if (config?.debugLogging === true) console.debug('Spell Highlighter', {
      category: failure?.category ?? 'success',
      status: Number.isInteger(status) && status >= 100 && status <= 599 ? status : undefined,
      attempt, elapsedMs: Math.round(performance.now() - started),
    });
  }
}
