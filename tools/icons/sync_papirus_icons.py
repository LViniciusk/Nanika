#!/usr/bin/env python3
"""
Sync and verify the curated Papirus-Dark SVG icon subset for Nanika.

Copies only real SVG files (resolving all upstream symlinks) into
frontend/src/shared/assets/papirus/{places,mimetypes}/ and records exact SHA-256
digests, upstream commit metadata, and official folder color palettes in
frontend/src/shared/assets/papirus/icons.manifest.json.
"""

from __future__ import annotations

import argparse
import hashlib
import json
import re
import subprocess
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
DEST_DIR = ROOT / "frontend" / "src" / "shared" / "assets" / "papirus"
MANIFEST_PATH = DEST_DIR / "icons.manifest.json"
UPSTREAM_URL = "https://github.com/PapirusDevelopmentTeam/papirus-icon-theme"
UPSTREAM_SUBDIR = Path("Papirus-Dark") / "48x48"

# Kept in violet base palette so runtime recoloring can swap exact hexes.
PLACES_ICONS = (
    ("folder.svg", "folder-violet.svg"),
    ("folder-open.svg", "folder-violet-open.svg"),
    ("folder-locked.svg", "folder-violet-locked.svg"),
    ("folder-unlocked.svg", "folder-violet-unlocked.svg"),
    ("folder-private.svg", "folder-violet-private.svg"),
    ("folder-documents.svg", "folder-violet-documents.svg"),
    ("folder-download.svg", "folder-violet-download.svg"),
    ("folder-downloads.svg", "folder-violet-downloads.svg"),
    ("folder-pictures.svg", "folder-violet-pictures.svg"),
    ("folder-music.svg", "folder-violet-music.svg"),
    ("folder-videos.svg", "folder-violet-videos.svg"),
    ("folder-code.svg", "folder-violet-code.svg"),
    ("folder-development.svg", "folder-violet-development.svg"),
    ("folder-git.svg", "folder-violet-git.svg"),
    ("folder-projects.svg", "folder-violet-projects.svg"),
    ("folder-notes.svg", "folder-violet-notes.svg"),
    ("folder-books.svg", "folder-violet-books.svg"),
    ("folder-games.svg", "folder-violet-games.svg"),
    ("folder-cloud.svg", "folder-violet-mail-cloud.svg"),
    ("folder-google-drive.svg", "folder-violet-google-drive.svg"),
    ("folder-sync.svg", "folder-violet-sync.svg"),
    ("folder-backup.svg", "folder-violet-backup.svg"),
    ("folder-tar.svg", "folder-violet-tar.svg"),
    ("folder-favorites.svg", "folder-violet-favorites.svg"),
    ("folder-important.svg", "folder-violet-important.svg"),
)

MIMETYPES_ICONS = (
    "application-octet-stream.svg",
    "application-pdf.svg",
    "application-msword.svg",
    "application-msexcel.svg",
    "application-mspowerpoint.svg",
    "application-rtf.svg",
    "application-epub+zip.svg",
    "application-javascript.svg",
    "application-json.svg",
    "application-yaml.svg",
    "application-toml.svg",
    "application-sql.svg",
    "application-java.svg",
    "application-zip.svg",
    "application-7zip.svg",
    "application-x-executable.svg",
    "application-x-shellscript.svg",
    "application-vnd.debian.binary-package.svg",
    "application-x-rpm.svg",
    "application-certificate.svg",
    "text-plain.svg",
    "text-markdown.svg",
    "text-csv.svg",
    "text-html.svg",
    "text-css.svg",
    "text-xml.svg",
    "text-x-csrc.svg",
    "text-x-c++src.svg",
    "text-x-python.svg",
    "text-x-rust.svg",
    "text-x-go.svg",
    "text-x-cmake.svg",
    "text-x-makefile.svg",
    "text-x-vue.svg",
    "text-x-patch.svg",
    "text-x-readme.svg",
    "text-x-copying.svg",
    "image-x-generic.svg",
    "image-svg+xml.svg",
    "video-x-generic.svg",
    "audio-x-generic.svg",
    "font-x-generic.svg",
)

CURATED_SETS = {
    "places": PLACES_ICONS,
    "mimetypes": MIMETYPES_ICONS,
}

FOLDER_PALETTE_COLORS = (
    "violet",
    "indigo",
    "blue",
    "cyan",
    "teal",
    "green",
    "yellow",
    "orange",
    "red",
    "pink",
    "magenta",
    "grey",
    "black",
    "bluegrey",
    "brown",
    "nordic",
    "yaru",
)


def sha256_bytes(data: bytes) -> str:
    return hashlib.sha256(data).hexdigest()


def extract_folder_palettes(places_dir: Path) -> dict[str, dict[str, str]]:
    palettes: dict[str, dict[str, str]] = {}
    for color in FOLDER_PALETTE_COLORS:
        sample = places_dir / f"folder-{color}-games.svg"
        if not sample.exists():
            sample = places_dir / f"folder-{color}.svg"
        text = sample.resolve(strict=True).read_text(encoding="utf-8")
        fills = re.findall(r"fill:(#[0-9a-fA-F]{6})", text)
        if len(fills) < 3:
            raise ValueError(f"Expected >= 3 fill colors in {sample}, got {fills}")
        back = fills[0].lower()
        paper = fills[1].lower()
        front = fills[2].lower()
        emblem = fills[4].lower() if len(fills) >= 5 else back
        palettes[color] = {
            "back": back,
            "paper": paper,
            "front": front,
            "emblem": emblem,
        }
    return palettes


def git_metadata(source_dir: Path) -> tuple[str, str]:
    commit = "unknown"
    version = "unknown"
    try:
        commit = subprocess.check_output(
            ["git", "-C", str(source_dir), "rev-parse", "HEAD"],
            text=True,
        ).strip()
        version = subprocess.check_output(
            ["git", "-C", str(source_dir), "describe", "--tags", "--always"],
            text=True,
        ).strip()
    except Exception:
        pass
    return commit, version


def sync_from_source(source_dir: Path) -> int:
    icons_root = source_dir / UPSTREAM_SUBDIR
    if not icons_root.is_dir():
        print(f"Missing upstream Papirus-Dark directory: {icons_root}", file=sys.stderr)
        return 1

    DEST_DIR.mkdir(parents=True, exist_ok=True)
    for category in CURATED_SETS:
        cat_dir = DEST_DIR / category
        cat_dir.mkdir(parents=True, exist_ok=True)
        for existing in list(cat_dir.iterdir()):
            if existing.is_file() or existing.is_symlink():
                existing.unlink()

    manifest_icons: dict[str, dict[str, object]] = {}
    total_bytes = 0

    for category, entries in CURATED_SETS.items():
        items = [
            entry if isinstance(entry, tuple) else (entry, entry)
            for entry in entries
        ]
        for dest_name, src_name in sorted(items, key=lambda pair: pair[0]):
            src_file = (icons_root / category / src_name).resolve(strict=True)
            payload = src_file.read_bytes().replace(b"\r\n", b"\n")
            if not payload.lstrip().startswith(b"<svg"):
                print(f"Unexpected SVG payload for {src_file}", file=sys.stderr)
                return 1
            dest_file = DEST_DIR / category / dest_name
            dest_file.write_bytes(payload)
            rel_key = f"{category}/{dest_name}"
            manifest_icons[rel_key] = {
                "source": f"{UPSTREAM_SUBDIR}/{category}/{src_name}",
                "bytes": len(payload),
                "sha256": sha256_bytes(payload),
            }
            total_bytes += len(payload)

    palettes = extract_folder_palettes(icons_root / "places")
    commit, version = git_metadata(source_dir)
    manifest = {
        "upstream_url": UPSTREAM_URL,
        "upstream_license": "GPL-3.0-or-later",
        "upstream_theme": UPSTREAM_SUBDIR.as_posix(),
        "upstream_commit": commit,
        "upstream_version": version,
        "icon_count": len(manifest_icons),
        "total_bytes": total_bytes,
        "folder_palettes": palettes,
        "icons": manifest_icons,
    }
    MANIFEST_PATH.write_text(
        json.dumps(manifest, indent=2, sort_keys=False) + "\n",
        encoding="utf-8",
    )
    print(f"Synced {len(manifest_icons)} Papirus icons ({total_bytes} bytes) -> {DEST_DIR}")
    return 0


def verify_manifest() -> int:
    if not MANIFEST_PATH.is_file():
        print(f"Missing manifest: {MANIFEST_PATH}", file=sys.stderr)
        return 1

    manifest = json.loads(MANIFEST_PATH.read_text(encoding="utf-8"))
    icons: dict[str, dict[str, object]] = manifest.get("icons", {})
    palettes: dict[str, dict[str, str]] = manifest.get("folder_palettes", {})

    for color in FOLDER_PALETTE_COLORS:
        if color not in palettes:
            print(f"Missing folder palette color: {color}", file=sys.stderr)
            return 1

    expected_keys = {
        f"{category}/{entry[0] if isinstance(entry, tuple) else entry}"
        for category, entries in CURATED_SETS.items()
        for entry in entries
    }
    if set(icons.keys()) != expected_keys:
        missing = expected_keys - set(icons.keys())
        extra = set(icons.keys()) - expected_keys
        print(f"Manifest icon mismatch (missing={missing}, extra={extra})", file=sys.stderr)
        return 1

    for rel_key, meta in icons.items():
        file_path = DEST_DIR / rel_key
        if not file_path.is_file() or file_path.is_symlink():
            print(f"Invalid SVG asset path: {file_path}", file=sys.stderr)
            return 1
        actual_hash = sha256_bytes(file_path.read_bytes())
        if actual_hash != meta.get("sha256"):
            print(f"SHA-256 mismatch for {rel_key}", file=sys.stderr)
            return 1

    print(f"Verified {len(icons)} Papirus icons and {len(palettes)} palettes in {MANIFEST_PATH}")
    return 0


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--source", type=Path, help="Local papirus-icon-theme checkout path")
    parser.add_argument("--verify", action="store_true", help="Verify committed SVGs match manifest")
    args = parser.parse_args(argv)

    if args.verify:
        return verify_manifest()
    if not args.source:
        parser.error("Provide either --source <path> or --verify")
    return sync_from_source(args.source)


if __name__ == "__main__":
    raise SystemExit(main())
