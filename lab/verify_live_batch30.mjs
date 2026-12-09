#!/usr/bin/env node
/* lab/verify_live_batch30.mjs — the LIVE BEFORE half of the acceptance evidence.
 *
 * Runs the LOCKED 30-title list (lab/acceptance-titles.mjs) against the LIVE
 * production bridge over the real internet, READ-ONLY:
 *   GET <PROD>/manifest.json
 *   GET <PROD>/subtitles/<type>/<idSeg>.json      (the exact URL Stremio/AnantPlay requests)
 *   GET <first sin entry url>                     (the file the player would auto-pick)
 *   GET the next entries only while the player's retry budget lasts
 *
 * It never POSTs, never sets a header besides User-Agent, never deploys and
 * never writes to the bridge. The only output is evidence JSON/MD.
 *
 * WHY it lives in CI and not in the dev sandbox: the sandbox's network allowlist
 * reaches github.com/npm/PyPI only; the GitHub runner has the open internet and
 * therefore CAN judge production honestly.
 *
 * Usage:
 *   LIVE_ORIGIN=https://<worker> node lab/verify_live_batch30.mjs
 *   # optional narrow re-run: BATCH_ONLY=tt0111161,tt0903747:1:2
 * Env:
 *   LIVE_ORIGIN  (default: the production bridge)
 *   OUT_DIR      (default: evidence-live)
 *   BATCH_POLL_MS  pause between the initial listing fetch and re-fetch (default 15000)
 *
 * Exit code is ALWAYS 0 when the evidence files were written — the BEFORE run is
 * a measurement of production, not a gate. The AFTER run is the gate.
 */
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { ACCEPT_ALL, PROD_ORIGIN, MIN_REAL_CUES } from './acceptance-titles.mjs';

const ORIGIN = (process.env.LIVE_ORIGIN || PROD_ORIGIN).replace(/\/+$/, '');
const OUT = process.env.OUT_DIR || 'evidence-live';
const POLL_MS = Math.max(0, Number(process.env.BATCH_POLL_MS || 15000));
mkdirSync(OUT, { recursive: true });

const UA = 'AnantPlaySI-AcceptanceLab/1.0 (+read-only acceptance measurement)';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function getText(url, timeoutMs) {
  const ctl = new AbortController();
  const t = setTimeout(() => ctl.abort(), timeoutMs || 30000);
  const started = Date.now();
  try {
    const res = await fetch(url, { headers: { 'User-Agent': UA }, redirect: 'follow', signal: ctl.signal });
    const body = await res.text();
    return { status: res.status, body, ms: Date.now() - started, retryAfter: res.headers.get('retry-after') };
  } catch (e) {
    return { status: 0, body: '', ms: Date.now() - started, error: String(e && e.message ? e.message : e) };
  } finally { clearTimeout(t); }
}
const cueCount = (text) => (String(text).match(/-->|^\d+\s*$/gm) || []).length && (String(text).match(/-->/g) || []).length;
const isSinhala = (text) => /[\u0D80-\u0DFF]/.test(String(text));
const looksLikeSrt = (text) => /-->\s*\d{2}:\d{2}:\d{2}[,.]\d{3}/.test(String(text));

/** Parse the listing body defensively: v5 may answer JSON or an error object. */
function entriesOf(body) {
  try {
    const j = JSON.parse(body);
    if (Array.isArray(j.subtitles)) return j.subtitles;
    return [];
  } catch (e) { return []; }
}

const results = [];
let manifest = null;

async function probe(title) {
  const row = {
    name: title.name, ident: title.idSeg, type: title.type, anime: !!title.anime,
    listingStatus: null, listingVersion: null, sinCount: 0, entries: [], downloads: [],
    firstHttp: null, firstCues: 0, firstSinhala: false, anyOk: false,
    wrongEpisode: [], duplicateReleases: [], notes: [],
  };
  const url = `${ORIGIN}/subtitles/${title.type}/${title.idSeg}.json`;
  const l1 = await getText(url);
  row.listingStatus = l1.status;
  if (l1.status !== 200) { row.notes.push('listing HTTP ' + l1.status + (l1.error ? ' ' + l1.error : '')); results.push(row); return row; }
  let entries = entriesOf(l1.body);
  if (!entries.length && POLL_MS) {
    await sleep(POLL_MS);
    const l2 = await getText(url);
    if (l2.status === 200) { row.notes.push('listed empty, re-fetched after ' + Math.round(POLL_MS / 1000) + 's'); entries = entriesOf(l2.body); }
  }
  try { row.listingVersion = JSON.parse(l1.body).version || null; } catch (e) { /* not JSON */ }
  const sin = entries.filter((e) => e && e.lang === 'sin');
  row.sinCount = sin.length;
  row.entries = sin.map((e) => ({ fileName: e.subtitleFileName || '', url: e.url || '' }));
  // duplicate release names (case-insensitive)
  const seen = new Map();
  for (const e of row.entries) {
    const k = String(e.fileName).toLowerCase().replace(/\.(srt|ssa|ass|vtt)$/i, '').replace(/[^a-z0-9]+/g, '');
    if (k && seen.has(k)) row.duplicateReleases.push(e.fileName);
    seen.set(k, true);
  }
  // wrong-episode file names inside a series listing
  if (title.type === 'series') {
    for (const e of row.entries) {
      const m = /s0*(\d+)[ ._-]*e0*(\d+)/i.exec(e.fileName);
      if (m && (Number(m[1]) !== title.season || Number(m[2]) !== title.episode)) {
        row.wrongEpisode.push(e.fileName);
      }
    }
  }
  // download the first entry (what the player auto-picks), bounded by the player budget
  if (row.entries.length) {
    const first = row.entries[0];
    let d = await getText(first.url);
    let polls = 0;
    const windows = [0, 10000, 25000];
    while (d.status === 202 && polls < windows.length) {
      await sleep(windows[polls] || 1000);
      polls++;
      d = await getText(first.url);
    }
    row.downloads.push({ fileName: first.fileName, http: d.status, cues: cueCount(d.body), sinhala: isSinhala(d.body), srt: looksLikeSrt(d.body), polls });
    row.firstHttp = d.status;
    row.firstCues = cueCount(d.body);
    row.firstSinhala = isSinhala(d.body) && looksLikeSrt(d.body);
  }
  // the rest of the entries: does ANY work (the owner's 14/30-style metric)?
  for (const e of row.entries.slice(1, 5)) {
    let d = await getText(e.url);
    let polls = 0;
    while (d.status === 202 && polls < 2) { await sleep(10000); polls++; d = await getText(e.url); }
    row.downloads.push({ fileName: e.fileName, http: d.status, cues: cueCount(d.body), sinhala: isSinhala(d.body), srt: looksLikeSrt(d.body), polls });
  }
  row.anyOk = row.downloads.some((d) => d.http === 200 && d.srt && d.cues >= MIN_REAL_CUES);
  results.push(row);
  console.log(`${row.name.padEnd(46)} listing=${row.listingStatus} sin=${row.sinCount} first=${row.firstHttp} anyOk=${row.anyOk}`);
  return row;
}

async function main() {
  console.log('════ LIVE BEFORE — the locked 30-title list against ' + ORIGIN + ' ════');
  const m = await getText(ORIGIN + '/manifest.json');
  if (m.status === 200) {
    try { manifest = JSON.parse(m.body); } catch (e) { manifest = { _raw: m.body.slice(0, 200) }; }
  }
  const h = await getText(ORIGIN + '/health');
  let health = null; try { health = JSON.parse(h.body); } catch (e) { health = { status: h.status }; }
  console.log('manifest version:', manifest && manifest.version, '| health:', health && health.version, health && health.status);

  const only = (process.env.BATCH_ONLY || '').split(',').map((s) => s.trim()).filter(Boolean);
  const list = only.length ? ACCEPT_ALL.filter((t) => only.includes(t.imdb) || only.includes(t.idSeg)) : ACCEPT_ALL;
  for (const t of list) await probe(t);

  const firstOk = results.filter((r) => r.firstHttp === 200 && r.firstSinhala && r.firstCues >= MIN_REAL_CUES);
  const anyOk = results.filter((r) => r.anyOk);
  const noneOk = results.filter((r) => !r.anyOk);
  const report = {
    generatedAt: new Date().toISOString(),
    origin: ORIGIN,
    manifestVersion: manifest && manifest.version,
    healthVersion: health && health.version,
    summary: {
      titles: results.length,
      firstSinhalaEntryOk: `${firstOk.length}/${results.length}`,
      anyEntryOk: `${anyOk.length}/${results.length}`,
      noneOk: `${noneOk.length}/${results.length}`,
      firstEntryProblem5xx: results.filter((r) => r.firstHttp >= 500).length,
      firstEntry202: results.filter((r) => r.firstHttp === 202).length,
      titlesWithWrongEpisodeFiles: results.filter((r) => r.wrongEpisode.length).map((r) => r.name),
      titlesWithDuplicates: results.filter((r) => r.duplicateReleases.length).map((r) => r.name),
    },
    results,
  };
  writeFileSync(join(OUT, 'live30.json'), JSON.stringify(report, null, 1));
  const md = [];
  md.push('# LIVE BEFORE — the locked 30 titles against production ' + ORIGIN);
  md.push('');
  md.push(`manifest version **${report.manifestVersion}** · health **${report.healthVersion}** · measured ${report.generatedAt} (read-only GETs).`);
  md.push('');
  md.push('| # | title | listing | sin entries | 1st entry | 1st HTTP | 1st cues | 1st Sinhala | any OK |');
  md.push('|---|---|---|---|---|---|---|---|---|');
  results.forEach((r, i) => {
    md.push(`| ${i + 1} | ${r.name} | ${r.listingStatus} | ${r.sinCount} | ${(r.downloads[0] && r.downloads[0].fileName || '—').slice(0, 40)} | ${r.firstHttp ?? '—'} | ${r.firstCues} | ${r.firstSinhala ? 'yes' : 'no'} | ${r.anyOk ? 'yes' : 'no'} |`);
  });
  md.push('');
  md.push(`**first Sinhala entry OK: ${firstOk.length}/${results.length} · any OK: ${anyOk.length}/${results.length} · none working: ${noneOk.length}/${results.length}**`);
  md.push('');
  const bad = results.filter((r) => r.wrongEpisode.length);
  md.push('wrong-episode files: ' + (bad.length ? bad.map((r) => r.name + ' [' + r.wrongEpisode.join('; ') + ']').join(' · ') : 'none observed'));
  const dup = results.filter((r) => r.duplicateReleases.length);
  md.push('');
  md.push('duplicate releases: ' + (dup.length ? dup.map((r) => r.name).join(' · ') : 'none observed'));
  writeFileSync(join(OUT, 'live30.md'), md.join('\n'));
  console.log('\n' + md.slice(md.length - 6).join('\n'));
  console.log(`\nwrote ${OUT}/live30.json + live30.md`);
}

main().catch((e) => { console.error('LIVE BATCH CRASHED:', e); process.exit(0); });
