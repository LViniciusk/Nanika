"""Offline Buildx check against a read-only OCI endpoint on loopback."""

import json
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from threading import Thread
from urllib.parse import unquote

from deploy.oci import ARCHES, checksum, inspect_manifest, platform_set, require
from deploy.release_images import create
from tools.quality.test_promote_images import index


def main():
    documents = {}
    for arch in ARCHES:
        data = json.dumps(index("backend", (arch,))).encode()
        documents[checksum(data)] = data
    writes = []

    class Registry(BaseHTTPRequestHandler):
        def log_message(self, *args):
            pass

        def do_GET(self):
            if self.path == "/v2/":
                self.send_response(200)
                self.send_header("Content-Length", "0")
                self.end_headers()
                return
            name = unquote(self.path.rsplit("/", 1)[-1])
            if name not in documents:
                self.send_error(404)
                return
            body = documents[name]
            self.send_response(200)
            self.send_header("Content-Type", json.loads(body)["mediaType"])
            self.send_header("Docker-Content-Digest", name)
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            if self.command != "HEAD":
                self.wfile.write(body)

        do_HEAD = do_GET

        def do_PUT(self):
            writes.append(self.command)
            self.send_error(405)

        do_POST = do_DELETE = do_PATCH = do_PUT

    with ThreadingHTTPServer(("127.0.0.1", 0), Registry) as server:
        thread = Thread(target=server.serve_forever, daemon=True)
        thread.start()
        try:
            repo = f"127.0.0.1:{server.server_port}/nanika-backend"
            for root in documents:
                _, doc = inspect_manifest(repo + "@" + root)
                single = json.loads(create(repo, [], [root], dry_run=True))
                require(single == doc, "Single source changed")
            require(inspect_manifest(repo + ":absent", allow_missing=True) is None, "Missing alias")
            preview = json.loads(create(repo, [], list(documents), dry_run=True))
            require(platform_set(preview) == platform_set(index("backend")), "Incorrect merge")
            require(not writes, "Unexpected write")
            print("Buildx merged both architectures and attestations without writes")
        finally:
            server.shutdown()
            thread.join()


if __name__ == "__main__":
    main()
