"""Exercise the release gate with a simulated Docker registry."""

import os
from pathlib import Path
import shutil
import subprocess
import tempfile
import unittest

ROOT = Path(__file__).resolve().parents[2]
DOCKER = r"""#!/usr/bin/env bash
set -eu
echo "$*" >> "$TRACE"
ref="${!#}"
case "$1 $2 $3" in
  'buildx imagetools inspect')
    # Supply a distinct platform digest under each candidate index.
    value=${ref##*:}
    printf '{"manifests":[{"platform":{"os":"linux","architecture":"amd64"},"digest":"sha256:%s0"}' "${value:0:63}"
    if [[ "${SHORT:-}" != "$value" ]]; then
      printf ',{"platform":{"os":"linux","architecture":"arm64"},"digest":"sha256:%s1"}' "${value:0:63}"
    fi
    echo ']}';;
  'image inspect --format')
    profile=public
    if [[ "$ref" == *:cccc* ]]; then profile=${PRIVATE_PROFILE-self-hosted}; fi
    printf '{"org.nanika.nani-format":"nani-60-recovery-blake3","org.nanika.profile":"%s","org.opencontainers.image.revision":"%s"}' "$profile" "${REVISION-$GITHUB_SHA}";;
  'pull --platform '*|'buildx imagetools create') ;;
  *) exit 9;;
esac
"""


@unittest.skipUnless(shutil.which("jq") and shutil.which("bash"), "requires jq and bash")
class PromoteImagesTests(unittest.TestCase):
    def run_release(self, success=True, **overrides):
        with tempfile.TemporaryDirectory() as tmp:
            binary = Path(tmp, "docker")
            binary.write_text(DOCKER)
            binary.chmod(0o700)
            trace = Path(tmp, "trace")
            trace.touch()
            env = dict(PATH=tmp + os.pathsep + os.environ["PATH"], TRACE=str(trace),
                       GITHUB_SHA="a" * 40, OWNER="Nanika", RELEASE_TAG="v1.2.3",
                       BACKEND="sha256:" + "a" * 64, PUBLIC_UI="sha256:" + "b" * 64,
                       PRIVATE_UI="sha256:" + "c" * 64)
            env.update(overrides)
            result = subprocess.run(["bash", "deploy/promote-images.sh"], cwd=ROOT,
                                    env=env, timeout=15, capture_output=True, text=True)
            self.assertEqual(result.returncode == 0, success, result.stderr)
            return trace.read_text()

    def test_every_candidate_and_architecture_checked_before_promotion(self):
        trace = self.run_release()
        self.assertEqual(trace.split("imagetools create")[0].count("image inspect"), 6)
        self.assertEqual(trace.count("imagetools create"), 12)
        for tag in ("v1.2.3", "v1.2", "latest"):
            self.assertIn("nanika-frontend:" + tag + "-self-hosted", trace)
            self.assertIn("nanika-frontend:" + tag + "-public", trace)
            self.assertIn("nanika-backend:" + tag + " ", trace)
        self.assertIn("nanika-backend:latest ", trace.splitlines()[-1])

    def test_no_public_tags_when_last_candidate_is_incomplete(self):
        for changes in (dict(SHORT="c" * 64), dict(PRIVATE_UI=""), dict(PRIVATE_PROFILE="public"),
                        dict(REVISION="wrong"), dict(RELEASE_TAG="v1.2.3-self-hosted")):
            with self.subTest(changes=changes):
                self.assertNotIn("imagetools create", self.run_release(False, **changes))
