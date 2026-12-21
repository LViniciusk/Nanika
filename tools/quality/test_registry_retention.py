"""The package inventory must stay read-only and protect all release dependencies."""

from datetime import datetime, timedelta, timezone
import json
import unittest
from unittest.mock import patch

from deploy import registry_retention as retention
from tools.quality.test_promote_images import IMAGE, INDEX, REV, fingerprint, index

REPO = "ghcr.io/example/nanika-frontend"
NOW = datetime(2026, 4, 17, tzinfo=timezone.utc)


def descriptor(item, media=IMAGE):
    return {"digest": item, "mediaType": media}


class RetentionTests(unittest.TestCase):
    def add(self, item, manifest=None, tags=None, age=30):
        self.documents[item] = manifest or {"schemaVersion": 2, "mediaType": IMAGE}
        self.rows.append({"name": item, "id": len(self.rows) + 1,
                          "metadata": {"container": {"tags": tags or []}},
                          "updated_at": (NOW - timedelta(days=age)).isoformat()})

    def setUp(self):
        self.rows, self.documents = [], {}
        for key in ("public", "self-hosted", "rollback"):
            document = index(key)
            aliases = {"public": ["latest", "latest-public"], "self-hosted": ["latest-self-hosted"]}
            self.add(fingerprint(key), document, aliases.get(key))
            for child in document["manifests"]:
                self.add(child["digest"])
        self.previous = {REPO + ":" + tag: fingerprint("rollback")
                         for tag in ("latest", "latest-public", "latest-self-hosted")}
        self.orphan = fingerprint("unused")
        self.add(self.orphan)
        self.add(fingerprint("in progress"), age=6)

    def inspect(self, ref):
        repo, digest = ref.split("@")
        self.assertEqual(repo, REPO)
        return digest, self.documents[digest]

    def run_report(self):
        records = [{"revision": REV, "previous": self.previous}]
        return retention.simulate(REPO, self.rows, records, NOW, self.inspect)

    def test_tagged_rollback_and_recent_children_protected(self):
        result = self.run_report()
        self.assertTrue(result["dry_run"])
        self.assertEqual(result["review"], [{"id": 16, "digest": self.orphan}])
        self.assertEqual(result["protected"], 16)

    def test_nested_roots_shared_layers_referrers_and_signatures(self):
        self.add(fingerprint("outer"), {"mediaType": INDEX, "manifests": [
            descriptor(fingerprint("rollback"), INDEX), descriptor(self.orphan)]}, ["v0.1"])
        self.add(fingerprint("referrer"), {"mediaType": IMAGE, "subject": descriptor(self.orphan)})
        leaf = index("public")["manifests"][0]
        extra = {**index("public")["manifests"][1], "digest": fingerprint("extra")}
        self.add(extra["digest"])
        self.add(fingerprint("old-index"), {"mediaType": INDEX, "manifests": [leaf, extra]})
        signed = fingerprint("target")
        self.add(signed)
        self.add(fingerprint("signature"), tags=[signed.replace(":", "-") + ".sig"])
        self.assertEqual([entry["digest"] for entry in self.run_report()["review"]],
                         [fingerprint("old-index")])

    def test_no_results_for_ambiguous_or_incomplete_inventory(self):
        self.rows.append(self.rows[1])
        with self.assertRaisesRegex(ValueError, "duplicate"):
            self.run_report()
        self.rows.pop()
        self.rows.pop(3)
        with self.assertRaisesRegex(ValueError, "Incomplete"):
            self.run_report()

    def test_unknown_manifest_and_missing_record_fail_closed(self):
        with patch.dict(self.documents[self.orphan], mediaType="unknown"), self.assertRaises(ValueError):
            self.run_report()
        self.previous[REPO + ":latest"] = fingerprint("missing")
        with self.assertRaisesRegex(ValueError, "Incomplete"):
            self.run_report()
        self.previous.clear()
        with self.assertRaisesRegex(ValueError, "rollback record"):
            self.run_report()

    def test_paginated_get_only(self):
        pages = json.dumps([self.rows[:12], self.rows[12:]])
        with patch.object(retention.subprocess, "check_output", return_value=pages) as api:
            self.assertEqual(retention.versions("/fixture"), self.rows)
        self.assertEqual(api.call_args.args[0],
                         ["gh", "api", "--method", "GET", "--paginate", "--slurp", "/fixture"])
