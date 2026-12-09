/* AnantPlay Sinhala Subtitle Bridge v5 — sources.js
 *
 * THE UNIFIED HUMAN-SUBTITLE SOURCE FLEET — ONE URL for the user, EVERY source:
 *
 *   Sri Lankan human (Sinhala):        Global human (all languages):
 *     · piratelk.com  (WP REST API)      · OpenSubtitles legacy REST (SubOs.java)
 *     · zoom.lk       (HTML + posts)     · OpenSubtitles via the Stremio v3 addon
 *     · baiscope.lk   (WP search,        · TheSubtitleDB (no key — incl. Whisper
 *     │                 best-effort)    │   ai_transcribed files!)
 *     · subz.lk       (WP search,        · SubDL   (viewer's own key)
 *     │                 best-effort)     · Subsource (viewer's own key)
 *
 * Everything runs under the v5 speed + safety invariants:
 *   · every leg bounded to SOURCE_TIMEOUT_MS (4 s), all legs in Promise.allSettled
 *     — one slow or dead site can never stall a listing;
 *   · SSRF: Lankan legs only ever fetch their own https host on allowlisted path
 *     shapes; every download URL is re-validated (assertSafeUpstreamUrl) at fetch
 *     time in the /sub/ route — nothing in a token is trusted;
 *   · robots.txt: a `User-agent: *` + `Disallow: /` answer keeps the bridge out;
 *   · the whole result is KV-cached per title for 6 h (hum:<job>) so repeat views
 *     cost ZERO subrequests;
 *   · ai_transcribed (Whisper) results are kept, ranked LAST inside their language
 *     (honest quality tiering), and used as translation source when nothing human
 *     exists anywhere.
 *
 * Ported from srilanka-sinhala-subs-addon (piratelk/zoomlk adapters, verified
 * 2026-11-20) and from official AnantPlay v2.27.1 SubOs.java (TheSubtitleDB,
 * SubDL, Subsource shapes). baiscope.lk + subz.lk are best-effort WordPress
 * adapters: they degrade silently to [] when a site's HTML shape changes — a
 * broken adapter can never break the bridge.
 *
 * Zero Node-only APIs: runs inside workerd and under node --test mocks alike.
 */

import {
  BROWSER_UA, SOURCE_TIMEOUT_MS, SUBDL_UA,
  openSubsSearch, stremioOsSearch, subdlSearch, robotsDisallowsAll,
  fetchPinnedPage, readPageText, normalizeSubdlLang,
} from './lib.js';
import { LANGUAGES, langOf } from './languages.js';
import { recordEvent } from './ring.js';
import {
  strongTitleMatch, strictNameMatch, episodeGateOf, looksForcedOrHi, fpsEvidenceOf,
} from './identity.js';

// ─────────────────────────────────────────────────────────────────────────────
// the result shape: { provider, id, url, lang (osCode), release, fileName,
//                    ai, downloads, hearingImpaired, tier,
//                    identity, episodeGate }  (v5.2 fields — see below)
//   tier 0 = Sri Lankan human · 1 = global human · 2 = ai_transcribed (Whisper)
//   identity: 'imdb' (the post printed the requested tt id) |
//             'title+year' (strong fallback match) | 'imdb-exact' (API scoped)
//   episodeGate: 'exact' | 'mismatch' | 'unproven' | undefined (not a series)
// ─────────────────────────────────────────────────────────────────────────────

function timeoutSignal(ms) {
  return typeof AbortSignal !== 'undefined' && AbortSignal.timeout ? AbortSignal.timeout(ms) : undefined;
}

/** /api/diag probe hook: when the caller passes env.__diagSink (a per-probe
 *  closure — never a global), report the real HTTP status of this leg's
 *  search endpoint. Absent in normal traffic: zero behaviour change. */
function noteSink(env, host, status) {
  try { if (env && typeof env.__diagSink === 'function') env.__diagSink(host, status); } catch (e) { /* diag only */ }
}

/** v5.2 troubleshoot trace: when the caller passes env.__trace (a per-request
 *  array — never a global), every accept/reject decision of the identity
 *  gates lands in the per-title troubleshoot log. Absent in normal traffic. */
function noteTrace(env, source, decision, detail) {
  try {
    if (env && Array.isArray(env.__trace)) {
      env.__trace.push({ source, decision, detail: String(detail || '').slice(0, 160) });
    }
  } catch (e) { /* trace only */ }
}

// ── v5.1: the isolate-scoped 10-minute per-source circuit breaker ───────────
// LIVE-PROVEN (Phase 1): baiscope.lk answers 403 Cloudflare "Just a moment…"
// challenges in 0.05 s, subz.lk serves a JS-reload bot shell, piratelk can take
// 3.15 s. A timeout / 5xx / bot-challenge trip keeps that source SILENT for
// 10 minutes (zero subrequests, zero added latency) instead of burning the
// 50-subrequest budget on every listing.
const BREAKER_MS = 10 * 60 * 1000;
const sourceBreakers = new Map(); // id → until-ts

/** Trip this source's breaker (called on timeout / 5xx / challenge answers). */
function tripSourceBreaker(id, ms) {
  sourceBreakers.set(String(id), Date.now() + (ms || BREAKER_MS));
}
/** ms remaining on a source's cooldown (0 = clear). */
function sourceBreakerRemaining(id) {
  const until = Number(sourceBreakers.get(String(id)) || 0);
  return Math.max(0, until - Date.now());
}
/** The breaker states for /api/diag (cooldown seconds per source id). */
function sourceBreakerState() {
  const out = {};
  for (const [id, until] of sourceBreakers) {
    const rem = Math.max(0, until - Date.now());
    if (rem > 0) out[id] = Math.ceil(rem / 1000);
  }
  return out;
}
/** A bot-wall / challenge signature (baiscope's "Just a moment…" page). */
function looksLikeChallenge(html) {
  const s = String(html || '').slice(0, 4000);
  return /just a moment|cf-challenge|challenge-platform|_cf_chl|enable javascript/i.test(s);
}

/** Test/lab-only base overrides (the documented loopback pattern every other
 *  upstream uses: an https origin OR an explicit loopback; anything else falls
 *  back to the real host). Production never sets these. */
function siteBaseOf(env, name, real) {
  const raw = String((env && env[name]) || '').trim();
  if (!raw) return real;
  try {
    const u = new URL(raw);
    const loopback = u.hostname === 'localhost' || u.hostname === '127.0.0.1' || u.hostname === '[::1]';
    if ((u.protocol === 'https:' || loopback) && !u.username && !u.password) return u.origin;
  } catch (e) { /* fall through */ }
  return real;
}

/** A title good enough for the WP search boxes: dots→spaces, year and tags cut. */
function searchableTitle(release) {
  return String(release || '').replace(/[._]/g, ' ').replace(/\s*\(?\d{4}\)?.*$/, '').replace(/\s+/g, ' ').trim().slice(0, 60);
}

// ── piratelk.com — the site's own WordPress REST API (robots: fully open) ────

const PIRATELK_HOSTS = new Set(['piratelk.com', 'www.piratelk.com']);

/** Only https piratelk.com /download/ links are ever emitted or fetched. */
export function pirateLkAllowedUrl(raw) {
  try {
    const u = new URL(String(raw));
    return u.protocol === 'https:' && PIRATELK_HOSTS.has(u.hostname.toLowerCase()) && u.pathname.startsWith('/download/');
  } catch (e) { return false; }
}

/** v5.1: safe Title+Year fallback match — the post slug/title must contain
 * EVERY word of the searched title (order-free) and, when we know the year,
 * the year too. Strictly rejecting wrong movies (a partial word overlap never
 * matches; the tt… check in each adapter stays the primary gate). */
export function titleYearMatch(postTitle, searchedTitle, year) {
  const words = (s) => String(s || '').toLowerCase().replace(/[._%]+/g, ' ')
    .replace(/[^\p{L}\p{N}\s]/gu, ' ').split(/[\s-]+/)
    .filter((w) => w.length > 2 && !/^\d{4}$/.test(w));
  const want = words(searchedTitle);
  if (!want.length) return false;
  const have = words(postTitle);
  for (const w of want) if (!have.includes(w)) return false;
  if (year && /^\d{4}$/.test(String(year))) {
    if (!String(postTitle || '').includes(String(year))) return false;
  }
  return true;
}

/** v5.2 the ONE identity+episode admission rule every Lankan adapter applies
 *  before a row may exist at all. Returns the stamped fields on accept, null
 *  on reject (with the reject reason traced for the troubleshoot log).
 *    1. IMDb gate — when the post prints tt ids, the requested id must be there;
 *    2. Title gate — only when NO ids are printed: strongTitleMatch (all
 *       stopword-filtered tokens, sequel-number-aware, year-equal);
 *    3. Episode gate — for an episode request, 'mismatch' rows are rejected
 *       outright; 'unproven' rows are stamped (never outrank 'exact' rows and
 *       are omitted from episode listings by the caller).
 *  A post with NO identity evidence whatsoever can never pass. */
function lankanAdmission(env, source, postTexts, imdb, ids, title, year, season, episode) {
  const joined = [].concat(postTexts || []).filter(Boolean).join(' ');
  // 1. IMDb gate — v5.2.1: a page printing SEVERAL distinct tt ids (an index
  //    page listing many movies) is only admitted for the requested id when
  //    the title ALSO matches: a foreign post that merely PRINTS our id (in a
  //    "related" list) can no longer hijack the slot.
  if (imdb && ids && ids.length) {
    const uniq = [...new Set(ids)];
    if (uniq.indexOf(imdb) < 0) {
      noteTrace(env, source, 'reject', 'post prints tt ids ' + uniq.slice(0, 3).join(',') + ' but not the requested ' + imdb);
      return null;
    }
    if (uniq.length > 1) {
      const m = strongTitleMatch(joined, title, year);
      if (!m.ok) {
        noteTrace(env, source, 'reject', 'multi-id page (' + uniq.length + ' ids) and the title gate failed: ' + m.reason);
        return null;
      }
    }
    return { identity: 'imdb' };
  }
  // 2. strong title+year fallback (only when the post prints NO id at all)
  if (imdb) {
    const m = strongTitleMatch(joined, title, year);
    if (!m.ok) {
      noteTrace(env, source, 'reject', 'no tt id printed and the title fallback failed: ' + m.reason);
      return null;
    }
    noteTrace(env, source, 'accept', 'no tt id printed — strong title+year fallback: ' + m.reason);
    return { identity: 'title+year' };
  }
  noteTrace(env, source, 'reject', 'no identity evidence (no tt id printed, no requested id to match)');
  return null;
}

/** Search piratelk's WP REST API (bypasses its Cloudflare search wall). */
export async function pirateLkSourceSearch(imdb, season, episode, title, env, year) {
  if (sourceBreakerRemaining('piratelk') > 0) return [];
  const base = siteBaseOf(env, 'PIRATELK_BASE', 'https://piratelk.com');
  const q = searchableTitle(title) || String(imdb || '').replace(/^tt/, '');
  if (!q) return [];
  if (await robotsDisallowsAll(base)) return [];
  try {
    // v5.1: every redirect hop re-validated (same-host https) + 5 MB capped read
    const res = await fetchPinnedPage(base + '/wp-json/wp/v2/posts?search=' + encodeURIComponent(q) + '&per_page=10',
      { 'User-Agent': BROWSER_UA, Accept: 'application/json' }, SOURCE_TIMEOUT_MS);
    noteSink(env, 'piratelk.com', res.status);
    if (res.status >= 500 || res.status === 403) { tripSourceBreaker('piratelk'); return []; }
    if (res.status !== 200) return [];
    let posts;
    try { posts = JSON.parse(await readPageText(res)); } catch (e) { return []; }
    if (!Array.isArray(posts)) return [];
    const out = [];
    for (const p of posts) {
      const html = String((p && p.content && p.content.rendered) || '');
      const ids = html.match(/tt\d{7,9}/g) || [];
      const dl = (html.match(/href="([^"]*\/download\/[^"]*)"/) || [])[1] || '';
      if (!dl) continue;
      const dlUrl = dl.replace(/&amp;/g, '&');
      if (!pirateLkAllowedUrl(dlUrl)) continue;
      const slug = String((p && p.slug) || '');
      const name = String((p && p.title && p.title.rendered) || slug)
        .replace(/&#8211;|&#8212;/g, '-').replace(/<[^>]+>/g, '')
        .replace(/\s*සිංහල.*$/, '').replace(/\s+/g, ' ').trim();
      // v5.2: the unified identity admission (imdb gate / strong title+year)
      const admit = lankanAdmission(env, 'piratelk', [name, slug], imdb, ids, title, year, season, episode);
      if (!admit) continue;
      // v5.2: the episode gate (a mismatched episode row never exists)
      const gate = episodeGateOf([name, slug, html.slice(0, 2000)], season, episode);
      if (gate === 'mismatch') {
        noteTrace(env, 'piratelk', 'reject', 'episode evidence contradicts S' + season + 'E' + episode + ' in "' + (name || slug).slice(0, 60) + '"');
        continue;
      }
      noteTrace(env, 'piratelk', 'accept', (name || slug).slice(0, 60) + ' → episode ' + gate + ', identity ' + admit.identity);
      out.push({
        provider: 'piratelk', id: 'piratelk:' + (slug || dlUrl), url: dlUrl, lang: 'sin',
        release: name || 'PirateLK Sinhala', fileName: (name || 'PirateLK') + '.srt',
        ai: false, downloads: 0, hearingImpaired: false, tier: 0,
        identity: admit.identity, episodeGate: gate,
        forced: looksForcedOrHi(name + ' ' + slug), fps: fpsEvidenceOf(name + ' ' + slug),
      });
    }
    return out;
  } catch (e) {
    tripSourceBreaker('piratelk'); // timeout / network failure → 10-min cooldown
    return [];
  }
}

// ── zoom.lk — /sub-download/<id> interstitial zips (robots: /dlm_uploads only) ─

/** Only https zoom.lk /sub-download/<digits> links are ever emitted or fetched. */
export function zoomLkAllowedUrl(raw) {
  try {
    const u = new URL(String(raw));
    return u.protocol === 'https:' && u.hostname.toLowerCase() === 'zoom.lk' && /^\/sub-download\/\d+\/?$/.test(u.pathname);
  } catch (e) { return false; }
}

const ZOOM_MAX_POSTS = 2; // v5.1: 3 → 2 post pages — the cold-cache subrequest budget
const TOKEN_RE_WORDS = (s) =>
  String(s || '').toLowerCase().replace(/[._%]+/g, ' ').replace(/[^\p{L}\p{N}\s-]/gu, ' ')
    .split(/[\s-]+/).filter((t) => t.length > 2 && !/^\d{4}$/.test(t));

/** `?s=` HTML search → ≤2 post pages → /sub-download/<id>. */
export async function zoomLkSourceSearch(imdb, season, episode, title, env, year) {
  if (sourceBreakerRemaining('zoomlk') > 0) return [];
  const base = siteBaseOf(env, 'ZOOMLK_BASE', 'https://zoom.lk');
  const q = searchableTitle(title) || String(imdb || '').replace(/^tt/, '');
  if (!q) return [];
  if (await robotsDisallowsAll(base)) return [];
  try {
    // v5.1: pinned same-host redirect validation + capped page reads
    const res = await fetchPinnedPage(base + '/?s=' + encodeURIComponent(q),
      { 'User-Agent': BROWSER_UA, 'Accept-Language': 'en-US,en;q=0.9' }, SOURCE_TIMEOUT_MS);
    noteSink(env, 'zoom.lk', res.status);
    if (res.status >= 500 || res.status === 403) { tripSourceBreaker('zoomlk'); return []; }
    if (res.status !== 200) return [];
    const html = await readPageText(res);
    if (looksLikeChallenge(html)) { tripSourceBreaker('zoomlk'); return []; }
    // v5.2 FIX (newly found, beyond the prior audit): the v5.1 port of repo B's
    // zoom adapter lost the trailing slash of the post-link regex — the pattern
    // demanded a literal "g" at the end of the URL (`…{8,}\/g/g`), so it could
    // NEVER match a real https://zoom.lk/<slug>/ link and the zoom leg silently
    // returned [] on the live site even when posts existed. The slash is back.
    const postLinks = [...new Set(html.match(/https:\/\/zoom\.lk\/[a-z0-9%.-]{8,}\//g) || [])]
      .filter((u) => /sinhala|subtitle|sub\b/i.test(decodeURIComponent(u))).slice(0, ZOOM_MAX_POSTS);
    const want = new Set(TOKEN_RE_WORDS(q));
    const out = [];
    for (const u of postLinks) {
      const pr = await fetchPinnedPage(u, { 'User-Agent': BROWSER_UA }, SOURCE_TIMEOUT_MS).catch(() => null);
      if (!pr || pr.status !== 200) continue;
      const page = await readPageText(pr).catch(() => '');
      const id = (page.match(/href=['"]https:\/\/zoom\.lk\/sub-download\/(\d+)['"]/) || [])[1];
      if (!id) continue;
      let postTitle = '';
      try {
        postTitle = decodeURIComponent(u).split('/').filter(Boolean).pop().replace(/-sinhala-subtitle.*/, '').replace(/-/g, ' ');
      } catch (e) { postTitle = u; }
      // v5.2 FIX (the ZoomLK gate bypass): a ONE-token overlap no longer
      // suffices — EVERY searchable token of the QUERY must appear in the post
      // slug (stopword-filtered; sequel numbers count as tokens). Extra words
      // in the slug ("season", "bluray") are fine; a MISSING query word never is.
      // This is the cheap first pass; the full identity gate runs below.
      if (want.size) {
        const have = new Set(TOKEN_RE_WORDS(postTitle));
        let missing = null;
        for (const t of want) { if (!have.has(t)) { missing = t; break; } }
        if (missing) {
          noteTrace(env, 'zoomlk', 'reject', 'slug lacks the query token "' + missing + '": "' + postTitle.slice(0, 60) + '"');
          continue; // never surface another movie
        }
      }
      // v5.2 FIX: the strict IMDb gate zoom never had — when the post page
      // prints tt ids, the REQUESTED id must be among them (the v5.1 bug let a
      // foreign post that printed another tt id pass on one shared token).
      const ids = page.match(/tt\d{7,9}/g) || [];
      const admit = lankanAdmission(env, 'zoomlk', [postTitle, page.slice(0, 2000)], imdb, ids, title, year, season, episode);
      if (!admit) continue;
      // v5.2: the episode gate (a mismatched episode row never exists)
      const gate = episodeGateOf([postTitle, page.slice(0, 2000)], season, episode);
      if (gate === 'mismatch') {
        noteTrace(env, 'zoomlk', 'reject', 'episode evidence contradicts S' + season + 'E' + episode + ' in "' + postTitle.slice(0, 60) + '"');
        continue;
      }
      noteTrace(env, 'zoomlk', 'accept', postTitle.slice(0, 60) + ' → episode ' + gate + ', identity ' + admit.identity);
      out.push({
        provider: 'zoomlk', id: 'zoomlk:' + id, url: 'https://zoom.lk/sub-download/' + id, lang: 'sin',
        release: postTitle || 'Zoom Sinhala', fileName: (postTitle || 'Zoom') + '.srt',
        ai: false, downloads: 0, hearingImpaired: false, tier: 0,
        identity: admit.identity, episodeGate: gate,
        forced: looksForcedOrHi(postTitle), fps: fpsEvidenceOf(postTitle),
      });
      if (out.length >= ZOOM_MAX_POSTS) break;
    }
    return out;
  } catch (e) {
    tripSourceBreaker('zoomlk');
    return [];
  }
}

// ── baiscope.lk + subz.lk — best-effort WordPress adapters (degrade to []) ────
const WP_SITES = [
  { host: 'baiscope.lk', provider: 'baiscope', baseVar: 'BAISCOPE_BASE' },
  { host: 'subz.lk', provider: 'subz', baseVar: 'SUBZ_BASE' },
];

/** Only https <host> links ending .srt/.zip or /download/ paths are emitted. */
function wpAllowedUrl(host, raw) {
  try {
    const u = new URL(String(raw));
    if (u.protocol !== 'https:' || u.hostname.toLowerCase() !== host) return false;
    if (u.username || u.password) return false;
    return /\.(srt|zip)(\?|$)/i.test(u.pathname + u.search) || /\/download\//i.test(u.pathname);
  } catch (e) { return false; }
}

/** Generic WordPress `?s=` search → ≤2 post pages → download links + tt check. */
async function wpSiteSourceSearch(env, site, imdb, season, episode, title, year) {
  if (sourceBreakerRemaining(site.provider) > 0) return [];
  const base = siteBaseOf(env, site.baseVar, 'https://' + site.host);
  const q = searchableTitle(title);
  if (!q) return [];
  if (await robotsDisallowsAll(base)) return [];
  try {
    // v5.1: pinned same-host redirect validation + capped page reads
    const res = await fetchPinnedPage(base + '/?s=' + encodeURIComponent(q),
      { 'User-Agent': BROWSER_UA, 'Accept-Language': 'en-US,en;q=0.9' }, SOURCE_TIMEOUT_MS);
    noteSink(env, site.host, res.status);
    if (res.status >= 500 || res.status === 403) { tripSourceBreaker(site.provider); return []; }
    if (res.status !== 200) return [];
    const html = await readPageText(res);
    if (looksLikeChallenge(html)) { tripSourceBreaker(site.provider); return []; }
    const postLinks = [...new Set(html.match(new RegExp('https://' + site.host.replace(/\./g, '\\.') + '/[a-z0-9%_-]{6,}/', 'g')) || [])].slice(0, 2);
    const out = [];
    for (const u of postLinks) {
      const pr = await fetchPinnedPage(u, { 'User-Agent': BROWSER_UA }, SOURCE_TIMEOUT_MS).catch(() => null);
      if (!pr || pr.status !== 200) continue;
      const page = await readPageText(pr).catch(() => '');
      const ids = page.match(/tt\d{7,9}/g) || [];
      let postTitle = '';
      try { postTitle = decodeURIComponent(u).split('/').filter(Boolean).pop().replace(/-/g, ' ').slice(0, 60); } catch (e) { postTitle = ''; }
      // v5.2: the unified identity admission (imdb gate / strong title+year)
      const admit = lankanAdmission(env, site.provider, [postTitle, page.slice(0, 2000)], imdb, ids, title, year, season, episode);
      if (!admit) continue;
      // v5.2: the episode gate (a mismatched episode row never exists)
      const gate = episodeGateOf([postTitle, page.slice(0, 2000)], season, episode);
      if (gate === 'mismatch') {
        noteTrace(env, site.provider, 'reject', 'episode evidence contradicts S' + season + 'E' + episode + ' in "' + postTitle.slice(0, 60) + '"');
        continue;
      }
      const link = (page.match(new RegExp('href="([^"]+(?:\\.srt|\\.zip|/download/)[^"]*)"', 'i')) || [])[1] || '';
      if (!link) continue;
      const dlUrl = link.replace(/&amp;/g, '&');
      if (!wpAllowedUrl(site.host, dlUrl)) continue;
      noteTrace(env, site.provider, 'accept', postTitle.slice(0, 60) + ' → episode ' + gate + ', identity ' + admit.identity);
      out.push({
        provider: site.provider, id: site.provider + ':' + dlUrl.slice(-48), url: dlUrl, lang: 'sin',
        release: postTitle || site.provider, fileName: (postTitle || site.provider) + '.srt',
        ai: false, downloads: 0, hearingImpaired: false, tier: 0,
        identity: admit.identity, episodeGate: gate,
        forced: looksForcedOrHi(postTitle), fps: fpsEvidenceOf(postTitle),
      });
      if (out.length >= 2) break;
    }
    return out;
  } catch (e) {
    tripSourceBreaker(site.provider);
    return [];
  }
}

export async function baiscopeSourceSearch(env, imdb, season, episode, title, year) {
  return wpSiteSourceSearch(env, WP_SITES[0], imdb, season, episode, title, year);
}
export async function subzLkSourceSearch(env, imdb, season, episode, title, year) {
  return wpSiteSourceSearch(env, WP_SITES[1], imdb, season, episode, title, year);
}

// ── TheSubtitleDB — no key; ai_transcribed (Whisper) files ranked last ───────

/** SubOs.java:206-217 — an OpenSubtitles /B code as TheSubtitleDB's ISO-2. */
function tsdbCode(osCode) {
  const odd = { pob: 'pb', ger: 'de', fre: 'fr', dut: 'nl', chi: 'zh', cze: 'cs', rum: 'ro', per: 'fa', slo: 'sk', may: 'ms', scc: 'sr', alb: 'sq', arm: 'hy', baq: 'eu', bur: 'my', geo: 'ka', ice: 'is', mac: 'mk', wel: 'cy', gre: 'el', ell: 'el', sin: 'si', tam: 'ta', eng: 'en', hin: 'hi', spa: 'es', kor: 'ko', jpn: 'ja' };
  const c = String(osCode || '').toLowerCase().trim();
  if (odd[c]) return odd[c];
  for (const l of Object.values(LANGUAGES)) if (l.osCode === c) return l.code;
  return c.length === 2 ? c : '';
}

/** SubOs.java:103-126 — by-imdb lookup, machine-made (ai) results kept, last.
 *  v5.3 (Owner Fix 4): TSDB answers GARBAGE rows for ids it does not know
 *  (live-proven: tt9999999 answered a "Rich Man Poor Woman" file under an
 *  EMPTY title.name). Rows are only admitted when TSDB itself names the
 *  title, and that name must be the requested title (strictNameMatch — no
 *  subtitle for a different movie with a similar name). */
export async function theSubtitleDbSearch(env, imdb, season, episode, osCode, title, year) {
  const code = tsdbCode(osCode);
  if (!/^tt\d{4,10}$/.test(String(imdb || '')) || !code) return [];
  const url = siteBaseOf(env, 'TSDB_BASE', 'https://api.thesubtitledb.org') + '/v1/by-imdb/' + imdb
    + (season > 0 ? '/season/' + season + (episode > 0 ? '/episode/' + episode : '') : '')
    + '?lang=' + encodeURIComponent(code) + '&limit=50';
  // v5.1: pinned same-host redirect validation + capped read
  const res = await fetchPinnedPage(url, { 'User-Agent': SUBDL_UA, Accept: 'application/json' }, SOURCE_TIMEOUT_MS);
  noteSink(env, 'api.thesubtitledb.org', res.status);
  if (!res.ok) return [];
  let j = null;
  try { j = JSON.parse(await readPageText(res)); } catch (e) { j = null; }
  // v5.3 (Owner Fix 4): when TSDB's answer carries a title object, it must be
  // NAMED and it must be the requested title. TSDB answers GARBAGE rows for
  // ids it does not know, under an EMPTY title.name (live-proven: tt9999999
  // answered a "Rich Man Poor Woman" file). A response with no title object
  // at all is treated permissively (defence in depth only, never a rejection
  // of good rows on a shape change upstream).
  if (j && j.title) {
    const tName = String(j.title.name || '').trim();
    if (!tName) {
      noteTrace(env, 'thesubtitledb', 'reject', 'answer carries an empty title.name — an id TSDB does not know (garbage rows)');
      return [];
    }
    if (title) {
      const m = strictNameMatch(tName, title, year);
      if (!m.ok) {
        noteTrace(env, 'thesubtitledb', 'reject', 'title.name "' + tName.slice(0, 60) + '" is not the requested title: ' + m.reason);
        return [];
      }
    }
  }
  const items = j && j.subtitles && Array.isArray(j.subtitles.items) ? j.subtitles.items : [];
  const out = [];
  for (const o of items) {
    const dl = String((o && o.download_url) || '');
    if (!dl) continue;
    // SubOs.java:112: only https download URLs — with the documented test/lab
    // exception for an explicit loopback mirror (the same pattern every other
    // upstream base override uses; production answers are always https).
    if (!(dl.startsWith('https://') || /^http:\/\/(localhost|127\.0\.0\.1|\[::1\])(:|\/)/.test(dl))) continue;
    const fmt = String((o && o.format) || 'srt').toLowerCase();
    if (fmt && !/^(srt|ass|ssa|vtt)$/.test(fmt)) continue;
    const ai = !!(o && (o.ai_transcribed === true || (o.ai !== undefined && o.ai !== null && String(o.ai) !== '')));
    const release = String((o && o.release_name) || 'TheSubtitleDB');
    out.push({
      provider: 'thesubtitledb', id: 'tsdb:' + dl.slice(-48), url: dl, lang: String(osCode).toLowerCase(),
      release, fileName: release + (fmt === 'srt' ? '.srt' : '.' + fmt),
      ai, downloads: 0, hearingImpaired: !!(o && o.hearing_impaired), tier: ai ? 2 : 1,
      // v5.3 (Owner Fix 3): 'exact' is decided by the FILE NAME's episode
      // evidence (the central stamp below), never by API trust alone — the
      // upstream API scoping was proven to answer an S01E01-named file for
      // an S01E02 query (Breaking Bad, live 2026-12-09).
      identity: 'imdb-exact',
      forced: looksForcedOrHi(release), fps: fpsEvidenceOf(release),
    });
  }
  out.sort((a, b) => Number(a.ai) - Number(b.ai)); // SubOs.java:124 — ai last, stable
  return out;
}

// ── Subsource — the viewer's own key (SubOs.java:159-196) ────────────────────

/** SubOs.java:160 — Subsource's language naming (sinhala, tamil, english…). */
function subsourceName(osCode) {
  const map = { sin: 'sinhala', tam: 'tamil', eng: 'english', hin: 'hindi', spa: 'spanish', fre: 'french', kor: 'korean', jpn: 'japanese' };
  return map[String(osCode || '').toLowerCase()] || '';
}

/** SubFetch.java:137-139 — this episode's file name inside a season zip
 * (JS has no inline (?i) flags: the case-insensitivity is the RegExp 'i' flag). */
function episodeRe(season, episode) {
  return new RegExp('s0*' + season + '[ ._-]*e0*' + episode + '(?!\\d)|(?<!\\d)' + season + 'x0*' + episode
    + '(?!\\d)|(?:^|[ ._(\\[-])e(?:p(?:isode)?)?[ ._-]*0*' + episode + '(?!\\d)|^0*' + episode + '(?!\\d)[ ._-]', 'i');
}

export async function subsourceSearch(env, imdb, season, episode, osCode, apiKey) {
  if (!apiKey) return [];
  const name = subsourceName(osCode);
  if (!name || !/^tt\d{4,10}$/.test(String(imdb || ''))) return [];
  const searchUrl = 'https://api.subsource.net/api/v1/movies/search?searchType=imdb&imdb=' + imdb
    + (season > 0 ? '&type=series&season=' + season : '&type=movie') + '&api_key=' + encodeURIComponent(apiKey);
  const sr = await fetchPinnedPage(searchUrl, { 'User-Agent': SUBDL_UA, Accept: 'application/json' }, SOURCE_TIMEOUT_MS);
  noteSink(env, 'api.subsource.net', sr.status);
  if (!sr.ok) return [];
  let sj = null;
  try { sj = JSON.parse(await readPageText(sr)); } catch (e) { sj = null; }
  const titles = sj && Array.isArray(sj.data) ? sj.data : [];
  let id = -1;
  for (let i = 0; i < titles.length && id < 0; i++) {
    const t = titles[i];
    if (t && (season > 0 ? Number(t.season) === season : (t.season === undefined || t.season === null || Number(t.season) === 0))) id = Number(t.movieId);
  }
  if (id < 0) return [];
  const listUrl = 'https://api.subsource.net/api/v1/subtitles?movieId=' + id + '&language=' + encodeURIComponent(name) + '&limit=100&sort=popular&api_key=' + encodeURIComponent(apiKey);
  const lr = await fetchPinnedPage(listUrl, { 'User-Agent': SUBDL_UA, Accept: 'application/json' }, SOURCE_TIMEOUT_MS);
  if (!lr.ok) return [];
  let lj = null;
  try { lj = JSON.parse(await readPageText(lr)); } catch (e) { lj = null; }
  const subs = lj && Array.isArray(lj.data) ? lj.data : [];
  const mine = season > 0 ? episodeRe(season, episode) : null;
  const any = /s\d+[ ._-]*e\d+|\d+x\d+/i;
  const out = [];
  for (const o of subs) {
    if (!o || Number(o.subtitleId) <= 0) continue;
    const info = Array.isArray(o.releaseInfo) ? o.releaseInfo.map(String) : [];
    let release = info[0] || '';
    if (mine) {
      let hit = false, other = false;
      for (const k of info) {
        if (mine.test(k)) { hit = true; release = k; }
        else if (any.test(k)) other = true;
      }
      if (!hit && (other || Number(o.files || 1) < 2)) continue;
    }
    out.push({
      provider: 'subsource', id: 'subsource:' + o.subtitleId,
      // v5.2.1 (Muse G): KEYLESS download URL — the api_key is injected into
      // the outgoing request at fetch time and never rides in rows, tokens,
      // the fleet cache or anything a user can copy.
      url: 'https://api.subsource.net/api/v1/subtitles/' + o.subtitleId + '/download',
      lang: String(osCode).toLowerCase(), release: release || 'Subsource ' + o.subtitleId,
      fileName: (release || 'Subsource ' + o.subtitleId).replace(/\.srt$/, '') + '.srt',
      ai: false, downloads: Math.max(0, Number(o.downloads || 0)), hearingImpaired: !!o.hearingImpaired, tier: 1,
      // v5.3 (Owner Fix 3): same rule as every API source — the file name
      // decides 'exact', the central stamp enforces it.
      identity: 'imdb-exact',
      forced: looksForcedOrHi(release), fps: fpsEvidenceOf(release),
    });
  }
  return out;
}

// ─────────────────────────────────────────────────────────────────────────────
// the fleet — everything in parallel, every leg bounded, nothing ever throws
// ─────────────────────────────────────────────────────────────────────────────

/** The provider registry (public listing + tests). */
export function sourceFleet() {
  return [
    { id: 'piratelk', label: 'piratelk.com', tier: 'lankan', key: false },
    { id: 'zoomlk', label: 'zoom.lk', tier: 'lankan', key: false },
    { id: 'baiscope', label: 'baiscope.lk', tier: 'lankan', key: false },
    { id: 'subz', label: 'subz.lk', tier: 'lankan', key: false },
    { id: 'opensubtitles', label: 'OpenSubtitles', tier: 'global', key: false },
    { id: 'stremio', label: 'OpenSubtitles (Stremio addon)', tier: 'global', key: false },
    { id: 'thesubtitledb', label: 'TheSubtitleDB (incl. Whisper ai)', tier: 'global', key: false },
    { id: 'subdl', label: 'SubDL', tier: 'global', key: true },
    { id: 'subsource', label: 'Subsource', tier: 'global', key: true },
  ];
}

function subdlCodesFor(osCodes) {
  const out = [];
  for (const os of osCodes) {
    const l = Object.values(LANGUAGES).find((x) => x.osCode === String(os).toLowerCase());
    if (l) out.push(l.subdlCode);
  }
  return out;
}

/**
 * Search EVERY human source for `wantOsCodes` (['sin','tam','eng'] for the
 * AnantPlay listing; the pivot order for a translation source).
 * q: { type, imdb, season, episode, title, year, wantOsCodes,
 *      subdlKey, subsourceKey, fresh, fastOnly }  → { byLang: {sin:[],tam:[],eng:[]}, failed: [] }
 * Never throws: a dead source lands in `failed` and everything else still runs.
 * v5.1 `fastOnly`: the PIVOT path probes ONLY the fast global APIs
 * (TheSubtitleDB + the Stremio addon — 2 subrequests), never the 4 Lankan WP
 * sites and never key-gated SubDL/Subsource: the 50-subrequest budget is the
 * hard wall the v5.0 "no-source" lie died on (Phase 1).
 */
export async function searchHumanSubs(env, q) {
  const type = q && q.type === 'series' ? 'series' : 'movie';
  const imdb = /^tt\d{4,10}$/.test(String(q && q.imdb || '')) ? q.imdb : null;
  const season = type === 'series' ? Math.max(0, Number(q && q.season) || 0) : 0;
  const episode = type === 'series' ? Math.max(0, Number(q && q.episode) || 0) : 0;
  const title = String((q && q.title) || '').slice(0, 120);
  const year = String((q && q.year) || '').slice(0, 4);
  const want = (Array.isArray(q && q.wantOsCodes) ? q.wantOsCodes : ['sin', 'tam', 'eng']).map(String);
  const fastOnly = !!(q && q.fastOnly);
  const subdlKey = String((env && env.SUBDL_API_KEY) || (q && q.subdlKey) || '').trim();
  const subsourceKey = String((env && env.SUBSOURCE_API_KEY) || (q && q.subsourceKey) || '').trim();
  const byLang = {};
  for (const os of want) byLang[os] = [];
  if (!imdb) return { byLang, failed: [] };
  const failed = [];

  const legs = [];
  // Lankan WP sites: Sinhala only, only with a searchable title, never in the
  // fast pivot path, and each one behind its 10-minute circuit breaker
  if (!fastOnly && want.indexOf('sin') >= 0 && title) {
    const lankan = [
      ['piratelk', () => pirateLkSourceSearch(imdb, season, episode, title, env, year)],
      ['zoomlk', () => zoomLkSourceSearch(imdb, season, episode, title, env, year)],
      ['baiscope', () => baiscopeSourceSearch(env, imdb, season, episode, title, year)],
      ['subz', () => subzLkSourceSearch(env, imdb, season, episode, title, year)],
    ];
    for (const [id, fn] of lankan) {
      if (sourceBreakerRemaining(id) > 0) {
        recordEvent('source', id, 'cooldown', null, 0, 'circuit breaker: 10-min cooldown active');
        continue; // zero subrequests while the breaker is open
      }
      legs.push([id, fn]);
    }
  }
  // OpenSubtitles legacy REST: v5.1 LIVE-PROVEN — the comma form is HTTP 400,
  // so openSubsSearch fires ONE request per wanted code (SubOs.java parity)
  if (!fastOnly) {
    legs.push(['opensubtitles', () => openSubsSearch(imdb, season, episode, null, want, env, SOURCE_TIMEOUT_MS)]);
    // OpenSubtitles through the Stremio addon: one call, normalized by the lib
    legs.push(['stremio', () => stremioOsSearch(type, imdb, season, episode, want, env, SOURCE_TIMEOUT_MS)]);
  } else {
    // the fast pivot path still gets the Stremio addon (1 subrequest, no key)
    legs.push(['stremio', () => stremioOsSearch(type, imdb, season, episode, want, env, SOURCE_TIMEOUT_MS)]);
  }
  // TheSubtitleDB: one call per language
  for (const os of want) {
    legs.push(['thesubtitledb', () => theSubtitleDbSearch(env, imdb, season, episode, os, title, year)]);
  }
  // SubDL / Subsource: the viewer's own key, one call per language
  if (!fastOnly && subdlKey) {
    const codes = subdlCodesFor(want);
    const osOf = {};
    want.forEach((os, i) => { if (codes[i]) osOf[codes[i]] = os; });
    legs.push(['subdl', async () => {
      const all = [];
      for (const code of codes) {
        const rows = await subdlSearch(imdb, season, episode, null, subdlKey, [code], SOURCE_TIMEOUT_MS);
        for (const r of rows) {
          // v5.1: SubDL answers with full names ("english") or 2-letter codes —
          // normalized against the code we ASKED for. NEVER a 'sin' default.
          const os = normalizeSubdlLang(r.lang, osOf[code]);
          all.push({ ...r, lang: os, tier: 1, ai: false });
        }
      }
      return all;
    }]);
  }
  if (!fastOnly && subsourceKey) {
    for (const os of want) {
      legs.push(['subsource', () => subsourceSearch(env, imdb, season, episode, os, subsourceKey)]);
    }
  }

  const settled = await Promise.allSettled(legs.map(([, fn]) => fn()));
  settled.forEach((r, i) => {
    const name = legs[i][0];
    if (r.status === 'fulfilled') {
      const hits = (r.value || []).filter((h) => h && h.url).length;
      // bounded diagnostic ring (last 25 events — /api/diag Tab 4)
      recordEvent('source', name, hits ? 'ok' : 'empty', null, 0, hits + ' hits');
      for (const hit of r.value || []) {
        if (!hit || !hit.url) continue;
        const os = String(hit.lang || '').toLowerCase();
        if (byLang[os]) byLang[os].push(hit);
      }
    } else {
      const msg = String((r.reason && r.reason.message) || r.reason).slice(0, 80);
      recordEvent('source', name, 'error', null, 0, msg);
      failed.push(name + ': ' + msg);
    }
  });
  // v5.2: central stamps for the API-scoped sources (their searches run by
  // imdb id — identity is exact by construction; the episode gate depends on
  // whether the API query actually filtered the episode)
  // v5.3 (Owner Fix 3 — LIVE-PROVEN 2026-12-09): API trust NO LONGER decides
  // the episode gate. The OpenSubtitles legacy API, queried episode-scoped for
  // Breaking Bad S01E02, answered a file named "Breaking_Bad_S01E01_Pilot_…"
  // — the pre-v5.3 stamp marked it 'exact' and the wrong-episode file was
  // listed (and ranked) inside the S01E02 results. Now EVERY API row's gate
  // is decided by the row's OWN name evidence:
  //   · a name that contradicts the requested S/E → the row is DROPPED;
  //   · a name that proves the requested S/E → 'exact';
  //   · a name with no episode evidence (a season pack / a bare movie name)
  //     → 'unproven' (excluded from episode listings by the caller; the
  //       episode-exact auto-translated entry serves instead).
  const episodeScoped = season > 0 && episode > 0;
  const apiSources = new Set(['opensubtitles', 'stremio-opensubtitles', 'thesubtitledb', 'subdl', 'subsource']);
  for (const os of want) {
    const kept = [];
    for (const row of byLang[os]) {
      if (!apiSources.has(row.provider)) { kept.push(row); continue; }
      if (!row.identity) row.identity = 'imdb-exact';
      if (row.forced === undefined) row.forced = looksForcedOrHi(row.release || row.fileName || '');
      if (row.fps === undefined) row.fps = fpsEvidenceOf(row.release || row.fileName || '');
      if (season === 0) {
        row.episodeGate = undefined;
      } else {
        const gate = episodeGateOf([String(row.release || ''), String(row.fileName || '')], season, episode);
        if (episodeScoped && gate === 'mismatch') {
          noteTrace(env, row.provider, 'reject', 'release name contradicts S' + season + 'E' + episode
            + ': "' + String(row.release || row.fileName || '').slice(0, 60) + '"');
          recordEvent('source', row.provider, 'episode-reject', null, 0,
            'release name contradicts S' + season + 'E' + episode + ': ' + String(row.release || row.fileName || '').slice(0, 60));
          continue;   // a wrong-episode row NEVER exists
        }
        row.episodeGate = gate === 'exact' ? 'exact' : 'unproven';
      }
      kept.push(row);
    }
    byLang[os] = kept;
    byLang[os] = dedupeAndRank(byLang[os], { type, season, episode });
  }
  return { byLang, failed };
}

/**
 * Dedupe (URL + normalized release) and rank with the v5.2 IDENTITY DISCIPLINE:
 *   1. episode-proven rows beat episode-unproven rows (episode requests only);
 *   2. identity-exact rows (imdb / imdb-exact) beat title+year fallbacks;
 *   3. Lankan human (tier 0) → global human (tier 1) → ai (tier 2);
 *   4. forced/HI-suspect rows sink to the bottom of their tier;
 *   5. downloads decide ties only — popularity NEVER beats correctness.
 * THE IRRELEVANCE CUT-OFF: for an episode request a 'mismatch' row is dropped
 * entirely, and a Lankan row carrying NO identity stamp (a pre-v5.2 cached
 * artifact or a future adapter bug) is dropped entirely — junk must vanish so
 * the correct English-translation fallback can happen, never outrank truth.
 * v5.3 (Owner Fix 8): the release dedupe key is NORMALIZED — lowercase, ANY
 * trailing container extension stripped (.srt/.ass/.ssa/.vtt/.zip/.avi/.mkv/
 * .mp4/.mpg/.rar/.sub), dots and underscores folded to spaces. The v5.2 key
 * only stripped four subtitle extensions, so the SAME release arriving as
 * "Release-GRP" and "Release-GRP.avi" stayed as two rows and AnantPlay's
 * auto-pick could land on the broken twin (live-proven on Shawshank: the
 * FXG file listed TWICE — a dead dl.opensubtitles.org twin above a working
 * TheSubtitleDB twin).
 * opts: { type, season, episode } — omit for the plain dedupe+sort behaviour.
 */
export function dedupeAndRank(rows, opts) {
  const o = opts || {};
  const isEpisode = o.type === 'series' && Number(o.season) > 0 && Number(o.episode) > 0;
  const gateRank = (r) => (isEpisode ? (r.episodeGate === 'exact' ? 0 : 1) : 0);
  const identRank = (r) => (r.identity === 'imdb' || r.identity === 'imdb-exact' ? 0 : 1);
  // v5.2.1 (Muse Blocker B): SORT FIRST, then dedupe. The v5.2 order deduped
  // in arrival order — an ai row or a worse duplicate arriving BEFORE a better
  // one silently evicted the better row. Now the comparator decides first and
  // the FIRST surviving row of a duplicate pair is by definition the better.
  const eligible = (rows || []).filter((r) => {
    if (!r || !r.url) return false;
    // the irrelevance cut-off (episode requests)
    if (isEpisode && r.episodeGate === 'mismatch') return false;
    // a Lankan row with NO identity evidence at all never exists (defence in
    // depth against stale pre-v5.2 caches / future adapter regressions)
    if (r.tier === 0 && !r.identity) return false;
    return true;
  });
  eligible.sort((a, b) =>
    (gateRank(a) - gateRank(b)) ||
    (identRank(a) - identRank(b)) ||
    (Number(a.tier ?? 1) - Number(b.tier ?? 1)) ||
    (Number(a.forced ? 1 : 0) - Number(b.forced ? 1 : 0)) ||
    (Number(b.downloads || 0) - Number(a.downloads || 0)));
  const seenUrl = new Set();
  const seenRelease = new Set();
  const out = [];
  for (const r of eligible) {
    if (seenUrl.has(r.url)) continue;
    const rel = releaseKeyOf(r);
    if (rel && seenRelease.has(rel)) continue;
    seenUrl.add(r.url);
    if (rel) seenRelease.add(rel);
    out.push(r);
  }
  return out;
}

/** v5.3: the NORMALIZED release fingerprint — same release, same key, whatever
 *  container suffix or dot/underscore spelling it arrived with. */
function releaseKeyOf(r) {
  return String(r.release || r.fileName || '')
    .toLowerCase()
    .replace(/\.(srt|ass|ssa|vtt|zip|avi|mkv|mp4|mpg|mpeg|rar|sub)(?:[?#].*)?$/, '')
    .replace(/[._]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

// ── the 6 h per-title human-search cache (hum:<type>:<imdb>:<s>:<e>) ─────────

function memStore() {
  const k = '__anantplay_si_jobs';
  if (!globalThis[k]) globalThis[k] = new Map();
  return globalThis[k];
}
function kvGetLocal(env, key) {
  // v5.2 FIX (newly found): this used to return a BARE null on a KV-less env,
  // and the caller did `get(key).catch(...)` — a null .catch threw TypeError,
  // crashing the pure listing route (500) whenever SUBS_KV was not bound (the
  // documented degraded mode). Always return a Promise.
  if (env && env.SUBS_KV) return Promise.resolve(env.SUBS_KV.get(key));
  const v = memStore().get(key);
  return Promise.resolve(v === undefined ? null : v);
}
const HUM_TTL_S = 6 * 3600;
/** v5.2: the search-result schema version baked into the hum: cache key — the
 *  v5.2 identity stamps changed what a row IS, so every pre-v5.2 cached search
 *  (which may contain un-gated wrong-identity rows) is bypassed, never served.
 *  v5.3 (Owner Fix 8): bumped v52 → v53 — the v5.3 episode gate is decided by
 *  filename evidence (not API trust) and rows now carry validation state, so
 *  a pre-v5.3 cached listing (which may rank a broken first entry or carry a
 *  wrong-episode row stamped 'exact') can never poison the fixed version. */
const HUM_SCHEMA = 'v53';

/** Search with the per-title KV cache (a repeat view costs ZERO subrequests). */
export async function searchHumanSubsCached(env, q, kvGet, kvPut) {
  const type = q && q.type === 'series' ? 'series' : 'movie';
  // the cache key MUST include the wanted language list: the AnantPlay listing
  // (sin,tam,eng), the target-language search and each pivot candidate are
  // DIFFERENT searches over the same title and must never shadow each other.
  // v5.1: fastOnly searches get their own suffix — a fast (tsdb+stremio) pivot
  // probe must never shadow a later full-fleet search for the same language.
  // v5.2: + the schema suffix + the YEAR (a v5.1 listing cached under the same
  // identity without the year must never shadow a year-aware search).
  const langs = (Array.isArray(q && q.wantOsCodes) ? q.wantOsCodes : ['sin']).slice().sort().join(',');
  const key = 'hum:' + type + ':' + q.imdb + ':' + (Number(q.season) || 0) + ':' + (Number(q.episode) || 0) + ':' + langs
    + ':' + String(q && q.year || '').slice(0, 4)
    + ((q && q.fastOnly) ? ':fast' : '')
    + ':' + HUM_SCHEMA;
  const get = kvGet || ((k) => kvGetLocal(env, k));
  const put = kvPut || (async (k, v) => {
    if (env && env.SUBS_KV) { await env.SUBS_KV.put(k, v, { expirationTtl: HUM_TTL_S }); return; }
    memStore().set(k, v);
  });
  if (!q.fresh) {
    const cached = await get(key).catch(() => null);
    if (cached) {
      try {
        const j = JSON.parse(cached);
        if (j && j.byLang) {
          // a cached answer that predates the v5.2 stamps is never trusted
          const anyRow = Object.values(j.byLang).flat()[0];
          if (!anyRow || anyRow.identity) return j;
        }
      } catch (e) { /* refetch */ }
    }
  }
  const fresh = await searchHumanSubs(env, q);
  try { await put(key, JSON.stringify(fresh)); } catch (e) { /* cache is best-effort */ }
  return fresh;
}

export { sourceBreakerState, sourceBreakerRemaining, tripSourceBreaker };

