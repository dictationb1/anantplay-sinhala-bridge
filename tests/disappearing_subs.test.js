/* Disappearing-subtitles regression suite — the REAL tests the owner's
 * evidence pack claimed to deliver ("tests/disappearing_subs.test.js spec in
 * evidence ZIP") but did not: this file is executable, runs under
 * `node tests/run-all.js`, and is split into two halves that together cover
 * every mechanism in evidence/disappearing_subtitles_root_cause.md:
 *
 *  §1  a 30 s-gap (silence) SRT: every cue — including the ones AFTER the
 *      gap — survives parse → clean → reassemble (the bridge can never hand
 *      the player a file that stops at the first silence), and plausibility
 *      with an unknown runtime does not reject a gapped track.
 *  §2  a truncated SRT (last cue at 40% of the runtime): the file itself is
 *      still parseable (a direct request is served 200, never a parse-502),
 *      the plausibility gate names the truncation so the pipeline drops it
 *      with `continue` (ranking-level) instead of throwing, and patch 07 makes
 *      the player walk to the NEXT file instead of failing the video.
 *  §3  constant +2 s offset: the safe aligner recovers it exactly.
 *  §4  rate 1.0417 (25→24 fps) drift: the safe aligner recovers the rate.
 *  §5  recap/intro-cut: a ±120 s cut inside the ±150 s bound is detected and
 *      applied; an 8-minute recap (both directions) is REFUSED — an
 *      out-of-range shift is never applied, which is exactly how a bad sync
 *      fit can no longer push cues out of the visible window.
 *  §6  SELECTION_FLAG_DEFAULT across a mid-stream reload: static invariants on
 *      pr-patch/07 (offline) + source-level invariants on the REAL AnantPlay
 *      PlayerActivity with patches 01–07 applied (CI sets ANANTPLAY_SRC; the
 *      section prints SKIPPED locally when no checkout is present).
 *
 * The app-source half is a hard gate in CI (both workflows clone
 * AnantPlay/android, apply pr-patch/0*.patch and run this file with
 * ANANTPLAY_SRC set). Zero network in the offline half: every SRT is synthetic
 * (Sinhala text is synthetic test cues, no copyrighted content). */
import assert from 'node:assert/strict';
import { readFileSync, existsSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

let pass = 0, fail = 0;
const queue = [];
const fails = [];
function test(name, fn) { queue.push([name, fn]); }
function check(name, cond, info) {
  if (cond) { pass++; }
  else { fail++; fails.push(name + (info !== undefined ? ' :: ' + String(info).slice(0, 240) : '')); }
}

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');

import { cueStats, timingPlausibility, estimateTimingCorrection, applyTimingCorrection } from '../worker/src/timing.js';
import { toCleanSrt, parseSrtCues, reassembleSrt } from '../worker/src/lib.js';

// ── synthetic SRT builders (Sinhala test cues, no copyrighted content) ──────
const msTs = (s) => {
  const h = Math.floor(s / 3600), m = Math.floor((s % 3600) / 60), x = Math.floor(s % 60);
  const mm = Math.round((s - Math.floor(s)) * 1000);
  return String(h).padStart(2, '0') + ':' + String(m).padStart(2, '0') + ':' + String(x).padStart(2, '0') + ',' + String(mm).padStart(3, '0');
};
const mkCues = (times) => times.map(([a, b], i) => ({ ts: msTs(a) + ' --> ' + msTs(a + b), lines: ['දෙබස ' + (i + 1)] }));
const toSrt = (cues) => cues.map((c, n) => `${n + 1}\n${c.ts}\n${c.lines.join('\n')}`).join('\n\n') + '\n';

// a 90-minute jittered dialogue track (the reference cut)
const BASE_TIMES = [];
for (let t = 12; t < 90 * 60; t += 4 + ((t * 13) % 7) / 2) BASE_TIMES.push([t + ((t * 31) % 10) / 10, 2.5]);
const BASE = mkCues(BASE_TIMES);

// ── §1 30 s cue gaps (silence) must never read as "gone forever" ────────────
test('§1 gap SRT: every cue survives clean→parse→reassemble, gaps included', () => {
  // 30 s of silence between every 3 s cue — a long silent stretch mid-movie
  const gapped = [];
  for (let t = 0, n = 0; n < 60; n++, t += 33) gapped.push([t, 3]);
  const srt = toSrt(mkCues(gapped));
  const clean = toCleanSrt(srt);                       // publishable: no throw
  const cues = parseSrtCues(clean.text);
  check('§1 all 60 cues parsed (nothing stops at the first gap)', cues.length === 60, cues.length);
  const st = cueStats(cues);
  check('§1 the LAST cue after the final gap is still there', st.lastMs >= gapped[59][0] * 1000, st.lastMs);
  const rt = parseSrtCues(reassembleSrt(cues));
  check('§1 reassembly round-trips every cue', rt.length === 60, rt.length);
  // even the all-gap file is never mistaken for a STUB (count < 8 → score 0):
  // silence demotes the file by density, it never erases its cues
  const p = timingPlausibility(cueStats(cues), 0);
  check('§1 a gapped file is demoted by density, never zeroed as a stub',
    p.score > 0 && !(p.reasons || []).some((r) => /implausibly few cues/.test(r)), JSON.stringify(p));
});

test('§1b a REAL dialogue track containing 30 s silences still publishes', () => {
  // dense dialogue blocks (10 cues / 30 s) separated by 30 s of silence —
  // exactly the "gap inside a normal movie" the renderer must survive
  const times = [];
  for (let block = 0; block < 89; block++) {
    for (let i = 0; i < 10; i++) times.push([block * 60 + i * 3, 2.5]);
  }
  const cues = mkCues(times);
  const parsed = parseSrtCues(toCleanSrt(toSrt(cues)).text);
  check('§1b every cue after every 30 s silence survives the parse', parsed.length === times.length, parsed.length);
  const p = timingPlausibility(cueStats(parsed), 90 * 60000);
  check('§1b the track passes plausibility with its silences intact', p.ok === true, JSON.stringify(p.reasons));
});

// ── §2 truncated SRT: honest demotion, never a whole-video 502 ──────────────
test('§2 truncated SRT (40% of runtime): parseable, named, never a parse-502', () => {
  const truncTimes = BASE_TIMES.filter(([a]) => a < 0.4 * 90 * 60); // last cue at 36 min of 90
  const trunc = mkCues(truncTimes);
  // (a) the file itself is fine to serve: a direct request gets the bytes
  const clean = toCleanSrt(toSrt(trunc));
  const cues = parseSrtCues(clean.text);
  check('§2 a truncated file still parses cue-for-cue (served 200, not 502)', cues.length === truncTimes.length, cues.length);
  // (b) with the runtime known, plausibility NAMES the truncation (the
  //     pipeline records 'timing-reject' and `continue`s to the next candidate
  //     — see pipeline.js — it never throws, so one half file can never 502
  //     or auto-fail the whole video)
  const p = timingPlausibility(cueStats(cues), 90 * 60000);
  check('§2 plausibility flags the truncation', p.ok === false, JSON.stringify(p.reasons));
  check('§2 the reason names the coverage shortfall', (p.reasons || []).some((r) => /covers only/.test(r)), JSON.stringify(p.reasons));
  // (c) the pipeline's reject path is a ranking-level `continue`, not a throw
  const pipelineSrc = readFileSync(join(ROOT, 'worker/src/pipeline.js'), 'utf8');
  const rejectBlock = /if \(!plaus\.ok\) \{[\s\S]{0,400}?continue;[\s\S]{0,80}?\}/.exec(pipelineSrc);
  check('§2 pipeline drops an implausible candidate with `continue` (never throw/502)', !!rejectBlock,
    rejectBlock ? '' : 'no `if (!plaus.ok) … continue` block found in pipeline.js');
});

// ── §3 constant +2 s offset recovered exactly ───────────────────────────────
test('§3 sync fit: constant +2 s offset detected and applied', () => {
  const shifted = mkCues(BASE_TIMES.map(([a, b]) => [a + 2, b]));
  const d = estimateTimingCorrection(shifted, BASE);
  check('§3 the correction is applied', d.applied === true, d.reason);
  check('§3 the offset is ≈ −2000 ms (maps human→reference)', Math.abs(d.offsetMs + 2000) <= 250, d.offsetMs);
  check('§3 the rate stays 1 (pure offset)', Math.abs(d.rate - 1) < 0.002, d.rate);
  const fixed = applyTimingCorrection(shifted, d);
  check('§3 after correction the first cue is back at the reference time',
    Math.abs(cueStats(fixed).firstMs - cueStats(BASE).firstMs) <= 300, cueStats(fixed).firstMs);
});

// ── §4 rate 1.0417 (25→24 fps) recovered ───────────────────────────────────
test('§4 sync fit: rate 1.0417 drift detected and applied', () => {
  // a file timed for 25 fps played against a 24 fps master: cues at 24/25 of
  // the reference times → the fit must come back with rate 25/24 = 1.041667
  const drift = mkCues(BASE_TIMES.map(([a, b]) => [a * (24 / 25), b]));
  const d = estimateTimingCorrection(drift, BASE);
  check('§4 the drift correction is applied', d.applied === true, d.reason);
  check('§4 the rate is ≈ 1.0417 (25/24)', Math.abs(d.rate - 25 / 24) <= 0.002, d.rate.toFixed(5));
  const fixed = applyTimingCorrection(drift, d);
  check('§4 after correction the LAST cue matches the reference (drift grows with time)',
    Math.abs(cueStats(fixed).lastMs - cueStats(BASE).lastMs) <= 2000,
    cueStats(fixed).lastMs + ' vs ' + cueStats(BASE).lastMs);
});

// ── §5 recap/intro-cut: in-range detected, 8-minute REFUSED ─────────────────
test('§5 recap: ±120 s cut applied; an 8-minute recap is REFUSED (never out of range)', () => {
  // (a) a 2-minute intro cut sits inside the ±150 s bound → detected + applied
  const cut = mkCues(BASE_TIMES.map(([a, b]) => [a - 120, b]));
  const dCut = estimateTimingCorrection(cut, BASE);
  check('§5 a 120 s intro cut is detected and applied', dCut.applied === true, dCut.reason);
  check('§5 the offset is ≈ +120000 ms', Math.abs(dCut.offsetMs - 120000) <= 500, dCut.offsetMs);
  // (b) first dialogue 8 minutes late / early: BOTH directions are refused —
  //     applying a ±480 s shift is exactly the "sync fit pushed the cues out
  //     of the visible window" failure, so the aligner must leave the file
  //     unshifted (the player then shows the file as-is, never blank)
  for (const [label, delta] of [['8 min late', 480], ['8 min early', -480]]) {
    const recap = mkCues(BASE_TIMES.map(([a, b]) => [a + delta, b]));
    const d = estimateTimingCorrection(recap, BASE);
    check('§5 an ' + label + ' recap is REFUSED (applied=false — cues never moved out of range)',
      d.applied === false, d.applied ? d.reason : '');
  }
});

// ── §6 SELECTION_FLAG_DEFAULT across a mid-stream reload ────────────────────
test('§6a patch 07 keeps the DEFAULT flag and invalidation rules intact (offline)', () => {
  const p = readFileSync(join(ROOT, 'pr-patch/07-subtitle-fallback.patch'), 'utf8');
  const removed = p.split('\n').filter((l) => l.startsWith('-') && !l.startsWith('---'));
  // the patch must never DELETE the flag logic (showSubtitle / stretchSubtitle)
  check('§6a patch 07 removes no setSelectionFlags line',
    !removed.some((l) => l.includes('setSelectionFlags')), removed.filter((l) => l.includes('setSelectionFlags')).join(' | '));
  check('§6a patch 07 removes no reloadSubtitles line',
    !removed.some((l) => l.includes('reloadSubtitles')), removed.filter((l) => l.includes('reloadSubtitles')).join(' | '));
  // a failed file must not be remembered as the pick (next playback re-arms)
  check('§6a patch 07 never remembers a failed file (Subs.remember(k, null))',
    /Subs\.remember\(k, null\)/.test(p));
  // the 202-retry chain keeps ONE request id: a retry is never invalidated
  // mid-chain by subtitleRequest++ (the orphaned-fetch mechanism)
  check('§6a patch 07 retries carry the SAME request id (no ++ in the retry path)',
    /fetchSubtitle\(sub, request, attempt \+ 1, chain, at\)/.test(p));
  // the auto-pick line: the OLD found.get(0) must be REMOVED and the chain
  // call ADDED (both appear in the diff — judging added/removed lines apart)
  const added = p.split('\n').filter((l) => l.startsWith('+') && !l.startsWith('+++'));
  const delled = p.split('\n').filter((l) => l.startsWith('-') && !l.startsWith('---'));
  check('§6a patch 07 removes the bare found.get(0) auto-pick',
    delled.some((l) => l.includes('findSubs(lang, found -> addSubtitle(found.get(0))')),
    delled.filter((l) => l.includes('findSubs')).join(' | '));
  check('§6a patch 07 adds the chain walk in its place',
    added.some((l) => l.includes('findSubs(lang, found -> addSubtitleChain(found, 0)')),
    added.filter((l) => l.includes('findSubs')).join(' | '));
});

test('§6b the REAL AnantPlay source keeps every disappearing-guard (ANANTPLAY_SRC)', () => {
  const src = process.env.ANANTPLAY_SRC || '';
  const pa = src && join(src, 'src/me/champdev/weblock/PlayerActivity.java');
  if (!src || !existsSync(pa)) {
    console.log('  · §6b SKIPPED — set ANANTPLAY_SRC=<AnantPlay/android checkout with pr-patch/0*.patch applied> (CI runs this)');
    return;
  }
  const java = readFileSync(pa, 'utf8');
  const body = (re) => { const m = re.exec(java); return m ? m[0] : null; };

  // 1) the renderer recomputes visibility on EVERY cue group — a silent gap
  //    shows GONE for that frame and VISIBLE again at the next cue (never a
  //    sticky "gone forever")
  check('§6b showCues recomputes GONE/VISIBLE on every call (no sticky hide)',
    /setVisibility\(sb\.length\(\) == 0 \? View\.GONE : View\.VISIBLE\)/.test(java));
  // 2) showSubtitle marks the NEW file default and zeroes only the others
  const showSub = /void showSubtitle\(Subs\.Sub sub, SubFetch\.Fetched f\) \{[\s\S]{0,1400}?reloadSubtitles\(\);/.exec(java);
  check('§6b showSubtitle gives the new file SELECTION_FLAG_DEFAULT',
    !!showSub && /\.setLabel\([\s\S]{0,220}?\.setSelectionFlags\(C\.SELECTION_FLAG_DEFAULT\)/.test(showSub[0]));
  check('§6b showSubtitle zeroes the OTHER entries only',
    !!showSub && /for \(int i = 0; i < subList\.size\(\); i\+\+\) subList\.set\(i, subList\.get\(i\)\.buildUpon\(\)\.setSelectionFlags\(0\)\.build\(\)\);/.test(showSub[0]));
  // 3) every reload RE-ENABLES the text track: the setup-time
  //    setTrackTypeDisabled(TEXT, true) can never latch across a reload
  const reload = /void reloadSubtitles\(\) \{[\s\S]{0,600}?player\.prepare\(\);/.exec(java);
  check('§6b reloadSubtitles re-enables TRACK_TYPE_TEXT (the setup disable cannot latch)',
    !!reload && /setTrackTypeDisabled\(C\.TRACK_TYPE_TEXT, false\)/.test(reload[0]));
  // 4) a rate-stretch copy also carries the DEFAULT flag
  const stretch = /void stretchSubtitle\(SubSync\.Fit fit\) \{[\s\S]{0,1600}?reloadSubtitles\(\);/.exec(java);
  check('§6b stretchSubtitle rebuilds the copy with SELECTION_FLAG_DEFAULT',
    !!stretch && /\.buildUpon\(\)\.setUri\(Uri\.fromFile\(out\)\)\.setSelectionFlags\(C\.SELECTION_FLAG_DEFAULT\)/.test(stretch[0]));
  // 5) PATCH 07's guards must be present: this section only passes on a tree
  //    where the fallback chain is applied (CI applies pr-patch/0*.patch first)
  check('§6b patch 07 is applied (addSubtitleChain present)',
    /void addSubtitleChain\(java\.util\.List<Subs\.Sub> found, int at\)/.test(java),
    'run against a checkout with pr-patch/0*.patch applied');
  check('§6b the auto path walks the chain (no bare found.get(0) auto-pick)',
    /findSubs\(lang, found -> addSubtitleChain\(found, 0\)/.test(java));
  check('§6b a failed file falls through to the NEXT one (nextSubtitle)',
    /private void nextSubtitle\(Subs\.Sub failed/.test(java));
  check('§6b in-chain retries keep the same request id (no orphaned fetch)',
    /fetchSubtitle\(sub, request, attempt \+ 1, chain, at\)/.test(java));
  console.log('  · §6b ran against ' + src + ' (PlayerActivity.java, patches applied)');
});

// ── runner (same contract as every other suite: one summary line) ───────────
for (const [name, fn] of queue) {
  try { fn(); } catch (e) { fail++; fails.push(name + ' :: THREW ' + (e && e.message)); }
}
console.log(`disappearing_subs.test.js — ${pass} PASS / ${fail} FAIL${fail ? ' ❌' : ' ✅'}`);
if (fail) { console.log(fails.slice(0, 12).map((f) => '  ✗ ' + f).join('\n')); process.exit(1); }
