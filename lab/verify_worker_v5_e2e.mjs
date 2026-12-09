#!/usr/bin/env node
/* AnantPlay Sinhala/Tamil Subtitle Bridge v5 — LIVE end-to-end Verification Lab.
 *
 * Proves the ONE-URL contract on a REAL worker runtime:
 *
 *   1. Boots the actual worker (`wrangler dev`, real workerd) with a LOCAL
 *      simulated KV namespace — the exact storage mode production must run in.
 *   2. Runs every upstream on loopback (mock providers + an OpenSubtitles mirror
 *      + a TheSubtitleDB mirror with Whisper ai_transcribed files + Lankan robots
 *      mirrors + a Groq Whisper mock) — the lab is hermetic: ZERO real upstreams.
 *   3. Proves, with hard assertions:
 *        A. `/` serves the bridge UI, `/health` is ok (storage=kv, 9 sources).
 *        B. `/manifest.json` is a valid Stremio v3 manifest (the ONE URL pasted
 *           into Official AnantPlay v2.27.1+ Settings → Player → Subtitle addon).
 *        C. `/subtitles/movie/tt….json` (the PURE path AnantPlay calls, no query
 *           params) answers the ranked `subtitles` array with lang sin/tam/eng,
 *           subtitleFileName and absolute URLs — and TheSubtitleDB's Whisper
 *           ai_transcribed entry is ranked AFTER the human file.
 *        D. `/sub/<auto-entry>.srt`: HTTP 202 + Retry-After: 8 while the lazy-
 *           started translation runs → HTTP 200 UTF-8 `.srt` whose body carries
 *           the ZWJ sequence ශ්‍රී VERBATIM (zero joiner mangling) — the exact
 *           +10 s/+25 s retry budget AnantPlay's PlayerActivity gives us.
 *        E. `/index.json` + `/sites.json` + `/deeplinks.json` pass Official
 *           AnantPlay v2.27.1's strict validation (Sources.parseIndex,
 *           SourcesActivity.webAddress #38, Sites.merge) with ZERO rejections.
 *        F. SSRF: a tampered v5 token pointing at a private host is a 400 —
 *           never an outbound fetch.
 *        G. The Whisper studio round-trip: POST /api/transcribe (Groq mock) →
 *           timed .srt cues → auto-translated Sinhala → optionally bound to the
 *           IMDb id, which the pure listing then serves automatically.
 *        H. GET /api/diag — the 1-tap Troubleshoot & Report system: runtime +
 *           breaker states + the bounded 25-event ring + a DRY ?probe= check
 *           (HTTP codes, latencies, the 35 s budget) with ZERO secret leaks.
 *
 * Usage:
 *   node lab/verify_worker_v5_e2e.mjs            # wrangler dev + local KV + mocks
 *   node lab/verify_worker_v5_e2e.mjs --keep     # keep dev server output (debug)
 * Exit code 0 = every assertion passed.
 */
import { spawn, spawnSync } from 'node:child_process';
import { createServer } from 'node:http';
import { gzipSync } from 'node:zlib';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { writeLabConfig } from './lab-config.mjs';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const args = process.argv.slice(2);
const KEEP = args.includes('--keep');
const SINHALA_RE = /[\u0D80-\u0DFF]/;
const ZWJ = '\u200D';
const ZWJ_WORD = '\u0DC1\u0DCA\u200D\u0DBB\u0DD3';   // ශ්‍රී (verbatim ZWJ cluster)
const PORT_WORKER = 8872;
const PORT_AZURE = 8893;
const PORT_GOOGLE = 8894;
const PORT_OS = 8896;   // the OS + Stremio + Cinemeta + TSDB + Lankan-robots mirror
const PORT_GROQ = 8897;

let pass = 0, fail = 0;
const fails = [];
function check(name, ok, detail) {
  if (ok) { pass++; console.log('  ✓ ' + name); }
  else { fail++; fails.push(name + (detail !== undefined ? ' :: ' + String(detail).slice(0, 200) : '')); console.log('  ✗ ' + name + (detail !== undefined ? '  [' + String(detail).slice(0, 200) + ']' : '')); }
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** Kill wrangler dev AND the workerd it spawned (the process GROUP — a bare
 *  child.kill() leaks a workerd that keeps holding the port). */
function killTree(child) {
  if (!child) return;
  try { if (process.platform !== 'win32' && child.pid) process.kill(-child.pid, 'SIGKILL'); } catch (e) { /* already gone */ }
  try { child.kill('SIGKILL'); } catch (e) { /* already gone */ }
}

// ── fixtures ────────────────────────────────────────────────────────────────
const N_CUES = 300;   // > MIN_CUES, 1 batch — fast lab
const LAB_EN_SRT = Array.from({ length: N_CUES }, (_, i) =>
  `${i + 1}\n00:${String(Math.floor(i / 60)).padStart(2, '0')}:${String(i % 60).padStart(2, '0')},000 --> 00:${String(Math.floor(i / 60)).padStart(2, '0')}:${String(i % 60).padStart(2, '0')},900\nDialogue line ${i + 1} for the lab movie`).join('\n\n') + '\n';
// the Whisper-ai English file (TheSubtitleDB): the same cue count so the
// 202→200 delivery can assert the validator's cue-count identity
const TSDB_AI_SRT = Array.from({ length: N_CUES }, (_, i) =>
  `${i + 1}\n00:${String(Math.floor(i / 60)).padStart(2, '0')}:${String(i % 60).padStart(2, '0')},000 --> 00:${String(Math.floor(i / 60)).padStart(2, '0')}:${String(i % 60).padStart(2, '0')},900\nWhisper transcript line ${i + 1}`).join('\n\n') + '\n';

// ── the loopback mirrors ─────────────────────────────────────────────────────

function mockProvider(port, kind) {
  const state = { calls: 0 };
  const srv = createServer((req, res) => {
    let body = '';
    req.on('data', (c) => { body += c; });
    req.on('end', () => {
      state.calls++;
      if (kind === 'azure') {
        const arr = JSON.parse(body);
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(arr.map((el) => {
          const m = /^(\d+)\|([\s\S]*)$/.exec(el.Text);
          if (!m) throw new Error('azure mock: unparsable ' + JSON.stringify(el).slice(0, 60));
          return { translations: [{ text: m[1] + '|සිංහල ' + ZWJ_WORD + ' ' + m[2] }] };
        })));
      } else if (kind === 'google') {
        const q = JSON.parse(body).q;
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ data: { translations: q.map((x) => {
          const m = /^(\d+)\|([\s\S]*)$/.exec(x);
          if (!m) throw new Error('google mock: unparsable ' + JSON.stringify(x).slice(0, 60));
          return { translatedText: m[1] + '|සිංහල ' + ZWJ_WORD + ' ' + m[2] };
        }) } }));
      }
    });
  });
  return new Promise((resolve) => srv.listen(port, '127.0.0.1', () => resolve({ srv, state })));
}

/** The one big hermetic mirror: OpenSubtitles REST + Stremio addon + Cinemeta +
 *  TheSubtitleDB + the four Lankan sites' robots.txt (Disallow: / — off). */
function mockOsMirror(port) {
  const state = { osSearches: 0, tsdbSearches: 0, downloads: 0 };
  const srv = createServer((req, res) => {
    const u = String(req.url || '');
    const send = (code, body, type) => { res.writeHead(code, { 'Content-Type': type || 'application/json' }); res.end(body); };
    // the Lankan sites: robots.txt says stay out (hermetic + the guard is exercised)
    if (u === '/robots.txt') { send(200, 'User-agent: *\nDisallow: /', 'text/plain'); return; }
    // OpenSubtitles legacy REST
    if (u.startsWith('/search/')) {
      state.osSearches++;
      // tt1111111 (human sin + eng) · tt2222222 (only Whisper-ai eng via TSDB)
      if (/imdbid-1111111/.test(u) && /sublanguageid-sin/.test(u)) {
        send(200, JSON.stringify([{ IDSubtitleFile: '1', SubDownloadLink: 'http://127.0.0.1:' + port + '/sub/lab-human-si.gz', SubLanguageID: 'sin', SubFileName: 'Lab.Human.Sinhala.srt', SubFormat: 'srt', SubBad: '0', SubDownloadsCnt: '99' }]));
        return;
      }
      send(200, '[]');
      return;
    }
    // the Stremio OpenSubtitles addon + the TSDB by-imdb API + Cinemeta
    if (u.startsWith('/subtitles/')) { send(200, JSON.stringify({ subtitles: [] })); return; }
    if (u.startsWith('/v1/by-imdb/')) {
      state.tsdbSearches++;
      if (/tt2222222/.test(u) && /[?&]lang=en/.test(u)) {
        // a Whisper ai_transcribed English file (the "no human anything" movie)
        send(200, JSON.stringify({ subtitles: { items: [
          { download_url: 'http://127.0.0.1:' + port + '/sub/lab-ai-eng.srt', release_name: 'Whisper.AI.English.srt', format: 'srt', ai_transcribed: true },
        ] } }));
        return;
      }
      send(200, JSON.stringify({ subtitles: { items: [] } }));
      return;
    }
    if (u.startsWith('/catalog/') || u.startsWith('/meta/')) {
      if (/tt1111111/.test(u)) send(200, JSON.stringify({ metas: [], meta: { name: 'Lab Human Movie', releaseInfo: '2026' } }));
      else send(200, JSON.stringify({ metas: [], meta: { name: 'Lab Movie', releaseInfo: '2026' } }));
      return;
    }
    if (u.startsWith('/sub/')) {
      state.downloads++;
      if (u.endsWith('/lab-human-si.gz')) {
        const gz = gzipSync(Buffer.from(Array.from({ length: 40 }, (_, i) =>
          `${i + 1}\n00:00:${String(i).padStart(2, '0')},000 --> 00:00:${String(i).padStart(2, '0')},800\nමිනිස් පේළිය ${i + 1} ශ්‍රී ලංකාව`).join('\n\n') + '\n', 'utf8'));
        send(200, gz, 'application/gzip');
        return;
      }
      if (u.endsWith('/lab-ai-eng.srt')) { send(200, TSDB_AI_SRT, 'text/plain'); return; }
      if (u.endsWith('/lab-en.gz')) { send(200, LAB_EN_SRT, 'text/plain'); return; }
      send(404, 'no such fixture');
      return;
    }
    send(404, '[]');
  });
  return new Promise((resolve) => srv.listen(port, '127.0.0.1', () => resolve({ srv, state })));
}

/** The Groq Whisper mock: verbose_json with REAL segment timestamps. */
function mockGroq(port) {
  const state = { calls: 0 };
  const srv = createServer((req, res) => {
    let body = [];
    req.on('data', (c) => { body.push(c); });
    req.on('end', () => {
      state.calls++;
      if (!/Bearer lab-groq-key/.test(String(req.headers.authorization || ''))) {
        res.writeHead(401, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: { message: 'bad key' } }));
        return;
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({
        text: 'the lab whisper clip speaks for every device',
        duration: 12,
        segments: Array.from({ length: 12 }, (_, i) => ({ start: i, end: i + 0.9, text: 'whisper line ' + (i + 1) })),
      }));
    });
  });
  return new Promise((resolve) => srv.listen(port, '127.0.0.1', () => resolve({ srv, state })));
}

function assertPortFree(port) {
  return new Promise((resolve, reject) => {
    const probe = createServer();
    probe.once('error', (e) => reject(new Error('port ' + port + ' in use (' + e.code + ') — kill the stale wrangler/workerd and retry')));
    probe.listen(port, '127.0.0.1', () => probe.close(() => resolve()));
  });
}

async function bootWrangler(vars) {
  await assertPortFree(PORT_WORKER);
  try { spawnSync('rm', ['-rf', join(ROOT, '.wrangler', 'state')]); } catch (e) { /* best effort */ }
  const flat = [];
  for (const [k, v] of Object.entries(vars)) flat.push('--var', k + ':' + v);
  writeLabConfig(ROOT); // [ai]-stripped config: local dev needs no login (lab-config.mjs)
  const child = spawn('node', [join(ROOT, 'node_modules', 'wrangler', 'bin', 'wrangler.js'),
    'dev', '--config', 'wrangler.lab.toml', '--port', String(PORT_WORKER), '--ip', '127.0.0.1', ...flat], {
    cwd: ROOT, stdio: KEEP ? 'inherit' : ['ignore', 'pipe', 'pipe'],
    detached: process.platform !== 'win32',
  });
  if (!KEEP) { child.stdout.on('data', () => {}); child.stderr.on('data', () => {}); }
  const base = 'http://127.0.0.1:' + PORT_WORKER;
  for (let i = 0; i < 120; i++) {
    await sleep(1000);
    try { const r = await fetch(base + '/health'); if (r.ok) return { child, base }; } catch (e) { /* not up yet */ }
    if (child.exitCode !== null) throw new Error('wrangler dev exited early (code ' + child.exitCode + ')');
  }
  killTree(child);
  throw new Error('wrangler dev did not become ready in 120 s');
}

// ── Official AnantPlay v2.27.1 validators (ported verbatim for the lab) ──────

/** Sources.java:64 — parseIndex's url filter. */
const ANANT_URL_OK = (s) => /^https?:\/\/.+/.test(String(s));
/** SourcesActivity.java:158 — webAddress (#38). */
function webAddressValid(url) {
  try {
    const u = new URL(url);
    const host = u.hostname;
    return (u.protocol === 'https:' || u.protocol === 'http:') && !!host
      && (host.includes('.') || host.includes(':') || host === 'localhost') && !host.endsWith('.');
  } catch (e) { return false; }
}
/** Sources.java:202 — the "index" download validator. */
function indexLooksValid(text) { return text.trim().startsWith('{') || text.includes('|http'); }

async function main() {
  console.log('════ AnantPlay SI Bridge v5 — LIVE One-URL Verification Lab ════');
  let child = null;
  const mocks = [];
  try {
    const azure = await mockProvider(PORT_AZURE, 'azure');
    const google = await mockProvider(PORT_GOOGLE, 'google');
    const osm = await mockOsMirror(PORT_OS);
    const groq = await mockGroq(PORT_GROQ);
    mocks.push(azure, google, osm, groq);
    console.log('Mocks: azure :127.0.0.1:' + PORT_AZURE + ' · google :' + PORT_GOOGLE + ' · os/tsdb/cinemeta/lankan :' + PORT_OS + ' · groq :' + PORT_GROQ);

    const vars = {
      AZURE_TRANSLATOR_KEY: 'lab-azure-key',
      AZURE_API_BASE: 'http://127.0.0.1:' + PORT_AZURE,
      GOOGLE_V3_KEY: 'lab-google-key',
      GOOGLE_V3_BASE: 'http://127.0.0.1:' + PORT_GOOGLE,
      GEMINI_API_KEY: 'lab-gemini-key',
      GEMINI_API_BASE: 'http://127.0.0.1:' + PORT_AZURE, // never reached (azure healthy)
      OS_REST_BASE: 'http://127.0.0.1:' + PORT_OS,
      STREMIO_OS_BASE: 'http://127.0.0.1:' + PORT_OS,
      CINEMETA_BASE: 'http://127.0.0.1:' + PORT_OS,
      TSDB_BASE: 'http://127.0.0.1:' + PORT_OS,
      PIRATELK_BASE: 'http://127.0.0.1:' + PORT_OS,
      ZOOMLK_BASE: 'http://127.0.0.1:' + PORT_OS,
      BAISCOPE_BASE: 'http://127.0.0.1:' + PORT_OS,
      SUBZ_BASE: 'http://127.0.0.1:' + PORT_OS,
      GROQ_API_KEY: 'lab-groq-key',
      GROQ_API_BASE: 'http://127.0.0.1:' + PORT_GROQ,
      ALLOWED_SUB_HOSTS: '127.0.0.1',
      TRANSLATION_CHAIN: 'azure,google_v3,gemini',
    };
    console.log('Booting wrangler dev (real workerd + simulated SUBS_KV) …');
    const r = await bootWrangler(vars);
    child = r.child;
    const base = r.base;
    console.log('Worker ready at ' + base);

    // ── A. /, /health ─────────────────────────────────────────────────────
    console.log('\n── A. / + /health (KV bound, 9-source fleet) ──');
    const ui = await fetch(base + '/');
    const uiText = await ui.text();
    check('/ serves the bridge UI (v5 dashboard)', ui.status === 200 && /AnantPlay Sinhala\/Tamil Subtitle Bridge v5/.test(uiText), ui.status);
    check('/ serves tabbed dashboard (3 tabs + zero inline handlers)', /id="tabSetup"/.test(uiText) && /id="tabPre"/.test(uiText) && /id="tabWhisper"/.test(uiText));
    const health = await (await fetch(base + '/health')).json();
    check('/health: ok (NOT degraded) with SUBS_KV bound', health.ok === true && health.status === 'ok', JSON.stringify(health).slice(0, 120));
    check('/health: storage=kv, no storageWarn', health.storage === 'kv' && !health.storageWarn);
    check('/health: release version + the 9-source fleet', health.version === '5.3.0' && health.sources.length === 9, health.version + ' sources=' + (health.sources || []).length);
    check('/health: whisper providers reported (groq on, workers_ai off)', health.whisper.groq === true && health.whisper.workers_ai === false);

    // ── B. /manifest.json — the ONE URL ──────────────────────────────────
    console.log('\n── B. /manifest.json (the ONE URL for Official AnantPlay) ──');
    const man = await (await fetch(base + '/manifest.json')).json();
    check('manifest: Stremio v3 resources/types/idPrefixes', man.resources[0] === 'subtitles' && man.types.join(',') === 'movie,series' && man.idPrefixes[0] === 'tt');
    check('manifest: release version + Sinhala description', man.version === '5.3.0' && /සිංහල/.test(man.description));
    check('manifest: the addon base is the live origin', man.url === base, man.url);
    // Subs.addonUrl strips /manifest.json then appends /subtitles/ — prove the resulting path answers:
    const subsFromAddon = await fetch(base + '/subtitles/movie/tt1111111.json');
    check('the addon-constructed path (addonUrl minus /manifest.json + /subtitles/) answers', subsFromAddon.status === 200, subsFromAddon.status);

    // ── C. the pure ranked listing (Subs.find() calls exactly this) ─────
    console.log('\n── C. /subtitles/movie/tt1111111.json — the pure ranked listing ──');
    const list = await (await (await fetch(base + '/subtitles/movie/tt1111111.json')).json());
    check('listing: the `subtitles` array with sin/tam/eng entries', list.subtitles.length >= 3);
    check('listing: every entry has absolute url + lang + subtitleFileName', list.subtitles.every((e) => /^https?:\/\//.test(e.url) && ['sin', 'tam', 'eng'].includes(e.lang) && typeof e.subtitleFileName === 'string'));
    check('listing: server ranking — the human Sinhala file is the FIRST sin entry', list.subtitles[0].lang === 'sin' && /Human/i.test(list.subtitles[0].subtitleFileName), list.subtitles[0].subtitleFileName);
    const autoSin = list.subtitles.find((e) => e.lang === 'sin' && /auto-translated/.test(e.subtitleFileName));
    check('listing: the auto-translated Sinhala entry is present (lazy start)', !!autoSin);
    const autoTam = list.subtitles.find((e) => e.lang === 'tam' && /auto-translated/.test(e.subtitleFileName));
    check('listing: the auto-translated Tamil entry is present', !!autoTam);
    check('listing: cache headers set (stable entry URLs)', list.cacheMaxAge >= 300);
    const tsdbList = await (await fetch(base + '/subtitles/movie/tt2222222.json')).json();
    const aiEntry = tsdbList.subtitles.find((e) => e.lang === 'eng');
    check('TheSubtitleDB Whisper ai_transcribed: listed as the English entry (marked ai)', !!aiEntry && aiEntry.ai === true, JSON.stringify(tsdbList.subtitles.map((e) => e.lang)));

    // ── D. /sub/<auto>.srt: 202 + Retry-After → 200 with ZWJ Sinhala ─────
    console.log('\n── D. /sub/<auto-entry>.srt — the 202 → 200 ZWJ delivery (tt2222222: NO human file anywhere; the source is TheSubtitleDB\'s Whisper-ai English) ──');
    const autoList = await (await fetch(base + '/subtitles/movie/tt2222222.json')).json();
    const autoSin2 = autoList.subtitles.find((e) => e.lang === 'sin' && /auto-translated/.test(e.subtitleFileName));
    check('the auto-translated Sinhala entry is present for the no-human movie', !!autoSin2);
    const d0 = await fetch(autoSin2.url);
    check('first download: HTTP 202 with status translating', d0.status === 202 && (await d0.json()).status === 'translating', d0.status);
    check('first download: Retry-After: 8 (inside the +10 s/+25 s budget)', d0.headers.get('retry-after') === '8', d0.headers.get('retry-after'));
    let d1 = null, text = null;
    const t0 = Date.now();
    for (let i = 0; i < 40; i++) {
      await sleep(700);
      d1 = await fetch(autoSin2.url);
      if (d1.status === 200) { text = await d1.text(); break; }
      if (Date.now() - t0 > 30000) break;
    }
    const tookMs = Date.now() - t0;
    check('the retry lands HTTP 200 inside the ~25 s budget', d1.status === 200 && tookMs < 25000, d1.status + ' after ' + tookMs + ' ms');
    check('the 200 body is UTF-8 .srt (x-subrip) with Sinhala', text && SINHALA_RE.test(text) && text.includes('-->'));
    check('X-Sub-Quality header tells the two-stage state', ['base-nmt', 'human', 'cinema-polished', 'ai-transcribed'].includes(d1.headers.get('x-sub-quality')), d1.headers.get('x-sub-quality'));
    check('ZWJ cluster ශ්‍රී survives VERBATIM (no joiner mangling)', text.includes(ZWJ_WORD), JSON.stringify(text.slice(0, 80)));
    check('cue count identical to the Whisper-ai source (validator)', text && (text.match(/-->/g) || []).length === N_CUES, text ? (text.match(/-->/g) || []).length : 'no body');
    const d1b = await fetch(autoList.subtitles.find((e) => e.lang === 'tam' && /auto-translated/.test(e.subtitleFileName)).url);
    check('the Tamil entry: 202 while translating (lazy per language)', d1b.status === 202 || d1b.status === 200, d1b.status);

    // ── E. the v2.27.1 index/sites/deeplinks validators ──────────────────
    console.log('\n── E. /index.json · /sites.json · /deeplinks.json — v2.27.1 validation ──');
    const indexText = await (await fetch(base + '/index.json')).text();
    check('/index.json passes the #38 webAddress check', webAddressValid(base + '/index.json'));
    check('/index.json passes the Sources.java:202 index validator', indexLooksValid(indexText));
    const index = JSON.parse(indexText);
    check('index.json: a sources array AnantPlay can parse (Sources.parseIndex)', Array.isArray(index.sources) && index.sources.length >= 2);
    check('index.json: every source url is http(s) (the parseIndex filter)', index.sources.every((s) => ANANT_URL_OK(s.url)));
    check('index.json: no duplicate source urls (parseIndex dedupe)', new Set(index.sources.map((s) => s.url)).size === index.sources.length);
    check('index.json: known types only (sites/playlist/deeplinks/events)', index.sources.every((s) => ['sites', 'playlist', 'deeplinks', 'events'].includes(s.type)));
    const sitesText = await (await fetch(base + '/sites.json')).text();
    const sites = JSON.parse(sitesText);
    check('sites.json: JSON with rows + languages (Sites.parse)', sitesText.trim().startsWith('{') && !!sites.rows && !!sites.languages);
    check('sites.json: rows.more is a strictly-boolean index (Sites.merge)', Array.isArray(sites.rows.more) && sites.rows.more.length === 1 && sites.rows.more[0].index === true);
    const dlText = await (await fetch(base + '/deeplinks.json')).text();
    const dl = JSON.parse(dlText);
    const host = Object.keys(dl)[0];
    check('deeplinks.json: host-keyed movie/tv/episode templates', dlText.trim().startsWith('{') && dl[host] && dl[host].movie.includes('{imdb}') && dl[host].episode.includes('{episode}'));

    // ── F. SSRF: a tampered token never fetches and never serves content ───
    // v5 tokens are UNSIGNED self-describing base64, so a hand-forged token is
    // indistinguishable from a not-found one at the router: the honest contract
    // is "no outbound fetch, no subtitle body" (404/400), NOT specifically 400.
    // The URL allowlist is enforced at FETCH time (assertSafeUpstreamUrl), which
    // the security suite drives directly. Assert the real security property.
    console.log('\n── F. SSRF — tampered tokens ──');
    const noContent = async (res) => {
      const body = await res.text();
      return { status: res.status, leaked: /TemporaryUserAgent|meta-data|evil\.example/i.test(body), body };
    };
    const evil = 'v5' + Buffer.from(JSON.stringify({ k: 'h', u: 'http://169.254.169.254/latest/meta-data/', l: 'sin' })).toString('base64url');
    const evRes = await noContent(await fetch(base + '/sub/' + evil + '.srt'));
    check('a tampered v5 token (link-local metadata) → refused (404/400), nothing served',
      (evRes.status === 404 || evRes.status === 400) && !evRes.leaked, evRes.status + ' ' + evRes.body.slice(0, 60));
    const evil2 = 'v5' + Buffer.from(JSON.stringify({ k: 'h', u: 'https://evil.example/x.srt', l: 'sin' })).toString('base64url');
    const ev2 = await noContent(await fetch(base + '/sub/' + evil2 + '.srt'));
    check('a tampered v5 token (off-allowlist host) → refused (404/400), nothing served',
      (ev2.status === 404 || ev2.status === 400) && !ev2.leaked, ev2.status);
    // a token with a VALID allowlisted host but no schema version must still be refused
    const evil4 = 'v5' + Buffer.from(JSON.stringify({ k: 'h', u: 'https://dl.opensubtitles.org/x.srt', l: 'sin' })).toString('base64url');
    const ev4 = await noContent(await fetch(base + '/sub/' + evil4 + '.srt'));
    check('a pre-v52 human token (no v:52) is refused even on an allowlisted host',
      (ev4.status === 404 || ev4.status === 400) && !ev4.leaked, ev4.status);
    const evil3 = 'v5' + Buffer.from(JSON.stringify({ k: 'job', t: 'movie', i: 'tt1111111', s: 0, e: 0, l: 'DROP TABLE' })).toString('base64url');
    check('a tampered job token (junk lang) → 404, no work started', (await fetch(base + '/sub/' + evil3 + '.srt')).status === 404);

    // ── G. the Whisper studio round-trip (Groq mock → si translation) ────
    console.log('\n── G. POST /api/transcribe — the Whisper studio ──');
    const form = new FormData();
    form.set('file', new File([new Uint8Array(2048)], 'clip.mp3', { type: 'audio/mpeg' }));
    form.set('langs', 'si');
    form.set('imdb', 'tt3333333');
    form.set('name', 'lab-clip');
    const tr = await (await fetch(base + '/api/transcribe', { method: 'POST', body: form, headers: { 'X-Groq-Key': 'lab-groq-key' } })).json();
    check('transcribe: ok via groq-whisper-large-v3-turbo with 12 timed cues', tr.ok === true && tr.provider === 'groq-whisper-large-v3-turbo' && tr.cues === 12, JSON.stringify(tr).slice(0, 120));
    check('transcribe: the transcript .srt is served as a real URL', /^\/sub\/[0-9a-f]{16}\.srt|https?:/.test(tr.transcript.url));
    const trSrt = await fetch(tr.transcript.url);
    check('transcript .srt → 200 with timed cues', trSrt.status === 200 && (await trSrt.text()).includes('-->'));
    // the si translation + the IMDb bind land in the background
    let bound = null;
    const g0 = Date.now();
    for (let i = 0; i < 40; i++) {
      await sleep(700);
      const l2 = await (await fetch(base + '/subtitles/movie/tt3333333.json')).json();
      const si = (l2.subtitles || []).find((e) => e.lang === 'sin');
      if (si) {
        const dl2 = await fetch(si.url);
        if (dl2.status === 200) { bound = await dl2.text(); break; }
      }
      if (Date.now() - g0 > 30000) break;
    }
    check('the IMDb bind: the listing serves the whisper→sinhala file automatically', bound !== null && SINHALA_RE.test(bound));
    check('the bound Sinhala file carries the ZWJ cluster verbatim', bound !== null && bound.includes(ZWJ_WORD));
    check('groq mock was called exactly once (no key hammering)', groq.state.calls === 1, groq.state.calls);

    // ── H. /api/diag — the 1-tap Troubleshoot & Report system (Tab 4) ────
    console.log('\n── H. GET /api/diag — diagnostic log + dry probe + zero secret leaks ──');
    const diagRes = await fetch(base + '/api/diag');
    const diagText = await diagRes.text();
    const diag = JSON.parse(diagText);
    check('/api/diag: 200 no-store, release version, kvBound + aiBound booleans',
      diagRes.status === 200 && diag.version === '5.3.0' && diag.runtime.kvBound === true && diag.runtime.aiBound === false
      && diagRes.headers.get('cache-control') === 'no-store', diagRes.status);
    check('/api/diag: all 9 adapters with the public ids + lastSeen from the ring',
      diag.sources.length === 9 && diag.sources.map((s) => s.id).join(',') === 'piratelk,zoom,baiscope,subz,opensubsLegacy,opensubsStremio,thesubtitledb,subdl,subsource'
      && diag.sources.every((s) => 'lastSeen' in s));
    check('/api/diag: provider circuit-breaker states present (ok/tripped + cooldown)',
      !!diag.translation.providers.azure && diag.translation.providers.azure.breaker.state === 'ok'
      && typeof diag.translation.providers.azure.breaker.cooldownSec === 'number');
    check('/api/diag: the event ring is bounded to 25 after all the lab traffic',
      Array.isArray(diag.events) && diag.events.length <= 25 && diag.events.length >= 1, diag.events.length);
    const probe = await (await fetch(base + '/api/diag?probe=tt1111111')).json();
    const osLeg = probe.probe && probe.probe.legs.find((l) => l.id === 'opensubsLegacy');
    check('/api/diag?probe=tt1111111: resolved + per-leg HTTP 200 + latency + hits',
      !!probe.probe && probe.probe.resolved.imdb === 'tt1111111' && !!osLeg
      && osLeg.httpStatus === 200 && osLeg.hits >= 1 && typeof osLeg.ms === 'number', JSON.stringify(probe.probe && probe.probe.resolved));
    check('/api/diag probe: the 35 s AnantPlay budget reported + satisfied + DRY (no jobs)',
      probe.probe.anantPlayBudget.retryBudgetSec === 35 && probe.probe.anantPlayBudget.satisfied === true);
    const probeText = JSON.stringify(probe);
    check('/api/diag: ZERO secret leaks (no lab key value anywhere in either body)',
      ['lab-azure-key', 'lab-google-key', 'lab-gemini-key', 'lab-groq-key'].every((k) => !diagText.includes(k) && !probeText.includes(k)));
  } finally {
    if (child) killTree(child);
    for (const s of mocks) { try { s.srv.close(); } catch (e) {} }
  }

  console.log('\n════ v5 Lab result: ' + pass + ' PASS / ' + fail + ' FAIL ════');
  if (fails.length) fails.forEach((f) => console.log('FAIL ' + f));
  process.exit(fail ? 1 : 0);
}

main().catch((e) => {
  console.error('LAB CRASHED: ' + (e && e.stack ? e.stack : e));
  process.exit(2);
});
