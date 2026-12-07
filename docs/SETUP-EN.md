# SETUP (EN) — AnantPlay Sinhala/Tamil Subtitle Bridge v5.1 (ONE URL)

**The whole setup is ONE URL pasted once into Official AnantPlay (v2.27.1+).** No fork, no
companion app, no per-device configuration — Android Phone, Android TV, Fire TV, Windows and
Mac all use the same URL.

Two hosting modes; pick ONE (Mode A recommended). Both serve the **same real HTTP 200 `.srt`
URLs** and the same Stremio-addon contract.

---

## Mode A — Cloudflare Worker (recommended, free tier, ~2 minutes)

### 1 · Prerequisites
- A free Cloudflare account (a `*.workers.dev` subdomain is included).
- Node 20+ (wrangler 4 requires it). No global install — wrangler is a pinned devDependency.

### 2 · Deploy the worker
```bash
cd anantplay-si-subs-bridge
npm ci                 # installs the pinned wrangler (dev-only)
npx wrangler login   # headless/CI: export CLOUDFLARE_API_TOKEN + CLOUDFLARE_ACCOUNT_ID instead (no browser)

# KV (STRONGLY recommended — the permanent translation cache + job store), free forever:
npx wrangler kv namespace create SUBS_KV   # prints id = "…" → paste into wrangler.toml

# ONE legitimate key per provider (unconfigured providers are skipped automatically):
npx wrangler secret put AZURE_TRANSLATOR_KEY    # Azure AI Translator F0: 2M chars/MONTH free (the workhorse)
npx wrangler secret put AZURE_TRANSLATOR_REGION # optional (default global), e.g. eastus
npx wrangler secret put GOOGLE_V3_KEY           # Google Cloud Translation: 500k chars/month free
npx wrangler secret put GEMINI_API_KEY           # Gemini free tier ≈1,500 RPD (the cinema-polish LLM)

# optional human-subtitle keys (the fleet works without them):
npx wrangler secret put SUBDL_API_KEY           # SubDL: 2,000 searches/day
npx wrangler secret put SUBSOURCE_API_KEY       # Subsource: 7,200 requests/day

# optional Whisper (the audio-to-SRT studio) — or send X-Groq-Key per request instead:
npx wrangler secret put GROQ_API_KEY             # Groq: whisper-large-v3-turbo, free tier

npx wrangler deploy
```

Workers-AI Whisper (zero external key): uncomment the `[ai]` block in `wrangler.toml`, deploy
again. With **no** KV at all the worker still boots and serves — `/health` reports
`status: "degraded"` and a loud `storageWarn` naming the exact fix.

### 3 · Paste the ONE URL into AnantPlay (v2.27.1+)
1. Open the dashboard at `https://<your-worker>/` — **Tab 1** has a one-tap **Copy** button.
2. AnantPlay → **Settings → Player → Subtitle addon** → paste
   `https://<your-worker>/manifest.json` → OK. (AnantPlay strips the `/manifest.json` suffix
   itself — pasting the full URL is exactly right.)
3. **Settings → Subtitles** → **Auto subtitles** → pick **Sinhala** (සිංහල) or **Tamil** (தமிழ்).
4. Play any movie. Human Sinhala/Tamil subtitles (PirateLK, Zoom, Baiscope, SubZ, OpenSubtitles,
   TheSubtitleDB) come first; if none exists the bridge auto-translates — English first, and if
   no English exists either, Hindi / the other Lankan language / Spanish / French / Korean /
   Japanese is translated directly into your language. The player shows "translating…" for
   ~10–25 seconds on a cold cache, then the subtitles appear. Forever after: `< 50 ms`.

**Optional — Sri Lanka TV:** Settings → Sources → **Add an index by link** → either
- `https://raw.githubusercontent.com/dictationb1/srilanka-anantplay/main/index.json`
  (the Sri Lanka TV & Sites Index: category + language channel playlists + official live sites), or
- `https://<your-worker>/index.json` (the **Bridge Combined Index** — the bridge's sites +
  deeplinks **and** the same Sri Lanka TV sources in one link).

Both pass v2.27.1's strict validation (#38). Tab 1 has 1-tap Copy buttons for all three URLs.

### 4 · Verify (30 seconds)
```bash
curl -s https://<your-worker>/manifest.json                     # Stremio v3 manifest
curl -s https://<your-worker>/subtitles/movie/tt0468569.json    # the ranked listing AnantPlay gets
curl -s https://<your-worker>/health | head -c 300              # ok · storage: kv · 9 sources
curl -s -X POST https://<your-worker>/api/publish-srt \
     -H 'Content-Type: application/json' \
     -d '{"text":"1\n00:00:01,000 --> 00:00:02,000\nආයුබෝවන්\n"}'
curl -sI https://<your-worker>/sub/<token>.srt                  # HTTP 200 · x-subrip; charset=utf-8
```

### 5 · The dashboard (`https://<your-worker>/`)
| Tab | What it does |
| --- | --- |
| **1 · Setup** | one-tap copy of **all 3 URLs** (Subtitle Addon · Sri Lanka TV & Sites Index · Bridge Combined Index), live health, the fleet's ranking |
| **2 · Pre-translate** | search by title/IMDb → pre-warm Sinhala **and** Tamil into the permanent cache before you open the movie; "List entries" shows exactly what AnantPlay receives |
| **3 · Whisper** | upload a clip/track (≤ 10 MB) → timed `.srt` → auto-translated si/ta → optionally bound to the movie's IMDb id (every AnantPlay user then gets it automatically); manual `.srt`/`.zip` publish + translate |
| **4 · Troubleshoot & Report** | live Bridge/provider health (circuit breakers), the 9 adapters' last-seen status + the bounded 25-event error log from `/api/diag`; **1-Tap Diagnostic Test** (any title / IMDb id / channel + the optional on-screen AnantPlay error, e.g. `HTTP 451`); **1-tap Copy Troubleshooting Report** — a privacy-scrubbed Markdown report (no keys/tokens/IPs) ready for an [Official AnantPlay GitHub issue](https://github.com/AnantPlay/android/issues) |

### 6 · Optional translate-pa accelerator — OFF by default
An undocumented Google endpoint; when it is walled the chain fails over automatically through
the 10-minute circuit breaker:
```bash
npx wrangler secret put TRANSLATE_PA_KEY   # or TRANSLATE_PA_KEY_HEAD / TRANSLATE_PA_KEY_TAIL vars
# wrangler.toml → [vars] ENABLE_TRANSLATE_PA = "true"   then: npx wrangler deploy
```

### Keys & privacy
- The dashboard's optional keys live **only in your browser's localStorage** and travel as
  request headers. They are never hardcoded in this repo, never logged, and never sent anywhere
  except their own provider endpoints. Clearing the browser data removes them.
- `/api/status` reports providers as **booleans only** — never key material.
- One legitimate key per provider; multi-account farming is not used and not recommended
  (Google ToS risk — see `docs/RELEASE_REPORT_v5.0.md`).

---

## Mode B — LAN / Termux (zero cloud, one command)

AnantPlay allows cleartext HTTP (`android:usesCleartextTraffic="true"`), so a phone/PC on the
same Wi-Fi works directly against the local server (human subtitles + Groq transcribe only —
auto-translation runs on the Worker):

```bash
cd anantplay-sinhala-bridge
python3 local-server/server.py          # binds 0.0.0.0:8765, prints the LAN URL
```

Then in AnantPlay: **Settings → Player → Subtitle addon** → `http://<LAN-IP>:8765/manifest.json`
(+ **Auto subtitles = Sinhala/Tamil**). The local server serves the same manifest, the same
ranked human-subtitle listing (OpenSubtitles + SubDL + PirateLK) and the same human-token
delivery — honestly answering **501** for auto-translation entries (the zero-cloud server
cannot translate; deploy the Worker for that). Groq transcription works locally with your own
`X-Groq-Key` (or the `GROQ_API_KEY` env var).

---

## Troubleshooting

| Symptom | Meaning / fix |
| --- | --- |
| "subtitles failed" once on a brand-new movie | The cold-cache translation exceeded AnantPlay's ~35 s budget (first fetch + 10 s + 25 s). Re-open the movie — the job keeps finishing in the background; the optional retry patch (`pr-patch/02`) widens the budget to ~80 s. |
| `/health` says `status: "degraded"` | `SUBS_KV` is not bound. Run `npx wrangler kv namespace create SUBS_KV`, paste the id into `wrangler.toml`, redeploy. |
| `/api/status` → chain `[]` | No translation provider configured — add one key (`AZURE_TRANSLATOR_KEY` is the workhorse). |
| A movie shows no auto entry after a while | The job permanently proved there is no source anywhere (negative job `no-source`). Use the Whisper studio (Tab 3) with the movie's IMDb id. |
| Tamil subtitles render as boxes on an old TV | The device lacks a Tamil font — send AnantPlay the optional `pr-patch/01-noto-sans-tamil-font.patch` (or suggest it upstream). |

---

## Verify everything yourself
```bash
node tests/run-all.js                                                 # 309 PASS / 0 FAIL
python3 -m unittest discover -s tests -p 'local_server_test.py' -v   # 26 OK (real HTTP)
node lab/verify_worker_v5_e2e.mjs                                     # 44/44 (real workerd)
node lab/verify_worker_v41_e2e.mjs && node lab/verify_worker_v4_e2e.mjs
./node_modules/.bin/wrangler deploy --dry-run                         # EXIT 0
```
