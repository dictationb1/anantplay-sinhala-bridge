"""Real-HTTP end-to-end tests: local-server/server.py must serve the SAME real-.srt
architecture as the Worker. Starts the actual server on port 8766 and hits it over
real HTTP with urllib — the proof that ExoPlayer's DefaultDataSource (a plain Java
HTTP GET, outside any WebView) can NEVER get a 404 on a published subtitle.

Run: python3 -m unittest discover -s tests -p 'local_server_test.py' -v
(the server is started/stopped by the test module itself)
"""
import base64
import gzip
import io
import json
import os
import shutil
import socket
import subprocess
import sys
import time
import unittest
import urllib.error
import urllib.request
import zipfile
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
SERVER = ROOT / "local-server" / "server.py"
PORT = 8766
BASE = f"http://127.0.0.1:{PORT}"
STORE = ROOT / "local-server" / "subs"

# The version the local server reports, READ from the server's own single source
# of truth (PIPELINE_VERSION) instead of a hard-coded literal: a literal here
# silently outlived the v5.2.1→v5.3.0 bump and would fail a correct server.
import re as _re

SERVER_VERSION = _re.search(
    r'^PIPELINE_VERSION\s*=\s*"([^"]+)"', SERVER.read_text(encoding="utf-8"), _re.M
).group(1)
assert _re.fullmatch(r"\d+\.\d+\.\d+", SERVER_VERSION), SERVER_VERSION

SINHALA_SRT = (
    "1\n00:00:01,000 --> 00:00:03,500\nආයුබෝවන් ලොව! මෙය පරීක්ෂණයකි.\n\n"
    "2\n00:00:04,000 --> 00:00:06,000\nදෙවන පේළිය\n"
)

_proc = None


def _start_server():
    global _proc
    # clean slate: no stale tokens from earlier runs
    if STORE.exists():
        shutil.rmtree(STORE)
    env = dict(os.environ)
    _proc = subprocess.Popen(
        [sys.executable, str(SERVER), "--port", str(PORT), "--host", "127.0.0.1"],
        stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, env=env,
    )
    for _ in range(50):
        try:
            urllib.request.urlopen(BASE + "/gemini-test", timeout=2).read()
            return
        except Exception:
            time.sleep(0.1)
    raise RuntimeError("server did not come up")


def _stop_server():
    global _proc
    if _proc:
        _proc.terminate()
        try:
            _proc.wait(timeout=5)
        except subprocess.TimeoutExpired:
            _proc.kill()
        _proc = None


def get(path, headers=None):
    req = urllib.request.Request(BASE + path, headers=headers or {})
    with urllib.request.urlopen(req, timeout=10) as r:
        return r.status, dict(r.headers), r.read()


def post(path, body, headers=None):
    data = json.dumps(body).encode() if isinstance(body, dict) else body
    h = {"Content-Type": "application/json"}
    h.update(headers or {})
    req = urllib.request.Request(BASE + path, data=data, headers=h)
    with urllib.request.urlopen(req, timeout=15) as r:
        return r.status, r.read()


class TestRealHttpDelivery(unittest.TestCase):
    """BUG #1's exact failure mode, tested for real: publish → GET → must be HTTP 200
    with real Sinhala cue content (never 404, never a Service-Worker cache)."""

    @classmethod
    def setUpClass(cls):
        _start_server()

    @classmethod
    def tearDownClass(cls):
        _stop_server()

    def test_01_publish_returns_real_srt_url(self):
        status, body = post("/api/publish-srt", {"text": SINHALA_SRT})
        self.assertEqual(status, 200)
        j = json.loads(body)
        self.assertTrue(j["ok"], j)
        self.assertTrue(j["url"].endswith(".srt"), j["url"])
        self.assertTrue(j["url"].startswith("http://127.0.0.1:8766/sub/"), j["url"])
        self.assertEqual(j["cues"], 2, j)

    def test_02_get_sub_returns_real_http_200_sinhala(self):
        _, body = post("/api/publish-srt", {"text": SINHALA_SRT})
        url = json.loads(body)["url"]
        path = url.replace(BASE, "")
        status, headers, data = get(path)
        self.assertEqual(status, 200, f"THE FATAL BUG would be here: got {status}")
        self.assertIn("application/x-subrip", headers.get("Content-Type", ""))
        self.assertIn("charset=utf-8", headers.get("Content-Type", ""))
        self.assertEqual(headers.get("Access-Control-Allow-Origin"), "*")
        text = data.decode("utf-8")
        self.assertIn("ආයුබෝවන්", text)
        self.assertIn("-->", text)
        self.assertTrue(text.startswith("1\n"), "cue numbering intact")

    def test_03_get_by_full_url_through_plain_http(self):
        # exactly what ExoPlayer's DefaultDataSource does: a plain Java HTTP GET on the full URL
        _, body = post("/api/publish-srt", {"text": SINHALA_SRT})
        url = json.loads(body)["url"]
        with urllib.request.urlopen(url, timeout=10) as r:
            self.assertEqual(r.status, 200)
            self.assertIn("ආයුබෝවන්", r.read().decode("utf-8"))

    def test_04_sha256_dedupe_same_content_same_token(self):
        _, b1 = post("/api/publish-srt", {"text": SINHALA_SRT})
        _, b2 = post("/api/publish-srt", {"text": SINHALA_SRT})
        self.assertEqual(json.loads(b1)["token"], json.loads(b2)["token"])

    def test_05_publish_b64_zip_upload(self):
        # a local .zip upload (Baiscope-style): best entry extracted, junk skipped
        buf = io.BytesIO()
        with zipfile.ZipFile(buf, "w") as z:
            z.writestr("__MACOSX/._junk", "junkjunkjunk")
            z.writestr("Subs/Nested/Breaking.si.srt", SINHALA_SRT)
            z.writestr("info.nfo", "nfo")
        _, body = post("/api/publish-srt", {"b64": base64.b64encode(buf.getvalue()).decode()})
        j = json.loads(body)
        self.assertTrue(j["ok"], j)
        status, _, data = get(j["url"].replace(BASE, ""))
        self.assertEqual(status, 200)
        text = data.decode("utf-8")
        self.assertIn("ආයුබෝවන්", text)
        self.assertNotIn("junkjunkjunk", text)

    def test_06_publish_b64_gz_upload(self):
        gz = gzip.compress(SINHALA_SRT.encode("utf-8"))
        _, body = post("/api/publish-srt", {"b64": base64.b64encode(gz).decode()})
        j = json.loads(body)
        self.assertTrue(j["ok"], j)
        _, _, data = get(j["url"].replace(BASE, ""))
        self.assertIn("ආයුබෝවන්", data.decode("utf-8"))

    def test_07_multipart_file_upload(self):
        boundary = "----sibridge"
        parts = (
            f"--{boundary}\r\n"
            f'Content-Disposition: form-data; name="file"; filename="si.srt"\r\n'
            f"Content-Type: application/x-subrip\r\n\r\n"
        ).encode() + SINHALA_SRT.encode("utf-8") + f"\r\n--{boundary}--\r\n".encode()
        req = urllib.request.Request(
            BASE + "/api/publish-srt", data=parts,
            headers={"Content-Type": f"multipart/form-data; boundary={boundary}"},
        )
        with urllib.request.urlopen(req, timeout=10) as r:
            j = json.loads(r.read())
        self.assertTrue(j["ok"], j)
        self.assertEqual(j["cues"], 2, j)

    def test_08_unknown_token_is_404_but_published_never(self):
        try:
            get("/sub/0000000000000000.srt")
            self.fail("unknown token must 404")
        except urllib.error.HTTPError as e:
            self.assertEqual(e.code, 404)
        # the published one still 200
        _, body = post("/api/publish-srt", {"text": SINHALA_SRT})
        status, _, _ = get(json.loads(body)["url"].replace(BASE, ""))
        self.assertEqual(status, 200)

    def test_09_bad_publish_rejected(self):
        try:
            post("/api/publish-srt", {"text": "<html>not a subtitle</html>"})
            self.fail("non-subtitle must be rejected")
        except urllib.error.HTTPError as e:
            self.assertEqual(e.code, 400)

    def test_10_index_json_dynamic_with_live_host(self):
        status, _, data = get("/index.json")
        self.assertEqual(status, 200)
        j = json.loads(data)
        types = [s["type"] for s in j["sources"]]
        self.assertIn("sites", types)
        self.assertIn("deeplinks", types)
        self.assertIn("playlist", types)  # v5: the Sri Lanka TV playlist
        # bridge-generated sources carry the live host; the Sri Lanka TV
        # references are the user's live https raw.githubusercontent URLs
        sl_base = "https://raw.githubusercontent.com/dictationb1/srilanka-anantplay/main"
        for s in j["sources"]:
            self.assertNotIn("YOUR-HOST", s["url"])
            if str(s["id"]).startswith("sl-"):
                self.assertTrue(s["url"].startswith(sl_base), s["url"])
            else:
                self.assertIn(f"http://127.0.0.1:{PORT}", s["url"])
        # v2.27.1 strict parseIndex: zero duplicate ids/urls, known types only
        ids = [s["id"] for s in j["sources"]]
        urls = [s["url"] for s in j["sources"]]
        self.assertEqual(len(ids), len(set(ids)), ids)
        self.assertEqual(len(urls), len(set(urls)), urls)
        for s in j["sources"]:
            self.assertIn(s["type"], ("sites", "playlist", "deeplinks", "events"))
            self.assertTrue(s.get("name"))
        sl_tv = next(s for s in j["sources"] if s["id"] == "sl-iptv-all")
        self.assertEqual(sl_tv["url"], sl_base + "/srilanka_category.m3u")
        self.assertEqual(sl_tv["languages"], sl_base + "/srilanka_language.m3u")
        sl_sites = next(s for s in j["sources"] if s["id"] == "sl-official-live-sites")
        self.assertEqual(sl_sites["url"], sl_base + "/srilanka_sites.json")

    def test_11_sites_and_deeplinks_json(self):
        status, _, data = get("/sites.json")
        self.assertEqual(status, 200)
        sites = json.loads(data)
        self.assertIn("rows", sites)
        # AnantPlay v2.23.1: Sites.merge reads rows.<Cats.KEYS>; `index` must be a real boolean
        self.assertIn("more", sites["rows"])
        row = sites["rows"]["more"][0]
        self.assertIsInstance(row["index"], bool)
        self.assertTrue(row["index"])
        self.assertEqual(row["url"], f"{BASE}/")
        self.assertIn("Sinhala", sites["languages"])
        status, _, data = get("/deeplinks.json")
        j = json.loads(data)
        # deeplinks.json is keyed by hostname (Sites.hostOf), not a flat template object
        self.assertEqual(list(j.keys()), ["127.0.0.1"], list(j.keys()))
        host = j["127.0.0.1"]
        self.assertEqual(host["movie"], f"{BASE}/?type=movie&tmdb={{tmdb}}&imdb={{imdb}}")
        self.assertEqual(host["episode"], f"{BASE}/?type=tv&tmdb={{tmdb}}&imdb={{imdb}}&s={{season}}&e={{episode}}")

    def test_12_bridge_ui_served(self):
        status, _, data = get("/")
        self.assertEqual(status, 200)
        self.assertIn("AnantPlay Sinhala/Tamil Subtitle Bridge v5".encode(), data)
        status, _, _ = get("/app.js")
        self.assertEqual(status, 200)
        status, _, _ = get("/style.css")
        self.assertEqual(status, 200)

    def test_13_search_validates_imdb(self):
        try:
            get("/api/search?imdb=zzz")
            self.fail("bad imdb must 400")
        except urllib.error.HTTPError as e:
            self.assertEqual(e.code, 400)

    def test_14_cors_preflight(self):
        req = urllib.request.Request(BASE + "/api/publish-srt", method="OPTIONS")
        with urllib.request.urlopen(req, timeout=5) as r:
            self.assertEqual(r.status, 204)
            self.assertEqual(r.headers.get("Access-Control-Allow-Origin"), "*")

    def test_15_gemini_test_health(self):
        status, _, data = get("/gemini-test")
        self.assertEqual(status, 200)
        self.assertTrue(json.loads(data)["ok"])

    # ── security regressions (Gate 4, parity with the Worker) ──────────────
    def _post_status(self, path, body):
        try:
            post(path, body)
            return 200
        except urllib.error.HTTPError as e:
            return e.code

    def test_16_fetch_sub_blocks_ssrf(self):
        # loopback, link-local metadata, RFC1918, non-allowlisted host, non-http scheme
        for bad in (
            f"{BASE}/index.json",                       # loopback, same server
            "http://127.0.0.1:8766/index.json",
            "http://169.254.169.254/latest/meta-data/",
            "http://10.0.0.5/x.srt",
            "http://192.168.1.10/x.srt",
            "https://evil.example/x.srt",
            "ftp://dl.opensubtitles.org/x.zip",
            "file:///etc/passwd",
        ):
            self.assertEqual(self._post_status("/api/fetch-sub", {"url": bad}), 400, bad)

    def test_17_fetch_sub_allows_provider_hosts(self):
        # a legitimate provider URL must pass the guard (it then fails on the network,
        # which is a 502 — anything but the 400 the SSRF guard returns)
        status = self._post_status("/api/fetch-sub", {"url": "https://dl.subdl.com/subtitle/none.zip"})
        self.assertIn(status, (502, 200), status)

    def test_18_publish_size_cap(self):
        huge = "1\n00:00:01,000 --> 00:00:02,000\n" + ("x" * (2 * 1024 * 1024 + 4096)) + "\n"
        self.assertEqual(self._post_status("/api/publish-srt", {"text": huge}), 413)

    def test_19_bad_token_is_404_and_published_still_200(self):
        # the route regex is ^[0-9a-f]{16}$, so a malformed token never reaches storage
        try:
            get("/sub/" + "Z" * 16 + ".srt")
            self.fail("non-hex token must be rejected")
        except urllib.error.HTTPError as e:
            self.assertEqual(e.code, 404)
        _, body = post("/api/publish-srt", {"text": SINHALA_SRT})
        status, headers, _ = get(json.loads(body)["url"].replace(BASE, ""))
        self.assertEqual(status, 200)
        self.assertEqual(headers.get("X-Content-Type-Options"), "nosniff")

    def test_20_head_request_on_srt(self):
        _, body = post("/api/publish-srt", {"text": SINHALA_SRT})
        path = json.loads(body)["url"].replace(BASE, "")
        req = urllib.request.Request(BASE + path, method="HEAD")
        with urllib.request.urlopen(req, timeout=5) as r:
            self.assertEqual(r.status, 200)
            self.assertIn("application/x-subrip", r.headers.get("Content-Type", ""))


if __name__ == "__main__":
    unittest.main(verbosity=2)


# ── v5: the one-URL AnantPlay contract on the local server ─────────────────────
class TestV5Routes(unittest.TestCase):
    """The manifest, the pure Stremio listing and the v5 human-token delivery."""

    @classmethod
    def setUpClass(cls):
        _start_server()

    @classmethod
    def tearDownClass(cls):
        _stop_server()

    def test_21_manifest_json(self):
        status, headers, data = get("/manifest.json")
        self.assertEqual(status, 200)
        m = json.loads(data)
        self.assertEqual(m["resources"], ["subtitles"])
        self.assertEqual(m["types"], ["movie", "series"])
        self.assertEqual(m["idPrefixes"], ["tt"])
        self.assertTrue(m["version"].startswith("5."))

    def test_22_pure_listing_shape(self):
        # Subs.find() sends NO query params — this is the exact path AnantPlay calls.
        # The upstream search is live (OpenSubtitles etc.); either it answers entries
        # or the network is unavailable — both are valid listing shapes (never an error).
        status, _, data = get("/subtitles/movie/tt0468569.json")
        self.assertEqual(status, 200)
        j = json.loads(data)
        self.assertIn("subtitles", j)
        self.assertIsInstance(j["subtitles"], list)
        for e in j["subtitles"]:
            self.assertIn(e["lang"], ("sin", "tam", "eng"), e)
            self.assertTrue(e["url"].startswith(BASE + "/sub/"))
            self.assertTrue(e.get("subtitleFileName"))
        # episode ids (tt:s:e) parse too
        status2, _, _ = get("/subtitles/series/tt0903747:1:2.json")
        self.assertEqual(status2, 200)
        # a bad id is an explicit 400 + empty list, never a 404 html body
        try:
            get("/subtitles/movie/notatt.json")
            self.fail("bad id must 400")
        except urllib.error.HTTPError as e:
            self.assertEqual(e.code, 400)
            self.assertEqual(json.loads(e.read()).get("subtitles"), [])

    def test_23_v5_human_token_roundtrip_and_cache(self):
        # a self-describing human token names ONE allowlisted upstream file; the
        # server SSRF-guards it, fetches it, publishes permanently and serves 200
        tok = _encode_v5({"k": "h", "u": "https://dl.opensubtitles.org/en/download/sub/v5-local-test.gz", "l": "sin"})
        try:
            status, headers, data = get("/sub/" + tok + ".srt")
            # the fixture does not exist upstream → a clean 502 (or 200 if some other
            # leg published it) — anything but a 400/500 crash
            self.assertIn(status, (200, 502))
        except urllib.error.HTTPError as e:
            self.assertIn(e.code, (502,), e.code)

    def test_24_v5_job_token_is_honest_501(self):
        # the zero-cloud local server cannot translate: a job token says so clearly
        tok = _encode_v5({"k": "job", "t": "movie", "i": "tt0468569", "s": 0, "e": 0, "l": "si"})
        try:
            get("/sub/" + tok + ".srt")
            self.fail("job token must 501")
        except urllib.error.HTTPError as e:
            self.assertEqual(e.code, 501)
            self.assertIn(b"Cloudflare Worker", e.read())

    def test_25_transcribe_without_key_is_501(self):
        body = json.dumps({"b64": base64.b64encode(b"fakeaudio12345678").decode(), "mime": "audio/mpeg"}).encode()
        try:
            post("/api/transcribe", body)
            self.fail("transcribe must 501 without a Groq key")
        except urllib.error.HTTPError as e:
            self.assertEqual(e.code, 501)
            self.assertIn(b"Groq", e.read())

    def test_26_transcribe_rejects_non_audio_and_bad_imdb(self):
        for payload, code in (
            ({"b64": base64.b64encode(b"x" * 20).decode(), "mime": "text/html"}, 415),
            ({"b64": base64.b64encode(b"x" * 20).decode(), "mime": "audio/mpeg", "imdb": "nope"}, 400),
            ({}, 400),
        ):
            with self.assertRaises(urllib.error.HTTPError) as ctx:
                post("/api/transcribe", json.dumps(payload).encode())
            self.assertEqual(ctx.exception.code, code, payload)


def _b64url(s: str) -> str:
    import base64 as _b
    return _b.urlsafe_b64encode(s.encode()).decode().rstrip("=")


def _encode_v5(payload) -> str:
    return "v5" + _b64url(json.dumps(payload))


# ── v5: /api/diag — the 1-tap Troubleshoot & Report system (Worker parity) ─────
class TestDiagRoutes(unittest.TestCase):
    """Real-HTTP proof of the diagnostic log: shape, the bounded ring, the
    dry probe and the ZERO-secret-leak guarantee (with fake keys planted in
    the server environment)."""

    # assembled at runtime: no key-shaped literal is ever tracked (secret scan)
    FAKE_GROQ = "gsk_" + "fakefakefakefakefakefakefake01234567"
    FAKE_SUBDL = "subdl-fake-key-0123456789abcdef"

    @classmethod
    def setUpClass(cls):
        os.environ["GROQ_API_KEY"] = cls.FAKE_GROQ
        os.environ["SUBDL_API_KEY"] = cls.FAKE_SUBDL
        _start_server()

    @classmethod
    def tearDownClass(cls):
        _stop_server()
        os.environ.pop("GROQ_API_KEY", None)
        os.environ.pop("SUBDL_API_KEY", None)

    def test_27_diag_shape_and_9_adapters(self):
        status, headers, data = get("/api/diag")
        self.assertEqual(status, 200)
        self.assertIn("no-store", headers.get("Cache-Control", ""))
        j = json.loads(data)
        self.assertTrue(j["ok"])
        # read from the server's single source of truth, never a hard-coded literal
        # (a stale literal here is exactly how v5.2.1 assertions outlived the v5.3 bump)
        self.assertEqual(j["version"], SERVER_VERSION)
        self.assertFalse(j["runtime"]["kvBound"])
        self.assertFalse(j["runtime"]["aiBound"])
        ids = [s["id"] for s in j["sources"]]
        self.assertEqual(ids, ["piratelk", "zoom", "baiscope", "subz", "opensubsLegacy",
                               "opensubsStremio", "thesubtitledb", "subdl", "subsource"])
        self.assertTrue(j["privacy"]["scrubbed"])
        self.assertLessEqual(len(j["events"]), 25)
        self.assertEqual(j["limits"]["ringCap"], 25)
        self.assertTrue(j["whisper"]["groq"])  # the planted env key is CONFIGURED…
        self.assertIn("providers", j["translation"])

    def test_28_diag_zero_secret_leak(self):
        _, _, data = get("/api/diag?probe=tt0468569")
        text = data.decode("utf-8")
        self.assertNotIn(self.FAKE_GROQ, text)      # …but its VALUE never appears
        self.assertNotIn(self.FAKE_SUBDL, text)
        self.assertNotIn("gsk_", text)
        self.assertNotIn("Bearer ", text)
        self.assertNotIn("127.0.0.1:8766/api/diag?probe", text)  # no request echo beyond input

    def test_29_diag_probe_imdb(self):
        status, _, data = get("/api/diag?probe=tt0468569")
        self.assertEqual(status, 200)
        j = json.loads(data)
        p = j["probe"]
        self.assertEqual(p["resolved"]["imdb"], "tt0468569")
        legs = {l["id"]: l for l in p["legs"]}
        self.assertIn("opensubsLegacy", legs)
        self.assertIn(legs["opensubsLegacy"]["status"], ("ok", "empty", "error"))
        self.assertIn(legs["subdl"]["status"], ("ok", "empty", "error"))  # env key set → runs
        self.assertEqual(legs["zoom"]["status"], "skipped")               # worker-only adapter
        self.assertEqual(p["anantPlayBudget"]["retryBudgetSec"], 35)
        self.assertTrue(p["anantPlayBudget"]["satisfied"])
        for leg in p["legs"]:
            self.assertIsInstance(leg["ms"], int)

    def test_30_diag_probe_channel_name_graceful(self):
        status, _, data = get("/api/diag?probe=Rupavahini")
        self.assertEqual(status, 200)
        p = json.loads(data)["probe"]
        self.assertIsNone(p["resolved"])
        self.assertIn("Sri Lanka TV index", p["note"])

    def test_31_health_and_status_parity(self):
        status, _, data = get("/health")
        self.assertEqual(status, 200)
        h = json.loads(data)
        self.assertTrue(h["ok"])
        self.assertEqual(h["version"], SERVER_VERSION)
        self.assertEqual(len(h["sources"]), 9)
        status, _, data = get("/api/status")
        self.assertEqual(status, 200)
        s = json.loads(data)
        self.assertEqual(s["storage"], "local-disk")
        self.assertTrue(s["secrets"]["groq"])
        self.assertEqual(s["whisper"]["maxTranscribeBytes"], 10 * 1024 * 1024)

    def test_32_ring_bounded_under_load(self):
        # each /api/search records 3 source events; 12 searches = 36 events
        for _ in range(12):
            try:
                get("/api/search?imdb=tt0133093")
            except Exception:
                pass
        _, _, data = get("/api/diag")
        j = json.loads(data)
        self.assertLessEqual(len(j["events"]), 25)
        self.assertGreaterEqual(len(j["events"]), 1)
        # newest first
        ts = [e["t"] for e in j["events"]]
        self.assertEqual(ts, sorted(ts, reverse=True))


if __name__ == "__main__":
    unittest.main()
