/* AnantPlay Sinhala Subtitle Bridge v5.2 — timing.js
 *
 * THE SAFE TIMING ENGINE (the delay / desync fixes the Worker can honestly do).
 *
 * ARCHITECTURE TRUTH (never faked here): the Worker never receives the stream
 * URL, audio, duration or filename — AnantPlay sends only type + IMDb id +
 * season/episode. True voice sync is therefore IMPOSSIBLE bridge-side; what IS
 * possible, and what this module implements, is:
 *
 *   1. timing plausibility  — does a candidate file look like a complete,
 *      right-cut, right-fps track for THIS title (cue count, last-cue vs
 *      runtime, density, first-dialogue time)? A wrong-cut/wrong-fps file
 *      loses to a plausible one BEFORE it is chosen as a translation base.
 *   2. timing consensus     — when several reference subtitles for the same
 *      identity exist, cluster their cue-onset patterns, keep the medoid
 *      family and reject outlier-timing files.
 *   3. safe alignment       — estimate a constant offset and/or fps-style
 *      drift between a human Sinhala candidate and a trusted reference for
 *      the SAME identity. Apply a correction ONLY above a strict confidence
 *      threshold, within bounded limits, with every decision logged. If
 *      confidence is low the file is served UNSHIFTED — an alignment guess
 *      must never make timing worse.
 *
 * Zero imports (lib.js's parseTsMs is re-implemented locally to keep this
 * module cycle-free and usable from lib.js itself). Zero Node-only APIs.
 */

// ── cue statistics ──────────────────────────────────────────────────────────

/** "00:00:01,000 --> 00:00:03,500" → {t0,t1} ms or null. */
function tsMsOf(tsLine) {
  const m = /(\d+):(\d{2}):(\d{2})[,.](\d{1,3})\s*-->\s*(\d+):(\d{2}):(\d{2})[,.](\d{1,3})/.exec(String(tsLine || ''));
  if (!m) return null;
  const ms = (h, mi, s, f) => ((Number(h) * 60 + Number(mi)) * 60 + Number(s)) * 1000 + Number(String(f).padEnd(3, '0'));
  return { t0: ms(m[1], m[2], m[3], m[4]), t1: ms(m[5], m[6], m[7], m[8]) };
}

/** Basic timing statistics over parsed cues [{ts, lines}]. */
function cueStats(cues) {
  const list = (cues || []).filter((c) => c && c.ts && tsMsOf(c.ts));
  if (!list.length) return { count: 0, firstMs: 0, lastMs: 0, spanMs: 0, densityPerMin: 0 };
  let first = Infinity, last = 0;
  for (const c of list) {
    const t = tsMsOf(c.ts);
    if (!t) continue;
    if (t.t0 < first) first = t.t0;
    if (t.t1 > last) last = t.t1;
  }
  const spanMs = Math.max(0, last - first);
  return {
    count: list.length,
    firstMs: first === Infinity ? 0 : first,
    lastMs: last,
    spanMs,
    densityPerMin: spanMs > 0 ? +(list.length / (spanMs / 60000)).toFixed(2) : 0,
  };
}

/** "136 min" / "136" / "2h 16m" / "PT2H16M" → minutes (0 when unknown). */
function runtimeMinutesOf(raw) {
  const s = String(raw || '');
  let m = /(\d{1,3})\s*min/i.exec(s);
  if (m) return Number(m[1]);
  m = /(\d{1,2})\s*h(?:ou?rs?)?\s*(?:(\d{1,2})\s*m(?:in)?s?)?/i.exec(s);
  if (m) return Number(m[1]) * 60 + Number(m[2] || 0);
  m = /^(\d{1,3})$/.exec(s.trim());
  if (m && Number(m[1]) >= 10 && Number(m[1]) <= 600) return Number(m[1]);
  return 0;
}

/**
 * Is this file a plausible complete track for a runtime?
 * runtimeMs unknown (0) → only the structural checks apply.
 * Returns { ok, score (0..1), reasons[] } — reasons are human-readable for
 * the troubleshoot log; score feeds the candidate ranking.
 */
function timingPlausibility(stats, runtimeMs) {
  const reasons = [];
  let score = 1;
  if (!stats || !stats.count || stats.count < 8) {
    return { ok: false, score: 0, reasons: ['implausibly few cues (' + (stats ? stats.count : 0) + ') — stub or truncated file'] };
  }
  const runtime = Number(runtimeMs) || 0;
  if (runtime > 0) {
    const cover = stats.lastMs / runtime;
    if (cover < 0.55) { reasons.push('last cue at ' + (stats.lastMs / 60000).toFixed(1) + ' min covers only ' + Math.round(cover * 100) + '% of the runtime — truncated or wrong cut'); score *= Math.max(0.05, cover / 0.55); }
    if (cover > 1.4) { reasons.push('last cue 40%+ beyond the runtime — wrong title or wrong cut'); score *= 0.4; }
    const expDensity = 6; // a dialogue track runs ~4–20 cues/min
    if (stats.densityPerMin < 2.5) { reasons.push('cue density ' + stats.densityPerMin + '/min is too low for dialogue — forced/SDH-only or truncated'); score *= Math.max(0.05, stats.densityPerMin / expDensity); }
    if (stats.densityPerMin > 40) { reasons.push('cue density ' + stats.densityPerMin + '/min is absurdly high — karaoke/lyrics file'); score *= 0.3; }
  } else {
    if (stats.densityPerMin > 0 && stats.densityPerMin < 2) { reasons.push('cue density ' + stats.densityPerMin + '/min looks forced/SDH-only'); score *= 0.4; }
  }
  if (stats.firstMs > 20 * 60 * 1000) { reasons.push('first cue at ' + (stats.firstMs / 60000).toFixed(1) + ' min — dialogue starts suspiciously late'); score *= 0.6; }
  return { ok: reasons.length === 0, score: +Math.max(0, Math.min(1, score)).toFixed(3), reasons };
}

// ── onset profiles + cross-correlation (consensus + alignment) ──────────────

/** A 500ms-resolution activity profile from cue onsets (Float64Array of onset
 *  COUNTS per bin — more informative than binary). Robust to completely
 *  different cue splits: two subtitle files of the same cut produce highly
 *  correlated profiles even with different cue counts. */
function onsetProfile(cues, binMs) {
  const bin = binMs || 500;
  const list = (cues || []).filter((c) => c && c.ts && tsMsOf(c.ts));
  if (!list.length) return null;
  let maxMs = 0;
  const onsets = [];
  for (const c of list) {
    const t = tsMsOf(c.ts);
    if (!t) continue;
    onsets.push(t.t0);
    if (t.t1 > maxMs) maxMs = t.t1;
  }
  const n = Math.ceil(maxMs / bin) + 2;
  if (n < 8) return null;
  const prof = new Float64Array(n);
  for (const o of onsets) prof[Math.floor(o / bin)] += 1;
  return prof;
}

function profileScore(prof) {
  let s = 0;
  for (let i = 0; i < prof.length; i++) s += prof[i];
  return s;
}

/**
 * Bounded cross-correlation of two onset profiles.
 * Returns the best integer-bin shift of b against a plus a z-score of the
 * peak against the shift distribution: z = (best − mean)/std. A quasi-periodic
 * dialogue pattern always has strong runner-up peaks at multiples of the
 * sentence period, so best/runner-up ratios are fragile — the z-score is the
 * honest "does ANY shift stand out of the noise" measure.
 */
function xcorrBest(a, b, maxShiftBins) {
  const maxS = Math.max(1, Math.min(maxShiftBins || 360, Math.max(a.length, b.length)));
  const scores = new Float64Array(2 * maxS + 1);
  let best = -Infinity, bestShift = 0, si = 0;
  for (let s = -maxS; s <= maxS; s++, si++) {
    let m = 0;
    const aStart = Math.max(0, -s), aEnd = Math.min(a.length, b.length - s);
    for (let i = aStart; i < aEnd; i++) m += a[i] * b[i + s];
    scores[si] = m;
    if (m > best) { best = m; bestShift = s; }
  }
  let sum = 0;
  for (let i = 0; i < scores.length; i++) sum += scores[i];
  const mean = sum / scores.length;
  let varSum = 0;
  for (let i = 0; i < scores.length; i++) varSum += (scores[i] - mean) * (scores[i] - mean);
  const std = Math.sqrt(varSum / scores.length) || 1;
  return { shiftBins: bestShift, score: best, mean, std, z: (best - mean) / std };
}

// ── safe alignment: constant offset + fps-style drift ───────────────────────

/** The frame-rate families we test (ratio applied to the CANDIDATE's times):
 *  candidate_t * rate + offset ≈ reference_t. 1 = constant offset only. */
const ALIGN_RATES = [1, 25 / 23.976, 23.976 / 25, 24 / 23.976, 23.976 / 24, 25 / 24, 24 / 25];

const ALIGN_MIN_CUES = 25;          // sparse dialogue must refuse to guess
const ALIGN_Z = 6;                  // the peak shift must stand 6σ out of the noise
const ALIGN_INLIER_FRAC = 0.6;      // 60% of onsets within tolerance after fit
const ALIGN_TOLERANCE_MS = 700;     // per-onset tolerance for the inlier test
const ALIGN_MAX_OFFSET_MS = 150000; // never shift more than ±2.5 min
const ALIGN_MIN_OFFSET_MS = 300;    // below this the file is already in sync
const ALIGN_MIN_DRIFT = 0.002;      // |rate-1| below this = no real drift

/**
 * Estimate the timing correction that maps a HUMAN candidate onto a trusted
 * REFERENCE for the same identity (same IMDb id + season/episode — the caller
 * MUST guarantee that; a wrong-episode reference is caught by the confidence
 * gates, but the identity check is not this function's job).
 *
 * Returns ALWAYS a decision object:
 *   { applied, offsetMs, rate, confidence, support, method, reason }
 * applied=true only when every gate passed. Low confidence → applied=false and
 * the file is served UNSHIFTED.
 */
function estimateTimingCorrection(humanCues, refCues, opts) {
  const o = opts || {};
  void o;
  const hStats = cueStats(humanCues);
  const rStats = cueStats(refCues);
  if (hStats.count < ALIGN_MIN_CUES || rStats.count < ALIGN_MIN_CUES) {
    return { applied: false, offsetMs: 0, rate: 1, confidence: 0, support: 0, method: 'none', reason: 'refused: sparse dialogue (' + hStats.count + ' vs ' + rStats.count + ' cues — fewer than ' + ALIGN_MIN_CUES + ')' };
  }
  const refProf = onsetProfile(refCues);
  if (!refProf) {
    return { applied: false, offsetMs: 0, rate: 1, confidence: 0, support: 0, method: 'none', reason: 'refused: reference profile too short' };
  }
  // ±2.5 min of candidate shifts at 500 ms bins (the same bound as the
  // offset gate below — anything wider can only be a wrong-identity file)
  const maxShiftBins = Math.ceil(ALIGN_MAX_OFFSET_MS / 500);
  let best = null;
  for (const rate of ALIGN_RATES) {
    // rescale the human candidate's onsets by `rate`, then correlate
    const prof2 = onsetProfileScaled(humanCues, rate);
    if (!prof2) continue;
    const xc = xcorrBest(refProf, prof2, maxShiftBins);
    // a[i] matches b[i+s]  ⟺  ref_onset = human_onset − s  ⟺  offset = −s·bin
    const cand = { rate, offsetMs: -xc.shiftBins * 500, score: xc.score, z: xc.z };
    if (!best
      || cand.score > best.score
      || (cand.score === best.score && Math.abs(cand.rate - 1) < Math.abs(best.rate - 1))) best = cand;
  }
  if (!best) {
    return { applied: false, offsetMs: 0, rate: 1, confidence: 0, support: 0, method: 'none', reason: 'refused: no comparable timing profile' };
  }
  // the xcorr seed is bin-quantised; refine offset/rate on the raw onsets
  const fit = refineFit(humanCues, refCues, best.rate, best.offsetMs);
  const confidence = +Math.min(1, (best.z / (ALIGN_Z * 2)) * (fit.support >= 0.85 ? 1 : Math.max(0, fit.support) / 0.85)).toFixed(3);
  const reasonParts = [];
  if (best.z < ALIGN_Z) reasonParts.push('no shift stands out of the correlation noise (z=' + best.z.toFixed(1) + ' < ' + ALIGN_Z + ' — wrong episode or sparse dialogue?)');
  if (fit.support < ALIGN_INLIER_FRAC) reasonParts.push('only ' + Math.round(fit.support * 100) + '% of onsets line up (' + Math.round(ALIGN_INLIER_FRAC * 100) + '% needed)');
  if (Math.abs(fit.offsetMs) > ALIGN_MAX_OFFSET_MS) reasonParts.push('offset ' + (fit.offsetMs / 1000).toFixed(1) + 's beyond the ±' + (ALIGN_MAX_OFFSET_MS / 1000) + 's bound');
  if (fit.rate < 0.94 || fit.rate > 1.06) reasonParts.push('rate ' + fit.rate.toFixed(4) + ' outside the fps-drift bounds');
  if (reasonParts.length) {
    return { applied: false, offsetMs: fit.offsetMs, rate: fit.rate, confidence, support: +fit.support.toFixed(3), method: 'xcorr+refine', reason: 'refused: ' + reasonParts.join('; ') };
  }
  const needsShift = Math.abs(fit.offsetMs) >= ALIGN_MIN_OFFSET_MS || Math.abs(fit.rate - 1) >= ALIGN_MIN_DRIFT;
  if (!needsShift) {
    return { applied: false, offsetMs: fit.offsetMs, rate: fit.rate, confidence, support: +fit.support.toFixed(3), method: 'xcorr+refine', reason: 'already in sync (offset ' + Math.round(fit.offsetMs) + ' ms, rate ' + fit.rate.toFixed(4) + ') — left unshifted' };
  }
  return {
    applied: true,
    offsetMs: Math.round(fit.offsetMs),
    rate: +fit.rate.toFixed(6),
    confidence,
    support: +fit.support.toFixed(3),
    method: 'xcorr+' + (Math.abs(fit.rate - 1) >= ALIGN_MIN_DRIFT ? 'fps-drift' : 'constant-offset'),
    reason: 'applied: ' + (Math.abs(fit.rate - 1) >= ALIGN_MIN_DRIFT ? 'fps drift x' + fit.rate.toFixed(4) + ' + ' : '') + Math.round(fit.offsetMs) + ' ms offset (confidence ' + confidence + ', support ' + Math.round(fit.support * 100) + '%)',
  };
}

/** onsetProfile after scaling every onset by `rate` (500 ms count bins). */
function onsetProfileScaled(cues, rate) {
  const list = (cues || []).filter((c) => c && c.ts && tsMsOf(c.ts));
  if (!list.length) return null;
  let maxMs = 0;
  const onsets = [];
  for (const c of list) {
    const t = tsMsOf(c.ts);
    if (!t) continue;
    const o = t.t0 * rate;
    onsets.push(o);
    if (t.t1 * rate > maxMs) maxMs = t.t1 * rate;
  }
  const n = Math.ceil(maxMs / 500) + 2;
  if (n < 8) return null;
  const prof = new Float64Array(n);
  for (const o of onsets) prof[Math.floor(o / 500)] += 1;
  return prof;
}

/** Least-squares refine of offset (and small rate correction) around the xcorr
 *  seed, plus the inlier/support statistics. Maps human→ref:
 *  ref_t ≈ rate * human_t + offset. */
function refineFit(humanCues, refCues, rate0, offsetSeedMs) {
  const h = onsetsOf(humanCues);
  const r = onsetsOf(refCues);
  // pair each human onset with the nearest reference onset AFTER correction
  let rate = rate0;
  let offset = offsetSeedMs; // model: ref ≈ rate*human + offset (seed from xcorr)
  for (let iter = 0; iter < 3; iter++) {
    const pairs = [];
    const rSorted = r.slice().sort((a, b) => a - b);
    for (const ho of h) {
      const want = rate * ho + offset;
      // nearest reference onset to `want` within tolerance
      let lo = 0, hiB = rSorted.length - 1, best = -1;
      while (lo <= hiB) {
        const mid = (lo + hiB) >> 1;
        if (rSorted[mid] < want) { best = mid; lo = mid + 1; } else { hiB = mid - 1; }
      }
      for (const c of [best, best + 1]) {
        if (c >= 0 && c < rSorted.length && Math.abs(rSorted[c] - want) <= ALIGN_TOLERANCE_MS) {
          pairs.push([ho, rSorted[c]]);
          break;
        }
      }
    }
    if (pairs.length < ALIGN_MIN_CUES) return { rate, offsetMs: offset, support: pairs.length / Math.max(1, h.length) };
    // least squares ref = rate*human + offset
    let sx = 0, sy = 0, sxx = 0, sxy = 0;
    for (const [x, y] of pairs) { sx += x; sy += y; sxx += x * x; sxy += x * y; }
    const k = pairs.length;
    const denom = k * sxx - sx * sx;
    let newRate = rate0 === 1 && Math.abs(rate - 1) < 1e-6 ? 1 : rate;
    if (denom > 0 && rate0 !== 1) newRate = (k * sxy - sx * sy) / denom;
    let newOffset = (sy - newRate * sx) / k;
    if (!Number.isFinite(newRate) || !Number.isFinite(newOffset)) return { rate, offsetMs: offset, support: pairs.length / Math.max(1, h.length) };
    rate = newRate; offset = newOffset;
  }
  // final support: fraction of human onsets whose corrected time is within
  // tolerance of SOME reference onset
  const rSorted = r.slice().sort((a, b) => a - b);
  let inliers = 0;
  for (const ho of h) {
    const want = rate * ho + offset;
    let lo = 0, hiB = rSorted.length - 1, best = -1;
    while (lo <= hiB) {
      const mid = (lo + hiB) >> 1;
      if (rSorted[mid] < want) { best = mid; lo = mid + 1; } else { hiB = mid - 1; }
    }
    for (const c of [best, best + 1]) {
      if (c >= 0 && c < rSorted.length && Math.abs(rSorted[c] - want) <= ALIGN_TOLERANCE_MS) { inliers++; break; }
    }
  }
  return { rate, offsetMs: offset, support: inliers / Math.max(1, h.length) };
}

function onsetsOf(cues) {
  const out = [];
  for (const c of cues || []) {
    const t = c && c.ts ? tsMsOf(c.ts) : null;
    if (t) out.push(t.t0);
  }
  return out;
}

// ── timing consensus (medoid) ───────────────────────────────────────────────

/**
 * Among reference subtitle profiles for the same identity, pick the consensus
 * (medoid) family and mark outliers. profiles: [{label, cues}].
 * Returns { medoid: label|null, outliers: [label…], agree: bool, detail }.
 * With < 2 usable profiles everything is the "consensus" (nothing to compare).
 */
function timingConsensus(profiles) {
  const usable = (profiles || []).filter((p) => p && p.cues && cueStats(p.cues).count >= ALIGN_MIN_CUES);
  if (usable.length === 0) return { medoid: null, outliers: [], agree: true, detail: 'no usable reference profiles' };
  if (usable.length === 1) return { medoid: usable[0].label, outliers: [], agree: true, detail: 'single reference — nothing to compare' };
  const profs = usable.map((p) => onsetProfile(p.cues));
  const scores = usable.map(() => 0);
  const pairDetail = [];
  for (let i = 0; i < usable.length; i++) {
    for (let j = i + 1; j < usable.length; j++) {
      if (!profs[i] || !profs[j]) continue;
      const maxShift = Math.min(360, Math.max(profs[i].length, profs[j].length));
      const xc = xcorrBest(profs[i], profs[j], maxShift);
      const denom = Math.min(profileScore(profs[i]), profileScore(profs[j])) || 1;
      const agree = Math.min(1, xc.score / denom);
      scores[i] += agree; scores[j] += agree;
      pairDetail.push(usable[i].label + '↔' + usable[j].label + ': ' + Math.round(agree * 100) + '% onset agreement');
    }
  }
  let bestIdx = 0;
  for (let i = 1; i < usable.length; i++) if (scores[i] > scores[bestIdx]) bestIdx = i;
  const outliers = [];
  const maxShiftSelf = Math.min(360, Math.max((profs[bestIdx] || { length: 1 }).length, 1));
  for (let i = 0; i < usable.length; i++) {
    if (i === bestIdx || !profs[i] || !profs[bestIdx]) continue;
    const xc = xcorrBest(profs[bestIdx], profs[i], maxShiftSelf);
    const denom = Math.min(profileScore(profs[bestIdx]), profileScore(profs[i])) || 1;
    if (Math.min(1, xc.score / denom) < 0.5) outliers.push(usable[i].label);
  }
  return {
    medoid: usable[bestIdx].label,
    outliers,
    agree: outliers.length === 0,
    detail: pairDetail.join('; ') + (outliers.length ? ' — outliers: ' + outliers.join(', ') : ' — profiles agree'),
  };
}

// ── applying a correction (minimal, only when estimateTimingCorrection said yes) ──

/** ms → "00:00:01,000". */
function msToTs(ms) {
  const t = Math.max(0, Math.floor(Number(ms) || 0));
  const h = Math.floor(t / 3600000), m = Math.floor((t % 3600000) / 60000), s = Math.floor((t % 60000) / 1000);
  return String(h).padStart(2, '0') + ':' + String(m).padStart(2, '0') + ':' + String(s).padStart(2, '0') + ',' + String(t % 1000).padStart(3, '0');
}

/** Shift/rescale every cue of an SRT cue list by {rate, offsetMs}.
 *  corrected_t = original_t * rate + offsetMs (the same model the estimator
 *  fit). Returns a NEW cue list; the input is untouched. */
function applyTimingCorrection(cues, correction) {
  const c = correction || {};
  const rate = Number(c.rate) || 1;
  const off = Number(c.offsetMs) || 0;
  if (rate === 1 && off === 0) return (cues || []).slice();
  const out = [];
  for (const cue of cues || []) {
    const t = cue && cue.ts ? tsMsOf(cue.ts) : null;
    if (!t) { out.push(cue); continue; }
    out.push({
      idx: out.length,
      ts: msToTs(t.t0 * rate + off) + ' --> ' + msToTs(t.t1 * rate + off),
      lines: cue.lines,
    });
  }
  return out;
}

/**
 * v5.2.1: two-profile base-choice decision (the REAL production shape — the
 * pipeline compares exactly a primary base and one downloaded reference).
 * A pure 2-element medoid can never reject the primary (both are centroids of
 * their own single-member cluster) — the v5.2 claim that consensus rejects an
 * outlier base was mathematically impossible at n=2. This helper makes the
 * decision REAL: plausibility beats distance, and a merely-different-but-
 * plausible primary is kept (never switched without cause).
 */
function consensusBaseChoice(primaryCues, refCues, runtimeMs) {
  const sA = cueStats(primaryCues), sB = cueStats(refCues);
  const pA = timingPlausibility(sA, runtimeMs), pB = timingPlausibility(sB, runtimeMs);
  if (!pA.ok && pB.ok) {
    return { usePrimary: false, reason: 'primary implausible (' + pA.reasons[0] + '), reference plausible' };
  }
  if (pA.ok && !pB.ok) {
    return { usePrimary: true, reason: 'primary plausible, reference implausible (' + pB.reasons[0] + ')' };
  }
  if (!pA.ok && !pB.ok) {
    return { usePrimary: true, reason: 'both implausible — keeping primary (translation of a wrong base is still refused downstream)' };
  }
  // both plausible: keep the primary unless it is a clear density/coverage
  // outlier against the reference (a truncated-but-not-too-truncated file)
  const drift = Math.abs(sA.densityPerMin - sB.densityPerMin) / Math.max(sA.densityPerMin, sB.densityPerMin, 0.01);
  const cover = Math.abs(sA.lastMs - sB.lastMs) / Math.max(sA.lastMs, sB.lastMs, 1);
  if (drift > 0.35 && cover > 0.15) {
    return { usePrimary: false, reason: 'primary cue density/coverage diverges from the reference (drift ' + (drift * 100).toFixed(0) + '%, cover ' + (cover * 100).toFixed(0) + '%)' };
  }
  return { usePrimary: true, reason: 'both plausible; primary kept (2-profile consensus, no medoid fiction)' };
}

export {
  tsMsOf, cueStats, runtimeMinutesOf, timingPlausibility,
  onsetProfile, xcorrBest,
  estimateTimingCorrection, timingConsensus, consensusBaseChoice,
  applyTimingCorrection, msToTs,
  ALIGN_RATES, ALIGN_MIN_CUES,
};
