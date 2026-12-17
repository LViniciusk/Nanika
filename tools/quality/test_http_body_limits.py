"""Freeze the two raw HTTP budgets and the official folder-batch wire bound."""
import json
from pathlib import Path
import re
import unittest


ROOT = Path(__file__).resolve().parents[2]


def read(path):
    return (ROOT / path).read_text(encoding="utf-8")


def block(source, marker):
    """Extract one targeted brace-delimited block; not a general config parser."""
    start = source.index(marker) + len(marker)
    start = source.index("{", start)
    depth = 1
    for end in range(start + 1, len(source)):
        depth += (source[end] == "{") - (source[end] == "}")
        if depth == 0:
            return source[start + 1:end]
    raise ValueError("Unclosed block")


def nginx_source(source):
    return re.sub(r"(?m)#.*$", "", source)


def nginx_budget(source):
    # Only the immediate scope owns the default, not a nested location.
    depth = 0
    immediate = []
    for character in source:
        if character == "{":
            depth += 1
        elif character == "}":
            depth -= 1
        elif depth == 0:
            immediate.append(character)
    values = re.findall(r"\bclient_max_body_size\s+([^;]+);", "".join(immediate))
    if len(values) != 1:
        raise ValueError("Exactly one immediate body budget required")
    match = re.fullmatch(r"([1-9][0-9]*)([kKmMgG]?)", values[0].strip())
    if not match:
        raise ValueError("Finite positive body budget required")
    return int(match[1]) * 1024 ** {"": 0, "k": 1, "m": 2, "g": 3}[match[2].lower()]


def integer_constant(source, name):
    expression = re.search(r"\b" + name + r"\s*=\s*([^;]+);", source)[1]
    factors = expression.split("*")
    if not all(re.fullmatch(r"\s*[0-9]+(?:ULL|UL|U|LL|L)?\s*", x) for x in factors):
        raise ValueError("Unsupported constant expression")
    value = 1
    for factor in factors:
        value *= int(re.match(r"\s*([0-9]+)", factor)[1])
    return value


def canonical_folder_bound():
    """No giant fixture: sum compact JSON framing and semantic-admitted fields."""
    manager = read("backend/src/modules/drive/FolderManager.cpp")
    tree = read("frontend/src/features/file-transfer/model/folder-upload-tree.ts")
    format_constants = read("frontend/src/shared/crypto/kasumi-format.ts")
    items = integer_constant(manager, "MAX_BATCH_FOLDERS")
    if integer_constant(tree, "FOLDER_BATCH_LIMIT") != items:
        raise ValueError("Folder count authority drift")
    keys = ["client_ref", "parent_client_ref", "encrypted_name", "name_hash"]
    hash_wire_bytes = 43
    encrypted_bytes = integer_constant(manager, "MAX_ENCRYPTED_NAME_LENGTH")
    item = dict.fromkeys(keys, "")
    compact = lambda value: json.dumps(value, separators=(",", ":"), ensure_ascii=False)
    item_framing = len(compact(item))
    outer_framing = len(compact({"root_parent_id": 2**64 - 1, "folders": []}))
    item_bytes = item_framing + 36 + 36 + encrypted_bytes + hash_wire_bytes
    maximum = outer_framing + items * item_bytes + items - 1
    return {
        "items": items,
        "encryptedNameBytes": encrypted_bytes,
        "nameHashBytes": hash_wire_bytes,
        "nonceBytes": integer_constant(format_constants, "KASUMI_NONCE_SIZE"),
        "macBytes": integer_constant(format_constants, "KASUMI_MAC_SIZE"),
        "upperBoundBytes": maximum,
        "marginBytes": 64 * 1024 * 1024 - maximum,
    }


class HttpBodyPolicyTests(unittest.TestCase):
    def test_proxies_have_default_and_exact_folder_budgets_with_correct_uris(self):
        for path, upstream in (("deploy/nginx/nanika.conf", "http://127.0.0.1:6742"),
                               ("frontend/nginx.conf", "http://nanika_backend/folders/batch-create")):
            with self.subTest(path=path):
                source = nginx_source(read(path))
                server = block(source, "server")
                self.assertEqual(nginx_budget(server), 16 * 1024 * 1024)
                self.assertNotRegex(source, r"client_max_body_size\s+0\s*;")
                special = block(server, "location = /backend/folders/batch-create")
                self.assertEqual(nginx_budget(special), 64 * 1024 * 1024)
                self.assertEqual(re.findall(r"proxy_pass\s+([^;]+);", special), [upstream])
                ordinary = block(server, "location /" if path.startswith("deploy/") else "location /backend/")
                self.assertEqual(re.findall(r"proxy_set_header\s+([^;]+);", special),
                                 re.findall(r"proxy_set_header\s+([^;]+);", ordinary))
                self.assertIn("proxy_http_version 1.1;", special)
                if path.startswith("deploy/"):
                    self.assertIn("proxy_request_buffering off;", special)

    def test_backend_budgets_match_proxy_and_chunk_envelope(self):
        policy = read("backend/include/middlewares/HttpBodyLimitMiddleware.hpp")
        default_limit = integer_constant(policy, "DEFAULT_BODY_LIMIT_BYTES")
        batch_limit = integer_constant(policy, "FOLDER_BATCH_BODY_LIMIT_BYTES")
        chunk_size = integer_constant(read("backend/src/infrastructure/storage/FileChunker.hpp"), "MAX_CHUNK_SIZE")
        self.assertEqual(default_limit, 16 * 1024 * 1024)
        self.assertEqual(batch_limit, 64 * 1024 * 1024)
        self.assertLess(chunk_size, default_limit)

    def test_canonical_producer_fits_special_budget(self):
        bound = canonical_folder_bound()
        self.assertEqual(bound["items"], 1000)
        self.assertLess(bound["upperBoundBytes"], 64 * 1024 * 1024)
        self.assertGreaterEqual(bound["marginBytes"], 1024 * 1024)


if __name__ == "__main__":
    unittest.main()
