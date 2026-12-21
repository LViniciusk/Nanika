import http.client
import http.server
import json
from pathlib import Path
import shutil
import socket
import subprocess
import tempfile
import threading
import time
import unittest


SNIPPET = Path(__file__).resolve().parents[2] / "deploy" / "dev" / "nginx-public-share.conf"


class ShareUpstream(http.server.BaseHTTPRequestHandler):
    def respond(self):
        request = {
            "path": self.path,
            "method": self.command,
            "password": self.headers.get("X-Share-Password-UTF8"),
            "range": self.headers.get("Range"),
            "cookie": self.headers.get("Cookie"),
            "authorization": self.headers.get("Authorization"),
            "client_ip": self.headers.get("X-Real-IP"),
        }
        payload = json.dumps(request).encode()
        self.send_response(200)
        self.send_header("Set-Cookie", "upstream=fixture")
        self.send_header("Content-Length", str(len(payload)))
        self.end_headers()
        self.wfile.write(payload)

    do_GET = respond
    do_POST = respond
    do_DELETE = respond

    def log_message(self, *_args):
        pass


@unittest.skipUnless(shutil.which("nginx"), "nginx is required for the routing test")
class DevPublicShareNginxTest(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        upstream = http.server.ThreadingHTTPServer(("127.0.0.1", 0), ShareUpstream)
        cls.addClassCleanup(upstream.server_close)
        thread = threading.Thread(target=upstream.serve_forever, daemon=True)
        thread.start()
        cls.addClassCleanup(upstream.shutdown)

        with socket.socket() as reservation:
            reservation.bind(("127.0.0.1", 0))
            cls.port = reservation.getsockname()[1]

        directory = tempfile.TemporaryDirectory()
        cls.addClassCleanup(directory.cleanup)
        base = Path(directory.name)
        snippet = SNIPPET.read_text().replace(":8180", f":{upstream.server_port}")
        (base / "share.conf").write_text(snippet)
        (base / "nginx.conf").write_text(f"""
worker_processes 1;
pid nginx.pid;
error_log stderr;
events {{}}
http {{
    access_log off;
    client_body_temp_path client_temp;
    proxy_temp_path proxy_temp;
    fastcgi_temp_path fastcgi_temp;
    uwsgi_temp_path uwsgi_temp;
    scgi_temp_path scgi_temp;
    server {{
        listen 127.0.0.1:{cls.port};
        satisfy any;
        deny all;
        auth_basic "Dev fixture";
        add_header Set-Cookie gate=fixture;
        location /backend/ {{ return 403; }}
        include share.conf;
    }}
}}
""")
        process = subprocess.Popen(
            ["nginx", "-p", f"{base}/", "-c", str(base / "nginx.conf"), "-g", "daemon off;"],
            stderr=subprocess.PIPE,
        )
        cls.addClassCleanup(process.stderr.close)

        def stop():
            if process.poll() is None:
                process.terminate()
                process.wait(timeout=5)

        cls.addClassCleanup(stop)
        for _ in range(100):
            if process.poll() is not None:
                raise RuntimeError(process.stderr.read().decode())
            try:
                with socket.create_connection(("127.0.0.1", cls.port), timeout=0.1):
                    return
            except OSError:
                time.sleep(0.02)
        raise RuntimeError("nginx did not start")

    def request(self, method, path, headers=None):
        connection = http.client.HTTPConnection("127.0.0.1", self.port, timeout=3)
        try:
            connection.request(method, path, headers=headers or {})
            response = connection.getresponse()
            return response.status, dict(response.getheaders()), response.read()
        finally:
            connection.close()

    def test_forwards_public_metadata_download_and_count_without_browser_credentials(self):
        for method, suffix in [("GET", ""), ("GET", "/download"), ("POST", "/download-count")]:
            with self.subTest(method=method, suffix=suffix):
                status, headers, payload = self.request(method, f"/backend/share/aB123xy{suffix}", {
                    "Cookie": "private=fixture",
                    "Authorization": "Bearer fixture",
                    "X-Share-Password-UTF8": "c2hhcmUtcGFzc3dvcmQ",
                    "Range": "bytes=0-10",
                    "X-Real-IP": "203.0.113.55",
                })
                self.assertEqual(status, 200)
                self.assertNotIn("Set-Cookie", headers)
                self.assertEqual(headers["Cache-Control"], "no-store")
                self.assertEqual(json.loads(payload), {
                    "path": f"/share/aB123xy{suffix}", "method": method,
                    "password": "c2hhcmUtcGFzc3dvcmQ", "range": "bytes=0-10",
                    "cookie": None, "authorization": None, "client_ip": "127.0.0.1",
                })

    def test_private_paths_and_destructive_methods_still_require_the_gate(self):
        for method, path in [
            ("GET", "/backend/health"), ("GET", "/backend/share"),
            ("GET", "/backend/files/1/shares"), ("GET", "/backend/share/aB123xy/other"),
            ("DELETE", "/backend/share/aB123xy"), ("DELETE", "/backend/shares/aB123xy"),
        ]:
            with self.subTest(method=method, path=path):
                self.assertEqual(self.request(method, path)[0], 403)


if __name__ == "__main__":
    unittest.main()
