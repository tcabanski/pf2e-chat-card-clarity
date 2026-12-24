import { ID, onCreateMessage, onRenderMessage, startLiveClock, onDesignationChange, onSummaryPromptChange, initSharing, startSharing, refreshSharing, refreshVisibility, processingGM } from './runtime.js';
import { CacheMenu } from './menu.js';
import { ProviderConfig, LimitsConfig, budgets, effortChoices, invalidateConfigLocation } from './config.js';
import { startJobs } from './jobs.js';

const gmFields = ['visibility', 'processHere', 'autoRequest', 'debugLogging'];
const menuKeys = ['cache', 'provider', 'limits'];

function supported() {
  return game.release.generation === 14 && game.system.id === 'pf2e' && /^8\./.test(game.system.version);
}
// No async hook return value: PF2e and Foundry retain control of chat rendering.
function safely(callback) {
  return (...args) => { try { callback(...args); } catch { /* An unavailable item/card is not a chat error. */ } };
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
    describe(control, hint.id);
  }
  return group;
}

function describe(control, id) {
  const ids = new Set((control.getAttribute('aria-describedby') || '').split(/\s+/).filter(Boolean));
  control.setAttribute('aria-describedby', [...ids.add(id)].join(' '));
}

function refreshProcessorStatus(root = document) {
  for (const status of root.querySelectorAll('[data-psh-processor-status]')) {
    if (!game.user?.isGM) {
      const settings = status.closest('#settings-config');
      if (settings) renderSettingsConfig(null, settings);
      continue;
    }
    const processor = processingGM();
    const message = processor ? 'A GM session is elected to manage summaries.'
      : 'No GM session is elected. Enable this GM session and save changes to manage summaries.';
    if (status.textContent !== message) status.textContent = message;
  }
}

function renderSettingsConfig(app, html) {
  const gm = game.user?.isGM === true;
  const allowed = gm ? gmFields : ['showSummaries'];
  const field = name => html.querySelector(`[name="${ID}.${name}"]`);
  for (const control of html.querySelectorAll(`[name^="${ID}."]`)) {
    if (allowed.some(key => control.name === `${ID}.${key}`)) control.closest('.form-group')?.classList.add('psh-setting');
    else (control.closest('.form-group') ?? control).remove();
  }
  const menuSelector = menuKeys.flatMap(name => [`[data-key="${ID}.${name}"]`, `[data-menu="${ID}.${name}"]`]).join(', ');
  for (const button of html.querySelectorAll(`${menuSelector}, [data-tab="${ID}"] button:is([data-action="menu"], [data-action="submenu"])`)) {
    const group = button.closest('.form-group') ?? button;
    const key = button.dataset.key ?? button.dataset.menu;
    if (gm && menuKeys.some(name => key === `${ID}.${name}` || key === name)) group.classList.add('psh-setting');
    else group.remove();
  }
  for (const name of allowed) preferenceGroup(field(name));
  const control = field(gm ? 'processHere' : 'showSummaries');
  const group = control?.closest('.form-group');
  if (!group) return;
  const key = gm ? 'processor' : 'sharing';
  let status = group.querySelector(`[data-psh-${key}-status]`);
  if (!status) {
    status = document.createElement('p');
    status.className = 'hint';
    status.id = `psh-${key}-status`;
    status.setAttribute(`data-psh-${key}-status`, '');
    status.setAttribute('role', 'status');
    group.append(status);
    describe(control, status.id);
  }
  if (gm) refreshProcessorStatus(html);
  else status.textContent = game.settings.get(ID, 'visibility') === 'all' ? '' : 'The GM is not currently sharing AI summaries with players.';
}

Hooks.once('init', () => {
  if (!supported()) return;
  initSharing();
  const register = (key, options) => game.settings.register(ID, key, {
    config: key === 'showSummaries' ? !game.user?.isGM : gmFields.includes(key) && (!game.user || game.user.isGM), scope: 'client', ...options
  });
  register('visibility', {
    name: 'Spell summary visibility', hint: 'Choose who sees AI summaries. Chat permissions still apply, and players can hide summaries in their own chat.',
    scope: 'world', type: String, choices: { gm: 'GM Only', all: 'GM and Players' }, default: 'gm', onChange: safely(refreshVisibility)
  });
  register('showSummaries', {
    name: 'Show spell summaries in my chat', hint: 'Turn off to see original PF2e spell text in your chat. Other players’ views are unchanged.',
    scope: 'user', type: Boolean, default: true, onChange: safely(refreshVisibility)
  });
  register('processHere', {
    name: 'Manage summaries in this GM session', hint: 'Opt in to cache access and sharing, with or without AI. One GM session is selected. AI requests may cost money.',
    type: Boolean, default: false, onChange: safely(refreshSharing)
  });
  const locationChanged = safely(() => { invalidateConfigLocation(); refreshSharing(); });
  register('backend', { name: 'Cache and AI location', hint: 'This browser keeps local summaries and AI settings here. Shared server uses the configured server for compendium summaries and AI jobs.', type: String, choices: { local: 'This browser', shared: 'Shared server' }, default: 'local', onChange: locationChanged });
  register('serviceUrl', { name: 'Shared server base URL', hint: 'HTTPS (HTTP on loopback only), no trailing slash. Only used for shared server access.', type: String, default: '', onChange: locationChanged });
  Hooks.on('updateUser', (user, changes) => {
    if (user.id === game.user?.id && Object.hasOwn(changes, 'role')) invalidateConfigLocation();
  });
  for (const [key, name] of budgets) register(key, { name, hint: key.endsWith('Price') ? 'USD per million tokens. Zero means no price configured, not necessarily free.' : 'Zero disables this limit. Applies to local jobs.', type: Number, default: 0 });
  register('summaryPrompt', { config: false, type: String, default: '' });
  register('summaryPromptOverride', {
    name: 'Summary prompt', hint: 'Summary style only; rules safeguards always apply. Changed prompts need matching summaries; saving makes no requests.',
    type: String, default: 'legacy', onChange: safely(onSummaryPromptChange)
  });
  register('autoRequest', {
    name: 'Request AI results for new spells', hint: 'Off by default. New eligible cache misses can send spell descriptions to the AI provider. Requests and configured retries may cost money.',
    scope: 'world', type: Boolean, default: false
  });
  register('providerUrl', {
    name: 'Chat completions URL', hint: 'Browser-local provider URL for this GM. Full OpenAI-compatible chat/completions URL. HTTPS or HTTP loopback only; no credentials.',
    type: String, default: '', onChange: safely(refreshSharing)
  });
  register('model', { name: 'Provider model', hint: 'Browser-local model identifier accepted by your endpoint.', type: String, default: '', onChange: safely(refreshSharing) });
  register('reasoningEffort', {
    name: 'Reasoning effort', hint: 'Higher effort may increase latency and cost. Some models reject explicit effort; use Provider default if needed.',
    type: String, default: '', choices: effortChoices, onChange: safely(onDesignationChange)
  });
  register('requestTimeout', { name: 'Request timeout (seconds)', hint: 'Time limit per provider attempt (5–180 seconds).', type: Number, default: 60, range: { min: 5, max: 180, step: 1 } });
  register('retryOnce', { name: 'Retry new spell requests once', hint: 'Allow one short rate-limit retry or a corrective retry for missing spell controls. Corrective retries may incur extra charges.', type: Boolean, default: true });
  register('debugLogging', { name: 'Debug logging', hint: 'Log request attempts and spell outcomes in the processing GM’s browser only. No rules text, prompt, URL or credentials.', type: Boolean, default: false });
  register('concurrency', { name: 'Concurrent requests', hint: 'Shared limit for live and compendium requests.', type: Number, default: 2, range: { min: 1, max: 4, step: 1 } });
  game.settings.registerMenu(ID, 'cache', {
    name: 'Spell Cache', label: 'Open Spell Cache', hint: 'Choose this browser or a shared server, manage jobs and transfer cached results.',
    icon: 'fa-solid fa-book', type: CacheMenu, restricted: true
  });
  game.settings.registerMenu(ID, 'provider', {
    name: 'AI Provider', label: 'Configure AI Provider', hint: 'Set the endpoint, model, key and summary style.',
    icon: 'fa-solid fa-gear', type: ProviderConfig, restricted: true
  });
  game.settings.registerMenu(ID, 'limits', {
    name: 'Processing Limits', label: 'Configure Processing Limits', hint: 'Set timeouts, retries and job budgets.',
    icon: 'fa-solid fa-gauge', type: LimitsConfig, restricted: true
  });
  globalThis.document?.addEventListener('psh-processor-change', safely(() => refreshProcessorStatus()));
  globalThis.document?.addEventListener('psh-shared-token-change', invalidateConfigLocation);
  globalThis.document?.addEventListener('psh-shared-access-change', invalidateConfigLocation);
  globalThis.addEventListener?.('storage', event => {
    if (event.key === null || event.key.startsWith(`${ID}.serviceToken.`)) invalidateConfigLocation();
  });
  Hooks.on('renderSettingsConfig', safely(renderSettingsConfig));
  Hooks.on('renderChatMessageHTML', safely((message, root) => onRenderMessage(message, root)));
  Hooks.once('ready', () => {
    startLiveClock();
    startSharing();
    if (globalThis.document) startJobs();
    Hooks.on('createChatMessage', safely(onCreateMessage));
  });
});
