# PF2e Chat Card Clarity — v0.4.1 test prerelease

AI-assisted combat reference summaries for **spell chat cards only**, in the designated GM's browser. Supports Foundry VTT **v14** and Pathfinder Second Edition **8.x** (integration based on PF2e 8.7.2). Does not edit spell or chat documents or change other clients' cards.

## Install

For this test prerelease, once published, use the [v0.4.1 manifest](https://github.com/tcabanski/pf2e-chat-card-clarity/releases/download/v0.4.1/module.json) in Foundry's Setup → Add-on Modules → Install Module, or download [module.zip](https://github.com/tcabanski/pf2e-chat-card-clarity/releases/download/v0.4.1/module.zip). The stable manifest remains:

```text
https://raw.githubusercontent.com/tcabanski/pf2e-chat-card-clarity/main/module.json
```

Enable the module in your PF2e world. No dependencies required.

**Updating:** Keep the existing module installed. Foundry's **Check Updates** follows the stable manifest; use the release manifest for this specific test version. Existing v3 storage and matching 0.4.0 cached summaries are retained; no reprocessing is needed for the presentation-only refinements (see Cache). Legacy blank prompts and exact shipped defaults follow the current built-in default; other saved prompts remain overrides.

**Fresh install:** Disable or uninstall PF2e Spell Highlighter (`pf2e-spell-highlighter`) first if installed. Its settings, credentials and cache are not migrated; its old cache exports cannot be imported.

## Setup and use

1. As GM, open Configure Settings → Module Settings → PF2e Chat Card Clarity. Any GM can configure their own provider and prompt and test the connection before designation.
2. Enter the full OpenAI-compatible **Chat completions URL** (e.g. `https://example.invalid/v1/chat/completions`), **Provider model**, **Reasoning effort** and optional **Provider API key**. The effort dropdown follows Provider model and is local to the GM's browser. **Provider default** omits `reasoning_effort`; **Low**, **Medium**, **High**, **Extra High** and **Maximum** send `low`, `medium`, `high`, `xhigh` and `max` respectively. Not all models accept or honor every setting. **Test Connection** checks the current unsaved form values (including effort) with synthetic text, without processing spells. Choose **Designated GM** and save.
3. Open **Spell Cache** → **Process compendium** to summarize missing or changed spells from `pf2e.spells-srd`. Read the cost/privacy confirmation first. Cancel and rerun to resume or retry failures; HTTP 401/403 stops the run. **Reprocess all spells** deliberately requests even cached spells, replacing entries only on success. An interrupted force run can resume in the same page session with unchanged provider settings; after reload it starts over.
4. Cached summaries appear automatically. Optionally enable **Request AI results for new spells**, off by default. Only new, visible, uncached spell cards in the designated GM's session trigger automatic requests; history, rerenders and edits do not. Compendium and live requests (including retry) use the saved reasoning effort.
5. The designated GM can click **Reprocess spell** on a visible spell card and confirm the extra provider cost. This works even when automatic requests are off, bypasses only that spell's current cache key and makes one manual attempt using the saved provider settings, including effort. It is not a bulk operation and does not edit the chat document. The card action shows **Summarizing spell…**, **Reprocessing spell…**, or **Waiting for compendium processing…** while pending, and **Retry summary** after failure. Retrying retains the same confirmation and provider cost rules.

Version 0.4.1 refines display only: clearer occupied space and counteract wording, compact shard counts with source-supported heightening, and consistent labels for recognized Arrive/Depart choice effects. The built-in prompt, output safeguards, and cache fingerprints are unchanged. Ambiguous linked comparison sections are kept verbatim from the source when safe, rather than condensed at the expense of their meaning or other useful sections. Named choices can expand individually or together. Cards with little benefit from summarization may retain the original; otherwise **Show original** / **Show summary** switches narrative without an AI request. Original enriched controls and generated spell statistics remain available. **Always consult the original for adjudication.**

**Summary prompt** shows the built-in prompt read-only by default. Check **Override default prompt** to edit a copy; saving pins the copy even if unchanged. Fixed output safeguards still apply. **Reset default** or unchecking the override previews the built-in prompt; rechecking before saving restores the draft. Saving while unchecked discards the override and follows future defaults. Cancel or close discards pending changes. Saving settings alone makes no paid requests.

## Cache

The summary-only cache retains v3 JSON exports and browser IndexedDB storage, shared across worlds on the same Foundry origin. Fingerprints introduced in 0.4.0 include the spell source, effective prompt, provider model and reasoning effort. **Matching 0.4.0 entries work unchanged in 0.4.1; no manual clearing is required.** Entries from before 0.4.0 do not match. Changing any fingerprint input needs a matching entry; new requests can incur costs. A model alias cannot distinguish changes to its upstream model or routing. Switching back to matching settings can reuse results.

Browsers may evict storage. Export a backup before clearing or changing browsers/origins. Import trusted v3 JSON files only; imports merge missing entries but do not make old fingerprints match. **Clear cache** removes all stored summaries for the browser/origin after confirmation; regenerating may incur costs. Exports contain no API keys or settings, but may include homebrew rules. Reopen or rerender cards to see updated cached results.

## Privacy, safety and costs

- Only the designated GM processes spells. The provider receives normalized spell description text (including homebrew), source sections, indexed control placeholders, prompt, model, optional reasoning effort and authorization. No chat history, roll results, player/actor identifiers or GM-only description field is sent. Provider retention and charges vary; cancelling cannot undo a request already sent.
- Use HTTPS or HTTP loopback. Redirects are rejected; the provider must allow browser CORS from the Foundry origin. URL, model, effort and prompt are browser-local client settings; never place secrets in them.
- The optional API key is masked on entry and stored in plain browser localStorage per Foundry origin, world, GM and exact endpoint. It is never filled back into the field, stored in Foundry settings, exported or logged. Blank retains the saved key for an unchanged URL; enter a replacement or check **Clear saved API key on save**. Editing the URL clears an unsaved key and never sends a saved key to a different endpoint. This is not a secure vault: same-origin scripts or anyone with access to the browser profile may read it. Use restricted keys, trusted modules and a private browser profile.
- **Request timeout (seconds)** defaults to 60 (5–180); **Concurrent requests** defaults to 2 (1–4). **Retry new spell requests once** is enabled by default and may incur an extra charge for transient failures or invalid output on automatic live requests only. Bulk processing, Test Connection and manual single-spell reprocessing do not automatically retry.
- **Debug logging** is opt-in. Logs include safe request categories, status, attempt and elapsed time, sanitized spell and model labels, requested effort, cache and render outcomes distinct from provider success. They exclude spell source text, credentials, endpoints and raw errors.
- Generated output is checked against source section identities, structure and control placeholders. Controls must remain within their original sections. Invalid controls may trigger the existing bounded live corrective retry. Imported entries are validated before storage and against the spell on use. The module renders its own markup and reuses matching original controls, never model HTML. Source fallback does not bypass validation; invalid output, ambiguous mappings or incompatible enriched markup can leave the original visible. The model may also return an original-only result. Validation does not guarantee rules accuracy.
- Use one active designated GM browser/tab to avoid duplicate requests. Clock skew or delayed rendering can prevent automatic requests. Compatibility with custom chat markup is not guaranteed. This test prerelease has not been verified in a live Foundry deployment.

## Local checks and build

Use Node.js 22+ and Python 3.10+; no `npm install` needed.

```sh
npm test
python3 tools/build.py --version 0.4.1
```

The build runs syntax checks and Node standard library tests, validates manifest/version metadata and writes deterministic `dist/module.zip` and matching `dist/module.json`. The ZIP contains only explicitly allowed runtime files, with the manifest at its root. If Chromium is already installed, `node tests/browser-check.mjs` additionally checks DOM/IndexedDB behavior in a disposable browser profile (set `CHROMIUM` if needed).

## Publish test release (maintainer only)

Publication requires separate explicit authorization and authenticated `gh`. Increment the numeric version beyond **all** previous GitHub version tags, including prereleases. Keep versions in `module.json`, `package.json` and the tagged download URL in sync. Test/build, review the commit on a release staging branch and push that commit without advancing `main`. From a clean staging checkout:

```sh
bash tools/release.sh --publish 0.4.1
```

The script rebuilds, checks every remote tag page, creates the exact checkout commit's tag and publishes a GitHub prerelease with both manifest and ZIP assets in `tcabanski/pf2e-chat-card-clarity`. Keep previous tags when renaming the repository. Verify both assets before advancing `main`. If publication fails, leave `main` unchanged and inspect the draft/release instead of overwriting a published version.
