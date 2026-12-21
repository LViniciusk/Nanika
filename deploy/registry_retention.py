"""Read-only GHCR inventory. Print unreferenced versions for manual review."""

import argparse
from collections import defaultdict
from datetime import datetime, timedelta, timezone
import json
from pathlib import Path
import re
import subprocess

from .oci import INDEX_TYPES, MANIFEST_TYPES, digest, inspect_manifest, repository, require


def versions(endpoint):
    pages = json.loads(subprocess.check_output(
        ["gh", "api", "--method", "GET", "--paginate", "--slurp", endpoint], timeout=180))
    require(isinstance(pages, list) and all(isinstance(p, list) for p in pages),
            "Expected a paginated list of package versions")
    return [row for page in pages for row in page]


def rollback_roots(repo, records):
    required = {repo + ":latest"}
    if repo.endswith("-frontend"):
        required.update([repo + ":latest-public", repo + ":latest-self-hosted"])
    require(records, "A rollback record is required")
    roots = set()
    for record in records:
        previous = record["previous"]
        require(re.fullmatch("[a-f0-9]{40}", record["revision"])
                and isinstance(previous, dict) and required <= previous.keys(),
                "Expected a complete rollback record for this package")
        for ref, value in previous.items():
            if ref.startswith(repo + ":") and value is not None:
                roots.add(digest(value))
    return roots


def references(graph, parent, descriptor, *, attached=False):
    child = digest(descriptor["digest"])
    require(descriptor["mediaType"] in INDEX_TYPES | MANIFEST_TYPES, "Unknown image descriptor")
    graph[parent].add(child)
    if attached:
        graph[child].add(parent)
    target = descriptor.get("annotations", {}).get("vnd.docker.reference.digest")
    if target is not None:
        graph[child].add(digest(target))
        graph[target].add(child)


def simulate(repo, rows, records, now, lookup=inspect_manifest):
    protected = rollback_roots(repo, records)
    graph = defaultdict(set)
    ids, tags = set(), set()
    inventory = {}
    cutoff = now - timedelta(days=7)
    for row in rows:
        item, version = digest(row["name"]), row["id"]
        require(type(version) is int and version > 0 and version not in ids and item not in inventory,
                "Invalid or duplicate version")
        ids.add(version)
        inventory[item] = version
        aliases = row["metadata"]["container"]["tags"]
        require(isinstance(aliases, list) and all(isinstance(tag, str) and tag for tag in aliases)
                and not tags.intersection(aliases), "Invalid or ambiguous tags")
        tags.update(aliases)
        date = datetime.fromisoformat(row["updated_at"].replace("Z", "+00:00"))
        if aliases or date >= cutoff:
            protected.add(item)
        for tag in aliases:
            signature = re.fullmatch(r"sha256-([a-f0-9]{64})\.(?:sig|att|sbom)", tag)
            if signature:
                protected.add("sha256:" + signature.group(1))
    require("latest" in tags, "No current release found")
    for item in inventory:
        actual, manifest = lookup(repo + "@" + item)
        require(actual == item and manifest["mediaType"] in INDEX_TYPES | MANIFEST_TYPES,
                "Unexpected digest or unsupported manifest")
        if manifest["mediaType"] in INDEX_TYPES:
            children = manifest["manifests"]
            require(isinstance(children, list) and children, "Empty or invalid index")
            for descriptor in children:
                references(graph, item, descriptor)
        if "subject" in manifest:
            references(graph, item, manifest["subject"], attached=True)
    referenced = {child for edges in graph.values() for child in edges}
    require(protected | referenced <= inventory.keys(), "Incomplete manifest or rollback inventory")
    pending = list(protected)
    while pending:
        for child in graph[pending.pop()] - protected:
            protected.add(child)
            pending.append(child)
    review = [{"id": inventory[item], "digest": item} for item in sorted(inventory.keys() - protected)]
    return {"repository": repo, "versions": len(inventory), "protected": len(protected),
            "dry_run": True, "review": review}


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--owner", required=True)
    parser.add_argument("--kind", choices=("users", "orgs"), default="users")
    parser.add_argument("--package", choices=("backend", "frontend"), required=True)
    parser.add_argument("--record", action="append", type=Path, required=True)
    args = parser.parse_args()
    repo = repository(args.owner, args.package)
    endpoint = f"/{args.kind}/{args.owner}/packages/container/nanika-{args.package}/versions?per_page=100"
    records = [json.loads(path.read_text()) for path in args.record]
    rows = versions(endpoint)
    result = simulate(repo, rows, records, datetime.now(timezone.utc))
    require(versions(endpoint) == rows, "Package changed during analysis. Retry with a stable inventory")
    print(json.dumps(result, indent=2))


if __name__ == "__main__":
    main()
