/* v5 Troubleshoot & Report tests — GET /api/diag + the bounded ring + the
 * privacy scrubber + the dry source probe + the pinned-hop fetch hardening
 * + the Sri Lanka TV /index.json wiring (Dashboard Tab 1 + Tab 4).
 * Runs under `node tests/run-all.js`. Zero network: every upstream mocked. */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  handleRequest, recordEvent, ringEvents, ringLastFor, resetRing,
  scrubSecrets, redactEnvSecrets, diagLimits, fetchPinnedPage,
} from '../worker/src/index.js';
import { DISPLAY_IDS } from '../worker/src/diag.js';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const ORIGIN = 'https://bridge.example';

let pass = 0, fail = 0;
const queue = [];
const fails = [];
function test(name, fn) { queue.push([name, fn]); }

function kvMock() {
  const map = new Map();
  return { puts: 0, async get(k) { return map.has(k) ? map.get(k) : null; }, async put(k, v) { this.puts++; map.set(k, v); }, _map: map };
}

// realistic-SHAPED fake keys (never real credentials) for the leak assertions.
// Assembled at RUNTIME so no key-shaped literal is ever tracked in the repo
// (the CI secret scan + GitHub push protection stay green by construction).
const FAKE_GEMINI = 'AIza' + 'SyD-fakefakefakefakefakefakefake0123';
const FAKE_GROQ = 'gsk_' + 'fakefakefakefakefakefakefake01234567';
const FAKE_AZURE = '0123456789abcdef' + '0123456789abcdef';
const FAKE_SUBDL = 'subdl-fake-key-0123456789abcdef';
const FAKE_SUBSOURCE = 'ss-fake-key-0123456789abcdefgh';

/** The diag fleet mock: OS has 1 sin hit for tt0133093, TSDB 1 eng hit,
 *  Cinemeta resolves The Matrix, Lankan robots say stay out. */
function mockDiag(opts) {
  const o = opts || {};
  const origFetch = globalThis.fetch;
  globalThis.fetch = async (url, init) => {
    url = String(url);
    if (url.indexOf('rest.opensubtitles.org') >= 0) {
      if (o.osThrow) throw new Error('os boom api_key=' + FAKE_SUBDL + ' Bearer ' + FAKE_GROQ);
      if (/imdbid-0133093/.test(url)) {
        return new Response(JSON.stringify([
          { IDSubtitleFile: '7', SubDownloadLink: 'https://dl.opensubtitles.org/en/download/sub/matrix-si.gz', SubLanguageID: 'sin', SubFileName: 'Matrix.Sinhala.srt', SubFormat: 'srt', SubBad: '0', SubDownloadsCnt: '500' },
        ]), { status: 200 });
      }
      return new Response(JSON.stringify([]), { status: 200 });
    }
    if (url.indexOf('strem.io') >= 0 && url.indexOf('/subtitles/') >= 0) return new Response(JSON.stringify({ subtitles: [] }), { status: 200 });
    if (url.indexOf('api.thesubtitledb.org') >= 0) {
      if (/tt0133093/.test(url) && /[?&]lang=en/.test(url)) {
        return new Response(JSON.stringify({ subtitles: { items: [
          { download_url: 'https://api.thesubtitledb.org/dl/matrix-eng.srt', release_name: 'Matrix.English.srt', format: 'srt', ai_transcribed: false },
        ] } }), { status: 200 });
      }
      return new Response(JSON.stringify({ subtitles: { items: [] } }), { status: 200 });
    }
    if (url.indexOf('piratelk.com') >= 0 || url.indexOf('zoom.lk') >= 0 || url.indexOf('baiscope.lk') >= 0 || url.indexOf('subz.lk') >= 0) {
      return new Response('User-agent: *\nDisallow: /', { status: 200 });
    }
    if (url.indexOf('api.subdl.com') >= 0) {
      if (o.subdlThrow) throw new Error('subdl boom url=https://api.subdl.com/x?api_key=' + FAKE_SUBDL);
      return new Response(JSON.stringify({ subtitles: [] }), { status: 200 });
    }
    if (url.indexOf('api.subsource.net') >= 0) {
      if (o.subsourceThrow) throw new Error('subsource boom api_key=' + FAKE_SUBSOURCE);
      return new Response(JSON.stringify({ data: [] }), { status: 200 });
    }
    if (url.indexOf('v3-cinemeta.strem.io') >= 0) {
      if (url.indexOf('/catalog/') >= 0) {
        if (/search=The%20Matrix|search=The\+Matrix|search=The Matrix/i.test(url)) {
          return new Response(JSON.stringify({ metas: [{ imdb_id: 'tt0133093', name: 'The Matrix', releaseInfo: '1999' }] }), { status: 200 });
        }
        return new Response(JSON.stringify({ metas: [] }), { status: 200 });
      }
      return new Response(JSON.stringify({ meta: { name: 'The Matrix', releaseInfo: '1999' } }), { status: 200 });
    }
    return origFetch(url, init);
  };
  return { restore: () => { globalThis.fetch = origFetch; } };
}

// ── §1 the bounded ring (25 events max, newest first, scrubbed on entry) ────

test('ring: hard-capped at 25 events — 40 pushes keep only the newest 25', () => {
  resetRing();
  for (let i = 0; i < 40; i++) recordEvent('source', 'opensubtitles', 'ok', 200, i, 'event ' + i);
  const ev = ringEvents();
  assert.equal(ev.length, 25);
  assert.equal(diagLimits().ringCap, 25);
  assert.equal(ev[0].detail, 'event 39', 'newest first');
  assert.equal(ev[24].detail, 'event 15', 'oldest kept = #15');
  assert.equal(ringLastFor('opensubtitles').detail, 'event 39');
  assert.equal(ringLastFor('never-seen'), null);
  resetRing();
  assert.equal(ringEvents().length, 0);
});

test('ring: detail strings are secret-scrubbed BEFORE storage', () => {
  resetRing();
  recordEvent('source', 'subdl', 'error', 502, 10, 'failed api_key=' + FAKE_SUBDL + ' key ' + FAKE_GEMINI);
  const e = ringEvents()[0];
  assert.ok(!e.detail.includes(FAKE_SUBDL), e.detail);
  assert.ok(!e.detail.includes(FAKE_GEMINI), e.detail);
  assert.ok(e.detail.includes('[redacted]'));
  assert.ok(e.detail.length <= 120);
  resetRing();
});

// ── §2 the scrubbers ─────────────────────────────────────────────────────────

test('scrubSecrets: Google/Groq/Bearer/URL-key/32-hex literals all redacted', () => {
  const dirty = 'a ' + FAKE_GEMINI + ' b ' + FAKE_GROQ + ' c Bearer abcdef123456789 d https://x/y?api_key=SECRETTOKEN123 e ' + FAKE_AZURE;
  const clean = scrubSecrets(dirty);
  for (const secret of [FAKE_GEMINI, FAKE_GROQ, 'abcdef123456789', 'SECRETTOKEN123', FAKE_AZURE]) {
    assert.ok(!clean.includes(secret), secret);
  }
  assert.ok(clean.includes('api_key=[redacted]'));
  assert.equal(scrubSecrets('perfectly normal text tt0133093'), 'perfectly normal text tt0133093');
});

test('redactEnvSecrets: literal env values redacted; short lab placeholders untouched', () => {
  const env = { GEMINI_API_KEY: FAKE_GEMINI, GROQ_API_KEY: FAKE_GROQ, AZURE_TRANSLATOR_KEY: FAKE_AZURE, SUBDL_API_KEY: 'k' };
  const out = redactEnvSecrets('x ' + FAKE_GEMINI + ' y ' + FAKE_GROQ + ' z ' + FAKE_AZURE + ' k stays', env);
  assert.ok(!out.includes(FAKE_GEMINI) && !out.includes(FAKE_GROQ) && !out.includes(FAKE_AZURE));
  assert.ok(out.includes('k stays'), 'short values (<8 chars) are never blanket-replaced');
});

// ── §3 GET /api/diag — the structured health body ───────────────────────────

test('/api/diag: version 5.2.1 + runtime booleans + 9 adapters with the public ids', async () => {
  resetRing();
  const res = await handleRequest(new Request(ORIGIN + '/api/diag'), { SUBS_KV: kvMock() });
  assert.equal(res.status, 200);
  assert.equal(res.headers.get('cache-control'), 'no-store');
  const j = await res.json();
  assert.equal(j.ok, true);
  assert.equal(j.version, '5.2.1');
  assert.equal(j.runtime.kvBound, true);
  assert.equal(j.runtime.aiBound, false);
  assert.equal(j.runtime.storage, 'kv');
  const ids = j.sources.map((s) => s.id);
  assert.deepEqual(ids, ['piratelk', 'zoom', 'baiscope', 'subz', 'opensubsLegacy', 'opensubsStremio', 'thesubtitledb', 'subdl', 'subsource']);
  assert.equal(j.sources.length, 9);
  assert.ok(j.sources.every((s) => s.label && typeof s.keyNeeded === 'boolean' && 'lastSeen' in s));
  assert.ok(Array.isArray(j.events) && j.events.length <= 25);
  assert.equal(j.limits.ringCap, 25);
  assert.equal(j.privacy.scrubbed, true);
  assert.ok(j.translation.providers.azure && j.translation.providers.gemini);
  assert.equal(j.translation.providers.azure.breaker.state, 'ok');
});

test('/api/diag: no KV → kvBound:false + the loud storage warning; HEAD works', async () => {
  const j = await (await handleRequest(new Request(ORIGIN + '/api/diag'), {})).json();
  assert.equal(j.runtime.kvBound, false);
  assert.equal(j.runtime.storage, 'cache+memory');
  assert.ok(/SUBS_KV/.test(j.runtime.storageWarn));
  const head = await handleRequest(new Request(ORIGIN + '/api/diag', { method: 'HEAD' }), {});
  assert.equal(head.status, 200);
});

test('/api/diag: a tripped KV circuit breaker shows state + remaining cooldown', async () => {
  const kv = kvMock();
  const day = new Date().toISOString().slice(0, 10);
  await kv.put('q:gemini:' + day, String(Date.now() + 500000));
  const j = await (await handleRequest(new Request(ORIGIN + '/api/diag'), { SUBS_KV: kv, GEMINI_API_KEY: FAKE_GEMINI })).json();
  assert.equal(j.translation.providers.gemini.breaker.state, 'tripped');
  assert.ok(j.translation.providers.gemini.breaker.cooldownSec > 400);
  assert.equal(j.translation.providers.azure.breaker.state, 'ok');
  assert.equal(j.translation.providers.gemini.configured, true);
});

test('/api/diag: real fleet traffic lands in the ring (lastSeen per adapter)', async () => {
  resetRing();
  const m = mockDiag();
  const kv = kvMock();
  await handleRequest(new Request(ORIGIN + '/subtitles/movie/tt0133093.json'), { SUBS_KV: kv });
  const j = await (await handleRequest(new Request(ORIGIN + '/api/diag'), { SUBS_KV: kv })).json();
  const os = j.sources.find((s) => s.id === 'opensubsLegacy');
  assert.ok(os.lastSeen, 'the OpenSubtitles adapter has a last-seen event');
  assert.equal(os.lastSeen.status, 'ok');
  assert.ok(j.events.length >= 1 && j.events.length <= 25);
  m.restore();
  resetRing();
});

// ── §4 the dry probe (?probe=tt… / title / channel) ─────────────────────────

test('/api/diag?probe=tt0133093: per-source HTTP codes + latencies + the 35 s budget', async () => {
  resetRing();
  const m = mockDiag();
  const kv = kvMock();
  const j = await (await handleRequest(new Request(ORIGIN + '/api/diag?probe=tt0133093'), { SUBS_KV: kv })).json();
  assert.ok(j.probe, 'probe present');
  assert.equal(j.probe.resolved.imdb, 'tt0133093');
  assert.equal(j.probe.resolved.title, 'The Matrix');
  assert.equal(j.probe.legs.length, 9);
  const os = j.probe.legs.find((l) => l.id === 'opensubsLegacy');
  assert.equal(os.status, 'ok');
  assert.equal(os.httpStatus, 200);
  assert.ok(os.hits >= 1);
  assert.ok(typeof os.ms === 'number' && os.ms >= 0);
  const tsdb = j.probe.legs.find((l) => l.id === 'thesubtitledb');
  assert.equal(tsdb.httpStatus, 200);
  assert.ok(tsdb.hits >= 1);
  const subdl = j.probe.legs.find((l) => l.id === 'subdl');
  assert.equal(subdl.status, 'skipped');
  assert.ok(/no key/.test(subdl.reason));
  assert.equal(j.probe.anantPlayBudget.retryBudgetSec, 35);
  assert.equal(j.probe.anantPlayBudget.satisfied, true);
  assert.ok(j.probe.elapsedMs <= 35000);
  // v5.2: the probe's only KV write is its own rate-guard counter (guard:probe:…);
  // everything else stays DRY — no jobs, no publishes, no artifacts.
  const putKeys = [...kv._map.keys()];
  assert.ok(putKeys.every((k) => k.startsWith('guard:')), 'the only probe writes are its rate counter: ' + JSON.stringify(putKeys));
  assert.equal(putKeys.filter((k) => !k.startsWith('guard:')).length, 0, 'the probe is DRY: zero non-guard KV writes, zero jobs, zero publishes');
  m.restore();
  resetRing();
});

test('/api/diag?probe=<title>: Cinemeta resolves the title, then probes', async () => {
  const m = mockDiag();
  const j = await (await handleRequest(new Request(ORIGIN + '/api/diag?probe=' + encodeURIComponent('The Matrix')), { SUBS_KV: kvMock() })).json();
  assert.equal(j.probe.resolved.imdb, 'tt0133093');
  assert.ok(j.probe.legs.length === 9);
  m.restore();
  resetRing();
});

test('/api/diag?probe=<channel name>: graceful no-match note (TV ≠ movie)', async () => {
  const m = mockDiag();
  const j = await (await handleRequest(new Request(ORIGIN + '/api/diag?probe=Rupavahini'), { SUBS_KV: kvMock() })).json();
  assert.equal(j.probe.resolved, null);
  assert.deepEqual(j.probe.legs, []);
  assert.ok(/Sri Lanka TV index/.test(j.probe.note));
  m.restore();
  resetRing();
});

test('/api/diag?probe with X-SubDL-Key: the subdl leg runs and the key never echoes', async () => {
  const m = mockDiag();
  const res = await handleRequest(new Request(ORIGIN + '/api/diag?probe=tt0133093', { headers: { 'X-SubDL-Key': FAKE_SUBDL } }), { SUBS_KV: kvMock() });
  const text = await res.text();
  assert.ok(!text.includes(FAKE_SUBDL), 'the request key must never appear in the response');
  const j = JSON.parse(text);
  const subdl = j.probe.legs.find((l) => l.id === 'subdl');
  assert.notEqual(subdl.status, 'skipped');
  assert.equal(subdl.httpStatus, 200);
  m.restore();
  resetRing();
});

// ── §5 ZERO secret leaks — even when upstream errors embed key material ─────

test('/api/diag: hostile upstream errors carrying keys are fully scrubbed', async () => {
  resetRing();
  const m = mockDiag({ osThrow: true, subdlThrow: true });
  const env = {
    SUBS_KV: kvMock(),
    GEMINI_API_KEY: FAKE_GEMINI,
    GROQ_API_KEY: FAKE_GROQ,
    AZURE_TRANSLATOR_KEY: FAKE_AZURE,
    SUBDL_API_KEY: FAKE_SUBDL,
  };
  // a probe whose OS + SubDL legs throw errors containing the literal keys
  const res = await handleRequest(new Request(ORIGIN + '/api/diag?probe=tt0133093', {
    headers: { 'CF-Connecting-IP': '203.0.113.7', 'X-Groq-Key': FAKE_GROQ },
  }), env);
  const text = await res.text();
  for (const secret of [FAKE_GEMINI, FAKE_GROQ, FAKE_AZURE, FAKE_SUBDL]) {
    assert.ok(!text.includes(secret), 'leaked: ' + secret.slice(0, 8) + '…');
  }
  assert.ok(!text.includes('203.0.113.7'), 'client IP must never appear');
  assert.ok(!/api_key=[^[]/.test(text), 'no raw api_key= value survives');
  const j = JSON.parse(text);
  const os = j.probe.legs.find((l) => l.id === 'opensubsLegacy');
  assert.equal(os.status, 'error');
  assert.ok(os.error.includes('[redacted]'));
  // the ring itself never stored the raw keys either
  for (const e of ringEvents()) {
    for (const secret of [FAKE_GEMINI, FAKE_GROQ, FAKE_AZURE, FAKE_SUBDL]) {
      assert.ok(!JSON.stringify(e).includes(secret));
    }
  }
  m.restore();
  resetRing();
});

test('/api/diag: a header-only key (not in env) echoed by an upstream error is still redacted', async () => {
  resetRing();
  const m = mockDiag({ subsourceThrow: true });
  const res = await handleRequest(new Request(ORIGIN + '/api/diag?probe=tt0133093', {
    headers: { 'X-Subsource-Key': FAKE_SUBSOURCE },
  }), { SUBS_KV: kvMock() });
  const text = await res.text();
  assert.ok(!text.includes(FAKE_SUBSOURCE), 'header-supplied key must never echo');
  const j = JSON.parse(text);
  const ss = j.probe.legs.find((l) => l.id === 'subsource');
  assert.equal(ss.status, 'error');
  assert.ok(ss.error.includes('[redacted]'));
  m.restore();
  resetRing();
});

// ── §6 fetchPinnedPage — every redirect hop re-validated (Trap #4) ──────────

test('fetchPinnedPage: same-host https redirect followed; off-host hop blocked', async () => {
  const origFetch = globalThis.fetch;
  let hops = 0;
  globalThis.fetch = async (url) => {
    hops++;
    if (hops === 1) return new Response(null, { status: 301, headers: { Location: 'https://rest.opensubtitles.org/final' } });
    return new Response('[]', { status: 200 });
  };
  const res = await fetchPinnedPage('https://rest.opensubtitles.org/start', {}, 1000);
  assert.equal(res.status, 200);
  assert.equal(hops, 2);
  globalThis.fetch = async () => new Response(null, { status: 302, headers: { Location: 'https://evil.example/x' } });
  await assert.rejects(() => fetchPinnedPage('https://rest.opensubtitles.org/start', {}, 1000), /blocked redirect hop/);
  globalThis.fetch = async () => new Response(null, { status: 302, headers: { Location: 'http://rest.opensubtitles.org/downgrade' } });
  await assert.rejects(() => fetchPinnedPage('https://rest.opensubtitles.org/start', {}, 1000), /blocked redirect hop/);
  globalThis.fetch = async () => new Response(null, { status: 302, headers: { Location: 'https://user:pass@rest.opensubtitles.org/x' } });
  await assert.rejects(() => fetchPinnedPage('https://rest.opensubtitles.org/start', {}, 1000), /blocked redirect hop/);
  globalThis.fetch = origFetch;
});

test('fetchPinnedPage: loopback lab mirror keeps http; https base never downgrades', async () => {
  const origFetch = globalThis.fetch;
  let hops = 0;
  globalThis.fetch = async () => {
    hops++;
    if (hops === 1) return new Response(null, { status: 302, headers: { Location: '/second' } });
    return new Response('ok', { status: 200 });
  };
  const res = await fetchPinnedPage('http://127.0.0.1:8896/first', {}, 1000);
  assert.equal(res.status, 200);
  globalThis.fetch = origFetch;
});

test('sources.js + lib.js search legs: zero redirect:follow left (static audit)', () => {
  const src = readFileSync(join(ROOT, 'worker/src/sources.js'), 'utf8');
  assert.ok(!/redirect:\s*'follow'/.test(src), 'sources.js must validate every hop');
  const lib = readFileSync(join(ROOT, 'worker/src/lib.js'), 'utf8');
  const followCount = (lib.match(/redirect:\s*'follow'/g) || []).length;
  assert.equal(followCount, 0, 'lib.js search legs must be pinned too');
});

// ── §7 the UI contract (Tab 4 exists, textContent-only, report is private) ──

test('dashboard: Tab 4 + the 3 copy URLs exist; app.js stays textContent-only', () => {
  const html = readFileSync(join(ROOT, 'bridge-ui/public/index.html'), 'utf8');
  assert.ok(html.includes('id="tabDiag"') && html.includes('id="diagPane"'));
  assert.ok(html.includes('id="btnCopyReport"') && html.includes('id="btnDiagRun"'));
  assert.ok(html.includes('id="slIndexUrl"') && html.includes('id="btnCopySlIndex"'));
  const app = readFileSync(join(ROOT, 'bridge-ui/public/app.js'), 'utf8')
    .replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');
  assert.ok(!/innerHTML|outerHTML|insertAdjacentHTML|document\.write/.test(app));
  assert.ok(app.includes('buildReport') && app.includes('/api/diag'));
  assert.ok(app.includes('raw.githubusercontent.com/dictationb1/srilanka-anantplay/main/index.json'));
  // the report builder must never read the stored keys
  const reportFn = app.slice(app.indexOf('function buildReport'), app.indexOf('$(' + "'btnDiagRefresh'"));
  assert.ok(!/lsGet|localStorage/.test(reportFn), 'the report builder never touches stored keys');
});

test('DISPLAY_IDS: the 9 public adapter ids are exactly the requested set', () => {
  assert.deepEqual(Object.values(DISPLAY_IDS),
    ['piratelk', 'zoom', 'baiscope', 'subz', 'opensubsLegacy', 'opensubsStremio', 'thesubtitledb', 'subdl', 'subsource']);
});

// ── run ───────────────────────────────────────────────────────────────────────

for (const [name, fn] of queue) {
  try { await fn(); pass++; console.log('  ✓ ' + name); }
  catch (e) { fail++; fails.push(name + ' :: ' + String(e && e.message).slice(0, 200)); console.log('  ✗ ' + name + '  [' + String(e && e.message).slice(0, 200) + ']'); }
}
console.log(`diag.test.js — ${pass} PASS / ${fail} FAIL`);
if (fails.length) fails.forEach((f) => console.log('FAIL ' + f));
process.exit(fail ? 1 : 0);
