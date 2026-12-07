/* AnantPlay Sinhala Subtitle Bridge v5.2 — identity.js
 *
 * THE SHARED IDENTITY-MATCHING DISCIPLINE (the wrong-movie / wrong-episode fix).
 *
 * v5.1 shipped per-adapter copies of a weaker rule (one shared title token was
 * enough for zoom.lk; a foreign post that printed ANOTHER tt id passed; series
 * requests never checked episode evidence at all). v5.2 centralises the exact
 * discipline every human-source adapter must apply:
 *
 *   1. IMDb gate   — when a post/page prints tt ids, the REQUESTED id must be
 *                    among them (same strict rule for pirate/zoom/baiscope/subz).
 *   2. Title gate  — only when NO ids are printed: stopword-filtered,
 *                    sequel-number-aware, year-equal strong title match.
 *                    One-word titles need year (or ID) evidence.
 *   3. Episode gate — for an episode request, evidence in slug/title/release
 *                    (SxxExx · NxM · season-N · episode-N) classifies a row
 *                    exact / mismatch / unproven; unproven rows never win.
 *
 * Zero imports (kept dependency-free so sources.js, pipeline.js, lib.js and
 * tests can all share it without cycles). Zero Node-only APIs.
 */

// ── 1. title tokens ─────────────────────────────────────────────────────────

/** English tokens that carry no identity evidence. */
const TITLE_STOPWORDS = new Set([
  'the', 'a', 'an', 'of', 'and', 'or', 'to', 'in', 'on', 'at', 'for', 'with',
  'from', 'by', 'is', 'are', 'its', 'it', 'as', 'into', 'part',
]);

/** Sequel spellings normalised to digits ("two"→"2", "iii"→"3"). */
const SEQUEL_WORDS = {
  one: '1', two: '2', three: '3', four: '4', five: '5', six: '6', seven: '7',
  eight: '8', nine: '9', ten: '10', eleven: '11', twelve: '12',
  i: '1', ii: '2', iii: '3', iv: '4', v: '5', vi: '6', vii: '7', viii: '8',
  ix: '9', x: '10',
};

/** Extract the first plausible production year (1900–2099) from free text. */
function yearOf(text) {
  const m = /\b(19\d{2}|20\d{2})\b/.exec(String(text || ''));
  return m ? m[1] : '';
}

/** Tokenise a title for identity matching: lowercase, split on non-alphanumerics,
 *  drop stopwords and 4-digit years, map sequel spellings to digits.
 *  Returns e.g. "Dune: Part Two" → ['dune','2']. */
function titleTokens(s) {
  const raw = String(s || '').toLowerCase()
    .replace(/[&]/g, ' and ')
    .split(/[^0-9a-z\u00C0-\u024F\u0900-\u097F\u0B80-\u0BFF\u0D80-\u0DFF]+/)
    .filter(Boolean);
  const out = [];
  for (const t of raw) {
    if (/^(19|20)\d{2}$/.test(t)) continue;           // a year is not identity
    const norm = TITLE_STOPWORDS.has(t) ? '' : (SEQUEL_WORDS[t] || t);
    if (norm) out.push(norm);
  }
  return out;
}

// ── 2. the strong title+year match (the no-IDs fallback gate) ───────────────

/**
 * Strong identity fallback for posts that print NO tt id.
 * Rules (all must hold):
 *   · EVERY non-numeric token of the searched title appears in the post title
 *     (order-free, stopword-filtered) — one shared token is NEVER enough;
 *   · sequel numbers match exactly when the searched title has one
 *     ("Dune: Part Two" must not match the 2021 "Dune" post);
 *   · when both years are known they must be EQUAL (a year merely present
 *     elsewhere in the post no longer counts);
 *   · a ONE-WORD searched title ("Dune", "Up") additionally requires the year
 *     to be known and equal — a single word alone is not identity evidence.
 * Returns { ok, reason } so callers can log the exact rejection cause.
 */
function strongTitleMatch(postTitle, searchedTitle, year) {
  const want = titleTokens(searchedTitle);
  if (!want.length) return { ok: false, reason: 'no searchable tokens in the requested title' };
  const wantWords = want.filter((t) => !/^\d+$/.test(t));
  const wantNums = want.filter((t) => /^\d+$/.test(t));
  if (!wantWords.length) return { ok: false, reason: 'requested title carries no word evidence' };
  const have = new Set(titleTokens(postTitle));
  for (const w of wantWords) {
    if (!have.has(w)) return { ok: false, reason: 'post title lacks the word "' + w + '"' };
  }
  for (const n of wantNums) {
    if (!have.has(n)) return { ok: false, reason: 'post title lacks sequel number ' + n };
  }
  const wantYear = String(year || '').trim() || yearOf(searchedTitle);
  const haveYear = yearOf(postTitle);
  if (/^\d{4}$/.test(wantYear)) {
    if (!haveYear) return { ok: false, reason: 'no year in post title (requested ' + wantYear + ')' };
    if (haveYear !== wantYear) return { ok: false, reason: 'year mismatch: post ' + haveYear + ' vs requested ' + wantYear };
  } else if (wantWords.length === 1) {
    // one-word title with NO year evidence anywhere: a single word can never
    // prove identity (Dune 1984 vs Dune 2021 vs Dune: Part Two)
    return { ok: false, reason: 'one-word title without year evidence — not enough identity' };
  }
  return { ok: true, reason: 'all title tokens + sequel + year match' };
}

// ── 3. episode evidence ─────────────────────────────────────────────────────

/** The anchored SxxExx family: s01e02, 1x02, season 1 episode 2, ep 2, e02.
 *  Each pattern refuses digits immediately after the captured numbers so
 *  "s01e23" can not match a request for episode 2. */
const EP_PATTERNS = [
  { re: /s(\d{1,2})[\s._*-]*e(\d{1,3})(?!\d)/gi, s: 1, e: 2, w: 3 },          // S01E02
  { re: /(?<!\d)(\d{1,2})x(\d{1,3})(?!\d)/g, s: 1, e: 2, w: 3 },              // 1x02
  { re: /season[\s._*-]*(\d{1,2})(?!\d)[\s._*-]*(?:ep(?:isode)?[\s._*-]*)?(\d{1,3})(?!\d)/gi, s: 1, e: 2, w: 2 }, // season 1 episode 2 / season 1 ep 2
  { re: /season[\s._*-]*(\d{1,3})(?!\d)/gi, s: 1, e: 0, w: 1 },               // season 1 (season only)
  { re: /(?:^|[\s._([\-])e(?:p(?:isode)?)?[\s._-]*(\d{1,3})(?!\d)/gi, s: 0, e: 1, w: 1 }, // ep 2 / e02
];

/** All season/episode markers found in a text, most specific first. A text may
 *  carry SEVERAL markers (a season-pack post printing S01E01…S01E10) — every
 *  occurrence counts, so a pack containing the requested episode is 'exact'. */
function episodeEvidenceIn(text) {
  const s = String(text || '');
  const found = [];
  for (const p of EP_PATTERNS) {
    for (const m of s.matchAll(p.re)) {
      found.push({
        season: p.s ? Number(m[p.s]) : 0,
        episode: p.e ? Number(m[p.e]) : 0,
        pattern: p.re.source.slice(0, 24),
        weight: p.w,
      });
      if (found.length > 24) break; // bounded scan
    }
  }
  found.sort((a, b) => b.weight - a.weight);
  return found;
}

/**
 * Classify a candidate row for an EPISODE request (season>0, episode>0).
 *   'exact'     — explicit SxxExx/NxM/season+episode evidence matches;
 *   'mismatch'  — explicit evidence for a DIFFERENT episode/season;
 *   'unproven'  — no episode evidence at all (e.g. a season pack or a bare
 *                 movie-style post) — must never outrank an exact row.
 * Multi-text inputs (slug + title + release) are scanned together; the most
 * specific marker wins, any contradicting full marker forces 'mismatch'.
 */
function episodeGateOf(texts, season, episode) {
  const s = Number(season) || 0;
  const e = Number(episode) || 0;
  if (!(s > 0 && e > 0)) return 'none'; // not an episode request — no gate
  const all = episodeEvidenceIn([].concat(texts || []).filter(Boolean).join(' '));
  if (!all.length) return 'unproven';
  const full = all.filter((m) => m.season > 0 && m.episode > 0);
  if (full.length) {
    for (const m of full) {
      if (m.season === s && m.episode === e) return 'exact';
    }
    return 'mismatch';
  }
  // only weaker markers (season-only / ep-only): a contradicting one mismatches
  for (const m of all) {
    if (m.season > 0 && m.season !== s) return 'mismatch';
    if (m.episode > 0 && m.episode !== e) return 'mismatch';
  }
  return 'unproven';
}

/** True when a candidate release/fileName/name looks like a forced-subtitles
 *  or hearing-impaired-only track (NOT a translation base). */
function looksForcedOrHi(name) {
  const s = String(name || '').toLowerCase();
  return /(^|[^a-z])(forced|forcedsubs|subforced|hi|sdh|cc)([^a-z]|$)/.test(s)
    || /\bhearing[- ]?impaired\b/.test(s)
    || /\bsongs?(?:[- ]only|&[- ]signs)\b/.test(s);
}

/** Fps evidence in a release name — ONLY with an explicit fps/scan marker so a
 *  bare number (a year, an episode digit, the show "24") can never fake it:
 *  "23.976fps", "25.000-FPS", "1080p24", "PAL 25fps". → number or null. */
function fpsEvidenceOf(name) {
  const s = String(name || '');
  let m = /(?<!\d)(23\.976|23\.98|24\.000|24|25\.000|25|29\.97|30\.000|30)(?!\d)\s*[-. ]?\s*fps/i.exec(s);
  if (m) return Number(m[1]);
  m = /\d{3,4}p\s*(?<!\d)(23\.976|24|25|29\.97|30)(?!\d)/i.exec(s);
  if (m) return Number(m[1]);
  return null;
}

export {
  TITLE_STOPWORDS, SEQUEL_WORDS,
  yearOf, titleTokens, strongTitleMatch,
  episodeEvidenceIn, episodeGateOf, looksForcedOrHi, fpsEvidenceOf,
};
