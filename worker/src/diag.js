/* AnantPlay Sinhala/Tamil Subtitle Bridge v5 — diag.js
 *
 * THE 1-TAP TROUBLESHOOTING & DIAGNOSTIC LOG SYSTEM (GET /api/diag).
 *
 * Built for the user's exact workflow: when subtitles or a source fail,
 * open Dashboard Tab 4 (Troubleshoot & Report), run a 1-tap diagnostic and
 * copy a clean, privacy-safe Markdown report to share with Official
 * AnantPlay (github.com/AnantPlay/android — rohit267) or debug alone.
 *
 * What /api/diag reports (structured JSON, zero secret leaks):
 *   · bridge version + runtime: kvBound / aiBound / storage mode
 *   · every translation provider: configured + circuit-breaker state
 *     (ok | tripped + remaining cooldown seconds, read from the same KV
 *     breaker keys the failover engine writes)
 *   · all 9 subtitle source adapters with their last-seen status/error from
 *     the bounded 25-event in-memory ring (ring.js — zero unbounded growth)
 *   · optional ?probe=tt0133093 (or a title): a DRY per-source diagnostic —
 *     which sources responded, real HTTP status codes, latencies, hit counts
 *     and whether Official AnantPlay's ~35 s HTTP-202 retry budget holds.
 *     The probe never publishes, never writes KV and never starts a job.
 *
 * Privacy contract (audited by tests/diag.test.js):
 *   · NO API key, secret, token or client IP ever appears in the response —
 *     every string is pattern-scrubbed AND the literal values of every
 *     configured *_KEY/*_SECRET/*_TOKEN env binding are redacted from the
 *     final JSON (belt and braces);
 *   · request headers are read ONLY to report provider/key presence booleans.
 *
 * Zero Node-only APIs: runs inside workerd and under node tests alike.
 */

import { PIPELINE_VERSION, cinemetaResolve, cinemetaMeta, kvGet } from './pipeline.js';
import { PROVIDERS, chainOf, providerStatus, breakerRemaining } from './providers.js';
import {
  sourceFleet, pirateLkSourceSearch, zoomLkSourceSearch,
  baiscopeSourceSearch, subzLkSourceSearch, theSubtitleDbSearch, subsourceSearch,
} from './sources.js';
import { openSubsSearch, stremioOsSearch, subdlSearch, limits, budgetSnapshot } from './lib.js';
import { groqConfigured } from './transcribe.js';
import { ringEvents, ringLastFor, recordEvent, scrubSecrets, redactEnvSecrets, diagLimits } from './ring.js';
import { sourceBreakerState } from './sources.js';

/** The public adapter ids the dashboard/report use (the fleet's internal ids
 *  stay unchanged so every existing test and cache key keeps working). */
const DISPLAY_IDS = {
  piratelk: 'piratelk',
  zoomlk: 'zoom',
  baiscope: 'baiscope',
  subz: 'subz',
  opensubtitles: 'opensubsLegacy',
  stremio: 'opensubsStremio',
  thesubtitledb: 'thesubtitledb',
  subdl: 'subdl',
  subsource: 'subsource',
};

/** All 9 adapters + their last-seen event from the bounded ring. */
function sourceHealth() {
  return sourceFleet().map((f) => ({
    id: DISPLAY_IDS[f.id] || f.id,
    adapter: f.id,
    label: f.label,
    tier: f.tier,
    keyNeeded: f.key,
    lastSeen: ringLastFor(f.id),
  }));
}

/** Every translation provider: configured + live circuit-breaker state. */
async function providerHealth(env, get) {
  const status = providerStatus(env);
  const out = {};
  for (const id of Object.keys(PROVIDERS)) {
    const remaining = await breakerRemaining(get, id).catch(() => 0);
    out[id] = {
      configured: !!(status[id] && status[id].configured),
      label: status[id] ? status[id].label : id,
      kind: status[id] ? status[id].kind : 'mt',
      breaker: {
        state: remaining > 0 ? 'tripped' : 'ok',
        cooldownSec: remaining > 0 ? Math.ceil(remaining / 1000) : 0,
      },
    };
  }
  return out;
}

/** The DRY per-source probe behind ?probe=… — real search legs, per-leg
 *  latency + HTTP status capture (a per-probe sink closure, never a global),
 *  zero publishes / zero job starts / zero KV writes. */
async function runProbe(env, request, url) {
  const input = String(url.searchParams.get('probe') || '').trim().slice(0, 120);
  if (!input) return null;
  const type = url.searchParams.get('type') === 'series' ? 'series' : 'movie';
  const season = type === 'series' ? Math.max(0, Math.min(999, Number(url.searchParams.get('season') || 0) || 0)) : 0;
  const episode = type === 'series' ? Math.max(0, Math.min(9999, Number(url.searchParams.get('episode') || 0) || 0)) : 0;
  const t0 = Date.now();

  // resolve the input: an IMDb id passes straight through; a title goes
  // through Cinemeta (the same resolver the player uses)
  let imdb = null, title = '';
  if (/^tt\d{4,10}$/.test(input)) {
    imdb = input;
    const meta = await cinemetaMeta(type, imdb, env).catch(() => null);
    title = String((meta && meta.name) || '').slice(0, 120);
  } else {
    const hit = await cinemetaResolve(input, type, env).catch(() => null);
    if (hit) { imdb = hit.imdb; title = String(hit.name || input).slice(0, 120); }
  }
  if (!imdb) {
    return {
      input, resolved: null, legs: [],
      elapsedMs: Date.now() - t0,
      anantPlayBudget: { retryBudgetSec: 35, satisfied: true },
      note: 'no Cinemeta match for this input — a TV channel name is not a movie title: for channels use the Sri Lanka TV index (Setup tab)',
    };
  }

  const subdlKey = String((env && env.SUBDL_API_KEY) || request.headers.get('X-SubDL-Key') || '').trim();
  const subsourceKey = String((env && env.SUBSOURCE_API_KEY) || request.headers.get('X-Subsource-Key') || '').trim();
  const codes = {};
  const env2 = { ...env, __diagSink: (host, status) => { codes[String(host)] = Number(status) || null; } };
  const want = ['sin', 'tam', 'eng'];
  const timeout = limits().sourceTimeoutMs;

  const legs = [];
  if (title) {
    legs.push(['piratelk', 'piratelk.com', () => pirateLkSourceSearch(imdb, season, episode, title, env2)]);
    legs.push(['zoomlk', 'zoom.lk', () => zoomLkSourceSearch(imdb, season, episode, title, env2)]);
    legs.push(['baiscope', 'baiscope.lk', () => baiscopeSourceSearch(env2, imdb, season, episode, title)]);
    legs.push(['subz', 'subz.lk', () => subzLkSourceSearch(env2, imdb, season, episode, title)]);
  } else {
    for (const id of ['piratelk', 'zoomlk', 'baiscope', 'subz']) {
      legs.push([id, null, null, 'no title resolved (Cinemeta) — the Lankan search boxes need a title']);
    }
  }
  legs.push(['opensubtitles', 'rest.opensubtitles.org', () => openSubsSearch(imdb, season, episode, null, want, env2, timeout)]);
  legs.push(['stremio', 'opensubtitles-v3.strem.io', () => stremioOsSearch(type, imdb, season, episode, want, env2, timeout)]);
  legs.push(['thesubtitledb', 'api.thesubtitledb.org', async () => {
    const all = [];
    for (const os of want) all.push(...await theSubtitleDbSearch(env2, imdb, season, episode, os));
    return all;
  }]);
  if (subdlKey) {
    legs.push(['subdl', 'api.subdl.com', () => subdlSearch(imdb, season, episode, null, subdlKey,
      ['SI', 'TA', 'EN'], timeout, (host, status) => { codes[String(host)] = Number(status) || null; })]);
  } else {
    legs.push(['subdl', null, null, 'no key (set SUBDL_API_KEY or send X-SubDL-Key) — optional source']);
  }
  if (subsourceKey) {
    legs.push(['subsource', 'api.subsource.net', async () => {
      const all = [];
      for (const os of want) all.push(...await subsourceSearch(env2, imdb, season, episode, os, subsourceKey));
      return all;
    }]);
  } else {
    legs.push(['subsource', null, null, 'no key (set SUBSOURCE_API_KEY or send X-Subsource-Key) — optional source']);
  }

  const results = await Promise.all(legs.map(async ([id, host, fn, skipReason]) => {
    const display = DISPLAY_IDS[id] || id;
    if (!fn) {
      return { id: display, status: 'skipped', httpStatus: null, ms: 0, hits: 0, reason: skipReason };
    }
    const start = Date.now();
    try {
      const rows = await fn();
      const ms = Date.now() - start;
      const hits = (rows || []).filter((r) => r && r.url).length;
      const httpStatus = codes[host] != null ? codes[host] : null;
      recordEvent('source', id, hits ? 'ok' : 'empty', httpStatus, ms, hits + ' hits (probe)');
      return { id: display, status: hits ? 'ok' : 'empty', httpStatus, ms, hits };
    } catch (e) {
      const ms = Date.now() - start;
      const msg = scrubSecrets(String((e && e.message) || e)).slice(0, 120);
      const httpStatus = codes[host] != null ? codes[host] : null;
      recordEvent('source', id, 'error', httpStatus, ms, msg + ' (probe)');
      return { id: display, status: 'error', httpStatus, ms, hits: 0, error: msg };
    }
  }));

  const elapsedMs = Date.now() - t0;
  return {
    input,
    resolved: { imdb, title, type, season, episode },
    legs: results,
    elapsedMs,
    anantPlayBudget: {
      retryBudgetSec: 35,
      satisfied: elapsedMs <= 35000,
      note: 'Official AnantPlay v2.27.1 retries a 202 at +10 s/+25 s — the listing + base .srt must land inside ~35 s',
    },
  };
}

/** The full /api/diag body (before the final privacy redaction pass). */
async function diagBody(env, request, url) {
  const get = (k) => kvGet(env, k);
  const kvBound = !!(env && env.SUBS_KV);
  const body = {
    ok: true,
    version: PIPELINE_VERSION,
    generatedAt: new Date().toISOString(),
    runtime: {
      kvBound,
      aiBound: !!(env && env.AI && typeof env.AI.run === 'function'),
      storage: kvBound ? 'kv' : 'cache+memory',
      storageWarn: kvBound ? undefined : 'SUBS_KV is NOT bound — jobs vanish on isolate restarts; bind it (free) before debugging cold tokens',
    },
    translation: {
      chainSi: chainOf(env, 'si'),
      chainTa: chainOf(env, 'ta'),
      providers: await providerHealth(env, get),
    },
    whisper: {
      groq: groqConfigured(env, request.headers),
      workers_ai: !!(env && env.AI && typeof env.AI.run === 'function'),
    },
    sources: sourceHealth(),
    // v5.1: the LIVE subrequest accounting + the Lankan-source circuit breakers —
    // the two numbers the "no-source" lie died on (Phase 1: the v5.0 pivot loop
    // fired ~40 search requests and blew the 50-subrequest cap).
    // v5.2: labelled honestly — the counter is isolate-CUMULATIVE since cold
    // start (every fetch the isolate issued), NOT a per-request count.
    subrequests: { ...budgetSnapshot(), scope: 'isolate-cumulative since cold start (not per request)' },
    sourceBreakers: sourceBreakerState(),
    events: ringEvents(),
    limits: { ringCap: diagLimits().ringCap, sourceTimeoutMs: limits().sourceTimeoutMs },
    privacy: {
      scrubbed: true,
      note: 'API keys, tokens and client IPs are never included in this report',
    },
  };
  const probe = await runProbe(env, request, url);
  if (probe) body.probe = probe;
  return body;
}

/** Serialize + the FINAL privacy net: pattern-scrub the whole JSON, redact
 *  the literal value of every configured secret env binding AND every
 *  viewer-supplied key header (they are not in env). Zero secret survives. */
function diagResponse(body, env, request) {
  let text = redactEnvSecrets(scrubSecrets(JSON.stringify(body)), env);
  if (request && request.headers) {
    for (const h of ['X-SubDL-Key', 'X-Subsource-Key', 'X-Groq-Key', 'X-Gemini-Key', 'X-Admin-Secret']) {
      const v = String(request.headers.get(h) || '').trim();
      if (v.length >= 8) text = text.split(v).join('[redacted]');
    }
  }
  return new Response(text, {
    status: 200,
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      'Access-Control-Allow-Origin': '*',
      'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff',
    },
  });
}

export { DISPLAY_IDS, sourceHealth, providerHealth, runProbe, diagBody, diagResponse };
