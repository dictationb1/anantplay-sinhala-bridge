#!/usr/bin/env node
/* AnantPlay Sinhala/Tamil Subtitle Bridge v5.1 — LIVE REAL-UPSTREAM Verification Lab.
 *
 * ⚠ OPTIONAL / MANUAL — NOT part of CI. CI stays offline-hermetic (the other
 * labs mock every upstream); THIS lab runs the worker against the REAL internet:
 *   · REAL OpenSubtitles legacy REST (rest.opensubtitles.org) — proves the
 *     v5.0 comma-400 fix (single sublanguageid per query);
 *   · REAL OpenSubtitles Stremio addon (opensubtitles-v3.strem.io);
 *   · REAL TheSubtitleDB (api.thesubtitledb.org) — search + the REAL
 *     302 → files.thesubtitledb.org download redirect through the allowlist;
 *   · REAL Cinemeta; REAL piratelk/zoom/baiscope/subz (each with its circuit
 *     breaker; a Cloudflare-walled site simply trips its 10-min cooldown);
 *   · REAL keyless google_gtx translation (translate.googleapis.com/translate_a/t
 *     — LIVE-VERIFIED 2026-11-30: 500-line batches, real Sinhala, ZWJ verbatim).
 * No translation keys are required — that is the entire v5.1 point.
 *
 * Usage:
 *   node lab/verify_live_real_upstreams.mjs                     # The Matrix (tt0133093)
 *   node lab/verify_live_real_upstreams.mjs tt0468569           # a 2nd real movie
 * Exit 0 = every assertion passed.
 *
 * Booting: wrangler dev (REAL workerd + simulated SUBS_KV) with the [ai]-stripped
 * lab config (lab/lab-config.mjs — local AI bindings need a login; the keyless
 * google_gtx engine needs nothing at all).
 */
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { writeLabConfig } from './lab-config.mjs';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const SINHALA_RE = /[\u0D80-\u0DFF]/;
const PORT_WORKER = 8888;

let pass = 0, fail = 0;
const fails = [];
function check(name, ok, detail) {
  if (ok) { pass++; console.log('  ✓ ' + name); }
  else { fail++; fails.push(name + (detail !== undefined ? ' :: ' + String(detail).slice(0, 220) : '')); console.log('  ✗ ' + name + (detail !== undefined ? '  [' + String(detail).slice(0, 220) + ']' : '')); }
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function killTree(child) {
  if (!child) return;
  try { if (process.platform !== 'win32' && child.pid) process.kill(-child.pid, 'SIGKILL'); } catch (e) { /* gone */ }
  try { child.kill('SIGKILL'); } catch (e) { /* gone */ }
}

async function bootWrangler() {
  try { spawnSync('rm', ['-rf', join(ROOT, '.wrangler', 'state')]); } catch (e) { /* best effort */ }
  writeLabConfig(ROOT);
  const child = spawn('node', [join(ROOT, 'node_modules', 'wrangler', 'bin', 'wrangler.js'),
    'dev', '--config', 'wrangler.lab.toml', '--port', String(PORT_WORKER), '--ip', '127.0.0.1'], {
    cwd: ROOT, stdio: ['ignore', 'pipe', 'pipe'], detached: process.platform !== 'win32',
  });
  child.stdout.resume(); child.stderr.resume();
  const base = 'http://127.0.0.1:' + PORT_WORKER;
  for (let i = 0; i < 120; i++) {
    await sleep(1000);
    try { const r = await fetch(base + '/health'); if (r.ok) return { child, base }; } catch (e) { /* not up */ }
    if (child.exitCode !== null) throw new Error('wrangler dev exited early (code ' + child.exitCode + ')');
  }
  killTree(child);
  throw new Error('wrangler dev did not become ready in 120 s');
}

/** Count subrequests from /api/diag (the live budget snapshot). */
async function diagBudget(base) {
  try {
    const j = await (await fetch(base + '/api/diag')).json();
    return (j.subrequests && j.subrequests.used) || 0;
  } catch (e) { return -1; }
}

async function main() {
  const imdbArg = (process.argv[2] || 'tt0133093').trim();
  console.log('════ AnantPlay SI Bridge v5.1 — LIVE REAL-UPSTREAM Lab (' + imdbArg + ') ════');
  console.log('Every leg below runs against the REAL internet. No mocks. No keys.');
  let child = null;
  try {
    console.log('Booting wrangler dev (REAL workerd + simulated SUBS_KV, REAL upstreams) …');
    const r = await bootWrangler();
    child = r.child;
    const base = r.base;
    console.log('Worker ready at ' + base);

    // ── A. health: KV bound, real fleet, aiBound true (the binding IS in the
    //      production config — the diag reports it from env.AI of the deployed
    //      worker; the lab config strips it for offline boots, so expect false)
    console.log('\n── A. /health + /api/diag ──');
    const health = await (await fetch(base + '/health')).json();
    check('health: status ok', health.status === 'ok', health.status);
    check('health: 9-source fleet', (health.sources || []).length === 9, health.sources && health.sources.length);
    const diag = await (await fetch(base + '/api/diag')).json();
    check('diag: version 5.1.0', diag.version === '5.1.0', diag.version);
    check('diag: kv bound (simulated)', diag.runtime && diag.runtime.kvBound === true);
    check('diag: subrequest budget reported', diag.subrequests && typeof diag.subrequests.used === 'number');
    check('diag: translation chain includes google_gtx', (diag.translation && diag.translation.chainSi || []).includes('google_gtx'),
      JSON.stringify(diag.translation && diag.translation.chainSi));

    // ── B. the REAL dry probe (tt0133093 — the exact production lie scene) ──
    console.log('\n── B. /api/diag?probe=' + imdbArg + ' (REAL sources) ──');
    const probe = await (await fetch(base + '/api/diag?probe=' + imdbArg)).json();
    check('probe: resolved', probe.probe && probe.probe.resolved, JSON.stringify(probe.probe && probe.probe.resolved).slice(0, 120));
    const legs = (probe.probe && probe.probe.legs) || [];
    const legOf = (id) => legs.find((l) => l.id === id);
    const osLeg = legOf('opensubsLegacy');
    check('probe: opensubsLegacy no false 400 (real single-lang queries)',
      osLeg && osLeg.status !== 'error', osLeg && (osLeg.error || osLeg.status));
    console.log('    legs: ' + legs.map((l) => l.id + '=' + l.status + (l.httpStatus ? ' HTTP' + l.httpStatus : '') + (l.hits ? ' x' + l.hits : '')).join(' · '));

    // ── C. the REAL listing ──
    console.log('\n── C. /subtitles/movie/' + imdbArg + '.json (REAL listing) ──');
    const list = await (await fetch(base + '/subtitles/movie/' + imdbArg + '.json')).json();
    check('listing: ok with the ranked subtitles array', list.ok === true && Array.isArray(list.subtitles) && list.subtitles.length > 0, list.error || 'empty');
    const autoSin = (list.subtitles || []).find((s) => s.lang === 'sin' && /auto-translated/i.test(s.subtitleFileName || ''));
    check('listing: the Sinhala auto-translated entry exists', !!autoSin, 'entries: ' + (list.subtitles || []).map((s) => s.lang + ':' + (s.subtitleFileName || '').slice(0, 40)).join(' | '));

    // ── D. the REAL auto-translate E2E (poll ≤ 75 s: real gtx is slower than
    //      the mocked labs; AnantPlay's own client budget stays 35 s, this lab
    //      proves the delivery completes, not the simulator) ──
    console.log('\n── D. GET ' + autoSin.url.replace(base, '') + ' → REAL Sinhala ──');
    // the subrequest budget is ISOLATE-scoped — wrangler dev serves every lab
    // request from one isolate, so the honest per-invocation number is the
    // DELTA across the /sub call (the cap is 50 per invocation)
    const budgetBefore = await diagBudget(base);
    const t0 = Date.now();
    let srtText = null, lastStatus = 0, lastBody = '';
    for (let i = 0; i < 25; i++) {
      const rp = await fetch(autoSin.url);
      lastStatus = rp.status;
      if (rp.status === 200) { srtText = await rp.text(); break; }
      lastBody = (await rp.text()).slice(0, 200);
      if (rp.status === 202) console.log('    HTTP 202 translating … ' + Math.round((Date.now() - t0) / 1000) + 's');
      else { console.log('    HTTP ' + rp.status + ': ' + lastBody); break; }
      await sleep(3000);
    }
    const secs = ((Date.now() - t0) / 1000).toFixed(1);
    check('E2E: HTTP 200 (auto-translated .srt delivered)', srtText !== null && lastStatus === 200, lastStatus + ' ' + lastBody);
    if (srtText) {
      const cueCount = srtText.split(/\n\n+/).filter((b) => b.includes('-->')).length;
      check('E2E: real SRT timestamps', srtText.includes('-->') && /\d{2}:\d{2}:\d{2},\d{3}/.test(srtText));
      check('E2E: ≥ 500 real cues', cueCount >= 500, cueCount + ' cues');
      const siLines = srtText.split('\n').filter((l) => SINHALA_RE.test(l));
      check('E2E: real Sinhala Unicode present', siLines.length >= 500, siLines.length + ' Sinhala lines');
      // first 5 cues — the irrefutable proof
      const blocks = srtText.split(/\n\n+/).filter((b) => b.includes('-->')).slice(0, 5);
      console.log('\n    ── the first 5 REAL translated Sinhala cues of ' + imdbArg + ' ──');
      for (const b of blocks) {
        const lines = b.split('\n');
        const at = lines.findIndex((l) => l.includes('-->'));
        console.log('    ' + lines[at] + '\n    ' + lines.slice(at + 1).join(' | ').slice(0, 200));
      }
      const zwj = srtText.includes('\u200D');
      console.log('    (ZWJ \\u200D sequences present in the output: ' + (zwj ? 'yes' : 'no') + ')');
      check('E2E: delivered within 75 s', (Date.now() - t0) < 75000, secs + 's');
    }

    // ── E. the live per-invocation subrequest budget ──
    const budgetAfter = await diagBudget(base);
    const used = budgetAfter - budgetBefore; // the /sub invocation's own fetches
    console.log('\n── E. subrequest budget: ' + used + ' used by the /sub invocation (cap 50, target ≤ 25; cumulative isolate counter ' + budgetAfter + ') ──');
    check('budget: the /sub invocation used ≤ 25 (the v5.0 lie died at ~50)', used >= 0 && used <= 25, used);
  } catch (e) {
    fail++;
    console.log('  ✗ LAB ERROR: ' + String(e && e.message || e));
  } finally {
    killTree(child);
  }
  console.log('\n════ live lab: ' + pass + ' PASS / ' + fail + ' FAIL ════');
  if (fail) { for (const f of fails) console.log('FAIL ' + f); process.exit(1); }
  process.exit(0);
}

main();
