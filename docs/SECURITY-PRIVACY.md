# Security & Privacy — v5.2.1

## What the worker sees
- Stremio-contract requests: `type` + `id` (`tt…:season:episode`), language,
  and the `/sub/` token. No accounts, no device ids, no analytics.
- Optional viewer-supplied provider keys (`SUBDL_API_KEY`,
  `SUBSOURCE_API_KEY`, per-request `X-Groq-Key`) — used for that viewer's
  requests only.

## Secret handling
- Subsource (and every keyed source) is **keyless end-to-end**: rows, token
  URLs and cache entries never carry the credential; `authParams` injects it at
  fetch time only, and a redirect starts clean (the credential is not
  re-attached across hosts).
- `/api/diag` and the troubleshoot renderer scrub every dynamic string —
  headers (incl. `X-Admin-Secret`), env names/values, URL userinfo/query
  credentials, KV-verbose output and content hashes never leave the box.
  Reports are scrubbed **before caching**, so a cached blob is already clean.
- The admin surface (`/api/diag`, `/api/guard-status`, throttle bypass,
  forced jobstart) requires `X-Admin-Secret`; CORS allows the header.
- `ADMIN_SECRET` values are compared in constant time; secrets are never
  echoed, logged, or included in error JSON.

## Rate limits & abuse
Fail-closed hourly buckets (search / jobstart / fetch-sub / troubleshoot /
publish / icon / 202-serves / diag). A broken counter **throttles** — an
uncounted request would be a bypass. The 202 throttle answers with
`Retry-After` + `throttled:true` and starts no job.

## Artifacts & data retention
- Translated artifacts: KV, 24 h TTL, overwritten by corrections
  (`publishSrt` default), deleted with their stale job. Generation-hashed URLs
  mean a corrected artifact is a new URL — client caches cannot pin the old one.
- Per-title caches: 6 h. Context: 30 days. Guard counters: 2 h. Event ring:
  in-memory, newest 500 rows, per-title filtered in the troubleshoot log.
- Nothing is written outside the worker's KV + Cache API. No third-party
  analytics or telemetry.

## What the app-side patch pack adds (privacy-neutral)
03/04 keep identity (year) in the app's own keys; 05 bounds the app's subtitle
cache to 14 days; 06 tightens episode parsing. No new data leaves the device.

## Reporting
A disclosure report goes to the repository owner (GitHub Security Advisories on
the repo). Fixes ship in a patch release and the `CHANGELOG.md` entry names the
defect class.
