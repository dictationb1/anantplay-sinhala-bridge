/* v5 UI runtime tests — the REAL bridge-ui/public/app.js executed against a
 * minimal DOM shim whose element ids come from the REAL index.html, with
 * /api/status + /api/diag served by the REAL worker handleRequest (upstream
 * mocked). Proves Tab 4 renders, the 1-Tap Diagnostic runs, the copied
 * Markdown report is complete and private, and that no innerHTML-family
 * property is ever written (the shim throws on assignment). */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { handleRequest, resetRing } from '../worker/src/index.js';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const ORIGIN = 'https://bridge.example';
const FAKE_KEY = 'AIza' + 'SyD-uifakefakefakefakefakefake0123';

let pass = 0, fail = 0;
const fails = [];
function check(name, cond, detail) {
  if (cond) { pass++; console.log('  ✓ ' + name); }
  else { fail++; fails.push(name); console.log('  ✗ ' + name + (detail ? '  [' + detail + ']' : '')); }
}

// ── the DOM shim (ids strictly from the real index.html) ────────────────────
const html = readFileSync(join(ROOT, 'bridge-ui/public/index.html'), 'utf8');
const ids = [...html.matchAll(/id="([^"]+)"/g)].map((m) => m[1]);

function makeEl(tag) {
  const el = {
    tagName: String(tag || 'div').toUpperCase(),
    children: [], listeners: {}, style: {},
    value: '', textContent: '', className: '', hidden: false, files: null,
    classList: {
      add(c) { el.className += (el.className ? ' ' : '') + c; },
      toggle(c, on) { el.className = on ? c : ''; },
    },
    appendChild(n) { el.children.push(n); return n; },
    removeChild(n) { el.children = el.children.filter((x) => x !== n); return n; },
    addEventListener(ev, fn) { (el.listeners[ev] = el.listeners[ev] || []).push(fn); },
    click() { (el.listeners.click || []).forEach((fn) => fn()); },
  };
  Object.defineProperty(el, 'firstChild', { get() { return el.children[0] || null; } });
  // the textContent-only law, enforced at runtime: writing HTML sinks throws
  for (const sink of ['innerHTML', 'outerHTML']) {
    Object.defineProperty(el, sink, { set() { throw new Error('HTML sink written: ' + sink); }, get() { return ''; } });
  }
  el.insertAdjacentHTML = () => { throw new Error('HTML sink called: insertAdjacentHTML'); };
  return el;
}

const byId = new Map(ids.map((id) => [id, makeEl('div')]));
const documentShim = {
  getElementById(id) {
    if (!byId.has(id)) throw new Error('app.js references a missing id: ' + id);
    return byId.get(id);
  },
  createElement(tag) { return makeEl(tag); },
};
const store = new Map([['si-bridge-gemini-key', FAKE_KEY]]);
const localStorageShim = {
  getItem: (k) => (store.has(k) ? store.get(k) : null),
  setItem: (k, v) => store.set(k, v),
  removeItem: (k) => store.delete(k),
};
const clipboard = { text: null, writeText(t) { clipboard.text = t; return Promise.resolve(); } };

// ── the real worker behind the UI fetch (upstream mocked, zero network) ─────
function kvMock() {
  const map = new Map();
  return { async get(k) { return map.has(k) ? map.get(k) : null; }, async put(k, v) { map.set(k, v); } };
}
const origFetch = globalThis.fetch;
globalThis.fetch = async (url) => {
  url = String(url);
  if (url.includes('rest.opensubtitles.org')) {
    return new Response(JSON.stringify([
      { IDSubtitleFile: '7', SubDownloadLink: 'https://dl.opensubtitles.org/en/download/sub/matrix-si.gz', SubLanguageID: 'sin', SubFileName: 'Matrix.Sinhala.srt', SubFormat: 'srt', SubBad: '0', SubDownloadsCnt: '500' },
    ]), { status: 200 });
  }
  if (url.includes('strem.io') && url.includes('/subtitles/')) return new Response(JSON.stringify({ subtitles: [] }), { status: 200 });
  if (url.includes('api.thesubtitledb.org')) return new Response(JSON.stringify({ subtitles: { items: [] } }), { status: 200 });
  if (/piratelk\.com|zoom\.lk|baiscope\.lk|subz\.lk/.test(url)) return new Response('User-agent: *\nDisallow: /', { status: 200 });
  if (url.includes('v3-cinemeta.strem.io')) return new Response(JSON.stringify({ meta: { name: 'The Matrix', releaseInfo: '1999' } }), { status: 200 });
  throw new Error('unexpected upstream in ui.test.js: ' + url.slice(0, 80));
};
const env = { SUBS_KV: kvMock() };
const uiFetch = (path) => handleRequest(new Request(ORIGIN + path), env);

// ── execute the real app.js ──────────────────────────────────────────────────
const code = readFileSync(join(ROOT, 'bridge-ui/public/app.js'), 'utf8');
resetRing();
new Function('document', 'location', 'navigator', 'localStorage', 'fetch', code)(
  documentShim, { origin: ORIGIN }, { clipboard }, localStorageShim, uiFetch);
const $ = (id) => documentShim.getElementById(id);
const settle = () => new Promise((r) => setTimeout(r, 60));

await settle(); // loadStatus() on boot
check('boot: app.js runs clean against the real index.html ids (no missing element)', true);
check('Tab 1: all three copy URLs are populated',
  $('addonUrl').value === ORIGIN + '/manifest.json'
  && $('indexUrl').value === ORIGIN + '/index.json'
  && $('slIndexUrl').value === 'https://raw.githubusercontent.com/dictationb1/srilanka-anantplay/main/index.json');
$('btnCopySlIndex').click();
await settle();
check('Tab 1: 1-tap Sri Lanka index copy → clipboard + confirmation',
  clipboard.text === 'https://raw.githubusercontent.com/dictationb1/srilanka-anantplay/main/index.json'
  && $('setupMsg').textContent.includes('copied'));
check('Tab 1: /api/status rendered via kvRow (version + storage rows)',
  $('statusList').children.length >= 8 && $('ver').textContent.startsWith('v5'));

// ── Tab 4: lazy load, render, probe, report ──────────────────────────────────
$('tabDiag').click();
await settle();
check('Tab 4 opens: diagPane visible, other panes hidden',
  $('diagPane').hidden === false && $('setupPane').hidden === true && $('whisperPane').hidden === true);
check('Tab 4: bridge status + 9 source rows + events rendered from /api/diag',
  $('diagStatus').children.length >= 8 && $('diagSources').children.length === 9 && $('diagEvents').children.length >= 1);
check('Tab 4: provider breaker rows rendered (6 incl. the v5.1 google_gtx fallback)',
  $('diagProviders').children.length === 6);
check('Tab 4: the initial report is auto-built into reportOut',
  $('reportOut').value.includes('# AnantPlay Sinhala/Tamil Bridge — Troubleshooting Report')
  && $('reportOut').value.includes(ORIGIN + '/manifest.json'));

$('diagQuery').value = 'tt0133093';
$('diagError').value = 'HTTP 451\nChannel is offline';
$('btnDiagRun').click();
await settle();
check('1-Tap Diagnostic: probe legs rendered with HTTP codes',
  $('diagProbeOut').hidden === false && $('diagProbeList').children.length === 9
  && $('diagProbeBudget').textContent.includes('SATISFIED'));
check('1-Tap Diagnostic: completion message shown', $('diagProbeMsg').textContent.includes('diagnostic complete'));

$('btnCopyReport').click();
await settle();
const report = clipboard.text || '';
check('1-tap Copy Report: Markdown copied to the clipboard',
  report.startsWith('# AnantPlay') && $('reportMsg').textContent.includes('copied'));
check('report: probe table + budget + the user-entered AnantPlay error quoted',
  report.includes('| Source | Status | HTTP | Latency | Hits |')
  && report.includes('| opensubsLegacy | ok') && report.includes('SATISFIED ✓')
  && report.includes('> HTTP 451') && report.includes('> Channel is offline'));
check('report: the setup checklist carries the addon + Sri Lanka TV + combined index URLs',
  report.includes(ORIGIN + '/manifest.json') && report.includes(ORIGIN + '/index.json')
  && report.includes('raw.githubusercontent.com/dictationb1/srilanka-anantplay/main/index.json'));
check('report: ZERO secrets — the localStorage key never appears; privacy footer present',
  !report.includes(FAKE_KEY) && !report.includes('AIza')
  && report.includes('no API keys, tokens or IP addresses'));

// ── v5.2: the per-title troubleshoot log card (Tab 4) ────────────────────────
check('v5.2: the troubleshoot card exists with all four controls',
  !!$('btnTroubleshoot') && !!$('btnTsCopy') && !!($('btnTsDownload')) && !!($('btnTsDownloadJson'))
  && !!$('tsImdb') && !!$('tsType') && !!$('tsSeason') && !!$('tsEpisode') && !!$('tsOut'));
check('v5.2: the card copy mentions the suspected-layer verdict + the AI-agent share',
  /suspected-layer|verdict/i.test(String(html)) && /AI agent|Arena|AnantPlay developer/.test(String(html)));

// the real flow: the button drives the REAL /api/troubleshoot through the
// worker handler (uiFetch) with the mocked upstreams above
$('tsImdb').value = 'tt0133093';
$('tsType').value = 'movie';
$('btnTroubleshoot').click();
await settle();
await settle();
check('v5.2: Get log fills the textarea with the per-title Markdown',
  $('tsOut').value.includes('Troubleshoot Log') && $('tsOut').value.includes('SUSPECTED LAYER'), $('tsOut').value.slice(0, 90));
check('v5.2: the verdict line is surfaced above the log',
  $('tsVerdict').hidden === false && /app-side|bridge|source-file|translation|unknown/.test($('tsVerdict').textContent), $('tsVerdict').textContent);
check('v5.2: the log carries NO cue text (privacy: no --> timings)',
  !$('tsOut').value.includes('-->'));
$('btnTsCopy').click();
await settle();
check('v5.2: Copy Markdown copies the log', (clipboard.text || '').includes('SUSPECTED LAYER'), (clipboard.text || '').slice(0, 60));

globalThis.fetch = origFetch;
resetRing();
console.log(`ui.test.js — ${pass} PASS / ${fail} FAIL`);
if (fails.length) fails.forEach((f) => console.log('FAIL ' + f));
process.exit(fail ? 1 : 0);
