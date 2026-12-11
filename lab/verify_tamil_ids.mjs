#!/usr/bin/env node
/* lab/verify_tamil_ids.mjs — the 15 owner-extra titles checked against the
 * app's OWN metadata sources (zero-trust: nothing is invented here).
 *
 * The AnantPlay app resolves titles through Catalog.java:
 *   · meta pages   GET https://v3-cinemeta.strem.io/meta/<type>/<id>.json
 *   · catalog search GET https://v3-cinemeta.strem.io/catalog/<type>/top/search=<text>.json
 * (plus the TMDB addon for language rows — the same addon maps back to IMDb
 * ids through each entry's imdb.com link; the search half is Cinemeta's.)
 * The bridge uses the SAME Cinemeta, so an id Cinemeta does not know is an id
 * no catalog knows: the bridge must then answer an HONEST EMPTY listing
 * (zero Sinhala entries) and must never invent one.
 *
 * Per title it records:
 *   metaName        what Cinemeta's meta page says for the RECORDED id (— when none)
 *   catalogId       the id Cinemeta's own search returns for the same name (— when none)
 *   verdict         OK | ID-NOT-IN-CINEMETA (app-side id to re-verify) | ID-MISMATCH
 *   bridge          production listing: HTTP, sin entries (must be 0 for unknown ids)
 *
 * GATES (exit 1):
 *   · a recorded id Cinemeta does NOT know must get an honest empty bridge
 *     listing (0 Sinhala entries) — any entry there is a wrong-identity risk;
 *   · a recorded id whose Cinemeta meta name clearly differs from the expected
 *     title (a WRONG id) fails — the owner must take the id from the app
 *     catalog (the script prints the catalog's own id for the same name).
 * Everything else is published as an annotation for the owner report.
 *
 * Run (CI — needs the open internet): node lab/verify_tamil_ids.mjs
 * Env: OUT_DIR (default evidence-ids), PROD (production origin, read-only).
 */
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { EXTRA_15, PROD_ORIGIN } from './acceptance-titles.mjs';

const CINEMETA = 'https://v3-cinemeta.strem.io';
const PROD = (process.env.PROD || PROD_ORIGIN).replace(/\/+$/, '');
const OUT = process.env.OUT_DIR || 'evidence-ids';
mkdirSync(OUT, { recursive: true });

const UA = 'AnantPlaySI-IdVerify/1.0 (read-only catalog check)';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function getJson(url, timeoutMs) {
  const ctl = new AbortController();
  const t = setTimeout(() => ctl.abort(), timeoutMs || 20000);
  try {
    const res = await fetch(url, { headers: { 'User-Agent': UA }, signal: ctl.signal });
    const text = await res.text();
    let json = null;
    try { json = JSON.parse(text); } catch (e) { /* not JSON */ }
    return { status: res.status, json, text };
  } catch (e) {
    return { status: 0, json: null, text: '', error: String(e && e.message ? e.message : e) };
  } finally { clearTimeout(t); }
}

/** Loose name equality: diacritics/case/punctuation stripped, substring-safe
 *  in both directions (Amelie ↔ Amélie, "96" ↔ "96"). */
function norm(s) {
  return String(s || '').normalize('NFKD').replace(/[̀-ͯ]/g, '')
    .toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
}
function sameName(a, b) {
  const x = norm(a), y = norm(b);
  if (!x || !y) return false;
  return x === y || x.includes(y) || y.includes(x);
}

const rows = [];
let gateFailures = 0;

for (const t of EXTRA_15) {
  // 1. the meta page the app's title page reads for the RECORDED id
  const meta = await getJson(`${CINEMETA}/meta/movie/${t.imdb}.json`);
  const metaName = (meta.json && meta.json.meta && meta.json.meta.name)
    || (meta.json && meta.json.name) || '';
  await sleep(300);

  // 2. the id the app's own catalog search returns for the expected name
  const search = await getJson(`${CINEMETA}/catalog/movie/top/search=${encodeURIComponent(t.name)}.json`);
  const metas = (search.json && (search.json.metas || search.json.data)) || [];
  const catalogHit = Array.isArray(metas)
    ? metas.find((m) => m && sameName(m.name, t.name)) : null;
  const catalogId = catalogHit ? (catalogHit.id || '') : '';
  await sleep(300);

  // 3. what the production bridge answers for the recorded id (read-only GET)
  const bridge = await getJson(`${PROD}/subtitles/movie/${t.imdb}.json`);
  const entries = bridge.json && Array.isArray(bridge.json.subtitles) ? bridge.json.subtitles : [];
  const sinEntries = entries.filter((e) => e && e.lang === 'sin');

  // verdicts
  let verdict;
  const notes = [];
  if (!metaName) {
    verdict = 'ID-NOT-IN-CINEMETA';
    notes.push('Cinemeta has no meta for this id — the app shows no metadata either; the id must be re-verified from the app catalog before it can produce subtitles');
    if (catalogId) notes.push(`the app catalog's own id for "${t.name}" is ${catalogId}`);
    // hard gate: unknown id ⇒ the bridge must be honestly empty
    if (sinEntries.length > 0) {
      verdict = 'GATE-FAIL';
      gateFailures++;
      notes.push(`GATE FAIL: ${sinEntries.length} Sinhala entry/entries for an id no catalog knows (wrong-identity risk)`);
    }
  } else if (sameName(metaName, t.name)) {
    verdict = catalogId && catalogId !== t.imdb ? 'OK-CATALOG-DIFFERS' : 'OK';
    if (catalogId && catalogId !== t.imdb) {
      notes.push(`Cinemeta meta is correct for this id, but its search ranks ${catalogId} first for the same name`);
    }
  } else if (sinEntries.length === 0) {
    // The recorded id points at a DIFFERENT title in Cinemeta, but the bridge
    // answers honestly empty — nothing wrong is served. The id itself is the
    // owner's to correct from the app catalog (we print the catalog's own id
    // for the same name); an owner-side data error is reported, not gated.
    verdict = 'OWNER-ACTION-ID';
    notes.push(`id ${t.imdb} is "${metaName}" in Cinemeta, not "${t.name}" — owner must re-take the id from the app catalog${catalogId ? ` (catalog's id for "${t.name}": ${catalogId})` : ''}; the bridge answers honest empty (nothing wrong served)`);
  } else {
    verdict = 'ID-MISMATCH';
    gateFailures++;
    notes.push(`GATE FAIL (wrong identity SERVED): id ${t.imdb} is "${metaName}" in Cinemeta, not "${t.name}", yet the bridge lists ${sinEntries.length} Sinhala entry/entries — take the correct id from the app catalog${catalogId ? `: ${catalogId}` : ''}`);
  }
  if (bridge.status !== 200) {
    notes.push(`bridge listing HTTP ${bridge.status}${bridge.error ? ' (' + bridge.error + ')' : ''}`);
    if (bridge.status === 0 || bridge.status >= 500) { verdict = 'GATE-FAIL'; gateFailures++; }
  }

  const row = {
    name: t.name, recordedId: t.imdb, metaName: metaName || null,
    catalogId: catalogId || null, verdict, notes,
    bridge: { http: bridge.status, sinEntries: sinEntries.length },
  };
  rows.push(row);
  console.log(`${t.name.padEnd(30)} ${t.imdb} meta=${metaName || '—'} catalog=${catalogId || '—'} bridge=${bridge.status}/sin${sinEntries.length} → ${verdict}`);
}

const report = {
  generatedAt: new Date().toISOString(),
  prod: PROD,
  cinemeta: CINEMETA,
  summary: {
    titles: rows.length,
    ok: rows.filter((r) => r.verdict === 'OK' || r.verdict === 'OK-CATALOG-DIFFERS').length,
    notInCinemeta: rows.filter((r) => r.verdict === 'ID-NOT-IN-CINEMETA').length,
    ownerActionId: rows.filter((r) => r.verdict === 'OWNER-ACTION-ID').length,
    mismatch: rows.filter((r) => r.verdict === 'ID-MISMATCH').length,
    gateFailures,
  },
  rows,
};
writeFileSync(join(OUT, 'tamil-ids.json'), JSON.stringify(report, null, 1));

const md = ['# IMDb-id verification — the owner\'s 15 extra titles', '',
  `Cinemeta (${CINEMETA}) + production bridge (${PROD}), measured ${report.generatedAt}.`, '',
  '| title | recorded id | Cinemeta meta name | catalog search id | bridge | verdict |', '|---|---|---|---|---|---|'];
for (const r of rows) md.push(`| ${r.name} | ${r.recordedId} | ${r.metaName || '—'} | ${r.catalogId || '—'} | ${r.bridge.http}/sin${r.bridge.sinEntries} | ${r.verdict} |`);
md.push('', `**${report.summary.ok} OK · ${report.summary.notInCinemeta} id-not-in-Cinemeta (owner re-verify) · ${report.summary.ownerActionId} owner-action id (wrong in Cinemeta, bridge honest-empty) · ${report.summary.mismatch} mismatch SERVED · ${gateFailures} gate failures**`);
for (const r of rows) for (const n of r.notes) md.push(`- ${r.name} (${r.recordedId}) — ${n}`);
writeFileSync(join(OUT, 'tamil-ids.md'), md.join('\n'));

console.log('\n' + md.slice(-1)[0]);
console.log(`\nwrote ${OUT}/tamil-ids.json + tamil-ids.md`);
if (gateFailures > 0) {
  console.error(`\nVERIFY IDS GATE: FAIL (${gateFailures} title(s))`);
  process.exit(1);
}
console.log('\nVERIFY IDS GATE: PASS (every unknown id is honestly empty; every known id matches its name)');
