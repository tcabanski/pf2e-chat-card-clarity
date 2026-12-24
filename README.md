# PF2e Chat Card Clarity — v0.7.0 public test prerelease

AI-assisted combat reference summaries for **spell chat cards only**. Summaries are displayed without editing chat documents or removing the original spell controls. Supports Foundry VTT **v14** and Pathfinder Second Edition **8.x** (integration based on PF2e 8.7.2). This is a public test prerelease checked locally with synthetic data. No production Foundry, provider, or shared service access was used.

## Install or update

Once published, use the [v0.7.0 manifest](https://github.com/tcabanski/pf2e-chat-card-clarity/releases/download/v0.7.0/module.json) in Foundry's Setup → Add-on Modules → Install Module, or download [module.zip](https://github.com/tcabanski/pf2e-chat-card-clarity/releases/download/v0.7.0/module.zip). Enable the module in your PF2e world. No other Foundry modules required.

**Updating:** Keep the existing module installed. Foundry's Check Updates follows the stable manifest; use the specific test release manifest above for this prerelease. The module still works with an older v0.6.0 Go server. Upgrade the server too to enable incremental cache sync and the new readiness and total display.

```text
https://raw.githubusercontent.com/tcabanski/pf2e-chat-card-clarity/main/module.json
```

Back up your cache before upgrading. Each GM willing to process spells must enable **Manage summaries in this GM session**, even when using the shared service. Confirm backend, credentials and limits before enabling automatic requests. See cache migration below; upgrading does not require paying to regenerate everything.

**Fresh install:** Disable or uninstall the older PF2e Spell Highlighter (`pf2e-spell-highlighter`) first if installed. Its settings, credentials and cache exports are not compatible.

## Players

The GM sets **Spell summary visibility** for the world: **GM Only** (default) or **GM and Players**. Players receive read-only summaries for eligible public, non-blind, non-whispered spell cards when matching summaries exist. Players do not need credentials.

To see original text in your own chat, turn off **Show spell summaries in my chat** in Configure Settings → PF2e Chat Card Clarity. This does not change other users' views, processing or data already shared. Use **Show original** / **Show summary** on individual cards without making AI requests. Original enriched controls and generated spell statistics remain available. **Always consult the original spell for adjudication.**

## GMs: choose a backend

In **Configure Settings → PF2e Chat Card Clarity**, set **Spell summary visibility**, **Manage summaries in this GM session**, **Request AI results for new spells**, and opt-in local diagnostic logging. Three GM-only buttons in these settings open separate windows:

- **Open Spell Cache** opens cache settings and management jobs. Set **Cache location** to **This browser (local)** or **Shared server (central)**, then select **Save cache settings**.
- **Configure AI Provider** and **Configure Processing Limits** each open their own window with their own save. Both use the saved cache location, not unsaved changes in Spell Cache. In shared mode, each window loads server settings when opened and requires an admin token to edit them.

GMs can configure these settings before opting in with **Manage summaries in this GM session**. Cache and job management require that opt-in. Using either cache does not require enabling AI or configuring a model.

- **This browser (local)** (default): The GM's browser uses its local IndexedDB cache and sends generation requests directly to an OpenAI-compatible provider. No additional server is required. Homebrew stays local by default.
- **Shared server:** A separately hosted, single-tenant service provides a central cache and runs persistent jobs, optionally contacting the configured provider. Multiple eligible GM browsers can use the same cache. Follow [tailnet setup and startup](server/TAILNET.md) for the recommended Docker Compose + Tailscale Serve setup (no Caddy required); see [service deployment and recovery](server/README.md) for details. Choose shared only if you trust the service operator with the spells you submit.

Set **Manage summaries in this GM session** on each participating GM's client. This is required in both modes and does not itself enable automatic AI requests. Choose world visibility, save settings and use one active browser/tab per GM. Foundry elects an eligible GM using `getDesignatedUser` (role, then internal ID), including for cache-only sharing. If that GM disconnects, another eligible GM can serve future requests. Different local caches or backend selections can yield different results. Only the designated GM makes automatic shared requests; failover does not guarantee exactly-once processing.

### Local configuration

With **This browser (local)** saved, open **Configure AI Provider** to enter the full OpenAI-compatible **Chat completions URL** (for example, `https://example.invalid/v1/chat/completions`), **Provider model**, and optional API key. Use HTTPS or HTTP loopback, no redirects. The provider must allow browser CORS from your Foundry origin. **Test Connection** uses current draft values and synthetic input, not spells; it may incur provider charges. Select **Save provider**. Use **Configure Processing Limits** and **Save limits** to set limits separately.

### Shared configuration

On a trusted Linux host with Docker Compose and Tailscale, follow [TAILNET.md](server/TAILNET.md) to check existing services first. From the source checkout root, the cache-only startup command is `./server/start.sh https://foundry.example.com` (replace with the exact Foundry origin). For AI generation, supply the trusted provider origin(s) as a second argument. Use [Tailscale Serve](server/TAILNET.md#3-enable-tailnet-https-service-only) for automatic tailnet HTTPS without exposing the HTTP listener.

Select **Open Spell Cache** and set **Cache location** to **Shared server (central)**. Enter **Shared server base URL** (absolute `https://…` or HTTP loopback, no trailing slash or `/v1` suffix) and **Shared server token (this browser only)**. Use the actual address reachable from the GM's browser, not a container hostname. HTTPS Foundry pages normally need HTTPS service access to avoid mixed-content restrictions. Set the exact Foundry page origin on the service for CORS. If prompted, allow browser local/private network access for that trusted Foundry origin. Use **Test shared connection**, then **Save cache settings**.

Both the admin token and optional use-only token must be at least 32 characters long. The admin token permits provider configuration, testing and cache imports. The use-only token generated by default also permits starting billable jobs and retrying them, without administrative access. Give either token only to trusted GMs. With the shared location and admin token saved, open **Configure AI Provider**. Enter the full **Chat completions URL** on an origin allowed by `CLARITY_PROVIDER_ORIGINS`, **Provider model**, and optional key. Select **Save provider** before using **Test saved provider**, which tests the saved settings with synthetic input and may incur charges. Use **Configure Processing Limits** and **Save limits** to set job limits separately. The service exposes whether a provider key is saved, never its value. These settings apply to the entire shared server, including all connected campaigns. Local provider credentials are never sent to the shared service. A service/network error does not trigger paid local fallback.

### Shared cache sync

- **Test shared connection** checks access without calling the provider. After saving, **Spell Cache** shows the shared entry total and provider readiness. Ready means the saved configuration isn't blocked by known local conditions; it does not verify provider credentials, connectivity, or billing. Cache-only use needs no provider.
- While Foundry is open, the designated, opted-in GM schedules free sync about every 30 seconds, on reconnect, and after relevant cache or job actions. The first sync stages a paged snapshot in IndexedDB; subsequent syncs pull changes, including valid replacements of the same spell. On reset, the browser stages a fresh snapshot and switches to it only after the final page. It does not export the whole cache on each refresh.
- The synced browser mirror is isolated by Foundry world, GM and saved service URL/token. It can serve validated cached summaries after authorization in that session without reading the server for every hit. Access denial or a connection change invalidates current mirror access. There is no paid local fallback during an outage.
- Older Go servers explicitly report the new API as absent. The module then reads the server first and only falls back on a network failure to summaries already read in this session. Legacy mode has no persistent synced mirror or reported shared total. Access denial is not legacy fallback or a cache miss.

### Model, prompt and controls

Both modes offer provider reasoning effort if the model supports it. Provider default omits `reasoning_effort`; Low, Medium, High, Extra High and Maximum send `low`, `medium`, `high`, `xhigh` and `max`. Not all models honor this setting.

The summary prompt follows the built-in default unless explicitly overridden. Local prompt overrides can be edited or reset to the built-in prompt; an empty shared override uses the service default. Fixed output safeguards still apply, even with custom prompts. Saving settings, scanning the compendium, checking cache availability and reading summaries do not make paid requests.

## Generate summaries and manage jobs

- Existing cached summaries appear when available, even with AI disabled. **Request AI results for new spells** is off by default. Turning it on opts in to automatic provider requests for new visible uncached spell cards, not history, rerenders or edits. Disable it to stop initiating automatic requests.
- On an eligible spell card the processing GM can use **Reprocess spell** to deliberately bypass the current cache entry, or **Retry summary** after a failure. Confirm provider cost first. These actions do not require automatic requests to be on and do not edit chat documents.
- Open **Spell Cache** to see the saved location, connection, provider readiness and current work. **Refresh spell inventory** scans `pf2e.spells-srd` without calling AI. The inventory counts are separate from the selected cache’s total: they show matches, misses, unsupported entries and duplicate descriptions. Cache changes make inventory stale; refresh it for current counts.
- Choose 25 (default), 100, all missing or a custom quantity, then select **Generate missing summaries**. If necessary, the window scans first. Review the actual count, destination and potential charge before submitting. Backing out submits no job and makes no AI requests. Overwriting existing summaries is a separate confirmation under **Cache tools**.
- **Current activity** shows the current stage or last result, including free scans, cancelled confirmations and submission failures. That outcome stays visible when you reopen the window, even if the shared server is offline. Job progress shows pending, skipped, failed, completed and uncertain counts, elapsed time and remaining estimates when available. Use **Refresh status**, **Pause**, **Resume**, **Cancel job** or **Retry failures** as applicable. A failed refresh does not mean the job list is empty.
- A confirmed rejection did not create a job. Follow the displayed recovery steps before trying again. If a shared receipt is unconfirmed, refresh status first, then reconcile the same ID instead of creating another job. Cancelling does not retract an already-sent request, and a lost response does not mean the provider did not charge.
- Closing the Spell Cache window is safe; jobs continue. Shared jobs continue after Foundry closes. Local jobs need the Foundry tab open; after reopening Foundry, explicitly resume paused jobs and review uncertain items before retrying. Check recent progress before submitting again.

### Limits and cost

Review **Configure Processing Limits** before submitting jobs. Limits are local client settings for **This browser (local)** and shared administrative settings for **Shared server (central)**:

| Setting | Default | Meaning |
| --- | --- | --- |
| Request timeout | 60 seconds | Per-request timeout (local range 5–180 seconds) |
| Concurrent requests | 2 | Parallel requests (local range 1–4) |
| Retry once | On | Bounded retry of eligible failures; may charge again |
| RPM | 0 (off) | Requests per minute |
| Max tokens | 0 (off) | Job token budget |
| Max cost | 0 (off) | Job estimated cost budget (USD) |
| Input price / output price | 0 | USD per million tokens, separately |
| Max minutes | 0 (off) | Job elapsed time budget |

Token and cost estimates depend on provider-reported usage and configured prices, not actual billing. Cost caps require both input and output prices to be greater than zero. Caps apply per job and are not hard spending limits: even one request may exceed them. Use provider-side limits and restricted keys too. Shared submissions are limited to 5,000 items and 32 MiB per request.

## Cache sharing and migration

- **v4** cache entries contain a content fingerprint and structured summary. The `s4:` fingerprint is SHA-256 of UTF-8 `JSON.stringify(["spell", raw description])`. Shared mode, compendium jobs and v4 hashing require a secure browser context (HTTPS or loopback HTTP) with Web Crypto SHA-256 support. Prompt, model, reasoning effort and provider changes no longer invalidate a matching spell; use deliberate reprocessing to update its summary. Changing the raw description produces a new fingerprint.
- Local IndexedDB is browser/origin storage, shared across worlds on that origin, not across browsers. The shared server is the source of truth for its separate browser mirror. Neither browser cache is a backup.
- Existing local v3 (`s3:`) entries may migrate on use when the legacy fingerprint matches the spell and legacy configuration and the summary validates. The old fingerprint depended on effective prompt, model and reasoning effort. Keep the old settings initially if you want to reuse those summaries. V3 exports cannot be directly used as v4 shared imports; there is no general hash conversion without the matching source. Not every old entry can migrate. Keep backups; regenerate only if desired.
- In **Cache tools**, **Export JSON** backs up the active cache (`{ "version": 4, "entries": [...] }`). **Import JSON** adds missing entries without overwriting. Local imports accept v3 or v4. With a shared admin token, only v4 entries verified against current public compendium spells are eligible. **Merge missing local entries** (when offered) leaves the browser originals intact. Local **Clear local cache** removes summaries for this browser and origin after confirmation; shared mode has no clear action. An export does not back up provider settings or jobs. See [volume backup and recovery](server/README.md#data-backups-and-upgrades).
- Other clients receive validated summaries via targeted Foundry User queries for eligible cards, requiring the Foundry **Query User** permission. Whispers and blind cards are not redistributed. If an item cannot be resolved, no suitable GM is available or a valid summary cannot be obtained, the original remains visible. Cache-only reads of chat history do not initiate generation.

## Privacy and safety

- Spell sources (including homebrew) may be sensitive. Generation uses spell description sections, context and indexed semantic control placeholders, not raw card HTML, chat history, roll results, player/actor identifiers or GM-only description fields. Shared mode sends job spell names and these sections/context to the trusted service. Provider requests include the prompt, model, optional effort and authorization. Review service/provider retention and billing before submission.
- Local keys and shared tokens are write-only in the module UI, stored separately from normal client settings and not exported. Browser localStorage is not a secure vault: same-origin scripts and anyone with browser profile access may read it. Credentials are bound to the exact endpoint; changing it does not forward the old credential. Leaving a key/token blank preserves the saved credential for the same endpoint; replace or explicitly clear it as needed. Shared provider credentials remain on the service and are never returned by its API.
- Use HTTPS (HTTP loopback only for browser endpoints), trusted modules and a private browser profile. Redirects are rejected. Keep local and shared credentials separate. Cache exports can contain homebrew rules even though they contain no credentials.
- Output is checked for source section identities, structure and control placeholders, with controls confined to their original sections. Rendering uses module markup and matching original controls, not model HTML. Ambiguous or invalid output and incompatible chat markup can leave original text visible. Model-original results are valid; validation does not guarantee rules accuracy.
- Opt-in debug logging uses safe diagnostic information, not spell source, credentials or raw provider errors. Do not publish sensitive local logs or deployment configuration. Sharing restrictions do not guarantee perfect privacy; browser storage can be evicted. Back up before clearing storage or changing browsers/origins.

## Local checks and module build

Use Node.js 22+ and Python 3.10+; no `npm install` needed.

```sh
npm test
python3 tools/build.py --version 0.7.0
```

The build runs local module checks and packages only the explicit module runtime allowlist. If Chromium is already installed, `node tests/browser-check.mjs` additionally checks DOM, IndexedDB and job behavior in a disposable browser profile (set `CHROMIUM` if needed). The optional Go service is built separately from `server/`.

## Publish test release (maintainer only)

Publication requires separate explicit authorization and authenticated `gh`. Increment the numeric version beyond all previous GitHub version tags, including prereleases. Keep `module.json`, `package.json` and tagged download URL in sync. Test/build, review the commit on a release staging branch and push without advancing `main`. From a clean staging checkout:

```sh
bash tools/release.sh --publish 0.7.0
```

The script rebuilds, checks remote tags, creates a tag for the exact checkout commit and publishes a GitHub prerelease with the manifest and module ZIP in `tcabanski/pf2e-chat-card-clarity`. Attach the separate reviewed server bundle from the same commit. Verify anonymous downloads and the ZIP's embedded manifest before advancing `main`, then verify the stable manifest resolves to that same ZIP. If publication fails, inspect the draft or release rather than overwriting a published version. Publishing an optional server bundle does not deploy it.
