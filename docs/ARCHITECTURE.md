# Architecture — v5.2.1 (fixed reality)

The worker speaks the Stremio subtitle-addon contract that Official AnantPlay
v2.27.1+ itself uses (`/manifest.json` + ranked `/subtitles/:type/:id.json`
+ `/sub/<token>.srt`), behind ONE URL. Everything below states the behavior
as it IS in v5.2.1 (the Muse blocking-review fixes); `CHANGELOG.md` lists the
defects each rule closes.

## Request flow

```
AnantPlay app ──► /subtitles/:type/:id.json   (listing: ranked entries)
                      │  per-title KV cache 6 h (identity-keyed)
                      ▼
                 pipeline (ranked legs, bounded, allSettled)
                      │  human sources → Whisper-ai → auto-translation
                      ▼
app fetches ──► /sub/<token>.srt               (the artifact)
                      │  token v52 decode-gated · gen-hashed URL
                      ▼
              POST /api/publish-srt             (corrections, overwrite-by-default)
```

## Locked semantics (the contract)

**Tokens & cache.** `TOKEN_SCHEMA_V = 52` is enforced at decode; pre-v52 tokens
read as missing/invalid. `jobIsStale(job)` covers every status with per-status
TTLs and deletes the artifact with the job. A corrected re-pipeline runs under a
NEW generation (`g`/`gen`) → a new URL. `publishSrt` overwrites by default
(`keepFirst` opt for the write-dedupe of identical re-uploads).

**Identity.** A strong match needs the year (30/30 fixture rule): sequel
markers, ambiguous multi-year evidence and “year unknown” are never identity.
The listing-cache key, the job key and the job's imdb/type all bind to the
decoded id (tt-identity).

**Episodes.** `parseStremioId` keeps 0 values. Episode evidence is
exact/unproven/mismatch — count-words are NEVER episodes; contradicting markers
stay unproven. `pickBestEntryFor` refuses wrong-episode entries and ignores the
ranking-order promise (forced/HI only when the set is unproven).

**Providers.** Numbered answers are strict in provider context: a renumbered or
duplicated marker is a protocol failure (ProviderError → failover); empty
answers after successful transport fail over. Validators use the lenient
one-argument form. `validateTranslations` enforces zero line-loss, per-cue
EN-leak and a tail check. `consensusBaseChoice` is a two-profile consensus;
`estimateTimingCorrection` refuses collapse.

**Subsource (G).** Rows, tokens and cache are keyless; the credential is
injected at fetch time only (`authParams`), cleanly on redirect.

**Guards.** Rate limits fail closed (broken KV read/write throttles).
Exhausted jobstart → contract-safe `202 + Retry-After + throttled:true` (the
app retries on 202; never 429 to the subtitle route), no job starts.
`/api/search`, query-param jobstart and human-token fetches are guarded.
`guardStatus` is admin-only.

**Troubleshoot.** Reports are scrubbed in the renderer AND before caching (no
secret, URL-credential, KV-verbose or hash leak in JSON or MD). Stale jobs are
stale in every status. Verdict order: integrity → bridge → app-side; a missing
artifact is a bridge verdict. Recent events are per-title.

**CORS.** `Access-Control-Allow-Headers` includes `X-Admin-Secret`.

## Module map (worker/src)

| Module | Role |
|---|---|
| `index.js` | Router, routes, CORS, token decode-gates, subtitle job body |
| `lib.js` | Token schema/decode, job keys, staleness, publishSrt, entry/episode evidence, safeFetchBytes + authParams |
| `pipeline.js` | Ranked legs, human→pivot→auto, consensus, integrity checks |
| `sources.js` | The human-source fleet, ranking, per-title cache |
| `providers.js` | Translation providers, numbered protocol, validators |
| `identity.js` | Title/year/episode identity (strongTitleMatch et al.) |
| `timing.js` | Cue timing, plausibility, correction estimation |
| `guards.js` | Fail-closed rate limiting, admin guardStatus |
| `trouble.js` | /api/troubleshoot + verdict engine (scrubbed) |
| `diag.js` | /api/diag (redacted) |
| `transcribe.js`, `languages.js`, `ring.js` | Whisper studio, language maps, event ring |

## App-side patch pack (`pr-patch/`)

01 font bundle · 02 longer 202-retry (3 tries, ~80 s) · 03 year-aware IMDb
lookup (wrong-year → refuse) · 04 year-scoped remembered picks · 05 real 14-day
cache TTL · 06 episode-parse boundaries. All six apply stacked, clean, onto
AnantPlay/android HEAD `59db90f` (2.28.0) — verified 2026-12-07. Java compile
and the emulator steps remain UNVERIFIED (no JDK/SDK here).
