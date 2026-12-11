/* AnantPlay Sinhala Subtitle Bridge — v4 zero-fork multi-provider subtitle pipeline.
 *
 * Powers the Sinhala Player app (repo: anantplay-sinhala-player) end to end:
 *
 *   /api/resolve?title=Clayface            → Cinemeta IMDb id + clean title/year
 *   /subtitles/movie/tt34890576.json       → human Sinhala first (OpenSubtitles sin,
 *                                             SubDL si), else an AI-translate job
 *   /api/paired/<jobId>.json               → compact {i,t0,t1,en,enf,si} cue array
 *   /sub/<token>.srt                       → real HTTP 200 UTF-8 SRT; 202 progress
 *   POST /api/subs-direct                  → NEW v4: translate a cast-supplied
 *                                             English .srt (AnantPlay's own subs
 *                                             extra / a side-loaded file) — the
 *                                             player hands over what the cast
 *                                             already carried.
 *
 * ── v4 (this upgrade) — the zero-429 architecture ─────────────────────────────
 *   · MULTI-PROVIDER FAILOVER (providers.js): azure → google_v3 → gemini →
 *     workers_ai. Any 429 trips a 10-minute per-provider KV circuit breaker and
 *     the batch seamlessly continues on the next provider. One legitimate key
 *     per provider; NO multi-account farming (Google ToS risk documented).
 *   · COMPACT PACED BATCHING: the numbered `n|text` protocol, 400–500 cues per
 *     batch and max 2 in flight → a 1,500-cue movie is 3–4 total requests on
 *     EVERY provider (verified by lab/verify_worker_v4_e2e.mjs).
 *   · SINGLE-FLIGHT JOB LOCK (`lock:<jobId>` in KV with a 90 s heartbeat TTL):
 *     a second poll during a translating job can NEVER spawn a duplicate
 *     translation run — the isolate-miss restart storm that burned the v3
 *     quota is structurally impossible now.
 *   · RESUME, DON'T RESTART: with KV bound, a stalled job (dead isolate) resumes
 *     from `sidone:<jobId>` batch flags — finished batches are never re-billed.
 *     Without KV the worker says so LOUDLY in /health + /api/status
 *     (storageWarn) so nobody wonders where a job went.
 *   · TRANSLATION CACHE: once done, the finished .srt lives in KV permanently
 *     (re-watch / seek / second device = zero quota, <50 ms).
 *
 * Jobs are keyed deterministically (type:imdb:season:episode); artifacts use
 * SHA-derived deterministic tokens. Storage: KV when bound (recommended,
 * 100,000 reads/day + 1,000 writes/day free forever), per-isolate Map fallback
 * otherwise (dev parity only). Zero Node APIs.
 */

import {
  sha256Hex, publishSrt, parseSrtCues, reassembleSrt, toCleanSrt,
  openSubsSearch, stremioOsSearch, subdlSearch, pirateLkSearch, fetchUpstreamSub, SUBDL_UA,
  encodeV5Token, decodeV5Token, noteFetchBudget, budgetSnapshot,
} from './lib.js';
import {
  chainOf, providerStatus, translateWithFailover, ProviderError, unwrapNumbered,
} from './providers.js';
import { recordEvent } from './ring.js';
import { DEFAULT_LANG, LANGUAGES, langOf, isKnownLang, scriptReOf, maxCharsOf, pivotCandidatesFor } from './languages.js';
import {
  cinemetaContext, registerForGenres, flagCuesForPolish, buildPolishPrompt, validPolishedCue,
} from './cinema.js';
import { searchHumanSubsCached } from './sources.js';
import {
  cueStats, timingPlausibility, estimateTimingCorrection, timingConsensus,
  applyTimingCorrection, consensusBaseChoice, tsMsOf,
} from './timing.js';

const PIPELINE_VERSION = '5.3.1';
const SINHALA_RE = /[\u0D80-\u0DFF]/;
const MIN_CUES = 8;                 // below this the file is not a real subtitle track
const MAX_CUES = 6000;              // a 4-hour movie has ~4000 cues; refuse anything absurd
// v4 compact pacing: 3–4 requests per movie on every provider.
const MIN_BATCHES = 3, MAX_BATCHES = 4, TARGET_CUES_PER_BATCH = 500;
const SPLIT_MIN_CUES = 16;          // below this a failed batch is an error, not a split
const STALLED_MS = 150000;          // translating + no progress update for 2.5 min → resume
const RESTART_ERROR_AFTER_MS = 60000;
const CONCURRENCY = 2;              // ≤2 batches in flight — RPM-safe on every free tier
const LOCK_TTL_MS = 90000;          // single-flight heartbeat window
/** v5.3 (Owner Fix 5): the honest translation deadline. A job that stays
 *  'translating' longer than this is marked provider-failed (auto-retry after
 *  60 s) instead of answering 202 forever — AnantPlay retries a 202 only at
 *  +10 s/+25 s (~35 s budget) and then shows "subtitles failed", so a job
 *  that cannot finish must fail HONESTLY so the player (v5.3 fallback patch)
 *  can move to the next entry. Live-proven: the Dune Part Two job sat at
 *  progress 0.667 (2/3 batches, provider 'pa') for 10+ minutes while every
 *  poll answered 202. */
const TRANSLATE_DEADLINE_MS = 10 * 60 * 1000;

// ── v5.1: honest error codes + the poisoned-KV auto-heal ─────────────────────
// The v5.0 lie: a blown 50-subrequest cap, a blocked redirect host or a 403
// download was ALL labelled `no-source`, negativeJob stored it in SUBS_KV with
// NO TTL, and /sub/v5 answered the hardcoded “no subtitle source found in any
// language for this title” FOREVER — while 139 TheSubtitleDB + 73 OpenSubtitles
// English files were one query away. v5.1 rules:
//   · schemaVer 52 (v5.2) is stamped on every job record; ANY stored error job with
//     !schemaVer || schemaVer < 51 is stale by definition (a v5.0-shaped
//     poisoned entry) and auto-retried on the next request;
//   · even a v5.1 `no-source` expires after 15 minutes (NEVER forever);
//   · `download-failed` / `provider-failed` expire after 60 seconds;
//   · ?fresh=1 on /sub/<token>.srt forces an immediate fresh retry.
const SCHEMA_VER = 53;
const NO_SOURCE_TTL_MS = 15 * 60 * 1000; // a proven no-source is only final for 15 min
const FAIL_TTL_MS = 60 * 1000;           // download/provider failures: retry in 60 s
const NO_SOURCE_TTL_S = 900;             // KV expirationTtl (seconds) for no-source jobs
const FAIL_TTL_S = 60;                   // KV expirationTtl (seconds) for other error jobs
// v5.2 TTLs for the intermediate KV keys (v5.1 wrote several with NO TTL — a
// finished job's scratch data lived forever). Every family is documented in
// README §Storage: entext/sidone 7 d · paired/polish/subjob 30 d · meta/ctx 30 d.
const INTERMEDIATE_TTL_S = 7 * 24 * 3600;
const ARTIFACT_MAP_TTL_S = 30 * 24 * 3600;
const META_TTL_S = 30 * 24 * 3600;
/** v5.2: the artifact/token schema — deterministic tokens hash it in, so every
 *  fixed subtitle gets a NEW URL. AnantPlay caches downloads per URL forever
 *  (SubFetch.java:42), so a version bump is the ONLY way a user playing a
 *  previously-wrong cached file gets the corrected artifact. */
const TOKEN_SCHEMA = 'v53';
/** v5.2.1: the numeric token-schema enforcement value. Token decoders REJECT
 *  payloads whose `v` is missing or different — a pre-bump token (whose stored
 *  artifact may be a degraded/wrong file) is invalidated, never served, and
 *  the listing hands out fresh v53 URLs instead. */
const TOKEN_SCHEMA_V = 53;

/**
 * v5.2.1 generation fingerprint for artifact tokens: deterministic job tokens
 * MUST vary with the job's register / source (pivot language + origin) /
 * provider chain, so corrected content produced under a different
 * configuration lands under a NEW URL (AnantPlay's per-URL cache can never
 * trap a user on the old artifact). 8 hex chars of SHA-256.
 */
async function jobGenOf(register, sourceLang, provider, extra) {
  const parts = [
    String(register || 'auto'),
    String(sourceLang || '-'),
    String(provider || '-'),
    String(extra || '-'),
  ].join('|');
  return (await sha256Hex('gen|' + TOKEN_SCHEMA + '|' + parts)).slice(0, 8);
}

// ─────────────────────────────────────────────────────────────────────────────
// job store — KV when bound, per-isolate Map fallback otherwise (dev / no-KV parity)
// ─────────────────────────────────────────────────────────────────────────────

function memStore() {
  const k = '__anantplay_si_jobs';
  if (!globalThis[k]) globalThis[k] = new Map();
  return globalThis[k];
}

async function kvGet(env, key) {
  if (env && env.SUBS_KV) return env.SUBS_KV.get(key);
  const v = memStore().get(key);
  return v === undefined ? null : v;
}

/** v5.1: optional TTL — error jobs EXPIRE (no-source 15 min, other failures
 * 60 s) so a poisoned entry can never answer 404 forever. KV only (the
 * per-isolate Map fallback lives and dies with the isolate anyway). */
async function kvPut(env, key, value, ttlSeconds) {
  if (env && env.SUBS_KV) {
    await env.SUBS_KV.put(key, value, ttlSeconds ? { expirationTtl: ttlSeconds } : undefined);
    return;
  }
  memStore().set(key, value);
}

/** v5.2.1: delete poisoned intermediate state (stale sidone etc.). */
async function kvDelete(env, key) {
  if (env && env.SUBS_KV) {
    if (typeof env.SUBS_KV.delete === 'function') { await env.SUBS_KV.delete(key); return; }
    await env.SUBS_KV.put(key, '', 1); // TTL-only fallback for minimal mocks
    return;
  }
  memStore().delete(key);
}

/** `${type}:${imdb}:${season}:${episode}` — stable across requests, restarts and devices. */
/** v4.1: the per-language job id — movie:tt123:0:0:si. The v4 bare id stays the
 * 'si' job (default language), so every existing v4 test and cached KV entry
 * keeps working unchanged. */
function langJobIdOf(type, imdb, season, episode, lang) {
  const l = isKnownLang(lang) ? String(lang) : DEFAULT_LANG;
  const base = jobIdOf(type, imdb, season, episode);
  return l === DEFAULT_LANG ? base : base + ':' + l;
}
function parseLangOf(jobId) {
  const parts = String(jobId || '').split(':');
  // movie:tt123:0:0[:lang] / direct:<hash>[:lang]
  if (parts[0] === 'direct') return parts.length > 2 && isKnownLang(parts[2]) ? parts[2] : DEFAULT_LANG;
  return parts.length > 4 && isKnownLang(parts[4]) ? parts[4] : DEFAULT_LANG;
}

function jobIdOf(type, imdb, season, episode) {
  return type + ':' + imdb + ':' + (season || 0) + ':' + (episode || 0);
}

const JOB_ID_RE = /^(movie|series):tt\d{4,10}:\d{1,4}:\d{1,5}(:[a-z]{2}(-CN)?)?$/;

// ── v5: Stremio id parsing + self-describing download tokens ────────────────

/** AnantPlay v2.27.1 Subs.find():558 builds `series/<imdb>:<season>:<episode>`
 * and Stremio clients may append extra path segments (videoHash=…). Accept
 * `tt123`, `tt123:1` and `tt123:1:2` → {imdb, season, episode} or null. */
function parseStremioId(idSeg) {
  const m = /^(tt\d{4,10})(?::(\d{1,4})(?::(\d{1,5}))?)?$/.exec(String(idSeg || '').trim());
  if (!m) return null;
  // v5.2.1: a 0 season/episode is REAL information (specials live at S0E<n>,
  // season-level requests at <s>:0) — never silently coerce 0 to 1 (that
  // turned a specials request into a season-1 wrong-episode job).
  return {
    imdb: m[1],
    season: m[2] !== undefined ? Math.max(0, Math.min(999, Number(m[2]))) : 0,
    episode: m[3] !== undefined ? Math.max(0, Math.min(9999, Number(m[3]))) : 0,
  };
}

/** v5 self-describing JOB token — the download URL is stable BEFORE any job
 * exists, so a listing is cacheable while the download lazily starts the exact
 * job it names. Payload is attacker-writable: every field re-validated here. */
function v5JobToken(type, imdb, season, episode, lang, gen) {
  // v5.2: the payload carries the token schema — the URL changes with every
  // schema bump, so AnantPlay's permanent per-URL cache (SubFetch.java:42)
  // can never trap a user on a pre-bump artifact.
  // v5.2.1: `g` carries the content-generation fingerprint — after a
  // correction (different register/source/provider) the listing hands out a
  // NEW URL for the NEW content.
  const payload = { k: 'job', t: type === 'series' ? 'series' : 'movie', i: imdb, s: season || 0, e: episode || 0, l: lang, v: TOKEN_SCHEMA_V };
  if (gen) payload.g = String(gen).slice(0, 8);
  return encodeV5Token(payload);
}
function decodeV5JobToken(p) {
  if (!p || p.k !== 'job' || typeof p.i !== 'string') return null;
  // v5.2.1: SCHEMA ENFORCEMENT — a token minted by older code (no `v`, or a
  // different schema) is INVALID. Its stored artifact must never be served.
  if (Number(p.v) !== TOKEN_SCHEMA_V) return null;
  if (p.t !== 'movie' && p.t !== 'series') return null;
  if (!/^tt\d{4,10}$/.test(p.i)) return null;
  const lang = isKnownLang(p.l) ? String(p.l) : null;
  if (!lang) return null;
  return {
    type: p.t, imdb: p.i,
    season: p.t === 'series' ? clampInt(p.s, 0, 999) : 0,
    episode: p.t === 'series' ? clampInt(p.e, 0, 9999) : 0,
    lang,
    // `gen` only when the token actually carries one (legacy v52 shapes keep
    // their exact decode shape for existing callers/tests)
    ...(/^[0-9a-f]{8}$/.test(String(p.g || '')) ? { gen: String(p.g) } : {}),
  };
}

/** v5 self-describing HUMAN token — one upstream human file. The URL is
 * re-validated against the allowlist at fetch time (nothing in a token is
 * trusted): a tampered token is a 400, never an SSRF. */
function v5HumanToken(url, osLang, release, season, episode) {
  // v5.2: s/e (the episode identity) ride along so the fetch selects the right
  // entry from a season-pack zip, and the schema version changes the URL on
  // every bump (AnantPlay's permanent per-URL cache).
  return encodeV5Token({
    k: 'h', u: String(url).slice(0, 700), l: String(osLang).slice(0, 3), r: String(release || '').slice(0, 100),
    s: Number(season) || 0, e: Number(episode) || 0, v: TOKEN_SCHEMA_V,
  });
}
function decodeV5HumanToken(p) {
  if (!p || p.k !== 'h' || typeof p.u !== 'string' || !/^https?:\/\//.test(p.u)) return null;
  // v5.2.1: SCHEMA ENFORCEMENT — pre-v5.2 human tokens carry NO season/
  // episode (they would silently lose the episode identity and pick a wrong
  // entry from a season pack). They are invalidated, never decoded.
  if (Number(p.v) !== TOKEN_SCHEMA_V) return null;
  if (!/^[a-z]{2,3}$/.test(String(p.l || ''))) return null;
  return {
    url: p.u, osLang: String(p.l).toLowerCase(), release: String(p.r || '').slice(0, 100),
    season: Math.max(0, Math.min(999, Number(p.s) || 0)),
    episode: Math.max(0, Math.min(9999, Number(p.e) || 0)),
  };
}

// ── v5: the AnantPlay listing (Subs.java-compatible `subtitles` entries) ─────

/** Build the Stremio/AnantPlay `subtitles` array for the pure listing route.
 * Order inside a language group is the SERVER RANKING AnantPlay's auto-pick
 * keeps (Subs.java "Query one Stremio-protocol addon, preserving the server's
 * ranking" + autoSubs takes found.get(0)):
 *   Sri Lankan human → global human → ai_transcribed (Whisper) → auto-translated.
 * Sinhala group first, then Tamil, then human English (nothing to auto-translate).
 * v5.2 EPISODE RULE: for an episode request (season>0, episode>0) the human
 * groups carry ONLY episode-proven rows. Episode-UNPROVEN human rows (a season
 * pack, a bare movie-style post) are omitted entirely: AnantPlay auto-picks
 * the FIRST entry, and the episode-exact auto-translated entry (built from an
 * episode-scoped English search) is a better pick than a possibly-wrong-
 * episode Sinhala file. This is the documented wrong-episode fix.
 */
function stremioSubtitleEntries(origin, o) {
  const entries = [];
  // v5.2.1: episode-scoped means ANY series request with an episode number —
  // specials (S0E2) get the same exact-only discipline as S1E2.
  const isEpisode = o.type === 'series' && Number(o.episode) > 0;
  const humanOf = (os) => (o.human && Array.isArray(o.human[os]) ? o.human[os] : [])
    .filter((h) => h && h.url && !(isEpisode && h.episodeGate !== 'exact'))
    .slice(0, 3);
  const pushGroup = (osCode, langCode, englishName) => {
    for (const h of humanOf(osCode)) {
      entries.push({
        id: String(h.id || h.provider + ':' + String(h.url).slice(-24)),
        url: origin + '/sub/' + v5HumanToken(h.url, osCode, h.release, o.season, o.episode) + '.srt',
        lang: osCode,
        subtitleFileName: String(h.fileName || (h.release || englishName) + '.srt'),
        ...(h.hearingImpaired ? { hearingImpaired: true } : {}),
        ...(h.ai ? { ai: true } : {}),
        ...(h.downloads ? { downloads: h.downloads } : {}),
      });
    }
    // the auto-translated entry: omitted ONLY when the job permanently proved
    // there is no source anywhere for this language (errorCode 'no-source')
    const st = o.jobStates ? o.jobStates[langCode] : null;
    if (st !== 'no-source') {
      entries.push({
        id: jobIdOf(o.type, o.imdb, o.season, o.episode) + ':' + langCode,
        // v5.2.1: when a done job exists its generation fingerprint is part of
        // the URL — a corrected re-run hands AnantPlay a NEW cache slot.
        url: origin + '/sub/' + v5JobToken(o.type, o.imdb, o.season, o.episode, langCode, o.jobGens ? o.jobGens[langCode] : '') + '.srt',
        lang: osCode,
        subtitleFileName: englishName + ' (auto-translated).srt',
      });
    }
  };
  pushGroup('sin', 'si', 'Sinhala');
  pushGroup('tam', 'ta', 'Tamil');
  // English: the translation SOURCE language — human / Whisper-ai files only
  for (const h of humanOf('eng').slice(0, 1)) {
    entries.push({
      id: String(h.id || h.provider + ':' + String(h.url).slice(-24)),
      url: origin + '/sub/' + v5HumanToken(h.url, 'eng', h.release, o.season, o.episode) + '.srt',
      lang: 'eng',
      subtitleFileName: String(h.fileName || (h.release || 'English') + '.srt'),
      ...(h.ai ? { ai: true } : {}),
      ...(h.hearingImpaired ? { hearingImpaired: true } : {}),
    });
  }
  return entries;
}

async function deterministicToken(prefix, jobId, gen) {
  // v5.2.1: the generation (register | source | provider fingerprint) rides
  // into the hash — corrected content under a different configuration gets a
  // NEW artifact URL instead of silently fighting an old blob.
  return (await sha256Hex(prefix + '|' + TOKEN_SCHEMA + '|' + jobId + '|' + (gen || ''))).slice(0, 16);
}

async function getJob(env, jobId) {
  const raw = await kvGet(env, 'job:' + jobId);
  if (!raw) return null;
  try { return JSON.parse(raw); } catch (e) { return null; }
}

/** v5.1: every job record is stamped schemaVer (52 in v5.2). Error jobs additionally
 *  carry their KV TTL (no-source 15 min / other 60 s) — on the real KV the
 *  entry evaporates by itself; on the memory fallback (or an already-poisoned
 *  pre-5.1 KV entry) the staleness checks below auto-heal them instead. */
async function putJob(env, job) {
  job.updatedAt = Date.now();
  job.schemaVer = SCHEMA_VER;
  const ttl = job.status === 'error'
    ? (job.errorCode === 'no-source' || job.errorCode === 'no-translation' ? NO_SOURCE_TTL_S : FAIL_TTL_S)
    : undefined;
  await kvPut(env, 'job:' + job.id, JSON.stringify(job), ttl);
}

/** v5.1: is a stored ERROR job still authoritative, or stale (auto-heal)?
 *  · any error job without the current schemaVer is a poisoned pre-bump entry → stale;
 *  · no-source / no-translation: authoritative for 15 minutes only;
 *  · download-failed / provider-failed / anything else: 60 seconds. */
function errorJobIsStale(job, now) {
  if (!job || job.status !== 'error') return false;
  const t = now || Date.now();
  if (!job.schemaVer || Number(job.schemaVer) < SCHEMA_VER) return true;
  const age = t - (job.updatedAt || 0);
  return age > (job.errorCode === 'no-source' || job.errorCode === 'no-translation' ? NO_SOURCE_TTL_MS : FAIL_TTL_MS);
}

/**
 * v5.2.1: staleness for EVERY job status (the Muse cache-invalidation fix).
 *  · error       — the v5.1 TTL rules above;
 *  · done        — stale when schemaVer !== SCHEMA_VER: a pre-bump artifact
 *                  (possibly degraded/wrong) must NEVER be served under a
 *                  fresh URL — the job re-runs instead;
 *  · translating — stale when schemaVer !== SCHEMA_VER: an old half-finished
 *                  run (old sidone batches / old base) must never resume.
 */
function jobIsStale(job, now) {
  if (!job) return true;
  if (!job.schemaVer || Number(job.schemaVer) !== SCHEMA_VER) return true;
  if (job.status === 'error') return errorJobIsStale(job, now);
  return false;
}

// ── the single-flight lock ──────────────────────────────────────────────────

/** Try to become the one translating runner for this job. A KV-held lock with a
 * 90 s TTL (heartbeat-refreshed while the run is alive): another poll that
 * lands mid-run sees the lock, does NOT start a second runner, and just answers
 * progress. Without KV the Map gives the same guarantee inside one isolate. */
async function acquireLock(env, jobId, now) {
  const key = 'lock:' + jobId;
  const raw = await kvGet(env, key).catch(() => null);
  if (raw) {
    const until = Number(raw) || 0;
    if (until > (now || Date.now())) return false;   // a live runner exists
  }
  await kvPut(env, key, String((now || Date.now()) + LOCK_TTL_MS), Math.ceil(LOCK_TTL_MS / 1000) + 5);
  return true;
}

async function heartbeatLock(env, jobId, now) {
  await kvPut(env, 'lock:' + jobId, String((now || Date.now()) + LOCK_TTL_MS), Math.ceil(LOCK_TTL_MS / 1000) + 5).catch(() => {});
}

async function releaseLock(env, jobId) {
  if (env && env.SUBS_KV) { await env.SUBS_KV.delete('lock:' + jobId).catch(() => {}); return; }
  memStore().delete('lock:' + jobId);
}

// ─────────────────────────────────────────────────────────────────────────────
// Cinemeta (the same metadata service official AnantPlay resolves titles through)
// ─────────────────────────────────────────────────────────────────────────────

/** Cinemeta (the same metadata service official AnantPlay resolves titles through).
 *  CINEMETA_BASE (env): test/lab-only override (loopback allowed). */
function cinemetaBase(env) {
  const raw = String((env && env.CINEMETA_BASE) || '').trim() || 'https://v3-cinemeta.strem.io';
  try {
    const u = new URL(raw);
    const loopback = u.hostname === 'localhost' || u.hostname === '127.0.0.1' || u.hostname === '[::1]';
    if (u.protocol !== 'https:' && !loopback) return 'https://v3-cinemeta.strem.io';
    if (u.username || u.password) return 'https://v3-cinemeta.strem.io';
    return u.origin;
  } catch (e) {
    return 'https://v3-cinemeta.strem.io';
  }
}

async function cinemetaFetch(env, path, timeoutMs) {
  const res = await fetch(cinemetaBase(env) + path, {
    headers: { 'User-Agent': SUBDL_UA, 'Accept': 'application/json' },
    redirect: 'manual',
    signal: typeof AbortSignal !== 'undefined' && AbortSignal.timeout ? AbortSignal.timeout(timeoutMs || 10000) : undefined,
  });
  if (!res.ok) return null;
  return res.json().catch(() => null);
}

/** v5.3 (Owner Fix 4): the meta DETAIL fetch, redirect-aware + verdict-shaped.
 * v3-cinemeta.strem.io 307s unknown/busy ids to cinemeta-live.strem.io (the
 * same strem.io Cinemeta family — allowlisted for this hop only); a 307 that
 * stays inside *.strem.io is followed so the REAL answer is read instead of
 * null. Returns one of:
 *   { status, json }   — the (possibly redirected) JSON answer
 *   { status, json:null, unreachable: true } — network/5xx error (NOT unknown)
 * so callers can tell "Cinemeta says the id does not exist" apart from
 * "Cinemeta could not be reached" (an outage must never empty valid titles).
 */
async function cinemetaMetaFetch(env, path, timeoutMs) {
  let url = cinemetaBase(env) + path;
  for (let hop = 0; hop < 3; hop++) {
    noteFetchBudget();
    let res;
    try {
      res = await fetch(url, {
        headers: { 'User-Agent': SUBDL_UA, 'Accept': 'application/json' },
        redirect: 'manual',
        signal: typeof AbortSignal !== 'undefined' && AbortSignal.timeout ? AbortSignal.timeout(timeoutMs || 10000) : undefined,
      });
    } catch (e) {
      return { status: 0, json: null, unreachable: true };
    }
    if (res.status >= 300 && res.status < 400) {
      const loc = res.headers.get('location');
      let next = null;
      try { next = loc ? new URL(loc, url) : null; } catch (e) { next = null; }
      // ONLY the strem.io Cinemeta family is followed (https, no credentials)
      if (!next || next.protocol !== 'https:' || next.username || next.password
        || !/(^|\.)strem\.io$/.test(next.hostname.toLowerCase())) {
        return { status: res.status, json: null, unreachable: true };
      }
      url = next;
      continue;
    }
    if (res.status === 404 || res.status === 410) return { status: res.status, json: null };
    if (!res.ok) return { status: res.status, json: null, unreachable: true };
    return { status: res.status, json: await res.json().catch(() => null) };
  }
  return { status: 0, json: null, unreachable: true };
}

/** Title (and optional season/episode) → metadata via Cinemeta search.
 *  v5.2: year-aware + ambiguity-surfacing (the v5.1 first-hit rule silently
 *  resolved "The Matrix" 1999 vs "The Matrix Resurrections" to whichever
 *  Cinemeta listed first). When `year` is given, a year-equal hit wins; when
 *  several DIFFERENT titles match and no year disambiguates them, the result
 *  carries `ambiguous: true` + the candidates so /api/resolve and the
 *  dashboard can surface the choice instead of guessing. */
async function cinemetaResolve(title, type, env, year) {
  const q = String(title || '').trim();
  if (q.length < 2) return null;
  const j = await cinemetaFetch(env, '/catalog/' + type + '/top/search=' + encodeURIComponent(q.slice(0, 120)) + '.json');
  const metas = j && Array.isArray(j.metas) ? j.metas : [];
  const hits = [];
  for (const m of metas) {
    const id = String(m.imdb_id || m.id || '');
    if (/^tt\d{4,10}$/.test(id)) {
      hits.push({ imdb: id, name: String(m.name || q), year: String(m.releaseInfo || m.year || '') });
    }
  }
  if (!hits.length) return null;
  const wantYear = String(year || '').trim();
  if (/^\d{4}$/.test(wantYear)) {
    const exact = hits.filter((h) => String(h.year).indexOf(wantYear) >= 0);
    if (exact.length) return { ...exact[0], yearRequested: wantYear, candidates: hits.slice(0, 5) };
  }
  const distinct = [...new Set(hits.slice(0, 5).map((h) => h.name))];
  if (distinct.length > 1) {
    return { ...hits[0], ambiguous: true, candidates: hits.slice(0, 5) };
  }
  return hits[0];
}

/** IMDb id → {imdb, name, year, runtime} via the Cinemeta meta detail endpoint.
 *  v5.2: `runtime` (minutes, 0 when unknown) feeds the timing-trust scoring.
 *  v5.3 (Owner Fix 4): an id Cinemeta does NOT know returns an UNKNOWN MARKER
 *  {imdb, name:'', unknown:true} — distinct from null (Cinemeta unreachable or
 *  an answer that is not a meta document), so the listing can return an honest
 *  empty answer for a nonexistent title without ever emptying real titles
 *  during a Cinemeta outage. The unknown signatures (live-proven): HTTP
 *  404/410, or a 200 whose meta object carries no name (tt9999990 /
 *  tt88888888 / tt7777777 answer `meta` with `name: null`; tt0000001/
 *  Carmencita answers a proper name). */
async function cinemetaMeta(type, imdb, env) {
  const r = await cinemetaMetaFetch(env, '/meta/' + type + '/' + encodeURIComponent(imdb) + '.json');
  if (r.unreachable) return null;                      // outage: degrade, never unknown
  if (r.status === 404 || r.status === 410) return { imdb, name: '', year: '', runtime: 0, unknown: true };
  const j = r.json;
  const m = j && j.meta ? j.meta : null;
  // v5.2.1: a missing meta is NOT a meta — the old stub {name: imdb} got
  // cached for 30 days and poisoned the title for every later search. An
  // answer that is not a meta document at all (an empty JSON, a search-shaped
  // answer) degrades to null — benign, never "unknown".
  if (!m) return null;
  const name = String(m.name || '').trim();
  if (!name || name === imdb) return { imdb, name: '', year: '', runtime: 0, unknown: true };
  const rtRaw = m.runtime || m.runtimeMinutes || (m.behaviorHints && m.behaviorHints.runtime) || '';
  let runtime = 0;
  { const mm = /(?:^|\D)(\d{1,3})\s*min/i.exec(String(rtRaw)); if (mm) runtime = Number(mm[1]); }
  if (!runtime) { const hh = /(\d)\s*h(?:ou?rs?)?\s*(?:(\d{1,2})\s*min)?/i.exec(String(rtRaw)); if (hh) runtime = Number(hh[1]) * 60 + Number(hh[2] || 0); }
  if (!runtime && typeof m.runtime === 'number') runtime = m.runtime;
  return { imdb, name, year: String(m.releaseInfo || m.year || ''), runtime };
}

/** v5.1: the 30-day KV-cached Cinemeta meta — the lazy /sub/v5 start has no
 *  title of its own, and the Lankan search boxes need one. A repeat poll costs
 *  ZERO subrequests for this leg. Best-effort: Cinemeta failure returns null
 *  and the search simply runs without the Lankan legs.
 *  v5.2: carries the runtime (timing-trust scoring) and a pre-v5.2 cached
 *  entry (no runtime field) is refreshed, not served.
 *  v5.3: an UNKNOWN marker {name:'', unknown:true, runtime:0} is cached too
 *  (24 h) — the id does not exist and every later request must know without
 *  burning another Cinemeta round-trip. A Cinemeta OUTAGE (null) is never
 *  cached. */
async function metaOf(env, type, imdb) {
  const key = 'meta:' + type + ':' + imdb;
  const cached = await kvGet(env, key).catch(() => null);
  if (cached) {
    try {
      const j = JSON.parse(cached);
      if (j && j.unknown && j.name === '' && j.runtime !== undefined) return j;
      if (j && j.name && j.runtime !== undefined) return j;
    } catch (e) { /* refetch */ }
  }
  try {
    const m = await cinemetaMeta(type, imdb, env);
    // v5.2.1: cache ONLY a real Cinemeta answer (never a failure stub) — a
    // Cinemeta outage must not poison the meta for 30 days.
    if (m && m.unknown) { await kvPut(env, key, JSON.stringify(m), 24 * 3600).catch(() => {}); return m; }
    if (m && m.name && m.name !== imdb) { await kvPut(env, key, JSON.stringify(m), META_TTL_S).catch(() => {}); return m; }
    return m && m.name ? m : null;
  } catch (e) { /* best-effort */ }
  return null;
}

// ─────────────────────────────────────────────────────────────────────────────
// AnantPlay parity helpers
// ─────────────────────────────────────────────────────────────────────────────

/** EXACT flattening rule of AnantPlay's showCues() (PlayerActivity.java:356-358):
 * every inner '\n' becomes a space, EXCEPT when the next line starts with '-' or '–'
 * (a second speaker). The Player sees this exact string in the subtitle TextView. */
function flattenLikeAnantPlay(text) {
  const s = String(text || '');
  let out = '';
  for (let i = 0; i < s.length; i++) {
    if (s[i] === '\n' && i + 1 < s.length && s[i + 1] !== '-' && s[i + 1] !== '\u2013') out += ' ';
    else out += s[i];
  }
  return out;
}

/** "00:00:01,000 --> 00:00:03,500" → {t0: 1000, t1: 3500} (ms) or null. Accepts the same
 * shapes AnantPlay's SubSync.java:26-48 accepts (',' or '.' fraction, 1-3 digits). */
function parseTsMs(tsLine) {
  const m = /(\d+):(\d{2}):(\d{2})[,.](\d{1,3})\s*-->\s*(\d+):(\d{2}):(\d{2})[,.](\d{1,3})/.exec(String(tsLine || ''));
  if (!m) return null;
  const ms = (h, mi, s, frac) => ((Number(h) * 60 + Number(mi)) * 60 + Number(s)) * 1000 + Number(String(frac).padEnd(3, '0'));
  return { t0: ms(m[1], m[2], m[3], m[4]), t1: ms(m[5], m[6], m[7], m[8]) };
}

/** Build the compact paired-cue payload for /api/paired/<jobId>.json. */
function buildPairedCues(enCues, siTexts) {
  const cues = [];
  for (let i = 0; i < enCues.length; i++) {
    const c = enCues[i];
    const t = parseTsMs(c.ts);
    const en = c.lines.join('\n');
    cues.push({
      i,
      t0: t ? t.t0 : 0,
      t1: t ? t.t1 : 0,
      en,
      enf: flattenLikeAnantPlay(en),
      si: siTexts ? (siTexts[i] || '') : '',
    });
  }
  return cues;
}

// ─────────────────────────────────────────────────────────────────────────────
// the provider-agnostic batch translator (v4)
// ─────────────────────────────────────────────────────────────────────────────

/** Translate one batch of cues with provider failover, splitting when the model's
 * output limit truncates the answer (LLM providers only; MT providers never need
 * this because their chunking respects the request caps). */
async function translateBatchRobust(env, items, cfg) {
  let lastErr = null;
  // v5.1: a truncation may arrive EITHER as the raw ProviderError rethrown by
  // the failover engine (err.truncated === true / 'truncated' in the message)
  // OR as the aggregated all-providers-failed error (err.errors[] carrying it).
  const isTruncation = (e) => !!(e && (e.truncated === true
    || /truncated/.test(String(e.message || ''))
    || (e.errors && e.errors.some((x) => /truncated/.test(String(x))))));
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const r = await translateWithFailover(env, items, (k) => kvGet(env, k), (k, v) => kvPut(env, k, v), cfg);
      // v5.2.1 answer-level validation: empty answers, leftover numbering
      // markers and pseudo-translation placeholders are PROVIDER FAILURES —
      // the failover chain runs instead of the artifact being published
      for (let i = 0; i < items.length; i++) {
        const t = r.texts && r.texts[i];
        const srcT = String(items[i].text || '');
        if (typeof t !== 'string' || (!t.replace(/\s/g, '') && srcT.replace(/\s/g, ''))) {
          throw new ProviderError(r.provider, 502, 'empty/missing answer for item ' + items[i].i);
        }
        if (/^\s*\d+\s*\|/.test(t)) {
          throw new ProviderError(r.provider, 502, 'unstripped numbering marker at item ' + items[i].i);
        }
        if (/^(\.{3,}|…+|\[?translat(e|ion)[^\]]*\]?)$/i.test(t.trim()) && srcT.length > 8) {
          throw new ProviderError(r.provider, 502, 'placeholder answer for item ' + items[i].i);
        }
      }
      return r;
    } catch (e) {
      lastErr = e;
      if (isTruncation(e)) break; // splitting beats retrying a truncation
    }
  }
  if (items.length >= SPLIT_MIN_CUES * 2) {
    const mid = Math.floor(items.length / 2);
    const a = await translateBatchRobust(env, items.slice(0, mid), cfg);
    const b = await translateBatchRobust(env, items.slice(mid), cfg);
    return {
      texts: a.texts.concat(b.texts),
      provider: a.provider + '+' + b.provider,
    };
  }
  // one last halving even below the comfortable split floor (v3 behaviour:
  // a 16–31-cue truncated batch still gets one chance to fit)
  if (isTruncation(lastErr) && items.length >= SPLIT_MIN_CUES) {
    const mid = Math.floor(items.length / 2);
    const a = await translateBatchRobust(env, items.slice(0, mid), cfg);
    const b = await translateBatchRobust(env, items.slice(mid), cfg);
    return {
      texts: a.texts.concat(b.texts),
      provider: a.provider + '+' + b.provider,
    };
  }
  throw lastErr || new Error('translation failed');
}

/** Deterministic batch boundaries from the cue count alone → 3–4 batches, so a
 * resumed run splits identically and per-batch progress flags stay valid. */
function makeBatches(cueCount) {
  if (cueCount <= 0) return [];
  if (cueCount < MIN_BATCHES * SPLIT_MIN_CUES) return [Array.from({ length: cueCount }, (_, i) => i)];
  const n = Math.max(MIN_BATCHES, Math.min(MAX_BATCHES, Math.ceil(cueCount / TARGET_CUES_PER_BATCH)));
  const per = Math.ceil(cueCount / n);
  const batches = [];
  for (let s = 0; s < cueCount; s += per) {
    const end = Math.min(cueCount, s + per);
    const idx = [];
    for (let i = s; i < end; i++) idx.push(i);
    batches.push(idx);
  }
  return batches;
}

/** Small promise pool — keeps CONCURRENCY batches in flight (RPM-safe pacing). */
async function runPool(items, n, fn) {
  let next = 0;
  const workers = Array.from({ length: Math.max(1, Math.min(n, items.length)) }, async () => {
    for (;;) {
      const i = next++;
      if (i >= items.length) return;
      await fn(items[i], i);
    }
  });
  await Promise.all(workers);
}

// ─────────────────────────────────────────────────────────────────────────────
// the orchestrator
// ─────────────────────────────────────────────────────────────────────────────

function clampInt(v, lo, hi) {
  const n = Math.floor(Number(v) || 0);
  return Math.max(lo, Math.min(hi, n));
}

function pickHumanSub(results, lang) {
  const same = results.filter((r) => r.lang === lang);
  return same.length ? same[0] : null; // openSubsSearch already sorts by downloads
}

/** Publish a finished job's artifacts (the shared tail of every done path). */
async function publishDoneJob(env, jobId, siText, siToken, enText, enToken, extra) {
  // v5.2.1: force — a corrected artifact MUST replace an older blob under the
  // same generation token (publishSrt's default keeps the first blob, which
  // silently dropped corrections).
  await publishSrt(env, siText, { token: siToken, permanent: true, force: true });
  if (enToken && enText) await publishSrt(env, enText, { token: enToken, permanent: true, force: true });
  await kvPut(env, 'subjob:' + siToken, jobId, ARTIFACT_MAP_TTL_S);
  if (enToken) await kvPut(env, 'subjob:' + enToken, jobId, ARTIFACT_MAP_TTL_S);
  const job = { id: jobId, status: 'done', siToken, enToken: enToken || null, updatedAt: Date.now(), ...extra };
  await putJob(env, job);
  return job;
}

/** v5.1: does a fetched subtitle actually carry its LABELLED language's script?
 * LIVE-PROVEN necessary (Phase 3 live lab): TheSubtitleDB's "si" file for
 * tt0468569 (The Dark Knight, id 7227064) is PURE ENGLISH — upstreams DO
 * mislabel. ≥60% of meaningful lines must carry the target script, exactly
 * like the translation validator. */
function carriesScriptOfLang(text, lang) {
  const scriptRe = scriptReOf(lang);
  if (!scriptRe) return true; // unknown script — nothing to verify against
  let meaningful = 0, ok = 0;
  for (const c of parseSrtCues(text)) {
    for (const ln of c.lines) {
      const s = String(ln).replace(/[-–#\s.,!?'"…:;]/g, '');
      if (s.length >= 2) { meaningful++; if (scriptRe.test(ln)) ok++; }
    }
  }
  return meaningful === 0 || ok / meaningful >= 0.6;
}

/**
 * The one call behind GET /subtitles/:type/:id.json.
 * Returns {job} (done | translating | error), or {needsKey} / {notFound, hints}.
 * `started` is the background promise when a new translation run was kicked off —
 * the route passes it to ctx.waitUntil().
 */
async function ensureSubtitleJob(env, ctx, params) {
  const type = params.type === 'series' ? 'series' : 'movie';
  const imdb = /^tt\d{4,10}$/.test(params.imdb || '') ? params.imdb : null;
  if (!imdb) return { badRequest: 'id must be an IMDb id like tt34890576 (use /api/resolve?title=… first)' };
  const season = type === 'series' ? clampInt(params.season, 0, 999) : 0;
  const episode = type === 'series' ? clampInt(params.episode, 0, 9999) : 0;
  // v5.2.1 WRONG-EPISODE GUARD: a series request needs a COMPLETE episode
  // identity (S<n>E<m>, specials at S0E<m>). <s>:0 / 0:0 are season-level or
  // whole-series shapes — there is no episode to prove, so serving any human
  // row or translating any base would risk a wrong-episode file. Fail honestly.
  if (type === 'series' && !(episode > 0)) {
    return {
      notFound: true, errorCode: 'incomplete-identity',
      error: 'series requests need a complete season+episode identity (tt1234567:1:2 or the id segment tt1234567:1:2) — season-level (:1:0) and whole-series (:0:0) requests are refused rather than served a possible wrong-episode file',
    };
  }
  // v4.1: the target language (si default — v4 callers unchanged) + register override
  const lang = isKnownLang(params.lang) ? String(params.lang) : DEFAULT_LANG;
  const register = params.register === 'spoken' || params.register === 'formal' ? params.register : 'auto';
  const jobId = langJobIdOf(type, imdb, season, episode, lang);
  const now = Date.now();
  const langInfo = langOf(lang);

  // 1. cached job?  (v5.2.1: staleness now covers EVERY status — a pre-bump
  //    done/translating job is invalidated and re-run, never served/resumed)
  const existing = await getJob(env, jobId);
  if (existing && !params.fresh && !jobIsStale(existing, now)) {
    if (existing.status === 'done') return { job: existing };
    if (existing.status === 'translating') {
      // SINGLE-FLIGHT: only the lock holder runs; a second poll just reads state.
      const locked = await acquireLock(env, jobId);
      if (!locked) return { job: existing };
      if (now - (existing.updatedAt || 0) > STALLED_MS) {
        const p = resumeTranslationJob(env, jobId).finally(() => releaseLock(env, jobId)).catch(() => {});
        return { job: existing, started: p };
      }
      await releaseLock(env, jobId);
      return { job: existing };
    }
    // v5.1 AUTO-HEAL: a stored error job is only authoritative while it is
    // FRESH (no-source 15 min / other failures 60 s) AND schemaVer >= 52 —
    // the poisoned pre-5.1 no-source entries (no TTL, no schemaVer) are
    // retried immediately instead of answering 404 forever.
    if (existing.status === 'error') {
      return { job: existing };
    }
  }

  // 2. v5.1 UNIFIED FLEET — ONE combined search for [target, English]:
  //    the target language bucket feeds the human-first path, the English
  //    bucket is the primary pivot — BOTH from a single KV-cached fleet pass
  //    (v5.0 fired a separate 9-source search for EVERY pivot language and
  //    blew Cloudflare's 50-subrequest cap — Phase 1's root cause of the lie).
  const extraHosts = env && env.ALLOWED_SUB_HOSTS ? String(env.ALLOWED_SUB_HOSTS).split(',') : [];
  // v5.1: the Lankan search boxes need a title + year — resolve once via
  // Cinemeta (KV-cached 30 days) when the caller passed none, so the lazy
  // /sub/v5 start searches the same Lankan hits the listing found.
  // v5.2: the runtime rides along (timing-trust scoring) — the listing path
  // resolves the SAME meta, so listing and job paths now agree on title AND
  // year AND runtime.
  let titleHint = String(params.title || '').slice(0, 200);
  let yearHint = String(params.year || '').slice(0, 4);
  let runtimeMin = 0;
  {
    const meta = await metaOf(env, type, imdb);
    if (meta) {
      if (!titleHint) titleHint = String(meta.name || '').slice(0, 200);
      if (!yearHint) yearHint = String(meta.year || '').slice(0, 4);
      runtimeMin = Number(meta.runtime) || 0;
    }
  }
  const wantOs = langInfo.osCode === 'eng' ? ['eng'] : [langInfo.osCode, 'eng'];
  const fleet = await searchHumanSubsCached(env, {
    type, imdb, season, episode, title: titleHint, year: yearHint,
    wantOsCodes: wantOs,
    subdlKey: String(params.subdlKey || '').trim(),
    subsourceKey: String(params.subsourceKey || '').trim(),
    fresh: !!params.fresh,
  });
  // v5.2 EPISODE RULE (the wrong-episode fix, identical to the listing's): for
  // an episode request the human path accepts ONLY episode-proven candidates;
  // episode-unproven Sinhala files are skipped in favour of the episode-exact
  // English translation below.
  const isEpisodeReq = type === 'series' && episode > 0; // v5.2.1: specials (S0E<n>) included
  const humanCandidates = (fleet.byLang[langInfo.osCode] || [])
    .filter((c) => !(isEpisodeReq && c.episodeGate !== 'exact'))
    .slice(0, 4);

  const subKey = String(params.subsourceKey || (env && env.SUBSOURCE_API_KEY) || '').trim();
  for (const cand of humanCandidates) {
    try {
      const siText = await fetchUpstreamSub(cand.url, {
        extraHosts, season, episode,
        authParams: authParamsFor(cand.provider, cand.url, subKey),
      });
      const cues = parseSrtCues(siText);
      if (cues.length < MIN_CUES) continue; // a stub file — try the next provider
      // v5.1: upstream mislabel guard — a "Sinhala" file that is really
      // English (LIVE-PROVEN on tt0468569) must never be published as Sinhala
      if (!carriesScriptOfLang(siText, lang)) {
        recordEvent('source', cand.provider, 'mislabel', null, 0,
          'file labeled ' + langInfo.osCode + ' fails the script check — skipped, next candidate');
        continue;
      }
      // v5.2: timing-trust validation — a truncated / wrong-cut / forced-only
      // file must not be published. v5.2.1: NOT EVEN AS THE LAST CANDIDATE —
      // an honest absence beats a wrong-cut file (Muse fix).
      const tStats = cueStats(cues);
      const plaus = timingPlausibility(tStats, runtimeMin * 60000);
      if (!plaus.ok) {
        recordEvent('source', cand.provider, 'timing-reject', null, 0,
          'implausible timing for a ' + (runtimeMin || '?') + '-min runtime: ' + plaus.reasons[0]);
        continue; // never publish an implausible file
      }
      // v5.2 SAFE ALIGNMENT: when a TRUSTED English reference for the SAME
      // identity/episode exists and the subrequest budget allows it, estimate
      // a constant-offset / fps-drift correction and apply it ONLY when the
      // confidence gates pass (timing.js refuses low-confidence guesses —
      // the file is then served unshifted, never made worse).
      // v5.2.1: the reference must carry episode-exact evidence (episode
      // requests), must not be ai, and must itself pass timing plausibility —
      // a wrong-episode/wrong-cut reference must NEVER drag a correct file.
      let alignment = null;
      let siTextOut = siText;
      let outCues = cues;
      const engRefs = (fleet.byLang.eng || [])
        .filter((r) => r && r.url && r.url !== cand.url && !r.ai && !(isEpisodeReq && r.episodeGate !== 'exact'));
      if (engRefs.length && budgetSnapshot().used <= 22) {
        try {
          const refText = await fetchUpstreamSub(engRefs[0].url, {
            extraHosts, season, episode,
            authParams: authParamsFor(engRefs[0].provider, engRefs[0].url, subKey),
          });
          const refCues = parseSrtCues(refText);
          const refPlaus = timingPlausibility(cueStats(refCues), runtimeMin * 60000);
          if (!refPlaus.ok) {
            recordEvent('timing', jobId, 'refused', null, 0,
              'alignment reference implausible (' + refPlaus.reasons[0] + ') — serving unshifted');
          } else {
            alignment = estimateTimingCorrection(cues, refCues);
            recordEvent('timing', jobId, alignment.applied ? 'applied' : 'refused', null, 0,
              alignment.method + ' ' + alignment.reason);
            if (alignment.applied) {
              const corrected = applyTimingCorrection(cues, alignment);
              if (cueOrderValid(corrected)) {
                outCues = corrected;
                siTextOut = reassembleSrt(outCues);
              } else {
                alignment = { ...alignment, applied: false, reason: 'refused: correction would collapse/reorder cues — serving unshifted' };
                recordEvent('timing', jobId, 'refused', null, 0, alignment.reason);
              }
            }
          }
        } catch (e) {
          recordEvent('timing', jobId, 'error', null, 0, 'reference fetch failed — serving unshifted');
        }
      }
      // v5.2.1: the artifact token carries the job generation — corrected
      // content under a different configuration lands under a NEW URL
      const gen = await jobGenOf(register, '-', cand.provider);
      const siToken = await deterministicToken('si', jobId, gen);
      await publishSrt(env, siTextOut, { token: siToken, permanent: true, force: true });
      await kvPut(env, 'subjob:' + siToken, jobId, ARTIFACT_MAP_TTL_S);
      const job = {
        id: jobId, type, imdb, season, episode, status: 'done', source: 'human',
        provider: cand.provider, release: cand.release || '', cues: outCues.length,
        siToken, enToken: null, model: null, createdAt: now, gen,
        lang, quality: cand.ai ? 'ai-transcribed' : 'human', polishStatus: 'off',
        ai: !!cand.ai,
        // v5.2 diagnostics: identity evidence + timing decision + stats
        identity: cand.identity || null, episodeGate: cand.episodeGate || null,
        timing: {
          firstCueMs: tStats.firstMs, lastCueMs: tStats.lastMs, cues: tStats.count,
          densityPerMin: tStats.densityPerMin, plausible: plaus.ok,
          alignment: alignment ? {
            applied: alignment.applied, offsetMs: alignment.offsetMs, rate: alignment.rate,
            confidence: alignment.confidence, support: alignment.support, reason: alignment.reason,
          } : null,
        },
      };
      await putJob(env, job);
      await kvPut(env, 'paired:' + jobId, JSON.stringify({
        jobId, status: 'done', source: 'human', cues: buildPairedCues(outCues, null),
      }), ARTIFACT_MAP_TTL_S);
      return { job };
    } catch (e) { /* try the next provider */ }
  }

  // 3. no human file in the target language → v5.1 MULTI-LANGUAGE PIVOT on a
  //    STRICT subrequest diet: English comes from the combined search above
  //    (ZERO extra requests); the non-English pivots (hi, the other Lankan
  //    language, es, fr, ko, ja) probe ONLY the fast global APIs —
  //    TheSubtitleDB + the Stremio addon, 2 subrequests each — NEVER the 4
  //    Lankan WP sites and NEVER the key-gated SubDL/Subsource. Total search
  //    cost of a cold full pivot: 1 combined pass + ≤6 fast probes.
  //    v5.2.1: pivot bases are EPISODE-GATED (episode requests accept only
  //    episode-proven bases — a wrong-episode base is never translated), the
  //    base file's language is verified before use, implausible bases never
  //    win even as last candidate, and the English-reference consensus uses
  //    the REAL two-profile production shape (timing.js consensusBaseChoice).
  const pivots = pivotCandidatesFor(lang);   // si → [en, hi, ta, es, fr, ko, ja]; ta → [en, hi, si, …]
  const chain = chainOf(env, lang);
  let chosen = null, sourceText = null, sourceLang = 'en', lastErr = null;
  let searchFailures = [];                    // search legs that errored (infra)
  let hadAnyHit = humanCandidates.length > 0; // any subtitle hit anywhere
  let timingNote = null;                      // v5.2: the consensus/outlier decision (job diagnostics)
  for (const srcLang of pivots) {
    const os = langOf(srcLang).osCode;
    // English (and the target itself, for the non-en target case) ride the
    // combined search — zero extra subrequests
    const srcFleet = wantOs.indexOf(os) >= 0
      ? fleet
      : await searchHumanSubsCached(env, {
        type, imdb, season, episode, title: '', wantOsCodes: [os],
        fastOnly: true, // tsdb + stremio ONLY — the 50-subrequest budget guard
        fresh: !!params.fresh,
      });
    if (srcFleet && Array.isArray(srcFleet.failed)) searchFailures = searchFailures.concat(srcFleet.failed);
    const hits = (srcFleet.byLang[os] || [])
      .filter((h) => h && !h.forced && !(isEpisodeReq && h.episodeGate !== 'exact'))
      .slice(0, 4);
    if (hits.length) hadAnyHit = true;
    for (const hit of hits) {
      try {
        const text = await fetchUpstreamSub(hit.url, {
          extraHosts, season, episode,
          authParams: authParamsFor(hit.provider, hit.url, subKey),
        });
        const cues = parseSrtCues(text);
        if (cues.length < MIN_CUES) continue; // stub — next candidate
        // v5.2.1: the pivot SOURCE language must actually be the language we
        // will tell the MT chain it is — a mislabeled base is never used
        if (!carriesScriptOfLang(text, srcLang)) {
          recordEvent('source', hit.provider, 'pivot-mislabel', null, 0,
            'base labeled ' + os + ' fails the ' + srcLang + ' script check — skipped');
          continue;
        }
        // v5.2: timing plausibility of the translation base (a truncated or
        // forced-only base would produce a truncated translation)
        const plaus = timingPlausibility(cueStats(cues), runtimeMin * 60000);
        if (!plaus.ok) {
          recordEvent('source', hit.provider, 'timing-reject', null, 0,
            'translation base implausible: ' + plaus.reasons[0]);
          continue; // v5.2.1: never translate an implausible base
        }
        // v5.2.1: reference timing consensus in the PRODUCTION shape (exactly
        // two profiles): a pure two-profile medoid can never reject the
        // primary, so the decision uses the plausibility tiebreak
        // (timing.js consensusBaseChoice) instead of the n≥3 medoid fiction.
        if (os === 'eng' && hits.length >= 2 && hits.indexOf(hit) === 0 && budgetSnapshot().used <= 20) {
          try {
            const refText = await fetchUpstreamSub(hits[1].url, {
              extraHosts, season, episode,
              authParams: authParamsFor(hits[1].provider, hits[1].url, subKey),
            });
            const refCues = parseSrtCues(refText);
            const decision = consensusBaseChoice(cues, refCues, runtimeMin * 60000);
            timingNote = { consensus: decision.reason, switched: !decision.usePrimary };
            if (!decision.usePrimary) {
              recordEvent('timing', jobId, 'consensus-outlier', null, 0,
                'primary English base rejected by two-profile consensus — switching to the reference file');
              chosen = hits[1];
              sourceText = refText;
              sourceLang = srcLang;
              break;
            }
          } catch (e) { /* consensus is best-effort — keep the primary */ }
        }
        chosen = hit;
        sourceText = text;
        sourceLang = srcLang;
        break;
      } catch (e) { lastErr = e; }
    }
    if (chosen) break;
  }
  const hints = [];
  if (titleHint) hints.push({ provider: 'piratelk', url: 'https://piratelk.com/?s=' + encodeURIComponent(titleHint) });
  hints.push({ provider: 'opensubtitles', url: 'https://rest.opensubtitles.org/search/imdbid-' + imdb.replace(/^tt/, '') + '/sublanguageid-sin' });
  if (!chosen) {
    // v5.1 HONEST CLASSIFICATION (the end of the "no-source" lie):
    //   · download-failed — hits WERE found (or a search leg errored: blocked
    //     host, HTTP 4xx/5xx, timeout, subrequest cap) but no file could be
    //     fetched and validated → preserve the exact scrubbed last error;
    //   · no-source — ONLY when every search returned cleanly, nothing was
    //     found anywhere, AND lastErr == null. Never a download/infra failure.
    const failedAny = searchFailures.length > 0 || fleet.failed && fleet.failed.length > 0;
    if (lastErr || failedAny || hadAnyHit) {
      const why = lastErr
        ? String(lastErr && lastErr.message ? lastErr.message : lastErr).slice(0, 160)
        : (searchFailures[0] || (fleet.failed && fleet.failed[0]) || 'every candidate download failed').slice(0, 160);
      const error = 'subtitle ' + (hadAnyHit ? 'sources found but every download failed' : 'search failed')
        + ' — last error: ' + why;
      return { notFound: true, errorCode: 'download-failed', error, hints };
    }
    const error = 'no subtitle source found in any language (' + pivots.map((l) => langOf(l).english).join(', ') + ')';
    return { notFound: true, errorCode: 'no-source', error, hints };
  }
  if (!chain.length) {
    return { needsKey: 'No human subtitle exists for this title in ' + langInfo.english + ' yet, and no translation provider is configured. Set ONE of: wrangler secret put AZURE_TRANSLATOR_KEY (2M chars/month free), wrangler secret put GOOGLE_V3_KEY (500K chars/month free), wrangler secret put GEMINI_API_KEY, add the [ai] binding (Workers AI) — or rely on the keyless google_gtx fallback (already active).' };
  }

  // the source .srt is fetched exactly once; entext:<jobId> holds it for the
  // resumable translation run (a resumed run never refetches or re-bills)
  const enText = sourceText;
  const enCues = parseSrtCues(enText);
  if (enCues.length < MIN_CUES || enCues.length > MAX_CUES) {
    return { notFound: true, error: 'source subtitle file unusable (' + enCues.length + ' cues)' };
  }
  // v5.2.1: tokens carry the job generation (register | pivot source | source
  // provider | chain) — a corrected run under a different configuration
  // publishes under a NEW URL. A continued run (same translating job) keeps
  // its own tokens.
  // v5.2.1: ONLY a current-schema, non-fresh translating run continues; a
  // stale pre-bump translating job starts CLEAN (never resumes old batches)
  const resumed = existing && existing.status === 'translating' && !params.fresh && !jobIsStale(existing, now);
  const gen = resumed && existing.gen ? existing.gen : await jobGenOf(register, sourceLang, chosen.provider, chain.join('+'));
  const siToken = resumed && existing.siToken ? existing.siToken : await deterministicToken('si', jobId, gen);
  const enToken = resumed && existing.enToken ? existing.enToken : await deterministicToken('en', jobId, gen);
  await publishSrt(env, enText, { token: enToken, permanent: true, force: true });
  await kvPut(env, 'entext:' + jobId, enText, INTERMEDIATE_TTL_S);
  await kvPut(env, 'subjob:' + siToken, jobId, ARTIFACT_MAP_TTL_S); // /sub/<siToken>.srt → 202 progress
  await kvPut(env, 'subjob:' + enToken, jobId, ARTIFACT_MAP_TTL_S); // /sub/<enToken>.srt → 200 now, always valid

  const batches = makeBatches(enCues.length);
  const job = resumed
    ? existing
    : {
        id: jobId, type, imdb, season, episode, status: 'translating', source: 'ai',
        provider: chain[0], chain: chain.slice(), release: chosen.release || '', cues: enCues.length,
        siToken, enToken, done: 0, total: batches.length, providers: [],
        batchDone: batches.map(() => false), startedAt: now, createdAt: now, error: null,
        // v4.1 two-stage + multi-language state; v5: the pivot source language
        lang, register, sourceLang, quality: 'base-nmt', polishStatus: 'pending',
        // v5.2 diagnostics: the pivot decision trail (visible in the troubleshoot log)
        identity: chosen.identity || 'imdb-exact', episodeGate: chosen.episodeGate || null,
        pivotAi: !!chosen.ai, sourceTiming: timingNote,
        gen,
      };
  // v5.3.1 CONSECUTIVE-FAILURE CARRY-FORWARD: a re-run after a STALE error
  // builds a clean job (status/error reset by design) — but the failCount
  // must survive it, or every retry looks like a "first failure" and the
  // no-translation escalation can never fire (live-proven: the preview gate
  // re-ran all 16 titles yet every one stayed at provider-failed).
  if (!resumed && existing && existing.status === 'error' && Number(existing.failCount) > 0) {
    job.failCount = Number(existing.failCount);
  }
  job.lang = lang;
  job.register = register;
  job.sourceLang = sourceLang;   // v5 pivot: en | hi | ta/si | es | fr | ko | ja
  if (job.status !== 'done') { job.quality = job.quality || 'base-nmt'; job.polishStatus = job.polishStatus || 'pending'; }
  if (timingNote) job.sourceTiming = timingNote;
  if (!resumed) {
    job.done = 0;
    job.total = batches.length;
    job.batchDone = batches.map(() => false);
    job.startedAt = now;
    job.error = null;
    await kvPut(env, 'sidone:' + jobId, JSON.stringify(new Array(enCues.length).fill('')), INTERMEDIATE_TTL_S);
  }
  job.status = 'translating';
  await putJob(env, job);
  // single-flight: if another runner is already on it, just report progress
  const locked = await acquireLock(env, jobId);
  if (!locked) return { job };
  const started = resumeTranslationJob(env, jobId).finally(() => releaseLock(env, jobId)).catch(() => {});
  return { job, started };
}

/** v5.2: how many multi-line source cues lost lines in the translation. */
function joinedOf(enCues, reSi) {
  let joined = 0;
  for (let i = 0; i < enCues.length && i < reSi.length; i++) {
    if (enCues[i].lines.length > 1 && reSi[i].lines.length < enCues[i].lines.length) joined++;
  }
  return joined;
}

/** Translate every unfinished batch through the failover chain, then validate +
 * publish the finished pair. Idempotent: safe to call again after a stall —
 * finished batches are skipped (a resumed run never re-bills finished work).
 * The lock holder heartbeats while running so polls never double-spawn it. */
/**
 * v5.2.1 shared translation validator — the RESUME path, the POLISH path and
 * the direct path all use the SAME acceptance rules (Muse translation-
 * integrity fix):
 *   · ZERO line-loss tolerance: every line of every multi-line source cue must
 *     survive (the v5.2 `joined < 6` blind spot let real drops through);
 *   · per-cue English-leak detection: a cue that is fully or largely Latin
 *     while the target script carries no text is a partial translation;
 *   · tail-cue untranslated check (the old :slice(-3) blind spot);
 *   · zeroed/renumbered-cue refusal.
 * Returns { ok, reasons[] }.
 */
function validateTranslations(enCues, outCues, lang) {
  const reasons = [];
  const probeCues = outCues.map((c) => ({ ts: c.ts, lines: c.lines.map((l) => unwrapNumbered(l)) }));
  let joined = 0, leaked = 0;
  const wordyEn = /[A-Za-z]{2,}[^A-Za-z]*\s+[A-Za-z]{2,}|\b(the|and|you|that|this|with|have|will|what|for|not|but|they|his|her|she|are|was|were|did|from|your|just|know|about|like|then|when|now|here|there|been|said|each|which|their|would|could|should)\b/i;
  const reTarget = scriptReOf(lang);
  // v5.2.1 (real-device false positive): an SFX / CC / music cue is passed
  // through VERBATIM on purpose — `[GUNS COCKING]`, `♪ music ♪`, `(SIGHS)`,
  // `[DOOR SLAMS]`. Those carry no dialogue to translate, so they must never
  // count as "English leaking"; doing so rejected a perfectly good Sinhala
  // translation and showed the owner "subtitles failed". Cue-level punctuation
  // and sound tags only — any real Latin word disqualifies the exemption.
  const nonDialogue = /^[\s\-–—~♪♫*#_.·…!?()[\]{}<>:;"'`|\/\\]*$|^\s*[[♪♫(（*#][^\p{L}]*[\]♪♫)）*#]?\s*$/u;
  const isNonDialogueCue = (t) => {
    const s = String(t || '').trim();
    if (!s) return true;
    // bracketed / parenthesised / music-noted spans with no sentence structure
    if (/^[\[(（][^\])）]*[\])）]$/.test(s) && !/[.!?]\s*\S/.test(s)) return true;
    if (/^[♪♫]/.test(s) || /[♪♫]$/.test(s)) return true;
    if (nonDialogue.test(s)) return true;
    // an all-caps tag such as [GUNS COCKING] or "GUNS COCKING" in brackets only
    return /^[\[(][A-Z0-9 '\-–—:!?,.&/]+[\])]$/.test(s);
  };
  for (let i = 0; i < enCues.length; i++) {
    const src = enCues[i], out = probeCues[i];
    if (!out) { joined += src.lines.length; continue; }
    const srcLines = src.lines.length, outLines = out.lines.length;
    if (srcLines > outLines) joined += srcLines - outLines;
    const outText = out.lines.join(' ');
    const enScore = (outText.match(/[A-Za-z]/g) || []).length;
    const allScore = (outText.match(/\p{L}/gu) || []).length + 1;
    const targetCarries = reTarget ? reTarget.test(outText) : true;
    if (outText.length > 0 && (enScore / allScore) > 0.7 && wordyEn.test(outText) && !targetCarries && !isNonDialogueCue(outText)) leaked++;
  }
  if (joined > 0) reasons.push(joined + ' source line(s) missing in the translation');
  if (leaked > 0) reasons.push(leaked + ' cue(s) look untranslated/English-leaking');
  if (enCues.length >= 4) {
    const last = probeCues[probeCues.length - 1];
    const tailText = last ? last.lines.join(' ') : '';
    if (last && wordyEn.test(tailText)) {
      const targetHas = reTarget ? reTarget.test(tailText) : true;
      if (!targetHas) reasons.push('tail cue untranslated — likely an incomplete translation');
    }
  }
  if (probeCues.some((c) => c && c.ts === '00:00:00,000 --> 00:00:00,000')) {
    reasons.push('zeroed/renumbered cue timestamps in the translation');
  }
  return { ok: reasons.length === 0, reasons };
}

/**
 * v5.2.1 (Muse G): fetch-time credential injection for key-gated providers.
 * Row URLs are keyless; the secret attaches to the outgoing request only.
 */
function authParamsFor(provider, url, key) {
  const k = String(key || '').trim();
  if (!k) return undefined;
  try {
    const host = new URL(String(url)).hostname;
    if (provider === 'subsource' || host === 'api.subsource.net') return { api_key: k };
    if (provider === 'subdl' || host === 'api.subdl.com' || /(^|\.)subdl\.com$/.test(host)) return undefined; // subdl uses the header key
  } catch (e) { /* not a URL — fetchUpstreamSub will reject it */ }
  return undefined;
}

/** v5.2.1: a timing correction must never collapse or reorder cues. */
function cueOrderValid(cues) {
  let prevStart = -1, prevEnd = -1;
  for (const c of cues) {
    const parts = String(c.ts).split('-->');
    const a = tsMsOf((parts[0] || '').trim());
    const b = tsMsOf((parts[1] || '').trim());
    if (a === null || b === null) return false;
    if (b <= a) return false;        // zero/negative duration
    if (a < prevStart) return false; // reordered
    if (a < prevEnd - 1) return false; // overlapping earlier cue
    prevStart = a; prevEnd = b;
  }
  return true;
}

async function resumeTranslationJob(env, jobId) {
  const job = await getJob(env, jobId);
  if (!job || job.status !== 'translating') return;
  // v5.2.1: a STALE translating job (pre-bump schema) must never resume its
  // half-finished run — the caller re-runs it fresh instead.
  if (jobIsStale(job)) return;
  const enText = await kvGet(env, 'entext:' + jobId);
  if (!enText) {
    job.status = 'error';
    job.errorCode = 'download-failed';
    job.error = 'cached source subtitle vanished (re-request with ?fresh=1) — without SUBS_KV bound, jobs do not survive isolate restarts';
    await putJob(env, job);
    return;
  }
  const enCues = parseSrtCues(enText);
  const batches = makeBatches(enCues.length); // deterministic → same boundaries as the job record
  let siTexts = [];
  try {
    siTexts = JSON.parse((await kvGet(env, 'sidone:' + jobId)) || '[]');
  } catch (e) { siTexts = []; }
  if (!Array.isArray(siTexts) || siTexts.length !== enCues.length) {
    siTexts = new Array(enCues.length).fill('');
  }
  if (!Array.isArray(job.batchDone) || job.batchDone.length !== batches.length) {
    job.batchDone = batches.map(() => false);
  }
  const heartbeat = setInterval(() => heartbeatLock(env, jobId), 30000);

  try {
    await runPool(batches.map((_, b) => b).filter((b) => !job.batchDone[b]), CONCURRENCY, async (b) => {
      const idxs = batches[b];
      const items = idxs.map((i) => ({ i, text: enCues[i].lines.join('\n') }));
      const r = await translateBatchRobust(env, items, { model: job.model, targetLang: job.lang || DEFAULT_LANG, sourceLang: job.sourceLang || 'en' });
      for (let k = 0; k < idxs.length; k++) siTexts[idxs[k]] = r.texts[k];
      job.batchDone[b] = true;
      job.done = job.batchDone.filter(Boolean).length;
      if (job.providers && job.providers.indexOf(r.provider) < 0) job.providers.push(r.provider);
      job.provider = r.provider;
      await putJob(env, job);
      await kvPut(env, 'sidone:' + jobId, JSON.stringify(siTexts), INTERMEDIATE_TTL_S);
    });

    // ── v5.2 TRANSLATION-INTEGRITY VALIDATOR ──────────────────────────────────
    // The v5.1 rule "siTexts[i] || c.lines.join('\n')" silently shipped the
    // ENGLISH source line inside the Sinhala file whenever a provider answer
    // was empty. v5.2 NEVER substitutes English: empty/leaked cues are retried
    // once through the failover chain, and if they are still bad the job fails
    // HONESTLY (provider-failed) instead of publishing a corrupted file.
    const lang = job.lang || DEFAULT_LANG;
    const langInfo = langOf(lang);
    // v5.3.1 LINE-AWARE passthrough: the providers decide PER LINE what to
    // send (their PASSTHROUGH_RE never sends ♪ / [SFX] / (directions) lines),
    // so a cue whose lines are ALL passthrough — e.g. "(sighs)\n[door closes]"
    // — comes back byte-identical BY CONSTRUCTION. The old single-line regex
    // ran against the JOINED text, missed multi-line SFX cues, flagged them as
    // English echoes, retried them into the same answer and honestly-refused
    // the whole job (live-proven in the v5.3.1 preview gate: provider-failed
    // dead first entries on dialogue-heavy titles). One cue = every line
    // passthrough, exactly matching the provider contract.
    const isPassthrough = (t) => String(t || '').split('\n').every(
      (ln) => /^(\s*|♪.*|\[.*\]|\(.*\))$/.test(ln));
    const badIdx = [];
    for (let i = 0; i < enCues.length; i++) {
      const src = enCues[i].lines.join('\n');
      const out = String(siTexts[i] || '');
      if (isPassthrough(src)) continue;             // ♪ / [SFX] / (directions) pass through
      if (!out.trim()) { badIdx.push(i); continue; } // EMPTY translation of a real cue
      if (out.trim() === src.trim()) { badIdx.push(i); continue; } // untranslated English echo
    }
    if (badIdx.length) {
      // one targeted retry of exactly the affected cues through the failover chain
      recordEvent('provider', job.provider || 'chain', 'integrity-retry', null, 0,
        badIdx.length + ' empty/leaked cues — retrying once through the failover chain');
      try {
        const retryItems = badIdx.map((i) => ({ i, text: enCues[i].lines.join('\n') }));
        const rr = await translateBatchRobust(env, retryItems, { model: job.model, targetLang: lang, sourceLang: job.sourceLang || 'en' });
        for (let k = 0; k < badIdx.length; k++) siTexts[badIdx[k]] = rr.texts[k];
      } catch (re) { /* the second pass below decides honestly */ }
      const stillBad = badIdx.filter((i) => {
        const src = enCues[i].lines.join('\n');
        const out = String(siTexts[i] || '');
        return !out.trim() || (!isPassthrough(src) && out.trim() === src.trim());
      });
      if (stillBad.length) {
        // carry the first refused cue sources (evidence for the gate
        // annotations — WHY this file can never pass, beyond the count)
        const sample = stillBad.slice(0, 3).map((i) =>
          JSON.stringify(String(enCues[i].lines.join(' / ')).slice(0, 60))).join(', ');
        throw new Error('validator: ' + stillBad.length + ' cues came back empty or untranslated (English leakage) after a retry — refusing to publish a corrupted file [first bad cue: ' + sample + ']');
      }
    }
    // duplicate-loop detector: an LLM repeating ONE answer across many cues
    // (a classic failure) even though the total count matches
    {
      let run = 1, maxRun = 1, runText = '';
      for (let i = 1; i < siTexts.length; i++) {
        const a = String(siTexts[i] || '').trim(), b = String(siTexts[i - 1] || '').trim();
        if (a && a === b && !isPassthrough(a)) { run++; if (run > maxRun) { maxRun = run; runText = a.slice(0, 40); } }
        else run = 1;
      }
      if (maxRun >= 6) {
        throw new Error('validator: the provider repeated "' + runText + '" across ' + maxRun + ' consecutive cues (duplicate loop)');
      }
    }

    // ── final validator: cue count identical + every timestamp byte-identical ──
    const siCues = enCues.map((c, i) => ({ ts: c.ts, lines: String(siTexts[i] || '').split('\n') }));
    const siSrt = reassembleSrt(siCues);
    const reEn = parseSrtCues(enText);
    const reSi = parseSrtCues(siSrt);
    if (reSi.length !== reEn.length) throw new Error('validator: cue count changed (' + reEn.length + ' → ' + reSi.length + ')');
    for (let i = 0; i < reEn.length; i++) {
      if (reEn[i].ts !== reSi[i].ts) throw new Error('validator: timestamp changed at cue ' + (i + 1));
    }
    // v5.2.1: per-cue line-count integrity — ZERO line-loss tolerance. The
    // v5.2 `≤10%` blind spot let real truncations through (Muse Blocker D):
    // every line of a multi-line source cue must survive, or the batch fails
    // over to the next provider.
    {
      let multi = 0, joined = 0;
      for (let i = 0; i < reEn.length; i++) {
        if (enCues[i].lines.length > 1) {
          multi++;
          if (reSi[i].lines.length < enCues[i].lines.length) joined++;
        }
      }
      if (joined > 0) {
        throw new Error('validator: line loss in ' + joined + '/' + multi + ' multi-line cues (zero tolerance)');
      }
    }
    // v4.1: the script check uses the TARGET language's script (si → Sinhala block,
    // ta → Tamil block, ja → CJK …) — Sinhala stays the default behaviour.
    const scriptRe = scriptReOf(lang) || SINHALA_RE;
    let meaningful = 0, siCount = 0;
    for (const t of siTexts) {
      if (t && t.replace(/[-–#\s.,!?'"…:;]/g, '').length >= 2) {
        meaningful++;
        if (scriptRe.test(t)) siCount++;
      }
    }
    if (meaningful > 0 && siCount / meaningful < 0.6) {
      throw new Error('validator: ' + langInfo.english + ' script in only ' + siCount + '/' + meaningful + ' cues');
    }

    // ── v5.2.1 FULL-FILE TRANSLATION-INTEGRITY GATE (Muse fix) ──
    // zero line-loss · per-cue EN-leak · tail-cue check · zeroed cues.
    // A failure deletes the poisoned sidone state and refuses to publish —
    // the job errors honestly (retried in 60 s) instead of serving leaks.
    {
      const check = validateTranslations(enCues, siCues, lang);
      if (!check.ok) {
        await kvDelete(env, 'sidone:' + jobId).catch(() => {});
        throw new Error('validator: ' + check.reasons.join('; '));
      }
    }

    // ── STAGE 1 PUBLISH (two-stage delivery): the valid base .srt goes live NOW ──
    // quality:"base-nmt" + polishStatus:"pending"; /sub/<token>.srt is playable
    // this second. The cinema polish below upgrades the SAME token in place.
    // v5.2.1: force — a corrected artifact replaces any older blob under the
    // same token (publishSrt's default kept the FIRST blob and dropped fixes).
    const cleanSi = toCleanSrt(siSrt).text;
    await publishSrt(env, cleanSi, { token: job.siToken, permanent: true, force: true });
    await publishSrt(env, enText, { token: job.enToken, permanent: true, force: true });
    await kvPut(env, 'paired:' + jobId, JSON.stringify({
      jobId, status: 'done', source: 'ai', cues: buildPairedCues(enCues, siTexts),
    }), ARTIFACT_MAP_TTL_S);
    job.status = 'done';
    job.done = job.total;
    job.error = null;
    job.quality = 'base-nmt';
    job.polishStatus = 'pending';
    job.integrity = { emptyRetried: badIdx.length, lineJoins: joinedOf(enCues, reSi) };
    await putJob(env, job);

    // ── STAGE 2 (silent cinema upgrade): polish flagged cues, swap in place ──
    // Never throws outward: any failure leaves the published base .srt intact
    // (the swap only happens after the full validator passes again).
    try {
      await runCinemaPolish(env, jobId);
    } catch (pe) {
      job.polishStatus = 'failed';
      job.polishError = String((pe && pe.message) || pe).slice(0, 200);
      await putJob(env, job).catch(() => {});
    }
  } catch (e) {
    // v5.1: translation failures are provider failures — an HONEST code with
    // the scrubbed error (never a "no-source"), auto-retried after 60 s.
    job.status = 'error';
    job.errorCode = 'provider-failed';
    job.error = String((e && e.message) || e).slice(0, 300);
    // v5.3.1 HONEST ESCALATION (preview-gate live-proven): a translation that
    // has now failed TWICE in a row is not a transient provider blip — this
    // deployment's chain can never serve it (deterministic integrity
    // refusals: gtx echoes proper nouns / invented terms the keyless chain
    // never recovers, while a multi-provider production usually does). The
    // second consecutive failure flips the verdict to 'no-translation': the
    // auto entry disappears from listings for 15 min — a clean HONEST EMPTY
    // instead of a permanent 502 first entry — then one more attempt cycle.
    // The FIRST failure keeps the v5.1 contract exactly (listed, 60 s retry).
    job.failCount = Number(job.failCount || 0) + 1;
    // v5.3.1 IMMEDIATE escalation for INTEGRITY REFUSALS: the validator
    // already re-asked the whole failover chain once inside this run — a
    // refusal after that retry is content-DETERMINISTIC (gtx echoing proper
    // nouns / invented terms the keyless chain never recovers), so a second
    // full run minutes later adds nothing but a permanent 502 first entry
    // (live-proven: the preview gate can never out-wait a multi-minute run +
    // 60 s error TTL inside its poll budget). Transient failures (quota,
    // deadline, download) keep the original two-strike rule below.
    const integrityRefusal = /^validator:/.test(String(job.error || ''));
    if (integrityRefusal || job.failCount >= 2) {
      job.errorCode = 'no-translation';
      if (!integrityRefusal) job.error = 'translation unavailable after ' + job.failCount + ' consecutive attempts — ' + job.error;
      try {
        recordEvent('job', jobId, 'escalate', 'no-translation', 0,
          (integrityRefusal ? 'integrity refusal after the in-run failover retry' : job.failCount + ' consecutive provider failures')
          + ' → honest no-translation verdict (auto entry hidden 15 min)');
      } catch (err) { /* diag only */ }
    }
    await putJob(env, job);
  } finally {
    clearInterval(heartbeat);
  }
}


// ─────────────────────────────────────────────────────────────────────────────
// v4.1 STAGE 2 — the silent cinema polish (background, resumable, fail-safe)
// ─────────────────────────────────────────────────────────────────────────────

const POLISH_BATCH_CUES = 120;       // ≤3 LLM calls for a 1,500-cue movie (300 flags / 120)
const POLISH_RECENT_CONTEXT = 5;     // sliding window: last 5 translated cues (read-only)

/** Polish the flagged cues of a DONE base-nmt job and swap the .srt in place.
 *  Resumable: progress lives in KV (polish:<jobId> = {batchDone[], texts{}}),
 *  so a dead isolate loses nothing. Idempotent + fail-safe by contract:
 *  ANY error aborts quietly — the base .srt stays published and playable. */
async function runCinemaPolish(env, jobId) {
  const job = await getJob(env, jobId);
  if (!job || job.status !== 'done') return;
  const lang = job.lang || DEFAULT_LANG;
  const register = job.register === 'spoken' || job.register === 'formal'
    ? job.register
    : registerOfJob(env, job);
  const enText = await kvGet(env, 'entext:' + jobId);
  if (!enText) return;                                  // nothing to polish against
  const enCues = parseSrtCues(enText);
  let siTexts = [];
  try { siTexts = JSON.parse((await kvGet(env, 'sidone:' + jobId)) || '[]'); } catch (e) {}
  if (!Array.isArray(siTexts) || siTexts.length !== enCues.length) return;

  // deterministic flags (same input → same flags → resumable batches line up)
  const enLines = enCues.map((c) => c.lines.join('\n'));
  const flags = flagCuesForPolish(enLines, siTexts, lang, register, 20);
  if (!flags.size) {
    job.polishStatus = 'done';                          // nothing worth polishing
    job.quality = job.quality || 'base-nmt';
    await putJob(env, job);
    return;
  }
  const flagged = [...flags.keys()];
  const batches = [];
  for (let i = 0; i < flagged.length; i += POLISH_BATCH_CUES) batches.push(flagged.slice(i, i + POLISH_BATCH_CUES));

  // resumable state
  let st = null;
  try { st = JSON.parse((await kvGet(env, 'polish:' + jobId)) || 'null'); } catch (e) {}
  if (!st || !Array.isArray(st.batchDone) || st.batchDone.length !== batches.length) {
    st = { batchDone: batches.map(() => false), fixed: {} };
  }

  // movie context (KV-cached per imdb) — best-effort
  let ctx = { title: job.name || '', year: '', genres: [], cast: [], plot: '' };
  try {
    if (job.imdb) ctx = await cinemetaContext(env, job.type === 'series' ? 'series' : 'movie', job.imdb,
      (k) => kvGet(env, k), (k, v) => kvPut(env, k, v));
  } catch (e) { /* generic context is fine */ }

  for (let b = 0; b < batches.length; b++) {
    if (st.batchDone[b]) continue;
    const idxs = batches[b];
    const items = idxs.map((i) => ({ i: i + 1, text: enLines[i] }));
    const recent = idxs[0] > POLISH_RECENT_CONTEXT
      ? siTexts.slice(Math.max(0, idxs[0] - POLISH_RECENT_CONTEXT), idxs[0])
      : [];
    const prompt = buildPolishPrompt(
      idxs.map((i) => ({ i: i + 1, en: enLines[i], draft: siTexts[i] })),
      ctx, lang, register, recent,
    );
    // polish rides the LLM providers (gemini → workers_ai …) through the same
    // failover + breakers; the numbered protocol is identical to base batches
    const r = await translateWithFailover(env, items,
      (k) => kvGet(env, k), (k, v) => kvPut(env, k, v),
      { model: null, targetLang: lang, polishPrompt: prompt, isPolish: true, promptKind: 'polish', providerKind: 'llm' });
    // map answers back through the PER-CUE fallback validator
    const answers = r.texts;
    for (let k = 0; k < idxs.length; k++) {
      const cueIdx = idxs[k];
      const polished = String(answers[k] || '');
      if (validPolishedCue(enLines[cueIdx], polished, siTexts[cueIdx], lang)) {
        st.fixed[cueIdx] = polished;
      }
      // else: keep the clean NMT draft for this cue (never corrupt the batch)
    }
    st.batchDone[b] = true;
    await kvPut(env, 'polish:' + jobId, JSON.stringify(st), INTERMEDIATE_TTL_S);
  }

  // swap in place — ONLY after the full validator passes again
  const finalTexts = siTexts.map((t, i) => (st.fixed[i] !== undefined ? st.fixed[i] : t));
  // v5.2: no English fallback in the swap either — an empty draft cue stays
  // empty (it was already validated at publish time) rather than reverting
  // to the English source line inside the Sinhala file.
  const siCues = enCues.map((c, i) => ({ ts: c.ts, lines: String(finalTexts[i] || '').split('\n') }));
  const siSrt = reassembleSrt(siCues);
  const reEn = parseSrtCues(enText);
  const reSi = parseSrtCues(siSrt);
  if (reSi.length !== reEn.length) return;                       // abort swap, base stays
  for (let i = 0; i < reEn.length; i++) {
    if (reEn[i].ts !== reSi[i].ts) return;
  }
  // v5.2: the polish must never DEGRADE the base — same script-ratio rule the
  // publish validator applies. A polished file with less target script than the
  // base is a corrupted polish: keep the base, mark the polish failed.
  {
    const scriptRe = scriptReOf(lang) || SINHALA_RE;
    let meaningful = 0, ok = 0;
    for (const t of finalTexts) {
      if (t && t.replace(/[-\u2013#\s.,!?'"\u2026:;]/g, '').length >= 2) {
        meaningful++;
        if (scriptRe.test(t)) ok++;
      }
    }
    if (meaningful > 0 && ok / meaningful < 0.6) {
      job.polishStatus = 'failed';
      job.polishError = 'polished output failed the script-ratio check — base .srt kept';
      await putJob(env, job).catch(() => {});
      return;
    }
  }
  const cleanSi = toCleanSrt(siSrt).text;
  await publishSrt(env, cleanSi, { token: job.siToken, permanent: true, force: true });
  await kvPut(env, 'sidone:' + jobId, JSON.stringify(finalTexts), INTERMEDIATE_TTL_S);
  await kvPut(env, 'paired:' + jobId, JSON.stringify({
    jobId, status: 'done', source: 'ai', cues: buildPairedCues(enCues, finalTexts),
  }), ARTIFACT_MAP_TTL_S);
  job.quality = 'cinema-polished';
  job.polishStatus = 'done';
  await putJob(env, job);
}

/** genre → register (auto mode): Cinemeta genres when we have them, else spoken. */
async function registerOfJob(env, job) {
  try {
    if (job.imdb) {
      const ctx = await cinemetaContext(env, job.type === 'series' ? 'series' : 'movie', job.imdb,
        (k) => kvGet(env, k), (k, v) => kvPut(env, k, v));
      return registerForGenres(ctx.genres, null);
    }
  } catch (e) { /* fall through */ }
  return 'spoken';
}

/** The /api/paired/:jobId.json payload (plus status shaping for the routes). */
async function getPaired(env, jobId) {
  const job = await getJob(env, jobId);
  if (!job) return null;
  if (job.status === 'done') {
    const raw = await kvGet(env, 'paired:' + jobId);
    if (raw) {
      try {
        const p = JSON.parse(raw);
        return { status: 200, body: { ok: true, jobId, status: 'done', source: p.source || job.source, cues: p.cues } };
      } catch (e) { /* fall through to rebuild */ }
      // rebuild from the stored pair (paired blob evicted but subs remain)
      const enText = await kvGet(env, 'entext:' + jobId);
      if (enText && job.source === 'ai') {
        const enCues = parseSrtCues(enText);
        const siTexts = JSON.parse((await kvGet(env, 'sidone:' + jobId)) || '[]');
        const body = { ok: true, jobId, status: 'done', source: 'ai', cues: buildPairedCues(enCues, Array.isArray(siTexts) ? siTexts : null) };
        return { status: 200, body };
      }
    }
    return { status: 200, body: { ok: false, jobId, status: 'done', error: 'paired payload not cached (request /subtitles again with ?fresh=1)' } };
  }
  if (job.status === 'translating') {
    const done = job.done || 0, total = job.total || 1;
    const eta = job.startedAt && done > 0 ? Math.max(1, Math.round(((Date.now() - job.startedAt) / done) * (total - done) / 1000)) : null;
    return {
      status: 202,
      body: { ok: true, jobId, status: 'translating', progress: +(done / total).toFixed(3), done, total, eta_sec: eta, provider: job.provider },
    };
  }
  return { status: 200, body: { ok: false, jobId, status: 'error', error: job.error || 'job failed' } };
}

/** Map a /sub/<token>.srt token to its job (for the 202-progress contract). */
async function jobForToken(env, token) {
  const jobId = await kvGet(env, 'subjob:' + token);
  if (!jobId) return null;
  return getJob(env, jobId);
}

/**
 * NEW v4 — translate a cast-supplied English subtitle text (the `subs` URLs
 * AnantPlay's POST /play payload already carries, or a side-loaded file the
 * player picked). No IMDb needed: the finished .srt is published under a
 * deterministic token derived from the text itself, so the same file is
 * translated once and cached forever.
 */
async function translateDirectSub(env, ctx, srtText, opts) {
  const o = opts || {};
  let clean;
  try {
    clean = toCleanSrt(String(srtText || ''));
  } catch (e) {
    return { badRequest: 'not a usable .srt: ' + (e && e.message ? e.message : e) };
  }
  const enCues = parseSrtCues(clean.text);
  if (enCues.length < MIN_CUES || enCues.length > MAX_CUES) {
    return { badRequest: 'subtitle has ' + enCues.length + ' cues (need ' + MIN_CUES + '–' + MAX_CUES + ')' };
  }
  // v4.1: the target language of a direct cast-sub job (si default = v4 parity)
  const lang = isKnownLang(o.lang) ? String(o.lang) : DEFAULT_LANG;
  const register = o.register === 'spoken' || o.register === 'formal' ? o.register : 'auto';
  if (lang === 'en') {
    // English target: the supplied file already IS English — publish it as-is
    const contentToken0 = await sha256Hex('direct|' + clean.text).then((h) => h.slice(0, 16));
    const jobId0 = 'direct:' + contentToken0 + ':en';
    const gen0 = await jobGenOf(register, 'en', 'supplied');
    const enToken0 = await deterministicToken('en', jobId0, gen0);
    await publishSrt(env, clean.text, { token: enToken0, permanent: true, force: true });
    await kvPut(env, 'subjob:' + enToken0, jobId0, ARTIFACT_MAP_TTL_S);
    const job0 = { id: jobId0, type: 'direct', imdb: null, season: 0, episode: 0, status: 'done',
      source: 'human', provider: 'supplied', release: o.name || 'cast-subs', cues: enCues.length,
      siToken: enToken0, enToken: enToken0, lang: 'en', quality: 'human', polishStatus: 'off', createdAt: Date.now() };
    await putJob(env, job0);
    return { job: job0 };
  }
  const chain = chainOf(env, lang);
  if (!chain.length) {
    return { needsKey: 'No translation provider configured. Set ONE of: AZURE_TRANSLATOR_KEY, GOOGLE_V3_KEY, GEMINI_API_KEY or the [ai] binding.' };
  }
  const contentToken = await sha256Hex('direct|' + clean.text).then((h) => h.slice(0, 16));
  const jobId = 'direct:' + contentToken + (lang === DEFAULT_LANG ? '' : ':' + lang);

  // cached? (a re-cast of the same movie = zero quota) — v5.2.1: a stale
  // (pre-bump) done job is NOT served: it re-runs under a fresh URL instead
  const existing = await getJob(env, jobId);
  if (existing && existing.status === 'done' && !o.fresh && !jobIsStale(existing)) return { job: existing, cached: true };

  // v5.2.1: generation-aware tokens — a re-translation after a provider-chain
  // or register change publishes under a NEW URL (the fixed-content rule)
  const gen = await jobGenOf(register, 'en', chain[0], contentToken.slice(0, 8));
  const enToken = await deterministicToken('en', jobId, gen);
  const siToken = await deterministicToken('si', jobId, gen);
  await kvPut(env, 'entext:' + jobId, clean.text, INTERMEDIATE_TTL_S);
  await publishSrt(env, clean.text, { token: enToken, permanent: true, force: true });
  const batches = makeBatches(enCues.length);
  const job = {
    id: jobId, type: 'direct', imdb: null, season: 0, episode: 0, status: 'translating',
    source: 'ai', provider: chain[0], chain: chain.slice(), release: o.name || 'cast-subs',
    cues: enCues.length, siToken, enToken, done: 0, total: batches.length, providers: [],
    batchDone: batches.map(() => false), startedAt: Date.now(), createdAt: Date.now(), error: null,
    lang, register, quality: 'base-nmt', polishStatus: 'pending',
  };
  await putJob(env, job);
  await kvPut(env, 'subjob:' + siToken, jobId, ARTIFACT_MAP_TTL_S);
  await kvPut(env, 'subjob:' + enToken, jobId, ARTIFACT_MAP_TTL_S);
  const locked = await acquireLock(env, jobId);
  if (!locked) return { job };
  const started = resumeTranslationJob(env, jobId).finally(() => releaseLock(env, jobId)).catch(() => {});
  return { job, started };
}

export {
  PIPELINE_VERSION, SCHEMA_VER, TOKEN_SCHEMA, TOKEN_SCHEMA_V, TRANSLATE_DEADLINE_MS, STALLED_MS, LOCK_TTL_MS,
  errorJobIsStale, jobIsStale, jobIdOf, JOB_ID_RE, deterministicToken, jobGenOf, getJob, putJob, kvGet, kvPut, kvDelete, metaOf,
  acquireLock, heartbeatLock, releaseLock,
  cinemetaResolve, cinemetaMeta, flattenLikeAnantPlay, parseTsMs, buildPairedCues,
  makeBatches, runPool, ensureSubtitleJob, resumeTranslationJob, getPaired, jobForToken,
  translateDirectSub, translateBatchRobust, runCinemaPolish, validateTranslations, cueOrderValid,
  langJobIdOf, parseLangOf, langJobIdOf as jobLangIdOf,
  // v5 (functions only — workerd rejects exported constants)
  parseStremioId, stremioSubtitleEntries, v5JobToken, v5HumanToken, decodeV5JobToken, decodeV5HumanToken,
};
