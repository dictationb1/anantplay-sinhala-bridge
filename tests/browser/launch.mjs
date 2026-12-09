/**
 * Launch a Chromium for the sandbox pass.
 *
 * CI uses the normal Playwright download (`npx playwright install chromium`).
 * This sandbox's network allowlist blocks Playwright's CDN, so the proven route
 * is the `@sparticuz/chromium` npm package. Both paths return the same
 * Playwright Browser, so the test code is identical in CI and locally.
 */
export async function launchChromium(chromium) {
  // This sandbox has no NSS runtime (libnss3/libnspr4/libnssutil3), which
  // Chromium hard-requires. Debian mirrors are unreachable here, so the NSS
  // libs are taken from @sparticuz/chromium's own al2023 bundle (checked into
  // .chromium-libs/ only when present). In CI the libraries come from
  // `npx playwright install-deps`, so this block is a no-op there.
  try {
    const libDir = new URL('../../.chromium-libs/', import.meta.url).pathname;
    const { existsSync } = await import('node:fs');
    if (existsSync(libDir)) {
      process.env.LD_LIBRARY_PATH = libDir + ':' + (process.env.LD_LIBRARY_PATH || '');
    }
  } catch (e) { /* no local libs — CI provides them */ }
  const args = ['--no-sandbox', '--disable-dev-shm-usage', '--disable-gpu'];
  let sparticuz = null;
  try {
    const mod = await import('@sparticuz/chromium').catch(() => null);
    sparticuz = mod ? (mod.default || mod) : null;
  } catch (e) { sparticuz = null; }
  if (sparticuz) {
    // Extract the binary ONLY. @sparticuz's own arg list ends in --single-process
    // and --no-zygote, which make a multi-context run (desktop + mobile) crash
    // when the first context closes. A plain multi-process Chromium with
    // --no-sandbox serves this suite better; the NSS libs are on LD_LIBRARY_PATH
    // from the block above.
    try {
      const executablePath = await sparticuz.executablePath();
      return await chromium.launch({ executablePath, args, headless: true });
    } catch (e) {
      console.warn('sparticuz binary failed, falling back to Playwright default:', e && e.message);
    }
  }
  return chromium.launch({ args, headless: true });
}
