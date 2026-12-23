# PF2e Chat Card Clarity — v0.3.2

AI-assisted combat reference summaries for **spell chat cards only** in the designated GM's browser. Supports Foundry VTT **v14** and Pathfinder Second Edition **8.x** (integration based on PF2e 8.7.2). No changes to spell or chat documents, or to other clients.

## Install

In Foundry's Setup → Add-on Modules → Install Module, paste the manifest URL:

```text
https://raw.githubusercontent.com/tcabanski/pf2e-chat-card-clarity/main/module.json
```

For this specific test release, once published, use the [v0.3.2 manifest](https://github.com/tcabanski/pf2e-chat-card-clarity/releases/download/v0.3.2/module.json) or [module.zip](https://github.com/tcabanski/pf2e-chat-card-clarity/releases/download/v0.3.2/module.zip). Enable the module in a PF2e world. No dependencies required.

**Updating from v0.3.0/v0.3.1:** Use Foundry's **Check for Updates** to update the existing module in place; no pinned manifest installation or uninstall is needed. Legacy blank prompts and exact shipped defaults follow the current and future module default; other saved prompts remain custom overrides. Cache fingerprints include the effective prompt, so unchanged prompts can reuse cached summaries; changed prompts need matching entries. The v3 cache is retained and does not need clearing.

**Fresh install:** Disable and uninstall PF2e Spell Highlighter (`pf2e-spell-highlighter`) first if installed. Settings, credentials and cache are not migrated; old cache exports cannot be imported.

## Setup and use

1. As a GM, open Configure Settings → Module Settings → PF2e Chat Card Clarity. Any GM can configure their own provider, edit the **Summary prompt** and test the connection before a GM is designated.
2. Enter a full OpenAI-compatible **Chat completions URL** (e.g. `https://example.invalid/v1/chat/completions`), **Provider model**, and optional **Provider API key**. Use **Test Connection** to check the current form values with synthetic text, without saving or processing spells. Choose the **Designated GM** and save. Only that GM sees summaries and manages the spell cache; Disabled turns off automation.
3. Open **Spell Cache** and choose **Process compendium** to summarize missing or changed spells from `pf2e.spells-srd`. Read the cost and privacy confirmation first. Cancel and rerun to resume or retry failures. HTTP 401/403 stops the run; check the provider credentials and model access before retrying. **Force reprocess all spells** deliberately requests even cached spells and replaces entries only on success. Use it to refresh existing results after changing the provider model. An interrupted force run can resume in the same page session with unchanged provider settings; after reload, it starts over.
4. Cached summaries appear automatically. Optionally enable **Request AI results for new spells**, off by default. Only new, visible, uncached spell cards in the designated GM's session can trigger live requests; history, rerenders and edits do not initiate requests.

Summaries adapt to the source: compact Save/Effect tables for simple outcome groups and concise, source-based heightening text, with descriptive intros omitted selectively. Choices, phases (such as Arrive/Depart) and sequential steps remain separate when recognized; named choices and controls are preserved. Named choices are expandable individually or all together. Cards with little benefit from summarization keep the original visible without a toggle; otherwise **Show original** / **Show summary** switches the narrative without an AI request. The original enriched controls and generated spell statistics remain available. **Always consult the original for adjudication.**

**Summary prompt** shows the current built-in prompt read-only by default. Check **Override default prompt** to edit a copy; saving pins that copy even if unchanged. Fixed rules and output safeguards still apply. While overriding, click **Reset to default** (or uncheck **Override default prompt**) to preview the current default read-only without changing other settings. Recheck before saving to restore your draft. **Save Changes** while unchecked discards the override and follows future module defaults. Cancel or close to discard pending changes. Only changes to the effective prompt require matching summaries, not switching modes with identical text. Use **Process compendium** or an eligible new cast to generate missing results. Saving settings alone makes no paid requests.

## Cache

The new summary-only cache uses v3 JSON exports and browser IndexedDB, shared across worlds on the same Foundry origin. Keys fingerprint the spell description and effective prompt. Changed descriptions or prompts require matching entries; switching back to a previously cached prompt can reuse its results. Browsers may evict storage.

Export a backup before clearing or changing browsers/origins. Import accepts trusted v3 JSON files and merges missing entries only. **Clear cache** removes all stored summaries for this browser/origin after confirmation; regenerating may incur costs. Exports contain no API keys or settings, but may include homebrew rules. Reopen or rerender chat cards to see updated cached results.

## Privacy, safety and costs

- Only the designated GM processes spells. The provider receives normalized spell description text (including homebrew if present), source sections, indexed control placeholders, the prompt and model, plus optional authorization. No chat history, roll results, player/actor identifiers or GM-only description field is sent. Provider retention and charges depend on the provider; cancelling cannot undo a request already sent.
- Use HTTPS or HTTP loopback. Redirects are rejected, and the provider must allow browser CORS from the Foundry origin. URL, model and prompt are browser-local client settings; never place secrets in them.
- The optional key is masked on entry and stored in plain browser localStorage per Foundry origin, world, GM and exact endpoint; it is never filled back into the field, stored in Foundry settings, exported or logged. Blank retains a saved key for an unchanged URL; enter a replacement or check **Clear saved API key on save**. Editing the URL clears an unsaved key and never sends the saved key to a different endpoint. This is not a secure vault: same-origin scripts and anyone with access to the browser profile may read it. Use restricted keys, trusted modules and a private browser profile.
- **Request timeout (seconds)** defaults to 60 (5–180); **Concurrent requests** defaults to 2 (1–4). **Retry new spell requests once** is enabled by default and may incur an extra charge for transient failures or invalid output on live spells only. Bulk processing and Test Connection do not automatically retry. **Debug logging** is opt-in and logs safe request categories, status, attempt and elapsed time, not spell text, credentials, endpoints or raw errors.
- Generated output is checked against source section identities, structure and control placeholders; provider semantic placeholders may move only within their original section. Invalid controls can trigger a corrective retry under the existing bounded live retry policy; the retry count is unchanged. Imported entries are validated before storage and again against the spell on use. The module renders its own markup and reuses matching original controls, never model HTML. Invalid output, ambiguous mappings and incompatible enriched markup leave the original visible. AI summaries can still omit or misstate mechanics; validation is not a guarantee of rules accuracy.
- Use one active designated GM browser/tab to avoid duplicate requests. Clock skew or delayed rendering can prevent automatic requests. Compatibility with custom chat markup is not guaranteed. This release has not been verified in a live Foundry deployment.

## Local checks and build

Use Node.js 22+ and Python 3.10+; no `npm install` needed.

```sh
npm test
python3 tools/build.py --version 0.3.2
```

The build runs syntax checks and Node standard library tests, validates manifest/version metadata, and writes deterministic `dist/module.zip` and identical `dist/module.json`. The ZIP contains only explicitly allowed runtime files, with the manifest at its root. If Chromium is already installed, `node tests/browser-check.mjs` additionally checks DOM and IndexedDB behavior in a disposable browser profile (set `CHROMIUM` if needed).

## Publish test release (maintainer only)

Publication requires explicit authorization and separately authenticated `gh`. Increment the numeric version beyond **all** previous GitHub version tags, including prereleases. Keep the version in `module.json`, `package.json` and the tagged download URL in sync. Test/build, review and commit on a release staging branch and push the commit without advancing `main`. From a clean staging checkout:

```sh
bash tools/release.sh --publish 0.3.2
```

The script rebuilds, checks every remote tag page, creates the exact checkout commit's tag and publishes a GitHub prerelease with both manifest and ZIP assets in `tcabanski/pf2e-chat-card-clarity`. Keep previous tags when renaming the repository. Verify both assets before advancing `main`. If publication fails, leave `main` unchanged and inspect the draft/release instead of overwriting a published version.
