# RELEASE REPORT — v5.1.0 (`anantplay-sinhala-bridge`)

**Zero-Trust Live-Network Root-Cause Fix: the end of the
“no subtitle source found in any language” lie on `tt0133093` (The Matrix).**

Released 2026-11-30 · Every upstream observation in this report was made with
REAL live `curl`/`node` probes against the actual production endpoints (Phase 1),
and every fix was re-proven LIVE on a real `workerd` (`wrangler dev`) boot with
REAL upstreams and REAL keyless translation (Phase 3). Mocked tests alone were
never trusted — that is precisely why v5.0 shipped the lie.

---

## 1 · The production crime scene (why v5.0 lied)

On `https://anantplay-si-subs-bridge.techworldlk.workers.dev`, requesting
*The Matrix* (`tt0133093`):

- `/api/diag?probe=tt0133093` saw **43 TheSubtitleDB hits** and **30 SubDL hits**;
- `/subtitles/movie/tt0133093.json` listed `Sinhala (auto-translated).srt`;
- **yet** `GET /sub/v5….srt` answered `202 translating` and then failed forever
  with **`no subtitle source found in any language for this title`**.

The live forensic chain (all proven with real probes, §2):

1. **The lazy start had no title** → the 4 Sri Lankan scrapers never ran.
2. **The pivot loop fired 7 separate full-fleet searches**
   (`en, hi, ta, es, fr, ko, ja`), each up to 5 subrequests, after the target
   search — **40+ search subrequests + downloads + translation batches blew
   Cloudflare’s 50-subrequest cap**.
3. Cap-exceeded `fetch()` throws *“Too many subrequests.”* → every remaining
   search leg failed → empty language buckets with `lastErr == null` →
   `ensureSubtitleJob` classified the carnage as **`no-source`** (the lie).
4. `negativeJob()` stored `{status:"error", errorCode:"no-source"}` in SUBS_KV
   **without any TTL**.
5. The `/sub/v5` staleness check **explicitly excluded** `no-source` from ever
   being stale → the poisoned entry answered the hardcoded 404 lie **forever**,
   while 73 OpenSubtitles + 139 TheSubtitleDB English files were one
   single-language query away from a working auto-translation.

## 2 · Phase 1 — the REAL live upstream probes (2026-11-30, exact observations)

| Probe | Real result |
|---|---|
| `curl -sI -L https://api.thesubtitledb.org/get/13342438` | **302 → `https://files.thesubtitledb.org/get/vJaNB1hq-…`** → 200 `application/x-subrip`, 110,578 B, real 7,683-line SRT |
| `GET /v1/by-imdb/tt0133093?lang=en&limit=5` | 200 · 139 English subs (The Matrix); Dark Knight: 197 |
| `GET rest.opensubtitles.org/…/sublanguageid-sin,tam,eng` | **HTTP 400 — `multiple values per parameter are not supported`** ← the proven `opensubsLegacy` 400 |
| `GET …/sublanguageid-eng` (single) | **HTTP 200, 73 results**, `SubDownloadLink` on `dl.opensubtitles.org/…filead/<id>.gz` (gzip → real 5,643-line SRT) |
| `GET …/sublanguageid-sin` (single) | 200 `[]` — no Sinhala on OS legacy for The Matrix |
| `GET opensubtitles-v3.strem.io/subtitles/movie/tt0133093.json` | 200 (CDN-cached 4 h, stable ×3): 26 subs, `lang` = **ISO-639-2B codes** (`ger, spa, ell, fin, swe, hrv, pob, fre, ita, rus, dan, por`) — **zero `eng`/`sin`/`tam` in this title’s sample** ← the proven 0-hits shape; `tt0468569` does include `eng` |
| `subs5.strem.io` download | 200 plain UTF-8 SRT (99 KB German sample, byte-real) |
| `piratelk.com` WP REST search | 200 in **3.15 s** (slow) |
| `zoom.lk ?s=` | 200 in 1.14 s |
| `baiscope.lk ?s=` | **403 Cloudflare “Just a moment…” challenge in 0.05 s** |
| `subz.lk ?s=` | 200 but a 12 KB JS-reload bot shell |
| `robots.txt` | piratelk open · zoom `Disallow: /dlm_uploads/` · baiscope 403 · subz HTML shell |
| `POST translate-pa.googleapis.com/v1/translateHtml` (keyless) | **HTTP 403 `ACCESS_DENIED “Permission denied on the service.”`** — translate-pa now REQUIRES the key |
| `POST translate.googleapis.com/translate_a/t?client=gtx&sl=en&tl=si` (form-encoded repeated `q`) | **HTTP 200, a JSON array of REAL Sinhala translations; a 500-line batch answers 500 strings; `<i>` tags, `&`, quotes and `\u200D` ZWJ survive verbatim; Tamil works identically** |
| `GET …/translate_a/single?client=gtx…` | IP-dependent “Sorry…” captcha HTML from some IPs → the provider must hard-reject non-JSON answers |
| `api.subdl.com` without key | 403 `not_authorized`; docs Cloudflare-walled; SubDL answers with **full language names** (`"english"`, `"sinhala"`) or 2-letter codes (`"EN"`, `"SI"`) |
| `v3-cinemeta.strem.io/meta/movie/tt0133093.json` | 200 · “The Matrix”, 1999, [Action, Sci-Fi] |
| **NEW (Phase 3 live lab)** | `api.thesubtitledb.org/get/7227064` (the file TSDB labels **`si`** for The Dark Knight) is **PURE ENGLISH: 0 Sinhala chars, 51,761 Latin chars** — a real upstream mislabel |

## 3 · The six fixes (all live-proven before shipping)

### Fix 1 — Honest error codes + auto-heal of poisoned SUBS_KV
`worker/src/pipeline.js` + `worker/src/index.js`

- **`no-source` is now ONLY the clean verdict**: 0 hits across all healthy
  providers AND `lastErr == null`. Anything else is classified honestly:
  - `download-failed` — hits were found (or a search leg errored: blocked
    host, HTTP 4xx/5xx, timeout, subrequest cap) but no file could be fetched
    and validated; the exact scrubbed `lastErr` is preserved;
  - `provider-failed` — translation providers failed (scrubbed error kept);
  - `needs-key` — no translation provider configured for a keyed-only chain.
- `/sub/v5…srt` NEVER hardcodes the lie again: an error job answers with its
  REAL `errorCode` + scrubbed `job.error` (404 no-source / 409 needs-key /
  502 download/provider) AND `recordEvent('job', …)` lands the root cause in
  the `/api/diag` ring immediately.
- **Auto-heal** (`schemaVer: 51` stamped on every job record):
  - any stored error job with `!schemaVer || schemaVer < 51` is a v5.0-shaped
    poisoned entry → **stale by definition, retried on the next request**;
  - even a v5.1 `no-source` expires after **15 minutes** (KV `expirationTtl: 900`),
    never forever; `download-failed`/`provider-failed` after **60 s**;
  - **`?fresh=1` on `/sub/v5…srt`** forces an immediate fresh retry.

### Fix 2 — Real upstream downloads, allowlist + the language-mapping bugs
`worker/src/lib.js` + `worker/src/sources.js`

- `DEFAULT_ALLOWED_HOSTS` now lists the live-proven download redirect hosts
  **explicitly** (`files.thesubtitledb.org`, `dl.opensubtitles.org`,
  `dl.subdl.com`) — with 100% SSRF protection intact (https-only,
  loopback/RFC1918/CGNAT/link-local/metadata rejection, per-hop re-validation).
- **`opensubsLegacy` 400 fixed**: one `sublanguageid-<code>` per request
  (exactly AnantPlay `SubOs.java`), wanted codes queried in parallel and
  merged; an all-languages failure rethrows honestly.
- **`opensubsStremio` 0-hits fixed**: `s.lang` is normalized
  case-insensitively across ISO-639-1 (`en`), ISO-639-2B/2T (`eng`/`ger`/`deu`)
  and full names (`english`) — the live spelling zoo.
- **SubDL `"english" → "sin"` poisoning fixed**: `normalizeSubdlLang(raw,
  requestedCode)` maps full names and 2/3-letter codes, falls back to the
  REQUESTED code, and NEVER defaults an unknown/English spelling to `sin`.
- **NEW (live-lab find): upstream mislabel guard** — a fetched file must carry
  its labelled language’s script (≥60% of meaningful lines, same rule as the
  translation validator) before the human path publishes it. TheSubtitleDB’s
  “si” file for The Dark Knight (pure English) is now skipped with an honest
  `mislabel` ring event, and the pivot delivers real Sinhala instead.

### Fix 3 — Strictly under the 50-subrequest cap
`worker/src/pipeline.js` + `worker/src/sources.js`

- **ONE combined `[target, English]` fleet search** (KV-cached) replaces the
  per-pivot full searches; the English pivot costs ZERO extra subrequests.
- Non-English pivots (`hi, ta/si, es, fr, ko, ja`) probe **only the fast
  global APIs** — TheSubtitleDB + the Stremio addon (2 subrequests each) —
  never the 4 Lankan WP sites, never key-gated SubDL/Subsource.
- The lazy start resolves title+year through **KV-cached Cinemeta meta**
  (30-day TTL), so the Lankan scrapers can run without re-billing.
- Lankan scraper timeout tightened **4,000 → 2,500 ms**; zoom post pages
  3 → 2.
- **Isolate-scoped 10-minute per-source circuit breaker**: timeout / 5xx /
  bot-challenge (baiscope’s live 403) trips it; a tripped source is skipped
  with ZERO subrequests and reports `status:"cooldown"` in `/api/diag`.
- zoom/baiscope matching gained a safe **Title+Year fallback** (every title
  word + the year must appear; the `tt…` check stays primary).
- Live subrequest accounting (`subrequests.used` in `/api/diag`).
- **LIVE-MEASURED (real upstreams): The Matrix `/sub` invocation used 15
  subrequests; The Dark Knight 25 — target ≤ 25, cap 50.**

### Fix 4 — `[ai]` binding enabled + the keyless `google_gtx` fallback
`wrangler.toml` + `worker/src/providers.js`

- `[ai] binding = "AI"` is ENABLED in `wrangler.toml`, 100% preserving
  `SUBS_KV` (`id = "bced026adaee4ddaa641a033a2ddb552"`) and `[assets]`.
  `npx wrangler deploy --dry-run` confirms `env.SUBS_KV`, `env.AI` and
  `env.ASSETS` (EXIT 0). `runtime.aiBound` is true and `workers_ai` joins the
  chain automatically.
- The hermetic labs boot with a generated `[ai]`-stripped config
  (`lab/lab-config.mjs`) because local dev proxies AI bindings remotely (needs
  login) — production is untouched and CI stays offline.
- **`google_gtx`** — the keyless automatic fallback, live-verified:
  `POST translate_a/t?client=gtx&sl=<src>&tl=<tgt>` with form-encoded repeated
  `q` params; 500 lines per request; `<i>`/`&`/quotes/`\u200D` ZWJ verbatim;
  `[null,null]`-shape, length-mismatch and captcha-HTML answers are hard
  `ProviderError`s; its own 10-minute breaker trips on ANY failure. Chain:
  `pa → azure → google_v3 → gemini → workers_ai → google_gtx` — a keyed
  deployment never depends on it; a keyless one completes Sinhala/Tamil in
  **≤ 10–15 s** (The Matrix live: ~12–14 s wall clock for the whole poll).
- translate-pa verified: keyless it answers **403 ACCESS_DENIED**, so
  `paConfigured()` (key required) is correct and gtx is the automatic stand-in.

### Fix 5 — the 1-Tap Live Auto-Translate E2E test (Dashboard Tab 4)
`bridge-ui/public/index.html` + `app.js` (+ `style.css`)

- A prominent **`▶ Test Live Auto-Translate (End-to-End)`** button: uses the
  typed title/IMDb id (defaulting to `tt0133093` — The Matrix), fetches the
  listing, picks the `sin` auto-translated URL (adding `?fresh=1` when
  “Force fresh” is checked), polls `/sub/v5…srt` **every 3 s up to 35 s**
  (Official AnantPlay’s exact 202-retry contract), and on HTTP 200 shows
  **`PASS ✓ — Sinhala ready in X.Xs (N cues, source: …)`** plus the **first 5
  real translated Sinhala cues** — `textContent` only, zero HTML-injection
  sinks. On failure it shows the REAL `errorCode` + error and embeds the
  result into **Copy Troubleshooting Report**.

## 4 · Phase 3 — REAL LIVE PROOF (real workerd, real upstreams, no mocks)

`lab/verify_live_real_upstreams.mjs` (optional/manual — CI stays hermetic):

**The Matrix (`tt0133093`) — 16 PASS / 0 FAIL** · `/sub` invocation used **15 subrequests**:

```
legs: piratelk=empty · zoom=empty HTTP200 · baiscope=empty HTTP403 · subz=empty HTTP200
      opensubsLegacy=ok HTTP200 x40 · opensubsStremio=empty HTTP200 · thesubtitledb=ok HTTP200 x43
```
(no false 400 — the single-language fix works live; baiscope tripped its breaker)

The first 5 REAL translated Sinhala cues of *The Matrix*
(source: TheSubtitleDB English file → keyless google_gtx, ZWJ preserved):

```
00:00:46,640 --> 00:00:47,760
ඔප්ටික්ස් මාරු කරන්න
00:00:47,960 --> 00:00:51,280
- සියල්ල තවමත් සූදානම්ද? | - මාව නිදහස් කිරීම ඔබේ වාරය නොවේ.
00:00:51,440 --> 00:00:54,080
මම දන්නවා, නමුත් | මට වැඩ කරන්න හිතුනා.
00:00:54,480 --> 00:00:56,880
ඔබ එයට කැමතියි, හරිද? | ඔබ එය නිරීක්ෂණය කිරීමට කැමතියි.
00:00:57,040 --> 00:00:59,960
- හාස්‍යජනක වෙන්න එපා. | - අපි ඔහුව මරන්න යනවා, ඔබට තේරෙනවාද?
```

**The Dark Knight (`tt0468569`) — 16 PASS / 0 FAIL** · `/sub` invocation used
**25 subrequests** — the mislabeled TSDB “si” file (pure English) was skipped
by the new script guard and the real English source was translated
(keyless google_gtx):

```
00:01:45,232 --> 00:01:48,068
Grumpy: තුන් වර්ගයක්, අපි මේක කරමු. | චකල්ස්: ඒකද? කොල්ලෝ තුන්දෙනෙක්?
00:01:48,235 --> 00:01:51,572
Grumpy: කොල්ලො දෙන්නෙක් වහලය උඩ. සෑම | කොල්ට කොටසක් ලැබෙනවා. කොටස් පහක් ඕනෑ තරම්.
00:01:51,739 --> 00:01:54,200
චකල්ස්: කොටස් හයක්. එපා | කාර්යය සැලසුම් කළ පුද්ගලයා අමතක කරන්න.
00:01:54,366 --> 00:01:56,660
Grumpy: ඔහු සිතන්නේ ඔහුට එය ඉවත් කර ගත හැකි බවයි | සහ තවමත් පෙත්තක් ගන්න.
00:01:54,366 --> 00:01:56,660 (continues)
```

## 5 · Double-verified hermetic CI gates (BOTH rounds 0 FAIL)

| Gate | Round 1 | Round 2 |
|---|---|---|
| `npm ci` | clean | clean |
| `npm run syntax` | PASS | PASS |
| `npm run scan:secrets` | **0 leaks** | **0 leaks** |
| `node tests/run-all.js` | **340 PASS / 0 FAIL** | **340 PASS / 0 FAIL** |
| `python3 -m unittest discover -s tests -p '*_test.py'` | **37 OK** | **37 OK** |
| `npx wrangler deploy --dry-run` | **EXIT 0** (SUBS_KV + AI + ASSETS) | **EXIT 0** |
| `lab/verify_worker_e2e.mjs` (v3) | 24 PASS / 0 FAIL | 24 PASS / 0 FAIL |
| `lab/verify_worker_v4_e2e.mjs` | 27 PASS / 0 FAIL | 27 PASS / 0 FAIL |
| `lab/verify_worker_v41_e2e.mjs` | 35 PASS / 0 FAIL | 35 PASS / 0 FAIL |
| `lab/verify_worker_v5_e2e.mjs` | 51 PASS / 0 FAIL | 51 PASS / 0 FAIL |
| `git apply --check` pr-patch/01 + 02 vs live `AnantPlay/android v2.27.1` | **EXIT 0 ×2** | **EXIT 0 ×2** |

The 340-test suite includes **31 new v5.1 regressions**
(`tests/v51.test.js`): SubDL `"english"` mapping, the TSDB real redirect
allowlist, the 50-subrequest budget (cold full-movie ≤ 25), the poisoned
`no-source` KV auto-heal, `opensubsLegacy` single-language queries, the
`google_gtx` fallback (batch shape, `[null,null]`/captcha rejection, ZWJ
verbatim, pa-403 → gtx failover), the upstream mislabel guard, the Lankan
breaker + Title+Year fallback, honest error codes with diag-ring events, and
the Tab 4 E2E UI contract.

## 6 · Sinhala summary (සිංහල සාරාංශය)

**v5.1.0 — “මෙම චිත්‍රපටය සඳහා කිසිදු භාෂාවක උපසිරැසි මූලාශ්‍රයක් හමු නොවීය” යන බොරුව අවසන්.**

- **මූලාශ්‍ර සොයා ගැනීම:** OpenSubtitles පැරණි REST එකේ බහු-භාෂා ප්‍රශ්නය (HTTP 400) සහ
  Stremio addon එකේ භාෂා කේත නිවැරදි කළා; SubDL එකේ "english" ගොනු වැරදියට "sinhala"
  ලෙස වර්ගීකරණය වීම වළක්වා ගත්තා.
- **අනුරූප දෝෂ පණිවිඩ:** දැන් `no-source` යනු සැබවින්ම කිසිවක් නොමැති විට පමණි;
  බාගත කිරීමේ දෝෂ `download-failed` ලෙසද, පරිවර්තන දෝෂ `provider-failed` ලෙසද
  අවංකව වාර්තා වේ — KV තුළ විෂ ගිනියම් වූ පැරණි `no-source` වාර්තා
  **ස්වයංක්‍රීයව සුව කර** නැවත උත්සාහ කරයි (`?fresh=1` සමඟ ක්ෂණිකව).
- **50-subrequest සීමාව:** එක් ඒකාබද්ධ සොයුමක් + වේගවත් pivot පමණි — සජීවීව මනින ලද
  **The Matrix 15ක් · The Dark Knight 25ක්** (සීමාව 50).
- **යතුර් නොමැතිවම පරිවර්තනය:** `[ai]` binding සක්‍රීය; `google_gtx` යතුර් රහිත
  fallback එකක් (භාවිතයට පෙර සජීවීව තහවුරු කළ) — ගෙවූ යතුරක් නොමැතිව
  සිංහල/දෙමළ පරිවර්තන 10–15 තත්පරයකින් සම්පූර්ණ වේ.
- **සජීවී නිර්ණය:** *The Matrix* චිත්‍රපටයේ පළමු සැබෑ සිංහල උපසිරැසි පේළි 5
  ඉහත §4 හි — “ඔප්ටික්ස් මාරු කරන්න”, “සියල්ල තවමත් සූදානම්ද?” — ZWJ සමඟ
  නිවැරදිව ලියා ඇත.
- **Dashboard Tab 4:** `▶ Test Live Auto-Translate (End-to-End)` බොත්තමෙන් එක්
  තැපෑලකින් සම්පූර්ණ පරීක්ෂණය (35 තත්පර නැවත උත්සාහ කිරීමේ ගිවිසුම).

## 7 · Deploy notes

- `npx wrangler deploy` — SUBS_KV, `[ai]` and `[assets]` ride along
  (`wrangler deploy --dry-run` verified EXIT 0).
- Already-poisoned production entries (like `tt0133093`’s) **self-heal on the
  first request after deploy** (schemaVer < 51 → stale → retried); no manual
  KV surgery needed. `?fresh=1` forces it instantly.
- Optional sources unchanged: `SUBDL_API_KEY` / `SUBSOURCE_API_KEY` /
  `GEMINI_API_KEY` / `AZURE_TRANSLATOR_KEY` / `GOOGLE_V3_KEY` /
  `ENABLE_TRANSLATE_PA` + `TRANSLATE_PA_KEY` — all additive on top of the
  now-working keyless baseline.

— *End of release report. The Matrix speaks Sinhala again.*
