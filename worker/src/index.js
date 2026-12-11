/* AnantPlay Sinhala Subtitle Bridge — Cloudflare Worker v5 (zero-fork edition).
 *
 * ── v5 (this upgrade) — ONE URL, update-proof, official-AnantPlay native ─────
 *   GET /manifest.json
 *        → a valid Stremio v3 manifest (resources: subtitles, idPrefixes: tt).
 *        Paste https://<worker>/manifest.json ONCE into Official AnantPlay
 *        (v2.27.1+): Settings → Player → Subtitle addon — nothing else.
 *   GET /subtitles/:type/:id.json   [the pure path Official AnantPlay calls]
 *        → {"subtitles":[…]} with lang "sin"/"tam"/"eng" + subtitleFileName,
 *        ranked: Sri Lankan human → global human → Whisper-ai → auto-translated.
 *        Handles tt123, tt123:1:2 and Stremio extra segments (videoHash=…).
 *   GET /sub/<token>.srt
 *        → real HTTP 200 UTF-8 SRT; 202 {status,progress,eta_sec} + Retry-After: 8
 *        while the lazy-started translation runs (Official AnantPlay retries at
 *        +10 s/+25 s: the base-nmt .srt lands ≤ 20–25 s inside its 35 s budget).
 *        Token kinds: legacy 16-hex (v4) · v5 self-describing job/human tokens.
 *   GET /api/resolve, GET /api/paired/:jobId.json, POST /api/subs-direct,
 *        GET /api/search, POST /api/fetch-sub, POST /api/publish-srt
 *        → kept from v4/v4.1 (the ?lang= 18-language API path is unchanged).
 *   POST /api/transcribe
 *        → the Whisper audio-to-SRT studio: an uploaded clip/track (≤ 10 MB,
 *        audio content-types only) → timestamped .srt → auto-translated into
 *        Sinhala + Tamil → published to SUBS_KV (optionally under an IMDb id,
 *        which Official AnantPlay then finds automatically for every user).
 *   GET /api/status — storage mode + provider booleans + the source fleet
 *        + whisper providers (booleans only — never key material).
 *   GET /api/diag — the 1-tap Troubleshoot & Report system (Dashboard Tab 4):
 *        runtime + provider circuit breakers + the 9 adapters' last-seen
 *        status from a bounded 25-event ring + optional ?probe=<tt…|title>
 *        dry source check (HTTP codes, latencies, the 35 s AnantPlay budget).
 *        Privacy-safe: zero keys/tokens/IPs, ready to share with AnantPlay.
 *   GET /health — liveness + storage warning (the app's Self-Test surfaces it).
 *
 * ── kept from v4.1/v4/v2.1 (all tests preserved) ────────────────────────────
 *   Multi-provider failover (azure → google_v3 → keyless google_gtx-style pa →
 *   gemini → workers_ai) with 10-minute KV circuit breakers, single-flight
 *   job locks, resumable batches, two-stage cinema polish; real HTTP 200 .srt
 *   URLs; server-side User-Agent; gunzip/unzip (zip-bomb guard, __MACOSX/
 *   skipped, .. traversal rejected); strict subtitle-provider allowlist
 *   re-validated on every redirect hop; credentials/ports/IP-literals/private
 *   hosts rejected; 5 MB upstream + decompression caps.
 *
 * Storage: KV when bound (STRONGLY recommended) — the permanent translation
 * cache + job resume store + the 6 h human-search cache. Without KV the worker
 * degrades to the Cache API + per-isolate Map and says so LOUDLY in /health
 * and /api/status (storageWarn).
 */

import {
  MAX_B64_CHARS, MAX_UNCOMPRESSED_BYTES, MAX_PUBLISH_BYTES,
  sha256Hex, isValidToken, toCleanSrt, parseSrtCues, reassembleSrt, hasStorage,
  publishSrt, getSrt, deleteStoredSrt, isGzip, isZip, zipEntries, pickBestEntry, entryRank,
  isSubtitleEntry, unzipBest, decompressAny, openSubsSearch, stremioOsSearch, subdlSearch,
  pirateLkSearch, fetchUpstreamSub, assertSafeUpstreamUrl, isPrivateHost, hostAllowed,
  safeFetchBytes, readStreamCapped, b64ToBytes, json, SRT_HEADERS, limits,
  decodeV5Token, encodeV5Token as encodeV5TokenLib,
  robotsDisallowsAll, parseVttCues, msToSrtTs, fetchPinnedPage, readPageText,
} from './lib.js';

import {
  PIPELINE_VERSION, JOB_ID_RE, jobIdOf, TRANSLATE_DEADLINE_MS, STALLED_MS,
  cinemetaResolve, cinemetaMeta, flattenLikeAnantPlay, parseTsMs, buildPairedCues,
  makeBatches, ensureSubtitleJob, resumeTranslationJob, getPaired, jobForToken,
  translateDirectSub, translateBatchRobust as pipelineTranslateBatchRobust,
  getJob, kvGet, kvPut, deterministicToken, acquireLock, errorJobIsStale,
  parseStremioId, stremioSubtitleEntries, langJobIdOf, metaOf,
  v5JobToken, v5HumanToken, decodeV5JobToken, decodeV5HumanToken, jobIsStale,
} from './pipeline.js';
import { LANGUAGES, CHIP_LANGS, DEFAULT_LANG, pivotCandidatesFor, langOf } from './languages.js';
import { chainOf, providerStatus, DEFAULT_CHAIN, geminiTranslateCues, paConfigured } from './providers.js';
import { searchHumanSubsCached, sourceFleet } from './sources.js';
import { diagBody, diagResponse, sourceHealth, providerHealth, runProbe } from './diag.js';
import { recordEvent, ringEvents, ringLastFor, resetRing, scrubSecrets, redactEnvSecrets, diagLimits } from './ring.js';
import { kickValidation, rankValidated, poisonSubval } from './validate.js';
import {
  isAudioType, transcribeAudio, groqConfigured, groqWhisperTranscribe, cuesToSrt,
  segmentsToCues, wordsToCues, transcriptToCues,
  MAX_TRANSCRIBE_BYTES,
} from './transcribe.js';
import { isKnownLang, scriptReOf } from './languages.js';
import { rateLimit, guardStatus } from './guards.js';
import { troubleshootResponse } from './trouble.js';

/** v3 API compat shim: the old tests call geminiTranslateBatch(env, key, model, items).
 *  v4 routes the same call through the provider with the key injected into env. */
async function geminiTranslateBatch(env, key, model, items) {
  const env2 = { ...env, GEMINI_API_KEY: key };
  return geminiTranslateCues(env2, { model: model || undefined }, items);
}

/** v3 API compat shim: translateBatchRobust(env, key, model, items) → v4
 *  (env, items, cfg). Detects the legacy form by its string second argument.
 *  The legacy callers expect a String[] (v4 returns {texts, provider}). */
async function translateBatchRobust(env, a, b, c) {
  if (typeof a === 'string' && Array.isArray(c)) {
    const r = await pipelineTranslateBatchRobust({ ...env, GEMINI_API_KEY: a }, c, { model: b || undefined });
    return r.texts;
  }
  return pipelineTranslateBatchRobust(env, a, b);
}

export {
  // lib (v2.1 exports kept — every existing test keeps passing unchanged)
  sha256Hex, toCleanSrt, parseSrtCues, reassembleSrt, isGzip, isZip, zipEntries,
  pickBestEntry, entryRank, isSubtitleEntry, unzipBest, decompressAny, publishSrt, deleteStoredSrt,
  getSrt, hasStorage, isValidToken, openSubsSearch, stremioOsSearch, subdlSearch, pirateLkSearch,
  fetchUpstreamSub, assertSafeUpstreamUrl, isPrivateHost, hostAllowed, safeFetchBytes,
  readStreamCapped, limits, catalogRoutes,
  // v4 pipeline (functions only — workerd rejects exported constants)
  cinemetaResolve, cinemetaMeta, flattenLikeAnantPlay, parseTsMs, buildPairedCues,
  makeBatches, ensureSubtitleJob, resumeTranslationJob, getPaired, jobForToken,
  translateDirectSub, getJob, kvGet, kvPut, deterministicToken, jobIdOf, handleRequest,
  acquireLock, providerStatus, chainOf, geminiTranslateCues, geminiTranslateBatch,
  translateBatchRobust,
  // v5 (functions only — workerd rejects exported constants)
  parseStremioId, stremioSubtitleEntries, langJobIdOf, sourceFleet, searchHumanSubsCached,
  v5JobToken, v5HumanToken, decodeV5JobToken, decodeV5HumanToken, jobIsStale,
  isAudioType, transcribeAudio, groqWhisperTranscribe, groqConfigured, segmentsToCues, wordsToCues, transcriptToCues, cuesToSrt,
  encodeV5TokenLib as encodeV5Token, decodeV5Token,
  robotsDisallowsAll, parseVttCues, msToSrtTs,
  manifestBody, listSubtitles, transcribeRequest,
  // v5 troubleshooting & diagnostics (functions only — workerd-safe)
  diagBody, diagResponse, sourceHealth, providerHealth, runProbe,
  recordEvent, ringEvents, ringLastFor, resetRing,
  scrubSecrets, redactEnvSecrets, diagLimits, fetchPinnedPage, readPageText,
  // v5.2: identity/timing engines, guards + the troubleshoot log
  rateLimit, guardStatus, troubleshootResponse,
};

/** The storage warning string — the SAME text in /health and /api/status so the
 *  app's Self-Test and the user's browser both see it. Empty when KV is bound. */
function storageWarn(env) {
  if (env && env.SUBS_KV) return '';
  return '⚠ storage=cache+memory: SUBS_KV is NOT bound. Translation jobs live only inside one isolate — they VANISH on restart (token cold / isolate miss) and finished subs are per-colo 24h only. Fix (free forever): npx wrangler kv namespace create SUBS_KV → paste the id into wrangler.toml [[kv_namespaces]] → npx wrangler deploy';
}

/** The user's live Sri Lanka TV index repo (dictationb1/srilanka-anantplay).
 *  The two entries below mirror its index.json EXACTLY (same ids, same https
 *  URLs) so adding the Bridge combined index also brings in Sri Lankan TV:
 *  the category playlist (with the language playlist in `languages`, the
 *  field Sources.java reads) + the official broadcaster live sites. */
const SL_TV_BASE = 'https://raw.githubusercontent.com/dictationb1/srilanka-anantplay/main';

/** The dynamic index/sites/deeplinks JSONs — generated from the LIVE host, so there is
 * never a placeholder YOUR-HOST to forget. Shapes verified against AnantPlay
 * v2.27.1 (Sources.parseIndex: http(s) urls, dedupe by url, known types only;
 * SourcesActivity.webAddress #38). Zero duplicate ids/urls. */
function catalogRoutes(url) {
  const origin = url.origin;
  const host = String(url.hostname || '').replace(/^www\./, '');
  const site = { name: 'Sinhala Subtitle Bridge', url: origin + '/', index: true, tags: ['Subtitles', 'Sinhala'], group: 'More' };
  const source = {
    id: origin,
    name: 'Sinhala Subtitle Bridge',
    description: 'Sinhala subtitles for any stream: search, machine-translate (EN→SI) or upload, then hand the real .srt URL to AnantPlay.',
    type: 'sites',
    url: origin + '/sites.json',
  };
  const deeplinkSource = {
    id: origin + '/deeplinks',
    name: 'Sinhala Subtitle Bridge (deeplinks)',
    description: 'Auto-fill movie/tv/episode picks from AnantPlay Title Links.',
    type: 'deeplinks',
    url: origin + '/deeplinks.json',
  };
  const slTvPlaylist = {
    id: 'sl-iptv-all',
    name: 'Sri Lanka IPTV Playlist',
    description: 'Sri Lankan TV channels — curated direct streams by category, country and language.',
    type: 'playlist',
    url: SL_TV_BASE + '/srilanka_category.m3u',
    languages: SL_TV_BASE + '/srilanka_language.m3u',
  };
  const slTvSites = {
    id: 'sl-official-live-sites',
    name: 'Sri Lanka Official Live Sites',
    description: 'Official Sri Lankan broadcaster live sites (Rupavahini, Derana, …) with mirrors.',
    type: 'sites',
    url: SL_TV_BASE + '/srilanka_sites.json',
  };
  return {
    '/index.json': { name: 'Sinhala Subtitle Bridge + Sri Lanka TV', sources: [source, deeplinkSource, slTvPlaylist, slTvSites] },
    '/sites.json': {
      rows: { more: [site] },
      languages: { 'Sinhala': [{ ...site }] },
    },
    '/deeplinks.json': {
      [host]: {
        movie: origin + '/?type=movie&tmdb={tmdb}&imdb={imdb}',
        tv: origin + '/?type=tv&tmdb={tmdb}&imdb={imdb}',
        episode: origin + '/?type=tv&tmdb={tmdb}&imdb={imdb}&s={season}&e={episode}',
      },
    },
  };
}

/** v5: the Stremio v3 manifest Official AnantPlay (v2.27.1+) and every
 *  Stremio-shaped client validates. Subs.addonUrl() strips the /manifest.json
 *  suffix itself, so pasting this ONE URL is the entire setup. */
function manifestBody(origin) {
  return {
    id: 'anantplay.si.subs.bridge',
    name: 'AnantPlay Sinhala/Tamil Subtitle Bridge',
    description: 'සිංහල + தமிழ் උපසිරැසි — Sri Lankan human subtitles (PirateLK, Zoom, Baiscope, SubZ, OpenSubtitles, TheSubtitleDB) first, then instant auto-translation, plus a Whisper audio-to-SRT studio. One URL for every device.',
    version: PIPELINE_VERSION,
    resources: ['subtitles'],
    types: ['movie', 'series'],
    idPrefixes: ['tt'],
    url: origin,
    behaviorHints: { configurable: false },
  };
}

/** cinemetaContext through the pipeline's kv accessors (title resolution). */
async function cinemetaContextViaKv(env, type, imdb) {
  const { cinemetaContext } = await import('./cinema.js');
  return cinemetaContext(env, type === 'series' ? 'series' : 'movie', imdb,
    (k) => kvGet(env, k), (k, v) => kvPut(env, k, v));
}

/** v5: GET /subtitles/:type/:id.json — the PURE path Official AnantPlay calls
 *  (Subs.find() sends NO query params). Builds the ranked `subtitles` array:
 *    Sinhala group (validated human → pending human → auto-translated)
 *    Tamil group (same order) · English (human/Whisper-ai only).
 *  The whole human search is KV-cached per title for 6 h; the auto entries are
 *  deterministic self-describing tokens, so the listing stays cacheable while
 *  the download lazily starts the exact job it names.
 *  v5.2: the YEAR is resolved from Cinemeta and passed into the source matching
 *  EXACTLY like the lazy job path — listing and job paths now agree on
 *  title + year, so a listing hit and a lazy job start match the same posts.
 *  v5.3 (Owner Fixes 1/4/5/8 — the playback-failure overhaul):
 *    · UNKNOWN-ID GATE — an id Cinemeta does not know (typo'd/garbage id, an
 *      id with no metadata) gets an EMPTY listing, never auto-translated
 *      options or another movie's files (live-proven: tt9999999 answered a
 *      "Rich Man Poor Woman" file; tt0000001/Carmencita got auto entries that
 *      could never finish). A Cinemeta OUTAGE (unreachable) does NOT empty
 *      real titles — unknown and unreachable are different verdicts.
 *    · VALIDATION-FIRST RANKING — the top human rows are downloaded and
 *      verified in the background (kickValidation) and the listing ranks
 *      validated-ok rows first, drops validated-bad rows and keeps unverified
 *      rows after the good ones. A validated row is also PRE-FETCHED under
 *      its token, so the player's download is an instant cache hit.
 *    · EARLY JOB START — when the auto entry is listed, its translation job
 *      starts NOW in the background (listing time), not at the player's first
 *      /sub poll, so it is ready inside AnantPlay's ~35 s retry budget.
 *    · HONEST NO-SOURCE — when the whole fleet AND every fast pivot probe is
 *      empty, a fresh no-source verdict is recorded and the auto entries are
 *      hidden: a title with no subtitle source anywhere answers EMPTY, not a
 *      202/502 first entry that can never succeed. */
async function listSubtitles(url, env, request, ctx, type, idSeg) {
  const vid = parseStremioId(idSeg);
  if (!vid) return json({ ok: false, error: 'bad id (want tt1234567 or tt1234567:1:2)', subtitles: [] }, 400);
  const { imdb, season, episode } = vid;
  // a title AND year for the Lankan search boxes — Cinemeta, KV-cached 30 days
  let titleHint = String(url.searchParams.get('title') || '').slice(0, 120);
  let yearHint = String(url.searchParams.get('year') || '').slice(0, 4);
  let meta = null;
  if (!titleHint || !yearHint) {
    try {
      meta = await metaOf(env, type, imdb);
      if (meta) {
        if (!titleHint) titleHint = String(meta.name || '').slice(0, 120);
        if (!yearHint) yearHint = String(meta.year || '').slice(0, 4);
      }
    } catch (e) { /* the Lankan legs simply stay off without a title */ }
  }
  // v5.3 (Owner Fix 4): UNKNOWN IDENTITY — nothing may be offered for a title
  // that does not exist (no auto-translated options, no foreign files, no
  // doomed background jobs).
  if (meta && meta.unknown) {
    return json({
      ok: true, version: PIPELINE_VERSION, subtitles: [], unknown: true,
      reason: 'no Cinemeta metadata for this id — the title is not known to exist',
    }, 200, { 'Cache-Control': 'public, max-age=60, stale-while-revalidate=600' });
  }
  const fleet = await searchHumanSubsCached(env, {
    type, imdb, season, episode, title: titleHint, year: yearHint,
    wantOsCodes: ['sin', 'tam', 'eng'],
    subdlKey: String(request.headers.get('X-SubDL-Key') || ''),
    subsourceKey: String(request.headers.get('X-Subsource-Key') || ''),
    fresh: url.searchParams.get('fresh') === '1',
  });
  // the auto-entry visibility: hidden ONLY while a job's no-source verdict is
  // FRESH (v5.1: schemaVer ≥ 52 and younger than 15 min — anything else, incl.
  // the poisoned pre-v5.1 entries, is stale and the entry stays visible)
  const jobStates = {};
  for (const langCode of ['si', 'ta']) {
    const job = await getJob(env, langJobIdOf(type, imdb, season, episode, langCode)).catch(() => null);
    // v5.3.1: a fresh 'no-translation' (two consecutive provider failures —
    // this chain can never serve the auto entry) is hidden exactly like
    // no-source: no auto entry listed, no re-kick until it expires → the
    // listing is a clean HONEST EMPTY instead of a permanent 502 first entry.
    const isFreshNoSource = job && job.status === 'error'
      && (job.errorCode === 'no-source' || job.errorCode === 'no-translation')
      && !errorJobIsStale(job);
    jobStates[langCode] = isFreshNoSource ? 'no-source' : (job ? job.status : null);
  }
  // v5.3 (Owner Fix 5c — the honest no-source): when the ENTIRE combined fleet
  // (sin + tam + eng over every source) is empty AND no job has already
  // produced a verdict, run the SAME fast pivot probes the lazy job would run
  // (hi/es/fr/ko/ja at TheSubtitleDB + the Stremio addon — 2 subrequests each,
  // hum-cached) so the listing itself can prove there is nothing to translate.
  // A proven-empty title records fresh no-source verdicts and lists NO auto
  // entries — an honest empty answer instead of a 202 first entry that can
  // never succeed (live-proven on tt0000001/Carmencita: the auto entry 202'd
  // on a doomed job for a 19-second 1894 film).
  const fleetEmpty = ['sin', 'tam', 'eng'].every((os) => !((fleet.byLang || {})[os] || []).length);
  if (fleetEmpty && !jobStates.si && !jobStates.ta && !url.searchParams.get('fresh')) {
    let anyPivot = false;
    const probeLangs = [...new Set(pivotCandidatesFor('si').concat(pivotCandidatesFor('ta')))]
      .filter((l) => l !== 'en' && l !== 'si' && l !== 'ta');   // the fleet covered en/si/ta
    for (const lang of probeLangs) {
      const os = langOf(lang).osCode;
      try {
        const probe = await searchHumanSubsCached(env, {
          type, imdb, season, episode, title: '', wantOsCodes: [os], fastOnly: true,
        });
        if (((probe.byLang || {})[os] || []).length) { anyPivot = true; break; }
      } catch (e) { /* a failed probe leg is NOT proof of absence — stay honest */ }
    }
    if (!anyPivot) {
      // no source ANYWHERE (the same verdict the lazy job would eventually
      // reach, proven now, at listing time)
      const searchFailed = !!(fleet.failed && fleet.failed.length);
      if (!searchFailed) {
        await negativeJob(env, langJobIdOf(type, imdb, season, episode, 'si'), 'si', 'no-source',
          'no subtitle source found in any language (proven at listing time)');
        await negativeJob(env, langJobIdOf(type, imdb, season, episode, 'ta'), 'ta', 'no-source',
          'no subtitle source found in any language (proven at listing time)');
        jobStates.si = 'no-source';
        jobStates.ta = 'no-source';
      }
    }
  }
  // v5.3 (Owner Fix 1/8): the validation pass — ok rows first, bad rows gone.
  // Pending rows stay listed (ranked after ok rows); the background kick
  // (below) turns them into ok/bad before the next listing.
  const humanByLang = await rankValidated(env, fleet.byLang, { season, episode });
  // v5.3 (Owner Fix 5b — ready at playback): the auto job starts at LISTING
  // time (background), so the first /sub poll is already mid-translation and
  // lands inside AnantPlay's ~35 s retry budget. Guarded (jobstart bucket) and
  // ctx-gated: a node test harness without ctx keeps the old lazy behavior.
  const autoVisible = jobStates.si !== 'no-source' || jobStates.ta !== 'no-source';
  if (ctx && typeof ctx.waitUntil === 'function') {
    const extraHosts = env && env.ALLOWED_SUB_HOSTS ? String(env.ALLOWED_SUB_HOSTS).split(',') : [];
    const subsourceKey = String(request.headers.get('X-Subsource-Key') || (env && env.SUBSOURCE_API_KEY) || '').trim();
    // (a) validate the unvalidated top human rows (sin + tam)
    const wantValidate = ['sin', 'tam'].some((os) =>
      ((humanByLang || {})[os] || []).slice(0, 3).some((r) => !r.validated));
    if (wantValidate) {
      const g = await rateLimit(env, request, 'validate');
      if (g.ok) {
        ctx.waitUntil(kickValidation(env, humanByLang, {
          season, episode, langs: ['sin', 'tam'], extraHosts, subsourceKey,
        }).catch(() => {}));
      } else {
        recordEvent('guard', 'validate', 'throttled', 202, 0, 'validation budget exhausted — rows stay pending (limit ' + g.limit + '/h)');
      }
    }
    // (b) start the auto translation early (the si job first; ta next)
    if (autoVisible && jobStates.si !== 'done' && jobStates.si !== 'translating') {
      const g = await rateLimit(env, request, 'jobstart');
      if (g.ok) {
        const siJobId = langJobIdOf(type, imdb, season, episode, 'si');
        const kick = ensureSubtitleJob(env, ctx, {
          type, imdb, season, episode, lang: 'si', fresh: false,
          title: titleHint, year: yearHint,
          subdlKey: String(request.headers.get('X-SubDL-Key') || ''),
          subsourceKey: String(request.headers.get('X-Subsource-Key') || ''),
          headers: request.headers,
        }).then((r) => {
          // v5.3: the early start persists its verdicts exactly like the /sub
          // lazy-start path — a proven no-source here hides the auto entry on
          // every later listing (the honest empty answer).
          if (r && r.needsKey) return negativeJob(env, siJobId, 'si', 'needs-key', r.needsKey);
          if (r && r.notFound && r.errorCode) return negativeJob(env, siJobId, 'si', r.errorCode, r.error);
          return (r && r.started) || Promise.resolve();
        }).catch(() => {});
        ctx.waitUntil(kick);
      }
    }
  }
  const entries = stremioSubtitleEntries(url.origin, {
    type, imdb, season, episode, human: humanByLang, jobStates,
  });
  return json({
    ok: true, version: PIPELINE_VERSION, subtitles: entries,
    cacheMaxAge: 300, staleRevalidate: 3600, failed: fleet.failed,
  }, 200, { 'Cache-Control': 'public, max-age=300, stale-while-revalidate=3600' });
}

/** v5: POST /api/transcribe — the Whisper audio-to-SRT studio request handler.
 *  multipart/form-data (audio file [+ langs] [+ imdb] [+ name]) or JSON
 *  {b64, mime, langs?, imdb?, name?}. Caps: one file, ≤ 10 MB, audio content
 *  types only. Transcribes → timestamped .srt → auto-translates into si + ta
 *  (or the requested registry languages) → publishes to SUBS_KV, optionally
 *  bound to the IMDb id so Official AnantPlay's listing finds it automatically. */
async function transcribeRequest(request, env, ctx, rateLimitFn) {
  const ctype = String(request.headers.get('content-type') || '');
  // v5.2: the optional IMDb bind carries the REAL identity (type + season +
  // episode) — the v5.1 bind hardcoded movie/0/0 and could CLOBBER a series
  // translation job or a real movie job with an unverified whisper artifact.
  let bytes = null, mime = '', langs = ['si', 'ta'], imdb = '', name = 'whisper-clip';
  let bindType = 'movie', bindSeason = 0, bindEpisode = 0;
  const normBind = () => {
    bindType = bindType === 'series' ? 'series' : 'movie';
    if (bindType !== 'series') { bindSeason = 0; bindEpisode = 0; return; }
    bindSeason = Math.max(0, Math.min(999, Math.floor(Number(bindSeason) || 0)));
    bindEpisode = Math.max(0, Math.min(9999, Math.floor(Number(bindEpisode) || 0)));
  };
  try {
    if (ctype.indexOf('multipart/form-data') === 0) {
      const form = await request.formData();
      const f = form.get('file') || form.get('audio');
      if (!f || typeof f.arrayBuffer !== 'function') return json({ ok: false, error: 'no file field (multipart: file, optional langs, imdb, type, season, episode, name)' }, 400);
      if (typeof f.size === 'number' && f.size > MAX_TRANSCRIBE_BYTES) return json({ ok: false, error: 'audio too large (10 MB max per request — split longer audio into chunks)' }, 413);
      mime = String(f.type || '');
      bytes = new Uint8Array(await f.arrayBuffer());
      const langsIn = String(form.get('langs') || '').trim();
      if (langsIn) langs = langsIn.split(',').map((s) => s.trim()).filter((l) => isKnownLang(l));
      imdb = String(form.get('imdb') || '').trim();
      bindType = String(form.get('type') || 'movie');
      bindSeason = Number(form.get('season') || 0);
      bindEpisode = Number(form.get('episode') || 0);
      normBind();
      name = String(form.get('name') || name).slice(0, 100);
    } else {
      let body;
      try { body = await request.json(); } catch (e) { return json({ ok: false, error: 'bad json (or use multipart/form-data with a file field)' }, 400); }
      if (typeof body.b64 !== 'string' || !body.b64) return json({ ok: false, error: 'missing "b64" (base64 audio) or use multipart' }, 400);
      if (body.b64.length > Math.ceil((MAX_TRANSCRIBE_BYTES * 4) / 3) + 1024) return json({ ok: false, error: 'audio too large (10 MB max per request)' }, 413);
      try { bytes = b64ToBytes(body.b64); } catch (e) { return json({ ok: false, error: 'bad base64' }, 400); }
      mime = String(body.mime || body.type || '');
      if (Array.isArray(body.langs)) langs = body.langs.map(String).filter((l) => isKnownLang(l));
      else if (typeof body.langs === 'string' && body.langs.trim()) langs = body.langs.split(',').map((s) => s.trim()).filter((l) => isKnownLang(l));
      imdb = String(body.imdb || '').trim();
      bindType = String(body.type || 'movie');
      bindSeason = Number(body.season || 0);
      bindEpisode = Number(body.episode || 0);
      normBind();
      name = String(body.name || name).slice(0, 100);
    }
  } catch (e) {
    return json({ ok: false, error: 'bad request: ' + String(e && e.message ? e.message : e).slice(0, 120) }, 400);
  }
  if (!bytes || !bytes.length) return json({ ok: false, error: 'empty audio' }, 400);
  if (bytes.length > MAX_TRANSCRIBE_BYTES) return json({ ok: false, error: 'audio too large (10 MB max per request)' }, 413);
  if (!isAudioType(mime)) return json({ ok: false, error: 'not an audio content type: ' + (mime || '(none)') + ' — send audio/mpeg, audio/wav, audio/mp4, video/mp4 …' }, 415);
  if (imdb && !/^tt\d{4,10}$/.test(imdb)) return json({ ok: false, error: 'bad imdb (want tt1234567)' }, 400);
  if (!langs.length) langs = ['si', 'ta'];

  // 1. the cost guard — AFTER validation, immediately BEFORE the expensive
  //    transcription (a valid-but-over-budget request answers 429 here; the
  //    contract paths are never limited — see guards.js)
  if (typeof rateLimitFn === 'function') {
    const g = await rateLimitFn(env, request, 'transcribe');
    if (!g.ok) return json({ ok: false, error: 'transcribe budget exhausted for this hour (limit ' + g.limit + ') — set RATE_TRANSCRIBE_PER_HOUR or send X-Admin-Secret' }, 429, { 'Retry-After': '3600' });
  }

  // 2. transcribe (Groq whisper-large-v3-turbo → Workers AI whisper*)
  let out;
  try {
    out = await transcribeAudio(env, request.headers, bytes, mime);
  } catch (e) {
    return json({ ok: false, error: String(e && e.message ? e.message : e).slice(0, 300) }, e.noProvider ? 501 : 502);
  }
  if (!out.cues.length) return json({ ok: false, error: 'transcription produced no timed cues (try a clip with clearer speech)' }, 422);

  // 2. the transcript .srt (the Whisper-ai file — always published)
  const srcSrt = toCleanSrt(reassembleSrt(out.cues)).text;
  const origin = new URL(request.url).origin;
  const srcToken = (await sha256Hex('whisper|' + srcSrt)).slice(0, 16);
  await publishSrt(env, srcSrt, { token: srcToken, permanent: true });
  const result = {
    ok: true, provider: out.provider, cues: out.cues.length,
    transcript: { token: srcToken, url: origin + '/sub/' + srcToken + '.srt', lang: 'eng' },
    langs: {},
  };

  // 3. auto-translate into every requested language through the failover chain
  for (const lang of langs) {
    if (lang === 'en') continue;   // the transcript itself is the English file
    const r = await translateDirectSub(env, ctx, srcSrt, { name, lang });
    if (r.job && r.job.status) {
      const rec = {
        status: r.job.status,
        url: origin + '/sub/' + (r.job.siToken || r.job.enToken) + '.srt',
        token: r.job.siToken || null,
        jobId: r.job.id,
      };
      result.langs[lang] = rec;
      // the background tail: the translation finishes, THEN the optional IMDb
      // bind republishes the finished .srt under the listing's deterministic
      // token so every AnantPlay user gets it automatically
      let bg = r.started || Promise.resolve();
      if (imdb) bg = bg.then(() => bindWhisperJobToImdb(env, bindType, imdb, bindSeason, bindEpisode, lang, rec, srcToken, origin));
      if (ctx && typeof ctx.waitUntil === 'function') ctx.waitUntil(bg.catch(() => {}));
    } else {
      result.langs[lang] = { status: 'error', error: String((r && (r.badRequest || r.needsKey)) || 'translation failed').slice(0, 200) };
    }
  }
  if (imdb) result.imdbBind = { imdb, type: bindType, season: bindSeason, episode: bindEpisode };   // the bind lands in the background (rec.imdbBound)
  return json(result);
}

/** Publish a whisper job's artifacts under the IMDb identity so the pure
 *  listing's auto-translated entry serves them automatically.
 *  v5.2 FIX: the bind now threads the REAL type/season/episode (the v5.1 code
 *  hardcoded movie/0/0, clobbering a real job of a DIFFERENT identity), never
 *  overwrites an existing non-whisper job record, names its artifacts distinctly
 *  (origin 'whisper-bind' + a whisper-prefixed release), and is labelled
 *  ai-transcribed so it can never masquerade as top-ranked human quality. */
async function bindWhisperJobToImdb(env, type, imdb, season, episode, lang, rec, srcToken, origin) {
  try {
    const job = await getJob(env, rec.jobId).catch(() => null);
    if (!job || !job.siToken) return;
    const text = await getSrt(env, job.siToken);
    if (!text) return;
    const imdbJobId = langJobIdOf(type, imdb, season, episode, lang);
    // NEVER overwrite an existing job that is not itself a whisper bind:
    // a human-sourced artifact or a running/done translation job wins.
    const existing = await getJob(env, imdbJobId).catch(() => null);
    if (existing && existing.origin !== 'whisper-bind') {
      recordEvent('job', imdbJobId, 'whisper-bind-skip', null, 0,
        'an existing ' + existing.status + ' ' + (existing.source || '') + ' job owns this identity — the whisper artifact was NOT bound over it');
      rec.imdbBound = false;
      rec.imdbBindSkipped = 'identity already has a ' + existing.status + ' job (source: ' + (existing.source || 'n/a') + ')';
      return;
    }
    const siToken = await deterministicToken('si', imdbJobId);
    await publishSrt(env, text, { token: siToken, permanent: true });
    await kvPut(env, 'subjob:' + siToken, imdbJobId);
    const { putJob } = await import('./pipeline.js');
    await putJob(env, {
      id: imdbJobId, type, imdb, season, episode,
      status: 'done', source: 'ai', origin: 'whisper-bind',
      provider: 'whisper:' + job.provider,
      release: 'Whisper-transcribed + auto-translated (uploaded)', cues: parseSrtCues(text).length,
      siToken, enToken: srcToken, lang, quality: 'ai-transcribed', polishStatus: 'off',
      ai: true, createdAt: Date.now(),
    });
    rec.imdbBound = true;
    rec.url = origin + '/sub/' + siToken + '.srt';
    rec.token = siToken;
  } catch (e) { /* best-effort bind — the direct URLs still work */ }
}

/** v5: the HTTP-202 "still translating" body + Retry-After: 8 (Official
 *  AnantPlay's SubFetch.openDownload turns a 202 into RetryLaterException and
 *  PlayerActivity refetches at +10 s / +25 s — the ≤ 35 s budget). */
function pendingResponse(job) {
  const done = job.done || 0, total = job.total || 1;
  const eta = job.startedAt && done > 0
    ? Math.max(1, Math.round(((Date.now() - job.startedAt) / done) * (total - done) / 1000))
    : 20;
  return json({
    status: 'translating', progress: +(done / total).toFixed(3), done, total,
    eta_sec: eta, provider: job.provider || null, jobId: job.id,
  }, 202, { 'Retry-After': '8', 'Cache-Control': 'no-store' });
}

/** v5: the UTF-8 .srt 200 with the two-stage quality headers. `job` may be a
 *  full pipeline job record or the compact {lang, quality, provider, release}
 *  shape the v5 human-token path passes. */
function srtResponse(request, text, job) {
  const h = { ...SRT_HEADERS };
  if (job) {
    h['X-Sub-Quality'] = String(job.quality || (job.status === 'done' && job.source === 'human' ? 'human' : 'base-nmt'));
    h['X-Polish-Status'] = String(job.polishStatus || (job.status === 'done' ? 'off' : 'pending'));
    h['X-Sub-Lang'] = String(job.lang || 'si');
    if (job.provider && job.provider !== 'bridge-cache') h['X-Sub-Source'] = String(job.provider).slice(0, 40);
    h['Access-Control-Expose-Headers'] = 'X-Sub-Quality, X-Polish-Status, X-Sub-Lang, X-Sub-Source';
  }
  if (request.method === 'HEAD') return new Response(null, { status: 200, headers: h });
  return new Response(text, { status: 200, headers: h });
}

/** v5: record a negative job (no-source / needs-key / download-failed) so the
 *  lazy-start retries do not re-search the whole fleet on every poll, and the
 *  listing can hide the auto entry when there is provably nothing to translate.
 *  v5.1: every negative job is stamped schemaVer 51+ and EXPIRES — a no-source
 *  after 15 minutes, any other failure after 60 seconds (putJob's TTL logic) —
 *  so a poisoned entry can never answer 404 forever.
 *  v5.3: the job record carries the REAL season/episode (parsed from the job
 *  id — the old hardcoded 0/0 made episode negative jobs look like movie jobs
 *  in diagnostics). */
async function negativeJob(env, jobId, lang, errorCode, error) {
  const { putJob } = await import('./pipeline.js');
  const parts = String(jobId).split(':');   // movie|series : tt… : season : episode [:lang]
  const season = parts.length >= 4 ? Math.max(0, Math.min(999, Number(parts[2]) || 0)) : 0;
  const episode = parts.length >= 4 ? Math.max(0, Math.min(9999, Number(parts[3]) || 0)) : 0;
  await putJob(env, {
    id: jobId, type: parts[0] === 'series' ? 'series' : 'movie', imdb: parts[1] || null,
    season, episode, status: 'error', errorCode, lang,
    error: String(error || errorCode).slice(0, 300),
    siToken: null, enToken: null, cues: 0, source: 'none',
    quality: null, polishStatus: 'off', createdAt: Date.now(),
  }).catch(() => {});
}

/** Shape the pipeline result into the /subtitles/:type/:id.json body (Stremio-addon
 * compatible `subtitles` array included, so the bridge can also be added as a plain
 * subtitle source for any Stremio-shaped client). */
function subtitleJobBody(origin, job) {
  const base = {
    ok: true, jobId: job.id, type: job.type, imdb: job.imdb, season: job.season, episode: job.episode,
    status: job.status, source: job.source || null, cues: job.cues || 0,
    provider: job.provider || null,
    // v4.1: the target language + two-stage delivery state
    lang: job.lang || 'si',
    quality: job.quality || (job.status === 'done' ? (job.source === 'human' ? 'human' : 'base-nmt') : null),
    polishStatus: job.polishStatus || (job.status === 'done' ? 'off' : null),
    // v5: the pivot source language (en | hi | ta/si | es | fr | ko | ja)
    sourceLang: job.sourceLang || 'en',
  };
  if (job.status === 'done') {
    base.si = { url: origin + '/sub/' + job.siToken + '.srt', token: job.siToken, lang: 'sin' };
    base.en = job.enToken ? { url: origin + '/sub/' + job.enToken + '.srt', token: job.enToken, lang: 'eng' } : null;
    base.paired = '/api/paired/' + job.id + '.json';
    const fileName = (job.release || job.imdb || 'subtitle').replace(/\.srt$/, '') + '.' + (job.lang || 'si') + '.srt';
    base.subtitles = [{ id: job.id + ':sin', url: base.si.url, lang: 'sin', subtitleFileName: fileName }];
    if (base.en) base.subtitles.push({ id: job.id + ':eng', url: base.en.url, lang: 'eng', subtitleFileName: (job.release || job.imdb || 'subtitle') + '.en.srt' });
    return base;
  }
  if (job.status === 'translating') {
    const done = job.done || 0, total = job.total || 1;
    const eta = job.startedAt && done > 0 ? Math.max(1, Math.round(((Date.now() - job.startedAt) / done) * (total - done) / 1000)) : null;
    base.progress = +(done / total).toFixed(3);
    base.done = done;
    base.total = total;
    base.eta_sec = eta;
    base.si = { url: origin + '/sub/' + job.siToken + '.srt', token: job.siToken, lang: 'sin' }; // deterministic: 202 until done
    base.en = job.enToken ? { url: origin + '/sub/' + job.enToken + '.srt', token: job.enToken, lang: 'eng' } : null;
    base.paired = '/api/paired/' + job.id + '.json';
    // Stremio clients get the deterministic entry now; its URL 202s until the
    // base .srt is published (AnantPlay's own 202-retry contract, from the other end)
    base.subtitles = [{ id: job.id + ':sin', url: base.si.url, lang: 'sin', subtitleFileName: (job.release || job.imdb || 'subtitle') + '.' + (job.lang || 'si') + '.srt' }];
    return base;
  }
  base.ok = false;
  base.error = job.error || 'job failed';
  base.subtitles = [];
  return base;
}

/** the fetch handler (exported; also the entry point of the deployed worker) */
async function handleRequest(request, env, ctx) {
  const url = new URL(request.url);
  const p = url.pathname;

  // CORS preflight for the API routes
  if (request.method === 'OPTIONS') {
    return new Response(null, {
      status: 204,
      headers: {
        'Access-Control-Allow-Origin': '*',
        'Access-Control-Allow-Methods': 'GET,POST,OPTIONS',
        'Access-Control-Allow-Headers': 'Content-Type, X-SubDL-Key, X-Gemini-Key, X-Gemini-Model, X-Subsource-Key, X-Groq-Key, X-Admin-Secret',
        'Access-Control-Expose-Headers': 'X-Sub-Quality, X-Polish-Status, X-Sub-Lang, X-Sub-Source, Retry-After',
        'Access-Control-Max-Age': '86400',
      },
    });
  }

  // ── liveness + status (v4: the loud KV warning lives in BOTH) ──
  if (p === '/health' && (request.method === 'GET' || request.method === 'HEAD')) {
    const warn = storageWarn(env);
    return json({
      ok: true, status: warn ? 'degraded' : 'ok', version: PIPELINE_VERSION,
      storage: env && env.SUBS_KV ? 'kv' : 'cache+memory',
      storageWarn: warn || undefined,
      providers: providerStatus(env),
      // v5: the unified human-source fleet + the whisper providers (booleans only)
      sources: sourceFleet(),
      whisper: {
        groq: groqConfigured(env, request.headers),
        workers_ai: !!(env && env.AI && typeof env.AI.run === 'function'),
      },
      // v4.1: multi-language engine state
      languages: { count: Object.keys(LANGUAGES).length, default: 'si', chips: CHIP_LANGS },
      chainSi: chainOf(env, 'si'),
      chainTa: chainOf(env, 'ta'),
      translatePa: paConfigured(env) ? 'enabled' : 'off',
    });
  }
  if (p === '/api/status' && request.method === 'GET') {
    const l = limits();
    const warn = storageWarn(env);
    return json({
      ok: true, version: PIPELINE_VERSION,
      storage: env && env.SUBS_KV ? 'kv' : 'cache+memory',
      storageWarn: warn || undefined,
      secrets: {
        azure: !!(env && env.AZURE_TRANSLATOR_KEY),
        google_v3: !!(env && env.GOOGLE_V3_KEY),
        gemini: !!(env && env.GEMINI_API_KEY),
        subdl: !!(env && env.SUBDL_API_KEY),
        subsource: !!(env && env.SUBSOURCE_API_KEY),
        groq: !!(env && env.GROQ_API_KEY),
        workers_ai: !!(env && env.AI),
      },
      providers: providerStatus(env),
      translationChain: chainOf(env, 'si'),
      defaultChain: DEFAULT_CHAIN,
      limits: l,
      // v5: the unified human-source fleet + whisper providers (booleans only)
      sources: sourceFleet(),
      pivotOrder: pivotCandidatesFor('si'),
      whisper: {
        groq: groqConfigured(env, request.headers),
        workers_ai: !!(env && env.AI && typeof env.AI.run === 'function'),
        models: ['whisper-large-v3-turbo (Groq)', '@cf/openai/whisper-large-v3-turbo', '@cf/openai/whisper'],
        maxTranscribeBytes: l.maxTranscribeBytes,
      },
      // v4.1: the registry + the per-language chains the player's picker uses
      languages: Object.keys(LANGUAGES).map((c) => ({ code: c, ...LANGUAGES[c] })),
      chainsByLang: Object.fromEntries(CHIP_LANGS.concat(['hi', 'zh-CN', 'ur']).map((c) => [c, chainOf(env, c)])),
      translatePa: { enabled: paConfigured(env), note: paConfigured(env) ? 'Layer-1 keyless NMT (failover-protected)' : 'set ENABLE_TRANSLATE_PA=true + TRANSLATE_PA_KEY to activate' },
      companion: { defaultWorkerUrl: 'https://anantplay-si-subs-bridge.techworldlk.workers.dev' },
      // v5.2.1: the cost-guard configuration is ADMIN-ONLY (Muse Blocker H) —
      // a public status response must not enumerate guard buckets/limits
      guards: guardStatus(env, request),
    });
  }

  // ── v5: the 1-tap troubleshooting & diagnostic log (Dashboard Tab 4) ──
  // Zero secret leaks: the body is pattern-scrubbed AND every configured
  // secret env value is redacted from the final JSON (diag.js + ring.js).
  // ?probe=tt0133093 (or a title) runs a DRY per-source check with real HTTP
  // codes + latencies against Official AnantPlay's ~35 s 202-retry budget.
  if (p === '/api/diag' && (request.method === 'GET' || request.method === 'HEAD')) {
    // v5.2: the ?probe= leg fires real upstream requests — guard it (the plain
    // health view stays free; the listing/downloads are never limited)
    if (url.searchParams.get('probe')) {
      const g = await rateLimit(env, request, 'probe');
      if (!g.ok) return json({ ok: false, error: 'probe budget exhausted for this hour (limit ' + g.limit + ') — set RATE_PROBE_PER_HOUR or send X-Admin-Secret' }, 429, { 'Retry-After': '3600' });
    }
    const body = await diagBody(env, request, url);
    return diagResponse(body, env, request);
  }
  // ── v5: the manifest (the ONE URL pasted into Official AnantPlay) ──
  if (p === '/manifest.json' && (request.method === 'GET' || request.method === 'HEAD')) {
    return json(manifestBody(url.origin));
  }

  // ── the REAL subtitle delivery (the BUG #1 fix) ──
  // v5 token kinds: legacy 16-hex (v4) · v5 self-describing job tokens (the
  // listing's auto entries) · v5 human tokens (one upstream human file).
  const subMatch = /^\/sub\/([A-Za-z0-9_-]{8,700})\.srt$/.exec(p);
  if (subMatch) {
    // v5.2.1 (Muse Blocker H): /sub/ serves content — GET/HEAD ONLY. A POST
    // must never reach the pipeline/fetch machinery (it used to 502 through
    // safeFetchBytes).
    if (request.method !== 'GET' && request.method !== 'HEAD') {
      return json({ ok: false, error: 'method not allowed — /sub/ serves GET/HEAD only' }, 405, { Allow: 'GET, HEAD' });
    }
    const token = subMatch[1];
    const extraHosts = env && env.ALLOWED_SUB_HOSTS ? String(env.ALLOWED_SUB_HOSTS).split(',') : [];
    const isV5Shaped = /^v5[A-Za-z0-9_-]{8,700}$/.test(token);

    // v5.2.1 (Muse Blocker A): v5-shaped tokens are DECODED BEFORE any stored
    // blob is served. A pre-schema (or tampered) token can never resurface a
    // degraded artifact through a fresh URL — the schema check lives in the
    // decoders (v === 52). Legacy 16-hex tokens keep the v4 blob-first
    // contract untouched.
    let text = null;
    if (!isV5Shaped) {
      try {
        text = await getSrt(env, token);
      } catch (e) {
        text = null;
      }
      if (text !== null) return srtResponse(request, text, await jobForToken(env, token).catch(() => null));
    }
    {
      const payload = isV5Shaped ? decodeV5Token(token) : null;
      const jobTok = payload ? decodeV5JobToken(payload) : null;
      const humanTok = payload && !jobTok ? decodeV5HumanToken(payload) : null;
      if (isV5Shaped && !jobTok && !humanTok) {
        // schema-invalid / tampered v5 token — never serve anything under it
        return new Response('subtitle expired or not found\n', { status: 404, headers: { 'Content-Type': 'text/plain; charset=utf-8', 'Access-Control-Allow-Origin': '*' } });
      }
      if (jobTok) {
        // ── the v5 job flow: done → 200 · translating → 202 (+Retry-After) ·
        //    none → LAZY START in ctx.waitUntil → instant 202. Official
        //    AnantPlay retries at +10 s/+25 s (35 s budget): the base-nmt .srt
        //    lands ≤ 20–25 s. v5.1: ?fresh=1 forces an immediate fresh retry,
        //    and a stored error job NEVER lies — the real scrubbed job.error +
        //    job.errorCode is returned (and logged to the diag ring) while it
        //    is still fresh; stale entries (schemaVer < 51, or no-source older
        //    than 15 min, or other failures older than 60 s) auto-retry.
        //
        //    v5.3 (Owner Fix 5 — the stall + the deadline, live-proven on the
        //    Dune Part Two job: progress 0.667 for 10+ minutes, every poll a
        //    202, the player gave up):
        //      · STALLED (no progress update for STALLED_MS) → the job is
        //        RESUMED right here in the background (the v5.2.1 resume logic
        //        only lived in ensureSubtitleJob, which the /sub poll path
        //        never calls — a dead isolate's half-finished job 202'd
        //        forever). One attempt per poll, single-flight locked.
        //      · DEADLINE (translating for > TRANSLATE_DEADLINE_MS) → the job
        //        fails HONESTLY (provider-failed, 60 s TTL): the player gets
        //        a 502 it can fall back from (v5.3 AnantPlay fallback patch)
        //        instead of an endless 202, and the next request restarts the
        //        pipeline fresh.
        const jobId = langJobIdOf(jobTok.type, jobTok.imdb, jobTok.season, jobTok.episode, jobTok.lang);
        const wantFresh = url.searchParams.get('fresh') === '1';
        let job = null;
        try { job = await getJob(env, jobId); } catch (e) { job = null; }
        // v5.2.1 (Muse Blocker A): staleness covers EVERY status — a pre-bump
        // done/translating job is NEVER served/resumed. Its artifact is deleted
        // and the request lazily re-runs the pipeline fresh.
        const stale = job ? jobIsStale(job) : false;
        if (stale && job && job.siToken) {
          await getSrt(env, job.siToken).catch(() => {}); // (touch to keep KV shape consistent)
          await deleteStoredSrt(env, job.siToken).catch(() => {});
        }
        if (job && job.status === 'done' && job.siToken && !wantFresh && !stale) {
          const done = await getSrt(env, job.siToken).catch(() => null);
          if (done !== null) return srtResponse(request, done, job);
          // the artifact vanished (KV eviction): fall through to a lazy restart
        }
        if (job && job.status === 'translating' && !wantFresh && !stale) {
          // v5.3: the honest DEADLINE — a job that cannot finish inside
          // TRANSLATE_DEADLINE_MS fails instead of 202-ing forever.
          const ageMs = Date.now() - (job.startedAt || job.createdAt || 0);
          if (ageMs > TRANSLATE_DEADLINE_MS) {
            const { putJob } = await import('./pipeline.js');
            await putJob(env, {
              ...job, status: 'error', errorCode: 'provider-failed',
              error: 'translation exceeded the ' + Math.round(TRANSLATE_DEADLINE_MS / 60000)
                + '-minute deadline (stalled at progress ' + ((job.done || 0) + '/' + (job.total || '?'))
                + ') — failed honestly so the player can fall back; a fresh retry is allowed in 60 s',
            }).catch(() => {});
            recordEvent('job', jobId, 'deadline', 'provider-failed', 0,
              'translating for ' + Math.round(ageMs / 60000) + ' min — honest failure instead of an endless 202');
            return json({
              ok: false, status: 'error', errorCode: 'provider-failed', jobId, lang: jobTok.lang,
              error: 'translation exceeded the deadline — the subtitle was not ready in time',
              hint: 'this error auto-retries after 60 s (or ?fresh=1 now)',
            }, 502, { 'Retry-After': '30', 'Cache-Control': 'no-store' });
          }
          // v5.3: the STALLED resume — only the lock holder actually runs.
          if (ctx && typeof ctx.waitUntil === 'function' && Date.now() - (job.updatedAt || 0) > STALLED_MS) {
            const resume = ensureSubtitleJob(env, ctx, {
              type: jobTok.type, imdb: jobTok.imdb, season: jobTok.season, episode: jobTok.episode,
              lang: jobTok.lang, fresh: false,
            }).then((r) => (r && r.started) || Promise.resolve()).catch(() => {});
            ctx.waitUntil(resume);
            recordEvent('job', jobId, 'stall-resume', null, 0,
              'no progress for ' + Math.round((Date.now() - (job.updatedAt || 0)) / 1000) + ' s — resuming in the background');
          }
          return pendingResponse(job);
        }
        if (job && job.status === 'error' && !stale && !wantFresh) {
          // (fresh error job — the honest verdict below)
          // v5.1 HONESTY: the exact scrubbed error + code, never a hardcoded
          // string — AND the failure lands in the /api/diag event ring so Tab 4
          // shows the real root cause immediately.
          const code = String(job.errorCode || 'error');
          const msg = scrubSecrets(String(job.error || code)).slice(0, 300);
          recordEvent('job', jobId, 'error', code, 0, msg);
          const soft404 = code === 'no-source' || code === 'no-translation';
          const status = soft404 ? 404 : (code === 'needs-key' ? 409 : 502);
          return json({
            ok: false, status: 'error', errorCode: code, jobId, lang: jobTok.lang,
            error: msg,
            hint: code === 'no-source'
              ? 're-request with ?fresh=1 to re-probe every source (this verdict auto-expires after 15 min)'
              : code === 'no-translation'
                ? 'no Sinhala translation is available for this title right now — re-request with ?fresh=1 to re-probe (this verdict auto-expires after 15 min)'
                : 'this error auto-retries after 60 s — or re-request with ?fresh=1',
          }, status, { 'Retry-After': soft404 ? '900' : '30' });
        }
        // v5.2 cost guard: a minted-token farm must not be able to trigger
        // unlimited translation ladders. Generous default (240/h) — a real
        // household binge never hits it. AnantPlay's own polls hit the cached
        // job states above and never reach this branch.
        const guard = await rateLimit(env, request, 'jobstart');
        if (!guard.ok) {
          // v5.2.1 (Muse Blocker H): an exhausted START budget must NOT break
          // AnantPlay's 202-poll contract. The player gets a CONTRACT-SAFE 202
          // with a real Retry-After; the diag ring records the throttle.
          recordEvent('guard', 'jobstart', 'throttled', 202, 0, 'jobstart budget exhausted — 202 + Retry-After (limit ' + guard.limit + '/h)');
          return json({ status: 'translating', progress: 0, done: 0, total: null, eta_sec: Number(guard.retryAfterSec) || 60, jobId, lang: jobTok.lang, throttled: true }, 202, { 'Retry-After': String(Number(guard.retryAfterSec) || 60) });
        }
        // lazy start: kick the full pipeline (human fleet → pivot source →
        // translate) in the background and answer 202 immediately
        const started = ensureSubtitleJob(env, ctx, {
          type: jobTok.type, imdb: jobTok.imdb, season: jobTok.season, episode: jobTok.episode,
          lang: jobTok.lang, fresh: wantFresh,
          subdlKey: request.headers.get('X-SubDL-Key') || '',
          subsourceKey: request.headers.get('X-Subsource-Key') || '',
          headers: request.headers,
        }).then((r) => {
          if (r && r.needsKey) return negativeJob(env, jobId, jobTok.lang, 'needs-key', r.needsKey);
          if (r && r.notFound && r.errorCode) return negativeJob(env, jobId, jobTok.lang, r.errorCode, r.error);
          if (r && r.started) return r.started;
        }).catch(() => {});
        if (ctx && typeof ctx.waitUntil === 'function') ctx.waitUntil(started);
        return json({ status: 'translating', progress: 0, done: 0, total: null, eta_sec: 20, jobId, lang: jobTok.lang, fresh: wantFresh || undefined }, 202, { 'Retry-After': '8' });
      }
      if (humanTok) {
        // ── the v5 human flow: fetch the ONE upstream file (SSRF re-validated
        //    here — the token payload is attacker-writable by design), verify,
        //    publish permanently, serve 200. Every later fetch is a KV hit.
        try {
          const cachedHuman = await getSrt(env, token);
          if (cachedHuman !== null) {
            return srtResponse(request, cachedHuman, {
              lang: humanTok.osLang, quality: 'human', provider: 'bridge-cache', release: humanTok.release,
            });
          }
        } catch (e) { /* fall through to the fetch */ }
        // v5.2.1 (Muse Blocker H): only REAL upstream fetches consume the
        // human-token bucket (cache hits above are free) — a token farm can no
        // longer mint tokens for arbitrary URLs and fetch without limit.
        {
          const g = await rateLimit(env, request, 'humantoken');
          if (!g.ok) {
            return json({ status: 'translating', progress: 0, done: 0, total: null, eta_sec: Number(g.retryAfterSec) || 60, throttled: true }, 202, { 'Retry-After': String(Number(g.retryAfterSec) || 60) });
          }
        }
        let upstream;
        try {
          upstream = assertSafeUpstreamUrl(humanTok.url, { allowHttp: false, extraHosts });
        } catch (e) {
          return json({ ok: false, error: 'blocked upstream: ' + String(e && e.message ? e.message : e) }, 400);
        }
        try {
          // v5.2: the s/e identity from the token selects the right entry when
          // the upstream file is a season-pack zip (never first-entry-wins)
          // v5.2.1 (Muse G): keyless token URLs + fetch-time credential
          // injection for the key-gated provider host.
          const subKey = String(request.headers.get('X-Subsource-Key') || (env && env.SUBSOURCE_API_KEY) || '').trim();
          const body = await fetchUpstreamSub(upstream.toString(), {
            allowHttp: false, extraHosts,
            season: humanTok.season || 0, episode: humanTok.episode || 0,
            authParams: subKey && /(^|\.)subsource\.net$/.test(upstream.hostname) ? { api_key: subKey } : undefined,
          });
          // v5.1 upstream mislabel guard (LIVE-PROVEN: a "si" file on
          // tt0468569 is pure English) — never publish a wrong-language file
          // under its claimed language; say so honestly and let the client
          // fall back to the auto-translated entry.
          const osToCode = { sin: 'si', tam: 'ta', eng: 'en', hin: 'hi', spa: 'es', fre: 'fr', kor: 'ko', jpn: 'ja' };
          const claimCode = osToCode[humanTok.osLang] || humanTok.osLang;
          if (isKnownLang(claimCode)) {
            const scriptRe = scriptReOf(claimCode);
            let meaningful = 0, ok = 0;
            for (const c of parseSrtCues(body)) {
              for (const ln of c.lines) {
                const t = String(ln).replace(/[-–#\s.,!?'"…:;]/g, '');
                if (t.length >= 2) { meaningful++; if (scriptRe.test(ln)) ok++; }
              }
            }
            if (meaningful > 0 && ok / meaningful < 0.6) {
              recordEvent('source', 'human-token', 'mislabel', null, 0,
                'file labeled ' + humanTok.osLang + ' fails the script check — not published');
              return json({ ok: false, errorCode: 'download-failed', error: 'upstream file labeled ' + humanTok.osLang + ' does not carry its language script (mislabeled upstream) — try the auto-translated entry' }, 502);
            }
          }
          await publishSrt(env, body, { token, permanent: true });
          return srtResponse(request, body, {
            lang: humanTok.osLang, quality: 'human', provider: 'bridge-cache',
            release: humanTok.release,
          });
        } catch (e) {
          // v5.3 (Owner Fix 8 — self-healing listings): a REAL download failure
          // poisons this row's validation verdict, so the NEXT listing drops it
          // instead of re-ranking a broken first entry for the whole 6 h hum:
          // cache window (live-proven: the Shawshank 401 entry sat first for
          // 6 h). The current player still gets its honest 502 (and the
          // AnantPlay v5.3 fallback patch moves to the next entry).
          await poisonSubval(env, humanTok.url, humanTok.season || 0, humanTok.episode || 0,
            String(e && e.message ? e.message : e));
          return new Response('upstream subtitle failed: ' + String(e && e.message ? e.message : e).slice(0, 160) + '\n', {
            status: 502, headers: { 'Content-Type': 'text/plain; charset=utf-8', 'Access-Control-Allow-Origin': '*' },
          });
        }
      }
      // 3. legacy 16-hex token → the v4 subjob mapping (202-progress contract)
      const job = await jobForToken(env, token).catch(() => null);
      if (job && job.status === 'translating') return pendingResponse(job);
      if (job && job.status === 'error') return json({ status: 'error', error: job.error || 'job failed' }, 410);
      return new Response('subtitle expired or not found\n', { status: 404, headers: { 'Content-Type': 'text/plain; charset=utf-8', 'Access-Control-Allow-Origin': '*' } });
    }
  }

  // ── dynamic catalog JSONs (live-host generated) ──
  const cat = catalogRoutes(url);
  if (cat[p] && (request.method === 'GET' || request.method === 'HEAD')) return json(cat[p]);

  // ── Cinemeta resolve (title → IMDb; the Player's zero-typing path) ──
  if (p === '/api/resolve' && request.method === 'GET') {
    const imdbIn = String(url.searchParams.get('imdb') || '').trim();
    const type = url.searchParams.get('type') === 'series' ? 'series' : 'movie';
    const season = Math.max(0, Math.min(999, Number(url.searchParams.get('season') || 0) || 0));
    const episode = Math.max(0, Math.min(9999, Number(url.searchParams.get('episode') || 0) || 0));
    if (/^tt\d{4,10}$/.test(imdbIn)) {
      // v5.2.1: cinemetaMeta resolves null on a missing/stub meta — honest fallback here
      const meta = await cinemetaMeta(type, imdbIn, env).catch(() => null) || { imdb: imdbIn, name: imdbIn, year: '' };
      return json({ ok: true, type, imdb: imdbIn, name: meta.name, year: meta.year, season, episode });
    }
    const title = String(url.searchParams.get('title') || '').trim();
    if (title.length < 2) return json({ ok: false, error: 'give ?title=… (min 2 chars) or ?imdb=tt… (&year=YYYY disambiguates remakes)' }, 400);
    // v5.2: ?year= prefers a year-equal hit; an ambiguous multi-title result is
    // SURFACED (ambiguous + candidates) instead of silently taking the first hit
    const year = String(url.searchParams.get('year') || '').trim().slice(0, 4);
    const hit = await cinemetaResolve(title, type, env, year).catch(() => null);
    if (!hit) return json({ ok: false, error: 'no Cinemeta match for: ' + title.slice(0, 80) }, 404);
    return json({
      ok: true, type, imdb: hit.imdb, name: hit.name, year: hit.year, season, episode,
      ...(year ? { yearRequested: year } : {}),
      ...(hit.ambiguous ? { ambiguous: true, note: 'several titles match — pass ?year=YYYY to disambiguate', candidates: hit.candidates } : {}),
    });
  }

  // ── the Player's main endpoint ──
  // v5: the PURE path (NO query params — exactly what Official AnantPlay's
  // Subs.find() requests) serves the ranked AnantPlay listing. ANY recognized
  // query param (lang/title/fresh/season/episode — our own dashboard, the v4
  // labs and the 18-language API) keeps the v4.1 ensureSubtitleJob body.
  const m = /^\/subtitles\/(movie|series)\/(.+)$/.exec(p);
  if (m && request.method === 'GET') {
    const type = m[1] === 'series' ? 'series' : 'movie';
    // strip a trailing .json, then split the FIRST path segment: the id; the
    // rest are Stremio extra segments (videoHash=…) — accepted, not needed
    let rest = m[2].replace(/\.json$/i, '');
    const slash = rest.indexOf('/');
    const idSeg = slash >= 0 ? rest.slice(0, slash) : rest;
    const hasQuery = ['lang', 'title', 'fresh', 'season', 'episode', 'register', 'videoRelease', 'filename'].some((k) => url.searchParams.get(k) !== null);
    if (!hasQuery) {
      // the AnantPlay listing (ranked validated human → pending human → auto-translated)
      return await listSubtitles(url, env, request, ctx, type, idSeg);
    }
    const vid = parseStremioId(idSeg);
    if (!vid) return json({ ok: false, error: 'bad id (want tt1234567 or tt1234567:1:2)', subtitles: [] }, 400);
    // v5.2 FIX (the ?season/?episode override): the ID SEGMENT is the identity
    // AnantPlay/Stremio clients asked for — when it carries an explicit
    // season:episode (tt123:2:5) CONFLICTING query params are IGNORED, never
    // mixed into a different job identity. Query params only apply when the id
    // segment has no season/episode of its own (tt123?season=1&episode=2).
    const qsSeason = url.searchParams.get('season');
    const qsEpisode = url.searchParams.get('episode');
    const idHasEpisode = /:\d{1,4}:\d{1,5}/.test(idSeg);
    const season = idHasEpisode ? vid.season : (qsSeason !== null ? qsSeason : (vid.season || undefined));
    const episode = idHasEpisode ? vid.episode : (qsEpisode !== null ? qsEpisode : (vid.episode || undefined));
    // v5.2.1 (Muse Blocker H2): a query-param request that would actually START
    // work consumes the jobstart bucket (cached polls never do). An exhausted
    // budget answers the contract-safe 202 + Retry-After, never a 429/5xx to
    // a polling client.
    {
      const peekLang = isKnownLang(url.searchParams.get('lang') || '') ? url.searchParams.get('lang') : 'si';
      const peekId = langJobIdOf(type, vid.imdb, season === undefined ? 0 : Number(season) || 0, episode === undefined ? 0 : Number(episode) || 0, peekLang);
      const peekJob = await getJob(env, peekId).catch(() => null);
      const cachedNow = peekJob && !jobIsStale(peekJob) && url.searchParams.get('fresh') !== '1';
      if (!cachedNow) {
        const g = await rateLimit(env, request, 'jobstart');
        if (!g.ok) {
          return json({
            ok: true, jobId: peekId, status: 'translating', progress: 0, done: 0, total: null,
            eta_sec: Number(g.retryAfterSec) || 60, throttled: true,
            source: null, lang: peekLang,
          }, 202, { 'Retry-After': String(Number(g.retryAfterSec) || 60) });
        }
      }
    }
    const r = await ensureSubtitleJob(env, ctx, {
      type,
      imdb: vid.imdb,
      season,
      episode,
      title: url.searchParams.get('title') || '',
      fresh: url.searchParams.get('fresh') === '1',
      subdlKey: request.headers.get('X-SubDL-Key') || '',
      subsourceKey: request.headers.get('X-Subsource-Key') || '',
      lang: url.searchParams.get('lang') || 'si',          // v4.1: any registry language
      register: url.searchParams.get('register') || 'auto', // v4.1: auto|spoken|formal
      headers: request.headers,
    });
    if (r.badRequest) return json({ ok: false, error: r.badRequest, subtitles: [] }, 400);
    if (r.started && ctx && typeof ctx.waitUntil === 'function') ctx.waitUntil(r.started);
    if (r.needsKey) return json({ ok: false, status: 'needs-key', error: r.needsKey, subtitles: [] });
    if (r.notFound) return json({ ok: false, status: 'not-found', errorCode: r.errorCode || 'no-source', error: r.error || 'no subtitle found', hints: r.hints || [], subtitles: [] });
    return json(subtitleJobBody(url.origin, r.job));
  }

  // ── v5: the Whisper audio-to-SRT studio ──
  if (p === '/api/transcribe' && request.method === 'POST') {
    // v5.2: the cost guard lives INSIDE transcribeRequest, AFTER the cheap
    // validations — a malformed/oversized/bad-type request never consumes the
    // hourly budget; only a request that would actually transcribe does.
    return await transcribeRequest(request, env, ctx, rateLimit);
  }

  // ── v5.2: the per-title troubleshoot log (dashboard Tab 4 + AI-agent share) ──
  if (p === '/api/troubleshoot' && (request.method === 'GET' || request.method === 'HEAD')) {
    return await troubleshootResponse(env, request, url, rateLimit);
  }

  // ── NEW v4: translate a cast-supplied English .srt directly ──
  // The AnantPlay cast payload already carries `subs` URLs (and the stream may
  // hold its own text track). The player POSTs that text here; the worker
  // translates it through the same failover chain + permanent cache.
  if (p === '/api/subs-direct' && request.method === 'POST') {
    const g = await rateLimit(env, request, 'subsdirect');
    if (!g.ok) return json({ ok: false, error: 'subs-direct budget exhausted for this hour (limit ' + g.limit + ')' }, 429, { 'Retry-After': '3600' });
    let body;
    try { body = await request.json(); } catch (e) { return json({ ok: false, error: 'bad json' }, 400); }
    const srt = String(body && body.srt || '');
    if (!srt) return json({ ok: false, error: 'missing "srt" (the full English .srt text)' }, 400);
    if (srt.length > MAX_PUBLISH_BYTES) return json({ ok: false, error: 'srt too large (2 MB max)' }, 413);
    const r = await translateDirectSub(env, ctx, srt, {
      name: String(body.name || '').slice(0, 200),
      fresh: body.fresh === true,
      lang: String(body.lang || 'si'),
      register: String(body.register || 'auto'),
    });
    if (r.badRequest) return json({ ok: false, error: r.badRequest }, 400);
    if (r.needsKey) return json({ ok: false, status: 'needs-key', error: r.needsKey, subtitles: [] });
    if (r.started && ctx && typeof ctx.waitUntil === 'function') ctx.waitUntil(r.started);
    return json(subtitleJobBody(url.origin, r.job));
  }

  // ── the <10 ms cue-lock payload ──
  const pairedMatch = /^\/api\/paired\/((?:movie|series):tt\d{4,10}:\d{1,4}:\d{1,5}(?::[a-z]{2}(?:-CN)?)?|direct:[0-9a-f]{16}(?::[a-z]{2}(?:-CN)?)?)(?:\.json)?$/.exec(p);
  if (pairedMatch && request.method === 'GET') {
    const jobId = pairedMatch[1];
    if (!JOB_ID_RE.test(jobId)) return json({ ok: false, error: 'bad job id' }, 400);
    const r = await getPaired(env, jobId);
    if (!r) return json({ ok: false, error: 'unknown job — request /subtitles/:type/:id.json first' }, 404);
    return json(r.body, r.status);
  }

  // ── API: search (server-side User-Agent) ──
  if (p === '/api/search' && request.method === 'GET') {
    // v5.2.1 (Muse Blocker H): /api/search fans out to the whole source fleet —
    // it was the ONE unguarded expensive GET. Own bucket now.
    const g = await rateLimit(env, request, 'search');
    if (!g.ok) return json({ ok: false, error: 'search budget exhausted for this hour (limit ' + g.limit + ')' }, 429, { 'Retry-After': String(g.retryAfterSec || 3600) });
    const imdb = url.searchParams.get('imdb') || '';
    if (!/^tt\d{4,10}$/.test(imdb)) return json({ ok: false, error: 'bad imdb' }, 400);
    const season = Math.max(0, Math.min(999, Number(url.searchParams.get('season') || 0) || 0));
    const episode = Math.max(0, Math.min(9999, Number(url.searchParams.get('episode') || 0) || 0));
    const titleHint = String(url.searchParams.get('title') || '').slice(0, 200);
    const apiKey = request.headers.get('X-SubDL-Key') || String((env && env.SUBDL_API_KEY) || '');
    const failed = [];
    const settled = await Promise.all([
      openSubsSearch(imdb, season, episode, null, ['sin', 'eng'], env).catch(() => { failed.push('opensubtitles'); return []; }),
      subdlSearch(imdb, season, episode, null, apiKey).catch(() => { failed.push('subdl'); return []; }),
      pirateLkSearch(imdb, titleHint).catch(() => { failed.push('piratelk'); return []; }),
    ]);
    const results = [].concat(...settled).filter((r) => r && r.url);
    return json({ ok: true, imdb, season, episode, count: results.length, results, failed });
  }

  // ── API: fetch + extract + publish one upstream result (SSRF-guarded) ──
  if (p === '/api/fetch-sub' && request.method === 'POST') {
    const g = await rateLimit(env, request, 'fetchsub');
    if (!g.ok) return json({ ok: false, error: 'fetch-sub budget exhausted for this hour (limit ' + g.limit + ')' }, 429, { 'Retry-After': '3600' });
    let body = {};
    try { body = await request.json(); } catch (e) { return json({ ok: false, error: 'bad json' }, 400); }
    const urlIn = String(body.url || '');
    let parsed;
    try {
      parsed = assertSafeUpstreamUrl(urlIn, { extraHosts: env && env.ALLOWED_SUB_HOSTS ? String(env.ALLOWED_SUB_HOSTS).split(',') : [] });
    } catch (e) {
      return json({ ok: false, error: String(e.message || e) }, 400);
    }
    if (!hasStorage(env)) return json({ ok: false, error: 'no storage: bind SUBS_KV (wrangler kv namespace create SUBS_KV) or deploy to a zone with the Cache API' }, 503);
    try {
      // v5.2.1 (Muse G): the Subsource credential is injected into the
      // OUTGOING request only — the row URL stays keyless everywhere else.
      const subKey = String(request.headers.get('X-Subsource-Key') || (env && env.SUBSOURCE_API_KEY) || '').trim();
      const text = await fetchUpstreamSub(parsed.toString(), {
        allowHttp: false,
        extraHosts: env && env.ALLOWED_SUB_HOSTS ? String(env.ALLOWED_SUB_HOSTS).split(',') : [],
        authParams: subKey && /(^|\.)subsource\.net$/.test(parsed.hostname) ? { api_key: subKey } : undefined,
      });
      const pub = await publishSrt(env, text);
      return json({ ok: true, url: new URL(request.url).origin + pub.url, token: pub.token, bytes: text.length, cues: parseSrtCues(text).length });
    } catch (e) {
      return json({ ok: false, error: String(e && e.message ? e.message : e) }, 502);
    }
  }

  // ── API: publish a finished .srt (translation result, upload, or edited text) ──
  if (p === '/api/publish-srt' && request.method === 'POST') {
    const ctype = String(request.headers.get('content-type') || '');
    let source = null; // {text} or {bytes}
    try {
      if (ctype.indexOf('multipart/form-data') === 0) {
        const form = await request.formData();
        const f = form.get('file');
        if (!f || typeof f.arrayBuffer !== 'function') return json({ ok: false, error: 'no file field' }, 400);
        if (typeof f.size === 'number' && f.size > MAX_PUBLISH_BYTES * 2) return json({ ok: false, error: 'upload too large (2 MB max)' }, 413);
        source = { bytes: new Uint8Array(await f.arrayBuffer()) };
      } else {
        let body;
        try { body = await request.json(); } catch (e) { return json({ ok: false, error: 'bad json' }, 400); }
        if (typeof body.b64 === 'string' && body.b64) {
          if (body.b64.length > MAX_B64_CHARS) return json({ ok: false, error: 'upload too large (2 MB max)' }, 413);
          try {
            source = { bytes: b64ToBytes(body.b64) };
          } catch (e) {
            return json({ ok: false, error: 'bad base64' }, 400);
          }
        } else if (typeof body.text === 'string') {
          source = { text: body.text };
        }
      }
    } catch (e) {
      return json({ ok: false, error: 'bad request' }, 400);
    }

    if (!source) return json({ ok: false, error: 'empty subtitle' }, 400);
    let clean;
    try {
      if (source.text !== undefined) {
        if (new TextEncoder().encode(source.text).length > MAX_UNCOMPRESSED_BYTES) return json({ ok: false, error: 'subtitle too large' }, 413);
        clean = toCleanSrt(source.text);
      } else {
        if (source.bytes.length > MAX_UNCOMPRESSED_BYTES) return json({ ok: false, error: 'upload too large (5 MB max)' }, 413);
        clean = toCleanSrt(new TextDecoder('utf-8', { fatal: false }).decode((await decompressAny(source.bytes)).bytes));
      }
    } catch (e) {
      const msg = String(e && e.message ? e.message : e);
      return json({ ok: false, error: msg }, /too large/i.test(msg) ? 413 : 400);
    }
    if (!hasStorage(env)) return json({ ok: false, error: 'no storage: bind SUBS_KV (wrangler kv namespace create SUBS_KV) or deploy to a zone with the Cache API' }, 503);
    // v5.2: the cost guard sits AFTER validation — only a request that would
    // actually publish consumes the hourly budget (rejected payloads are free)
    const g = await rateLimit(env, request, 'publish');
    if (!g.ok) return json({ ok: false, error: 'publish budget exhausted for this hour (limit ' + g.limit + ') — set RATE_PUBLISH_PER_HOUR or send X-Admin-Secret' }, 429, { 'Retry-After': '3600' });
    const pub = await publishSrt(env, clean.text);
    return json({ ok: true, url: new URL(request.url).origin + pub.url, token: pub.token, bytes: clean.text.length, cues: parseSrtCues(clean.text).length });
  }

  // ── static Bridge UI (assets served by the worker — no second host) ──
  const staticMap = {
    '/': 'index.html',
    '/index.html': 'index.html',
    '/style.css': 'style.css',
    '/app.js': 'app.js',
  };
  if (staticMap[p]) {
    const asset = env && env.ASSETS ? await env.ASSETS.fetch(new URL(staticMap[p], url.origin)) : null;
    if (asset && asset.status === 200) return asset;
    return new Response('bridge UI asset ' + staticMap[p] + ' — deploy with [assets] directory = "./bridge-ui/public" or run local-server/server.py', { status: 404, headers: { 'Content-Type': 'text/plain; charset=utf-8' } });
  }

  return json({ ok: false, error: 'not found' }, 404);
}

// worker entry point (wrangler) + test exports (node)
export default {
  fetch: (request, env, ctx) => handleRequest(request, env, ctx),
};
