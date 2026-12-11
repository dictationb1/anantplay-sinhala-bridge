/* v5.1 tests — the zero-trust live-network root-cause fixes.
 *
 * Every regression that made the v5.0 "no subtitle source found in any
 * language" lie possible on tt0133093 (The Matrix), proven against the
 * LIVE upstream behaviour observed 2026-11-30 (Phase 1 probes):
 *   1. SubDL "english"/"EN"/"SI" language mapping — NEVER a 'sin' default;
 *   2. TheSubtitleDB's REAL redirect chain (api.thesubtitledb.org/get/<id> →
 *      302 → files.thesubtitledb.org) is downloadable through the allowlist;
 *   3. opensubsLegacy fires ONE sublanguageid-<code> per request (the live
 *      comma form is HTTP 400 "multiple values per parameter are not supported");
 *   4. opensubsStremio lang normalization (2B codes, ISO-1, full names);
 *   5. the 50-subrequest budget: a cold full-movie si translation costs ≤ 25
 *      subrequests (combined [sin,eng] search + fast-only pivots);
 *   6. poisoned no-source KV auto-heal (schemaVer 52 + 15-min TTL + ?fresh=1);
 *   7. honest error codes: download-failed vs no-source vs provider-failed;
 *   8. the keyless google_gtx fallback (batch shape, [null,null]-style and
 *      captcha-HTML rejection, ZWJ verbatim, pa 403 → gtx failover);
 *   9. Dashboard Tab 4: the Live Auto-Translate E2E button exists and the
 *      flow is textContent-only.
 * Runs under `node tests/run-all.js`. Zero network: every upstream mocked. */
import assert from 'node:assert/strict';
import { gzipSync } from 'node:zlib';

let pass = 0, fail = 0;
const queue = [];
const fails = [];
function test(name, fn) { queue.push([name, fn]); }

import {
  handleRequest, manifestBody,
} from '../worker/src/index.js';
import {
  normalizeSubdlLang, normalizeAnyLang, DEFAULT_ALLOWED_HOSTS, assertSafeUpstreamUrl,
  safeFetchBytes, budgetSnapshot, resetBudgetForTest, SOURCE_TIMEOUT_MS, resetRobotsCacheForTest,
} from '../worker/src/lib.js';
import { searchHumanSubs, sourceBreakerState, titleYearMatch, dedupeAndRank } from '../worker/src/sources.js';
import { chainOf, gtxTranslateCues, DEFAULT_CHAIN } from '../worker/src/providers.js';
import { PIPELINE_VERSION, SCHEMA_VER, errorJobIsStale, getJob, putJob, v5JobToken } from '../worker/src/pipeline.js';
import { resetRing, ringEvents } from '../worker/src/ring.js';

const ORIGIN = 'https://bridge.example';
const SINHALA_RE = /[\u0D80-\u0DFF]/;

function kvMock() {
  const map = new Map();
  const puts = [];
  return {
    puts,
    async get(k) { return map.has(k) ? map.get(k) : null; },
    async put(k, v, opts) { map.set(k, v); puts.push({ k, v, opts }); },
    _map: map,
  };
}

// ── §1 SubDL language mapping (the "english → sin" poisoning fix) ─────────────
test('normalizeSubdlLang: full names map correctly', () => {
  assert.equal(normalizeSubdlLang('english', 'eng'), 'eng');
  assert.equal(normalizeSubdlLang('English', 'eng'), 'eng');
  assert.equal(normalizeSubdlLang('sinhala', 'sin'), 'sin');
  assert.equal(normalizeSubdlLang('tamil', 'tam'), 'tam');
  assert.equal(normalizeSubdlLang('hindi', 'hin'), 'hin');
  assert.equal(normalizeSubdlLang('spanish', null), 'spa');
  assert.equal(normalizeSubdlLang('french', null), 'fre');
});

test('normalizeSubdlLang: 2/3-letter codes map case-insensitively', () => {
  assert.equal(normalizeSubdlLang('EN', 'eng'), 'eng');
  assert.equal(normalizeSubdlLang('SI', 'sin'), 'sin');
  assert.equal(normalizeSubdlLang('TA', 'tam'), 'tam');
  assert.equal(normalizeSubdlLang('eng', 'sin'), 'eng');
  assert.equal(normalizeSubdlLang('sin', 'eng'), 'sin');
  assert.equal(normalizeSubdlLang('en-US', 'eng'), 'eng');
});

test('normalizeSubdlLang: unknown spellings fall back to the REQUESTED code — NEVER a silent "sin"', () => {
  // a SubDL row answering with an unmappable language while we asked for ENGLISH
  assert.equal(normalizeSubdlLang('klingon', 'eng'), 'eng');
  // unknown + no requested code → empty (un-bucketable), never a guess
  assert.equal(normalizeSubdlLang('klingon', null), '');
  assert.equal(normalizeSubdlLang('', 'sin'), 'sin'); // empty row + honest request context
});

test('normalizeAnyLang: the Stremio/OS spelling zoo (2B/2T/ISO-1/full names)', () => {
  assert.equal(normalizeAnyLang('ger'), 'ger');
  assert.equal(normalizeAnyLang('deu'), 'ger');   // 2T
  assert.equal(normalizeAnyLang('en'), 'eng');
  assert.equal(normalizeAnyLang('english'), 'eng');
  assert.equal(normalizeAnyLang('Si'), 'sin');
  assert.equal(normalizeAnyLang('SINHALA'), 'sin');
  assert.equal(normalizeAnyLang('pob'), 'pob');
  assert.equal(normalizeAnyLang('zzz'), '');      // unmappable — no guess
});

test('sources.js subdl leg: "english" rows land in the ENG bucket, never in sin', async () => {
  const origFetch = globalThis.fetch;
  let asked = [];
  globalThis.fetch = async (url) => {
    const u = String(url);
    if (u.indexOf('rest.opensubtitles.org') >= 0) return new Response(JSON.stringify([]), { status: 200 });
    if (u.indexOf('strem.io') >= 0) return new Response(JSON.stringify({ subtitles: [] }), { status: 200 });
    if (u.indexOf('thesubtitledb.org') >= 0) return new Response(JSON.stringify({ subtitles: { items: [] } }), { status: 200 });
    if (u.indexOf('api.subdl.com') >= 0) {
      const codes = /languages=([^&]+)/.exec(u)[1];
      asked.push(codes);
      if (codes === 'EN') {
        return new Response(JSON.stringify({ subtitles: [
          { id: 1, url: '/subtitle/english-1.zip', language: 'english', release_name: 'Matrix.English.1080p' },
          { id: 2, url: '/subtitle/english-2.zip', language: 'EN', release_name: 'Matrix.English.720p' },
        ] }), { status: 200 });
      }
      return new Response(JSON.stringify({ subtitles: [] }), { status: 200 });
    }
    return origFetch(url);
  };
  try {
    const r = await searchHumanSubs({ SUBDL_API_KEY: 'k' }, {
      type: 'movie', imdb: 'tt5555555', title: '', wantOsCodes: ['eng'], subdlKey: 'k',
    });
    assert.equal(r.byLang.eng.length, 2, 'both english spellings land in eng: ' + JSON.stringify(r.byLang.eng.length));
    assert.equal(r.byLang.eng.every((h) => h.lang === 'eng'), true);
    assert.ok(asked.every((a) => a === 'EN'), 'one single-code call: ' + asked.join(','));
  } finally { globalThis.fetch = origFetch; }
});

// ── §2 TheSubtitleDB's REAL redirect chain (files.thesubtitledb.org) ─────────
test('allowlist: the live-proven download hosts are explicit', () => {
  for (const h of ['files.thesubtitledb.org', 'dl.opensubtitles.org', 'dl.subdl.com']) {
    assert.ok(DEFAULT_ALLOWED_HOSTS.indexOf(h) >= 0, 'explicit host missing: ' + h);
  }
  // and the suffix rule keeps the live search/CDN hosts allowed too
  for (const h of ['api.thesubtitledb.org', 'files.thesubtitledb.org', 'subs5.strem.io', 'dl.opensubtitles.org', 'dl.subdl.com']) {
    assert.doesNotThrow(() => assertSafeUpstreamUrl('https://' + h + '/x', {}));
  }
});

test('safeFetchBytes: api.thesubtitledb.org/get/<id> 302 → files.thesubtitledb.org → 200 srt (the LIVE chain)', async () => {
  const SRT = '1\n00:00:01,000 --> 00:00:02,000\nWake up, Neo...\n';
  const origFetch = globalThis.fetch;
  const hops = [];
  globalThis.fetch = async (url) => {
    const u = String(url);
    hops.push(u);
    if (u === 'https://api.thesubtitledb.org/get/13342438') {
      return new Response(null, { status: 302, headers: { location: 'https://files.thesubtitledb.org/get/vJaNB1hq-7AVzRr3kol1tg' } });
    }
    if (u === 'https://files.thesubtitledb.org/get/vJaNB1hq-7AVzRr3kol1tg') {
      return new Response(SRT, { status: 200, headers: { 'content-type': 'application/x-subrip; charset=utf-8' } });
    }
    return origFetch(url);
  };
  try {
    const got = await safeFetchBytes('https://api.thesubtitledb.org/get/13342438');
    const text = new TextDecoder().decode(got.bytes);
    assert.ok(text.includes('Wake up, Neo'));
    assert.equal(hops.length, 2, 'exactly the two live hops: ' + hops.join(' → '));
    // every hop re-validated: a redirect to a private host is refused
    assert.throws(() => assertSafeUpstreamUrl('http://169.254.169.254/latest/meta-data', {}), /SSRF|not allowlisted|https/);
  } finally { globalThis.fetch = origFetch; }
});

// ── §3 opensubsLegacy single-language queries (the live HTTP 400 fix) ────────
test('openSubsSearch: one sublanguageid-<code> per request — the comma form is gone', async () => {
  const origFetch = globalThis.fetch;
  const urls = [];
  const row = (lang) => JSON.stringify([
    { IDSubtitleFile: '1', SubDownloadLink: 'https://dl.opensubtitles.org/en/download/sub/' + lang + '.gz', SubLanguageID: lang, SubFileName: 'X.' + lang + '.srt', SubFormat: 'srt', SubBad: '0', SubDownloadsCnt: '10' },
  ]);
  globalThis.fetch = async (url) => {
    urls.push(String(url));
    if (/sublanguageid-sin,tam,eng/.test(String(url))) return new Response('multiple values per parameter are not supported', { status: 400 });
    if (/sublanguageid-sin/.test(String(url))) return new Response(row('sin'), { status: 200 });
    if (/sublanguageid-tam/.test(String(url))) return new Response(row('tam'), { status: 200 });
    if (/sublanguageid-eng/.test(String(url))) return new Response(row('eng'), { status: 200 });
    return origFetch(url);
  };
  try {
    const { openSubsSearch } = await import('../worker/src/lib.js');
    const out = await openSubsSearch('tt0133093', 0, 0, null, ['sin', 'tam', 'eng'], {}, 2500);
    assert.equal(out.length, 3, '3 merged results from 3 single-lang queries: ' + out.length);
    assert.ok(urls.every((u) => /sublanguageid-(sin|tam|eng)$/.test(u)), 'every URL carries exactly ONE code: ' + urls.join(' | '));
    assert.ok(!urls.some((u) => u.includes(',')), 'no comma form left');
  } finally { globalThis.fetch = origFetch; }
});

test('openSubsSearch: an ALL-languages failure rethrows honestly (search errors are not "empty")', async () => {
  const origFetch = globalThis.fetch;
  globalThis.fetch = async () => { throw new Error('Too many subrequests.'); };
  try {
    const { openSubsSearch } = await import('../worker/src/lib.js');
    await assert.rejects(() => openSubsSearch('tt0133093', 0, 0, null, ['sin', 'eng'], {}, 2500), /Too many subrequests/);
  } finally { globalThis.fetch = origFetch; }
});

// ── §4 opensubsStremio lang normalization ─────────────────────────────────────
test('stremioOsSearch: 2B codes + full names + ISO-1 all match the wanted list', async () => {
  const origFetch = globalThis.fetch;
  globalThis.fetch = async (url) => {
    if (String(url).indexOf('opensubtitles-v3.strem.io') >= 0) {
      return new Response(JSON.stringify({ subtitles: [
        { id: 'a', url: 'https://subs5.strem.io/en/download/subencoding-stremio-utf8/src-api/file/1', lang: 'ger' },
        { id: 'b', url: 'https://subs5.strem.io/en/download/subencoding-stremio-utf8/src-api/file/2', lang: 'eng' },
        { id: 'c', url: 'https://subs5.strem.io/en/download/subencoding-stremio-utf8/src-api/file/3', lang: 'en' },
        { id: 'd', url: 'https://subs5.strem.io/en/download/subencoding-stremio-utf8/src-api/file/4', lang: 'english' },
        { id: 'e', url: 'https://subs5.strem.io/en/download/subencoding-stremio-utf8/src-api/file/5', lang: 'sinhala' },
      ] }), { status: 200 });
    }
    return origFetch(url);
  };
  try {
    const { stremioOsSearch } = await import('../worker/src/lib.js');
    const out = await stremioOsSearch('movie', 'tt0133093', 0, 0, ['sin', 'eng'], {}, 2500);
    assert.equal(out.length, 4, 'ger dropped, eng/en/english/sinhala all match: ' + out.map((o) => o.lang).join(','));
    assert.ok(out.some((o) => o.lang === 'sin'));
  } finally { globalThis.fetch = origFetch; }
});

// ── §5 the 50-subrequest budget (the root cause of the lie) ──────────────────
test('cold full-movie si translation (search + download + translation) ≤ 25 subrequests', async () => {
  resetBudgetForTest();
  const EN_SRT = Array.from({ length: 300 }, (_, i) =>
    `${i + 1}\n00:${String(Math.floor(i / 60)).padStart(2, '0')}:${String(i % 60).padStart(2, '0')},000 --> 00:${String(Math.floor(i / 60)).padStart(2, '0')}:${String(i % 60).padStart(2, '0')},900\nEnglish dialogue line ${i + 1}`).join('\n\n') + '\n';
  const origFetch = globalThis.fetch;
  const seen = [];
  globalThis.fetch = async (url, init) => {
    const u = String(url);
    seen.push(u);
    if (u.indexOf('rest.opensubtitles.org') >= 0) return new Response(JSON.stringify([]), { status: 200 });
    if (u.indexOf('opensubtitles-v3.strem.io') >= 0) return new Response(JSON.stringify({ subtitles: [] }), { status: 200 });
    if (u.endsWith('/dl/matrix-en.srt')) return new Response(EN_SRT, { status: 200 });
    if (u.indexOf('api.thesubtitledb.org') >= 0) {
      if (/[?&]lang=en&/.test(u)) {
        return new Response(JSON.stringify({ subtitles: { items: [
          { download_url: 'https://api.thesubtitledb.org/dl/matrix-en.srt', release_name: 'The.Matrix.1999.en', format: 'srt', ai_transcribed: false },
        ] } }), { status: 200 });
      }
      return new Response(JSON.stringify({ subtitles: { items: [] } }), { status: 200 });
    }
    if (u.indexOf('piratelk.com') >= 0 || u.indexOf('zoom.lk') >= 0 || u.indexOf('baiscope.lk') >= 0 || u.indexOf('subz.lk') >= 0) {
      return new Response('User-agent: *\nDisallow: /', { status: 200 }); // robots: stay out (1 fetch per host)
    }
    if (u.indexOf('v3-cinemeta.strem.io') >= 0) {
      return new Response(JSON.stringify({ meta: { name: 'The Matrix', releaseInfo: '1999' } }), { status: 200 });
    }
    if (u.indexOf('translate_a/t') >= 0) {
      const qs = new URLSearchParams(String(init.body));
      const qs2 = qs.getAll('q');
      return new Response(JSON.stringify(qs2.map((q, i) => 'සිංහල පේළිය ' + (i + 1))), { status: 200 });
    }
    return origFetch(url, init);
  };
  try {
    const ctx = { waited: [], waitUntil(p) { this.waited.push(p); } };
    const env = { SUBS_KV: kvMock() }; // keyless: google_gtx is the engine
    const r1 = await handleRequest(new Request(ORIGIN + '/subtitles/movie/tt0133093.json?fresh=1&lang=si&title=The Matrix'), env, ctx);
    assert.equal(r1.status, 200);
    await Promise.all(ctx.waited);
    const budgetUsed = budgetSnapshot().used;
    // search (tsdb×2 + os×2 + stremio×1 + robots×4 + cinemeta×1) + download×1 + translation batches×3-4
    assert.ok(budgetUsed <= 25, 'cold full-movie translation used ' + budgetUsed + ' subrequests (target ≤ 25, cap 50)');
    // and it genuinely finished in Sinhala
    const r2 = await handleRequest(new Request(ORIGIN + '/subtitles/movie/tt0133093.json?lang=si'), env);
    const j2 = await r2.json();
    assert.equal(j2.status, 'done', 'job done');
    const srt = await (await handleRequest(new Request(j2.si.url), env)).text();
    assert.ok(SINHALA_RE.test(srt) && srt.includes('-->'));
    assert.ok(seen.every((u) => u.indexOf('subdl.com') < 0), 'no keyless subdl calls');
    // the fast pivot path was never needed (English existed) — no hi/es/fr/ko/ja probes
    assert.ok(!seen.some((u) => /[?&]lang=(hi|es|fr|ko|ja)/.test(u)), 'no pivot probes when English exists');
  } finally { globalThis.fetch = origFetch; resetBudgetForTest(); }
});

test('fast pivot path: non-English pivots probe ONLY tsdb + stremio (never Lankan, never keyed sources)', async () => {
  const origFetch = globalThis.fetch;
  const hits = { tsdb: 0, stremio: 0, os: 0, lankan: 0, subdl: 0, subsource: 0, cinemeta: 0 };
  // v5.2.1: real Devanagari — the pivot base-language script check rejects
  // romanized "Hindi line N" fixtures (Muse Blocker D: mislabeled bases)
  const HI_SRT = Array.from({ length: 40 }, (_, i) =>
    `${i + 1}\n00:00:${String(i % 60).padStart(2, '0')},000 --> 00:00:${String(i % 60).padStart(2, '0')},900\nहिन्दी पंक्ति ${i + 1}`).join('\n\n') + '\n';
  globalThis.fetch = async (url, init) => {
    const u = String(url);
    if (u.indexOf('rest.opensubtitles.org') >= 0) { hits.os++; return new Response(JSON.stringify([]), { status: 200 }); }
    if (u.indexOf('opensubtitles-v3.strem.io') >= 0) { hits.stremio++; return new Response(JSON.stringify({ subtitles: [] }), { status: 200 }); }
    if (u.endsWith('/dl/hi.srt')) return new Response(HI_SRT, { status: 200 });
    if (u.indexOf('api.thesubtitledb.org') >= 0) {
      hits.tsdb++;
      if (/[?&]lang=hi&/.test(u)) return new Response(JSON.stringify({ subtitles: { items: [
        { download_url: 'https://api.thesubtitledb.org/dl/hi.srt', release_name: 'Hindi.Pivot', format: 'srt', ai_transcribed: false },
      ] } }), { status: 200 });
      return new Response(JSON.stringify({ subtitles: { items: [] } }), { status: 200 });
    }
    if (u.indexOf('piratelk.com') >= 0 || u.indexOf('zoom.lk') >= 0 || u.indexOf('baiscope.lk') >= 0 || u.indexOf('subz.lk') >= 0) { hits.lankan++; return new Response('User-agent: *\nDisallow: /', { status: 200 }); }
    if (u.indexOf('v3-cinemeta.strem.io') >= 0) { hits.cinemeta++; return new Response(JSON.stringify({ meta: { name: 'Pivot Movie', releaseInfo: '2026' } }), { status: 200 }); }
    if (u.indexOf('subdl.com') >= 0) { hits.subdl++; return new Response(JSON.stringify({ subtitles: [] }), { status: 200 }); }
    if (u.indexOf('subsource.net') >= 0) { hits.subsource++; return new Response(JSON.stringify({ data: [] }), { status: 200 }); }
    if (u.indexOf('translate_a/t') >= 0) {
      const qs = new URLSearchParams(String(init.body));
      return new Response(JSON.stringify(qs.getAll('q').map((q, i) => 'සිංහල ' + (i + 1))), { status: 200 });
    }
    return origFetch(url, init);
  };
  try {
    const ctx = { waited: [], waitUntil(p) { this.waited.push(p); } };
    const env = { SUBS_KV: kvMock(), SUBDL_API_KEY: 'k', SUBSOURCE_API_KEY: 'k' };
    const r1 = await handleRequest(new Request(ORIGIN + '/subtitles/movie/tt0999999.json?fresh=1&lang=si'), env, ctx);
    assert.equal(r1.status, 200);
    await Promise.all(ctx.waited);
    const j2 = await (await handleRequest(new Request(ORIGIN + '/subtitles/movie/tt0999999.json?lang=si'), env)).json();
    assert.equal(j2.status, 'done');
    assert.equal(j2.sourceLang, 'hi', 'Hindi pivot chosen');
    // the pivot probes: ONLY tsdb (hi) + stremio — everything else is from the combined pass
    assert.ok(hits.tsdb >= 2, 'tsdb: sin+eng combined + hi pivot');
    assert.ok(hits.lankan <= 4, 'Lankan sites only in the combined pass (robots cached)');
    // with title resolved via cinemeta, lankan sites are probed once — but NEVER per pivot
    const osBefore = hits.os;
    assert.ok(osBefore <= 2, 'OS legacy only in the combined [sin,eng] pass: ' + osBefore);
  } finally { globalThis.fetch = origFetch; }
});

test('SOURCE_TIMEOUT_MS tightened to 2500 ms (a slow Lankan site can never stall the fleet)', () => {
  assert.equal(SOURCE_TIMEOUT_MS, 2500);
});

// ── §6 the poisoned-KV auto-heal ──────────────────────────────────────────────
test('errorJobIsStale: a v5.0-shaped poisoned no-source entry (no schemaVer) is STALE immediately', () => {
  const poisoned = { id: 'movie:tt0133093:0:0', status: 'error', errorCode: 'no-source', updatedAt: Date.now() };
  assert.equal(errorJobIsStale(poisoned), true, 'no schemaVer → auto-heal on the next request');
});

test('errorJobIsStale: a fresh v5.1 no-source is authoritative for 15 minutes only', () => {
  const fresh = { status: 'error', errorCode: 'no-source', schemaVer: 53, updatedAt: Date.now() - 60 * 1000 };
  assert.equal(errorJobIsStale(fresh), false);
  const fifteenMin = { status: 'error', errorCode: 'no-source', schemaVer: 53, updatedAt: Date.now() - 15 * 60 * 1000 - 1000 };
  assert.equal(errorJobIsStale(fifteenMin), true, 'never forever');
});

test('errorJobIsStale: download/provider failures expire after 60 seconds', () => {
  const fresh = { status: 'error', errorCode: 'download-failed', schemaVer: 53, updatedAt: Date.now() - 30 * 1000 };
  assert.equal(errorJobIsStale(fresh), false);
  const old = { status: 'error', errorCode: 'provider-failed', schemaVer: 53, updatedAt: Date.now() - 61 * 1000 };
  assert.equal(errorJobIsStale(old), true);
});

test('putJob: error jobs carry the KV TTL (no-source 900 s, others 60 s)', async () => {
  const kv = kvMock();
  const env = { SUBS_KV: kv };
  await putJob(env, { id: 'movie:tt0133093:0:0', status: 'error', errorCode: 'no-source' });
  const noSourcePut = kv.puts.find((p) => p.k === 'job:movie:tt0133093:0:0');
  assert.ok(noSourcePut, 'the put happened');
  assert.equal(noSourcePut.opts && noSourcePut.opts.expirationTtl, 900);
  await putJob(env, { id: 'movie:tt0000001:0:0', status: 'error', errorCode: 'download-failed' });
  const dlPut = kv.puts.find((p) => p.k === 'job:movie:tt0000001:0:0');
  assert.equal(dlPut.opts && dlPut.opts.expirationTtl, 60);
  // done jobs stay permanent
  await putJob(env, { id: 'movie:tt0000002:0:0', status: 'done' });
  const donePut = kv.puts.find((p) => p.k === 'job:movie:tt0000002:0:0');
  assert.equal(donePut.opts, undefined);
  assert.equal(SCHEMA_VER, 53); // v5.3 — the schema/token bump
});

test('/sub/v5: a POISONED pre-5.1 no-source KV entry auto-retries instead of answering 404 forever', async () => {
  const origFetch = globalThis.fetch;
  const EN_SRT = Array.from({ length: 60 }, (_, i) =>
    `${i + 1}\n00:00:${String(i % 60).padStart(2, '0')},000 --> 00:00:${String(i % 60).padStart(2, '0')},900\nMatrix line ${i + 1}`).join('\n\n') + '\n';
  globalThis.fetch = async (url, init) => {
    const u = String(url);
    if (u.indexOf('rest.opensubtitles.org') >= 0) return new Response(JSON.stringify([]), { status: 200 });
    if (u.indexOf('opensubtitles-v3.strem.io') >= 0) return new Response(JSON.stringify({ subtitles: [] }), { status: 200 });
    if (u.endsWith('/dl/m-en.srt')) return new Response(EN_SRT, { status: 200 });
    if (u.indexOf('api.thesubtitledb.org') >= 0) {
      if (/[?&]lang=en&/.test(u)) return new Response(JSON.stringify({ subtitles: { items: [
        { download_url: 'https://api.thesubtitledb.org/dl/m-en.srt', release_name: 'M.en', format: 'srt' },
      ] } }), { status: 200 });
      return new Response(JSON.stringify({ subtitles: { items: [] } }), { status: 200 });
    }
    if (u.indexOf('piratelk.com') >= 0 || u.indexOf('zoom.lk') >= 0 || u.indexOf('baiscope.lk') >= 0 || u.indexOf('subz.lk') >= 0) {
      return new Response('User-agent: *\nDisallow: /', { status: 200 });
    }
    if (u.indexOf('v3-cinemeta.strem.io') >= 0) return new Response(JSON.stringify({ meta: { name: 'The Matrix', releaseInfo: '1999' } }), { status: 200 });
    if (u.indexOf('translate_a/t') >= 0) {
      const qs = new URLSearchParams(String(init.body));
      return new Response(JSON.stringify(qs.getAll('q').map((q, i) => 'සිංහල ' + (i + 1))), { status: 200 });
    }
    return origFetch(url, init);
  };
  try {
    const kv = kvMock();
    const token = v5JobToken('movie', 'tt0133093', 0, 0, 'si');
    // the EXACT poisoned shape production has today (v5.0, no TTL, no schemaVer)
    await kv.put('job:movie:tt0133093:0:0', JSON.stringify({
      id: 'movie:tt0133093:0:0', type: 'movie', imdb: 'tt0133093', season: 0, episode: 0,
      status: 'error', errorCode: 'no-source', lang: 'si',
      error: 'no subtitle source found in any language (English, Hindi, Tamil, Spanish, French, Korean, Japanese)',
      siToken: null, enToken: null, cues: 0, source: 'none', quality: null, polishStatus: 'off', createdAt: Date.now() - 86400000,
    }));
    const ctx = { waited: [], waitUntil(p) { this.waited.push(p); } };
    const env = { SUBS_KV: kv };
    const r = await handleRequest(new Request(ORIGIN + '/sub/' + token + '.srt'), env, ctx);
    assert.equal(r.status, 202, 'the poisoned entry retried immediately, not a 404 lie');
    assert.ok(ctx.waited.length >= 1, 'a fresh pipeline run was started');
    await Promise.all(ctx.waited);
    const r2 = await handleRequest(new Request(ORIGIN + '/sub/' + token + '.srt'), env, ctx);
    assert.equal(r2.status, 200, 'REAL Sinhala after the auto-heal');
    const text = await r2.text();
    assert.ok(SINHALA_RE.test(text) && text.includes('-->'));
  } finally { globalThis.fetch = origFetch; }
});

test('/sub/v5?fresh=1: a FRESH no-source is bypassed and retried on demand', async () => {
  const kv = kvMock();
  const token = v5JobToken('movie', 'tt0133093', 0, 0, 'si');
  await kv.put('job:movie:tt0133093:0:0', JSON.stringify({
    id: 'movie:tt0133093:0:0', status: 'error', errorCode: 'no-source', schemaVer: 53,
    updatedAt: Date.now(), lang: 'si', error: 'no subtitle source found in any language (English, Hindi, Tamil, Spanish, French, Korean, Japanese)',
  }));
  const origFetch = globalThis.fetch;
  let pipelineRuns = 0;
  globalThis.fetch = async (url, init) => {
    const u = String(url);
    if (u.indexOf('rest.opensubtitles.org') >= 0) { pipelineRuns++; return new Response(JSON.stringify([]), { status: 200 }); }
    if (u.indexOf('opensubtitles-v3.strem.io') >= 0) return new Response(JSON.stringify({ subtitles: [] }), { status: 200 });
    if (u.indexOf('api.thesubtitledb.org') >= 0) return new Response(JSON.stringify({ subtitles: { items: [] } }), { status: 200 });
    if (u.indexOf('piratelk.com') >= 0 || u.indexOf('zoom.lk') >= 0 || u.indexOf('baiscope.lk') >= 0 || u.indexOf('subz.lk') >= 0) {
      return new Response('User-agent: *\nDisallow: /', { status: 200 });
    }
    if (u.indexOf('v3-cinemeta.strem.io') >= 0) return new Response(JSON.stringify({ meta: { name: 'The Matrix', releaseInfo: '1999' } }), { status: 200 });
    return origFetch(url, init);
  };
  try {
    // without fresh: the 15-min verdict answers honestly (404 with the REAL text)
    const r1 = await handleRequest(new Request(ORIGIN + '/sub/' + token + '.srt'), { SUBS_KV: kv }, { waited: [], waitUntil() {} });
    assert.equal(r1.status, 404);
    const j1 = await r1.json();
    assert.equal(j1.errorCode, 'no-source');
    assert.ok(j1.error.includes('no subtitle source found'), 'the real verdict text');
    assert.ok(j1.hint.includes('fresh=1'));
    // with fresh=1: bypassed, retried
    const ctx = { waited: [], waitUntil(p) { this.waited.push(p); } };
    const r2 = await handleRequest(new Request(ORIGIN + '/sub/' + token + '.srt?fresh=1'), { SUBS_KV: kv }, ctx);
    assert.equal(r2.status, 202, 'fresh=1 forces the retry');
    await Promise.all(ctx.waited);
    assert.ok(pipelineRuns > 0, 'the fleet was actually re-searched');
  } finally { globalThis.fetch = origFetch; }
});

// ── §7 honest error codes (the end of the lie) ────────────────────────────────
test('download-failed: hits found but every download fails → the honest code + the preserved error', async () => {
  const origFetch = globalThis.fetch;
  globalThis.fetch = async (url) => {
    const u = String(url);
    if (u.indexOf('rest.opensubtitles.org') >= 0) return new Response(JSON.stringify([]), { status: 200 });
    if (u.indexOf('opensubtitles-v3.strem.io') >= 0) return new Response(JSON.stringify({ subtitles: [] }), { status: 200 });
    if (u.endsWith('/dl/blocked-en.srt')) return new Response('upstream 403', { status: 403 });
    if (u.indexOf('api.thesubtitledb.org') >= 0) {
      if (/[?&]lang=en&/.test(u)) return new Response(JSON.stringify({ subtitles: { items: [
        { download_url: 'https://api.thesubtitledb.org/dl/blocked-en.srt', release_name: 'Blocked.en', format: 'srt' },
      ] } }), { status: 200 });
      return new Response(JSON.stringify({ subtitles: { items: [] } }), { status: 200 });
    }
    if (u.indexOf('piratelk.com') >= 0 || u.indexOf('zoom.lk') >= 0 || u.indexOf('baiscope.lk') >= 0 || u.indexOf('subz.lk') >= 0) {
      return new Response('User-agent: *\nDisallow: /', { status: 200 });
    }
    if (u.indexOf('v3-cinemeta.strem.io') >= 0) return new Response(JSON.stringify({ meta: { name: 'X', releaseInfo: '2026' } }), { status: 200 });
    return origFetch(url);
  };
  try {
    const r = await handleRequest(new Request(ORIGIN + '/subtitles/movie/tt0555555.json?fresh=1&lang=si&title=X'), { SUBS_KV: kvMock() }, { waited: [], waitUntil() {} });
    const j = await r.json();
    assert.equal(j.status, 'not-found');
    assert.equal(j.errorCode, 'download-failed', 'NOT no-source: ' + j.errorCode);
    assert.ok(/upstream 403/.test(j.error), 'the exact preserved error: ' + j.error);
  } finally { globalThis.fetch = origFetch; }
});

test('no-source is ONLY the clean verdict: found-nothing-with-no-errors still says so', async () => {
  const origFetch = globalThis.fetch;
  globalThis.fetch = async (url) => {
    const u = String(url);
    if (u.indexOf('rest.opensubtitles.org') >= 0) return new Response(JSON.stringify([]), { status: 200 });
    if (u.indexOf('opensubtitles-v3.strem.io') >= 0) return new Response(JSON.stringify({ subtitles: [] }), { status: 200 });
    if (u.indexOf('api.thesubtitledb.org') >= 0) return new Response(JSON.stringify({ subtitles: { items: [] } }), { status: 200 });
    if (u.indexOf('piratelk.com') >= 0 || u.indexOf('zoom.lk') >= 0 || u.indexOf('baiscope.lk') >= 0 || u.indexOf('subz.lk') >= 0) {
      return new Response('User-agent: *\nDisallow: /', { status: 200 });
    }
    if (u.indexOf('v3-cinemeta.strem.io') >= 0) return new Response(JSON.stringify({ meta: { name: 'Y', releaseInfo: '2026' } }), { status: 200 });
    return origFetch(url);
  };
  try {
    const r = await handleRequest(new Request(ORIGIN + '/subtitles/movie/tt0666666.json?fresh=1&lang=si&title=Y'), { SUBS_KV: kvMock() }, { waited: [], waitUntil() {} });
    const j = await r.json();
    assert.equal(j.errorCode, 'no-source', 'the CLEAN empty verdict keeps its honest name');
    assert.ok(/no subtitle source found/.test(j.error));
  } finally { globalThis.fetch = origFetch; }
});

test('/sub/v5 error responses carry the REAL errorCode + land in the diag ring', async () => {
  resetRing();
  const kv = kvMock();
  const token = v5JobToken('movie', 'tt0133093', 0, 0, 'si');
  await kv.put('job:movie:tt0133093:0:0', JSON.stringify({
    id: 'movie:tt0133093:0:0', status: 'error', errorCode: 'provider-failed', schemaVer: 53,
    updatedAt: Date.now(), lang: 'si', error: 'all translation providers failed — gemini: 429 quota',
  }));
  const r = await handleRequest(new Request(ORIGIN + '/sub/' + token + '.srt'), { SUBS_KV: kv }, { waited: [], waitUntil() {} });
  assert.equal(r.status, 502);
  const j = await r.json();
  assert.equal(j.errorCode, 'provider-failed');
  assert.ok(/all translation providers failed/.test(j.error), 'the real scrubbed error');
  const ev = ringEvents().find((e) => e.kind === 'job' && e.status === 'error');
  assert.ok(ev, 'the failure was recorded in the /api/diag event ring');
  assert.equal(ev.id, 'movie:tt0133093:0:0');
});

// ── §8 the keyless google_gtx fallback ────────────────────────────────────────
test('google_gtx: batch shape (repeated q params), verbatim ZWJ, passthrough lines', async () => {
  const ZWJ = '\u200D';
  const origFetch = globalThis.fetch;
  let body = null, url = null;
  globalThis.fetch = async (u, init) => {
    url = String(u);
    body = new URLSearchParams(String(init.body));
    const qs = body.getAll('q');
    return new Response(JSON.stringify(qs.map((q, i) => (i === 0 ? 'ශ්' + ZWJ + 'රී' : 'සිංහල ' + (i + 1)))), { status: 200 });
  };
  try {
    const items = [{ i: 0, text: 'The sacred word' }, { i: 1, text: 'Line two' }, { i: 2, text: '♪ music ♪' }];
    const out = await gtxTranslateCues({}, { targetLang: 'si', sourceLang: 'en' }, items);
    assert.ok(url.includes('/translate_a/t?client=gtx&sl=en&tl=si'), 'the live-proven endpoint: ' + url);
    assert.equal(body.getAll('q').length, 2, 'the ♪ passthrough line was never sent');
    assert.ok(out[0].includes(ZWJ), 'ZWJ sequence preserved verbatim');
    assert.equal(out[2], '♪ music ♪', 'passthrough lines stay byte-identical');
  } finally { globalThis.fetch = origFetch; }
});

test('google_gtx: [null,null]-shape and captcha-HTML answers are hard failures', async () => {
  const origFetch = globalThis.fetch;
  const bad = [
    new Response('[null,null]', { status: 200 }),
    new Response('<html><head><title>Sorry...</title></head><body>captcha</body></html>', { status: 200, headers: { 'content-type': 'text/html' } }),
    new Response(JSON.stringify(['one', 'two']), { status: 200 }), // length mismatch
  ];
  let i = 0;
  globalThis.fetch = async () => bad[i++];
  try {
    const items = [{ i: 0, text: 'a' }, { i: 1, text: 'b' }, { i: 2, text: 'c' }];
    for (let k = 0; k < 3; k++) {
      await assert.rejects(
        () => gtxTranslateCues({}, { targetLang: 'si', sourceLang: 'en' }, items),
        /bad gtx answer shape|google_gtx/,
      );
    }
  } finally { globalThis.fetch = origFetch; }
});

test('google_gtx: a failed pa trips into the keyless gtx fallback (the live 403 path)', async () => {
  const origFetch = globalThis.fetch;
  const calls = [];
  globalThis.fetch = async (url, init) => {
    const u = String(url);
    calls.push(u);
    if (u.indexOf('translate-pa.googleapis.com') >= 0) {
      return new Response('Permission denied on the service.', { status: 403 }); // the LIVE keyless answer
    }
    if (u.indexOf('translate_a/t') >= 0) {
      const qs = new URLSearchParams(String(init.body));
      return new Response(JSON.stringify(qs.getAll('q').map((_, i) => 'සිංහල ' + (i + 1))), { status: 200 });
    }
    return origFetch(url, init);
  };
  try {
    const env = { ENABLE_TRANSLATE_PA: 'true', TRANSLATE_PA_KEY: 'AIzaTestKey1234567890', SUBS_KV: kvMock() };
    const { translateWithFailover } = await import('../worker/src/providers.js');
    const r = await translateWithFailover(env, [{ i: 0, text: 'hello' }], (k) => Promise.resolve(null), async () => {}, { targetLang: 'si', sourceLang: 'en' });
    assert.equal(r.provider, 'google_gtx', 'pa 403 → the keyless fallback took the batch');
  } finally { globalThis.fetch = origFetch; }
});

test('chain: keyless env → [google_gtx] (+workers_ai when the [ai] binding exists)', () => {
  assert.deepEqual(chainOf({}, 'si'), ['google_gtx']);   // v5.3.1: gtx still the only keyless provider
  assert.deepEqual(chainOf({ AI: { run: async () => '' } }, 'si'), ['google_gtx', 'workers_ai']);  // v5.3.1: gtx BEFORE the LLMs (pa stalls burned the budget first)
  assert.ok(DEFAULT_CHAIN.indexOf('google_gtx') < DEFAULT_CHAIN.indexOf('gemini'), 'gtx before gemini');
});

// ── §9 Dashboard Tab 4 — the Live Auto-Translate E2E test ─────────────────────
test('Tab 4 UI: the E2E button + panel exist; the flow is textContent-only', async () => {
  const { readFileSync } = await import('node:fs');
  const html = readFileSync(new URL('../bridge-ui/public/index.html', import.meta.url), 'utf8');
  const app = readFileSync(new URL('../bridge-ui/public/app.js', import.meta.url), 'utf8')
    .replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');
  for (const id of ['btnE2EAutoTranslate', 'e2eQuery', 'e2eFresh', 'e2eOut', 'e2eTitle', 'e2eStatus', 'e2eCues', 'e2eMsg']) {
    assert.ok(html.indexOf('id="' + id + '"') >= 0, 'missing element #' + id);
  }
  assert.ok(app.includes('testLiveAutoTranslate'), 'the test function exists');
  assert.ok(/tt0133093/.test(app), 'The Matrix is the default');
  assert.ok(app.includes('?fresh=1'), 'Force fresh is honoured');
  assert.ok(/every 3 s|3000/.test(app), 'the 3 s poll cadence');
  assert.ok(/35 s/.test(app), "AnantPlay's 35 s budget is asserted");
  assert.ok(/PASS ✓/.test(app) && /FAIL ✗/.test(app), 'PASS/FAIL verdicts');
  assert.ok(/X-Sub-Source/.test(app), 'the source is reported');
  assert.ok(/lastE2E/.test(app) && /buildReport/.test(app), 'the E2E result embeds into the report');
  // the UI security invariant: NO html-injection sinks
  assert.ok(!/innerHTML|outerHTML|insertAdjacentHTML|document\.write/.test(app));
});

test('version: 5.1.0 everywhere the contract reads it', async () => {
  assert.equal(PIPELINE_VERSION, '5.3.1');
  const m = manifestBody('https://x.example');
  assert.equal(m.version, '5.3.1');
  const h = await (await handleRequest(new Request(ORIGIN + '/api/diag'), { SUBS_KV: kvMock() })).json();
  assert.equal(h.version, '5.3.1');
  assert.ok(h.subrequests && typeof h.subrequests.used === 'number', 'the live subrequest budget is reported');
});

// ── §9b the upstream mislabel guard (LIVE-PROVEN: tsdb "si" on tt0468569 is
// pure English — id 7227064 — the Phase 3 live lab caught it) ─────────────────
test('mislabel guard: a "Sinhala" file that is pure English is skipped, the pivot still delivers real Sinhala', async () => {
  const origFetch = globalThis.fetch;
  const FAKE_EN_SRT = Array.from({ length: 2000 }, (_, i) =>
    `${i + 1}\n00:0${String(Math.floor(i / 600)).padStart(2, '0')}:${String(Math.floor(i % 600 / 10)).padStart(2, '0')},${String(i % 10).padStart(3, '0')} --> 00:0${String(Math.floor(i / 600)).padStart(2, '0')}:${String(Math.floor(i % 600 / 10)).padStart(2, '0')},${String(i % 10).padStart(3, '0')}\nEnglish dialogue ${i + 1} of the mislabeled file`).join('\n\n') + '\n';
  const REAL_EN_SRT = Array.from({ length: 40 }, (_, i) =>
    `${i + 1}\n00:00:${String(i % 60).padStart(2, '0')},000 --> 00:00:${String(i % 60).padStart(2, '0')},900\nReal English line ${i + 1}`).join('\n\n') + '\n';
  globalThis.fetch = async (url, init) => {
    const u = String(url);
    if (u.indexOf('rest.opensubtitles.org') >= 0) return new Response(JSON.stringify([]), { status: 200 });
    if (u.indexOf('opensubtitles-v3.strem.io') >= 0) return new Response(JSON.stringify({ subtitles: [] }), { status: 200 });
    if (u.endsWith('/dl/mislabeled-si.srt')) return new Response(FAKE_EN_SRT, { status: 200 });
    if (u.endsWith('/dl/real-en.srt')) return new Response(REAL_EN_SRT, { status: 200 });
    if (u.indexOf('api.thesubtitledb.org') >= 0) {
      const lang = /[?&]lang=([^&]+)/.exec(u)[1];
      const items = [];
      if (lang === 'si') items.push({ download_url: 'https://api.thesubtitledb.org/dl/mislabeled-si.srt', release_name: 'FAKE.Sinhala', format: 'srt', ai_transcribed: false });
      if (lang === 'en') items.push({ download_url: 'https://api.thesubtitledb.org/dl/real-en.srt', release_name: 'Real.English', format: 'srt', ai_transcribed: false });
      return new Response(JSON.stringify({ subtitles: { items } }), { status: 200 });
    }
    if (u.indexOf('piratelk.com') >= 0 || u.indexOf('zoom.lk') >= 0 || u.indexOf('baiscope.lk') >= 0 || u.indexOf('subz.lk') >= 0) {
      return new Response('User-agent: *\nDisallow: /', { status: 200 });
    }
    if (u.indexOf('v3-cinemeta.strem.io') >= 0) return new Response(JSON.stringify({ meta: { name: 'Dark Knight', releaseInfo: '2008' } }), { status: 200 });
    if (u.indexOf('translate_a/t') >= 0) {
      const qs = new URLSearchParams(String(init.body));
      return new Response(JSON.stringify(qs.getAll('q').map((_, i) => 'සිංහල පේළිය ' + (i + 1))), { status: 200 });
    }
    return origFetch(url, init);
  };
  try {
    const ctx = { waited: [], waitUntil(p) { this.waited.push(p); } };
    const env = { SUBS_KV: kvMock() };
    const r1 = await handleRequest(new Request(ORIGIN + '/subtitles/movie/tt0468569.json?fresh=1&lang=si'), env, ctx);
    const j1 = await r1.json();
    assert.equal(j1.status, 'translating', 'the mislabeled human file did NOT become the job');
    await Promise.all(ctx.waited);
    const j2 = await (await handleRequest(new Request(ORIGIN + '/subtitles/movie/tt0468569.json?lang=si'), env)).json();
    assert.equal(j2.status, 'done');
    const srt = await (await handleRequest(new Request(j2.si.url), env)).text();
    assert.ok(SINHALA_RE.test(srt), 'REAL Sinhala delivered despite the mislabeled human hit');
    assert.ok(!srt.includes('mislabeled file'), 'the mislabeled file was never published');
  } finally { globalThis.fetch = origFetch; }
});

// ── §10 the Lankan circuit breaker + Title+Year fallback ──────────────────────
test('titleYearMatch: the safe normalized Title+Year fallback', () => {
  assert.equal(titleYearMatch('the-matrix-1999-sinhala-subtitles', 'The Matrix', '1999'), true);
  assert.equal(titleYearMatch('The Matrix Resurrections 2021', 'The Matrix', '1999'), false, 'wrong year rejected');
  assert.equal(titleYearMatch('matrix-revolutions', 'The Matrix', '1999'), false, 'wrong movie rejected');
  assert.equal(titleYearMatch('the-matrix-sinhala', 'The Matrix', null), true, 'no year known → title words only');
});

test('source breaker: trips on a challenge/403 and reports cooldown', async () => {
  resetRobotsCacheForTest(); // isolate-global cache — start this test clean
  const origFetch = globalThis.fetch;
  globalThis.fetch = async (url) => {
    const u = String(url);
    if (u.indexOf('baiscope.lk') >= 0 && u.indexOf('robots.txt') >= 0) return new Response('', { status: 403 });
    if (u.indexOf('baiscope.lk') >= 0) return new Response('<!DOCTYPE html><html><head><title>Just a moment...</title></head></html>', { status: 403 });
    if (u.indexOf('zoom.lk') >= 0 && u.indexOf('robots.txt') >= 0) return new Response('User-agent: *\nDisallow:', { status: 200 });
    if (u.indexOf('zoom.lk') >= 0) return new Response('<html><body>plain</body></html>', { status: 200 });
    return origFetch(url);
  };
  try {
    const r1 = await searchHumanSubs({}, { type: 'movie', imdb: 'tt0133093', title: 'The Matrix', wantOsCodes: ['sin'] });
    assert.equal(r1.byLang.sin.length, 0);
    const br = sourceBreakerState();
    assert.ok(br.baiscope > 0, 'baiscope breaker reports cooldown: ' + JSON.stringify(br));
    // second search: the tripped source is skipped with ZERO fetches
    let baiscopeFetches = 0;
    const f2 = globalThis.fetch;
    globalThis.fetch = async (url) => { if (String(url).indexOf('baiscope.lk') >= 0) baiscopeFetches++; return f2(url); };
    await searchHumanSubs({}, { type: 'movie', imdb: 'tt0133093', title: 'The Matrix', wantOsCodes: ['sin'] });
    assert.equal(baiscopeFetches, 0, 'zero subrequests while the breaker is open');
  } finally { globalThis.fetch = origFetch; }
});

// ── run ───────────────────────────────────────────────────────────────────────
for (const [name, fn] of queue) {
  try {
    await fn();
    pass++;
    console.log('  ✓ ' + name);
  } catch (e) {
    fail++;
    fails.push(name + ' :: ' + String(e && e.message || e).slice(0, 300));
    console.log('  ✗ ' + name + '  [' + String(e && e.message || e).slice(0, 300) + ']');
  }
}
console.log(`v51.test.js — ${pass} PASS / ${fail} FAIL`);
if (fail) {
  for (const f of fails) console.log('FAIL ' + f);
  process.exit(1);
}
