/* v5.3 regression suite — the owner's 2026-12-09 playback-failure report.
 *
 * Every test here encodes a LIVE-REPRODUCED failure (reproduced against the
 * production v5.2.1 worker + curl on the real upstreams before the fix):
 *
 *   Owner A  · tt0111161 Shawshank  — the FIRST Sinhala entry (a
 *             dl.opensubtitles.org link) 502'd "upstream 401" while a working
 *             file sat right below it, and the SAME FXG release was listed
 *             TWICE (an .avi-suffixed twin defeated the dedupe key).
 *   Owner B  · tt15239678 Dune Part Two — the auto entry 202'd forever (job
 *             stalled at 2/3, provider 'pa', never resumed from the poll path).
 *   Owner C  · tt0903747:1:1 Breaking Bad S01E01 — all 3 human Sinhala entries
 *             502'd (one a Romanian file mislabeled 'sin' upstream).
 *   Owner D  · tt0903747:1:2 Breaking Bad S01E02 — the listing contained
 *             "Breaking_Bad_S01E01_Pilot_720p_…PSA.srt" (the OS legacy API
 *             answered a foreign-episode file; the bridge stamped it 'exact'
 *             on API trust).
 *   Owner G  · tt0000001/tt9999999 — unknown/no-source titles offered
 *             auto-translated entries (one even answered a "Rich Man Poor
 *             Woman" file from TheSubtitleDB's garbage rows).
 *
 * Run: node tests/v53.test.js  (also part of tests/run-all.js)
 */

import assert from 'node:assert';
import test from 'node:test';
import { gzipSync } from 'node:zlib';
import * as mod from '../worker/src/index.js';

const ORIGIN = 'https://bridge.example';

const { handleRequest, getJob } = mod;
const pipeline = await import('../worker/src/pipeline.js');
const { PIPELINE_VERSION, SCHEMA_VER, TOKEN_SCHEMA, TOKEN_SCHEMA_V, TRANSLATE_DEADLINE_MS, STALLED_MS, putJob, metaOf } = pipeline;
const sources = await import('../worker/src/sources.js');
const { dedupeAndRank } = sources;
const lib = await import('../worker/src/lib.js');
const { safeFetchBytes, isGzip, gunzipCapped, getSrt } = lib;
const { v5HumanToken, v5JobToken, jobIsStale } = pipeline;
const { kickValidation, rankValidated, poisonSubval, subvalKey, subvalStates } = await import('../worker/src/validate.js');
const identity = await import('../worker/src/identity.js');

let pass = 0, fail = 0;
const fails = [];
const queue = [];
function test2(name, fn) { queue.push([name, fn]); }
function check(name, cond, detail) {
  if (cond) { pass++; return; }
  fail++; fails.push(name + (detail !== undefined ? ' :: ' + JSON.stringify(detail).slice(0, 200) : ''));
}

function kvMock() {
  const map = new Map();
  return {
    map,
    async get(k) { return map.has(k) ? map.get(k) : null; },
    async put(k, v, opts) { map.set(k, v); this.lastOpts = opts; },
    async delete(k) { map.delete(k); },
  };
}

// ── the Sinhala fixtures ─────────────────────────────────────────────────────
const SIN_SRT = Array.from({ length: 40 }, (_, i) =>
  `${i + 1}\n00:00:${String(i % 60).padStart(2, '0')},000 --> 00:00:${String((i + 1) % 60).padStart(2, '0')},000\nසිංහල දෙබස ${i + 1}\n`).join('\n');
const ROMANIAN_SRT = Array.from({ length: 40 }, (_, i) =>
  `${i + 1}\n00:00:${String(i % 60).padStart(2, '0')},000 --> 00:00:${String((i + 1) % 60).padStart(2, '0')},000\nÎn încheiere, vă pot spune că tratăm această problemă ${i}\n`).join('\n');

// ── Owner A + P2: the OpenSubtitles captcha2 session-cookie handshake ────────
test2('Owner A / Fix 2: dl.opensubtitles.org 302-captcha2 → cookie retry → the real file', async () => {
  const origFetch = globalThis.fetch;
  const hits = [];
  globalThis.fetch = async (url, init) => {
    const u = String(url);
    const cookie = String((init && init.headers && init.headers.Cookie) || '');
    hits.push({ url: u, cookie });
    if (u.startsWith('https://dl.opensubtitles.org/en/download/src-api/vrf-1/filead/1952470555.gz')) {
      const osHits = hits.filter((h) => h.url.startsWith('https://dl.opensubtitles.org'));
      if (osHits.length === 1 && !cookie) {
        // the first hit: the session-cookie bounce (the LIVE 302, 2026-12-09)
        return new Response(null, {
          status: 302,
          headers: {
            location: 'https://www.opensubtitles.org/en/captcha2/redirect-%7Cen%7Cdownload%7Csrc-api%7Cvrf-1%7Cfilead%7C1952470555.gz',
            'set-cookie': 'PHPSESSID=0123456789abcdef0123456789abcdef; expires=Wed, 09 Dec 2026 17:09:16 GMT; Max-Age=21600; path=/; domain=.opensubtitles.org; HttpOnly',
          },
        });
      }
      // the retry (with the cookie): the REAL gzip subtitle — live-verified content
      if (cookie.includes('PHPSESSID=')) {
        return new Response(gzipSync(Buffer.from(SIN_SRT, 'utf8')), { status: 200 });
      }
      return new Response('no cookie — bot wall', { status: 401 });
    }
    return new Response('', { status: 404 });
  };
  try {
    const got = await safeFetchBytes('https://dl.opensubtitles.org/en/download/src-api/vrf-1/filead/1952470555.gz', {});
    const raw = got.bytes;
    const text = new TextDecoder().decode(isGzip(raw) ? await gunzipCapped(raw) : raw);
    check('A: the handshake retried the ORIGINAL url with the session cookie',
      hits.filter((h) => h.url.startsWith('https://dl.opensubtitles.org')).length === 2
      && hits[1].cookie.includes('PHPSESSID=0123456789abcdef0123456789abcdef'), hits);
    check('A: the downloaded body is the real Sinhala SRT', text.includes('සිංහල'), text.slice(0, 60));
  } finally { globalThis.fetch = origFetch; }
});

test2('Fix 2: the session cookie NEVER rides to a non-OpenSubtitles hop', async () => {
  const origFetch = globalThis.fetch;
  const seen = [];
  globalThis.fetch = async (url, init) => {
    const u = String(url);
    seen.push({ url: u, cookie: String((init && init.headers && init.headers.Cookie) || '') });
    if (u.startsWith('https://dl.opensubtitles.org/two.gz')) {
      // the handshake sets a cookie, then bounces OFF-SITE — the cookie must not follow
      return new Response(null, { status: 302, headers: { location: 'https://api.thesubtitledb.org/get/1', 'set-cookie': 'PHPSESSID=abc123; path=/' } });
    }
    return new Response('x', { status: 200 });
  };
  try {
    await safeFetchBytes('https://dl.opensubtitles.org/two.gz', {}).catch(() => {});
    const hopsOffOs = seen.filter((h) => !h.url.includes('opensubtitles'));
    check('Fix 2: no cookie leaked to any off-site hop', hopsOffOs.length > 0 && hopsOffOs.every((h) => !h.cookie), hopsOffOs);
  } finally { globalThis.fetch = origFetch; }
});

// ── Owner D / Fix 3: filename-evidence episode gating for API rows ──────────
test2('Owner D / Fix 3: the S01E01 Pilot row NEVER exists inside an S01E02 listing', async () => {
  const kv = kvMock();
  const origFetch = globalThis.fetch;
  globalThis.fetch = async (url) => {
    const u = String(url);
    if (u.indexOf('v3-cinemeta.strem.io') >= 0) {
      return new Response(JSON.stringify({ meta: { name: 'Breaking Bad', releaseInfo: '2008–2013' } }), { status: 200 });
    }
    if (u.indexOf('rest.opensubtitles.org') >= 0) {
      // the OS URL carries the episode (season-N/episode-M): answer the correct
      // file PLUS (for E02, the live-proven case) the foreign S01E01 Pilot file
      const em = /season-(\d+)\/episode-(\d+)/.exec(u);
      const ep = em ? Number(em[2]) : 1;
      if (/sublanguageid-sin/.test(u)) {
        const rows = [
          { IDSubtitleFile: String(1000 + ep), SubDownloadLink: `https://dl.opensubtitles.org/en/download/src-api/vrf-1/filead/${1000 + ep}.gz`, SubLanguageID: 'sin', SubFileName: `Breaking.Bad.S01E${String(ep).padStart(2, '0')}.720p.Bluray.x265-HaxxOr.srt`, MovieReleaseName: `Breaking.Bad.S01E${ep}.720p.Bluray.x265-HaxxOr`, SubFormat: 'srt', SubBad: '0', SubDownloadsCnt: '50' },
        ];
        if (ep === 2) {
          // the LIVE answer for the S01E02 query (reproduced 2026-12-09): the
          // API answers a foreign-episode file named S01E01_Pilot
          rows.push({ IDSubtitleFile: '1958587972', SubDownloadLink: 'https://dl.opensubtitles.org/en/download/src-api/vrf-1/filead/1958587972.gz', SubLanguageID: 'sin', SubFileName: 'Breaking_Bad_S01E01_Pilot_720p_10bit_BluRay_2CH_x265_HEVC_PSA.srt', MovieReleaseName: 'Breaking_Bad_S01E01_Pilot_720p_10bit_BluRay_2CH_x265_HEVC_PSA', SubFormat: 'srt', SubBad: '0', SubDownloadsCnt: '99' });
        }
        return new Response(JSON.stringify(rows), { status: 200 });
      }
      if (/sublanguageid-eng/.test(u)) {
        return new Response(JSON.stringify([
          { IDSubtitleFile: String(2000 + ep), SubDownloadLink: `https://dl.opensubtitles.org/en/download/src-api/vrf-1/filead/${2000 + ep}.gz`, SubLanguageID: 'eng', SubFileName: `Breaking.Bad.S01E${String(ep).padStart(2, '0')}.720p.Bluray.x265-HaxxOr.srt`, MovieReleaseName: `Breaking.Bad.S01E${ep}.720p.Bluray.x265-HaxxOr`, SubFormat: 'srt', SubBad: '0', SubDownloadsCnt: '10' },
        ]), { status: 200 });
      }
      return new Response(JSON.stringify([]), { status: 200 });
    }
    if (u.indexOf('strem.io') >= 0) return new Response(JSON.stringify({ subtitles: [] }), { status: 200 });
    if (u.indexOf('thesubtitledb.org') >= 0) return new Response(JSON.stringify({ title: { name: 'Breaking Bad', year: 2008 }, subtitles: { items: [] } }), { status: 200 });
    if (u.indexOf('piratelk') >= 0 || u.indexOf('zoom') >= 0 || u.indexOf('baiscope') >= 0 || u.indexOf('subz') >= 0) return new Response('User-agent: *\nDisallow: /', { status: 200 });
    return new Response('', { status: 404 });
  };
  try {
    const res = await handleRequest(new Request(ORIGIN + '/subtitles/series/tt0903747:1:2.json'), { SUBS_KV: kv });
    const j = await res.json();
    const sin = (j.subtitles || []).filter((e) => e.lang === 'sin');
    const names = sin.map((e) => e.subtitleFileName || '');
    check('D: the S01E01 Pilot file is NOT in the S01E02 listing', !names.some((n) => /S01E01/i.test(n)), names);
    check('D: the S01E02-proven file IS listed first', sin.length >= 1 && /S01E02/i.test(names[0] || ''), names);
    check('D: no duplicate release names', new Set(names.map((n) => n.toLowerCase())).size === names.length, names);
    // continuous episodes: E01, E02, E03 each resolve their own auto entry
    const urls = [];
    for (const ep of [1, 2, 3]) {
      const r = await handleRequest(new Request(ORIGIN + `/subtitles/series/tt0903747:1:${ep}.json`), { SUBS_KV: kv });
      const jj = await r.json();
      const auto = (jj.subtitles || []).find((e) => e.lang === 'sin' && /auto-translated/.test(e.subtitleFileName || ''));
      check(`D: E0${ep} auto entry present`, !!auto);
      urls.push(auto && auto.url);
    }
    check('D: E01/E02/E03 auto URLs are all DIFFERENT (per-episode identity)', new Set(urls).size === 3, urls);
  } finally { globalThis.fetch = origFetch; }
});

// ── Owner A / Fix 8: the .avi/.srt duplicate twins are ONE row ──────────────
test2('Owner A / Fix 8: "FXG", "FXG.srt" and "FXG.avi" dedupe to ONE row', () => {
  const out = dedupeAndRank([
    { provider: 'opensubtitles', url: 'https://dl.opensubtitles.org/x/1.gz', release: 'The Shawshank Redemption[1994]DvDrip[Eng]-FXG', tier: 1, downloads: 400, identity: 'imdb-exact' },
    { provider: 'thesubtitledb', url: 'https://api.thesubtitledb.org/get/3808691', release: 'The Shawshank Redemption[1994]DvDrip[Eng]-FXG.avi', tier: 1, downloads: 0, identity: 'imdb-exact' },
    { provider: 'thesubtitledb', url: 'https://api.thesubtitledb.org/get/1120553984', release: 'The Shawshank Redemption[1994]DvDrip[Eng]-FXG', tier: 1, downloads: 0, identity: 'imdb-exact' },
    { provider: 'thesubtitledb', url: 'https://api.thesubtitledb.org/get/1107885568', release: 'The.Shawshank.Redemption.1994.720p.BluRay.AC3-x264 H', tier: 1, downloads: 0, identity: 'imdb-exact' },
  ], { type: 'movie', season: 0, episode: 0 });
  check('A: the FXG release exists exactly ONCE', out.filter((r) => /fxg/i.test(r.release)).length === 1, out.map((r) => r.release));
  check('A: the AC3-x264 twin release survives separately', out.some((r) => /AC3-x264/i.test(r.release)), out.map((r) => r.release));
});

// ── Owner C / Fix 1: validation drops the mislabeled + broken rows ───────────
test2('Owner C / Fix 1: kickValidation rejects the mislabeled Romanian file', async () => {
  const env = { SUBS_KV: kvMock() };
  const rows = {
    sin: [
      { provider: 'thesubtitledb', url: 'https://api.thesubtitledb.org/get/8385920', lang: 'sin', release: 'www.baiscopedownload.com-Breaking.Bad.S01._.1.720p.BRRip.x264-Visionx.srt', tier: 1, identity: 'imdb-exact' },
    ],
    tam: [], eng: [],
  };
  const origFetch = globalThis.fetch;
  globalThis.fetch = async (url) => (String(url) === 'https://api.thesubtitledb.org/get/8385920'
    // the LIVE mislabel: a Romanian file labeled 'sin' (reproduced 2026-12-09)
    ? new Response(ROMANIAN_SRT, { status: 200 })
    : new Response('', { status: 404 }));
  try {
    const verdicts = await kickValidation(env, rows, { season: 1, episode: 1, langs: ['sin'] });
    check('C: the mislabeled file is rejected by the script check',
      verdicts.length === 1 && verdicts[0].state === 'bad' && /mislabeled/i.test(verdicts[0].reason || ''), verdicts);
    const ranked = await rankValidated(env, rows, { season: 1, episode: 1 });
    check('C: the mislabeled row is GONE from the ranked listing', (ranked.sin || []).length === 0, ranked.sin);
  } finally { globalThis.fetch = origFetch; }
});

test2('Fix 1: a validated-OK row is ranked first and prefetched under its token', async () => {
  const env = { SUBS_KV: kvMock() };
  const goodRow = { provider: 'thesubtitledb', url: 'https://api.thesubtitledb.org/get/9531238', lang: 'sin', release: ' Oshan-SinhalaGame.of.Thrones.S01E01.Winter.Is.Coming.720p', tier: 1, identity: 'imdb-exact' };
  const rows = { sin: [goodRow], tam: [], eng: [] };
  const origFetch = globalThis.fetch;
  globalThis.fetch = async (url) => (String(url) === 'https://api.thesubtitledb.org/get/9531238'
    ? new Response(SIN_SRT, { status: 200 })
    : new Response('', { status: 404 }));
  try {
    const verdicts = await kickValidation(env, rows, { season: 1, episode: 1, langs: ['sin'] });
    check('1: the GoT row validates ok', verdicts.length === 1 && verdicts[0].state === 'ok', verdicts);
    const ranked = await rankValidated(env, rows, { season: 1, episode: 1 });
    check('1: the ok row stays listed and carries its cue count',
      ranked.sin.length === 1 && ranked.sin[0].validated && ranked.sin[0].validatedCues === 40, ranked.sin);
    // the prefetch: the exact listing token serves from KV
    const tok = v5HumanToken(goodRow.url, 'sin', goodRow.release, 1, 1);
    const cached = await lib.getSrt(env, tok);
    check('1: the validated body is PRE-PUBLISHED under the listing token', !!cached && cached.includes('සිංහල'), cached && cached.slice(0, 40));
  } finally { globalThis.fetch = origFetch; }
});

test2('Fix 8: a /sub/ download failure poisons the row — the NEXT listing drops it', async () => {
  const env = { SUBS_KV: kvMock() };
  const row = { provider: 'opensubtitles', url: 'https://dl.opensubtitles.org/en/download/src-api/vrf-1/filead/1952470555.gz', lang: 'sin', release: 'The Shawshank Redemption[1994]DvDrip[Eng]-FXG', tier: 1, identity: 'imdb-exact' };
  const origFetch = globalThis.fetch;
  globalThis.fetch = async (url) => (String(url).startsWith('https://dl.opensubtitles.org/')
    ? new Response('upstream 401', { status: 401 })
    : new Response('', { status: 404 }));
  try {
    const tok = v5HumanToken(row.url, 'sin', row.release, 0, 0);
    const res = await handleRequest(new Request(ORIGIN + '/sub/' + tok + '.srt'), env);
    check('8: the broken download answers 502', res.status === 502, res.status);
    const key = await subvalKey(row.url, 0, 0);
    const verdict = JSON.parse(env.SUBS_KV.map.get(key));
    check('8: the row is POISONED in subval', verdict && verdict.state === 'bad', verdict);
    const ranked = await rankValidated(env, { sin: [row], tam: [], eng: [] }, { season: 0, episode: 0 });
    check('8: the NEXT listing drops the poisoned row', (ranked.sin || []).length === 0, ranked.sin);
  } finally { globalThis.fetch = origFetch; }
});

// ── Owner G / Fix 4: unknown ids and garbage TSDB answers ────────────────────
test2('Owner G / Fix 4: an id Cinemeta does NOT know answers an EMPTY listing', async () => {
  const kv = kvMock();
  const origFetch = globalThis.fetch;
  globalThis.fetch = async (url) => {
    const u = String(url);
    if (u.indexOf('v3-cinemeta.strem.io') >= 0 && u.indexOf('/meta/') >= 0) {
      // the LIVE unknown stub (tt9999990 / tt88888888 / tt7777777): 200, meta, name:null
      return new Response(JSON.stringify({ meta: { id: 'tt99999990', type: 'movie', poster: 'https://live.metahub.space/poster/small/tt99999990/img' } }), { status: 200 });
    }
    return new Response('', { status: 404 });
  };
  try {
    const res = await handleRequest(new Request(ORIGIN + '/subtitles/movie/tt99999990.json'), { SUBS_KV: kv });
    const j = await res.json();
    check('G: unknown id → 200 with an EMPTY subtitles array', res.status === 200 && Array.isArray(j.subtitles) && j.subtitles.length === 0, j);
    check('G: the answer is marked unknown', j.unknown === true, j);
    check('G: no job was recorded for the unknown id', !(await getJob({ SUBS_KV: kv }, 'movie:tt99999990:0:0')), 'job exists');
  } finally { globalThis.fetch = origFetch; }
});

test2('Fix 4: a Cinemeta outage (unreachable) does NOT empty real titles', async () => {
  const kv = kvMock();
  const origFetch = globalThis.fetch;
  globalThis.fetch = async () => { throw new Error('network down'); };
  try {
    const meta = await metaOf({ SUBS_KV: kv }, 'movie', 'tt0111161');
    check('4: an outage degrades to null (NOT unknown)', meta === null, meta);
  } finally { globalThis.fetch = origFetch; }
});

test2('Fix 4: TSDB garbage for unknown ids (empty title.name) is rejected', async () => {
  const origFetch = globalThis.fetch;
  globalThis.fetch = async (url) => (String(url).indexOf('api.thesubtitledb.org') >= 0
    ? new Response(JSON.stringify({
        // the LIVE shape for tt9999999 (reproduced 2026-12-09): an EMPTY name
        // carrying a foreign movie's file
        title: { imdb: 'tt9999999', media_type: 'tv', name: '', year: null, subtitle_count: 24 },
        subtitles: { items: [
          { id: 1225452800, language: 'en', format: 'srt', cues: 1392, release_name: 'Rich Man Poor Woman', download_url: 'https://files.thesubtitledb.org/get/x' },
        ] },
      }), { status: 200 })
    : new Response('', { status: 404 }));
  try {
    const rows = await sources.theSubtitleDbSearch({}, 'tt9999999', 0, 0, 'eng', 'Revolutionary Russian Roulette', '');
    check('4: the garbage "Rich Man Poor Woman" row NEVER exists', rows.length === 0, rows);
  } finally { globalThis.fetch = origFetch; }
});

test2('Fix 4: TSDB title.name must BE the requested title (no similar-name subtitle)', async () => {
  const origFetch = globalThis.fetch;
  const mk = (name) => async () => new Response(JSON.stringify({
    title: { name, year: 1999 },
    subtitles: { items: [{ id: 1, language: 'si', format: 'srt', release_name: 'x', download_url: 'https://api.thesubtitledb.org/get/1' }] },
  }), { status: 200 });
  try {
    globalThis.fetch = mk('The Matrix Reloaded');
    const wrong = await sources.theSubtitleDbSearch({}, 'tt0133093', 0, 0, 'sin', 'The Matrix', '1999');
    check('4: a different-name answer is rejected', wrong.length === 0, wrong);
    globalThis.fetch = mk('The Matrix');
    const right = await sources.theSubtitleDbSearch({}, 'tt0133093', 0, 0, 'sin', 'The Matrix', '1999');
    check('4: the same-name answer passes', right.length === 1, right);
  } finally { globalThis.fetch = origFetch; }
});

test2('Fix 4 (unit): strictNameMatch — symmetric, sequel-aware, year-checked', () => {
  const m = (c, r, y) => identity.strictNameMatch(c, r, y);
  check('unit: the exact name matches', m('The Matrix', 'The Matrix', '1999').ok === true);
  check('unit: a missing requested token rejects', m('Neo', 'The Matrix', '1999').ok === false);
  check('unit: an extra candidate token rejects', m('The Matrix Reloaded', 'The Matrix', '1999').ok === false);
  check('unit: a requested sequel must exist in the candidate', m('Dune', 'Dune: Part Two', '2021').ok === false);
  check('unit: both sequels match', m('Dune Part Two', 'Dune: Part Two', '2021').ok === true);
  check('unit: a year mismatch rejects', m('The Matrix (1999)', 'The Matrix', '2003').ok === false);
  check('unit: matching years pass', m('The Matrix (1999)', 'The Matrix', '1999').ok === true);
  check('unit: no requested tokens → nothing to verify (ok)', m('Anything', '', '').ok === true);
});

// ── Owner B / Fix 5: stall, deadline, early start, honest no-source ─────────
test2('Owner B / Fix 5: a translating job PAST the deadline fails honestly (502, not 202)', async () => {
  const kv = kvMock();
  const jobId = 'movie:tt15239678:0:0';
  // the LIVE Dune Part Two shape: stalled at 2/3 for 10+ minutes, provider 'pa'
  await putJob({ SUBS_KV: kv }, {
    id: jobId, type: 'movie', imdb: 'tt15239678', season: 0, episode: 0, status: 'translating',
    source: 'ai', provider: 'pa', lang: 'si', done: 2, total: 3, siToken: 'aabbccdd00112233',
    startedAt: Date.now() - (TRANSLATE_DEADLINE_MS + 60000), createdAt: Date.now() - (TRANSLATE_DEADLINE_MS + 60000),
    updatedAt: Date.now() - 5 * 60 * 1000, schemaVer: SCHEMA_VER,
  });
  const tok = v5JobToken('movie', 'tt15239678', 0, 0, 'si');
  const res = await handleRequest(new Request(ORIGIN + '/sub/' + tok + '.srt'), { SUBS_KV: kv }, { waitUntil: () => {} });
  check('B: past-deadline job → 502 (honest failure)', res.status === 502, res.status);
  const j = await res.json();
  check('B: the error is provider-failed with a retry hint', j.errorCode === 'provider-failed' && /60 s/.test(j.hint || ''), j);
  const job = await getJob({ SUBS_KV: kv }, jobId);
  check('B: the stored job is now an error (60 s TTL) — the next poll can restart', job && job.status === 'error' && job.errorCode === 'provider-failed', job && job.status);
});

test2('Fix 5: a STALLED translating job is RESUMED from the /sub poll path', async () => {
  const kv = kvMock();
  const jobId = 'movie:tt15239678:0:0';
  // written RAW (putJob restamps updatedAt — the point is a stalled record)
  kv.map.set('job:' + jobId, JSON.stringify({
    id: jobId, type: 'movie', imdb: 'tt15239678', season: 0, episode: 0, status: 'translating',
    source: 'ai', provider: 'pa', lang: 'si', done: 1, total: 3, siToken: 'aabbccdd00112233',
    startedAt: Date.now() - 8 * 60 * 1000, updatedAt: Date.now() - (STALLED_MS + 1000), schemaVer: SCHEMA_VER,
  }));
  const tok = v5JobToken('movie', 'tt15239678', 0, 0, 'si');
  let resumed = false;
  const ctx = { waitUntil: (p) => { resumed = true; p && p.catch && p.catch(() => {}); } };
  const origFetch = globalThis.fetch;
  globalThis.fetch = async () => new Response(JSON.stringify({ metas: [], meta: null, subtitles: [], data: [] }), { status: 200 });
  try {
    const res = await handleRequest(new Request(ORIGIN + '/sub/' + tok + '.srt'), { SUBS_KV: kv }, ctx);
    check('5: the stalled poll still answers 202 (contract-safe)', res.status === 202, res.status);
    check('5: a background resume was kicked via waitUntil', resumed === true);
    await new Promise((r) => setTimeout(r, 50));
  } finally { globalThis.fetch = origFetch; }
});

test2('Fix 5b: the listing EARLY-STARTS the auto job (ctx.waitUntil), so playback is not the trigger', async () => {
  const kv = kvMock();
  const origFetch = globalThis.fetch;
  globalThis.fetch = async (url) => {
    const u = String(url);
    if (u.indexOf('v3-cinemeta.strem.io') >= 0) return new Response(JSON.stringify({ meta: { name: 'Dune: Part Two', releaseInfo: '2024' } }), { status: 200 });
    if (u.indexOf('rest.opensubtitles.org') >= 0) {
      if (/sublanguageid-eng/.test(u)) {
        return new Response(JSON.stringify([
          { IDSubtitleFile: '3', SubDownloadLink: 'https://dl.opensubtitles.org/en/download/src-api/vrf-1/filead/3.gz', SubLanguageID: 'eng', SubFileName: 'Dune.Part.Two.2024.srt', MovieReleaseName: 'Dune.Part.Two.2024.1080p', SubFormat: 'srt', SubBad: '0', SubDownloadsCnt: '10' },
        ]), { status: 200 });
      }
      return new Response(JSON.stringify([]), { status: 200 });
    }
    if (u.startsWith('https://dl.opensubtitles.org/')) return new Response(gzipSync(Buffer.from(SIN_SRT, 'utf8')), { status: 200 });
    if (u.indexOf('strem.io') >= 0) return new Response(JSON.stringify({ subtitles: [] }), { status: 200 });
    if (u.indexOf('thesubtitledb.org') >= 0) return new Response(JSON.stringify({ title: { name: 'Dune: Part Two' }, subtitles: { items: [] } }), { status: 200 });
    if (u.indexOf('piratelk') >= 0 || u.indexOf('zoom') >= 0 || u.indexOf('baiscope') >= 0 || u.indexOf('subz') >= 0) return new Response('User-agent: *\nDisallow: /', { status: 200 });
    return new Response('', { status: 404 });
  };
  const waited = [];
  const ctx = { waitUntil: (p) => { waited.push(p); p && p.catch && p.catch(() => {}); } };
  try {
    const res = await handleRequest(new Request(ORIGIN + '/subtitles/movie/tt15239678.json'), { SUBS_KV: kv }, ctx);
    check('5b: the listing answers 200', res.status === 200, res.status);
    await Promise.allSettled(waited);
    await new Promise((r) => setTimeout(r, 120));
    const job = await getJob({ SUBS_KV: kv }, 'movie:tt15239678:0:0');
    check('5b: the si translation job was STARTED by the listing request',
      job && (job.status === 'translating' || job.status === 'done' || job.status === 'error'), job && job.status);
  } finally { globalThis.fetch = origFetch; }
});

test2('Fix 5c: a title with NO source anywhere answers an HONEST EMPTY listing (no auto entry)', async () => {
  const kv = kvMock();
  const origFetch = globalThis.fetch;
  globalThis.fetch = async (url) => {
    const u = String(url);
    if (u.indexOf('v3-cinemeta.strem.io') >= 0) return new Response(JSON.stringify({ meta: { name: 'Carmencita', releaseInfo: '1894' } }), { status: 200 });
    if (u.indexOf('rest.opensubtitles.org') >= 0) return new Response(JSON.stringify([]), { status: 200 });
    if (u.indexOf('strem.io') >= 0) return new Response(JSON.stringify({ subtitles: [] }), { status: 200 });
    if (u.indexOf('thesubtitledb.org') >= 0) return new Response(JSON.stringify({ title: { name: 'Carmencita', year: 1894 }, subtitles: { items: [] } }), { status: 200 });
    if (u.indexOf('piratelk') >= 0 || u.indexOf('zoom') >= 0 || u.indexOf('baiscope') >= 0 || u.indexOf('subz') >= 0) return new Response('User-agent: *\nDisallow: /', { status: 200 });
    return new Response('', { status: 404 });
  };
  try {
    const res = await handleRequest(new Request(ORIGIN + '/subtitles/movie/tt0000001.json'), { SUBS_KV: kv });
    const j = await res.json();
    check('5c: tt0000001 (Carmencita, no sources) → EMPTY listing', (j.subtitles || []).length === 0, j.subtitles);
    check('5c: a fresh no-source verdict was recorded',
      (await getJob({ SUBS_KV: kv }, 'movie:tt0000001:0:0'))?.status === 'error');
  } finally { globalThis.fetch = origFetch; }
});

// ── Owner A end-to-end: the fixed Shawshank listing ──────────────────────────
test2('Owner A end-to-end: Shawshank — first Sinhala entry downloads (validated), no duplicates', async () => {
  const kv = kvMock();
  const origFetch = globalThis.fetch;
  globalThis.fetch = async (url, init) => {
    const u = String(url);
    const cookie = String((init && init.headers && init.headers.Cookie) || '');
    if (u.indexOf('v3-cinemeta.strem.io') >= 0) return new Response(JSON.stringify({ meta: { name: 'The Shawshank Redemption', releaseInfo: '1994', runtime: '142 min' } }), { status: 200 });
    if (u.indexOf('rest.opensubtitles.org') >= 0) {
      if (/sublanguageid-sin/.test(u)) {
        return new Response(JSON.stringify([
          { IDSubtitleFile: '1952470555', SubDownloadLink: 'https://dl.opensubtitles.org/en/download/src-api/vrf-19ad0c54/filead/1952470555.gz', SubLanguageID: 'sin', SubFileName: 'The Shawshank Redemption[1994]DvDrip[Eng]-FXG.srt', MovieReleaseName: 'The Shawshank Redemption[1994]DvDrip[Eng]-FXG', SubFormat: 'srt', SubBad: '0', SubDownloadsCnt: '5000' },
        ]), { status: 200 });
      }
      if (/sublanguageid-eng/.test(u)) {
        return new Response(JSON.stringify([
          { IDSubtitleFile: '4', SubDownloadLink: 'https://dl.opensubtitles.org/en/download/src-api/vrf-1/filead/4.gz', SubLanguageID: 'eng', SubFileName: 'Shawshank.1994.srt', MovieReleaseName: 'Shawshank.1994.720p', SubFormat: 'srt', SubBad: '0', SubDownloadsCnt: '10' },
        ]), { status: 200 });
      }
      return new Response(JSON.stringify([]), { status: 200 });
    }
    if (u.startsWith('https://dl.opensubtitles.org/en/download/src-api/vrf-19ad0c54/')) {
      // the FIXED production path: the handshake works (cookie → file)
      if (cookie.includes('PHPSESSID=')) return new Response(gzipSync(Buffer.from(SIN_SRT, 'utf8')), { status: 200 });
      return new Response(null, {
        status: 302,
        headers: { location: 'https://www.opensubtitles.org/en/captcha2/redirect-%7Cen%7Cdownload%7Csrc-api%7Cvrf-19ad0c54', 'set-cookie': 'PHPSESSID=abc; path=/' },
      });
    }
    if (u.startsWith('https://dl.opensubtitles.org/')) return new Response(gzipSync(Buffer.from(EN_SRT_FIX, 'utf8')), { status: 200 });
    if (u === 'https://www.opensubtitles.org/en/captcha2/redirect-%7Cen%7Cdownload%7Csrc-api%7Cvrf-19ad0c54') return new Response('bot wall', { status: 403 });
    if (u === 'https://api.thesubtitledb.org/get/1107885568') return new Response(SIN_SRT, { status: 200 });
    if (u.indexOf('strem.io') >= 0) return new Response(JSON.stringify({ subtitles: [] }), { status: 200 });
    if (u.indexOf('thesubtitledb.org') >= 0) {
      if (/[?&]lang=si/.test(u)) {
        return new Response(JSON.stringify({ title: { name: 'The Shawshank Redemption', year: 1994 }, subtitles: { items: [
          { id: 1107885568, language: 'si', format: 'srt', release_name: 'The.Shawshank.Redemption.1994.720p.BluRay.AC3-x264 H', download_url: 'https://api.thesubtitledb.org/get/1107885568' },
        ] } }), { status: 200 });
      }
      return new Response(JSON.stringify({ title: { name: 'The Shawshank Redemption' }, subtitles: { items: [] } }), { status: 200 });
    }
    if (u.indexOf('piratelk') >= 0 || u.indexOf('zoom') >= 0 || u.indexOf('baiscope') >= 0 || u.indexOf('subz') >= 0) return new Response('User-agent: *\nDisallow: /', { status: 200 });
    return new Response('', { status: 404 });
  };
  const waited = [];
  const ctx = { waitUntil: (p) => { waited.push(p); p && p.catch && p.catch(() => {}); } };
  try {
    // first listing: kicks the background validation
    const r1 = await handleRequest(new Request(ORIGIN + '/subtitles/movie/tt0111161.json'), { SUBS_KV: kv }, ctx);
    await Promise.allSettled(waited);
    // second listing: validation verdicts applied
    const r2 = await handleRequest(new Request(ORIGIN + '/subtitles/movie/tt0111161.json'), { SUBS_KV: kv }, ctx);
    await Promise.allSettled(waited);
    const j = await r2.json();
    const sin = (j.subtitles || []).filter((e) => e.lang === 'sin');
    const names = sin.map((e) => e.subtitleFileName);
    check('A: the FXG release is listed exactly once', names.filter((n) => /FXG/i.test(n)).length === 1, names);
    check('A: a validated human entry exists', sin.some((e) => !/auto-translated/.test(e.subtitleFileName || '')), names);
    // the first human entry downloads 200 with real Sinhala
    const first = sin.find((e) => !/auto-translated/.test(e.subtitleFileName || ''));
    if (first) {
      const dl = await handleRequest(new Request(first.url), { SUBS_KV: kv }, ctx);
      await Promise.allSettled(waited);
      const text = await dl.text();
      check('A: the first Sinhala entry downloads HTTP 200', dl.status === 200, dl.status);
      check('A: it is a parseable SRT with Sinhala script', text.includes('-->') && text.includes('සිංහල'), text.slice(0, 60));
    }
  } finally { globalThis.fetch = origFetch; }
});

// ── Fix 8 / cache invalidation: schema + version truth ───────────────────────
test2('Fix 8: version + schema truth (release 5.3.0 · SCHEMA_VER 53 · tokens v53)', () => {
  check('8: PIPELINE_VERSION is 5.3.0', PIPELINE_VERSION === '5.3.0', PIPELINE_VERSION);
  check('8: SCHEMA_VER is 53 (stored jobs re-validate)', SCHEMA_VER === 53, SCHEMA_VER);
  check('8: TOKEN_SCHEMA is v53 (old tokens invalidated)', TOKEN_SCHEMA === 'v53', TOKEN_SCHEMA);
  check('8: TOKEN_SCHEMA_V is 53', TOKEN_SCHEMA_V === 53, TOKEN_SCHEMA_V);
  check('8: a v52-shaped job token no longer decodes', pipeline.decodeV5JobToken({ k: 'job', t: 'movie', i: 'tt0111161', s: 0, e: 0, l: 'si', v: 52 }) === null);
  check('8: a v53 job token decodes', !!pipeline.decodeV5JobToken({ k: 'job', t: 'movie', i: 'tt0111161', s: 0, e: 0, l: 'si', v: 53 }));
  check('8: pre-v53 job records are stale (cache invalidation)', jobIsStale({ status: 'done', schemaVer: 52, updatedAt: Date.now() }) === true);
  check('8: a v53 job record is current', jobIsStale({ status: 'done', schemaVer: 53, updatedAt: Date.now() }) === false);
});

test2('Fix 12: the troubleshoot log carries the download-validation table', async () => {
  const env = { SUBS_KV: kvMock() };
  const row = { provider: 'thesubtitledb', url: 'https://api.thesubtitledb.org/get/9531238', lang: 'sin', release: 'GoT.S01E01.si', tier: 1, identity: 'imdb-exact', episodeGate: 'exact' };
  const origFetch = globalThis.fetch;
  globalThis.fetch = async (url) => (String(url) === 'https://api.thesubtitledb.org/get/9531238'
    ? new Response(SIN_SRT, { status: 200 })
    : new Response('', { status: 404 }));
  try {
    await kickValidation(env, { sin: [row], tam: [], eng: [] }, { season: 1, episode: 1, langs: ['sin'] });
    const st = await subvalStates(env, { sin: [row] }, { season: 1, episode: 1 });
    check('12: the validation state says ok with the cue count', st[0] && st[0].validation.state === 'ok' && st[0].validation.cues === 40, st);
  } finally { globalThis.fetch = origFetch; }
});

test2('Fix 5c: negative jobs carry the real season/episode (diagnostics honesty)', async () => {
  const kv = kvMock();
  const env = { SUBS_KV: kv };
  const origFetch = globalThis.fetch;
  globalThis.fetch = async (url) => {
    const u = String(url);
    if (u.indexOf('v3-cinemeta.strem.io') >= 0) return new Response(JSON.stringify({ meta: { name: 'No Source Show' } }), { status: 200 });
    if (u.indexOf('rest.opensubtitles.org') >= 0) return new Response(JSON.stringify([]), { status: 200 });
    if (u.indexOf('strem.io') >= 0) return new Response(JSON.stringify({ subtitles: [] }), { status: 200 });
    if (u.indexOf('thesubtitledb.org') >= 0) return new Response(JSON.stringify({ title: { name: 'No Source Show' }, subtitles: { items: [] } }), { status: 200 });
    if (u.indexOf('piratelk') >= 0 || u.indexOf('zoom') >= 0 || u.indexOf('baiscope') >= 0 || u.indexOf('subz') >= 0) return new Response('User-agent: *\nDisallow: /', { status: 200 });
    return new Response('', { status: 404 });
  };
  try {
    await handleRequest(new Request(ORIGIN + '/subtitles/series/tt5550001:1:2.json'), env);
    const job = await getJob(env, 'series:tt5550001:1:2');
    check('5c: the episode no-source job carries season 1 episode 2',
      job && job.season === 1 && job.episode === 2 && job.errorCode === 'no-source', job && [job.season, job.episode, job.errorCode]);
  } finally { globalThis.fetch = origFetch; }
});

// the English SRT fixture used by the A end-to-end section
const EN_SRT_FIX = Array.from({ length: 40 }, (_, i) =>
  `${i + 1}\n00:00:${String(i % 60).padStart(2, '0')},000 --> 00:00:${String((i + 1) % 60).padStart(2, '0')},000\nan english dialogue line ${i + 1}\n`).join('\n');

// runner
for (const [name, fn] of queue) {
  try { await fn(); }
  catch (e) { fail++; fails.push(name + ' :: THREW ' + String(e && e.message).slice(0, 240)); }
}
for (const f of fails) console.log('  ✗ ' + f);
console.log(`v53.test.js — ${pass} PASS / ${fail} FAIL`);
if (fail) process.exit(1);
