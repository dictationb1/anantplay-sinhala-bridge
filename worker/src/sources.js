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

// ─────────────────────────────────────────────────────────────────────────────
// the result shape: { provider, id, url, lang (osCode), release, fileName,
//                    ai, downloads, hearingImpaired, tier }
//   tier 0 = Sri Lankan human · 1 = global human · 2 = ai_transcribed (Whisper)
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
      if (imdb && ids.length && ids.indexOf(imdb) < 0) continue; // wrong movie safety
      // v5.1 Title+Year fallback: WP posts that never print tt… still match when
      // the whole searched title + the year appear in the post title
      if (imdb && !ids.length && !titleYearMatch(p && p.title && p.title.rendered, title, year)) continue;
      const slug = String((p && p.slug) || '');
      const name = String((p && p.title && p.title.rendered) || slug)
        .replace(/&#8211;|&#8212;/g, '-').replace(/<[^>]+>/g, '')
        .replace(/\s*සිංහල.*$/, '').replace(/\s+/g, ' ').trim();
      out.push({
        provider: 'piratelk', id: 'piratelk:' + (slug || dlUrl), url: dlUrl, lang: 'sin',
        release: name || 'PirateLK Sinhala', fileName: (name || 'PirateLK') + '.srt',
        ai: false, downloads: 0, hearingImpaired: false, tier: 0,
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
    const postLinks = [...new Set(html.match(/https:\/\/zoom\.lk\/[a-z0-9%.-]{8,}\/g/g) || [])]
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
      if (want.size && !TOKEN_RE_WORDS(postTitle).some((t) => want.has(t))) continue; // never surface another movie
      // v5.1 Title+Year fallback: a post page that prints no tt… still matches
      // when the post title carries the whole searched title + the year
      const ids = page.match(/tt\d{7,9}/g) || [];
      if (imdb && !ids.length && !titleYearMatch(postTitle, title, year)) continue;
      out.push({
        provider: 'zoomlk', id: 'zoomlk:' + id, url: 'https://zoom.lk/sub-download/' + id, lang: 'sin',
        release: postTitle || 'Zoom Sinhala', fileName: (postTitle || 'Zoom') + '.srt',
        ai: false, downloads: 0, hearingImpaired: false, tier: 0,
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
      if (imdb && ids.length && ids.indexOf(imdb) < 0) continue; // wrong movie safety
      // v5.1 Title+Year fallback: a post that never prints tt… still matches
      // when its URL slug carries the whole searched title + the year
      let postTitle = '';
      try { postTitle = decodeURIComponent(u).split('/').filter(Boolean).pop().replace(/-/g, ' ').slice(0, 60); } catch (e) { postTitle = ''; }
      if (imdb && !ids.length && !titleYearMatch(postTitle, title, year)) continue;
      const link = (page.match(new RegExp('href="([^"]+(?:\\.srt|\\.zip|/download/)[^"]*)"', 'i')) || [])[1] || '';
      if (!link) continue;
      const dlUrl = link.replace(/&amp;/g, '&');
      if (!wpAllowedUrl(site.host, dlUrl)) continue;
      out.push({
        provider: site.provider, id: site.provider + ':' + dlUrl.slice(-48), url: dlUrl, lang: 'sin',
        release: postTitle || site.provider, fileName: (postTitle || site.provider) + '.srt',
        ai: false, downloads: 0, hearingImpaired: false, tier: 0,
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

/** SubOs.java:103-126 — by-imdb lookup, machine-made (ai) results kept, last. */
export async function theSubtitleDbSearch(env, imdb, season, episode, osCode) {
  const code = tsdbCode(osCode);
  if (!/^tt\d{4,10}$/.test(String(imdb || '')) || !code) return [];
  const url = siteBaseOf(env, 'TSDB_BASE', 'https://api.thesubtitledb.org') + '/v1/by-imdb/' + imdb
    + (season > 0 ? '/season/' + season + '/episode/' + episode : '')
    + '?lang=' + encodeURIComponent(code) + '&limit=50';
  // v5.1: pinned same-host redirect validation + capped read
  const res = await fetchPinnedPage(url, { 'User-Agent': SUBDL_UA, Accept: 'application/json' }, SOURCE_TIMEOUT_MS);
  noteSink(env, 'api.thesubtitledb.org', res.status);
  if (!res.ok) return [];
  let j = null;
  try { j = JSON.parse(await readPageText(res)); } catch (e) { j = null; }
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
      url: 'https://api.subsource.net/api/v1/subtitles/' + o.subtitleId + '/download?api_key=' + encodeURIComponent(apiKey),
      lang: String(osCode).toLowerCase(), release: release || 'Subsource ' + o.subtitleId,
      fileName: (release || 'Subsource ' + o.subtitleId).replace(/\.srt$/, '') + '.srt',
      ai: false, downloads: Math.max(0, Number(o.downloads || 0)), hearingImpaired: !!o.hearingImpaired, tier: 1,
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
    legs.push(['thesubtitledb', () => theSubtitleDbSearch(env, imdb, season, episode, os)]);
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
  for (const os of want) byLang[os] = dedupeAndRank(byLang[os]);
  return { byLang, failed };
}

/** Dedupe (URL + release) and rank: Lankan human → global human → ai, downloads inside each. */
export function dedupeAndRank(rows) {
  const seenUrl = new Set();
  const seenRelease = new Set();
  const out = [];
  for (const r of rows || []) {
    if (!r || !r.url) continue;
    if (seenUrl.has(r.url)) continue;
    const rel = String(r.release || r.fileName || '').toLowerCase().replace(/\.(srt|ass|ssa|vtt|zip)$/, '');
    if (rel && seenRelease.has(rel)) continue;
    seenUrl.add(r.url);
    if (rel) seenRelease.add(rel);
    out.push(r);
  }
  out.sort((a, b) =>
    (Number(a.tier ?? 1) - Number(b.tier ?? 1)) ||
    (Number(b.downloads || 0) - Number(a.downloads || 0)));
  return out;
}

// ── the 6 h per-title human-search cache (hum:<type>:<imdb>:<s>:<e>) ─────────

function memStore() {
  const k = '__anantplay_si_jobs';
  if (!globalThis[k]) globalThis[k] = new Map();
  return globalThis[k];
}
function kvGetLocal(env, key) {
  if (env && env.SUBS_KV) return env.SUBS_KV.get(key);
  const v = memStore().get(key);
  return v === undefined ? null : v;
}
const HUM_TTL_S = 6 * 3600;

/** Search with the per-title KV cache (a repeat view costs ZERO subrequests). */
export async function searchHumanSubsCached(env, q, kvGet, kvPut) {
  const type = q && q.type === 'series' ? 'series' : 'movie';
  // the cache key MUST include the wanted language list: the AnantPlay listing
  // (sin,tam,eng), the target-language search and each pivot candidate are
  // DIFFERENT searches over the same title and must never shadow each other.
  // v5.1: fastOnly searches get their own suffix — a fast (tsdb+stremio) pivot
  // probe must never shadow a later full-fleet search for the same language.
  const langs = (Array.isArray(q && q.wantOsCodes) ? q.wantOsCodes : ['sin']).slice().sort().join(',');
  const key = 'hum:' + type + ':' + q.imdb + ':' + (Number(q.season) || 0) + ':' + (Number(q.episode) || 0) + ':' + langs
    + ((q && q.fastOnly) ? ':fast' : '');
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
        if (j && j.byLang) return j;
      } catch (e) { /* refetch */ }
    }
  }
  const fresh = await searchHumanSubs(env, q);
  try { await put(key, JSON.stringify(fresh)); } catch (e) { /* cache is best-effort */ }
  return fresh;
}

export { sourceBreakerState, sourceBreakerRemaining, tripSourceBreaker };

