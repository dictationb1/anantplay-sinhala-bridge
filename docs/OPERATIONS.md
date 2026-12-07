# Operations — v5.2.1

## Deploy (headless / CI first)

```sh
npm ci
export CLOUDFLARE_API_TOKEN=…      # Account | Workers | Edit  +  Workers KV | Edit
export CLOUDFLARE_ACCOUNT_ID=…
npx wrangler kv namespace create SUBS_KV    # → paste id into wrangler.toml
npx wrangler deploy
```

`npx wrangler login` opens a browser and cannot complete unattended — it is an
interactive-desktop convenience only, never the documented deploy path
(the verify-pack rule: **no `wrangler login`**).

Secrets (all optional except the ones your fleet uses):

```sh
npx wrangler secret put AZURE_TRANSLATOR_KEY     # the workhorse (F0 free tier)
npx wrangler secret put AZURE_TRANSLATOR_REGION  # optional
npx wrangler secret put GOOGLE_V3_KEY
npx wrangler secret put GEMINI_API_KEY
npx wrangler secret put SUBDL_API_KEY            # optional human-source keys
npx wrangler secret put SUBSOURCE_API_KEY
npx wrangler secret put GROQ_API_KEY             # optional Whisper studio
npx wrangler secret put ADMIN_SECRET             # /api/diag + /api/guard-status + throttled paths
```

## Runbook

| Symptom | First look |
|---|---|
| App says “subtitles failed” | `/api/troubleshoot?imdb=tt…&type=movie&episode=0:0&format=md` — the verdict orders integrity → bridge → app-side. A missing artifact is a bridge verdict. |
| Everything throttles | A broken KV binding FAILS CLOSED (by design). Check `SUBS_KV` binding + `wrangler tail`; `GET /api/guard-status` (admin) shows the hourly buckets. |
| 202 loops | Cold translation on a large subtitle is normal for up to ~80 s with the patched app (3 retries: 10/25/45 s). `lock:` TTL is 95 s. |
| Old token 404s | Expected: pre-v52 tokens read as missing. The app's listing refresh (6 h) re-files under v52 tokens; corrected pipelines rotate the generation URL. |
| Wrong language shows up | Language is coerced from the DECODED token; check the entry identity via `/api/troubleshoot` (entry/episode gates). |

## Rate defaults (per hour)
`jobstart 240 (exhausted → 202+Retry-After+throttled:true) · search 60 ·
humantoken 120 · fetchsub 30 · subsdirect 12 · publish 30 · transcribe 4 ·
troubleshoot 12 · probe 12`.
Override with `RATE_<NAME>_PER_HOUR` env vars; `0` disables a bucket (dev only).
`ADMIN_SECRET` requests bypass buckets but still write counter events.

## KV layout (all prefixed `v5:`)
`job:` 15 min (`error:` 60 s, `no-source:` 15 min, `done:` 24 h, translating
180 s) — stale jobs delete WITH their artifact · `srt:` artifacts 24 h,
overwritten by corrections · `ctx:` 30 days · `hum:` 6 h · `lock:` 95 s ·
guard counters 2 h.

## Events & diagnostics
`recordEvent` writes the global ring (newest 500, 200 B rows). The troubleshoot
log filters it per title. `GET /api/diag` (admin) is fully redacted — the
redaction list includes `X-Admin-Secret` and every secret-shaped header.
