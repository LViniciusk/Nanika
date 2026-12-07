#!/usr/bin/env python3
"""Ciclos de vida completos e checagem de vazamentos do Nanika.

Cada ciclo executa:
  criar arquivo -> upload -> download (hash) -> renomear -> mover ->
  compartilhar -> baixar público -> revogar -> lixeira -> restaurar ->
  lixeira -> exclusão definitiva.
Também exercita pastas (criar, renomear, mover, pinar, lixeira, restaurar,
exclusão definitiva), esvaziar lixeira, churn de sessões e isolamento entre
usuários. Ao final consulta o Postgres e o storage para detectar linhas,
chunks, shares, quota ou arquivos físicos órfãos.

Uso (dev, com Postgres acessível):
  python3 tools/performance/lifecycle_bench.py \
      --levels 1,4,8,16 --cycles 3 --size 65536

  python3 tools/performance/lifecycle_bench.py --levels 1 --cycles 5 --keep-data

O modo de checagem usa `docker exec` no container `nanika_dev_postgres`;
use --no-consistency para um alvo remoto.
"""

from __future__ import annotations

import argparse
import base64
import hashlib
import json
import math
import os
import random
import statistics
import subprocess
import sys
import threading
import time
import uuid
from dataclasses import dataclass, field
from datetime import datetime, timezone
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
from http_bench import HttpClient, Response  # noqa: E402

ROOT = Path(__file__).resolve().parents[2]
RESULTS = ROOT / "tools" / "performance" / "results"
PASSWORD = "Lifecycle-Senha-Forte-123!"


# ---------------------------------------------------------------------------
# Métricas
# ---------------------------------------------------------------------------

@dataclass
class OpStat:
    samples: list[tuple[float, float]] = field(default_factory=list)
    statuses: dict[int, int] = field(default_factory=dict)
    errors: list[str] = field(default_factory=list)


class Stats:
    def __init__(self) -> None:
        self._lock = threading.Lock()
        self._ops: dict[str, OpStat] = {}
        self.started = time.perf_counter()
        self.failed_cycles = 0

    def record(self, name: str, response: Response | None, elapsed: float,
               error: str | None = None) -> None:
        with self._lock:
            stat = self._ops.setdefault(name, OpStat())
            if response is not None:
                stat.statuses[response.status] = stat.statuses.get(response.status, 0) + 1
            if error is not None:
                stat.errors.append(error)
            if response is not None and 200 <= response.status < 300:
                stat.samples.append((elapsed, response.ttfb))

    def summary(self) -> dict:
        wall = time.perf_counter() - self.started
        out = {}
        total = 0
        errors = 0
        for name, stat in sorted(self._ops.items()):
            lat = sorted(s[0] * 1000 for s in stat.samples)
            ttfb = sorted(s[1] * 1000 for s in stat.samples if s[1] > 0)
            total += sum(stat.statuses.values())
            errors += len(stat.errors)
            def pct(values: list[float], p: float) -> float:
                if not values:
                    return 0.0
                idx = min(len(values) - 1,
                          max(0, math.ceil(p / 100.0 * len(values)) - 1))
                return values[idx]
            out[name] = {
                "requests": sum(stat.statuses.values()),
                "ok": len(stat.samples),
                "errors": len(stat.errors),
                "p50_ms": pct(lat, 50),
                "p95_ms": pct(lat, 95),
                "p99_ms": pct(lat, 99),
                "status_counts": {str(k): v for k, v in sorted(stat.statuses.items())},
            }
        return {"wall_seconds": wall,
                "total_operations": total,
                "errors": errors,
                "failed_cycles": self.failed_cycles,
                "ops": out}


# ---------------------------------------------------------------------------
# HTTP e ciclo de vida
# ---------------------------------------------------------------------------

class LifecycleError(RuntimeError):
    pass


class User:
    def __init__(self, index: int, base: str, timeout: float):
        self.index = index
        self.suffix = uuid.uuid4().hex[:10]
        self.username = f"life_{int(time.time())}_{index}_{self.suffix}"
        self.ip = f"10.{random.randrange(20, 250)}.{random.randrange(0, 255)}.{random.randrange(1, 254)}"
        self.base = base
        self.timeout = timeout
        self.client = HttpClient(base, timeout=timeout)
        self.token: str | None = None
        self.folder_a: int | None = None
        self.folder_b: int | None = None
        self.file_ids: set[int] = set()
        self.stats: Stats | None = None

    # -- helpers ---------------------------------------------------------
    def request(self, method: str, path: str, *, body: object = None,
                headers: dict[str, str] | None = None, auth: str = "bearer",
                ip: str | None = None) -> Response:
        merged = {"X-Real-IP": ip or self.ip}
        if headers:
            merged.update(headers)
        raw = body
        if body is not None and not isinstance(body, (bytes, bytearray)):
            raw = json.dumps(body).encode()
            merged["Content-Type"] = "application/json"
        self.client.auth_token = self.token
        return self.client.request(method, path, body=raw, headers=merged, auth=auth)

    def json(self, response: Response) -> dict:
        return json.loads(response.body or b"{}")

    def expect(self, response: Response, *statuses: int) -> Response:
        if response.status not in statuses:
            raise LifecycleError(
                f"HTTP {response.status}: {response.body[:180]!r}")
        return response

    def timed(self, name: str, fn) -> Response:
        started = time.perf_counter()
        try:
            response = fn()
            elapsed = time.perf_counter() - started
            if self.stats:
                self.stats.record(name, response, elapsed)
            if response.status >= 500:
                raise LifecycleError(f"{name}: HTTP {response.status}")
            return response
        except Exception as exc:
            if self.stats:
                self.stats.record(name, None, 0.0, f"{type(exc).__name__}: {exc}")
            raise

    def timed_value(self, name: str, fn):
        """Mede uma operação que devolve um valor (id/uuid), não Response."""
        started = time.perf_counter()
        try:
            value = fn()
            elapsed = time.perf_counter() - started
            if self.stats:
                synthetic = Response(200, b"", {}, elapsed, elapsed)
                self.stats.record(name, synthetic, elapsed)
            return value
        except Exception as exc:
            if self.stats:
                self.stats.record(name, None, 0.0, f"{type(exc).__name__}: {exc}")
            raise

    # -- setup -----------------------------------------------------------
    def register_login(self) -> None:
        self.request("POST", "/register", body={
            "username": self.username,
            "email": f"{self.username}@example.com",
            "password": PASSWORD,
        }, auth="none", ip=self.ip)
        response = self.expect(self.request("POST", "/login", body={
            "username": self.username, "password": PASSWORD,
        }, auth="none", ip=self.ip), 200)
        self.token = self.json(response)["token"]
        self.expect(self.request("POST", "/api/vault/init", body={
            "operation": "create",
            "vault_verification": "life-" + uuid.uuid4().hex,
        }), 204)
        self.folder_a = self.create_folder("a")
        self.folder_b = self.create_folder("b")

    def create_folder(self, label: str, parent: int | None = None) -> int:
        response = self.expect(self.request("POST", "/folders", body={
            "parent_id": parent,
            "encrypted_name": base64.b64encode(os.urandom(24)).decode(),
            "name_hash": hashlib.sha256(uuid.uuid4().bytes).hexdigest(),
        }), 201, 200)
        return int(self.json(response)["id"])

    def create_file(self, folder_id: int, data: bytes, *,
                    name_hash: str | None = None,
                    encrypted_name: str | None = None) -> int:
        total_chunks = max(1, math.ceil(len(data) / (4 * 1024 * 1024)))
        response = self.expect(self.request("POST", "/files", body={
            "folder_id": folder_id,
            "encrypted_name": encrypted_name or base64.b64encode(os.urandom(24)).decode(),
            "name_hash": name_hash or hashlib.sha256(uuid.uuid4().bytes).hexdigest(),
            "encrypted_fdk": base64.b64encode(os.urandom(48)).decode(),
            "size_bytes": len(data),
            "total_chunks": total_chunks,
            "storage_provider": "local",
        }), 201)
        file_id = int(self.json(response)["file_id"])
        self.file_ids.add(file_id)
        for index in range(total_chunks):
            chunk = data[index * 4 * 1024 * 1024:(index + 1) * 4 * 1024 * 1024]
            response = self.expect(self.request(
                "POST", f"/files/{file_id}/chunks", body=chunk,
                headers={"Content-Type": "application/octet-stream",
                         "X-Chunk-Index": str(index)}), 200, 201)
            if response.status == 201:
                raise LifecycleError("upload inesperado 201 por chunk")
        return file_id

    def download(self, file_id: int) -> bytes:
        return self.expect(self.request("GET", f"/files/{file_id}/download"), 200).body

    def download_public(self, share_uuid: str) -> bytes:
        return self.expect(self.request(
            "GET", f"/share/{share_uuid}/download", auth="none"), 200).body

    # -- operações -------------------------------------------------------
    def rename_file(self, file_id: int) -> Response:
        return self.expect(self.request("PUT", f"/files/{file_id}", body={
            "encrypted_name": base64.b64encode(os.urandom(24)).decode(),
            "name_hash": hashlib.sha256(uuid.uuid4().bytes).hexdigest(),
        }), 200)

    def move_file(self, file_id: int, folder_id: int) -> Response:
        return self.expect(self.request("PUT", f"/files/{file_id}", body={
            "folder_id": folder_id,
            "name_hash": hashlib.sha256(uuid.uuid4().bytes).hexdigest(),
        }), 200)

    def share_file(self, file_id: int) -> str:
        response = self.expect(self.request("POST", f"/files/{file_id}/share", body={
            "encrypted_name_fdk": base64.b64encode(os.urandom(48)).decode(),
            "create_only": True,
        }), 200)
        return self.json(response)["share_uuid"]

    def revoke_share(self, share_uuid: str) -> Response:
        return self.expect(self.request("DELETE", f"/shares/{share_uuid}"), 200)

    def share_metadata(self, share_uuid: str) -> Response:
        return self.request("GET", f"/share/{share_uuid}", auth="none")

    def trash_file(self, file_id: int) -> Response:
        return self.expect(self.request("DELETE", f"/files/{file_id}"), 200)

    def restore_file(self, file_id: int) -> Response:
        return self.expect(self.request("POST", f"/files/{file_id}/restore", body=b""), 200)

    def hard_delete_file(self, file_id: int) -> Response:
        return self.expect(self.request("DELETE", f"/trash/files/{file_id}"), 200)

    def trash_folder(self, folder_id: int) -> Response:
        return self.expect(self.request("DELETE", f"/folders/{folder_id}"), 200)

    def restore_folder(self, folder_id: int) -> Response:
        return self.expect(self.request("POST", f"/folders/{folder_id}/restore", body=b""), 200)

    def hard_delete_folder(self, folder_id: int) -> Response:
        return self.expect(self.request("DELETE", f"/trash/folders/{folder_id}"), 200)

    def empty_trash(self) -> Response:
        return self.expect(self.request("DELETE", "/trash/empty"), 200)

    def pin_folder(self, folder_id: int) -> Response:
        return self.expect(self.request("PUT", f"/folders/{folder_id}/pin"), 204)

    def unpin_folder(self, folder_id: int) -> Response:
        return self.expect(self.request("DELETE", f"/folders/{folder_id}/pin"), 204)

    def rename_folder(self, folder_id: int) -> Response:
        return self.expect(self.request("PUT", f"/folders/{folder_id}", body={
            "encrypted_name": base64.b64encode(os.urandom(24)).decode(),
            "name_hash": hashlib.sha256(uuid.uuid4().bytes).hexdigest(),
        }), 200)

    def move_folder(self, folder_id: int, parent_id: int) -> Response:
        return self.expect(self.request("PUT", f"/folders/{folder_id}", body={
            "parent_id": parent_id,
            "name_hash": hashlib.sha256(uuid.uuid4().bytes).hexdigest(),
        }), 200)

    def contents(self, folder_id: int) -> dict:
        return self.json(self.expect(self.request(
            "GET", f"/folders/{folder_id}/contents?file_limit=200"), 200))

    def trash_list(self) -> dict:
        return self.json(self.expect(self.request("GET", "/trash"), 200))

    def pending(self, limit: int = 2000) -> dict:
        return self.json(self.expect(self.request(
            "GET", f"/pending-uploads?limit={limit}"), 200))

    def quota(self) -> int:
        return int(self.json(self.expect(
            self.request("GET", "/users/me/quota"), 200))["used_bytes"])

    def session_churn(self, rounds: int = 12) -> dict:
        old_token = self.token
        for i in range(rounds):
            response = self.expect(self.request("POST", "/login", body={
                "username": self.username, "password": PASSWORD,
            }, auth="none",
               ip=f"10.{random.randrange(20, 250)}.{random.randrange(0, 255)}.{i + 1}"),
                200)
            self.token = self.json(response)["token"]
        self.client.auth_token = old_token
        old_status = self.client.request("GET", "/users/me/quota",
                                         headers={"X-Real-IP": self.ip},
                                         auth="bearer").status
        self.client.auth_token = self.token
        new_status = self.request("GET", "/users/me/quota").status
        return {"rounds": rounds, "old_token_status": old_status,
                "new_token_status": new_status}


def file_cycle(user: User, size: int) -> None:
    payload = os.urandom(size)
    digest = hashlib.sha256(payload).hexdigest()
    file_id = user.timed_value("file_create_upload",
                               lambda: _create_and_upload(user, payload))
    user.timed("file_download", lambda: _assert_download(user, file_id, digest))
    user.timed("file_rename", lambda: user.rename_file(file_id))
    user.timed("file_move", lambda: user.move_file(file_id, user.folder_b))
    share_uuid = _share(user, file_id)
    user.timed("share_metadata", lambda: _assert_metadata(user, share_uuid, 200))
    user.timed("share_download", lambda: _assert_public(user, share_uuid, digest))
    user.timed("share_revoke", lambda: user.revoke_share(share_uuid))
    user.timed("share_metadata_after_revoke",
               lambda: _assert_metadata(user, share_uuid, 404))
    user.timed("file_trash", lambda: user.trash_file(file_id))
    user.timed("file_restore", lambda: user.restore_file(file_id))
    user.timed("file_download_after_restore",
               lambda: _assert_download(user, file_id, digest))
    user.timed("file_trash_again", lambda: user.trash_file(file_id))
    user.timed("file_hard_delete", lambda: user.hard_delete_file(file_id))
    user.timed("file_download_after_delete",
               lambda: _assert_status(user, f"/files/{file_id}/download", 404))
    user.timed("file_quota_after_delete", lambda: _assert_quota(user, 0))
    user.timed("file_not_pending", lambda: _assert_not_pending(user, file_id))


def folder_cycle(user: User, size: int) -> None:
    folder_id = user.timed_value("folder_create", lambda: user.create_folder("f"))
    payload = os.urandom(size)
    digest = hashlib.sha256(payload).hexdigest()
    file_id: int | None = None
    try:
        file_id = user.create_file(folder_id, payload)
        user.timed("folder_file_download",
                   lambda: _assert_download(user, file_id, digest))
        user.timed("folder_rename", lambda: user.rename_folder(folder_id))
        user.timed("folder_move", lambda: user.move_folder(folder_id, user.folder_b))
        user.timed("folder_pin", lambda: user.pin_folder(folder_id))
        user.timed("folder_unpin", lambda: user.unpin_folder(folder_id))
        user.timed("folder_contents", lambda: _assert_contents(user, folder_id, file_id))
        user.timed("folder_trash", lambda: user.trash_folder(folder_id))
        user.timed("folder_restore", lambda: user.restore_folder(folder_id))
        user.timed("folder_file_after_restore",
                   lambda: _assert_download(user, file_id, digest))
        user.timed("folder_trash_again", lambda: user.trash_folder(folder_id))
        user.timed("folder_hard_delete", lambda: user.hard_delete_folder(folder_id))
        user.timed("folder_contents_after_delete",
                   lambda: _assert_status(user, f"/folders/{folder_id}/contents", 404))
        user.timed("folder_file_after_delete",
                   lambda: _assert_status(user, f"/files/{file_id}/download", 404))
        user.timed("folder_quota_after_delete", lambda: _assert_quota(user, 0))
    except Exception:
        # tenta limpar o folder se o ciclo falhar no meio
        try:
            user.trash_folder(folder_id)
            user.hard_delete_folder(folder_id)
        except Exception:
            pass
        raise


def _create_and_upload(user: User, payload: bytes) -> int:
    return user.create_file(user.folder_a, payload)


def _assert_download(user: User, file_id: int, digest: str) -> Response:
    response = user.request("GET", f"/files/{file_id}/download")
    if response.status == 200 and hashlib.sha256(response.body).hexdigest() != digest:
        raise LifecycleError("conteúdo do download divergiu")
    if response.status != 200:
        raise LifecycleError(f"download HTTP {response.status}")
    return response


def _assert_public(user: User, share_uuid: str, digest: str) -> Response:
    response = user.request("GET", f"/share/{share_uuid}/download", auth="none")
    if response.status == 200 and hashlib.sha256(response.body).hexdigest() != digest:
        raise LifecycleError("conteúdo do share divergiu")
    if response.status != 200:
        raise LifecycleError(f"share download HTTP {response.status}")
    return response


def _share(user: User, file_id: int) -> str:
    return user.timed_value("share_create", lambda: user.share_file(file_id))


def _assert_metadata(user: User, share_uuid: str, expected: int) -> Response:
    response = user.share_metadata(share_uuid)
    if response.status != expected:
        raise LifecycleError(f"share metadata HTTP {response.status}, esperado {expected}")
    return response


def _assert_status(user: User, path: str, expected: int) -> Response:
    response = user.request("GET", path)
    if response.status != expected:
        raise LifecycleError(f"{path} HTTP {response.status}, esperado {expected}")
    return response


def _assert_quota(user: User, expected: int) -> Response:
    used = user.quota()
    if used != expected:
        raise LifecycleError(f"quota {used}, esperado {expected}")
    return Response(200, b"", {}, 0.0, 0.0)


def _assert_not_pending(user: User, file_id: int) -> Response:
    response = user.request("GET", "/pending-uploads?limit=200")
    if response.status != 200:
        raise LifecycleError(f"pending HTTP {response.status}")
    ids = {int(item["id"]) for item in
           json.loads(response.body).get("pending_uploads", [])}
    if file_id in ids:
        raise LifecycleError(f"arquivo {file_id} ainda está em pendentes")
    return response


def _assert_contents(user: User, folder_id: int, file_id: int) -> Response:
    response = user.request("GET", f"/folders/{folder_id}/contents?file_limit=200")
    if response.status != 200:
        raise LifecycleError(f"contents HTTP {response.status}")
    data = json.loads(response.body)
    ids = {int(item["id"]) for item in data.get("files", [])}
    if file_id not in ids:
        raise LifecycleError("arquivo não apareceu nos contents")
    return response


def empty_trash_cycle(user: User, size: int) -> None:
    payload = os.urandom(size)
    file_id = user.create_file(user.folder_a, payload)
    user.trash_file(file_id)
    user.timed("trash_empty", lambda: user.empty_trash())
    user.timed("after_empty_download",
               lambda: _assert_status(user, f"/files/{file_id}/download", 404))
    user.timed("empty_quota", lambda: _assert_quota(user, 0))


def chunk_cycle(user: User, chunks: int = 4, chunk_size: int = 4 * 1024 * 1024) -> None:
    """Upload fora de ordem e concorrente do mesmo arquivo, validando Range."""
    total = chunks * chunk_size
    payload = os.urandom(total)
    parts = [payload[i * chunk_size:(i + 1) * chunk_size] for i in range(chunks)]

    file_id = user.timed_value(
        "chunk_init", lambda: _init_file(user, total, chunks))
    for index in reversed(range(chunks)):
        user.timed("chunk_reverse_upload",
                   lambda idx=index: user.request(
                       "POST", f"/files/{file_id}/chunks", body=parts[idx],
                       headers={"Content-Type": "application/octet-stream",
                                "X-Chunk-Index": str(idx)}))
    for index in reversed(range(chunks)):
        user.timed("chunk_reverse_range",
                   lambda idx=index: _verify_range(user, file_id, payload,
                                                   idx * chunk_size,
                                                   chunk_size))
    user.trash_file(file_id)
    user.hard_delete_file(file_id)

    # Agora o mesmo arquivo com os chunks em paralelo.
    parallel_id = user.timed_value(
        "chunk_parallel_init", lambda: _init_file(user, total, chunks))
    errors: list[str] = []
    errors_lock = threading.Lock()

    def upload(index: int) -> None:
        client = HttpClient(user.base, timeout=user.timeout)
        client.auth_token = user.token
        try:
            response = client.request(
                "POST", f"/files/{parallel_id}/chunks", body=parts[index],
                headers={"Content-Type": "application/octet-stream",
                         "X-Chunk-Index": str(index),
                         "X-Real-IP": user.ip}, auth="bearer")
            if response.status not in (200, 201):
                with errors_lock:
                    errors.append(f"chunk {index}: HTTP {response.status}")
        except Exception as exc:
            with errors_lock:
                errors.append(f"chunk {index}: {type(exc).__name__}: {exc}")

    started = time.perf_counter()
    workers = [threading.Thread(target=upload, args=(i,), daemon=True)
               for i in range(chunks)]
    for worker in workers:
        worker.start()
    for worker in workers:
        worker.join()
    elapsed = time.perf_counter() - started
    if user.stats:
        user.stats.record("chunk_parallel_upload",
                          Response(200, b"", {}, elapsed, elapsed), elapsed)
    if errors:
        raise LifecycleError("; ".join(errors))
    for index in range(chunks):
        user.timed("chunk_parallel_range",
                   lambda idx=index: _verify_range(user, parallel_id, payload,
                                                   idx * chunk_size,
                                                   chunk_size))
    user.trash_file(parallel_id)
    user.hard_delete_file(parallel_id)


def _init_file(user: User, size: int, chunks: int) -> int:
    response = user.expect(user.request("POST", "/files", body={
        "folder_id": user.folder_a,
        "encrypted_name": base64.b64encode(os.urandom(24)).decode(),
        "name_hash": hashlib.sha256(uuid.uuid4().bytes).hexdigest(),
        "encrypted_fdk": base64.b64encode(os.urandom(48)).decode(),
        "size_bytes": size,
        "total_chunks": chunks,
        "storage_provider": "local",
    }), 201)
    file_id = int(user.json(response)["file_id"])
    user.file_ids.add(file_id)
    return file_id


def _verify_range(user: User, file_id: int, payload: bytes, offset: int,
                  length: int) -> Response:
    response = user.request("GET", f"/files/{file_id}/download",
                            headers={"Range": f"bytes={offset}-{offset + length - 1}"})
    if response.status != 206:
        raise LifecycleError(f"range HTTP {response.status}")
    if hashlib.sha256(response.body).hexdigest() !=             hashlib.sha256(payload[offset:offset + length]).hexdigest():
        raise LifecycleError("range divergiu")
    return response


def repeat_cycle(user: User, size: int, repeats: int, renames: int) -> None:
    """Upa, baixa, renomeia e apaga o mesmo nome lógico várias vezes."""
    payload = os.urandom(size)
    digest = hashlib.sha256(payload).hexdigest()
    name_hash = hashlib.sha256(("repeat-" + uuid.uuid4().hex).encode()).hexdigest()
    encrypted_name = base64.b64encode(os.urandom(24)).decode()
    for _ in range(repeats):
        file_id = user.timed_value(
            "repeat_upload",
            lambda: user.create_file(user.folder_a, payload,
                                     name_hash=name_hash,
                                     encrypted_name=encrypted_name))
        user.timed("repeat_download",
                   lambda: _assert_download(user, file_id, digest))
        for _ in range(renames):
            user.timed("repeat_rename", lambda: user.rename_file(file_id))
        user.timed("repeat_trash", lambda: user.trash_file(file_id))
        user.timed("repeat_hard_delete", lambda: user.hard_delete_file(file_id))
        user.timed("repeat_after_delete",
                   lambda: _assert_status(user, f"/files/{file_id}/download", 404))
    user.timed("repeat_quota", lambda: _assert_quota(user, 0))


def incomplete_cycle(user: User) -> None:
    """Arquivo com apenas 1 de 2 chunks, enviado à lixeira e apagado."""
    total = 8 * 1024 * 1024
    payload = os.urandom(4 * 1024 * 1024)
    file_id = user.timed_value("incomplete_init", lambda: _init_file(user, total, 2))
    user.timed("incomplete_upload",
               lambda: user.request("POST", f"/files/{file_id}/chunks",
                                    body=payload,
                                    headers={"Content-Type": "application/octet-stream",
                                             "X-Chunk-Index": "0"}))
    user.timed("incomplete_pending", lambda: _assert_pending(user, file_id, True))
    user.timed("incomplete_trash", lambda: user.trash_file(file_id))
    user.timed("incomplete_hard_delete", lambda: user.hard_delete_file(file_id))
    user.timed("incomplete_quota", lambda: _assert_quota(user, 0))
    user.timed("incomplete_after_delete",
               lambda: _assert_status(user, f"/files/{file_id}/download", 404))


def conflict_cycle(user: User) -> None:
    """Restaurar um nome que já existe deve dar 409, sem duplicar dados."""
    name_hash = hashlib.sha256(uuid.uuid4().bytes).hexdigest()
    payload = os.urandom(1024)
    first = user.timed_value(
        "conflict_create_a",
        lambda: user.create_file(user.folder_a, payload, name_hash=name_hash))
    user.timed("conflict_trash_a", lambda: user.trash_file(first))
    second = user.timed_value(
        "conflict_create_b",
        lambda: user.create_file(user.folder_a, payload, name_hash=name_hash))
    user.timed("conflict_restore_a",
               lambda: _assert_restore_conflict(user, first))
    user.timed("conflict_hard_delete_a", lambda: user.hard_delete_file(first))
    user.timed("conflict_trash_b", lambda: user.trash_file(second))
    user.timed("conflict_hard_delete_b", lambda: user.hard_delete_file(second))
    user.timed("conflict_quota", lambda: _assert_quota(user, 0))


def _assert_pending(user: User, file_id: int, expected: bool) -> Response:
    response = user.request("GET", "/pending-uploads?limit=200")
    if response.status != 200:
        raise LifecycleError(f"pending HTTP {response.status}")
    ids = {int(item["id"]) for item in
           json.loads(response.body).get("pending_uploads", [])}
    if (file_id in ids) != expected:
        raise LifecycleError(
            f"arquivo {file_id} em pendentes={file_id in ids}, esperado={expected}")
    return response


def _assert_restore_conflict(user: User, file_id: int) -> Response:
    response = user.request("POST", f"/files/{file_id}/restore", body=b"")
    if response.status != 409:
        raise LifecycleError(f"restore conflict HTTP {response.status}, esperado 409")
    return response


def batch_cycle(user: User, count: int, size: int) -> None:
    """Cria, envia para lixeira e apaga em lote; depois esvazia o resto."""
    payload = os.urandom(size)
    file_ids: list[int] = []

    def create_many() -> list[int]:
        for _ in range(count):
            file_ids.append(user.create_file(user.folder_a, payload))
        return file_ids

    user.timed_value("batch_create_100", create_many)
    half = max(1, count // 2)
    first = file_ids[:half]
    second = file_ids[half:]
    user.timed("batch_soft_delete_50",
               lambda: user.request("DELETE", "/files/batch-delete",
                                    body={"file_ids": first}))
    user.timed("batch_hard_delete_50",
               lambda: user.request("DELETE", "/trash/files/batch-delete",
                                    body={"file_ids": first}))
    user.timed("batch_soft_delete_rest",
               lambda: user.request("DELETE", "/files/batch-delete",
                                    body={"file_ids": second}))
    user.timed("batch_empty_trash", lambda: user.empty_trash())
    for file_id in file_ids[:10]:
        user.timed("batch_after_delete",
                   lambda: _assert_status(user, f"/files/{file_id}/download", 404))
    user.timed("batch_quota", lambda: _assert_quota(user, 0))


def race_test(user: User, size: int, threads: int = 16, rounds: int = 5) -> dict:
    """Renomeia/delete/restaura/baixa o MESMO arquivo concorrentemente."""
    payload = os.urandom(size)
    file_id = user.create_file(user.folder_a, payload)
    statuses: dict[str, int] = {}
    failures: list[str] = []
    lock = threading.Lock()

    def worker(worker_id: int) -> None:
        client = HttpClient(user.base, timeout=user.timeout)
        client.auth_token = user.token
        headers = {"X-Real-IP": user.ip}
        for iteration in range(rounds):
            action = ("rename", "trash", "restore", "download")[
                (worker_id + iteration) % 4]
            try:
                if action == "rename":
                    response = client.request("PUT", f"/files/{file_id}", body=json.dumps({
                        "encrypted_name": base64.b64encode(os.urandom(24)).decode(),
                        "name_hash": hashlib.sha256(uuid.uuid4().bytes).hexdigest(),
                    }).encode(), headers={**headers, "Content-Type": "application/json"},
                        auth="bearer")
                elif action == "trash":
                    response = client.request("DELETE", f"/files/{file_id}",
                                              headers=headers, auth="bearer")
                elif action == "restore":
                    response = client.request("POST", f"/files/{file_id}/restore",
                                              body=b"", headers=headers, auth="bearer")
                else:
                    response = client.request("GET", f"/files/{file_id}/download",
                                              headers=headers, auth="bearer")
                with lock:
                    key = f"{action}:{response.status}"
                    statuses[key] = statuses.get(key, 0) + 1
                    if response.status >= 500:
                        failures.append(f"{action} HTTP {response.status}")
            except Exception as exc:
                with lock:
                    failures.append(f"{action}: {type(exc).__name__}: {exc}")

    workers = [threading.Thread(target=worker, args=(i,), daemon=True)
               for i in range(threads)]
    started = time.perf_counter()
    for thread in workers:
        thread.start()
    for thread in workers:
        thread.join()
    wall = time.perf_counter() - started
    # limpa o arquivo, esteja ele na lixeira ou ativo
    user.request("DELETE", f"/files/{file_id}")
    user.request("DELETE", "/trash/empty")
    after = user.request("GET", f"/files/{file_id}/download").status
    if after != 404:
        failures.append(f"arquivo ainda acessível após limpeza: HTTP {after}")
    if user.quota() != 0:
        failures.append(f"quota residual após corrida: {user.quota()}")
    return {"threads": threads, "rounds": rounds, "wall_seconds": wall,
            "statuses": dict(sorted(statuses.items())),
            "failures": failures, "ok": not failures}


# ---------------------------------------------------------------------------
# Consistência / vazamentos
# ---------------------------------------------------------------------------

def psql(container: str, sql: str) -> str:
    result = subprocess.run(
        ["docker", "exec", "-i", container, "sh", "-c",
         'psql -U "$POSTGRES_USER" -d "$POSTGRES_DB" -tA -v ON_ERROR_STOP=1'],
        input=sql, text=True, capture_output=True)
    if result.returncode != 0:
        raise RuntimeError(result.stderr.strip() or "psql falhou")
    return result.stdout


def consistency_check(container: str, usernames: list[str],
                      storage_path: Path) -> dict:
    quoted = ",".join("'" + name.replace("'", "''") + "'" for name in usernames)
    rows = psql(container, f"""
SELECT u.id, u.username, u.email, u.used_storage_bytes,
       (SELECT count(*) FROM files f WHERE f.user_id=u.id),
       (SELECT count(*) FROM folders fo WHERE fo.user_id=u.id),
       (SELECT count(*) FROM files f WHERE f.user_id=u.id AND f.is_upload_complete=FALSE),
       (SELECT count(*) FROM file_chunks c JOIN files f ON f.id=c.file_id WHERE f.user_id=u.id),
       (SELECT count(*) FROM shared_links s JOIN files f ON f.id=s.file_id WHERE f.user_id=u.id),
       (SELECT count(*) FROM user_sessions s WHERE s.user_id=u.id)
FROM users u WHERE u.username IN ({quoted}) ORDER BY u.id;
""")
    users = []
    failures = []
    for line in rows.strip().splitlines():
        if not line.strip():
            continue
        uid, username, email, quota, files, folders, pending, chunks, shares, sessions = \
            line.split("|")
        record = {
            "user_id": int(uid), "username": username,
            "files": int(files), "folders": int(folders),
            "pending": int(pending), "chunks": int(chunks),
            "shares": int(shares), "sessions": int(sessions),
            "used_storage_bytes": int(quota),
        }
        users.append(record)
        if any(record[k] for k in ("files", "folders", "pending", "chunks", "shares")):
            failures.append(f"{username}: resíduos {record}")
        if record["used_storage_bytes"] != 0:
            failures.append(f"{username}: quota residual {record['used_storage_bytes']}")
        if record["sessions"] > 10:
            failures.append(f"{username}: {record['sessions']} sessões (máx. 10)")

    orphan_count = 0
    orphan_samples: list[str] = []
    if storage_path.is_dir():
        valid_raw = psql(container,
                         "SELECT id FROM files UNION SELECT id FROM storage_move_items;")
        valid = {f"{line.strip()}.dat" for line in valid_raw.splitlines() if line.strip()}
        for path in storage_path.glob("*.dat"):
            if path.name not in valid:
                orphan_count += 1
                if len(orphan_samples) < 10:
                    orphan_samples.append(path.name)
    if orphan_count:
        failures.append(f"storage: {orphan_count} arquivos órfãos")

    return {"users": users, "storage_orphans": orphan_count,
            "orphan_samples": orphan_samples, "failures": failures,
            "ok": not failures}


def container_mem_mib(name: str) -> float | None:
    if not name:
        return None
    result = subprocess.run(
        ["docker", "stats", "--no-stream", "--format", "{{.MemUsage}}", name],
        capture_output=True, text=True)
    if result.returncode != 0 or not result.stdout.strip():
        return None
    value = result.stdout.strip().split("/", 1)[0].strip()
    try:
        if value.endswith("MiB"):
            return float(value[:-3])
        if value.endswith("GiB"):
            return float(value[:-3]) * 1024
        if value.endswith("KiB"):
            return float(value[:-3]) / 1024
    except ValueError:
        return None
    return None


def sql_cleanup(container: str, usernames: list[str]) -> None:
    quoted = ",".join("'" + name.replace("'", "''") + "'" for name in usernames)
    psql(container, f"DELETE FROM users WHERE username IN ({quoted});")


# ---------------------------------------------------------------------------
# Execução por nível de usuários
# ---------------------------------------------------------------------------

def isolation_test(owner: User, peer: User, size: int) -> dict:
    peer_folder = peer.create_folder("peer")
    payload = os.urandom(size)
    peer_file = peer.create_file(peer_folder, payload)
    checks = {
        "download_outro_usuario": owner.request(
            "GET", f"/files/{peer_file}/download").status,
        "delete_outro_usuario": owner.request(
            "DELETE", f"/files/{peer_file}").status,
        "contents_outro_usuario": owner.request(
            "GET", f"/folders/{peer_folder}/contents").status,
        "share_outro_usuario": owner.request(
            "POST", f"/files/{peer_file}/share", body={
                "encrypted_name_fdk": base64.b64encode(os.urandom(48)).decode(),
                "create_only": True,
            }).status,
    }
    trash = owner.trash_list()
    # A lixeira de A não pode listar o arquivo de B.
    trash_text = json.dumps(trash)
    leak = str(peer_file) in trash_text
    expected = {"download_outro_usuario": 404, "delete_outro_usuario": 404,
                "contents_outro_usuario": 404, "share_outro_usuario": 404}
    failures = [f"{name}: HTTP {status}, esperado {code}"
                for name, status in checks.items()
                for code in [expected[name]] if status != code]
    if leak:
        failures.append("arquivo de outro usuário apareceu na lixeira")
    # limpa o peer
    try:
        peer.trash_folder(peer_folder)
        peer.hard_delete_folder(peer_folder)
    except Exception:
        pass
    return {"checks": checks, "trash_leak": leak, "failures": failures,
            "ok": not failures}


def run_level(base: str, users_count: int, cycles: int, size: int,
              timeout: float, do_isolation: bool, extras: bool,
              repeat_count: int, renames: int, batch_files: int,
              race_enabled: bool, chunk_enabled: bool, db_container: str,
              keep_data: bool, api_container: str) -> dict:
    print(f"\n[lifecycle] nível users={users_count} cycles={cycles} size={size}")
    users = [User(i, base, timeout) for i in range(users_count + 1)]
    stats = Stats()
    for user in users:
        user.stats = stats
        user.register_login()
    peer = users[-1]
    active = users[:-1]

    def worker(user: User) -> None:
        for _ in range(cycles):
            try:
                file_cycle(user, size)
            except Exception as exc:
                stats.failed_cycles += 1
                print(f"  [erro] {user.username} file_cycle: {exc}")
            try:
                folder_cycle(user, size)
            except Exception as exc:
                stats.failed_cycles += 1
                print(f"  [erro] {user.username} folder_cycle: {exc}")
        if users_count == 1 and user is active[0]:
            try:
                empty_trash_cycle(user, size)
            except Exception as exc:
                stats.failed_cycles += 1
                print(f"  [erro] {user.username} empty_trash_cycle: {exc}")

    rss_before = container_mem_mib(api_container)

    threads = [threading.Thread(target=worker, args=(user,), daemon=True)
               for user in active]
    started = time.perf_counter()
    for thread in threads:
        thread.start()
    for thread in threads:
        thread.join()
    wall = time.perf_counter() - started

    extra_results: dict = {}
    if extras and active:
        user = active[0]
        try:
            repeat_cycle(user, min(size, 64 * 1024), repeat_count, renames)
            extra_results["repeat_file"] = {"ok": True}
        except Exception as exc:
            stats.failed_cycles += 1
            extra_results["repeat_file"] = {"ok": False, "error": str(exc)}
        try:
            incomplete_cycle(user)
            extra_results["incomplete"] = {"ok": True}
        except Exception as exc:
            stats.failed_cycles += 1
            extra_results["incomplete"] = {"ok": False, "error": str(exc)}
        try:
            conflict_cycle(user)
            extra_results["conflict"] = {"ok": True}
        except Exception as exc:
            stats.failed_cycles += 1
            extra_results["conflict"] = {"ok": False, "error": str(exc)}
        if batch_files > 0:
            try:
                batch_cycle(user, min(batch_files, 100), min(size, 1024))
                extra_results["batch"] = {"ok": True}
            except Exception as exc:
                stats.failed_cycles += 1
                extra_results["batch"] = {"ok": False, "error": str(exc)}
        if chunk_enabled:
            try:
                chunk_cycle(user)
                extra_results["chunks"] = {"ok": True}
            except Exception as exc:
                stats.failed_cycles += 1
                extra_results["chunks"] = {"ok": False, "error": str(exc)}
        if race_enabled:
            try:
                extra_results["race"] = race_test(user, min(size, 64 * 1024))
                if not extra_results["race"].get("ok", True):
                    stats.failed_cycles += 1
            except Exception as exc:
                stats.failed_cycles += 1
                extra_results["race"] = {"ok": False, "error": str(exc)}

    isolation = {"ok": True, "skipped": True}
    if do_isolation:
        isolation = isolation_test(active[0], peer, min(size, 64 * 1024))

    session = {"skipped": True}
    if users_count == 1:
        try:
            session = active[0].session_churn(12)
        except Exception as exc:
            session = {"error": str(exc)}

    # Remove as pastas-base de todos os usuários; qualquer arquivo residual
    # dentro delas já teria sido contado em failed_cycles.
    for user in users:
        for folder_id in (user.folder_a, user.folder_b):
            if not folder_id:
                continue
            try:
                user.trash_folder(folder_id)
                user.hard_delete_folder(folder_id)
            except Exception as exc:
                stats.failed_cycles += 1
                print(f"  [erro] limpeza da pasta {folder_id}: {exc}")

    summary = stats.summary()
    summary.update({
        "users": users_count, "cycles_per_user": cycles,
        "wall_seconds": wall,
        "ops_per_second": summary["total_operations"] / wall if wall else 0,
        "isolation": isolation,
        "session_churn": session,
        "extras": extra_results,
    })
    print(f"  wall={wall:.2f}s ops={summary['total_operations']} "
          f"req/s={summary['ops_per_second']:.1f} "
          f"erros={summary['errors']} ciclos_falhos={summary['failed_cycles']}")
    for name, op in summary["ops"].items():
        if op["requests"]:
            print(f"    {name:<32} n={op['requests']:<5} "
                  f"p50={op['p50_ms']:7.2f}ms p95={op['p95_ms']:8.2f}ms "
                  f"p99={op['p99_ms']:8.2f}ms err={op['errors']}")

    consistency = {"ok": True, "skipped": True, "failures": []}
    usernames = [u.username for u in users]
    if do_isolation:
        consistency = consistency_check(db_container, usernames,
                                        ROOT / ".dev-data" / "storage")
        print(f"  consistência: ok={consistency['ok']} "
              f"órfãos={consistency['storage_orphans']} "
              f"falhas={len(consistency['failures'])}")
        for failure in consistency["failures"][:8]:
            print(f"    [consistência] {failure}")
        if not keep_data:
            try:
                sql_cleanup(db_container, usernames)
            except Exception as exc:
                print(f"  [aviso] limpeza SQL falhou: {exc}")
        else:
            print("  [keep-data] usuários mantidos no banco")

    rss_after = container_mem_mib(api_container)
    memory = {"before_mib": rss_before, "after_mib": rss_after,
              "delta_mib": (rss_after - rss_before)
              if rss_before is not None and rss_after is not None else None}
    summary["memory"] = memory
    if memory["delta_mib"] is not None and memory["delta_mib"] > 100:
        consistency["failures"].append(
            f"memória cresceu {memory['delta_mib']:.1f} MiB")
        consistency["ok"] = False
    return {"summary": summary, "consistency": consistency}


def main() -> int:
    parser = argparse.ArgumentParser(description="Ciclos de vida e vazamentos")
    parser.add_argument("--base", default="http://127.0.0.1:8180")
    parser.add_argument("--levels", default="1,4,8,16,32",
                        help="lista de usuários simultâneos, ex.: 1,4,8,16,32")
    parser.add_argument("--cycles", type=int, default=3)
    parser.add_argument("--size", type=int, default=64 * 1024)
    parser.add_argument("--timeout", type=float, default=60.0)
    parser.add_argument("--no-consistency", action="store_true",
                        help="não consulta Postgres/storage (alvo remoto)")
    parser.add_argument("--no-extras", dest="extras", action="store_false",
                        default=True,
                        help="desativa repetição, lote e corrida")
    parser.add_argument("--repeat-file", type=int, default=20,
                        help="uploads/deletes do mesmo nome lógico")
    parser.add_argument("--renames", type=int, default=3)
    parser.add_argument("--batch-files", type=int, default=100,
                        help="0 desativa o teste de lote")
    parser.add_argument("--no-race", dest="race", action="store_false",
                        default=True, help="desativa a corrida no mesmo arquivo")
    parser.add_argument("--no-chunk-stress", dest="chunks",
                        action="store_false", default=True,
                        help="desativa chunks fora de ordem/paralelos")
    parser.add_argument("--db-container", default="nanika_dev_postgres")
    parser.add_argument("--api-container", default="nanika_dev_api",
                        help="container para medir RSS (vazio desativa)")
    parser.add_argument("--keep-data", action="store_true")
    parser.add_argument("--json-out", default=None)
    args = parser.parse_args()

    if args.size > 4 * 1024 * 1024:
        parser.error("--size deve ser <= 4 MiB (download sem Range)")
    levels = [int(item) for item in args.levels.split(",") if item.strip()]
    if not levels or any(level < 1 for level in levels):
        parser.error("--levels deve conter inteiros >= 1")

    print(f"[lifecycle] base={args.base} níveis={levels} "
          f"cycles={args.cycles} size={args.size}")
    do_consistency = not args.no_consistency
    results = []
    for level in levels:
        results.append(run_level(
            args.base, level, args.cycles, args.size, args.timeout,
            do_consistency, args.extras and level == levels[0],
            args.repeat_file, args.renames, args.batch_files, args.race,
            args.chunks, args.db_container, args.keep_data, args.api_container))

    report = {
        "environment": {
            "timestamp": datetime.now(timezone.utc).isoformat(),
            "base": args.base, "levels": levels,
            "cycles_per_user": args.cycles, "size_bytes": args.size,
            "consistency_enabled": do_consistency,
        },
        "levels": results,
    }
    RESULTS.mkdir(parents=True, exist_ok=True)
    path = args.json_out or str(
        RESULTS / f"lifecycle_{time.strftime('%Y%m%d-%H%M%S')}.json")
    with open(path, "w", encoding="utf-8") as handle:
        json.dump(report, handle, indent=2, ensure_ascii=False)
    print(f"\n[lifecycle] JSON: {path}")

    failed = any(
        level["summary"]["errors"] or level["summary"]["failed_cycles"]
        or not level["consistency"].get("ok", True)
        or not level["summary"].get("isolation", {}).get("ok", True)
        for level in results
    )
    return 1 if failed else 0


if __name__ == "__main__":
    raise SystemExit(main())
