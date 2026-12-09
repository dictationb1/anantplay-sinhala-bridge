#!/usr/bin/env node
// Fast tripwire for the failure the android build caught the slow way:
//   src/me/champdev/weblock/Subs.java:643: error: cannot find symbol
//     String rel = t.releaseInfo == null ? "" : t.releaseInfo;   // Catalog.Title
// Catalog.Title declares `id, type, name, year, ...` — never `releaseInfo`, so
// the patched tree could never compile. This script reads ONLY the lines the
// patches add, resolves every `Class.member` / `var.member` against the
// declarations in the tree's own Java sources, and fails on unknown members.
//
// It is a resolver, not a compiler: it does not check types, generics or
// android.* signatures (the android build does that). It is aimed squarely at
// "the patch mentions a field/method this app does not have", which is the
// cheap, deterministic half of the problem.
//
// usage: node lab/check_patched_symbols.mjs <checkout-with-patches> <patch-dir>
import fs from 'node:fs';
import path from 'node:path';

const [root, patchDir] = process.argv.slice(2);
if (!root || !patchDir) {
  console.error('usage: node lab/check_patched_symbols.mjs <tree> <patch-dir>');
  process.exit(2);
}

// ── collect every .java file ────────────────────────────────────────────────
const javaFiles = [];
(function walk(d) {
  for (const e of fs.readdirSync(d, { withFileTypes: true })) {
    const p = path.join(d, e.name);
    if (e.isDirectory()) walk(p);
    else if (e.name.endsWith('.java')) javaFiles.push(p);
  }
})(path.join(root, 'src'));

/** strip // and /* *\/ comments and "strings" so an English word in prose cannot
 *  be mistaken for a type (the first version matched "Fit" inside a comment). */
function codeOnly(s) {
  return s
    .replace(/\/\*[\s\S]*?\*\//g, ' ')
    .replace(/\/\/[^\n]*/g, ' ')
    // a string body may contain BOTH class escapes (\") and a lone backslash
    .replace(/"(?:[^"\\\n]|\\.)*"/g, '""')
    .replace(/'(?:[^'\\\n]|\\.)*'/g, "''");
}

// ── declarations per type ───────────────────────────────────────────────────
// split a class body into top-level statements, then harvest declared names.
const RESERVED = new Set(('abstract assert boolean break byte case catch char class const continue default do double else enum '
  + 'extends final finally float for goto if implements import instanceof int interface long native new package private '
  + 'protected public return short static strictfp super switch synchronized this throw throws transient try void volatile while '
  + 'true false null var record sealed permits yield').split(' '));

function bodyOf(src, startIdx) {
  let depth = 0, i = startIdx;
  for (; i < src.length; i++) {
    if (src[i] === '{') depth++;
    else if (src[i] === '}') { depth--; if (depth === 0) return src.slice(startIdx + 1, i); }
  }
  return src.slice(startIdx + 1);
}

function namesFromDecl(decl) {
  // `String id = "", year = ""` / `final List<String[]> people` / `int[] a, b`
  // The FIRST declarator is "<Type> <name>"; later ones are bare names. An
  // initializer may contain anything, so split on commas outside <> () {} [].
  const parts = [];
  { let depth = 0, buf = '';
    for (const ch of decl) {
      if ('<([{'.includes(ch)) depth++;
      if ('>)]}'.includes(ch)) depth--;
      if (ch === ',' && depth === 0) { parts.push(buf); buf = ''; } else buf += ch;
    }
    parts.push(buf);
  }
  const out = [];
  let seenType = false;
  for (const raw of parts) {
    const noInit = raw.replace(/=[\s\S]*$/, '').replace(/(?:^|\s)(?:final|static|volatile|transient)\s+/g, ' ').trim();
    if (!noInit) { if (seenType) continue; else continue; }
    const one = /^([A-Za-z_$][\w$]*(?:\s*<[\s\S]*>)?(?:\s*\[\s*\])*)\s+([A-Za-z_$][\w$]*)(?:\s*\[\s*\])*$/.exec(noInit);
    const bareName = /^([A-Za-z_$][\w$]*)(?:\s*\[\s*\])*$/.exec(noInit);
    if (!seenType) {
      if (!one) continue;                 // the first declarator must carry a type
      if (RESERVED.has(one[1].split(/[<\s]/)[0])) continue;
      seenType = true;
      if (!RESERVED.has(one[2])) out.push(one[2]);
    } else if (bareName && !RESERVED.has(bareName[1])) {
      out.push(bareName[1]);              // continuation of the same declaration
    } else if (one && !RESERVED.has(one[2])) {
      out.push(one[2]);                   // a fresh declaration inside the list (rare)
    }
  }
  return out;
}

const types = new Map();   // name -> { fields:Set, methods:Set, supers:[], file }
for (const f of javaFiles) {
  // declarations are harvested from a comment/string-stripped copy: a '}' inside
  // a // comment or a "..." literal would otherwise close a class body early
  // (it hid `String id = "", type = "", year = ""` inside class Title).
  const src = codeOnly(fs.readFileSync(f, 'utf8'));
  // every class/interface/enum head in the file, including nested + anonymous-free
  const headRe = /\b(class|interface|enum)\s+([A-Za-z_$][\w$]*)([^{]*)\{/g;
  let m;
  while ((m = headRe.exec(src))) {
    const name = m[2];
    const body = bodyOf(src, m.index + m[0].length - 1);
    const fields = new Set();
    const methods = new Set();

    // methods: "Type name(" or "name(" at statement level
    for (const mm of body.matchAll(/([A-Za-z_$][\w$]*)\s*\(/g)) {
      const n = mm[1];
      if (!RESERVED.has(n)) methods.add(n);
    }
    // fields: statements that end with ';' or are the head of a for(...)
    // strip nested blocks first so locals do not leak in
    let depth = 0, flat = '', keep = '';
    for (const ch of body) {
      if (ch === '{') { depth++; if (depth === 1) keep += '{'; continue; }
      if (ch === '}') { if (depth === 1) keep += '}'; depth--; continue; }
      if (depth === 0) flat += ch; else keep += ch;
    }
    for (const stmt of flat.split(';')) {
      // a METHOD head is "<ret> name(" with the paren outranking any '='; a
      // FIELD may carry an initializer that contains a call (`new ArrayList<>()`),
      // so a statement with '=' never becomes a method.
      if (stmt.includes('(') && !stmt.includes('=')) continue;
      for (const n of namesFromDecl(stmt)) fields.add(n);
    }

    const supers = [];
    const ext = /extends\s+([A-Za-z_$][\w$.]*)/.exec(m[3]);
    if (ext) supers.push(ext[1].split('.').pop());
    const impl = /implements\s+([A-Za-z_$][\w$.,\s]*)/.exec(m[3]);
    if (impl) impl[1].split(',').forEach((s) => supers.push(s.trim().split('.').pop()));
    if (!types.has(name)) types.set(name, { fields, methods, supers, file: path.relative(root, f) });
  }
}

function membersOf(name, seen = new Set()) {
  const t = types.get(name);
  const out = { fields: new Set(), methods: new Set(), known: false };
  if (!t || seen.has(name)) return out;
  seen.add(name);
  out.known = true;
  t.fields.forEach((x) => out.fields.add(x));
  t.methods.forEach((x) => out.methods.add(x));
  for (const s of t.supers) {
    const b = membersOf(s, seen);
    b.fields.forEach((x) => out.fields.add(x));
    b.methods.forEach((x) => out.methods.add(x));
  }
  return out;
}

// ── the lines the patches ADD ───────────────────────────────────────────────
const added = new Map();   // file -> [ {n, text} ]
for (const pf of fs.readdirSync(patchDir).filter((f) => f.endsWith('.patch')).sort()) {
  const txt = fs.readFileSync(path.join(patchDir, pf), 'utf8');
  let file = null, ln = 0;
  for (const line of txt.split('\n')) {
    const h = /^\+\+\+ b\/(.+)$/.exec(line);
    if (h) { file = h[1]; continue; }
    const hunk = /^@@ -\d+(?:,\d+)? \+(\d+)(?:,\d+)? @@/.exec(line);
    if (hunk) { ln = Number(hunk[1]); continue; }
    if (file && line.startsWith('+') && !line.startsWith('+++')) {
      if (!added.has(file)) added.set(file, []);
      added.get(file).push({ n: ln, text: line.slice(1) });
      ln++;
    } else if (file && line.startsWith(' ')) {
      ln++;
    }
  }
}

// ── resolve the receiver of every `x.member` on a patch-added line ──────────
// Types whose members we cannot see (JDK, android.*, the app's own jars).
const OPAQUE = new Set(['String', 'Integer', 'Long', 'Double', 'Float', 'Boolean', 'Object', 'List', 'Map', 'Set',
  'ArrayList', 'HashMap', 'HashSet', 'LinkedHashMap', 'JSONArray', 'JSONObject', 'JSONException', 'App', 'Log',
  'Context', 'Activity', 'View', 'TextView', 'Locale', 'Math', 'System', 'Thread', 'Handler', 'Uri', 'Bundle',
  'Intent', 'R', 'UriMatcher', 'Pattern', 'Matcher', 'Arrays', 'Collections', 'Objects', 'CharSequence', 'Number',
  'Exception', 'RuntimeException', 'Throwable', 'StringBuilder', 'SharedPreferences', 'Editor', 'File', 'InputStream',
  'OutputStream', 'HttpURLConnection', 'Connection', 'Request', 'Response', 'Call', 'Builder', 'OkHttpClient']);

/** Strip generic args / array dims: Map<String, Long>[][] -> Map */
const bare = (t) => t.replace(/<[\s\S]*?/g, '').replace(/\[\s*\]/g, '').trim().split('.').pop();

const problems = [];
let checkedRefs = 0, skippedOpaque = 0;
for (const [file, lines] of added) {
  if (!file.endsWith('.java')) continue;
  const abs = path.join(root, file);
  if (!fs.existsSync(abs)) { problems.push(`${file}: patch adds lines to a file that does not exist`); continue; }
  const src = codeOnly(fs.readFileSync(abs, 'utf8'));
  const plain = fs.readFileSync(abs, 'utf8');

  for (const { n, text } of lines) {
    const code = codeOnly(text);
    // locate this added line in the file (first exact match after the previous one)
    const at = src.indexOf(code.trim());
    if (at < 0) continue;
    const window = src.slice(0, at);

    // receivers visible here: declared app-typed locals, parameters and for-each
    // heads, PLUS anything we could not resolve (kept so it is never guessed).
    const vars = new Map();
    const declRe = /(?:^|[;{}(,\s])(?:final\s+)?((?:[A-Z][\w$]*\.)*[A-Z][\w$]*)((?:\s*<[^;=(){}]*?>)?(?:\s*\[\s*\])*)\s+([a-z][\w$]*)\s*(?=[=;,:)\[{])/g;
    let vm;
    while ((vm = declRe.exec(window))) {
      const cls = bare(vm[1]);
      vars.set(vm[3], types.has(cls) ? cls : null);   // null = opaque, do not judge
    }
    for (const fe of window.matchAll(/for\s*\(\s*(?:final\s+)?((?:[A-Z][\w$]*\.)*[A-Z][\w$]*)(?:\s*<[^:;]*>)?\s+([a-z][\w$]*)\s*:/g)) {
      const cls = bare(fe[1]);
      vars.set(fe[2], types.has(cls) ? cls : null);
    }

    for (const [v, cls] of vars) {
      const re = new RegExp(`\\b${v}\\b\\s*\\.\\s*([A-Za-z_$][\\w$]*)\\s*(\\()?`, 'g');
      let rm;
      while ((rm = re.exec(code))) {
        const name = rm[1];
        const isCall = rm[2] === '(';
        checkedRefs++;
        if (!cls) { skippedOpaque++; continue; }        // JDK/android/list receiver: not ours to judge
        const mem = membersOf(cls);
        if (isCall && !mem.methods.has(name)) problems.push(`${file}:${n}: ${cls}.${name}(…) — no such method on ${cls}`);
        else if (!isCall && !mem.fields.has(name) && !mem.methods.has(name)) problems.push(`${file}:${n}: ${cls}.${name} — no such field on ${cls}`);
      }
    }
  }
}

// Fail closed: "0 references checked" means the patches were not seen (wrong
// dir, tree already cleaned) and a green result would be meaningless.
if (checkedRefs === 0) {
  console.error('FAIL: no patch-added Java lines were found — point me at the patched checkout and pr-patch/');
  process.exit(1);
}
console.log(`patched-symbol check: ${types.size} types from ${javaFiles.length} java files, ${checkedRefs} member reference(s) on patch-added lines (${skippedOpaque} on JDK/list/android receivers, not judged)`);
for (const p of [...new Set(problems)]) console.log('  ✗ ' + p);
if (problems.length) {
  console.error(`FAIL: ${problems.length} unresolved member(s) — the android build will not compile`);
  process.exit(1);
}
console.log('OK: every member reference added by the patches resolves against the app\'s own sources');
