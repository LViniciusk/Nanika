"""Minimal structural checks for repository documentation."""

from pathlib import Path
import re
import unittest


ROOT = Path(__file__).resolve().parents[2]
DOCS = ROOT / "docs"

MARKDOWN_LINK = re.compile(r"(?<!!)\[[^\]]+\]\(([^)]+)\)")
AUTHORITY_HEADING = "## Authoritative repository sources"
CODE_SPAN = re.compile(r"`([^`\n]+)`")
ROOT_FILES = {"Dockerfile", "README.md", ".env.example"}


def extract_authority_section(content: str) -> str:
    start = content.find(AUTHORITY_HEADING)
    if start == -1:
        return ""

    body_start = start + len(AUTHORITY_HEADING)
    next_heading = re.search(r"^##\s+", content[body_start:], re.MULTILINE)
    if next_heading:
        return content[body_start : body_start + next_heading.start()]
    return content[body_start:]


class DocumentationStructureTests(unittest.TestCase):
    def test_local_markdown_links_resolve(self):
        documents = [ROOT / "README.md", *sorted(DOCS.rglob("*.md"))]
        for document in documents:
            content = document.read_text(encoding="utf-8")
            for raw_target in MARKDOWN_LINK.findall(content):
                target = raw_target.strip().split("#", 1)[0]
                if not target or target.startswith(("http://", "https://", "mailto:")):
                    continue
                target = target.strip("<>").split("?", 1)[0]
                with self.subTest(document=document.relative_to(ROOT).as_posix(), target=target):
                    resolved = document.parent / target
                    self.assertTrue(resolved.is_file() or resolved.is_dir())

    def test_documented_source_authorities_exist(self):
        for document in sorted(DOCS.rglob("*.md")):
            relative_path = document.relative_to(ROOT).as_posix()
            content = document.read_text(encoding="utf-8")
            section = extract_authority_section(content)
            for candidate in CODE_SPAN.findall(section):
                candidate = candidate.strip()
                if any(char in candidate for char in "*?["):
                    continue
                if "/" not in candidate and candidate not in ROOT_FILES:
                    continue
                with self.subTest(document=relative_path, path=candidate):
                    self.assertTrue(
                        (ROOT / candidate).exists(),
                        f"{relative_path}: source authority does not exist: {candidate}",
                    )


if __name__ == "__main__":
    unittest.main()
