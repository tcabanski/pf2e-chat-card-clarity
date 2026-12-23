# PF2e Spell Highlighter — v0.1.2

Public test release for Foundry VTT **v14** with Pathfinder Second Edition **8.x** (integration based on PF2e 8.7.2). Marks easily missed adjudication clauses on spell cards in one GM's chat. No changes to spell or chat documents, and no highlighting on other clients.

## Install

In Foundry's Setup → Add-on Modules → Install Module, paste the manifest URL:

```
https://raw.githubusercontent.com/tcabanski/pf2e-spell-highlighter/main/module.json
```

For this specific test release, once published, use the [v0.1.2 manifest asset](https://github.com/tcabanski/pf2e-spell-highlighter/releases/download/v0.1.2/module.json). Enable the module in a PF2e world. Requires no dependencies.

## Use

1. As GM, open Configure Settings → Module Settings → PF2e Spell Highlighter. Any GM can configure and test their own provider immediately, even when **Designated GM** is Disabled or set to another GM. Select the GM who should highlight chat and process or manage the cache. Disabled means no automation; other GMs and players cannot process or highlight spells. Players cannot configure or test the provider.
2. For AI highlights, configure the full OpenAI-compatible chat completions URL (e.g. `https://example.invalid/v1/chat/completions`), model, optional **Provider API key** and extraction prompt directly in module settings. Leave the masked key field blank to retain a saved key for the exact same URL; enter a new key to replace it, or check **Clear saved API key on save** to remove it. Editing the URL clears any unsaved key; enter the URL first, then the key. Saving a changed URL without a new key discards the previous saved key. Keyless local providers are supported. Click **Test Connection** to optionally test the current URL, model and key before saving: it sends synthetic content only, can incur charges, and does not change settings or cache. Use **Save Changes** once to persist your configuration and designation; no reopening required. Changing the designation does not reset provider fields. Never place credentials in the URL or prompt.
3. As the saved designated GM, open **Spell Cache**. For offline use, import a trusted cache JSON. For AI highlights, **Process compendium** requests only missing descriptions from `pf2e.spells-srd`. Read and confirm the cost/privacy notice. Cancel anytime and rerun to resume; successful results, including `[]`, are skipped. Failed entries remain eligible. Authentication or permission errors (401/403) stop a bulk run; check the API key in module settings and model access before resuming. **Force reprocess** deliberately requests all unique descriptions, replacing an old result only on success. Use it after changing model or prompt. If interrupted, rerun Force reprocess in the same page session with the same endpoint, model and prompt to resume; after reload it starts over. A normal run only fills missing results.
4. If desired, turn on the world setting **Request highlights for new spells**. It defaults off. Only cache misses on newly created, visible spell cards during this browser session are eligible; history, rerenders and edits do not initiate new requests. Cached highlights show without requests. Adjust marker color (six-digit hex) and opacity to suit your theme.
5. Export cache JSON before clearing, switching browsers or changing Foundry origin. Import merges missing entries, leaving existing entries intact. Clear removes the browser/origin's entire module cache after confirmation. Reopen/rerender cards to see changed cache results.

## Privacy, cost and limitations

- Spell processing happens only in the designated GM's browser. Any GM may independently test their own connection with synthetic text. The provider receives only the normalized `system.description.value` of the spell (which may include your homebrew), model identifier, prompt and optional authorization header. No chat history, player/actor identifiers, roll results, or GM-only description field are sent. Provider logging/retention and charges depend on the provider. Bulk and live requests can cost money; cancellation cannot undo a request already sent. No automatic retries.
- Use HTTPS or HTTP loopback endpoints; redirects are rejected. The provider must permit browser CORS requests from the Foundry origin. Mixed content, CORS, provider schema/model differences or network restrictions can prevent requests. The API key is optional and masked on entry; the saved value is never filled back into the field. It is stored in plain browser localStorage for the Foundry origin (including port), scoped by world ID, GM user ID and exact endpoint, not in Foundry world or user settings, exports or module logs. It survives reloads and is configurable and testable by that GM regardless of designation; only the designated GM's key is used for spell processing. Changing the URL never sends the old key to the new endpoint, even during an unsaved test. This is not a secure vault: any same-origin JavaScript (including other modules), browser developer tools or someone with access to the browser profile may read it. Use a restricted provider key, trusted modules/browser profile, and clear the key or site storage on shared browsers. URL, model and prompt are browser client settings; URL and model are hidden in player settings. Do not put secrets in them.
- IndexedDB belongs to the browser profile and origin (including port), not a specific world. Browsers may clear/evict it. Cache records contain content fingerprints and selected literal clauses only, including empty arrays. Export files may contain homebrew text: treat them as private unless safe to share. Imported records are structurally checked before merging and revalidated against the spell narrative on use; only import trusted files.
- Cache keys fingerprint the raw description HTML. Description changes require a new entry, including variants that change that description; cast-rank statistics or separate heightened rules that do not alter the description do not change its key. Generated card statistics are not highlighted. Dynamic enrichers, ambiguous repeated matches, hidden content, and interactive widgets may prevent complete matching. No new HTML is generated from model text; only existing text nodes are marked. Highlights are advice for the GM, not authoritative rules or a completeness guarantee.
- Cache permissions and live request deduplication are client-local; use only one active browser/tab for the designated GM to avoid duplicate requests. The strict new-message time gate may skip posts with large client/server clock skew or delayed rendering; cache processing or import remains available. Leaving auto-request off is safest.
- Not verified in a live Foundry deployment. Only Foundry v14 / PF2e 8.x are supported; other system versions or custom chat markup may not match. No system text or assets are bundled.

## Local checks and build

Use Node.js 22+ and Python 3.10+; no `npm install` needed.

```sh
npm test
python3 tools/build.py --version 0.1.2
```

Build runs syntax checks and Node stdlib tests, validates manifest/version and writes deterministic `dist/module.zip` (manifest at ZIP root, explicit runtime allowlist) plus identical `dist/module.json`. `dist/` is ignored. Tests use original synthetic descriptions and mock provider calls; no Foundry world or real model is required. If Chromium is already installed, `node tests/browser-check.mjs` additionally checks real DOM and IndexedDB in a disposable browser profile (set `CHROMIUM` to the executable if needed).

## Publish a test release (maintainer only)

Only when publication is authorized, authenticate `gh` separately. Always increment the numeric version beyond every existing GitHub version tag (including prereleases). Update `module.json` and `package.json` versions and the manifest's tagged download URL together. The release script checks all remote tag pages before creating a tag. Test/build, commit the reviewed source on a release staging branch, then push that commit to GitHub **without advancing `main`**. From the clean staging checkout:

```sh
bash tools/release.sh --publish 0.1.2
```

The script rebuilds, creates tag `v0.1.2` at the exact checkout commit and publishes a GitHub **prerelease** with both `module.zip` and `module.json` assets in `tcabanski/pf2e-spell-highlighter`. Verify both downloads and that their manifests match the source. Only then advance `main` to that tested commit so the stable manifest URL never points at a missing ZIP. If publication fails, leave `main` unchanged and inspect the draft/release rather than overwriting a published version. No Actions or deployment service is required.

Integration references: [Foundry v14 renderChatMessageHTML](https://foundryvtt.com/api/v14/functions/hookEvents.renderChatMessageHTML.html), [createDocument](https://foundryvtt.com/api/v14/functions/hookEvents.createDocument.html), [ApplicationV2](https://foundryvtt.com/api/v14/classes/foundry.applications.api.ApplicationV2.html), [PF2e 8.7.2 spell card](https://github.com/foundryvtt/pf2e/blob/pf2e-8.7.2/static/templates/chat/spell-card.hbs), [ChatMessagePF2e](https://github.com/foundryvtt/pf2e/blob/pf2e-8.7.2/src/module/chat-message/document.ts).
