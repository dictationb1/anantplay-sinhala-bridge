#!/usr/bin/env node
/* lab/preview_diag.mjs — root-cause the AFTER-gate failures of a preview run.
 *
 * WHY: a dead first entry (HTTP 502) only says the bridge refused; the WHY
 * lives in three places this script collects in one pass:
 *   1. the failing /sub/ URLs' RESPONSE BODIES (the bridge's own error text:
 *      "upstream subtitle failed: <real reason>", mislabel, no-source, …) —
 *      read straight from the gate's evidence JSON;
 *   2. the worker's own /api/diag (version, chain, provider health, source
 *      last-seen events, the 25-event ring, circuit breakers) plus the dry
 *      ?probe=tt… per-source run (which hosts answer FROM THIS MACHINE);
 *   3. DIRECT egress probes from this machine (the runner), outside the
 *      worker: OpenSubtitles legacy search + one real file download with a
 *      browser UA, Cinemeta meta, and the keyless google_gtx translate call.
 *
 * Everything is read-only. Exit code is ALWAYS 0 — this diagnoses, the gate
 * already decided. Usage:
 *   node lab/preview_diag.mjs http://127.0.0.1:8888 [evidence-after/live45.json]
 */
import { readFileSync, existsSync } from 'node:fs';

const BASE = (process.argv[2] || 'http://127.0.0.1:8888').replace(/\/+$/, '');
const EVIDENCE = process.argv[3] || 'evidence-after/live45.json';
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function get(url, opts = {}, timeoutMs = 25000) {
  const ctl = new AbortController();
  const t = setTimeout(() => ctl.abort(), timeoutMs);
  const started = Date.now();
  try {
    const res = await fetch(url, { redirect: 'follow', signal: ctl.signal, ...opts });
    const text = await res.text();
    return {
      status: res.status, ms: Date.now() - started, text,
      cf: res.headers.get('cf-mitigated') || res.headers.get('x-cache') || '',
      type: res.headers.get('content-type') || '',
    };
  } catch (e) {
    return { status: 0, ms: Date.now() - started, text: '', cf: '', error: String(e && e.message ? e.message : e) };
  } finally { clearTimeout(t); }
}

const line = (tag, s) => console.log(`${tag} ${String(s).slice(0, 5800)}`);

// ── 1. the failing entry bodies ─────────────────────────────────────────────
async function failingBodies() {
  if (!existsSync(EVIDENCE)) { line('EGRESS-BODY', `no evidence file at ${EVIDENCE}`); return; }
  let rows = [];
  try { rows = JSON.parse(readFileSync(EVIDENCE, 'utf8')).results || []; } catch (e) { line('EGRESS-BODY', 'unreadable evidence: ' + e.message); return; }
  const failing = rows.filter((r) => r.firstHttp >= 500 && r.entries && r.entries.length).slice(0, 20);
  for (const r of failing) {
    const url = r.entries[0].url;
    const d = await get(url, { headers: { 'User-Agent': UA } });
    line('EGRESS-BODY',
      `${r.name} → first entry HTTP ${d.status} in ${d.ms} ms :: ${d.text.replace(/\s+/g, ' ').slice(0, 300) || d.error || ''} (url ${url.slice(0, 90)})`);
    await sleep(500);
  }
  if (!failing.length) line('EGRESS-BODY', 'no failing first entries in the evidence');
}

// ── 2. the worker's own diagnostics ─────────────────────────────────────────
async function workerDiag() {
  const d = await get(BASE + '/api/diag');
  if (d.status !== 200) { line('DIAG', `GET /api/diag → HTTP ${d.status} ${d.error || ''}`); return; }
  let j = null;
  try { j = JSON.parse(d.text); } catch (e) { line('DIAG', 'diag not JSON: ' + d.text.slice(0, 200)); return; }
  const chain = (j.translation && j.translation.chainSi) || [];
  const prov = Object.entries((j.translation && j.translation.providers) || {}).map(([k, v]) =>
    `${k}:${v.configured ? 'cfg' : 'off'}${v.breaker && v.breaker.state === 'tripped' ? '(tripped ' + v.breaker.cooldownSec + 's)' : ''}`);
  const src = (j.sources || []).map((s) => {
    const e = s.lastSeen;
    return `${s.id}=${e ? (e.status || '?') + '/' + (e.code ?? '-') + '/' + String(e.detail || '').slice(0, 60) : 'no-event'}`;
  });
  const ev = (j.events || []).map((e) =>
    `${e.kind}/${e.id}/${e.status}:${e.code ?? '-'}:${String(e.detail || '').slice(0, 80)}`);
  line('DIAG', `version=${j.version} runtime=${JSON.stringify(j.runtime)} chainSi=[${chain.join(',')}]`);
  line('DIAG', `providers: ${prov.join(' | ') || '(none)'}`);
  line('DIAG', `sources: ${src.join(' | ')}`);
  line('DIAG', `breakers: ${JSON.stringify(j.sourceBreakers || {}).slice(0, 600)}`);
  line('DIAG', `events(${(j.events || []).length}): ${ev.join(' || ')}`);

  const p = await get(BASE + '/api/diag?probe=tt0068646', {}, 70000);
  try {
    const pj = JSON.parse(p.text);
    const legs = (pj.legs || []).map((l) => `${l.id}=${l.status}/${l.httpStatus ?? '-'}hits${l.hits ?? 0}/${l.ms}ms${l.error ? '[' + String(l.error).slice(0, 70) + ']' : ''}`);
    line('PROBE', `tt0068646 resolved=${JSON.stringify(pj.resolved || null)} budgetOK=${pj.anantPlayBudget && pj.anantPlayBudget.satisfied}`);
    line('PROBE', `legs: ${legs.join(' | ')}`);
  } catch (e) {
    line('PROBE', `probe HTTP ${p.status}: ${(p.text || p.error || '').slice(0, 300)}`);
  }
}

// ── 3. DIRECT egress from this machine (outside the worker) ─────────────────
async function directEgress() {
  // (a) OpenSubtitles legacy search, browser UA
  const s = await get('https://rest.opensubtitles.org/search/sublanguageid=sin/imdbid-tt0068646',
    { headers: { 'User-Agent': UA } });
  let link = '';
  try {
    const j = JSON.parse(s.text);
    link = (Array.isArray(j) && j[0] && (j[0].SubDownloadLink || j[0].SubLink)) || '';
  } catch (e) { /* not JSON */ }
  line('EGRESS', `opensubtitles legacy search → HTTP ${s.status} in ${s.ms} ms cf="${s.cf}" ${s.error || ''} link=${link ? 'yes' : 'no'} body=${s.text.replace(/\s+/g, ' ').slice(0, 160)}`);

  // (b) a REAL file download with the browser UA (the exact v5.3.1 fix path)
  if (link) {
    const dl = await get(link, { headers: { 'User-Agent': UA } });
    line('EGRESS', `opensubtitles file download (browser UA) → HTTP ${dl.status} in ${dl.ms} ms cf="${dl.cf}" bytes=${dl.text.length} ${dl.error || ''}`);
    // and the SAME download with the legacy UA, for the before/after proof
    const dlOld = await get(link, { headers: { 'User-Agent': 'TemporaryUserAgent' } });
    line('EGRESS', `opensubtitles file download (legacy UA)  → HTTP ${dlOld.status} in ${dlOld.ms} ms cf="${dlOld.cf}" bytes=${dlOld.text.length} ${dlOld.error || ''}`);
  }

  // (c) Cinemeta (identity) and the keyless gtx translator
  const cm = await get('https://v3-cinemeta.strem.io/meta/movie/tt0068646.json', { headers: { 'User-Agent': UA } });
  line('EGRESS', `cinemeta meta → HTTP ${cm.status} in ${cm.ms} ms name=${(() => { try { return JSON.parse(cm.text).meta.name; } catch (e) { return '?'; } })()}`);
  const g = await get('https://translate.googleapis.com/translate_a/t?client=gtx&sl=auto&tl=si&dt=t',
    { method: 'POST', headers: { 'User-Agent': UA, 'Content-Type': 'application/x-www-form-urlencoded' }, body: 'q=Hello+world+this+is+a+test' });
  line('EGRESS', `google_gtx translate → HTTP ${g.status} in ${g.ms} ms body=${g.text.replace(/\s+/g, ' ').slice(0, 200)} ${g.error || ''}`);
}

console.log('════ preview diagnostics against ' + BASE + ' ════');
await failingBodies();
await workerDiag();
await directEgress();
console.log('════ diagnostics done (non-gating) ════');
