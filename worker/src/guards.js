/* AnantPlay Sinhala Subtitle Bridge v5.2 — guards.js
 *
 * THE COST/ABUSE GUARDS for the expensive non-contract endpoints.
 *
 * The AnantPlay contract paths (the /subtitles listing, /sub/<token>.srt
 * downloads, /manifest.json, /health) are NEVER rate-limited — a household
 * binge-watching episodes must never see a 429 from its own bridge.
 *
 * What IS guarded (each with its own per-hour bucket, all optional):
 *   /api/transcribe (Whisper audio→SRT — the most expensive endpoint)
 *   /api/publish-srt · /api/fetch-sub · /api/subs-direct
 *   /api/troubleshoot (the per-title deep log) and /api/diag?probe=…
 *   the lazy translation job STARTS (a minted-token farm would otherwise be
 *   able to trigger unlimited translation ladders)
 *
 * Configuration (env var NAMES only — never values in code):
 *   RATE_TRANSCRIBE_PER_HOUR (default 4) · RATE_PUBLISH_PER_HOUR (default 30)
 *   RATE_FETCHSUB_PER_HOUR (default 30) · RATE_SUBSDIRECT_PER_HOUR (default 12)
 *   RATE_TROUBLESHOOT_PER_HOUR (default 12) · RATE_PROBE_PER_HOUR (default 12)
 *   RATE_JOBSTART_PER_HOUR (default 240 — far above any real household)
 *   ADMIN_SECRET (optional): when set, a request carrying X-Admin-Secret with
 *   the exact value BYPASSES the guards (the owner's own tooling). When unset
 *   the guards run at their defaults and nothing about the current setup
 *   changes — the owner is never locked out.
 *
 * Storage: a KV counter per bucket per UTC hour ('guard:<bucket>:<YYYY-MM-DDTHH>'),
 * TTL 2h. Without KV a per-isolate Map is used (best-effort, per-isolate only —
 * documented honestly). NO client IP or any user identifier is ever stored:
 * the buckets are global per worker, which is exactly the cost the guards
 * must protect.
 *
 * Zero Node-only APIs.
 */

import { recordEvent } from './ring.js';

const memCounters = new Map();

const DEFAULT_LIMITS = {
  transcribe: 4,
  publish: 30,
  fetchsub: 30,
  subsdirect: 12,
  troubleshoot: 12,
  probe: 12,
  jobstart: 240,
  // v5.2.1 (Muse Blocker H): the previously-unguarded work entry points
  search: 60,      // /api/search (it fans out to the whole source fleet)
  humantoken: 120, // /sub/<human-token> upstream fetches (token-farm magnet)
  // v5.3 (Owner Fix 1): the listing-time human-row validation pass — a real
  // download per unvalidated top row. Cache hits (a 24 h ok / 2 h bad verdict
  // already in KV) never reach the bucket: only the first listing after
  // expiry pays. A household binge never hits it; a token farm must not turn
  // the listing into a download proxy.
  validate: 120,
};

const ENV_NAMES = {
  transcribe: 'RATE_TRANSCRIBE_PER_HOUR',
  publish: 'RATE_PUBLISH_PER_HOUR',
  fetchsub: 'RATE_FETCHSUB_PER_HOUR',
  subsdirect: 'RATE_SUBSDIRECT_PER_HOUR',
  troubleshoot: 'RATE_TROUBLESHOOT_PER_HOUR',
  probe: 'RATE_PROBE_PER_HOUR',
  jobstart: 'RATE_JOBSTART_PER_HOUR',
  search: 'RATE_SEARCH_PER_HOUR',
  humantoken: 'RATE_HUMANTOKEN_PER_HOUR',
  validate: 'RATE_VALIDATE_PER_HOUR',
};

function limitOf(env, bucket) {
  const raw = String((env && env[ENV_NAMES[bucket]]) || '').trim();
  if (raw !== '') {
    const n = Number(raw);
    if (Number.isFinite(n) && n >= 0) return Math.floor(n); // 0 = explicitly disabled
  }
  return DEFAULT_LIMITS[bucket] != null ? DEFAULT_LIMITS[bucket] : 30;
}

function hourKey(bucket, now) {
  const d = new Date(now || Date.now());
  const hh = String(d.getUTCHours()).padStart(2, '0');
  return 'guard:' + bucket + ':' + d.toISOString().slice(0, 10) + 'T' + hh;
}

/** Seconds until the current UTC bucket hour rolls over (for Retry-After). */
function retryAfterSec(now) {
  const d = new Date(now || Date.now());
  const end = Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate(), d.getUTCHours() + 1);
  return Math.max(60, Math.ceil((end - d.getTime()) / 1000));
}

/** Does this request carry the owner's admin secret (when one is configured)? */
function hasAdminSecret(env, request) {
  const want = String((env && env.ADMIN_SECRET) || '').trim();
  if (!want) return false;              // no secret configured — guards apply to everyone
  const got = String((request && request.headers && request.headers.get('X-Admin-Secret')) || '').trim();
  return got === want;
}

/**
 * Check (and increment) one bucket. Returns { ok, remaining, limit }.
 * Never throws: a broken counter must not take the endpoint down.
 */
async function rateLimit(env, request, bucket, now) {
  try {
    if (hasAdminSecret(env, request)) {
      return { ok: true, remaining: null, limit: null, admin: true };
    }
    const limit = limitOf(env, bucket);
    if (limit === 0) return { ok: true, remaining: null, limit: 0 }; // explicitly disabled
    const key = hourKey(bucket, now);
    let count = 0;
    if (env && env.SUBS_KV) {
      // NO inline .catch here (v5.2.1): a failed counter read must reach the
      // fail-closed catch below, never read as "0" (that was a silent bypass)
      const raw = await env.SUBS_KV.get(key);
      count = Number(raw) || 0;
    } else {
      count = Number(memCounters.get(key)) || 0;
    }
    count += 1;
    if (count > limit) {
      // do NOT increment further — the bucket is full
      try { recordEvent('guard', bucket, 'limited', 429, 0, 'hourly budget exhausted'); } catch (e) { /* diag only */ }
      return { ok: false, remaining: 0, limit, retryAfterSec: retryAfterSec(now) };
    }
    if (env && env.SUBS_KV) {
      // a failed WRITE must throttle too — an uncounted request is a bypass
      await env.SUBS_KV.put(key, String(count), { expirationTtl: 7200 });
    } else {
      memCounters.set(key, String(count));
    }
    return { ok: true, remaining: Math.max(0, limit - count), limit, retryAfterSec: retryAfterSec(now) };
  } catch (e) {
    // v5.2.1 (Muse Blocker H): FAIL-CLOSED. A broken counter must not become a
    // bypass — the request is throttled for one bucket hour and the diag ring
    // records why (availability of paid upstreams > availability of extras).
    try { recordEvent('guard', bucket, 'counter-error', 429, 0, 'counter unavailable — fail-closed'); } catch (e2) { /* diag only */ }
    return { ok: false, remaining: 0, limit: null, retryAfterSec: retryAfterSec(), error: true };
  }
}

/**
 * The guard configuration for /api/status (booleans + defaults — never values).
 * v5.2.1 (Muse Blocker H): the detailed configuration is ADMIN-ONLY — a public
 * status response must not enumerate guard buckets, env var names and limits
 * for a potential abuser. Without a valid X-Admin-Secret only a redacted
 * "guards active" answer is returned.
 */
function guardStatus(env, request) {
  if (!hasAdminSecret(env, request)) {
    return { guards: 'active', note: 'configuration details require X-Admin-Secret' };
  }
  return {
    adminSecretConfigured: !!String((env && env.ADMIN_SECRET) || '').trim(),
    buckets: Object.fromEntries(Object.keys(DEFAULT_LIMITS).map((b) => [b, {
      defaultPerHour: DEFAULT_LIMITS[b],
      configuredPerHour: limitOf(env, b),
      envName: ENV_NAMES[b],
    }])),
    note: 'contract paths (listing, /sub downloads, manifest, health) are never rate-limited',
  };
}

export { rateLimit, guardStatus, hasAdminSecret, DEFAULT_LIMITS, ENV_NAMES };
