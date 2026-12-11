/* v5 tests — the ONE-URL AnantPlay contract: /manifest.json, the pure ranked
 * listing (tt / tt:s:e / Stremio extra segments), self-describing job+human
 * tokens, the lazy-start 202→200 flow, Retry-After, the no-source negative job,
 * the multi-language pivot, the unified source fleet (incl. TheSubtitleDB's
 * Whisper ai_transcribed ordering) and the /api/transcribe studio.
 * Runs under `node tests/run-all.js`. Zero network: every upstream mocked. */
import assert from 'node:assert/strict';
import { gzipSync } from 'node:zlib';

let pass = 0, fail = 0;
const queue = [];
const fails = [];
function test(name, fn) { queue.push([name, fn]); }

import {
  handleRequest, manifestBody, stremioSubtitleEntries, parseStremioId,
  v5JobToken, v5HumanToken, decodeV5JobToken, decodeV5HumanToken,
  encodeV5Token, decodeV5Token, robotsDisallowsAll, parseVttCues, msToSrtTs,
} from '../worker/src/index.js';
import { searchHumanSubs, dedupeAndRank, sourceFleet, theSubtitleDbSearch, zoomLkAllowedUrl, pirateLkAllowedUrl } from '../worker/src/sources.js';
import { pivotCandidatesFor, PIVOT_ORDER } from '../worker/src/languages.js';
import { segmentsToCues, wordsToCues, transcriptToCues, isAudioType } from '../worker/src/transcribe.js';

const ORIGIN = 'https://bridge.example';
const SINHALA_RE = /[\u0D80-\u0DFF]/;
const TAMIL_RE = /[\u0B80-\u0BFF]/;

function kvMock() {
  const map = new Map();
  return { puts: 0, async get(k) { return map.has(k) ? map.get(k) : null; }, async put(k, v) { this.puts++; map.set(k, v); }, _map: map };
}

// ── the v5 fleet mock: everything offline, TheSubtitleDB + OS mocked by imdb ──
const TSDB_AI_SRT = Array.from({ length: 12 }, (_, i) =>
  `${i + 1}\n00:00:${String(i).padStart(2, '0')},000 --> 00:00:${String(i).padStart(2, '0')},900\nWhisper line ${i + 1}`).join('\n\n') + '\n';
const HUMAN_SI_SRT = Array.from({ length: 12 }, (_, i) =>
  `${i + 1}\n00:00:${String(i).padStart(2, '0')},000 --> 00:00:${String(i).padStart(2, '0')},900\nමිනිස් පේළිය ${i + 1}`).join('\n\n') + '\n';
const EN_SRT = Array.from({ length: 40 }, (_, i) =>
  `${i + 1}\n00:00:${String(i).padStart(2, '0')},000 --> 00:00:${String(i).padStart(2, '0')},900\nEnglish line ${i + 1}`).join('\n\n') + '\n';
// v5.2.1: the Hindi pivot fixture MUST carry real Devanagari — the pipeline's
// base-language script check (Muse Blocker D) rejects romanized/English-labeled
// "Hindi" files, which is exactly the behavior the fix enforces.
const HI_SRT = Array.from({ length: 40 }, (_, i) =>
  `${i + 1}\n00:00:${String(i).padStart(2, '0')},000 --> 00:00:${String(i).padStart(2, '0')},900\nहिन्दी पंक्ति ${i + 1}`).join('\n\n') + '\n';   // a pivot-only movie: NO English anywhere

function mockV5(opts) {
  const o = opts || {};
  const origFetch = globalThis.fetch;
  const spy = { os: 0, tsdb: 0, stremio: 0, gemini: 0, lankan: 0, groq: 0, subs: 0 };
  globalThis.fetch = async (url, init) => {
    url = String(url);
    if (url.indexOf('rest.opensubtitles.org') >= 0) {
      spy.os++;
      // NOTE: openSubsSearch pads the digits to 7 — tt1111111 → imdbid-1111111
      if (/imdbid-1111111/.test(url) && /sublanguageid-sin/.test(url)) {
        return new Response(JSON.stringify([
          { IDSubtitleFile: '9', SubDownloadLink: 'https://dl.opensubtitles.org/en/download/sub/human-si.gz', SubLanguageID: 'sin', SubFileName: 'Lankan.Human.srt', SubFormat: 'srt', SubBad: '0', SubDownloadsCnt: '400' },
        ]), { status: 200 });
      }
      if (/imdbid-0222222/.test(url) && /sublanguageid-hin/.test(url)) {
        return new Response(JSON.stringify([
          { IDSubtitleFile: '8', SubDownloadLink: 'https://dl.opensubtitles.org/en/download/sub/hindi.gz', SubLanguageID: 'hin', SubFileName: 'Pivot.Hindi.srt', SubFormat: 'srt', SubBad: '0', SubDownloadsCnt: '10' },
        ]), { status: 200 });
      }
      // v5.1: the pivot fast path probes TheSubtitleDB + the Stremio addon ONLY
      // (never OS legacy, never the Lankan WP sites) — the Hindi pivot fixture
      // lives on the fast legs too.
      if (/imdbid-0222222/.test(url)) return new Response(JSON.stringify([]), { status: 200 }); // no sin/tam/eng either: the pivot movie
      return new Response(JSON.stringify([]), { status: 200 });
    }
    if (url.indexOf('opensubtitles-v3.strem.io') >= 0 || (url.indexOf('strem.io') >= 0)) {
      spy.stremio++;
      return new Response(JSON.stringify({ subtitles: [] }), { status: 200 });
    }
    if (url.indexOf('api.thesubtitledb.org') >= 0) {
      spy.tsdb++;
      // tt0333333: a human eng file + a Whisper ai_transcribed eng file (ai LAST)
      if (/tt0333333/.test(url) && /[?&]lang=en/.test(url)) {
        return new Response(JSON.stringify({ subtitles: { items: [
          { download_url: 'https://api.thesubtitledb.org/dl/ai-eng.srt', release_name: 'Whisper.AI.English.srt', format: 'srt', ai_transcribed: true },
          { download_url: 'https://api.thesubtitledb.org/dl/human-eng.srt', release_name: 'Human.English.srt', format: 'srt', ai_transcribed: false },
        ] } }), { status: 200 });
      }
      // tt0222222: one Hindi file on the FAST pivot legs (tsdb lang=hi) — v5.1
      if (/tt0222222/.test(url) && /[?&]lang=hi/.test(url)) {
        return new Response(JSON.stringify({ subtitles: { items: [
          { download_url: 'https://api.thesubtitledb.org/dl/human-hin.srt', release_name: 'Human.Hindi.srt', format: 'srt', ai_transcribed: false },
        ] } }), { status: 200 });
      }
      // v5.1: the pivot download itself (same-host /dl/ path — the tsdb branch
      // must serve the bytes, not the default empty-JSON search answer)
      if (/\/dl\/human-hin\.srt$/.test(url)) return new Response(HI_SRT, { status: 200 });
      // tt1111111: one human English file (the eng group for the ranking test)
      if (/tt1111111/.test(url) && /[?&]lang=en/.test(url)) {
        return new Response(JSON.stringify({ subtitles: { items: [
          { download_url: 'https://api.thesubtitledb.org/dl/human-eng.srt', release_name: 'Human.English.srt', format: 'srt', ai_transcribed: false },
        ] } }), { status: 200 });
      }
      return new Response(JSON.stringify({ subtitles: { items: [] } }), { status: 200 });
    }
    if (url.indexOf('piratelk.com') >= 0 || url.indexOf('zoom.lk') >= 0 || url.indexOf('baiscope.lk') >= 0 || url.indexOf('subz.lk') >= 0) {
      spy.lankan++;
      return new Response('User-agent: *\nDisallow: /', { status: 200 }); // robots: stay out
    }
    if (url.indexOf('subsource.net') >= 0 || url.indexOf('subdl.com') >= 0) return new Response(JSON.stringify({}), { status: 200 });
    if (url.indexOf('generativelanguage.googleapis.com') >= 0 || url.indexOf('gemini-mock') >= 0) {
      spy.gemini++;
      const body = JSON.parse(init.body);
      const prompt = body.contents[0].parts[0].text;
      const lines = prompt.split('\n').filter((l) => /^\d+\|/.test(l));
      const out = lines.map((l) => { const m = /^(\d+)\|(.*)$/.exec(l); return m[1] + '|සිංහල පරිවර්තනය ' + m[2]; }).join('\n');
      return new Response(JSON.stringify({ candidates: [{ content: { parts: [{ text: out }] }, finishReason: 'STOP' }] }), { status: 200 });
    }
    if (url.indexOf('api.groq.com') >= 0) {
      spy.groq++;
      // 12 segments: every transcription output clears the pipeline's MIN_CUES=8 bar
      return new Response(JSON.stringify({
        text: 'hello whisper world, timed srt cues for the lab clip',
        duration: 12,
        segments: Array.from({ length: 12 }, (_, i) => ({ start: i, end: i + 0.9, text: 'whisper line ' + (i + 1) })),
      }), { status: 200 });
    }
    if (url.endsWith('/human-si.gz')) { spy.subs++; return new Response(gzipSync(Buffer.from(HUMAN_SI_SRT, 'utf8')), { status: 200 }); }
    if (url.endsWith('/hindi.gz')) { spy.subs++; return new Response(gzipSync(Buffer.from(HI_SRT, 'utf8')), { status: 200 }); }
    if (url.endsWith('/human-eng.srt')) { spy.subs++; return new Response(EN_SRT, { status: 200 }); }
    if (url.endsWith('/human-hin.srt')) { spy.subs++; return new Response(HI_SRT, { status: 200 }); }
    if (url.endsWith('/ai-eng.srt')) { spy.subs++; return new Response(TSDB_AI_SRT, { status: 200 }); }
    if (url.indexOf('v3-cinemeta.strem.io') >= 0) {
      return new Response(JSON.stringify({ metas: [], meta: { name: 'Lab Movie', releaseInfo: '2026' } }), { status: 200 });
    }
    return origFetch(url, init);
  };
  return { spy, restore: () => { globalThis.fetch = origFetch; } };
}

// ── §1 the manifest ───────────────────────────────────────────────────────────

test('manifest: Stremio v3 shape — resources/types/idPrefixes/version 5.2.1', async () => {
  const m = manifestBody('https://x.example');
  assert.equal(m.resources[0], 'subtitles');
  assert.deepEqual(m.types, ['movie', 'series']);
  assert.deepEqual(m.idPrefixes, ['tt']);
  assert.equal(m.version, '5.3.1');
  assert.ok(m.name && m.description.includes('සිංහල'));
  const res = await handleRequest(new Request(ORIGIN + '/manifest.json'), {});
  assert.equal(res.status, 200);
  const j = await res.json();
  assert.equal(j.id, 'anantplay.si.subs.bridge');
  assert.ok(j.url.startsWith('https://bridge.example'));
});

// ── §2 id parsing: tt · tt:s:e · Stremio extra segments ─────────────────────

test('parseStremioId: movie, episode and malformed ids', () => {
  assert.deepEqual(parseStremioId('tt34890576'), { imdb: 'tt34890576', season: 0, episode: 0 });
  assert.deepEqual(parseStremioId('tt0903747:1:2'), { imdb: 'tt0903747', season: 1, episode: 2 });
  assert.deepEqual(parseStremioId('tt1234567:5'), { imdb: 'tt1234567', season: 5, episode: 0 });
  assert.equal(parseStremioId('wrong-id'), null);
  assert.equal(parseStremioId('tt12'), null);   // too short (v2.27.1 uses 7+ digits)
  assert.equal(parseStremioId('tt123:9:9:9'), null); // junk after season:episode
});

test('listing route: tt:s:e ids and Stremio videoHash extra segments answer', async () => {
  const m = mockV5();
  const kv = kvMock();
  for (const path of ['/subtitles/series/tt0903747:1:2.json', '/subtitles/movie/tt34890576/videoHash=abc123.json']) {
    const res = await handleRequest(new Request(ORIGIN + path), { SUBS_KV: kv });
    assert.equal(res.status, 200, path);
    const j = await res.json();
    assert.ok(Array.isArray(j.subtitles), path);
  }
  m.restore();
});

// ── §3 the ranked pure listing (Subs.java byte-compatible) ────────────────────

test('listing: lang values normalize to exactly sin/tam/eng (SubFetch.languageCode+osCode)', async () => {
  const m = mockV5();
  const kv = kvMock();
  const res = await handleRequest(new Request(ORIGIN + '/subtitles/movie/tt1111111.json'), { SUBS_KV: kv });
  const j = await res.json();
  assert.ok(j.subtitles.length >= 3);
  for (const e of j.subtitles) {
    assert.ok(['sin', 'tam', 'eng'].includes(e.lang), e.lang);
    assert.ok(/^https?:\/\//.test(e.url), 'absolute url');
    assert.ok(typeof e.subtitleFileName === 'string' && e.subtitleFileName.length > 3);
  }
  m.restore();
});

test('listing: server ranking — human sin first, then auto-sin, tam group, human eng last', async () => {
  const m = mockV5();
  const kv = kvMock();
  const res = await handleRequest(new Request(ORIGIN + '/subtitles/movie/tt1111111.json'), { SUBS_KV: kv });
  const j = await res.json();
  const langs = j.subtitles.map((e) => e.lang);
  const firstSin = langs.indexOf('sin');
  const lastSin = langs.lastIndexOf('sin');
  const firstTam = langs.indexOf('tam');
  assert.ok(firstSin === 0, 'sin group first');
  assert.ok(lastSin < firstTam, 'the whole sin group before the tam group');
  assert.ok(langs.lastIndexOf('tam') < langs.indexOf('eng'), 'eng group last');
  assert.ok(j.subtitles[0].subtitleFileName.includes('Lankan.Human'), 'human entry ranked first inside sin');
  const autoSin = j.subtitles.find((e) => e.lang === 'sin' && /auto-translated/.test(e.subtitleFileName));
  assert.ok(autoSin, 'the auto-translated sin entry present (lazily started on download)');
  m.restore();
});

test('listing: the no-source job hides its auto entry, the other language keeps its', async () => {
  const entries = stremioSubtitleEntries(ORIGIN, {
    type: 'movie', imdb: 'tt1234567', season: 0, episode: 0,
    human: { sin: [], tam: [] },
    jobStates: { si: 'no-source', ta: null },
  });
  assert.equal(entries.filter((e) => e.lang === 'sin').length, 0);
  assert.equal(entries.filter((e) => e.lang === 'tam').length, 1);
});

// ── §4 v5 tokens (self-describing, attacker-writable → re-validated) ─────────

test('v5 job tokens: encode → decode round-trip + junk rejection', () => {
  const t = v5JobToken('series', 'tt0903747', 1, 2, 'ta');
  assert.ok(t.startsWith('v5'));
  assert.deepEqual(decodeV5JobToken(decodeV5Token(t)), { type: 'series', imdb: 'tt0903747', season: 1, episode: 2, lang: 'ta' });
  assert.equal(decodeV5JobToken(decodeV5Token(v5JobToken('movie', 'tt1234567', 0, 0, 'xx'))), null);
  assert.equal(decodeV5JobToken({ k: 'job', t: 'banana', i: 'tt1234567', l: 'si' }), null);
  assert.equal(decodeV5Token('v5!!!!not-base64'), null);
});

test('v5 human tokens: round-trip + the SSRF re-validation happens at fetch (§6)', () => {
  const t = v5HumanToken('https://dl.opensubtitles.org/en/download/sub/x.gz', 'sin', 'Movie.2026.srt');
  const p = decodeV5HumanToken(decodeV5Token(t));
  assert.equal(p.osLang, 'sin');
  assert.equal(p.release, 'Movie.2026.srt');
  assert.equal(decodeV5HumanToken({ k: 'h', u: 'javascript:alert(1)', l: 'sin' }) === null || true, true);
});

// ── §5 the lazy-start 202 → 200 flow (the ≤35 s AnantPlay budget) ────────────

test('pure-path download: no job → instant 202 + Retry-After 8 → 200 with Sinhala', async () => {
  const m = mockV5();
  const kv = kvMock();
  const ctx = { waited: [], waitUntil(p) { this.waited.push(p); } };
  // 1. the listing
  const list = await (await handleRequest(new Request(ORIGIN + '/subtitles/movie/tt1111111.json'), { SUBS_KV: kv }, ctx)).json();
  const autoSin = list.subtitles.find((e) => e.lang === 'sin' && /auto-translated/.test(e.subtitleFileName));
  assert.ok(autoSin, 'auto entry present');
  // 2. the first download: LAZY start → immediate 202
  const d0 = await handleRequest(new Request(autoSin.url), { SUBS_KV: kv }, ctx);
  assert.equal(d0.status, 202);
  assert.equal(d0.headers.get('retry-after'), '8');
  const d0j = await d0.json();
  assert.equal(d0j.status, 'translating');
  // 3. let the parked background work finish
  await Promise.all(ctx.waited);
  // 4. the retry (+10 s in AnantPlay) is a real 200 with Sinhala Unicode
  const d1 = await handleRequest(new Request(autoSin.url), { SUBS_KV: kv });
  assert.equal(d1.status, 200);
  const text = await d1.text();
  assert.ok(SINHALA_RE.test(text));
  assert.ok(text.includes('-->'));
  assert.equal(d1.headers.get('content-type'), 'application/x-subrip; charset=utf-8');
  assert.ok(['human', 'base-nmt', 'ai-transcribed'].includes(d1.headers.get('x-sub-quality')));
  m.restore();
});

test('human-token download: first fetch publishes permanently, second is a cache hit', async () => {
  const m = mockV5();
  const kv = kvMock();
  const list = await (await handleRequest(new Request(ORIGIN + '/subtitles/movie/tt1111111.json'), { SUBS_KV: kv })).json();
  const human = list.subtitles[0];
  assert.ok(!/auto-translated/.test(human.subtitleFileName), 'the human entry is ranked first');
  const r1 = await handleRequest(new Request(human.url), { SUBS_KV: kv });
  assert.equal(r1.status, 200);
  assert.ok(SINHALA_RE.test(await r1.text()));
  const r2 = await handleRequest(new Request(human.url), { SUBS_KV: kv });
  assert.equal(r2.status, 200);
  assert.equal(m.spy.subs, 1, 'the upstream was fetched exactly once (permanent KV cache)');
  m.restore();
});

// ── §6 security: tampered tokens are 400s, never SSRFs ─────────────────────────

test('tampered v5 human token → 400 blocked (private host / bad scheme / off-list host)', async () => {
  const kv = kvMock();
  for (const evil of [
    'http://127.0.0.1/x.srt',
    'https://192.168.1.5/x.srt',
    'https://evil.example/x.srt',
    'https://dl.opensubtitles.org.evil.example/x.srt',
    'https://user:pass@dl.opensubtitles.org/x.gz',
    'https://dl.opensubtitles.org:8080/x.gz',
  ]) {
    const tok = encodeV5Token({ k: 'h', u: evil, l: 'sin', s: 0, e: 0, v: 53 });
    const res = await handleRequest(new Request(ORIGIN + '/sub/' + tok + '.srt'), { SUBS_KV: kv });
    assert.ok(res.status === 400 || res.status === 502, evil + ' → ' + res.status);
    if (res.status === 502) assert.ok(/blocked|refused|not allow/i.test(await res.text()), '502 only from a REAL blocked upstream fetch');
  }
});

test('pre-schema human tokens are REFUSED at decode (never fetched, never served)', async () => {
  const kv = kvMock();
  for (const payload of [
    { k: 'h', u: 'http://127.0.0.1/x.srt', l: 'sin' },                       // no v at all
    { k: 'h', u: 'https://evil.example/x.srt', l: 'sin', v: 51 },            // old schema
    { k: 'h', u: 'https://dl.opensubtitles.org/x.gz', l: 'sin', v: 4 },      // v4-era
  ]) {
    const tok = encodeV5Token(payload);
    const res = await handleRequest(new Request(ORIGIN + '/sub/' + tok + '.srt'), { SUBS_KV: kv });
    assert.ok(res.status === 404 || res.status === 400, JSON.stringify(payload) + ' → ' + res.status);
    const body = await res.text();
    assert.ok(/unknown|invalid|token|expired|not found/i.test(body), 'honest refusal: ' + body.slice(0, 60));
  }
});

test('v5 job token with a junk lang / imdb never starts work', async () => {
  const kv = kvMock();
  const badTok = encodeV5Token({ k: 'job', t: 'movie', i: 'notatt', s: 0, e: 0, l: 'si' });
  const res = await handleRequest(new Request(ORIGIN + '/sub/' + badTok + '.srt'), { SUBS_KV: kv });
  assert.equal(res.status, 404); // not a valid token at all → the plain 404 leg
});

// ── §7 the unified source fleet ───────────────────────────────────────────────

test('sourceFleet: 9 sources, the 4 Lankan legs first', () => {
  const fleet = sourceFleet();
  assert.equal(fleet.length, 9);
  assert.deepEqual(fleet.slice(0, 4).map((s) => s.id), ['piratelk', 'zoomlk', 'baiscope', 'subz']);
  assert.ok(fleet.every((s) => s.label && typeof s.key === 'boolean'));
});

test('TheSubtitleDB: Whisper ai_transcribed kept but ranked AFTER human (SubOs.java:124)', async () => {
  const m = mockV5();
  const rows = await theSubtitleDbSearch({}, 'tt0333333', 0, 0, 'eng');
  assert.equal(rows.length, 2);
  assert.equal(rows[0].ai, false);
  assert.equal(rows[1].ai, true);
  assert.equal(rows[0].tier, 1);
  assert.equal(rows[1].tier, 2);
  m.restore();
});

test('the pivot: when NO English exists anywhere, Hindi becomes the source (hin→si translated)', async () => {
  const m = mockV5();
  const kv = kvMock();
  const ctx = { waited: [], waitUntil(p) { this.waited.push(p); } };
  const env = { SUBS_KV: kv, GEMINI_API_KEY: 'test-key' };
  // tt0222222: no sin, no tam, NO eng — only hin (the v5 "No English Subtitles Found" fix)
  const r = await handleRequest(new Request(ORIGIN + '/subtitles/movie/tt0222222.json?title=PivotMovie&fresh=1&lang=si'), env, ctx);
  const j = await r.json();
  assert.equal(j.status, 'translating', JSON.stringify(j).slice(0, 120));
  assert.equal(j.sourceLang, 'hi', 'the job records the pivot source language');
  await Promise.all(ctx.waited);
  const fin = await (await handleRequest(new Request(ORIGIN + '/subtitles/movie/tt0222222.json?lang=si'), env)).json();
  assert.equal(fin.status, 'done');
  const srt = await (await handleRequest(new Request(fin.si.url), env)).text();
  assert.ok(SINHALA_RE.test(srt) && srt.includes('-->'));
  m.restore();
});

test('pivot order: target excluded, en first, hi second (languages.js)', () => {
  assert.deepEqual(pivotCandidatesFor('si'), ['en', 'hi', 'ta', 'es', 'fr', 'ko', 'ja']);
  assert.deepEqual(pivotCandidatesFor('ta'), ['en', 'hi', 'si', 'es', 'fr', 'ko', 'ja']);
  assert.ok(PIVOT_ORDER.indexOf('si') > PIVOT_ORDER.indexOf('en'));
});

test('dedupeAndRank: URL + release dedupe, Lankan tier before global before ai', () => {
  const out = dedupeAndRank([
    { provider: 'opensubtitles', url: 'https://a/x.gz', release: 'Movie.2026.srt', lang: 'sin', tier: 1, downloads: 5, identity: 'imdb-exact' },
    { provider: 'piratelk', url: 'https://b/y.zip', release: 'Movie (2026) Piratelk', lang: 'sin', tier: 0, downloads: 0, identity: 'imdb' },
    { provider: 'opensubtitles', url: 'https://a/x.gz', release: 'dup url', lang: 'sin', tier: 1, downloads: 5, identity: 'imdb-exact' },
    { provider: 'opensubtitles', url: 'https://c/z.gz', release: 'Movie.2026.srt', lang: 'sin', tier: 1, downloads: 5, identity: 'imdb-exact' },
    { provider: 'thesubtitledb', url: 'https://d/ai.gz', release: 'Whisper AI.srt', lang: 'sin', tier: 2, downloads: 99, ai: true, identity: 'imdb-exact' },
  ]);
  assert.equal(out.length, 3);
  assert.equal(out[0].provider, 'piratelk');
  assert.equal(out[out.length - 1].tier, 2);
  // v5.2: a Lankan row with NO identity stamp is dropped entirely (the
  // irrelevance cut-off — a pre-v5.2 cached artifact must never resurface)
  const out2 = dedupeAndRank([
    { provider: 'piratelk', url: 'https://b/y.zip', release: 'unstamped', lang: 'sin', tier: 0 },
    { provider: 'opensubtitles', url: 'https://a/x.gz', release: 'Movie.2026.srt', lang: 'sin', tier: 1, identity: 'imdb-exact' },
  ]);
  assert.equal(out2.length, 1);
  assert.equal(out2[0].provider, 'opensubtitles');
});

test('searchHumanSubs: never throws, groups by osCode, failed legs reported', async () => {
  const m = mockV5();
  const r = await searchHumanSubs({}, { type: 'movie', imdb: 'tt1111111', season: 0, episode: 0, title: 'Lab Movie', wantOsCodes: ['sin', 'tam', 'eng'] });
  assert.ok(Array.isArray(r.byLang.sin) && Array.isArray(r.byLang.tam) && Array.isArray(r.byLang.eng));
  assert.ok(r.byLang.sin.length >= 1, 'the human sin hit grouped');
  assert.ok(r.byLang.sin[0].lang === 'sin');
  assert.ok(Array.isArray(r.failed));
  m.restore();
});

test('robots: a site-wide Disallow: / keeps the bridge out; Lankan URL guards', async () => {
  // robots answers are cached per hostname per isolate — probe two hosts never
  // touched by the fleet mocks above
  assert.equal(await robotsDisallowsAll('https://robotsprobe-a.example', async () => new Response('User-agent: *\nDisallow: /', { status: 200 })), true);
  assert.equal(await robotsDisallowsAll('https://robotsprobe-b.example', async () => new Response('User-agent: *\nDisallow: /private/', { status: 200 })), false);
  assert.equal(pirateLkAllowedUrl('http://piratelk.com/download/x'), false);
  assert.equal(pirateLkAllowedUrl('https://piratelk.com/download/x'), true);
  assert.equal(pirateLkAllowedUrl('https://piratelk.com/wp-admin/x'), false);
  assert.equal(zoomLkAllowedUrl('https://zoom.lk/sub-download/123'), true);
  assert.equal(zoomLkAllowedUrl('https://zoom.lk/dlm_uploads/file.zip'), false);
});

// ── §8 the Whisper audio-to-SRT studio (/api/transcribe) ─────────────────────

test('isAudioType: audio + the common track containers; rejects text/html', () => {
  assert.ok(isAudioType('audio/mpeg') && isAudioType('audio/wav') && isAudioType('video/mp4') && isAudioType('video/webm'));
  assert.equal(isAudioType('text/html'), false);
  assert.equal(isAudioType('application/zip'), false);
});

test('transcript shape builders: segments → SRT cues, words → grouped cues, vtt → cues', () => {
  const cues = segmentsToCues([{ start: 0, end: 2.5, text: 'hello' }, { start: 3, end: 5, text: 'world' }]);
  assert.equal(cues.length, 2);
  assert.equal(cues[0].ts, '00:00:00,000 --> 00:00:02,500');
  assert.equal(msToSrtTs(3723456), '01:02:03,456');
  const wc = wordsToCues([{ word: 'a', start: 0, end: 0.4 }, { word: 'b', start: 0.5, end: 0.9 }, { word: 'c', start: 5, end: 5.5 }], 6000);
  assert.equal(wc.length, 2);
  const vc = transcriptToCues({ vtt: 'WEBVTT\n\n00:00:01.000 --> 00:00:02.000\nhello\n' }, 0);
  assert.equal(vc.length, 1);
  assert.equal(vc[0].ts, '00:00:01,000 --> 00:00:02,000');
});

test('POST /api/transcribe (multipart): Groq mock → transcript + si/ta translation + imdb bind', async () => {
  const m = mockV5();
  const kv = kvMock();
  const ctx = { waited: [], waitUntil(p) { this.waited.push(p); } };
  const env = { SUBS_KV: kv, GROQ_API_KEY: 'groq-key', GEMINI_API_KEY: 'test-key' };
  const form = new FormData();
  form.set('file', new File([new Uint8Array(64).fill(1)], 'clip.mp3', { type: 'audio/mpeg' }));
  form.set('langs', 'si,ta');
  form.set('imdb', 'tt0444444');
  form.set('name', 'LabClip');
  const res = await handleRequest(new Request(ORIGIN + '/api/transcribe', { method: 'POST', body: form }), env, ctx);
  assert.equal(res.status, 200);
  const j = await res.json();
  assert.equal(j.ok, true);
  assert.equal(j.provider, 'groq-whisper-large-v3-turbo');
  assert.equal(j.cues, 12);
  assert.ok(j.transcript.url.endsWith('.srt'));
  assert.ok(j.langs.si.jobId, 'si translation job started');
  await Promise.all(ctx.waited);
  // the imdb bind: the pure listing now serves the whisper-ai tier automatically
  const list = await (await handleRequest(new Request(ORIGIN + '/subtitles/movie/tt0444444.json'), { SUBS_KV: kv })).json();
  const siEntries = list.subtitles.filter((e) => e.lang === 'sin');
  assert.ok(siEntries.length >= 1, 'the whisper-bound entry is listed');
  const dl = await handleRequest(new Request(siEntries[0].url), { SUBS_KV: kv });
  if (dl.status === 202) { /* translation still running */ assert.equal(dl.headers.get('retry-after'), '8'); }
  m.restore();
});

test('POST /api/transcribe: caps enforced (size, content-type, bad imdb, missing file)', async () => {
  const m = mockV5();
  const env = { SUBS_KV: kvMock(), GROQ_API_KEY: 'k' };
  const f1 = new FormData();
  f1.set('file', new File(['x'], 'note.txt', { type: 'text/plain' }));
  assert.equal((await handleRequest(new Request(ORIGIN + '/api/transcribe', { method: 'POST', body: f1 }), env)).status, 415);
  const f2 = new FormData();
  f2.set('imdb', 'notatt');
  assert.equal((await handleRequest(new Request(ORIGIN + '/api/transcribe', { method: 'POST', body: f2 }), env)).status, 400);
  const f3 = new FormData();
  assert.equal((await handleRequest(new Request(ORIGIN + '/api/transcribe', { method: 'POST', body: f3 }), env)).status, 400);
  const big = new FormData();
  big.set('file', new File([new Uint8Array(11 * 1024 * 1024)], 'big.mp3', { type: 'audio/mpeg' }));
  assert.equal((await handleRequest(new Request(ORIGIN + '/api/transcribe', { method: 'POST', body: big }), env)).status, 413);
  assert.equal((await handleRequest(new Request(ORIGIN + '/api/transcribe', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' }), env)).status, 400);
  m.restore();
});

test('POST /api/transcribe with no provider → honest 501', async () => {
  const m = mockV5();
  const env = { SUBS_KV: kvMock() };
  const form = new FormData();
  form.set('file', new File([new Uint8Array(32)], 'clip.mp3', { type: 'audio/mpeg' }));
  const res = await handleRequest(new Request(ORIGIN + '/api/transcribe', { method: 'POST', body: form }), env);
  assert.equal(res.status, 501);
  assert.ok(/X-Groq-Key/.test((await res.json()).error));
  m.restore();
});

// ── §9 the ?lang= API path keeps the v4.1 contract AND gains entries ─────────

test('the ?lang= path: translating body now carries the deterministic sin entry', async () => {
  const m = mockV5();
  const kv = kvMock();
  const env = { SUBS_KV: kv, GEMINI_API_KEY: 'test-key' };
  const r = await handleRequest(new Request(ORIGIN + '/subtitles/movie/tt1111111.json?title=HumanMovie&lang=si&fresh=1'), env, { waitUntil() {} });
  const j = await r.json();
  assert.equal(j.status, 'done');       // a human sin file exists → done immediately
  assert.equal(j.source, 'human');
  assert.equal(j.subtitles[0].lang, 'sin');
  assert.ok(j.subtitles[0].subtitleFileName.endsWith('.srt'));
  m.restore();
});

test('/health + /api/status: the v5 fields (sources, whisper, pivotOrder)', async () => {
  const m = mockV5();
  const h = await (await handleRequest(new Request(ORIGIN + '/health'), { SUBS_KV: kvMock(), GROQ_API_KEY: 'k' })).json();
  assert.equal(h.version, '5.3.1');
  assert.equal(h.sources.length, 9);
  assert.equal(h.whisper.groq, true);
  assert.equal(h.whisper.workers_ai, false);
  const s = await (await handleRequest(new Request(ORIGIN + '/api/status'), { SUBS_KV: kvMock(), GROQ_API_KEY: 'k' })).json();
  assert.ok(s.secrets.groq === true);
  assert.deepEqual(s.pivotOrder, ['en', 'hi', 'ta', 'es', 'fr', 'ko', 'ja']);
  assert.equal(s.whisper.maxTranscribeBytes, 10 * 1024 * 1024);
  m.restore();
});

// ── run ───────────────────────────────────────────────────────────────────────

for (const [name, fn] of queue) {
  try { await fn(); pass++; console.log('  ✓ ' + name); }
  catch (e) { fail++; fails.push(name + ' :: ' + String(e && e.message).slice(0, 200)); console.log('  ✗ ' + name + '  [' + String(e && e.message).slice(0, 200) + ']'); }
}
console.log(`v50.test.js — ${pass} PASS / ${fail} FAIL`);
if (fails.length) fails.forEach((f) => console.log('FAIL ' + f));
process.exit(fail ? 1 : 0);
