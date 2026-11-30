/* AnantPlay Sinhala/Tamil Subtitle Bridge v5 — ring.js
 *
 * The bounded diagnostic event ring + the privacy scrubber behind /api/diag
 * and Dashboard Tab 4 (Troubleshoot & Report).
 *
 * Invariants (audited by tests/diag.test.js + tests/security.test.js):
 *   · the ring holds AT MOST 25 events per isolate — zero unbounded memory
 *     growth, no KV writes, no persistence of anything user-identifying;
 *   · every detail string passes scrubSecrets() BEFORE it enters the ring,
 *     and /api/diag additionally redacts the literal values of every
 *     configured *_KEY / *_SECRET / *_TOKEN env binding from the whole JSON;
 *   · no client IP, no request header value, no key material is ever stored.
 *
 * Zero imports (sources.js, providers.js and diag.js all share this module —
 * keeping it import-free avoids any module cycle). Zero Node-only APIs.
 */

const RING_CAP = 25;
const ring = []; // oldest first; hard-capped at RING_CAP

/** Key-shaped literals that must never survive into a diagnostic string. */
const SECRET_PATTERNS = [
  /AIza[0-9A-Za-z_-]{10,}/g,                       // Google / Gemini API keys
  /gsk_[0-9A-Za-z_-]{10,}/g,                       // Groq API keys
  /sk-[0-9A-Za-z_-]{16,}/g,                        // OpenAI-style keys
  /\bBearer\s+[A-Za-z0-9._~+\/=-]{8,}/gi,          // Authorization headers
  /\b((?:api_key|apikey|key|token|access_token)=)[^&\s"'<>]+/gi, // keys in URLs / error echoes
  /\b[0-9a-f]{32,}\b/gi,                           // Azure-style 32-hex keys, long hashes
];

/** Redact every key-shaped literal in a string (idempotent). */
function scrubSecrets(text) {
  let s = String(text == null ? '' : text);
  for (const re of SECRET_PATTERNS) {
    s = s.replace(re, (m, p1) => (p1 ? p1 + '[redacted]' : '[redacted]'));
  }
  return s;
}

/** Redact the LITERAL values of every configured secret env binding from a
 *  string (the belt-and-braces net over scrubSecrets' pattern scan). Short
 *  values (< 8 chars, e.g. lab placeholders) are skipped so ordinary words
 *  can never be mangled. */
function redactEnvSecrets(text, env) {
  let s = String(text == null ? '' : text);
  if (!env || typeof env !== 'object') return s;
  for (const name of Object.keys(env)) {
    if (!/(_KEY|_SECRET|_TOKEN|_KEY_HEAD|_KEY_TAIL)$/.test(name)) continue;
    const v = env[name];
    if (typeof v !== 'string' || v.trim().length < 8) continue;
    s = s.split(v).join('[redacted]');
  }
  return s;
}

/** Append one bounded diagnostic event. `code` is an HTTP status number or a
 *  short error code string; `detail` is scrubbed + clamped to 120 chars. */
function recordEvent(kind, id, status, code, ms, detail) {
  let codeOut = null;
  if (code !== undefined && code !== null && code !== '') {
    const n = Number(code);
    codeOut = Number.isFinite(n) && n > 0 ? n : String(code).slice(0, 24);
  }
  const e = {
    t: new Date().toISOString(),
    kind: String(kind || 'event').slice(0, 16),
    id: String(id || '').slice(0, 40),
    status: String(status || '').slice(0, 12),
    code: codeOut,
    ms: Math.max(0, Math.round(Number(ms) || 0)),
    detail: scrubSecrets(detail).slice(0, 120),
  };
  ring.push(e);
  while (ring.length > RING_CAP) ring.shift();
  return e;
}

/** A copy of the ring, newest first (never the live array). */
function ringEvents() {
  return ring.slice().reverse().map((e) => ({ ...e }));
}

/** The newest event for one adapter/provider id, or null. */
function ringLastFor(id) {
  for (let i = ring.length - 1; i >= 0; i--) {
    if (ring[i].id === String(id)) return { ...ring[i] };
  }
  return null;
}

/** Test hook: empty the ring (a function export — workerd-safe). */
function resetRing() {
  ring.length = 0;
}

/** The caps as a function (workerd rejects exported constants). */
function diagLimits() {
  return { ringCap: RING_CAP, detailMaxChars: 120 };
}

export {
  scrubSecrets, redactEnvSecrets, recordEvent, ringEvents, ringLastFor, resetRing, diagLimits,
};
