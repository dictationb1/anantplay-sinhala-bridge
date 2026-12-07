# AnantPlay (upstream) app-side issues — evidence & patches

Verified against **AnantPlay/android** current HEAD
`59db90f77c34e1018fcb6c4e6274baa72ed2ee3a` (**v2.28.0**, 2026-12-07).

These are defects **inside the official Android app** that the bridge (Repo A)
cannot fix from its side — the bridge output is provably correct while the app
still misbehaves. Each has a patch in `pr-patch/` verified with
`git apply --check` against that HEAD (individually AND stacked 01→06).

> **These are NOT fixed for you until upstream merges them or you use a patched
> build.** The bridge-side mitigations below reduce the impact where possible.

---

## U1 — Title-only first-hit IMDb lookup, no year

* **Where:** `src/me/champdev/weblock/Subs.java:626-630` (`imdbFor`) —
  `return hit.get(0).id;`
* **Symptom:** a page titled "Dune (2021)" can resolve to the 1984 Dune (or any
  same-named title Cinemeta lists first) → the addon is then queried for the
  WRONG IMDb id → wrong movie's subtitles, or none.
* **Reproduce (emulator/device):** open a site page whose title carries a year
  in brackets and whose movie shares its name with an older/newer title; watch
  the addon request in `adb logcat` (the `subtitles/…/<tt id>.json` URL).
* **Expected vs actual:** expected the year-equal match; actual the first hit.
* **Patch:** `pr-patch/03-year-aware-imdb-lookup.patch` (year-equal hit wins;
  `findSubs` passes the page-title year).
* **Bridge-side mitigation:** none possible (the app sends the id it resolved);
  the bridge's `/api/resolve` surfaces ambiguity instead of guessing.

## U2 — Remembered subtitle pick keyed by a year-stripped title

* **Where:** `src/me/champdev/weblock/PlayerActivity.java:2429-2443`
  (`subKeys`) + `History.same` (`History.java:103`) which strips
  `(19|20)xx` years.
* **Symptom:** a subtitle picked for "Dune (2021)" replays automatically for
  "Dune (1984)" on the same site — the wrong movie's file, remembered.
* **Reproduce:** play title A, pick a subtitle; play same-named title B
  (different year); the remembered pick auto-applies.
* **Expected vs actual:** expected per-title-year memory; actual shared memory.
* **Patch:** `pr-patch/04-year-scoped-remembered-picks.patch`.

## U3 — Permanent per-URL subtitle cache, no invalidation

* **Where:** `src/me/champdev/weblock/SubFetch.java:42` —
  `String key = sha1(...url...)` → `cache/subs/<key>.srt`, returned whenever
  `f.length() > 0`. No TTL, no version, no invalidation anywhere.
* **Symptom:** once a (bad) subtitle was downloaded from a URL, that URL serves
  the SAME cached bytes forever — even after the provider fixed the file. The
  owner keeps seeing a fixed bug.
* **Bridge-side mitigation (deployed in v5.2):** every artifact/token schema
  bump changes the URL (`TOKEN_SCHEMA v52`), so fixed subtitles are served
  under NEW URLs the app has never cached. This is why the bridge bumps tokens
  with every fix — but the app-side fix is still needed for every OTHER addon.
* **Patch:** `pr-patch/05-subtitle-cache-ttl.patch` (optional TTL parameter:
  an expired entry re-downloads and overwrites).

## U4 — Blind first-entry auto-pick with no release matching

* **Where:** `src/me/champdev/weblock/PlayerActivity.java:2497` (`autoSubs`) —
  `findSubs(lang, found -> addSubtitle(found.get(0)), false);`
* **Symptom:** whatever the merged list's first entry is gets auto-loaded —
  if ANY source returns a wrong-identity/wrong-language row first, it wins.
* **Bridge-side mitigation (deployed in v5.2):** the bridge listing now leads
  with identity-gated, episode-proven rows only (the junk is omitted, not
  demoted), so `found.get(0)` can no longer be a wrong-movie row **when the
  addon you set is this bridge and it is first in the merge**. Other sources
  the app queries in parallel (its own OpenSubtitles/SubDL legs) are not
  protected.
* **Patch:** none (needs a release-matching heuristic upstream — a design
  decision, documented here for the maintainer).

## U5 — Fixed 10 s/25 s HTTP-202 retries, Retry-After ignored

* **Where:** `src/me/champdev/weblock/PlayerActivity.java:2588-2595` —
  `postDelayed(…, attempt == 0 ? 10000L : 25000L)`; no `Retry-After` handling
  (`RetryLaterException` carries no header info).
* **Symptom:** a cold-cache translation that needs ~40 s fails in the app even
  though the bridge answered every poll correctly; the finished file sits
  unused until the user replays.
* **Patch (existing, updated):** `pr-patch/02-http202-retry-extension.patch`
  (a third retry at +45 s).
* **Bridge-side mitigation (deployed in v5.2):** the base translation targets
  ≤ 20-25 s; slow pivots are visible in the troubleshoot log's
  `withinAnantPlayBudget` field.

## U6 — Episode regex overreach and season defaulting to 1

* **Where:**
  * `PlayerActivity.java:1892-1899` (`pageEpisode`) — `E(\d+)` with no word
    boundary + `: 1` season default;
  * `History.java:19-25` (`EP_TEXT`/`EP_URL`/`EP_ONLY_URL`) — "Episode/Ep +
    digits" anywhere in a title, and `[?&]s=`/`[?&]e=` query params treated as
    season/episode.
* **Symptom:** a page title like "The E3 Showcase" or a URL with `?s=2` (a
    search param) parses as season 1 episode 3 → the addon is asked for
    `series/ttXXXX:1:3` → wrong-episode subtitles while "episodes continue one
    after another".
* **Patch:** `pr-patch/06-episode-parsing-boundaries.patch` (word boundary on
  the bare-E pattern; the intent's season extra beats the blind default).
  The `EP_URL` query-param patterns are riskier to change upstream and are
  documented here instead.
* **Bridge-side mitigation (deployed in v5.2):** even when the app asks for the
  wrong episode, the bridge serves only episode-proven rows for that identity.

## U7 — Speech-based SubSync: unverified on device (NOT patched)

* **Where:** `SubSync.java`, `SpeechMeter.java`, `AudioScan.java` +
  `PlayerActivity.java:2638-2870`.
* **What we verified (code only — UNVERIFIED on a device):** the algorithm
  cross-correlates cue bins vs speech-energy bins, needs ≥ 90 s of sound,
  requires a sharp winner and two agreeing halves, tries for up to ~20 min,
  and persists the found offset per title+URL (`subTiming`). Failure modes:
  quiet/voiced music, live/protected streams that cannot be pre-scanned, and
  giving up with "Could not line the subtitles up".
* **Owner impact:** "tried voice sync, did not correctly sync" is consistent
  with (a) a subtitle whose TIMING FAMILY differs from the stream (a 25 fps
  file on a 23.976 stream — the bridge now detects and corrects this at the
  source when a reference exists), or (b) the SubSync confidence gates refusing
  the match. The troubleshoot log's timing verdict distinguishes them.
* **Patch:** none — the estimator is conservative by design; changing it needs
  device testing we cannot do here. The Arena emulator plan includes a
  SubSync test.

## U8 — The addon listing is queried only with an IMDb id

* **Where:** `PlayerActivity.java:2400-2416` (`findSubs`) — `id.isEmpty() →
  null → "not on OpenSubtitles"`.
* **Symptom:** pages without a resolvable IMDb id (plus U1's mis-resolutions)
  never reach the addon at all.
* **Patch:** none for this repo (fixing it means sending title+year to the
  addon, a protocol change). Documented for the maintainer.

---

## Apply-check evidence (2026-12-07)

```
repo: AnantPlay/android @ 59db90f77c34e1018fcb6c4e6274baa72ed2ee3a (v2.28.0)

git apply --check pr-patch/01-noto-sans-tamil-font.patch        OK
git apply --check pr-patch/02-http202-retry-extension.patch     OK
git apply --check pr-patch/03-year-aware-imdb-lookup.patch      OK
git apply --check pr-patch/04-year-scoped-remembered-picks.patch OK
git apply --check pr-patch/05-subtitle-cache-ttl.patch          OK
git apply --check pr-patch/06-episode-parsing-boundaries.patch  OK

stacked application (01→02→03→04→05→06, in order): all six apply cleanly
```

The patches are also each independently applicable against the same base
(separate PRs). No push, PR or issue was opened on the owner's behalf —
the owner (or Arena) submits them.
