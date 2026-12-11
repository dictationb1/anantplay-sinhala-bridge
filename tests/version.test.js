/* v5.2 tests — cache / version / stale-artifact fixes.
 *
 * AnantPlay caches a download per URL FOREVER (SubFetch.java:42) and the
 * Worker's KV kept pre-v5.2 artifacts under unchanged tokens. These prove the
 * version-bump invalidation chain:
 *   1. an old-schema (51) stored job is STALE and re-runs;
 *   2. deterministic tokens are v5.2-SCOPED — the same job id produces a NEW
 *      token/URL, so AnantPlay's permanent per-URL cache cannot trap a user
 *      on the pre-fix file;
 *   3. the hum: search cache is schema-suffixed and pre-v5.2 cached rows
 *      (no identity stamps) are never served;
 *   4. warm-cache continuous episodes: E01 → E02 → E03 each keep their own
 *      identity (no cross-title/cross-episode contamination);
 *   5. concurrent different titles never share keys;
 *   6. the troubleshoot endpoint works end-to-end and is rate-guarded.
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

import { handleRequest } from '../worker/src/index.js';
import {
  PIPELINE_VERSION, SCHEMA_VER, TOKEN_SCHEMA, errorJobIsStale, deterministicToken,
  putJob, getJob, langJobIdOf, v5JobToken,
} from '../worker/src/pipeline.js';
void putJob;
import { searchHumanSubsCached } from '../worker/src/sources.js';

const ORIGIN = 'https://bridge.example';

function kvMock() {
  const map = new Map();
  const puts = [];
  return {
    puts, _map: map,
    async get(k) { return map.has(k) ? map.get(k) : null; },
    async put(k, v, opts) { map.set(k, v); puts.push({ k, v, opts }); },
  };
}

// ── §1 old-schema jobs are stale and re-run ─────────────────────────────────
test('a v5.1-schema (51) stored error job is STALE — auto-healed on the next request', () => {
  const stale51 = { status: 'error', errorCode: 'no-source', schemaVer: 51, updatedAt: Date.now() - 1000 };
  const fresh52 = { status: 'error', errorCode: 'no-source', schemaVer: 53, updatedAt: Date.now() - 1000 };
  check('schemaVer 51 → stale immediately', errorJobIsStale(stale51) === true);
  check('schemaVer 52 + fresh → still authoritative', errorJobIsStale(fresh52) === false);
  check('SCHEMA_VER is 53', SCHEMA_VER === 53);
  check('TOKEN_SCHEMA is v53', TOKEN_SCHEMA === 'v53');
});

test('a DONE v5.1 job re-runs under v5.2 (the schema bump invalidates the artifact chain)', async () => {
  const kv = kvMock();
  // a stored v5.1 done job with an old-token artifact — written RAW (putJob
  // stamps the CURRENT schemaVer; the point here is a pre-bump record)
  await kv.put('job:movie:tt0133093:0:0', JSON.stringify({
    id: 'movie:tt0133093:0:0', status: 'done', source: 'human', schemaVer: 51,
    siToken: 'aaaa1111bbbb2222', cues: 900, lang: 'si', quality: 'human',
    updatedAt: Date.now(),
  }));
  const job = await getJob({ SUBS_KV: kv }, 'movie:tt0133093:0:0');
  check('the stored job is readable', job && job.status === 'done');
  check('its schemaVer is 51 (pre-bump)', job.schemaVer === 51);
  // the v5.2 deterministic token for the same job id DIFFERS from any v5.1 token
  const t52 = await deterministicToken('si', 'movie:tt0133093:0:0');
  const t51 = (await import('../worker/src/lib.js')).sha256Hex('si|' + 'movie:tt0133093:0:0').then((h) => h.slice(0, 16));
  check('the v5.2 token differs from the v5.1 token formula', t52 !== await t51, t52 + ' vs ' + (await t51));
});

// ── §2 v5 tokens are schema-versioned ────────────────────────────────────────
test('v5 job/human tokens carry the schema version — new URLs after a bump', () => {
  const tok = v5JobToken('movie', 'tt0133093', 0, 0, 'si');
  const payload = JSON.parse(Buffer.from(tok.slice(2).replace(/-/g, '+').replace(/_/g, '/'), 'base64').toString('utf8'));
  check('the payload carries v: 53', payload.v === 53, JSON.stringify(payload));
  // the human token carries the episode identity too
  const { v5HumanToken } = await_import();
  const htok = v5HumanToken('https://zoom.lk/sub-download/9', 'sin', 'rel', 2, 5);
  const hp = JSON.parse(Buffer.from(htok.slice(2).replace(/-/g, '+').replace(/_/g, '/'), 'base64').toString('utf8'));
  check('the human token carries s/e', hp.s === 2 && hp.e === 5, JSON.stringify(hp));
  check('the human token carries v: 53', hp.v === 53);
});

function await_import() {
  return globalThis.__pipeline;
}
const pipeline = await import('../worker/src/pipeline.js');
globalThis.__pipeline = pipeline;

// ── §3 the hum cache is schema-suffixed; unstamped rows never serve ─────────
test('the hum: search cache key is v52-suffixed and pre-v5.2 rows are bypassed', async () => {
  const kv = kvMock();
  // a pre-v5.2 cached search WITHOUT identity stamps under the OLD key shape
  await kv.put('hum:movie:tt0133093:0:0:eng,sin,tam', JSON.stringify({
    byLang: { sin: [{ provider: 'zoomlk', url: 'https://zoom.lk/sub-download/1', release: 'unstamped junk', tier: 0 }] },
    failed: [],
  }));
  const origFetch = globalThis.fetch;
  globalThis.fetch = async (url) => {
    const u = String(url);
    if (u.indexOf('rest.opensubtitles.org') >= 0) return new Response(JSON.stringify([]), { status: 200 });
    if (u.indexOf('strem.io') >= 0) return new Response(JSON.stringify({ subtitles: [] }), { status: 200 });
    if (u.indexOf('thesubtitledb.org') >= 0) return new Response(JSON.stringify({ subtitles: { items: [] } }), { status: 200 });
    return new Response('User-agent: *\nDisallow: /', { status: 200 });
  };
  try {
    const r = await searchHumanSubsCached({ SUBS_KV: kv }, {
      type: 'movie', imdb: 'tt0133093', title: 'The Matrix', year: '1999', wantOsCodes: ['sin', 'tam', 'eng'],
    });
    check('the unstamped pre-v5.2 row is NOT served', (r.byLang.sin || []).every((x) => x.identity), JSON.stringify(r.byLang.sin));
    const newKey = kv.puts.map((p) => p.k).find((k) => k.startsWith('hum:') && k.endsWith(':v53'));
    check('the fresh search was cached under a v53-suffixed key', !!newKey, JSON.stringify(kv.puts.map((p) => p.k).slice(0, 3)));
  } finally { globalThis.fetch = origFetch; }
});

// ── §4 warm-cache continuous episodes keep their identities ─────────────────
// v5.3: the mock answers an English source per episode (episode-scoped), so the
// auto entry has a real translation base — under the honest no-source rule a
// title with NOTHING anywhere gets an empty listing, and this section's
// subject is cross-episode identity, not the no-source verdict.
test('warm-cache continuous episodes: E01→E02→E03 listings never cross identities', async () => {
  const kv = kvMock();
  const origFetch = globalThis.fetch;
  globalThis.fetch = async (url) => {
    const u = String(url);
    if (u.indexOf('v3-cinemeta.strem.io') >= 0) return new Response(JSON.stringify({ meta: { name: 'Dark Matters', releaseInfo: '2015' } }), { status: 200 });
    if (u.indexOf('rest.opensubtitles.org') >= 0) {
      const m = /imdbid-(\d+).*season-(\d+)(?:\/episode-(\d+))?/.exec(u);
      const ep = m && m[3] ? Number(m[3]) : 1;
      return new Response(JSON.stringify([
        { IDSubtitleFile: String(100 + ep), SubDownloadLink: 'https://dl.opensubtitles.org/en/download/src-api/vrf-x/filead/' + (100 + ep) + '.gz', SubLanguageID: 'eng', SubFileName: 'Dark.Matters.S01E' + String(ep).padStart(2, '0') + '.srt', MovieReleaseName: 'Dark.Matters.S01E' + ep + '.720p', SubFormat: 'srt', SubHearingImpaired: '0', SubBad: '0', SubDownloadsCnt: '10' },
      ]), { status: 200 });
    }
    if (u.indexOf('strem.io') >= 0) return new Response(JSON.stringify({ subtitles: [] }), { status: 200 });
    if (u.indexOf('thesubtitledb.org') >= 0) return new Response(JSON.stringify({ subtitles: { items: [] } }), { status: 200 });
    if (u.indexOf('piratelk') >= 0 || u.indexOf('zoom') >= 0 || u.indexOf('baiscope') >= 0 || u.indexOf('subz') >= 0) return new Response('User-agent: *\nDisallow: /', { status: 200 });
    return new Response('', { status: 404 });
  };
  try {
    const urls = [];
    for (const ep of [1, 2, 3]) {
      // request each TWICE — the second is the warm-cache hit
      for (let round = 0; round < 2; round++) {
        const res = await handleRequest(new Request(`${ORIGIN}/subtitles/series/tt5271234:1:${ep}.json`), { SUBS_KV: kv });
        const j = JSON.parse(await res.text());
        check(`E0${ep} round ${round}: 200`, res.status === 200);
        const auto = (j.subtitles || []).find((e) => /auto-translated/.test(e.subtitleFileName || '') && e.lang === 'sin');
        check(`E0${ep} round ${round}: the auto entry exists`, !!auto);
        urls.push(auto && auto.url);
      }
    }
    check('all six (3 episodes × warm+cache) URLs are the SAME per episode and DIFFERENT across episodes',
      new Set(urls).size === 3, JSON.stringify(urls));
  } finally { globalThis.fetch = origFetch; }
});

// ── §5 concurrent different titles never share keys ─────────────────────────
test('two different titles searched concurrently keep separate hum: keys', async () => {
  const kv = kvMock();
  const origFetch = globalThis.fetch;
  globalThis.fetch = async (url) => {
    const u = String(url);
    if (u.indexOf('rest.opensubtitles.org') >= 0) return new Response(JSON.stringify([]), { status: 200 });
    if (u.indexOf('strem.io') >= 0) return new Response(JSON.stringify({ subtitles: [] }), { status: 200 });
    if (u.indexOf('thesubtitledb.org') >= 0) return new Response(JSON.stringify({ subtitles: { items: [] } }), { status: 200 });
    return new Response('User-agent: *\nDisallow: /', { status: 200 });
  };
  try {
    await Promise.all([
      searchHumanSubsCached({ SUBS_KV: kv }, { type: 'movie', imdb: 'tt0133093', title: 'The Matrix', year: '1999', wantOsCodes: ['sin'] }),
      searchHumanSubsCached({ SUBS_KV: kv }, { type: 'movie', imdb: 'tt0468569', title: 'The Dark Knight', year: '2008', wantOsCodes: ['sin'] }),
    ]);
    const humKeys = kv.puts.map((p) => p.k).filter((k) => k.startsWith('hum:'));
    check('two distinct hum: keys were written', humKeys.length === 2 && new Set(humKeys).size === 2, JSON.stringify(humKeys));
  } finally { globalThis.fetch = origFetch; }
});

// ── §6 the troubleshoot endpoint: end-to-end + rate guard ───────────────────
test('/api/troubleshoot: builds the per-title log with the verdict', async () => {
  const kv = kvMock();
  const origFetch = globalThis.fetch;
  globalThis.fetch = async (url) => {
    const u = String(url);
    if (u.indexOf('v3-cinemeta.strem.io') >= 0) return new Response(JSON.stringify({ meta: { name: 'The Matrix', releaseInfo: '1999', runtime: '136 min' } }), { status: 200 });
    if (u.indexOf('rest.opensubtitles.org') >= 0) return new Response(JSON.stringify([]), { status: 200 });
    if (u.indexOf('strem.io') >= 0) return new Response(JSON.stringify({ subtitles: [] }), { status: 200 });
    if (u.indexOf('thesubtitledb.org') >= 0) return new Response(JSON.stringify({ subtitles: { items: [] } }), { status: 200 });
    return new Response('User-agent: *\nDisallow: /', { status: 200 });
  };
  try {
    const res = await handleRequest(new Request(ORIGIN + '/api/troubleshoot?imdb=tt0133093&type=movie'), { SUBS_KV: kv });
    const j = JSON.parse(await res.text());
    check('200 OK', res.status === 200, res.status);
    check('the identity is echoed', j.identity && j.identity.imdb === 'tt0133093');
    check('the metadata resolved (title/year/runtime)', j.metadata && j.metadata.title === 'The Matrix' && j.metadata.runtimeMin === 136, JSON.stringify(j.metadata));
    check('the verdict names a layer', j.verdict && ['bridge', 'source-file', 'translation', 'app-side', 'unknown'].includes(j.verdict.layer), JSON.stringify(j.verdict));
    check('no subtitle text leaks into the log', !JSON.stringify(j).match(/-->/));
    // the Markdown form
    const resMd = await handleRequest(new Request(ORIGIN + '/api/troubleshoot?imdb=tt0133093&type=movie&format=md'), { SUBS_KV: kv });
    const md = await resMd.text();
    check('the Markdown form renders the verdict headline', /SUSPECTED LAYER:/.test(md) && /# AnantPlay Sinhala Bridge/.test(md), md.slice(0, 80));
    check('the Markdown carries the privacy note', /no API keys, tokens, IPs or subtitle text/i.test(md));
  } finally { globalThis.fetch = origFetch; }
});

test('/api/troubleshoot: the rate guard trips after the hourly budget', async () => {
  const kv = kvMock();
  const env = { SUBS_KV: kv, RATE_TROUBLESHOOT_PER_HOUR: '2' };
  let limited = 0;
  for (let i = 0; i < 4; i++) {
    const res = await handleRequest(new Request(ORIGIN + '/api/troubleshoot?imdb=tt0133093&type=movie&fresh=1'), env);
    if (res.status === 429) limited++;
  }
  check('the 3rd+ request is limited (limit 2/hour)', limited === 2, limited);
  // the admin secret bypasses the guard
  const res = await handleRequest(new Request(ORIGIN + '/api/troubleshoot?imdb=tt0133093&type=movie&fresh=1', { headers: { 'X-Admin-Secret': 'nope' } }), env);
  check('a WRONG admin secret does not bypass', res.status === 429, res.status);
  const env2 = { ...env, ADMIN_SECRET: 'owner-secret-1' };
  const res2 = await handleRequest(new Request(ORIGIN + '/api/troubleshoot?imdb=tt0133093&type=movie&fresh=1', { headers: { 'X-Admin-Secret': 'owner-secret-1' } }), env2);
  check('the CORRECT admin secret bypasses the guard', res2.status === 200, res2.status);
});

test('guard defaults apply when env vars are unset (0 only when explicitly set)', async () => {
  const { guardStatus } = await import('../worker/src/guards.js');
  // v5.2.1 (Muse Blocker H): guard configuration details are ADMIN-ONLY —
  // the public shape carries no bucket/env-name/limit enumeration at all.
  const pub = guardStatus({ ADMIN_SECRET: 'sekrit' }, { headers: new Headers({}) });
  check('public guardStatus is redacted (no buckets)', pub.buckets === undefined && pub.guards === 'active', JSON.stringify(pub));
  const pub2 = guardStatus({}); // no ADMIN_SECRET configured at all → still redacted
  check('guardStatus redacted without any admin secret', pub2.buckets === undefined, JSON.stringify(pub2));
  const req = { headers: new Headers({ 'X-Admin-Secret': 'sekrit' }) };
  const g = guardStatus({ ADMIN_SECRET: 'sekrit' }, req);          // admin view
  check('unset env → the DEFAULT limit (not 0)', g.buckets.transcribe.configuredPerHour === 4, JSON.stringify(g.buckets.transcribe));
  check('an explicit 0 disables the bucket', guardStatus({ ADMIN_SECRET: 'sekrit', RATE_PROBE_PER_HOUR: '0' }, req).buckets.probe.configuredPerHour === 0);
  check('an explicit override wins', guardStatus({ ADMIN_SECRET: 'sekrit', RATE_TRANSCRIBE_PER_HOUR: '9' }, req).buckets.transcribe.configuredPerHour === 9);
  check('adminSecretConfigured is a boolean', typeof g.adminSecretConfigured === 'boolean');
  check('the new H-fix buckets exist (search, humantoken)', g.buckets.search != null && g.buckets.humantoken != null, JSON.stringify(Object.keys(g.buckets)));
});

test('/api/transcribe is cost-guarded (the contract paths are not)', async () => {
  const env = { RATE_TRANSCRIBE_PER_HOUR: '1' };
  // a VALID-shaped payload (non-empty b64 + audio mime) — it passes every cheap
  // validation and reaches the guard right before the expensive transcription
  const tinyAudio = Buffer.from('ID3FakeAudioBytesForTheGuardTest').toString('base64');
  const mkReq = () => new Request(ORIGIN + '/api/transcribe', { method: 'POST', body: JSON.stringify({ b64: tinyAudio, mime: 'audio/mpeg' }), headers: { 'Content-Type': 'application/json' } });
  const r1 = await handleRequest(mkReq(), env);
  check('the first valid request passes the guard (fails on no-provider, NOT on 429)', r1.status !== 429, r1.status);
  const r2 = await handleRequest(mkReq(), env);
  check('the second request is 429-rate-limited', r2.status === 429, r2.status);
  // an INVALID request never consumes budget (the guard runs after validation)
  const bad = await handleRequest(new Request(ORIGIN + '/api/transcribe', { method: 'POST', body: JSON.stringify({ b64: '', mime: 'audio/mpeg' }), headers: { 'Content-Type': 'application/json' } }), env);
  check('an invalid request still answers its real error (400), not 429', bad.status === 400, bad.status);
  // the AnantPlay contract paths are NEVER limited
  const listing = await handleRequest(new Request(ORIGIN + '/subtitles/movie/tt0133093.json'), env);
  check('the listing is never rate-limited', listing.status !== 429, listing.status);
  const manifest = await handleRequest(new Request(ORIGIN + '/manifest.json'), env);
  check('the manifest is never rate-limited', manifest.status !== 429, manifest.status);
  const health = await handleRequest(new Request(ORIGIN + '/health'), env);
  check('health is never rate-limited', health.status !== 429, health.status);
});

// ── §7 release-version truth (Blocker I) ───────────────────────────────────
// The release version must be ONE value everywhere it is observable. Earlier
// releases drifted (package-lock.json stayed at 5.1.0 while everything else
// said 5.2.1; the local server answered "5.2.0" while the Worker answered
// "5.2.1"). These assertions read the real files, so a partial bump fails here.
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const readRepo = (rel) => readFileSync(join(ROOT, rel), 'utf8');

test('release version is identical in package.json, package-lock.json and PIPELINE_VERSION', () => {
  const pkg = JSON.parse(readRepo('package.json'));
  const lock = JSON.parse(readRepo('package-lock.json'));
  check('package.json version is 5.3.1', pkg.version === '5.3.1', pkg.version);
  check('package-lock.json version matches package.json', lock.version === pkg.version, lock.version + ' vs ' + pkg.version);
  check('package-lock.json root packages[""].version matches', lock.packages && lock.packages[''] && lock.packages[''].version === pkg.version,
    lock.packages && lock.packages[''] && lock.packages[''].version);
  check('PIPELINE_VERSION matches package.json', PIPELINE_VERSION === pkg.version, PIPELINE_VERSION + ' vs ' + pkg.version);
});

test('the local server reports the SAME version as the Worker (no stale literal)', () => {
  const py = readRepo('local-server/server.py');
  // every version-bearing JSON body must use the constant, never a literal
  const literals = [...py.matchAll(/"version"\s*:\s*"(\d+\.\d+\.\d+)"/g)].map((m) => m[1]);
  check('local-server/server.py has zero hardcoded "version" literals', literals.length === 0, literals.join(','));
  check('local-server/server.py defines PIPELINE_VERSION', /^PIPELINE_VERSION\s*=\s*"(\d+\.\d+\.\d+)"/m.test(py));
  const constVal = (py.match(/^PIPELINE_VERSION\s*=\s*"(\d+\.\d+\.\d+)"/m) || [])[1];
  check('local-server PIPELINE_VERSION equals the Worker PIPELINE_VERSION', constVal === PIPELINE_VERSION, constVal + ' vs ' + PIPELINE_VERSION);
  check('manifest() uses PIPELINE_VERSION, not a literal', /"version":\s*PIPELINE_VERSION/.test(py));
});

test('the README headline and CHANGELOG carry the shipped version', () => {
  const readme = readRepo('README.md');
  const changelog = readRepo('CHANGELOG.md');
  const firstLine = readme.split('\n')[0];
  check('README.md title carries v' + PIPELINE_VERSION, firstLine.includes('v' + PIPELINE_VERSION), firstLine.slice(0, 100));
  check('CHANGELOG.md has a "## v' + PIPELINE_VERSION + '" heading', changelog.includes('## v' + PIPELINE_VERSION));
  // docs/RELEASE_REPORT_*.md are historical artifacts and must NOT be rewritten,
  // but the CURRENT release report has to exist for the shipped version.
  check('docs/RELEASE_REPORT_v5.2.md exists', readRepo('docs/RELEASE_REPORT_v5.2.md').length > 0);
});

test('no generated artifacts are tracked (Blocker I)', () => {
  // The "FIXED_REPO_UPLOAD" archive shipped a local-server/__pycache__/*.pyc;
  // this asserts the tree itself never carries one.
  const gitignore = readRepo('.gitignore');
  check('.gitignore ignores __pycache__', /__pycache__/.test(gitignore));
  check('.gitignore ignores *.pyc', /\.pyc/.test(gitignore));
  check('.gitignore ignores the local-server subs store', /local-server\/subs|subs\//.test(gitignore));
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
console.log(`version.test.js — ${pass} PASS / ${fail} FAIL`);
if (fail) process.exit(1);
