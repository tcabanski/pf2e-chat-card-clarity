import { ID, onCreateMessage, onRenderMessage, startLiveClock, onDesignationChange, onSummaryPromptChange, summaryPromptOverride, hasProviderKey, saveProviderKey, testProviderConnection } from './runtime.js';
import { CacheMenu } from './menu.js';
import { DEFAULT_SUMMARY_PROMPT } from './summary.js';
import { safeReason, REASONING_EFFORTS } from './provider.js';

function supported() {
  return game.release.generation === 14 && game.system.id === 'pf2e' && /^8\./.test(game.system.version);
}
// No async hook return value: PF2e and Foundry retain control of chat rendering.
function safely(callback) {
  return (...args) => { try { callback(...args); } catch { /* An unavailable item/card is not a chat error. */ } };
}
function renderPromptOverride(field) {
  const saved = field('summaryPromptOverride');
  const group = saved?.closest('.form-group');
  if (!group || group.hasAttribute('data-psh-prompt')) return;
  group.setAttribute('data-psh-prompt', '');
  const prompt = document.createElement('textarea');
  prompt.id = saved.id || 'psh-summary-prompt';
  prompt.rows = 6;
  prompt.setAttribute('aria-describedby', 'psh-prompt-status');
  group.querySelector('label').htmlFor = prompt.id;
  const value = document.createElement('input');
  value.type = 'hidden';
  value.name = saved.name;
  saved.replaceWith(prompt, value);
  prompt.insertAdjacentHTML('beforebegin', `
    <div class="psh-prompt-actions">
      <label class="psh-prompt-toggle"><input type="checkbox" id="psh-prompt-override" aria-describedby="psh-prompt-status"> Override default prompt</label>
      <button type="button" class="secondary" id="psh-prompt-reset" aria-describedby="psh-prompt-status">Reset to default</button>
    </div>`);
  const toggle = group.querySelector('#psh-prompt-override');
  const reset = group.querySelector('#psh-prompt-reset');
  const status = document.createElement('p');
  status.className = 'hint';
  status.id = 'psh-prompt-status';
  status.setAttribute('role', 'status');
  group.append(status);
  const initial = summaryPromptOverride();
  toggle.defaultChecked = toggle.checked = Boolean(initial);
  prompt.defaultValue = initial || DEFAULT_SUMMARY_PROMPT;
  let draft = prompt.defaultValue, pendingRestore = false;
  const sync = () => {
    reset.disabled = !toggle.checked;
    prompt.readOnly = !toggle.checked;
    prompt.required = toggle.checked;
    const blank = toggle.checked && !prompt.value.trim();
    prompt.setCustomValidity(blank ? 'Enter a summary prompt or reset to default.' : '');
    if (blank) prompt.setAttribute('aria-invalid', 'true');
    else prompt.removeAttribute('aria-invalid');
    value.value = toggle.checked ? JSON.stringify(prompt.value) : '';
    const message = blank ? prompt.validationMessage : toggle.checked
      ? 'Once saved, this prompt stays fixed across updates.'
      : pendingRestore ? 'Save to follow defaults. Recheck before saving to restore your draft.' : 'Follows module defaults across updates.';
    if (status.textContent !== message) status.textContent = message;
  };
  const changeOverride = () => {
    if (!game.user?.isGM) return;
    if (!toggle.checked && !prompt.readOnly) {
      draft = prompt.value;
      pendingRestore = true;
    }
    prompt.value = toggle.checked ? draft : DEFAULT_SUMMARY_PROMPT;
    sync();
  };
  sync();
  toggle.addEventListener('change', changeOverride);
  reset.addEventListener('click', () => {
    if (!game.user?.isGM || reset.disabled) return;
    toggle.checked = false;
    changeOverride();
    toggle.focus();
  });
  // Foundry Reset Defaults changes the named input to the legacy migration marker.
  value.addEventListener('change', () => {
    if (!game.user?.isGM || value.value !== 'legacy') return;
    toggle.checked = false;
    changeOverride();
  });
  prompt.addEventListener('input', sync);
  prompt.addEventListener('change', sync);
  const form = group.closest('form');
  form?.addEventListener('reset', event => {
    queueMicrotask(() => {
      if (event.defaultPrevented) return;
      draft = prompt.defaultValue;
      pendingRestore = false;
      sync();
    });
  });
  form?.addEventListener('submit', event => {
    if (!form.contains(group)) return;
    if (game.user?.isGM) {
      sync();
      if (prompt.reportValidity()) return;
    }
    event.preventDefault();
    event.stopImmediatePropagation();
  }, { capture: true });
}

// SettingsConfig renders its native form groups together. Keep both credential
// controls unnamed, so Foundry's FormDataExtended never receives the key.
function renderProviderSettings(app, html) {
  for (const control of html.querySelectorAll(`[name^="${ID}."]`)) {
    control.closest('.form-group')?.classList.add('psh-setting');
  }
  const field = name => html.querySelector(`[name="${ID}.${name}"]`);
  const url = field('providerUrl'), model = field('model'), effort = field('reasoningEffort');
  if (!game.user?.isGM) {
    for (const name of ['summaryPromptOverride', 'reasoningEffort', 'requestTimeout', 'debugLogging', 'retryOnce']) field(name)?.closest('.form-group')?.remove();
    // Keep client settings registered, but omit these fields from player forms.
    url?.closest('.form-group')?.remove();
    model?.closest('.form-group')?.remove();
    html.querySelectorAll('[data-psh-credentials], [data-psh-clear-group], [data-psh-test]').forEach(group => {
      const password = group.querySelector('input[type="password"]');
      if (password) password.value = '';
      group.remove();
    });
    return;
  }
  renderPromptOverride(field);
  const modelGroup = model?.closest('.form-group');
  const anchor = effort?.closest('.form-group');
  const form = model?.closest('form');
  if (!url || !modelGroup || !anchor || !form || form.querySelector('[data-psh-credentials]')) return;
  modelGroup.after(anchor);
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
  for (const control of [model, input, timeout, effort]) {
    control?.addEventListener('input', changed);
    control?.addEventListener('change', changed);
  }
  refresh();
  button.addEventListener('click', async () => {
    if (testing || !allowed()) return;
    urlChanged();
    testing = true;
    const started = revision, testedEffort = effort.value;
    refresh();
    status.textContent = 'Testing connection…';
    let result;
    try {
      await testProviderConnection(url.value, model.value, input.value, clear.checked, timeout?.value, effort.value);
      result = 'Connection successful. Provider returned a valid response.';
    } catch (error) {
      result = safeReason(error, 'config');
    } finally {
      testing = false;
      status.textContent = !allowed() ? 'Only GMs can test the connection.'
        : started !== revision || effort.value !== testedEffort ? 'Settings changed during the test. Test again.' : result;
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
    name: 'Designated GM', hint: 'Only the selected GM can see AI spell summaries and process or manage the spell cache. Disabled turns off automation; any GM can configure and test the provider before saving.',
    scope: 'world', default: '', onChange: safely(onDesignationChange),
    type: new foundry.data.fields.StringField({ blank: true, choices: () => Object.fromEntries([
      ['', 'Disabled'], ...(game.users?.filter(user => user.isGM).map(user => [user.id, user.name]) ?? [])
    ]) })
  });
  register('summaryPrompt', { config: false, type: String, default: '' });
  register('summaryPromptOverride', {
    name: 'Summary prompt', hint: 'Summary style only; rules safeguards always apply. Changed prompts need matching summaries; saving makes no requests.',
    type: String, default: 'legacy', onChange: safely(onSummaryPromptChange)
  });
  register('autoRequest', {
    name: 'Request AI results for new spells', hint: 'Off by default. The designated GM sends new, uncached spell descriptions to the provider. May cost money.',
    scope: 'world', type: Boolean, default: false
  });
  register('providerUrl', {
    name: 'Chat completions URL', hint: 'Browser-local provider URL for this GM. Full OpenAI-compatible chat/completions URL. HTTPS or HTTP loopback only; no credentials.',
    type: String, default: ''
  });
  register('model', { name: 'Provider model', hint: 'Browser-local model identifier accepted by your endpoint.', type: String, default: '', onChange: safely(onDesignationChange) });
  register('reasoningEffort', {
    name: 'Reasoning effort', hint: 'Higher effort may increase latency and cost. Some models reject explicit effort; use Provider default if needed.',
    type: String, default: '', choices: Object.fromEntries([['', 'Provider default'], ...REASONING_EFFORTS.map((value, i) => [value, ['Low', 'Medium', 'High', 'Extra High', 'Maximum'][i]])]),
    onChange: safely(onDesignationChange)
  });
  register('requestTimeout', { name: 'Request timeout (seconds)', hint: 'Time limit per provider attempt (5–180 seconds).', type: Number, default: 60, range: { min: 5, max: 180, step: 1 } });
  register('retryOnce', { name: 'Retry new spell requests once', hint: 'Retry transient failures or invalid output on live spells only. May incur extra AI charges.', type: Boolean, default: true });
  register('debugLogging', { name: 'Debug logging', hint: 'Designated GM only: log safe request attempts and final spell outcomes (name, model, effort, cache and status) to the browser console. No rules text, prompt, URL or credentials.', type: Boolean, default: false });
  register('concurrency', { name: 'Concurrent requests', hint: 'Shared limit for live and compendium requests.', type: Number, default: 2, range: { min: 1, max: 4, step: 1 } });
  game.settings.registerMenu(ID, 'cache', {
    name: 'Spell Cache', label: 'Open Spell Cache', hint: 'Process the spell compendium or transfer cached spell results.',
    icon: 'fa-solid fa-book', type: CacheMenu, restricted: true
  });
  Hooks.on('renderSettingsConfig', safely(renderProviderSettings));
  Hooks.on('renderChatMessageHTML', safely(onRenderMessage));
  Hooks.once('ready', () => {
    startLiveClock();
    Hooks.on('createChatMessage', safely(onCreateMessage));
  });
});
