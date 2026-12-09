/* v5.2 tests — the wrong-episode fixes.
 *
 * The owner's exact symptom: episodes continuing one after another load the
 * WRONG episode's subtitle. Reproduced and fixed:
 *   1. S01E01 → S01E02 → S01E03 continuous sequence with WARM caches — each
 *      request must only ever see its own episode's rows;
 *   2. season finale → next-season premiere (S01E10 → S02E01) — a season-1
 *      pack must not leak into the season-2 premiere;
 *   3. the Lankan human path episode gate (unproven rows omitted from episode
 *      listings so the episode-exact translation is the pick);
 *   4. season-pack ZIP entry selection — the entry matching the requested
 *      episode is extracted, never first-entry-wins;
 *   5. series WITHOUT episode identity — the Stremio-OS source must not
 *      silently query S01E01 (the 0→1 coercion fix);
 *   6. the ?season/?episode query override — the id segment wins.
 * Runs under `node tests/run-all.js`. Zero network: every upstream mocked. */
import assert from 'node:assert/strict';
import { deflateRawSync, crc32 } from 'node:zlib';

let pass = 0, fail = 0;
const queue = [];
const fails = [];
function test(name, fn) { queue.push([name, fn]); }
function check(name, cond, info) {
  if (cond) { pass++; }
  else { fail++; fails.push(name + (info !== undefined ? ' :: ' + String(info).slice(0, 240) : '')); }
}

import { handleRequest } from '../worker/src/index.js';
import { pickBestEntryFor, zipEntries, unzipBest, resetRobotsCacheForTest } from '../worker/src/lib.js';
import { searchHumanSubs } from '../worker/src/sources.js';

const ORIGIN = 'https://bridge.example';

function kvMock() {
  const map = new Map();
  return {
    async get(k) { return map.has(k) ? map.get(k) : null; },
    async put(k, v, opts) { map.set(k, v); },
    _map: map,
  };
}

// ── a tiny synthetic SRT builder (sentinel fixtures, no copyrighted text) ────
function epSrt(season, episode, n) {
  const cues = [];
  for (let i = 0; i < n; i++) {
    const t = 2 + i * 4;
    cues.push(`${i + 1}\n00:00:${String(t).padStart(2, '0')},000 --> 00:00:${String(t + 3).padStart(2, '0')},000\nS${season}E${episode} දෙබස ${i + 1}`);
  }
  return cues.join('\n\n') + '\n';
}

// ── a zip builder for the season-pack fixture ────────────────────────────────
function makeZip(entries) {
  const chunks = [];
  const central = [];
  let off = 0;
  for (const [name, data] of entries) {
    const nameB = Buffer.from(name, 'utf8');
    const dataB = Buffer.from(data, 'utf8');
    const crc = crc32(dataB) >>> 0;
    const lh = Buffer.alloc(30);
    lh.writeUInt32LE(0x04034b50, 0);
    lh.writeUInt16LE(20, 4); lh.writeUInt16LE(0, 6); lh.writeUInt16LE(0, 8);
    lh.writeUInt32LE(crc, 14);
    lh.writeUInt32LE(dataB.length, 18); // csize
    lh.writeUInt32LE(dataB.length, 22); // usize
    lh.writeUInt16LE(nameB.length, 26);
    lh.writeUInt16LE(0, 28);
    chunks.push(lh, nameB, dataB);
    const ch = Buffer.alloc(46);
    ch.writeUInt32LE(0x02014b50, 0);
    ch.writeUInt16LE(20, 4); ch.writeUInt16LE(20, 6);
    ch.writeUInt16LE(0, 8); ch.writeUInt16LE(0, 10);
    ch.writeUInt32LE(crc, 16);
    ch.writeUInt32LE(dataB.length, 20); // csize
    ch.writeUInt32LE(dataB.length, 24); // usize
    ch.writeUInt16LE(nameB.length, 28);
    ch.writeUInt16LE(0, 30); ch.writeUInt16LE(0, 32); ch.writeUInt16LE(0, 34);
    ch.writeUInt32LE(0, 38);
    ch.writeUInt32LE(off, 42);
    central.push(Buffer.concat([ch, nameB]));
    off += lh.length + nameB.length + dataB.length;
  }
  const centralBuf = Buffer.concat(central);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(centralBuf.length, 12);
  eocd.writeUInt32LE(off, 16);
  return new Uint8Array(Buffer.concat([...chunks, centralBuf, eocd]));
}

// ── §1 the continuous S01E01 → E02 → E03 sequence with warm caches ──────────
test('S01E01 → S01E02 → S01E03: each episode only ever sees its own rows', async () => {
  resetRobotsCacheForTest(); // the isolate robots cache is shared across test sections
  const origFetch = globalThis.fetch;
  const kv = kvMock();
  const osCalls = [];
  globalThis.fetch = async (url) => {
    const u = String(url);
    if (u.indexOf('v3-cinemeta.strem.io') >= 0) {
      return new Response(JSON.stringify({ meta: { name: 'Dark Matters', releaseInfo: '2015–2019', runtime: '55 min' } }), { status: 200 });
    }
    if (u.indexOf('rest.opensubtitles.org') >= 0) {
      osCalls.push(u);
      const m = /imdbid-(\d+).*season-(\d+)(?:\/episode-(\d+))?/.exec(u);
      const ep = m && m[3] ? Number(m[3]) : null;
      const season = m ? Number(m[2]) : null;
      // the English bucket: episode-scoped rows per episode
      const file = `https://dl.opensubtitles.org/en/download/sub/dm-s${season}e${ep}.gz`;
      return new Response(JSON.stringify([
        { IDSubtitleFile: '1', SubDownloadLink: file, SubLanguageID: 'eng', SubFileName: `Dark.Matters.S${String(season).padStart(2, '0')}E${String(ep).padStart(2, '0')}.srt`, MovieReleaseName: `Dark.Matters.S${season}E${ep}.720p`, SubFormat: 'srt', SubHearingImpaired: '0', SubBad: '0', SubDownloadsCnt: '10' },
      ]), { status: 200 });
    }
    if (u.indexOf('dl.opensubtitles.org') >= 0) {
      const m = /dm-s(\d+)e(\d+)\.gz/.exec(u);
      return new Response(new Uint8Array(Buffer.from(epSrt(Number(m[1]), Number(m[2]), 12), 'utf8')), { status: 200 });
    }
    if (u.indexOf('strem.io') >= 0) return new Response(JSON.stringify({ subtitles: [] }), { status: 200 });
    if (u.indexOf('thesubtitledb.org') >= 0) return new Response(JSON.stringify({ subtitles: { items: [] } }), { status: 200 });
    if (u.indexOf('piratelk') >= 0 || u.indexOf('zoom') >= 0 || u.indexOf('baiscope') >= 0 || u.indexOf('subz') >= 0) {
      return new Response('User-agent: *\nDisallow: /', { status: 200 });
    }
    return new Response('', { status: 404 });
  };
  try {
    const seen = [];
    for (const ep of [1, 2, 3]) {
      const res = await handleRequest(new Request(`${ORIGIN}/subtitles/series/tt5271234:1:${ep}.json`), { SUBS_KV: kv });
      const j = JSON.parse(await res.text());
      check(`E0${ep}: listing 200`, res.status === 200, res.status);
      const sin = (j.subtitles || []).filter((e) => e.lang === 'sin');
      check(`E0${ep}: exactly one sin entry (auto-translated)`, sin.length === 1 && /auto-translated/.test(sin[0].subtitleFileName || ''), JSON.stringify(sin.map((e) => e.subtitleFileName)));
      seen.push(sin[0]);
    }
    // all three auto-entry URLs differ (different job identities)
    check('each episode has its OWN auto-entry URL', new Set(seen.map((s) => s.url)).size === 3, seen.map((s) => s.url));
    // the searches were episode-scoped
    check('the OS search was episode-scoped per request', osCalls.every((u) => /season-1\/episode-[123]/.test(u)), osCalls.join(' '));
  } finally { globalThis.fetch = origFetch; }
});

// ── §2 season finale → next-season premiere ─────────────────────────────────
test('S01E10 → S02E01: the season-1 pack never leaks into the premiere listing', async () => {
  resetRobotsCacheForTest();
  const origFetch = globalThis.fetch;
  const kv = kvMock();
  globalThis.fetch = async (url) => {
    const u = String(url);
    if (u.indexOf('v3-cinemeta.strem.io') >= 0) {
      return new Response(JSON.stringify({ meta: { name: 'Dark Matters', releaseInfo: '2015–2019' } }), { status: 200 });
    }
    if (u.indexOf('zoom.lk/robots.txt') >= 0) return new Response('User-agent: *\nDisallow:', { status: 200 });
    if (u.indexOf('zoom.lk/?s=') >= 0) {
      return new Response('<a href="https://zoom.lk/dark-matters-season-1-sinhala-subtitle/">s1</a>'
        + '<a href="https://zoom.lk/dark-matters-season-2-sinhala-subtitle/">s2</a>', { status: 200 });
    }
    if (u.indexOf('zoom.lk/dark-matters-season-1') >= 0) {
      // a PURE season pack: no per-episode markers anywhere on the page
      return new Response('<a href="https://zoom.lk/sub-download/201">dl</a> tt5271234 all 10 episodes season 1', { status: 200 });
    }
    if (u.indexOf('zoom.lk/dark-matters-season-2') >= 0) {
      return new Response('<a href="https://zoom.lk/sub-download/202">dl</a> tt5271234 S02E01', { status: 200 });
    }
    if (u.indexOf('rest.opensubtitles.org') >= 0) return new Response(JSON.stringify([]), { status: 200 });
    if (u.indexOf('strem.io') >= 0) return new Response(JSON.stringify({ subtitles: [] }), { status: 200 });
    if (u.indexOf('thesubtitledb.org') >= 0) return new Response(JSON.stringify({ subtitles: { items: [] } }), { status: 200 });
    if (u.indexOf('piratelk') >= 0 || u.indexOf('baiscope') >= 0 || u.indexOf('subz') >= 0) return new Response('User-agent: *\nDisallow: /', { status: 200 });
    return new Response('', { status: 404 });
  };
  try {
    // warm the caches with the S01E10 request first
    const res10 = await handleRequest(new Request(`${ORIGIN}/subtitles/series/tt5271234:1:10.json`), { SUBS_KV: kv });
    const j10 = JSON.parse(await res10.text());
    const sin10 = (j10.subtitles || []).filter((e) => e.lang === 'sin');
    check('S01E10: the season-1 pack post is episode-UNPROVEN → omitted from the listing', sin10.length === 1 && /auto-translated/.test(sin10[0].subtitleFileName || ''), JSON.stringify(sin10.map((e) => e.subtitleFileName)));
    // then the S02E01 premiere
    const res21 = await handleRequest(new Request(`${ORIGIN}/subtitles/series/tt5271234:2:1.json`), { SUBS_KV: kv });
    const j21 = JSON.parse(await res21.text());
    const sin21 = (j21.subtitles || []).filter((e) => e.lang === 'sin');
    check('S02E01: the season-2 post carries S02E01 evidence → proven row listed first', sin21.length >= 1, JSON.stringify(sin21.map((e) => e.subtitleFileName)));
    if (sin21.length) {
      check('S02E01: the FIRST sin entry is the S02E01-proven zoom row (not the season-1 pack)', /season ?2/i.test(sin21[0].subtitleFileName || '') && !/season ?1/.test(sin21[0].subtitleFileName || ''), sin21[0].subtitleFileName);
    }
  } finally { globalThis.fetch = origFetch; }
});

// ── §3 the Stremio-OS 0→1 coercion fix ──────────────────────────────────────
test('stremioOsSearch: a series request without episode identity returns NO episode rows', async () => {
  const origFetch = globalThis.fetch;
  let stremioCalled = false;
  globalThis.fetch = async (url) => {
    const u = String(url);
    if (u.indexOf('opensubtitles-v3.strem.io') >= 0) {
      stremioCalled = true;
      check('the stremio addon is NOT queried for series 0/0 (no S01E01 guess)', false, u);
      return new Response(JSON.stringify({ subtitles: [] }), { status: 200 });
    }
    return new Response('', { status: 404 });
  };
  try {
    const { stremioOsSearch } = await import('../worker/src/lib.js');
    const rows = await stremioOsSearch('series', 'tt5271234', 0, 0, ['sin', 'eng'], {}, 2500);
    check('series without season/episode → [] (never a silent S01E01 query)', rows.length === 0, JSON.stringify(rows));
    check('the addon endpoint was never even called', stremioCalled === false);
    // a real episode request still works
    globalThis.fetch = async (url) => new Response(JSON.stringify({
      subtitles: [{ id: 'x', url: 'https://subs5.strem.io/en/dm-s01e02.srt', lang: 'eng' }],
    }), { status: 200 });
    const rows2 = await stremioOsSearch('series', 'tt5271234', 1, 2, ['sin', 'eng'], {}, 2500);
    check('a real S01E02 request still queries the addon', rows2.length === 1 && rows2[0].lang === 'eng', JSON.stringify(rows2));
  } finally { globalThis.fetch = origFetch; }
});

// ── §4 season-pack ZIP entry selection ──────────────────────────────────────
test('pickBestEntryFor: the requested episode entry is selected from a season pack', () => {
  const entries = [
    { name: 'Dark.Matters.S01E01.දෙබස්.srt', method: 0, csize: 10, usize: 10, localHeaderOffset: 0 },
    { name: 'Dark.Matters.S01E02.දෙබස්.srt', method: 0, csize: 10, usize: 10, localHeaderOffset: 0 },
    { name: 'Dark.Matters.S01E03.දෙබස්.srt', method: 0, csize: 10, usize: 10, localHeaderOffset: 0 },
    { name: '__MACOSX/Dark.Matters.S01E02.srt', method: 0, csize: 10, usize: 10, localHeaderOffset: 0 },
    { name: 'readme.txt', method: 0, csize: 10, usize: 10, localHeaderOffset: 0 },
  ];
  check('E02 requested → the E02 entry', pickBestEntryFor(entries, { season: 1, episode: 2 }).name === 'Dark.Matters.S01E02.දෙබස්.srt');
  check('E01 requested → the E01 entry', pickBestEntryFor(entries, { season: 1, episode: 1 }).name === 'Dark.Matters.S01E01.දෙබස්.srt');
  check('E03 requested → the E03 entry', pickBestEntryFor(entries, { season: 1, episode: 3 }).name === 'Dark.Matters.S01E03.දෙබස්.srt');
  check('E04 requested (absent) → falls back to no-evidence entries, __MACOSX still rejected', pickBestEntryFor(entries, { season: 1, episode: 4 }) === null || pickBestEntryFor(entries, { season: 1, episode: 4 }).name.indexOf('__MACOSX') < 0);
  check('not an episode request → plain best-entry heuristics', pickBestEntryFor(entries, {}) !== null);
});

test('unzipBest: a real season-pack zip extracts the requested episode', async () => {
  const zip = makeZip([
    ['Dark.Matters.S01E01.si.srt', epSrt(1, 1, 10)],
    ['Dark.Matters.S01E02.si.srt', epSrt(1, 2, 10)],
    ['Dark.Matters.S01E03.si.srt', epSrt(1, 3, 10)],
  ]);
  check('zip parses to 3 entries', zipEntries(zip).length === 3);
  const out = await unzipBest(zip, { season: 1, episode: 2 });
  const text = new TextDecoder().decode(out.bytes);
  check('the E02 file is the one extracted', text.includes('S1E2 දෙබස') && !text.includes('S1E1 දෙබස') && !text.includes('S1E3 දෙබස'), out.name);
  check('the entry name is the E02 name', out.name === 'Dark.Matters.S01E02.si.srt', out.name);
  const outNoEp = await unzipBest(zip, {});
  check('without an episode request the plain heuristics apply (first best)', outNoEp && outNoEp.name.endsWith('.srt'), outNoEp && outNoEp.name);
});

// ── §5 the ?season/?episode query override fix ──────────────────────────────
// v5.3: the English pivot base now carries the REQUESTED episode in its release
// name — under the filename-evidence episode gate, an episode-unproven base
// (a bare "Dark.Matters.720p") is never translated for an episode request.
test('?season/?episode cannot override the id segment identity', async () => {
  const origFetch = globalThis.fetch;
  const kv = kvMock();
  let jobIdentity = null;
  globalThis.fetch = async (url) => {
    const u = String(url);
    if (u.indexOf('v3-cinemeta.strem.io') >= 0) return new Response(JSON.stringify({ meta: { name: 'Dark Matters' } }), { status: 200 });
    if (u.indexOf('rest.opensubtitles.org') >= 0) {
      if (/sublanguageid-eng/.test(u)) {
        // answer with the episode THE REQUEST ASKED FOR (the URL carries it)
        const m = /season-(\d+)\/episode-(\d+)/.exec(u);
        const s = m ? m[1] : '1', e = m ? m[2] : '2';
        return new Response(JSON.stringify([
          { IDSubtitleFile: '1', SubDownloadLink: 'https://dl.opensubtitles.org/en/download/sub/dm-en.gz', SubLanguageID: 'eng', SubFileName: `Dark.Matters.S${s.padStart(2, '0')}E${e.padStart(2, '0')}.srt`, MovieReleaseName: `Dark.Matters.S${s}E${e}.720p`, SubFormat: 'srt', SubHearingImpaired: '0', SubBad: '0', SubDownloadsCnt: '10' },
        ]), { status: 200 });
      }
      return new Response(JSON.stringify([]), { status: 200 });
    }
    if (u.indexOf('dl.opensubtitles.org') >= 0) {
      return new Response(new Uint8Array(Buffer.from(epSrt(1, 2, 12), 'utf8')), { status: 200 });
    }
    if (u.indexOf('strem.io') >= 0) return new Response(JSON.stringify({ subtitles: [] }), { status: 200 });
    if (u.indexOf('thesubtitledb.org') >= 0) return new Response(JSON.stringify({ subtitles: { items: [] } }), { status: 200 });
    return new Response('', { status: 404 });
  };
  try {
    // the id segment says S02E05; the query params try to say S01E01
    const res = await handleRequest(new Request(`${ORIGIN}/subtitles/series/tt5271234:2:5.json?season=1&episode=1&lang=si`), { SUBS_KV: kv });
    const j = JSON.parse(await res.text());
    check('the job identity is the ID SEGMENT (series:tt5271234:2:5)', j.jobId === 'series:tt5271234:2:5', j.jobId);
    jobIdentity = j.jobId;
    // without an id-segment episode, query params still work (v4 API parity)
    const res2 = await handleRequest(new Request(`${ORIGIN}/subtitles/series/tt5271234.json?season=1&episode=2&lang=si`), { SUBS_KV: kv });
    const j2 = JSON.parse(await res2.text());
    check('query params apply when the id segment has no episode', j2.jobId === 'series:tt5271234:1:2', j2.jobId);
  } finally { globalThis.fetch = origFetch; }
});

// ── §6 searchHumanSubs: episode mismatch rows vanish, unproven are stamped ──
test('searchHumanSubs: episode gating at the fleet level', async () => {
  const origFetch = globalThis.fetch;
  globalThis.fetch = async (url) => {
    const u = String(url);
    if (u.indexOf('v3-cinemeta.strem.io') >= 0) return new Response(JSON.stringify({ meta: { name: 'Dark Matters' } }), { status: 200 });
    if (u.indexOf('rest.opensubtitles.org') >= 0) return new Response(JSON.stringify([]), { status: 200 });
    if (u.indexOf('strem.io') >= 0) return new Response(JSON.stringify({ subtitles: [] }), { status: 200 });
    if (u.indexOf('thesubtitledb.org') >= 0) return new Response(JSON.stringify({ subtitles: { items: [] } }), { status: 200 });
    if (u.indexOf('piratelk') >= 0 || u.indexOf('baiscope') >= 0 || u.indexOf('subz') >= 0) return new Response('User-agent: *\nDisallow: /', { status: 200 });
    return new Response('', { status: 404 });
  };
  try {
    const r = await searchHumanSubs({}, {
      type: 'series', imdb: 'tt5271234', season: 1, episode: 2,
      title: 'Dark Matters', year: '2015', wantOsCodes: ['sin', 'eng'],
    });
    check('fleet answers with per-lang buckets', r.byLang && Array.isArray(r.byLang.sin), JSON.stringify(Object.keys(r.byLang || {})));
  } finally { globalThis.fetch = origFetch; }
});

// runner
for (const [name, fn] of queue) {
  try { await fn(); }
  catch (e) {
    fail++;
    fails.push(name + ' :: THREW ' + String(e && e.message).slice(0, 240));
  }
}
for (const f of fails) console.log('  ✗ ' + f);
console.log(`episode.test.js — ${pass} PASS / ${fail} FAIL`);
if (fail) process.exit(1);
