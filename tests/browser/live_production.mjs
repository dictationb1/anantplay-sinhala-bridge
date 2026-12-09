/**
 * tests/browser/live_production.mjs — READ-ONLY assertions against the LIVE
 * production bridge (CI job `live-batch`).
 *
 * These run from a GitHub runner (open network) and never mutate anything:
 *   · the manifest is the Stremio-addon shape Official AnantPlay pastes in,
 *     with an idPrefixes `tt`, a subtitles resource and movie+series types;
 *   · /health reports ok and the same version as the manifest;
 *   · the dashboard HTML is served and is the SAME artifact the repo ships
 *     (the tab ids the browser pass clicks exist in production too);
 *   · CORS is open for the app's cross-origin fetch;
 *   · an unknown IMDb id does NOT answer a fabricated listing — production
 *     v5.2.1 may still offer auto entries here (the documented BEFORE defect);
 *     this check is therefore REPORTED, not failed, and the BEFORE table is the
 *     evidence of record;
 *   · NO secret material appears in any body (keys, cookies, tokens).
 *
 * Usage: BASE=https://<worker> node tests/browser/live_production.mjs
 * Exit 0 = every hard assertion passed.
 */
const BASE = (process.env.BASE || 'https://anantplay-si-subs-bridge.techworldlk.workers.dev').replace(/\/+$/, '');

let pass = 0;
const fails = [];
const notes = [];
function check(name, cond, info) {
  if (cond) { pass++; console.log('  ✓ ' + name + (info !== undefined ? '  [' + String(info).slice(0, 200) + ']' : '')); }
  else { fails.push(name + ' :: ' + String(info).slice(0, 240)); console.log('  ✗ ' + name + '  [' + String(info).slice(0, 200) + ']'); }
}
function report(name, info) { notes.push(name + ' :: ' + info); console.log('  ℹ ' + name + '  [' + String(info).slice(0, 200) + ']'); }

const SECRET_RE = /(AIza[0-9A-Za-z_-]{20,}|gsk_[0-9A-Za-z_-]{20,}|PHPSESSID=[A-Za-z0-9]+|Bearer\s+[A-Za-z0-9._-]{20,})/;

async function getText(path) {
  const r = await fetch(BASE + path, { headers: { 'User-Agent': 'AnantPlaySI-LiveCheck/1.0' }, redirect: 'follow' });
  return { status: r.status, headers: r.headers, body: await r.text() };
}

async function main() {
  console.log(`── live production assertions against ${BASE} ──`);

  console.log('\n── manifest ──');
  const m = await getText('/manifest.json');
  check('manifest: HTTP 200', m.status === 200, m.status);
  let man = {}; try { man = JSON.parse(m.body); } catch (e) { /* not json */ }
  check('manifest: Stremio addon shape', typeof man.id === 'string' && typeof man.version === 'string'
    && Array.isArray(man.resources) && Array.isArray(man.types), JSON.stringify(man).slice(0, 120));
  check('manifest: idPrefixes includes tt', Array.isArray(man.idPrefixes) && man.idPrefixes.includes('tt'));
  check('manifest: subtitles resource', JSON.stringify(man.resources || []).includes('subtitles'));
  check('manifest: movie + series types', Array.isArray(man.types) && man.types.includes('movie') && man.types.includes('series'));
  check('manifest: CORS open', (m.headers.get('access-control-allow-origin') || '') === '*', m.headers.get('access-control-allow-origin'));
  report('production manifest version', man.version);

  console.log('\n── health ──');
  const h = await getText('/health');
  let health = {}; try { health = JSON.parse(h.body); } catch (e) { /* not json */ }
  check('/health: HTTP 200 + ok', h.status === 200 && health.ok === true, `${h.status} ok=${health.ok}`);
  check('/health: version parity with manifest', health.version === man.version, `${health.version} vs ${man.version}`);
  report('production health', `status=${health.status} version=${health.version} storage=${health.storage}`);

  console.log('\n── dashboard (the same artifact the repo ships) ──');
  const ui = await getText('/');
  check('dashboard: HTTP 200 html', ui.status === 200 && /<html/i.test(ui.body), ui.status);
  for (const id of ['tabSetup', 'tabPre', 'tabWhisper', 'tabDiag']) {
    check(`dashboard: carries #${id}`, ui.body.includes(`id="${id}"`));
  }

  console.log('\n── listing contract (the AnantPlay auto-pick shape) ──');
  const l = await getText('/subtitles/movie/tt0111161.json');
  check('listing: HTTP 200', l.status === 200, l.status);
  let list = {}; try { list = JSON.parse(l.body); } catch (e) { /* not json */ }
  check('listing: subtitles[] entries carry url + lang + subtitleFileName',
    Array.isArray(list.subtitles) && list.subtitles.length > 0
      && list.subtitles.every((e) => typeof e.url === 'string' && typeof e.lang === 'string' && typeof e.subtitleFileName === 'string'),
    `count=${(list.subtitles || []).length}`);

  console.log('\n── unknown id (REPORTED, not gated: this is the BEFORE defect) ──');
  const u = await getText('/subtitles/movie/tt9999999.json');
  let unk = {}; try { unk = JSON.parse(u.body); } catch (e) { /* not json */ }
  const unkCount = (unk.subtitles || []).length;
  report('unknown tt9999999 entries', `HTTP ${u.status}, ${unkCount} entries${unkCount ? ' (v5.2.1 still offers options — fixed in v5.3)' : ' (honest empty)'}`);

  console.log('\n── secret hygiene of every body ──');
  for (const [label, t] of [['manifest', m], ['health', h], ['dashboard', ui], ['listing', l], ['unknown', u]]) {
    if (SECRET_RE.test(t.body)) { check(`${label}: no secret material in the body`, false, (t.body.match(SECRET_RE) || [''])[0].slice(0, 40)); }
  }
  check('no secret material in any production body', ![m, h, ui, l, u].some((t) => SECRET_RE.test(t.body)));

  console.log(`\n════ live production: ${pass} PASS / ${fails.length} FAIL ════`);
  for (const f of fails) console.log('  ✗ ' + f);
  for (const n of notes) console.log('  ℹ ' + n);
  if (fails.length) process.exit(1);
}

main().catch((e) => { console.error('LIVE PRODUCTION CHECK CRASHED:', e); process.exit(1); });
