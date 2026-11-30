# RELEASE REPORT — AnantPlay Sinhala/Tamil Subtitle Bridge v5.0.0

**One URL. Every device. Official AnantPlay unmodified. Update-proof.**

- **Release:** `anantplay-sinhala-bridge` v5.0.0 (from v4.1.0 @ `230ab31`)
- **Date:** 2026-11-30
- **Target:** Official AnantPlay **v2.27.1** (verified against the live tag `2dafc44`)
- **Deliverable:** one Cloudflare Worker URL — `https://<your-worker>/manifest.json` — pasted
  once into **Settings → Player → Subtitle addon**, plus **Auto subtitles = Sinhala** (or Tamil)

---

## 1. What this release is

v5.0.0 turns the v4.1 multi-language engine into the **native, one-URL subtitle addon for
Official AnantPlay (v2.27.1+)** — a single Stremio-protocol addon URL that delivers:

1. **Sri Lankan human subtitles first** — PirateLK, Zoom, Baiscope, SubZ (all merged into the
   bridge; users no longer need the separate addon), then OpenSubtitles, TheSubtitleDB (incl.
   Whisper `ai_transcribed` files), SubDL and Subsource (the viewer's own keys);
2. **Instant auto-translation** when nothing human exists — English first, then a
   **multi-language pivot** (Hindi → Tamil/Sinhala → Spanish → French → Korean → Japanese)
   translated **directly** into Sinhala/Tamil;
3. **A Whisper audio-to-SRT studio** for videos with zero subtitles anywhere — upload a clip,
   get a timed `.srt`, auto-translated and optionally published under the movie's IMDb id for
   **every** AnantPlay user;
4. **A clean 3-tab dashboard** (Setup · Pre-translate · Whisper/Upload), `textContent`-only.

Nothing in Official AnantPlay changes: the bridge speaks the protocol AnantPlay itself
implements (verified line-by-line against v2.27.1's `Subs.java`, `SubFetch.java`, `SubOs.java`,
`PlayerActivity.java`, `Sources.java`, `SourcesActivity.java`, `Sites.java`), so **future
official updates stay compatible by construction**.

---

## 2. Phase 1 — forensic protocol alignment with Official AnantPlay v2.27.1

Every claim below was read out of the v2.27.1 source (tag `2dafc44`) before a single line was
written:

| AnantPlay v2.27.1 fact | Where | v5 bridge behaviour |
| --- | --- | --- |
| `Subs.addonUrl()` strips a trailing `/manifest.json`, then appends `/subtitles/` and `<type>/<id>.json` | `Subs.java:70` | `GET /manifest.json` is a valid Stremio v3 manifest; the constructed path answers on the same origin |
| A row survives only if `osCode(SubFetch.languageCode(row.lang)).equals(code)` | `Subs.java:573-574` | entries carry exactly `sin` / `tam` / `eng` |
| `url` must be non-empty and resolvable; **server ranking is preserved** — auto-subtitle takes `found.get(0)` | `Subs.java:571, 576-585`, `PlayerActivity.java:2385` | ranked listing: Lankan human → global human → Whisper-ai → auto-translated, per language group (Sinhala group first, then Tamil, then English) |
| `subtitleFileName` is the label shown in the picker (fallback `movieReleaseName`) | `Subs.java:581` | every entry carries a human-readable `subtitleFileName` |
| HTTP **202** from a subtitle addon is `RetryLaterException`; the player retries at **+10 s and +25 s** (3 attempts total ≈ 35 s budget) | `SubFetch.java:216-219`, `PlayerActivity.java:2470-2482` | the auto entry answers `202 {status, progress, eta_sec}` + `Retry-After: 8` while the base-NMT `.srt` is built (target ≤ 20–25 s), then `200` forever |
| `tt…` ids may arrive as `tt…:season:episode`; Stremio clients may add extra path segments (`videoHash=…`) | `Subs.java:558` | `parseStremioId` accepts `tt…`, `tt…:1`, `tt…:1:2`; extra segments are accepted and ignored |
| A zip/gz download is capped at **5 MB** and must contain `-->` cues | `SubFetch.java:26, 72` | identical caps + the same to-clean-SRT validation on every human fetch |
| **`Add an index by link` (#38)** validates the address (`webAddress`) and then requires a parseable, non-empty `sources` array; every source url must match `https?://.+`; duplicates dropped | `SourcesActivity.java:128-155, 158-167`, `Sources.java:55-86` | `/index.json`, `/sites.json`, `/deeplinks.json` regenerate from the live host and pass all three validators (proven by lab §E) |
| The addon's answer can be cached by CDNs | — | the pure listing carries `Cache-Control: public, max-age=300, stale-while-revalidate=3600` — safe because entry URLs are **deterministic self-describing tokens** |

**TheSubDB/SubDL/Subsource/TheSubtitleDB wire shapes** were ported from `SubOs.java` itself
(TheSubtitleDB `v1/by-imdb/<imdb>[…]?lang=<iso2>` incl. the `ai_transcribed` flag sorted last;
SubDL `api/v1/subtitles?api_key=…&imdb_id=…`; Subsource `movies/search?searchType=imdb` →
`subtitles?movieId=…` with the `SxxEyy` episode filter) — the same APIs the official app calls.

---

## 3. Phase 2 — one fleet, one pivot, one speed budget

### 3.1 The unified 9-source human fleet (`worker/src/sources.js`)

```
ranked per language:
  tier 0  piratelk.com (WP REST)      zoom.lk (sub-download)
          baiscope.lk (WP search)    subz.lk (WP search)
  tier 1  OpenSubtitles (legacy REST + Stremio addon)   TheSubtitleDB
          SubDL / Subsource (the viewer's own key)
  tier 2  TheSubtitleDB ai_transcribed (Whisper) — kept, ranked last
  auto    the lazy-started translation entry (202 → 200)
```

- Every leg is bounded to **4 s** (`SOURCE_TIMEOUT_MS`) and gathered with `Promise.allSettled` —
  one dead site can never stall a listing; failures are reported (`failed: [...]`), never thrown.
- `robots.txt` honoured (a `User-agent: *` + `Disallow: /` answer keeps the bridge out;
  `zoom.lk/dlm_uploads/` is never touched). IMDb cross-checks in every post page stop wrong-movie
  leaks.
- The whole listing is **KV-cached per title for 6 h** (`hum:<type>:<imdb>:<s>:<e>:<langs>`) — a
  repeat view costs zero subrequests.
- **`baiscope.lk` and `subz.lk` are honestly best-effort** WordPress adapters: if a site changes
  its HTML shape they degrade silently to `[]` — a broken adapter can never break the bridge.

### 3.2 Multi-language pivot (the "No English Subtitles Found" fix)

```
target Sinhala:  sin (human)  →  eng  →  hin  →  tam  →  spa → fre → kor → jpn
target Tamil:    tam (human)  →  eng  →  hin  →  sin  →  spa → fre → kor → jpn
```

If no English file exists anywhere, the pipeline translates the best available source
**directly** into the target. Every provider is now source-language aware (Azure `from=`,
Google `source=`, Gemini/Workers-AI prompts, translate-pa's source slot), and the job record
carries `sourceLang` — visible in the `?lang=` API body and `/api/status`.

### 3.3 The `< 25 s` HTTP-202 speed engine

- **Lazy start:** the listing never burns quota — translation starts when AnantPlay actually
  downloads the entry (the app only downloads entries matching its preferred language).
- The first download answers **202 immediately** (`Retry-After: 8`); the search + source fetch +
  translation run in `ctx.waitUntil` — well inside the +10 s / +25 s retry budget.
- Compact paced batching (3–4 batches per movie on the chain head), single-flight job locks,
  resumable batches, and the v5 **`n|` unwrap fix** (the v4.1 Azure/Google path leaked the
  numbered-protocol prefix into every cue — caught by the live lab's ZWJ/cue assertions).
- A job that proves there is no source anywhere records a **negative job** (`errorCode:
  'no-source'`) — the listing then hides the auto entry honestly instead of offering a 404.

### 3.4 Verified budgets

- **Subrequests:** worst case per invocation ≈ 29 search + 1–4 downloads + ≤ 4–12 translation
  calls < Cloudflare's 50 (the azure/pa-first chain keeps every real movie inside budget; a
  google_v3-only chain on a > 2,000-cue movie can approach it — documented in `wrangler.toml`).
- **KV writes:** ≈ 1 (hum cache) + 15–25 (job progress) per **new** movie; repeat views are
  reads only (`< 50 ms`), well inside the free 1,000 writes/day.

---

## 4. Phase 3 — the honest Whisper audio-to-SRT studio

Official AnantPlay's addon protocol never sends audio to an addon (only an IMDb id), so the
real audio path is the dashboard's **Tab 3**:

- `POST /api/transcribe` — multipart (`file` + `langs` + `imdb` + `name`) or JSON `{b64, mime}`;
  **≤ 10 MB per request**, strict audio content-type allowlist, one file.
- Providers: **Groq `whisper-large-v3-turbo`** (`verbose_json` → **real segment timestamps**;
  key via `GROQ_API_KEY` secret or `X-Groq-Key` header) → **Cloudflare Workers AI**
  (`@cf/openai/whisper-large-v3-turbo`, then `@cf/openai/whisper`; needs the `[ai]` binding).
  A `words[]` answer is grouped into ~4 s cues; a `vtt` answer is parsed to SRT cues.
- The transcript `.srt` is validated by the same `toCleanSrt` + cue validators as everything
  else, auto-translated into Sinhala + Tamil through the failover chain, and — when an IMDb id
  is given — **re-published under the listing's deterministic token**, so the next listing for
  that movie serves it to every AnantPlay user automatically (`ai: true`, whisper tier).
- The local zero-cloud server implements the same route Groq-only (honest `501` with your
  own key it works; translation stays on the Worker).

**The dashboard** (`bridge-ui/public/`) is three tabs — (1) 2-minute setup with one-tap copy
of the Addon URL and the Sri Lanka Index URL + live health; (2) instant pre-translate & search
by title/IMDb; (3) Whisper + manual `.srt`/`.zip` upload — built with `createElement` +
`textContent` only (zero `innerHTML`, re-verified by the security tests).

---

## 5. Phase 4 — the v2.27.1 upstream patches (`pr-patch/`)

Both patches are generated with `git diff --binary` against AnantPlay **v2.27.1 HEAD
(`2dafc44`)** and verified with `git apply --check` (CI re-verifies on every push against a
fresh clone):

1. **`01-noto-sans-tamil-font.patch`** — bundles the unmodified
   `NotoSansTamil-Regular.ttf` (OFL 1.1, SHA-256
   `3c0a186feb3c63c7f6d63e1511dcdc144e745ae09b98e217c83f3e317974f6f9`) + its license, adds
   `styleSubtitleTamil()` mirroring the already-accepted Sinhala font path
   (`PlayerActivity.java`, Tamil block `0x0B80–0x0BFF`), and the `THIRD_PARTY.md` Fonts entry.
2. **`02-http202-retry-extension.patch`** — adds the clean third retry
   (`attempt < 3`, waits 10 s / 25 s / 45 s) so a large cold-cache addon translation (~2,500
   cues) never shows "subtitles failed".

---

## 6. Phase 5 — verification gates (all run twice, 0 FAIL)

| Gate | Result |
| --- | --- |
| `npm ci` (locked) | clean |
| syntax: every `.js`/`.mjs` module + `local-server/server.py` | clean |
| `node tests/run-all.js` | **309 PASS / 0 FAIL** (worker 60 · pipeline 61 · providers 38 · security 57 · v41 16 · v50 26 · **diag 19 · ui 14** · fixtures 18) |
| `python3 -m unittest … local_server_test.py` | **32 OK** (real HTTP, incl. the v5 routes + the `/api/diag` privacy/probe tests) |
| `python3 -m unittest … ci_workflow_test.py` | **5 OK** (`yaml.safe_load`, zero secrets, zero tracked archives, gates wired) |
| `npx wrangler deploy --dry-run` | **EXIT 0** ([assets] + SUBS_KV + the v5 bundle) |
| `node lab/verify_worker_v5_e2e.mjs` (real workerd + local KV + mock providers/sources/Groq) | **51 PASS / 0 FAIL** (incl. the live `/api/diag` + `?probe=` section) |
| `node lab/verify_worker_v41_e2e.mjs` | **35 PASS / 0 FAIL** |
| `node lab/verify_worker_v4_e2e.mjs` | **27 PASS / 0 FAIL** |
| `node lab/verify_worker_e2e.mjs` (the original live lab) | **30 PASS / 0 FAIL / 1 skipped-live** (upstream catalog drift — warned, not hidden) |
| `git apply --check` both `pr-patch/*.patch` against live AnantPlay v2.27.1 | **OK** (they also stack cleanly) |
| `.github/workflows/ci.yml` | `yaml.safe_load` OK; zero secrets required; the v5 lab + patch gates wired |

### v5.1 hardening addendum — the zero-trust audit & the Troubleshoot system

1. **`/api/diag` (Worker + `local-server/server.py` parity)** — version, `kvBound`/`aiBound`,
   provider circuit-breaker states + cooldown seconds, all **9 adapters** (`piratelk, zoom,
   baiscope, subz, opensubsLegacy, opensubsStremio, thesubtitledb, subdl, subsource`) with
   last-seen status from a **hard-capped 25-event ring** (`worker/src/ring.js`, mirrored in
   `server.py`), and an optional `?probe=tt0133093|<title>` **dry** per-source check (HTTP codes,
   latencies, hits, the ~35 s AnantPlay 202-retry budget). Zero KV writes on the probe path.
2. **Dashboard Tab 4 — Troubleshoot & Report**: 1-Tap Diagnostic Test (title/IMDb/channel +
   the on-screen AnantPlay error) and **1-tap Copy Troubleshooting Report** → privacy-scrubbed
   Markdown for Official AnantPlay GitHub issues. The whole UI remains `textContent`-only.
3. **`/index.json` now carries the Sri Lanka TV sources** (`sl-iptv-all` playlist with the
   category + language m3u pair, `sl-official-live-sites` sites list from the user's live
   `dictationb1/srilanka-anantplay` repo) alongside the bridge sites + deeplinks — zero
   duplicate ids/urls, clean under v2.27.1 `Sources.parseIndex` + `webAddress` (#38).
   Tab 1 copies all three URLs.
4. **Every remaining `redirect:'follow'` fetch eliminated** — OS/Stremio/SubDL + the Lankan
   fleet now use `fetchPinnedPage` (per-hop same-host https re-validation + 5 MB caps).
5. **The live production `SUBS_KV` binding survived the merge verbatim**
   (`bced026adaee4ddaa641a033a2ddb552` + `[assets]`) — asserted by a standing test.
6. **Superseded patches removed**: the v4.1 `01-subdl-provider.patch` /
   `02-local-srt-picker.patch` no longer applied to v2.27.1 (upstream already ships subdl;
   the srt-picker context is gone) — `pr-patch/` carries exactly the two verified v5 patches.

The v5 lab proves the exact one-URL contract live: `/` UI → `/health` (9 sources, whisper) →
`/manifest.json` → the pure ranked listing (human first, `subtitleFileName`, Whisper-ai marked)
→ `/sub/<auto>.srt` **202 + `Retry-After: 8` → 200** with the ZWJ cluster **ශ්‍රී** verbatim and
the validator's cue-count identity → the v2.27.1 index/sites/deeplinks validators (ported
`parseIndex` + `webAddress` + `Sites.merge` rules) → SSRF 400s on tampered tokens → the Groq
whisper round-trip with the IMDb bind.

### Zero-trust invariants (re-audited)

- The worker's default export exposes **functions only** (workerd boot law).
- SSRF guard on **every** outbound fetch and **every redirect hop**: HTTPS-only, strict provider
  allowlist, loopback/RFC1918/CGNAT/link-local/metadata hosts rejected. v5 tokens are
  attacker-writable by design and **never trusted** — re-validated at fetch time. The v5.1 audit
  removed the last `redirect:'follow'` legs: every source/search page fetch now goes through
  `fetchPinnedPage` (per-hop same-host re-validation, 5 MB body cap).
- Zip/gzip caps (5 MB declared + actual), path traversal rejected, **zero hardcoded secrets**
  (the repo carries zero `AIza…`/`gsk_…` literals; CI enforces both + zero uncommented
  `wrangler.toml` key assignments; keys live in `env.*` or headers, never logged).
- Workerd `--dry-run` + the "exported constants" law caught in CI, not in production.
- `/api/diag` + the ring + the Tab 4 report are **privacy-scrubbed at every layer**: secret
  patterns redacted on ring entry, the whole JSON pattern-scrubbed + every configured env
  secret value + every viewer key-header value literal-redacted at the response boundary.
  Zero client IPs are ever read into any diagnostic body.

---

## 7. Setup

### සිංහල (Sinhala)

**පියවර 1 — Worker එක deploy කරන්න** (තැපැල් ලිපිනයක් මෙන්): ඉහත §B විධාන කිහිපය පමණයි — `npm ci`,
`wrangler kv namespace create SUBS_KV`, රහස් යතුරු 1–2ක් (`AZURE_TRANSLATOR_KEY` වැඩේට ප්‍රමාණවත්),
`wrangler deploy`.

**පියවර 2 — AnantPlay එකට URL එක දෙන්න** (`Settings → Player → Subtitle addon`):
`https://anantplay-si-subs-bridge.techworldlk.workers.dev/manifest.json` (හෝ ඔබගේම worker URL)
එක paste කරන්න. මෙයම එකම පියවරයි — දුරකථන, TV, Fire TV, Windows, Mac සියල්ලටම එකම URL එක.

**පියවර 3 — ස්වයංක්‍රීය උපසිරැසි**: `Settings → Subtitles` → **Auto subtitles = Sinhala (සිංහල)**
හෝ **Tamil (தமிழ்)** තෝරන්න. චිත්‍රපටය විවෘත කරන්න — උපසිරැසි ස්වයංක්‍රීයව පැමිණේ.

ඇයි මෙය නිල AnantPlay යාවත්කාලීන වලට ඔරොත්තු දෙන්නේ? පාලම AnantPlay එකම කතා කරන ප්‍රාමාණික
Stremio addon ගිවිසුම (manifest + ශ්‍රේණිගත `/subtitles` ලැයිස්තුව) භාවිතා කරයි — v2.27.1 මූලාශ්‍ර කේතය
සමඟ අකුරටම ගැලපෙන පරිදි සත්‍යාපිතයි. නව මිනිස් උපසිරැසි (PirateLK/Zoom/Baiscope/SubZ) පළමුව ලැබේ;
නැත්නම් සිංහල/දෙමළට ක්ෂණික පරිවර්තනයක් (ඉංග්‍රීසි නැති නම් හින්දි/ස්පාඤ්ඤ/ප්‍රංශ/කොරියානු/ජපන් සිට
සෘජු පරිවර්තනය) ලැබේ; ඕනෑම වීඩියෝවකට උපසිරැසි කිසිවක් නැති නම් Whisper ශ්‍රව්‍යතා චිත්‍රාගාරයෙන්
නිර්මාණය කරන්න. සියලු උපසිරැසි ස්ථිර KV කෑෂ් එකේ — දෙවන වර මිලි තත්පර 50ට අඩුවෙන්.

### English

Deploy (§B above), paste `https://<your-worker>/manifest.json` into
**Settings → Player → Subtitle addon**, set **Auto subtitles = Sinhala/Tamil**, play. The
optional index URL (`https://<your-worker>/index.json`) can be added under
**Settings → Sources → Add an index by link** (it passes v2.27.1's strict validation). The
dashboard at `/` carries the one-tap copy buttons, live health, pre-translate search and the
Whisper studio. See `docs/SETUP-EN.md` and `docs/SETUP-SI.md` for the full walkthroughs.

### Architecture summary (සංක්ෂිප්ත ගෘහ නිර්මාණය)

```
AnantPlay (v2.27.1+, unmodified, any device)
   │  GET /manifest.json                      (setup: pasted once)
   │  GET /subtitles/movie/tt….json           (playback: the ranked listing)
   │  GET /sub/<v5-token>.srt                 (delivery: 202 → 200)
   ▼
Cloudflare Worker  «one URL, 100% protocol-native»
   ├─ sources.js   the 9-source human fleet (4 s legs, allSettled, robots, 6 h KV cache)
   ├─ pipeline.js  human-first → pivot source (eng→hi→ta/si→es→fr→ko→ja) → lazy job
   │               single-flight locks · resumable batches · two-stage polish
   ├─ providers.js pa(off) → azure → google_v3 → gemini → workers_ai (10-min breakers)
   ├─ transcribe.js Groq whisper-large-v3-turbo → Workers AI whisper (timed cues)
   └─ SUBS_KV      permanent .srt cache + job store + hum cache (< 50 ms re-watches)
```

---

## 8. Honest limits

- `baiscope.lk` / `subz.lk` adapters are best-effort (HTML-shape dependent; they degrade to
  `[]` silently — never break the fleet).
- Groq's free tier and TheSubtitleDB's hourly download caps are the whisper path's real limits;
  the Workers-AI fallback needs the `[ai]` binding enabled in `wrangler.toml`.
- A `google_v3`-only chain on a very long movie (> 2,000 cues) can approach Cloudflare's
  50-subrequest budget (the azure/pa-first default never does); the failure mode is a clean,
  retryable job error, documented in `wrangler.toml`.
- The v3 lab's live Sinhala-content check is a warn-skip when the live OpenSubtitles/TheSubtitleDB
  catalog itself ranks a non-Sinhala file first (upstream drift, not ours) — the deterministic
  Sinhala-script proof lives in the mocked labs.
- The original v3 lab's "live downloads" remain live (real OpenSubtitles data); the v4/v4.1/v5
  labs are fully hermetic on loopback mocks.

---

## 9. Files changed (v4.1.0 → v5.0.0)

**Worker:** `worker/src/index.js` (manifest, pure listing, v5 tokens, transcribe route, health),
`worker/src/sources.js` (**new**), `worker/src/transcribe.js` (**new**), `worker/src/pipeline.js`
(Stremio ids, pivot, lazy jobs, listing builder, negative jobs), `worker/src/providers.js`
(source-language support, the `from=/to=` fix, the `n|` unwrap fix), `worker/src/languages.js`
(pivot order), `worker/src/lib.js` (fleet allowlist, robots guard, VTT parsing, token codec,
extra-headers `json()`), `wrangler.toml` (v5 documentation, `[ai]` note).

**UI:** `bridge-ui/public/index.html`, `app.js`, `style.css` — the 3-tab dashboard
(textContent-only, model override + strict upload validation kept).

**Local server:** `local-server/server.py` — `/manifest.json`, the pure listing, v5 human-token
delivery, Groq-only `/api/transcribe`.

**Tests:** `tests/v50.test.js` (**new**, 26 checks), updated `worker/pipeline/providers`
expectations (the intentional route split + new fleet mocks), `tests/local_server_test.py`
(+6 v5 tests), `tests/ci_workflow_test.py` (**new**, 5 gates).

**Labs:** `lab/verify_worker_v5_e2e.mjs` (**new**, 51 assertions incl. `/api/diag`) + hermeticity fixes for the
v3/v4/v4.1 labs.

**Patches:** `pr-patch/01-noto-sans-tamil-font.patch` (binary, real OFL font) and
`pr-patch/02-http202-retry-extension.patch` — replacing the obsolete v2.23.1 patches.

**Meta:** `package.json` + `package-lock.json` → 5.0.0; `.github/workflows/ci.yml` (v5 gates);
`README.md`; `docs/RELEASE_REPORT_v5.0.md`; `docs/SETUP-EN.md`; `docs/SETUP-SI.md`.
