#!/usr/bin/env python3
"""AnantPlay Sinhala Subtitle Bridge — local LAN / Termux server (zero cloud).

Pure Python 3 STANDARD LIBRARY ONLY (runs on Termux/Windows/Linux with just python3).
Serves the EXACT same endpoints as the Cloudflare Worker:

    GET  /                     → bridge UI index.html
    GET  /style.css, /app.js   → UI assets
    GET  /index.json           → dynamic catalog (this host's origin)
    GET  /sites.json           → dynamic sites catalog (rows.more, index:true)
    GET  /deeplinks.json       → host-keyed deeplink templates
    POST /api/publish-srt      → store a clean UTF-8 .srt (JSON {text} or {b64} or
                                 multipart file upload) → {"url": ".../sub/<token>.srt"}
    GET  /sub/<token>.srt      → REAL HTTP 200, application/x-subrip; charset=utf-8
                                 (this is the BUG #1 fix — ExoPlayer fetches a real file)
    GET  /api/search           → OpenSubtitles legacy REST (+ SubDL with X-SubDL-Key)
    POST /api/fetch-sub        → download .gz/.zip upstream, extract best .srt/.vtt,
                                 normalize, publish → real .srt URL
    GET  /health, /api/status  → liveness + provider/source booleans (Worker parity)
    GET  /api/diag             → the 1-tap Troubleshoot & Report diagnostic log
                                 (bounded 25-event ring, ?probe=tt… dry source check,
                                  zero keys/tokens/IPs — Worker parity)
    GET  /gemini-test          → health probe (used by the e2e test)

Security (parity with worker/src/index.js):
    * /api/fetch-sub only downloads from an allowlisted subtitle provider over http(s),
      re-validating every redirect hop. Loopback/RFC1918/CGNAT/link-local/.local hosts,
      IP literals, credentials in the URL and odd ports are rejected (SSRF guard).
    * Upstream bodies and every gunzip/unzip result are capped (5 MB) → zip-bomb safe.
    * /api/publish-srt caps the request body and the decoded subtitle (2 MB).
    * Uploaded archives: `..` traversal rejected, __MACOSX/ ignored, nested folders OK.

Storage: ./subs/ directory, SHA-256 deduplicated (token = first 16 hex), 24h TTL swept
lazily on each request. AnantPlay has android:usesCleartextTraffic="true"
(AndroidManifest.xml:19), so http://<LAN-IP>:8765 works from the app.

Run:  python3 local-server/server.py            (0.0.0.0:8765)
      python3 local-server/server.py --port 8765 --host 0.0.0.0
"""
import argparse
import base64
import binascii
import gzip
import hashlib
import io
import json
import os
import re
import sys
import threading
import time
import urllib.error
import urllib.parse
import urllib.request
import uuid
import zipfile
from collections import deque
from datetime import datetime, timezone
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent          # repo root
PUBLIC = ROOT / "bridge-ui" / "public"
STORE = ROOT / "local-server" / "subs"

# Single source of truth for the version this local server reports. It MUST
# equal worker/src/pipeline.js PIPELINE_VERSION and package.json "version" —
# tests/version.test.js enforces all three agree, so a partial bump fails a
# gate instead of shipping a server that reports a stale version.
PIPELINE_VERSION = "5.3.1"
TTL = 24 * 3600
UA_OS = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36" # v5.3.1 FIX (live-proven 2026-12-11): browser UA required on dl.opensubtitles.org (TemporaryUserAgent -> cf-mitigated 403)
UA_GENERIC = "Mozilla/5.0 (X11; Linux x86_64) AnantPlaySiBridge/2.1 (local)"

MAX_UPSTREAM = 5 * 1024 * 1024          # 5 MiB compressed download cap
MAX_UNCOMPRESSED = 5 * 1024 * 1024      # 5 MiB gunzip/unzip cap (zip-bomb guard)
MAX_PUBLISH = 2 * 1024 * 1024           # 2 MiB finished .srt cap
MAX_BODY = MAX_PUBLISH * 2              # raw HTTP body cap (JSON/b64 envelope)
MAX_REDIRECTS = 3
TIMEOUT = 15
# v5.2 parity: the per-SOURCE search timeout the Worker uses (lib.js
# SOURCE_TIMEOUT_MS = 2500) — a slow Lankan site must never stall a listing.
SOURCE_TIMEOUT = 2.5

# Subtitle providers /api/fetch-sub may download from. Subdomains match too.
# v5 parity with worker/src/lib.js DEFAULT_ALLOWED_HOSTS (the unified fleet).
DEFAULT_ALLOWED_HOSTS = (
    "opensubtitles.org", "opensubtitles.com", "strem.io", "subdl.com", "subdl.org",
    "piratelk.com", "zoom.lk", "baiscope.lk", "subz.lk", "thesubtitledb.org", "subsource.net",
)
ALLOWED_HOSTS = list(DEFAULT_ALLOWED_HOSTS)
for _extra in (os.environ.get("SI_BRIDGE_ALLOWED_HOSTS") or "").split(","):
    _extra = _extra.strip().lower()
    if _extra and _extra not in ALLOWED_HOSTS:
        ALLOWED_HOSTS.append(_extra)

TOKEN_RE = re.compile(r"[0-9a-f]{16}")
HOST_HEADER_RE = re.compile(r"^(?:[A-Za-z0-9.\-]+|\[[0-9A-Fa-f:.]+\])(?::\d{1,5})?$")

# v5: the audio envelope cap for /api/transcribe (a 10 MB audio + envelope slack)
MAX_TRANSCRIBE_BODY = 14 * 1024 * 1024

PRIVATE_SUFFIXES = (".localhost", ".local", ".internal", ".home.arpa", ".intranet", ".lan")


# ─────────────────────────── subtitle processing ───────────────────────────
def to_clean_srt(text: str):
    """BOM-strip, newline-normalize, validate; returns (text, was_vtt) or raises."""
    if not isinstance(text, str):
        raise ValueError("subtitle must be text")
    if text.startswith("\ufeff"):
        text = text[1:]
    stripped = text.lstrip()
    was_vtt = stripped.startswith("WEBVTT")
    text = text.replace("\r\n", "\n").replace("\r", "\n")
    text = re.sub(r"\n{3,}", "\n\n", text).rstrip() + "\n"
    if not was_vtt and "-->" not in text:
        raise ValueError("not a subtitle file (no '-->' cues)")
    if len(text.encode("utf-8")) > MAX_PUBLISH:
        raise ValueError("subtitle too large (2 MB max)")
    return text, was_vtt


def parse_srt_cues(text: str):
    cues = []
    for block in re.split(r"\n\n+", text.strip()):
        lines = [l for l in block.split("\n") if l.strip()]
        if len(lines) < 2:
            continue
        i = 1 if re.fullmatch(r"\d+", lines[0].strip()) else 0
        if i >= len(lines) or "-->" not in lines[i]:
            continue
        cues.append({"idx": len(cues), "ts": lines[i], "lines": lines[i + 1:]})
    return cues


def is_gzip(b: bytes) -> bool:
    return len(b) > 1 and b[0] == 0x1F and b[1] == 0x8B


def is_zip(b: bytes) -> bool:
    return len(b) > 3 and b[0:4] == b"PK\x03\x04"


def _candidate_ok(name: str) -> bool:
    n = name.lower()
    if not n:
        return False
    if n.startswith("__macosx/") or n.startswith("__macosx\\"):
        return False
    # reject absolute paths and Windows drive letters as well as `..` traversal
    if n.startswith("/") or n.startswith("\\") or re.match(r"^[a-z]:[\\/]", n):
        return False
    if ".." in n.replace("\\", "/").split("/"):
        return False
    return n.endswith(".srt") or n.endswith(".vtt")


def _rank(name: str) -> int:
    n = name.lower()
    score = 100 if n.endswith(".srt") else (40 if n.endswith(".vtt") else 0)
    score -= 5 * len(n.split("/"))
    if re.search(r"සිංහල|sinhala|(^|[-._])si\b|[-.]si[._-]|\.si\.", n):
        score += 30
    if len(n) < 40:
        score += 10
    return score


def pick_best_entry(names, infos=None):
    subs = [n for n in names if _candidate_ok(n)]
    if infos is not None:
        # zip-bomb guard: never pick an entry whose declared size blows the cap
        subs = [n for n in subs if infos.get(n, 0) <= MAX_UNCOMPRESSED]
    if not subs:
        return None
    return max(subs, key=_rank)


def extract_best_zip(raw: bytes):
    """Return (bytes, name) of the best .srt/.vtt entry; None if nothing valid."""
    with zipfile.ZipFile(io.BytesIO(raw)) as z:
        infos = {i.filename: i.file_size for i in z.infolist()}
        best = pick_best_entry(z.namelist(), infos)
        if best is None:
            return None
        if infos.get(best, 0) > MAX_UNCOMPRESSED:
            raise ValueError("zip entry too large (zip-bomb guard)")
        with z.open(best) as fh:
            data = fh.read(MAX_UNCOMPRESSED + 1)
        if len(data) > MAX_UNCOMPRESSED:
            raise ValueError("zip entry too large (zip-bomb guard)")
        return data, best


def decompress_any(raw: bytes):
    """gunzip or unzip; returns (bytes, entry_name) — entry_name empty when not a zip."""
    if is_gzip(raw):
        with gzip.GzipFile(fileobj=io.BytesIO(raw)) as gz:
            data = gz.read(MAX_UNCOMPRESSED + 1)
        if len(data) > MAX_UNCOMPRESSED:
            raise ValueError("decompressed content too large")
        return data, ""
    if is_zip(raw):
        got = extract_best_zip(raw)
        if got is None:
            raise ValueError("no subtitle entry inside zip")
        return got
    if len(raw) > MAX_UNCOMPRESSED:
        raise ValueError("subtitle file too large")
    return raw, ""


# ─────────────────────────── SSRF guard (parity with the Worker) ───────────
def is_private_host(hostname: str) -> bool:
    h = (hostname or "").lower().rstrip(".")
    if h.startswith("[") and h.endswith("]"):
        h = h[1:-1]
    if not h:
        return True
    if h in ("localhost", "localhost.localdomain"):
        return True
    if h.endswith(PRIVATE_SUFFIXES):
        return True
    if ":" in h:
        return True  # no raw IPv6 literals upstream
    m = re.fullmatch(r"(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})", h)
    if not m:
        return False
    a, b = int(m.group(1)), int(m.group(2))
    if a in (0, 10, 127):
        return True
    if a == 169 and b == 254:
        return True
    if a == 172 and 16 <= b <= 31:
        return True
    if a == 192 and b == 168:
        return True
    if a == 100 and 64 <= b <= 127:
        return True
    if a == 198 and b in (18, 19):
        return True
    if a >= 224:
        return True
    return False


def host_allowed(hostname: str) -> bool:
    h = (hostname or "").lower().rstrip(".")
    if h.startswith("www."):
        h = h[4:]
    if not h:
        return False
    for allowed in ALLOWED_HOSTS:
        a = allowed.lower().strip()
        if a.startswith("www."):
            a = a[4:]
        if a and (h == a or h.endswith("." + a)):
            return True
    return False


def assert_safe_upstream(raw: str) -> str:
    """Validate one upstream subtitle URL; returns it normalised or raises ValueError."""
    try:
        u = urllib.parse.urlsplit(str(raw or ""))
    except ValueError:
        raise ValueError("invalid subtitle URL")
    if u.scheme not in ("http", "https"):
        raise ValueError("only http(s) upstream URLs are allowed")
    if u.username or u.password:
        raise ValueError("upstream URL must not contain credentials")
    try:
        port = u.port
    except ValueError:
        raise ValueError("invalid upstream port")
    if port and port not in (80, 443):
        raise ValueError("upstream port not allowed")
    host = u.hostname or ""
    if is_private_host(host):
        raise ValueError("upstream host is private/loopback — SSRF blocked")
    if not host_allowed(host):
        raise ValueError("upstream host not allowlisted: " + host)
    return u.geturl()


class _NoRedirect(urllib.request.HTTPRedirectHandler):
    """Never follow redirects implicitly — every hop is re-validated by hand."""

    def redirect_request(self, req, fp, code, msg, headers, newurl):
        return None


_OPENER = urllib.request.build_opener(_NoRedirect)


def safe_http_get(url: str, headers=None, timeout=TIMEOUT, limit=MAX_UPSTREAM):
    """Allowlist + per-hop redirect re-validation + timeout + size cap."""
    current = assert_safe_upstream(url)
    for _ in range(MAX_REDIRECTS + 1):
        req = urllib.request.Request(current, headers=headers or {"User-Agent": UA_GENERIC})
        try:
            resp = _OPENER.open(req, timeout=timeout)
        except urllib.error.HTTPError as e:
            if 300 <= e.code < 400:
                loc = e.headers.get("Location")
                if not loc:
                    raise ValueError("upstream redirect without a location")
                current = assert_safe_upstream(urllib.parse.urljoin(current, loc))
                try:
                    e.close()
                except Exception:
                    pass
                continue
            raise
        with resp:
            declared = int(resp.headers.get("Content-Length") or 0)
            if declared and declared > limit:
                raise ValueError("upstream file too large")
            data = resp.read(limit + 1)
            if len(data) > limit:
                raise ValueError("upstream file too large")
            return data
    raise ValueError("too many upstream redirects")


# ─────────────────────────── storage: SHA-256 dedupe + 24h TTL ──────────────
def sweep_expired():
    now = time.time()
    try:
        for f in STORE.glob("*.srt"):
            try:
                if now - f.stat().st_mtime > TTL:
                    f.unlink()
            except OSError:
                pass
    except OSError:
        pass


def publish_srt(text: str):
    STORE.mkdir(parents=True, exist_ok=True)
    token = hashlib.sha256(text.encode("utf-8")).hexdigest()[:16]
    path = STORE / f"{token}.srt"
    if not path.exists():
        tmp = STORE / f"{token}.tmp"
        tmp.write_text(text, encoding="utf-8")
        os.replace(tmp, path)
    return token, path


def is_valid_token(token: str) -> bool:
    return bool(TOKEN_RE.fullmatch(token or ""))


# ── v5: self-describing tokens (base64url JSON, the same codec as the worker) ──
def _b64url_encode(s: str) -> str:
    return base64.urlsafe_b64encode(s.encode("utf-8")).decode("ascii").rstrip("=")


def _b64url_decode(s: str):
    try:
        pad = "=" * ((4 - len(s) % 4) % 4)
        return base64.urlsafe_b64decode(s + pad).decode("utf-8")
    except Exception:
        return None


def encode_v5_token(payload: dict) -> str:
    return "v5" + _b64url_encode(json.dumps(payload))


def decode_v5_token(token: str):
    if not isinstance(token, str) or not token.startswith("v5") or not re.fullmatch(r"v5[A-Za-z0-9_-]{8,700}", token):
        return None
    raw = _b64url_decode(token[2:])
    if not raw:
        return None
    try:
        p = json.loads(raw)
    except Exception:
        return None
    return p if isinstance(p, dict) else None


# ── v5: the Stremio v3 manifest (the ONE URL for AnantPlay Settings) ────────
def manifest(origin: str) -> dict:
    return {
        "id": "anantplay.si.subs.bridge",
        "name": "AnantPlay Sinhala/Tamil Subtitle Bridge (local)",
        "description": "සිංහල + தமிழ் උපසිරැසි — local zero-cloud mirror: human Sinhala/Tamil/English subtitles (OpenSubtitles, SubDL, PirateLK) over your LAN.",
        "version": PIPELINE_VERSION,
        "resources": ["subtitles"],
        "types": ["movie", "series"],
        "idPrefixes": ["tt"],
        "url": origin,
        "behaviorHints": {"configurable": False},
    }


def parse_stremio_id(id_seg: str):
    """'tt123', 'tt123:1', 'tt123:1:2' → (imdb, season, episode) or None (Subs.java:558)."""
    m = re.fullmatch(r"(tt\d{4,10})(?::(\d{1,4})(?::(\d{1,5}))?)?", (id_seg or "").strip())
    if not m:
        return None
    season = max(1, min(999, int(m.group(2)))) if m.group(2) else 0
    episode = max(1, min(9999, int(m.group(3)))) if m.group(3) else 0
    return m.group(1), season, episode


def get_srt(token: str):
    if not is_valid_token(token):
        return None
    path = STORE / f"{token}.srt"
    if path.exists():
        return path.read_text(encoding="utf-8")
    return None


# ─────────────────────────── upstream providers ───────────────────────────
def open_subs_search(imdb: str, season: int, episode: int, langs=("sin", "eng"), status_sink=None):
    """v5.2 parity fix: ONE sublanguageid per request (the live comma form
    answers HTTP 400 'multiple values per parameter are not supported' —
    LIVE-PROVEN 2026-11-30 on the Worker side), imdb digits zero-padded to 7
    (anything else 302s to the canonical form), results merged and sorted by
    downloads exactly like the Worker's lib.js openSubsSearch."""
    digits = re.sub(r"\D", "", imdb.replace("tt", "", 1)) if imdb.startswith("tt") else re.sub(r"\D", "", imdb)
    if not digits or len(digits) > 9:
        return []
    out = []
    for lang in langs:
        url = "https://rest.opensubtitles.org/search/imdbid-" + digits.zfill(7)
        url += "/sublanguageid-" + urllib.parse.quote(lang)
        if season:
            url += f"/season-{season}"
        if episode and episode > 0:
            url += f"/episode-{episode}"
        try:
            raw = safe_http_get(url, {"User-Agent": UA_OS, "Accept": "application/json"}, timeout=SOURCE_TIMEOUT)
            if status_sink:
                status_sink(200)
            arr = json.loads(raw.decode("utf-8", "replace"))
        except urllib.error.HTTPError as e:
            if status_sink:
                status_sink(e.code)
            continue
        except Exception:
            continue
        if not isinstance(arr, list):
            continue
        for r in arr:
            if not r.get("SubDownloadLink"):
                continue
            if str(r.get("SubBad", "0")) == "1":
                continue
            link = r["SubDownloadLink"]
            # legacy links come http://; https works on the same host
            if link.startswith("http://"):
                link = "https://" + link[len("http://"):]
            out.append({
                "provider": "opensubtitles",
                "id": str(r.get("IDSubtitleFile", "")),
                "url": link,
                "lang": r.get("SubLanguageID", r.get("ISO639", "en")),
                "release": r.get("MovieReleaseName", r.get("SubFileName", "")),
                "format": "srt",
                "hearingImpaired": str(r.get("SubHearingImpaired", "0")) == "1",
                "downloads": int(r.get("SubDownloadsCnt", 0) or 0),
            })
    out.sort(key=lambda x: -(x.get("downloads") or 0))
    return out[:40]


def subdl_search(imdb: str, season: int, episode: int, api_key: str, status_sink=None):
    if not api_key:
        return []
    q = {"imdb_id": imdb, "languages": "si,en", "dl": "1"}
    if season:
        q["season"] = str(season)
    if episode and episode > 0:
        q["episode"] = str(episode)
    url = "https://api.subdl.com/api/v1/subtitles?" + urllib.parse.urlencode(q)
    try:
        raw = safe_http_get(url, {"User-Agent": UA_GENERIC, "X-SubDL-Key": api_key})
        if status_sink:
            status_sink(200)
        j = json.loads(raw.decode("utf-8", "replace"))
    except urllib.error.HTTPError as e:
        if status_sink:
            status_sink(e.code)
        return []
    except Exception:
        return []
    arr = j.get("subtitles") or []
    out = []
    for s in arr[:40]:
        dl = s.get("url") or ""
        if not dl:
            continue
        if dl.startswith("/"):
            dl = "https://dl.subdl.com" + dl
        out.append({
            "provider": "subdl",
            "id": str(s.get("id", "")),
            "url": dl,
            "lang": s.get("language", "si"),
            "release": s.get("release_name", s.get("name", "")),
            "format": "srt",
            "hearingImpaired": False,
            "downloads": 0,
        })
    return out


def piratelk_search(imdb: str, title_hint: str):
    try:
        robots = safe_http_get("https://piratelk.com/robots.txt", {"User-Agent": UA_GENERIC}, timeout=10, limit=64 * 1024)
        if re.search(r"(?m)^\s*Disallow:\s*/\s*$", robots.decode("utf-8", "replace")):
            return []
    except Exception:
        pass
    if not title_hint:
        return []
    return [{
        "provider": "piratelk",
        "id": "hint",
        "url": "https://piratelk.com/?s=" + urllib.parse.quote(title_hint),
        "lang": "si",
        "release": title_hint,
        "format": "zip",
        "hearingImpaired": False,
        "downloads": 0,
    }]


SINHALA_RE = re.compile(r"[\u0D80-\u0DFF]")
TAMIL_RE = re.compile(r"[\u0B80-\u0BFF]")


def carries_script(text: str, os_lang: str) -> bool:
    """v5.2 parity fix: the upstream mislabel guard (a 'sin' file that is
    really English must never be published as Sinhala) — the same >= 60%
    rule as the Worker's carriesScriptOfLang."""
    script = SINHALA_RE if os_lang in ("si", "sin") else (TAMIL_RE if os_lang in ("ta", "tam") else None)
    if script is None:
        return True
    meaningful = ok = 0
    for block in text.split("\n\n"):
        lines = [ln for ln in block.split("\n") if ln.strip() and "-->" not in ln and not ln.strip().isdigit()]
        for ln in lines:
            stripped = re.sub(r"[-\u2013#\s.,!?'\"\u2026:;]", "", ln)
            if len(stripped) >= 2:
                meaningful += 1
                if script.search(ln):
                    ok += 1
    return meaningful == 0 or ok / meaningful >= 0.6


def fetch_upstream_sub(url: str) -> str:
    raw = safe_http_get(url, {"User-Agent": UA_OS, "Accept": "*/*"})
    data, _entry = decompress_any(raw)
    text = data.decode("utf-8", "replace")
    clean, _ = to_clean_srt(text)
    return clean


# ─────────────── v5 diagnostic ring + privacy scrubber (/api/diag) ──────────
RING_CAP = 25
_RING = deque(maxlen=RING_CAP)          # bounded: zero unbounded memory growth
_RING_LOCK = threading.Lock()

_SECRET_PATTERNS = (
    (re.compile(r"AIza[0-9A-Za-z_-]{10,}"), "[redacted]"),
    (re.compile(r"gsk_[0-9A-Za-z_-]{10,}"), "[redacted]"),
    (re.compile(r"sk-[0-9A-Za-z_-]{16,}"), "[redacted]"),
    (re.compile(r"(?i)\bBearer\s+[A-Za-z0-9._~+/=-]{8,}"), "[redacted]"),
    (re.compile(r"(?i)\b((?:api_key|apikey|key|token|access_token)=)[^&\s\"'<>]+"), r"\1[redacted]"),
    (re.compile(r"(?i)\b[0-9a-f]{32,}\b"), "[redacted]"),
)


def scrub_secrets(text: str) -> str:
    s = str(text or "")
    for rx, repl in _SECRET_PATTERNS:
        s = rx.sub(repl, s)
    return s


def redact_env_secrets(text: str) -> str:
    s = str(text or "")
    for name, v in os.environ.items():
        if not re.search(r"(_KEY|_SECRET|_TOKEN|_KEY_HEAD|_KEY_TAIL)$", name):
            continue
        if isinstance(v, str) and len(v.strip()) >= 8:
            s = s.replace(v, "[redacted]")
    return s


def record_event(kind: str, ident: str, status: str, code, ms: int, detail: str):
    e = {
        "t": datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ"),
        "kind": str(kind)[:16], "id": str(ident)[:40], "status": str(status)[:12],
        "code": code if isinstance(code, int) else (str(code)[:24] if code else None),
        "ms": max(0, int(ms or 0)), "detail": scrub_secrets(detail)[:120],
    }
    with _RING_LOCK:
        _RING.append(e)
    return e


def ring_events():
    with _RING_LOCK:
        return [dict(e) for e in reversed(_RING)]


def ring_last_for(ident: str):
    with _RING_LOCK:
        for e in reversed(_RING):
            if e["id"] == ident:
                return dict(e)
    return None


# The 9 adapters (worker parity) — the local server runs the 3 marked local.
SOURCE_FLEET = (
    {"id": "piratelk", "adapter": "piratelk", "label": "piratelk.com", "tier": "lankan", "keyNeeded": False, "local": True},
    {"id": "zoom", "adapter": "zoomlk", "label": "zoom.lk", "tier": "lankan", "keyNeeded": False, "local": False},
    {"id": "baiscope", "adapter": "baiscope", "label": "baiscope.lk", "tier": "lankan", "keyNeeded": False, "local": False},
    {"id": "subz", "adapter": "subz", "label": "subz.lk", "tier": "lankan", "keyNeeded": False, "local": False},
    {"id": "opensubsLegacy", "adapter": "opensubtitles", "label": "OpenSubtitles", "tier": "global", "keyNeeded": False, "local": True},
    {"id": "opensubsStremio", "adapter": "stremio", "label": "OpenSubtitles (Stremio addon)", "tier": "global", "keyNeeded": False, "local": False},
    {"id": "thesubtitledb", "adapter": "thesubtitledb", "label": "TheSubtitleDB (incl. Whisper ai)", "tier": "global", "keyNeeded": False, "local": False},
    {"id": "subdl", "adapter": "subdl", "label": "SubDL", "tier": "global", "keyNeeded": True, "local": True},
    {"id": "subsource", "adapter": "subsource", "label": "Subsource", "tier": "global", "keyNeeded": True, "local": False},
)


# ─────────────────────────── dynamic catalog (live origin) ─────────────────
SL_TV_BASE = "https://raw.githubusercontent.com/dictationb1/srilanka-anantplay/main"


def catalog(origin: str):
    """AnantPlay v2.27.1 shapes (Sources.parseIndex / SourcesActivity #38):
    sources → http(s) urls, dedupe by url, known types; sites → rows + index
    boolean; deeplinks → {hostname: {movie,tv,episode}} (Sites.hostOf, no www.).
    Includes the user's live Sri Lanka TV playlists + official live sites.
    """
    parsed = urllib.parse.urlsplit(origin)
    host = (parsed.hostname or "").lower()
    if host.startswith("www."):
        host = host[4:]
    site = {"name": "Sinhala Subtitle Bridge", "url": origin + "/", "index": True,
            "tags": ["Subtitles", "Sinhala"], "group": "More"}
    return {
        "/index.json": {"name": "Sinhala Subtitle Bridge + Sri Lanka TV", "sources": [
            {
                "id": origin,
                "name": "Sinhala Subtitle Bridge",
                "description": "Sinhala subtitles for any stream: search, machine-translate (EN→SI) or upload, then hand the real .srt URL to AnantPlay.",
                "type": "sites",
                "url": origin + "/sites.json",
            },
            {
                "id": origin + "/deeplinks",
                "name": "Sinhala Subtitle Bridge (deeplinks)",
                "description": "Auto-fill movie/tv/episode picks from AnantPlay Title Links.",
                "type": "deeplinks",
                "url": origin + "/deeplinks.json",
            },
            {
                "id": "sl-iptv-all",
                "name": "Sri Lanka IPTV Playlist",
                "description": "Sri Lankan TV channels — curated direct streams by category, country and language.",
                "type": "playlist",
                "url": SL_TV_BASE + "/srilanka_category.m3u",
                "languages": SL_TV_BASE + "/srilanka_language.m3u",
            },
            {
                "id": "sl-official-live-sites",
                "name": "Sri Lanka Official Live Sites",
                "description": "Official Sri Lankan broadcaster live sites (Rupavahini, Derana, …) with mirrors.",
                "type": "sites",
                "url": SL_TV_BASE + "/srilanka_sites.json",
            },
        ]},
        "/sites.json": {
            "rows": {"more": [dict(site)]},
            "languages": {"Sinhala": [dict(site)]},
        },
        "/deeplinks.json": {
            host: {
                "movie": origin + "/?type=movie&tmdb={tmdb}&imdb={imdb}",
                "tv": origin + "/?type=tv&tmdb={tmdb}&imdb={imdb}",
                "episode": origin + "/?type=tv&tmdb={tmdb}&imdb={imdb}&s={season}&e={episode}",
            }
        },
    }


# ─────────────────────────── HTTP handler ─────────────────────────────────
class Handler(BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"
    server_version = "SiBridge/2.1"

    def log_message(self, fmt, *args):
        sys.stderr.write("%s - %s\n" % (self.address_string(), fmt % args))

    # helpers ------------------------------------------------------------
    def _origin(self) -> str:
        host = (self.headers.get("Host") or "").strip()
        if not host or not HOST_HEADER_RE.fullmatch(host):
            host = "127.0.0.1:%d" % self.server.server_address[1]
        return "http://" + host

    def _json(self, obj, status=200):
        body = json.dumps(obj).encode("utf-8")
        self.send_response(status)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Access-Control-Allow-Origin", "*")
        self.send_header("Access-Control-Allow-Methods", "GET,POST,OPTIONS")
        self.send_header("Access-Control-Allow-Headers", "Content-Type, X-SubDL-Key, X-Gemini-Key")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        if getattr(self, "_head_only", False):
            return
        self.wfile.write(body)

    def _bytes(self, data: bytes, ctype: str, status=200, extra=None):
        self.send_response(status)
        self.send_header("Content-Type", ctype)
        self.send_header("Access-Control-Allow-Origin", "*")
        self.send_header("Content-Length", str(len(data)))
        for k, v in (extra or {}).items():
            self.send_header(k, v)
        self.end_headers()
        if getattr(self, "_head_only", False):
            return
        self.wfile.write(data)

    def _file(self, path: Path, ctype: str):
        if not path.exists():
            self._bytes(b"not found\n", "text/plain; charset=utf-8", 404)
            return
        self._bytes(path.read_bytes(), ctype)

    # ── v5: the human-token delivery (/sub/<v5token>.srt) ──────────────────
    def _serve_v5_sub(self, token: str):
        payload = decode_v5_token(token)
        if not payload:
            self._bytes(b"unknown token\n", "text/plain; charset=utf-8", 404)
            return
        if payload.get("k") == "job":
            self._bytes(b"auto-translation runs on the Cloudflare Worker; this zero-cloud local server serves human subtitles only\n",
                        "text/plain; charset=utf-8", 501)
            return
        if payload.get("k") != "h" or not isinstance(payload.get("u"), str):
            self._bytes(b"unknown token\n", "text/plain; charset=utf-8", 404)
            return
        upstream = payload.get("u", "")
        try:
            assert_safe_upstream(upstream)
        except ValueError as e:
            self._json({"ok": False, "error": "blocked upstream: " + str(e)}, 400)
            return
        # a permanent local publish under the same token (a cache hit next time)
        safe_name = re.sub(r"[^A-Za-z0-9_-]", "", token)[:180] or "v5"
        path = STORE / (safe_name + ".srt")
        if path.exists() and path.stat().st_size > 0:
            self._bytes(path.read_bytes(), "application/x-subrip; charset=utf-8", 200,
                        {"Cache-Control": "public, max-age=86400", "X-Sub-Quality": "human",
                         "X-Sub-Lang": str(payload.get("l") or "sin")})
            return
        try:
            text = fetch_upstream_sub(upstream)
        except Exception as e:
            self._bytes(("upstream subtitle failed: " + str(e) + "\n").encode(), "text/plain; charset=utf-8", 502)
            return
        # v5.2 parity fix: the upstream mislabel guard — a file labelled si/ta
        # that carries no si/ta script is NOT published as that language
        if not carries_script(text, str(payload.get("l") or "")):
            record_event("source", "human-token", "mislabel", None, 0,
                         "file labeled " + str(payload.get("l")) + " fails the script check — not published")
            self._json({"ok": False, "errorCode": "download-failed",
                        "error": "upstream file labeled " + str(payload.get("l")) + " does not carry its language script (mislabeled upstream)"}, 502)
            return
        try:
            if not path.exists():
                path.write_text(text, encoding="utf-8")
        except Exception:
            pass
        self._bytes(text.encode("utf-8"), "application/x-subrip; charset=utf-8", 200,
                    {"Cache-Control": "public, max-age=86400", "X-Sub-Quality": "human",
                     "X-Sub-Lang": str(payload.get("l") or "sin")})

    # ── v5: the pure AnantPlay listing (human sources only) ────────────────
    def _serve_subtitles_listing(self, type_: str, id_seg: str):
        vid = parse_stremio_id(id_seg.split("/")[0])
        if not vid:
            self._json({"ok": False, "error": "bad id (want tt1234567 or tt1234567:1:2)", "subtitles": []}, 400)
            return
        imdb, season, episode = vid
        origin = self._origin()
        key = self.headers.get("X-SubDL-Key") or ""
        rows = []
        for name, fn in (("opensubtitles", lambda: open_subs_search(imdb, season, episode)),
                         ("subdl", lambda: subdl_search(imdb, season, episode, key)),
                         ("piratelk", lambda: piratelk_search(imdb, ""))):
            start = time.time()
            try:
                hits = [r for r in fn() if r.get("url")]
                rows.extend(hits)
                record_event("source", name, "ok" if hits else "empty", None,
                             int((time.time() - start) * 1000), f"{len(hits)} hits")
            except Exception as e:
                record_event("source", name, "error", None,
                             int((time.time() - start) * 1000), str(e))
        # rank: sin first, then tam, then eng; downloads inside each group
        groups = {"sin": [], "tam": [], "eng": []}
        for r in rows:
            lang = str(r.get("lang", "")).lower()[:3]
            if lang in ("si", "sin"):
                groups["sin"].append(r)
            elif lang in ("ta", "tam"):
                groups["tam"].append(r)
            elif lang in ("en", "eng"):
                groups["eng"].append(r)
        entries = []
        seen = set()
        for os_code in ("sin", "tam", "eng"):
            for r in sorted(groups[os_code], key=lambda x: -(x.get("downloads") or 0))[:3]:
                if r["url"] in seen:
                    continue
                seen.add(r["url"])
                entries.append({
                    "id": "local:" + r.get("provider", "x") + ":" + str(r.get("id", "")),
                    "url": origin + "/sub/" + encode_v5_token({"k": "h", "u": r["url"], "l": os_code,
                                                               "r": str(r.get("release", ""))[:100]}) + ".srt",
                    "lang": os_code,
                    "subtitleFileName": str(r.get("release") or "subtitle")[:120] + ".srt",
                })
        self._json({"ok": True, "version": PIPELINE_VERSION, "subtitles": entries,
                    "cacheMaxAge": 300, "staleRevalidate": 3600,
                    "note": "local zero-cloud server: human subtitles only — deploy the Worker for auto-translation"})

    # ── v5: /api/diag — the 1-tap Troubleshoot & Report system (parity) ────
    def _source_health(self):
        out = []
        for f in SOURCE_FLEET:
            out.append({"id": f["id"], "adapter": f["adapter"], "label": f["label"],
                        "tier": f["tier"], "keyNeeded": f["keyNeeded"],
                        "lastSeen": ring_last_for(f["adapter"])})
        return out

    def _run_probe(self, q):
        probe_in = (q.get("probe") or [""])[0].strip()[:120]
        if not probe_in:
            return None
        t0 = time.time()
        season = _safe_int((q.get("season") or ["0"])[0], 0, 999)
        episode = _safe_int((q.get("episode") or ["0"])[0], 0, 9999)
        type_ = "series" if (q.get("type") or [""])[0] == "series" else "movie"
        if type_ != "series":
            season = episode = 0
        if not re.fullmatch(r"tt\d{4,10}", probe_in):
            return {"input": probe_in, "resolved": None, "legs": [],
                    "elapsedMs": int((time.time() - t0) * 1000),
                    "anantPlayBudget": {"retryBudgetSec": 35, "satisfied": True},
                    "note": "the zero-cloud local server probes IMDb ids only (title resolution needs the Worker's Cinemeta); a TV channel is not a movie — use the Sri Lanka TV index"}
        key = self.headers.get("X-SubDL-Key") or os.environ.get("SUBDL_API_KEY") or ""
        legs = []
        codes = {}

        def timed(adapter, display, fn, sink_name=None):
            start = time.time()
            sink = (lambda code: codes.__setitem__(sink_name, code)) if sink_name else None
            try:
                rows = fn(sink) if sink else fn()
                ms = int((time.time() - start) * 1000)
                hits = len([r for r in rows if r.get("url")])
                status = "ok" if hits else "empty"
                code = codes.get(sink_name)
                record_event("source", adapter, status, code, ms, f"{hits} hits (probe)")
                legs.append({"id": display, "status": status, "httpStatus": code, "ms": ms, "hits": hits})
            except Exception as e:
                ms = int((time.time() - start) * 1000)
                msg = scrub_secrets(str(e))[:120]
                record_event("source", adapter, "error", codes.get(sink_name), ms, msg + " (probe)")
                legs.append({"id": display, "status": "error", "httpStatus": codes.get(sink_name),
                             "ms": ms, "hits": 0, "error": msg})

        timed("opensubtitles", "opensubsLegacy",
              lambda sink: open_subs_search(probe_in, season, episode, ("sin", "tam", "eng"), sink), "os")
        if key:
            timed("subdl", "subdl", lambda sink: subdl_search(probe_in, season, episode, key, sink), "subdl")
        else:
            legs.append({"id": "subdl", "status": "skipped", "httpStatus": None, "ms": 0, "hits": 0,
                         "reason": "no key (X-SubDL-Key or SUBDL_API_KEY env) — optional source"})
        legs.append({"id": "piratelk", "status": "skipped", "httpStatus": None, "ms": 0, "hits": 0,
                     "reason": "hint-only locally (the Worker runs the full PirateLK adapter)"})
        for f in SOURCE_FLEET:
            if not f["local"] and f["adapter"] != "subdl":
                legs.append({"id": f["id"], "status": "skipped", "httpStatus": None, "ms": 0, "hits": 0,
                             "reason": "worker-only adapter — deploy the Cloudflare Worker for the full fleet"})
        elapsed = int((time.time() - t0) * 1000)
        return {"input": probe_in, "resolved": {"imdb": probe_in, "title": "", "type": type_,
                                                "season": season, "episode": episode},
                "legs": legs, "elapsedMs": elapsed,
                "anantPlayBudget": {"retryBudgetSec": 35, "satisfied": elapsed <= 35000,
                                    "note": "Official AnantPlay v2.27.1 retries a 202 at +10 s/+25 s (~35 s budget)"}}

    def _serve_diag(self, q):
        groq = bool((self.headers.get("X-Groq-Key") or os.environ.get("GROQ_API_KEY") or "").strip())
        providers = {}
        for pid, label, kind in (("pa", "translate-pa (Chrome, keyless)", "mt"),
                                 ("azure", "Azure Translator F0", "mt"),
                                 ("google_v3", "Google Translation v2/v3", "mt"),
                                 ("gemini", "Gemini Flash (waterfall)", "llm"),
                                 ("workers_ai", "Workers AI (Llama 3.2)", "llm")):
            providers[pid] = {"configured": False, "label": label, "kind": kind,
                              "breaker": {"state": "ok", "cooldownSec": 0}}
        body = {
            "ok": True, "version": PIPELINE_VERSION,
            "generatedAt": datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ"),
            "mode": "local",
            "runtime": {"kvBound": False, "aiBound": False, "storage": "local-disk",
                        "storageWarn": "local zero-cloud server: ./subs directory (24h TTL) — the Worker's SUBS_KV gives the permanent cache"},
            "translation": {"chainSi": [], "chainTa": [], "providers": providers},
            "whisper": {"groq": groq, "workers_ai": False},
            "sources": self._source_health(),
            "events": ring_events(),
            "limits": {"ringCap": RING_CAP, "sourceTimeoutMs": 4000},
            "privacy": {"scrubbed": True,
                        "note": "API keys, tokens and client IPs are never included in this report"},
        }
        probe = self._run_probe(q)
        if probe:
            body["probe"] = probe
        text = redact_env_secrets(scrub_secrets(json.dumps(body)))
        for h in ("X-SubDL-Key", "X-Subsource-Key", "X-Groq-Key", "X-Gemini-Key"):
            v = (self.headers.get(h) or "").strip()
            if len(v) >= 8:
                text = text.replace(v, "[redacted]")
        self._bytes(text.encode("utf-8"), "application/json; charset=utf-8", 200,
                    {"Cache-Control": "no-store", "X-Content-Type-Options": "nosniff"})

    def _serve_status(self):
        groq = bool((self.headers.get("X-Groq-Key") or os.environ.get("GROQ_API_KEY") or "").strip())
        self._json({
            "ok": True, "version": PIPELINE_VERSION, "mode": "local",
            "storage": "local-disk",
            "secrets": {"azure": False, "google_v3": False, "gemini": False,
                        "subdl": bool(os.environ.get("SUBDL_API_KEY")),
                        "subsource": False, "groq": groq, "workers_ai": False},
            "providers": {}, "translationChain": [],
            "sources": [{"id": f["adapter"], "label": f["label"], "tier": f["tier"], "key": f["keyNeeded"]}
                        for f in SOURCE_FLEET],
            "pivotOrder": ["en", "hi", "ta", "es", "fr", "ko", "ja"],
            "whisper": {"groq": groq, "workers_ai": False, "maxTranscribeBytes": 10 * 1024 * 1024},
            "languages": {"count": 18, "default": "si"},
            "translatePa": {"enabled": False},
            "note": "local zero-cloud server: human subtitles + Groq transcription; auto-translation runs on the Worker",
        })

    # dispatch ------------------------------------------------------------
    def do_OPTIONS(self):
        self.send_response(204)
        self.send_header("Access-Control-Allow-Origin", "*")
        self.send_header("Access-Control-Allow-Methods", "GET,POST,OPTIONS")
        self.send_header("Access-Control-Allow-Headers", "Content-Type, X-SubDL-Key, X-Gemini-Key, X-Subsource-Key, X-Groq-Key")
        self.send_header("Content-Length", "0")
        self.end_headers()

    def do_HEAD(self):
        self._head_only = True
        try:
            self.do_GET()
        finally:
            self._head_only = False

    def do_GET(self):
        sweep_expired()
        url = urllib.parse.urlparse(self.path)
        p = url.path
        q = urllib.parse.parse_qs(url.query)

        # the REAL subtitle delivery (BUG #1 fix) — HTTP 200 x-subrip
        # v5: a self-describing human token names ONE upstream file; it is
        # SSRF-guarded here (the payload is attacker-writable by design), fetched,
        # extracted, published permanently and served. A job token names a
        # translation job — the zero-cloud local server cannot translate.
        m5 = re.fullmatch(r"/sub/(v5[A-Za-z0-9_-]{8,700})\.srt", p)
        if m5:
            self._serve_v5_sub(m5.group(1))
            return
        m = re.fullmatch(r"/sub/([0-9a-f]{16})\.srt", p)
        if m:
            text = get_srt(m.group(1))
            if text is None:
                self._bytes("subtitle expired or not found\n".encode(), "text/plain; charset=utf-8", 404)
            else:
                self._bytes(text.encode("utf-8"), "application/x-subrip; charset=utf-8", 200,
                            {"Cache-Control": "public, max-age=86400", "X-Content-Type-Options": "nosniff"})
            return

        # v5: the Stremio v3 manifest (Settings → Player → Subtitle addon URL)
        if p == "/manifest.json":
            self._json(manifest(self._origin()))
            return

        # v5: liveness + status + the 1-tap diagnostic log (Worker parity)
        if p == "/health":
            self._json({"ok": True, "status": "ok", "version": PIPELINE_VERSION, "mode": "local",
                        "storage": "local-disk",
                        "sources": [{"id": f["adapter"], "label": f["label"], "tier": f["tier"], "key": f["keyNeeded"]}
                                    for f in SOURCE_FLEET],
                        "whisper": {"groq": bool((self.headers.get("X-Groq-Key") or os.environ.get("GROQ_API_KEY") or "").strip()),
                                    "workers_ai": False}})
            return
        if p == "/api/status":
            self._serve_status()
            return
        if p == "/api/diag":
            self._serve_diag(q)
            return

        # v5: the PURE AnantPlay listing (Subs.find() sends no query params)
        msub = re.fullmatch(r"/subtitles/(movie|series)/([^/]+)\.json", p)
        if msub and not q:
            self._serve_subtitles_listing(msub.group(1), msub.group(2))
            return

        cat = catalog(self._origin())
        if p in cat:
            self._json(cat[p])
            return

        if p == "/" or p == "/index.html":
            self._file(PUBLIC / "index.html", "text/html; charset=utf-8")
            return
        if p == "/style.css":
            self._file(PUBLIC / "style.css", "text/css; charset=utf-8")
            return
        if p == "/app.js":
            self._file(PUBLIC / "app.js", "application/javascript; charset=utf-8")
            return

        if p == "/api/search":
            imdb = (q.get("imdb") or [""])[0]
            if not re.fullmatch(r"tt\d{4,10}", imdb):
                self._json({"ok": False, "error": "bad imdb"}, 400)
                return
            season = _safe_int((q.get("season") or ["0"])[0], 0, 999)
            episode = _safe_int((q.get("episode") or ["0"])[0], 0, 9999)
            title = ((q.get("title") or [""])[0])[:200]
            key = self.headers.get("X-SubDL-Key") or ""
            failed = []
            results = []
            for name, fn in (("opensubtitles", lambda: open_subs_search(imdb, season, episode)),
                             ("subdl", lambda: subdl_search(imdb, season, episode, key)),
                             ("piratelk", lambda: piratelk_search(imdb, title))):
                start = time.time()
                try:
                    hits = [r for r in fn() if r.get("url")]
                    results += hits
                    record_event("source", name, "ok" if hits else "empty", None,
                                 int((time.time() - start) * 1000), f"{len(hits)} hits")
                except Exception as e:
                    failed.append(name)
                    record_event("source", name, "error", None,
                                 int((time.time() - start) * 1000), str(e))
            self._json({"ok": True, "imdb": imdb, "season": season, "episode": episode,
                        "count": len(results), "results": results, "failed": failed})
            return

        if p == "/gemini-test":
            self._json({"ok": True, "server": "si-bridge-local", "origin": self._origin()})
            return

        self._json({"ok": False, "error": "not found"}, 404)

    # ── v5: the Whisper audio-to-SRT studio (Groq-only, honest 501 without a key) ──
    def _post_transcribe(self, body: bytes):
        ctype = self.headers.get("Content-Type") or ""
        audio = None
        mime = ""
        imdb = ""
        name = "whisper-clip"
        MAX_AUDIO = 10 * 1024 * 1024
        if ctype.startswith("multipart/form-data"):
            parts = _parse_multipart(body, ctype)
            f = parts.get("file") or parts.get("audio")
            if not f or not f.get("data"):
                self._json({"ok": False, "error": "no file field (multipart: file, optional langs, imdb, name)"}, 400)
                return
            audio = f["data"]
            mime = f.get("type", "")
            imdb = (parts.get("imdb") or {}).get("data", b"").decode("utf-8", "replace").strip()
            name = (parts.get("name") or {}).get("data", b"whisper-clip").decode("utf-8", "replace").strip()[:100]
        else:
            try:
                j = json.loads(body.decode("utf-8", "replace"))
            except Exception:
                self._json({"ok": False, "error": "bad json (or use multipart/form-data with a file field)"}, 400)
                return
            b64 = j.get("b64") or ""
            if not b64:
                self._json({"ok": False, "error": "missing \"b64\" (base64 audio) or use multipart"}, 400)
                return
            try:
                audio = base64.b64decode(b64, validate=False)
            except Exception:
                self._json({"ok": False, "error": "bad base64"}, 400)
                return
            mime = str(j.get("mime") or j.get("type") or "")
            imdb = str(j.get("imdb") or "").strip()
            name = str(j.get("name") or "whisper-clip")[:100]
        if not audio:
            self._json({"ok": False, "error": "empty audio"}, 400)
            return
        if len(audio) > MAX_AUDIO:
            self._json({"ok": False, "error": "audio too large (10 MB max per request — split longer audio into chunks)"}, 413)
            return
        mt = (mime or "").split(";")[0].strip().lower()
        if not (mt.startswith("audio/") or mt in ("video/mp4", "video/webm", "video/x-matroska", "application/ogg")):
            self._json({"ok": False, "error": "not an audio content type: " + (mt or "(none)")}, 415)
            return
        if imdb and not re.fullmatch(r"tt\d{4,10}", imdb):
            self._json({"ok": False, "error": "bad imdb (want tt1234567)"}, 400)
            return
        key = (self.headers.get("X-Groq-Key") or os.environ.get("GROQ_API_KEY") or "").strip()
        if not key:
            self._json({"ok": False, "error": "the zero-cloud local server transcribes only with YOUR OWN Groq key (set X-Groq-Key or the GROQ_API_KEY env). Workers-AI whisper needs the Cloudflare Worker deployment."}, 501)
            return
        # Groq whisper-large-v3-turbo, verbose_json → real segment timestamps
        boundary = "----siBridgeLocal" + uuid.uuid4().hex
        mp = io.BytesIO()
        ext = "wav" if "wav" in mt else ("mp4" if "mp4" in mt else "mp3")
        mp.write(("--" + boundary + "\r\nContent-Disposition: form-data; name=\"file\"; filename=\"clip." + ext + "\"\r\nContent-Type: " + mt + "\r\n\r\n").encode())
        mp.write(audio)
        mp.write(("\r\n--" + boundary + "\r\nContent-Disposition: form-data; name=\"model\"\r\n\r\nwhisper-large-v3-turbo\r\n").encode())
        mp.write(("--" + boundary + "\r\nContent-Disposition: form-data; name=\"response_format\"\r\n\r\nverbose_json\r\n").encode())
        mp.write(("--" + boundary + "--\r\n").encode())
        req = urllib.request.Request("https://api.groq.com/openai/v1/audio/transcriptions", data=mp.getvalue(), method="POST", headers={
            "Authorization": "Bearer " + key,
            "Content-Type": "multipart/form-data; boundary=" + boundary,
        })
        try:
            with urllib.request.urlopen(req, timeout=120) as r:
                ans = json.loads(r.read().decode("utf-8", "replace"))
        except Exception as e:
            self._json({"ok": False, "error": "groq failed: " + str(e)[:200]}, 502)
            return
        cues = []
        for seg in ans.get("segments") or []:
            start = max(0.0, float(seg.get("start") or 0))
            end = max(start + 0.5, float(seg.get("end") or start + 2))
            text = re.sub(r"\s+", " ", str(seg.get("text") or "")).strip()
            if text:
                cues.append((start, end, text))
        if not cues:
            self._json({"ok": False, "error": "transcription produced no timed cues"}, 422)
            return
        srt = "\n\n".join(
            str(i + 1) + "\n" + _ms_to_srt_ts(start * 1000) + " --> " + _ms_to_srt_ts(end * 1000) + "\n" + text
            for i, (start, end, text) in enumerate(cues)) + "\n"
        token16, _ = publish_srt(srt)
        result = {"ok": True, "provider": "groq-whisper-large-v3-turbo", "cues": len(cues),
                  "transcript": {"token": token16, "url": self._origin() + "/sub/" + token16 + ".srt", "lang": "eng"},
                  "langs": {}, "note": "the local server publishes the transcript; auto-translation runs on the Worker"}
        if imdb:
            result["imdb"] = imdb
        self._json(result)

    def do_POST(self):
        url = urllib.parse.urlparse(self.path)
        p = url.path
        try:
            length = int(self.headers.get("Content-Length") or 0)
        except ValueError:
            length = -1
        # v5: /api/transcribe carries audio — its own, larger cap (≤10 MB audio
        # ≈ ≤14 MB envelope). Every other POST keeps the 2 MB subtitle cap.
        cap = MAX_TRANSCRIBE_BODY if p == "/api/transcribe" else MAX_BODY
        if length < 0 or length > cap:
            self.close_connection = True
            self._json({"ok": False, "error": "request body too large"}, 413)
            return
        body = self.rfile.read(length) if length else b""

        if p == "/api/transcribe":
            self._post_transcribe(body)
            return

        if p == "/api/publish-srt":
            ctype = self.headers.get("Content-Type") or ""
            text = None
            try:
                if ctype.startswith("multipart/form-data"):
                    # minimal multipart parse (file field any name)
                    bm = re.search(r'boundary="?([^";]+)"?', ctype)
                    if not bm:
                        raise ValueError("missing multipart boundary")
                    boundary = bm.group(1).encode()
                    for part in body.split(b"--" + boundary):
                        if b"filename=" not in part:
                            continue
                        blob = part.split(b"\r\n\r\n", 1)
                        if len(blob) == 2:
                            raw = blob[1].rstrip(b"\r\n")
                            data, _ = decompress_any(raw)
                            text = data.decode("utf-8", "replace")
                            break
                else:
                    j = json.loads(body.decode("utf-8")) if body else {}
                    if isinstance(j.get("b64"), str) and j["b64"]:
                        if len(j["b64"]) > MAX_BODY:
                            self._json({"ok": False, "error": "upload too large (2 MB max)"}, 413)
                            return
                        try:
                            raw = base64.b64decode(j["b64"], validate=True)
                        except (binascii.Error, ValueError):
                            raw = base64.b64decode(j["b64"], validate=False)
                        if len(raw) > MAX_UNCOMPRESSED:
                            self._json({"ok": False, "error": "upload too large (5 MB max)"}, 413)
                            return
                        data, _ = decompress_any(raw)
                        text = data.decode("utf-8", "replace")
                    elif isinstance(j.get("text"), str):
                        text = j["text"]
            except Exception as e:
                self._json({"ok": False, "error": "bad request: " + str(e)}, 400)
                return
            if not text:
                self._json({"ok": False, "error": "empty subtitle"}, 400)
                return
            try:
                clean, _ = to_clean_srt(text)
            except ValueError as e:
                msg = str(e)
                self._json({"ok": False, "error": msg}, 413 if "too large" in msg else 400)
                return
            token, _ = publish_srt(clean)
            self._json({"ok": True, "url": self._origin() + "/sub/" + token + ".srt",
                        "token": token, "bytes": len(clean.encode("utf-8")),
                        "cues": len(parse_srt_cues(clean))})
            return

        if p == "/api/fetch-sub":
            try:
                j = json.loads(body.decode("utf-8")) if body else {}
            except Exception:
                self._json({"ok": False, "error": "bad json"}, 400)
                return
            upstream = str(j.get("url") or "")
            try:
                upstream = assert_safe_upstream(upstream)
            except ValueError as e:
                self._json({"ok": False, "error": str(e)}, 400)
                return
            try:
                text = fetch_upstream_sub(upstream)
                token, _ = publish_srt(text)
                self._json({"ok": True, "url": self._origin() + "/sub/" + token + ".srt",
                            "token": token, "bytes": len(text.encode("utf-8")),
                            "cues": len(parse_srt_cues(text))})
            except Exception as e:
                self._json({"ok": False, "error": str(e)}, 502)
            return

        self._json({"ok": False, "error": "not found"}, 404)


# ── v5: minimal multipart/form-data parser (name/filename/type/data) ────────
def _parse_multipart(body: bytes, ctype: str):
    parts = {}
    bm = re.search(r'boundary=?"?([^";]+)"?', ctype or "")
    if not bm:
        return parts
    boundary = bm.group(1).encode()
    for part in body.split(b"--" + boundary):
        if part in (b"--", b"--\r\n", b"") or part == b"\r\n":
            continue
        seg = part.strip(b"\r\n")
        head, sep, data = seg.partition(b"\r\n\r\n")
        if not sep:
            # a data-only part
            continue
        nm = re.search(rb'name=?"([^";]+)"?', head)
        fn = re.search(rb'filename=?"([^"]*)"?', head)
        tp = re.search(rb"Content-Type:\s*([^\r\n]+)", head, re.I)
        if not nm:
            continue
        parts[nm.group(1).decode("utf-8", "replace")] = {
            "data": data,
            "filename": (fn.group(1).decode("utf-8", "replace") if fn else ""),
            "type": (tp.group(1).decode("utf-8", "replace").strip() if tp else ""),
        }
    return parts


def _ms_to_srt_ts(ms: float) -> str:
    t = max(0, int(ms))
    return "%02d:%02d:%02d,%03d" % (t // 3600000, (t % 3600000) // 60000, (t % 60000) // 1000, t % 1000)


def _safe_int(raw, default, maximum):
    try:
        return max(0, min(maximum, int(str(raw).strip() or default)))
    except (TypeError, ValueError):
        return default


def main():
    ap = argparse.ArgumentParser(description="AnantPlay Sinhala Subtitle Bridge — local server")
    ap.add_argument("--host", default="0.0.0.0", help="bind address (default 0.0.0.0 = LAN)")
    ap.add_argument("--port", type=int, default=8765, help="port (default 8765)")
    args = ap.parse_args()
    STORE.mkdir(parents=True, exist_ok=True)
    srv = ThreadingHTTPServer((args.host, args.port), Handler)
    lan_ip = ""
    try:
        import socket
        s = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
        s.connect(("8.8.8.8", 80))
        lan_ip = s.getsockname()[0]
        s.close()
    except OSError:
        lan_ip = "127.0.0.1"
    print(f"SiBridge local server → http://{lan_ip}:{args.port}/  (LAN) · http://127.0.0.1:{args.port}/")
    print("AnantPlay (usesCleartextTraffic=true) can open this directly. Ctrl+C to stop.")
    try:
        srv.serve_forever()
    except KeyboardInterrupt:
        pass


if __name__ == "__main__":
    main()
