# PF2e Chat Card Clarity — v0.9.8

Spell chat cards can show a short combat reference without modifying the chat message or removing PF2e rolls, links, and controls. For **Foundry VTT v14** and **PF2e 8.x** (integration based on 8.7.2). Summaries live in one private compendium per world. An AI provider is optional: reading, importing, exporting, and inventory scans do not call one.

## What changed in v0.9.8

Fresh replies can use simple formatting around labels, a redundant bullet marker and plain numeric or named comparisons. If just one section has a presentation problem and the entire card passes section and control checks, that section keeps its original rules and native controls. **Show original** still restores the full card. Existing v4 summaries, s4 hashes and custom prompts stay unchanged.

**Configure Processing Limits → Retry spell requests once** applies to new casts, confirmed card requests and bulk generation. When enabled, each spell can make one extra paid request for either a short rate limit or a correctable validation error. Corrections use the original input and structural hints without repeating rejected prose. A rejected HTTP 200 reply can still cost money. Reported usage from both attempts counts toward job budgets. Pausing or interrupting a job drops pending automatic retries. Review failures before retrying explicitly. Test Connection makes one request.

## What changed in v0.9.7

The default summary prompt aims for roughly 40–45% fewer words where useful, with no length cap. It groups related rules to reduce repetition and puts mechanical accuracy first. Custom prompts keep their style and still use the shared mechanical safeguards. Existing v4 summaries, settings, and job checkpoints are unchanged; nothing regenerates automatically.

PF2e rituals are excluded by item metadata before any spell-library lookup or generation, including on-demand actions. Their native cards stay unchanged, even if a matching summary already exists. JSON import skips exact `s4:` hashes of current rituals in `pf2e.spells-srd` and reports the count before and after import. v4 files contain no item metadata, so an unknown historic hash (for example, from an older description) cannot be identified as a ritual. Unmatched `s4:` versions remain importable, and legacy-only hashes are still reported and skipped. Import does not remove existing entries.

The processing GM can use **Open Spell Library → Clear spell library…**. Export JSON first if you may want to restore summaries. Pause or cancel active jobs and wait for requests and saves to finish, then review the count and world in the confirmation. Cancel is the default. Clear uses no AI, keeps the private compendium and unrelated journals, and leaves settings, credentials, job history, and uncertain request records intact. If clear stops partway through, review the reported count and reopen the library before retrying. Resuming or retrying a job later is a separate action that may repopulate the library and incur charges.

## What changed in v0.9.6

Variable casting options can show collapsed choices when sibling paragraphs or list items begin with distinct PF2e action costs. Each heading keeps the native glyph and announces the action cost; mechanics and live controls stay inside the choice. **Show original** restores the authored card. Existing v4 summaries, hashes, and settings stay in place; nothing regenerates automatically.

## What changed in v0.9.5

The default prompt asks for one independent rule per bullet, with qualifications kept with their parent rule. Around 20 words is a guide. Accuracy comes first.

Both default and custom prompts ask the provider to distinguish who acts, who is targeted, who benefits and who decides. They also preserve choices that affect play, timing, thresholds, exceptions, negations and what heightening replaces. Conditions are referenced by name. The `Ends:` label is reserved for actual endings.

**Upgrading from v0.9.4** keeps saved summaries, hashes, settings and checkpoints. Nothing regenerates automatically. Saved overrides retain their style. To adopt the new default style, reset the prompt in **Configure AI Provider** and save. Reprocessing existing summaries is optional and may incur provider charges.

## What changed in v0.9.4

Authored tables keep their original rows, links and rolls, even when a provider describes the table as a single outcome. Wide tables scroll within the card. **Show original** returns the same controls to their original positions.

New summaries trim padding around bullets and store numeric comparisons as ＜, ＞, ≤ and ≥. A leading `> ` still marks a nested bullet. Failure details and copied reports distinguish blank bullets, malformed Unicode and text over 2,048 UTF-16 code units without including the rejected text.

**Upgrading from v0.9.3** keeps existing s4 hashes, v4 summaries, settings and checkpoints. Pause jobs and let requests finish before updating. Retry rejected spells explicitly if needed. Provider charges may apply.

## What changed in v0.9.3

Choices and outcomes can use authored document links in their headings. The original Foundry links stay clickable and keyboard accessible even when choices are collapsed. **Show original** restores the original card and controls.

**Upgrading from v0.9.2:** Pause or finish jobs and let in-flight requests settle before updating. Existing settings, saved summaries, description hashes, and checkpoints are kept. Nothing is regenerated or resumed automatically. Retry previously rejected summaries explicitly; provider charges may apply.

## What changed in v0.9.2

Titled options render as disclosures whether the source uses paragraphs or lists. Ordered options and random results keep their numbers; the rules for choosing or rolling stay visible outside the options. **Show original** still restores the original text and native PF2e controls.

**Upgrading from v0.9.1:** Pause or finish jobs and let in-flight requests settle before updating. Existing settings, saved summaries, description hashes, and job checkpoints are kept. Nothing is regenerated or resumed automatically. A previously rejected spell can be retried explicitly; provider charges may apply.

## What changed in v0.9.1

Bulk jobs refill each slot as it finishes instead of waiting for a batch. The shared **Concurrent requests** setting supports 1–32 requests and defaults to 4 when unset. Progress shows active capacity, an expandable list of active spells, measured processing rate, and an estimate when enough work has finished.

**Upgrading from v0.9.0:** Pause or finish jobs and let in-flight work settle before updating. Existing concurrency values, settings, job checkpoints and library exports are preserved; nothing is regenerated or resumed automatically. Review your limits before explicitly resuming a job: budgets no longer reduce concurrency to one.

## What changed in v0.9.0

New replies assign a role to each source section in the same request. Cards use the supplied bullets for choices, phases, ordered steps, degrees of success and other rules. Expand individual choices or all of them. Use **Show original** and **Show summary** with a click, Enter or Space. Native controls move between views and retain their actions.

Only an explicitly classified, untitled introductory paragraph without controls or list structure can be omitted as flavor. Mixed sections must retain every rule. For risky comparisons, ambiguity or uncertain roles, the model should use `"role":"original","bullets":[]` to restore the source text and controls. Other rules require every control token exactly once in its own section. Independent document links can appear in separate bullets. Changing their relative order restores the entire section. A whole-card `{"original":true}` leaves the card unchanged. Validation checks structure and control identity. A model can still misclassify plain prose or misstate rules. Check the original when a distinction matters.

**Upgrading from v0.8.x** keeps existing settings, prompt overrides, jobs, description hashes and library entries. No migration or automatic regeneration runs on upgrade. Legacy summaries keep their bullets except that empty introductions and sections with multiple document links show the source wording. Plain single-bullet echoes alone add no toggle. A summary that cannot be matched safely leaves the original available. Review old custom prompts for conflicting output instructions. Reprocessing remains optional and may cost money.

**Before upgrading**, export the library and back up the world. Finish or pause jobs and let in-flight requests settle. Keep clients on the same version. New v4 records add `role` alongside `id` and `bullets` in each summary section. Older versions can reject these records in a compendium, JSON file or pending save. Before rollback, preserve a separate current export and world backup, then restore a compatible pre-upgrade backup. Later edits are absent from that backup. Keep new exports for use with v0.9.0 or later.

## Upgrade from v0.7 before using the new library

1. **While still on v0.7**, finish or cancel outstanding jobs. Wait for any in-flight requests to settle. Turn off automatic requests.
2. Open **Spell Cache → Cache tools → Export JSON**. Export from the location holding your summaries. For browser-local data, use the original browser profile and Foundry origin. For shared data, use the existing authorized v0.7 setup to export. If you used both, keep both files and review which export should win for matching hashes before importing. Treat the files as private.
3. Install v0.9.8, then enable it in the destination PF2e world. Once published, use the [v0.9.8 manifest](https://github.com/tcabanski/pf2e-chat-card-clarity/releases/download/v0.9.8/module.json) in **Setup → Add-on Modules → Install Module**. A fresh installation can skip the export and import steps.
4. On a GM browser, enable **Manage summaries in this GM session** in **Configure Settings → PF2e Chat Card Clarity**. Open **Spell Library → Import JSON**. Choose the v4 export, review added/replaced/unchanged counts, then confirm. Check the result and a known card. If a write could not be verified, review the library and re-import the same file; already-applied entries will be counted as unchanged.
5. A v0.7 v4 export can mix portable `s4:` entries with legacy-only `s3:` entries. Import validates the whole file, counts valid legacy entries as skipped, and stores only the `s4:` entries. Invalid records or older file formats are rejected. Keep the original export; v0.9 does not convert old hashes.
6. No old database, replica, credentials, or unfinished jobs are migrated or deleted. Installing this module does **not** stop or change the separately hosted v0.7 service. If you want AI, review the browser provider and limits; enter a key for the intended endpoint if needed. The new **Request AI results for new spells** setting starts **off**, even if an older version had automatic requests enabled.

## Use and transfer the Spell Library

- **Open Spell Library → Export JSON** downloads all saved description versions as `{ "version": 4, "entries": [...] }`. Each record has `hash` and `summary`. The `s4:` hash is SHA-256 over UTF-8 `JSON.stringify(["spell", rawDescription])`. Changes to the raw description produce a new version; prompt or model changes alone do not. Use Foundry over HTTPS (or HTTP on loopback) so the browser can calculate the hash.
- For a transfer, take that file to the destination world, opt in as its elected GM, and use **Import JSON**. Files up to 32 MiB and 50,000 records are validated in full before writing. Only the same hash is replaced. Other descriptions, including other versions of the same spell, remain untouched. A partial import reports verified counts and what is left unverified; it does not delete the old summary first. Export uses the same limits so its file can be reimported. If the library exceeds those limits, use a Foundry world backup.
- The World **Spell Library (PF2e Chat Card Clarity)** JournalEntry compendium (`world.pf2e-chat-card-clarity-library`) is created on demand. Authorized GMs can read it from any device. Keep its ownership **Owner** for GM and Assistant GM and **None** for Trusted Player and Player. It must be unlocked to import or save generation. If Foundry reports a conflict, unavailable storage or unsafe configuration, check that compendium and its permissions. Do not make it public or create a replacement pack of another type.
- JSON is a portable summary export, not a physical world backup. Back up the Foundry world using Foundry’s world backup features or a consistent copy of the whole world data directory, including its compendium database. Restore a physical backup using Foundry’s world restore procedure. Neither the physical world compendium nor JSON contains browser provider keys or browser job checkpoints. Keep exports and world backups private.

## Chat sharing and provider setup

- **Spell summary visibility** defaults to **GM Only**. Choose **GM and Players** to share eligible public cards. Players can hide summaries in their own chat. An opted-in active GM is elected via Foundry; another eligible GM can take over. Use one active tab per processing GM. Other GMs can read and export the private library without opting in; only the elected GM can import or generate. Players need Foundry’s **Query User** permission, not compendium access. Private, blind, restricted, mismatched, or edited chat content is not redistributed. History never starts generation.
- **Configure AI Provider** saves a full OpenAI-compatible chat completions URL, model, optional key, reasoning effort, and optional prompt override in the current browser. Use HTTPS (HTTP only on loopback); the provider must allow your Foundry origin via CORS. **Test Connection** sends synthetic text and may cost money. Saving settings does not call AI. A blank key preserves the saved key for the exact URL only; use **Clear saved key** to remove it. Browser local storage is not a secure vault.
- New eligible chats use saved summaries first. Automatic requests for misses require fresh opt-in. Use **Reprocess spell** or **Retry summary** on a card for a confirmed paid attempt. The module sends structured spell mechanics and control labels, not chat history or raw card HTML. Generated output is validated before use; original rules and native controls remain available. Review provider billing and retention before sending homebrew. Exports have no credentials or raw source fields, but summary text can contain private homebrew rules. Opt-in diagnostics exclude keys, URLs, raw source, and raw provider errors.

## Generate summaries in bulk

1. **Scan spell inventory** scans `pf2e.spells-srd` for free; it can be cancelled. Choose **25**, **100**, **Custom**, or **All** (at most 5,000 spells per job). **Generate missing summaries…** confirms the actual paid quantity. **Generate replacements…** is separate and only targets saved versions from the scan. A job does not overwrite an entry that changed after confirmation.
2. **Current activity** reports scanned or finished counts, saved, failed, skipped, remaining, uncertain requests, and time/cost information when available. Closing the window is safe; **keep the Foundry tab open** to continue a job. Jobs and their checkpoints live in the processing browser; saved results are already in the world. Closing the tab or reloading interrupts browser work. Reopen the library to review and explicitly resume or retry. An uncertain request may have been charged; it won't be replayed automatically. Pause or cancel stops new calls; already-sent requests and in-flight saves can finish. A GM handoff cannot guarantee exactly-once billing for requests already sent.
3. **Configure Processing Limits** controls timeout (default 60 seconds), concurrent requests (1–32, default 4), bounded retries, and per-job rate and budget settings. Token, estimated USD and elapsed-time budgets are soft stop thresholds, not billing caps. Before each new paid request the job checks usage and time accounted so far. All in-flight requests can finish, save and add charges past a limit. Enter both token prices to use a cost budget; missing provider usage stops jobs with a token or cost budget. Use provider-side spending limits if you need a hard cap.

**Failure details** identifies the failed stage and rule, with section or bullet numbers, expected and actual values, and HTTP status and elapsed time when known. Parse failures report length and an offset when available; incomplete replies can report the finish category and token counts. A fetch failure without an HTTP response cannot identify the cause; an uncertain request may already have been charged and requires explicit retry. Older receipts cannot supply missing context.

The elected GM can use **Copy failure details** on a failed chat card or for every failed or uncertain spell in a bulk job, even when only 20 are previewed. If clipboard access is blocked, press **Ctrl+C** or **Cmd+C** to copy the selected text. Copying does not send a report or retry requests.

Enable **Detailed failure reports** under **Configure Processing Limits** to include up to 16 section IDs, kinds, roles, and bullet and placeholder counts in **Copy failure details** for new failures. It is off by default and sends no extra requests. Live receipts are session-local; bulk receipts stay with that browser's job checkpoints. Disabling stops collection and omits that detail from subsequent copies; it doesn't erase older checkpoints or clipboard contents. No diagnostic structure goes to the console, players or Spell Library exports, and no report includes spell rules, prompts, raw provider text, URLs or keys.

## Local checks and build

Node.js 22+, Python 3.10+, and an installed Chromium for the browser checks (`CHROMIUM` may override the executable). Tests use synthetic documents and fake provider responses; no dependencies need installing.

```sh
npm test
node tests/browser-check.mjs
python3 tools/build.py --version 0.9.8
bash -n tools/release.sh
git diff --check
```

The offline corpus uses named synthetic examples, including Blur, Call Spirit, Far Sight, Wish Market, paragraph choices, ordered d6 results, and linked-heading regressions for Dinosaur Form, Element Embodied, and Summon Warden of the Wild, with browser checks that live controls retain their identity. Node checks provider decoding, rejected decisions and v4 transfers between simulated worlds. The browser suite also checks the rendered rules, live control identity, toggle focus and layout at 320, 390 and 960 pixels.

For optional manual review, leave automatic requests off and open previously saved cards in chat history. Compare the summary and original, especially negations, traits, linked exceptions and degree effects. Tab to disclosures and the original toggle, use Space or Enter, and verify controls remain in place after switching back. This needs no provider call.

The build makes a module-only `dist/module.zip` and `dist/module.json`. It does not publish or deploy anything.
