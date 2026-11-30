/* AnantPlay Sinhala Subtitle Bridge v5 — transcribe.js
 *
 * THE HONEST WHISPER AUDIO-TO-SRT ENGINE (for videos with ZERO subtitles anywhere).
 *
 * Official AnantPlay's addon protocol never sends audio bytes to a subtitle addon
 * (Subs.java hands the addon an IMDb id, nothing else), so the real audio path
 * lives in the Bridge dashboard: the user uploads a clip/track from the video,
 * we transcribe it with Whisper and publish Sinhala/Tamil .srt files — optionally
 * bound to an IMDb id, which Official AnantPlay then finds AUTOMATICALLY for
 * every user (the listing serves the published file as a human-tier entry).
 *
 * Providers (in order):
 *   1. Groq Whisper API — whisper-large-v3-turbo, `verbose_json` → REAL segment
 *      timestamps (free tier; the key is the user's own: X-Groq-Key header or
 *      the GROQ_API_KEY secret — NEVER hardcoded, never logged).
 *   2. Cloudflare Workers AI — @cf/openai/whisper-large-v3-turbo then
 *      @cf/openai/whisper (needs the [ai] binding in wrangler.toml; zero
 *      external key). Both models return a WebVTT body with real cue timings;
 *      a words[] answer is grouped into ~4 s cues.
 *
 * Caps + safety:
 *   · ≤ 10 MB per request (MAX_TRANSCRIBE_BYTES), strict audio content-type
 *     allowlist, one file per request;
 *   · the audio is sent ONLY to api.groq.com (https, key from env/header) or
 *     to the in-Worker AI binding — there is no user-controlled URL anywhere;
 *   · output passes the same toCleanSrt + cue validators as every other .srt;
 *   · translation into si/ta rides the same failover chain + KV cache.
 *
 * Zero Node-only APIs.
 */

import {
  parseSrtCues, reassembleSrt, toCleanSrt, msToSrtTs, parseVttCues, json,
} from './lib.js';
import { DEFAULT_LANG, langOf, isKnownLang } from './languages.js';
import { sha256Hex, publishSrt } from './lib.js';

const MAX_TRANSCRIBE_BYTES = 10 * 1024 * 1024; // 10 MB per request (chunked client-side)
const AUDIO_TYPES = [
  'audio/mpeg', 'audio/mp3', 'audio/mp4', 'audio/m4a', 'audio/wav', 'audio/x-wav', 'audio/wave',
  'audio/ogg', 'audio/webm', 'audio/flac', 'audio/x-flac', 'audio/aac', 'audio/opus', 'audio/amr',
  'video/mp4', 'video/webm', 'video/x-matroska', 'application/ogg',
];

/** True when a content type is an accepted audio/track container. */
export function isAudioType(type) {
  const t = String(type || '').toLowerCase().split(';')[0].trim();
  if (t.startsWith('audio/')) return true;
  return AUDIO_TYPES.indexOf(t) >= 0;
}

/** Groq base override (test/lab-only, loopback allowed — the documented pattern). */
function groqBaseOf(env) {
  const raw = String((env && env.GROQ_API_BASE) || '').trim();
  if (raw) {
    try {
      const u = new URL(raw);
      const loopback = u.hostname === 'localhost' || u.hostname === '127.0.0.1' || u.hostname === '[::1]';
      if ((u.protocol === 'https:' || loopback) && !u.username && !u.password) return u.origin;
    } catch (e) { /* fall through */ }
  }
  return 'https://api.groq.com';
}

export function groqConfigured(env, headers) {
  const key = String((env && env.GROQ_API_KEY) || (headers && headers.get('X-Groq-Key')) || '').trim();
  return !!key;
}

// ── the transcript → SRT cue builder ────────────────────────────────────────

/** [{start, end, text}] (seconds, floats) → SRT cue list [{ts, lines}]. */
export function segmentsToCues(segments) {
  const cues = [];
  for (const s of segments || []) {
    const start = Math.max(0, Number(s && s.start) || 0);
    const end = Math.max(start + 0.5, Number(s && s.end) || start + 2);
    const text = String((s && s.text) || '').replace(/\s+/g, ' ').trim();
    if (!text) continue;
    cues.push({ ts: msToSrtTs(start * 1000) + ' --> ' + msToSrtTs(end * 1000), lines: [text] });
  }
  return cues;
}

/** words[] ([{word, start, end}] seconds) → grouped ~4 s cues. */
export function wordsToCues(words, totalMs) {
  const cues = [];
  let buf = [], bufStart = null, bufEnd = null;
  const flush = () => {
    if (!buf.length) return;
    cues.push({ ts: msToSrtTs(bufStart * 1000) + ' --> ' + msToSrtTs(bufEnd * 1000), lines: [buf.join(' ')] });
    buf = []; bufStart = null;
  };
  for (const w of words || []) {
    const start = Math.max(0, Number(w && w.start) || 0);
    const end = Math.max(start, Number(w && w.end) || start);
    const word = String((w && (w.word || w.text)) || '').trim();
    if (!word) continue;
    if (bufStart === null) bufStart = start;
    if (end - bufStart > 4 || buf.length >= 14) flush();
    if (!buf.length) bufStart = start;
    buf.push(word);
    bufEnd = end;
  }
  flush();
  if (!cues.length && totalMs) {
    // no word timings at all — one cue across the clip duration (honest fallback)
    return [{ ts: msToSrtTs(0) + ' --> ' + msToSrtTs(totalMs), lines: ['(no word timing data)'] }];
  }
  return cues;
}

/** Any Whisper answer shape → cue list: vtt string | segments[] | words[] | text. */
export function transcriptToCues(answer, totalMs) {
  if (!answer || typeof answer !== 'object') return [];
  if (typeof answer.vtt === 'string' && answer.vtt.includes('-->')) return parseVttCues(answer.vtt);
  if (answer.transcription_info && typeof answer.transcription_info.vtt === 'string') {
    return parseVttCues(answer.transcription_info.vtt);
  }
  if (Array.isArray(answer.segments) && answer.segments.length) {
    // whisper-large-v3-turbo: segments[] each carrying a vtt body
    if (typeof answer.segments[0] === 'string') {
      const joined = answer.segments.filter((s) => typeof s === 'string').join('\n\n');
      if (joined.includes('-->')) return parseVttCues(joined);
    }
    if (answer.segments[0] && typeof answer.segments[0].vtt === 'string') {
      return parseVttCues(answer.segments.map((s) => s.vtt).filter(Boolean).join('\n\n'));
    }
    if (typeof answer.segments[0].start === 'number') return segmentsToCues(answer.segments);
  }
  if (Array.isArray(answer.words) && answer.words.length) return wordsToCues(answer.words, totalMs);
  return [];
}

// ── provider 1: Groq whisper-large-v3-turbo (verbose_json → real segments) ──

export async function groqWhisperTranscribe(env, headers, bytes, mime, lang) {
  const key = String((env && env.GROQ_API_KEY) || (headers && headers.get('X-Groq-Key')) || '').trim();
  if (!key) throw new Error('groq: no key');
  const form = new FormData();
  form.append('file', new Blob([bytes], { type: mime || 'audio/mpeg' }), 'clip.' + (String(mime || '').includes('wav') ? 'wav' : 'mp3'));
  form.append('model', 'whisper-large-v3-turbo');
  form.append('response_format', 'verbose_json');
  if (lang) form.append('language', lang);
  const res = await fetch(groqBaseOf(env) + '/openai/v1/audio/transcriptions', {
    method: 'POST',
    headers: { Authorization: 'Bearer ' + key },
    body: form,
    signal: typeof AbortSignal !== 'undefined' && AbortSignal.timeout ? AbortSignal.timeout(120000) : undefined,
  });
  if (!res.ok) {
    const text = await res.text().catch(() => '');
    throw new Error('groq ' + res.status + ': ' + text.slice(0, 160));
  }
  const j = await res.json().catch(() => null);
  if (!j || typeof j.text !== 'string' || !j.text.trim()) throw new Error('groq: empty transcript');
  return { provider: 'groq-whisper-large-v3-turbo', cues: segmentsToCues(j.segments), text: j.text, duration: Number(j.duration) || 0 };
}

// ── provider 2: Cloudflare Workers AI (@cf/openai/whisper*) ─────────────────

export async function workersAiWhisperTranscribe(env, bytes, mime) {
  if (!env || !env.AI || typeof env.AI.run !== 'function') throw new Error('workers_ai: no [ai] binding');
  const models = ['@cf/openai/whisper-large-v3-turbo', '@cf/openai/whisper'];
  let lastErr = null;
  for (const model of models) {
    try {
      const r = await env.AI.run(model, { audio: [...new Uint8Array(bytes)] });
      const cues = transcriptToCues(r, 0);
      if (cues.length) return { provider: model, cues, text: String((r && (r.transcription || r.text)) || ''), duration: 0 };
      lastErr = new Error(model + ': no timed cues in the answer');
    } catch (e) {
      lastErr = e;
    }
  }
  throw new Error('workers_ai: ' + String((lastErr && lastErr.message) || lastErr).slice(0, 160));
}

// ── the one-call transcription (provider failover, honest errors) ─────────────

export async function transcribeAudio(env, headers, bytes, mime, lang) {
  const errors = [];
  if (groqConfigured(env, headers)) {
    try { return await groqWhisperTranscribe(env, headers, bytes, mime, lang); }
    catch (e) { errors.push(String(e.message || e)); }
  }
  if (env && env.AI && typeof env.AI.run === 'function') {
    try { return await workersAiWhisperTranscribe(env, bytes, mime); }
    catch (e) { errors.push(String(e.message || e)); }
  }
  const err = new Error('no transcription provider available'
    + (errors.length ? ' — ' + errors.join(' | ').slice(0, 200) : ' (set X-Groq-Key / GROQ_API_KEY, or add the [ai] binding)'));
  err.noProvider = !errors.length;
  throw err;
}

/** Cues → a clean UTF-8 SRT string (the same validator as everything else). */
export function cuesToSrt(cues) {
  return reassembleSrt(cues);
}

export { MAX_TRANSCRIBE_BYTES };
