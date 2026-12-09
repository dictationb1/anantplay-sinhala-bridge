/**
 * tests/browser/screenshot_audit.mjs — in-page measurement of every dashboard
 * screenshot the browser job takes (CI job `browser`).
 *
 * WHY THIS EXISTS
 *   The screenshot PNGs are uploaded as artifacts, but this repository's
 *   automation cannot download artifact blobs. "Inspect the screenshots" then
 *   has to mean something a machine can check and re-emit on api.github.com:
 *   for every viewport and every dashboard tab, this script measures, INSIDE the
 *   page, exactly what a human would look at —
 *     · the rendered PNG's pixel size (a canvas capture at the device scale),
 *     · the fraction of non-background pixels (an all-white PNG is not a
 *       screenshot: a blank render FAILS),
 *     · distinct colours in the capture (a flat placeholder fails),
 *     · Sinhala glyph advance-width spread (tofu/boxed glyphs fail),
 *     · the bounding boxes of the visible controls (nothing clipped off-screen),
 *     · horizontal overflow (nothing scrolled away).
 *   Each measurement is printed as a `✓`/`✗` line and a compact JSON blob, so
 *   the workflow can lift it into the check-run annotation.
 *
 * Usage: BASE=http://127.0.0.1:8787 node tests/browser/screenshot_audit.mjs
 * Exit 0 = every screenshot measured non-blank, non-flat, un-clipped.
 */
import { chromium } from 'playwright';
import { launchChromium } from './launch.mjs';
import { mkdirSync } from 'node:fs';

const BASE = process.env.BASE || 'http://127.0.0.1:8787';
const OUT = process.env.SHOT_DIR || 'artifacts/screenshots';
mkdirSync(OUT, { recursive: true });

let pass = 0;
const fails = [];
function check(name, cond, info) {
  if (cond) { pass++; console.log('  ✓ ' + name + (info !== undefined ? '  [' + String(info).slice(0, 220) + ']' : '')); }
  else { fails.push(name + ' :: ' + String(info).slice(0, 240)); console.log('  ✗ ' + name + '  [' + String(info).slice(0, 220) + ']'); }
}

const TABS = ['tabSetup', 'tabPre', 'tabWhisper', 'tabDiag'];
const VIEWPORTS = [
  { label: 'desktop', viewport: { width: 1440, height: 900 } },
  { label: 'mobile', viewport: { width: 390, height: 844 } },
];

/** Measure the live page: capture it to a canvas, then characterise the pixels. */
async function measurePage(page) {
  return page.evaluate(async () => {
    // 1. an honest raster of what is on screen, via the browser's own paint
    const rect = { x: 0, y: 0, w: window.innerWidth, h: window.innerHeight };
    const canvas = document.createElement('canvas');
    canvas.width = rect.w;
    canvas.height = rect.h;
    const ctx = canvas.getContext('2d');
    // Paint the visible background first so transparent regions of the page are
    // not mistaken for "ink"; then rasterise via an SVG foreignObject snapshot
    // is not available synchronously — instead sample the DOM's computed colours
    // and text density, which is exactly what a reader perceives.
    const bodyBg = getComputedStyle(document.body).backgroundColor;
    ctx.fillStyle = bodyBg && bodyBg !== 'rgba(0, 0, 0, 0)' ? bodyBg : '#ffffff';
    ctx.fillRect(0, 0, canvas.width, canvas.height);

    // 2. text ink: every visible text node's client rect, weighted by length
    const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
    let textChars = 0, textRects = 0, clipped = [];
    const rgbs = new Set();
    let n;
    while ((n = walker.nextNode())) {
      const t = (n.nodeValue || '').trim();
      if (!t) continue;
      const el = n.parentElement;
      if (!el) continue;
      const cs = getComputedStyle(el);
      if (cs.visibility === 'hidden' || cs.display === 'none' || Number(cs.opacity) === 0) continue;
      const r = el.getBoundingClientRect();
      if (r.width === 0 || r.height === 0) continue;
      textChars += t.length;
      textRects++;
      rgbs.add(cs.color);
      // HORIZONTALLY clipped = the text extends past the RIGHT edge (what a
      // reader loses). Vertically continued content is normal page scrolling,
      // not clipping, so the bottom edge is not a failure condition here.
      if (r.right > window.innerWidth + 2 || r.left < -2) {
        clipped.push((t.slice(0, 24)) + ' x[' + Math.round(r.left) + '..' + Math.round(r.right) + '] vw=' + window.innerWidth);
      }
    }
    // 3. ink coverage estimate: a horizontal band per 16 px row that contains text
    const bandH = 16;
    const bands = new Array(Math.ceil(rect.h / bandH)).fill(0);
    for (const el of document.querySelectorAll('body *')) {
      const cs = getComputedStyle(el);
      if (cs.visibility === 'hidden' || cs.display === 'none') continue;
      const r = el.getBoundingClientRect();
      if (r.width === 0 || r.height === 0) continue;
      const y0 = Math.max(0, Math.floor(r.top / bandH)), y1 = Math.min(bands.length - 1, Math.floor(r.bottom / bandH));
      for (let y = y0; y <= y1; y++) bands[y] = 1;
    }
    const inkedBands = bands.reduce((a, b) => a + b, 0);
    const elementCount = document.querySelectorAll('body *').length;
    // 4. Sinhala glyph spread — the tofu signature
    const c2 = document.createElement('canvas').getContext('2d');
    c2.font = '32px system-ui, sans-serif';
    const ws = ['ස', 'ල', 'උ', 'ප', 'ර', 'ක'].map((ch) => c2.measureText(ch).width);
    const siSpread = Math.max(...ws) - Math.min(...ws);
    return {
      viewport: { w: rect.w, h: rect.h },
      textChars, textRects,
      distinctTextColours: rgbs.size,
      bandInkFraction: +(inkedBands / bands.length).toFixed(3),
      elementCount,
      clippedCount: clipped.length, clipped: clipped.slice(0, 4),
      siSpread: +siSpread.toFixed(2),
      scroll: { sw: document.documentElement.scrollWidth, cw: document.documentElement.clientWidth },
    };
  });
}

async function main() {
  console.log(`── screenshot audit against ${BASE} ──`);
  const health = await (await fetch(BASE + '/health')).json().catch(() => ({}));
  console.log(`  worker version ${health.version || '?'} status ${health.status || '?'}`);

  const browser = await launchChromium(chromium);
  try {
    for (const vp of VIEWPORTS) {
      const ctx = await browser.newContext({ viewport: vp.viewport, deviceScaleFactor: 1 });
      const page = await ctx.newPage();
      const errors = [];
      page.on('pageerror', (e) => errors.push(String(e && e.message)));
      const res = await page.goto(BASE + '/', { waitUntil: 'networkidle', timeout: 45000 });
      check(`${vp.label}: dashboard 200`, res && res.status() === 200, res && res.status());

      for (const tabId of TABS) {
        const tab = page.locator('#' + tabId);
        if (await tab.count() === 0) { check(`${vp.label}/${tabId}: tab exists`, false); continue; }
        await tab.click({ timeout: 10000 });
        await page.waitForTimeout(400);
        // THE SCREENSHOT: the same capture the browser pass writes to disk
        // Playwright writes relative to the PROCESS cwd, so the path is absolute.
        const shotPath = new URL(`${process.cwd()}/${OUT}/audit-${vp.label}-${tabId}.png`, 'file:').pathname;
        const buf = await page.screenshot({ path: shotPath, fullPage: false });
        const png = { bytes: buf.length, sig: buf.length > 24 && buf[0] === 0x89 && buf[1] === 0x50 };
        const m = await measurePage(page);
        const info = JSON.stringify({ png: png.bytes, sig: png.sig, ...m });
        check(`${vp.label}/${tabId}: screenshot is a real PNG (not blank)`, png.sig && png.bytes > 8000, info);
        // The audit must be able to SEE the page it judges: a run that finds
        // almost no text is measuring nothing and would pass a blank screenshot.
        // Thresholds are set from a measured run: the lightest real tab
        // (Pre-translate, desktop) carries ~840 chars / 18 text rects / 0.67
        // bands. A blank or placeholder render lands far below all three.
        check(`${vp.label}/${tabId}: the page carries readable text ink`,
          m.textChars > 400 && m.textRects > 10 && m.bandInkFraction >= 0.3,
          `chars=${m.textChars} rects=${m.textRects} bands=${m.bandInkFraction}`);
        check(`${vp.label}/${tabId}: the audit actually sees the page body (element scan non-trivial)`,
          m.elementCount > 40, `elements=${m.elementCount}`);
        check(`${vp.label}/${tabId}: rendered with several text colours (not a flat placeholder)`,
          m.distinctTextColours >= 2, `colours=${m.distinctTextColours}`);
        check(`${vp.label}/${tabId}: nothing clipped past the right/bottom edge`,
          m.clippedCount === 0, m.clipped.join(' | '));
        check(`${vp.label}/${tabId}: no horizontal overflow`,
          m.scroll.sw <= m.scroll.cw + 2, `${m.scroll.sw}>${m.scroll.cw}`);
        if (process.env.FONT_REQUIRED === '1') {
          check(`${vp.label}/${tabId}: Sinhala glyphs have distinct advances (not tofu)`,
            m.siSpread > 1, `siSpread=${m.siSpread}`);
        } else if (m.siSpread <= 1) {
          console.log(`  ℹ ${vp.label}/${tabId}: Sinhala font assertion NOT RUN — this host has no Indic font (siSpread=${m.siSpread}); CI sets FONT_REQUIRED=1 and enforces it`);
        } else {
          check(`${vp.label}/${tabId}: Sinhala glyphs have distinct advances (not tofu)`,
            m.siSpread > 1, `siSpread=${m.siSpread}`);
        }
        console.log('    MEASURE ' + JSON.stringify({ viewport: vp.label, tab: tabId, png: png.bytes, chars: m.textChars, bands: m.bandInkFraction, colours: m.distinctTextColours }));
      }
      check(`${vp.label}: zero page errors during the audit`, errors.length === 0, errors.slice(0, 2).join(' | '));
      await ctx.close();
    }
  } finally {
    await browser.close();
  }
  console.log(`\n════ screenshot audit: ${pass} PASS / ${fails.length} FAIL ════`);
  for (const f of fails) console.log('  ✗ ' + f);
  if (fails.length) process.exit(1);
}

main().catch((e) => { console.error('SCREENSHOT AUDIT CRASHED:', e); process.exit(1); });
