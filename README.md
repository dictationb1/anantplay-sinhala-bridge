# AnantPlay Sinhala/Tamil Subtitle Bridge — v5.1.0 (ONE URL · update-proof · official-AnantPlay native)

**One URL. Every device. Official AnantPlay unmodified.**

Paste `https://<your-worker>/manifest.json` **once** into Official AnantPlay
(**Settings → Player → Subtitle addon**, v2.27.1+), set **Auto subtitles = Sinhala** (or Tamil),
and every movie plays with subtitles — Android Phone, Android TV, Fire TV, Windows and Mac.
The bridge speaks the **standard Stremio subtitle-addon contract that Official AnantPlay itself
implements** (byte-verified against v2.27.1 `Subs.java` / `SubFetch.java` / `PlayerActivity.java`),
so official app updates keep working by design.

## What v5 adds

1. **ONE-URL setup** — `/manifest.json` + the ranked `/subtitles/:type/:id.json` listing, exactly
   the shapes `Subs.find()` parses: `{ id, url, lang, subtitleFileName }` with `lang: "sin" | "tam" | "eng"`
   (the codes `SubFetch.languageCode()`/`osCode()` normalize back to the app's own language list).
2. **The unified human-subtitle fleet** behind that one URL — ranked:
   **PirateLK → Zoom → Baiscope → SubZ** (Sri Lankan human Sinhala) → **OpenSubtitles** →
   **TheSubtitleDB** (no key — including its **Whisper `ai_transcribed` files**) → **SubDL / Subsource**
   (the viewer's own key) → **auto-translation**. Every leg bounded to 4 s, `Promise.allSettled`,
   robots.txt honoured, per-title KV-cached for 6 h.
3. **Multi-language pivot** (the "No English Subtitles Found" fix): no Sinhala/Tamil anywhere?
   The pipeline takes the best **English** file — including TheSubtitleDB's Whisper-transcribed
   English — and if no English exists either, it pivots through **Hindi, Tamil/Sinhala, Spanish,
   French, Korean, Japanese** and translates it directly into the target.
4. **HTTP-202 lazy delivery inside AnantPlay's own budget**: the auto entry answers
   **`202 {status:"translating", progress, eta_sec}` + `Retry-After: 8`** while the base-NMT `.srt`
   is built (≤ 20–25 s; AnantPlay retries at +10 s / +25 s — `PlayerActivity.java`), then serves a
   real **HTTP 200 UTF-8 `.srt`** — ZWJ clusters like **ශ්‍රී** survive verbatim — permanently
   cached in KV (`< 50 ms` for every later viewer). The cinema polish continues in the background.
5. **The Whisper audio-to-SRT studio** (`POST /api/transcribe` + the dashboard's 3rd tab): upload a
   clip/track (≤ 10 MB), get a **timestamped** `.srt` from Groq `whisper-large-v3-turbo` (real
   segment timings) or Cloudflare Workers AI, auto-translated into Sinhala + Tamil — and optionally
   **bound to an IMDb id so every AnantPlay user gets it automatically** from the listing.
6. **Two surgical upstream patches** (verified with `git apply --check` against AnantPlay
   **v2.27.1** HEAD): the Tamil Noto font (mirroring the already-accepted Sinhala font path) and a
   third HTTP-202 retry (10 s / 25 s / 45 s) for slow cold-cache addon translations.
7. **1-tap Troubleshoot & Report** (`GET /api/diag` + the dashboard's **4th tab**): live Bridge &
   provider health (circuit-breaker states + cooldowns), all **9 source adapters** with their
   last-seen status from a **bounded 25-event ring**, a **1-Tap Diagnostic Test**
   (`?probe=tt0133093` or any title — real HTTP codes, latencies, and whether AnantPlay's ~35 s
   202-retry budget holds) and a **1-tap Copy Troubleshooting Report** button producing a crisp,
   **privacy-scrubbed Markdown report** (zero keys/tokens/IPs) ready to paste into an
   [Official AnantPlay GitHub issue](https://github.com/AnantPlay/android/issues). Full parity in
   `local-server/server.py`.
8. **Sri Lanka TV built into the combined index**: `/index.json` now carries the bridge sources
   **plus** the user's live **[srilanka-anantplay](https://github.com/dictationb1/srilanka-anantplay)**
   TV playlists (`srilanka_category.m3u` + `srilanka_language.m3u`) and official broadcaster live
   sites (`srilanka_sites.json`) — zero duplicate ids/urls, 100 % clean against v2.27.1's strict
   *Add an index by link* check (#38). The Setup tab has 1-tap copy buttons for **all three URLs**
   (Subtitle Addon, Sri Lanka TV & Sites Index, Bridge Combined Index).

The v4.1 engine stays underneath: two-stage delivery (base-NMT playable immediately → silent
cinema polish swap), legitimate multi-provider failover `translate-pa (off by default) → azure →
google_v3 → gemini → workers_ai` with 10-minute circuit breakers, single-flight job locks,
resumable batches, and the 18-language registry (`?lang=` API) — unchanged.

## The 2-minute setup

**A. In AnantPlay (v2.27.1+)** — nothing but ONE paste:
1. Copy your **Addon URL**: `https://<your-worker>/manifest.json`
2. AnantPlay → **Settings → Player → Subtitle addon** → paste it → OK
3. **Settings → Subtitles**: **Auto subtitles** → **Sinhala** (සිංහල) or **Tamil** (தமிழ்)
4. Play any movie. That's it.

**B. Deploy the worker** (free tier):

```sh
npm ci && npx wrangler login
npx wrangler kv namespace create SUBS_KV     # prints id = "…" → paste into wrangler.toml
# ONE legitimate key per provider (unconfigured providers are skipped automatically):
npx wrangler secret put AZURE_TRANSLATOR_KEY  # Azure AI Translator F0 — 2,000,000 chars/MONTH free (the workhorse)
npx wrangler secret put AZURE_TRANSLATOR_REGION # optional (default global), e.g. eastus
npx wrangler secret put GOOGLE_V3_KEY        # Google Cloud Translation — 500,000 chars/month free
npx wrangler secret put GEMINI_API_KEY        # Gemini free tier ≈1,500 RPD (the cinema-polish LLM)
# optional human-subtitle keys (the fleet works without them):
npx wrangler secret put SUBDL_API_KEY
npx wrangler secret put SUBSOURCE_API_KEY
# optional Whisper (audio-to-SRT studio) — or send X-Groq-Key per request instead:
npx wrangler secret put GROQ_API_KEY
npx wrangler deploy
```

**Optional:** Settings → Sources → **Add an index by link** → `https://<your-worker>/index.json`
(passes v2.27.1's strict `#38` link validation; adds the bridge's own sites + deeplinks sources).
The optional **Workers AI** whisper leg needs the `[ai]` binding — uncomment the block in
`wrangler.toml`.

**No cloud at all?** `python3 local-server/server.py` → `http://<LAN-IP>:8765/` (same manifest +
listing + human-token delivery + Groq-only transcribe; translation runs on the Worker).

## Endpoints

| Endpoint | What it does |
| --- | --- |
| `GET /manifest.json` | the Stremio v3 manifest — **the ONE URL AnantPlay asks for** |
| `GET /subtitles/movie/tt1234567.json` | **the pure listing AnantPlay calls** (no query params): ranked `{id,url,lang,subtitleFileName}` — Sinhala group (Lankan human → global human → Whisper-ai → auto-translated), Tamil group, English (human/Whisper-ai). Handles `tt…:1:2` and Stremio extra segments (`videoHash=…`). Cached 6 h per title. |
| `GET /subtitles/movie/tt….json?lang=…&register=…` | the v4.1 API path (any of the 18 registry languages): human first, else a translation job body; `subtitles[]` entries included at every state |
| `GET /sub/<token>.srt` | real HTTP 200 UTF-8 `.srt` + `X-Sub-Quality`/`X-Polish-Status`/`X-Sub-Lang`/`X-Sub-Source`; **202 + `Retry-After: 8`** while a lazy-started translation runs; v5 tokens are self-describing (SSRF re-validated at fetch), legacy 16-hex tokens keep working |
| `POST /api/transcribe` | the Whisper studio: multipart (`file`, `langs`, `imdb`, `name`) or JSON `{b64, mime}` → timed `.srt` → si/ta translation → optional IMDb bind. ≤ 10 MB, audio content-types only |
| `POST /api/subs-direct` | translate a cast-supplied English `.srt` (deterministic cache) |
| `GET /api/paired/<jobId>.json` | the <10 ms cue-lock payload `{i,t0,t1,en,enf,si}` (202 while translating) |
| `GET /api/resolve` · `/api/status` · `/health` | Cinemeta resolve; storage + chains + the 9-source fleet + whisper providers (booleans only); loud storageWarn when KV is missing |
| `GET /api/diag` | **the 1-tap Troubleshoot & Report log** (Dashboard Tab 4): runtime `kvBound`/`aiBound`, provider circuit breakers (`ok`/`tripped` + cooldown), the 9 adapters' last-seen status (bounded 25-event ring), optional `?probe=tt…\|title` dry per-source check (HTTP codes, latencies, the 35 s AnantPlay budget). **Zero keys/tokens/IPs** — pattern-scrubbed + env-value-redacted |
| `GET /api/search` · `POST /api/fetch-sub` · `POST /api/publish-srt` | kept from v2.1/v4 (server-side UA, gz/zip extraction, real .srt publishing) |
| `GET /index.json` · `/sites.json` · `/deeplinks.json` | AnantPlay "Add source" catalogs (live-host generated, v2.27.1-validator clean). `/index.json` = bridge sites + deeplinks **and** the Sri Lanka TV playlist (`sl-iptv-all`, category + language m3u) + official live sites (`sl-official-live-sites`) |

## Supported languages (18, `?lang=` API)

`si` සිංහල · `ta` தமிழ் · `hi` हिन्दी · `en` English · `es` Español · `fr` Français · `ja` 日本語 ·
`ko` 한국어 · `zh-CN` 中文 · `ar` العربية · `ur` اردو · `de` Deutsch · `ru` Русский · `pt` Português ·
`th` ไทย · `id` Bahasa Indonesia · `tr` Türkçe · `vi` Tiếng Việt

## Repo map

| Path | What |
| --- | --- |
| `worker/src/index.js` | the router: manifest, listing, tokens, transcribe, v4.1 API, static UI |
| `worker/src/sources.js` | **v5**: the unified 9-source human fleet (Lankan + global), ranking, 6 h cache |
| `worker/src/transcribe.js` | **v5**: the Whisper audio-to-SRT engine (Groq + Workers AI) |
| `worker/src/pipeline.js` | Cinemeta, job store, pivot source resolution, lazy jobs, two-stage publish, polish |
| `worker/src/providers.js` | translate-pa · Azure · Google v3 · Gemini · Workers AI + failover + 10-min breakers |
| `worker/src/cinema.js` | register decision, cue flagger, two-input polish prompt, per-cue validator |
| `worker/src/languages.js` | the 18-language registry + the pivot order |
| `worker/src/lib.js` | SSRF-safe fetch (+ `fetchPinnedPage` per-hop pinned page reads), SRT/ZIP/GZ/VTT parsing, storage, token codec |
| `worker/src/diag.js` | **v5.1**: `/api/diag` — health body, provider breakers, the dry `?probe=` engine, the scrubbed response |
| `worker/src/ring.js` | **v5.1**: the bounded 25-event diagnostic ring + the secret scrubbers (zero imports) |
| `local-server/server.py` | pure-stdlib LAN server (manifest + listing + human tokens + Groq transcribe + `/api/diag` parity) |
| `bridge-ui/public/` | the 4-tab dashboard: Setup · Pre-translate · Whisper/Upload · **Troubleshoot & Report** (textContent-only) |
| `lab/verify_worker_v5_e2e.mjs` | **v5 live lab**: manifest + listing + 202→200 ZWJ + v2.27.1 validators + SSRF + whisper + `/api/diag` (51 assertions) |
| `lab/verify_worker_v4_e2e.mjs` · `verify_worker_v41_e2e.mjs` · `verify_worker_e2e.mjs` | the v4 / v4.1 / v3 live labs (27 / 35 / 30 assertions) |
| `pr-patch/` | two `git apply --check`-verified patches against AnantPlay **v2.27.1** HEAD |
| `tests/` | worker 60 · pipeline 61 · providers 38 · security 57 · v41 16 · v50 26 · **diag 19 · ui 14** · fixtures 18 = **309 checks** + 32 python (local server incl. /api/diag) + 5 python (CI workflow) |
| `docs/` | `RELEASE_REPORT_v5.1.md`, `RELEASE_REPORT_v5.0.md`, `SETUP-EN.md`, `SETUP-SI.md`, `REPORT.md` |

## Security model (hardened baseline, re-verified)

- Every outbound fetch goes through the **strict allowlist** (opensubtitles.org / strem.io /
  subdl.com / piratelk.com / zoom.lk / baiscope.lk / subz.lk / thesubtitledb.org / subsource.net),
  HTTPS-only, no credentials/odd ports; loopback / RFC1918 / CGNAT / link-local
  (`169.254.169.254`) / `.local` / `.internal` hosts rejected — re-validated on **every redirect
  hop**.
- **v5 tokens are attacker-writable by design and treated as untrusted**: every `v5<base64url>`
  download token is re-validated at fetch time (`assertSafeUpstreamUrl`); a tampered token is a
  400, never an SSRF. Job tokens only carry IMDb/lang fields clamped by regex + registry.
- 5 MB caps on downloads *and* every gunzip/unzip (zip-bomb safe); 2 MB upload cap (413); 10 MB
  audio cap on `/api/transcribe`; strict audio content-type allowlist; `..` / absolute-path
  archive entries ignored.
- Provider keys never leave the worker (`env.*` secrets or request headers, never logged, never
  in URLs); `/api/status` exposes booleans only; the dashboard is 100% `textContent` (zero
  `innerHTML`); the repo carries zero `AIza…` literals (CI enforces it).
- Worker default export exposes **functions only** (workerd boot law), and
  `wrangler deploy --dry-run` is a CI gate.

## Verify everything yourself

```sh
npm ci
npm run scan:secrets                                                    # zero AIza…/gsk_… literals
node tests/run-all.js                                                  # 309 PASS / 0 FAIL
python3 -m unittest discover -s tests -p 'local_server_test.py' -v    # 32 OK (real HTTP incl. /api/diag)
python3 -m unittest discover -s tests -p 'ci_workflow_test.py' -v     # 5 OK (yaml.safe_load + gates)
./node_modules/.bin/wrangler deploy --dry-run                          # EXIT 0
node lab/verify_worker_v5_e2e.mjs                                     # 44/44 (real workerd)
node lab/verify_worker_v41_e2e.mjs                                    # 35/35
node lab/verify_worker_v4_e2e.mjs                                     # 27/27
# the upstream patches, against a fresh AnantPlay v2.27.1 clone:
git clone --depth 1 --branch v2.27.1 https://github.com/AnantPlay/android.git /tmp/anantplay
(cd /tmp/anantplay && git apply --check "$PWD/../anantplay-sinhala-bridge/pr-patch/01-noto-sans-tamil-font.patch" \
 && git apply --check "$PWD/../anantplay-sinhala-bridge/pr-patch/02-http202-retry-extension.patch" && echo PATCHES-OK)
```

All labs boot the real worker (`wrangler dev` = real `workerd` + simulated KV) with loopback
mocks for **every** provider and source — no keys, no external services, hermetic by design.

No uploaded `.zip` archive is tracked; the fixtures in `tests/fixtures/` are synthetic, and
`tests/fixtures/pack.zip` (752 bytes) exists only for the extraction tests.
