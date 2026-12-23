import { cache, isDesignatedGM, summaryMode, processCompendium, saveImport, clearCache } from "./runtime.js";
import { safeReason } from './provider.js';

const { ApplicationV2, HandlebarsApplicationMixin, DialogV2 } = foundry.applications.api;

export class CacheMenu extends HandlebarsApplicationMixin(ApplicationV2) {
  static DEFAULT_OPTIONS = {
    classes: ["psh-cache-menu"],
    window: { title: "Spell Cache", resizable: true },
    position: { width: 460, height: "auto" },
    actions: {
      process() { return this.#process(false); },
      force() { return this.#process(true); },
      cancel() {
        this.#cancel();
        this.element.querySelector('[data-value="process-status"]')?.focus();
      },
      clear() { return this.#clear(); },
      export() { return this.#export(); },
      import() { return this.#import(); }
    }
  };

  static PARTS = {
    content: { template: "modules/pf2e-spell-highlighter/templates/cache-menu.hbs" }
  };

  #busy = false;
  #controller;
  #progress = {};
  #status = { process: "No compendium run in this window yet.", files: "" };

  async _prepareContext() {
    return {
      allowed: isDesignatedGM()
    };
  }

  async _onRender(context, options) {
    await super._onRender(context, options);
    this.#refresh();
    await this.#refreshCount();
  }

  async _preClose(options) {
    this.#cancel();
    await super._preClose(options);
  }

  #refresh() {
    const root = this.element;
    if (!root?.isConnected) return;
    const allowed = isDesignatedGM();
    const update = (name, value) => {
      const node = root.querySelector(`[data-value="${name}"]`);
      if (node && node.textContent !== String(value)) node.textContent = value;
    };
    const mode = summaryMode();
    update("mode", mode ? "Summaries" : "Highlights");
    const clear = root.querySelector('[data-action="clear"]');
    if (clear) clear.textContent = mode ? "Clear summaries" : "Clear highlights";
    if (!allowed) update("count", "—");
    for (const [area, status] of Object.entries(this.#status)) {
      update(`${area}-status`, allowed ? status : "Only the designated GM can manage this cache. Reopen this menu after changing designation.");
    }
    for (const name of ["total", "pending", "skipped", "failed", "completed"]) {
      update(name, allowed ? (this.#progress[name] ?? "—") : "—");
    }
    for (const control of root.querySelectorAll("[data-idle]")) {
      control.disabled = !allowed || this.#busy;
    }
    const cancel = root.querySelector('[data-action="cancel"]');
    if (cancel) cancel.disabled = !allowed || !this.#controller || this.#controller.signal.aborted;
  }

  async #refreshCount() {
    if (!isDesignatedGM() || !this.element?.isConnected) return;
    const node = this.element.querySelector('[data-value="count"]');
    if (!node) return;
    const mode = summaryMode();
    const count = await cache.count(mode).catch(() => "Unavailable");
    if (isDesignatedGM() && node.isConnected && summaryMode() === mode) node.textContent = count;
  }

  async #run(area, failure, task) {
    if (this.#busy || !isDesignatedGM()) return this.#refresh();
    const focused = this.element.ownerDocument.activeElement;
    this.#busy = true;
    this.#refresh();
    try {
      await task();
    } catch (error) {
      // Only allowlisted provider reasons may reach the status text.
      this.#status[area] = area === 'process' ? `${safeReason(error, 'config')} ${failure}` : failure;
    } finally {
      this.#busy = false;
      this.#refresh();
      const doc = focused?.ownerDocument;
      const active = doc?.activeElement;
      if (focused?.isConnected && !focused.disabled && (active === doc.body || active?.disabled || active?.matches('[data-value="process-status"]'))) focused.focus();
      await this.#refreshCount();
    }
  }

  async #confirm(title, content, label) {
    return await DialogV2.confirm({
      classes: ["psh-cache-dialog"], window: { title }, content, modal: true, rejectClose: false,
      yes: { label, default: false }, no: { label: "Cancel", default: true }
    }) && this.rendered && isDesignatedGM();
  }

  #process(force) {
    return this.#run("process", `Processing stopped with an error. Check the provider, API key in module settings, and connection, then retry. ${force ? "Rerun Force reprocess in this session to resume pending work." : "Normal processing resumes pending work."}`, async () => {
      const mode = summaryMode();
      const confirmed = await this.#confirm(
        `${force ? "Force reprocess" : "Process"} ${mode ? "summaries" : "highlights"}?`,
        `<p>${force ? "This sends even already cached spells for reprocessing and may replace their cached results. If interrupted, rerun Force reprocess with unchanged provider settings in this page session to resume. After reload, force starts over." : "This processes missing or changed spells and retries uncached failures; current cache entries are skipped."}</p><p>Spell descriptions will be sent to the configured AI provider. Requests may consume paid API credits. Confirm you have permission to share this content.</p>`,
        force ? "Force reprocess" : "Process compendium"
      );
      if (!confirmed || mode !== summaryMode()) return;
      const controller = this.#controller = new AbortController();
      this.#progress = {};
      this.#status.process = "Processing compendium…";
      this.#refresh();
      this.element.querySelector('[data-action="cancel"]')?.focus();
      try {
        this.#progress = await processCompendium({
          force, signal: controller.signal,
          onProgress: progress => {
            this.#progress = { ...progress };
            if (!controller.signal.aborted) this.#status.process = `Processing compendium… ${progress.total - progress.pending} of ${progress.total} checked.${progress.lastFailure ? ` Last failure: ${progress.lastFailure}` : ''}`;
            this.#refresh();
          }
        }) ?? this.#progress;
        if (controller.signal.aborted || this.#progress.failed || this.#progress.pending) {
          const outcome = this.#progress.authFailed ? "Run stopped: access denied."
            : controller.signal.aborted ? "Run cancelled." : "Run ended with unfinished spells.";
          this.#status.process = `${outcome}${this.#progress.lastFailure ? ` Last failure: ${this.#progress.lastFailure}` : ''} ${force ? "Run Force reprocess again in this session to resume; normal processing skips cached results." : "Run Process compendium again to resume or retry."}`;
        } else this.#status.process = "Compendium run complete.";
      } catch (error) {
        if (!controller.signal.aborted) throw error;
        this.#status.process = force ? "Run cancelled. Run Force reprocess again in this session to resume; normal processing skips cached results." : "Run cancelled. Run Process compendium again to resume remaining work.";
      } finally {
        this.#controller = undefined;
      }
    });
  }

  #cancel() {
    if (!this.#controller || this.#controller.signal.aborted) return;
    this.#controller.abort();
    this.#status.process = "Cancelling… Waiting for processing to stop.";
    this.#refresh();
  }

  #clear() {
    return this.#run("files", "Could not clear the cache. Wait for active requests to finish, then try again.", async () => {
      const mode = summaryMode();
      if (!await this.#confirm("Clear spell cache?", `<p>This deletes cached ${mode ? "summaries" : "highlights"} across worlds on this Foundry server in this browser. The other mode is retained. Export a backup first if needed. Rebuilding may incur API costs.</p>`, "Clear cache") || mode !== summaryMode()) return;
      await clearCache();
      this.#progress = {};
      this.#status.process = "No compendium run since the cache was cleared.";
      this.#status.files = "Cache cleared.";
    });
  }

  #export() {
    return this.#run("files", "Could not export the cache. Try again.", async () => {
      const data = await cache.exportData();
      if (!this.rendered || !isDesignatedGM()) return;
      foundry.utils.saveDataToFile(JSON.stringify(data, null, 2), "application/json", "pf2e-spell-highlight-cache.json");
      this.#status.files = "Cache JSON exported.";
    });
  }

  #import() {
    return this.#run("files", "Could not import this cache. Check the JSON format and wait for active requests to finish before retrying.", async () => {
      const input = this.element.querySelector("[data-file]");
      const file = input.files[0];
      if (!file) {
        this.#status.files = "Choose a cache JSON file first.";
        return;
      }
      if (file.size > 20 * 1024 * 1024) {
        this.#status.files = "Choose a cache JSON file no larger than 20 MiB.";
        return;
      }
      const data = JSON.parse(await file.text());
      if (!this.rendered || !isDesignatedGM()) return;
      if (!await this.#confirm("Import spell cache?", "<p>Import cached spell results into this browser's cache? Only missing entries are added. This makes no AI requests.</p>", "Import cache")) return;
      const added = await saveImport(data);
      input.value = "";
      this.#status.files = `Cache imported. Added ${added} entries.`;
    });
  }
}
