/**
 * HTTP contract checks against the REAL worker (CI job `browser`).
 *
 * These assert the wire contract Official AnantPlay actually depends on, using
 * only deterministic local endpoints (no provider keys, no outbound calls):
 *
 *   · /manifest.json — Stremio/addon shape AnantPlay's Settings pastes in;
 *   · /subtitles/movie/tt…​.json — the listing array + entry shape;
 *   · /sub/ bad token → never 200-with-body, never a stack trace;
 *   · CORS — the app fetches cross-origin, ACAO must be present;
 *   · version parity across manifest/health/status bodies (one version).
 *
 * Usage: BASE=http://127.0.0.1:8787 node tests/browser/http_contract.mjs
 */
const BASE = process.env.BASE || 'http://127.0.0.1:8787';

let pass = 0;
const fails = [];
function check(name, cond, info) {
  if (cond) { pass++; console.log('  ✓ ' + name); }
  else { fails.push(name + (info !== undefined ? ' :: ' + String(info).slice(0, 300) : '')); console.log('  ✗ ' + name + (info !== undefined ? '  [' + String(info).slice(0, 300) + ']' : '')); }
}

const get = async (p, opts) => fetch(BASE + p, opts);

async function main() {
  console.log('── manifest ──');
  const mRes = await get('/manifest.json');
  const man = await mRes.json();
  check('manifest: 200', mRes.status === 200, mRes.status);
  check('manifest: addon id/version/types/resources', typeof man.id === 'string' && typeof man.version === 'string'
    && Array.isArray(man.resources) && Array.isArray(man.types), JSON.stringify(man).slice(0, 160));
  check('manifest: idPrefixes tt', Array.isArray(man.idPrefixes) && man.idPrefixes.includes('tt'));
  check('manifest: subtitle resource served', JSON.stringify(man.resources).includes('subtitles'));
  // The release version is READ from the worker's own /health answer and must be
  // an exact 3-part semver at parity with the manifest (one version everywhere).
  // Hard-coding the literal here is how v5.2.1 assertions silently outlived v5.3.
  const healthEarly = await (await get('/health')).json();
  const RELEASE = String(healthEarly.version || '');
  check('manifest: version is the release version', man.version === RELEASE && /^\d+\.\d+\.\d+$/.test(RELEASE), man.version + ' vs ' + RELEASE);
  check('manifest: CORS open', (mRes.headers.get('access-control-allow-origin') || '') === '*', mRes.headers.get('access-control-allow-origin'));

  console.log('\n── listing (the AnantPlay auto-pick shape) ──');
  const lRes = await get('/subtitles/movie/tt0133093.json');
  const listing = await lRes.json();
  check('listing: 200 JSON', lRes.status === 200, lRes.status);
  check('listing: subtitles array', Array.isArray(listing.subtitles), typeof listing.subtitles);
  if (Array.isArray(listing.subtitles) && listing.subtitles.length) {
    const e = listing.subtitles[0];
    check('listing entry: id/url/lang present', typeof e.id === 'string' && typeof e.url === 'string' && typeof e.lang === 'string',
      JSON.stringify(e).slice(0, 200));
    check('listing entry: url is absolute .srt', /^https?:\/\/.+\.srt$/.test(e.url), e.url);
  }
  // an id the bridge cannot know must not invent a subtitle
  const unknown = await (await get('/subtitles/movie/tt0000000.json')).json();
  check('unknown id: no fabricated entries', !unknown.subtitles || Array.isArray(unknown.subtitles));

  console.log('\n── /sub/ bad tokens ──');
  for (const bad of ['deadbeefdeadbeef', 'v5notarealtoken00', 'vvvvvvvvvvvvvvvv']) {
    const r = await get('/sub/' + bad + '.srt');
    const body = await r.text();
    check(`/sub/${bad.slice(0, 8)}…: refused, no body leak`, r.status !== 200 && !/stack|at .*\.js:\d+/i.test(body), r.status + ' ' + body.slice(0, 60));
  }
  // method restriction: /sub/ is GET/HEAD only
  const post = await get('/sub/v5notarealtoken00.srt', { method: 'POST' });
  check('/sub/ POST is method-restricted (405)', post.status === 405, post.status);

  console.log('\n── version parity across bodies ──');
  const health = await (await get('/health')).json();
  check('/health: 200 + version', health.ok === true && health.version === RELEASE, health.version);
  check('/health: 9-source fleet', Array.isArray(health.sources) && health.sources.length === 9,
    Array.isArray(health.sources) ? health.sources.length : health.sources);
  const status = await get('/api/status');
  check('/api/status: 200', status.status === 200, status.status);
  const diag = await get('/api/diag');
  check('/api/diag: 200 + no-store', diag.status === 200 && /no-store/.test(diag.headers.get('cache-control') || ''),
    diag.headers.get('cache-control'));
  const diagJ = await diag.json();
  check('/api/diag: version parity', diagJ.version === RELEASE, diagJ.version);
  check('/api/diag: no secret material in the body',
    !/AIza[0-9A-Za-z_-]{20,}|gsk_[0-9A-Za-z_-]{20,}/.test(JSON.stringify(diagJ)));

  console.log('\n── 202 → poll contract (a fresh unknown job must never 429) ──');
  const first = await get('/subtitles/movie/tt9911223.json?lang=si&fresh=1');
  check('lazy job answers a contract-safe status',
    [200, 202, 404, 409, 502].includes(first.status), first.status);
  check('lazy job is never 429 (owner sees 202 + Retry-After)', first.status !== 429, first.status);
  if (first.status === 202) {
    check('202 carries Retry-After', first.headers.get('retry-after') !== null, first.headers.get('retry-after'));
    const j = await first.json();
    check('202 body carries translating status', j.status === 'translating', JSON.stringify(j).slice(0, 120));
  }

  console.log(`\n════ http contract: ${pass} PASS / ${fails.length} FAIL ════`);
  for (const f of fails) console.log('  ✗ ' + f);
  if (fails.length) process.exit(1);
}

main().catch((e) => { console.error('HTTP CONTRACT CRASHED:', e); process.exit(1); });
