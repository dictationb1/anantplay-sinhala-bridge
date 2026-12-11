/* AnantPlay Sinhala Subtitle Bridge — shared library (v3).
 *
 * Everything the routes and the subtitle pipeline share: limits, the SSRF-safe fetch
 * wrapper, SRT/ZIP/GZ parsing, the KV/Cache storage layer and the upstream providers
 * (OpenSubtitles legacy REST, SubDL, piratelk hint). Extracted from index.js so the
 * pipeline (pipeline.js) and the router (index.js) never import each other.
 *
 * Zero Node-only APIs: this file also runs inside workerd.
 */

// identity.js is dependency-free (zero imports) — safe to share without cycles
import { looksForcedOrHi } from './identity.js';

// ─────────────────────────────────────────────────────────────────────────────
// limits + security policy
// ─────────────────────────────────────────────────────────────────────────────

const TOKEN_LEN = 16; // hex chars of the SHA-256 used as the token
const TTL_SECONDS = 24 * 3600; // 24h KV TTL for ad-hoc publishes
const MAX_UPSTREAM_BYTES = 5 * 1024 * 1024; // 5 MiB compressed download cap
const MAX_UNCOMPRESSED_BYTES = 5 * 1024 * 1024; // 5 MiB gunzip/unzip cap (zip-bomb guard)
const MAX_PUBLISH_BYTES = 2 * 1024 * 1024; // 2 MiB finished .srt cap
const MAX_B64_CHARS = Math.ceil((MAX_PUBLISH_BYTES * 4) / 3) + 1024;
const MAX_REDIRECTS = 3;
const UPSTREAM_TIMEOUT_MS = 15000;
const CACHE_STORE_ORIGIN = 'https://si-bridge-substore.invalid';

/** Subtitle providers the bridge is allowed to download from. Subdomains match too.
 * v5: the unified Sri Lankan human-source fleet + the global providers official
 * AnantPlay v2.27.1 itself searches (SubOs.java: opensubtitles, TheSubtitleDB,
 * SubDL, Subsource) + the Stremio OpenSubtitles addon CDN. */
const DEFAULT_ALLOWED_HOSTS = [
  'opensubtitles.org',
  'opensubtitles.com',
  'strem.io',   // the Stremio OpenSubtitles addon + its subs*.strem.io download CDN
  'subdl.com',
  'subdl.org',
  'piratelk.com',
  // v5 unified sources
  'zoom.lk',
  'baiscope.lk',
  'subz.lk',
  'thesubtitledb.org',
  'subsource.net',
  // v5.1 LIVE-PROVEN download redirect targets (2026-11-30 curl -iL probes,
  // Phase 1): api.thesubtitledb.org/get/<id> answers 302 → files.thesubtitledb.org
  // (the real subtitle CDN), OpenSubtitles legacy SubDownloadLinks live on
  // dl.opensubtitles.org (.gz), SubDL zips on dl.subdl.com. All already matched
  // by the parent-domain suffix rule above — listed EXPLICITLY so a future
  // tightenning of that rule can never silently re-break the downloads.
  'files.thesubtitledb.org',
  'dl.opensubtitles.org',
  'dl.subdl.com',
];

/** v5: every human-source search leg is bounded (the whole listing must answer
 * well inside the addon poll budget; Promise.allSettled gathers them).
 * v5.1: tightened 4000 → 2500 ms — a live-probed slow Lankan site (piratelk
 * answered 3.15 s) must never add seconds to every listing; anything slower
 * trips the per-source circuit breaker instead of stalling the fleet. */
const SOURCE_TIMEOUT_MS = 2500;

/** A browser-style UA for the HTML sources (piratelk/zoom.lk/baiscope/subz.lk
 * WordPress front-ends reject non-browser agents far more often than APIs). */
const BROWSER_UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';

const TOKEN_RE = /^[0-9a-f]{16}$/;
/** v5 self-describing download tokens: `v5` + base64url(JSON) — the URL stays
 * stable before ANY job exists, so a listing is cacheable while the download
 * lazily starts the exact job it names. Mirrors srilanka-sinhala-subs-addon's
 * stateless token design (payload is attacker-writable → every fetch is
 * re-validated against the allowlist; nothing is trusted from the token). */
const V5_TOKEN_PREFIX = 'v5';
const V5_TOKEN_RE = /^v5[A-Za-z0-9_-]{8,700}$/;

/** robots.txt-lite: once per isolate per host, `Disallow: /` for `User-agent: *`
 * keeps the bridge out of any site that asks (the v4.1 piratelk rule, generalized). */
const robotsCache = new Map();
async function robotsDisallowsAll(url, fetchImpl) {
  let u;
  try { u = new URL(String(url || '')); } catch (e) { return true; }
  if (u.protocol !== 'https:') return true;
  if (robotsCache.has(u.hostname)) return robotsCache.get(u.hostname);
  let disallow = false;
  try {
    const f = fetchImpl || fetch;
    noteFetchBudget();
    const res = await f(u.origin + '/robots.txt', {
      headers: { 'User-Agent': BROWSER_UA },
      redirect: 'manual',
      signal: typeof AbortSignal !== 'undefined' && AbortSignal.timeout ? AbortSignal.timeout(SOURCE_TIMEOUT_MS) : undefined,
    });
    if (res.ok) {
      const txt = await res.text();
      // a `User-agent: *` section whose `Disallow: /` line appears before the next User-agent line
      let star = false;
      for (const raw of txt.split(/\r?\n/)) {
        const line = raw.replace(/#.*$/, '').trim();
        if (/^user-agent\s*:/i.test(line)) { star = /\*\s*$/i.test(line.split(':')[1] || ''); continue; }
        if (star && /^disallow\s*:\s*\/\s*$/i.test(line)) { disallow = true; break; }
      }
    }
  } catch (e) { /* unreachable robots.txt is NOT a disallow */ }
  robotsCache.set(u.hostname, disallow);
  return disallow;
}

// ─────────────────────────────────────────────────────────────────────────────
// v5.1 language normalization (LIVE-PROVEN upstream spellings, Phase 1)
// ─────────────────────────────────────────────────────────────────────────────

/** OpenSubtitles ISO-639-2B → our osCode, for the spellings the upstreams
 * actually print. Sources observed live (2026-11-30):
 *   · Stremio OS addon `lang`: 2B codes — ger, ell, fin, hrv, fre, ita, pob,
 *     rus, spa, swe, dan, por, cze, nld, per, pol, ron, srp, tur, ara, ind, hun …
 *   · full English names appear on SubDL (`"english"`, `"sinhala"`, …).
 * Anything unmappable returns '' — NEVER a guessed default. */
const OS_2B_ALIASES = {
  ger: 'ger', deu: 'ger', fre: 'fre', fra: 'fre', dut: 'dut', nld: 'dut',
  chi: 'chi', zho: 'chi', cze: 'cze', ces: 'cze', rum: 'rum', ron: 'rum',
  per: 'per', fas: 'per', slo: 'slo', slk: 'slo', may: 'may', msa: 'may',
  scc: 'scc', srp: 'scc', alb: 'alb', sqi: 'alb', arm: 'arm', hye: 'arm',
  baq: 'baq', eus: 'baq', bur: 'bur', mya: 'bur', geo: 'geo', kat: 'geo',
  ice: 'ice', isl: 'ice', mac: 'mac', mkd: 'mac', wel: 'wel', cym: 'wel',
  gre: 'gre', ell: 'gre', pob: 'pob', ptb: 'pob', por: 'por', spa: 'spa',
  ita: 'ita', rus: 'rus', swe: 'swe', dan: 'dan', fin: 'fin', hrv: 'hrv',
  tur: 'tur', hun: 'hun', pol: 'pol', nld_nl: 'dut', ara: 'ara', ind: 'ind',
  jpn: 'jpn', kor: 'kor', hin: 'hin', tam: 'tam', sin: 'sin', eng: 'eng',
  tha: 'tha', vie: 'vie', ukr: 'ukr', heb: 'heb', ben: 'ben', mal: 'mal',
};

/** Full English language names (SubDL / Subsource spellings) → osCode. */
const LANG_NAME_ALIASES = {
  english: 'eng', sinhala: 'sin', sinhalese: 'sin', tamil: 'tam', hindi: 'hin',
  spanish: 'spa', french: 'fre', german: 'ger', italian: 'ita', russian: 'rus',
  portuguese: 'por', brazilian: 'pob', dutch: 'dut', greek: 'gre', swedish: 'swe',
  danish: 'dan', finnish: 'fin', norwegian: 'nor', croatian: 'hrv', serbian: 'scc',
  czech: 'cze', polish: 'pol', turkish: 'tur', hungarian: 'hun', hebrew: 'heb',
  arabic: 'ara', persian: 'per', farsi: 'per', urdu: 'urd', bengali: 'ben',
  malayalam: 'mal', burmese: 'bur', georgian: 'geo', armenian: 'arm',
  basque: 'baq', albanian: 'alb', macedonian: 'mac', welsh: 'wel', icelandic: 'ice',
  indonesian: 'ind', malay: 'may', thai: 'tha', vietnamese: 'vie', ukrainian: 'ukr',
  japanese: 'jpn', korean: 'kor', chinese: 'chi', mandarin: 'chi', romanian: 'rum',
  bulgarian: 'bul', slovak: 'slo', esperanto: 'epo', mongolian: 'mon',
};

/** ISO-639-1 two-letter → our osCode. */
const ISO1_ALIASES = {
  en: 'eng', si: 'sin', ta: 'tam', hi: 'hin', es: 'spa', fr: 'fre', de: 'ger',
  it: 'ita', ru: 'rus', pt: 'por', nl: 'dut', el: 'gre', sv: 'swe', da: 'dan',
  fi: 'fin', no: 'nor', hr: 'hrv', sr: 'scc', cs: 'cze', pl: 'pol', tr: 'tur',
  hu: 'hun', he: 'heb', ar: 'ara', fa: 'per', ur: 'urd', bn: 'ben', ml: 'mal',
  my: 'bur', ka: 'geo', hy: 'arm', eu: 'baq', sq: 'alb', mk: 'mac', cy: 'wel',
  is: 'ice', id: 'ind', ms: 'may', th: 'tha', vi: 'vie', uk: 'ukr', ja: 'jpn',
  ko: 'kor', zh: 'chi', ro: 'rum', bg: 'bul', sk: 'slo', eo: 'epo', mn: 'mon',
};

/** Normalize ANY upstream language spelling to our OpenSubtitles osCode:
 * ISO-639-1 ("en"), ISO-639-2B/2T ("eng"/"ger"/"deu"), full English names
 * ("english"), case-insensitive. Returns '' when unmappable — the caller then
 * treats the hit as un-bucketable (NEVER as a guessed language). */
function normalizeAnyLang(raw) {
  const s = String(raw == null ? '' : raw).trim().toLowerCase();
  if (!s) return '';
  if (LANG_NAME_ALIASES[s]) return LANG_NAME_ALIASES[s];
  if (OS_2B_ALIASES[s]) return OS_2B_ALIASES[s];
  if (ISO1_ALIASES[s]) return ISO1_ALIASES[s];
  // e.g. "EN"-tagged rows or "en-US" → try the primary subtag
  const primary = s.split(/[-_]/)[0];
  if (primary && primary !== s) return normalizeAnyLang(primary);
  return '';
}

/** v5.1 SubDL language normalizer (the sources.js:411 / lib.js:704 "english →
 * sin" poisoning fix, Phase 1). The real SubDL API answers with FULL names
 * ("english", "sinhala", …) or 2-letter/uppercase codes ("EN", "SI", "TA").
 * `requestedCode` is the osCode the caller ASKED SubDL for — the ONLY honest
 * fallback. An unknown spelling is returned as '' so it can never be mislabeled
 * 'sin'. */
function normalizeSubdlLang(raw, requestedCode) {
  const n = normalizeAnyLang(raw);
  if (n) return n;
  const req = String(requestedCode || '').toLowerCase();
  return /^[a-z]{3}$/.test(req) ? req : '';
}

// ─────────────────────────────────────────────────────────────────────────────
// v5.1 subrequest budget accounting
// ─────────────────────────────────────────────────────────────────────────────

/** Cloudflare allows 50 subrequests per invocation (free tier). Every outbound
 * fetch() the bridge issues is counted here so /api/diag can report the REAL
 * number and the pivot engine can stay provably ≤ 25 on a cold full-movie
 * translation. Isolate-scoped (exactly the scope the cap applies to). */
const budget = { n: 0 };
function noteFetchBudget() { budget.n++; }
function budgetSnapshot() { return { used: budget.n, cap: 50, target: 25 }; }
function resetBudgetForTest() { budget.n = 0; }

// ─────────────────────────────────────────────────────────────────────────────
// shared helpers (exported for tests via `export`)
// ─────────────────────────────────────────────────────────────────────────────

function hexOf(bytes) {
  let out = '';
  for (let i = 0; i < bytes.length; i++) out += ('0' + bytes[i].toString(16)).slice(-2);
  return out;
}

async function sha256Hex(data) {
  const d = typeof data === 'string' ? new TextEncoder().encode(data) : new Uint8Array(data);
  const h = await crypto.subtle.digest('SHA-256', d);
  return hexOf(new Uint8Array(h));
}

/** Test hook: clear the isolate-global robots.txt cache (hermetic suites). */
function resetRobotsCacheForTest() {
  robotsCache.clear();
}

/** True when bytes start with the gzip magic 1f 8b. */
function isGzip(bytes) {
  return bytes.length > 1 && bytes[0] === 0x1f && bytes[1] === 0x8b;
}

/** True when bytes start with the ZIP magic PK\x03\x04. */
function isZip(bytes) {
  return bytes.length > 3 && bytes[0] === 0x50 && bytes[1] === 0x4b && bytes[2] === 0x03 && bytes[3] === 0x04;
}

/** Parse a ZIP's central directory WITHOUT inflating entries (works on plain Uint8Array).
 * Returns [{name, method, csize, usize, localHeaderOffset}] — the reader only needs names
 * + sizes to pick the best entry; the actual inflate happens in inflateEntry(). */
function zipEntries(bytes) {
  const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const findEOCD = () => {
    const start = Math.max(0, bytes.length - 65557);
    for (let i = bytes.length - 22; i >= start; i--) {
      if (bytes[i] === 0x50 && bytes[i + 1] === 0x4b && bytes[i + 2] === 0x05 && bytes[i + 3] === 0x06) {
        return i;
      }
    }
    return -1;
  };
  const eocd = findEOCD();
  if (eocd < 0) return [];
  const count = dv.getUint16(eocd + 8, true); // EOCD+8: total entries on this disk
  let off = dv.getUint32(eocd + 16, true);
  const out = [];
  for (let n = 0; n < count && n < 4096; n++) {
    if (off + 46 > bytes.length) break;
    if (dv.getUint32(off, true) !== 0x02014b50) break; // central file header signature
    const method = dv.getUint16(off + 10, true);
    const csize = dv.getUint32(off + 20, true);
    const usize = dv.getUint32(off + 24, true);
    const nameLen = dv.getUint16(off + 28, true);
    const extraLen = dv.getUint16(off + 30, true);
    const commentLen = dv.getUint16(off + 32, true);
    const lho = dv.getUint32(off + 42, true);
    const name = new TextDecoder().decode(bytes.subarray(off + 46, off + 46 + nameLen));
    out.push({ name, method, csize, usize, localHeaderOffset: lho });
    off += 46 + nameLen + extraLen + commentLen;
  }
  return out;
}

/** Is this ZIP entry a candidate subtitle we accept? (.srt/.vtt, not __MACOSX/, no ..) */
function isSubtitleEntry(name) {
  const n = String(name || '').toLowerCase();
  if (!n) return false;
  if (n.indexOf('__macosx/') === 0 || n.indexOf('__macosx\\') === 0) return false;
  // reject absolute paths and Windows drive letters as well as `..` traversal
  if (n.startsWith('/') || n.startsWith('\\') || /^[a-z]:[\\/]/.test(n)) return false;
  if (n.split('/').some((p) => p === '..') || n.split('\\').some((p) => p === '..')) return false;
  return /\.srt$/.test(n) || /\.vtt$/.test(n);
}

/** Rank: prefer .srt in the archive root, then nested; then .vtt. Sinhala-named
 *  files rank higher. v5.2.1: forced/HI/SDH tracks sink — they are dialogue-
 *  partial and must never beat a full track (or win as a translation base). */
function entryRank(e) {
  const n = String(e && e.name ? e.name : '').toLowerCase();
  let score = 0;
  if (n.endsWith('.srt')) score += 100;
  if (n.endsWith('.vtt')) score += 40;
  const depth = n.split('/').length;
  score -= depth * 5; // shallower = better
  if (/[\u0D80-\u0DFF]|sinhala|(^|[-._])si\b|[-._]si[._-]|\.si\./.test(n)) score += 30;
  if (n.length < 40) score += 10;
  if (looksForcedOrHi(n)) score -= 80; // v5.2.1: forced/HI ranking fix
  return score;
}

function pickBestEntry(entries) {
  const subs = entries.filter((e) => isSubtitleEntry(e.name) && e.usize <= MAX_UNCOMPRESSED_BYTES);
  if (!subs.length) return null;
  let best = subs[0];
  for (const e of subs) if (entryRank(e) > entryRank(best)) best = e;
  return best;
}

/**
 * v5.2.1: episode evidence of an archive entry NAME ("Season 2/E02.srt",
 * "Show.S01E01E02.srt", "1x02", "ep 2"). Path separators are evidence
 * separators; contiguous double-episode runs yield EVERY episode of the run;
 * season may be absent (an "E02.srt" entry matches episode 2 of ANY season
 * request). Returns { season (number|null), episodes: [numbers] } or null.
 * Anchored like identity.js so "S01E23" can never match a request for E2.
 */
function entryEpisodeEvidence(name) {
  const n = String(name || '');
  let m = /s(\d{1,2})[\s._\/\\*-]*e(\d{1,3})(?!\d)/i.exec(n);
  if (m) {
    const episodes = [Number(m[2])];
    let tail = n.slice(m.index + m[0].length);
    const tailRe = /^(?:[\s._\/\\*-]*e(?:p(?:isode)?)?[\s._\/\\*-]*|[\s._\/\\*-]+)(\d{1,3})(?!\d)(?![0-9a-z])/i;
    for (let guard = 0; guard < 4; guard++) {
      const t = tailRe.exec(tail);
      if (!t) break;
      episodes.push(Number(t[1]));
      tail = tail.slice(t[0].length);
    }
    return { season: Number(m[1]), episodes };
  }
  m = /(?<!\d)(\d{1,2})x(\d{1,3})(?!\d)/.exec(n);
  if (m) return { season: Number(m[1]), episodes: [Number(m[2])] };
  // "Season 2/E02.srt" — joint season + episode evidence across a path
  m = /season[\s._\/\\*-]*(\d{1,2})(?!\d)[\s._\/\\*-]*e(?:p(?:isode)?)?[\s._\/\\*-]*(\d{1,3})(?!\d)/i.exec(n);
  if (m) return { season: Number(m[1]), episodes: [Number(m[2])] };
  // episode-only ("E02.srt" / "ep 2"): season unknown
  m = /(?:^|[\s._\/\\(\[-])e(?:p(?:isode)?)?[\s._\/\\*-]*(\d{1,3})(?!\d)(?![0-9a-z])/i.exec(n);
  if (m) return { season: null, episodes: [Number(m[1])] };
  // season-only ("Season 2.srt"): episode unknown
  m = /season[\s._\/\\*-]*(\d{1,3})(?!\d)/i.exec(n);
  if (m) return { season: Number(m[1]), episodes: [] };
  return null;
}

/**
 * v5.2.1 episode-aware archive entry selection — NEVER first-entry-wins and
 * NEVER wrong-episode-wins. want: {season, episode}.
 *   1. entries whose filename carries the requested episode (exact: season
 *      matches or is absent; double-episode runs count for every run member);
 *   2. otherwise, ONLY when the archive contains NO episode evidence at all
 *      AND exactly one subtitle entry exists (a single-file repack), that
 *      entry is served;
 *   3. otherwise the request FAILS (returns null) — a known wrong-episode
 *      entry is never served for a missing episode (the E04-requested,
 *      pack-has-E01/E02 probe: reject, don't return E01).
 * Forced/HI entries never win when a normal track exists.
 * Traversal/__MACOSX/dotfile rejection is isSubtitleEntry's, unchanged. */
function pickBestEntryFor(entries, want) {
  const subs = entries.filter((e) => isSubtitleEntry(e.name) && e.usize <= MAX_UNCOMPRESSED_BYTES);
  if (!subs.length) return null;
  const s = Number(want && want.season) || 0;
  const ep = Number(want && want.episode) || 0;
  if (!(ep > 0)) return pickBestEntry(subs); // not an episode request
  const exact = [], plain = [], other = [];
  for (const e of subs) {
    const ev = entryEpisodeEvidence(e.name);
    if (!ev || !ev.episodes.length) plain.push(e);
    else if ((ev.season === null || ev.season === s) && ev.episodes.indexOf(ep) >= 0) exact.push(e);
    else other.push(e);
  }
  let pool;
  if (exact.length) pool = exact;
  else if (!other.length && plain.length === 1) pool = plain;   // single unnamed file
  else return null;                                            // reject: wrong episode or unproven pack
  const full = pool.filter((e) => !looksForcedOrHi(e.name));
  const candidates = full.length ? full : pool;
  let best = candidates[0];
  for (const e of candidates) if (entryRank(e) > entryRank(best)) best = e;
  return best;
}

/** Read a ReadableStream with a hard byte cap (zip/gzip-bomb guard). */
async function readStreamCapped(stream, maxBytes) {
  if (!stream || typeof stream.getReader !== 'function') {
    const buf = new Uint8Array(await new Response(stream).arrayBuffer());
    if (buf.length > maxBytes) throw new Error('decompressed content too large');
    return buf;
  }
  const reader = stream.getReader();
  const chunks = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.length;
    if (total > maxBytes) {
      try { await reader.cancel(); } catch (e) { /* already closed */ }
      throw new Error('decompressed content too large');
    }
    chunks.push(value);
  }
  const out = new Uint8Array(total);
  let o = 0;
  for (const c of chunks) { out.set(c, o); o += c.length; }
  return out;
}

/** Read a fetch Response body with a hard byte cap. */
async function readResponseCapped(res, maxBytes) {
  const declared = Number(res.headers.get('content-length') || 0);
  if (declared && declared > maxBytes) throw new Error('upstream file too large');
  if (!res.body || typeof res.body.getReader !== 'function') {
    const buf = new Uint8Array(await res.arrayBuffer());
    if (buf.length > maxBytes) throw new Error('upstream file too large');
    return buf;
  }
  return readStreamCapped(res.body, maxBytes);
}

/** gunzip with a size cap. */
async function gunzipCapped(bytes, maxBytes = MAX_UNCOMPRESSED_BYTES) {
  const ds = new DecompressionStream('gzip');
  const piped = new Response(bytes).body.pipeThrough(ds);
  return readStreamCapped(piped, maxBytes);
}

/** Inflate ONE zip entry (method 0 stored / 8 deflate) via DecompressionStream. */
async function inflateEntry(bytes, entry) {
  const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const off = entry.localHeaderOffset;
  if (off + 30 > bytes.length || dv.getUint32(off, true) !== 0x04034b50) throw new Error('bad local header');
  if (entry.usize > MAX_UNCOMPRESSED_BYTES) throw new Error('zip entry too large (zip-bomb guard)');
  const nameLen = dv.getUint16(off + 26, true);
  const extraLen = dv.getUint16(off + 28, true);
  const dataStart = off + 30 + nameLen + extraLen;
  if (dataStart > bytes.length) throw new Error('bad local header');
  const raw = bytes.subarray(dataStart, dataStart + entry.csize);
  if (entry.method === 0) {
    if (raw.length > MAX_UNCOMPRESSED_BYTES) throw new Error('zip entry too large (zip-bomb guard)');
    return new Uint8Array(raw);
  }
  if (entry.method !== 8) throw new Error('unsupported zip method ' + entry.method);
  const ds = new DecompressionStream('deflate-raw');
  const stream = new Response(raw).body.pipeThrough(ds);
  return readStreamCapped(stream, MAX_UNCOMPRESSED_BYTES);
}

/** Extract the best .srt/.vtt from a ZIP (Uint8Array) → {bytes, name} or null.
 *  v5.2: `want` ({season, episode}) selects the entry matching the requested
 *  episode from season packs — never first-entry-wins. */
async function unzipBest(zipBytes, want) {
  const entries = zipEntries(zipBytes);
  const best = want ? pickBestEntryFor(entries, want) : pickBestEntry(entries);
  if (!best) return null;
  const bytes = await inflateEntry(zipBytes, best);
  return { bytes, name: best.name };
}

/** Normalize ANY subtitle text (srt or vtt) into a clean BOM-less UTF-8 SRT string.
 * - strips BOM, unifies newlines, trims trailing whitespace
 * - validates it actually looks like a subtitle (has --> timings or WEBVTT header)
 * Returns {text, wasVtt} or throws. */
function toCleanSrt(text) {
  if (typeof text !== 'string') throw new Error('subtitle must be text');
  if (text.charCodeAt(0) === 0xfeff) text = text.slice(1);
  const wasVtt = /^\ufeff?WEBVTT/.test(text.trimStart());
  text = text.replace(/\r\n/g, '\n').replace(/\r/g, '\n');
  text = text.replace(/\n{3,}/g, '\n\n').replace(/\s+$/, '') + '\n';
  if (!wasVtt && !text.includes('-->')) throw new Error('not a subtitle file (no "-->" cues)');
  if (new TextEncoder().encode(text).length > MAX_PUBLISH_BYTES) throw new Error('subtitle too large (2 MB max)');
  return { text, wasVtt };
}

/** Split an SRT into cues [{idx, ts, lines}] — used by the translation batcher.
 * `ts` is the RAW timing line (e.g. "00:00:01,000 --> 00:00:03,500") — the pipeline
 * re-uses it verbatim so the translated file's timestamps are byte-identical. */
function parseSrtCues(text) {
  const cues = [];
  const blocks = String(text).split(/\n\n+/);
  for (const b of blocks) {
    const lines = b.split('\n').filter((l) => l.trim() !== '');
    if (lines.length < 2) continue;
    let i = 0;
    if (/^\d+$/.test(lines[0].trim())) i = 1;
    if (!lines[i] || !lines[i].includes('-->')) continue;
    cues.push({ idx: cues.length, ts: lines[i], lines: lines.slice(i + 1) });
  }
  return cues;
}

function reassembleSrt(cues) {
  return cues
    .map((c, n) => (n + 1) + '\n' + c.ts + '\n' + c.lines.join('\n'))
    .join('\n\n') + '\n';
}

// ─────────────────────────────────────────────────────────────────────────────
// SSRF protection (Gate 4)
// ─────────────────────────────────────────────────────────────────────────────

/** Loopback / private / link-local / metadata / internal-only hosts. */
function isPrivateHost(hostname) {
  let h = String(hostname || '').toLowerCase().replace(/\.$/, '');
  if (h.startsWith('[') && h.endsWith(']')) h = h.slice(1, -1);
  if (!h) return true;
  if (h === 'localhost' || h === 'localhost.localdomain') return true;
  if (/\.(localhost|local|internal|home\.arpa|intranet|lan)$/.test(h)) return true;
  if (h.includes(':')) return true; // never allow raw IPv6 literals upstream
  const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(h);
  if (!m) return false;
  const a = Number(m[1]);
  const b = Number(m[2]);
  if (a === 0 || a === 10 || a === 127) return true; // this-network, private, loopback
  if (a === 169 && b === 254) return true; // link-local + 169.254.169.254 metadata
  if (a === 172 && b >= 16 && b <= 31) return true; // RFC1918
  if (a === 192 && b === 168) return true; // RFC1918
  if (a === 100 && b >= 64 && b <= 127) return true; // CGNAT
  if (a === 198 && (b === 18 || b === 19)) return true; // benchmarking
  if (a >= 224) return true; // multicast + reserved
  return false;
}

/** Exact host or a subdomain of an allowlisted provider. */
function hostAllowed(hostname, extraHosts) {
  const h = String(hostname || '').toLowerCase().replace(/\.$/, '').replace(/^www\./, '');
  if (!h) return false;
  const list = DEFAULT_ALLOWED_HOSTS.concat(Array.isArray(extraHosts) ? extraHosts : []);
  return list.some((allowed) => {
    const a = String(allowed || '').toLowerCase().trim().replace(/^www\./, '');
    return a && (h === a || h.endsWith('.' + a));
  });
}

/** Parse + validate one upstream subtitle URL. Throws on anything unsafe.
 * opts: {allowHttp, extraHosts} — extraHosts is `env.ALLOWED_SUB_HOSTS` (comma list). */
function assertSafeUpstreamUrl(raw, opts) {
  const o = opts || {};
  let u;
  try {
    u = new URL(String(raw || ''));
  } catch (e) {
    throw new Error('invalid subtitle URL');
  }
  // Lab/dev parity ONLY: an explicit loopback target (the Live Verification Lab's
  // fixture mirror, reached via the documented OS_REST_BASE override). Production
  // never passes a loopback URL, so every guard below still fires for real requests.
  const labLoopback = o.allowHttp === true && (u.hostname === 'localhost' || u.hostname === '127.0.0.1' || u.hostname === '[::1]');
  if (u.protocol !== 'https:' && !(o.allowHttp === true && u.protocol === 'http:')) {
    throw new Error('only https upstream URLs are allowed');
  }
  if (u.username || u.password) throw new Error('upstream URL must not contain credentials');
  if (u.port && u.port !== '443' && u.port !== '80' && !labLoopback) throw new Error('upstream port not allowed');
  if (!labLoopback && isPrivateHost(u.hostname)) throw new Error('upstream host is private/loopback — SSRF blocked');
  if (!labLoopback && !hostAllowed(u.hostname, o.extraHosts)) throw new Error('upstream host not allowlisted: ' + u.hostname);
  return u;
}

/** v5.1 zero-trust hardening: fetch a SEARCH/PAGE response with EVERY redirect
 * hop re-validated. A hop must stay on the SAME host (a www. variant is the
 * same site), carry no credentials, use no odd port, and stay https — http is
 * tolerated ONLY when the FIRST URL is an explicit loopback lab mirror (the
 * documented *_BASE override pattern; production bases are always https).
 * Returns the final Response (body unread — read it through readPageText's
 * 5 MB cap). Never follows a redirect off-site: a compromised or hijacked
 * search endpoint can not bounce the worker into an internal host. */
async function fetchPinnedPage(rawUrl, headers, timeoutMs) {
  const first = new URL(String(rawUrl));
  const loopback = first.hostname === 'localhost' || first.hostname === '127.0.0.1' || first.hostname === '[::1]';
  const hopOk = (u) =>
    (u.protocol === 'https:' || (loopback && u.protocol === 'http:'))
    && !u.username && !u.password
    && (u.hostname === first.hostname || u.hostname === 'www.' + first.hostname || 'www.' + u.hostname === first.hostname)
    && (!u.port || u.port === '443' || u.port === '80' || loopback);
  let url = first;
  for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
    if (!hopOk(url)) throw new Error('blocked redirect hop: ' + url.hostname);
    noteFetchBudget();
    const res = await fetch(url.toString(), {
      headers: headers || { 'User-Agent': BROWSER_UA },
      redirect: 'manual',
      signal: typeof AbortSignal !== 'undefined' && AbortSignal.timeout ? AbortSignal.timeout(timeoutMs || UPSTREAM_TIMEOUT_MS) : undefined,
    });
    if (res.status >= 300 && res.status < 400) {
      const loc = res.headers.get('location');
      if (!loc) throw new Error('redirect without a location');
      url = new URL(loc, url);
      continue;
    }
    return res;
  }
  throw new Error('too many redirects');
}

/** Read a page/JSON Response body through the hard 5 MB cap → UTF-8 text. */
async function readPageText(res, maxBytes) {
  const bytes = await readResponseCapped(res, maxBytes || MAX_UPSTREAM_BYTES);
  return new TextDecoder('utf-8', { fatal: false }).decode(bytes);
}

/** fetch() wrapper: allowlist + per-hop redirect re-validation + timeout + size cap.
 *  v5.3 (Owner Fix 2): the OpenSubtitles legacy download handshake. dl.opensubtitles.org
 *  gates a first hit behind a same-site session-cookie bounce (302 →
 *  www.opensubtitles.org/en/captcha2/redirect-…  which only sets PHPSESSID and
 *  points back at the download — a browser never solves anything). The pre-v5.3
 *  code followed the redirect WITHOUT the cookie, hit the bot wall (401/403 from
 *  the Workers egress — every legacy OS download 502'd, live-proven on
 *  tt0111161/tt0903747) and gave up. Now the handshake's Set-Cookie is captured
 *  and the ORIGINAL URL is retried with it — exactly the browser's own flow.
 *  The cookie is only ever sent back to the same allowlisted opensubtitles.org
 *  host family, never to a redirect target and never off-site. */
async function safeFetchBytes(rawUrl, opts) {
  const o = opts || {};
  const headers = o.headers || { 'User-Agent': OS_UA, 'Accept': '*/*' };
  const maxBytes = o.maxBytes || MAX_UPSTREAM_BYTES;
  let url = assertSafeUpstreamUrl(rawUrl, o);
  // v5.2.1 (Muse G): key-gated providers get their credential injected into
  // the OUTGOING REQUEST ONLY. Row URLs, human tokens and the fleet cache are
  // always keyless — the key can never leak into a URL someone copies, a
  // token payload or a cached artifact. Redirects start clean: the secret
  // never follows a hop.
  if (o.authParams && typeof o.authParams === 'object') {
    for (const [k, v] of Object.entries(o.authParams)) {
      if (v !== undefined && v !== null && String(v) !== '') url.searchParams.set(k, String(v));
    }
  }
  const isOsHost = (u) => /(^|\.)opensubtitles\.(org|com)$/.test(String(u.hostname || '').toLowerCase());
  const originalUrl = url.toString();
  let cookie = '';          // the OpenSubtitles session cookie (same-site only)
  let osHandshakes = 0;     // bounded: one retry per captured cookie
  for (let hop = 0; hop <= MAX_REDIRECTS + osHandshakes; hop++) {
    noteFetchBudget();
    const hopHeaders = cookie ? { ...headers, Cookie: cookie } : headers;
    const res = await fetch(url.toString(), {
      headers: hopHeaders,
      redirect: 'manual',
      signal: typeof AbortSignal !== 'undefined' && AbortSignal.timeout ? AbortSignal.timeout(o.timeoutMs || UPSTREAM_TIMEOUT_MS) : undefined,
    });
    if (res.status >= 300 && res.status < 400) {
      const loc = res.headers.get('location');
      if (!loc) throw new Error('upstream redirect without a location');
      if (osHandshakes < 1 && isOsHost(url) && String(loc).indexOf('/captcha2/redirect') >= 0) {
        const scRaw = [];
        try { scRaw.push(String(res.headers.get('set-cookie') || '')); } catch (e) { /* header absent */ }
        try {
          if (typeof res.headers.getAll === 'function') scRaw.push(...res.headers.getAll('set-cookie').map(String));
        } catch (e) { /* not all runtimes implement getAll */ }
        const m = /(?:^|;\s*|,\s*)(PHPSESSID=[^;,\s]+)/.exec(scRaw.filter(Boolean).join('; '));
        let bounceOk = false;
        try { bounceOk = isOsHost(new URL(loc, url)); } catch (e) { bounceOk = false; }
        if (m && bounceOk) {
          // retry the ORIGINAL download URL carrying the handshake's session
          // cookie — the browser's own flow, cookie scoped to the OS hosts
          cookie = m[1];
          osHandshakes++;
          url = assertSafeUpstreamUrl(originalUrl, o);
          continue;
        }
      }
      url = assertSafeUpstreamUrl(new URL(loc, url).toString(), o); // every hop re-checked
      continue;
    }
    if (!res.ok) throw new Error('upstream ' + res.status);
    return { bytes: await readResponseCapped(res, maxBytes), headers: res.headers, url: url.toString() };
  }
  throw new Error('too many upstream redirects');
}

// ─────────────────────────────────────────────────────────────────────────────
// storage (KV first, Cache API fallback, SHA-256 dedupe, 24h TTL)
// ─────────────────────────────────────────────────────────────────────────────

function hasStorage(env) {
  if (env && env.SUBS_KV) return true;
  try {
    return !!(typeof caches !== 'undefined' && caches && caches.default);
  } catch (e) {
    return false;
  }
}

function cacheStore() {
  try {
    return typeof caches !== 'undefined' && caches && caches.default ? caches.default : null;
  } catch (e) {
    return null;
  }
}

/**
 * Publish a finished .srt.
 * opts.token — force the token (pipeline jobs use a deterministic jobId-derived token so
 *              the URL is known before the translation finishes; /sub/<token>.srt then
 *              answers 202 progress while the job is still running).
 * opts.permanent — write without TTL (finished jobs are the permanent cache).
 * opts.keepFirst — rare: keep an existing blob (ad-hoc minted tokens).
 *
 * v5.2.1 (Muse A): the DEFAULT is OVERWRITE. The v5.2 keep-first default
 * silently DROPPED corrections (the old blob kept winning under the same
 * token) and every call site had to remember `force`. A corrected artifact
 * must replace the old one — that is the whole point of correcting it. The
 * generation-hashed token scheme still gives corrected content its own NEW
 * URL on top of this.
 */
async function publishSrt(env, text, opts) {
  const o = opts || {};
  const token = o.token || (await sha256Hex(text)).slice(0, TOKEN_LEN);
  const key = 'sub:' + token;
  const ttl = o.permanent ? undefined : TTL_SECONDS;
  const keepFirst = !!o.keepFirst && !o.force;
  if (env && env.SUBS_KV) {
    if (!keepFirst) {
      await env.SUBS_KV.put(key, text, ttl ? { expirationTtl: ttl } : undefined);
    } else {
      // metadata-only write refreshes TTL without re-uploading the blob
      const existing = await env.SUBS_KV.get(key);
      if (!existing) await env.SUBS_KV.put(key, text, ttl ? { expirationTtl: ttl } : undefined);
    }
  } else {
    const c = cacheStore();
    if (c) {
      const req = new Request(CACHE_STORE_ORIGIN + '/sub/' + token + '.srt');
      const hit = await c.match(req);
      if (!hit || !keepFirst) {
        await c.put(req, new Response(text, {
          headers: { 'Content-Type': 'application/x-subrip; charset=utf-8', 'Cache-Control': 'public, max-age=' + (o.permanent ? 31536000 : TTL_SECONDS) },
        }));
      }
    }
  }
  return { token, url: '/sub/' + token + '.srt' };
}

function isValidToken(token) {
  const t = String(token || '');
  return TOKEN_RE.test(t) || V5_TOKEN_RE.test(t);
}

// ── v5: self-describing token codec (base64url, zero Node APIs) ─────────────
function b64urlEncode(s) {
  const bytes = new TextEncoder().encode(s);
  let bin = '';
  for (let i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]);
  return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}
function b64urlDecode(s) {
  try {
    const padded = String(s).replace(/-/g, '+').replace(/_/g, '/');
    const bin = atob(padded + '='.repeat((4 - (padded.length % 4)) % 4));
    const bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
    return new TextDecoder().decode(bytes);
  } catch (e) { return null; }
}
/** Encode a v5 token: v5<base64url(JSON payload)> — payload fields are clamped. */
function encodeV5Token(payload) {
  return V5_TOKEN_PREFIX + b64urlEncode(JSON.stringify(payload));
}
/** Decode a v5 token → payload object or null (never throws; fields re-validated
 * by the caller — the payload is attacker-writable by design, so NOTHING in it
 * is trusted: URLs go through assertSafeUpstreamUrl before any fetch). */
function decodeV5Token(token) {
  const t = String(token || '');
  if (!V5_TOKEN_RE.test(t) || !t.startsWith(V5_TOKEN_PREFIX)) return null;
  const raw = b64urlDecode(t.slice(V5_TOKEN_PREFIX.length));
  if (!raw) return null;
  let p = null;
  try { p = JSON.parse(raw); } catch (e) { return null; }
  return p && typeof p === 'object' ? p : null;
}

/** Split WEBVTT text (Whisper output) into SRT-shaped cues [{ts, lines}].
 * `ts` is RE-FORMATTED to SRT (00:00:01,000) — Whisper writes 00:00:01.000. */
function parseVttCues(text) {
  const cues = [];
  const blocks = String(text || '').replace(/^\uFEFF/, '').replace(/\r\n/g, '\n').replace(/\r/g, '\n').split(/\n\n+/);
  const toSrt = (t) => {
    const m = /^(?:(\d+):)?(\d{1,2}):(\d{2})[.,](\d{1,3})$/.exec(String(t).trim());
    if (!m) return null;
    return (m[1] ? m[1].padStart(2, '0') : '00') + ':' + m[2].padStart(2, '0') + ':' + m[3] + ',' + String(m[4]).padEnd(3, '0');
  };
  for (const b of blocks) {
    const lines = b.split('\n').filter((l) => l.trim() !== '' && !/^WEBVTT/i.test(l));
    const at = lines.findIndex((l) => l.includes('-->'));
    if (at < 0) continue;
    const parts = lines[at].split('-->');
    const t0 = toSrt(parts[0]);
    const t1 = toSrt(parts[1] && String(parts[1]).trim().split(/\s+/)[0]);
    if (!t0 || !t1) continue;
    cues.push({ ts: t0 + ' --> ' + t1, lines: lines.slice(at + 1) });
  }
  return cues;
}

/** SRT cue block formatter: ms → "00:00:01,000". */
function msToSrtTs(ms) {
  const t = Math.max(0, Math.floor(Number(ms) || 0));
  const h = Math.floor(t / 3600000), m = Math.floor((t % 3600000) / 60000), s = Math.floor((t % 60000) / 1000);
  return String(h).padStart(2, '0') + ':' + String(m).padStart(2, '0') + ':' + String(s).padStart(2, '0') + ',' + String(t % 1000).padStart(3, '0');
}

async function getSrt(env, token) {
  if (!isValidToken(token)) return null;
  if (env && env.SUBS_KV) {
    return (await env.SUBS_KV.get('sub:' + token)) || null;
  }
  const c = cacheStore();
  if (!c) return null;
  const hit = await c.match(new Request(CACHE_STORE_ORIGIN + '/sub/' + token + '.srt'));
  return hit ? await hit.text() : null;
}

/** v5.2.1: delete a stored artifact (stale-schema blobs must never be served). */
async function deleteStoredSrt(env, token) {
  if (!isValidToken(token)) return;
  if (env && env.SUBS_KV) {
    if (typeof env.SUBS_KV.delete === 'function') { await env.SUBS_KV.delete('sub:' + token); return; }
    await env.SUBS_KV.put('sub:' + token, '', 1);
    return;
  }
  const c = cacheStore();
  if (c) await c.delete(new Request(CACHE_STORE_ORIGIN + '/sub/' + token + '.srt')).catch(() => {});
}

// ─────────────────────────────────────────────────────────────────────────────
// upstream subtitle providers (server-side only — real User-Agent)
// ─────────────────────────────────────────────────────────────────────────────

const OS_UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36'; // v5.3.1 FIX (live-proven 2026-12-11): dl.opensubtitles.org serves gz files to a BROWSER UA; the legacy 'TemporaryUserAgent' hits Cloudflare's cf-mitigated:challenge 403 on every download (the v5.3 cookie handshake was correct but the UA was wrong). The REST search endpoint still accepts any UA.
const SUBDL_UA = 'Mozilla/5.0 (X11; Linux x86_64) AnantPlaySiBridge/3.0';

/** Legacy OpenSubtitles REST search (no key, no login) — the SAME API official
 * AnantPlay uses (SubOs.java). Results are sorted by download count, exactly like
 * AnantPlay sorts them before showing the pick list.
 *
 * OS_REST_BASE (env): test/lab-only override of the search endpoint (e.g. the Live
 * Verification Lab mirrors the real search JSON on loopback, because rest.opensubtitles.org's
 * Cloudflare bot check challenges the local dev runtime's TLS fingerprint). https or
 * loopback only; the DEFAULT is always the real endpoint. */
function osRestBase(env) {
  const raw = String((env && env.OS_REST_BASE) || '').trim() || 'https://rest.opensubtitles.org';
  try {
    const u = new URL(raw);
    const loopback = u.hostname === 'localhost' || u.hostname === '127.0.0.1' || u.hostname === '[::1]';
    if (u.protocol !== 'https:' && !loopback) return 'https://rest.opensubtitles.org';
    if (u.username || u.password) return 'https://rest.opensubtitles.org';
    return u.origin;
  } catch (e) {
    return 'https://rest.opensubtitles.org';
  }
}

async function openSubsSearch(imdb, season, episode, lang, langs, env, timeoutMs) {
  // SubOs.java:43-49: the server only answers the canonical form directly — imdb digits
  // with 'tt' stripped, zero-padded to 7 (anything else 302s to it, which a manual-redirect
  // fetch would silently turn into an empty result — the v2.1 latent bug this fixes).
  // v5.1 LIVE-PROVEN (2026-11-30): rest.opensubtitles.org answers
  //   GET /search/imdbid-0133093/sublanguageid-sin,tam,eng  → HTTP 400
  //     "multiple values per parameter are not supported"
  //   GET /search/imdbid-0133093/sublanguageid-eng          → HTTP 200 (73 rows)
  // So the comma form is GONE: exactly like AnantPlay's SubOs.java, ONE
  // sublanguageid-<code> per request; the wanted codes run in parallel and the
  // results are merged (sorted by downloads, like SubOs.java:92-95).
  const digits = String(imdb || '').replace(/^tt/i, '').replace(/\D/g, '');
  if (!digits || digits.length > 9) return [];
  const want = (langs && langs.length ? langs : ['sin', 'eng']).map(String).filter(Boolean);
  if (!want.length) return [];
  const base = osRestBase(env);
  const oneLang = async (os) => {
    let url = base + '/search/imdbid-' + digits.padStart(7, '0') + '/sublanguageid-' + encodeURIComponent(os);
    if (season) url += '/season-' + season;
    if (episode && episode > 0) url += '/episode-' + episode;
    // v5.1: every redirect hop re-validated (same-host https only) + capped read
    const res = await fetchPinnedPage(url, { 'User-Agent': OS_UA, 'Accept': 'application/json' }, timeoutMs || UPSTREAM_TIMEOUT_MS);
    if (env && typeof env.__diagSink === 'function') { try { env.__diagSink('rest.opensubtitles.org', res.status); } catch (e) { /* diag only */ } }
    if (!res.ok) return [];
    let arr;
    try { arr = JSON.parse(await readPageText(res)); } catch (e) { return []; }
    if (!Array.isArray(arr)) return [];
    return arr
      .filter((r) => r && r.SubDownloadLink && String(r.SubBad || '0') !== '1'
        && (!r.SubFormat || String(r.SubFormat).toLowerCase() === 'srt'))
      .map((r) => ({
        provider: 'opensubtitles',
        id: String(r.IDSubtitleFile || ''),
        // legacy links come http://; https works on the same host. A LOOPBACK http link
        // stays http (the Live Verification Lab's fixture mirror — fetchUpstreamSub's
        // documented lab-override path); production links are always upgraded.
        url: String(r.SubDownloadLink || '').replace(/^http:\/\//i, (m, off, s) =>
          /:\/\/(localhost|127\.0\.0\.1|\[::1\])(:|\/)/.test(s) ? m : 'https://'),
        lang: r.SubLanguageID || r.ISO639 || 'en',
        release: r.MovieReleaseName || r.SubFileName || '',
        fileName: r.SubFileName || '',
        format: 'srt',
        hearingImpaired: !!(r.SubHearingImpaired && String(r.SubHearingImpaired) === '1'),
        downloads: Number(r.SubDownloadsCnt || 0),
      }))
      .filter((r) => r.url);
  };
  const settled = await Promise.allSettled(want.map((os) => oneLang(os)));
  const out = [];
  let okCount = 0;
  for (const s of settled) {
    if (s.status === 'fulfilled') { okCount++; out.push(...s.value); }
  }
  // EVERY language request rejected → this is a real search ERROR (timeout,
  // 5xx, network) — rethrow so the caller records it honestly. A PARTIAL
  // failure keeps the merged results (the surviving languages still count).
  if (!okCount && settled.length) throw settled[0].reason;
  out.sort((a, b) => (b.downloads || 0) - (a.downloads || 0)); // SubOs.java:92-95
  return out.slice(0, 40);
}

/** The Stremio OpenSubtitles addon (no key, no login) — the SAME fallback official
 * AnantPlay uses when the legacy REST is unreachable (Subs.java:14, 74-77, 478-496).
 * Returns a mixed-language sample per title; we filter to the wanted codes.
 * Download URLs are plain UTF-8 .srt on subs*.strem.io (no gzip).
 *
 * STREMIO_OS_BASE (env): test/lab-only override (loopback allowed) — the same
 * documented pattern as OS_REST_BASE. */
function stremioOsBase(env) {
  const raw = String((env && env.STREMIO_OS_BASE) || '').trim() || 'https://opensubtitles-v3.strem.io';
  try {
    const u = new URL(raw);
    const loopback = u.hostname === 'localhost' || u.hostname === '127.0.0.1' || u.hostname === '[::1]';
    if (u.protocol !== 'https:' && !loopback) return 'https://opensubtitles-v3.strem.io';
    if (u.username || u.password) return 'https://opensubtitles-v3.strem.io';
    return u.origin;
  } catch (e) {
    return 'https://opensubtitles-v3.strem.io';
  }
}

async function stremioOsSearch(type, imdb, season, episode, langs, env, timeoutMs) {
  const want = langs && langs.length ? langs : ['sin', 'eng'];
  // v5.2 FIX (the 0→1 coercion): a series request WITHOUT season/episode
  // identity must NOT silently query S01E01 — that answers E01 files which
  // would be wrong-episode rows for every other episode of the show. With no
  // episode identity there are no episode-specific rows from this source.
  if (type === 'series' && (!(Number(season) > 0) || !(Number(episode) > 0))) return [];
  const path = (type === 'series'
    ? 'series/' + imdb + ':' + Math.max(1, season || 1) + ':' + Math.max(1, episode || 1)
    : 'movie/' + imdb) + '.json';
  // v5.1: pinned same-host redirect validation + capped read
  const res = await fetchPinnedPage(stremioOsBase(env) + '/subtitles/' + path,
    { 'User-Agent': SUBDL_UA, 'Accept': 'application/json' }, timeoutMs || UPSTREAM_TIMEOUT_MS);
  if (env && typeof env.__diagSink === 'function') { try { env.__diagSink('opensubtitles-v3.strem.io', res.status); } catch (e) { /* diag only */ } }
  if (!res.ok) return [];
  let j = null;
  try { j = JSON.parse(await readPageText(res)); } catch (e) { j = null; }
  const arr = j && Array.isArray(j.subtitles) ? j.subtitles : [];
  return arr
    // v5.1: `s.lang` is normalized case-insensitively across ISO-639-1
    // ("en"), ISO-639-2B/2T ("eng"/"ger"/"deu") and full names ("english") —
    // LIVE-PROVEN spelling zoo of the addon (Phase 1: tt0133093 answers
    // ger/ell/fin/hrv/fre/ita/pob/rus/spa/swe/dan/por; tt0468569 adds eng).
    .filter((s) => s && s.url && want.indexOf(normalizeAnyLang(s.lang)) >= 0)
    .map((s) => ({
      provider: 'stremio-opensubtitles',
      id: String(s.id || ''),
      url: String(s.url).replace(/^http:\/\//i, 'https://'),
      lang: normalizeAnyLang(s.lang) || String(s.lang || ''),
      release: s.subtitleFileName || s.movieReleaseName || '',
      fileName: s.subtitleFileName || '',
      format: 'srt',
      hearingImpaired: false,
      downloads: 0,
    }))
    .slice(0, 40);
}

/** subdlSearch (SubOs.java:130-153 shape — the API official AnantPlay v2.27.1
 * calls with the viewer's own key). `langs` is a SubDL code list like ['SI','TA','EN']. */
async function subdlSearch(imdb, season, episode, lang, apiKey, langs, timeoutMs, sink) {
  if (!apiKey) return []; // needs the user's key — Worker secret SUBDL_API_KEY or X-SubDL-Key
  const q = new URLSearchParams({ api_key: apiKey, imdb_id: imdb, languages: (langs && langs.length ? langs : ['SI', 'EN']).join(','), subs_per_page: '30' });
  if (season) {
    q.set('type', 'tv');
    q.set('season_number', String(season));
    if (episode && episode > 0) q.set('episode_number', String(episode));
  } else {
    q.set('type', 'movie');
  }
  noteFetchBudget();
  const res = await fetch('https://api.subdl.com/api/v1/subtitles?' + q.toString(), {
    headers: { 'User-Agent': SUBDL_UA },
    redirect: 'manual',
    signal: typeof AbortSignal !== 'undefined' && AbortSignal.timeout ? AbortSignal.timeout(timeoutMs || UPSTREAM_TIMEOUT_MS) : undefined,
  });
  if (typeof sink === 'function') { try { sink('api.subdl.com', res.status); } catch (e) { /* diag only */ } }
  if (!res.ok) return [];
  let j = null;
  try { j = JSON.parse(await readPageText(res)); } catch (e) { j = null; }
  const arr = j && j.subtitles ? j.subtitles : [];
  return arr.slice(0, 40).map((s) => ({
    provider: 'subdl',
    id: String(s.id || ''),
    // .zip download — fetched server-side
    url: s.url ? (/^https?:\/\//.test(s.url) ? s.url : 'https://dl.subdl.com' + s.url) : '',
    // v5.1: the raw upstream spelling PASSES THROUGH — SubDL answers with full
    // names ("english", "sinhala") or 2-letter codes ("EN", "SI"), so the honest
    // mapping happens in sources.js via normalizeSubdlLang(raw, requestedOs).
    // NEVER a 'si' default here (the v5.0 "english → sin" poisoning bug).
    lang: s.language != null ? String(s.language) : '',
    release: s.release_name || s.name || '',
    fileName: s.release_name || s.name || '',
    format: 'srt',
    hearingImpaired: false,
    downloads: 0,
  })).filter((r) => r.url);
}

/** piratelk.com listing pages — robots.txt is honoured before any hint is returned. */
async function pirateLkSearch(imdb, titleHint) {
  try {
    const rb = await fetch('https://piratelk.com/robots.txt', {
      headers: { 'User-Agent': SUBDL_UA },
      redirect: 'manual',
      signal: typeof AbortSignal !== 'undefined' && AbortSignal.timeout ? AbortSignal.timeout(8000) : undefined,
    });
    if (rb.ok) {
      const txt = await rb.text();
      if (/^\s*Disallow:\s*\/\s*$/m.test(txt)) return []; // site-wide disallow → stay out
    }
    // NOTE: piratelk results are page-structured, not an API; the worker returns them
    // only as {provider:'piratelk', url:<listing page>} hints the Bridge can open.
    if (!titleHint) return [];
    return [{ provider: 'piratelk', id: 'hint', url: 'https://piratelk.com/?s=' + encodeURIComponent(titleHint), lang: 'si', release: titleHint, format: 'zip', hearingImpaired: false, downloads: 0 }];
  } catch (e) {
    return [];
  }
}

/** gunzip / unzip / passthrough → raw subtitle bytes + entry name. All paths capped.
 *  v5.2: `opts.want` ({season, episode}) drives episode-aware ZIP entry selection. */
async function decompressAny(bytes, opts) {
  const want = opts && opts.want;
  if (isGzip(bytes)) return { bytes: await gunzipCapped(bytes), name: '' };
  if (isZip(bytes)) {
    const best = await unzipBest(bytes, want);
    if (!best) throw new Error('no subtitle entry inside zip');
    return { bytes: best.bytes, name: best.name };
  }
  if (bytes.length > MAX_UNCOMPRESSED_BYTES) throw new Error('subtitle file too large');
  return { bytes, name: '' };
}

/** Download + extract + normalize ONE upstream subtitle → clean UTF-8 SRT string.
 * Handles .gz (OpenSubtitles) and .zip (SubDL/piratelk) and plain .srt/.vtt.
 *
 * Lab/dev parity is an EXPLICIT OPERATOR OPT-IN, never implicit:
 *   · `opts.allowHttp === false` (what /api/fetch-sub passes) can NEVER be
 *     overridden here — a client-supplied http://127.0.0.1/… stays blocked.
 *   · With no allowHttp hint at all, a loopback http:// URL is fetched only when
 *     that literal loopback host was explicitly allowlisted in ALLOWED_SUB_HOSTS
 *     (what the Live Verification Lab does for its fixture mirror). Production
 *     ships an empty list, so loopback/private URLs remain SSRF-blocked.
 * Every real host still goes through assertSafeUpstreamUrl (https-only, allowlist,
 * private-IP rejection, per-redirect-hop re-validation). */
async function fetchUpstreamSub(url, opts) {
  const o = opts || {};
  let allowHttp = o.allowHttp === true;
  if (!allowHttp && o.allowHttp !== false) { // `false` is authoritative — never bypass it
    try {
      const u = new URL(String(url));
      const host = String(u.hostname || '').toLowerCase();
      const loopback = host === 'localhost' || host === '127.0.0.1' || host === '[::1]';
      const extra = (Array.isArray(o.extraHosts) ? o.extraHosts : [])
        .map((h) => String(h || '').trim().toLowerCase()).filter(Boolean);
      if (u.protocol === 'http:' && loopback && extra.indexOf(host) >= 0) allowHttp = true;
    } catch (e) { /* not a URL — assertSafeUpstreamUrl will reject it */ }
  }
  const got = await safeFetchBytes(url, { ...o, allowHttp });
  const data = await decompressAny(got.bytes, { want: { season: o.season, episode: o.episode } });
  const text = new TextDecoder('utf-8', { fatal: false }).decode(data.bytes);
  return toCleanSrt(text).text;
}

// ─────────────────────────────────────────────────────────────────────────────
// responses
// ─────────────────────────────────────────────────────────────────────────────

const JSON_HEADERS = { 'Access-Control-Allow-Origin': '*', 'Content-Type': 'application/json; charset=utf-8' };
const SRT_HEADERS = {
  'Access-Control-Allow-Origin': '*',
  'Content-Type': 'application/x-subrip; charset=utf-8',
  'Cache-Control': 'public, max-age=86400',
  'X-Content-Type-Options': 'nosniff',
};

function json(obj, status, headers) {
  const h = { ...JSON_HEADERS, ...(headers || {}) };
  return new Response(JSON.stringify(obj), { status: status || 200, headers: h });
}

function b64ToBytes(b64) {
  const s = atob(String(b64 || ''));
  const out = new Uint8Array(s.length);
  for (let i = 0; i < s.length; i++) out[i] = s.charCodeAt(i);
  return out;
}

/**
 * Runtime limits + the provider allowlist, as a FUNCTION rather than exported constants:
 * a module Worker may only export functions / handlers, so `export const MAX_…` makes workerd
 * throw "Incorrect type for map entry … is not of type 'function or ExportedHandler'".
 * (Caught by `wrangler dev`; `wrangler deploy --dry-run` does NOT catch it.)
 */
function limits() {
  return {
    maxPublishBytes: MAX_PUBLISH_BYTES,
    maxUncompressedBytes: MAX_UNCOMPRESSED_BYTES,
    maxUpstreamBytes: MAX_UPSTREAM_BYTES,
    tokenLength: TOKEN_LEN,
    ttlSeconds: TTL_SECONDS,
    sourceTimeoutMs: SOURCE_TIMEOUT_MS,
    maxTranscribeBytes: 10 * 1024 * 1024,
    allowedHosts: DEFAULT_ALLOWED_HOSTS.slice(),
  };
}

export {
  TOKEN_LEN, TTL_SECONDS, MAX_UPSTREAM_BYTES, MAX_UNCOMPRESSED_BYTES, MAX_PUBLISH_BYTES,
  MAX_B64_CHARS, MAX_REDIRECTS, UPSTREAM_TIMEOUT_MS, CACHE_STORE_ORIGIN, DEFAULT_ALLOWED_HOSTS,
  SOURCE_TIMEOUT_MS, BROWSER_UA, TOKEN_RE, V5_TOKEN_RE, V5_TOKEN_PREFIX,
  hexOf, sha256Hex, isGzip, isZip, zipEntries, isSubtitleEntry, entryRank, pickBestEntry,
  pickBestEntryFor, entryEpisodeEvidence,
  readStreamCapped, readResponseCapped, gunzipCapped, inflateEntry, unzipBest, toCleanSrt, deleteStoredSrt,
  parseSrtCues, reassembleSrt, isPrivateHost, hostAllowed, assertSafeUpstreamUrl, safeFetchBytes,
  fetchPinnedPage, readPageText,
  hasStorage, cacheStore, publishSrt, isValidToken, getSrt, OS_UA, SUBDL_UA,
  openSubsSearch, stremioOsSearch, osRestBase, subdlSearch, pirateLkSearch, decompressAny, fetchUpstreamSub,
  robotsDisallowsAll, parseVttCues, msToSrtTs, b64urlEncode, b64urlDecode, encodeV5Token, decodeV5Token,
  JSON_HEADERS, SRT_HEADERS, json, b64ToBytes, limits,
  // v5.1: language normalization + the subrequest budget
  normalizeAnyLang, normalizeSubdlLang, noteFetchBudget, budgetSnapshot, resetBudgetForTest,
  resetRobotsCacheForTest,
};
