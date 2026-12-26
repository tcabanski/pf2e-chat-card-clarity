import { ID, cache, isDesignatedGM, maintain, libraryCleared, bindFailureCopy, failureDiagnosticsEnabled } from './runtime.js';
import { LibraryError, MAX_IMPORT_BYTES, parseLibrary } from './storage.js';
import { scan, scanCurrent, submit, listJobs, action, workflowGuard, localReadiness, jobCostWarning, jobFailureReason, withIdleJobs, matchingRitualHashes } from './jobs.js';
import { ProviderError, safeReason, failureStructure } from './provider.js';

const { ApplicationV2, HandlebarsApplicationMixin, DialogV2 } = foundry.applications.api;
const identity = () => game.user?.isGM && game.world?.id && game.user.id ? JSON.stringify([game.world.id, game.user.id]) : null;
const working = job => ['pending', 'running'].includes(job.state);
const duration = ms => `${Math.floor(ms / 60000)}m ${Math.floor(ms / 1000) % 60}s`;
const text = (node, value) => { if (node.textContent !== value) node.textContent = value; };
const counts = ({ added, replaced, unchanged, legacySkipped }) => `${added} added · ${replaced} replaced · ${unchanged} unchanged${legacySkipped ? ` · ${legacySkipped} legacy-only skipped` : ''}`;
const busyJob = job => working(job) || job.inFlight > 0;
const jobDate = new Intl.DateTimeFormat(undefined, { dateStyle: 'medium', timeStyle: 'medium' });
const jobName = job => `${job.force ? 'Replacement' : 'Generation'} job, ${jobDate.format(job.created)}`;
const jobState = job => job.waiting ? 'Waiting' : ({ pending: 'Queued', running: 'Running', paused: 'Paused', cancelled: 'Cancelled', completed: 'Completed', failed: 'Failed', uncertain: 'Stopped — request uncertain' })[job.state] ?? 'Stopped';
const jobCounts = job => `${job.completed} saved · ${job.failed} failed · ${job.skipped} skipped · ${job.pending} remaining · ${job.uncertain} uncertain.`;
const status = (label, done, total, started = Date.now()) => ({ label, done, total, started });
const confirm = (title, body, label) => DialogV2.confirm({ classes: ['psh-cache-dialog'], window: { title }, content: `<p>${body}</p>`, modal: true, rejectClose: false, yes: { label, default: false }, no: { label: 'Cancel', default: true } });
const escapeText = value => {
  const node = document.createElement('span');
  node.textContent = value;
  return node.innerHTML;
};
let state;

export class CacheMenu extends HandlebarsApplicationMixin(ApplicationV2) {
  static DEFAULT_OPTIONS = { classes: ['psh-cache-menu'], window: { title: 'Spell Library', resizable: true }, position: { width: 540, height: 'auto' } };
  static PARTS = { content: { template: `modules/${ID}/templates/cache-menu.hbs` } };
  #view;
  async _prepareContext() { return { id: this.id }; }
  async _preClose(options) { this.#view?.abort(); await super._preClose(options); }
  async _onRender(context, options) {
    await super._onRender(context, options);
    this.#view?.abort();
    const view = this.#view = new AbortController(), { signal } = view;
    const root = this.element.querySelector('[data-library]'), find = key => root.querySelector(`[data-${key}]`);
    const button = verb => root.querySelector(`[data-do="${verb}"]`);
    const scope = identity(), sameScope = () => scope && identity() === scope;
    if (!state || state.scope !== scope) state = { scope };
    const session = state;
    let jobs = [], jobError = '', polling = false;
    const quantity = find('quantity'), file = find('file'), jobPanel = find('job-panel'), jobList = find('jobs'), activeJob = find('active-job');
    let jobsReady = false;
    const jobBlocks = () => !jobsReady || Boolean(jobError) || jobs.some(busyJob);
    const checkIdle = async () => {
      jobs = await listJobs();
      if (jobs.some(busyJob)) throw new LibraryError('Pause or cancel the active job and wait for in-flight requests and saves to finish.');
    };
    const listen = (el, event, handler) => el.addEventListener(event, handler, { signal });

    const jobSignatures = new WeakMap();
    const updateJobs = (list, rows, primary = false) => {
      for (const [i, job] of rows.entries()) {
        const { id, state, failures } = job;
        if (!list.children[i]) list.append(document.createElement('section'));
        const row = list.children[i];
        const verbs = working(job) ? ['pause', 'cancel'] : state === 'completed' ? [] : [
          ...(job.pending && state !== 'cancelled' ? ['resume'] : []),
          ...(job.failed || job.uncertain ? ['retry'] : []),
          ...(state !== 'cancelled' ? ['cancel'] : []),
        ];
        const signature = JSON.stringify([id, verbs, jobBlocks(), Boolean(session.busy), failures]);
        if (jobSignatures.get(row) !== signature) {
          const focused = row.contains(document.activeElement) && document.activeElement;
          const focus = focused && (focused.dataset.verb || focused.closest('[data-failure-details]') && 'copy-failures');
          jobSignatures.set(row, signature);
          const heading = document.createElement('h3');
          heading.tabIndex = -1;
          const copy = document.createElement('p'), buttons = document.createElement('div');
          buttons.className = 'form-footer psh-actions';
          for (const verb of verbs) {
            const el = document.createElement('button');
            el.type = 'button'; el.dataset.verb = verb; el.dataset.id = id;
            el.textContent = { pause: 'Pause', cancel: 'Cancel job', resume: 'Resume…', retry: 'Retry failures…' }[verb];
            el.disabled = Boolean(session.busy || jobBlocks() && ['resume', 'retry'].includes(verb));
            buttons.append(el);
          }
          buttons.hidden = !verbs.length;
          row.replaceChildren(heading, copy, buttons);
          if (failures.length) {
            const panel = document.createElement('div'), controls = document.createElement('div');
            panel.dataset.failureDetails = '';
            const detail = document.createElement('details'), label = document.createElement('summary'), list = document.createElement('ul');
            const line = failure => `${failure.state === 'uncertain' ? 'Uncertain' : 'Failed'} — ${failure.name}: ${jobFailureReason(failure)}`;
            label.textContent = failures.length > 20 ? `Failure details (first 20 of ${failures.length})` : 'Failure details';
            detail.append(label, list);
            for (const failure of failures.slice(0, 20)) { const item = document.createElement('li'); item.textContent = line(failure); list.append(item); }
            const copyButton = document.createElement('button'), feedback = document.createElement('p'), fallback = document.createElement('textarea');
            copyButton.type = 'button'; copyButton.dataset.copyFailures = ''; copyButton.textContent = 'Copy failure details';
            feedback.setAttribute('role', 'status');
            fallback.setAttribute('aria-label', 'Failure details to copy');
            fallback.readOnly = fallback.hidden = true;
            controls.append(detail, copyButton);
            panel.append(controls, feedback, fallback);
            row.append(panel);
            const current = () => !signal.aborted && sameScope() && isDesignatedGM() && root.contains(copyButton) && !copyButton.closest('[hidden], details:not([open])');
            bindFailureCopy(copyButton, feedback, fallback, current, () => {
              const extended = failureDiagnosticsEnabled();
              return failures.flatMap(failure => [line(failure), extended && failureStructure(failure.receipt)].filter(Boolean)).join('\n');
            });
          }
          if (focus) ((row.dataset.id === id && row.querySelector(focus === 'copy-failures' ? '[data-copy-failures]' : `[data-verb="${focus}"]:enabled`)) || (primary ? find('activity') : heading)).focus();
          row.dataset.id = id;
        }
        row.children[0].hidden = primary;
        row.children[1].hidden = primary;
        text(row.children[0], `${jobName(job)} — ${jobState(job)}`);
        text(row.children[1], [jobCounts(job), job.reason].filter(Boolean).join(' '));
      }
      while (list.children.length > rows.length) list.lastElementChild.remove();
    };

    const render = () => {
      if (signal.aborted) return;
      const gm = Boolean(sameScope()), elected = gm && isDesignatedGM();
      if (!elected) { jobs = []; jobError = ''; }
      const current = !elected && session.activity?.job ? undefined : session.activity;
      const job = jobs.find(busyJob) ?? jobs[0];
      const showingJob = Boolean(job && (current?.job || !current || !session.busy && (working(job) || job.inFlight)));
      const done = showingJob ? job.total - job.pending : current?.done;
      const total = showingJob ? job.total : current?.total;
      const progress = find('progress');
      progress.hidden = !gm || !showingJob && (!current || current.total === undefined && !session.busy);
      if (total) progress.value = Math.round(100 * done / total);
      else progress.removeAttribute('value');
      const elapsed = showingJob ? job.elapsedMs : current ? (current.finished ?? Date.now()) - current.started : 0;
      const rate = showingJob && elapsed > 0 ? done * 60000 / elapsed : 0;
      const throughput = rate > 0 ? `${rate < 0.1 ? '<0.1' : rate.toFixed(1)} spells/min processed. ` : '';
      const eta = total && elapsed > 0 && done > 0 && done < total && (showingJob ? working(job) && !job.waiting : session.busy) ? ` · about ${duration(elapsed * (total - done) / done)} left` : '';
      const fraction = total ? `${done}/${total} (${progress.value}%)` : '';
      const idle = elected ? 'No active work.' : 'Only the elected GM can import or generate. Opt in under Configure Settings.';
      const headline = showingJob ? [`${jobName(job)} — ${jobState(job)}.`, fraction, job.waiting || job.reason].filter(Boolean).join(' ')
        : current ? [current.label, fraction].filter(Boolean).join(' ') : idle;
      const metrics = showingJob ? `${jobCounts(job)} ${job.inFlight} active${job.capacity ? ` / ${job.capacity} capacity` : ''}. ${throughput}${!working(job) && job.inFlight ? 'Waiting for in-flight requests and saves to settle. ' : ''}Cost so far: ${job.costKnown ? `about $${job.cost.toFixed(4)} (reported usage)` : 'unknown'}. ` : '';
      text(find('activity'), gm ? jobError && !session.busy ? jobError : headline : 'Only GMs can open the Spell Library.');
      text(find('metrics'), gm ? metrics + (!progress.hidden ? `Elapsed ${duration(elapsed)}${eta}.` : '') : '');
      text(find('result'), gm && (showingJob || jobError) && current?.finished && (!current.job || current.error) ? `Last action: ${current.label}` : '');
      find('gm').hidden = !gm;
      find('processor').hidden = !elected;
    find('clear-library').hidden = !elected;
    button('clear').disabled = !elected || Boolean(session.busy) || jobBlocks();
      button('import').disabled = !elected || Boolean(session.busy) || jobBlocks();
      button('export').disabled = Boolean(session.busy);
      for (const verb of ['scan', 'generate', 'overwrite']) button(verb).disabled = Boolean(session.busy) || jobBlocks();
      button('stop').hidden = !session.scanning || session.scanning.signal.aborted;
      find('custom-group').hidden = quantity.value !== 'custom';
      const inventory = session.inventory;
      text(find('inventory'), !inventory ? 'No inventory scanned.' : !scanCurrent(inventory) ? 'Counts will refresh before the next generation job.' : `${inventory.missing} missing · ${inventory.cached} saved · ${inventory.duplicate} duplicate descriptions · ${inventory.unsupported} unsupported`);
      const older = jobs.filter(row => row !== job);
      activeJob.hidden = !job || !showingJob && session.busy;
      updateJobs(activeJob, job ? [job] : [], showingJob);
      const disclosure = find('active-spells');
      const names = showingJob ? job.activeSpells : [];
      if (!names.length && disclosure.contains(document.activeElement)) find('activity').focus();
      disclosure.hidden = !names.length;
      const list = disclosure.lastElementChild;
      if (names.length !== list.children.length || names.some((name, i) => list.children[i].textContent !== name)) {
        list.replaceChildren(...names.map(name => {
          const item = document.createElement('li');
          item.textContent = name;
          return item;
        }));
      }
      jobPanel.hidden = !elected || !older.length;
      if (jobPanel.open || jobList.childElementCount) updateJobs(jobList, older);
    };

    const poll = async () => {
      if (polling || signal.aborted) return;
      polling = true;
      try {
        if (sameScope() && isDesignatedGM()) { jobs = await listJobs(); jobsReady = true; jobError = ''; }
      } catch { jobs = []; jobError = 'Job checkpoints unavailable. Check browser storage and reopen the library before submitting more work.'; }
      finally { polling = false; render(); }
    };
    const run = async (label, task) => {
      if (!sameScope() || session.busy) return;
      session.busy = true;
      session.activity = status(label);
      render();
      try { await task(); }
      catch (error) {
        session.activity = { ...status(error instanceof LibraryError ? error.message : error instanceof ProviderError ? safeReason(error)
          : 'Could not complete the action. Check Foundry permissions and browser storage, then try again.'), job: jobs.some(busyJob), error: true };
      }
      finally { session.busy = false; session.activity.finished = Date.now(); if (!signal.aborted) { render(); void poll(); } }
    };
    const scanInventory = async current => {
      const controller = session.scanning = new AbortController(), started = Date.now();
      session.activity = status('Scanning spell inventory (no AI)…', undefined, undefined, started);
      render();
      try {
        session.inventory = await scan({ current, signal: controller.signal, onProgress(done, total) {
          session.activity = status('Scanning spell inventory (no AI)…', done, total, started); render();
        } });
        session.activity = status('Inventory ready. No AI requests made.', session.inventory.total, session.inventory.total, started);
        return session.inventory;
      } catch (error) {
        if (!controller.signal.aborted) throw error;
        session.activity = status('Scan cancelled. No AI requests made.');
      } finally { session.scanning = undefined; }
    };
    const generate = force => run('Preparing generation…', async () => {
      const current = workflowGuard(true);
      await checkIdle();
      const limit = quantity.value === 'custom' ? find('custom').valueAsNumber : Number(quantity.value);
      if (!Number.isSafeInteger(limit) || limit < 0 || limit > 5000 || quantity.value === 'custom' && limit === 0) throw new LibraryError('Enter a quantity from 1 to 5,000.');
      const inventory = scanCurrent(session.inventory) ? session.inventory : await scanInventory(current);
      if (!inventory) return;
      const available = force ? inventory.cached : inventory.missing;
      const selected = limit ? Math.min(limit, available) : available;
      if (!selected) { session.activity = status('No eligible spells selected. No AI requests made.'); return; }
      const ready = localReadiness();
      if (!ready.ready) throw new LibraryError(ready.providerReason === 'prices' ? 'Set both prices in Processing Limits to use a cost limit.' : 'Configure a provider before generating.');
      session.activity = status('Waiting for paid generation confirmation…'); render();
      if (signal.aborted || !current() || !await confirm(force ? 'Replace saved summaries?' : 'Generate missing summaries?', `${selected} ${selected === 1 ? 'spell' : 'spells'}. Spell rules go to your configured provider. Requests and allowed retries may cost money. ${force ? 'Valid results replace saved summaries with the same hash.' : 'Existing summaries are kept.'} ${jobCostWarning()}`, force ? 'Generate replacements' : 'Generate summaries')) {
        session.activity = status('No job submitted. No AI requests made.'); return;
      }
      if (signal.aborted || !current()) throw new ProviderError('changed');
      const queued = await submit(inventory, { force, limit, current });
      jobs = [queued, ...jobs.filter(job => job.id !== queued.id)];
      session.activity = { ...status('Job queued.'), job: true };
    });
    listen(button('scan'), 'click', () => void run('Preparing scan…', async () => { await checkIdle(); await scanInventory(workflowGuard()); }));
    listen(button('stop'), 'click', () => { session.scanning?.abort(); find('activity').focus(); render(); });
    listen(button('generate'), 'click', () => void generate(false));
    listen(button('overwrite'), 'click', () => void generate(true));
    listen(quantity, 'change', render);
    listen(button('export'), 'click', () => void run('Reading world summaries…', async () => {
      const data = await cache.exportData();
      if (!sameScope()) throw new LibraryError('World or GM access changed. Export cancelled.');
      const blob = new Blob([JSON.stringify(data)], { type: 'application/json' });
      const url = URL.createObjectURL(blob), link = document.createElement('a');
      link.href = url; link.download = 'pf2e-spell-library-v4.json'; link.click();
      setTimeout(() => URL.revokeObjectURL(url), 1000);
      session.activity = status(`Exported ${data.entries.length} saved versions.`);
    }));
    listen(button('clear'), 'click', () => void run('Checking saved summaries…', async () => {
      const allowed = workflowGuard();
      const current = () => !signal.aborted && sameScope() && allowed();
      const plan = await cache.planClear(current);
      if (!plan.count) { session.activity = status('No verified summaries to clear in this world. Nothing changed.'); return; }
      session.activity = status('Waiting for clear confirmation…'); render();
      const count = `${plan.count} saved ${plan.count === 1 ? 'summary' : 'summaries'}`;
      if (!current() || !await confirm('Clear spell library?', `Permanently delete ${count} from this world (${escapeText(plan.world)}) only? To keep a copy, cancel and use Export JSON first. No AI requests.`, 'Clear spell library')) {
        session.activity = status('Clear cancelled. No summaries changed.'); return;
      }
      if (!current()) throw new ProviderError('changed');
      const result = await maintain(() => withIdleJobs(() => cache.applyClear(plan)));
      if (result.attempted) libraryCleared();
      session.activity = { ...status(result.reason
        ? `Clear stopped: ${result.deleted} deleted · ${result.remaining} not verified deleted. ${result.reason}`
        : `Cleared ${count} from this world.`), error: Boolean(result.reason) };
    }));
    listen(button('import'), 'click', () => { if (isDesignatedGM() && !session.busy && !jobBlocks()) file.click(); });
    listen(file, 'change', () => {
      const selected = file.files[0]; file.value = '';
      if (!selected) return;
      void run('Checking JSON, PF2e rituals, and saved versions…', async () => {
        const allowed = workflowGuard();
        const current = () => !signal.aborted && allowed();
        await checkIdle();
        if (selected.size > MAX_IMPORT_BYTES) throw new LibraryError('Choose a JSON file of at most 32 MiB.');
        let json;
        try { json = new TextDecoder('utf-8', { fatal: true }).decode(await selected.arrayBuffer()); }
        catch { throw new LibraryError('Choose a readable UTF-8 JSON file. No entries were written.'); }
        const entries = parseLibrary(json);
        const rituals = await matchingRitualHashes(entries.map(entry => entry.hash), current);
        const plan = await cache.planImport({ version: 4, entries: entries.filter(entry => !rituals.has(entry.hash)) }, current);
        const ritualCount = `${rituals.size} ${rituals.size === 1 ? 'ritual entry' : 'ritual entries'}`;
        if (!current() || !await confirm('Import spell summaries?', `${plan.added} to add, ${plan.replaced} to replace, ${plan.unchanged} unchanged.${plan.legacySkipped ? ` ${plan.legacySkipped} legacy-only entries will be skipped.` : ''} ${ritualCount} will be skipped. Unmentioned versions stay as they are. No AI requests.`, 'Import JSON')) {
          session.activity = status('Import cancelled. No summaries changed.'); return;
        }
        const total = entries.length, started = Date.now();
        const report = value => {
          session.activity = status(`${counts(value)} · ${ritualCount} skipped${value.reason ? ` · ${value.remaining} not verified. ${value.reason}` : '.'}`, total - value.remaining, total, started);
          render();
        };
        await checkIdle();
        if (signal.aborted || !current()) throw new ProviderError('changed');
        report(await maintain(() => cache.applyImport(plan, report)));
      });
    });
    listen(jobPanel, 'toggle', render);
    listen(root, 'click', event => {
      const control = event.target.closest('button[data-verb]');
      if (!control || control.disabled) return;
      const { verb, id } = control.dataset, paid = ['resume', 'retry'].includes(verb);
      find('activity').focus();
      void run('Checking job…', async () => {
        const current = workflowGuard(paid);
        if (paid) {
          await checkIdle();
          if (!await confirm(verb === 'retry' ? 'Retry failed spells?' : 'Resume generation?', `Pending or retried provider requests may cost money. An uncertain request may already have been charged. ${jobCostWarning()}`, verb === 'retry' ? 'Retry failures' : 'Resume job')) { session.activity = status('Job unchanged.'); return; }
        }
        if (signal.aborted || !current()) throw new ProviderError('changed');
        const updated = await action(id, verb, { current });
        jobs = jobs.map(job => job.id === id ? updated : job);
        session.activity = { ...status('Job updated.'), job: true };
      });
    });
    listen(document, 'psh-processor-change', () => { render(); void poll(); });
    listen(document, 'psh-inventory-change', render);
    const timer = setInterval(() => { render(); void poll(); }, 1000);
    signal.addEventListener('abort', () => clearInterval(timer), { once: true });
    render(); void poll();
  }
}
