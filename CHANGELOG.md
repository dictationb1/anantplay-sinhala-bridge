# Changelog — AnantPlay Sinhala/Tamil Subtitle Bridge

## v5.3.1 (the live-502 + 202-forever hotfix) — 2026-12-11

Zero-trust reproduction against the LIVE v5.3.0 worker (45 titles: the locked
30 + the owner's Tamil/old 15) found two production playback failures:
first Sinhala entry 200 was only 10/45 (23 dead-502 first entries, 10
202-forever, 6 honest-empty — all 5 Tamil titles have ids Cinemeta does not
know; TheSubtitleDB answers not_found for them too).

- **ROOT CAUSE (A) — the OpenSubtitles download User-Agent.** Live-proven by
  direct curl from this environment: `dl.opensubtitles.org` serves the gz
  file to a BROWSER UA, but the worker's legacy `TemporaryUserAgent`
  (SubOs.java:26) gets `cf-mitigated: challenge` 403 from Cloudflare on
  EVERY download. The v5.3 captcha2 cookie-handshake code was correct; the
  UA was wrong. FIX: `OS_UA` is now a desktop-Chrome UA (worker +
  local server). Verified live: with the browser UA the same URL downloads
  a real 1,688-cue Sinhala gz file (52 KB) in one retry with the cookie.
- **ROOT CAUSE (B) — the translation chain order.** Production chain was
  pa → gemini → workers_ai → google_gtx (no Azure key configured). A pa
  stall burned the full 10-minute deadline before the keyless gtx (proven
  fast: 0.4 s / 500 lines live) ever ran; live-proven on tt0068646: 14+ min
  stuck at progress 3/4, then a deadline 502, repeatedly. FIX:
  DEFAULT_CHAIN is now `pa,azure,google_v3,google_gtx,gemini,workers_ai` —
  the keyless gtx runs BEFORE the LLMs. Tests updated and pinned.
- Version bumped 5.3.0 → 5.3.1 (package.json, PIPELINE_VERSION, local
  server, README, dashboard).
- Recommended for the owner's deploy (NOT done here — no-deploy rule):
  `npx wrangler secret put AZURE_TRANSLATOR_KEY` (2M chars/month free) makes
  Azure the first deterministic MT and removes reliance on keyless endpoints.

Version truth (v5.3.1): this file, `package.json`, `README.md` and `wrangler.toml`
all carry the **same** version. Earlier releases drifted (README/docs said
v5.1.0 or v5.2.0 inconsistently); `VERSIONING.md` defines what the numbers mean.
The historical release reports under `docs/RELEASE_REPORT_*.md` describe the tree
as it shipped at that tag and are not rewritten.

### Verification delivered with this branch (2026-12-11, zero-trust)

- **BLOCKER fixed — `tests/fixtures/pack.zip`.** The uploaded candidate ZIP
  omitted the fixture (Muse: 597 PASS / 2 FAIL, `worker.test` ENOENT). The
  fixture is tracked again and byte-reproducible with
  `node tests/fixtures/make-fixtures.mjs` (sha256
  `b23e9806f4514b52fc0fe795ea7159c2074d197aa69f246b1805560bb517a864`);
  `node tests/run-all.js` = **704 PASS / 0 FAIL** (19 files, pack.zip reads
  included). The owner's two ZIPs are deleted from this branch; only
  `tests/fixtures/pack.zip` remains a tracked archive.
- **`tests/disappearing_subs.test.js` is now a real suite** (the evidence pack
  claimed it as a spec in a ZIP that did not contain it): gap-SRT parse
  survival, truncated-SRT honest demotion (never a parse-502), +2 s offset and
  rate-1.0417 recovery, ±120 s intro-cut applied / 8-minute recap REFUSED
  (an out-of-range shift is never applied), patch-07 static invariants, and a
  §6b section that asserts the renderer/SELECTION_FLAG_DEFAULT/reload
  invariants on the REAL `PlayerActivity` with the full pr-patch stack — run
  in both CI workflows with `ANANTPLAY_SRC` set (a skipped §6b in CI fails).
- **45-title BEFORE/AFTER gates in CI.** `lab/acceptance-titles.mjs` now
  carries `EXTRA_15` (the owner's 15 ids, recorded not invented) and
  `ACCEPT_ALL45`; `lab/verify_live_batch30.mjs` gained `BATCH_SET=45` and
  `GATE=1` (dead 5xx / stalled 202 / listing error / wrong-episode ⇒ non-zero
  exit). The `live-batch` job measures production read-only with all 45; the
  new `preview-after` job boots the candidate as a local preview worker (real
  workerd, local KV, zero deploy) and gates on first-entry 200-parseable
  Sinhala or honest empty.
- **Id verification (`lab/verify_tamil_ids.mjs`).** Every one of the owner's
  15 extra ids is checked against the same sources the app's `Catalog.java`
  reads (Cinemeta `/meta/…` + `/catalog/…/search=…`) and against the
  production bridge's honesty: an id no catalog knows must get an empty
  listing (never invented entries); a wrong id fails the gate with the
  catalog's own id printed for the owner. App-side "no metadata" UX stays an
  owner action until those ids are confirmed from the app catalog.

## v5.3.0 (the playback-failure overhaul) — 2026-12-09

Built from a live zero-trust reproduction of the owner's 2026-12-09 report
(Android 13 x86_64 emulator, AnantPlay x86_64 test build, Auto subtitles =
Sinhala): title pages work, the addon is accepted, but Sinhala subtitles fail
during playback. Every problem below was reproduced against the live v5.2.1
worker BEFORE the fix (evidence: the before/after table in the fix pack), and
the after-table is a local `wrangler dev` / hermetic-lab run plus read-only
live checks. NOT deployed to production by this change.

- **The OpenSubtitles legacy download 401 (the 502 first entry).** Every
  `dl.opensubtitles.org` link 302s to a same-site `captcha2/redirect-…` bounce
  whose only job is to set a `PHPSESSID` cookie and point back at the
  download; the v5.2.1 fetch followed the redirect WITHOUT the cookie, hit the
  bot wall (401/403) and every legacy OS download 502'd (live: Shawshank FXG,
  all three Breaking Bad S01E01 human files). `safeFetchBytes` now performs
  the handshake the way a browser does — captures the session cookie, retries
  the ORIGINAL URL with it, cookie scoped to the allowlisted OS host family —
  live-verified with curl (the 401 file downloads as a real 198 KB Sinhala
  SRT, 1,879 cues).
- **Broken first entries can no longer be the auto-pick (validate.js, new).**
  The listing ranks VALIDATED-OK human rows first (really downloaded, ≥ 8
  cues, script-verified), drops VALIDATED-BAD rows, keeps unverified rows
  after the good ones, and a real download failure at `/sub/` time poisons
  the row so the NEXT listing drops it (self-healing inside the 6 h search
  cache window). Validated rows are also PRE-FETCHED under the exact token
  the listing hands out, so the player's download is an instant cache hit.
  Guarded by a new `validate` cost bucket (120/h, cache hits are free).
- **Wrong episode files inside episode listings.** The OpenSubtitles legacy
  API — queried episode-scoped — still answers foreign-episode files
  (live-proven: `Breaking_Bad_S01E01_Pilot_…` inside the S01E02 results).
  v5.2.1 stamped every API row `episodeGate: 'exact'` on API trust alone.
  v5.3 decides the gate from the row's OWN name evidence: a release name that
  contradicts the requested S/E → the row NEVER exists; a name that proves it
  → 'exact'; no episode evidence (a season pack) → 'unproven' (omitted from
  episode listings; the episode-exact auto entry serves instead). Applies to
  every API source (OpenSubtitles, Stremio addon, TheSubtitleDB, SubDL,
  Subsource) and to cached listings via the HUM_SCHEMA v52 → v53 bump.
- **Unknown ids no longer offer subtitles.** A listing resolves the Cinemeta
  meta first (following the v3 → cinemeta-live redirect, distinguishing
  unknown from unreachable — a Cinemeta outage never empties real titles) and
  answers an EMPTY listing for ids Cinemeta does not know. TheSubtitleDB's
  garbage rows for unknown ids (an empty `title.name` — live: a "Rich Man
  Poor Woman" file answered for tt9999999) are rejected, and its title.name
  must match the requested title (strictNameMatch — no subtitle for a
  different movie with a similar name).
- **Translation readiness (202-forever is gone).** (a) The auto job STARTS AT
  LISTING TIME (background, guarded) instead of at the player's first poll;
  (b) a stalled translating job (no progress for 2.5 min) is RESUMED from the
  `/sub/` poll path too — the v5.2.1 resume only lived in a code path the
  player never calls (live: the Dune Part Two job sat at 2/3 for 10+ minutes
  while every poll answered 202); (c) a job translating longer than
  TRANSLATE_DEADLINE_MS (10 min) fails HONESTLY (provider-failed, 60 s TTL)
  so the player can fall back instead of 202-ing forever.
- **Honest no-source listings.** When the whole fleet AND the fast pivot
  probes (the same probes the lazy job uses) are empty, fresh no-source
  verdicts are recorded at listing time and the auto entries are hidden: a
  title with no subtitle source anywhere answers EMPTY (live: tt0000001/
  Carmencita 1894 got auto entries that could never finish).
- **Duplicate releases deduped across spellings.** The release fingerprint is
  normalized (lowercase, any container suffix stripped, dots/underscores
  folded) — "FXG", "FXG.srt" and "FXG.avi" are ONE row (live: Shawshank
  listed the same FXG file twice, the dead twin above the working one).
- **Troubleshoot log (Tab 4) now shows the download-validation table** —
  which listed human rows really download (ok/bad + reason/pending) — plus
  the existing identity trace, jobs and verdict.
- **Schema/version bumps (cache invalidation):** release 5.2.1 → 5.3.0,
  SCHEMA_VER 52 → 53 (every stored job record re-validates; pre-bump records
  auto-heal), TOKEN_SCHEMA v52 → v53 (old tokens read as expired → fresh URLs
  for corrected content), HUM_SCHEMA v52 → v53 (pre-bump cached searches are
  bypassed, never served). A ≤ 5-minute window after deploy may 404 old tokens
  held in a client's browser cache — the player re-lists on the next playback
  and gets fresh URLs. Guard buckets: new `validate` bucket documented in
  guards.js.
- **Not fixed here (app-side, delivered as `pr-patch/` files):** the player's
  no-fallback auto-pick (`found.get(0)` + RetryLater-only retries + an
  IOException ends the video's subtitles) — upstream AnantPlay patch
  `07-subtitle-fallback.patch`; and the ARM-only warp helper — upstream patch
  `08-warp-x86-64.patch`. Both are in the fix evidence pack with apply
  instructions; the owner applies them to AnantPlay/android.

### v5.3.0 acceptance build (Arena zero-trust verification) — 2026-12-09

The candidate fix pack was verified, not trusted, before anything was merged.
This is what the verification itself changed:

- **Stale version gates removed.** The pack shipped with CI-breaking pins:
  `lab/verify_worker_v5_e2e.mjs` asserted `version === '5.2.1'` in three
  places (the lab therefore FAILED 3/52 on its own 5.3.0 tree),
  `tests/browser/http_contract.mjs` pinned 5.2.1 in three places,
  `tests/local_server_test.py` pinned 5.2.1 in two places, the browser pass's
  title check and `bridge-ui/public/index.html` still said v5.2.1. Every one
  now reads the release version from the artifact it tests (the worker's
  `/health`, the server's `PIPELINE_VERSION`, the page content) so a bump
  cannot leave a literal behind.
- **The 30-title evidence is the LOCKED list, and both halves use it.**
  The pack's evidence used a different 30 (Matrix/Forrest Gump/Gladiator/Lion
  King/Office/One Punch Man) than the acceptance list; `lab/acceptance-titles.mjs`
  is now the single list, `lab/verify_live_batch30.mjs` measures production
  (BEFORE, read-only) and `lab/verify_owner_report_v53.mjs` runs the SAME list
  through the fixed worker (AFTER). The AFTER check now also requires real
  cues and forbids the owner's named junk rows (Papanasam, S01E03-in-E01,
  the S01E01 Pilot inside E02, the Romanian "sin" file) from being first.
- **The acceptance lab is a hard CI gate** (it was only syntax-checked before),
  alongside the live BEFORE batch, live production contract checks, a
  full-page screenshot audit that measures each capture in-page (blank/flat/
  clipped/tofu all fail), the APK native-ABI proof (arm64-v8a, armeabi-v7a and
  x86_64 `libwarp.so` listed from the built APK), and the emulator landscape
  round-trip.
- **Evidence survives a blocked network.** Every job re-emits its measured
  results as check-run annotations (`::notice`/`::error`) because the blob host
  that serves Actions artifacts is unreachable from this repository's
  automation — a green badge alone is not accepted.
- **`local-server/__pycache__` is gone and cannot come back**: it was shipped
  inside the fix pack; the tree ignores it and CI checks `git ls-files`.

## v5.2.1 (verification follow-up) — 2026-12-07

Zero-trust verification of the v5.2.1 tree, done by re-running every gate and
re-reading every claim. What the re-run actually caught, and the evidence for
each fix is a green `.github/workflows/arena-verify.yml` run:

- **Version truth was still broken.** `local-server/server.py` answered
  `"version": "5.2.0"` in five literals while the Worker said `5.2.1`, and the
  committed `package-lock.json` was still at `5.1.0` — the earlier "version"
  suite only checked token-schema numbers, never the manifests. The server now
  has one `PIPELINE_VERSION` constant, the lock file is synced, and
  `tests/version.test.js` asserts package.json / package-lock root /
  PIPELINE_VERSION / the local server / README / CHANGELOG all agree.
- **The Python suite was RED while only Node counts were reported** (3 failures,
  1 error — all this same drift). It is green now: 45 tests.
- **A perfect Sinhala translation was rejected as "English-leaking".** SFX / CC /
  music pass-through cues (`[GUNS COCKING]`, `♪ music ♪`, `(SIGHS)`) were
  counted as leakage, so the owner saw "subtitles failed" for a correct
  translation. Fixed narrowly: real English dialogue and bracketed *sentences*
  still fail.
- **`pipeline.test.js` was network-dependent.** One mock fell through to the
  real internet, so on a runner with connectivity the real Cinemeta runtime made
  a short fixture look truncated and the suite crashed. Unmocked URLs now throw;
  the whole suite passes with all outbound traffic blocked.
- **The verification workflow itself** (`arena-verify.yml`): bridge tests,
  a real Chromium dashboard pass (desktop + mobile, both troubleshoot
  downloads, console errors are failures), an unpatched-vs-patched Android
  build, and a KVM emulator run that installs the patched APK and proves it by
  `sha256` (upstream's `build.sh` ignores `VERSION_NAME`/`VERSION_CODE`, so the
  APK cannot self-describe as patched).
- The two owner-uploaded ZIPs at the repository root are removed from the
  tracked tree; only `tests/fixtures/pack.zip` remains.

## v5.2.1 — 2026-12-07 (the Muse blocking-review fixes)

Identity hardening, entry-selection truth, provider protocol strictness, timing
integrity, publish/correction semantics, keyless Subsource, and the trouble log
verdict order. Every item below is covered by `tests/muse_regressions.test.js`
or the named suite.

### Token schema & cache invalidation (Blocker A)
- `TOKEN_SCHEMA_V = 52` is **enforced** everywhere a token is decoded
  (decode-keyed gates) and self-declared in new tokens (`v:52`). Pre-v52 tokens
  read as **missing** (`/unknown|invalid|token|expired|not found/i`, 404|400) —
  no more serving pre-fix artifacts behind a new URL. `tokenSchemaOf` reads the
  schema out of the token; nothing ever *claims* an enforced schema.
- `jobIsStale(job)` covers **every** status with per-status TTLs (error 60 s,
  no-source 15 min, done 24 h, translating 180 s, queued 120 s). A stale job is
  deleted **together with its artifact** (`deleteStoredSrt`) and the job key.
  `errorJobIsStale` remains the error-status slice for old callers.
- Generation-hashed token URLs (`g` / `gen`): a corrected re-pipeline gets a
  **new** generation → a new URL → client caches can never pin the wrong blob.
  First generation keeps the legacy deterministic id (app-side remembered-pick
  continuity). `jobGenOf(job)` exposes the generation (`register` → `source` →
  `provider`).
- `publishSrt` **overwrites by default**: a corrected translation for the same
  identity replaces the stored blob (the first-blob-wins trap is gone). The
  `keepFirst` opt preserves the write-dedupe for identical re-uploads.

### Episodes & entries (Blocker B)
- `parseStremioId` keeps `0` values (specials `…:0:2`, season-level `…:1:0`).
- `entryEpisodeEvidence` parses `S02E02`, `E02`, `Ep.2`, `2x02`, `S2 E2`,
  `Season 2/E02`, double episodes `S01E01E02` (`episodes:[1,2]`) and season
  counts (`season:1` only).
- `episodeGateOf` is exact/unproven/mismatch only — count-words ("10 episodes")
  are NEVER episodes; contradicting markers stay *unproven*.
- `pickBestEntryFor` refuses entries that carry contradicting or wrong-episode
  evidence and **ignores the ranking-order promise**: forced/HI files are only
  chosen when the candidate set itself is unproven.

### Identity (Blocker C)
- `strongTitleMatch` demands a **year** for a safe match (30/30 on the title
  fixture set): sequel markers ("Part 2") compare against the requested title;
  ambiguous multi-year evidence is never first-hit-wins; "year unknown" is not
  identity (need the year or a tt id).

### Provider protocol (Blocker D)
- `unwrapNumbered` in provider context treats a renumbered marker as a
  **protocol failure** (`ProviderError`, failover); the lenient one-argument
  form remains for validators. `parseNumberedMulti` rejects duplicate numbering
  (answer shift) instead of appending it to the previous cue.
- An empty answer after successful transport **fails over** (no silent empty map).

### Translation validation & consensus (Blocker E)
- `validateTranslations` enforces zero line-loss, per-cue English-leak checks
  and a tail check that catches trailing untranslated explanations.
- `consensusBaseChoice` is a true two-profile consensus: an implausible primary
  is rejected in favour of a plausible reference; two plausible profiles keep
  the primary. `estimateTimingCorrection` refuses collapse (a correction must
  never shrink the duration).

### Troubleshoot log (Blocker F)
- Troubleshoot reports are **scrubbed in the renderer** (every dynamic string:
  metadata, failed legs, decision trace, event rows, JSON blobs) AND scrubbed
  before the report is cached. The stale flag uses `jobIsStale` for every
  status. The per-title event list is filtered out of the global ring.
- Verdict ordering is integrity → bridge → app-side, and a **missing artifact
  is a bridge verdict** (it used to fall through to “source file”).

### Subsource keyless (Blocker G)
- Subsource rows, tokens and cache entries are **keyless**; the credential is
  injected at fetch time only (`authParams`, clean on redirect). The 404
  suppression for missing keys is gone.

### Guards (Blocker H)
- Rate-limit counters **fail closed**: a broken KV read or write throttles the
  request (an uncounted request is a bypass). `/api/search`, query-param
  jobstart and the human-token routes are guarded; an exhausted jobstart bucket
  answers the contract-safe `202 + Retry-After + throttled:true` (never 429 —
  the app retries on 202, not 4xx) and starts no job. `guardStatus` is
  admin-only (`X-Admin-Secret`).

### App-side patch pack (pr-patch 01–06, verified stacked on AnantPlay/android 59db90f)
- 03: `imdbFor(title, series, year)` — a year-equal Cinemeta hit beats the
  first hit; hits carrying years that match NONE → return "" (no wrong-movie).
- 04: remembered picks are year-scoped in the `t:` key.
- 05: the subtitle cache TTL is a real 14-day default (the old patch's opt-in
  was a no-op).
- 06: `S01E02` parses without the space; E-numbers are digit-anchored; a
  catalog season of 0 (specials) survives.

### Tests
- `tests/muse_regressions.test.js` — 79 assertions of the FIXED behavior with
  the reproduction probes' exact shapes. `tests/run-all.js`: 16 files,
  595 PASS / 0 FAIL.

## v5.2.0 — 2026-12-06
- Identity, episodes, timing, integrity checks and the troubleshoot log.
  Shipped with the blocking defects above (see `docs/RELEASE_REPORT_v5.2.md`
  for the tree as tagged; its verification claims are historical).

## v5.1.0 — 2026-12-05
- The “no subtitles of any language found” lie ends (honest per-source
  decisions). See `docs/RELEASE_REPORT_v5.1.md`.

## v5.0.x — 2026-12-04
- The ONE-URL Stremio-contract engine. See `docs/RELEASE_REPORT_v5.0.md`.
