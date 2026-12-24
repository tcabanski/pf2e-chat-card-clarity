import { ID, cache, isDesignatedGM, saveImport, clearCache, canGenerate } from './runtime.js';
import { shared, service } from './remote.js';
import { scan, submit, listJobs, action } from './jobs.js';

const { ApplicationV2, HandlebarsApplicationMixin, DialogV2 } = foundry.applications.api;
const active = job => ['pending', 'running', 'paused'].includes(job?.state);
const duration = ms => `${Math.ceil(ms / 60000)} min`;
const money = value => `$${Number(value).toFixed(4)}`;

export class CacheMenu extends HandlebarsApplicationMixin(ApplicationV2) {
  static DEFAULT_OPTIONS = {
    classes: ['psh-cache-menu'],
    window: { title: 'Spell Cache', resizable: true },
    position: { width: 480, height: 'auto' },
    actions: {
      process() { return this.#scan(false); }, force() { return this.#scan(true); },
      sample() { return this.#submit(true); }, submit() { return this.#submit(false); },
      refresh() { return this.#run('process', () => this.#load()); },
      pause() { return this.#action('pause'); }, resume() { return this.#action('resume'); },
      cancel() { return this.#action('cancel'); }, retry() { return this.#action('retry'); },
      clear() { return this.#clear(); }, export() { return this.#export(false); },
      import() { return this.#import(false); }, remoteExport() { return this.#export(true); },
      remoteImport() { return this.#import(true); }, migrate() { return this.#import(true, true); }
    }
  };
  static PARTS = { content: { template: `modules/${ID}/templates/cache-menu.hbs` } };
  #busy = false;
  #polling = false;
  #epoch = 0;
  #open = false;
  #timer;
  #location;
  #scanResult;
  #force = false;
  #jobs = [];
  #selected = '';
  #sample;
  #loadError = false;
  #status = { process: '', files: '' };

  #scope() { return JSON.stringify([game.world?.id, game.user?.id, shared(), shared() ? game.settings.get(ID, 'serviceUrl') : '']); }
  #allowed() { return this.#open && Boolean(this.#node('[data-cache-controls]')) && game.user?.isGM && isDesignatedGM() && this.#scope() === this.#location; }
  #node(selector) { return this.element?.querySelector(selector); }
  #text(name, value) {
    const node = this.#node(`[data-value="${name}"]`);
    if (node && node.textContent !== String(value)) node.textContent = value;
  }
  #job() { return this.#jobs.find(job => job.id === this.#selected); }
  async _prepareContext() { return { allowed: Boolean(game.user?.isGM && isDesignatedGM()) }; }
  async _onRender(context, options) {
    await super._onRender(context, options);
    clearInterval(this.#timer);
    this.#open = true;
    this.#location = this.#scope();
    this.#scanResult = undefined; this.#jobs = []; this.#sample = undefined; this.#selected = '';
    this.#status = { process: '', files: '' }; this.#loadError = false;
    this.#node('[data-limit]')?.addEventListener('input', () => this.#refresh());
    this.#node('[data-jobs]')?.addEventListener('change', event => { this.#selected = event.target.value; this.#refresh(); });
    this.#refresh();
    if (!this.#allowed()) return;
    this.#timer = setInterval(() => this.#poll(), 2500);
    await this.#poll();
    await this.#refreshCount();
  }
  async _preClose(options) {
    this.#open = false;
    this.#epoch++;
    clearInterval(this.#timer);
    await super._preClose(options);
  }
  #refresh() {
    if (!this.element?.isConnected) return;
    const allowed = this.#allowed(), blocked = !allowed || this.#busy;
    for (const section of this.element.querySelectorAll('[data-cache-controls]')) section.hidden = !allowed;
    this.#text('access', allowed ? '' : 'Cache access or location changed. Reopen this window after checking Module Settings.');
    if (!allowed) return;
    this.#node('[data-shared-files]').hidden = !shared();
    this.#text('backend', shared() ? 'Shared server' : 'This browser');
    for (const control of this.element.querySelectorAll('[data-idle]')) control.disabled = blocked;
    const paid = shared() || canGenerate();
    this.#text('job-lifetime', shared() ? 'Shared jobs continue after Foundry closes.' : 'Local jobs need this Foundry tab open, not this window.');
    this.#text('provider-status', paid ? '' : 'Cache-only mode: configure a local AI provider in Module Settings to start, resume or retry jobs. Scanning and cache transfers do not require AI.');
    const available = this.#scanResult?.items.length ?? 0;
    const input = this.#node('[data-limit]');
    const limit = Number(input?.value);
    for (const control of this.element.querySelectorAll('[data-scan]')) {
      const sample = control.dataset.action === 'sample';
      const count = Math.min(available, sample ? 25 : limit || available);
      const valid = sample || (input?.value && Number.isInteger(limit) && limit >= 0 && limit <= 5000 && count <= 5000);
      control.disabled = blocked || !paid || !available || !valid;
      const label = `${sample ? 'Run sample' : 'Start job'}${this.#force ? ' (overwrite cached)' : ''}${available && valid ? ` · up to ${count}` : ''} · may cost money`;
      if (control.textContent !== label) control.textContent = label;
    }
    const job = this.#job();
    const details = this.#node('[data-job-details]');
    if (details) details.hidden = !job;
    const progress = this.#node('[data-progress]');
    if (progress) {
      const total = Number(job?.total), pending = Number(job?.pending);
      progress.max = Number.isFinite(total) && total > 0 ? total : 1;
      progress.value = Number.isFinite(total - pending) ? Math.max(0, total - pending) : 0;
    }
    const permitted = { pause: ['pending', 'running'].includes(job?.state), resume: job?.state === 'paused', cancel: active(job), retry: !!job && !active(job) && (job.failed > 0 || job.uncertain > 0) };
    for (const [verb, enabled] of Object.entries(permitted)) this.#node(`[data-action="${verb}"]`).disabled = blocked || this.#loadError || !enabled || (!paid && ['resume', 'retry'].includes(verb));
    this.#text('process-status', this.#status.process);
    this.#text('files-status', this.#status.files);
    this.#text('scan', this.#scanResult ? `${this.#force ? 'Force scan' : 'Missing-spell scan'}: ${this.#scanResult.total} total · ${this.#scanResult.skipped} skipped · ${this.#scanResult.items.length} pending.` : 'Scan first to see totals, skipped and pending spells.');
    const select = this.#node('[data-jobs]');
    const labels = this.#jobs.map(j => [j.id, `${j.kind} · ${j.state} · ${j.completed}/${j.total} completed · ${j.id.slice(0, 8)}`]);
    if (JSON.stringify(labels) !== select.dataset.options) {
      select.dataset.options = JSON.stringify(labels);
      select.replaceChildren(...(labels.length ? labels.map(([id, label]) => new Option(label, id)) : [new Option('No recent jobs', '')]));
    }
    select.value = this.#selected;
    this.#text('job-state', `${job ? `${job.kind} job: ${job.state}` : 'No job selected.'}${this.#loadError ? ' — Status unavailable; showing last known data. Refresh after checking the connection.' : ''}`);
    for (const name of ['total', 'pending', 'skipped', 'failed', 'completed', 'uncertain']) this.#text(name, job?.[name] ?? '—');
    this.#text('usage', !job ? 'Usage and cost: —' : job.usageKnown ? `Reported usage: ${job.inputTokens} input / ${job.outputTokens} output tokens. Recorded cost: ${money(job.cost)} (configured prices; zero may mean unconfigured).` : 'Usage or cost unknown: provider did not report complete usage. Requests may still be billed.');
    const processed = job ? job.completed + job.failed + job.uncertain : 0;
    this.#text('eta', job ? `Elapsed: ${duration(job.elapsedMs)}. ${job.state === 'running' && processed > 0 ? `Estimated remaining: ${duration(job.elapsedMs / processed * job.pending)}.` : 'Remaining time not available.'}` : '');
    const sample = this.#jobs.find(j => j.id === this.#sample?.id);
    const remaining = Math.max(0, (this.#sample?.pending ?? 0) - (sample?.completed ?? 0));
    this.#text('estimate', sample?.state === 'completed' && sample.completed > 0 ? `Sample projection for ${remaining} remaining spells: ${sample.usageKnown ? money(sample.cost / sample.completed * remaining) : 'cost unknown'}, about ${duration(sample.elapsedMs / sample.completed * remaining)}. Rough estimate; actual usage and time vary.` : '');
    this.#text('reason', job?.reason ?? '');
    const failures = this.#node('[data-failures]');
    const reasons = job?.failures?.map(f => `${f.name}: ${f.reason}`) ?? [];
    if (JSON.stringify(reasons) !== failures.dataset.reasons) {
      failures.dataset.reasons = JSON.stringify(reasons);
      failures.replaceChildren(...(reasons.length ? reasons : ['No failure details reported.']).map(reason => { const item = document.createElement('li'); item.textContent = reason; return item; }));
    }
  }
  async #refreshCount() {
    if (!this.#allowed()) return;
    const count = await cache.count().catch(() => 'Unavailable');
    if (this.#allowed()) this.#text('count', count);
  }
  async #load() {
    const epoch = this.#epoch;
    const jobs = await listJobs();
    if (!this.#allowed() || epoch !== this.#epoch) return;
    this.#jobs = jobs;
    if (!this.#jobs.some(j => j.id === this.#selected)) this.#selected = this.#jobs[0]?.id ?? '';
    this.#loadError = false;
  }
  async #poll() {
    if (!this.#allowed()) { this.#refresh(); return; }
    if (this.#busy || this.#polling) return;
    this.#polling = true;
    const epoch = this.#epoch;
    try { await this.#load(); }
    catch { if (epoch === this.#epoch) this.#loadError = true; }
    finally { this.#polling = false; this.#refresh(); }
  }
  async #run(area, task) {
    if (this.#busy || !this.#allowed()) return;
    this.#epoch++;
    const focused = this.element.ownerDocument.activeElement;
    this.#busy = true;
    this.#status[area] = 'Working…'; this.#refresh();
    try { await task(); }
    catch {
      if (area === 'process') this.#loadError = true;
      this.#status[area] = 'Could not complete the request. Check Module Settings, permissions and server availability. Refresh jobs before retrying; a request may already have succeeded.';
    }
    finally {
      this.#busy = false;
      if (this.#status[area] === 'Working…') this.#status[area] = '';
      this.#refresh();
      if (focused?.isConnected && focused.ownerDocument.activeElement === focused.ownerDocument.body && this.#allowed()) {
        (focused.disabled ? this.#node(`[data-value="${area}-status"]`) : focused)?.focus();
      }
      await this.#refreshCount();
    }
  }
  async #confirm(title, content, label) {
    const epoch = this.#epoch;
    return await DialogV2.confirm({ classes: ['psh-cache-dialog'], window: { title }, content, modal: true, rejectClose: false, yes: { label, default: false }, no: { label: 'Back', default: true } }) && epoch === this.#epoch && this.#allowed();
  }
  #scan(force) {
    return this.#run('process', async () => {
      this.#scanResult = undefined; this.#force = force; this.#refresh();
      const result = await scan({ force });
      if (!this.#allowed()) return;
      this.#scanResult = result;
      this.#status.process = result.items.length ? (canGenerate() ? 'Scan complete. Choose a sample or start a job.' : 'Scan complete. Configure a local AI provider to start jobs.') : 'Scan complete. No pending spells.';
    });
  }
  #submit(sample) {
    return this.#run('process', async () => {
      const result = this.#scanResult;
      if (!result?.items.length) return;
      if (!canGenerate()) { this.#status.process = 'Configure a local AI provider to start jobs.'; return; }
      const input = this.#node('[data-limit]');
      const limit = sample ? 25 : Number(input.value);
      if (!sample && (!input.value || !Number.isInteger(limit) || limit < 0 || limit > 5000)) { this.#status.process = 'Enter a maximum from 0 to 5000.'; return; }
      const count = Math.min(result.items.length, limit || result.items.length);
      if (count > 5000) { this.#status.process = 'Choose a maximum of 5000 spells per job.'; return; }
      if (!await this.#confirm(this.#force ? 'Overwrite cached summaries?' : 'Start spell summary job?', `<p>Maximum: ${count} spells${limit === 0 ? ' (all pending)' : ''}, ${shared() ? 'through the shared server' : 'through the browser-local provider'}. ${this.#force ? 'This repeats AI requests for cached spells and overwrites their summaries on success. ' : ''}AI requests may be billed; retries may cost extra.</p>`, `${sample ? 'Run sample' : 'Start job'}${this.#force ? ' and overwrite' : ''}`)) return;
      if (!canGenerate()) { this.#status.process = 'Configure a local AI provider to start jobs.'; return; }
      this.#scanResult = undefined;
      const job = await submit(result, { force: this.#force, limit });
      if (!this.#allowed()) return;
      this.#jobs = [job, ...this.#jobs.filter(j => j.id !== job.id)]; this.#selected = job.id;
      if (sample) this.#sample = { id: job.id, pending: result.items.length };
      this.#status.process = 'Job submitted. Scan again for another batch after this job finishes.';
    });
  }
  #action(verb) {
    return this.#run('process', async () => {
      const job = this.#job();
      if (!job || this.#loadError) return;
      if (verb === 'cancel' && !await this.#confirm('Cancel selected job?', '<p>Stop pending work. In-flight requests may still finish or be billed. Cached results are kept.</p>', 'Cancel job')) return;
      if (verb === 'retry' && !await this.#confirm('Retry failures?', '<p>Retry failed or uncertain requests. Uncertain requests may already have been billed; retrying may charge you again.</p>', 'Retry failures')) return;
      if (!this.#allowed()) return;
      if (['resume', 'retry'].includes(verb) && !canGenerate()) { this.#status.process = 'Configure a local AI provider to resume or retry jobs.'; return; }
      const updated = await action(job.id, verb);
      if (!this.#allowed()) return;
      this.#jobs = this.#jobs.map(j => j.id === updated.id ? updated : j);
      this.#status.process = `Job updated: ${updated.state}.`;
    });
  }
  #clear() {
    return this.#run('files', async () => {
      if (!await this.#confirm('Clear local cache?', '<p>Delete summaries across worlds in this browser only. This never clears the shared cache. Export a backup first. Rebuilding may cost money.</p>', 'Clear local cache')) return;
      await clearCache(); this.#scanResult = undefined; this.#status.files = 'Local cache cleared.';
    });
  }
  #export(remote) {
    return this.#run('files', async () => {
      if (remote && (!shared() || !await this.#confirm('Export shared cache?', '<p>Download shared summaries from the server to this browser. The export may contain summaries from other campaigns.</p>', 'Export shared JSON'))) return;
      const data = remote ? await service('/v1/export') : await cache.exportData();
      if (!this.#allowed()) return;
      foundry.utils.saveDataToFile(JSON.stringify(data, null, 2), 'application/json', `pf2e-chat-card-clarity-${remote ? 'shared-' : ''}cache.json`);
      this.#status.files = 'Cache JSON exported.';
    });
  }
  #import(remote, migrate = false) {
    return this.#run('files', async () => {
      let data;
      const input = this.#node('[data-file]');
      if (migrate) data = await cache.exportData();
      else {
        const file = input.files[0];
        if (!file || file.size > 20 * 1024 * 1024) { this.#status.files = 'Choose a cache JSON file up to 20 MiB.'; return; }
        data = JSON.parse(await file.text());
      }
      if (!this.#allowed()) return;
      if (!Array.isArray(data?.entries) || (remote ? data.version !== 4 : ![3, 4].includes(data.version))) { this.#status.files = remote ? 'Shared imports require a version 4 cache.' : 'Choose a version 3 or 4 cache export.'; return; }
      if (remote) {
        if (!shared()) return;
        if (data.entries.some(entry => !entry || !/^s4:[0-9a-f]{64}$/.test(entry.hash) || !entry.summary)) {
          this.#status.files = 'Shared imports require version 4 spell hashes and summaries. Process legacy entries locally first.'; return;
        }
        data = { version: 4, entries: data.entries.map(({ hash, summary }) => ({ hash, summary })) };
        const settings = await service('/v1/settings');
        if (!this.#allowed()) return;
        if (!settings.admin) { this.#status.files = 'An admin token is required to import into the shared cache.'; return; }
      }
      if (!await this.#confirm(migrate ? 'Copy local cache to shared server?' : `Import ${remote ? 'shared' : 'local'} cache?`, `<p>${data.entries.length} entries ${migrate ? 'from this browser' : 'from the selected file'} will be submitted to ${remote ? 'the shared server, accessible to connected campaigns' : 'the local cache'}. Only missing entries are added; existing entries are not overwritten. No AI requests.</p>`, migrate ? 'Copy to shared' : 'Import cache')) return;
      const added = remote ? (await service('/v1/import', { method: 'POST', body: data })).added : await saveImport(data);
      if (!migrate) input.value = '';
      this.#scanResult = undefined; this.#status.files = `Cache imported. Added ${added} entries.${migrate ? ' Local cache kept.' : ''}`;
    });
  }
}
