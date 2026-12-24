import { ID, onCreateMessage, onRenderMessage, startLiveClock, onDesignationChange, onSummaryPromptChange, summaryPromptOverride, hasProviderKey, saveProviderKey, testProviderConnection, initSharing, startSharing, refreshSharing, refreshVisibility, processingGM } from './runtime.js';
import { CacheMenu } from './menu.js';
import { DEFAULT_SUMMARY_PROMPT } from './summary.js';
import { safeReason, REASONING_EFFORTS } from './provider.js';
import { hasToken, saveToken, service } from './remote.js';
import { startJobs } from './jobs.js';

const budgets = [
  ['rpm', 'Requests per minute', 1], ['maxTokens', 'Maximum tokens per job', 1],
  ['maxCost', 'Maximum USD per job', 'any'], ['inputPrice', 'Input USD per million tokens', 'any'],
  ['outputPrice', 'Output USD per million tokens', 'any'], ['maxMinutes', 'Maximum minutes per job', 'any']
];
const effortChoices = Object.fromEntries([['', 'Provider default'], ...REASONING_EFFORTS.map((value, i) => [value, ['Low', 'Medium', 'High', 'Extra High', 'Maximum'][i]])]);

function validServiceUrl(value) {
  const url = new URL(value);
  if (url.username || url.password || url.search || url.hash || value.endsWith('/') || value !== value.trim() ||
      !(url.protocol === 'https:' || url.protocol === 'http:' && (['localhost', '[::1]'].includes(url.hostname) || /^127(?:\.\d{1,3}){3}$/.test(url.hostname)))) {
    throw new Error('Enter an HTTPS base URL (HTTP only on loopback), without credentials or a trailing slash.');
  }
  return value;
}

// All connection credentials and remote configuration drafts are unnamed controls.
function renderSharedSettings(field) {
  const url = field('serviceUrl');
  const anchor = url?.closest('.form-group');
  const form = url?.closest('form');
  if (!anchor || !form || form.querySelector('[data-psh-service]')) return;
  anchor.insertAdjacentHTML('afterend', `
    <div class="form-group psh-setting" data-psh-service>
      <label for="psh-service-token">Shared server token (this browser only)</label>
      <div class="form-fields"><input id="psh-service-token" type="password" autocomplete="new-password" spellcheck="false" aria-describedby="psh-service-hint"></div>
      <p class="hint" id="psh-service-hint">Enter the token after the URL. Save Changes stores it locally for that exact endpoint. Blank keeps the saved token for the same URL.</p>
      <label class="psh-check"><input type="checkbox" id="psh-service-clear"> Forget token for this URL on save</label>
      <button type="button" id="psh-service-test">Test shared connection</button>
      <p class="hint" role="status" aria-atomic="true"></p>
    </div>
    <details class="psh-setting psh-remote-config" data-psh-remote-config>
      <summary>Shared server AI configuration</summary>
      <p>Use Save Changes for the shared server URL and token, then Load server settings. Use Save server settings below for the provider and job limits. Admin token required; this affects all connected campaigns. Browser-local provider settings are never sent.</p>
      <button type="button" data-remote="load">Load server settings</button>
      <fieldset disabled data-remote="fields"><legend>Server provider and job limits (Save server settings)</legend></fieldset>
      <div class="psh-actions"><button type="button" data-remote="save" disabled>Save server settings</button><button type="button" data-remote="test" disabled>Test saved server provider</button></div>
      <p class="hint">Provider test uses synthetic text and may cost money. Zero limits disable caps; zero prices do not mean requests are free.</p>
      <p role="status" aria-atomic="true" data-remote="status"></p>
    </details>`);
  const group = form.querySelector('[data-psh-service]');
  const token = group.querySelector('input[type=password]'), clear = group.querySelector('input[type=checkbox]');
  const test = group.querySelector('button'), status = group.querySelector('[role=status]');
  const remote = form.querySelector('[data-psh-remote-config]');
  const find = key => remote.querySelector(`[data-remote="${key}"]`);
  const fields = find('fields'), remoteStatus = find('status');
  const specs = [
    ['providerUrl', 'Chat completions URL', 'text'], ['model', 'Model', 'text'],
    ['summaryPrompt', 'Summary prompt (blank follows default)', 'textarea'], ['reasoningEffort', 'Reasoning effort', 'select'],
    ['requestTimeout', 'Request timeout (seconds)', 'number', 1, 5, 180],
    ['concurrency', 'Concurrency', 'number', 1, 1], ['retryOnce', 'Retry once', 'checkbox'],
    ...budgets.map(([key, label, step]) => [key, label, 'number', step, 0])
  ];
  const controls = Object.fromEntries(specs.map(([key, label, type, step, min, max]) => {
    const row = document.createElement('label');
    row.className = type === 'checkbox' ? 'psh-check' : 'psh-remote-field';
    row.textContent = label;
    const control = document.createElement(type === 'textarea' || type === 'select' ? type : 'input');
    if (control.tagName === 'INPUT') control.type = type;
    if (type === 'number') { control.min = min; control.step = step; if (max != null) control.max = max; }
    if (type === 'select') for (const [value, text] of Object.entries(effortChoices)) control.add(new Option(text, value));
    if (type === 'textarea') control.rows = 4;
    row.append(control); fields.append(row);
    return [key, control];
  }));
  fields.insertAdjacentHTML('beforeend', `<label class="psh-remote-field">New server API key (write only)<input type="password" autocomplete="new-password" data-remote="key" spellcheck="false"></label><label class="psh-check"><input type="checkbox" data-remote="clear"> Clear server API key</label><p class="hint" data-remote="key-status"></p>`);
  const key = find('key'), clearKey = find('clear');
  // Remote drafts do not participate in native SettingsConfig form validation or submission.
  for (const control of remote.querySelectorAll('input, textarea, select')) control.setAttribute('form', 'psh-remote-unowned');
  let previousUrl = url.value, loadedUrl = '', loadedIdentity = '', admin = false, busy = false, revision = 0, providerUrl = '';
  const backend = field('backend');
  const permittedRole = () => Boolean(game.user?.isGM && form.isConnected);
  const allowed = () => permittedRole() && (!backend || backend.value === 'shared');
  const savedUrl = () => game.settings.get(ID, 'serviceUrl');
  const identity = () => JSON.stringify([game.user?.id, game.world?.id, savedUrl(), url.value, backend?.value, backend ? game.settings.get(ID, 'backend') : null]);
  const sameConnection = () => allowed() && (!backend || game.settings.get(ID, 'backend') === 'shared') && url.value === savedUrl() && !token.value && !clear.checked && hasToken(savedUrl());
  const readyToEdit = () => sameConnection() && loadedUrl === savedUrl() && loadedIdentity === identity() && admin;
  const refresh = () => {
    const permitted = allowed(), ready = readyToEdit();
    if (!permittedRole()) { token.value = ''; key.value = ''; }
    token.disabled = !permitted || busy || clear.checked;
    clear.disabled = test.disabled = !permitted || busy;
    find('load').disabled = !sameConnection() || busy;
    fields.disabled = find('save').disabled = find('test').disabled = !ready || busy;
    key.disabled = clearKey.checked;
  };
  const invalidate = () => {
    revision++; admin = false; loadedUrl = ''; loadedIdentity = ''; key.value = ''; clearKey.checked = false;
    for (const control of Object.values(controls)) { if (control.type === 'checkbox') control.checked = false; else control.value = ''; }
    find('key-status').textContent = '';
    remoteStatus.textContent = 'Save the connection, then load server settings.';
    refresh();
  };
  const urlChanged = () => {
    if (url.value === previousUrl) return;
    previousUrl = url.value; token.value = ''; clear.checked = false; invalidate();
    status.textContent = 'URL changed. Enter its token before testing or saving.';
  };
  const credentialChanged = () => {
    if (clear.checked) token.value = '';
    invalidate();
    status.textContent = clear.checked ? 'Saved token will be forgotten on Save Changes.' : token.value ? 'Unsaved token. Test the connection or save changes.' : 'No token entered. Only a saved token for this exact URL can be used.';
  };
  url.addEventListener('input', urlChanged); url.addEventListener('change', urlChanged);
  token.addEventListener('input', credentialChanged); clear.addEventListener('change', credentialChanged);
  const backendChanged = () => { revision++; refresh(); };
  backend?.addEventListener('input', backendChanged);
  backend?.addEventListener('change', backendChanged);
  const providerUrlChanged = () => {
    if (controls.providerUrl.value !== providerUrl) { providerUrl = controls.providerUrl.value; key.value = ''; clearKey.checked = false; find('key-status').textContent = 'Provider URL changed. Enter a new key if needed; the saved key cannot carry over.'; refresh(); }
  };
  controls.providerUrl.addEventListener('input', providerUrlChanged);
  controls.providerUrl.addEventListener('change', providerUrlChanged);
  clearKey.addEventListener('change', () => { if (clearKey.checked) key.value = ''; refresh(); });
  const showSaved = data => {
    admin = data.admin === true; loadedUrl = savedUrl(); loadedIdentity = identity();
    for (const [name, control] of Object.entries(controls)) {
      if (control.type === 'checkbox') control.checked = Boolean(data[name]); else control.value = data[name] ?? '';
    }
    providerUrl = controls.providerUrl.value;
    key.value = ''; clearKey.checked = false;
    find('key-status').textContent = data.hasKey ? 'A key is saved on the server. Blank retains it only for the same provider URL.' : 'No key saved on the server.';
  };
  const run = async (output, task) => {
    if (!allowed() || busy) return;
    busy = true; refresh(); output.textContent = 'Contacting shared server…';
    const started = revision, connection = identity();
    const current = () => allowed() && revision === started && identity() === connection;
    try { const message = await task(current); if (current()) output.textContent = message; }
    catch { if (current()) output.textContent = 'Could not complete the request. Check the URL, token permissions, server availability and browser Local network access, then reload or test again.'; }
    finally {
      if (!current() && output.textContent === 'Contacting shared server…') output.textContent = 'Connection or backend changed. Test or load again.';
      busy = false; refresh();
    }
  };
  test.addEventListener('click', () => {
    urlChanged();
    return run(status, async () => {
      const endpoint = validServiceUrl(url.value);
      if (clear.checked || (!token.value && endpoint !== savedUrl())) return 'Enter a token for the draft URL to test it.';
      const result = await service('/v1/settings', { url: endpoint, ...(token.value ? { token: token.value } : {}) });
      return `Connection successful. Token role: ${result.admin ? 'Admin' : 'Use only'}. ${endpoint !== savedUrl() || token.value ? 'Save Changes to keep this connection.' : ''}`;
    });
  });
  find('load').addEventListener('click', () => {
    if (!sameConnection() || busy) return;
    admin = false;
    return run(remoteStatus, async current => {
      const data = await service('/v1/settings');
      if (!current() || !sameConnection()) return 'Connection changed. Load again.';
      showSaved(data);
      return admin ? 'Loaded server settings.' : 'Use-only token: settings are read-only. Save an admin token to edit.';
    });
  });
  find('save').addEventListener('click', () => {
    if (!readyToEdit() || busy) return;
    providerUrlChanged();
    const body = {};
    for (const [name, control] of Object.entries(controls)) {
      body[name] = control.type === 'checkbox' ? control.checked : control.type === 'number' ? Number(control.value) : control.value;
      if (control.type === 'number' && (!control.value || !Number.isFinite(body[name]) || !control.reportValidity())) return;
    }
    if (key.value) body.key = key.value;
    if (clearKey.checked) body.clearKey = true;
    admin = false;
    return run(remoteStatus, async current => {
      const data = await service('/v1/settings', { method: 'PUT', body });
      if (current() && sameConnection()) showSaved(data);
      return 'Server settings saved for all connected campaigns.';
    });
  });
  find('test').addEventListener('click', () => {
    if (!readyToEdit() || busy) return;
    return run(remoteStatus, async () => { await service('/v1/test', { method: 'POST', body: {} }); return 'Saved server provider responded successfully.'; });
  });
  remote.addEventListener('keydown', event => { if (event.key === 'Enter' && event.target.matches('input:not([type=checkbox])')) event.preventDefault(); });
  form.addEventListener('reset', () => {
    token.value = ''; clear.checked = false; invalidate();
    queueMicrotask(() => { urlChanged(); refresh(); });
  });
  form.addEventListener('submit', event => {
    if (event.defaultPrevented || !form.contains(group)) return;
    try {
      if (!permittedRole()) throw new Error('Reopen settings as GM.');
      if (!allowed()) return;
      if (busy) throw new Error('Wait for the test to finish.');
      urlChanged();
      if (url.value || backend?.value === 'shared') validServiceUrl(url.value);
      if (token.value || clear.checked) saveToken(url.value, token.value, clear.checked);
      token.value = ''; clear.checked = false;
      revision++; admin = false; loadedIdentity = ''; refresh();
    } catch { event.preventDefault(); event.stopImmediatePropagation(); status.textContent = 'Cannot save connection. Check the base URL and token or wait for the request to finish.'; }
  }, { capture: true });
  try { status.textContent = hasToken(url.value) ? 'Token saved for this URL.' : 'No token saved for this URL.'; } catch { status.textContent = 'Enter a valid base URL.'; }
  refresh();
}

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
      if (group.hasAttribute('data-psh-inactive') || prompt.reportValidity()) return;
    }
    event.preventDefault();
    event.stopImmediatePropagation();
  }, { capture: true });
}

function preferenceGroup(control) {
  const group = control?.closest('.form-group');
  if (!group) return;
  group.classList.add('psh-preference');
  control.id ||= `psh-${control.name.split('.').pop()}`;
  const label = group.querySelector('label');
  if (label) label.htmlFor = control.id;
  const hint = group.querySelector('.hint');
  if (hint) {
    hint.id ||= `${control.id}-hint`;
    const descriptions = new Set((control.getAttribute('aria-describedby') || '').split(/\s+/).filter(Boolean));
    descriptions.add(hint.id);
    control.setAttribute('aria-describedby', [...descriptions].join(' '));
  }
  return group;
}

function refreshProcessorStatus(root = document) {
  for (const status of root.querySelectorAll('[data-psh-processor-status]')) {
    if (!game.user?.isGM) {
      const settings = status.closest('#settings-config');
      if (settings) renderProviderSettings(null, settings);
      continue;
    }
    const processor = processingGM();
    const message = processor ? 'A GM session is available to manage summaries.'
      : 'No GM session is available. Enable this GM session and save changes to manage the cache.';
    if (status.textContent !== message) status.textContent = message;
  }
}

// SettingsConfig renders native groups, including restricted menu buttons.
// Filter by the current role even if the user was unknown during registration.
function renderProviderSettings(app, html) {
  const field = name => html.querySelector(`[name="${ID}.${name}"]`);
  const gm = Boolean(game.user?.isGM);
  for (const control of html.querySelectorAll(`[name^="${ID}."]`)) {
    const group = control.closest('.form-group');
    if (gm === (control.name === `${ID}.showSummaries`)) group?.remove();
    else group?.classList.add('psh-setting');
  }
  const menus = html.querySelectorAll(`[data-key="${ID}.cache"], [data-menu="${ID}.cache"], [data-tab="${ID}"] button:is([data-action="menu"], [data-action="submenu"])`);
  if (!gm) {
    html.querySelectorAll('[data-psh-credentials], [data-psh-clear-group], [data-psh-test], [data-psh-service], [data-psh-remote-config], [data-psh-scope]').forEach(group => {
      for (const password of group.querySelectorAll('input[type="password"]')) password.value = '';
      group.remove();
    });
    for (const group of html.querySelectorAll(`[data-tab="${ID}"] .form-group`)) {
      if (!group.contains(field('showSummaries'))) group.remove();
    }
    for (const menu of menus) (menu.closest('.form-group') ?? menu).remove();
    const control = field('showSummaries');
    const group = preferenceGroup(control);
    if (group) {
      let status = group.querySelector('[data-psh-sharing-status]');
      if (!status) {
        status = document.createElement('p');
        status.className = 'hint';
        status.id = 'psh-sharing-status';
        status.setAttribute('data-psh-sharing-status', '');
        group.append(status);
      }
      status.textContent = game.settings.get(ID, 'visibility') === 'all' ? '' : 'The GM is not currently sharing AI summaries with players.';
      const descriptions = new Set((control.getAttribute('aria-describedby') || '').split(/\s+/).filter(Boolean));
      descriptions.add(status.id);
      control.setAttribute('aria-describedby', [...descriptions].join(' '));
    }
    return;
  }
  for (const menu of menus) menu.closest('.form-group')?.classList.add('psh-setting');
  preferenceGroup(field('visibility'));
  const process = field('processHere');
  const processGroup = preferenceGroup(process);
  if (processGroup && !processGroup.querySelector('[data-psh-processor-status]')) {
    const status = document.createElement('p');
    status.className = 'hint';
    status.id = 'psh-processor-status';
    status.setAttribute('data-psh-processor-status', '');
    status.setAttribute('role', 'status');
    status.setAttribute('aria-live', 'polite');
    status.setAttribute('aria-atomic', 'true');
    processGroup.append(status);
    process.setAttribute('aria-describedby', [process.getAttribute('aria-describedby'), status.id].filter(Boolean).join(' '));
  }
  refreshProcessorStatus(html);
  // Keep native named settings and save behavior; order by scope rather than registration order.
  const localNames = ['providerUrl', 'model', 'reasoningEffort', 'summaryPromptOverride', 'requestTimeout', 'retryOnce', 'concurrency', ...budgets.map(([key]) => key), 'debugLogging'];
  const groups = [
    ['This world', ['visibility', 'autoRequest']],
    ['This GM session', ['processHere', 'backend', 'serviceUrl']],
    ['This browser · local AI only (Save Changes)', localNames]
  ];
  if (!html.querySelector('[data-psh-scope]')) {
    const first = field('visibility')?.closest('.form-group');
    if (first) {
      const marker = document.createComment('settings order'); first.before(marker);
      for (const [title, names] of groups) {
        const heading = document.createElement('h3'); heading.dataset.pshScope = names === localNames ? 'local' : ''; heading.textContent = title;
        marker.before(heading);
        for (const name of names) { const group = field(name)?.closest('.form-group'); if (group) marker.before(group); }
      }
      marker.remove();
    }
  }
  for (const [name, , step] of budgets) {
    const control = field(name);
    if (control?.type === 'number') { control.min = '0'; control.step = String(step); }
  }
  renderSharedSettings(field);
  const url = field('providerUrl'), model = field('model'), effort = field('reasoningEffort');
  renderPromptOverride(field);
  const backend = field('backend');
  const syncBackend = () => {
    if (!backend) return;
    const remote = backend.value === 'shared';
    // Foundry owns native hidden state (including category search). Keep backend scope independent.
    const scope = (node, inactive) => node?.toggleAttribute('data-psh-inactive', inactive);
    const settingScope = (node, inactive) => {
      scope(node, inactive);
      // Exclude inactive drafts from native validation and submission without losing their values.
      for (const control of node?.querySelectorAll('range-picker, input, select, textarea') ?? []) {
        if (inactive && !control.disabled) {
          control.disabled = true;
          control.dataset.pshBackendDisabled = '';
        } else if (!inactive && control.hasAttribute('data-psh-backend-disabled')) {
          control.disabled = false;
          delete control.dataset.pshBackendDisabled;
        }
      }
    };
    settingScope(field('serviceUrl')?.closest('.form-group'), !remote);
    for (const name of localNames) settingScope(field(name)?.closest('.form-group'), remote);
    for (const node of html.querySelectorAll('[data-psh-service], [data-psh-remote-config]')) scope(node, !remote);
    for (const node of html.querySelectorAll('[data-psh-scope="local"], [data-psh-credentials], [data-psh-clear-group], [data-psh-test]')) scope(node, remote);
  };
  if (backend && !backend.hasAttribute('data-psh-backend-bound')) {
    backend.dataset.pshBackendBound = '';
    backend.addEventListener('input', syncBackend);
    backend.addEventListener('change', syncBackend);
    backend.closest('form')?.addEventListener('reset', () => queueMicrotask(syncBackend));
  }
  syncBackend();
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
      <label for="psh-test-connection">Provider connection</label>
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
  const localActive = () => allowed() && (!backend || backend.value === 'local');
  const refresh = () => {
    const permitted = localActive();
    input.disabled = !permitted || clear.checked;
    clear.disabled = !permitted;
    button.disabled = !permitted || testing;
    button.setAttribute('aria-disabled', String(!permitted || testing));
    if (!allowed()) {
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
  backend?.addEventListener('input', changed);
  backend?.addEventListener('change', changed);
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
    if (testing || !localActive()) return;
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
      result = `${safeReason(error, 'config')}${error?.category === 'network' ? ' Check browser Local network access.' : ''}`;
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
    if (!form.contains(group) || event.defaultPrevented || !localActive()) return;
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
  syncBackend();
}

Hooks.once('init', () => {
  if (!supported()) return;
  initSharing();
  const register = (key, options) => game.settings.register(ID, key, {
    config: !game.user || game.user.isGM === (key !== 'showSummaries'), scope: 'client', ...options
  });
  register('visibility', {
    name: 'Spell summary visibility', hint: 'Choose who can see AI-generated summaries. Original chat message permissions still apply, and players can turn summaries off in their own chat.',
    scope: 'world', type: String, choices: { gm: 'GM Only', all: 'GM and Players' }, default: 'gm', onChange: safely(refreshVisibility)
  });
  register('showSummaries', {
    name: 'Show spell summaries in my chat', hint: 'Turn this off to see original PF2e spell text instead of shared AI summaries. This changes only your view.',
    scope: 'user', type: Boolean, default: true, onChange: safely(refreshVisibility)
  });
  register('processHere', {
    name: 'Manage summaries in this GM session', hint: 'Opt in to cache access and sharing, even without AI configured. Only one GM session is selected. AI requests may cost money.',
    type: Boolean, default: false, onChange: safely(refreshSharing)
  });
  register('backend', { name: 'Cache and AI location', hint: 'This browser keeps local summaries and AI settings here. Shared server uses the configured server for compendium summaries and AI jobs.', type: String, choices: { local: 'This browser', shared: 'Shared server' }, default: 'local', onChange: safely(refreshSharing) });
  register('serviceUrl', { name: 'Shared server base URL', hint: 'HTTPS (HTTP on loopback only), no trailing slash. Only used for shared server access.', type: String, default: '', onChange: safely(refreshSharing) });
  for (const [key, name] of budgets) register(key, { name, hint: key.endsWith('Price') ? 'USD per million tokens. Zero means no price configured, not necessarily free.' : 'Zero disables this limit. Applies to local jobs.', type: Number, default: 0 });
  register('summaryPrompt', { config: false, type: String, default: '' });
  register('summaryPromptOverride', {
    name: 'Summary prompt', hint: 'Summary style only; rules safeguards always apply. Changed prompts need matching summaries; saving makes no requests.',
    type: String, default: 'legacy', onChange: safely(onSummaryPromptChange)
  });
  register('autoRequest', {
    name: 'Request AI results for new spells', hint: 'Off by default. The processing GM sends new, uncached spell descriptions to the AI provider. May cost money.',
    scope: 'world', type: Boolean, default: false
  });
  register('providerUrl', {
    name: 'Chat completions URL', hint: 'Browser-local provider URL for this GM. Full OpenAI-compatible chat/completions URL. HTTPS or HTTP loopback only; no credentials.',
    type: String, default: '', onChange: safely(refreshSharing)
  });
  register('model', { name: 'Provider model', hint: 'Browser-local model identifier accepted by your endpoint.', type: String, default: '', onChange: safely(refreshSharing) });
  register('reasoningEffort', {
    name: 'Reasoning effort', hint: 'Higher effort may increase latency and cost. Some models reject explicit effort; use Provider default if needed.',
    type: String, default: '', choices: Object.fromEntries([['', 'Provider default'], ...REASONING_EFFORTS.map((value, i) => [value, ['Low', 'Medium', 'High', 'Extra High', 'Maximum'][i]])]),
    onChange: safely(onDesignationChange)
  });
  register('requestTimeout', { name: 'Request timeout (seconds)', hint: 'Time limit per provider attempt (5–180 seconds).', type: Number, default: 60, range: { min: 5, max: 180, step: 1 } });
  register('retryOnce', { name: 'Retry new spell requests once', hint: 'Retry transient failures or invalid output on live spells only. May incur extra AI charges.', type: Boolean, default: true });
  register('debugLogging', { name: 'Debug logging', hint: 'Processing GM only: log safe request attempts and final spell outcomes (name, model, effort, cache and status) to the browser console. No rules text, prompt, URL or credentials.', type: Boolean, default: false });
  register('concurrency', { name: 'Concurrent requests', hint: 'Shared limit for live and compendium requests.', type: Number, default: 2, range: { min: 1, max: 4, step: 1 } });
  game.settings.registerMenu(ID, 'cache', {
    name: 'Spell Cache', label: 'Open Spell Cache', hint: 'The processing GM can process the spell compendium or transfer cached spell results.',
    icon: 'fa-solid fa-book', type: CacheMenu, restricted: true
  });
  globalThis.document?.addEventListener('psh-processor-change', safely(() => refreshProcessorStatus()));
  Hooks.on('renderSettingsConfig', safely(renderProviderSettings));
  Hooks.on('renderChatMessageHTML', safely((message, root) => onRenderMessage(message, root)));
  Hooks.once('ready', () => {
    startLiveClock();
    startSharing();
    if (globalThis.document) startJobs();
    Hooks.on('createChatMessage', safely(onCreateMessage));
  });
});
