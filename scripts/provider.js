import { effectiveSummaryPrompt, validateSummary } from './summary.js';
import { validateClauses } from './content.js';

const TIMEOUT_MS = 30_000;
const MAX_RESPONSE_BYTES = 128 * 1024;

export class ProviderAuthError extends Error {
  constructor() { super('Provider denied access. Check the API key and model permissions.'); }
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
  if (!response.body) throw new Error('Missing response body.');
  const reader = response.body.getReader();
  const decoder = new TextDecoder('utf-8', { fatal: true });
  let bytes = 0;
  let body = '';
  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) return body + decoder.decode();
      bytes += value.byteLength;
      if (bytes > MAX_RESPONSE_BYTES) throw new Error('Response limit exceeded.');
      body += decoder.decode(value, { stream: true });
    }
  } finally {
    // Do not wait for a remote stream to acknowledge cancellation.
    void reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}

export async function requestClauses(text, config, signal, summary) {
  const { url, model, key, prompt } = validateProviderConfig(config);
  if (typeof text !== 'string') throw new Error('Invalid spell narrative.');
  const timeout = AbortSignal.timeout(TIMEOUT_MS);
  const requestSignal = signal ? AbortSignal.any([signal, timeout]) : timeout;
  const fail = message => {
    if (signal?.aborted) return new Error('Provider request cancelled.');
    if (timeout.aborted) return new Error('Provider request timed out.');
    return new Error(message);
  };
  let response;
  try {
    requestSignal.throwIfAborted();
    response = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...(key ? { Authorization: `Bearer ${key}` } : {}) },
      body: JSON.stringify({
        model,
        messages: [{ role: 'system', content: summary ? effectiveSummaryPrompt(prompt) : prompt }, { role: 'user', content: summary ? JSON.stringify({ description: text, context: summary.context }) : text }],
        max_tokens: 4096,
        stream: false,
      }),
      signal: requestSignal,
      redirect: 'error',
      credentials: 'omit',
      cache: 'no-store',
      referrerPolicy: 'no-referrer',
    });
    requestSignal.throwIfAborted();
    if (!response.ok || response.redirected) {
      void response.body?.cancel().catch(() => {});
      throw new Error('Unsuccessful response.');
    }
  } catch {
    if (!requestSignal.aborted && (response?.status === 401 || response?.status === 403)) throw new ProviderAuthError();
    throw fail('Provider request failed. Check the URL, credentials, and CORS settings.');
  }
  try {
    const payload = JSON.parse(await readBody(response));
    requestSignal.throwIfAborted();
    const choice = Array.isArray(payload?.choices) ? payload.choices[0] : null;
    if (choice?.finish_reason != null && choice.finish_reason !== 'stop') throw new Error('Incomplete response.');
    if (typeof choice?.message?.content !== 'string') throw new Error('Missing response content.');
    const clauses = (summary ? validateSummary : validateClauses)(JSON.parse(choice.message.content), text);
    if (!Array.isArray(clauses)) throw new Error('Invalid clauses.');
    return clauses;
  } catch {
    throw fail('Provider returned an invalid or oversized response.');
  }
}
