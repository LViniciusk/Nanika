import re
import unittest
from pathlib import Path


SWAGGER = Path(__file__).resolve().parents[2] / "docs" / "swagger.yaml"


def schema_block(source, name):
    match = re.search(
        rf"^    {re.escape(name)}:\n(?P<body>.*?)(?=^    [A-Za-z0-9_]+:\n|\Z)",
        source,
        re.MULTILINE | re.DOTALL,
    )
    if not match:
        raise AssertionError(f"schema not found: {name}")
    return match.group("body")


def path_block(source, path):
    match = re.search(
        rf"^  {re.escape(path)}:\n(?P<body>.*?)(?=^  /|\Z)",
        source,
        re.MULTILINE | re.DOTALL,
    )
    if not match:
        raise AssertionError(f"path not found: {path}")
    return match.group("body")


class OpenApiBatchInitContractTest(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.source = SWAGGER.read_text(encoding="utf-8")

    def test_flow_descriptions_quote_colons(self):
        for description in re.findall(r'(?m)^\s*[\'"]\d{3}[\'"]:\s*\{\s*description:\s*([^{}\n]*?)\s*\}\s*$', self.source):
            if not description.startswith(('"', "'")):
                self.assertNotRegex(description, r':\s', 'Colon-space in a YAML flow scalar requires quotes')

    def test_runtime_configuration_and_upload_renewal(self):
        config = path_block(self.source, "/api/config")
        self.assertIn("required: [client_id, upload_origin, pubshare_enabled]", config)
        self.assertRegex(config, r"pubshare_enabled:\s+type: boolean")
        session = path_block(self.source, "/files/{fileId}/external-upload-session")
        self.assertIn("refresh_only:", session)
        self.assertIn("required: [status, access_token]", session)

    def test_batch_request_is_batch_specific(self):
        item = schema_block(self.source, "BatchInitUploadItemRequest")
        self.assertIn("$ref: '#/components/schemas/InitUploadRequest'", item)
        self.assertRegex(item, r"required:\s*\[client_ref\]")
        self.assertRegex(item, r"client_ref:\n\s+type: string\n\s+minLength: 1\n\s+maxLength: 128")

        batch = schema_block(self.source, "BatchInitUploadRequest")
        self.assertRegex(batch, r"required:\s*\[files\]")
        self.assertIn("$ref: '#/components/schemas/BatchInitUploadItemRequest'", batch)
        self.assertRegex(batch, r"minItems: 1")
        self.assertRegex(batch, r"maxItems: 100")

    def test_batch_response_documents_client_ref(self):
        response = schema_block(self.source, "BatchInitUploadItemResponse")
        self.assertRegex(response, r"required:\s*\[client_ref, file_id, name_hash, storage_provider\]")
        self.assertRegex(response, r"client_ref:\n\s+type: string\n\s+minLength: 1\n\s+maxLength: 128")

    def test_single_upload_does_not_require_client_ref(self):
        request = schema_block(self.source, "InitUploadRequest")
        required = re.search(r"^      required: \[(.*?)\]", request, re.MULTILINE)
        self.assertIsNotNone(required)
        self.assertNotIn("client_ref", required.group(1))

    def test_batch_endpoint_documents_insufficient_google_capacity(self):
        self.assertRegex(path_block(self.source, "/files/batch-init"), r"['\"]507['\"]:")

    def test_stable_drive_contract_documents_cursor_and_required_pending_limit(self):
        tree = path_block(self.source, "/tree")
        self.assertIn("name: after_id", tree)
        pending = path_block(self.source, "/pending-uploads")
        self.assertRegex(pending, r"name: limit\n\s+in: query\n\s+required: true")
        self.assertIn("required: [pending_uploads, has_more, limit, offset]", pending)

    def test_catalog_pagination_and_warmup_contracts(self):
        tree = path_block(self.source, "/tree")
        for param in ("since", "until", "after_change", "folder_scope", "after_folder_id"):
            self.assertIn("name: " + param, tree)
        for field in ("scope_cursor", "folder_missing", "delta_cursor"):
            self.assertIn(field + ":", tree)
        folder = path_block(self.source, "/pubshare/items")
        for param in ("parent_id", "after_name", "after_folder", "limit", "order"):
            self.assertIn("name: " + param, folder)
        self.assertIn("name: exclude_parent_id", path_block(self.source, "/pubshare/tree"))
        warm = path_block(self.source, "/api/self-hosted/kasumi/vaults/{vaultId}/warm")
        self.assertIn("bearerAuth: []", warm)
        self.assertIn("maxItems: 48", warm)

    def test_stable_auth_and_share_contract_requires_explicit_mutations(self):
        vault = schema_block(self.source, "VaultVerificationRequest")
        self.assertIn("required: [operation, vault_verification]", vault)
        self.assertIn("required: [operation, vault_verification, previous_vault_verification]", vault)
        share = path_block(self.source, "/files/{fileId}/share")
        self.assertIn("required: [encrypted_name_fdk, create_only]", share)
        self.assertIn("required: [update_share_id]", share)
        self.assertIn("name: X-Share-Password-UTF8", self.source)


if __name__ == "__main__":
    unittest.main()
