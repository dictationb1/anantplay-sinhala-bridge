# Changelog — AnantPlay Sinhala/Tamil Subtitle Bridge

Version truth (v5.2.1): this file, `package.json`, `README.md` and `wrangler.toml`
all carry the **same** version. Earlier releases drifted (README/docs said
v5.1.0 or v5.2.0 inconsistently); `VERSIONING.md` defines what the numbers mean.
The historical release reports under `docs/RELEASE_REPORT_*.md` describe the tree
as it shipped at that tag and are not rewritten.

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
