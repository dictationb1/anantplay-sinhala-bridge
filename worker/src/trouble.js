/* AnantPlay Sinhala Subtitle Bridge v5.2 — trouble.js
 *
 * THE PER-TITLE TROUBLESHOOT LOG (GET /api/troubleshoot).
 *
 * The owner's workflow this serves: a subtitle plays wrong (wrong movie /
 * wrong episode / desynced / partly untranslated). The owner opens the
 * dashboard, enters the title's type + IMDb id + season/episode, and gets ONE
 * privacy-scrubbed log that can be pasted to the AnantPlay developer or to
 * another AI agent (Arena) for emulator testing.
 *
 * What the log contains (all synthetic-safe, never full subtitle text):
 *   · timestamp + bridge version + schema version
 *   · the identity received (type/imdb/season/episode) and the metadata
 *     resolved (title/year/runtime)
 *   · every source decision from the live search (accept/reject + reason, via
 *     the same env.__trace the adapters write) — which rows were identity-
 *     rejected, episode-rejected, timing-rejected, and what survived
 *   · the CURRENT job record for si/ta: status, provider, quality, pivot
 *     language, integrity results, timing/alignment decisions, translation
 *     duration vs AnantPlay's ~35 s budget
 *   · the artifact: token schema version (is the served URL a v5.2 URL?),
 *     timing statistics of the published file (cue count, first/last cue,
 *     density) without any cue text
 *   · a SUSPECTED-LAYER verdict:
 *       bridge        — a bridge-side check failed (search/download/translate)
 *       source-file   — the chosen file's timing is off (offset/drift detected)
 *       translation   — integrity failures in the translated file
 *       app-side      — the bridge artifact is healthy; the symptom points at
 *                       AnantPlay (remembered pick/timing, permanent subtitle
 *                       cache, SubSync) — with the exact app-side checks
 *       unknown       — not enough evidence
 *
 * Privacy: no API keys, tokens (artifact tokens are shown truncated), IPs,
 * private URLs beyond the allowlisted hosts, or subtitle text. Every string
 * is pattern-scrubbed AND every configured secret value is redacted.
 *
 * Cost safety: the endpoint is rate-limited (guards.js, bucket
 * 'troubleshoot'), its search re-uses the 6 h hum: cache, and it downloads at
 * most ONE subtitle file (the currently-published artifact, to compute its
 * timing statistics) — never the full fleet ladder.
 *
 * Zero Node-only APIs.
 */

import { parseSrtCues, getSrt, decodeV5Token } from './lib.js';
import { PIPELINE_VERSION, SCHEMA_VER, TOKEN_SCHEMA_V, jobIsStale, getJob, langJobIdOf, metaOf, kvGet, kvPut, stremioSubtitleEntries } from './pipeline.js';
import { searchHumanSubsCached } from './sources.js';
import { cueStats } from './timing.js';
import { ringEvents, scrubSecrets, redactEnvSecrets, recordEvent } from './ring.js';
import { subvalStates } from './validate.js';

const ORIGIN_NOTE = 'AnantPlay v2.28.0 retries a 202 at +10 s/+25 s (~35 s budget), caches downloads per URL forever (no TTL), remembers the last subtitle pick and timing per title, and auto-picks the FIRST listing entry.';

async function jobSummary(env, type, imdb, season, episode, langCode) {
  const jobId = langJobIdOf(type, imdb, season, episode, langCode);
  const job = await getJob(env, jobId).catch(() => null);
  if (!job) return { jobId, exists: false };
  const out = {
    jobId,
    exists: true,
    status: job.status,
    source: job.source || null,
    provider: job.provider || null,
    quality: job.quality || null,
    polishStatus: job.polishStatus || null,
    lang: job.lang || langCode,
    sourceLang: job.sourceLang || null,
    pivotAi: !!job.pivotAi,
    identity: job.identity || null,
    episodeGate: job.episodeGate || null,
    integrity: job.integrity || null,
    error: job.error ? scrubSecrets(String(job.error)).slice(0, 200) : null,
    errorCode: job.errorCode || null,
    schemaVer: job.schemaVer || null,
    // v5.2.1 (Muse F): staleness is evaluated for EVERY status — a pre-bump
    // done job is stale too (its artifact must not be trusted/served)
    stale: jobIsStale(job),
  };
  if (job.timing) out.timing = job.timing;
  if (job.startedAt) {
    out.startedAt = new Date(job.startedAt).toISOString();
    out.durationSec = Math.max(0, Math.round(((job.updatedAt || job.startedAt) - job.startedAt) / 1000));
    out.withinAnantPlayBudget = out.durationSec <= 35;
  }
  // the artifact's timing statistics (never its text)
  if (job.status === 'done' && job.siToken) {
    // v5.2.1 (Muse F): the REAL token schema, decoded from the served token —
    // never a claimed string. legacy 16-hex tokens say so honestly.
    let tokenSchema = 'legacy 16-hex';
    try {
      const p = decodeV5Token(job.siToken);
      if (p) tokenSchema = 'v' + String(p.v || '?') + (p.g ? ' gen=' + p.g : ' gen=none');
    } catch (e) { /* keep the honest fallback */ }
    const text = await getSrt(env, job.siToken).catch(() => null);
    if (text) {
      const stats = cueStats(parseSrtCues(text));
      out.artifact = {
        tokenSchema,
        schemaCurrent: String(tokenSchema).startsWith('v' + TOKEN_SCHEMA_V),
        cues: stats.count,
        firstCueSec: Math.round(stats.firstMs / 100) / 10,
        lastCueSec: Math.round(stats.lastMs / 100) / 10,
        densityPerMin: stats.densityPerMin,
      };
    } else {
      out.artifact = { missing: true, tokenSchema, note: 'the siToken artifact is not in KV (evicted or never written)' };
    }
  }
  return out;
}

/** The layered verdict. Order matters: bridge failures beat file-timing beats
 *  translation beats app-side; 'unknown' only when there is no evidence. */
function verdictOf(report) {
  const notes = [];
  const jobs = [report.jobs.si, report.jobs.ta].filter(Boolean);
  const failing = jobs.filter((j) => j.exists && j.status === 'error');
  if (failing.length) {
    return {
      layer: 'bridge',
      evidence: 'job ' + failing.map((j) => j.errorCode || j.status).join(', ') + ': ' + (failing[0].error || ''),
      ownerAction: 're-request with ?fresh=1 (the error auto-expires in 60 s / 15 min). If it persists, share this log with the bridge developer.',
    };
  }
  // source-file timing: an applied alignment means the file WAS off (now fixed);
  // a REFUSED alignment with low confidence means unknown timing trust
  const timed = jobs.filter((j) => j.timing && j.timing.alignment);
  for (const j of timed) {
    const a = j.timing.alignment;
    if (a.applied) {
      notes.push('the ' + j.lang + ' file carried a ' + (Math.abs(a.rate - 1) >= 0.002 ? 'fps drift x' + a.rate : 'constant offset') + ' of ' + a.offsetMs + ' ms vs the trusted reference — the bridge APPLIED a correction (confidence ' + a.confidence + ')');
    }
  }
  const implausible = jobs.filter((j) => j.timing && j.timing.plausible === false);
  if (implausible.length) {
    return {
      layer: 'source-file',
      evidence: 'the chosen file fails timing plausibility: ' + (implausible[0].timing && JSON.stringify(implausible[0].timing.alignment || {})).slice(0, 160),
      ownerAction: 'request again with ?fresh=1 so the next-best candidate is chosen; if every source is off-cut, the intro-cut stream needs app-side timing (AnantPlay subtitle delay/SubSync).',
    };
  }
  // v5.2.1 (Muse F): the INTEGRITY verdict must come BEFORE any app-side
  // verdict — a done job with translation-integrity findings is a bridge/
  // translation problem, never "the artifact is healthy".
  const integrity = jobs.filter((j) => j.integrity && (j.integrity.emptyRetried > 0));
  if (integrity.length) {
    return {
      layer: 'translation',
      evidence: 'integrity findings in the translation: ' + JSON.stringify(integrity.map((j) => j.integrity)),
      ownerAction: 're-request with ?fresh=1; if it repeats, share this log — the provider chain log is included.',
    };
  }
  const translating = jobs.filter((j) => j.exists && j.status === 'translating');
  if (jobs.length && jobs.every((j) => !j.exists)) {
    return {
      layer: 'unknown',
      evidence: 'no job has ever run for this identity (the listing was never downloaded from, or caches are cold)',
      ownerAction: 'play the title in AnantPlay once, then re-run this log to see the lazy-start decisions.',
    };
  }
  if (translating.length && !jobs.some((j) => j.status === 'done')) {
    const slow = translating.some((j) => j.durationSec > 35);
    return {
      layer: slow ? 'bridge' : 'bridge',
      evidence: 'translation still in progress' + (slow ? ' and PAST AnantPlay\'s ~35 s budget (' + translating.map((j) => j.durationSec + 's').join(', ') + ') — the player gave up before the file landed' : ' (' + translating.map((j) => j.durationSec + 's').join(', ') + ' so far)'),
      ownerAction: slow ? 'wait ~1 min and replay; the finished file is cached forever. Slow cold translations are why the upstream 202-retry patch exists (pr-patch/02).' : 'wait for the 202 to clear, then re-run this log.',
    };
  }
  const done = jobs.filter((j) => j.status === 'done');
  if (done.length) {
    // v5.2.1 (Muse F): a MISSING artifact is a bridge problem — never call a
    // job without its served file "healthy"
    const broken = done.filter((j) => j.artifact && j.artifact.missing);
    if (broken.length) {
      return {
        layer: 'bridge',
        evidence: 'the done job\'s artifact is missing from storage (' + broken.map((j) => j.lang).join(', ') + ')',
        ownerAction: 're-request with ?fresh=1 to republish the artifact; if it repeats, share this log with the bridge developer.',
      };
    }
    // healthy bridge artifact → the symptom is app-side
    return {
      layer: 'app-side',
      evidence: 'the bridge artifact checks pass (' + done.map((j) => j.lang + ': ' + (j.quality || '?') + ', ' + (j.artifact ? j.artifact.cues + ' cues, last cue ' + j.artifact.lastCueSec + 's, token ' + j.artifact.tokenSchema : 'artifact missing')).join(' · ') + '). ' + (notes.length ? notes.join('; ') + '. ' : '') + ORIGIN_NOTE,
      ownerAction: 'In AnantPlay: (1) clear the app subtitle cache (Settings → Storage/Cache or the Subs "clear cache" action) — the app caches downloads per URL FOREVER; (2) check the remembered pick/timing for this title (pick the subtitle manually once, and reset Timing to 0); (3) verify Auto subtitles = your language and the addon URL is the v5.2 bridge; (4) if desync persists on an intro-cut stream, use the player\'s Subtitle Timing/SubSync — the bridge cannot hear the stream.',
    };
  }
  return { layer: 'unknown', evidence: 'no decisive evidence — share this log with the bridge developer', ownerAction: 'capture the AnantPlay on-screen behaviour alongside this log' };
}

/** Build the full report (JSON object). */
async function troubleshootReport(env, request, url) {
  const type = url.searchParams.get('type') === 'series' ? 'series' : 'movie';
  const imdbIn = String(url.searchParams.get('imdb') || '').trim();
  const season = type === 'series' ? Math.max(0, Math.min(999, Number(url.searchParams.get('season') || 0) || 0)) : 0;
  const episode = type === 'series' ? Math.max(0, Math.min(9999, Number(url.searchParams.get('episode') || 0) || 0)) : 0;
  if (!/^tt\d{4,10}$/.test(imdbIn)) {
    return { ok: false, error: 'give ?imdb=tt1234567 (use /api/resolve?title=… first) and optionally &type=series&season=1&episode=2' };
  }
  const meta = await metaOf(env, type, imdbIn).catch(() => null);

  // the live search with the decision trace (re-uses the 6 h hum: cache; the
  // trace fills on a cold run — a warm cache already carries the stamps)
  const trace = [];
  const envTrace = { ...env, __trace: trace };
  const fleet = await searchHumanSubsCached(envTrace, {
    type, imdb: imdbIn, season, episode,
    title: meta ? meta.name : '', year: meta ? meta.year : '',
    wantOsCodes: ['sin', 'tam', 'eng'],
  }).catch(() => ({ byLang: {}, failed: [] }));

  const jobs = {
    si: await jobSummary(env, type, imdbIn, season, episode, 'si'),
    ta: await jobSummary(env, type, imdbIn, season, episode, 'ta'),
  };
  // the dry listing (what AnantPlay's auto-pick would take as entry #1)
  let listingPreview = null;
  try {
    listingPreview = stremioSubtitleEntries('https://your-bridge.example', {
      type, imdb: imdbIn, season, episode, human: fleet.byLang, jobStates: {},
    }).slice(0, 6).map((e) => ({
      lang: e.lang,
      fileName: e.subtitleFileName,
      auto: /auto-translated/.test(String(e.subtitleFileName || '')),
      ai: !!e.ai,
    }));
  } catch (e) { /* preview is best-effort */ }
  // v5.3 (Owner Fix 12): the validation states — whether each listed human row
  // actually downloads (ok / bad + reason / pending). This is the FIRST thing
  // to look at when "the first Sinhala entry failed": a bad state here is the
  // bridge having proven the entry broken (it is dropped from live listings).
  let validation = null;
  try {
    validation = await subvalStates(env, fleet.byLang, { season, episode });
  } catch (e) { /* validation is best-effort */ }

  // v5.2.1 (Muse F): PER-TITLE events — the global ring is filtered to events
  // that actually reference this identity; nothing from other titles leaks in
  const titleNeedle = [imdbIn, type + ':' + imdbIn, (type === 'series' ? 'series' : 'movie') + ':' + imdbIn];
  const titleEvents = ringEvents()
    .filter((e) => { const j = JSON.stringify(e); return titleNeedle.some((n) => j.indexOf(n) >= 0); })
    .slice(0, 10);
  const report = {
    ok: true,
    generatedAt: new Date().toISOString(),
    bridge: { version: PIPELINE_VERSION, schemaVer: SCHEMA_VER, tokenSchema: 'v' + TOKEN_SCHEMA_V },
    identity: { type, imdb: imdbIn, season, episode },
    metadata: meta ? { title: meta.name, year: meta.year, runtimeMin: meta.runtime || 0 } : { resolved: false },
    search: {
      sourcesConsidered: {
        sin: (fleet.byLang.sin || []).length,
        tam: (fleet.byLang.tam || []).length,
        eng: (fleet.byLang.eng || []).length,
      },
      rows: {
        sin: (fleet.byLang.sin || []).slice(0, 5).map((r) => ({
          provider: r.provider, tier: r.tier, identity: r.identity || null,
          episodeGate: r.episodeGate || null, ai: !!r.ai, forced: !!r.forced,
          fps: r.fps || null, release: scrubSecrets(String(r.release || '')).slice(0, 60),
        })),
        eng: (fleet.byLang.eng || []).slice(0, 3).map((r) => ({ provider: r.provider, ai: !!r.ai, identity: r.identity || null })),
      },
      // v5.2.1: every free-text leg/trace string is scrubbed BEFORE it can be
      // cached or rendered — the raw report object is as clean as its output
      failedLegs: (fleet.failed || []).slice(0, 5).map((x) => scrubSecrets(String(x)).slice(0, 120)),
      decisionTrace: trace.slice(0, 40).map((t) => ({
        source: String(t.source || ''), decision: String(t.decision || ''),
        detail: scrubSecrets(String(t.detail || '')).slice(0, 160),
      })),
      episodeRule: season > 0 && episode > 0
        ? 'episode request: only episode-PROVEN rows are listed (season packs / unproven posts are omitted so the episode-exact auto-translation is the pick)'
        : 'not an episode request: no episode filter applied',
    },
    listingPreview,
    validation,
    jobs,
    recentEvents: titleEvents.map((e) => ({
      t: e.t, type: e.type, source: e.source, decision: e.decision,
      detail: scrubSecrets(String(e.detail || '')).slice(0, 160),
    })),
  };
  report.verdict = verdictOf(report);
  recordEvent('diag', 'troubleshoot', 'ok', null, 0, type + ' ' + imdbIn + ' → ' + report.verdict.layer);
  return report;
}

/**
 * Render the report as shareable Markdown.
 * v5.2.1 (Muse F): the RENDERER scrubs every dynamic string itself — a caller
 * that builds a report object by hand (the dashboard preview, tests, another
 * agent) can never leak a secret through this function. The endpoint scrubs
 * AGAIN at the response boundary (defence in depth).
 */
function troubleshootMarkdown(r) {
  const S = (x) => scrubSecrets(String(x === null || x === undefined ? '' : x));
  if (!r || !r.ok) return '# Troubleshoot log\n\n' + S((r && r.error) || 'error');
  const L = [];
  L.push('# AnantPlay Sinhala Bridge — Troubleshoot Log');
  L.push('');
  L.push('- generated: ' + r.generatedAt + ' · bridge v' + r.bridge.version + ' (schema ' + r.bridge.schemaVer + ', token ' + r.bridge.tokenSchema + ')');
  L.push('- identity: ' + r.identity.type + ' ' + r.identity.imdb + (r.identity.season ? ' S' + r.identity.season + 'E' + r.identity.episode : ''));
  L.push('- metadata: ' + (r.metadata.resolved === false ? 'not resolved' : S(r.metadata.title) + ' (' + S(r.metadata.year) + ', ' + S(r.metadata.runtimeMin) + ' min)'));
  L.push('');
  L.push('## Search decisions');
  L.push('- candidates: ' + r.search.sourcesConsidered.sin + ' Sinhala · ' + r.search.sourcesConsidered.tam + ' Tamil · ' + r.search.sourcesConsidered.eng + ' English');
  L.push('- ' + r.search.episodeRule);
  if (r.search.failedLegs && r.search.failedLegs.length) L.push('- failed legs: ' + r.search.failedLegs.map(S).join(' | '));
  if (r.search.rows.sin.length) {
    L.push('');
    L.push('| source | tier | identity | episode | ai | forced | fps | release |');
    L.push('|---|---|---|---|---|---|---|---|');
    for (const row of r.search.rows.sin) {
      L.push('| ' + S(row.provider) + ' | ' + S(row.tier) + ' | ' + S(row.identity || '?') + ' | ' + S(row.episodeGate || '-') + ' | ' + (row.ai ? 'yes' : 'no') + ' | ' + (row.forced ? 'yes' : 'no') + ' | ' + S(row.fps || '-') + ' | ' + S(row.release) + ' |');
    }
  }
  if (r.search.decisionTrace && r.search.decisionTrace.length) {
    L.push('');
    L.push('Decision trace (what the identity gates accepted/rejected):');
    for (const t of r.search.decisionTrace.slice(0, 15)) L.push('- [' + S(t.source) + ' ' + S(t.decision) + '] ' + S(t.detail));
  }
  if (r.listingPreview) {
    L.push('');
    L.push('## Listing preview (what AnantPlay auto-picks is entry #1)');
    r.listingPreview.forEach((e, i) => L.push((i + 1) + '. [' + S(e.lang) + '] ' + S(e.fileName) + (e.auto ? ' (auto-translated)' : '') + (e.ai ? ' (ai)' : '')));
  }
  if (r.validation && r.validation.length) {
    L.push('');
    L.push('## Download validation (v5.3 — does each listed human row really download?)');
    L.push('| lang | source | episode | state | detail |');
    L.push('|---|---|---|---|---|');
    for (const v of r.validation) {
      const st = v.validation || {};
      L.push('| ' + S(v.lang) + ' | ' + S(v.provider) + ' | ' + S(v.episodeGate || '-') + ' | ' + S(st.state || 'pending') + ' | ' + S(st.state === 'ok' ? ((st.cues || 0) + ' cues') : (st.reason || 'not validated yet')) + ' |');
    }
  }
  L.push('');
  L.push('## Jobs');
  for (const k of ['si', 'ta']) {
    const j = r.jobs[k];
    if (!j || !j.exists) { L.push('- ' + k + ': no job yet'); continue; }
    L.push('- ' + k + ': ' + S(j.status) + (j.quality ? ' / ' + S(j.quality) : '') + (j.provider ? ' via ' + S(j.provider) : '') + (j.sourceLang ? ' (pivot ' + S(j.sourceLang) + (j.pivotAi ? ', ai source' : '') + ')' : '') + (j.durationSec != null ? ' · ' + S(j.durationSec) + 's (' + (j.withinAnantPlayBudget ? 'inside' : 'PAST') + ' the 35 s budget)' : ''));
    if (j.error) L.push('  - error: ' + S(j.error));
    if (j.timing) L.push('  - timing: ' + S(JSON.stringify(j.timing)));
    if (j.artifact) L.push('  - artifact: ' + S(JSON.stringify(j.artifact)));
    if (j.integrity) L.push('  - integrity: ' + S(JSON.stringify(j.integrity)));
  }
  L.push('');
  L.push('## Verdict');
  L.push('**SUSPECTED LAYER: ' + r.verdict.layer + '**');
  L.push('');
  L.push('- evidence: ' + S(r.verdict.evidence));
  L.push('- what to do: ' + S(r.verdict.ownerAction));
  L.push('');
  L.push('_Privacy: no API keys, tokens, IPs or subtitle text appear in this log. It is safe to share with the AnantPlay developer or paste into another AI agent._');
  return L.join('\n');
}

/** The endpoint handler: rate guard + 5-min per-identity cache + scrubbed JSON. */
async function troubleshootResponse(env, request, url, rateLimit) {
  if (typeof rateLimit === 'function') {
    const g = await rateLimit(env, request, 'troubleshoot');
    if (!g.ok) {
      return new Response(JSON.stringify({ ok: false, error: 'troubleshoot budget exhausted for this hour (limit ' + g.limit + ') — set RATE_TROUBLESHOOT_PER_HOUR or send X-Admin-Secret' }), {
        status: 429, headers: { 'Content-Type': 'application/json; charset=utf-8', 'Retry-After': '600', 'Access-Control-Allow-Origin': '*' },
      });
    }
  }
  const type = url.searchParams.get('type') === 'series' ? 'series' : 'movie';
  const imdb = String(url.searchParams.get('imdb') || '').trim();
  const cacheKey = 'trouble:' + type + ':' + imdb + ':' + (Number(url.searchParams.get('season')) || 0) + ':' + (Number(url.searchParams.get('episode')) || 0);
  let report = null;
  if (!url.searchParams.get('fresh')) {
    const cached = await kvGet(env, cacheKey).catch(() => null);
    if (cached) { try { report = JSON.parse(cached); } catch (e) { /* refetch */ } }
  }
  if (!report) {
    report = await troubleshootReport(env, request, url);
    if (report.ok) {
      // v5.2.1 (Muse F): the cached copy is scrubbed at write time — a secret
      // must never sit in a KV trouble: blob for 5 minutes
      await kvPut(env, cacheKey, scrubSecrets(JSON.stringify(report)), 300).catch(() => {});
    }
  }
  const wantMd = url.searchParams.get('format') === 'md';
  // v5.2.1 (Muse F): the MARKDOWN branch used to ship the report RAW (the
  // F1 privacy leak). Both shapes now go through the same two scrubbers.
  const text = redactEnvSecrets(scrubSecrets(wantMd ? troubleshootMarkdown(report) : JSON.stringify(report, null, 2)), env);
  return new Response(text, {
    status: report.ok ? 200 : 400,
    headers: {
      'Content-Type': (wantMd ? 'text/markdown; charset=utf-8' : 'application/json; charset=utf-8'),
      'Access-Control-Allow-Origin': '*',
      'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff',
    },
  });
}

export { troubleshootReport, troubleshootMarkdown, troubleshootResponse, verdictOf };
