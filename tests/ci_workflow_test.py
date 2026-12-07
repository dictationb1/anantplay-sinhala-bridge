"""CI workflow validation (a standing gate, not a one-off check):

  · .github/workflows/ci.yml must be loadable with yaml.safe_load
  · the workflow needs NO secrets to run green (zero required secrets)
  · the repo tracks ZERO deploy archives except the synthetic test fixture
  · every gate the release relies on is actually wired into CI
    (npm ci, syntax, run-all, the python suite, wrangler --dry-run,
     the live workerd labs and the AnantPlay v2.27.1 patch apply-checks)

Run: python3 -m unittest discover -s tests -p 'ci_workflow_test.py' -v
"""
import re
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
CI = ROOT / ".github" / "workflows" / "ci.yml"


class TestCiWorkflow(unittest.TestCase):
    def test_01_yaml_safe_load(self):
        import yaml
        doc = yaml.safe_load(CI.read_text(encoding="utf-8"))
        self.assertIsInstance(doc, dict)
        self.assertIn("jobs", doc)
        self.assertIn("test", doc["jobs"])
        self.assertIn("live-labs", doc["jobs"])

    def test_02_zero_secrets_required(self):
        text = CI.read_text(encoding="utf-8")
        # no secrets are read by any step, and none are echoed
        self.assertNotIn("secrets.", text)
        # no raw provider key literal is ever required or committed (Gate 1):
        # Google/Gemini AIza… AND Groq gsk_… — every key is env-only
        for tracked in ROOT.rglob("*"):
            if "node_modules" in tracked.parts or ".git" in tracked.parts or ".wrangler" in tracked.parts:
                continue
            if tracked.is_file() and tracked.suffix in (".js", ".mjs", ".py", ".md", ".toml", ".yml", ".json"):
                self.assertIsNone(
                    re.search(r"AIza[0-9A-Za-z_-]{20,}|gsk_[0-9A-Za-z_-]{20,}",
                              tracked.read_text(encoding="utf-8", errors="ignore")),
                    f"a raw AIza…/gsk_… key literal is tracked in {tracked}",
                )
        # wrangler.toml: zero UNCOMMENTED *_KEY = "literal" assignments
        wrangler = (ROOT / "wrangler.toml").read_text(encoding="utf-8")
        for line in wrangler.splitlines():
            self.assertIsNone(
                re.match(r'^\s*[^#\s].*_KEY(_HEAD|_TAIL)?\s*=\s*"[^"]{8,}"', line),
                f"an uncommented key literal assignment is tracked: {line[:60]}",
            )

    def test_03_zero_tracked_archives_except_the_fixture(self):
        import subprocess
        out = subprocess.run(
            ["git", "ls-files", "*.zip"], cwd=ROOT, capture_output=True, text=True, check=True,
        ).stdout.split()
        self.assertEqual(out, ["tests/fixtures/pack.zip"], out)
        self.assertTrue((ROOT / "tests" / "fixtures" / "pack.zip").exists())

    def test_04_every_release_gate_is_wired_into_ci(self):
        text = CI.read_text(encoding="utf-8")
        for needle in (
            "npm ci --no-audit --no-fund",
            "node --check worker/src/sources.js",
            "node --check worker/src/transcribe.js",
            "node --check worker/src/diag.js",
            "node --check worker/src/ring.js",
            "node tests/run-all.js",
            "python3 -m unittest discover -s tests -p '*_test.py'",
            "local_server_test.py",
            "ci_workflow_test.py",
            "gsk_[0-9A-Za-z_-]{20,}",
            "wrangler deploy --dry-run",
            "node lab/verify_worker_v4_e2e.mjs",
            "node lab/verify_worker_v41_e2e.mjs",
            "node lab/verify_worker_v5_e2e.mjs",
            "git apply --check",
            "01-noto-sans-tamil-font",
            "02-http202-retry-extension",
            "03-year-aware-imdb-lookup",
            "04-year-scoped-remembered-picks",
            "05-subtitle-cache-ttl",
            "06-episode-parsing-boundaries",
            "node --check worker/src/identity.js",
            "node --check worker/src/timing.js",
            "node --check worker/src/guards.js",
            "node --check worker/src/trouble.js",
        ):
            self.assertIn(needle, text, needle)

    def test_05_patch_files_exist_and_target_v2_27_1_shapes(self):
        p1 = (ROOT / "pr-patch" / "01-noto-sans-tamil-font.patch").read_text(encoding="utf-8", errors="ignore")
        self.assertIn("NotoSansTamil-Regular.ttf", p1)
        self.assertIn("styleSubtitleTamil", p1)
        self.assertIn("NotoSansTamil-OFL.txt", p1)
        self.assertIn("THIRD_PARTY.md", p1)
        p2 = (ROOT / "pr-patch" / "02-http202-retry-extension.patch").read_text(encoding="utf-8", errors="ignore")
        self.assertIn("attempt < 3", p2)
        self.assertIn("45000L", p2)


if __name__ == "__main__":
    unittest.main()
