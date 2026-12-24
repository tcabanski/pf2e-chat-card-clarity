import { ID, summaryPromptOverride, hasProviderKey, saveProviderKey, testProviderConnection } from './runtime.js';
import { DEFAULT_SUMMARY_PROMPT } from './summary.js';
import { REASONING_EFFORTS, safeReason, validateProviderKey, validateProviderUrl } from './provider.js';
import { hasToken, service, shared, scheduleSharedSync } from './remote.js';

const { ApplicationV2, HandlebarsApplicationMixin } = foundry.applications.api;
const setting = key => game.settings.get(ID, key);
export const effortChoices = Object.fromEntries([['', 'Provider default'], ...REASONING_EFFORTS.map((value, i) => [value, ['Low', 'Medium', 'High', 'Extra High', 'Maximum'][i]])]);
export const budgets = [
  ['rpm', 'Requests per minute', 1], ['maxTokens', 'Maximum tokens per job', 1],
  ['maxCost', 'Maximum USD per job', 'any'], ['inputPrice', 'Input USD per million tokens', 'any'],
  ['outputPrice', 'Output USD per million tokens', 'any'], ['maxMinutes', 'Maximum minutes per job', 'any']
];
const providerFields = [
  { key: 'providerUrl', label: 'Chat completions URL', type: 'text', hint: 'Use the full chat/completions URL. HTTPS or HTTP on loopback only.' },
  { key: 'model', label: 'Provider model', type: 'text', hint: 'Leave blank to use the cache without AI requests.' },
  { key: 'reasoningEffort', label: 'Reasoning effort', choices: Object.entries(effortChoices).map(([value, label]) => ({ value, label })), hint: 'Higher effort may increase latency and cost. Use Provider default if the model rejects an explicit level.' }
];
const sharedUrlField = { ...providerFields[0], hint: 'Use the full chat/completions URL on an origin allowed by the server. HTTP is unencrypted; use it only on a trusted network.' };

function validateSharedProviderUrl(value) {
  if (!/^https?:\/\//i.test(value)) throw new Error('Shared provider URL must use HTTP or HTTPS.');
  const authority = value.slice(value.indexOf('://') + 3).split(/[/?#]/, 1)[0];
  if (authority.includes('@') || value.includes('#')) throw new Error('Provider URL must not contain credentials or a fragment.');
  try {
    if (!authority || /[\s\\%]/.test(authority) || !new URL(value).hostname) throw new Error();
  } catch {
    throw new Error('Enter a valid provider URL.');
  }
}

const limitFields = [
  { key: 'requestTimeout', label: 'Request timeout (seconds)', type: 'number', min: 5, max: 180, step: 1 },
  { key: 'retryOnce', label: 'Retry new spell requests once', type: 'checkbox', hint: 'Retries can incur extra charges.' },
  { key: 'concurrency', label: 'Concurrent requests', type: 'number', min: 1, step: 1 },
  ...budgets.map(([key, label, step]) => ({ key, label, type: 'number', min: 0, step, max: step === 'any' ? 1e12 : Number.MAX_SAFE_INTEGER,
    hint: key.endsWith('Price') ? 'Zero means no price configured, not necessarily free.' : 'Zero disables this limit.' }))
];
const serverFields = [['summaryPrompt', 'string'], ...[...providerFields, ...limitFields].map(({ key, type }) => [key, type === 'number' ? 'number' : type === 'checkbox' ? 'boolean' : 'string'])];
function project(data) {
  const result = {};
  for (const [key, type] of serverFields) {
    if (typeof data[key] !== type || type === 'number' && !Number.isFinite(data[key])) throw new Error();
    result[key] = data[key];
  }
  return result;
}

let location = new AbortController();
export function invalidateConfigLocation() {
  location.abort();
  location = new AbortController();
}
const identity = () => JSON.stringify([game.world?.id, game.user?.id, setting('backend'), setting('serviceUrl')]);
const gm = () => game.user?.isGM === true && Boolean(game.user.id && game.world?.id);
const stale = 'Settings or access changed. Close and reopen this window.';
const guidance = 'Check the server URL and token in Open Spell Cache, then reopen this window. If it still cannot connect, check server availability and browser Local network access.';
const readOnly = 'Use-only token: settings are read-only. Add an admin token in Open Spell Cache to edit or test.';
let saving = false;

class AIConfig extends HandlebarsApplicationMixin(ApplicationV2) {
  static DEFAULT_OPTIONS = { classes: ['psh-ai-config'], window: { resizable: true }, position: { width: 560, height: 'auto' } };
  static PARTS = { content: { template: `modules/${ID}/templates/ai-config.hbs` } };
  #form;
  #render;

  async _prepareContext() {
    const provider = this.constructor.provider === true;
    const remote = shared();
    return { allowed: gm(), provider, remote, id: this.id,
      fields: provider ? (remote ? [sharedUrlField, ...providerFields.slice(1)] : providerFields)
        : limitFields.map(field => field.key === 'concurrency' ? { ...field, max: remote ? 32 : 4 } : field),
      saveLabel: provider ? 'Save provider' : 'Save limits' };
  }

  async _preClose(options) {
    this.#render?.abort();
    this.#form = undefined;
    await super._preClose(options);
  }

  async _onRender(context, options) {
    await super._onRender(context, options);
    const form = this.element.querySelector('[data-ai-config]');
    if (form === this.#form) return;
    this.#render?.abort();
    this.#form = form;
    if (!form) return;
    const controller = this.#render = new AbortController();
    const signal = AbortSignal.any([controller.signal, location.signal]);
    const scope = identity(), remote = form.dataset.location === 'shared', provider = this.constructor.provider === true;
    const current = () => !signal.aborted && form.isConnected && gm() && remote === shared() && identity() === scope;
    const find = key => form.querySelector(`[data-config="${key}"]`);
    const fields = Object.fromEntries([...form.querySelectorAll('[data-field]')].map(control => [control.dataset.field, control]));
    const editor = find('fields'), scopeText = find('scope'), status = find('status'), save = find('save'), test = find('test');
    const key = find('key'), clear = find('clear'), keyStatus = find('key-status');
    const prompt = fields.summaryPromptOverride, toggle = find('override'), reset = find('reset'), promptStatus = find('prompt-status');
    const storedPrompt = remote ? 'summaryPrompt' : 'summaryPromptOverride';
    const keys = Object.keys(fields).map(name => name === 'summaryPromptOverride' ? storedPrompt : name);
    let admin = !remote, busy = false, testing = false, revision = 0, baseline, hasKey = false;
    let previousUrl = '', draft = '', pendingRestore = false;
    const listen = (node, event, handler) => node?.addEventListener(event, handler, { signal: controller.signal });
    const text = (node, message) => { if (node && node.textContent !== message) node.textContent = message; };
    text(scopeText, remote ? 'Shared server (affects all connected campaigns)' : 'This browser');

    const updatePrompt = () => {
      if (!prompt) return;
      reset.disabled = !toggle.checked;
      prompt.readOnly = !toggle.checked;
      const blank = toggle.checked && !prompt.value.trim();
      prompt.setCustomValidity(blank ? 'Enter a summary prompt or reset to default.' : '');
      if (blank) prompt.setAttribute('aria-invalid', 'true');
      else prompt.removeAttribute('aria-invalid');
      text(promptStatus, blank ? prompt.validationMessage : toggle.checked ? 'Once saved, this prompt stays fixed across updates.'
        : pendingRestore ? 'Save to follow defaults. Recheck before saving to restore your draft.' : 'Follows module defaults across updates.');
    };
    const refresh = () => {
      const active = current();
      editor.disabled = !active || !admin || busy;
      save.disabled = editor.disabled || testing;
      if (!provider) return;
      test.disabled = save.disabled;
      if (!active) key.value = '';
      key.disabled = clear.checked;
    };
    const updateKey = (discarded = false) => {
      if (!provider || !current()) return;
      let message;
      if (remote) message = hasKey && previousUrl === baseline?.providerUrl ? 'A key is saved on the server for this URL.' : 'No saved key for this URL.';
      else {
        try { message = hasProviderKey(previousUrl.trim()) ? 'Saved API key for this URL.' : 'No saved API key for this URL.'; }
        catch { message = 'Browser API key storage unavailable. Check browser storage permissions.'; }
      }
      text(keyStatus, message + (discarded ? ' Unsaved key cleared; enter it again for this URL.' : ''));
    };
    const changedUrl = () => {
      if (!provider || previousUrl === fields.providerUrl.value) return;
      const discarded = Boolean(key.value);
      previousUrl = fields.providerUrl.value;
      key.value = '';
      clear.checked = false;
      updateKey(discarded);
    };
    const snapshot = data => Object.fromEntries(keys.map(name => [name, data[name]]));
    const matches = data => keys.every(name => data[name] === baseline[name]);
    const local = () => Object.fromEntries(keys.map(name => [name, setting(name)]));
    const populate = data => {
      baseline = snapshot(data);
      for (const [name, control] of Object.entries(fields)) {
        if (control === prompt) continue;
        if (control.type === 'checkbox') control.checked = Boolean(data[name]);
        else control.value = data[name] ?? '';
      }
      if (!provider) return;
      const initial = remote ? data.summaryPrompt : summaryPromptOverride();
      toggle.checked = Boolean(initial);
      prompt.value = draft = initial || DEFAULT_SUMMARY_PROMPT;
      pendingRestore = false;
      previousUrl = fields.providerUrl.value;
      key.value = '';
      clear.checked = false;
      updatePrompt();
      updateKey();
    };
    const obsolete = () => { text(status, stale); refresh(); };
    const togglePrompt = () => {
      if (!current() || !admin || busy) return;
      if (!toggle.checked && !prompt.readOnly) { draft = prompt.value; pendingRestore = true; }
      prompt.value = toggle.checked ? draft : DEFAULT_SUMMARY_PROMPT;
      updatePrompt();
    };
    listen(toggle, 'change', togglePrompt);
    listen(reset, 'click', () => { toggle.checked = false; togglePrompt(); toggle.focus(); });
    listen(clear, 'change', () => { if (clear.checked) key.value = ''; refresh(); });
    const edit = event => {
      if (!current()) return obsolete();
      if (event.target === fields.providerUrl) { changedUrl(); refresh(); }
      if (event.target === prompt) updatePrompt();
      if (event.target === key || event.target === clear || ['providerUrl', 'model', 'reasoningEffort'].some(name => event.target === fields[name])) revision++;
      if (status.textContent.startsWith('Saved ')) text(status, '');
    };
    const testValues = () => [fields.providerUrl.value.trim(), fields.model.value, key.value, clear.checked, setting('requestTimeout'), fields.reasoningEffort.value];
    listen(form, 'input', edit);
    listen(form, 'change', edit);
    listen(form, 'reset', event => {
      event.preventDefault();
      if (current() && admin && !busy && baseline) { revision++; populate(baseline); refresh(); }
    });
    listen(test, 'click', async () => {
      if (!current()) return obsolete();
      if (!admin || busy || testing) return;
      changedUrl();
      const started = revision;
      const values = remote ? undefined : testValues();
      testing = true;
      refresh();
      text(status, 'Testing connection…');
      let message;
      try {
        if (remote) await service('/v1/test', { method: 'POST', body: {}, signal });
        else await testProviderConnection(...values);
        message = remote ? 'Saved server provider responded successfully.' : 'Connection successful. Provider returned a valid response.';
      } catch (error) {
        message = remote ? `Could not test the saved provider. ${guidance}`
          : `${safeReason(error, 'config')}${error?.category === 'network' ? ' Check browser Local network access.' : ''}`;
      } finally {
        testing = false;
        if (!current()) obsolete();
        else {
          text(status, !remote && (revision !== started || testValues().some((value, index) => value !== values[index])) ? 'Settings changed during test. Test again.' : message);
          refresh();
        }
      }
    });
    listen(form, 'submit', async event => {
      event.preventDefault();
      if (!current()) return obsolete();
      if (!admin || busy || testing || !baseline) return;
      changedUrl();
      updatePrompt();
      if (!form.reportValidity()) { text(status, 'Correct the invalid setting before saving.'); return; }
      const values = {};
      for (const [name, control] of Object.entries(fields)) {
        if (control === prompt) values[storedPrompt] = !toggle.checked ? '' : remote ? prompt.value : JSON.stringify(prompt.value);
        else values[name] = control.type === 'number' ? control.valueAsNumber : control.type === 'checkbox' ? control.checked : control.value.trim();
      }
      let newKey, clearKey;
      if (provider) {
        try {
          clearKey = clear.checked;
          newKey = clearKey ? '' : validateProviderKey(key.value);
          if (values.providerUrl || newKey) (remote ? validateSharedProviderUrl : validateProviderUrl)(values.providerUrl);
          if (!Object.hasOwn(effortChoices, values.reasoningEffort)) throw new Error('Select a valid reasoning effort.');
          if (/\p{Cc}/u.test(values.model) || new TextEncoder().encode(values.model).length > 512) throw new Error('Enter a model identifier of at most 512 bytes, without control characters.');
          if (remote && (newKey.length > 8192 || new TextEncoder().encode(values.summaryPrompt).length > 65536)) throw new Error('The API key or summary prompt is too long.');
          if (!remote) hasProviderKey(values.providerUrl); // Check storage before writing settings.
        } catch (error) { text(status, error.message); return; }
      }
      if (saving) { text(status, 'Another settings save is in progress. Try again when it finishes.'); return; }
      saving = busy = true;
      refresh();
      text(status, 'Saving settings…');
      const commit = async () => {
        if (!current()) return obsolete();
        if (remote) {
          const data = await service('/v1/settings', { signal });
          if (!current()) return obsolete();
          if (data.admin !== true) { admin = false; if (key) key.value = ''; text(status, readOnly); return; }
          const fresh = project(data);
          if (!matches(fresh)) { admin = false; return obsolete(); }
          // Without conditional PUT, another browser can still write between this read and the save.
          const body = { ...fresh, ...values, ...(newKey ? { key: newKey } : {}), ...(clearKey ? { clearKey: true } : {}) };
          const saved = await service('/v1/settings', { method: 'PUT', body, signal });
          if (!current()) return obsolete();
          hasKey = saved.hasKey === true;
          populate(project(saved));
          scheduleSharedSync();
        } else {
          if (!matches(local())) { admin = false; return obsolete(); }
          for (const [name, value] of Object.entries(values)) {
            if (!current()) return obsolete();
            if (setting(name) !== value) await game.settings.set(ID, name, value);
            if (!current()) return obsolete();
            baseline[name] = value;
          }
          if (provider) {
            if (setting('providerUrl') !== values.providerUrl) return obsolete();
            saveProviderKey(values.providerUrl, newKey, clearKey);
          }
          populate(local());
        }
        text(status, remote ? 'Saved on the shared server.' : 'Saved in this browser.');
      };
      try {
        // Web Locks also serialize saves across Foundry tabs on secure origins.
        if (navigator.locks) await navigator.locks.request(`${ID}.config`, { signal }, commit);
        else await commit();
      } catch { if (!current()) obsolete(); else text(status, remote ? `Could not save settings. ${guidance}` : 'Could not finish saving. Check browser storage and try again.'); }
      finally { saving = busy = false; refresh(); }
    });
    listen(signal, 'abort', obsolete);
    refresh();
    if (!current()) return obsolete();
    if (!remote) { populate(local()); refresh(); return; }
    if (!hasToken()) { text(status, `No token saved for this server. ${guidance}`); return; }
    text(status, 'Loading shared settings…');
    try {
      const data = await service('/v1/settings', { signal });
      if (!current()) return obsolete();
      admin = data.admin === true;
      hasKey = data.hasKey === true;
      populate(project(data));
      text(status, admin ? '' : readOnly);
    } catch { admin = false; if (current()) text(status, `Could not load shared settings. ${guidance}`); else obsolete(); }
    finally { refresh(); }
  }
}

export class ProviderConfig extends AIConfig {
  static provider = true;
  static DEFAULT_OPTIONS = { window: { title: 'AI Provider' } };
}
export class LimitsConfig extends AIConfig {
  static DEFAULT_OPTIONS = { window: { title: 'Processing Limits' } };
}
