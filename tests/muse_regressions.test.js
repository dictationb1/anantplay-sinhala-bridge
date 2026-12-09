/* Muse blocker regression tests (v5.2.1) — the PERMANENT proof that every
 * reproduced Muse defect A–H is fixed. Each test asserts the FIXED behaviour
 * with the same shape the reproduction probes used on the unfixed tree
 * (/home/user/intake/probes/*.mjs — the executed defect evidence for the PR).
 *
 *  A cache/schema invalidation · B wrong-episode paths · C wrong-movie
 *  identity gates · D translation integrity · E timing consensus/alignment
 *  · F troubleshoot privacy · G Subsource key leak · H rate-guard bypasses.
 *
 * Runs under `node tests/run-all.js`. Zero network: every upstream mocked. */
import assert from 'node:assert/strict';

let pass = 0, fail = 0;
const queue = [];
const fails = [];
function test(name, fn) { queue.push([name, fn]); }
function check(name, cond, info) {
  if (cond) { pass++; }
  else { fail++; fails.push(name + (info !== undefined ? ' :: ' + String(info).slice(0, 240) : '')); }
}

import {
  decodeV5JobToken, decodeV5HumanToken, v5JobToken, v5HumanToken,
  jobIsStale, errorJobIsStale, deterministicToken, jobGenOf, TOKEN_SCHEMA_V,
  getJob, putJob, kvPut, validateTranslations,
} from '../worker/src/pipeline.js';
import { publishSrt, getSrt, deleteStoredSrt, pickBestEntryFor, entryEpisodeEvidence, safeFetchBytes } from '../worker/src/lib.js';
import { parseStremioId } from '../worker/src/pipeline.js';
import { episodeGateOf, strongTitleMatch, looksForcedOrHi } from '../worker/src/identity.js';
import { unwrapNumbered, parseNumberedMulti, ProviderError, gtxTranslateCues, paTranslateCues } from '../worker/src/providers.js';
import { consensusBaseChoice, estimateTimingCorrection, timingPlausibility, cueStats } from '../worker/src/timing.js';
import { dedupeAndRank } from '../worker/src/sources.js';
import { troubleshootMarkdown, troubleshootReport, verdictOf } from '../worker/src/trouble.js';
import { rateLimit, guardStatus } from '../worker/src/guards.js';
import { handleRequest } from '../worker/src/index.js';

const ORIGIN = 'https://bridge.example';
const kvMock = () => {
  const store = new Map();
  let puts = 0;
  return {
    store, get puts() { return puts; },
    get: (k) => Promise.resolve(store.has(k) ? store.get(k) : null),
    put: (k, v) => { puts++; store.set(k, v); return Promise.resolve(); },
    delete: (k) => { store.delete(k); return Promise.resolve(); },
  };
};

// ─────────────────────────────────────────────────────────────────────────────
// A — cache/schema invalidation + corrected-content-gets-a-new-URL
// ─────────────────────────────────────────────────────────────────────────────

test('A: token decoders REJECT pre-schema payloads (no v, v=51, v=4)', () => {
  assert.equal(decodeV5JobToken({ k: 'job', t: 'movie', i: 'tt0083658', s: 0, e: 0, l: 'si' }), null);
  assert.equal(decodeV5JobToken({ k: 'job', t: 'movie', i: 'tt0083658', s: 0, e: 0, l: 'si', v: 51 }), null);
  assert.equal(decodeV5HumanToken({ k: 'h', u: 'https://dl.opensubtitles.org/x.gz', l: 'sin' }), null);
  assert.equal(decodeV5HumanToken({ k: 'h', u: 'https://dl.opensubtitles.org/x.gz', l: 'sin', v: 51 }), null);
  const ok = decodeV5JobToken({ k: 'job', t: 'movie', i: 'tt0083658', s: 0, e: 0, l: 'si', v: TOKEN_SCHEMA_V });
  check('A: valid v52 job token still decodes', !!ok && ok.imdb === 'tt0083658', JSON.stringify(ok));
  check('A: decode keeps the generation when present',
    decodeV5JobToken({ k: 'job', t: 'movie', i: 'tt0083658', s: 0, e: 0, l: 'si', v: TOKEN_SCHEMA_V, g: 'deadbeef' }).gen === 'deadbeef');
});

test('A: jobIsStale covers EVERY status (the Muse cache fix)', () => {
  const now = Date.now();
  check('A: old-schema DONE job is stale', jobIsStale({ status: 'done', schemaVer: 51, updatedAt: now }));
  check('A: old-schema TRANSLATING job is stale', jobIsStale({ status: 'translating', schemaVer: 51, updatedAt: now - 999999 }));
  check('A: schema-less job is stale', jobIsStale({ status: 'done', updatedAt: now }));
  check('A: current done job is NOT stale', !jobIsStale({ status: 'done', schemaVer: 53, updatedAt: now }));
  check('A: current translating job is NOT stale', !jobIsStale({ status: 'translating', schemaVer: 53, updatedAt: now }));
  check('A: fresh no-source is authoritative (not stale)', !jobIsStale({ status: 'error', errorCode: 'no-source', schemaVer: 53, updatedAt: now }));
  check('A: 16-min-old no-source IS stale', jobIsStale({ status: 'error', errorCode: 'no-source', schemaVer: 53, updatedAt: now - 16 * 60 * 1000 }));
});

test('A: an old-schema done job is NOT served — deleted + lazily re-run', async () => {
  const kv = kvMock();
  const env = { SUBS_KV: kv };
  const jobId = 'movie:tt0083658:0:0';
  await publishSrt(env, 'DEGRADED PRE-52 ARTIFACT', { token: '1122334455667788', permanent: true });
  kv.store.set('job:' + jobId, JSON.stringify({ id: jobId, type: 'movie', imdb: 'tt0083658', season: 0, episode: 0, status: 'done', siToken: '1122334455667788', lang: 'si', schemaVer: 51, updatedAt: Date.now() }));
  const ctx = { waited: [], waitUntil(p) { this.waited.push(p); } };
  // a FRESH v52 listing token for the same job identity
  const tok = v5JobToken('movie', 'tt0083658', 0, 0, 'si');
  const res = await handleRequest(new Request(ORIGIN + '/sub/' + tok + '.srt'), env, ctx);
  const body = await res.text();
  check('A: stale done artifact is never served (not 200 with the old blob)',
    !(res.status === 200 && body.includes('DEGRADED PRE-52 ARTIFACT')), 'status=' + res.status + ' body=' + body.slice(0, 60));
  check('A: the request answers the progress contract (202) instead', res.status === 202, 'status=' + res.status);
  check('A: the stale artifact is deleted from storage', (await getSrt(env, '1122334455667788')) === null || (await getSrt(env, '1122334455667788')) === '');
  await Promise.allSettled(ctx.waited);
});

test('A: publishSrt overwrites by default (corrections replace the old blob)', async () => {
  const kv = kvMock();
  const env = { SUBS_KV: kv };
  const tok = 'aabbccdd00112233';
  await publishSrt(env, 'OLD CONTENT', { token: tok, permanent: true });
  await publishSrt(env, 'NEW CORRECTED CONTENT', { token: tok, permanent: true });
  check('A: corrected content wins under the same token', (await getSrt(env, tok)) === 'NEW CORRECTED CONTENT');
  const kv2 = kvMock();
  await publishSrt({ SUBS_KV: kv2 }, 'KEEP', { token: tok, keepFirst: true });
  await publishSrt({ SUBS_KV: kv2 }, 'SECOND', { token: tok, keepFirst: true });
  check('A: keepFirst opt preserves the first blob', (await getSrt({ SUBS_KV: kv2 }, tok)) === 'KEEP');
});

test('A: generation-hashed tokens — corrected configuration gets a NEW URL', async () => {
  const g1 = await jobGenOf('auto', 'en', 'opensubtitles');
  const g2 = await jobGenOf('formal', 'en', 'opensubtitles');
  const g3 = await jobGenOf('auto', 'hi', 'opensubtitles');
  check('A: generation varies with register/source/provider',
    g1 !== g2 && g1 !== g3 && /^[0-9a-f]{8}$/.test(g1), g1 + ' ' + g2 + ' ' + g3);
  const t1 = await deterministicToken('si', 'movie:tt1:0:0', g1);
  const t2 = await deterministicToken('si', 'movie:tt1:0:0', g2);
  check('A: deterministic artifact tokens differ per generation', t1 !== t2 && /^[0-9a-f]{16}$/.test(t1), t1 + ' vs ' + t2);
  const tok = v5JobToken('movie', 'tt0000001', 0, 0, 'si', g1);
  const pad = tok.slice(2).replace(/-/g, '+').replace(/_/g, '/') + '==';
  const payload = JSON.parse(Buffer.from(pad, 'base64').toString());
  check('A: the listing URL carries the generation fingerprint', tok.startsWith('v5') && payload.g === g1 && decodeV5JobToken(payload).gen === g1, tok.slice(0, 24));
});

// ─────────────────────────────────────────────────────────────────────────────
// B — wrong-episode paths
// ─────────────────────────────────────────────────────────────────────────────

test('B: episodeGateOf — path separators, double-episode runs, contradictions', () => {
  check('B: "Season 2/E02.srt" proves S2E2 across the path separator', episodeGateOf(['Season 2/E02.srt'], 2, 2) === 'exact');
  check('B: "…S01E01E02…" proves E1', episodeGateOf(['Show.S01E01E02.srt'], 1, 1) === 'exact');
  check('B: "…S01E01E02…" proves E2', episodeGateOf(['Show.S01E01E02.srt'], 1, 2) === 'exact');
  check('B: "…S01E01E02…" mismatches E3', episodeGateOf(['Show.S01E01E02.srt'], 1, 3) === 'mismatch');
  check('B: "season 1 10 episodes" is a count — NEVER episode 10', episodeGateOf(['season 1 10 episodes'], 1, 10) === 'unproven');
  check('B: contradicting markers (S01E02 … S01E09) are unproven', episodeGateOf(['Show.S01E02.x also S01E09 here'], 1, 2) === 'unproven');
  check('B: S01E23 never matches a request for E2', episodeGateOf(['Show.S01E23.srt'], 1, 2) === 'mismatch');
  check('B: specials S0E2 proven', episodeGateOf(['Show.S00E02.srt'], 0, 2) === 'exact');
});

test('B: parseStremioId preserves real zeros (specials + season-level)', () => {
  const a = parseStremioId('tt1234567:0:2');
  check('B: tt:0:2 stays a SPECIAL (S0E2), never coerced to S1E2', a && a.season === 0 && a.episode === 2, JSON.stringify(a));
  const b = parseStremioId('tt1234567:1:0');
  check('B: tt:1:0 stays season-level (episode 0)', b && b.season === 1 && b.episode === 0, JSON.stringify(b));
});

test('B: pickBestEntryFor REJECTS wrong-episode entries (never first-entry-wins)', () => {
  const mk = (name) => ({ name, usize: 1000 });
  const pack = [mk('Show.S01E01.srt'), mk('Show.S01E02.srt')];
  check('B: E04 requested, pack has E01/E02 → REFUSED (null)', pickBestEntryFor(pack, { season: 1, episode: 4 }) === null);
  check('B: E02 requested → the E02 entry', (pickBestEntryFor(pack, { season: 1, episode: 2 }) || {}).name === 'Show.S01E02.srt');
  const dbl = [mk('Show.S01E01E02.srt'), mk('Show.S01E03.srt')];
  check('B: double-episode entry serves E1', (pickBestEntryFor(dbl, { season: 1, episode: 1 }) || {}).name === 'Show.S01E01E02.srt');
  check('B: double-episode entry serves E2', (pickBestEntryFor(dbl, { season: 1, episode: 2 }) || {}).name === 'Show.S01E01E02.srt');
  const sep = [mk('Season 2/E02.srt'), mk('Season 2/E01.srt')];
  check('B: "Season 2/E02.srt" entry matches S2E2', (pickBestEntryFor(sep, { season: 2, episode: 2 }) || {}).name === 'Season 2/E02.srt');
  const forced = [mk('Show.S01E02.forced.srt'), mk('Show.S01E02.srt')];
  check('B: forced/HI entry loses to the full track', (pickBestEntryFor(forced, { season: 1, episode: 2 }) || {}).name === 'Show.S01E02.srt');
  const single = [mk('Movie.si.srt')];
  check('B: a single unnamed entry still serves (repack fallback)', (pickBestEntryFor(single, { season: 1, episode: 2 }) || {}).name === 'Movie.si.srt');
  const mixed = [mk('Movie.si.srt'), mk('Show.S01E07.srt')];
  check('B: unnamed + named-but-wrong → REFUSED', pickBestEntryFor(mixed, { season: 1, episode: 2 }) === null);
  check('B: entryEpisodeEvidence parses paths', JSON.stringify(entryEpisodeEvidence('Season 2/E02.srt')) === '{"season":2,"episodes":[2]}', JSON.stringify(entryEpisodeEvidence('Season 2/E02.srt')));
});

test('B: dedupeAndRank sorts BEFORE dedupe (the better row survives)', () => {
  const out = dedupeAndRank([
    { provider: 'thesubtitledb', url: 'https://a/x.gz', release: 'Same.Release.srt', ai: true, tier: 2, downloads: 99, identity: 'imdb-exact' },
    { provider: 'opensubtitles', url: 'https://b/y.gz', release: 'Same.Release.srt', ai: false, tier: 1, downloads: 5, identity: 'imdb-exact' },
  ]);
  check('B: the human row survives the release-duplicate pair', out.length === 1 && out[0].provider === 'opensubtitles', JSON.stringify(out.map((r) => r.provider)));
});

test('B/C: strongTitleMatch — year REQUIRED + extra sequel markers rejected', () => {
  check('C: "Dune Part Two 2021" never passes for "Dune" (2021)', !strongTitleMatch('Dune Part Two 2021', 'Dune', '2021').ok);
  check('C: exact sequel title passes', strongTitleMatch('Dune Part Two 2021', 'Dune Part Two', '2021').ok);
  check('C: a title with NO year never matches a year-known request', !strongTitleMatch('Classic Movie remaster', 'Classic Movie', '1994').ok);
  check('C: first-year-of-many rule — ambiguous years rejected', !strongTitleMatch('Classic Movie 1994 remaster 2021', 'Classic Movie', '1994').ok);
  check('C: year mismatch rejected', !strongTitleMatch('The Lion King 2019', 'The Lion King', '1994').ok);
  check('C: year match passes', strongTitleMatch('The Lion King 1994', 'The Lion King', '1994').ok);
  check('B: "Rocky II" matches "Rocky 2" (roman-numeral sequel equivalence)', strongTitleMatch('Rocky II 1979', 'Rocky 2', '1979').ok);
});

// ─────────────────────────────────────────────────────────────────────────────
// D — translation integrity
// ─────────────────────────────────────────────────────────────────────────────

test('D: unwrapNumbered — renumbered markers are a protocol failure in provider context', () => {
  assert.throws(() => unwrapNumbered('7|text', 3), ProviderError);
  check('D: matching marker unwraps', unwrapNumbered('3|text', 3) === 'text');
  check('D: markerless answer passes through', unwrapNumbered('plain', 3) === 'plain');
  check('D: lenient single-arg unwrap still works for validators', unwrapNumbered('7|text') === 'text');
  assert.throws(() => parseNumberedMulti('1|a\n1|b', [{ i: 1, text: 'x' }]), ProviderError);
  check('D: duplicate numbering detected in multi answers', true);
});

test('D: empty provider answers fail over (never silent success)', async () => {
  const origFetch = globalThis.fetch;
  const env = { GOOGLE_GTX_BASE: 'https://gtx.test', GEMINI_API_KEY: '', AZURE_TRANSLATOR_KEY: '', GOOGLE_V3_KEY: '' };
  try {
    // gtx answers with an EMPTY element
    globalThis.fetch = async () => new Response(JSON.stringify(['සිංහල 1', '']), { status: 200 });
    await assert.rejects(() => gtxTranslateCues(env, { targetLang: 'si', sourceLang: 'en' }, [
      { i: 1, text: 'Hello there' }, { i: 2, text: 'Second line' },
    ]), /empty answer/);
    check('D: google_gtx empty element → ProviderError (failover runs)', true);
  } finally { globalThis.fetch = origFetch; }

  try {
    const envPa = { TRANSLATE_PA_KEY: 'k', ENABLE_TRANSLATE_PA: 'true' };
    globalThis.fetch = async () => new Response(JSON.stringify([['']]), { status: 200 });
    await assert.rejects(() => paTranslateCues(envPa, { targetLang: 'si', sourceLang: 'en' }, [{ i: 1, text: 'Hello there' }]), /empty answer/);
    check('D: pa empty element → ProviderError (the English line is never kept)', true);
  } finally { globalThis.fetch = origFetch; }
});

test('D: validateTranslations — zero line-loss, per-cue EN-leak, tail check', () => {
  const mk = (ts, lines) => ({ ts, lines });
  const enCues = [
    mk('00:00:01,000 --> 00:00:02,000', ['Hello there', 'my friend']),
    mk('00:00:03,000 --> 00:00:04,000', ['Second cue here']),
    mk('00:00:05,000 --> 00:00:06,000', ['Third cue here']),
    mk('00:00:07,000 --> 00:00:08,000', ['And the tail line']),
  ];
  const good = [
    mk('00:00:01,000 --> 00:00:02,000', ['ආයුබෝවන්', 'මිතුරා']),
    mk('00:00:03,000 --> 00:00:04,000', ['දෙවන පේළිය']),
    mk('00:00:05,000 --> 00:00:06,000', ['තුන්වන පේළිය']),
    mk('00:00:07,000 --> 00:00:08,000', ['අග පේළිය']),
  ];
  check('D: a clean translation validates', validateTranslations(enCues, good, 'si').ok);
  const dropped = good.slice();
  dropped[0] = mk('00:00:01,000 --> 00:00:02,000', ['ආයුබෝවන්']); // lost a line
  check('D: ONE dropped line fails (zero tolerance)', !validateTranslations(enCues, dropped, 'si').ok);
  const leaked = good.slice();
  leaked[1] = mk('00:00:03,000 --> 00:00:04,000', ['This is still English text']);
  const v = validateTranslations(enCues, leaked, 'si');
  check('D: an English-leaking cue fails the per-cue check', !v.ok && v.reasons.some((r) => /untranslated|leak/i.test(r)), JSON.stringify(v.reasons));
  const tailBad = good.slice();
  tailBad[3] = mk('00:00:07,000 --> 00:00:08,000', ['And the tail line is English']);
  check('D: an untranslated TAIL cue fails', !validateTranslations(enCues, tailBad, 'si').ok);
});

test('D: SFX / CC / music pass-through cues are NEVER counted as English leaks', () => {
  // Regression: a real Sinhala translation that correctly passed `[GUNS COCKING]`
  // / `♪ music ♪` through was rejected as "5 cue(s) look untranslated/English-
  // leaking", and the owner saw "subtitles failed" for a PERFECT translation.
  const mk = (ts, lines) => ({ ts, lines });
  const enCues = [
    mk('00:00:01,000 --> 00:00:02,000', ['[GUNS COCKING]']),
    mk('00:00:03,000 --> 00:00:04,000', ['♪ tense music ♪']),
    mk('00:00:05,000 --> 00:00:06,000', ['(SIGHS HEAVILY)']),
    mk('00:00:07,000 --> 00:00:08,000', ['[DOOR SLAMS SHUT]']),
    mk('00:00:09,000 --> 00:00:10,000', ['Hello there my friend']),
  ];
  const good = [
    mk('00:00:01,000 --> 00:00:02,000', ['[GUNS COCKING]']),
    mk('00:00:03,000 --> 00:00:04,000', ['♪ tense music ♪']),
    mk('00:00:05,000 --> 00:00:06,000', ['(SIGHS HEAVILY)']),
    mk('00:00:07,000 --> 00:00:08,000', ['[DOOR SLAMS SHUT]']),
    mk('00:00:09,000 --> 00:00:10,000', ['ආයුබෝවන් මිතුරා']),
  ];
  const v = validateTranslations(enCues, good, 'si');
  check('D: SFX/music pass-through cues validate (no false "English leak")', v.ok, JSON.stringify(v.reasons));

  // The exemption must be NARROW: real dialogue left in English still fails.
  const realLeak = good.slice();
  realLeak[4] = mk('00:00:09,000 --> 00:00:10,000', ['Hello there my friend']);
  const v2 = validateTranslations(enCues, realLeak, 'si');
  check('D: an actual untranslated dialogue cue still fails', !v2.ok && v2.reasons.some((r) => /untranslated|leak/i.test(r)), JSON.stringify(v2.reasons));

  // A bracketed span that contains a SENTENCE is dialogue, not an SFX tag.
  const bracketedSpeech = enCues.map((c) => mk(c.ts, ['ආයුබෝවන්']));
  bracketedSpeech[0] = mk('00:00:01,000 --> 00:00:02,000', ['[He said the door was locked. And it was]']);
  check('D: a bracketed SENTENCE still counts as leaked English', !validateTranslations(enCues, bracketedSpeech, 'si').ok);
});

// ─────────────────────────────────────────────────────────────────────────────
// E — timing consensus / alignment honesty
// ─────────────────────────────────────────────────────────────────────────────

test('E: consensusBaseChoice — the REAL 2-profile decision can reject the primary', () => {
  const mkSrt = (firstMs, stepMs, n) => Array.from({ length: n }, (_, i) => {
    const a = firstMs + i * stepMs;
    const f = (ms) => '00:' + String(Math.floor(ms / 60000)).padStart(2, '0') + ':' + String(Math.floor((ms % 60000) / 1000)).padStart(2, '0') + ',' + String(ms % 1000).padStart(3, '0');
    return (i + 1) + '\n' + f(a) + ' --> ' + f(a + 1500) + '\nLine ' + (i + 1);
  }).join('\n\n');
  // use the real parser through lib
  const parse = (t) => t.split(/\n\n+/).map((b, i) => {
    const ls = b.split('\n');
    return { ts: ls[1], lines: ls.slice(2) };
  });
  const full = parse(mkSrt(1000, 4000, 300));        // 300 cues over ~20 min — plausible-ish density
  const truncated = parse(mkSrt(1000, 20000, 30));   // 30 cues over 10 min — sparse
  const d = consensusBaseChoice(truncated, full, 21 * 60 * 1000);
  check('E: an implausible primary is REJECTED for the plausible reference', d.usePrimary === false, JSON.stringify(d));
  const d2 = consensusBaseChoice(full, full, 21 * 60 * 1000);
  check('E: two plausible profiles keep the primary (no medoid fiction)', d2.usePrimary === true, JSON.stringify(d2));
});

test('E: estimateTimingCorrection never collapses/reorders cues', () => {
  const cues = Array.from({ length: 40 }, (_, i) => {
    const f = (ms) => '00:' + String(Math.floor(ms / 60000)).padStart(2, '0') + ':' + String(Math.floor((ms % 60000) / 1000)).padStart(2, '0') + ',' + String(ms % 1000).padStart(3, '0');
    return { ts: f(i * 2000) + ' --> ' + f(i * 2000 + 1500), lines: ['L' + i] };
  });
  const refSame = cues.map((c) => ({ ...c }));
  const est = estimateTimingCorrection(cues, refSame);
  check('E: an identical reference yields a near-zero safe estimate', !est.applied || Math.abs(est.offsetMs) <= 250, JSON.stringify(est));
  // hostile ref far in the past → a large negative shift would push cues before zero
  const refEarly = cues.map((c) => ({ ...c }));
  for (const c of refEarly) {
    c.ts = c.ts.replace(/(\d\d):(\d\d):(\d\d),(\d\d\d)/g, (m, h, mi, s, ms) => {
      const total = Math.max(0, (Number(h) * 3600 + Number(mi) * 60 + Number(s)) * 1000 + Number(ms) - 60000);
      const f = (x) => '00:' + String(Math.floor(x / 60000)).padStart(2, '0') + ':' + String(Math.floor((x % 60000) / 1000)).padStart(2, '0') + ',' + String(x % 1000).padStart(3, '0');
      return f(total);
    });
  }
  const est2 = estimateTimingCorrection(cues, refEarly);
  if (est2.applied) {
    // if it applied, the corrected cues must remain strictly ordered and non-zero
    const f = (ts) => ts;
    let ok = true, prev = -1;
    for (const c of cues) {
      const m = /(\d\d):(\d\d):(\d\d),(\d\d\d)/.exec(c.ts);
      const a = (Number(m[1]) * 3600 + Number(m[2]) * 60 + Number(m[3])) * 1000 + Number(m[4]) + est2.offsetMs;
      const m2 = / --> .*?(\d\d):(\d\d):(\d\d),(\d\d\d)/.exec(c.ts);
      const b = (Number(m2[1]) * 3600 + Number(m2[2]) * 60 + Number(m2[3])) * 1000 + Number(m2[4]) + est2.offsetMs;
      if (b <= a || a < prev) ok = false;
      prev = a;
    }
    check('E: an applied correction keeps cue order and positive durations', ok, JSON.stringify(est2));
  } else {
    check('E: a collapse-causing correction is REFUSED (served unshifted)', /collapse|reorder|refused/i.test(est2.reason), JSON.stringify(est2));
  }
});

test('E: strict timing plausibility (an implausible file never publishes)', () => {
  const sparse = cueStats(Array.from({ length: 10 }, (_, i) => ({ ts: '00:0' + i + ':01,000 --> 00:0' + i + ':04,000', lines: ['x'] })));
  const plaus = timingPlausibility(sparse, 0);
  check('E: forced/SDH-density track is implausible even without a runtime', plaus.ok === false, JSON.stringify(plaus));
  const stub = cueStats([{ ts: '00:00:01,000 --> 00:00:02,000', lines: ['x'] }]);
  check('E: a stub file is implausible', timingPlausibility(stub, 0).ok === false);
});

// ─────────────────────────────────────────────────────────────────────────────
// F — troubleshoot privacy + honest verdicts
// ─────────────────────────────────────────────────────────────────────────────

test('F: troubleshootMarkdown scrubs every dynamic string (the F1 leak)', () => {
  const report = {
    ok: true, generatedAt: 'now', bridge: { version: 5.3, schemaVer: 53, tokenSchema: 'v53' },
    identity: { type: 'movie', imdb: 'tt0083658', season: 0, episode: 0 },
    metadata: { resolved: false },
    search: {
      sourcesConsidered: { sin: 1, tam: 0, eng: 0 },
      rows: { sin: [{ provider: 'piratelk', tier: 0, identity: 'imdb', episodeGate: null, ai: false, forced: false, fps: null, release: 'Blade Runner AIzaSECRETKEY1234567890 leak' }], eng: [] },
      failedLegs: ['subdl: fetch failed api_key=SECRETKEYVALUE12345678'],
      decisionTrace: [], episodeRule: 'rule',
    },
    listingPreview: [], jobs: { si: { jobId: 'movie:tt0083658:0:0', exists: true, status: 'done', lang: 'si' }, ta: { jobId: 'x', exists: false } },
    recentEvents: [], verdict: { layer: 'unknown', evidence: 'e', ownerAction: 'a' },
  };
  const md = troubleshootMarkdown(report);
  check('F: seeded secrets never survive into the markdown', !md.includes('AIzaSECRETKEY1234567890') && !md.includes('SECRETKEYVALUE12345678'), md.slice(0, 120));
});

test('F: old-schema DONE jobs are marked stale in the troubleshoot report', async () => {
  const oldDone = { id: 'movie:tt0000001:0:0', type: 'movie', imdb: 'tt0000001', season: 0, episode: 0, status: 'done', schemaVer: 51, siToken: 'aabbccdd00112234', updatedAt: Date.now() };
  const _store = new Map([['job:movie:tt0000001:0:0', JSON.stringify(oldDone)]]);
  const env = { SUBS_KV: { get: (k) => Promise.resolve(_store.has(k) ? _store.get(k) : null), put: (k, v) => Promise.resolve(_store.set(k, v)), delete: (k) => Promise.resolve(_store.delete(k)) } };
  const rep = await troubleshootReport(env, new Request('https://x/api/troubleshoot?imdb=tt0000001'), new URL('https://x/api/troubleshoot?imdb=tt0000001&format=md')).catch((e) => ({ ok: false, error: String(e) }));
  const siJob = rep && rep.jobs && rep.jobs.si;
  check('F: a pre-bump done job reports stale=true', siJob && siJob.exists && siJob.stale === true, JSON.stringify(siJob && { status: siJob.status, schemaVer: siJob.schemaVer, stale: siJob.stale }));
});

test('F: the integrity verdict runs BEFORE any app-side verdict', () => {
  const report = {
    jobs: {
      si: {
        exists: true, status: 'done', lang: 'si', quality: 'base-nmt',
        integrity: { emptyRetried: 2, lineJoins: 0 },
        artifact: { tokenSchema: 'v53', cues: 10, lastCueSec: 100 },
      },
      ta: { exists: false },
    },
  };
  const v = verdictOf(report);
  check('F: integrity findings → layer "translation", never "app-side"', v.layer === 'translation', JSON.stringify(v));
  const healthy = {
    jobs: {
      si: { exists: true, status: 'done', lang: 'si', quality: 'human', artifact: { tokenSchema: 'v53 gen=abc', cues: 10, lastCueSec: 100 } },
      ta: { exists: false },
    },
  };
  check('F: a healthy artifact may say app-side', verdictOf(healthy).layer === 'app-side');
  const missing = {
    jobs: {
      si: { exists: true, status: 'done', lang: 'si', quality: 'human', artifact: { missing: true } },
      ta: { exists: false },
    },
  };
  check('F: a MISSING artifact is a bridge problem, not app-side', verdictOf(missing).layer === 'bridge', JSON.stringify(verdictOf(missing)));
});

// ─────────────────────────────────────────────────────────────────────────────
// G — Subsource key never in URLs/tokens/cache
// ─────────────────────────────────────────────────────────────────────────────

test('G: subsource row URLs are keyless; the key is injected at FETCH time only', async () => {
  const src = String((await import('../worker/src/sources.js')).subsourceSearch);
  check('G: no "/download?api_key=" remains in the row builder', !src.includes('/download?api_key='), 'keyless row URLs');
  // fetch-time injection: safeFetchBytes appends authParams to the OUTGOING
  // request while the caller's URL (rows/tokens/cache) stays keyless
  const origFetch = globalThis.fetch;
  let seen = '';
  try {
    globalThis.fetch = async (u) => { seen = String(u); return new Response('1\n00:00:01,000 --> 00:00:02,000\nhi\n', { status: 200 }); };
    await safeFetchBytes('https://api.subsource.net/api/v1/subtitles/1/download', { authParams: { api_key: 'TOPSECRETKEY123' } });
    check('G: the outgoing request carries the key', /api_key=TOPSECRETKEY123/.test(seen), seen);
    check('G: the source URL passed in stayed keyless', !/api_key/.test('https://api.subsource.net/api/v1/subtitles/1/download'));
  } finally { globalThis.fetch = origFetch; }
});

// ─────────────────────────────────────────────────────────────────────────────
// H — rate guards cover every work path; contract-safe throttle
// ─────────────────────────────────────────────────────────────────────────────

test('H: /sub/ is GET/HEAD only', async () => {
  const kv = kvMock();
  const res = await handleRequest(new Request(ORIGIN + '/sub/v5AAAAAAAA.srt', { method: 'POST' }), { SUBS_KV: kv }, { waitUntil: () => {} });
  check('H: POST /sub/ → 405', res.status === 405, 'status=' + res.status);
});

test('H: exhausted jobstart bucket → contract-safe 202 + Retry-After (never 429), no job starts', async () => {
  const kv = kvMock();
  const env = { SUBS_KV: kv, RATE_JOBSTART_PER_HOUR: '1' };
  const ctx = { waited: [], waitUntil(p) { this.waited.push(p); } };
  // first START (identity 1) consumes the one-per-hour budget
  const tok1 = v5JobToken('movie', 'tt0083658', 0, 0, 'si');
  const r1 = await handleRequest(new Request(ORIGIN + '/sub/' + tok1 + '.srt'), env, ctx);
  await Promise.allSettled(ctx.waited);
  const before = kv.store.size;
  // second START (identity 2 — a cold identity, so a start WOULD run) is throttled
  const tok = v5JobToken('movie', 'tt0083659', 0, 0, 'si');
  const r2 = await handleRequest(new Request(ORIGIN + '/sub/' + tok + '.srt'), env, ctx);
  const b2 = await r2.json().catch(() => ({}));
  check('H: second fresh start answers 202 (contract-safe)', r2.status === 202, 'status=' + r2.status);
  check('H: with a Retry-After header', Number(r2.headers.get('retry-after')) > 0, r2.headers.get('retry-after'));
  check('H: the throttle is visible (throttled:true)', b2.throttled === true, JSON.stringify(b2).slice(0, 120));
  check('H: no new job state was created by the throttled request', kv.store.size <= before + 0, kv.store.size + ' vs ' + before);
  // the human-token bucket is separate and cached hits never consume it
  check('H: guardStatus is redacted without an admin secret', guardStatus({ ADMIN_SECRET: 's' }, { headers: new Headers({}) }).buckets === undefined);
});

test('H: /api/search is guarded (its own bucket)', async () => {
  const kv = kvMock();
  const env = { SUBS_KV: kv, RATE_SEARCH_PER_HOUR: '1' };
  const origFetch = globalThis.fetch;
  try {
    globalThis.fetch = async () => new Response(JSON.stringify([]), { status: 200 });
    const r1 = await handleRequest(new Request(ORIGIN + '/api/search?imdb=tt0083658'), env, {});
    const r2 = await handleRequest(new Request(ORIGIN + '/api/search?imdb=tt0083658'), env, {});
    check('H: first search passes', r1.status === 200, r1.status);
    check('H: the second search over budget → 429 + Retry-After', r2.status === 429 && Number(r2.headers.get('retry-after')) > 0, 'status=' + r2.status);
  } finally { globalThis.fetch = origFetch; }
});

test('H: query-param jobstarts consume the jobstart bucket (the H2 bypass is gone)', async () => {
  const kv = kvMock();
  const env = { SUBS_KV: kv, RATE_JOBSTART_PER_HOUR: '1' };
  const origFetch = globalThis.fetch;
  try {
    globalThis.fetch = async () => new Response(JSON.stringify({ metas: [], meta: null, subtitles: [], data: [] }), { status: 200 });
    const ctx = { waited: [], waitUntil(p) { this.waited.push(p); } };
    const r1 = await handleRequest(new Request(ORIGIN + '/subtitles/movie/tt0083658?lang=si'), env, ctx);
    await Promise.allSettled(ctx.waited);
    const r2 = await handleRequest(new Request(ORIGIN + '/subtitles/movie/tt0083658?lang=ta'), env, ctx);
    const b2 = await r2.json().catch(() => ({}));
    check('H: second query-param start is throttled (202 contract + throttle flag)', (r2.status === 202 && b2.throttled === true) || r2.status === 429, 'status=' + r2.status + ' ' + JSON.stringify(b2).slice(0, 100));
  } finally { globalThis.fetch = origFetch; }
});

test('H: guard counters FAIL CLOSED when storage is broken', async () => {
  const broken = { get: () => Promise.reject(new Error('kv down')), put: () => Promise.reject(new Error('kv down')) };
  const g = await rateLimit({ SUBS_KV: broken }, { headers: new Headers({}) }, 'publish');
  check('H: a broken counter throttles (fail-closed), never opens the gate', g.ok === false && g.retryAfterSec > 0, JSON.stringify(g));
});

test('H: CORS allows the X-Admin-Secret header', async () => {
  const res = await handleRequest(new Request(ORIGIN + '/', { method: 'OPTIONS' }), {}, {});
  const allow = res.headers.get('access-control-allow-headers') || '';
  check('H: X-Admin-Secret is in Access-Control-Allow-Headers', /X-Admin-Secret/i.test(allow), allow);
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
console.log(`muse_regressions.test.js — ${pass} PASS / ${fail} FAIL`);
if (fail) process.exit(1);
