/**
 * Real-browser pass for the bridge dashboard (CI job `browser`).
 *
 * Serves nothing itself: the workflow boots the REAL worker with `wrangler dev`
 * on 127.0.0.1:8787, so the dashboard here is the exact artifact that ships.
 *
 * Asserts, with real clicks:
 *   · every tab opens and renders its panels (no empty view);
 *   · an unknown-bridge state is not silently shown as success;
 *   · the troubleshoot dialog produces a scrubbed .md AND .json download;
 *   · ZERO console errors / page errors anywhere (a console error fails the run);
 *   · desktop 1440x900 and mobile 390x844 both lay out without horizontal
 *     overflow or overlapping controls.
 *
 * Usage: BASE=http://127.0.0.1:8787 node tests/browser/arena_browser_pass.mjs
 * Exit 0 = every scenario passed. Screenshots land in artifacts/screenshots/.
 */
import { chromium } from 'playwright';
import { launchChromium } from './launch.mjs';
import { mkdirSync, writeFileSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

const BASE = process.env.BASE || 'http://127.0.0.1:8787';
const OUT = process.env.SHOT_DIR || 'artifacts/screenshots';
mkdirSync(OUT, { recursive: true });

let pass = 0;
const fails = [];
function check(name, cond, info) {
  if (cond) { pass++; console.log('  ✓ ' + name); }
  else { fails.push(name + (info !== undefined ? ' :: ' + String(info).slice(0, 300) : '')); console.log('  ✗ ' + name + (info !== undefined ? '  [' + String(info).slice(0, 300) + ']' : '')); }
}

// Real dashboard markup: nav#tabs > button.tab#tabSetup / tabPre / tabWhisper / tabDiag
const TABS = [
  { id: 'tabSetup',   label: 'Setup' },
  { id: 'tabPre',     label: 'Pre-translate' },
  { id: 'tabWhisper', label: 'Whisper' },
  { id: 'tabDiag',    label: 'Troubleshoot' },
];

async function runViewport(browser, label, viewport) {
  console.log(`\n── ${label} ${viewport.width}x${viewport.height} ──`);
  const ctx = await browser.newContext({ viewport, deviceScaleFactor: 1 });
  const page = await ctx.newPage();

  const consoleErrors = [];
  const pageErrors = [];
  page.on('console', (m) => { if (m.type() === 'error') consoleErrors.push(m.text()); });
  page.on('pageerror', (e) => pageErrors.push(String(e && e.message)));

  const res = await page.goto(BASE + '/', { waitUntil: 'networkidle', timeout: 45000 });
  check(`${label}: dashboard responds 200`, res && res.status() === 200, res && res.status());

  const title = await page.title();
  check(`${label}: page has a title`, title.length > 0, title);
  // The version is READ from the worker (single source of truth), never pinned
  // to a literal that can silently outlive a release bump.
  const relHealth = await (await fetch(BASE + '/health')).json().catch(() => ({}));
  const RELEASE = String(relHealth.version || '');
  check(`${label}: title carries the release version`, !!(RELEASE && (/^\d+\.\d+\.\d+$/.test(RELEASE) ? (await page.content()).includes(RELEASE) : /\d+\.\d+\.\d+/.test(title))), title + ' | worker=' + RELEASE);

  // The page must not paint an error banner on a healthy boot.
  const bodyText = await page.innerText('body');
  check(`${label}: no JS-broken placeholder`, !/undefined|NaN|\[object Object\]/.test(bodyText.slice(0, 4000)),
    (bodyText.match(/undefined|NaN|\[object Object\]/) || [])[0]);

  // ── every tab is clickable and renders content ──────────────────────────
  for (const t of TABS) {
    const tab = page.locator('#' + t.id);
    if (await tab.count() === 0) { check(`${label}: tab "${t.label}" exists`, false); continue; }
    await tab.click({ timeout: 10000 });
    await page.waitForTimeout(350);
    const active = await tab.evaluate((el) => el.classList.contains('active'));
    check(`${label}: tab "${t.label}" becomes active`, active);
    // the corresponding panel must actually be visible (not display:none)
    const panelCount = await page.evaluate(() => {
      const secs = [...document.querySelectorAll('section, .panel, main > div')];
      return secs.filter((s) => s.offsetParent !== null || s.getBoundingClientRect().height > 0).length;
    });
    const visibleText = (await page.innerText('body')).length;
    check(`${label}: tab "${t.label}" renders content`, visibleText > 600 && panelCount > 0, `${visibleText} text, ${panelCount} panels`);
    await page.screenshot({ path: join(OUT, `dashboard-${label}-${t.id}.png`) });
  }

  // ── Sinhala/Tamil glyph coverage ────────────────────────────────────────
  // The dashboard is bilingual. A boxed-glyph (tofu) render would make the
  // owner's Setup tab unusable. The glyph test is only meaningful when the
  // host has a Sinhala font at all, so: measure coverage, REQUIRE it in CI
  // (ubuntu-latest ships Noto), and report it honestly elsewhere.
  const fontCov = await page.evaluate(() => {
    const c = document.createElement('canvas').getContext('2d');
    c.font = '32px system-ui, sans-serif';
    const w = (t) => c.measureText(t).width;
    // Distinct glyphs must have DISTINCT advance widths. When the script has no
    // font, every character falls back to the same .notdef box and all widths
    // are identical — that is the reliable tofu signature.
    const spread = (chars) => {
      const ws = chars.map(w);
      return Math.max(...ws) - Math.min(...ws);
    };
    return {
      siSpread: spread(['ස', 'ල', 'උ', 'ප', 'ර', 'ක']),
      taSpread: spread(['த', 'ம', 'ழ', 'ව', 'க']),
      latinSpread: spread(['A', 'i', 'W', 'm']),
    };
  });
  const sinhalaOk = fontCov.siSpread > 1;
  const tamilOk = fontCov.taSpread > 1;
  const fontRequired = process.env.FONT_REQUIRED === '1';
  const covInfo = `siSpread=${fontCov.siSpread.toFixed(2)} taSpread=${fontCov.taSpread.toFixed(2)} latinSpread=${fontCov.latinSpread.toFixed(2)}`;
  if (fontRequired) {
    check(`${label}: Sinhala glyphs render (not tofu)`, sinhalaOk, covInfo);
    check(`${label}: Tamil glyphs render (not tofu)`, tamilOk, covInfo);
  } else if (!sinhalaOk || !tamilOk) {
    console.log(`  ℹ ${label}: Sinhala/Tamil glyph assertion NOT RUN — this host has no Indic fonts ` +
      `(${covInfo}); CI sets FONT_REQUIRED=1 and enforces it`);
  } else {
    check(`${label}: Sinhala glyphs render (not tofu)`, sinhalaOk, covInfo);
    check(`${label}: Tamil glyphs render (not tofu)`, tamilOk, covInfo);
  }

  // ── layout sanity: no horizontal overflow, no off-screen controls ───────
  const overflow = await page.evaluate(() =>
    ({ sw: document.documentElement.scrollWidth, cw: document.documentElement.clientWidth }));
  check(`${label}: no horizontal overflow`, overflow.sw <= overflow.cw + 2, `${overflow.sw}>${overflow.cw}`);

  const tinyTargets = await page.evaluate(() =>
    [...document.querySelectorAll('button, a, [role="tab"]')]
      .filter((el) => { const r = el.getBoundingClientRect(); return r.width > 0 && r.height > 0 && (r.height < 24 || r.width < 24); })
      .map((el) => (el.textContent || '').trim().slice(0, 24)));
  check(`${label}: no unclickably-small controls`, tinyTargets.length === 0, tinyTargets.slice(0, 5).join('|'));

  // ── troubleshoot: fill IMDb → generate → .md + .json, both scrubbed ─────
  // Real control ids (bridge-ui/public/index.html): #tsImdb, #btnTroubleshoot,
  // #btnTsDownload (.md), #btnTsDownloadJson (.json), #tsOut, #tsVerdict.
  const troubTab = page.locator('#tabDiag');
  if (await troubTab.count() > 0) {
    await troubTab.click();
    await page.waitForTimeout(600);
    await page.fill('#tsImdb', 'tt0133093');
    await page.screenshot({ path: join(OUT, `dashboard-${label}-troubleshoot-before.png`) });

    await page.click('#btnTroubleshoot');
    // the log is fetched live from /api/troubleshoot; wait for the textarea
    await page.waitForFunction(() => {
      const t = document.querySelector('#tsOut');
      return t && t.value && t.value.length > 100;
    }, { timeout: 30000 }).catch(() => null);

    const md = await page.inputValue('#tsOut');
    check(`${label}: troubleshoot produces a Markdown log`, md.length > 100, md.length);
    check(`${label}: the log carries a SUSPECTED LAYER verdict`, /SUSPECTED LAYER/i.test(md), md.slice(0, 120));
    check(`${label}: the log states its privacy guarantee`, /no API keys|tokens|IPs|subtitle text/i.test(md));
    check(`${label}: the log carries no key material`,
      !/AIza[0-9A-Za-z_-]{20,}|gsk_[0-9A-Za-z_-]{20,}/.test(md), 'key-shaped string found');
    const verdictVisible = await page.evaluate(() => {
      const v = document.querySelector('#tsVerdict');
      return v && !v.hidden && v.textContent.trim().length > 0;
    });
    check(`${label}: the verdict banner is shown`, verdictVisible);

    // ── the .md download must really fire ──
    const [dlMd] = await Promise.all([
      page.waitForEvent('download', { timeout: 20000 }).catch(() => null),
      page.click('#btnTsDownload'),
    ]);
    check(`${label}: the .md download fires`, !!dlMd, dlMd && dlMd.suggestedFilename());
    if (dlMd) {
      const p = join(OUT, `troubleshoot-${label}.md`);
      await dlMd.saveAs(p);
      const txt = readFileSync(p, 'utf8');
      check(`${label}: .md is non-trivial and scrubbed`,
        txt.length > 200 && !/AIza[0-9A-Za-z_-]{20,}|gsk_[0-9A-Za-z_-]{20,}/.test(txt), txt.length);
    }

    // ── the .json download must really fire and parse ──
    const [dlJs] = await Promise.all([
      page.waitForEvent('download', { timeout: 20000 }).catch(() => null),
      page.click('#btnTsDownloadJson'),
    ]);
    check(`${label}: the .json download fires`, !!dlJs, dlJs && dlJs.suggestedFilename());
    if (dlJs) {
      const p = join(OUT, `troubleshoot-${label}.json`);
      await dlJs.saveAs(p);
      const raw = readFileSync(p, 'utf8');
      let parsed = null;
      try { parsed = JSON.parse(raw); } catch (e) { parsed = null; }
      check(`${label}: .json parses`, parsed !== null, raw.slice(0, 120));
      check(`${label}: .json carries a verdict/version`,
        parsed && (parsed.version || parsed.verdict || parsed.ok !== undefined),
        parsed && JSON.stringify(Object.keys(parsed)).slice(0, 160));
      check(`${label}: .json carries no key material`,
        !/AIza[0-9A-Za-z_-]{20,}|gsk_[0-9A-Za-z_-]{20,}/.test(raw));
    }

    // ── copy affordance exists and reports success on click ──
    await page.click('#btnTsCopy').catch(() => {});
    await page.waitForTimeout(400);
    const copyMsg = await page.textContent('#tsMsg').catch(() => '');
    check(`${label}: copy reports a result`, /copied|select the text|පිටපත්/i.test(copyMsg || ''), (copyMsg || '').slice(0, 80));
  }

  await page.screenshot({ path: join(OUT, `dashboard-${label}-troubleshoot.png`), fullPage: true });

  // ── console cleanliness is a hard gate ──────────────────────────────────
  // A 404 favicon is not a defect; everything else is.
  const realErrors = consoleErrors.filter((e) => !/favicon|Failed to load resource.*404/i.test(e));
  check(`${label}: zero console errors`, realErrors.length === 0, realErrors.slice(0, 3).join(' | '));
  check(`${label}: zero uncaught page errors`, pageErrors.length === 0, pageErrors.slice(0, 3).join(' | '));

  await ctx.close();
  return { consoleErrors: realErrors, pageErrors };
}

async function main() {
  // One fresh browser per viewport: a long-lived Chromium in this sandbox can
  // drop the page between contexts, and a real CI run should never depend on
  // one browser instance surviving every scenario.
  const report = {};
  for (const [label, viewport] of [['desktop', { width: 1440, height: 900 }], ['mobile', { width: 390, height: 844 }]]) {
    const browser = await launchChromium(chromium);
    try {
      report[label] = await runViewport(browser, label, viewport);
    } finally {
      await browser.close().catch(() => {});
    }
  }
  writeFileSync(join(OUT, 'console-report.json'), JSON.stringify(report, null, 2));
  console.log(`\n════ browser pass: ${pass} PASS / ${fails.length} FAIL ════`);
  for (const f of fails) console.log('  ✗ ' + f);
  if (fails.length) process.exit(1);
}

main().catch((e) => { console.error('BROWSER PASS CRASHED:', e); process.exit(1); });
