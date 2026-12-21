"""Run the release scripts without contacting a daemon or a live instance."""

import os
from pathlib import Path
import shutil
import subprocess
import tempfile
import unittest


ROOT = Path(__file__).resolve().parents[2]
DOCKER = """#!/bin/bash
set -eu
tag=${NANIKA_IMAGE_TAG:-v0.1.0}
echo "$tag $*" >> "$TRACE"
case "$1 $2" in
  'compose config')
    printf '{"services":{"backend":{"environment":{"NANIKA_DEPLOYMENT_MODE":"%s","NANIKA_INSTANCE_URL":"https://app.test","NANIKA_UPLOAD_ORIGIN":"%s","PUBSHARE_ENABLED":"false"},"image":"api:%s"},"frontend":{"image":"ui:%s-%s"}}}' "$MODE" "$UPLOAD" "$tag" "$tag" "$MODE";;
  'compose ps') echo "$4";;
  'inspect --format')
    if [[ "$3" == *Config.Image* ]]; then echo "ui:old-$RUNNING"; else echo "sha-$4"; fi;;
  'image inspect')
    if [[ "$4" == *org.nanika.profile* ]]; then echo "${LABEL_PROFILE-$MODE}"
    elif [[ "$5" == ui:* ]]; then echo "${UI_FORMAT-nani-60-recovery-blake3}"
    else echo "${API_FORMAT-nani-60-recovery-blake3}"; fi;;
  'compose run') exit "${SCHEMA_ERROR:-0}";;
esac
"""
CURL = """#!/bin/bash
set -eu
echo "curl $*" >> "$TRACE"
case "$*" in
  *api/config*) echo '{"pubshare_enabled":false,"upload_origin":"https://upload.test"}';;
  *pubshare/config*) echo 503;;
  *batch-create*) echo 401;;
  *nanika-smoke.invalid*) echo 403;;
  *OPTIONS*) printf 'HTTP/2 204\\naccess-control-allow-headers: authorization\\naccess-control-allow-origin: https://app.test\\n';;
  *__nanika_smoke_missing__*) echo 404;;
  *) echo 200;;
esac
"""


@unittest.skipUnless(shutil.which("bash"), "requires bash")
class DeployScriptTests(unittest.TestCase):
    def deploy(self, mode, action, expected=0, **extra):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            scripts = root / "deploy/prod"
            scripts.mkdir(parents=True)
            for name in ("deploy.sh", "smoke.sh"):
                shutil.copy(ROOT / "deploy/prod" / name, scripts)
            (root / ".env").touch()
            for name, text in (("docker", DOCKER), ("curl", CURL)):
                (root / name).write_text(text)
                (root / name).chmod(0o700)
            trace = root / "trace"
            env = dict(PATH=tmp + os.pathsep + os.environ["PATH"], TRACE=str(trace),
                       MODE=mode, RUNNING=mode, UPLOAD="https://upload.test")
            env.update(extra)
            result = subprocess.run(["bash", "deploy/prod/deploy.sh", action], cwd=root,
                                    env=env, timeout=15, capture_output=True, text=True)
            self.assertEqual(result.returncode, expected, result.stderr)
            return trace.read_text()

    def test_build_pull_and_rollback_use_the_same_profile_and_check_schema(self):
        for mode in ("public", "self-hosted"):
            for action in ("build", "pull", "rollback"):
                with self.subTest(mode=mode, action=action):
                    trace = self.deploy(mode, action)
                    tag = "rollback-" + mode
                    if action == "rollback":
                        self.assertIn(f" api:{tag}\n", trace)
                        self.assertIn(f" ui:{tag}-{mode}\n", trace)
                        self.assertNotIn("image tag", trace)
                        self.assertIn(f"{tag} compose up -d --no-deps", trace)
                    else:
                        self.assertIn(f"image tag sha-backend api:{tag}", trace)
                        self.assertIn(f"image tag sha-frontend ui:{tag}-{mode}", trace)
                        self.assertIn(f"compose {action} backend frontend", trace)
                    self.assertLess(trace.index("--check-schema"), trace.index("compose up -d --no-deps"))
                    self.assertIn("https://app.test/backend/ready", trace)
                    self.assertIn("https://upload.test/backend/folders/batch-create", trace)

    def test_refuses_profile_mismatch_and_same_host(self):
        for extra in ({"RUNNING": "self-hosted"}, {"UPLOAD": "https://APP.test.:9443"}):
            trace = self.deploy("public", "pull", expected=1, **extra)
            self.assertNotIn("image tag", trace)
            self.assertNotIn("compose pull", trace)

    def test_failed_schema_check_stops_replacement(self):
        trace = self.deploy("public", "rollback", expected=3, SCHEMA_ERROR="3")
        self.assertNotIn("compose up", trace)
        self.assertNotIn("curl", trace)

    def test_checks_physical_format_and_profile_before_replacement(self):
        for action in ("rollback", "build", "pull"):
            for extra in ({"API_FORMAT": ""}, {"UI_FORMAT": "other"}, {"LABEL_PROFILE": "self-hosted"}):
                with self.subTest(action=action, extra=extra):
                    trace = self.deploy("public", action, expected=1, **extra)
                    self.assertNotIn("compose up", trace)
                    self.assertNotIn("curl", trace)

    def test_both_runtime_images_match_the_format_gate(self):
        for path in ("Dockerfile", "frontend/Dockerfile"):
            runtime = (ROOT / path).read_text().rsplit("FROM ", 1)[-1]
            self.assertIn('org.nanika.nani-format="nani-60-recovery-blake3"', runtime)
