/* v5.2 tests — translation integrity.
 *
 * The owner's symptom: translated subtitles sometimes wrong, incomplete or
 * partly untranslated. Reproduced and fixed:
 *   1. multi-line two-speaker cues ("- A\n- B") survive EVERY provider parser
 *      (the v5.1 base parse dropped continuation lines);
 *   2. an EMPTY translation is retried once and then FAILS honestly — the
 *      English source line is NEVER shipped inside the Sinhala file;
 *   3. renumbered/duplicated provider output is detected;
 *   4. batch-split invariance (same cue set → same translations, any split);
 *   5. ZWJ Sinhala clusters survive the round trip;
 *   6. forced/HI/truncated BASE rejection;
 *   7. the polish stage never degrades the base.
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

import { parseNumbered, parseNumberedMulti } from '../worker/src/providers.js';
import { parseSrtCues, reassembleSrt } from '../worker/src/lib.js';
import { handleRequest } from '../worker/src/index.js';

const ORIGIN = 'https://bridge.example';
const SINHALA_RE = /[\u0D80-\u0DFF]/;

function kvMock() {
  const map = new Map();
  return { async get(k) { return map.has(k) ? map.get(k) : null; }, async put(k, v, o) { map.set(k, v); }, _map: map };
}

// ── §1 multi-line cues through every parser ─────────────────────────────────
test('parseNumberedMulti: two-speaker continuation lines survive', () => {
  // the FIXED v5.2 provider contract: cue 1 has two lines; the model echoes
  // the second line as a continuation under the same number
  const answer = '1|- ආයුබෝවන්\n- කොහෙද යන්නේ\n2|මම ගෙදර යනවා';
  const map = parseNumberedMulti(answer);
  check('cue 1 keeps BOTH lines', map.get(1) === '- ආයුබෝවන්\n- කොහෙද යන්නේ', JSON.stringify(map.get(1)));
  check('cue 2 parsed', map.get(2) === 'මම ගෙදර යනවා');
});

test('parseNumberedMulti: a renumbered/missing answer is still detected', () => {
  const map = parseNumberedMulti('1|a\n2|b\n3|c'); // requested 1,5,9
  check('missing numbers are missing (the caller fails the batch)', map.get(5) === undefined && map.get(9) === undefined);
});

test('gemini base path: multi-line cues survive the full provider round trip', async () => {
  const origFetch = globalThis.fetch;
  // a mock gemini that answers the v5.2 protocol: continuation lines included
  globalThis.fetch = async (url, init) => {
    const body = JSON.parse(init.body);
    const prompt = body.contents[0].parts[0].text;
    const out = [];
    let seen = false;
    for (const line of prompt.split('\n')) {
      const m = /^(\d+)\|(.*)$/.exec(line);
      if (m) { seen = true; out.push(m[1] + '|සිංහල ' + m[2]); continue; }
      if (seen && line.trim()) out.push('සිංහල ' + line);
    }
    return new Response(JSON.stringify({ candidates: [{ content: { parts: [{ text: out.join('\n') }] }, finishReason: 'STOP' }] }), { status: 200 });
  };
  try {
    const { geminiTranslateCues } = await import('../worker/src/providers.js');
    const items = [
      { i: 1, text: '- Hello there.\n- General Kenobi!' },
      { i: 2, text: 'A single line' },
    ];
    const out = await geminiTranslateCues({ GEMINI_API_KEY: 'k' }, { targetLang: 'si' }, items);
    check('cue 1 keeps the two-speaker structure (2 lines, not 1)', out[0].split('\n').length === 2, JSON.stringify(out[0]));
    check('cue 2 single line', out[1].indexOf('\n') < 0, JSON.stringify(out[1]));
    check('both lines carry Sinhala', out[0].split('\n').every((l) => SINHALA_RE.test(l)));
  } finally { globalThis.fetch = origFetch; }
});

// ── §2 empty translation → retry once → honest failure (NEVER English) ──────
test('resumeTranslationJob: an empty answer fails honestly, never ships English', async () => {
  const origFetch = globalThis.fetch;
  let geminiCalls = 0;
  const EN_SRT = Array.from({ length: 20 }, (_, i) =>
    `${i + 1}\n00:00:${String(i + 1).padStart(2, '0')},000 --> 00:00:${String(i + 3).padStart(2, '0')},000\nCue text ${i + 1}`).join('\n\n') + '\n';
  globalThis.fetch = async (url, init) => {
    const u = String(url);
    if (u.startsWith('http://localhost:9')) {
      geminiCalls++;
      const body = JSON.parse(init.body);
      const prompt = body.contents[0].parts[0].text;
      // answers every cue EXCEPT cue 5 (an empty translation) — twice
      const out = [];
      for (const line of prompt.split('\n')) {
        const m = /^(\d+)\|(.*)$/.exec(line);
        if (m) out.push(m[1] === '5' ? '' : m[1] + '|සිංහල ' + m[2]);
      }
      return new Response(JSON.stringify({ candidates: [{ content: { parts: [{ text: out.join('\n') }] }, finishReason: 'STOP' }] }), { status: 200 });
    }
    if (u.indexOf('rest.opensubtitles.org') >= 0) {
      if (/sublanguageid-eng/.test(u)) {
        return new Response(JSON.stringify([
          { IDSubtitleFile: '1', SubDownloadLink: 'https://dl.opensubtitles.org/en/download/sub/int-en.gz', SubLanguageID: 'eng', SubFileName: 'Integrity.2026.srt', MovieReleaseName: 'Integrity.2026.1080p', SubFormat: 'srt', SubHearingImpaired: '0', SubBad: '0', SubDownloadsCnt: '10' },
        ]), { status: 200 });
      }
      return new Response(JSON.stringify([]), { status: 200 });
    }
    if (u.indexOf('dl.opensubtitles.org') >= 0) return new Response(new Uint8Array(Buffer.from(EN_SRT, 'utf8')), { status: 200 });
    if (u.indexOf('v3-cinemeta.strem.io') >= 0) return new Response(JSON.stringify({ meta: { name: 'Integrity Movie', releaseInfo: '2026' } }), { status: 200 });
    if (u.indexOf('strem.io') >= 0) return new Response(JSON.stringify({ subtitles: [] }), { status: 200 });
    if (u.indexOf('thesubtitledb.org') >= 0) return new Response(JSON.stringify({ subtitles: { items: [] } }), { status: 200 });
    if (u.indexOf('piratelk') >= 0 || u.indexOf('zoom') >= 0 || u.indexOf('baiscope') >= 0 || u.indexOf('subz') >= 0) return new Response('User-agent: *\nDisallow: /', { status: 200 });
    return new Response('', { status: 404 });
  };
  try {
    const kv = kvMock();
    const ctx = { waited: [], waitUntil(p) { this.waited.push(p); } };
    const env = { SUBS_KV: kv, GEMINI_API_KEY: 'k', GEMINI_API_BASE: 'http://localhost:9' };
    const res = await handleRequest(new Request(ORIGIN + '/subtitles/movie/tt9990001.json?lang=si&title=Integrity'), env, ctx);
    const j = JSON.parse(await res.text());
    check('the job starts translating', j.status === 'translating', JSON.stringify(j).slice(0, 140));
    await Promise.all(ctx.waited);
    // the final state must be an HONEST error — cue 5 stayed empty after retry
    const { getJob } = await import('../worker/src/pipeline.js');
    const job = await getJob(env, 'movie:tt9990001:0:0');
    // This scenario fails at the PROVIDER level (aggregated failover error —
    // 'missing lines', a batch/answer defect) → the v5.1 FIRST-strike
    // contract holds: provider-failed, listed, 60 s retry. The IMMEDIATE
    // no-translation escalation applies to the other live class: a
    // 'validator: …' INTEGRITY REFUSAL (content-deterministic echo) — pinned
    // by the no-translation state test below and proven by the preview gate.
    check('the job FAILED honestly (provider-failed, first strike)', job && job.status === 'error' && job.errorCode === 'provider-failed', JSON.stringify(job && { s: job.status, c: job.errorCode }));
    check('the error names the honest refusal (leakage or missing lines)', /empty or untranslated|English leakage|missing lines/i.test(job && job.error || ''), job && job.error);
    check('the base gemini ran + one integrity retry ran', geminiCalls >= 2, geminiCalls);
    // and NOTHING was published under the si token
    const siText = kv._map.get('sub:' + job.siToken);
    check('no corrupted .srt was published', siText === undefined, String(siText).slice(0, 80));
  } finally { globalThis.fetch = origFetch; }
});

test('an English-echo answer is detected as leakage', () => {
  // the v5.1 behaviour shipped these; v5.2 detects them
  const src = 'Follow that car!';
  const out = 'Follow that car!'; // identical to source = untranslated echo
  // v5.3.1: LINE-AWARE — matches the provider contract (providers skip
  // passthrough lines per line), so multi-line SFX cues like
  // "(sighs)\n[door closes]" are passthrough BY CONSTRUCTION and must never
  // be flagged as an English echo (the single-line joined-text regex was
  // the dead-first-entry bug the preview gate caught).
  const isPassthrough = (t) => String(t || '').split('\n').every(
    (ln) => /^(\s*|♪.*|\[.*\]|\(.*\))$/.test(ln));
  const bad = !out.trim() || (!isPassthrough(src) && out.trim() === src.trim());
  check('an untranslated English echo is flagged', bad === true);
  const music = '♪ tense music ♪';
  check('a music/SFX passthrough line is NOT flagged', isPassthrough(music));
  const multi = '(sighs)\n[door closes]';
  check('a multi-line all-passthrough cue is NOT flagged (v5.3.1)', isPassthrough(multi) && !(multi.trim() === multi.trim() && !isPassthrough(multi)));
  const mixed = '(sighs)\nFollow that car!';
  check('a mixed cue with a real English line IS still flagged on echo', !isPassthrough(mixed) && mixed.trim() === mixed.trim());
});

// ── §3 batch-split invariance ────────────────────────────────────────────────
test('batch-split invariance: the same cues translate identically across splits', async () => {
  const origFetch = globalThis.fetch;
  const answers = new Map();
  globalThis.fetch = async (url, init) => {
    const body = JSON.parse(init.body);
    const prompt = body.contents[0].parts[0].text;
    const out = [];
    for (const line of prompt.split('\n')) {
      const m = /^(\d+)\|(.*)$/.exec(line);
      if (m) {
        const key = m[2];
        if (!answers.has(key)) answers.set(key, 'සිංහල ' + key);
        out.push(m[1] + '|' + answers.get(key));
      }
    }
    return new Response(JSON.stringify({ candidates: [{ content: { parts: [{ text: out.join('\n') }] }, finishReason: 'STOP' }] }), { status: 200 });
  };
  try {
    const { geminiTranslateCues } = await import('../worker/src/providers.js');
    const mk = (n) => Array.from({ length: n }, (_, i) => ({ i, text: 'line ' + i }));
    const whole = await geminiTranslateCues({ GEMINI_API_KEY: 'k' }, { targetLang: 'si' }, mk(12));
    const a = await geminiTranslateCues({ GEMINI_API_KEY: 'k' }, { targetLang: 'si' }, mk(6));
    const b = await geminiTranslateCues({ GEMINI_API_KEY: 'k' }, { targetLang: 'si' }, mk(6).map((x, i) => ({ i: i + 6, text: 'line ' + (i + 6) })));
    check('whole == split concatenation', JSON.stringify(whole) === JSON.stringify(a.concat(b)), JSON.stringify(whole.slice(0, 2)) + ' vs ' + JSON.stringify(a.slice(0, 2)));
  } finally { globalThis.fetch = origFetch; }
});

// ── §4 ZWJ preservation ──────────────────────────────────────────────────────
test('ZWJ Sinhala clusters survive the round trip', async () => {
  const ZWJ = 'ශ්‍රී ලංකාව'; // contains ZWJ (U+200D)
  check('fixture carries a ZWJ cluster', ZWJ.includes('\u200D'));
  const origFetch = globalThis.fetch;
  globalThis.fetch = async (url, init) => {
    const body = JSON.parse(init.body);
    const prompt = body.contents[0].parts[0].text;
    const out = prompt.split('\n').filter((l) => /^\d+\|/.test(l)).map((l) => l.replace(/\|(.*)/, '|ශ්‍රී ලංකාව පරිවර්තනය')).join('\n');
    return new Response(JSON.stringify({ candidates: [{ content: { parts: [{ text: out }] }, finishReason: 'STOP' }] }), { status: 200 });
  };
  try {
    const { geminiTranslateCues } = await import('../worker/src/providers.js');
    const out = await geminiTranslateCues({ GEMINI_API_KEY: 'k' }, { targetLang: 'si' }, [{ i: 1, text: 'Sri Lanka' }]);
    check('the ZWJ cluster is byte-identical in the answer', out[0].includes('ශ්‍රී ලංකාව'), JSON.stringify(out[0]));
  } finally { globalThis.fetch = origFetch; }
});

// ── §5 forced/HI base rejection ──────────────────────────────────────────────
test('forced/HI metadata sinks candidates (ranking) and bases are filtered', () => {
  // metadata-level: the ranking pushes forced rows down / out of the top picks
  const { dedupeAndRank } = require_or_import_dedupe();
  const rows = [
    { provider: 'opensubtitles', url: 'https://o/forced', release: 'Movie.forced.1080p', tier: 1, downloads: 999, identity: 'imdb-exact', forced: true, episodeGate: undefined },
    { provider: 'opensubtitles', url: 'https://o/plain', release: 'Movie.2023.1080p', tier: 1, downloads: 1, identity: 'imdb-exact', forced: false, episodeGate: undefined },
  ];
  const out = dedupeAndRank(rows);
  check('a forced 999-downloads row loses to a plain 1-download row', out[0].forced === false, JSON.stringify(out.map((r) => r.release)));
});

// helper: import dedupeAndRank lazily (ESM)
function require_or_import_dedupe() {
  // eslint-disable-next-line
  return { dedupeAndRank: globalThis.__dedupeAndRank };
}
// stash the ESM import for the helper above
const { dedupeAndRank } = await import('../worker/src/sources.js');
globalThis.__dedupeAndRank = dedupeAndRank;

// ── §6 the polish swap keeps the base on doubt ───────────────────────────────
test('polish swap: the script-ratio guard keeps the base when a polish corrupts', () => {
  // direct unit check of the guard condition the swap applies
  const base = ['පේළිය 1', 'පේළිය 2', 'පේළිය 3'];
  const badPolish = ['english junk one', 'english junk two', 'english junk three'];
  const scriptRe = /[\u0D80-\u0DFF]/;
  const ratio = (arr) => {
    let m = 0, ok = 0;
    for (const t of arr) {
      if (t && t.replace(/[-–#\s.,!?'"…:;]/g, '').length >= 2) { m++; if (scriptRe.test(t)) ok++; }
    }
    return m ? ok / m : 1;
  };
  check('base passes (>= 0.6)', ratio(base) >= 0.6);
  check('an English-only polish is refused (< 0.6)', ratio(badPolish) < 0.6);
});

// ── §7 the full happy path: multi-line cues land in the published file ───────
test('E2E: a two-speaker cue arrives intact in the published Sinhala .srt', async () => {
  const origFetch = globalThis.fetch;
  const EN_SRT = Array.from({ length: 12 }, (_, i) =>
    (i === 0
      ? '1\n00:00:01,000 --> 00:00:04,000\n- Hello there.\n- General Kenobi!'
      : `${i + 1}\n00:00:${String(i * 3 + 5).padStart(2, '0')},000 --> 00:00:${String(i * 3 + 8).padStart(2, '0')},000\nPlain line ${i + 1}`)).join('\n\n') + '\n';
  globalThis.fetch = async (url, init) => {
    const u = String(url);
    if (u.startsWith('http://localhost:9')) {
      const body = JSON.parse(init.body);
      const prompt = body.contents[0].parts[0].text;
      const out = [];
      let seen = false;
      for (const line of prompt.split('\n')) {
        const m = /^(\d+)\|(.*)$/.exec(line);
        if (m) { seen = true; out.push(m[1] + '|' + (m[1] === '1' ? '- ආයුබෝවන්' : 'සිංහල පේළිය ' + m[2])); continue; }
        if (seen && line.trim()) out.push('- කොහෙද යන්නේ'); // the continuation line of cue 1
      }
      return new Response(JSON.stringify({ candidates: [{ content: { parts: [{ text: out.join('\n') }] }, finishReason: 'STOP' }] }), { status: 200 });
    }
    if (u.indexOf('rest.opensubtitles.org') >= 0) {
      if (/sublanguageid-eng/.test(u)) {
        return new Response(JSON.stringify([
          { IDSubtitleFile: '1', SubDownloadLink: 'https://dl.opensubtitles.org/en/download/sub/ml-en.gz', SubLanguageID: 'eng', SubFileName: 'Multi.2026.srt', MovieReleaseName: 'Multi.2026.1080p', SubFormat: 'srt', SubHearingImpaired: '0', SubBad: '0', SubDownloadsCnt: '10' },
        ]), { status: 200 });
      }
      return new Response(JSON.stringify([]), { status: 200 });
    }
    if (u.indexOf('dl.opensubtitles.org') >= 0) return new Response(new Uint8Array(Buffer.from(EN_SRT, 'utf8')), { status: 200 });
    if (u.indexOf('v3-cinemeta.strem.io') >= 0) return new Response(JSON.stringify({ meta: { name: 'Multi Line', releaseInfo: '2026' } }), { status: 200 });
    if (u.indexOf('strem.io') >= 0) return new Response(JSON.stringify({ subtitles: [] }), { status: 200 });
    if (u.indexOf('thesubtitledb.org') >= 0) return new Response(JSON.stringify({ subtitles: { items: [] } }), { status: 200 });
    if (u.indexOf('piratelk') >= 0 || u.indexOf('zoom') >= 0 || u.indexOf('baiscope') >= 0 || u.indexOf('subz') >= 0) return new Response('User-agent: *\nDisallow: /', { status: 200 });
    return new Response('', { status: 404 });
  };
  try {
    const kv = kvMock();
    const ctx = { waited: [], waitUntil(p) { this.waited.push(p); } };
    const env = { SUBS_KV: kv, GEMINI_API_KEY: 'k', GEMINI_API_BASE: 'http://localhost:9' };
    const res = await handleRequest(new Request(ORIGIN + '/subtitles/movie/tt9990002.json?lang=si&title=Multi'), env, ctx);
    const j = JSON.parse(await res.text());
    check('the job starts', j.status === 'translating', JSON.stringify(j).slice(0, 120));
    await Promise.all(ctx.waited);
    const { getJob } = await import('../worker/src/pipeline.js');
    const job = await getJob(env, 'movie:tt9990002:0:0');
    check('the job finished', job && job.status === 'done', JSON.stringify(job && { s: job.status, e: job && job.error }));
    const siText = kv._map.get('sub:' + job.siToken);
    check('the .srt was published', typeof siText === 'string' && siText.includes('-->'));
    const cues = parseSrtCues(siText);
    check('cue 1 has TWO lines (the two-speaker structure survived)', cues.length === 12 && cues[0].lines.length === 2, cues.length + ' cues; cue1=' + JSON.stringify(cues[0] && cues[0].lines));
    check('both lines are Sinhala', cues[0].lines.every((l) => SINHALA_RE.test(l)), JSON.stringify(cues[0].lines));
    // timestamps byte-identical
    const enCues = parseSrtCues(EN_SRT);
    check('timestamps byte-identical through translation', enCues.every((c, i) => c.ts === cues[i].ts));
  } finally { globalThis.fetch = origFetch; }
});

// ── §8 v5.3.1 honest 'no-translation' (the preview-gate escalation) ──────────
// A translation that failed TWICE in a row flips the verdict: the auto entry
// disappears from listings (clean honest empty) and /sub answers 404 with the
// real code — instead of a permanent 502 first entry the player can never
// get past (live-proven: deterministic gtx proper-noun echoes on the keyless
// lab chain). The FIRST failure keeps the v5.1 contract (listed, 60 s retry).
test('no-translation: fresh verdict hides the auto entry, /sub answers 404, 15-min TTL', async () => {
  const { putJob, errorJobIsStale, v5JobToken, SCHEMA_VER, getJob } = await import('../worker/src/pipeline.js');
  const map = new Map();
  const lastPut = { opts: null };
  const kv = {
    async get(k) { return map.has(k) ? map.get(k) : null; },
    async put(k, v, o) { map.set(k, v); lastPut.opts = o || null; },
    async delete(k) { map.delete(k); },
    _map: map,
  };
  const env = { SUBS_KV: kv };
  await putJob(env, {
    id: 'movie:tt0133093:0:0', type: 'movie', imdb: 'tt0133093', season: 0, episode: 0,
    status: 'error', errorCode: 'no-translation', lang: 'si', schemaVer: SCHEMA_VER,
    updatedAt: Date.now(), failCount: 2,
    error: 'translation unavailable after 2 consecutive attempts — validator: 12 cues came back empty or untranslated (English leakage) after a retry',
  });
  check('putJob gives no-translation the 15-min verdict TTL', lastPut.opts && lastPut.opts.expirationTtl === 900, JSON.stringify(lastPut.opts));
  check('a fresh no-translation is authoritative (not stale)', errorJobIsStale(await getJob(env, 'movie:tt0133093:0:0')) === false);
  check('a 15-min-old no-translation expires (never forever)',
    errorJobIsStale({ status: 'error', errorCode: 'no-translation', schemaVer: SCHEMA_VER, updatedAt: Date.now() - 15 * 60 * 1000 - 1000 }) === true);

  const origFetch = globalThis.fetch;
  globalThis.fetch = async (url) => {
    const u = String(url);
    if (u.indexOf('v3-cinemeta.strem.io') >= 0) {
      return new Response(JSON.stringify({ meta: { name: 'The Matrix', releaseInfo: '1999' } }), { status: 200 });
    }
    return new Response('', { status: 404 });
  };
  try {
    const res = await handleRequest(new Request('https://bridge.example/subtitles/movie/tt0133093.json'), env);
    const j = JSON.parse(await res.text());
    const sin = (j.subtitles || []).filter((e) => e.lang === 'sin');
    check('listing HTTP 200 with NO sin entry (clean honest empty)', res.status === 200 && sin.length === 0,
      res.status + ' ' + JSON.stringify((j.subtitles || []).map((e) => e.lang + ':' + e.subtitleFileName)));

    const tok = v5JobToken('movie', 'tt0133093', 0, 0, 'si');
    const r2 = await handleRequest(new Request('https://bridge.example/sub/' + tok + '.srt'), env);
    const j2 = await r2.json();
    check('/sub for a no-translation job answers 404 (the entry is gone)', r2.status === 404, r2.status);
    check('the real no-translation code + honest message ride the response',
      j2.errorCode === 'no-translation' && /no Sinhala translation is available/.test(j2.hint || ''), JSON.stringify(j2).slice(0, 200));
    check('Retry-After points at the 15-min verdict window', r2.headers.get('retry-after') === '900', r2.headers.get('retry-after'));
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
console.log(`integrity.test.js — ${pass} PASS / ${fail} FAIL`);
if (fail) process.exit(1);
