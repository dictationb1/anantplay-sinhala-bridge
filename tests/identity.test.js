/* v5.2 tests — identity.js + the wrong-movie fixes.
 *
 * Every regression that let a WRONG MOVIE become the auto-picked first entry:
 *   1. the ZoomLK IMDb gate bypass — a foreign post printing ANOTHER tt id
 *      passed on one shared title token (v5.1: zoom had no tt gate at all);
 *   2. one-token overlap — "matrix" alone must not surface "Matrix
 *      Resurrections" (the v5.1 `.some()` pre-filter);
 *   3. same title, different year — the year must be EQUAL, not just present;
 *   4. one-word titles ("Dune") — work via exact title + year/ID evidence;
 *   5. sequel-number titles — "Dune: Part Two" must not match the 2021 "Dune";
 *   6. tier-0 weak rows vs IMDb-exact rows — identity beats tier/downloads;
 *   7. junk-only listing — the sin group vanishes so the auto-translated
 *      English fallback becomes the first entry.
 * Runs under `node tests/run-all.js`. Zero network: every upstream mocked. */
import assert from 'node:assert/strict';

let pass = 0, fail = 0;
const queue = [];
const fails = [];
function test(name, fn) { queue.push([name, fn]); }
function check(name, cond, info) {
  if (cond) { pass++; }
  else { fail++; fails.push(name + (info !== undefined ? ' :: ' + String(info).slice(0, 220) : '')); }
}

import {
  titleTokens, strongTitleMatch, episodeGateOf, looksForcedOrHi, fpsEvidenceOf,
} from '../worker/src/identity.js';
import { searchHumanSubs, dedupeAndRank } from '../worker/src/sources.js';
import { handleRequest } from '../worker/src/index.js';

// ── §1 the strong title match (the no-IDs fallback gate) ────────────────────
test('strongTitleMatch: all words + sequel + year', () => {
  check('tokens: "Dune: Part Two" → [dune, 2]', JSON.stringify(titleTokens('Dune: Part Two')) === JSON.stringify(['dune', '2']), titleTokens('Dune: Part Two'));
  check('full match ok', strongTitleMatch('the-matrix-1999-sinhala-subtitles', 'The Matrix', '1999').ok === true);
  check('wrong movie rejected (missing word)', strongTitleMatch('matrix-resurrections-2021-sinhala', 'The Matrix', '1999').ok === false);
  check('sequel missing rejected', strongTitleMatch('dune-2021-sinhala', 'Dune: Part Two', '2023').ok === false);
  check('sequel present accepted', strongTitleMatch('dune-part-two-2023-sinhala', 'Dune: Part Two', '2023').ok === true);
  check('same title different year rejected', strongTitleMatch('the-matrix-2003-sinhala', 'The Matrix', '1999').ok === false, strongTitleMatch('the-matrix-2003-sinhala', 'The Matrix', '1999').reason);
  check('one-word + year ok', strongTitleMatch('dune-2021-sinhala', 'Dune', '2021').ok === true);
  check('one-word wrong year rejected', strongTitleMatch('dune-1984-sinhala', 'Dune', '2021').ok === false);
  check('one-word NO year rejected (not enough identity)', strongTitleMatch('dune-2021-sinhala', 'Dune', '').ok === false, 'a single word alone is never identity');
  check('rejection carries the reason', /lacks the word/.test(strongTitleMatch('another-movie-2020', 'The Matrix', '1999').reason));
});

test('episodeGateOf: exact / mismatch / unproven', () => {
  check('S01E02 exact', episodeGateOf(['dark-s01e02-sinhala'], 1, 2) === 'exact');
  check('S01E02 vs E03 mismatch', episodeGateOf(['dark-s01e02-sinhala'], 1, 3) === 'mismatch');
  check('1x02 exact', episodeGateOf(['dark-1x02-sinhala'], 1, 2) === 'exact');
  check('season-1-episode-2 exact', episodeGateOf(['dark season 1 episode 2 sinhala'], 1, 2) === 'exact');
  check('season pack unproven', episodeGateOf(['dark-season-1-sinhala-subs'], 1, 2) === 'unproven');
  check('movie-style post unproven', episodeGateOf(['dark-2017-sinhala'], 1, 2) === 'unproven');
  check('wrong season mismatches', episodeGateOf(['dark-s02e01-sinhala'], 1, 2) === 'mismatch');
  check('ep-only marker unproven for another field', episodeGateOf(['dark-season-1-subs'], 1, 2) === 'unproven');
  check('E23 cannot match E2 (anchored)', episodeGateOf(['show-s01e23-sinhala'], 1, 2) === 'mismatch');
  check('no episode request → none', episodeGateOf(['anything'], 0, 0) === 'none');
});

test('looksForcedOrHi + fpsEvidenceOf', () => {
  check('forced detected', looksForcedOrHi('Movie.2023.forced.1080p') === true);
  check('hi detected', looksForcedOrHi('Movie.2023.HI.srt') === true);
  check('sdh detected', looksForcedOrHi('Movie.SDH.720p') === true);
  check('plain release clean', looksForcedOrHi('Movie.2023.1080p.BluRay.x264') === false);
  check('fps marker read', fpsEvidenceOf('Movie.2023.1080p.23.976fps.BluRay') === 23.976);
  check('no fps marker → null (a year or the show "24" cannot fake it)', fpsEvidenceOf('24.S01E03.1080p') === null);
  check('bare number is not fps', fpsEvidenceOf('Movie 2023 1080p') === null);
});

// ── §2 the ZoomLK gate bypass (the v5.1 bug) — mocked zoom.lk ────────────────
test('zoomlk: a foreign post printing ANOTHER tt id is rejected', async () => {
  const origFetch = globalThis.fetch;
  const seen = { posts: 0 };
  // the searched movie: The Matrix tt0133093 (1999). zoom search answers a
  // link to a DIFFERENT movie's post whose page prints tt20969586 (Matrix
  // Resurrections) — the exact foreign-post shape from the owner's report.
  globalThis.fetch = async (url) => {
    const u = String(url);
    if (u.indexOf('zoom.lk/robots.txt') >= 0) return new Response('User-agent: *\nDisallow:', { status: 200 });
    if (u.indexOf('zoom.lk/?s=') >= 0) {
      return new Response('<a href="https://zoom.lk/matrix-resurrections-2021-sinhala-subtitle/">x</a>', { status: 200 });
    }
    if (u.indexOf('zoom.lk/matrix-resurrections') >= 0) {
      seen.posts++;
      return new Response('<p>Watch Matrix Resurrections online</p><a href="https://zoom.lk/sub-download/98765">download</a> tt20969586 tt20969586', { status: 200 });
    }
    return new Response('', { status: 404 });
  };
  try {
    const { zoomLkSourceSearch } = await import('../worker/src/sources.js');
    const rows = await zoomLkSourceSearch('tt0133093', 0, 0, 'The Matrix', {}, '1999');
    check('the foreign post (another tt id) is NOT surfaced', rows.length === 0, JSON.stringify(rows.map((r) => r.release)));
    check('the post page was inspected (the gate ran)', seen.posts === 1, seen.posts);
  } finally { globalThis.fetch = origFetch; }
});

test('zoomlk: the REQUESTED tt id on the post page passes', async () => {
  const origFetch = globalThis.fetch;
  globalThis.fetch = async (url) => {
    const u = String(url);
    if (u.indexOf('zoom.lk/robots.txt') >= 0) return new Response('User-agent: *\nDisallow:', { status: 200 });
    if (u.indexOf('zoom.lk/?s=') >= 0) {
      return new Response('<a href="https://zoom.lk/the-matrix-1999-sinhala-subtitle/">x</a>', { status: 200 });
    }
    if (u.indexOf('zoom.lk/the-matrix-1999') >= 0) {
      return new Response('<a href="https://zoom.lk/sub-download/11111">download</a> tt0133093', { status: 200 });
    }
    return new Response('', { status: 404 });
  };
  try {
    const { zoomLkSourceSearch } = await import('../worker/src/sources.js');
    const rows = await zoomLkSourceSearch('tt0133093', 0, 0, 'The Matrix', {}, '1999');
    check('the correct post surfaces with identity=imdb', rows.length === 1 && rows[0].identity === 'imdb', JSON.stringify(rows));
    check('url is the zoom sub-download', rows[0] && rows[0].url === 'https://zoom.lk/sub-download/11111');
  } finally { globalThis.fetch = origFetch; }
});

test('zoomlk: one-token overlap alone never surfaces another movie', async () => {
  const origFetch = globalThis.fetch;
  globalThis.fetch = async (url) => {
    const u = String(url);
    if (u.indexOf('zoom.lk/robots.txt') >= 0) return new Response('User-agent: *\nDisallow:', { status: 200 });
    if (u.indexOf('zoom.lk/?s=') >= 0) {
      // a post slug sharing ONLY the token "matrix"
      return new Response('<a href="https://zoom.lk/matrix-resurrections-2021-sinhala-subtitle/">x</a>', { status: 200 });
    }
    return new Response('', { status: 404 });
  };
  try {
    const { zoomLkSourceSearch } = await import('../worker/src/sources.js');
    const rows = await zoomLkSourceSearch('tt0133093', 0, 0, 'The Matrix', {}, '1999');
    check('one shared token is not enough (slug pre-filter)', rows.length === 0, JSON.stringify(rows.map((r) => r.release)));
  } finally { globalThis.fetch = origFetch; }
});

test('piratelk: a post printing another tt id is rejected (parity with zoom)', async () => {
  const origFetch = globalThis.fetch;
  globalThis.fetch = async (url) => {
    const u = String(url);
    if (u.indexOf('piratelk.com/robots.txt') >= 0) return new Response('User-agent: *\nAllow: /', { status: 200 });
    if (u.indexOf('piratelk.com/wp-json') >= 0) {
      return new Response(JSON.stringify([{
        slug: 'matrix-resurrections-2021',
        title: { rendered: 'Matrix Resurrections (2021) සිංහල උපසිරැසි' },
        content: { rendered: 'tt20969586 <a href="https://piratelk.com/download/matrix-4/">dl</a>' },
      }]), { status: 200 });
    }
    return new Response('', { status: 404 });
  };
  try {
    const { pirateLkSourceSearch } = await import('../worker/src/sources.js');
    const rows = await pirateLkSourceSearch('tt0133093', 0, 0, 'The Matrix', {}, '1999');
    check('piratelk foreign tt id rejected', rows.length === 0, JSON.stringify(rows.map((r) => r.release)));
  } finally { globalThis.fetch = origFetch; }
});

// ── §3 ranking: identity beats tier, episode-proven beats unproven ──────────
test('dedupeAndRank: IMDb-exact beats weak title fallback regardless of tier', () => {
  const out = dedupeAndRank([
    { provider: 'piratelk', url: 'https://p/1', release: 'the-matrix-sinhala', tier: 0, downloads: 0, identity: 'title+year' },
    { provider: 'opensubtitles', url: 'https://o/1', release: 'The.Matrix.1999.srt', tier: 1, downloads: 5, identity: 'imdb-exact' },
  ]);
  check('identity-exact first even at tier 1', out[0].identity === 'imdb-exact', JSON.stringify(out.map((r) => r.identity)));
});

test('dedupeAndRank: episode-exact beats episode-unproven regardless of tier/downloads', () => {
  const out = dedupeAndRank([
    { provider: 'piratelk', url: 'https://p/1', release: 'dark-season-1-pack', tier: 0, downloads: 99, identity: 'imdb', episodeGate: 'unproven' },
    { provider: 'opensubtitles', url: 'https://o/1', release: 'Dark.S01E02.srt', tier: 1, downloads: 1, identity: 'imdb-exact', episodeGate: 'exact' },
  ], { type: 'series', season: 1, episode: 2 });
  check('episode-exact first', out[0].episodeGate === 'exact', JSON.stringify(out.map((r) => r.episodeGate)));
});

test('dedupeAndRank: forced/HI sinks within its tier', () => {
  const out = dedupeAndRank([
    { provider: 'opensubtitles', url: 'https://o/1', release: 'Movie.forced.srt', tier: 1, downloads: 99, identity: 'imdb-exact', forced: true },
    { provider: 'opensubtitles', url: 'https://o/2', release: 'Movie.2023.srt', tier: 1, downloads: 1, identity: 'imdb-exact', forced: false },
  ]);
  check('non-forced first', out[0].forced === false, JSON.stringify(out.map((r) => r.release)));
});

// ── §4 the full listing: junk-only sin bucket falls back to the translation ──
// v5.3: the mock also answers an English source (the real world always has one
// for a known title) — under the honest no-source rule a title with NOTHING
// anywhere gets an empty listing, so the junk-sin→auto fallback needs a real
// translation base to stay honest.
test('listing: a junk-only Sinhala bucket yields ONLY the auto-translated entry', async () => {
  const origFetch = globalThis.fetch;
  globalThis.fetch = async (url) => {
    const u = String(url);
    if (u.indexOf('v3-cinemeta.strem.io') >= 0) {
      return new Response(JSON.stringify({ meta: { name: 'The Matrix', releaseInfo: '1999', runtime: '136 min' } }), { status: 200 });
    }
    if (u.indexOf('zoom.lk/robots.txt') >= 0) return new Response('User-agent: *\nDisallow:', { status: 200 });
    if (u.indexOf('zoom.lk/?s=') >= 0) {
      // ONLY a foreign post exists (the wrong-movie junk case)
      return new Response('<a href="https://zoom.lk/matrix-resurrections-2021-sinhala-subtitle/">x</a>', { status: 200 });
    }
    if (u.indexOf('zoom.lk/matrix-resurrections') >= 0) {
      return new Response('<a href="https://zoom.lk/sub-download/98765">download</a> tt20969586', { status: 200 });
    }
    if (u.indexOf('rest.opensubtitles.org') >= 0) {
      // an English source exists (the auto entry has a real translation base)
      if (u.indexOf('sublanguageid-eng') >= 0) {
        return new Response(JSON.stringify([
          { IDSubtitleFile: '5', SubDownloadLink: 'https://dl.opensubtitles.org/en/download/src-api/vrf-x/filead/5.gz', SubLanguageID: 'eng', SubFileName: 'The.Matrix.1999.srt', MovieReleaseName: 'The.Matrix.1999.720p', SubFormat: 'srt', SubHearingImpaired: '0', SubBad: '0', SubDownloadsCnt: '99' },
        ]), { status: 200 });
      }
      return new Response(JSON.stringify([]), { status: 200 });
    }
    if (u.indexOf('strem.io') >= 0) return new Response(JSON.stringify({ subtitles: [] }), { status: 200 });
    if (u.indexOf('thesubtitledb.org') >= 0) return new Response(JSON.stringify({ subtitles: { items: [] } }), { status: 200 });
    if (u.indexOf('piratelk') >= 0 || u.indexOf('baiscope') >= 0 || u.indexOf('subz') >= 0) return new Response('User-agent: *\nDisallow: /', { status: 200 });
    return new Response('', { status: 404 });
  };
  try {
    const res = await handleRequest(new Request('https://bridge.example/subtitles/movie/tt0133093.json'), {});
    const j = JSON.parse(await res.text());
    const sin = (j.subtitles || []).filter((e) => e.lang === 'sin');
    check('junk-only listing: exactly ONE sin entry (the auto-translation)', sin.length === 1, JSON.stringify(sin.map((e) => e.subtitleFileName)));
    check('the first sin entry is the auto-translated one (the correct fallback)', /auto-translated/.test(sin[0].subtitleFileName || ''), sin[0].subtitleFileName);
    check('the auto entry URL is a v5 job token', /\/sub\/v5[A-Za-z0-9_-]+\.srt/.test(sin[0].url), sin[0].url);
  } finally { globalThis.fetch = origFetch; }
});

// runner
for (const [name, fn] of queue) {
  try { await fn(); }
  catch (e) {
    fail++;
    fails.push(name + ' :: THREW ' + String(e && e.message).slice(0, 220));
  }
}
for (const f of fails) console.log('  ✗ ' + f);
console.log(`identity.test.js — ${pass} PASS / ${fail} FAIL`);
if (fail) process.exit(1);
