"""Exercise the native release gate, including a partial write, without a registry login."""

from contextlib import ExitStack
import copy
import json
from pathlib import Path
import subprocess
import tempfile
import unittest
from unittest.mock import patch

from deploy import release_images as images
from deploy.oci import ARCHES, checksum, platform_set

ROOT = Path(__file__).resolve().parents[2]
REV = "c" * 40
INDEX = "application/vnd.oci.image.index.v1+json"
IMAGE = "application/vnd.oci.image.manifest.v1+json"


def fingerprint(value):
    return checksum(json.dumps(value, sort_keys=True).encode())


def platform_descriptors(key, arch):
    leaf = fingerprint([key, arch])
    return [
        {"platform": {"os": "linux", "architecture": arch}, "digest": leaf, "size": 80,
         "mediaType": IMAGE},
        {"platform": {"os": "unknown", "architecture": "unknown"}, "size": 82,
         "digest": fingerprint(["proof", leaf]), "mediaType": IMAGE,
         "annotations": {"vnd.docker.reference.digest": leaf,
                         "vnd.docker.reference.type": "attestation-manifest"}},
    ]


def index(key, arches=ARCHES):
    return {"schemaVersion": 2, "mediaType": INDEX,
            "manifests": [d for arch in arches for d in platform_descriptors(key, arch)]}


class Registry:
    def __init__(self):
        self.tags, self.roots, self.configs = {}, {}, {}
        self.checked, self.writes = [], []
        self.break_at = None
        self.corrupt_preview = False
        self.change_after_write = False
        self.failed = False

    def register(self, repo, manifest):
        root = fingerprint(manifest)
        self.roots[repo + "@" + root] = manifest
        return root

    def inspect(self, ref, allow_missing=False):
        if "@" in ref:
            root = ref.split("@")[1]
        else:
            if allow_missing and ref not in self.tags:
                return None
            root = self.tags[ref]
            ref = ref.split(":")[0] + "@" + root
        return root, self.roots[ref]

    def create(self, repo, targets, sources, dry_run=False):
        documents = [self.roots[repo + "@" + value] for value in sources]
        result = {"schemaVersion": 2, "mediaType": INDEX,
                  "manifests": [x for doc in documents for x in doc["manifests"]]}
        if dry_run:
            if self.corrupt_preview:
                result["manifests"].pop()  # silently drop an attestation
            return json.dumps(result)
        if len(self.checked) != 6:
            raise AssertionError("Published before validating every platform")
        self.writes.append((repo, targets, sources))
        for tag in targets:
            ref = repo + ":" + tag
            self.tags[ref] = self.register(repo, result)
            if not self.failed and ref == self.break_at:
                self.failed = True
                if self.change_after_write:
                    self.tags[ref] = self.register(repo, index("unrelated"))
                raise RuntimeError("partial publication")
        return b""

    def pull(self, cmd, **options):
        assert cmd[:3] == ["docker", "pull", "--platform"]
        assert cmd[3] == "linux/" + self.configs[cmd[-1]]["Architecture"]
        return subprocess.CompletedProcess(cmd, 0)

    def config(self, cmd, **options):
        assert cmd[:3] == ["docker", "image", "inspect"]
        self.checked.append(cmd[-1])
        return json.dumps(self.configs[cmd[-1]])


class PromoteImagesTests(unittest.TestCase):
    def setUp(self):
        stack = ExitStack()
        self.addCleanup(stack.close)
        self.directory = Path(stack.enter_context(tempfile.TemporaryDirectory()))
        self.reports = self.directory / "reports"
        self.reports.mkdir()
        self.record = self.directory / "previous.json"
        self.registry = reg = Registry()
        self.refs = {}
        for key, profile in images.PROFILES.items():
            repo = images.image_repo("Nanika", key)
            for arch in ARCHES:
                document = index(key, (arch,))
                root = reg.register(repo, document)
                child = document["manifests"][0]["digest"]
                self.refs[key, arch] = repo + "@" + child
                reg.configs[repo + "@" + child] = {
                    "Os": "linux", "Architecture": arch,
                    "Config": {"Labels": {"org.nanika.nani-format": images.FORMAT,
                                          "org.nanika.profile": profile,
                                          "org.opencontainers.image.revision": REV}}}
                (self.reports / f"{key}-{arch}.json").write_text(json.dumps(
                    {"key": key, "arch": arch, "revision": REV, "index": root, "tested": child}))
        for tag in images.tags_for(REV, "v1.2.3"):
            for key, aliases in images.pointers(tag):
                repo = images.image_repo("Nanika", key)
                for alias in aliases:
                    reg.tags[repo + ":" + alias] = reg.register(repo, index("old-" + key))
        self.previous = reg.tags.copy()
        stack.enter_context(patch.object(images, "inspect_manifest", reg.inspect))
        stack.enter_context(patch.object(images, "create", reg.create))
        stack.enter_context(patch.object(images.subprocess, "run", reg.pull))
        stack.enter_context(patch.object(images.subprocess, "check_output", reg.config))

    def release(self):
        images.promote("Nanika", REV, "v1.2.3", self.reports, self.record)

    def test_every_candidate_and_architecture_checked_before_promotion(self):
        self.release()
        reg = self.registry
        self.assertEqual(set(reg.checked), set(self.refs.values()))
        self.assertEqual(len(reg.writes), 12)
        self.assertEqual(reg.writes[-1][:2], ("ghcr.io/nanika/nanika-backend", ["latest"]))
        self.assertEqual(json.loads(self.record.read_text())["previous"], self.previous)
        self.assertEqual(set(reg.tags), set(self.previous))
        for tag in ["sha-" + REV, "v1.2.3", "v1.2", "latest"]:
            for key, names in images.pointers(tag):
                for name in names:
                    ref = images.image_repo("Nanika", key) + ":" + name
                    self.assertEqual(reg.inspect(ref)[1], index(key))

    def test_no_publication_without_reports_and_new_rollback_record(self):
        self.record.write_text("saved")
        with self.assertRaises(FileExistsError):
            self.release()
        self.assertEqual(self.record.read_text(), "saved")
        self.assertFalse(self.registry.writes)

    def test_tag_formats_and_aliases(self):
        self.assertEqual(images.tags_for(REV, ""), ["sha-" + REV, "latest"])
        self.assertEqual(images.tags_for(REV, "nightly"), ["sha-" + REV, "nightly"])
        for tag in ("sha-123", "v1.2.3-self-hosted", "v1.2.3-public", "v1/2", "bad tag"):
            with self.assertRaises(ValueError):
                images.tags_for(REV, tag)

    def test_no_public_tags_when_last_candidate_is_incomplete(self):
        (self.reports / "private_ui-arm64.json").unlink()
        with self.assertRaises(ValueError):
            self.release()
        self.assertEqual(self.registry.tags, self.previous)
        self.assertFalse(self.registry.writes)

    def test_corrupt_reports_and_wrong_commit_stop_before_mutation(self):
        path = self.reports / "private_ui-arm64.json"
        original = json.loads(path.read_text())
        for field, value in (("key", "public"), ("arch", "amd64"), ("revision", "a" * 40),
                             ("index", "bad"), ("tested", fingerprint("untested"))):
            path.write_text(json.dumps({**original, field: value}))
            with self.subTest(field=field), self.assertRaises(ValueError):
                self.release()
        self.assertFalse(self.registry.writes)

    def test_wrong_profile_format_or_revision(self):
        labels = self.registry.configs[self.refs["private_ui", "arm64"]]["Config"]["Labels"]
        for key in ("org.opencontainers.image.revision", "org.nanika.profile", "org.nanika.nani-format"):
            with self.subTest(key=key), patch.dict(labels, {key: "wrong"}), self.assertRaises(ValueError):
                self.release()
        self.assertFalse(self.registry.writes)

    def test_invalid_or_missing_attestations(self):
        self.registry.corrupt_preview = True
        with self.assertRaisesRegex(ValueError, "Merge preview"):
            self.release()
        original = index("backend")
        for bad in ("duplicate", "missing", "foreign", "wrong-os"):
            doc = copy.deepcopy(original)
            descriptors = doc["manifests"]
            if bad == "duplicate":
                descriptors.append(descriptors[0])
            elif bad == "missing":
                descriptors.pop(0)
            elif bad == "foreign":
                descriptors[1]["annotations"]["vnd.docker.reference.digest"] = fingerprint("foo")
            else:
                descriptors[0]["platform"]["os"] = "windows"
            with self.subTest(bad=bad), self.assertRaises(ValueError):
                platform_set(doc)
        self.assertFalse(self.registry.writes)

    def test_failure_between_two_aliases_restores_every_previous_tag(self):
        self.registry.break_at = "ghcr.io/nanika/nanika-frontend:latest-public"
        with self.assertRaisesRegex(RuntimeError, "partial publication"):
            self.release()
        self.assertTrue(self.registry.failed)
        self.assertEqual(self.registry.tags, self.previous)

    def test_rollback_does_not_overwrite_a_concurrent_publisher(self):
        reg = self.registry
        reg.break_at = "ghcr.io/nanika/nanika-backend:latest"
        reg.change_after_write = True
        with self.assertRaisesRegex(RuntimeError, "Manual rollback"):
            self.release()
        expected = {**self.previous, reg.break_at: fingerprint(index("unrelated"))}
        self.assertEqual(reg.tags, expected)

    def test_only_successful_native_smoke_can_produce_a_report(self):
        path = self.reports / "private_ui-arm64.json"
        record = json.loads(path.read_text())
        path.unlink()
        failure = subprocess.CalledProcessError(1, "smoke")
        with patch.object(images, "verify_image"), patch.object(images.subprocess, "run", side_effect=failure):
            with self.assertRaises(subprocess.CalledProcessError):
                images.native("Nanika", REV, "private_ui", "arm64", record["index"], self.reports)
            self.assertFalse(path.exists())
        with patch.object(images, "verify_image"), patch.object(images.subprocess, "run") as smoke:
            images.native("Nanika", REV, "private_ui", "arm64", record["index"], self.reports)
            self.assertIn(self.refs["private_ui", "arm64"], smoke.call_args.args[0])
            self.assertEqual(json.loads(path.read_text()), record)


class PromotionCliTests(unittest.TestCase):
    def test_requires_native_reports(self):
        run = subprocess.run(["bash", "deploy/promote-images.sh"], cwd=ROOT,
                             capture_output=True, text=True, timeout=10)
        self.assertEqual(run.returncode, 2)
        self.assertIn("--directory", run.stderr)
