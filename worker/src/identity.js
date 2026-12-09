/* AnantPlay Sinhala Subtitle Bridge v5.2.1 — identity.js
 *
 * THE SHARED IDENTITY-MATCHING DISCIPLINE (the wrong-movie / wrong-episode fix).
 *
 * v5.1 shipped per-adapter copies of a weaker rule (one shared title token was
 * enough for zoom.lk; a foreign post that printed ANOTHER tt id passed; series
 * requests never checked episode evidence at all). v5.2 centralised a stricter
 * discipline; v5.2.1 closes the remaining holes Muse found by probe:
 *
 *   1. IMDb gate   — when a page prints tt ids, the REQUESTED id must be among
 *                    them AND, when OTHER ids are also present (related-post /
 *                    sidebar chrome), the post's OWN title must independently
 *                    match as well — an id printed anywhere on the page is no
 *                    longer enough identity evidence on its own.
 *   2. Title gate  — only when NO ids are printed: stopword-filtered, sequel-
 *                    aware, YEAR-REQUIRED strong title match. Extra sequel
 *                    markers in the post (Part Two, Rocky V, Chapter 2) must
 *                    exist in the requested title too ("Dune Part Two 2021"
 *                    no longer passes for "Dune" 2021). A multi-word title now
 *                    ALSO needs year evidence (post year must be the requested
 *                    year and the ONLY year in the post title).
 *   3. Episode gate — for an episode request, evidence in slug/title/release
 *                    (SxxExx · NxM · season-N/ep-N paths · double-episode runs
 *                    like S01E01E02) classifies a row exact / mismatch /
 *                    unproven. Contradicting markers are NEVER ignored; a text
 *                    that both covers the requested episode AND claims others
 *                    (a season pack) is 'unproven' — never 'exact'. "season 1
 *                    10 episodes" no longer parses as S01E10.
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

/** Word-form sequel numbers safe to read as digits ANYWHERE ("two", "ii").
 *  Single letters i/v/x are ambiguous (pronouns, "V for Vendetta", "X-Men")
 *  and are only read as numbers in an explicit part/chapter/roman context
 *  (sequelMarkersOf below) — this is the v5.2.1 collision fix. */
const SAFE_SEQUEL_WORDS = new Set([
  'one', 'two', 'three', 'four', 'five', 'six', 'seven', 'eight', 'nine', 'ten',
  'eleven', 'twelve', 'ii', 'iii', 'iv', 'vi', 'vii', 'viii', 'ix', 'xi', 'xii',
]);

/** Extract the first plausible production year (1900–2099) from free text. */
function yearOf(text) {
  const m = /\b(19\d{2}|20\d{2})\b/.exec(String(text || ''));
  return m ? m[1] : '';
}

/** EVERY production year in a text (multi-year posts are ambiguous identity). */
function yearsOf(text) {
  const out = [];
  for (const m of String(text || '').matchAll(/\b(19\d{2}|20\d{2})\b/g)) out.push(m[1]);
  return out;
}

/** Tokenise a title for identity matching: lowercase, split on non-alphanumerics,
 *  drop stopwords and 4-digit years, map SAFE sequel spellings to digits.
 *  Returns e.g. "Dune: Part Two" → ['dune','2']. */
function titleTokens(s) {
  const raw = String(s || '').toLowerCase()
    .replace(/[&]/g, ' and ')
    .split(/[^0-9a-z\u00C0-\u024F\u0900-\u097F\u0B80-\u0BFF\u0D80-\u0DFF]+/)
    .filter(Boolean);
  const out = [];
  for (const t of raw) {
    if (/^(19|20)\d{2}$/.test(t)) continue;           // a year is not identity
    const norm = TITLE_STOPWORDS.has(t) ? '' : (SAFE_SEQUEL_WORDS.has(t) ? SEQUEL_WORDS[t] : t);
    if (norm) out.push(norm);
  }
  return out;
}

/**
 * Explicit sequel/series markers in a title-ish text: "Part Two", "Chapter 4",
 * "Vol. 2", a trailing bare numeral ("Rocky 2"), and trailing roman numerals
 * ("Rocky V"). Returns a Set of digit strings. Used for the extra-sequel
 * rejection: every marker in the POST must exist in the requested title.
 */
function sequelMarkersOf(text) {
  const s = String(text || '').toLowerCase()
    .replace(/\b(19|20)\d{2}\b/g, ' ')
    .replace(/\d+[.,]\d+/g, ' ');            // 5.1 / 23.976 are audio/fps, not sequels
  const out = new Set();
  const add = (v) => {
    const n = /^\d+$/.test(v) ? String(Number(v)) : (SEQUEL_WORDS[v] || '');
    if (n) out.add(n);
  };
  for (const m of s.matchAll(/\b(?:part|pt|chapter|vol|volume|book|season)[ ._-]*(\d{1,3}|one|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve|i{1,3}|iv|vi{0,3}|ix|xii?|xi{1,3})\b/g)) add(m[1]);
  // bare numerals in a title position ("rocky 2") — never inside release tech
  // ("x264", "h.264", "ddp5.1"): the numeral must start a token and not follow
  // "letter." or "letter+digits" (v5.2.1)
  for (const m of s.matchAll(/(?<![0-9a-z])(?<![a-z]\.)(\d{1,3})(?!\d)(?![0-9a-z])/g)) {
    const before = s.slice(Math.max(0, m.index - 1), m.index);
    if (before === '' || /[\s.\-_\/\\(\[]/.test(before)) add(m[1]);
  }
  // trailing roman numerals ("rocky v", "rocky iv") — never leading pronoun "i"
  for (const m of s.matchAll(/(?:^|[^a-z])(ii{1,3}|iv|vi{0,3}|ix|xi{1,2}|xii)(?![a-z])/g)) add(m[1]);
  const lastWord = /(?:^|[^a-z])(v|x)(?![a-z])\s*$/.exec(s);
  if (lastWord) add(lastWord[1]);
  return out;
}

// ── 2. the strong title+year match (the no-IDs fallback gate) ───────────────

/**
 * Strong identity fallback for posts that print NO tt id.
 * Rules (all must hold):
 *   · EVERY token of the searched title appears in the post title (order-free,
 *     stopword-filtered) — one shared token is NEVER enough;
 *   · sequel numbers match exactly when the searched title has one AND the
 *     post carries no sequel marker the searched title lacks ("Dune Part Two"
 *     never matches a "Dune" request);
 *   · the year evidence must be UNAMBIGUOUS: the post title carries exactly
 *     the requested year and no other year (multi-year titles are ambiguous);
 *   · year evidence is REQUIRED even for multi-word titles — when the year is
 *     unknown the title fallback refuses (the tt-id gate remains the primary).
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
  // v5.2.1: the post may not be a sequel/extra-part of the requested work
  for (const n of sequelMarkersOf(postTitle)) {
    if (!wantNums.includes(n)) return { ok: false, reason: 'post title carries sequel marker ' + n + ' that the requested title lacks' };
  }
  // v5.2.1: year evidence is REQUIRED and must be unambiguous (the only year
  // printed in the post title, and equal to the requested year)
  const wantYear = String(year || '').trim() || yearOf(searchedTitle);
  const postYears = [...new Set(yearsOf(postTitle))];
  if (!/^\d{4}$/.test(wantYear)) {
    return { ok: false, reason: 'requested year unknown — title-only evidence is not identity (need the year or a tt id)' };
  }
  if (postYears.length === 0) return { ok: false, reason: 'no year in post title (requested ' + wantYear + ')' };
  if (postYears.length > 1) return { ok: false, reason: 'ambiguous years in post title (' + postYears.join(',') + ')' };
  if (postYears[0] !== wantYear) return { ok: false, reason: 'year mismatch: post ' + postYears[0] + ' vs requested ' + wantYear };
  return { ok: true, reason: 'all title tokens + sequel markers + year match' };
}

/**
 * v5.3 (Owner Fix 4): a strict name-vs-name identity check for API answers
 * that carry their OWN title (TheSubtitleDB's `title.name`, a search hit's
 * `MovieName`). Unlike strongTitleMatch (built for POST TITLES, where the
 * year must be printed in the text), this compares two proper names:
 *   · every stopword-filtered token of the REQUESTED title must appear in the
 *     candidate name (order-free);
 *   · the candidate may not carry sequel/part markers the requested title
 *     lacks ("Dune: Part Two" never answers a "Dune" request);
 *   · a year mismatch (when both print one) rejects.
 * A requested title with no word tokens cannot be verified — the gate then
 * passes with a stated reason (the caller only enforces this gate when it
 * KNOWS a title).
 */
function strictNameMatch(candidate, requested, year) {
  const want = titleTokens(requested);
  if (!want.length) return { ok: true, reason: 'no requested tokens — nothing to verify' };
  const have = new Set(titleTokens(candidate));
  for (const w of want) {
    if (!have.has(w)) return { ok: false, reason: 'candidate name lacks "' + w + '"' };
  }
  // v5.3: SYMMETRIC containment — the candidate may not carry significant tokens
  // the requested title lacks ("The Matrix Reloaded" is NOT "The Matrix");
  // "Dune" vs "Dune: Part Two" rejects in BOTH directions (the sequel-number
  // markers below cover the word-spelled forms).
  const wantSet = new Set(want);
  for (const t of titleTokens(candidate)) {
    if (!wantSet.has(t)) return { ok: false, reason: 'candidate name carries "' + t + '" the request lacks' };
  }
  const wantNums = want.filter((t) => /^\d+$/.test(t));
  for (const n of sequelMarkersOf(candidate)) {
    if (!wantNums.includes(n)) return { ok: false, reason: 'candidate name carries sequel marker ' + n + ' the request lacks' };
  }
  const candNums = titleTokens(candidate).filter((t) => /^\d+$/.test(t));
  for (const n of sequelMarkersOf(requested)) {
    if (!candNums.includes(n)) return { ok: false, reason: 'requested sequel marker ' + n + ' missing in the candidate' };
  }
  const wantYear = String(year || '').trim();
  const candYear = yearOf(candidate);
  if (/^\d{4}$/.test(wantYear) && /^\d{4}$/.test(candYear) && wantYear !== candYear) {
    return { ok: false, reason: 'year mismatch: ' + candYear + ' vs ' + wantYear };
  }
  return { ok: true, reason: 'all requested title tokens present in the candidate name' };
}

// ── 3. episode evidence ─────────────────────────────────────────────────────

/** The anchored SxxExx family: s01e02, 1x02. Each pattern refuses digits
 *  immediately after the captured numbers so "s01e23" can not match episode 2. */
const EP_FULL = [
  { re: /s(\d{1,2})[\s._\/\\*-]*e(\d{1,3})(?!\d)/gi, s: 1, e: 2, w: 3 },       // S01E02
  { re: /(?<!\d)(\d{1,2})x(\d{1,3})(?!\d)/g, s: 1, e: 2, w: 3 },               // 1x02
  // season + episode JOINT marker — the "ep" part is REQUIRED so the bare
  // phrase "season 1 10 episodes" can NEVER parse as S01E10 (v5.2.1 fix)
  { re: /season[\s._\/\\*-]*(\d{1,2})(?!\d)[\s._\/\\*-]*e(?:p(?:isode)?[\s._\/\\*-]*)(\d{1,3})(?!\d)/gi, s: 1, e: 2, w: 2 }, // season 1 episode 2
];
const EP_SEASON_ONLY = { re: /season[\s._\/\\*-]*(\d{1,3})(?!\d)/gi, s: 1, w: 1 };
const EP_EP_ONLY = { re: /(?:^|[\s._\/\\([\-])e(?:p(?:isode)?)?[\s._\/\\*-]*(\d{1,3})(?!\d)/gi, e: 1, w: 1 }; // ep 2 / e02

let runSeq = 0;

/**
 * All season/episode markers found in a text, most specific first.
 * v5.2.1 additions:
 *  · path separators ("/", "\\") are first-class evidence separators, so
 *    "Season 2/E02.srt" links the season-2 and E02 fragments;
 *  · contiguous double-episode runs ("S01E01E02", "S01E01-E02") yield one
 *    marker per episode sharing a runId — a double-episode file is 'exact'
 *    for BOTH episodes and only for those;
 *  · a season-only marker plus an episode-only marker in the same text combine
 *    (the gate below) when they agree.
 */
function episodeEvidenceIn(text) {
  const s = String(text || '');
  const found = [];
  for (const p of EP_FULL) {
    for (const m of s.matchAll(p.re)) {
      const season = Number(m[p.s]);
      const episode = Number(m[p.e]);
      const runId = ++runSeq;
      const runEps = [episode];
      // contiguous run continuation: "…E01" followed by "-E02" / "E03" / "-02"
      let tail = s.slice(m.index + m[0].length);
      const tailRe = /^(?:[\s._\/\\*-]*e(?:p(?:isode)?)?[\s._\/\\*-]*|[\s._\/\\*-]+)(\d{1,3})(?!\d)(?![0-9a-z])/i;
      for (let guard = 0; guard < 4; guard++) {
        const t = tailRe.exec(tail);
        if (!t) break;
        runEps.push(Number(t[1]));
        tail = tail.slice(t[0].length);
      }
      found.push({ season, episode, hasSeason: true, runId, runEps, weight: p.w, pattern: p.re.source.slice(0, 24) });
      for (let i = 1; i < runEps.length; i++) {
        found.push({ season, episode: runEps[i], hasSeason: true, runId, runEps, weight: p.w, pattern: 'run' });
      }
      if (found.length > 24) break; // bounded scan
    }
  }
  for (const m of s.matchAll(EP_SEASON_ONLY.re)) {
    found.push({ season: Number(m[EP_SEASON_ONLY.s]), episode: null, hasSeason: true, runId: null, runEps: null, weight: EP_SEASON_ONLY.w, pattern: 'season-only' });
    if (found.length > 24) break;
  }
  for (const m of s.matchAll(EP_EP_ONLY.re)) {
    found.push({ season: null, episode: Number(m[EP_EP_ONLY.e]), hasSeason: false, runId: null, runEps: null, weight: EP_EP_ONLY.w, pattern: 'ep-only' });
    if (found.length > 24) break;
  }
  found.sort((a, b) => b.weight - a.weight);
  return found;
}

/**
 * Classify a candidate row for an EPISODE request (episode>0 — including
 * specials at season 0). v5.2.1 semantics:
 *   'exact'     — explicit evidence covers (season, episode) and NOTHING in
 *                 the text contradicts it (other episodes only allowed inside
 *                 the same contiguous double-episode run; other seasons never);
 *   'unproven'  — no episode evidence, only partial evidence (season-only or
 *                 episode-only), or the text covers the request BUT also
 *                 claims other episodes (a season pack: contains ≠ exact);
 *   'mismatch'  — evidence for a different season/episode and no coverage.
 * Multi-text inputs (slug + title + release) are scanned together.
 */
function episodeGateOf(texts, season, episode) {
  const s = Number(season) || 0;
  const e = Number(episode) || 0;
  if (!(e > 0)) return 'none'; // not an episode request — no gate
  const all = episodeEvidenceIn([].concat(texts || []).filter(Boolean).join(' '));
  const full = all.filter((m) => m.hasSeason && m.episode !== null);
  const seasonOnly = all.filter((m) => m.hasSeason && m.episode === null);
  const epOnly = all.filter((m) => !m.hasSeason && m.episode !== null);
  if (full.length) {
    const covered = full.filter((m) => m.season === s && m.episode === e);
    const contradicts = (m) => {
      if (m.season === s && m.episode === e) return false;
      // a member of the same contiguous run as a covering marker is fine
      if (covered.some((c) => c.runId != null && c.runId === m.runId)) return false;
      return true;
    };
    const anyContradiction = full.some(contradicts);
    if (covered.length && !anyContradiction) return 'exact';
    if (covered.length && anyContradiction) return 'unproven'; // pack / mixed evidence
    return 'mismatch';
  }
  // weaker markers: a contradiction mismatches; combined consistent evidence
  // (e.g. "Season 2/E02.srt") is exact; anything else stays unproven
  for (const m of seasonOnly) if (m.season !== s) return 'mismatch';
  for (const m of epOnly) if (m.episode !== e) return 'mismatch';
  if (seasonOnly.length && epOnly.length) return 'exact'; // combined evidence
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
  yearOf, yearsOf, titleTokens, sequelMarkersOf, strongTitleMatch, strictNameMatch,
  episodeEvidenceIn, episodeGateOf, looksForcedOrHi, fpsEvidenceOf,
};
