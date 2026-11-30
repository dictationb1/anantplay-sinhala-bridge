/* lab/lab-config.mjs — the shared hermetic-lab wrangler config generator.
 *
 * WHY this exists (v5.1): production wrangler.toml now ships the [ai] binding
 * (Workers AI — the task's Fix 4). In local `wrangler dev` that binding is
 * REMOTE-PROXIED: booting it requires `wrangler login` / CLOUDFLARE_API_TOKEN.
 * The hermetic CI labs must boot offline with ZERO credentials, so they boot
 * the SAME config with exactly the [ai] table stripped — every other binding
 * (SUBS_KV with the live namespace id, [assets], main, compatibility_date) is
 * byte-identical. The labs mock every translation provider anyway, so env.AI
 * is never called: the offline contract is unchanged.
 *
 * Generated file: <repoRoot>/wrangler.lab.toml (gitignored, never shipped). */
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

/** Generate wrangler.lab.toml (production config minus the [ai] table).
 * Returns its path. Throws when the strip did not verify. */
export function writeLabConfig(root) {
  const src = readFileSync(join(root, 'wrangler.toml'), 'utf8');
  const lines = src.split('\n');
  const out = [];
  let skipping = false;
  let sawAi = false;
  for (const l of lines) {
    if (!skipping && l.trim() === '[ai]') {
      // drop the explanatory comment block directly above it (v5.1 placement)
      while (out.length && out[out.length - 1].trim().startsWith('#')) out.pop();
      skipping = true;
      sawAi = true;
      continue;
    }
    if (skipping) {
      // the [ai] table is exactly [ai] + binding = "AI"
      if (l.trim() === 'binding = "AI"') { skipping = false; continue; }
      throw new Error('wrangler.lab.toml: unexpected line inside [ai]: ' + JSON.stringify(l));
    }
    out.push(l);
  }
  if (!sawAi) throw new Error('wrangler.lab.toml: no [ai] table found in wrangler.toml');
  const text = out.join('\n');
  if (/^\[ai\]$/m.test(text)) throw new Error('wrangler.lab.toml: [ai] still present after strip');
  // the invariants that MUST survive: main, SUBS_KV with the live id, [assets]
  if (!text.includes('main = "worker/src/index.js"')) throw new Error('wrangler.lab.toml: main lost');
  if (!text.includes('bced026adaee4ddaa641a033a2ddb552')) throw new Error('wrangler.lab.toml: SUBS_KV id lost');
  if (!text.includes('[assets]')) throw new Error('wrangler.lab.toml: [assets] lost');
  const path = join(root, 'wrangler.lab.toml');
  writeFileSync(path, text);
  return path;
}
