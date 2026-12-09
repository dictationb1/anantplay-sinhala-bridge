/* AnantPlay Sinhala Subtitle Bridge v5.3 — validate.js
 *
 * THE HUMAN-ROW DOWNLOAD VALIDATION LAYER (Owner Fix 1 + Fix 8).
 *
 * The v5.2.1 listing ranked human rows by source-reported metadata only, so a
 * first entry whose download was broken could sit at the top of the Sinhala
 * group and AnantPlay's auto-pick (found.get(0)) failed while a WORKING file
 * was listed right below it. LIVE-PROVEN 2026-12-09:
 *   · tt0111161 (Shawshank): the FIRST Sinhala entry (a dl.opensubtitles.org
 *     link) answered 502 "upstream 401" while the second (TheSubtitleDB)
 *     downloaded fine — the player showed "subtitles failed";
 *   · tt0903747:1:1 (Breaking Bad S01E01): ALL THREE human Sinhala entries 502'd
 *     (one a mislabeled Romanian file labeled "sin" upstream);
 *   · 14/30 titles in the 30-title batch had NO working Sinhala entry at all.
 *
 * The v5.3 rules:
 *   · VALIDATED-OK rows rank FIRST — a row is 'ok' only after the bridge has
 *     actually downloaded it, parsed ≥ MIN_CUES cues and verified the claimed
 *     language's script;
 *   · the validated body is PRE-PUBLISHED under the exact human token the
 *     listing hands out, so the player's download is an instant cache hit;
 *   · VALIDATED-BAD rows are dropped from every later listing (self-healing:
 *     the poison also lands here when a real download fails at /sub/ time);
 *   · PENDING rows stay listed (ranked after 'ok' rows) so a first view is
 *     never empty while validation runs in the background — with the
 *     AnantPlay v5.3 fallback patch, even a pending row that fails at play
 *     time falls through to the next entry instead of failing the video.
 *
 * Storage: subval:<sha256(url|s|e)> in SUBS_KV when bound (24 h ok / 2 h bad),
 * the per-isolate Map otherwise. Zero Node-only APIs.
 */

import { sha256Hex, fetchUpstreamSub, publishSrt, parseSrtCues } from './lib.js';
import { v5HumanToken } from './pipeline.js';
import { isKnownLang, scriptReOf, langOf } from './languages.js';
import { recordEvent, scrubSecrets } from './ring.js';

/** fleet rows carry OpenSubtitles osCodes ('sin'); the registry speaks 'si'. */
const OS_TO_CODE = { sin: 'si', tam: 'ta', eng: 'en', hin: 'hi', spa: 'es', fre: 'fr', kor: 'ko', jpn: 'ja' };
function codeOfLang(raw) {
  const r = String(raw || '').toLowerCase();
  return OS_TO_CODE[r] || (isKnownLang(r) ? r : null);
}

/** how many top rows per language are validated (matches the listing's 3-per-lang slice) */
const VALIDATE_TOP = 3;
const SUBVAL_TTL_OK_S = 24 * 3600;   // a proven download stays proven for a day
const SUBVAL_TTL_BAD_S = 2 * 3600;   // a broken one may heal — reprobe after 2 h
const MIN_CUES = 8;                   // below this the file is not a real track (pipeline parity)

function valStore() {
  const k = '__anantplay_si_subval';
  if (!globalThis[k]) globalThis[k] = new Map();
  return globalThis[k];
}

async function subvalKey(url, season, episode) {
  const h = await sha256Hex('subval|' + String(url) + '|' + (Number(season) || 0) + '|' + (Number(episode) || 0));
  return 'subval:' + h.slice(0, 24);
}

/** the cached verdict for one human row: {state:'ok',cues,at} | {state:'bad',reason,at} | null */
async function getSubval(env, key) {
  let raw = null;
  try {
    if (env && env.SUBS_KV) raw = await env.SUBS_KV.get(key);
    else raw = valStore().get(key) || null;
  } catch (e) { raw = null; }
  if (!raw) return null;
  try {
    const j = JSON.parse(raw);
    if (j && (j.state === 'ok' || j.state === 'bad') && j.at) return j;
  } catch (e) { /* corrupt — reprobe */ }
  return null;
}

async function putSubval(env, key, val, ttlSeconds) {
  const body = JSON.stringify({ ...val, at: Date.now() });
  try {
    if (env && env.SUBS_KV) await env.SUBS_KV.put(key, body, ttlSeconds ? { expirationTtl: ttlSeconds } : undefined);
    else valStore().set(key, body);
  } catch (e) { /* cache is best-effort */ }
}

/** The script check the /sub/ human path applies — a file that does not carry
 *  its claimed language's script is mislabeled upstream and must never be
 *  listed as a working entry (live-proven: TSDB's "sin" file for Breaking Bad
 *  S01E01 was Romanian). ≥60% of meaningful lines must carry the script. */
export function carriesScriptOfLang(text, lang) {
  const scriptRe = scriptReOf(lang);
  if (!scriptRe) return true;   // unknown script — nothing to verify against
  let meaningful = 0, ok = 0;
  for (const c of parseSrtCues(text)) {
    for (const ln of c.lines) {
      const s = String(ln).replace(/[-–#\s.,!?'"…:;]/g, '');
      if (s.length >= 2) { meaningful++; if (scriptRe.test(ln)) ok++; }
    }
  }
  return meaningful === 0 || ok / meaningful >= 0.6;
}

/**
 * Validate ONE human row by really downloading it. On success the body is
 * PRE-PUBLISHED under the exact token the listing hands out (the /sub/ route
 * serves that token from KV instantly). Returns the verdict record.
 */
async function validateRow(env, row, season, episode, opts) {
  const o = opts || {};
  const langCode = codeOfLang(row.lang);   // 'sin' (osCode) → 'si' (registry code)
  try {
    // v5.2.1 (Muse G) parity: the Subsource credential (viewer's own key) rides
    // the OUTGOING request only, and only for subsource.net rows — exactly the
    // rule the /sub/ human path applies.
    let authParams;
    if (o.subsourceKey) {
      try {
        const host = new URL(String(row.url)).hostname;
        if (/(^|\.)subsource\.net$/.test(host)) authParams = { api_key: String(o.subsourceKey) };
      } catch (e) { /* not a URL — fetchUpstreamSub rejects it */ }
    }
    const text = await fetchUpstreamSub(row.url, {
      extraHosts: o.extraHosts || [],
      season: Number(season) || 0, episode: Number(episode) || 0,
      authParams,
    });
    const cues = parseSrtCues(text);
    if (cues.length < MIN_CUES) {
      return { state: 'bad', reason: 'stub file (' + cues.length + ' cues)', cues: cues.length };
    }
    if (langCode && !carriesScriptOfLang(text, langCode)) {
      return { state: 'bad', reason: 'file labeled ' + row.lang + ' does not carry its language script (mislabeled upstream)', cues: cues.length };
    }
    // prefetch: publish under the exact listing token — the player's download
    // of this row becomes an instant KV cache hit
    try {
      const token = v5HumanToken(row.url, row.lang, row.release, season, episode);
      await publishSrt(env, text, { token, permanent: true });
    } catch (e) { /* prefetch is best-effort — the verdict stands */ }
    return { state: 'ok', cues: cues.length, provider: row.provider };
  } catch (e) {
    const reason = scrubSecrets(String(e && e.message ? e.message : e)).slice(0, 160);
    return { state: 'bad', reason: 'download failed: ' + reason };
  }
}

/**
 * The background pass a listing kicks (ctx.waitUntil): validate every not-yet-
 * verified top row of the wanted languages. Guarded by the caller (the
 * 'validate' cost bucket) — a token farm must not be able to make the listing
 * an unlimited download proxy.
 */
export async function kickValidation(env, rows, q) {
  const o = q || {};
  const langs = Array.isArray(o.langs) ? o.langs : ['sin'];
  const season = Number(o.season) || 0;
  const episode = Number(o.episode) || 0;
  const out = [];
  for (const os of langs) {
    const top = (rows[os] || []).slice(0, VALIDATE_TOP);
    for (const row of top) {
      if (!row || !row.url) continue;
      const key = await subvalKey(row.url, season, episode);
      const verdict = await getSubval(env, key);
      if (verdict) { out.push({ os, provider: row.provider, release: row.release, ...verdict }); continue; }
      const v = await validateRow(env, row, season, episode, o);
      await putSubval(env, key, v, v.state === 'ok' ? SUBVAL_TTL_OK_S : SUBVAL_TTL_BAD_S);
      recordEvent('validate', row.provider || 'row', v.state, null, 0,
        String(row.release || row.url || '').slice(0, 60) + ' — ' + (v.state === 'ok' ? (v.cues + ' cues') : v.reason));
      out.push({ os, provider: row.provider, release: row.release, ...v });
    }
  }
  return out;
}

/**
 * The LISTING-side filter + rank: rows keep their tier order but
 *   validated-ok rows first → pending rows → validated-bad rows DROPPED.
 * Returns the filtered arrays keyed by osCode (a NEW object; the fleet rows
 * themselves are never mutated with verdict state so the hum: cache stays
 * provider-shaped).
 */
export async function rankValidated(env, rows, q) {
  const o = q || {};
  const season = Number(o.season) || 0;
  const episode = Number(o.episode) || 0;
  const out = {};
  for (const os of Object.keys(rows)) {
    const list = [];
    const pending = [];
    for (const row of rows[os] || []) {
      if (!row || !row.url) continue;
      const key = await subvalKey(row.url, season, episode);
      const verdict = await getSubval(env, key);
      if (!verdict) { pending.push(row); continue; }
      if (verdict.state === 'bad') continue;      // proven broken — never listed
      list.push({ ...row, validated: true, validatedCues: verdict.cues || 0 });
    }
    out[os] = list.concat(pending);
  }
  return out;
}

/** Poison one row's verdict from a REAL download failure at /sub/ time — the
 *  next listing drops it (self-healing; live-proven need: the v5.2.1 listing
 *  kept serving a 401-ing first entry for 6 h inside the hum: cache). */
export async function poisonSubval(env, url, season, episode, reason) {
  try {
    const key = await subvalKey(url, season, episode);
    await putSubval(env, key, { state: 'bad', reason: scrubSecrets(String(reason || 'download failed')).slice(0, 160) }, SUBVAL_TTL_BAD_S);
    recordEvent('validate', 'human-token', 'bad', null, 0, 'player download failed — row poisoned out of the next listing: ' + scrubSecrets(String(reason || '')).slice(0, 100));
  } catch (e) { /* best-effort */ }
}

/** The validation states for the troubleshoot log (never secret material). */
export async function subvalStates(env, rows, q) {
  const o = q || {};
  const season = Number(o.season) || 0;
  const episode = Number(o.episode) || 0;
  const out = [];
  for (const os of Object.keys(rows)) {
    for (const row of (rows[os] || []).slice(0, VALIDATE_TOP)) {
      if (!row || !row.url) continue;
      const key = await subvalKey(row.url, season, episode);
      const v = await getSubval(env, key);
      out.push({
        lang: os, provider: row.provider, release: String(row.release || '').slice(0, 60),
        episodeGate: row.episodeGate || null,
        validation: v ? { state: v.state, cues: v.cues || 0, reason: v.reason || null } : { state: 'pending' },
      });
    }
  }
  return out;
}

export { VALIDATE_TOP, subvalKey };
