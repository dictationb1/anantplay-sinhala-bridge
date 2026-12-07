/* AnantPlay Sinhala/Tamil Subtitle Bridge v5 — app.js (the clean 4-tab dashboard).
 *
 * Security invariants (audited by tests/security.test.js + the code review):
 *  - NO innerHTML / outerHTML / document.write ANYWHERE — every node is built
 *    with createElement + textContent (100% textContent discipline);
 *  - the optional keys live ONLY in this browser's localStorage and travel as
 *    request headers; they are never logged, never embedded in URLs, and there
 *    is no hardcoded key in this file;
 *  - every user-supplied string (titles, names, IMDb ids) is displayed via
 *    textContent and sent URL-encoded — nothing is ever interpolated as HTML.
 */
(function () {
  'use strict';

  var $ = function (id) { return document.getElementById(id); };

  function lsGet(k) { try { return localStorage.getItem(k) || ''; } catch (e) { return ''; } }
  function lsSet(k, v) { try { if (v) localStorage.setItem(k, v); else localStorage.removeItem(k); } catch (e) { /* private mode */ } }

  var DEFAULT_MODEL = 'gemini-flash-latest';

  /** Accept the known flash aliases; anything else sane passes through capped. */
  function normalizeModel(raw) {
    var m = String(raw || '').trim();
    if (!m) return DEFAULT_MODEL;
    if (!/^[\w.-]{1,64}$/.test(m)) return DEFAULT_MODEL;
    return m;
  }

  // ── tiny safe-DOM helpers ─────────────────────────────────────────────────
  function el(tag, cls, text) {
    var n = document.createElement(tag);
    if (cls) n.className = cls;
    if (text !== undefined && text !== null) n.textContent = text;
    return n;
  }
  function kvRow(list, key, value, ok) {
    var dt = el('dt', null, key);
    var dd = el('dd', null, value);
    if (ok === true) dd.classList.add('ok');
    if (ok === false) dd.classList.add('bad');
    list.appendChild(dt); list.appendChild(dd);
  }
  function linkItem(list, label, url) {
    var li = el('li');
    var a = el('a', null, label);
    a.href = url;
    a.target = '_blank';
    a.rel = 'noopener';
    li.appendChild(a);
    list.appendChild(li);
  }
  function clearList(list) { while (list.firstChild) list.removeChild(list.firstChild); }

  // ── tabs ──────────────────────────────────────────────────────────────────
  var panes = { tabSetup: 'setupPane', tabPre: 'prePane', tabWhisper: 'whisperPane', tabDiag: 'diagPane' };
  Object.keys(panes).forEach(function (tabId) {
    $(tabId).addEventListener('click', function () {
      Object.keys(panes).forEach(function (t) {
        $(t).classList.toggle('active', t === tabId);
        $(panes[t]).hidden = t !== tabId;
      });
    });
  });

  // ── Tab 1: the one-URL setup ───────────────────────────────────────────────
  var ADDON_URL = location.origin + '/manifest.json';
  var INDEX_URL = location.origin + '/index.json';
  var SL_INDEX_URL = 'https://raw.githubusercontent.com/dictationb1/srilanka-anantplay/main/index.json';
  $('addonUrl').value = ADDON_URL;
  $('indexUrl').value = INDEX_URL;
  $('slIndexUrl').value = SL_INDEX_URL;

  function copy(text, msgEl, label) {
    var done = function () { msgEl.textContent = label + ' පිටපත් විය · copied ✓'; };
    if (navigator.clipboard && navigator.clipboard.writeText) {
      navigator.clipboard.writeText(text).then(done, function () { msgEl.textContent = label + ': ' + text; });
    } else {
      msgEl.textContent = label + ': ' + text;
    }
  }
  $('btnCopyAddon').addEventListener('click', function () { copy(ADDON_URL, $('setupMsg'), 'Addon URL'); });
  $('btnCopyIndex').addEventListener('click', function () { copy(INDEX_URL, $('setupMsg'), 'Bridge Combined Index URL'); });
  $('btnCopySlIndex').addEventListener('click', function () { copy(SL_INDEX_URL, $('setupMsg'), 'Sri Lanka TV & Sites Index URL'); });

  function loadStatus() {
    fetch('/api/status').then(function (r) { return r.json(); }).then(function (j) {
      var list = $('statusList');
      clearList(list);
      if (!j.ok) { $('statusMsg').textContent = 'තත්ත්වය කියවිය නොහැකි විය — worker නොනැවතී / status unavailable'; return; }
      kvRow(list, 'Version', j.version);
      kvRow(list, 'Storage', j.storage === 'kv' ? 'Cloudflare KV (24 h TTL · corrections overwrite · generation URLs)'
        : (j.storage === 'local-disk' ? 'Local disk (zero-cloud LAN server)' : 'Cache API + memory (bind SUBS_KV!)'), j.storage === 'kv' || j.storage === 'local-disk');
      kvRow(list, 'Sinhala chain', (j.translationChain || []).join(' → ') || 'none configured');
      kvRow(list, 'Pivot order (no English anywhere)', (j.pivotOrder || []).join(', '));
      kvRow(list, 'Whisper: Groq', j.whisper && j.whisper.groq ? 'සකසා ඇත ✓' : 'නොමැත · not set', j.whisper && j.whisper.groq);
      kvRow(list, 'Whisper: Workers AI [ai] binding', j.whisper && j.whisper.workers_ai ? 'සකසා ඇත ✓' : 'නොමැත · not set', j.whisper && j.whisper.workers_ai);
      kvRow(list, 'SubDL secret', j.secrets && j.secrets.subdl ? '✓' : 'optional');
      kvRow(list, 'Subsource secret', j.secrets && j.secrets.subsource ? '✓' : 'optional');
      kvRow(list, 'Audio cap', j.whisper && j.whisper.maxTranscribeBytes ? (j.whisper.maxTranscribeBytes / 1024 / 1024).toFixed(0) + ' MB / request' : '10 MB');
      $('ver').textContent = 'v' + j.version;
      var fleet = $('fleetList');
      clearList(fleet);
      (j.sources || []).forEach(function (s) {
        var li = el('li', null, s.label + (s.key ? ' — needs your key (optional)' : ' — keyless'));
        fleet.appendChild(li);
      });
      $('statusMsg').textContent = '';
    }).catch(function () {
      $('statusMsg').textContent = '/api/status ලබා ගැනීමට නොහැකි විය — is the worker deployed?';
    });
  }
  loadStatus();

  // ── the optional request headers ───────────────────────────────────────────
  function headers(extra) {
    var h = extra || {};
    var gk = lsGet('si-bridge-gemini-key');
    var sk = lsGet('si-bridge-subdl-key');
    var ss = lsGet('si-bridge-subsource-key');
    if (gk) h['X-Gemini-Key'] = gk;
    if (sk) h['X-SubDL-Key'] = sk;
    if (ss) h['X-Subsource-Key'] = ss;
    var m = normalizeModel(lsGet('si-bridge-model'));
    if (m && m !== DEFAULT_MODEL) h['X-Gemini-Model'] = m;
    return h;
  }

  // ── Tab 2: pre-translate & list entries ───────────────────────────────────
  function resolveParams() {
    var raw = ($('qTitle').value || '').trim();
    var type = $('qType').value === 'series' ? 'series' : 'movie';
    var season = Math.max(0, Number($('qSeason').value) || 0);
    var episode = Math.max(0, Number($('qEpisode').value) || 0);
    return { raw: raw, type: type, season: season, episode: episode };
  }

  function resolve(q) {
    if (/^tt\d{4,10}$/i.test(q.raw)) {
      return Promise.resolve({ imdb: q.raw, name: q.raw, year: '' });
    }
    return fetch('/api/resolve?title=' + encodeURIComponent(q.raw) + '&type=' + q.type).then(function (r) { return r.json(); });
  }

  function subtitlesPath(q, imdb, lang) {
    var p = '/subtitles/' + q.type + '/' + imdb;
    if (q.type === 'series' && q.season > 0) p += ':' + q.season + ':' + Math.max(1, q.episode);
    p += '.json';
    var query = [];
    if (lang) query.push('lang=' + lang);
    if (q.raw && !/^tt/i.test(q.raw)) query.push('title=' + encodeURIComponent(q.raw));
    return p + (query.length ? '?' + query.join('&') : '');
  }

  var warmTimer = null;
  function stopWarm() { if (warmTimer) { clearInterval(warmTimer); warmTimer = null; } }

  function renderWarm(job) {
    var out = $('warmOut');
    out.hidden = false;
    $('warmTitle').textContent = job.name ? (job.name + (job.year ? ' (' + job.year + ')' : '')) : '';
    $('warmStatus').textContent = 'තත්ත්වය · status: ' + job.status
      + (job.quality ? ' · ' + job.quality : '')
      + (job.progress !== undefined ? ' · ' + Math.round(job.progress * 100) + '%' : '')
      + (job.eta_sec ? ' · ~' + job.eta_sec + 's' : '');
    var links = $('warmLinks');
    clearList(links);
    if (job.si && job.si.url) linkItem(links, 'Sinhala .srt (' + (job.quality || job.status) + ')', job.si.url);
    if (job.en && job.en.url) linkItem(links, 'English source .srt', job.en.url);
    var bar = $('warmBar');
    if (typeof job.progress === 'number' && job.status === 'translating') {
      bar.hidden = false;
      $('warmFill').style.width = Math.max(4, Math.round(job.progress * 100)) + '%';
    } else {
      bar.hidden = true;
    }
  }

  $('btnWarm').addEventListener('click', function () {
    var q = resolveParams();
    if (!q.raw) { $('warmMsg').textContent = 'නමක් හෝ IMDb id එකක් ලියන්න · type a title or tt… id'; return; }
    stopWarm();
    $('warmMsg').textContent = 'සොයමින්… · resolving…';
    resolve(q).then(function (r) {
      if (!r || !r.imdb) { $('warmMsg').textContent = 'නොදන්නා නමක් · no Cinemeta match'; return null; }
      $('warmMsg').textContent = 'පෙර-පරිවර්තනය ඇරඹේ · pre-translating (si + ta)…';
      var path = subtitlesPath(q, r.imdb, 'si');
      var tick = function () {
        fetch(path, { headers: headers() }).then(function (x) { return x.json(); }).then(function (j) {
          if (!j || !j.status) { stopWarm(); $('warmMsg').textContent = 'දෝෂයක් · ' + JSON.stringify(j).slice(0, 120); return; }
          var job = j; job.name = r.name; job.year = r.year;
          renderWarm(job);
          if (j.status === 'done' || j.status === 'error' || j.status === 'needs-key' || j.status === 'not-found') {
            stopWarm();
            if (j.status === 'done') $('warmMsg').textContent = 'සම්පූර්ණයි · warm forever (< 50 ms for every user)';
            else $('warmMsg').textContent = j.error ? String(j.error).slice(0, 200) : j.status;
          }
        }).catch(function () { stopWarm(); $('warmMsg').textContent = 'නොකළ හැකි විය · request failed'; });
      };
      tick();
      warmTimer = setInterval(tick, 3000);
      // warm Tamil too (fire and forget)
      var taPath = subtitlesPath(q, r.imdb, 'ta');
      fetch(taPath, { headers: headers() }).catch(function () {});
      return r;
    }).catch(function () { $('warmMsg').textContent = 'සොයා ගැනීම අසාර්ථක විය · resolve failed'; });
  });

  $('btnList').addEventListener('click', function () {
    var q = resolveParams();
    if (!q.raw) { $('warmMsg').textContent = 'නමක් හෝ IMDb id එකක් ලියන්න · type a title or tt… id'; return; }
    stopWarm();
    $('warmMsg').textContent = 'ලැයිස්තුව · listing (the exact shape AnantPlay gets)…';
    resolve(q).then(function (r) {
      if (!r || !r.imdb) { $('warmMsg').textContent = 'නොදන්නා නමක් · no Cinemeta match'; return; }
      return fetch(subtitlesPath(q, r.imdb, null), { headers: headers() }).then(function (x) { return x.json(); }).then(function (j) {
        var out = $('warmOut');
        out.hidden = false;
        $('warmTitle').textContent = r.name + (r.year ? ' (' + r.year + ')' : '');
        $('warmStatus').textContent = (j.subtitles || []).length + ' entries · server ranking order';
        var links = $('warmLinks');
        clearList(links);
        (j.subtitles || []).forEach(function (e) {
          var li = el('li');
          var a = el('a', null, e.lang + ' · ' + (e.subtitleFileName || e.id));
          a.href = e.url;
          a.target = '_blank';
          a.rel = 'noopener';
          li.appendChild(a);
          links.appendChild(li);
        });
        $('warmBar').hidden = true;
        $('warmMsg').textContent = '';
      });
    }).catch(function () { $('warmMsg').textContent = 'නොකළ හැකි විය · request failed'; });
  });

  // ── Tab 3a: the Whisper audio-to-SRT studio ────────────────────────────────
  $('btnTranscribe').addEventListener('click', function () {
    var f = $('audioIn').files && $('audioIn').files[0];
    if (!f) { $('transcribeMsg').textContent = 'ඕඩියෝ ගොනුවක් තෝරන්න · pick an audio/video file first'; return; }
    var sizeMb = f.size / 1024 / 1024;
    if (sizeMb > 10) { $('transcribeMsg').textContent = 'ගොනුව 10 MB ට වැඩියි — කොටස් වලට කපන්න · over 10 MB, split the clip'; return; }
    var imdb = ($('wImdb').value || '').trim();
    if (imdb && !/^tt\d{4,10}$/.test(imdb)) { $('transcribeMsg').textContent = 'IMDb id වැරදියි · want tt1234567'; return; }
    var msg = $('transcribeMsg');
    msg.textContent = 'ශ්‍රව්‍යතාව ක්‍රියාත්මකයි · transcribing (Whisper)…';
    var fd = new FormData();
    fd.append('file', f);
    fd.append('langs', 'si,ta');
    if (imdb) fd.append('imdb', imdb);
    var name = ($('wName').value || '').trim();
    if (name) fd.append('name', name.slice(0, 100));
    var h = {};
    var gq = lsGet('si-bridge-groq-key');
    if (gq) h['X-Groq-Key'] = gq;
    fetch('/api/transcribe', { method: 'POST', headers: h, body: fd }).then(function (r) { return r.json(); }).then(function (j) {
      var links = $('transcribeLinks');
      clearList(links);
      if (!j.ok) { msg.textContent = 'දෝෂය: ' + String(j.error || 'unknown').slice(0, 220); return; }
      msg.textContent = 'සම්පූර්ණයි · ' + j.provider + ' · ' + j.cues + ' timed cues';
      linkItem(links, 'Transcript .srt (English, Whisper)', j.transcript.url);
      Object.keys(j.langs || {}).forEach(function (lang) {
        var rec = j.langs[lang];
        if (rec.url) linkItem(links, lang + ' .srt — ' + rec.status + (rec.imdbBound ? ' (bound to ' + j.imdb + ' — every AnantPlay user gets it)' : ''), rec.url);
        else if (rec.error) links.appendChild(el('li', null, lang + ': ' + String(rec.error).slice(0, 160)));
      });
    }).catch(function () { msg.textContent = 'ඉල්ලීම අසාර්ථක විය · request failed'; });
  });

  // ── Tab 3b: manual .srt/.zip publish + translate ───────────────────────────
  /** Strict client-side validation BEFORE any publish (parity with the
   *  worker's validator): the cue count must match and every timestamp line
   *  must survive the round-trip byte-for-byte. */
  function parseSrtLite(text) {
    var cues = [];
    var blocks = String(text).split(/\n\n+/);
    for (var i = 0; i < blocks.length; i++) {
      var lines = blocks[i].split('\n').filter(function (l) { return l.trim() !== ''; });
      if (lines.length < 2) continue;
      var at = /^\d+$/.test(lines[0].trim()) ? 1 : 0;
      if (!lines[at] || lines[at].indexOf('-->') < 0) continue;
      cues.push(lines[at]);
    }
    return cues;
  }

  function validateSrtRoundTrip(text) {
    var cues = parseSrtLite(text);
    if (cues.length < 1) return 'cue count changed (no cues found)';
    var again = parseSrtLite(cues.join('\n') + '\n');
    if (again.length !== cues.length) return 'cue count changed (' + cues.length + ' → ' + again.length + ')';
    for (var i = 0; i < cues.length; i++) {
      if (cues[i] !== again[i]) return 'timestamp changed at cue ' + (i + 1);
    }
    return null;
  }

  $('btnUpload').addEventListener('click', function () {
    var f = $('fileIn').files && $('fileIn').files[0];
    if (!f) { $('uploadMsg').textContent = 'ගොනුවක් තෝරන්න · pick a .srt/.vtt/.zip/.gz file'; return; }
    var msg = $('uploadMsg');
    if (/\.srt$|\.vtt$/i.test(f.name)) {
      f.text().then(function (text) {
        var err = validateSrtRoundTrip(text);
        if (err) { msg.textContent = 'ප්‍රතික්ෂේපයි · rejected — ' + err; return; }
        msg.textContent = 'පරිවර්තනය ක්‍රියාත්මකයි · translating (si + ta)…';
        return fetch('/api/subs-direct', {
          method: 'POST',
          headers: headers({ 'Content-Type': 'application/json' }),
          body: JSON.stringify({ srt: text, name: f.name.slice(0, 100), lang: 'si' }),
        }).then(function (r) { return r.json(); }).then(function (j) { renderPublish(j, msg); });
      }).catch(function () { msg.textContent = 'ගොනුව කියවිය නොහැක · cannot read file'; });
      return;
    }
    // zip/gz → the worker extracts + publishes
    msg.textContent = 'ප්‍රකාශය ක්‍රියාත්මකයි · publishing…';
    var fd = new FormData();
    fd.append('file', f);
    fetch('/api/publish-srt', { method: 'POST', body: fd }).then(function (r) { return r.json(); }).then(function (j) {
      var links = $('uploadLinks');
      clearList(links);
      if (!j.ok) { msg.textContent = 'දෝෂය: ' + String(j.error || '').slice(0, 180); return; }
      msg.textContent = 'ප්‍රකාශය විය · published (' + j.cues + ' cues)';
      linkItem(links, 'Published .srt', j.url);
    }).catch(function () { msg.textContent = 'ඉල්ලීම අසාර්ථක විය · request failed'; });
  });

  function renderPublish(j, msg) {
    var links = $('uploadLinks');
    clearList(links);
    if (!j || !j.ok) { msg.textContent = 'දෝෂය: ' + String((j && j.error) || 'translation failed').slice(0, 200); return; }
    msg.textContent = 'පරිවර්තනය ඇරඹුණි · status: ' + j.status;
    if (j.si && j.si.url) linkItem(links, 'Sinhala .srt', j.si.url);
    if (j.en && j.en.url) linkItem(links, 'English source .srt', j.en.url);
  }

  // ── Tab 3c: the optional keys card ─────────────────────────────────────────
  function loadKeys() {
    $('optGeminiKey').value = lsGet('si-bridge-gemini-key');
    $('optSubdlKey').value = lsGet('si-bridge-subdl-key');
    $('optSubsourceKey').value = lsGet('si-bridge-subsource-key');
    $('optGroqKey').value = lsGet('si-bridge-groq-key');
    $('optModel').value = lsGet('si-bridge-model');
  }
  loadKeys();
  $('btnSaveKeys').addEventListener('click', function () {
    lsSet('si-bridge-gemini-key', $('optGeminiKey').value.trim());
    lsSet('si-bridge-subdl-key', $('optSubdlKey').value.trim());
    lsSet('si-bridge-subsource-key', $('optSubsourceKey').value.trim());
    lsSet('si-bridge-groq-key', $('optGroqKey').value.trim());
    lsSet('si-bridge-model', $('optModel').value.trim());
    $('keysMsg').textContent = 'සුරැකිණි · saved (this browser only, sent as headers)';
    loadStatus();
  });

  // ── Tab 4: Troubleshoot & Report (the 1-tap diagnostic log) ────────────────
  // Everything renders from /api/diag JSON via textContent only. The copied
  // report is built ONLY from that scrubbed JSON + the user's own inputs +
  // the public setup URLs — localStorage keys are NEVER read here.
  var lastDiag = null;

  function agoOf(iso) {
    var ms = Date.now() - Date.parse(iso || '');
    if (!isFinite(ms) || ms < 0) return '';
    if (ms < 60000) return Math.round(ms / 1000) + 's ago';
    if (ms < 3600000) return Math.round(ms / 60000) + 'm ago';
    return Math.round(ms / 3600000) + 'h ago';
  }

  function renderDiag(j) {
    var st = $('diagStatus');
    clearList(st);
    kvRow(st, 'Bridge version', 'v' + j.version + ' · ' + (j.generatedAt || ''), true);
    kvRow(st, 'Storage', j.runtime && j.runtime.kvBound ? 'Cloudflare KV bound ✓ (24 h TTL · corrections overwrite)' : 'cache+memory — bind SUBS_KV!', !!(j.runtime && j.runtime.kvBound));
    kvRow(st, 'Workers AI [ai] binding', j.runtime && j.runtime.aiBound ? 'bound ✓' : 'not bound (optional)', !!(j.runtime && j.runtime.aiBound));
    kvRow(st, 'Sinhala chain', ((j.translation && j.translation.chainSi) || []).join(' → ') || 'none configured');
    kvRow(st, 'Tamil chain', ((j.translation && j.translation.chainTa) || []).join(' → ') || 'none configured');
    kvRow(st, 'Whisper', 'Groq: ' + (j.whisper && j.whisper.groq ? '✓' : '—') + ' · Workers AI: ' + (j.whisper && j.whisper.workers_ai ? '✓' : '—'));

    var pl = $('diagProviders');
    clearList(pl);
    var provs = (j.translation && j.translation.providers) || {};
    Object.keys(provs).forEach(function (id) {
      var p = provs[id];
      var br = p.breaker || {};
      var txt = id + ' — ' + (p.configured ? 'configured ✓' : 'not configured')
        + ' · breaker: ' + (br.state === 'tripped' ? 'TRIPPED (' + br.cooldownSec + 's cooldown)' : 'ok');
      var li = el('li', null, txt);
      if (br.state === 'tripped') li.classList.add('bad');
      pl.appendChild(li);
    });

    var sl = $('diagSources');
    clearList(sl);
    (j.sources || []).forEach(function (s) {
      var seen = s.lastSeen;
      var txt = s.id + ' (' + s.label + ')' + (s.keyNeeded ? ' · your key' : '')
        + ' — ' + (seen
          ? seen.status + (seen.code ? ' ' + seen.code : '') + ' · ' + agoOf(seen.t) + (seen.detail ? ' · ' + seen.detail : '')
          : 'no events yet');
      var li = el('li', null, txt);
      if (seen && seen.status === 'error') li.classList.add('bad');
      if (seen && seen.status === 'ok') li.classList.add('ok');
      sl.appendChild(li);
    });

    var ev = $('diagEvents');
    clearList(ev);
    var events = j.events || [];
    if (!events.length) ev.appendChild(el('li', null, 'no events recorded yet — run a diagnostic or play a movie'));
    events.forEach(function (e) {
      var li = el('li', null, (e.t || '') + ' · ' + e.kind + ':' + e.id + ' · ' + e.status
        + (e.code ? ' ' + e.code : '') + (e.ms ? ' · ' + e.ms + 'ms' : '') + (e.detail ? ' · ' + e.detail : ''));
      if (e.status === 'error' || e.status === 'tripped') li.classList.add('bad');
      ev.appendChild(li);
    });

    var out = $('diagProbeOut');
    if (j.probe) {
      out.hidden = false;
      var r = j.probe.resolved;
      $('diagProbeTitle').textContent = r
        ? 'Probe: ' + (r.title || j.probe.input) + ' (' + r.imdb + (r.type === 'series' ? ' · series' : ' · movie') + ')'
        : 'Probe: ' + j.probe.input + ' — ' + (j.probe.note || 'no match');
      var list = $('diagProbeList');
      clearList(list);
      (j.probe.legs || []).forEach(function (leg) {
        var txt = leg.id + ' — ' + leg.status
          + (leg.httpStatus ? ' · HTTP ' + leg.httpStatus : '')
          + (leg.ms ? ' · ' + leg.ms + ' ms' : '')
          + (leg.hits ? ' · ' + leg.hits + ' hits' : '')
          + (leg.reason ? ' · ' + leg.reason : '')
          + (leg.error ? ' · ' + leg.error : '');
        var li = el('li', null, txt);
        if (leg.status === 'error') li.classList.add('bad');
        if (leg.status === 'ok') li.classList.add('ok');
        list.appendChild(li);
      });
      var b = j.probe.anantPlayBudget || {};
      $('diagProbeBudget').textContent = 'AnantPlay ~' + (b.retryBudgetSec || 35) + 's retry budget: '
        + (b.satisfied ? 'SATISFIED ✓' : 'EXCEEDED ✗') + ' · probe took ' + j.probe.elapsedMs + ' ms';
    } else {
      out.hidden = true;
    }
  }

  function loadDiag(probeInput) {
    var q = probeInput ? '?probe=' + encodeURIComponent(probeInput) : '';
    $('diagMsg').textContent = 'කියවමින්… · loading /api/diag…';
    return fetch('/api/diag' + q).then(function (r) { return r.json(); }).then(function (j) {
      if (!j || !j.ok) { $('diagMsg').textContent = 'දෝෂය · diag unavailable'; return null; }
      lastDiag = j;
      renderDiag(j);
      $('diagMsg').textContent = 'යාවත්කාලීනයි · updated ' + (j.generatedAt || '');
      $('reportOut').value = buildReport(j);
      return j;
    }).catch(function () {
      $('diagMsg').textContent = '/api/diag ලබා ගැනීමට නොහැකි විය — is the worker deployed?';
      return null;
    });
  }

  /** The crisp, privacy-scrubbed Markdown report — ready to paste into an
   *  Official AnantPlay GitHub issue. Built ONLY from the scrubbed /api/diag
   *  JSON + the user's own two inputs + the public setup URLs. */
  function buildReport(j) {
    var L = [];
    L.push('# AnantPlay Sinhala/Tamil Bridge — Troubleshooting Report');
    L.push('');
    L.push('- Generated: ' + (j.generatedAt || new Date().toISOString()));
    L.push('- Bridge: v' + j.version + ' · ' + location.origin);
    L.push('- Storage: ' + (j.runtime && j.runtime.kvBound ? 'Cloudflare KV bound ✓ (24 h TTL · corrections overwrite)' : 'cache+memory ⚠ (SUBS_KV NOT bound — bind it)'));
    L.push('- Workers AI [ai] binding: ' + (j.runtime && j.runtime.aiBound ? 'yes' : 'no'));
    L.push('- Sinhala chain: ' + (((j.translation && j.translation.chainSi) || []).join(' → ') || 'none configured'));
    L.push('- Tamil chain: ' + (((j.translation && j.translation.chainTa) || []).join(' → ') || 'none configured'));
    L.push('- Whisper: Groq ' + (j.whisper && j.whisper.groq ? '✓' : '—') + ' · Workers AI ' + (j.whisper && j.whisper.workers_ai ? '✓' : '—'));
    L.push('');
    L.push('## Translation providers (circuit breakers)');
    var provs = (j.translation && j.translation.providers) || {};
    Object.keys(provs).forEach(function (id) {
      var p = provs[id]; var br = p.breaker || {};
      L.push('- ' + id + ': ' + (p.configured ? 'configured ✓' : 'not configured')
        + ' · breaker ' + (br.state === 'tripped' ? 'TRIPPED (' + br.cooldownSec + 's cooldown left)' : 'ok'));
    });
    L.push('');
    L.push('## Source probe' + (j.probe ? ' — input: "' + j.probe.input + '"' : ' (not run — enter a title/IMDb id and tap Run diagnostic)'));
    if (j.probe) {
      if (j.probe.resolved) {
        var r = j.probe.resolved;
        L.push('Resolved: ' + (r.title || '?') + ' (' + r.imdb + ', ' + r.type + (r.season ? ', S' + r.season + 'E' + r.episode : '') + ')');
      } else if (j.probe.note) {
        L.push(j.probe.note);
      }
      if ((j.probe.legs || []).length) {
        L.push('');
        L.push('| Source | Status | HTTP | Latency | Hits |');
        L.push('|---|---|---|---|---|');
        j.probe.legs.forEach(function (leg) {
          L.push('| ' + leg.id + ' | ' + leg.status + (leg.reason ? ' (' + leg.reason + ')' : '') + (leg.error ? ' (' + leg.error + ')' : '')
            + ' | ' + (leg.httpStatus || '—') + ' | ' + (leg.ms || 0) + ' ms | ' + (leg.hits || 0) + ' |');
        });
      }
      var b = j.probe.anantPlayBudget || {};
      L.push('');
      L.push('AnantPlay ~' + (b.retryBudgetSec || 35) + ' s HTTP-202 retry budget: ' + (b.satisfied ? 'SATISFIED ✓' : 'EXCEEDED ✗') + ' (probe ' + j.probe.elapsedMs + ' ms)');
    }
    L.push('');
    L.push('## Recent bridge events (bounded ring, last ' + ((j.limits && j.limits.ringCap) || 25) + ', privacy-scrubbed)');
    var events = j.events || [];
    if (!events.length) L.push('- none recorded yet');
    events.forEach(function (e) {
      L.push('- ' + (e.t || '') + ' · ' + e.kind + ':' + e.id + ' · ' + e.status + (e.code ? ' ' + e.code : '') + (e.ms ? ' · ' + e.ms + 'ms' : '') + (e.detail ? ' · ' + e.detail : ''));
    });
    L.push('');
    L.push('## Official AnantPlay setup checklist');
    L.push('- [ ] AnantPlay v2.27.1+ installed (Settings → About)');
    L.push('- [ ] Settings → Player → Subtitle addon = ' + location.origin + '/manifest.json');
    L.push('- [ ] Settings → Subtitles → Auto subtitles = Sinhala (සිංහල) or Tamil (தமிழ்)');
    L.push('- [ ] Sri Lanka TV: Settings → Sources → Add index by link = ' + SL_INDEX_URL);
    L.push('- [ ] Or the combined index (bridge + TV): ' + location.origin + '/index.json');
    L.push('- [ ] ' + location.origin + '/health opens in a browser and shows "ok"');
    var userError = ($('diagError').value || '').trim();
    if (userError) {
      L.push('');
      L.push('## Error shown by Official AnantPlay (user-entered)');
      userError.split('\n').forEach(function (ln) { L.push('> ' + ln); });
    }
    // v5.1: the live auto-translate E2E result, when it was run
    if (lastE2E) {
      L.push('');
      L.push('## Live auto-translate E2E test (Tab 4, 1-tap)');
      if (lastE2E.ok) {
        L.push('- Input: ' + lastE2E.input + ' → ' + lastE2E.imdb + (lastE2E.fresh ? ' (forced fresh)' : ''));
        L.push('- **PASS ✓ — Sinhala ready in ' + lastE2E.seconds + ' s (' + lastE2E.cues + ' cues, source: ' + lastE2E.source + ')**');
        L.push('- First cues:');
        (lastE2E.firstCues || []).forEach(function (c) { L.push('  - `' + c.ts + '` ' + c.text); });
      } else {
        L.push('- Input: ' + lastE2E.input + (lastE2E.imdb ? ' → ' + lastE2E.imdb : '') + (lastE2E.fresh ? ' (forced fresh)' : ''));
        L.push('- **FAIL ✗ — ' + lastE2E.error + '**');
      }
    }
    L.push('');
    L.push('---');
    L.push('Privacy: no API keys, tokens or IP addresses are included in this report.');
    L.push('Share with Official AnantPlay: https://github.com/AnantPlay/android/issues');
    return L.join('\n');
  }

  $('btnDiagRefresh').addEventListener('click', function () { loadDiag(null); });

  // ── v5.1: the 1-Tap LIVE Auto-Translate End-to-End test (Tab 4) ─────────────
  // The REAL production flow on the live worker: resolve → listing → the sin
  // auto-translated /sub/<v5 token>.srt → poll every 3 s inside Official
  // AnantPlay's exact 35 s HTTP-202 retry budget → on 200 render the first 5
  // REAL translated Sinhala cues. textContent ONLY — no HTML injection sinks anywhere.
  var lastE2E = null; // embedded into buildReport() by the Copy button

  function e2ePickSinAuto(j) {
    var subs = (j && j.subtitles) || [];
    for (var i = 0; i < subs.length; i++) {
      var s = subs[i];
      if (s && s.lang === 'sin' && /auto-translated/i.test(String(s.subtitleFileName || '')) && s.url) return s;
    }
    for (var k = 0; k < subs.length; k++) {
      if (subs[k] && subs[k].lang === 'sin' && subs[k].url) return subs[k];
    }
    return null;
  }

  function e2eCuesOf(srtText) {
    var cues = [];
    var blocks = String(srtText || '').replace(/\r\n/g, '\n').split(/\n\n+/);
    for (var i = 0; i < blocks.length && cues.length < 5; i++) {
      var lines = blocks[i].split('\n').filter(function (l) { return l.trim() !== ''; });
      var at = lines.findIndex(function (l) { return l.indexOf('-->') >= 0; });
      if (at < 0) continue;
      cues.push({ ts: lines[at].trim(), text: lines.slice(at + 1).join(' ') });
    }
    return cues;
  }

  function e2eCountCues(srtText) {
    var n = 0;
    String(srtText || '').split(/\n\n+/).forEach(function (b) {
      if (b.indexOf('-->') >= 0) n++;
    });
    return n;
  }

  function testLiveAutoTranslate() {
    var raw = ($('e2eQuery').value || '').trim();
    var fresh = !!($('e2eFresh').checked);
    var out = $('e2eOut'), title = $('e2eTitle'), status = $('e2eStatus'), list = $('e2eCues'), msg = $('e2eMsg');
    out.hidden = false;
    title.textContent = '';
    status.textContent = '';
    clearList(list);
    msg.textContent = '';
    lastE2E = null;
    var t0 = Date.now();
    var elapsed = function () { return ((Date.now() - t0) / 1000).toFixed(1); };

    // 1. resolve the input (tt id passes through; anything else via /api/resolve)
    var resolveP = /^tt\d{4,10}$/.test(raw)
      ? Promise.resolve({ imdb: raw, name: raw })
      : fetch('/api/resolve?title=' + encodeURIComponent(raw)).then(function (r) { return r.json(); });
    var imdb = null;
    resolveP.then(function (rj) {
      if (!rj || !rj.ok || !/^tt\d{4,10}$/.test(rj.imdb || '')) {
        throw new Error('cannot resolve "' + raw + '" — type a movie title or tt… id');
      }
      imdb = rj.imdb;
      // 2. the listing (the pure path AnantPlay itself calls)
      status.textContent = '1/3 ලැයිස්තුව ලබා ගනිමින්… · fetching /subtitles/movie/' + imdb + '.json …';
      return fetch('/subtitles/movie/' + imdb + '.json').then(function (r) { return r.json(); });
    }).then(function (j) {
      // 3. pick the Sinhala auto-translated entry
      var auto = e2ePickSinAuto(j);
      if (!auto) throw new Error('no Sinhala entry in the listing (job state: ' + ((j && j.subtitles && j.subtitles.length) || 0) + ' entries) — the title may be a provable no-source, retry with Force fresh');
      title.textContent = 'E2E: ' + (raw || imdb) + ' → ' + auto.subtitleFileName;
      status.textContent = '2/3 ස්වයංක්‍රීය පරිවර්තනය අරඹමින්… · polling ' + (fresh ? 'FRESH ' : '') + 'every 3 s (AnantPlay 35 s budget)…';
      var url = auto.url + (fresh ? '?fresh=1' : '');
      // 4. poll ≤ 35 s (the exact AnantPlay +10s/+25s retry contract)
      var attempts = 12; // 12 × 3 s = 36 s — the budget edge
      var poll = function () {
        return fetch(url).then(function (r) {
          if (r.status === 200) {
            return r.text().then(function (text) {
              var secs = elapsed();
              var cues = e2eCuesOf(text);
              var n = e2eCountCues(text);
              var src = r.headers.get('X-Sub-Source') || 'auto-translated';
              if (!n || !cues.length) throw new Error('HTTP 200 but the body is not a .srt (' + n + ' cues)');
              status.textContent = 'PASS ✓ — Sinhala ready in ' + secs + 's (' + n + ' cues, source: ' + src + ')';
              clearList(list);
              cues.forEach(function (c) {
                list.appendChild(el('li', null, c.ts + '  ·  ' + c.text));
              });
              msg.textContent = '3/3 · the first 5 real translated Sinhala cues are shown above — textContent only.';
              lastE2E = { input: raw || imdb, imdb: imdb, ok: true, seconds: secs, cues: n, source: src, fresh: fresh, firstCues: cues };
              if (lastDiag) $('reportOut').value = buildReport(lastDiag);
            });
          }
          if (r.status === 202) {
            status.textContent = '202 translating · ' + elapsed() + 's elapsed · Retry-After ' + (r.headers.get('Retry-After') || '8') + 's (the exact AnantPlay contract)';
            if (--attempts <= 0) {
              throw new Error('still HTTP 202 after 35 s — the translation did not land inside AnantPlay\'s retry budget (check /api/diag → providers)');
            }
            return new Promise(function (res) { setTimeout(res, 3000); }).then(poll);
          }
          // an honest v5.1 error: the real code + message from the JSON body
          return r.text().then(function (text) {
            var ej = null; try { ej = JSON.parse(text); } catch (e) { /* plain text */ }
            var code = (ej && ej.errorCode) || ('HTTP ' + r.status);
            var emsg = (ej && ej.error) || String(text).slice(0, 160);
            throw new Error('FAIL ✗ — ' + code + ': ' + emsg);
          });
        });
      };
      return poll();
    }).catch(function (e) {
      var m = String((e && e.message) || e);
      status.textContent = 'FAIL ✗ — ' + m;
      lastE2E = { input: raw || imdb || '?', imdb: imdb || null, ok: false, error: m, fresh: fresh };
      if (lastDiag) $('reportOut').value = buildReport(lastDiag);
    });
  }

  $('btnE2EAutoTranslate').addEventListener('click', function () {
    if (!$('e2eQuery').value.trim()) $('e2eQuery').value = 'tt0133093'; // The Matrix default
    testLiveAutoTranslate();
  });

  $('btnDiagRun').addEventListener('click', function () {
    var q = ($('diagQuery').value || '').trim();
    if (!q) { $('diagProbeMsg').textContent = 'නමක් / IMDb id එකක් / නාලිකාවක් ලියන්න · type a title, tt… id or channel name'; return; }
    $('diagProbeMsg').textContent = 'පරීක්ෂා කරමින්… · probing every source (dry, nothing published)…';
    loadDiag(q).then(function (j) {
      $('diagProbeMsg').textContent = j ? 'සම්පූර්ණයි · diagnostic complete — the report below is ready to copy' : 'දෝෂයක් · diagnostic failed';
    });
  });

  $('btnCopyReport').addEventListener('click', function () {
    var finish = function (j) {
      var text = buildReport(j);
      $('reportOut').value = text;
      var done = function () { $('reportMsg').textContent = 'වාර්තාව පිටපත් විය · report copied ✓ — paste it into the AnantPlay GitHub issue'; };
      if (navigator.clipboard && navigator.clipboard.writeText) {
        navigator.clipboard.writeText(text).then(done, function () {
          $('reportMsg').textContent = 'පිටපත් කළ නොහැක — පහත පෙළ තෝරා පිටපත් කරන්න · select the text below and copy manually';
        });
      } else {
        $('reportMsg').textContent = 'පහත පෙළ තෝරා පිටපත් කරන්න · select the text below and copy manually';
      }
    };
    if (lastDiag) finish(lastDiag);
    else loadDiag(null).then(function (j) { if (j) finish(j); });
  });

  // ── v5.2: the per-title troubleshoot log (GET /api/troubleshoot) ──────────
  var lastTroubleMd = '';
  function tsQuery() {
    var imdb = ($('tsImdb').value || '').trim();
    var type = $('tsType').value === 'series' ? 'series' : 'movie';
    var s = parseInt($('tsSeason').value, 10) || 0;
    var e = parseInt($('tsEpisode').value, 10) || 0;
    var qs = '?imdb=' + encodeURIComponent(imdb) + '&type=' + type + (s ? '&season=' + s : '') + (e ? '&episode=' + e : '');
    return { imdb: imdb, qs: qs };
  }
  function fetchTroubleMarkdown() {
    var q = tsQuery();
    if (!q.imdb) { $('tsMsg').textContent = 'IMDb id එකක් ලියන්න (Tab 2 හි Resolve එකෙන්) · enter an IMDb id (resolve a title in Tab 2 first)'; return Promise.resolve(null); }
    $('tsMsg').textContent = 'ලොගය සාදමින්… · building the per-title log…';
    return fetch('/api/troubleshoot' + q.qs + '&format=md', { headers: { 'Accept': 'text/markdown' } })
      .then(function (r) { if (!r.ok) throw new Error('HTTP ' + r.status); return r.text(); })
      .then(function (md) {
        lastTroubleMd = md;
        $('tsOut').value = md;
        $('tsMsg').textContent = 'සම්පූර්ණයි · log ready — copy or download it below';
        var m = /\*\*SUSPECTED LAYER: (.+?)\*\*/.exec(md);
        var v = $('tsVerdict');
        if (m) { v.hidden = false; v.textContent = 'Suspected layer: ' + m[1] + ' — see the log below for evidence and next steps'; }
        else { v.hidden = true; }
        return md;
      })
      .catch(function (e) {
        $('tsMsg').textContent = 'ලොගය ගැනීම අසාර්ථකයි · failed: ' + e.message;
        return null;
      });
  }
  $('btnTroubleshoot').addEventListener('click', function () { fetchTroubleMarkdown(); });
  $('btnTsCopy').addEventListener('click', function () {
    if (!lastTroubleMd) { fetchTroubleMarkdown(); return; }
    if (navigator.clipboard && navigator.clipboard.writeText) {
      navigator.clipboard.writeText(lastTroubleMd).then(function () {
        $('tsMsg').textContent = 'පිටපත් විය · Markdown copied ✓ — share it with the AnantPlay developer or Arena';
      }, function () { $('tsMsg').textContent = 'පිටපත් කළ නොහැක — පහළ පෙළ තෝරා ගන්න · select the text below and copy manually'; });
    } else {
      $('tsMsg').textContent = 'පහළ පෙළ තෝරා ගන්න · select the text below and copy manually';
    }
  });
  $('btnTsDownload').addEventListener('click', function () {
    if (!lastTroubleMd) { $('tsMsg').textContent = 'පළමුව ලොගය ගන්න · get the log first'; return; }
    var q = tsQuery();
    var blob = new Blob([lastTroubleMd], { type: 'text/markdown' });
    var a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = 'troubleshoot-' + (q.imdb || 'log') + '.md';
    a.click();
    URL.revokeObjectURL(a.href);
  });
  $('btnTsDownloadJson').addEventListener('click', function () {
    var q = tsQuery();
    if (!q.imdb) { $('tsMsg').textContent = 'IMDb id එකක් ලියන්න · enter an IMDb id first'; return; }
    fetch('/api/troubleshoot' + q.qs)
      .then(function (r) { return r.json(); })
      .then(function (j) {
        var blob = new Blob([JSON.stringify(j, null, 2)], { type: 'application/json' });
        var a = document.createElement('a');
        a.href = URL.createObjectURL(blob);
        a.download = 'troubleshoot-' + (q.imdb || 'log') + '.json';
        a.click();
        URL.revokeObjectURL(a.href);
      })
      .catch(function (e) { $('tsMsg').textContent = 'JSON බාගැනීම අසාර්ථකයි · failed: ' + e.message; });
  });

  // first paint of Tab 4 happens lazily on first open (zero cost until asked)
  var diagLoaded = false;
  $('tabDiag').addEventListener('click', function () {
    if (!diagLoaded) { diagLoaded = true; loadDiag(null); }
  });
})();
