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
ARENA = ROOT / ".github" / "workflows" / "arena-verify.yml"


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


class TestArenaVerifyWorkflow(unittest.TestCase):
    """The extra verification workflow is itself under test: it must stay
    loadable, secret-free, minimal-permission and complete (build + browser +
    emulator), otherwise the emulator/APK proof silently disappears."""

    def test_10_yaml_loads_with_all_five_jobs(self):
        import yaml
        doc = yaml.safe_load(ARENA.read_text(encoding="utf-8"))
        self.assertIsInstance(doc, dict)
        # v5.3 adds the live-batch job: the SAME locked 30 titles measured
        # against production (BEFORE) before the fixed worker serves them (AFTER).
        for job in ("bridge-tests", "live-batch", "browser", "android-build", "android-emulator"):
            self.assertIn(job, doc["jobs"], job)

    def test_11_every_job_has_a_timeout(self):
        import yaml
        doc = yaml.safe_load(ARENA.read_text(encoding="utf-8"))
        for name, job in doc["jobs"].items():
            self.assertIn("timeout-minutes", job, name)

    def test_12_minimal_permissions_and_zero_secrets(self):
        import yaml
        doc = yaml.safe_load(ARENA.read_text(encoding="utf-8"))
        self.assertEqual(doc.get("permissions"), {"contents": "read"})
        text = ARENA.read_text(encoding="utf-8")
        self.assertNotIn("secrets.", text)
        self.assertNotIn("cloudflare", text.lower())

    def test_13_pinned_actions_and_three_triggers(self):
        import yaml
        text = ARENA.read_text(encoding="utf-8")
        doc = yaml.safe_load(text)
        # every `uses:` must carry an explicit version (no @main/@latest)
        for m in re.finditer(r"uses:\s*(\S+)", text):
            ref = m.group(1)
            self.assertRegex(ref, r"@v\d+", ref)
            self.assertNotIn("@main", ref)
        on = doc.get(True) or doc.get("on")
        for trigger in ("push", "pull_request", "workflow_dispatch"):
            self.assertIn(trigger, on, trigger)
        for trigger in ():
            self.assertIn(trigger, on, trigger)

    def test_14_emulator_job_installs_the_patched_apk(self):
        text = ARENA.read_text(encoding="utf-8")
        # the emulator job must consume the build job's artifact and install it
        self.assertIn("needs: android-build", text)
        # the emulator must install a PATCHED TEST build; the exact path is
        # located at run time (upload-artifact layouts are not worth guessing)
        self.assertIn("adb install -r \"$APK\"", text)
        self.assertIn("AnantPlay-Android-test.apk", text)
        self.assertIn("tests/emulator/arena_emulator_scenarios.mjs", text)

    def test_15_build_job_applies_all_eight_patches(self):
        text = ARENA.read_text(encoding="utf-8")
        self.assertIn('for p in "$GITHUB_WORKSPACE"/pr-patch/0*.patch', text)
        # both an unpatched and a patched build must happen (the pair is the proof)
        self.assertIn("Build UNPATCHED APK", text)
        self.assertIn("Build PATCHED APK", text)
        # patch 07 (player fallback) and patch 08 (x86_64 warp) must be PROVEN:
        # applied to the source tree AND shipped in the APK's native libs.
        self.assertIn("addSubtitleChain", text)
        self.assertIn("lib/x86_64/libwarp.so", text)
        self.assertIn("warp/build.sh", text)

    def test_16_generated_artifact_gate_present_and_no_key_literals(self):
        text = ARENA.read_text(encoding="utf-8")
        self.assertIsNone(re.search(r"AIza[0-9A-Za-z_-]{20,}|gsk_[0-9A-Za-z_-]{20,}", text))
        # the workflow must actively BLOCK generated artifacts (the FIXED_REPO
        # upload shipped a .pyc; this gate makes that impossible to repeat)
        self.assertIn("__pycache__", text)
        self.assertIn(".pyc$", text)
        self.assertIn("generated-artifact", text)

    def test_17_emulator_script_is_posix_sh(self):
        """Every emulator shell block runs under /usr/bin/sh.
        A bashism there fails as a bare exit code 2 with no output (which is
        exactly how the first emulator run died)."""
        import yaml
        doc = yaml.safe_load(ARENA.read_text(encoding="utf-8"))
        steps = doc["jobs"]["android-emulator"]["steps"]
        boot = next(s for s in steps if "Boot the emulator" in s.get("name", ""))
        scnearios = next(s for s in steps if "run the bridge scenarios" in s.get("name", ""))
        script = boot["run"] + "\n" + scnearios["run"]
        for bashism in ("PIPESTATUS", "[[ ", "]]", "set -o pipefail", "${BASH_SOURCE"):
            self.assertNotIn(bashism, script, bashism)
        # the scenario step must produce a log the upload step can collect
        self.assertIn("emulator-scenarios.log", script)
        # the emulator step must not depend on a third-party action's opaque log
        joined = ARENA.read_text(encoding="utf-8")
        self.assertNotIn("android-emulator-runner", joined)
        self.assertIn("emulator-scenarios.log", ARENA.read_text(encoding="utf-8"))

    def test_18_after_acceptance_lab_is_a_hard_gate(self):
        """The v5.3 owner-report lab must RUN in CI and FAIL the job; the old
        workflow only syntax-checked the labs, so a 3-assertion regression like
        the 5.2.1 pin could ship green."""
        text = ARENA.read_text(encoding="utf-8")
        self.assertIn("lab/verify_owner_report_v53.mjs", text)
        # it must be executed (not merely node --check'd) and its failures must
        # be re-emitted as an annotation before the step exits non-zero
        self.assertIn("after-acceptance", text.lower())
        self.assertNotIn("node --check lab/verify_owner_report_v53.mjs 2>&1 | tail", text)

    def test_19_live_before_batch_uses_the_locked_title_list(self):
        text = ARENA.read_text(encoding="utf-8")
        self.assertIn("lab/verify_live_batch30.mjs", text)
        self.assertIn("tests/browser/live_production.mjs", text)
        lab = (ROOT / "lab" / "verify_live_batch30.mjs").read_text(encoding="utf-8")
        self.assertIn("acceptance-titles.mjs", lab)
        titles = (ROOT / "lab" / "acceptance-titles.mjs").read_text(encoding="utf-8")
        # the locked list: 15 movies + 10 series + 5 anime, same ids both halves
        for imdb in ("tt0111161", "tt15239678", "tt1630029", "tt10366206", "tt9362722",
                     "tt7286456", "tt3581920", "tt6468322", "tt10919420", "tt9335498"):
            self.assertIn(imdb, titles, imdb)
        self.assertIn("ACCEPT_MOVIES", titles)
        self.assertIn("PROD_ORIGIN", titles)

    def test_20_every_job_publishes_its_evidence_as_annotations(self):
        """Artifact blobs are unreachable from the repository's automation, so a
        green badge is not evidence: every job must re-emit a ::notice carrying
        its measured result."""
        text = ARENA.read_text(encoding="utf-8")
        for marker in ("::notice title=node-suite-green", "::notice title=after-acceptance-green",
                       "::notice title=live-before-summary", "::notice title=browser-pass",
                       "::notice title=screenshot-audit", "::notice title=apk-abi-green",
                       "::notice title=emulator-summary"):
            self.assertIn(marker, text, marker)
        # and nothing may DEPLOY: every wrangler deploy invocation must be a dry
        # run, and no publish/versions-upload/API-token path may appear at all.
        for line in text.splitlines():
            if re.search(r"wrangler\s+(deploy|publish|versions\s+upload)\b", line) and not line.lstrip().startswith("#"):
                self.assertIn("--dry-run", line, line)
        lowered = text.lower()
        for forbidden in ("cloudflare_api_token", "cf_api_token"):
            self.assertNotIn(forbidden, lowered, forbidden)
