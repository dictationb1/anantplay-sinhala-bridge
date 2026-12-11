/* lab/acceptance-titles.mjs — THE LOCKED 30-TITLE ACCEPTANCE LIST (v5.3).
 *
 * One list, used by BOTH halves of the acceptance evidence:
 *   · BEFORE — lab/verify_live_batch30.mjs hits the LIVE production worker
 *     (v5.2.1) over the real internet, read-only, and records the FIRST Sinhala
 *     entry's HTTP status for each title;
 *   · AFTER  — lab/verify_owner_report_v53.mjs runs the SAME list through the
 *     v5.3 candidate worker (in-process, live-evidence-shaped upstream mocks).
 *
 * The list is fixed by the owner's task text; it is NOT derived from (and does
 * not mutate with) whatever the upstream services happen to answer. Any title
 * that cannot produce a real source must answer honestly (empty / no ready
 * entry), never a broken first entry.
 *
 * `anime: true` marks the titles whose Sinhala sources are conventionally
 * fansubs; it only labels the report.
 */

/** 15 movies (IMDb ids as issued by the acceptance list). */
export const ACCEPT_MOVIES = [
  { name: 'The Shawshank Redemption', imdb: 'tt0111161', year: 1994 },
  { name: 'The Godfather', imdb: 'tt0068646', year: 1972 },
  { name: 'The Dark Knight', imdb: 'tt0468569', year: 2008 },
  { name: 'Pulp Fiction', imdb: 'tt0110912', year: 1994 },
  { name: 'Dune: Part Two', imdb: 'tt15239678', year: 2024 },
  { name: 'Oppenheimer', imdb: 'tt15398776', year: 2023 },
  { name: 'Avatar: The Way of Water', imdb: 'tt1630029', year: 2022 },
  { name: 'John Wick: Chapter 4', imdb: 'tt10366206', year: 2023 },
  { name: 'Spider-Man: Into the Spider-Verse', imdb: 'tt9362722', year: 2018 },
  { name: 'Titanic', imdb: 'tt0120338', year: 1997 },
  { name: 'Avengers: Endgame', imdb: 'tt4154796', year: 2019 },
  { name: 'Joker', imdb: 'tt7286456', year: 2019 },
  { name: 'Inception', imdb: 'tt1375666', year: 2010 },
  { name: 'Interstellar', imdb: 'tt0816692', year: 2014 },
  { name: 'Parasite', imdb: 'tt6751668', year: 2019 },
];

/** 10 series episodes. */
export const ACCEPT_SERIES = [
  { name: 'Breaking Bad S01E01', imdb: 'tt0903747', season: 1, episode: 1, year: 2008 },
  { name: 'Breaking Bad S01E02', imdb: 'tt0903747', season: 1, episode: 2, year: 2008 },
  { name: 'Breaking Bad S01E03', imdb: 'tt0903747', season: 1, episode: 3, year: 2008 },
  { name: 'Game of Thrones S01E01', imdb: 'tt0944947', season: 1, episode: 1, year: 2011 },
  { name: 'Game of Thrones S01E02', imdb: 'tt0944947', season: 1, episode: 2, year: 2011 },
  { name: 'Stranger Things S01E01', imdb: 'tt4574334', season: 1, episode: 1, year: 2016 },
  { name: 'Money Heist S01E01', imdb: 'tt6468322', season: 1, episode: 1, year: 2017 },
  { name: 'Squid Game S01E01', imdb: 'tt10919420', season: 1, episode: 1, year: 2021 },
  { name: 'Wednesday S01E01', imdb: 'tt13443470', season: 1, episode: 1, year: 2022 },
  { name: 'The Last of Us S01E01', imdb: 'tt3581920', season: 1, episode: 1, year: 2023 },
];

/** 5 anime episodes. */
export const ACCEPT_ANIME = [
  { name: 'Attack on Titan S01E01', imdb: 'tt2560140', season: 1, episode: 1, year: 2013, anime: true },
  { name: 'One Piece S01E01', imdb: 'tt0388629', season: 1, episode: 1, year: 1999, anime: true },
  { name: 'Naruto S01E01', imdb: 'tt0409591', season: 1, episode: 1, year: 2002, anime: true },
  { name: 'Death Note S01E01', imdb: 'tt0877057', season: 1, episode: 1, year: 2006, anime: true },
  { name: 'Demon Slayer: Kimetsu no Yaiba S01E01', imdb: 'tt9335498', season: 1, episode: 1, year: 2019, anime: true },
];

/** All 30, in report order, with the request path segment the addon uses. */
export const ACCEPT_ALL = [
  ...ACCEPT_MOVIES.map((t) => ({ ...t, type: 'movie', idSeg: t.imdb })),
  ...ACCEPT_SERIES.map((t) => ({ ...t, type: 'series', idSeg: `${t.imdb}:${t.season}:${t.episode}` })),
  ...ACCEPT_ANIME.map((t) => ({ ...t, type: 'series', idSeg: `${t.imdb}:${t.season}:${t.episode}` })),
];

/** The owner's 15 extra titles (Tamil/old) — the second half of the 45-title
 *  reproduction. The ids are the ones the owner's live evidence measured
 *  (before_live_v530.json, 2026-12-11); they are RECORDED here, not invented:
 *  the Tamil-id verification job (lab/verify_tamil_ids.mjs) re-checks each one
 *  against the app's own metadata sources (Cinemeta + the TMDB addon, the two
 *  catalogs Catalog.java reads) and publishes the result as an annotation. */
export const EXTRA_15 = [
  { name: 'Ramayana: Rise of a Legend', imdb: 'tt26311801' },
  { name: 'Jailer', imdb: 'tt26993890' },
  { name: 'Leo', imdb: 'tt21256018' },
  { name: '96', imdb: 'tt7522326' },
  { name: 'Vikram', imdb: 'tt8615690' },
  { name: 'Ponniyin Selvan', imdb: 'tt10733694' },
  { name: 'Oldboy', imdb: 'tt0364569' },
  { name: 'Casablanca', imdb: 'tt0034583' },
  { name: 'Amelie', imdb: 'tt0211915' },
  { name: 'City of God', imdb: 'tt0317248' },
  { name: 'Spirited Away', imdb: 'tt0245429' },
  { name: 'Your Name', imdb: 'tt5311514' },
  { name: 'Whiplash', imdb: 'tt2582802' },
  { name: 'Seven Samurai', imdb: 'tt0049997' },
  { name: 'Coco', imdb: 'tt2380307' },
].map((t) => ({ ...t, year: 0, type: 'movie', idSeg: t.imdb }));

/** All 45 (the locked 30 + the owner's 15), in report order. */
export const ACCEPT_ALL45 = [...ACCEPT_ALL, ...EXTRA_15];

/** The production bridge (read-only GETs only). */
export const PROD_ORIGIN = 'https://anantplay-si-subs-bridge.techworldlk.workers.dev';

/**
 * The acceptance predicate shared by both halves, so BEFORE and AFTER are
 * judged by the same rule:
 *   · every title WITH a real source must have a FIRST Sinhala entry that
 *     downloads HTTP 200 and parses as Sinhala script with ≥ 3 cues;
 *   · a title with NO real source anywhere must answer with no Sinhala entry
 *     at all (honest empty) or with auto entries that reach 200 within the
 *     player's retry budget — never a permanently broken first entry.
 * The graders live in the two labs; this module only fixes the list and the
 * numeric budgets so the two runs cannot silently diverge.
 */
export const PLAYER_BUDGET = { retryDelaysMs: [10000, 25000], maxPolls: 3 };
export const MIN_REAL_CUES = 3;
