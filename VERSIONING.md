# Versioning — what the numbers mean

Three version numbers live in this repository and they answer different
questions. v5.2.1 aligns them all (earlier releases drifted: README/docs said
5.1.0 or 5.2.0 in different places).

| Number | Where | Meaning |
|---|---|---|
| **Release version** (v5.2.1) | `package.json`, `README.md`, `CHANGELOG.md`, `wrangler.toml` header | The shipped worker's behavior. SemVer: patch = defect fixes that keep the wire contract, minor = new capability, major = breaking change to URLs/JSON shapes the app parses. |
| **Token schema** (`TOKEN_SCHEMA_V = 52`) | `worker/src/lib.js` | The JSON shape and validation rules inside `/sub/` tokens (`v:52` + imdb regex + n/e/g fields + cache-key normalization). Decoding enforces `v === TOKEN_SCHEMA_V`; older tokens read as missing/invalid so pre-fix artifacts can never be served behind a new URL. Bump it whenever a token change must invalidate cached jobs/artifacts. |
| **Token generation** (`g` / `gen`) | `worker/src/lib.js` (`v5JobToken`, `jobGenOf`) | Per-job cache-busting: a corrected re-pipeline gets a NEW generation → a new `/sub/` URL → client HTTP caches can never pin the wrong blob. Generation 0 keeps the legacy deterministic id (app-side remembered-pick continuity). Registered generations: `register` → `source` → `provider`. |

## Release checklist
1. `node tests/run-all.js` — every file green.
2. The probes under the evidence pack (`probes/probe_*.mjs`) — document which
   lines flip and why any “DEFECT-CONFIRMED” line remains (old-pattern probes
   vs live routes).
3. Bump `package.json` **and** the README title **and** add a `CHANGELOG.md`
   entry. The release report under `docs/` is a historical artifact — write a
   new one, never edit an old one to match later fixes.
4. Deploy note: **token auth** (`CLOUDFLARE_API_TOKEN` + `CLOUDFLARE_ACCOUNT_ID`).
   `npx wrangler login` is interactive-only — never the documented path for
   headless/CI deploys.
