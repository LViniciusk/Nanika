"""Exercise the instrumented server over HTTP and check its shutdown status."""

import http.client
import json
import os
from pathlib import Path
import signal
import subprocess
import sys
import tempfile
import time
import uuid


PORT = 8088
CHUNK_SIZE = 4 * 1024 * 1024


def request(method, path, expected, *, data=None, headers=None):
    headers = dict(headers or {})
    if isinstance(data, dict):
        data = json.dumps(data).encode()
        headers["Content-Type"] = "application/json"
    connection = http.client.HTTPConnection("127.0.0.1", PORT, timeout=10)
    try:
        connection.request(method, path, body=data, headers=headers)
        response = connection.getresponse()
        body = response.read()
    finally:
        connection.close()
    if response.status not in expected:
        raise RuntimeError(f"{method} {path}: HTTP {response.status}, expected {expected}; {body[:256]!r}")
    return body


def exercise():
    username = f"sanitizer_{uuid.uuid4().hex[:12]}"
    credentials = {"username": username, "password": "Nanika-Sanitizer-Check-123!"}
    request("POST", "/register", (201,), data={**credentials, "email": f"{username}@example.com"})
    token = json.loads(request("POST", "/login", (200,), data=credentials))["token"]
    auth = {"Authorization": f"Bearer {token}"}
    request("GET", "/users/me/quota", (200,), headers=auth)

    chunks = (b"a" * CHUNK_SIZE, b"bcdef")
    bounds = f"bytes={CHUNK_SIZE - 2}-{CHUNK_SIZE + 2}"
    file_id = json.loads(request("POST", "/files", (201,), headers=auth, data={
        "folder_id": None, "encrypted_name": "smoke.bin", "name_hash": uuid.uuid4().hex,
        "encrypted_fdk": "fixture-key", "size_bytes": sum(map(len, chunks)),
        "total_chunks": len(chunks), "storage_provider": "local",
    }))["file_id"]
    for index, chunk in enumerate(chunks):
        request("POST", f"/files/{file_id}/chunks", (200, 201), data=chunk, headers={
            **auth, "Content-Type": "application/octet-stream", "X-Chunk-Index": str(index),
        })
    downloaded = request("GET", f"/files/{file_id}/download", (206,), headers={**auth, "Range": bounds})
    if downloaded != b"aabcd":
        raise RuntimeError("Private download returned incorrect bytes across a chunk boundary")

    upload = json.loads(request("POST", "/pubshare/uploads", (201,), data={
        "name": "smoke.bin", "mime_type": "application/octet-stream",
        "size_bytes": sum(map(len, chunks)), "parent_id": None,
    }))
    upload_path = f"/pubshare/uploads/{upload['id']}"
    upload_headers = {"X-Pubshare-Upload-Token": upload["upload_token"]}
    for index, chunk in enumerate(chunks):
        request("PUT", f"{upload_path}/chunks/{index}", (200,), data=chunk, headers={
            **upload_headers, "Content-Type": "application/octet-stream",
        })
    request("POST", f"{upload_path}/complete", (200,), headers=upload_headers)
    downloaded = request("GET", f"/pubshare/items/{upload['id']}/content", (206,), headers={"Range": bounds})
    if downloaded != b"aabcd":
        raise RuntimeError("Pubshare returned incorrect bytes across a chunk boundary")


def main(executable):
    with tempfile.TemporaryDirectory(prefix="nanika-sanitizer-http-") as scratch:
        root = Path(scratch)
        (root / "config").symlink_to(Path(__file__).resolve().parents[2] / "config", target_is_directory=True)
        env = {
            **os.environ,
            "NANIKA_BIND_ADDRESS": "127.0.0.1",
            "NANIKA_INSTANCE_URL": f"http://127.0.0.1:{PORT}",
            "NANIKA_UPLOAD_ORIGIN": "https://uploads.example.test",
            "PORT": str(PORT),
            "NANIKA_STORAGE_PATH": str(root / "storage"),
            "NANIKA_DEV_AUTO_VERIFY": "true",
            "NANIKA_DEPLOYMENT_MODE": "self-hosted",
            "NANIKA_LOCAL_UPLOADS": "true",
            "PUBSHARE_ENABLED": "true",
            "PUBSHARE_ROOT": str(root / "pubshare"),
            "PUBSHARE_MASTER_KEY": "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=",
            "RESEND_FROM_EMAIL": "no-reply@example.test",
        }
        server = subprocess.Popen([Path(executable).resolve(strict=True)], cwd=root, env=env)
        try:
            for _ in range(100):
                if server.poll() is not None:
                    raise RuntimeError(f"Backend exited during startup with status {server.returncode}")
                try:
                    request("GET", "/health", (200,))
                    break
                except OSError:
                    time.sleep(0.1)
            else:
                raise RuntimeError("Backend did not become ready")
            exercise()
        finally:
            if server.poll() is None:
                server.send_signal(signal.SIGTERM)
            try:
                status = server.wait(timeout=30)
            except subprocess.TimeoutExpired:
                server.kill()
                server.wait()
                raise
            if status:
                raise RuntimeError(f"Instrumented backend exited with status {status}")
        print("Instrumented HTTP smoke passed")


if __name__ == "__main__":
    main(sys.argv[1])
