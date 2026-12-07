# Release report — v5.2.0 (identity, episodes, timing, integrity, troubleshoot log)

Base: v5.1.0 @ `1985e3c8992c720b5be444f592a2ce3477b30c5f` → this release.
All HEADs re-verified on 2026-12-07: A `1985e3c8` (v5.1.0), C `59db90f7`
(v2.28.0), B `0ff900c9`. Everything below is proven by executed tests
(`node tests/run-all.js` 505/505, python 32+5, labs 137 assertions) unless
marked CODE-VERIFIED or UNVERIFIED.

## What the owner reported → what was actually wrong → what was fixed

| Owner symptom | Root cause(s) | Status |
|---|---|---|
| Subtitles delayed / not synchronised with the voice | (a) wrong-fps/wrong-cut source files chosen as bases; (b) constant offsets in human files; (c) app-side remembered timing / SubSync / permanent cache (Repo C) | (a)+(b) FIXED bridge-side (timing-trust scoring + safe alignment, tests/timing.test.js 28 checks; refusal cases proven). (c) APP-SIDE — documented + patches; the Worker cannot hear the stream, and this release does NOT claim voice sync. |
| Translated subtitles wrong / incomplete / partly untranslated | multi-line cues dropped by the base parser; empty provider answers shipped the English source line inside the Sinhala file; workers_ai silently fell back to English | FIXED (multi-line protocol on every provider; empty/echo cues retried once then honest provider-failed; duplicate-loop + line-loss detectors; polish degradation guard) — tests/integrity.test.js 25 checks. |
| Wrong subtitle loads (wrong movie / wrong season+episode), incl. continuous episodes | ZoomLK had NO tt-id gate + a dead post-link regex; one-token overlaps surfaced foreign movies; year not required on title matches; no episode gates on the Lankan path; season-pack zips picked entries blindly; Stremio-OS 0→1 coercion; `?season=` override; tier-0 junk outranked IMDb-exact rows; the app-side issues U1–U6 | FIXED bridge-side (identity.js + episode gates + irrelevance cut-off + archive entry selection + query-param fix) — tests/identity.test.js 39 + tests/episode.test.js 26 + tests/version.test.js 41 checks. APP-SIDE parts are patched in pr-patch/03–06 (NOT fixed until upstream merges). |

## New in this release

- `worker/src/identity.js` — the shared identity discipline (strong title+year
  match with sequel awareness, episode gate, forced/HI + fps evidence).
- `worker/src/timing.js` — cue stats, runtime plausibility, onset-profile
  consensus (medoid), and the SAFE alignment engine (constant offset + fps
  drift; z-score ≥ 6, ≥ 60 % support, bounded offsets/rates; refuses sparse
  dialogue, wrong-episode references, and already-correct files).
- `worker/src/guards.js` — per-hour cost guards (env-configurable, optional
  ADMIN_SECRET; contract paths never limited).
- `worker/src/trouble.js` + `GET /api/troubleshoot` + Dashboard Tab 4 card —
  the per-title privacy-scrubbed troubleshoot log with the suspected-layer
  verdict (see docs/TROUBLESHOOTING.md).
- Six pr-patches against AnantPlay current HEAD (v2.28.0), all
  `git apply --check`-verified individually and stacked
  (docs/ANANTPLAY_UPSTREAM_ISSUES.md).
- Version/schema bump everywhere: `PIPELINE_VERSION 5.2.0`, `SCHEMA_VER 52`,
  `TOKEN_SCHEMA v52` — fixed artifacts get NEW URLs so AnantPlay's permanent
  per-URL cache cannot trap users on pre-fix files.
- KV TTLs for the intermediate key families (documented in README §Security);
  pre-v5.2 stored jobs/searches/artifacts are stale by definition.

## Also fixed (found during the re-audit, beyond the prior baseline)

- The zoom post-link regex could never match a real zoom.lk URL (a literal `g`
  was required at the URL end) — the zoom leg was silently dead on the live
  site. (before_repro #5; now tests/identity.test.js.)
- `searchHumanSubsCached` crashed with TypeError whenever SUBS_KV was NOT
  bound (the documented degraded mode) — a bare null was `.catch`-ed.
- The pipeline's own English-substitution fallback (`siTexts[i] || english`)
  in the polish swap path.
- TheSubtitleDB was queried with `/episode/0` for season-scoped requests.
- cinema.js bypassed `CINEMETA_BASE`, the subrequest budget counter and the
  pinned-redirect policy (it now uses fetchPinnedPage like everything else).
- Local-server parity: the OpenSubtitles comma-form request (HTTP 400 live),
  the missing mislabel guard, and the source timeout drift (15 s → 2.5 s).

## Known limits (stated honestly)

- The Worker still cannot hear the stream: no true voice sync, and a
  per-stream intro-cut offset can only be applied in the player (the
  troubleshoot log's verdict says exactly when that is the case).
- App-side issues (U1–U8 in docs/ANANTPLAY_UPSTREAM_ISSUES.md) are patched,
  not fixed — they need an upstream merge or a patched build.
- Device/emulator behaviour (SubSync, remembered picks, the app cache) is
  UNVERIFIED here; the Arena emulator plan in the evidence package covers it.

## Test gates (2026-12-07)

- `node tests/run-all.js` — 15 files, **505 PASS / 0 FAIL** (was 340 at v5.1.0;
  every v5.1 test still passes, plus the five new v5.2 suites).
- `python3 -m unittest discover -s tests -p 'local_server_test.py'` — 32 OK.
- `python3 -m unittest tests.ci_workflow_test` — 5 OK.
- Labs: v5 51/51 · v4.1 35/35 · v4 27/27 · v3 24/24 (+1 skipped-live).
- `npm run syntax` — OK (19 files incl. the four new modules).
- `npm run scan:secrets` — clean. `wrangler deploy --dry-run` — EXIT 0.
- `git apply --check` × 6 patches against AnantPlay HEAD `59db90f7` — OK
  (individually and stacked 01→06).
