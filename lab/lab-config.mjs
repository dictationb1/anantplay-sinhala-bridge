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
  // v5.3.1 lab-only rate headroom: the 45-title preview gate runs the whole
  // set in MINUTES from ONE IP, while the validate/jobstart/humantoken
  // buckets are per-hour household-pace + token-farm guards (120/240/120).
  // Without headroom the cold-start warm-up would be throttled BY DESIGN and
  // the gate would measure the throttle instead of the bridge. Production
  // wrangler.toml keeps its defaults — these vars exist only in this
  // gitignored generated file, and only the numbers the gate needs change.
  const labText = text + [
    '',
    '# lab-only: rate headroom for the 45-title gate (one IP, minutes not hours)',
    '# production keeps RATE_VALIDATE_PER_HOUR=120 / RATE_JOBSTART_PER_HOUR=240',
    '[vars]',
    'RATE_VALIDATE_PER_HOUR = "600"',
    'RATE_JOBSTART_PER_HOUR = "600"',
    'RATE_HUMANTOKEN_PER_HOUR = "600"',
    '',
  ].join('\n');
  const path = join(root, 'wrangler.lab.toml');
  writeFileSync(path, labText);
  return path;
}
