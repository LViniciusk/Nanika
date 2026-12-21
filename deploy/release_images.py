"""Verify each native candidate, then assemble and promote one tested release."""

import argparse
from dataclasses import dataclass
import json
import os
from pathlib import Path
import re
import subprocess
import sys

from .oci import ARCHES, digest, inspect_manifest, platform_set, repository, require

PROFILES = {"backend": "backend", "public": "public", "private_ui": "self-hosted"}
FORMAT = "nani-60-recovery-blake3"


def tags_for(revision, release):
    require(re.fullmatch("[0-9a-f]{40}", revision), "Invalid source revision")
    commit = "sha-" + revision
    version = re.fullmatch(r"v(\d+\.\d+)\.\d+", release, re.ASCII)
    if version:
        return [commit, release, "v" + version.group(1), "latest"]
    if release in ("", "latest"):
        return [commit, "latest"]
    require(re.fullmatch(r"[a-zA-Z0-9_][a-zA-Z0-9_.-]{0,114}", release)
            and not release.startswith("sha-")
            and not release.endswith(("-public", "-self-hosted")), "Invalid or reserved image tag")
    return [commit, release]


def image_repo(owner, key):
    return repository(owner, "backend" if key == "backend" else "frontend")


def verify_image(ref, profile, arch, revision):
    subprocess.run(["docker", "pull", "--platform", "linux/" + arch, ref], check=True,
                   stdout=subprocess.DEVNULL, timeout=360)
    image = json.loads(subprocess.check_output(
        ["docker", "image", "inspect", "--format", "{{json .}}", ref], timeout=30))
    require(image["Os"] == "linux" and image["Architecture"] == arch, "Wrong platform in image config")
    labels = image["Config"]["Labels"]
    require(labels.get("org.opencontainers.image.revision") == revision, "Wrong source revision")
    require(labels.get("org.nanika.nani-format") == FORMAT, "Incompatible NANI format")
    if profile != "backend":
        require(labels.get("org.nanika.profile") == profile, "Wrong frontend profile")


def native(owner, revision, key, arch, root, directory):
    repo = image_repo(owner, key)
    _, index = inspect_manifest(repo + "@" + digest(root))
    leaves, attestations = platform_set(index, (arch,))
    require(attestations, "Native candidate missing provenance")
    ref = repo + "@" + leaves[arch]
    verify_image(ref, PROFILES[key], arch, revision)
    subprocess.run(["bash", "deploy/smoke-native-image.sh", ref, PROFILES[key], arch],
                   check=True, timeout=360)
    directory.mkdir(parents=True, exist_ok=True)
    report = {"key": key, "arch": arch, "revision": revision, "index": root, "tested": leaves[arch]}
    (directory / f"{key}-{arch}.json").write_text(json.dumps(report) + "\n")


@dataclass
class Candidate:
    repo: str
    sources: list[str]
    images: dict[str, str]
    attestations: dict[str, str]
    root: str | None = None

    def matches(self, index):
        return platform_set(index) == (self.images, self.attestations)


def candidates(owner, revision, directory):
    """Treat runner artifacts as data. Re-resolve all digests in the expected repository."""
    expected = {f"{key}-{arch}.json" for key in PROFILES for arch in ARCHES}
    require(not directory.is_symlink() and {item.name for item in directory.iterdir()} == expected,
            "Expected six distinct native reports")
    result = {}
    for key, profile in PROFILES.items():
        repo = image_repo(owner, key)
        item = Candidate(repo, [], {}, {})
        for arch in ARCHES:
            path = directory / f"{key}-{arch}.json"
            require(path.is_file() and not path.is_symlink() and path.stat().st_size < 4096,
                    "Invalid candidate report")
            record = json.loads(path.read_text())
            require((record["key"], record["arch"], record["revision"]) == (key, arch, revision),
                    "Report belongs to another build")
            root = digest(record["index"])
            _, index = inspect_manifest(repo + "@" + root)
            images, proofs = platform_set(index, (arch,))
            require(proofs and images[arch] == record["tested"], "Untested platform or missing provenance")
            require(not item.attestations.keys() & proofs.keys(), "Duplicate attestation")
            item.images.update(images)
            item.attestations.update(proofs)
            item.sources.append(root)
        require(len(set(item.images.values())) == len(ARCHES), "Duplicate platform")
        result[key] = item
        for arch, leaf in item.images.items():
            verify_image(repo + "@" + leaf, profile, arch, revision)
    return result


def pointers(tag):
    # The unqualified frontend alias stays public. Commit tags have explicit profiles only.
    return [
        ("private_ui", [tag + "-self-hosted"]),
        ("public", [tag + "-public"] + ([] if tag.startswith("sha-") else [tag])),
        ("backend", [tag]),
    ]


def create(repo, targets, sources, *, dry_run=False):
    cmd = ["docker", "buildx", "imagetools", "create"]
    if len(sources) == 1:
        # Preserve an existing single-image digest exactly during recovery.
        cmd.append("--prefer-index=false")
    if dry_run:
        cmd.append("--dry-run")
    for target in targets:
        cmd.extend(["--tag", repo + ":" + target])
    cmd.extend(repo + "@" + digest(value) for value in sources)
    return subprocess.check_output(cmd, timeout=180)


def lookup(ref):
    manifest = inspect_manifest(ref, allow_missing=True)
    return manifest[0] if manifest else None


def restore(attempted, previous):
    failures = []
    for ref, item in reversed(attempted):
        try:
            actual = inspect_manifest(ref, allow_missing=True)
            if (actual and actual[0] == previous[ref]) or (actual is None and previous[ref] is None):
                continue
            if previous[ref] is None:
                # Deleting the digest could also remove other tags and platforms.
                print(f"New reference needs review: {ref}", file=sys.stderr)
                continue
            require(actual is not None and
                    (actual[0] == item.root if item.root else item.matches(actual[1])),
                    "Tag was changed by another publisher")
            repo, tag = ref.rsplit(":", 1)
            create(repo, [tag], [previous[ref]])
            require(lookup(ref) == previous[ref], "Rollback was not confirmed")
        except (ValueError, KeyError, TypeError, RuntimeError, subprocess.SubprocessError, OSError) as error:
            failures.append(f"{ref}: {error}")
    if failures:
        raise RuntimeError("Manual rollback required for " + ", ".join(failures))


def promote(owner, revision, release, directory, record):
    tags = tags_for(revision, release)
    items = candidates(owner, revision, directory)
    for item in items.values():
        preview = json.loads(create(item.repo, [], item.sources, dry_run=True))
        require(item.matches(preview), "Merge preview changed platform or attestation digests")

    plan = [(items[key], names) for tag in tags for key, names in pointers(tag)]
    previous = {item.repo + ":" + name: lookup(item.repo + ":" + name)
                for item, names in plan for name in names}
    with record.open("x") as stream:
        json.dump({"revision": revision, "previous": previous}, stream, indent=2)
        stream.write("\n")
    attempted = []
    try:
        for item, names in plan:
            refs = [item.repo + ":" + name for name in names]
            require(all(lookup(ref) == previous[ref] for ref in refs), "Tag changed during publication")
            # Remember both aliases before writing. The registry may update only one.
            attempted.extend((ref, item) for ref in refs)
            create(item.repo, names, [item.root] if item.root else item.sources)
            for ref in refs:
                actual, index = inspect_manifest(ref)
                require(item.matches(index), "Published index changed the tested set")
                if item.root:
                    require(actual == item.root, "Tag points to an unexpected digest")
                item.root = actual
    except (Exception, KeyboardInterrupt):
        restore(attempted, previous)
        raise
    for key, item in items.items():
        print(f"{key} {item.repo}@{item.root}")


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    commands = parser.add_subparsers(dest="mode", required=True)
    probe = commands.add_parser("native")
    probe.add_argument("key", choices=PROFILES)
    probe.add_argument("arch", choices=ARCHES)
    probe.add_argument("index")
    probe.add_argument("directory", type=Path)
    publish = commands.add_parser("promote")
    publish.add_argument("--directory", type=Path, required=True)
    publish.add_argument("--record", type=Path, required=True)
    args = parser.parse_args()
    owner, revision = os.environ["OWNER"], os.environ["GITHUB_SHA"]
    release = os.getenv("RELEASE_TAG", "")
    tags_for(revision, release)
    if args.mode == "native":
        native(owner, revision, args.key, args.arch, args.index, args.directory)
    else:
        promote(owner, revision, release, args.directory, args.record)


if __name__ == "__main__":
    main()
