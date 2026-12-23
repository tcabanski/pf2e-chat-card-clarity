import { ID, DEFAULT_PROMPT, onCreateMessage, onRenderMessage, startLiveClock, onDesignationChange, refreshMarkerStyles, hasProviderKey, saveProviderKey, testProviderConnection } from './runtime.js';
import { CacheMenu } from './menu.js';
import { DEFAULT_SUMMARY_PROMPT } from './summary.js';
import { onSummaryPromptChange } from './runtime.js';
import { safeReason } from './provider.js';

function supported() {
  return game.release.generation === 14 && game.system.id === 'pf2e' && /^8\./.test(game.system.version);
}
// No async hook return value: PF2e and Foundry retain control of chat rendering.
function safely(callback) {
  return (...args) => { try { callback(...args); } catch { /* An unavailable item/card is not a chat error. */ } };
}
function renderPromptReset(html, field) {
  const names = ['summaryPrompt', 'prompt'];
  const fields = names.map(name => {
    const prompt = field(name);
    if (!prompt?.matches('input')) return prompt;
    const textarea = document.createElement('textarea');
    for (const { name, value } of prompt.attributes) {
      if (name !== 'type' && name !== 'value') textarea.setAttribute(name, value);
    }
    textarea.rows = name === 'summaryPrompt' ? 6 : 3;
    // Text inputs strip newlines; recover the saved multiline text.
    textarea.defaultValue = game.settings.get(ID, name) ?? prompt.defaultValue;
    textarea.value = textarea.defaultValue;
    prompt.replaceWith(textarea);
    return textarea;
  });
  const anchor = fields[1]?.closest('.form-group');
  if (!fields[0] || !anchor || html.querySelector('[data-psh-prompt-reset]')) return;
  anchor.insertAdjacentHTML('afterend', `
    <div class="form-group psh-setting" data-psh-prompt-reset>
      <div class="form-fields"><button class="secondary" type="button" aria-describedby="psh-prompt-reset-status">Reset both prompts</button></div>
      <p class="hint" id="psh-prompt-reset-status" role="status"></p>
    </div>`);
  const group = anchor.nextElementSibling;
  const button = group.querySelector('button');
  const status = group.querySelector('[role="status"]');
  const defaults = [DEFAULT_SUMMARY_PROMPT, DEFAULT_PROMPT];
  let drafts;
  const resetLabel = () => {
    drafts = undefined;
    if (button.textContent !== 'Reset both prompts') button.textContent = 'Reset both prompts';
    const hint = 'Restores both module defaults. Save Changes to apply.';
    if (status.textContent !== hint) status.textContent = hint;
  };
  resetLabel();
  for (const prompt of fields) {
    prompt.addEventListener('input', resetLabel);
    prompt.addEventListener('change', resetLabel);
  }
  button.addEventListener('click', () => {
    if (!game.user?.isGM) return;
    if (drafts) {
      fields.forEach((prompt, i) => { prompt.value = drafts[i]; });
      resetLabel();
      status.textContent = 'Previous drafts restored. Save Changes to apply.';
    } else if (fields.every((prompt, i) => prompt.value === defaults[i])) {
      status.textContent = 'Both prompts already match the module defaults. Save Changes to apply.';
    } else {
      drafts = fields.map(prompt => prompt.value);
      fields.forEach((prompt, i) => { prompt.value = defaults[i]; });
      button.textContent = 'Undo reset';
      status.textContent = 'Both prompts reset to defaults. Save Changes to apply.';
    }
  });
}

// SettingsConfig renders its native form groups together. Keep both credential
// controls unnamed, so Foundry's FormDataExtended never receives the key.
function renderProviderSettings(app, html) {
  for (const control of html.querySelectorAll(`[name^="${ID}."]`)) {
    control.closest('.form-group')?.classList.add('psh-setting');
  }
  const field = name => html.querySelector(`[name="${ID}.${name}"]`);
  const url = field('providerUrl'), model = field('model');
  if (!game.user?.isGM) {
    for (const name of ['summaryMode', 'summaryPrompt', 'requestTimeout', 'debugLogging', 'retryOnce']) field(name)?.closest('.form-group')?.remove();
    html.querySelector('[data-psh-prompt-reset]')?.remove();
    // Keep client settings registered, but omit these fields from player forms.
    url?.closest('.form-group')?.remove();
    model?.closest('.form-group')?.remove();
    return;
  }
  renderPromptReset(html, field);
  const anchor = model?.closest('.form-group');
  const form = model?.closest('form');
  if (!url || !anchor || !form || form.querySelector('[data-psh-credentials]')) return;
  anchor.insertAdjacentHTML('afterend', `
    <div class="form-group psh-setting" data-psh-credentials>
      <label for="psh-api-key">Provider API key (optional)</label>
      <div class="form-fields">
        <input id="psh-api-key" type="password" autocomplete="new-password" autocapitalize="off" spellcheck="false" aria-describedby="psh-key-hint psh-key-status">
      </div>
      <p class="hint" id="psh-key-hint">Saved in this browser per world, GM and exact URL; other same-origin scripts can read it. Blank keeps the key for an unchanged URL. URL edits clear unsaved keys; enter the key after the URL.</p>
      <p class="hint" id="psh-key-status" role="status"></p>
    </div>
    <div class="form-group psh-setting" data-psh-clear-group>
      <label for="psh-clear-key">Clear saved API key on save</label>
      <div class="form-fields"><input id="psh-clear-key" type="checkbox" autocomplete="off"></div>
    </div>
    <div class="form-group psh-setting" data-psh-test>
      <label>Provider connection</label>
      <div class="form-fields"><button id="psh-test-connection" type="button" aria-describedby="psh-test-hint">Test Connection</button></div>
      <p class="hint" id="psh-test-hint">Tests current values with synthetic text. May cost money; no settings or cache changes.</p>
      <p class="hint" role="status" aria-atomic="true"></p>
    </div>`);
  const group = form.querySelector('[data-psh-credentials]');
  const input = group.querySelector('input[type="password"]');
  const clear = form.querySelector('#psh-clear-key');
  const keyStatus = group.querySelector('[role="status"]');
  const test = form.querySelector('[data-psh-test]');
  const button = test.querySelector('button');
  const status = test.querySelector('[role="status"]');
  const allowed = () => Boolean(game.user?.isGM);
  const refresh = () => {
    const permitted = allowed();
    input.disabled = !permitted || clear.checked;
    clear.disabled = !permitted;
    button.disabled = !permitted;
    button.setAttribute('aria-disabled', String(!permitted || testing));
    if (!permitted) {
      input.value = '';
      keyStatus.textContent = 'Only GMs can use the API key.';
      return;
    }
    try {
      keyStatus.textContent = hasProviderKey(url.value) ? 'Saved API key for this URL.' : 'No saved API key for this URL.';
    } catch (error) { keyStatus.textContent = error.message; }
  };
  let testing = false, revision = 0;
  const changed = () => {
    revision++;
    status.textContent = testing ? 'Testing previous values…' : '';
    refresh();
  };
  clear.addEventListener('change', () => {
    if (clear.checked) input.value = '';
    changed();
  });
  let previousUrl = url.value;
  const urlChanged = () => {
    if (url.value === previousUrl) return;
    previousUrl = url.value;
    const hadKey = Boolean(input.value);
    input.value = '';
    changed();
    if (hadKey && allowed()) keyStatus.textContent += ' Unsaved key cleared; enter it again for this URL.';
  };
  url.addEventListener('input', urlChanged);
  url.addEventListener('change', urlChanged);
  form.addEventListener('reset', () => {
    input.value = '';
    changed();
    queueMicrotask(() => { urlChanged(); refresh(); });
  });
  const timeout = field('requestTimeout');
  for (const control of [model, input, timeout]) control?.addEventListener('input', changed);
  refresh();
  button.addEventListener('click', async () => {
    if (testing || !allowed()) return;
    urlChanged();
    testing = true;
    const started = revision;
    refresh();
    status.textContent = 'Testing connection…';
    let result;
    try {
      await testProviderConnection(url.value, model.value, input.value, clear.checked, timeout?.value);
      result = 'Connection successful. Provider returned a valid response.';
    } catch (error) {
      result = safeReason(error, 'config');
    } finally {
      testing = false;
      status.textContent = !allowed() ? 'Only GMs can test the connection.'
        : started !== revision ? 'Settings changed during the test. Test again.' : result;
      refresh();
    }
  });
  // Save on explicit native form submission, before Foundry writes client
  // settings. Endpoint binding makes the credential safe regardless of write order.
  form.addEventListener('submit', event => {
    if (!form.contains(group) || event.defaultPrevented || !allowed()) return;
    urlChanged();
    try {
      saveProviderKey(url.value, input.value, clear.checked);
      input.value = '';
      clear.checked = false;
      refresh();
    } catch (error) {
      event.preventDefault();
      event.stopImmediatePropagation();
      keyStatus.textContent = error.message;
      (input.disabled ? clear : input).focus();
    }
  }, { capture: true });
}

Hooks.once('init', () => {
  if (!supported()) return;
  const register = (key, options) => game.settings.register(ID, key, { config: true, scope: 'client', ...options });
  register('gmId', {
    name: 'Designated GM', hint: 'Only the selected GM can highlight chat and process or manage the spell cache. Disabled turns off automation; any GM can configure and test the provider before saving.',
    scope: 'world', default: '', onChange: safely(onDesignationChange),
    type: new foundry.data.fields.StringField({ blank: true, choices: () => Object.fromEntries([
      ['', 'Disabled'], ...(game.users?.filter(user => user.isGM).map(user => [user.id, user.name]) ?? [])
    ]) })
  });
  register('summaryMode', {
    name: 'Summarize spell cards', hint: 'AI rules bullets instead of highlights, for the designated GM. Save before using Spell Cache. Verify with Show original.',
    type: Boolean, default: false, onChange: safely(onDesignationChange)
  });
  register('summaryPrompt', {
    name: 'Summary prompt', hint: 'Summary style only; rules safeguards always apply. Blank uses default. Regenerate with Process compendium or the next eligible new cast; saving makes no requests.',
    type: String, default: DEFAULT_SUMMARY_PROMPT, onChange: safely(onSummaryPromptChange)
  });
  register('prompt', {
    name: 'Clause selection prompt', hint: 'Highlights only. Require a JSON array of exact clauses or []. After prompt or model changes, Force reprocess to replace cache.',
    type: String, default: DEFAULT_PROMPT
  });
  register('autoRequest', {
    name: 'Request AI results for new spells', hint: 'Off by default. The designated GM sends new, uncached spell descriptions to the provider. May cost money.',
    scope: 'world', type: Boolean, default: false
  });
  register('providerUrl', {
    name: 'Chat completions URL', hint: 'Browser-local provider URL for this GM. Full OpenAI-compatible chat/completions URL. HTTPS or HTTP loopback only; no credentials.',
    type: String, default: ''
  });
  register('model', { name: 'Provider model', hint: 'Browser-local model identifier accepted by your endpoint.', type: String, default: '' });
  register('requestTimeout', { name: 'Request timeout (seconds)', hint: 'Time limit per provider attempt (5–180 seconds).', type: Number, default: 60, range: { min: 5, max: 180, step: 1 } });
  register('retryOnce', { name: 'Retry new spell requests once', hint: 'Retry transient failures or invalid output on live spells only. May incur extra AI charges.', type: Boolean, default: true });
  register('debugLogging', { name: 'Debug logging', hint: 'Log safe request category, status, attempt and elapsed time to the browser console. No spell text or credentials.', type: Boolean, default: false });
  register('color', { name: 'Marker color', hint: 'Highlights only. Hex color, such as #ffeb00.', type: String, default: '#ffeb00', onChange: safely(refreshMarkerStyles) });
  register('opacity', {
    name: 'Marker opacity', hint: 'Highlights only. Keep spell text readable.', type: Number, default: 0.3,
    range: { min: 0.05, max: 0.5, step: 0.05 }, onChange: safely(refreshMarkerStyles)
  });
  register('concurrency', { name: 'Concurrent requests', hint: 'Shared limit for live and compendium requests.', type: Number, default: 2, range: { min: 1, max: 4, step: 1 } });
  game.settings.registerMenu(ID, 'cache', {
    name: 'Spell Cache', label: 'Open Spell Cache', hint: 'Process the spell compendium or transfer cached spell results.',
    icon: 'fa-solid fa-highlighter', type: CacheMenu, restricted: true
  });
  Hooks.on('renderSettingsConfig', safely(renderProviderSettings));
  Hooks.on('renderChatMessageHTML', safely(onRenderMessage));
  Hooks.once('ready', () => {
    startLiveClock();
    Hooks.on('createChatMessage', safely(onCreateMessage));
  });
});
