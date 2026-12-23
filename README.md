# PF2e Chat Card Clarity — v0.5.0 public test prerelease

AI-assisted combat reference summaries for **spell chat cards only**. A GM's browser processes spells; other GMs and, optionally, players can see summaries in their own chat. Spell and chat documents are not edited. Supports Foundry VTT **v14** and Pathfinder Second Edition **8.x** (integration based on PF2e 8.7.2).

## Install or update

Once published, use the [v0.5.0 manifest](https://github.com/tcabanski/pf2e-chat-card-clarity/releases/download/v0.5.0/module.json) in Foundry's Setup → Add-on Modules → Install Module, or download [module.zip](https://github.com/tcabanski/pf2e-chat-card-clarity/releases/download/v0.5.0/module.zip).

Enable the module in your PF2e world. No dependencies are required.

**Updating:** Keep the existing module installed. Foundry's **Check Updates** follows the stable manifest below; use the release manifest for this specific test version.

```text
https://raw.githubusercontent.com/tcabanski/pf2e-chat-card-clarity/main/module.json
```

In 0.5.0, there is no separate GM selector. Each GM willing to process spells must check **Process spells in this browser** and save, even when upgrading. A valid provider URL and model are required; an API key is optional. Existing matching cached results remain unchanged. Legacy blank prompts and exact shipped defaults follow the current built-in default; other saved prompts remain overrides.

**Fresh install:** Disable or uninstall PF2e Spell Highlighter (`pf2e-spell-highlighter`) first if installed. Its settings, credentials and cache are not migrated; old cache exports cannot be imported.

## For players

The GM controls **Spell summary visibility** for the world:

- **GM Only** (default): players see original spells.
- **GM and Players**: players can see available summaries of eligible spell cards.

To see only original spell text in your own chat, open Configure Settings → PF2e Chat Card Clarity, uncheck **Show spell summaries in my chat** (on by default for players), and click **Save Changes**. This native per-user setting belongs to your account in this world. It does not change what other users see, GM processing, or what data is sent to the provider. Disabling summaries does not recall data already shared.

Use **Show original** / **Show summary** on an individual card to switch its text independently of the saved preference, without an AI request. Original enriched controls and generated spell statistics remain available. **Always consult the original spell for adjudication.**

Players receive read-only summaries only for eligible public, non-blind, non-whispered spell cards they can see and for which a matching summary is available. The module does not redistribute whispers, and players do not need provider credentials. If the item is unavailable, hidden or cannot be resolved, a summary is unavailable, or no GM is ready, the original may remain visible.

## For GMs

### Set up processing

1. Open Configure Settings → PF2e Chat Card Clarity. Each willing GM configures their own provider and prompt.
2. Enter the full OpenAI-compatible **Chat completions URL** (e.g. `https://example.invalid/v1/chat/completions`), **Provider model**, and optional **Provider API key**. Set **Reasoning effort** if supported by your model. **Provider default** omits `reasoning_effort`; **Low**, **Medium**, **High**, **Extra High** and **Maximum** send `low`, `medium`, `high`, `xhigh` and `max` respectively. Not all models accept or honor this setting. **Test Connection** checks unsaved form values, including effort, using synthetic text rather than spells.
3. Check **Process spells in this browser**. Use one active browser/tab per GM.
4. Choose **Spell summary visibility** for the world: **GM Only** (default) or **GM and Players**.
5. Click **Save Changes**.

Foundry automatically selects an eligible, ready GM using `getDesignatedUser` (role, then internal ID). There is no separate selection to manage. If that GM disconnects, another eligible GM can process future casts. Cache contents and in-flight requests do not transfer on failover. Other GMs can see summaries, but only the processing GM manages the cache and sees **Reprocess spell** and **Retry summary**.

### Generate summaries

- Open **Spell Cache** → **Process compendium** to summarize missing or changed spells from `pf2e.spells-srd`. Read the cost/privacy confirmation first. Cancel and rerun to resume or retry failures; HTTP 401/403 stops the run. **Reprocess all spells** deliberately requests even cached spells, replacing entries only on success. An interrupted force run can resume in the same page session with unchanged provider settings; after reload it starts over.
- Cached summaries appear automatically when available. Optionally enable **Request AI results for new spells**, off by default. Only new, visible, uncached spell cards in the processing GM's session trigger automatic requests; history, rerenders and edits do not. Compendium and live requests (including retries) use saved reasoning effort.
- The processing GM can click **Reprocess spell** on a visible spell card and confirm the extra provider cost, even when automatic requests are off. It bypasses just that spell's current cache key and makes one manual attempt using saved provider settings, including effort. It is not a bulk operation and does not edit the chat document. Pending actions show **Summarizing spell…**, **Reprocessing spell…**, or **Waiting for compendium processing…**; failures offer **Retry summary**, with the same confirmation and cost rules.

**Summary prompt** shows the built-in prompt read-only by default. Check **Override default prompt** to edit a copy; saving pins the copy even if unchanged. Fixed output safeguards still apply. **Reset to default** or unchecking the override previews the built-in prompt; rechecking before saving restores the draft. Saving while unchecked discards the override and follows future defaults. Cancel or close to discard pending changes. Saving settings alone makes no paid requests.

## Cache and sharing

The summary-only cache remains in the processing browser's IndexedDB, shared across worlds on the same Foundry origin. It is not a world-wide cache. A change of processing GM or browser may produce different available summaries. Export/import is still useful for backups and transferring cached results between processing browsers.

Fingerprints introduced in 0.4.0 include the spell source, effective prompt, provider model and reasoning effort. **Matching 0.4.0 and 0.4.1 entries work unchanged in 0.5.0; no manual clearing or reprocessing is required.** Entries from before 0.4.0 do not match. Changing a fingerprint input requires a matching entry; new requests can incur costs. A model alias cannot distinguish changes in upstream model routing. Switching back to matching settings can reuse results.

Browsers may evict storage. Export a backup before clearing storage or changing browsers/origins. Import trusted v3 JSON files only; imports merge missing entries but do not make old fingerprints match. **Clear cache** removes all stored summaries for the browser/origin after confirmation; regenerating may incur costs. Exports contain no API keys or settings, but may include homebrew rules. Reopen or rerender cards to see updated cached results.

Other clients request read-only, validated, structured summaries for visible, eligible public spell cards using targeted Foundry User queries, and receive only matching summaries. The module does not redistribute whispers. The module does not rewrite chat history or broadcast the cache or API keys. Retrieving cached summaries for existing chat cards requires Foundry's **Query User** permission and never starts paid processing for chat history. If no matching summary is available, the original remains visible.

## Privacy, safety and costs

- Only the processing GM's browser sends spells to the provider. The provider receives normalized spell description text (including homebrew), source sections, indexed control placeholders, prompt, model, optional reasoning effort and authorization. No chat history, roll results, player/actor identifiers or GM-only description field is sent. Provider retention and charges vary; cancelling cannot undo a request already sent.
- Use HTTPS or HTTP loopback. Redirects are rejected; the provider must allow browser CORS from the Foundry origin. **Process spells in this browser** and provider settings (URL, model, effort and prompt) are browser-local client settings, not private per-world user settings; never put secrets in them. The API key is bound separately as described below.
- The optional API key is masked on entry but stored in plain browser localStorage per Foundry origin, world, GM and exact endpoint. It is never filled back into the field, stored in Foundry settings, exported or logged. Blank retains the saved key for an unchanged URL; enter a replacement or check **Clear saved API key on save**. Editing the URL clears an unsaved key and never sends the saved key to a different endpoint. This is not a secure vault: same-origin scripts or anyone with access to the browser profile may read it. Use restricted keys, trusted modules and a private browser profile.
- **Request timeout (seconds)** defaults to 60 (5–180); **Concurrent requests** defaults to 2 (1–4). **Retry new spell requests once** is enabled by default and may incur an extra charge for transient failures or invalid output on automatic live requests only. Bulk processing, Test Connection and manual single-spell reprocessing do not automatically retry.
- **Debug logging** is opt-in. Logs include safe request categories, status, attempt elapsed time, sanitized spell/model labels, requested effort and cache render outcomes distinct from provider success. They exclude spell source text, credentials, endpoints and raw errors.
- Generated output is checked against source section identities, structure and control placeholders. Controls must remain within their original sections. Invalid controls may trigger the existing bounded live corrective retry. Imported entries are validated before storage and against the spell on use. The module renders its own markup and reuses matching original controls, never model HTML. Source fallback does not bypass validation; invalid output, ambiguous mappings or incompatible enriched markup can leave the original visible. The model may also return an original-only result. Ambiguous linked comparison sections are kept verbatim rather than condensed at the expense of meaning; named choices can expand individually or together. Cards with little benefit from summarization may retain the original. Validation does not guarantee rules accuracy.
- Use one active browser/tab per GM to reduce duplicate requests. Automatic selection and failover do not guarantee exactly-once processing; clock skew or delayed rendering can prevent automatic requests. Sharing restrictions are not a guarantee of perfect privacy. Compatibility with custom chat markup is not guaranteed. This public test prerelease has not been verified in a live Foundry deployment.

## Local checks and build

Use Node.js 22+ and Python 3.10+; no `npm install` needed.

```sh
npm test
python3 tools/build.py --version 0.5.0
```

The build runs syntax checks and Node standard library tests, validates manifest/version metadata and writes a deterministic `dist/module.zip` matching `dist/module.json`. The ZIP contains only explicitly allowed runtime files, with the manifest at its root. If Chromium is already installed, `node tests/browser-check.mjs` additionally checks DOM/IndexedDB behavior in a disposable browser profile (set `CHROMIUM` if needed).

## Publish test release (maintainer only)

Publication requires separate explicit authorization and authenticated `gh`. Increment the numeric version beyond **all** previous GitHub version tags, including prereleases. Keep versions in `module.json`, `package.json` and the tagged download URL in sync. Test/build, review and commit on the release staging branch, and push the commit without advancing `main`. From a clean staging checkout:

```sh
bash tools/release.sh --publish 0.5.0
```

The script rebuilds, checks every remote tag page, creates the exact checkout commit's tag and publishes a GitHub prerelease with both manifest and ZIP assets in `tcabanski/pf2e-chat-card-clarity`. Keep previous tags when renaming the repository. Verify both assets before advancing `main`. If publication fails, leave `main` unchanged and inspect the draft/release instead of overwriting a published version.
