import { ID, cache, isDesignatedGM, saveImport, clearCache } from './runtime.js';
import { hasToken, saveToken, shared, service, remoteStatus, sharedSyncStatus, scheduleSharedSync, noteSharedInventoryWrite } from './remote.js';
import { validateProviderKey, validateProviderUrl } from './provider.js';
import { LimitsConfig, ProviderConfig } from './config.js';
import { scan, scanCurrent, submit, listJobs, action, sharedImportEntries, MAX_ITEMS, localReadiness, activityScope, listActivity, recordActivity, workflowGuard, sharedTokenStorageChanged } from './jobs.js';

const { ApplicationV2, HandlebarsApplicationMixin, DialogV2 } = foundry.applications.api;
const active = job => ['pending', 'running', 'paused'].includes(job?.state);
const jobName = job => job.force ? 'Overwrite job' : job.kind === 'bulk' ? 'Generate missing job' : 'Spell card job';
const duration = ms => {
  const seconds = Math.max(0, Math.floor(ms / 1000)) || 0;
  return seconds < 60 ? `${seconds} sec` : `${Math.floor(seconds / 60)} min ${seconds % 60} sec`;
};
const recovery = {
  'scan-failed': 'Could not finish the free scan. Check that the PF2e spells compendium and selected cache are available, then refresh spell inventory.',
  'submission-storage': 'Browser job storage did not save the job. No AI requests made. Check browser storage permissions and try again.',
  'submission-rejected': 'The shared server rejected this submission. No job accepted. Refresh status and inventory, then try a smaller batch or ask the server admin to check the service.',
  'submission-auth': 'The shared server denied this submission. No job accepted. Check the token in Cache settings and refresh status.',
  'submission-stale': 'Inventory, access or settings changed before submission. Refresh status and inventory before trying again.',
  'submission-config': 'Generation is not ready. Check the AI provider status and setup above. No job submitted.',
  'submission-prices': 'The cost limit requires both input and output prices. Check Processing Limits or ask the shared server admin. No job submitted.',
  'submission-circuit': 'Generation is paused after repeated provider errors. Ask the shared server admin to check provider settings. No job submitted.',
  'submission-rate': 'The shared provider is rate limited. Wait, then refresh status. No job submitted.',
  'submission-offline': 'Could not check shared server readiness. Check the connection and refresh status. No job submitted.',
  'submission-failed': 'Could not prepare the job. Refresh status, check for unfinished work, and refresh spell inventory before trying again.',
  'submission-unconfirmed': 'Submission receipt unconfirmed. Refresh status first. If a receipt is still unconfirmed, reconcile the same ID; do not start a new job.',
  'action-failed': 'Could not verify the job action. Refresh status before trying again.',
  'job-attention': 'This job needs attention. Check failure details and fix the reported issue before resuming or retrying.',
  failed: 'Job failed. Check failure details and fix the issue before retrying failed spells.',
  uncertain: 'Job outcome uncertain. Requests may have been billed. Review failure details before deciding whether to retry.'
};
const jobStage = state => ['pending', 'running', 'paused', 'submitted', 'pause', 'resume', 'cancel', 'retry'].includes(state) ? 'Processing' : 'Result';
const jobEvent = job => job.submissionUnconfirmed ? 'submission-unconfirmed' :
  job.state === 'paused' && (job.failed || job.uncertain || (job.reason && job.reason !== 'Paused.')) ? 'job-attention' : job.state;
// Shared services don't get to supply arbitrary diagnostic copy to this window.
const sharedJobReason = reason => {
  if (!reason) return '';
  if (typeof reason === 'string' && /^(Provider timed out|Provider denied access\. Check API key and model permissions|Provider rejected request\. Check provider settings|Provider rejected reasoning effort\. Try Provider default|Provider rate limit reached|Provider service failed|Provider network request failed|Provider returned malformed JSON|Provider reply incomplete or truncated|Provider reply exceeds size limit|Invalid model output structure|Invalid model placeholders|Check provider settings|Provider settings changed|Job budget reached or usage unavailable|Cost budget requires both input and output prices|Provider has insufficient credit\. Check billing|Five consecutive invalid provider responses\. Explicit resume or retry required|Previous request outcome unknown\. Explicit retry required|Paused|Job cancelled)\.$/.test(reason)) return reason;
  return 'The shared service did not provide a recognized reason. Check job status or ask the server admin.';
};
const activityLabels = {
  'scan-started': 'Started free inventory scan', 'scan-completed': 'Inventory scan completed; no AI requests made',
  'scan-cancelled': 'Inventory scan cancelled; no AI requests made',
  confirming: 'Opened cost confirmation', 'not-confirmed': 'No job submitted; no AI requests made',
  preparing: 'Preparing job', submitted: 'Job submitted', 'submission-unconfirmed': 'Submission not confirmed',
  sending: 'Sending shared submission', 'nothing-selected': 'No eligible spells selected; no AI requests made',
  ...recovery, pause: 'Requested pause', resume: 'Requested resume',
  cancel: 'Requested cancellation', retry: 'Requested retry', 'action-failed': 'Could not verify job action',
  pending: 'Job queued', running: 'Job running', paused: 'Job paused', completed: 'Job completed',
  failed: 'Job failed', uncertain: 'Job outcome uncertain', cancelled: 'Job cancelled'
};
const providerBlock = {
  config: 'AI provider is not configured for generation.',
  prices: 'The cost limit requires both input and output prices.',
  circuit: 'Generation is paused after repeated provider errors.',
  rate: 'The shared provider is rate limited. Wait, then refresh status.',
  unknown: 'The shared server reports generation unavailable but did not give a reason. Refresh status.'
};
const sharedAccess = {
  unknown: 'Shared access not checked', syncing: 'Checking shared access…', online: 'Shared server authorized',
  offline: 'Shared server unreachable. Check connection and refresh.', denied: 'Shared server denied access. Check the token.',
  'not-configured': 'Add a token under Cache settings.', legacy: 'Shared server authorized (older server)',
  error: 'Shared status unavailable. Check the server and refresh.'
};
const money = value => `$${Number(value).toFixed(4)}`;
const setting = key => game.settings.get(ID, key);
const gmIdentity = () => game.user?.isGM && game.user.id && game.world?.id ? JSON.stringify([game.user.id, game.world.id]) : null;
const savedConnection = () => ({ backend: setting('backend'), url: setting('serviceUrl') });
const sameConnection = (a, b) => a.backend === b.backend && a.url === b.url;
const urlHint = 'Enter a base URL using HTTPS (HTTP only for loopback), without credentials, a query, a fragment, /v1 or a trailing slash.';
function validServiceUrl(value) {
  const url = new URL(validateProviderUrl(value));
  if (!/^https?:\/\/[^/\\?#@]+(?:\/|$)/i.test(value) || /[\s\\?#]/.test(value) || value.endsWith('/') ||
      /\/v1(?:\/|$)/i.test(decodeURIComponent(url.pathname))) throw new Error(urlHint);
}

export class CacheMenu extends HandlebarsApplicationMixin(ApplicationV2) {
  static DEFAULT_OPTIONS = {
    classes: ['psh-cache-menu'],
    window: { title: 'Spell Cache', resizable: true },
    position: { width: 480, height: 'auto' },
    actions: {
      saveConnection() { return this.#connectionAction(true); },
      testConnection() { return this.#connectionAction(false); },
      process() { return this.#scan(); }, stopScan() { this.#stopScan(); },
      submit() { return this.#submit(false); }, overwrite() { return this.#submit(true); },
      refresh() { return this.#poll(true); },
      configureProvider() { if (this.#providerSetup() === 'configureProvider' && !this.#busy) return new ProviderConfig().render({ force: true }); },
    configureLimits() { if (this.#providerSetup() === 'configureLimits' && !this.#busy) return new LimitsConfig().render({ force: true }); },
    cacheSettings() {
      const panel = this.#node('[data-cache-settings]');
      if (panel) { panel.open = true; panel.querySelector('summary')?.focus(); }
    },
      pause() { return this.#action('pause'); }, resume() { return this.#action('resume'); },
      cancel() { return this.#action('cancel'); }, retry() { return this.#action('retry'); },
      clear() { return this.#clear(); }, export() { return this.#export(); },
      import() { return this.#import(false); }, migrate() { return this.#import(true); }
    }
  };
  static PARTS = { content: { template: `modules/${ID}/templates/cache-menu.hbs` } };
  #busy = false;
  #polling;
  #epoch = 0;
  #open = false;
  #timer;
  #location;
  #listeners;
  #connection;
  #writing = false;
  #scanResult;
  #scanController;
  #scanClock;
  #phase;
  #viewHistory = false;
  #mergeFor;
  #mergeEligible = false;
  #remote;
  #accessState;
  #lastStatus = 0;
  #total;
  #jobs = [];
  #selected = '';
  #activity = [];
  #loadError = false;
  #jobsLoaded = false;
  #status = { process: '', files: '', job: '' };

  #scope() { return JSON.stringify([gmIdentity(), shared(), shared() ? setting('serviceUrl') : '']); }
  #elected() {
    return this.#open && gmIdentity() && isDesignatedGM() && this.#node('[data-cache-controls]');
  }
  #allowed() {
    return this.#elected() && this.#scope() === this.#location &&
      (!this.#connection || (!this.#writing && this.#connectionCurrent() && !this.#dirty()));
  }
  #node(selector) { return this.element?.querySelector(selector); }
  #text(name, value) {
    const node = this.#node(`[data-value="${name}"]`);
    if (node && node.textContent !== String(value)) node.textContent = value;
  }
  #job() { return this.#jobs.find(job => job.id === this.#selected); }
  async _prepareContext() {
    return { gm: Boolean(gmIdentity()), allowed: Boolean(game.user?.isGM && isDesignatedGM()) };
  }
  #resetJobs() {
    this.#location = this.#scope();
    this.#scanController?.abort();
    this.#scanController = this.#scanClock = this.#phase = undefined;
    this.#viewHistory = false;
    this.#scanResult = this.#mergeFor = undefined; this.#mergeEligible = false;
    this.#jobs = []; this.#selected = ''; this.#activity = [];
    this.#remote = undefined; this.#accessState = undefined; this.#lastStatus = 0; this.#total = undefined;
    this.#status = { process: '', files: '', job: '' }; this.#loadError = this.#jobsLoaded = false;
  }
  async _onRender(context, options) {
    await super._onRender(context, options);
    clearInterval(this.#timer);
    clearInterval(this.#scanClock);
    this.#listeners?.abort();
    this.#scanController?.abort();
    this.#listeners = new AbortController();
    const listeners = { signal: this.#listeners.signal };
    this.#epoch++;
    this.#polling = undefined;
    this.#open = true;
    this.#resetJobs();
    this.#connection = undefined;
    const panel = this.#node('[data-cache-settings]');
    if (panel && gmIdentity()) {
      const backend = panel.querySelector('[data-field="backend"]');
      const url = panel.querySelector('[data-field="serviceUrl"]');
      const token = panel.querySelector('#psh-service-token');
      const forget = panel.querySelector('#psh-service-clear');
      const saved = savedConnection();
      backend.value = saved.backend === 'shared' ? 'shared' : 'local';
      url.value = saved.url ?? '';
      token.value = '';
      forget.checked = false;
      this.#connection = { panel, backend, url, token, forget, saved, identity: gmIdentity(), previousUrl: url.value };
      for (const event of ['input', 'change']) panel.addEventListener(event, () => this.#connectionChanged(), listeners);
    } else if (panel) panel.hidden = true;
    this.#node('[data-limit]')?.addEventListener('input', () => this.#refresh(), listeners);
    this.#node('[data-quantity]')?.addEventListener('change', () => this.#refresh(), listeners);
    this.#node('[data-jobs]')?.addEventListener('change', event => {
      this.#viewHistory = Boolean(event.target.value);
      this.#selected = event.target.value || this.#currentJob()?.id || '';
      this.#refresh();
    }, listeners);
    this.#node('[data-cache-tools]')?.addEventListener('toggle', () => void this.#checkMerge(), listeners);
    const doc = this.element.ownerDocument;
    doc.addEventListener('psh-processor-change', () => {
      if (!this.#allowed()) this.#scanController?.abort();
      this.#refresh();
    }, listeners);
    const invalidateShared = access => {
      if (!shared()) return;
      this.#accessState = access; this.#lastStatus = 0;
      this.#remote = undefined;
      this.#loadError = true;
      this.#jobs = []; this.#selected = '';
      this.#scanController?.abort();
      if (this.#busy && !this.#writing) this.#status.process = 'Shared access changed. Refresh status before trying again.';
      this.#refresh();
    };
    doc.addEventListener('psh-shared-access-change', () => {
      if (sharedSyncStatus().state === 'denied') invalidateShared('denied');
    }, listeners);
    doc.addEventListener('psh-shared-token-change', () => invalidateShared('unknown'), listeners);
    doc.defaultView?.addEventListener('storage', event => {
      if (sharedTokenStorageChanged(event)) invalidateShared('unknown');
    }, listeners);
    doc.defaultView?.addEventListener('online', () => {
      if (shared()) { this.#lastStatus = 0; void this.#poll(true); }
    }, listeners);
    doc.addEventListener('psh-shared-sync', () => this.#refresh(), listeners);
    doc.addEventListener('psh-inventory-change', () => this.#refresh(), listeners);
    this.#refresh();
    if (!gmIdentity()) return;
    this.#timer = setInterval(() => void this.#poll(), 2500);
    if (this.#allowed()) {
      const epoch = this.#epoch;
      const rows = await listActivity().catch(() => []);
      if (epoch !== this.#epoch || !this.#open) return;
      if (this.#allowed()) { this.#activity = rows; this.#refresh(); }
    }
    await this.#poll(true);
  }
  async _preClose(options) {
    this.#open = false;
    this.#epoch++;
    clearInterval(this.#timer);
    clearInterval(this.#scanClock);
    this.#listeners?.abort();
    this.#scanController?.abort();
    if (this.#connection) this.#connection.token.value = '';
    await super._preClose(options);
  }
  #connectionCurrent(expected = this.#connection.saved) {
    const config = this.#connection;
    return this.#open && !config.stale && config.panel.isConnected && gmIdentity() === config.identity &&
      sameConnection(savedConnection(), expected);
  }
  #dirty() {
    const { backend, url, token, forget, saved } = this.#connection;
    return backend.value !== saved.backend || (backend.value === 'shared' &&
      (url.value !== saved.url || Boolean(token.value) || forget.checked));
  }
  #connectionChanged() {
    const { backend, url, token, forget, previousUrl } = this.#connection;
    if (url.value !== previousUrl || backend.value !== 'shared') {
      this.#connection.previousUrl = url.value;
      token.value = '';
      forget.checked = false;
    }
    if (forget.checked) token.value = '';
    this.#text('connection-status', '');
    this.#refresh();
  }
  #refreshConnection() {
    if (!this.#connection) return;
    const { panel, backend, url, token, forget, saved, identity } = this.#connection;
    const sameGM = gmIdentity() === identity;
    if (!sameGM || (!this.#writing && !this.#connectionCurrent())) {
      this.#connection.stale = true;
      token.value = '';
      forget.checked = false;
    }
    panel.hidden = !sameGM;
    const sharedDraft = backend.value === 'shared';
    this.#node('[data-shared-connection]').hidden = !sharedDraft;
    const stale = this.#connection.stale;
    const retained = !stale && sharedDraft && url.value === saved.url && hasToken(saved.url);
    for (const control of panel.querySelectorAll('input, select, button')) control.disabled = stale || this.#busy;
    forget.disabled ||= !retained;
    token.disabled ||= forget.checked;
    this.#node('#psh-service-test').disabled ||= !sharedDraft || forget.checked;
    this.#text('token-status', forget.checked ? 'The saved token will be forgotten on save.' :
      retained ? 'A token is saved for this URL. Leave blank to keep it.' :
      saved.url && url.value !== saved.url ? 'The previous token will not carry over. Enter a token for the new URL to test it.' :
      'No token is saved for this URL. Enter a token to test it.');
    this.#text('connection-draft', stale ? 'Saved settings or GM session changed. Reopen Spell Cache to continue.' : this.#dirty() ? 'Unsaved changes. Save cache settings to apply them.' : '');
  }
  async #connectionAction(save) {
    const config = this.#connection;
    if (!config || this.#busy || !this.#connectionCurrent()) return;
    const { backend, url, token, forget, saved } = config;
    if (url.value !== config.previousUrl) this.#connectionChanged();
    const draft = { backend: backend.value, url: url.value, token: token.value, forget: forget.checked };
    if (!['local', 'shared'].includes(draft.backend) || (!save && draft.backend !== 'shared')) return;
    const isShared = draft.backend === 'shared';
    const sameUrl = draft.url === saved.url;
    let key = '';
    if (isShared) {
      try { validServiceUrl(draft.url); }
      catch { this.#text('connection-status', urlHint); url.focus(); return; }
      try { key = validateProviderKey(draft.token); }
      catch { this.#text('connection-status', 'Enter a valid shared server token.'); token.focus(); return; }
    }
    if (!save && (draft.forget || (!key && (!sameUrl || !hasToken(saved.url))))) {
      this.#text('connection-status', 'Enter a token for this URL before testing.');
      return;
    }
    const epoch = ++this.#epoch;
    let expected = saved;
    const current = () => epoch === this.#epoch && this.#connection === config && this.#connectionCurrent(expected) &&
      draft.backend === backend.value && draft.url === url.value && draft.token === token.value && draft.forget === forget.checked;
    const write = async (field, value, next) => {
      if (!current()) return false;
      await game.settings.set(ID, field, value);
      expected = next;
      return current();
    };
    const focused = this.element.ownerDocument.activeElement;
    this.#busy = true;
    this.#writing = save;
    this.#text('connection-status', save ? 'Saving cache settings…' : 'Testing shared connection…');
    this.#refresh();
    try {
      if (!save) {
        const result = await service('/v1/settings', { url: draft.url, token: key || undefined, signal: this.#listeners.signal });
        if (!current()) return;
        if (typeof result.admin !== 'boolean') throw new Error();
        this.#text('connection-status', `Connection successful. Token role: ${result.admin ? 'Admin' : 'Use only'}.${this.#dirty() ? ' Save cache settings to use this connection.' : ''}`);
        return;
      }
      // Foundry settings and browser token storage are not transactional. Stop on conflict; reopen to see what persisted.
      if (isShared && !sameUrl && !await write('serviceUrl', draft.url, { ...expected, url: draft.url })) return;
      if (draft.backend !== saved.backend && !await write('backend', draft.backend, { ...expected, backend: draft.backend })) return;
      if (!current()) return;
      if (isShared && (draft.forget || key || !sameUrl)) saveToken(draft.url, key, draft.forget || !key);
      config.saved = expected;
      token.value = '';
      forget.checked = false;
      this.#resetJobs();
      this.#text('connection-status', `Cache settings saved. Using ${isShared ? 'the shared server' : 'this browser'}.`);
    } catch (error) {
      if (current()) this.#text('connection-status', save ? 'Could not save cache settings. Check browser storage and try again.' :
        error?.category === 'auth' ? 'Shared server denied access. Check the token and permissions.' :
        'Could not connect. Check the base URL, server availability and browser network permissions.');
    } finally {
      this.#busy = this.#writing = false;
      if (this.#connection === config && !this.#connectionCurrent()) {
        this.#text('connection-status', save ? 'Save interrupted. Some changes may have been saved.' : 'Connection test interrupted.');
      } else if (epoch === this.#epoch && this.#node('[data-value="connection-status"]')?.textContent.endsWith('…')) {
        this.#text('connection-status', save ? 'Save interrupted. Check the settings before trying again.' : 'Connection test interrupted.');
      }
      this.#refresh();
      if (focused?.isConnected && focused.ownerDocument.activeElement === focused.ownerDocument.body && this.#connection === config && this.#connectionCurrent()) {
        (focused.disabled ? this.#node('[data-value="connection-status"]') : focused)?.focus();
      }
      if (save) await this.#poll(true);
    }
  }
  #refresh() {
    if (!this.element?.isConnected) return;
    this.#refreshConnection();
    const allowed = this.#allowed(), remote = shared(), reachable = !remote || Boolean(this.#remote);
    const blocked = !allowed || this.#busy || !reachable;
    for (const section of this.element.querySelectorAll('[data-cache-controls]')) section.hidden = !allowed;
    this.#text('backend', remote ? 'Shared server' : 'This browser');
    const role = this.#remote ? ` · ${this.#remote.admin ? 'Admin token' : 'Use token'}` : '';
    this.#text('access', allowed ? (remote ? `${sharedAccess[this.#accessState ?? 'unknown']}${role}` : 'This is the elected GM session') :
      !this.#elected() ? 'The elected GM session manages summaries. Enable Manage summaries in this GM session in Module Settings, then reopen.' :
      this.#connection?.stale ? 'Cache settings changed elsewhere. Reopen Spell Cache.' : 'Save or revert the cache settings draft to continue.');
    const readiness = remote ? this.#remote : localReadiness();
    const paid = this.#paid(readiness);
    const reason = readiness?.providerReason;
    const needsAdmin = remote && readiness && !readiness.admin && ['config', 'prices', 'circuit'].includes(reason);
    this.#text('provider-status', paid ? 'Configured for generation.' : !readiness ? 'Readiness unknown.' :
      reason ? `${providerBlock[reason]}${needsAdmin ? ' Ask the shared server admin to update the settings.' : ''}` :
      'This browser does not support local job locking.');
    const sync = this.#node('[data-value="sync-status"]');
    if (sync) {
      sync.hidden = !remote || !allowed;
      if (!sync.hidden) {
        const { state, lastSync, stale } = sharedSyncStatus();
        const label = this.#accessState === 'offline' || state === 'offline' ? 'Shared sync offline. Cached summaries may be stale.' :
          state === 'denied' ? 'Shared sync unavailable without authorization.' :
          this.#accessState === 'error' || state === 'error' ? 'Shared sync status error.' :
          state === 'legacy' ? 'Older server: shared sync is not supported.' : state === 'syncing' ? 'Syncing shared summaries…' :
          lastSync ? stale ? 'Shared sync is stale.' : 'Shared summaries synced.' : 'No successful shared sync yet.';
        this.#text('sync-status', `${label}${lastSync ? ` Last successful sync: ${new Date(lastSync).toLocaleString()}.` : ''}`);
      }
    }
    this.#text('count', !allowed || !reachable ? '—' : this.#total ?? (this.#remote?.legacy ? 'Not reported by this server' : '—'));
    const setup = this.#node('[data-provider-setup]'), setupAction = this.#providerSetup(readiness);
    if (setup) setup.hidden = !setupAction;
    for (const button of setup?.querySelectorAll('button') ?? []) {
      button.hidden = button.dataset.action !== setupAction;
      button.disabled = this.#busy;
    }
    if (!allowed) return;
    this.#text('job-lifetime', remote ? 'Shared jobs run even after Foundry closes.' : 'Keep this Foundry tab open for local jobs. You can close this window.');
    for (const control of this.element.querySelectorAll('[data-idle]')) control.disabled = blocked;
    const toggle = (selector, hidden, disabled = hidden) => {
      const control = this.#node(selector);
      if (control) { control.hidden = hidden; if ('disabled' in control) control.disabled = disabled; }
    };
    toggle('[data-action="refresh"]', false, this.#busy || this.#polling);
    toggle('[data-scan-cancel]', !this.#scanController);
    toggle('[data-action="stopScan"]', !this.#scanController, this.#scanController?.signal.aborted);
    toggle('[data-scan-progress]', !this.#scanController);
    toggle('[data-value="scan-elapsed"]', !this.#scanController);
    toggle('[data-action="clear"]', remote, blocked);
    toggle('[data-merge-local]', !remote || !this.#remote?.admin || !this.#mergeEligible ||
      this.#mergeFor !== this.#scanResult || !scanCurrent(this.#scanResult));
    const canImport = !blocked && (!remote || this.#remote?.admin);
    toggle('[data-import]', remote && !this.#remote?.admin);
    const importButton = this.#node('[data-action="import"]');
    if (importButton) importButton.disabled = !canImport;
    this.#text('transfer-access', remote && reachable && !this.#remote?.admin ? 'An admin token is required to import into the shared cache.' : '');
    const inventory = reachable && scanCurrent(this.#scanResult) ? this.#scanResult : undefined;
    toggle('[data-inventory]', !this.#scanResult);
    toggle('[data-custom]', this.#node('[data-quantity]')?.value !== 'custom');
    for (const name of ['total', 'eligible', 'cached', 'missing', 'duplicate', 'unsupported']) this.#text(`inventory-${name}`, inventory?.[name] ?? '—');
    const selection = this.#quantity(inventory?.missing);
    const overwrite = this.#quantity(inventory?.cached ?? 0);
    const another = this.#jobs.some(j => j.submissionUnconfirmed || active(j) && j.state !== 'paused' && j.kind === 'bulk');
    for (const [verb, chosen] of [['submit', selection], ['overwrite', overwrite]]) {
      const button = this.#node(`[data-action="${verb}"]`);
      if (button) button.disabled = Boolean(blocked || !paid || !this.#jobsLoaded || this.#loadError || chosen.error || chosen.count === 0 || another);
    }
    const amount = selection.count || selection.limit || (selection.limit === 0 ? 'all' : '');
    this.#text('submit-label', inventory?.missing === 0 ? 'No missing summaries' : `Generate ${amount ? `${amount} ` : ''}missing summaries`);
    this.#text('overwrite-label', overwrite.count ? `Overwrite ${overwrite.count} cached summaries` : 'Overwrite cached summaries');
    this.#text('quantity-status', selection.error || (another ? 'Manage the submitted job before starting another.' :
      inventory?.missing === 0 ? 'No eligible spell summaries are missing.' : 'Review the actual spell count and possible charges before generating.'));
    const last = this.#activity[0];
    const previouslyScanned = this.#scanResult || this.#activity.some(row => row.event === 'scan-completed');
    this.#text('scan', inventory ? 'Counts from the last completed scan.' : previouslyScanned ?
      'Inventory is stale or unavailable. Refresh spell inventory for current counts.' :
      'Inventory not scanned. Refresh spell inventory for free, or generate to scan first.');
    const selected = this.#job();
    const job = reachable && (this.#viewHistory || !last || last.id === selected?.id || active(selected)) ? selected : undefined;
    this.#showActivity(last, reachable ? this.#jobs.find(j => j.id === last?.id) ?? (!last || active(selected) ? selected : undefined) : undefined);
    const details = this.#node('[data-job-details]');
    if (details) details.hidden = !job;
    for (const node of details?.querySelectorAll('[data-received-job]') ?? []) node.hidden = Boolean(job?.submissionUnconfirmed);
    const progress = this.#node('[data-progress]');
    if (progress) {
      const total = Number(job?.total), pending = Number(job?.pending);
      progress.max = Number.isFinite(total) && total > 0 ? total : 1;
      if (job?.submissionUnconfirmed) progress.removeAttribute('value');
      else progress.value = Number.isFinite(total - pending) ? Math.max(0, total - pending) : 0;
    }
    const permitted = this.#verbs(job);
    for (const [verb, enabled] of Object.entries(permitted)) {
      toggle(`[data-action="${verb}"]`, !enabled, blocked || this.#loadError || !enabled ||
        (!paid && reason !== 'circuit' && ['resume', 'retry'].includes(verb) && !job?.submissionUnconfirmed));
    }
    this.#text('retry-label', job?.submissionUnconfirmed ? 'Reconcile submission' : 'Retry failures');
    for (const area of ['files', 'job']) this.#text(`${area}-status`, this.#status[area]);
    const select = this.#node('[data-jobs]');
    const labels = this.#jobs.map(j => [j.id, `${jobName(j)} · ${j.submissionUnconfirmed ? 'submission unconfirmed' : j.state} · ${j.completed}/${j.total} completed · ${j.id.slice(0, 8)}`]);
    toggle('[data-job-picker]', this.#loadError || !reachable || !labels.length);
    toggle('[data-value="job-list-state"]', !this.#loadError && (!this.#jobsLoaded || labels.length > 0));
    this.#text('job-list-state', this.#loadError ? 'Job list unavailable. Refresh status above.' : 'No jobs yet.');
    if (select && JSON.stringify(labels) !== select.dataset.options) {
      select.dataset.options = JSON.stringify(labels);
      select.replaceChildren(new Option('Follow current activity', ''), ...labels.map(([id, label]) => new Option(label, id)));
    }
    if (select) select.value = this.#viewHistory ? this.#selected : '';
    this.#text('job-refresh', this.#loadError ? `Could not refresh jobs. ${remote ? 'Check shared access and connection' : 'Check browser job storage'}, then refresh status.` : !this.#jobsLoaded ? 'Checking jobs…' : '');
    this.#text('job-state', job && !job.submissionUnconfirmed ? `${jobName(job)}: ${job.state}${this.#loadError ? ' (last known)' : ''}.` : '');
    for (const name of ['total', 'pending', 'skipped', 'failed', 'completed', 'uncertain']) this.#text(name, job?.[name] ?? '—');
    this.#text('usage', !job ? '' : !job.usageKnown ? 'The provider did not report complete usage. Requests may still be billed.' :
      `Reported usage: ${job.inputTokens} input / ${job.outputTokens} output tokens. ${job.costKnown ? `Estimated cost so far: ${money(job.cost)}.` : 'Total cost unknown; complete pricing was not recorded.'}`);
    const projecting = job?.state === 'running' && job.completed > 0 && job.pending > 0;
    const remaining = projecting ? job.pending / job.completed : 0;
    this.#text('eta', !job || job.submissionUnconfirmed ? '' : `Elapsed: ${duration(job.elapsedMs)}.` +
      (projecting && job.elapsedMs > 0 ? ` Estimated time remaining: ${duration(job.elapsedMs * remaining)}.` : '') +
      (projecting && job.usageKnown && job.costKnown && !job.failed && !job.uncertain ? ` Estimated cost remaining: ${money(job.cost * remaining)} at recorded prices.` : ''));
    this.#text('reason', job?.submissionUnconfirmed ? '' : remote ? sharedJobReason(job?.reason) : job?.reason ?? '');
    const reasons = job?.failures?.slice(0, 30).map((f, i) => remote ? `Failure ${i + 1}: ${sharedJobReason(f.reason)}` : `${f.name}: ${f.reason}`) ?? [];
    toggle('[data-failure-details]', !reasons.length);
    this.#renderList('[data-failures]', reasons);
    this.#renderList('[data-activity]', this.#activity.map(row => `${new Date(row.at).toLocaleString()} — ${activityLabels[row.event]}${row.id ? ` (${row.id.slice(0, 8)})` : ''}`), 'No activity in this location yet.');
  }
  #currentJob() {
    return this.#jobs.find(job => job.submissionUnconfirmed) ?? this.#jobs.find(job => ['pending', 'running'].includes(job.state)) ??
      this.#jobs.find(job => job.id === this.#activity[0]?.id) ?? this.#jobs.find(active) ?? this.#jobs[0];
  }
  #showActivity(last, job) {
    let stage = '', detail;
    if (this.#phase) {
      stage = this.#phase;
      detail = this.#status.process;
    } else if (last && (!job || last.id !== job.id || last.event === 'action-failed')) {
      stage = jobStage(last.event);
      detail = {
        'scan-started': 'Scan interrupted. Refresh spell inventory; no AI requests made.',
        confirming: 'Cost confirmation interrupted. No job submitted; no AI requests made.',
        preparing: last.id ? 'Submission interrupted. Refresh status to check for a received job.' : 'Preparation interrupted. Refresh status before trying again.',
        sending: recovery['submission-unconfirmed'],
        submitted: 'Job was accepted. Refresh status to check its progress.'
      }[last.event] ?? recovery[last.event] ?? `${activityLabels[last.event]}.`;
      if (this.#loadError && last.id && !recovery[last.event] && !['sending', 'preparing', 'submitted'].includes(last.event)) detail = `Last known: ${detail}`;
    } else if (job) {
      const event = jobEvent(job);
      stage = jobStage(job.state);
      detail = recovery[event] ?? `${activityLabels[event]}.`;
    } else {
      detail = this.#loadError || this.#polling ? 'No saved activity in this location.' : 'No jobs or activity yet. Refresh spell inventory to get started.';
    }
    this.#text('stage', stage ? `${stage} — ` : '');
    this.#text('workflow', detail);
  }
  #notify(event) { if (this.#allowed()) globalThis.ui?.notifications?.error?.(`Spell Cache: ${recovery[event]}`); }
  #renderList(selector, values, empty) {
    const list = this.#node(selector), key = JSON.stringify(values);
    if (!list || list.dataset.values === key) return;
    list.dataset.values = key;
    list.replaceChildren(...(empty && !values.length ? [empty] : values).map(value => {
      const item = list.ownerDocument.createElement('li');
      item.textContent = value;
      return item;
    }));
  }
  #paid(readiness = shared() ? this.#remote : localReadiness()) { return readiness?.ready === true && (shared() || Boolean(globalThis.navigator?.locks)); }
  #providerSetup(readiness = shared() ? this.#remote : localReadiness()) {
    if (!this.#allowed()) return;
    if (shared() && ['denied', 'not-configured'].includes(this.#accessState)) return 'cacheSettings';
    if (shared() && !readiness?.admin) return;
    if (readiness?.providerReason === 'prices') return 'configureLimits';
    if (['config', 'circuit'].includes(readiness?.providerReason)) return 'configureProvider';
  }
  #verbs(job) {
    const settled = !job?.inFlight;
    return {
      pause: ['pending', 'running'].includes(job?.state) && job.pending > 0,
      resume: job?.state === 'paused' && job.pending > 0 && settled,
      cancel: active(job),
      retry: settled && (job?.submissionUnconfirmed || job && !['pending', 'running', 'completed'].includes(job.state) &&
        (!shared() || job.state !== 'cancelled') && (job.failed > 0 || job.uncertain > 0))
    };
  }
  #quantity(available) {
    const choice = this.#node('[data-quantity]')?.value ?? '25';
    const limit = choice === 'all' ? 0 : Number(choice === 'custom' ? this.#node('[data-limit]')?.value : choice);
    if (choice !== 'all' && (!Number.isInteger(limit) || limit < 1 || limit > MAX_ITEMS)) return { error: `Enter a whole number from 1 to ${MAX_ITEMS}.` };
    const count = available === undefined ? undefined : Math.min(available, limit || available);
    return count > MAX_ITEMS ? { error: `Choose at most ${MAX_ITEMS} spells per job.` } : { count, limit };
  }
  async #activityEvent(identity, event, id) {
    const before = await listActivity(identity).catch(() => this.#activity);
    if (before[0]?.event !== event || (id && before[0].id !== id)) await recordActivity(identity, event, id);
    const rows = await listActivity(identity).catch(() => before);
    if (this.#allowed() && activityScope() === identity) {
      this.#activity = rows[0]?.event === event ? rows : [{ event, id, at: Date.now() }, ...rows].slice(0, 30);
      this.#refresh();
    }
  }
  async #poll(force = false) {
    if (!this.#allowed()) { this.#refresh(); return; }
    if (this.#busy || this.#polling) return;
    const poll = this.#polling = {};
    this.#refresh();
    const epoch = this.#epoch, identity = activityScope(), remote = shared(), guard = workflowGuard();
    const current = () => epoch === this.#epoch && this.#allowed() && guard();
    try {
      if (force || Date.now() - this.#lastStatus >= 10000) {
        this.#lastStatus = Date.now();
        if (remote) {
          if (!this.#remote) { this.#accessState = 'syncing'; this.#refresh(); }
          try {
            const status = await remoteStatus(this.#listeners.signal);
            if (!current()) return;
            this.#remote = status;
            this.#accessState = status.legacy ? 'legacy' : 'online';
            this.#total = status.total;
          } catch (error) {
            if (!current()) return;
            this.#remote = undefined;
            this.#accessState = !hasToken() ? 'not-configured' : error?.category === 'auth' ? 'denied' :
              ['network', 'timeout'].includes(error?.category) ? 'offline' : 'error';
          }
        } else {
          const total = await cache.count().catch(() => 'Unavailable');
          if (!current()) return;
          this.#total = total;
        }
      }
      let rows = await listActivity(identity).catch(() => []);
      if (!current()) return;
      this.#activity = rows;
      if (remote && !this.#remote) { this.#loadError = true; return; }
      const jobs = await listJobs();
      if (!current()) return;
      for (const job of jobs) {
        const event = jobEvent(job), previous = this.#jobs.find(row => row.id === job.id);
        const seen = rows.find(row => row.id === job.id);
        if (['failed', 'uncertain', 'job-attention'].includes(event) &&
          (previous ? jobEvent(previous) !== event : seen && seen.event !== event)) this.#notify(event);
        if (rows[0]?.id === job.id && !job.submissionUnconfirmed && ![event, 'action-failed'].includes(rows[0].event)) await recordActivity(identity, event, job.id);
      }
      rows = await listActivity(identity).catch(() => rows);
      if (!current()) return;
      if (remote && jobs.some(job => job.completed > (this.#jobs.find(previous => previous.id === job.id)?.completed ?? job.completed))) noteSharedInventoryWrite();
      this.#activity = rows;
      this.#jobs = jobs;
      void this.#checkMerge();
      if (!this.#viewHistory || !jobs.some(job => job.id === this.#selected)) {
        this.#viewHistory = false;
        this.#selected = this.#currentJob()?.id ?? '';
      }
      this.#loadError = false;
      this.#jobsLoaded = true;
    } catch (error) {
      if (current()) {
        this.#loadError = true;
        if (remote && ['network', 'timeout'].includes(error?.category)) {
          this.#accessState = 'offline';
          this.#remote = undefined;
        }
      }
    } finally { if (this.#polling === poll) { this.#polling = undefined; this.#refresh(); } }
  }
  async #run(area, pending, task) {
    if (this.#busy || !this.#allowed() || shared() && !this.#remote) return;
    const epoch = ++this.#epoch, identity = activityScope(), guard = workflowGuard();
    const current = () => epoch === this.#epoch && this.#allowed() && guard();
    const focused = this.element.ownerDocument.activeElement;
    this.#busy = true;
    this.#status[area] = pending; this.#refresh();
    try { await task(current, identity); }
    catch (error) {
      if (!current()) return;
      if (area === 'process') {
        await this.#activityEvent(identity, 'submission-failed');
        this.#notify('submission-failed');
        return;
      }
      this.#status[area] = error?.category === 'auth' ? 'Shared access denied. Check the token in Cache settings.' :
        area === 'files' ? 'Could not complete the transfer. Check the file format, cache access and size limits, then try again.' :
        'Could not complete the request. Check permissions, connection and provider settings.';
    }
    finally {
      this.#busy = false;
      if (area === 'process') this.#phase = undefined;
      if (this.#status[area] === pending) this.#status[area] = '';
      this.#refresh();
      if (focused?.isConnected && focused.ownerDocument.activeElement === focused.ownerDocument.body && this.#allowed()) {
        (focused.disabled ? this.#node(area === 'process' ? '[data-process-status]' : `[data-value="${area}-status"]`) : focused)?.focus();
      }
      void this.#poll(area === 'files');
    }
  }
  async #confirm(title, content, label) {
    const epoch = this.#epoch;
    return await DialogV2.confirm({ classes: ['psh-cache-dialog'], window: { title }, content, modal: true, rejectClose: false, yes: { label, default: false }, no: { label: 'Back', default: true } }) && epoch === this.#epoch && this.#allowed();
  }
  #stopScan() {
    if (!this.#scanController || !this.#allowed()) return;
    this.#scanController.abort();
    this.#status.process = 'Cancelling scan…';
    this.#refresh();
  }
  #scan() { return this.#run('process', 'Reading the spell compendium index…', (current, identity) => this.#inventory(current, identity)); }
  async #inventory(current, identity) {
    const controller = new AbortController();
    this.#scanController = controller;
    this.#phase = 'Scanning';
    const started = performance.now();
    const elapsed = () => this.#text('scan-elapsed', `Elapsed: ${duration(performance.now() - started)}.`);
    elapsed();
    this.#scanClock = setInterval(elapsed, 1000);
    const clock = this.#scanClock;
    const progress = this.#node('[data-scan-progress]');
    progress?.removeAttribute('value');
    this.#status.process = 'Reading the spell compendium index…';
    this.#refresh();
    await this.#activityEvent(identity, 'scan-started');
    try {
      const result = await scan({ signal: controller.signal, current, onProgress: (done, total) => {
        if (!current()) return;
        this.#status.process = `Scanning spells: ${done} of ${total} checked.`;
        if (progress) { progress.max = total || 1; progress.value = done; }
        this.#showActivity();
      } });
      if (current()) {
        this.#scanResult = result;
        this.#status.process = 'Scan complete. No AI requests were made.';
        void this.#checkMerge();
      }
      await this.#activityEvent(identity, 'scan-completed');
      return current() ? result : undefined;
    } catch {
      const stopped = controller.signal.aborted;
      await this.#activityEvent(identity, stopped ? 'scan-cancelled' : 'scan-failed');
      if (!stopped && this.#allowed() && activityScope() === identity) this.#notify('scan-failed');
    } finally {
      clearInterval(clock);
      if (this.#scanController === controller) this.#scanController = this.#scanClock = undefined;
      this.#refresh();
    }
  }
  #submit(force) {
    return this.#run('process', 'Checking spell inventory…', async (current, identity) => {
      if (!this.#paid() || !this.#jobsLoaded || this.#loadError || this.#jobs.some(j => j.submissionUnconfirmed || ['pending', 'running'].includes(j.state) && j.kind === 'bulk')) return;
      let result = this.#scanResult;
      if (!scanCurrent(result)) {
        if (force || this.#quantity().error) return;
        result = await this.#inventory(current, identity);
      }
      if (!result || !current()) return;
      const { count, limit, error } = this.#quantity(force ? result.cached : result.missing);
      if (!count) { if (!error) await this.#activityEvent(identity, 'nothing-selected'); return; }
      this.#phase = 'Awaiting confirmation';
      this.#status.process = 'Review the spell count, destination and possible charge.';
      await this.#activityEvent(identity, 'confirming');
      if (!current() || !await this.#confirm(force ? 'Overwrite cached spell summaries?' : 'Generate missing spell summaries?',
        `<p>Up to <strong>${count}</strong> ${force ? 'cached' : 'missing'} spell summaries in ${shared() ? 'the shared cache' : 'this browser’s cache'}. ${force ? 'Successful results replace existing summaries. ' : 'Existing summaries will not be overwritten. '}The AI provider may charge for these requests and retries. The total charge is not known in advance.</p>`,
        force ? 'Overwrite summaries' : 'Generate summaries')) {
        if (current()) this.#status.process = `${activityLabels['not-confirmed']}.`;
        await this.#activityEvent(identity, 'not-confirmed');
        return;
      }
      if (!current()) return;
      this.#phase = 'Submitting';
      this.#status.process = 'Checking readiness and saving the submission…';
      await this.#activityEvent(identity, 'preparing');
      try {
        const job = await submit(result, { force, overwriteOnly: force, limit, current });
        if (!current()) return;
        this.#jobs = [job, ...this.#jobs.filter(j => j.id !== job.id)]; this.#selected = job.id;
        this.#viewHistory = false;
        await this.#activityEvent(identity, job.submissionUnconfirmed ? 'submission-unconfirmed' : 'submitted', job.id);
        if (job.submissionUnconfirmed) this.#notify('submission-unconfirmed');
      } catch (error) {
        const reason = error.providerReason;
        const event = Object.hasOwn(recovery, error.event) ? error.event :
          ['prices', 'circuit', 'rate'].includes(reason) ? `submission-${reason}` :
          ({ changed: 'submission-stale', config: 'submission-config', auth: 'submission-auth', network: 'submission-offline', timeout: 'submission-offline' })[error.category] ?? 'submission-failed';
        if (this.#allowed() && activityScope() === identity) {
          await this.#activityEvent(identity, event);
          this.#notify(event);
          this.#lastStatus = 0;
        }
      }
    });
  }
  #action(verb) {
    return this.#run('job', 'Checking job status…', async (current, identity) => {
      const job = this.#job();
      if (!job || this.#loadError || !this.#verbs(job)[verb]) return;
      const reconcileOnly = Boolean(job.submissionUnconfirmed);
      if (verb === 'cancel' && !await this.#confirm('Cancel selected job?', '<p>Stop pending work. In-flight requests may still finish and be billed. Cached results are kept.</p>', 'Cancel job')) return;
      if (verb === 'retry' && !await this.#confirm(reconcileOnly ? 'Reconcile unconfirmed submission?' : 'Retry failed or uncertain spells?', reconcileOnly ?
        '<p>Check for the original job first. If it is missing, send the same submission ID. This will not retry requests in an existing job. A newly accepted job can incur AI charges.</p>' :
        '<p>Retry failed and uncertain requests without replaying completed spells. Uncertain requests may already have been billed; retrying can charge you again.</p>', reconcileOnly ? 'Check or resend same ID' : 'Retry requests')) return;
      if (!current()) return;
      if (['resume', 'retry'].includes(verb) && !reconcileOnly && !this.#paid() && this.#remote?.providerReason !== 'circuit') {
        this.#status.job = 'See AI provider status above before resuming or retrying.'; return;
      }
      await this.#activityEvent(identity, verb, job.id);
      try {
        const updated = await action(job.id, verb, { current, reconcileOnly });
        if (current()) {
          this.#jobs = this.#jobs.map(j => j.id === updated.id ? updated : j);
          this.#status.job = updated.submissionUnconfirmed ? 'Submission still unconfirmed. Refresh status to check for the original job.' : `Job updated: ${updated.state}.`;
        }
        const event = jobEvent(updated);
        await this.#activityEvent(identity, event, job.id);
        if (recovery[event]) this.#notify(event);
      } catch (error) {
        if (current()) {
          this.#loadError = true;
          this.#lastStatus = 0;
          this.#status.job = providerBlock[error.providerReason] ?? '';
        }
        await this.#activityEvent(identity, 'action-failed', job.id);
        this.#notify('action-failed');
      }
    });
  }
  #clear() {
    return this.#run('files', 'Checking cache location…', async current => {
      if (shared() || !await this.#confirm('Clear this browser’s cache?', '<p>Delete local summaries across worlds in this browser. This never clears the shared cache. Export a backup first. Rebuilding may cost money.</p>', 'Clear local cache')) return;
      if (!current()) return;
      await clearCache();
      if (current()) { this.#scanResult = undefined; this.#status.files = 'Local cache cleared.'; }
    });
  }
  #export() {
    return this.#run('files', 'Preparing cache backup…', async current => {
      const remote = shared();
      if (remote && !await this.#confirm('Export shared cache?', '<p>Download summaries from the shared server. The export may contain summaries from other campaigns.</p>', 'Export shared JSON')) return;
      if (!current()) return;
      const data = remote ? await service('/v1/export') : await cache.exportData();
      if (!current()) return;
      foundry.utils.saveDataToFile(JSON.stringify(data, null, 2), 'application/json', `pf2e-chat-card-clarity-${remote ? 'shared-' : ''}cache.json`);
      this.#status.files = 'Cache JSON exported.';
    });
  }

  async #checkMerge() {
    const result = this.#scanResult;
    if (!this.#node('[data-cache-tools]')?.open || !this.#allowed() || !shared() || !this.#remote?.admin ||
        !scanCurrent(result) || this.#mergeFor === result) return;
    this.#mergeFor = result; this.#mergeEligible = false;
    const current = () => this.#allowed() && this.#remote?.admin && this.#scanResult === result && scanCurrent(result);
    try {
      const data = await cache.exportData();
      if (!current()) return;
      const entries = await sharedImportEntries(result, data.entries, { signal: this.#listeners.signal, current });
      if (current()) this.#mergeEligible = entries.length > 0;
    } catch { /* Do not advertise migration without evidence of an eligible entry. */ }
    this.#refresh();
  }
  #import(migrate) {
    return this.#run('files', migrate ? 'Reading this browser’s cache…' : 'Reading cache JSON…', async (current, identity) => {
      const remote = shared(), input = this.#node('[data-file]');
      if (migrate && (!remote || !this.#remote?.admin || !this.#mergeEligible || this.#mergeFor !== this.#scanResult || !scanCurrent(this.#scanResult))) return;
      let data;
      if (migrate) data = await cache.exportData();
      else {
        const file = input.files[0];
        if (!file || file.size > 20 * 1024 * 1024) { this.#status.files = 'Choose a cache JSON file up to 20 MiB.'; return; }
        data = JSON.parse(await file.text());
      }
      if (!current()) return;
      if (!Array.isArray(data?.entries) || (remote ? data.version !== 4 : ![3, 4].includes(data.version))) {
        this.#status.files = remote ? 'Shared imports require a version 4 cache.' : 'Choose a version 3 or 4 cache export.'; return;
      }
      const supplied = data.entries.length;
      if (remote) {
        const signal = this.#listeners.signal;
        const status = await remoteStatus(signal);
        if (!current()) return;
        if (!status.admin) { this.#status.files = 'An admin token is required to import into the shared cache.'; return; }
        this.#status.files = 'Checking file entries against public PF2e spells and the shared cache…';
        this.#refresh();
        const fresh = await scan({ signal, current });
        const entries = await sharedImportEntries(fresh, data.entries, { signal, current });
        if (!current()) return;
        this.#scanResult = fresh;
        if (!entries.length) { this.#status.files = 'Nothing to import. Only missing summaries matching public PF2e spells are eligible.'; return; }
        data = { version: 4, entries };
      }
      const skipped = migrate ? 0 : supplied - data.entries.length;
      const label = migrate ? 'Merge missing local entries' : 'Import cache';
      if (!await this.#confirm(`${label}?`, `<p>${data.entries.length} entries will be submitted to ${remote ? 'the shared server and accessible to connected campaigns' : 'this browser’s cache'}. Existing entries are kept. ${skipped ? `${skipped} entries already present or ineligible will not be sent. ` : ''}No AI requests.</p>`, label)) return;
      if (!current()) return;
      if (remote) {
        const status = await remoteStatus(this.#listeners.signal);
        if (!current()) return;
        if (!status.admin || activityScope() !== identity) { this.#status.files = 'Shared admin permission changed. No entries sent.'; return; }
      }
      const added = remote ? (await service('/v1/import', { method: 'POST', body: data, signal: this.#listeners.signal })).added : await saveImport(data);
      if (remote) scheduleSharedSync();
      if (!current()) return;
      if (!migrate) input.value = '';
      this.#scanResult = undefined;
      this.#status.files = `Added ${added} cache entries.${migrate ? ' Local cache kept.' : ''}`;
    });
  }
}
