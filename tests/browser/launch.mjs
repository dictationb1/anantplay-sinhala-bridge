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
  let executablePath;
  let sparticuz = null;
  try {
    // eslint-disable-next-line global-require
    const mod = await import('@sparticuz/chromium').catch(() => null);
    sparticuz = mod ? (mod.default || mod) : null;
  } catch (e) { sparticuz = null; }
  if (sparticuz) {
    try {
      executablePath = await sparticuz.executablePath();
      const extra = typeof sparticuz.args === 'object' && Array.isArray(sparticuz.args) ? sparticuz.args : [];
      return await chromium.launch({ executablePath, args: [...args, ...extra], headless: true });
    } catch (e) {
      console.warn('sparticuz launch failed, falling back to Playwright default:', e && e.message);
    }
  }
  return chromium.launch({ args, headless: true });
}
