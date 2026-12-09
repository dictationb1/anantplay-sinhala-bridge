// Self-test for lab/check_patched_symbols.mjs — the fast tripwire that catches
// "the patch mentions a field this app does not have" (the android build found
// it the slow way: `Subs.java:643: error: cannot find symbol`, because the
// original patch 03 read Catalog.Title.releaseInfo, a field that never existed
// — Catalog.Title keeps Cinemeta's releaseInfo in `year`).
//
// The fixtures are SYNTHETIC and built in a temp dir, so this test proves both
// directions on every machine (no AnantPlay checkout needed): green on a patch
// that uses a real field, red on the patch that uses the phantom one.
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const tool = path.join(here, '..', 'lab', 'check_patched_symbols.mjs');

const CATALOG = `package x;
class Catalog {
    static final class Title {
        String id = "", type = "movie", name = "", year = "";
    }
}
`;
const SUBS_FIXED = `package x;
class Subs {
    static String pick(java.util.List<Catalog.Title> hit) {
        Catalog.Title t = hit.get(0);
        String rel = t.year == null ? "" : t.year;
        return rel;
    }
}
`;
const SUBS_BROKEN = SUBS_FIXED.replace('t.year == null ? "" : t.year', 't.releaseInfo == null ? "" : t.releaseInfo');

function fixtureDir(subsSource, patchBody) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'symcheck-'));
  fs.mkdirSync(path.join(dir, 'src', 'x'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'src', 'x', 'Catalog.java'), CATALOG);
  fs.writeFileSync(path.join(dir, 'src', 'x', 'Subs.java'), subsSource);
  const pd = path.join(dir, 'pr-patch');
  fs.mkdirSync(pd);
  const lines = patchBody.split('\n').length;
  fs.writeFileSync(path.join(pd, '03-year-aware-imdb-lookup.patch'), [
    'diff --git a/src/x/Subs.java b/src/x/Subs.java',
    '--- a/src/x/Subs.java',
    '+++ b/src/x/Subs.java',
    `@@ -1,${lines} +1,${lines} @@`,
    ...patchBody.split('\n').map((l) => '+' + l),
    '',
  ].join('\n'));
  return dir;
}

function run(tree) {
  const r = spawnSync(process.execPath, [tool, tree, path.join(tree, 'pr-patch')], { encoding: 'utf8' });
  return { code: r.status, out: `${r.stdout || ''}${r.stderr || ''}` };
}

let pass = 0, fail = 0;
function ok(cond, label) {
  console.log(`${cond ? '✓' : '✗'} ${label}`);
  cond ? pass++ : fail++;
}

// ── the phantom field must be caught ────────────────────────────────────────
{
  const dir = fixtureDir(SUBS_BROKEN, SUBS_BROKEN);
  const r = run(dir);
  ok(r.code === 1, 'a patch reading Title.releaseInfo is rejected');
  ok(/Title\.releaseInfo — no such field/.test(r.out), 'the error names the type and the member');
  fs.rmSync(dir, { recursive: true, force: true });
}

// ── the real field must pass ────────────────────────────────────────────────
{
  const dir = fixtureDir(SUBS_FIXED, SUBS_FIXED);
  const r = run(dir);
  ok(r.code === 0, 'a patch reading Title.year passes');
  fs.rmSync(dir, { recursive: true, force: true });
}

// ── no patch lines found must fail closed, not pass vacuously ───────────────
{
  const dir = fixtureDir(SUBS_FIXED, SUBS_FIXED);
  fs.writeFileSync(path.join(dir, 'pr-patch', '03-year-aware-imdb-lookup.patch'), '');
  const r = run(dir);
  ok(r.code === 1 && /no patch-added Java lines/.test(r.out), 'an unreadable patch set fails closed');
  fs.rmSync(dir, { recursive: true, force: true });
}

// ── a comment mentioning a type must not be read as code ────────────────────
{
  const src = SUBS_FIXED.replace('Catalog.Title t = hit.get(0);', 'Catalog.Title t = hit.get(0);   // Fit.get(0) once broke this');
  const dir = fixtureDir(src, src);
  const r = run(dir);
  ok(r.code === 0, 'a type name inside a comment is not treated as a receiver');
  fs.rmSync(dir, { recursive: true, force: true });
}

// ── the real patch set, when the checkout is around (CI android job) ────────
if (process.env.SYM_FIXED_TREE && process.env.SYM_FIXED_PATCHES) {
  const r = spawnSync(process.execPath, [tool, process.env.SYM_FIXED_TREE, process.env.SYM_FIXED_PATCHES], { encoding: 'utf8' });
  ok(r.status === 0, 'the corrected AnantPlay patch set resolves every member reference');
} else {
  console.log('ℹ skipped: real AnantPlay tree (set SYM_FIXED_TREE/SYM_FIXED_PATCHES)');
}

console.log(`check_patched_symbols.test.js — ${pass} PASS / ${fail} FAIL`);
process.exit(fail ? 1 : 0);
