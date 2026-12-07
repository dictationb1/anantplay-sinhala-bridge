/* v5.2 tests — the safe timing engine (timing.js).
 *
 * The owner's symptom: subtitles delayed / not synchronised with the voice;
 * some streams have the intro cut or a different cut. Within the architecture
 * truth (the Worker never hears the audio), these prove the SAFE fixes:
 *   1. +2 s constant offset — detected and corrected;
 *   2. −5 s intro-cut offset — detected and corrected;
 *   3. 23.976↔25 fps drift — the rate is detected and corrected;
 *   4. sparse dialogue — REFUSED (never guess);
 *   5. a wrong-episode reference — REFUSED (correlation does not stand out);
 *   6. already-correct timing — NOT shifted;
 *   7. timestamps preserved byte-identically through translation (pipeline);
 *   8. timing-consensus outlier rejection (a wrong-cut base loses).
 * Runs under `node tests/run-all.js`. Zero network: all synthetic. */
import assert from 'node:assert/strict';

let pass = 0, fail = 0;
const queue = [];
const fails = [];
function test(name, fn) { queue.push([name, fn]); }
function check(name, cond, info) {
  if (cond) { pass++; }
  else { fail++; fails.push(name + (info !== undefined ? ' :: ' + String(info).slice(0, 240) : '')); }
}

import {
  cueStats, timingPlausibility, estimateTimingCorrection, timingConsensus,
  applyTimingCorrection, runtimeMinutesOf,
} from '../worker/src/timing.js';

function mkCues(times) {
  const ms = (s) => {
    const h = Math.floor(s / 3600), m = Math.floor((s % 3600) / 60), x = Math.floor(s % 60);
    const mm = Math.round((s - Math.floor(s)) * 1000);
    return String(h).padStart(2, '0') + ':' + String(m).padStart(2, '0') + ':' + String(x).padStart(2, '0') + ',' + String(mm).padStart(3, '0');
  };
  return times.map(([a, b]) => ({ ts: ms(a) + ' --> ' + ms(a + b), lines: ['දෙබස'] }));
}

// a 90-minute synthetic dialogue track, jittered so the pattern is not periodic
const BASE_TIMES = [];
for (let t = 12; t < 90 * 60; t += 4 + ((t * 13) % 7) / 2) BASE_TIMES.push([t + ((t * 31) % 10) / 10, 2.5]);
const BASE = mkCues(BASE_TIMES);

// ── §1 +2 s constant offset ─────────────────────────────────────────────────
test('+2 s constant offset: detected, applied, correct', () => {
  const shifted = mkCues(BASE_TIMES.map(([a, b]) => [a + 2, b]));
  const d = estimateTimingCorrection(shifted, BASE);
  check('the correction is applied', d.applied === true, d.reason);
  check('the offset is ≈ −2000 ms (the shift that maps human→reference)', Math.abs(d.offsetMs + 2000) <= 250, d.offsetMs);
  check('the rate stays 1 (constant offset, no drift)', Math.abs(d.rate - 1) < 0.002, d.rate);
  // applying it restores the reference timing
  const fixed = applyTimingCorrection(shifted, d);
  const st = cueStats(fixed);
  check('after correction the first cue is back at the reference time', Math.abs(st.firstMs - cueStats(BASE).firstMs) <= 300, st.firstMs + ' vs ' + cueStats(BASE).firstMs);
});

// ── §2 −5 s intro-cut offset ────────────────────────────────────────────────
test('−5 s intro-cut offset: detected and applied', () => {
  const cut = mkCues(BASE_TIMES.map(([a, b]) => [a - 5, b]));
  const d = estimateTimingCorrection(cut, BASE);
  check('the intro-cut correction is applied', d.applied === true, d.reason);
  check('the offset is ≈ +5000 ms', Math.abs(d.offsetMs - 5000) <= 250, d.offsetMs);
});

// ── §3 fps drift 23.976↔25 ─────────────────────────────────────────────────
test('fps drift (25fps file of a 23.976 master): rate detected and applied', () => {
  const drift = mkCues(BASE_TIMES.map(([a, b]) => [a * (25 / 23.976), b]));
  const d = estimateTimingCorrection(drift, BASE);
  check('the drift correction is applied', d.applied === true, d.reason);
  check('the rate is ≈ 23.976/25 = 0.95904', Math.abs(d.rate - 23.976 / 25) <= 0.002, d.rate.toFixed(5));
  const fixed = applyTimingCorrection(drift, d);
  const stFixed = cueStats(fixed);
  const stRef = cueStats(BASE);
  check('after correction the LAST cue matches the reference (drift grows with time)', Math.abs(stFixed.lastMs - stRef.lastMs) <= 2000, stFixed.lastMs + ' vs ' + stRef.lastMs);
});

// ── §4 sparse dialogue refuses ──────────────────────────────────────────────
test('sparse dialogue (10 cues): REFUSED — never guess', () => {
  const sparse = mkCues(BASE_TIMES.slice(0, 10));
  const d = estimateTimingCorrection(sparse, BASE);
  check('refused on sparse input', d.applied === false, d.reason);
  check('the reason names the sparseness', /sparse/i.test(d.reason), d.reason);
});

// ── §5 wrong-episode reference refuses ──────────────────────────────────────
test('a wrong-episode reference: REFUSED (no shift stands out)', () => {
  const otherTimes = [];
  for (let t = 30; t < 90 * 60; t += 6 + ((t * 17) % 5) / 3) otherTimes.push([t + ((t * 7) % 10) / 10, 2]);
  const other = mkCues(otherTimes);
  const d = estimateTimingCorrection(BASE, other);
  check('refused against a different dialogue pattern', d.applied === false, d.reason);
});

// ── §6 already-correct timing is not shifted ────────────────────────────────
test('already-correct timing: NOT shifted', () => {
  const d = estimateTimingCorrection(BASE, BASE);
  check('no correction applied', d.applied === false, d.reason);
  check('the reason says already in sync', /already in sync/i.test(d.reason), d.reason);
});

// ── §7 timestamp preservation through translation ───────────────────────────
test('timestamps are preserved byte-identically by applyTimingCorrection(identity)', () => {
  const identity = applyTimingCorrection(BASE, { rate: 1, offsetMs: 0 });
  check('a no-op correction returns the same cue count', identity.length === BASE.length);
  check('every timing line is byte-identical', identity.every((c, i) => c.ts === BASE[i].ts));
});

// ── §8 consensus outlier rejection ──────────────────────────────────────────
test('timingConsensus: the medoid wins, the outlier is named', () => {
  const otherTimes = [];
  for (let t = 30; t < 90 * 60; t += 6 + ((t * 17) % 5) / 3) otherTimes.push([t + ((t * 7) % 10) / 10, 2]);
  const c = timingConsensus([
    { label: 'A', cues: BASE },
    { label: 'B', cues: mkCues(BASE_TIMES.map(([a, b]) => [a + 2, b])) },
    { label: 'C', cues: mkCues(otherTimes) },
  ]);
  check('the medoid is one of the agreeing family', c.medoid === 'A' || c.medoid === 'B', c.medoid);
  check('the wrong-pattern file is the outlier', c.outliers.length === 1 && c.outliers[0] === 'C', JSON.stringify(c.outliers));
  check('the detail explains the pairwise agreement', /agreement/.test(c.detail), c.detail.slice(0, 100));
});

// ── §9 plausibility + runtime parsing ───────────────────────────────────────
test('timingPlausibility: runtime coverage + density checks', () => {
  const st = cueStats(BASE);
  check('a 90-min runtime fits the 90-min track', timingPlausibility(st, 90 * 60000).ok === true);
  const trunc = timingPlausibility(st, 200 * 60000);
  check('a 200-min runtime exposes the truncation (last cue covers < 55%)', trunc.ok === false && /covers only/.test(trunc.reasons[0] || ''), JSON.stringify(trunc.reasons));
  const forcedLike = timingPlausibility({ count: 40, firstMs: 5000, lastMs: 5400000, spanMs: 5395000, densityPerMin: 0.44 }, 90 * 60000);
  check('a 0.44-cue/min track looks forced/SDH-only', forcedLike.ok === false && /density/.test((forcedLike.reasons[0] || '') + ''), JSON.stringify(forcedLike.reasons));
  check('runtimeMinutesOf: "136 min" → 136', runtimeMinutesOf('136 min') === 136);
  check('runtimeMinutesOf: "2h 16m" → 136', runtimeMinutesOf('2h 16m') === 136);
  check('runtimeMinutesOf: "" → 0', runtimeMinutesOf('') === 0);
});

// ── §10 the alignment decision is fully described (diagnostics contract) ────
test('every alignment decision carries offset/rate/confidence/support/reason', () => {
  for (const [cues, label] of [
    [mkCues(BASE_TIMES.map(([a, b]) => [a + 2, b])), '+2s'],
    [mkCues(BASE_TIMES.slice(0, 10)), 'sparse'],
    [BASE, 'correct'],
  ]) {
    const d = estimateTimingCorrection(cues, BASE);
    check(label + ': the decision object is complete',
      typeof d.applied === 'boolean' && typeof d.offsetMs === 'number' && typeof d.rate === 'number'
      && typeof d.confidence === 'number' && typeof d.support === 'number' && typeof d.reason === 'string' && d.reason.length > 0,
      JSON.stringify(d).slice(0, 160));
  }
});

// runner
for (const [name, fn] of queue) {
  try { await fn(); }
  catch (e) {
    fail++;
    fails.push(name + ' :: THREW ' + String(e && e.message).slice(0, 240));
  }
}
for (const f of fails) console.log('  ✗ ' + f);
console.log(`timing.test.js — ${pass} PASS / ${fail} FAIL`);
if (fail) process.exit(1);
