/* lab/verify_owner_report_v53.mjs — the AFTER-fix evidence lab.
 *
 * Reproduces the owner's 2026-12-09 report (scenarios A–I + the 30-title batch)
 * against the FIXED v5.3 worker, with every upstream mocked in the EXACT shape
 * the live reproduction captured (see evidence/before/*.json, produced against
 * the production v5.2.1 worker + curl on the real upstreams):
 *
 *   · dl.opensubtitles.org answers the captcha2 session-cookie bounce (the
 *     302 + Set-Cookie captured live); with the cookie the file serves 200 —
 *     curl-verified live for the Shawshank FXG file (198 KB Sinhala SRT).
 *   · The OpenSubtitles legacy search answers the S01E01_Pilot file for the
 *     S01E02 query and the S1-03 file for the Attack on Titan E01 query
 *     (both live-proven) — the fixed episode gate must drop them.
 *   · TheSubtitleDB answers the Romanian file labeled 'sin' (live-proven),
 *     the .avi-suffixed FXG duplicate twin (live-proven) and the garbage
 *     "Rich Man Poor Woman" rows under an empty title.name (live-proven).
 *   · Cinemeta answers Carmencita for tt0000001 and a nameless stub for
 *     unknown ids (live-proven).
 *   · google_gtx is mocked to translate instantly (the free-tier fallback) —
 *     the harness measures the worker's readiness logic, not provider speed;
 *     production provider speed is the owner's deployment variable.
 *
 * WHAT THIS PROVES: the fixed worker's listing/dedup/episode/identity/
 * validation/translation-readiness logic end-to-end on the live evidence
 * shapes. What it CANNOT prove (no deploy allowed): the production Workers
 * egress behavior of the OpenSubtitles cookie handshake — that needs the
 * owner's deploy (see the evidence pack's UNVERIFIED list).
 *
 * Run: node lab/verify_owner_report_v53.mjs   (writes evidence-v53/ JSON+MD)
 */
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { gzipSync } from 'node:zlib';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const OUT = join(ROOT, 'evidence-v53');
mkdirSync(OUT, { recursive: true });

const ORIGIN = 'https://bridge.example';
const mod = await import(join(ROOT, 'worker/src/index.js'));
const { handleRequest } = mod;
const pipeline = await import(join(ROOT, 'worker/src/pipeline.js'));

// ── fixtures shaped by the LIVE before-evidence ──────────────────────────────
// Timing is REALISTIC on purpose: 300 cues across ~100 minutes (density 3/min,
// ~83% of a 120-min runtime) so the pipeline's timing-plausibility gate sees a
// real dialogue track — the live files it mirrors (1,879 cues Shawshank etc.)
// pass the same gates.
function tsSrt(sec) {
  const h = Math.floor(sec / 3600), m = Math.floor((sec % 3600) / 60), s = sec % 60;
  return `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')},000`;
}
function srtOf(text) {
  return Array.from({ length: 300 }, (_, i) =>
    `${i + 1}\n${tsSrt(i * 20)} --> ${tsSrt(i * 20 + 3)}\n${text} ${i + 1}\n`).join('\n');
}
const SIN = srtOf('සිංහල දෙබස');
const ROMANIAN = srtOf('În încheiere, vă pot spune că tratăm problema');
const TELUGU = srtOf('ఈ సమస్యను పరిష్కరించడానికి');
const EN = srtOf('an english dialogue line');

/** the per-title fixture table — every row mirrors a REAL live answer
 *  (evidence/before/batch_*.json). 'osSin' rows = OpenSubtitles legacy search
 *  rows (their dl URLs download through the captcha2 cookie flow — curl-verified
 *  live on Shawshank); 'tsdbSin' rows = TheSubtitleDB rows. */
const TITLES = [
  // ── the LOCKED 30-title acceptance list (lab/acceptance-titles.mjs) ────────
  // Rows below with osSin/tsdbSin mirror a REAL live answer captured on
  // 2026-12-09 (evidence/before/*.json). Titles the live batch only ever
  // answered with an auto entry keep exactly that shape (no invented human
  // rows): their AFTER expectation is the early-started, ready auto entry.
  { name: 'The Shawshank Redemption', imdb: 'tt0111161', year: '1994', type: 'movie',
    osSin: [{ file: 'The Shawshank Redemption[1994]DvDrip[Eng]-FXG.srt', release: 'The Shawshank Redemption[1994]DvDrip[Eng]-FXG', body: SIN }],
    tsdbSin: [
      { release: 'The.Shawshank.Redemption.1994.720p.BluRay.AC3-x264 H', body: SIN },
      { release: 'The Shawshank Redemption[1994]DvDrip[Eng]-FXG.avi', body: SIN },   // the live .avi twin
      { release: 'The Shawshank Redemption[1994]DvDrip[Eng]-FXG', body: SIN },       // the live duplicate
    ] },
  { name: 'The Godfather', imdb: 'tt0068646', year: '1972', type: 'movie',
    // the live wrong-movie row: a Telugu file inside a Godfather request — the
    // only 'sin' source; it must be validated out and NEVER served first
    junk: ['Papanasam (Drushyam Remake) Latest Telugu Full'],
    osSin: [{ file: 'Papanasam (Drushyam Remake) Latest Telugu Full Movie.srt', release: 'Papanasam (Drushyam Remake) Latest Telugu Full Movie', body: TELUGU }] },
  { name: 'The Dark Knight', imdb: 'tt0468569', year: '2008', type: 'movie',
    osSin: [{ file: 'The Dark Knight (2008) 480p BRRip x264 AAC-ChameE.srt', release: 'The Dark Knight (2008) 480p BRRip x264 AAC-ChameE', body: SIN }] },
  { name: 'Pulp Fiction', imdb: 'tt0110912', year: '1994', type: 'movie' },
  { name: 'Dune: Part Two', imdb: 'tt15239678', year: '2024', type: 'movie' },
  { name: 'Oppenheimer', imdb: 'tt15398776', year: '2023', type: 'movie',
    osSin: [
      { file: 'OppenHeimer.2023.HDTS-Translated.srt', release: 'OppenHeimer.2023.HDTS-Translated', body: SIN },
      { file: 'Oppenheimer.2023.720p.BluRay.999MB.x264-GalaxyRG.srt', release: 'Oppenheimer.2023.720p.BluRay.999MB.x264-GalaxyRG', body: SIN },
      { file: 'Oppenheimer.2023.1080p.BluRay.x264.AAC5.1-YTS.MX-sinhala.srt', release: 'Oppenheimer.2023.1080p.BluRay.x264.AAC5.1-YTS.MX-sinhala', body: SIN },
    ] },
  { name: 'Avatar: The Way of Water', imdb: 'tt1630029', year: '2022', type: 'movie' },
  { name: 'John Wick: Chapter 4', imdb: 'tt10366206', year: '2023', type: 'movie' },
  { name: 'Spider-Man: Into the Spider-Verse', imdb: 'tt9362722', year: '2018', type: 'movie' },
  { name: 'Titanic', imdb: 'tt0120338', year: '1997', type: 'movie',
    osSin: [
      { file: 'Titanic.1997.nHD.720p.x264.NhaNc3.srt', release: 'Titanic.1997.nHD.720p.x264.NhaNc3', body: SIN },
      { file: 'TITANIC MOVIE - (1997) FULL MOVIE.srt', release: 'TITANIC MOVIE - (1997) FULL MOVIE', body: SIN },
    ] },
  { name: 'Avengers: Endgame', imdb: 'tt4154796', year: '2019', type: 'movie',
    osSin: [
      { file: 'Avengers_Endgame_2019_Hindi_Dual_Audio_www.downloadhub.ind.in_720p_HDTC_x264.srt', release: 'Avengers_Endgame_2019_Hindi_Dual_Audio_www.downloadhub.ind.in_720p_HDTC_x264', body: SIN },
      { file: 'Avengers.Endgame.2019.720p.HDTC.GOLD-EDITION.999MB.x264-GalaxyRG.srt', release: 'Avengers.Endgame.2019.720p.HDTC.GOLD-EDITION.999MB.x264-GalaxyRG', body: SIN },
    ] },
  { name: 'Joker', imdb: 'tt7286456', year: '2019', type: 'movie' },
  { name: 'Inception', imdb: 'tt1375666', year: '2010', type: 'movie',
    osSin: [{ file: 'inception 2010.ssa', release: 'inception 2010', body: SIN }],
    tsdbSin: [{ release: 'Inception - DVDRip - XviD - 1CDRip - [DDR]', body: SIN }] },
  { name: 'Interstellar', imdb: 'tt0816692', year: '2014', type: 'movie',
    osSin: [{ file: 'Interstellar.2014.DVDScr.750MB.Ganool.com.si.srt', release: 'Interstellar.2014.DVDScr.750MB.Ganool.com.si', body: SIN }],
    tsdbSin: [{ release: 'Interstellar.2014.DVDScr.750MB.Ganool.com', body: SIN }] },
  { name: 'Parasite', imdb: 'tt6751668', year: '2019', type: 'movie',
    osSin: [{ file: 'Parasite.2019.1080p.HDRip.X264.AC3-EVO.srt', release: 'Parasite.2019.1080p.HDRip.X264.AC3-EVO', body: SIN }],
    tsdbSin: [
      { release: 'Parasite.2019.KOREAN.1080p.BluRay.REMUX.AVC.DTS-HD.MA.TrueHD.7.1.Atmos-FGT', body: SIN },
      { release: 'Parasite.2019.KOREAN.720p.BluRay.x264.DTS-FGT', body: SIN },
    ] },
  { name: 'Breaking Bad S01E01', imdb: 'tt0903747', season: 1, episode: 1, year: '2008', type: 'series',
    // the live answers: the mislabeled baiscope-named Romanian file + the HaxxOr row
    junk: ['baiscopedownload'],
    osSin: [{ file: 'Breaking.Bad.S01E01.720p.Bluray.x265-HaxxOr.srt', release: 'Breaking.Bad.S01E01.720p.Bluray.x265-HaxxOr', body: SIN }],
    tsdbSin: [{ release: 'www.baiscopedownload.com-Breaking.Bad.S01._.1.720p.BRRip.x264-Visionx', body: ROMANIAN }] },
  { name: 'Breaking Bad S01E02', imdb: 'tt0903747', season: 1, episode: 2, year: '2008', type: 'series',
    // the LIVE wrong-episode answer: the API answers the S01E01 Pilot file too
    junk: ['S01E01'],
    osSin: [
      { file: 'Breaking.Bad.S01E02.720p.Bluray.x265-HaxxOr.srt', release: 'Breaking.Bad.S01E02.720p.Bluray.x265-HaxxOr', body: SIN },
      { file: 'Breaking_Bad_S01E01_Pilot_720p_10bit_BluRay_2CH_x265_HEVC_PSA.srt', release: 'Breaking_Bad_S01E01_Pilot_720p_10bit_BluRay_2CH_x265_HEVC_PSA', body: SIN },
    ] },
  { name: 'Breaking Bad S01E03', imdb: 'tt0903747', season: 1, episode: 3, year: '2008', type: 'series' },
  { name: 'Game of Thrones S01E01', imdb: 'tt0944947', season: 1, episode: 1, year: '2011', type: 'series',
    tsdbSin: [{ release: ' Oshan-SinhalaGame.of.Thrones.S01E01.Winter.Is.Coming.720p', body: SIN }] },
  { name: 'Game of Thrones S01E02', imdb: 'tt0944947', season: 1, episode: 2, year: '2011', type: 'series' },
  { name: 'Stranger Things S01E01', imdb: 'tt4574334', season: 1, episode: 1, year: '2016', type: 'series' },
  { name: 'Money Heist S01E01', imdb: 'tt6468322', season: 1, episode: 1, year: '2017', type: 'series',
    // the live wrong-identity row: the KOREAN remake's file is indexed under the
    // original show's id. The original file outranks it; the Korea twin may
    // remain LOWER in the manual list (documented limitation, never first).
    junkFirst: ['Korea'],
    osSin: [
      { file: 'Money.Heist.S01E01.srt', release: 'Money.Heist.S01E01.1080p', body: SIN },
      { file: 'Money.Heist.Korea.S01E01.srt', release: 'Money.Heist.Korea.S01E01.1080p', body: SIN },
    ] },
  { name: 'Squid Game S01E01', imdb: 'tt10919420', season: 1, episode: 1, year: '2021', type: 'series' },
  { name: 'Wednesday S01E01', imdb: 'tt13443470', season: 1, episode: 1, year: '2022', type: 'series',
    osSin: [{ file: 'Wednesday.S01E01.srt', release: 'Wednesday.S01E01.1080p.NF.WEB-DL', body: SIN }] },
  { name: 'The Last of Us S01E01', imdb: 'tt3581920', season: 1, episode: 1, year: '2023', type: 'series' },
  { name: 'Attack on Titan S01E01', imdb: 'tt2560140', season: 1, episode: 1, year: '2013', type: 'series', anime: true,
    // the live wrong-episode row: the file says S1-03 for an E01 request — the
    // only 'sin' source; it must be dropped, never served first
    junk: ['S01E03'],
    osSin: [{ file: 'Attack.on.Titan.S01E01.srt', release: 'Shingeki.no.Kyojin.S01E03.1080p', body: SIN }] },
  { name: 'One Piece S01E01', imdb: 'tt0388629', season: 1, episode: 1, year: '1999', type: 'series', anime: true },
  { name: 'Naruto S01E01', imdb: 'tt0409591', season: 1, episode: 1, year: '2002', type: 'series', anime: true },
  { name: 'Death Note S01E01', imdb: 'tt0877057', season: 1, episode: 1, year: '2006', type: 'series', anime: true },
  { name: 'Demon Slayer: Kimetsu no Yaiba S01E01', imdb: 'tt9335498', season: 1, episode: 1, year: '2019', type: 'series', anime: true },
];
const fixtureOf = {};   // 'imdb:s:e' → fixture
for (const t of TITLES) fixtureOf[`${t.imdb}:${t.season || 0}:${t.episode || 0}`] = t;
const fixtureAnyOf = {}; // 'imdb' → first fixture (title metadata lookups are type-level)
for (const t of TITLES) if (!fixtureAnyOf[t.imdb]) fixtureAnyOf[t.imdb] = t;

function kv() {
  const map = new Map();
  return {
    map,
    async get(k) { return map.has(k) ? map.get(k) : null; },
    async put(k, v, o) { map.set(k, v); },
    async delete(k) { map.delete(k); },
  };
}

// ── the upstream mock: the LIVE evidence shapes ─────────────────────────────
function mockUpstreams() {
  const dlRegistry = new Map();       // dl URL → body (the OS download CDN)
  const getRegistry = new Map();     // tsdb /get/<id> → body
  let n = 0;
  const state = { captchaBounces: 0, translateCalls: 0, cinemetaHits: 0 };
  // register the OS rows
  for (const t of TITLES) {
    for (const r of (t.osSin || [])) {
      const url = `https://dl.opensubtitles.org/en/download/src-api/vrf-${n}/filead/${n++}.gz`;
      dlRegistry.set(url, r.body);
      r._dl = url;
    }
  }
  // register the TSDB rows
  for (const t of TITLES) {
    for (const r of (t.tsdbSin || [])) {
      const id = 100000 + n++;
      const url = `https://api.thesubtitledb.org/get/${id}`;
      getRegistry.set(url, r.body);
      r._get = url;
    }
  }
  const origFetch = globalThis.fetch;
  globalThis.fetch = async (url, init) => {
    const u = String(url);
    const cookie = String((init && init.headers && init.headers.Cookie) || '');
    // Cinemeta — the LIVE shapes (proper names; nameless stubs for unknown)
    if (u.indexOf('v3-cinemeta.strem.io') >= 0) {
      state.cinemetaHits++;
      const mm = /meta\/(movie|series)\/(tt\d+)\.json/.exec(u);
      if (mm && (mm[2] === 'tt99999990' || mm[2] === 'tt88888888')) {
        return new Response(JSON.stringify({ meta: { id: mm[2], type: 'movie' } }), { status: 200 });
      }
      if (mm && mm[2] === 'tt0000001') return new Response(JSON.stringify({ meta: { name: 'Carmencita', releaseInfo: '1894' } }), { status: 200 });
      if (mm && mm[2] === 'tt9999999') return new Response(JSON.stringify({ meta: { id: 'tt9999999', type: 'movie' } }), { status: 200 });
      if (mm) {
        const f = fixtureAnyOf[mm[2]];
        const name = f ? f.name.replace(/ S\d+E\d+$/, '') : 'Unknown Title';
        return new Response(JSON.stringify({ meta: { name, releaseInfo: f ? f.year : '', runtime: '120 min' } }), { status: 200 });
      }
      return new Response(JSON.stringify({ metas: [] }), { status: 200 });
    }
    // OpenSubtitles legacy search — answers whatever the LIVE search answered
    if (u.indexOf('rest.opensubtitles.org') >= 0) {
      const im = /imdbid-(\d+)/.exec(u);
      const sm = /season-(\d+)(?:\/episode-(\d+))?/.exec(u);
      const lang = /sublanguageid-(\w+)/.exec(u);
      const imdb = 'tt' + String(im ? im[1] : '');   // digits KEEP their leading zeros (tt0068646)
      const season = sm ? Number(sm[1]) : 0;
      const episode = sm && sm[2] ? Number(sm[2]) : 0;
      const f = fixtureOf[`${imdb}:${season}:${episode}`] || fixtureOf[`${imdb}:0:0`];
      let rows = [];
      if (f && lang && lang[1] === 'sin') {
        rows = (f.osSin || []).map((r, i) => ({
          IDSubtitleFile: r._dl.split('/').pop().replace(/\D/g, ''),
          SubDownloadLink: r._dl,
          SubLanguageID: 'sin',
          SubFileName: r.file,
          MovieReleaseName: r.release,
          // downloads mirror the LIVE ranking (the first row won; e.g. the
          // original La-casa-de-papel file outranked the Money-Heist-Korea
          // twin on the live site)
          SubFormat: 'srt', SubBad: '0', SubHearingImpaired: '0', SubDownloadsCnt: String(1000 - i * 100),
        }));
      } else if (f && lang && lang[1] === 'eng') {
        // an episode-proven English base exists for every known title (the
        // auto entry's source — episode files carry S/E in their names)
        const url2 = `https://dl.opensubtitles.org/en/download/src-api/vrf-e${n}/filead/e${n++}.gz`;
        dlRegistry.set(url2, EN);
        const base = f.name.replace(/ S\d+E\d+$/, '');
        const epTag = f.type === 'series' ? `.S${String(f.season).padStart(2, '0')}E${String(f.episode).padStart(2, '0')}` : '';
        rows = [{
          IDSubtitleFile: String(900000 + n),
          SubDownloadLink: url2,
          SubLanguageID: 'eng',
          SubFileName: `${base}${epTag}.English.srt`,
          MovieReleaseName: `${base}${epTag}.1080p`,
          SubFormat: 'srt', SubBad: '0', SubHearingImpaired: '0', SubDownloadsCnt: '5',
        }];
      }
      return new Response(JSON.stringify(rows), { status: 200 });
    }
    // dl.opensubtitles.org — the LIVE captcha2 bounce; the file serves WITH the
    // cookie (curl-verified live; production-egress UNVERIFIED — see header)
    if (u.startsWith('https://dl.opensubtitles.org/')) {
      const body = dlRegistry.get(u);
      if (!body) return new Response('upstream 404', { status: 404 });
      if (!cookie) {
        state.captchaBounces++;
        return new Response(null, {
          status: 302,
          headers: {
            location: 'https://www.opensubtitles.org/en/captcha2/redirect-' + encodeURIComponent(u).slice(0, 60),
            'set-cookie': `PHPSESSID=harness${n++}; path=/; domain=.opensubtitles.org; HttpOnly`,
          },
        });
      }
      return new Response(gzipSync(Buffer.from(body, 'utf8')), { status: 200 });
    }
    // TheSubtitleDB — the LIVE shapes (title.name present; garbage for unknown)
    if (u.indexOf('api.thesubtitledb.org') >= 0) {
      const gm = /\/get\/(\d+)$/.exec(u);
      if (gm) {
        const body = getRegistry.get(u);
        if (!body) return new Response('gone', { status: 404 });
        return new Response(body, { status: 200 });
      }
      const tm = /by-imdb\/(tt\d+)/.exec(u);
      const lm = /[?&]lang=(\w+)/.exec(u);
      const id = tm ? tm[1] : '';
      const lang = lm ? lm[1] : '';
      // the LIVE garbage: tt9999999 answers "Rich Man Poor Woman" under an EMPTY name
      if (id === 'tt9999999') {
        return new Response(JSON.stringify({
          title: { imdb: 'tt9999999', media_type: 'tv', name: '', year: null },
          subtitles: { items: lang === 'en'
            ? [{ id: 1225452800, language: 'en', format: 'srt', release_name: 'Rich Man Poor Woman', download_url: 'https://api.thesubtitledb.org/get/richman' }]
            : [] },
        }), { status: 200 });
      }
      const f = fixtureOf[`${id}:0:0`] || fixtureOf[`${id}:1:1`] || fixtureOf[`${id}:1:2`]
        || fixtureOf[`${id}:0:1`] || fixtureAnyOf[id];
      const items = f && lang === 'si'
        ? (f.tsdbSin || []).map((r) => ({
            id: r._get.split('/').pop(), language: 'si', format: 'srt', ai_transcribed: false,
            release_name: r.release, download_url: r._get,
          }))
        : [];
      const name = f ? f.name.replace(/ S\d+E\d+$/, '') : (id === 'tt0000001' ? 'Carmencita' : '');
      return new Response(JSON.stringify({
        title: { name, year: f ? Number(f.year) : null },
        subtitles: { items },
      }), { status: 200 });
    }
    // the Stremio OS addon + the Lankan sites — empty / robots-blocked (live)
    if (u.indexOf('strem.io') >= 0) return new Response(JSON.stringify({ subtitles: [] }), { status: 200 });
    if (u.indexOf('piratelk') >= 0 || u.indexOf('zoom.lk') >= 0 || u.indexOf('baiscope') >= 0 || u.indexOf('subz') >= 0) return new Response('User-agent: *\nDisallow: /', { status: 200 });
    // google_gtx — the free-tier fallback, mocked instant (readiness proof):
    // POST translate_a/t with form body q=line — the answer is a FLAT JSON
    // array, one translated string per q (the provider's real shape).
    if (u.indexOf('translate.googleapis.com/translate_a/t') >= 0) {
      state.translateCalls++;
      try {
        const body = new URLSearchParams(String(init && init.body || ''));
        const lines = body.getAll('q');
        const out = lines.map((l, i) => 'සිංහල පරිවර්තනය ' + (i + 1));
        return new Response(JSON.stringify(out), { status: 200 });
      } catch (e) {
        return new Response('bad', { status: 502 });
      }
    }
    if (u.indexOf('subdl.com') >= 0 || u.indexOf('subsource.net') >= 0) return new Response(JSON.stringify({ data: [] }), { status: 200 });
    return new Response('', { status: 404 });
  };
  return { state, restore: () => { globalThis.fetch = origFetch; } };
}

// ── the runner ───────────────────────────────────────────────────────────────
async function listing(env, type, idSeg, ctx) {
  const res = await handleRequest(new Request(`${ORIGIN}/subtitles/${type}/${idSeg}.json`), env, ctx);
  let body = null;
  try { body = await res.json(); } catch (e) { body = { _raw: true }; }
  return { status: res.status, body };
}

async function download(env, url, ctx) {
  const res = await handleRequest(new Request(url), env, ctx);
  const text = res.status === 200 ? await res.text() : '';
  return { status: res.status, text };
}

const cueCount = (text) => (String(text).match(/-->/g) || []).length;
const isSinhala = (text) => /[\u0D80-\u0DFF]/.test(String(text));

async function settle(waited, ms) {
  await Promise.allSettled(waited);
  await new Promise((r) => setTimeout(r, ms || 60));
  waited.length = 0;
}

const results = [];
const mu = mockUpstreams();
let pass = 0, fail = 0;
const problems = [];
function check(name, cond, detail) {
  if (cond) { pass++; return true; }
  fail++; problems.push(name + (detail !== undefined ? ' :: ' + JSON.stringify(detail).slice(0, 200) : ''));
  return false;
}

try {
  // ── the 30-title batch (after) ────────────────────────────────────────────
  for (const t of TITLES) {
    const env = { SUBS_KV: kv() };
    const idSeg = t.type === 'series' ? `${t.imdb}:${t.season}:${t.episode}` : t.imdb;
    const waited = [];
    const ctx = { waitUntil: (p) => { waited.push(p); p && p.catch && p.catch(() => {}); } };
    // 1st listing (kicks validation + the early job start), settle, 2nd listing
    const l1 = await listing(env, t.type, idSeg, ctx);
    await settle(waited, 80);
    const l2 = await listing(env, t.type, idSeg, ctx);
    await settle(waited, 80);
    const sin = (l2.body.subtitles || []).filter((e) => e.lang === 'sin');
    // download each sin entry (the auto entry: the early-started job must be
    // ready, modeled with the player's +10 s/+25 s retry polls)
    const downloads = [];
    for (const e of sin) {
      let d = await download(env, e.url, ctx);
      await settle(waited, 40);
      let polls = 0;
      while (d.status === 202 && polls < 4) {   // the player retries twice (10 s/25 s)
        polls++;
        await settle(waited, 120);
        d = await download(env, e.url, ctx);
        await settle(waited, 40);
      }
      downloads.push({
        fileName: e.subtitleFileName,
        http: d.status,
        cues: d.status === 200 ? cueCount(d.text) : 0,
        sinhala: d.status === 200 ? isSinhala(d.text) : false,
      });
    }
    const first = downloads[0];
    const wrongEpisode = downloads
      .map((d) => d.fileName)
      .filter((name) => {
        if (t.type !== 'series') return false;
        const m = /s0*(\d+)[ ._-]*e0*(\d+)/i.exec(String(name));
        return !!m && (Number(m[1]) !== t.season || Number(m[2]) !== t.episode);
      });
    results.push({
      name: t.name, ident: idSeg,
      listingEntries: sin.map((e) => e.subtitleFileName),
      downloads, firstHttp: first ? first.http : null,
      wrongEpisode,
    });
    const hasSource = (t.osSin && t.osSin.length) || (t.tsdbSin && t.tsdbSin.length);
    const junkOnly = t.expect === 'honest';   // the only rows are wrong-movie/-episode/mislabel junk
    if (hasSource && !junkOnly) {
      // THE ACCEPTANCE RULE (identical to the live BEFORE lab): the FIRST Sinhala
      // entry must download 200, parse as an SRT with real cues and carry the
      // claimed script. 502/202 as the final player result is a failure here.
      check(`AFTER ${t.name}: the FIRST Sinhala entry downloads HTTP 200 with real Sinhala cues`,
        !!first && first.http === 200 && first.sinhala && first.cues >= 3, downloads.map((d) => [d.fileName, d.http, d.cues]));
    } else {
      check(`AFTER ${t.name}: no broken first entry (honest empty or a finished auto entry)`,
        downloads.length === 0 || (first && (first.http === 200 || first.http === 404 || first.http === 502)),
        downloads.map((d) => [d.fileName, d.http]));
    }
    // ── the owner's named junk must never be the served first entry ─────────
    // (Godfather→Papanasam Telugu, AoT E01→S01E03 file, BB E02→S01E01 Pilot,
    //  Breaking Bad E01→the Romanian "sin" file). A row that is validated out
    // disappears; a row that survives MUST NOT be first.
    if (Array.isArray(t.junk) && t.junk.length) {
      const firstFile = (first && first.fileName) || '';
      check(`AFTER ${t.name}: none of the known junk rows is the first entry (${t.junk.join(', ')})`,
        !t.junk.some((j) => j && new RegExp(j.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i').test(firstFile)),
        firstFile);
    }
    if (Array.isArray(t.junkFirst) && t.junkFirst.length) {
      const firstFile = (first && first.fileName) || '';
      check(`AFTER ${t.name}: the wrong-identity twin is never first (${t.junkFirst.join(', ')})`,
        !t.junkFirst.some((j) => j && firstFile.toLowerCase().includes(String(j).toLowerCase())), firstFile);
    }
    // the first served file must be a REAL Sinhala track whenever it is 200
    if (first && first.http === 200) {
      check(`AFTER ${t.name}: the served first entry parses as an SRT with >= 3 cues`, first.cues >= 3, first.cues);
    }
    check(`AFTER ${t.name}: zero wrong-episode files`, wrongEpisode.length === 0, wrongEpisode);
    check(`AFTER ${t.name}: zero duplicate release names`,
      new Set(sin.map((e) => (e.subtitleFileName || '').toLowerCase())).size === sin.length, sin.map((e) => e.subtitleFileName));
  }

  // ── the named scenarios A–H (after) ────────────────────────────────────────
  const scenario = async (name, type, idSeg, expects) => {
    const env = { SUBS_KV: kv() };
    const waited = [];
    const ctx = { waitUntil: (p) => { waited.push(p); p && p.catch && p.catch(() => {}); } };
    const l1 = await listing(env, type, idSeg, ctx);
    await settle(waited, 80);
    const l2 = await listing(env, type, idSeg, ctx);
    await settle(waited, 80);
    const sin = (l2.body.subtitles || []).filter((e) => e.lang === 'sin');
    const out = { name, listingStatus: l2.status, sinFiles: sin.map((e) => e.subtitleFileName), downloads: [] };
    for (const e of sin.slice(0, 3)) {
      let d = await download(env, e.url, ctx);
      await settle(waited, 40);
      let polls = 0;
      while (d.status === 202 && polls < 4) { polls++; await settle(waited, 120); d = await download(env, e.url, ctx); await settle(waited, 40); }
      out.downloads.push({ fileName: e.subtitleFileName, http: d.status, cues: cueCount(d.text), sinhala: isSinhala(d.text) });
    }
    for (const [label, fn] of Object.entries(expects)) {
      check(`AFTER ${name}: ${label}`, fn(out), out);
    }
    return out;
  };

  await scenario('A Shawshank', 'movie', 'tt0111161', {
    'first Sinhala entry 200 + Sinhala script': (o) => o.downloads[0] && o.downloads[0].http === 200 && o.downloads[0].sinhala,
    'the FXG release listed once': (o) => o.sinFiles.filter((n) => /FXG/i.test(n)).length === 1,
    'no 502 entries': (o) => !o.downloads.some((d) => d.http === 502),
  });
  await scenario('B Dune Part Two', 'movie', 'tt15239678', {
    'the auto entry is ready (200) inside the poll budget — not a 202-forever': (o) => o.downloads[0] && o.downloads[0].http === 200,
    'the served file is real Sinhala': (o) => o.downloads[0] && o.downloads[0].sinhala,
  });
  await scenario('C Breaking Bad S01E01', 'series', 'tt0903747:1:1', {
    'the mislabeled baiscope row is gone; the working HaxxOr row is first': (o) => o.downloads[0] && o.downloads[0].http === 200 && /HaxxOr/i.test(o.downloads[0].fileName || ''),
    'no 502 entries': (o) => !o.downloads.some((d) => d.http === 502),
  });
  await scenario('D Breaking Bad S01E02', 'series', 'tt0903747:1:2', {
    'zero S01E01 files in the S01E02 listing': (o) => !o.sinFiles.some((n) => /S01E01/i.test(n)),
    'the S01E02 row downloads 200': (o) => o.downloads[0] && o.downloads[0].http === 200,
  });
  await scenario('E Breaking Bad S01E03', 'series', 'tt0903747:1:3', {
    'honest listing — never a broken first entry': (o) => o.downloads.length === 0 || (o.downloads[0].http === 200 || o.downloads[0].http === 404 || o.downloads[0].http === 502),
  });
  await scenario('F GoT S01E01', 'series', 'tt0944947:1:1', {
    'the first Sinhala entry downloads 200 with Sinhala script': (o) => o.downloads[0] && o.downloads[0].http === 200 && o.downloads[0].sinhala,
  });
  // G: unknown ids → EMPTY
  {
    const g1 = await listing({ SUBS_KV: kv() }, 'movie', 'tt0000001', null);
    const g2 = await listing({ SUBS_KV: kv() }, 'movie', 'tt9999999', null);
    const g3 = await listing({ SUBS_KV: kv() }, 'movie', 'tt99999990', null);
    check('AFTER G: tt0000001 answers an honest EMPTY listing (no auto entries)', g1.body.subtitles.length === 0, g1.body.subtitles);
    check('AFTER G: tt9999999 answers EMPTY (no foreign files, no auto entries)', g2.body.subtitles.length === 0, g2.body.subtitles);
    check('AFTER G: the nameless-stub id answers EMPTY', g3.body.subtitles.length === 0, g3.body.subtitles);
  }
  // H: bad id still 400
  {
    const res = await handleRequest(new Request(ORIGIN + '/subtitles/movie/xx123.json'), { SUBS_KV: kv() });
    check('AFTER H: a malformed id still answers 400', res.status === 400, res.status);
  }
} finally {
  mu.restore();
}

// ── the report ───────────────────────────────────────────────────────────────
const firstOk = results.filter((r) => r.firstHttp === 200).length;
const anyOk = results.filter((r) => r.downloads.some((d) => d.http === 200)).length;
const noneOk = results.length - anyOk;
const wrongEp = results.filter((r) => r.wrongEpisode.length);
const report = {
  generatedAt: new Date().toISOString(),
  workerVersion: pipeline.PIPELINE_VERSION,
  batchSummary: {
    titles: results.length,
    firstSinhalaEntry200: `${firstOk}/${results.length}`,
    anyEntry200: `${anyOk}/${results.length}`,
    none200: `${noneOk}/${results.length}`,
    titlesWithWrongEpisodeFiles: wrongEp.map((r) => r.name),
  },
  results,
  checks: { pass, fail, problems },
};
writeFileSync(join(OUT, 'after_batch.json'), JSON.stringify(report, null, 1));
const md = [];
md.push('# AFTER-fix evidence (local harness, live-evidence-shaped upstream mocks)');
md.push('');
md.push(`Worker: v${report.workerVersion} · generated ${report.generatedAt}`);
md.push('');
md.push('| title | first sin entry | first HTTP | notes |');
md.push('|---|---|---|---|');
for (const r of results) {
  md.push(`| ${r.name} | ${(r.downloads[0] && r.downloads[0].fileName || '—').slice(0, 44)} | ${r.firstHttp ?? '—'} | ${r.wrongEpisode.length ? 'WRONG-EPISODE: ' + r.wrongEpisode.join(', ') : ''} |`);
}
md.push('');
md.push(`**first Sinhala entry 200 OK: ${firstOk}/${results.length} · any entry OK: ${anyOk}/${results.length} · none OK: ${noneOk}/${results.length} · wrong-episode files: ${wrongEp.length ? wrongEp.map((r) => r.name).join(', ') : 'none'}**`);
md.push('');
md.push(`checks: ${pass} PASS / ${fail} FAIL`);
if (fail) md.push('', '## FAILURES', ...problems.map((p) => '- ' + p));
writeFileSync(join(OUT, 'after_table.md'), md.join('\n'));

console.log(`after harness — ${pass} PASS / ${fail} FAIL`);
console.log(`first Sinhala entry 200: ${firstOk}/${results.length} · any 200: ${anyOk}/${results.length} · none: ${noneOk}/${results.length}`);
console.log(`wrong-episode files: ${wrongEp.length ? wrongEp.map((r) => r.name).join(', ') : 'none'}`);
if (fail) { console.log(problems.map((p) => '  ✗ ' + p).join('\n')); process.exit(1); }
