# Troubleshooting a bad subtitle — the per-title log (v5.2)

This guide is for the bridge owner. When a subtitle plays wrong (wrong movie,
wrong episode, desynced, delayed, partly untranslated), the bridge can produce
ONE privacy-scrubbed log per problem title that you can share with:

* the **AnantPlay developer** (paste into a GitHub issue), and
* **another AI agent** (e.g. Arena) to reproduce and test in an Android emulator.

The log never contains API keys, tokens, IPs or subtitle text.

## 1. How to capture the log

1. Open the bridge dashboard in a browser — `https://<your-worker>/` (Tab 4:
   **Troubleshoot & Report**).
2. In the new **Per-title Troubleshoot Log** card (top of Tab 4), enter:
   * the title's **IMDb id** (use *Resolve* in Tab 2 if you only have a name),
   * the **type** (movie / series) and, for a series, the **season + episode**.
3. Click **Get troubleshoot log**. The verdict line appears above the Markdown.
4. **Copy Markdown** (to the clipboard), **Download .md**, or **Download .json**.
5. Reproduce the problem in AnantPlay once (play the title), then re-run the
   log — the lazy-start decisions only exist after the app has actually
   requested that title.

The same log is available programmatically:

```
GET /api/troubleshoot?imdb=tt0133093&type=movie            → JSON
GET /api/troubleshoot?imdb=tt0133093&type=movie&format=md  → Markdown
GET /api/troubleshoot?imdb=tt0903747&type=series&season=1&episode=2
```

Add `&fresh=1` to bypass the 5-minute per-identity cache of the report itself.

## 2. What the log contains

| Section | What it tells you |
|---|---|
| identity | exactly what AnantPlay asked for: type / IMDb id / season / episode |
| metadata | the title/year/runtime the bridge resolved from Cinemeta |
| search.decisionTrace | every accept/reject decision of the identity gates — why a post was rejected (prints another tt id, wrong year, episode mismatch …) and what survived |
| search.rows | the surviving candidates with their tier, identity evidence, episode evidence, forced/ai/fps flags |
| listingPreview | the entries in server order — entry #1 is what AnantPlay's auto-pick takes |
| jobs | the si/ta job records: status, provider, pivot language, integrity results, duration vs the 35 s budget, and the published artifact's timing statistics (cue count, first/last cue, density) |
| verdict | the suspected layer + evidence + the exact next step |

## 3. Reading the verdict

* **bridge** — a bridge-side search/download/translation step failed. The log
  names the exact error code. Action: re-request with `?fresh=1`; if it
  persists, share the log with the bridge developer.
* **source-file** — the chosen subtitle file itself has implausible timing
  (truncated / forced-only / wrong cut) or carried a detected offset/drift.
  Action: `?fresh=1` picks the next-best candidate. For an intro-cut stream the
  file cannot be re-cut bridge-side — use the app's Subtitle Timing.
* **translation** — the translated file failed an integrity check (empty/leaked
  cues were retried). Action: `?fresh=1`; share the log if it repeats.
* **app-side** — the bridge's artifact is healthy; the symptom points at
  AnantPlay itself. This is the most important verdict for the app developer.
* **unknown** — not enough evidence yet (usually: no job has run for that
  identity). Play the title once, then re-run the log.

## 4. App-side suspects: the exact owner checklist

When the verdict is **app-side** (or you want to rule the app out), in AnantPlay:

1. **Clear the app's subtitle cache.** AnantPlay caches every downloaded
   subtitle *per URL forever* (no TTL): Settings → Storage → Clear cache (or
   Android Settings → Apps → AnantPlay → Clear cache). A file cached before a
   fix keeps playing until this is done.
2. **Check the remembered pick.** The app remembers the last subtitle you chose
   per title (`subPicks`) and replays it. Pick the subtitle manually once (the
   picker shows the file names) so the remembered entry points at the right file.
3. **Check remembered timing.** A subtitle delay you once set is remembered per
   title (`subTiming`). Open the subtitle panel and set **Timing back to 0**.
4. **Check Auto subtitles** is set to your language and the addon URL is the
   v5.2 bridge (`/manifest.json`).
5. **Update the app.** App-side fixes land upstream in
   [AnantPlay/android](https://github.com/AnantPlay/android) — check you are on
   the latest release (≥ v2.28.0 at the time of writing).
6. If desync persists on a stream whose intro is cut, use the player's
   **Subtitle Timing / SubSync** — the bridge cannot hear the stream, so a
   per-stream offset can only be applied in the player.

## 5. Privacy contract

* No API keys, tokens, client IPs or private URLs appear in the log
  (pattern-scrubbed + configured secret values redacted, same as `/api/diag`).
* No subtitle text is included — only counts, timestamps and file names.
* The endpoint is rate-limited (`RATE_TROUBLESHOOT_PER_HOUR`, default 12/h) and
  downloads at most ONE subtitle file (the published artifact) to compute its
  timing statistics.
