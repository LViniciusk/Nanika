import json
import os
from pathlib import Path
import shutil
import signal
import subprocess
import sys
import tempfile
import time
import unittest


ENTRYPOINT = Path(__file__).resolve().parents[2] / "deploy/dev/backend-entrypoint.sh"

FAKE_CMAKE = """
import json
import os
from pathlib import Path
import sys
import time

root = Path(os.environ["TEST_DEV_ROOT"])
source = Path("src/sample.cpp").read_text()
manifest = Path("CMakeLists.txt").read_text()
with (root / "builds").open("a") as log:
    print(json.dumps(sys.argv[1:]), file=log)
if source == "pending-error":
    (root / "compiling").touch()
    while not (root / "release-build").exists():
        time.sleep(0.02)
    sys.exit(1)
if manifest == "error":
    sys.exit(1)
binary = Path(sys.argv[2]) / "savebox_server"
server = root / "fake-server"
built_version = json.loads(Path("schema/authority.json").read_text())["version"]
binary.write_text(server.read_text().replace("BUILT_SCHEMA_VERSION", str(built_version)))
binary.chmod(0o755)
"""

FAKE_SERVER = """
import os
from pathlib import Path
import signal
import sys

root = Path(os.environ["TEST_DEV_ROOT"])
if sys.argv[1:] == ["--check-schema"]:
    sys.exit(0 if int((root / "db-version").read_text()) == BUILT_SCHEMA_VERSION else 1)

with (root / "servers").open("a") as log:
    print(os.getpid(), file=log)
signal.pause()
"""


@unittest.skipUnless(sys.platform.startswith("linux") and shutil.which("bash"), "Linux dev environment required")
class DevBackendEntrypointTest(unittest.TestCase):
    def setUp(self):
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        self.root = Path(directory.name)
        self.backend = self.root / "backend"
        for path in ("backend/src", "backend/include", "backend/schema", "backend/build", "deploy/dev", "bin"):
            (self.root / path).mkdir(parents=True)
        self.entrypoint = self.root / "deploy/dev/backend-entrypoint.sh"
        shutil.copyfile(ENTRYPOINT, self.entrypoint)
        (self.backend / "build/CMakeCache.txt").touch()
        self.source = self.backend / "src/sample.cpp"
        self.source.write_text("good")
        self.manifest = self.backend / "CMakeLists.txt"
        self.manifest.write_text("good")
        self.schema = self.backend / "schema/authority.json"
        self.schema.write_text('{"version":1}')
        (self.root / "db-version").write_text("1")
        for path, contents in (("bin/cmake", FAKE_CMAKE), ("fake-server", FAKE_SERVER)):
            executable = self.root / path
            executable.write_text(f"#!{sys.executable}\n{contents}")
            executable.chmod(0o755)

    def start(self):
        with (self.root / "entrypoint.log").open("wb") as log:
            process = subprocess.Popen(
                ["bash", str(self.entrypoint)],
                env={**os.environ, "PATH": f"{self.root / 'bin'}:{os.environ['PATH']}",
                     "TEST_DEV_ROOT": str(self.root), "NANIKA_BUILD_OTEL": "false"},
                stdout=log,
                stderr=subprocess.STDOUT,
                start_new_session=True,
            )
        self.addCleanup(self.stop, process)
        self.process = process

    def stop(self, process):
        (self.root / "release-build").touch()
        if process.poll() is None:
            process.terminate()
            try:
                process.wait(timeout=4)
            except subprocess.TimeoutExpired:
                os.killpg(process.pid, signal.SIGKILL)
                process.wait(timeout=4)

    def lines(self, file):
        path = self.root / file
        return path.read_text().splitlines() if path.exists() else []

    def wait_for(self, predicate):
        deadline = time.monotonic() + 8
        while self.process.poll() is None and time.monotonic() < deadline:
            if predicate():
                return
            time.sleep(0.02)
        self.fail("\n".join(self.lines("entrypoint.log")))

    def test_edit_during_a_failed_build_is_rebuilt_without_another_save(self):
        self.source.write_text("pending-error")
        self.start()
        self.wait_for(lambda: (self.root / "compiling").exists())
        self.source.write_text("fixed")
        (self.root / "release-build").touch()
        self.wait_for(lambda: len(self.lines("servers")) == 1)

        builds = [json.loads(line) for line in self.lines("builds")]
        self.assertEqual(len(builds), 2)
        for arguments in builds:
            self.assertEqual(arguments[2:4], ["--target", "savebox_server"])

    def test_failed_rebuild_preserves_the_server_until_a_successful_build(self):
        self.start()
        self.wait_for(lambda: len(self.lines("servers")) == 1)
        running = int(self.lines("servers")[0])
        self.manifest.write_text("error")
        self.wait_for(lambda: any("mantendo binario anterior" in line for line in self.lines("entrypoint.log")))
        os.kill(running, 0)

        replacement = self.manifest.with_suffix(".new")
        replacement.write_text("fixed")
        replacement.replace(self.manifest)
        self.wait_for(lambda: len(self.lines("servers")) == 2)
        self.assertNotEqual(int(self.lines("servers")[1]), running)
        with self.assertRaises(ProcessLookupError):
            os.kill(running, 0)

    def test_schema_authority_change_rebuilds_the_server(self):
        self.start()
        self.wait_for(lambda: len(self.lines("servers")) == 1)

        (self.root / "db-version").write_text("2")
        self.schema.write_text('{"version":2}')

        self.wait_for(lambda: len(self.lines("servers")) == 2)
        self.assertEqual(len(self.lines("builds")), 2)

    def test_incompatible_schema_keeps_the_running_server_and_works_after_restart(self):
        self.start()
        self.wait_for(lambda: len(self.lines("servers")) == 1)
        running = int(self.lines("servers")[0])

        self.schema.write_text('{"version":2}')
        self.wait_for(lambda: any("mantendo o servidor" in line for line in self.lines("entrypoint.log")))
        self.assertEqual(len(self.lines("builds")), 2)
        self.assertEqual(len(self.lines("servers")), 1)
        os.kill(running, 0)

        self.stop(self.process)
        self.start()
        self.wait_for(lambda: len(self.lines("servers")) == 2)
        self.assertTrue(any("último binário compatível" in line for line in self.lines("entrypoint.log")))
