"""Read OCI descriptors through the runner's authenticated Docker client."""

from hashlib import sha256
import json
import re
import subprocess

ARCHES = ("amd64", "arm64")
INDEX_TYPES = {
    "application/vnd.oci.image.index.v1+json",
    "application/vnd.docker.distribution.manifest.list.v2+json",
}
MANIFEST_TYPES = {
    "application/vnd.oci.image.manifest.v1+json",
    "application/vnd.docker.distribution.manifest.v2+json",
}


def require(condition, message):
    if not condition:
        raise ValueError(message)


def digest(value):
    require(isinstance(value, str) and re.fullmatch(r"sha256:[a-f0-9]{64}", value),
            "Expected a SHA-256 image digest")
    return value


def checksum(raw):
    return "sha256:" + sha256(raw).hexdigest()


def repository(owner, image):
    require(re.fullmatch(r"[a-zA-Z0-9][a-zA-Z0-9-]{0,38}", owner), "Invalid GHCR owner")
    require(image in ("backend", "frontend"), "Invalid image")
    return f"ghcr.io/{owner.lower()}/nanika-{image}"


def inspect_manifest(ref, *, allow_missing=False):
    result = subprocess.run(["docker", "buildx", "imagetools", "inspect", "--raw", ref],
                            capture_output=True, timeout=90)
    if result.returncode:
        # Authentication, transport and rate-limit errors must never be treated
        # as "new tag", or the rollback record would lose the previous value.
        error = result.stderr.decode(errors="replace").strip()
        if allow_missing and "@" not in ref and (
            error.endswith(ref + ": not found") or "manifest unknown" in error.lower()
        ):
            return None
        raise RuntimeError(f"Cannot resolve {ref}: {error[:300]}")
    actual = checksum(result.stdout)
    if "@" in ref:
        require(actual == digest(ref.rsplit("@", 1)[1]), "Manifest digest mismatch")
    manifest = json.loads(result.stdout)
    require(isinstance(manifest, dict) and manifest.get("schemaVersion") == 2,
            f"Unsupported manifest at {ref}")
    return actual, manifest


def platform_set(index, arches=ARCHES):
    """Exactly one runnable per requested architecture plus attached attestations."""
    require(index.get("mediaType") in INDEX_TYPES and index.get("schemaVersion") == 2,
            "Expected an OCI index or Docker manifest list")
    images = {}
    attestations = {}
    seen = set()
    for descriptor in index["manifests"]:
        item = digest(descriptor["digest"])
        require(item not in seen and descriptor.get("mediaType") in MANIFEST_TYPES,
                "Duplicate or non-platform descriptor")
        seen.add(item)
        platform = descriptor["platform"]
        arch = platform["architecture"]
        notes = descriptor.get("annotations", {})
        if notes.get("vnd.docker.reference.type") == "attestation-manifest":
            require(arch == platform["os"] == "unknown", "Unexpected attestation platform")
            attestations[item] = digest(notes["vnd.docker.reference.digest"])
        else:
            require(platform["os"] == "linux" and arch in arches and arch not in images,
                    "Missing, duplicate or unexpected architecture")
            images[arch] = item
    require(set(images) == set(arches), "Incomplete architecture set")
    require(set(attestations.values()) <= set(images.values()), "Detached attestation")
    return images, attestations
