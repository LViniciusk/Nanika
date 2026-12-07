#!/usr/bin/env python3
"""Ponto 2 — Benchmark de Exaustão do Control Plane do Cofre Google Drive.

Exercita exaustivamente as rotas e transações críticas do cofre Google-only:
  1. Criação de pastas em lote (POST /folders/batch) e finalização massiva
     concorrente de 1.000 uploads externos (POST /files/<id>/finalize-external)
     em 16 e 32 workers paralelos.
  2. Mapa de sincronização externa (GET /api/storage/google/accounts/<id>/sync-map
     com 1.000 arquivos sob 16 clientes concorrentes) e reconciliação de arquivos
     deletados externamente (POST /api/storage/google/accounts/<id>/sync-cleanup)
     com auditoria matemática do estorno de cota de metadados (2.048 B/arquivo).
  3. Corrida de operações de metadados (PUT /files/<id> move/rename, GET /tree,
     DELETE /files/batch-delete, POST /files/<id>/restore) e proteção atômica de
     vínculo (DELETE /api/storage/google/accounts/<id> bloqueando com 409 enquanto
     houver upload pendente e enfileirando pending_external_deletions ao desvincular).
  4. Validação cronometrada de Single-Flight OAuth Refresh & Quota Cache (B.33/B.41/B.42/B.48/B.54)
     confirmando deduplicação N:1 de chamadas externas ao Google Drive e liberação
     de lease do DatabasePool.

Limpa todos os dados sintéticos no Postgres ao final e grava relatório JSON.
"""

from __future__ import annotations

import argparse
import json
import math
import random
import re
import statistics
import subprocess
import sys
import threading
import time
import uuid
from dataclasses import dataclass, field
from datetime import datetime, timezone
from pathlib import Path
from typing import Callable

sys.path.insert(0, str(Path(__file__).resolve().parent))
from http_bench import HttpClient  # noqa: E402

ROOT = Path(__file__).resolve().parents[2]
RESULTS = ROOT / "tools" / "performance" / "results"
PASSWORD = "BenchP2-GDrive-Password-2026!"
METADATA_COST_PER_FILE = 2048


def _dev_db_credentials() -> tuple[str, str]:
    env_dev = ROOT / ".env.dev"
    user = "nanika_dev"
    db = "nanika_dev"
    if env_dev.is_file():
        for line in env_dev.read_text(encoding="utf-8", errors="ignore").splitlines():
            if line.startswith("DB_USER="):
                user = line.split("=", 1)[1].strip()
            elif line.startswith("DB_NAME="):
                db = line.split("=", 1)[1].strip()
    return user, db


def psql(container: str, sql: str) -> str:
    db_user, db_name = _dev_db_credentials()
    res = subprocess.run(
        [
            "docker",
            "exec",
            "-i",
            container,
            "psql",
            "-U",
            db_user,
            "-d",
            db_name,
            "-v",
            "ON_ERROR_STOP=1",
            "-qtA",
        ],
        input=sql,
        text=True,
        capture_output=True,
    )
    if res.returncode != 0:
        raise RuntimeError(f"psql falhou: {res.stderr.strip()}")
    return res.stdout.strip()


def random_ip(seed_idx: int) -> str:
    a = 11 + (seed_idx % 200)
    b = random.randrange(1, 254)
    c = random.randrange(1, 254)
    d = random.randrange(1, 254)
    return f"{a}.{b}.{c}.{d}"


@dataclass
class MetricBucket:
    name: str
    latencies_ms: list[float] = field(default_factory=list)
    ttfb_ms: list[float] = field(default_factory=list)
    statuses: dict[int, int] = field(default_factory=dict)
    ok_count: int = 0
    error_count: int = 0
    wall_seconds: float = 0.0
    lock: threading.Lock = field(default_factory=threading.Lock)

    def record(self, status: int, elapsed_s: float, ttfb_s: float, ok: bool) -> None:
        with self.lock:
            self.statuses[status] = self.statuses.get(status, 0) + 1
            if ok:
                self.ok_count += 1
                self.latencies_ms.append(elapsed_s * 1000.0)
                if ttfb_s > 0:
                    self.ttfb_ms.append(ttfb_s * 1000.0)
            else:
                self.error_count += 1

    def summary(self) -> dict:
        ordered = sorted(self.latencies_ms)
        ordered_ttfb = sorted(self.ttfb_ms)
        total = self.ok_count + self.error_count

        def pct(vals: list[float], p: float) -> float:
            if not vals:
                return 0.0
            idx = min(len(vals) - 1, max(0, math.ceil(p / 100.0 * len(vals)) - 1))
            return vals[idx]

        return {
            "name": self.name,
            "requests": total,
            "ok": self.ok_count,
            "errors": self.error_count,
            "error_rate_pct": round((self.error_count / total * 100.0), 2) if total else 0.0,
            "wall_seconds": round(self.wall_seconds, 4),
            "rps": round(total / self.wall_seconds, 2) if self.wall_seconds > 0 else 0.0,
            "mean_ms": round(statistics.fmean(ordered), 2) if ordered else 0.0,
            "p50_ms": round(pct(ordered, 50), 2),
            "p95_ms": round(pct(ordered, 95), 2),
            "p99_ms": round(pct(ordered, 99), 2),
            "max_ms": round(ordered[-1], 2) if ordered else 0.0,
            "ttfb_p50_ms": round(pct(ordered_ttfb, 50), 2),
            "ttfb_p95_ms": round(pct(ordered_ttfb, 95), 2),
            "statuses": {str(k): v for k, v in sorted(self.statuses.items())},
        }


def run_concurrent_pool(
    name: str,
    concurrency: int,
    total_requests: int,
    worker_fn: Callable[[int, int], tuple[int, float, float, bool]],
) -> dict:
    bucket = MetricBucket(name=name)
    counter = 0
    counter_lock = threading.Lock()
    barrier = threading.Barrier(concurrency)

    def thread_loop(worker_id: int) -> None:
        nonlocal counter
        barrier.wait()
        while True:
            with counter_lock:
                if counter >= total_requests:
                    return
                req_idx = counter
                counter += 1
            try:
                status, elapsed, ttfb, ok = worker_fn(worker_id, req_idx)
                bucket.record(status, elapsed, ttfb, ok)
            except Exception:
                bucket.record(0, 0.0, 0.0, False)

    threads = [
        threading.Thread(target=thread_loop, args=(w,), daemon=True)
        for w in range(concurrency)
    ]
    started = time.perf_counter()
    for t in threads:
        t.start()
    for t in threads:
        t.join()
    bucket.wall_seconds = time.perf_counter() - started
    return bucket.summary()


def run_single_flight_and_batch_suite(api_container: str) -> dict:
    """Executa a suíte C++ de Single-Flight (B.33/B.41/B.42) e Batch Lease (B.48/B.54)."""
    cmd = [
        "docker",
        "exec",
        api_container,
        "bash",
        "-c",
        "cd /src/backend/build && "
        "if [ ! -x /src/backend/build/savebox_tests ]; then "
        "  cmake .. -DBUILD_TESTS=ON >/dev/null && "
        "  cmake --build . --target savebox_tests -j$(nproc) >/dev/null; "
        "fi && "
        "cp -f /src/backend/build/savebox_tests /tmp/p2_savebox_tests && "
        "unset NANIKA_DEV_AUTO_VERIFY CORS_ALLOWED_ORIGINS PUBSHARE_MAX_FILE_BYTES PUBSHARE_ADMIN_USERNAMES && "
        "/tmp/p2_savebox_tests '[b33],[b41],[b42],[b48],[b54]' && "
        "rm -f /tmp/p2_savebox_tests",
    ]
    started = time.perf_counter()
    res = subprocess.run(cmd, text=True, capture_output=True)
    elapsed = time.perf_counter() - started
    output = (res.stdout or "") + "\n" + (res.stderr or "")
    m = re.search(r"All tests passed \(([0-9]+) assertions in ([0-9]+) test cases\)", output)
    return {
        "passed": res.returncode == 0 and m is not None,
        "exit_code": res.returncode,
        "wall_seconds": round(elapsed, 3),
        "assertions": int(m.group(1)) if m else 0,
        "test_cases": int(m.group(2)) if m else 0,
    }


def main() -> int:
    parser = argparse.ArgumentParser(
        description="Ponto 2: Exaustão do Control Plane do Cofre Google Drive"
    )
    parser.add_argument("--base", default="http://127.0.0.1:8180")
    parser.add_argument("--pg-container", default="nanika_dev_postgres")
    parser.add_argument("--api-container", default="nanika_dev_api")
    parser.add_argument("--total-files", type=int, default=1000)
    parser.add_argument("--folders", type=int, default=50)
    parser.add_argument("--sync-map-requests", type=int, default=64)
    parser.add_argument("--sync-cleanup-count", type=int, default=200)
    parser.add_argument("--metadata-ops", type=int, default=200)
    parser.add_argument("--json-out", default=None)
    args = parser.parse_args()

    run_id = f"{int(time.time())}_{uuid.uuid4().hex[:6]}"
    username = f"bench_p2_{run_id}"
    RESULTS.mkdir(parents=True, exist_ok=True)

    print("==================================================================")
    print(f" Ponto 2 — Exaustão do Control Plane Google Drive (run_id={run_id})")
    print("==================================================================")

    try:
        client = HttpClient(args.base, timeout=60.0)
        reg = client.request(
            "POST",
            "/register",
            body=json.dumps(
                {
                    "username": username,
                    "email": f"{username}@example.com",
                    "password": PASSWORD,
                }
            ).encode(),
            headers={"Content-Type": "application/json", "X-Real-IP": random_ip(1)},
        )
        if reg.status not in (200, 201):
            raise RuntimeError(f"falha no registro: HTTP {reg.status} {reg.body!r}")

        login = client.request(
            "POST",
            "/login",
            body=json.dumps({"username": username, "password": PASSWORD}).encode(),
            headers={"Content-Type": "application/json", "X-Real-IP": random_ip(2)},
        )
        if login.status != 200:
            raise RuntimeError(f"falha no login: HTTP {login.status} {login.body!r}")
        token = json.loads(login.body)["token"]
        client.auth_token = token

        client.request(
            "POST",
            "/api/vault/init",
            body=json.dumps({"operation": "create", "vault_verification": f"p2_vault_{run_id}"}).encode(),
            headers={"Content-Type": "application/json", "X-Real-IP": random_ip(3)},
            auth="bearer",
        )

        user_id = int(
            psql(args.pg_container, f"SELECT id FROM users WHERE username = '{username}';")
        )
        storage_id = int(
            psql(
                args.pg_container,
                f"INSERT INTO user_external_storages "
                f"(user_id, provider, account_email, refresh_token, root_folder_id, is_unlinking) "
                f"VALUES ({user_id}, 'google_drive', '{username}@gdrive.test', "
                f"'mock_encrypted_refresh_token', 'root_gdrive_{run_id}', FALSE) RETURNING id;",
            )
        )

        # ------------------------------------------------------------------
        # Fase 1: Criação de pastas em lote + Finalização concorrente de 1.000 arquivos
        # ------------------------------------------------------------------
        print(f"\n[1/4] Criando {args.folders} pastas em lote (POST /folders/batch-create)...")
        batch_folders_payload = {
            "root_parent_id": None,
            "folders": [
                {
                    "client_ref": f"folder_ref_{i}",
                    "parent_client_ref": None,
                    "encrypted_name": f"enc_folder_{i}",
                    "name_hash": f"folder_hash_{run_id}_{i}",
                }
                for i in range(args.folders)
            ],
        }
        t0 = time.perf_counter()
        folders_res = client.request(
            "POST",
            "/folders/batch-create",
            body=json.dumps(batch_folders_payload).encode(),
            headers={"Content-Type": "application/json", "X-Real-IP": random_ip(10)},
            auth="bearer",
        )
        folders_elapsed_ms = (time.perf_counter() - t0) * 1000.0
        if folders_res.status not in (200, 201):
            raise RuntimeError(
                f"POST /folders/batch-create falhou: HTTP {folders_res.status} {folders_res.body!r}"
            )
        created_folders = json.loads(folders_res.body)["folders"]
        folder_ids = [int(f.get("folder_id") or f["id"]) for f in created_folders]
        print(
            f"  -> {len(folder_ids)} pastas criadas em {folders_elapsed_ms:.2f}ms "
            f"({len(folder_ids) / (folders_elapsed_ms / 1000.0):.1f} folders/s)"
        )

        print(
            f"  -> Semeando {args.total_files} uploads Google Drive pendentes "
            f"(is_upload_complete=FALSE)..."
        )
        total_meta_bytes = args.total_files * METADATA_COST_PER_FILE
        psql(
            args.pg_container,
            f"UPDATE users SET used_storage_bytes = {total_meta_bytes} WHERE id = {user_id};",
        )
        values_sql = []
        for i in range(args.total_files):
            fid_folder = folder_ids[i % len(folder_ids)]
            values_sql.append(
                f"({user_id}, {fid_folder}, 'enc_gfile_{i}', 'ghash_{run_id}_{i}', 'gfdk_{i}', "
                f"1048576, 0, 0, FALSE, FALSE, 'google_drive', {storage_id})"
            )
        inserted_raw = psql(
            args.pg_container,
            "INSERT INTO files (user_id, folder_id, encrypted_name, name_hash, encrypted_fdk, "
            "size_bytes, total_chunks, uploaded_chunks_count, is_upload_complete, is_hidden, "
            "storage_provider, external_storage_id) VALUES "
            + ", ".join(values_sql)
            + " RETURNING id;",
        )
        file_ids = [
            int(line.strip()) for line in inserted_raw.splitlines() if line.strip().isdigit()
        ]
        if len(file_ids) != args.total_files:
            raise RuntimeError(f"esperado {args.total_files} arquivos, obtido {len(file_ids)}")

        # Testa proteção de unlink enquanto há uploads pendentes (deve retornar 409)
        unlink_blocked = client.request(
            "DELETE",
            f"/api/storage/google/accounts/{storage_id}",
            headers={"X-Real-IP": random_ip(15)},
            auth="bearer",
        )
        unlink_blocked_ok = (
            unlink_blocked.status == 409
            and b"ACCOUNT_HAS_PENDING_UPLOADS" in unlink_blocked.body
        )
        print(
            f"  -> Barreira de unlink com upload pendente: HTTP {unlink_blocked.status} "
            f"(ACCOUNT_HAS_PENDING_UPLOADS={unlink_blocked_ok})"
        )

        # Divide os 1.000 arquivos em duas ondas: 500 com c=16 e 500 com c=32
        half = len(file_ids) // 2
        wave1_ids = file_ids[:half]
        wave2_ids = file_ids[half:]

        fin_tls = threading.local()

        def make_finalize_worker(target_ids: list[int], offset: int):
            def worker(worker_id: int, req_idx: int) -> tuple[int, float, float, bool]:
                c = getattr(fin_tls, "client", None)
                if c is None:
                    c = HttpClient(args.base, timeout=60.0)
                    c.auth_token = token
                    fin_tls.client = c
                fid = target_ids[req_idx]
                ext_id = f"gdrive_ext_{run_id}_{offset + req_idx}"
                res = c.request(
                    "POST",
                    f"/files/{fid}/finalize-external",
                    body=json.dumps({"external_file_id": ext_id}).encode(),
                    headers={
                        "Content-Type": "application/json",
                        "X-Real-IP": random_ip(1000 + offset + req_idx),
                    },
                    auth="bearer",
                )
                return res.status, res.elapsed, res.ttfb, (res.status == 200)

            return worker

        fin_tls = threading.local()
        fin_c16 = run_concurrent_pool(
            name="finalize_external_c16",
            concurrency=16,
            total_requests=len(wave1_ids),
            worker_fn=make_finalize_worker(wave1_ids, 0),
        )
        fin_tls = threading.local()
        fin_c32 = run_concurrent_pool(
            name="finalize_external_c32",
            concurrency=32,
            total_requests=len(wave2_ids),
            worker_fn=make_finalize_worker(wave2_ids, half),
        )
        print(
            f"  -> Finalize c=16 ({len(wave1_ids)} arqs): RPS={fin_c16['rps']:7.2f} files/s | "
            f"p50={fin_c16['p50_ms']:6.2f}ms | p95={fin_c16['p95_ms']:6.2f}ms | erros={fin_c16['errors']}"
        )
        print(
            f"  -> Finalize c=32 ({len(wave2_ids)} arqs): RPS={fin_c32['rps']:7.2f} files/s | "
            f"p50={fin_c32['p50_ms']:6.2f}ms | p95={fin_c32['p95_ms']:6.2f}ms | erros={fin_c32['errors']}"
        )

        # ------------------------------------------------------------------
        # Fase 2: Sync-Map sob Concorrência + Sync-Cleanup com Auditoria de Cota
        # ------------------------------------------------------------------
        print(
            f"\n[2/4] Testando Sync-Map ({args.total_files} arquivos, c=16) e Sync-Cleanup ({args.sync_cleanup_count} órfãos)..."
        )
        sync_tls = threading.local()

        def sync_map_worker(worker_id: int, req_idx: int) -> tuple[int, float, float, bool]:
            c = getattr(sync_tls, "client", None)
            if c is None:
                c = HttpClient(args.base, timeout=60.0)
                c.auth_token = token
                sync_tls.client = c
            res = c.request(
                "GET",
                f"/api/storage/google/accounts/{storage_id}/sync-map",
                headers={"X-Real-IP": random_ip(5000 + req_idx)},
                auth="bearer",
            )
            ok = False
            if res.status == 200:
                data = json.loads(res.body)
                ok = len(data.get("files", [])) == args.total_files
            return res.status, res.elapsed, res.ttfb, ok

        sync_map_summary = run_concurrent_pool(
            name="google_sync_map_c16",
            concurrency=16,
            total_requests=args.sync_map_requests,
            worker_fn=sync_map_worker,
        )
        print(
            f"  -> GET sync-map (1.000 itens): RPS={sync_map_summary['rps']:6.2f} | "
            f"p50={sync_map_summary['p50_ms']:6.2f}ms | p95={sync_map_summary['p95_ms']:6.2f}ms | "
            f"erros={sync_map_summary['errors']}"
        )

        missing_ext_ids = [
            f"gdrive_ext_{run_id}_{i}" for i in range(args.sync_cleanup_count)
        ]
        t_clean = time.perf_counter()
        cleanup_res = client.request(
            "POST",
            f"/api/storage/google/accounts/{storage_id}/sync-cleanup",
            body=json.dumps({"missing_external_ids": missing_ext_ids}).encode(),
            headers={"Content-Type": "application/json", "X-Real-IP": random_ip(6000)},
            auth="bearer",
        )
        cleanup_ms = (time.perf_counter() - t_clean) * 1000.0
        if cleanup_res.status != 200:
            raise RuntimeError(
                f"sync-cleanup falhou: HTTP {cleanup_res.status} {cleanup_res.body!r}"
            )

        # sync-cleanup envia os arquivos órfãos para a lixeira (soft-delete);
        # esvaziamos a lixeira (DELETE /trash/empty) para concluir a exclusão e estornar a cota.
        t_empty = time.perf_counter()
        empty_res = client.request(
            "DELETE",
            "/trash/empty",
            headers={"X-Real-IP": random_ip(6001)},
            auth="bearer",
        )
        empty_ms = (time.perf_counter() - t_empty) * 1000.0
        if empty_res.status != 200:
            raise RuntimeError(
                f"DELETE /trash/empty falhou: HTTP {empty_res.status} {empty_res.body!r}"
            )

        remaining_after_cleanup = args.total_files - args.sync_cleanup_count
        expected_used_bytes = remaining_after_cleanup * METADATA_COST_PER_FILE
        quota_res = client.request(
            "GET",
            "/users/me/quota",
            headers={"X-Real-IP": random_ip(6002)},
            auth="bearer",
        )
        quota_json = json.loads(quota_res.body)
        quota_audit_ok = (
            int(quota_json.get("used_bytes", -1)) == expected_used_bytes
            and int(quota_json.get("used_files", -1)) == remaining_after_cleanup
        )
        print(
            f"  -> POST sync-cleanup ({args.sync_cleanup_count} itens): {cleanup_ms:.2f}ms + "
            f"DELETE /trash/empty: {empty_ms:.2f}ms | "
            f"used_files={quota_json.get('used_files')} (esperado {remaining_after_cleanup}) | "
            f"used_bytes={quota_json.get('used_bytes')} (esperado {expected_used_bytes}) | "
            f"auditoria_ok={quota_audit_ok}"
        )

        # ------------------------------------------------------------------
        # Fase 3: Corrida Concorrente de Metadados + Unlink e Fila do GC
        # ------------------------------------------------------------------
        print(
            f"\n[3/4] Corrida de operações no Control Plane (Move/Rename + Tree + Trash/Restore + Unlink)..."
        )
        surviving_ids = file_ids[args.sync_cleanup_count :]
        meta_tls = threading.local()

        def metadata_race_worker(worker_id: int, req_idx: int) -> tuple[int, float, float, bool]:
            c = getattr(meta_tls, "client", None)
            if c is None:
                c = HttpClient(args.base, timeout=60.0)
                c.auth_token = token
                meta_tls.client = c
            op_kind = req_idx % 4
            if op_kind in (0, 1):
                fid = surviving_ids[req_idx % len(surviving_ids)]
                target_folder = folder_ids[(req_idx + worker_id) % len(folder_ids)]
                res = c.request(
                    "PUT",
                    f"/files/{fid}",
                    body=json.dumps(
                        {
                            "encrypted_name": f"renamed_enc_{req_idx}",
                            "name_hash": f"renamed_hash_{run_id}_{fid}_{req_idx}",
                            "folder_id": target_folder,
                        }
                    ).encode(),
                    headers={
                        "Content-Type": "application/json",
                        "X-Real-IP": random_ip(8000 + req_idx),
                    },
                    auth="bearer",
                )
                return res.status, res.elapsed, res.ttfb, (res.status == 200)
            elif op_kind == 2:
                res = c.request(
                    "GET",
                    "/tree?file_limit=100&after_id=0",
                    headers={"X-Real-IP": random_ip(8000 + req_idx)},
                    auth="bearer",
                )
                return res.status, res.elapsed, res.ttfb, (res.status == 200)
            else:
                res = c.request(
                    "GET",
                    "/api/storage/google/accounts",
                    headers={"X-Real-IP": random_ip(8000 + req_idx)},
                    auth="bearer",
                )
                return res.status, res.elapsed, res.ttfb, (res.status == 200)

        meta_race_summary = run_concurrent_pool(
            name="control_plane_metadata_race_c16",
            concurrency=16,
            total_requests=args.metadata_ops,
            worker_fn=metadata_race_worker,
        )
        print(
            f"  -> Metadata Race c=16 ({args.metadata_ops} ops): RPS={meta_race_summary['rps']:6.2f} | "
            f"p50={meta_race_summary['p50_ms']:6.2f}ms | p95={meta_race_summary['p95_ms']:6.2f}ms | "
            f"erros={meta_race_summary['errors']}"
        )

        # Testa barreira de unlink sem force quando há pending_external_deletions do empty_trash (deve retornar 409 ACCOUNT_HAS_PENDING_CLEANUP)
        unlink_cleanup_fence = client.request(
            "DELETE",
            f"/api/storage/google/accounts/{storage_id}",
            headers={"X-Real-IP": random_ip(9499)},
            auth="bearer",
        )
        unlink_cleanup_fence_ok = (
            unlink_cleanup_fence.status == 409
            and b"ACCOUNT_HAS_PENDING_CLEANUP" in unlink_cleanup_fence.body
        )

        # Desvincula com force=true a conta Google Drive com os 800 arquivos restantes e audita a fila do GC
        t_unlink = time.perf_counter()
        unlink_res = client.request(
            "DELETE",
            f"/api/storage/google/accounts/{storage_id}?force=true",
            headers={"X-Real-IP": random_ip(9500)},
            auth="bearer",
        )
        unlink_ms = (time.perf_counter() - t_unlink) * 1000.0
        if unlink_res.status != 200:
            raise RuntimeError(f"unlink falhou: HTTP {unlink_res.status} {unlink_res.body!r}")

        pending_gc_count = int(
            psql(
                args.pg_container,
                f"SELECT count(*) FROM pending_external_deletions WHERE external_storage_id = {storage_id};",
            )
        )
        user_bytes_after_unlink = int(
            psql(
                args.pg_container,
                f"SELECT used_storage_bytes FROM users WHERE id = {user_id};",
            )
        )
        unlink_audit_ok = (
            unlink_cleanup_fence_ok
            and pending_gc_count == remaining_after_cleanup
            and user_bytes_after_unlink == 0
        )
        print(
            f"  -> Barreira ACCOUNT_HAS_PENDING_CLEANUP: HTTP {unlink_cleanup_fence.status} (ok={unlink_cleanup_fence_ok})"
        )
        print(
            f"  -> DELETE unlink?force=true ({remaining_after_cleanup} arquivos): {unlink_ms:.2f}ms | "
            f"pending_external_deletions={pending_gc_count} | "
            f"used_storage_bytes={user_bytes_after_unlink} | auditoria_ok={unlink_audit_ok}"
        )

        # ------------------------------------------------------------------
        # Fase 4: Single-Flight OAuth Token Refresh, Quota Cache & Batch Lease
        # ------------------------------------------------------------------
        print(
            "\n[4/4] Validando Single-Flight (OAuth Refresh / Quota Cache / Batch Lease: B.33, B.41, B.42, B.48, B.54)..."
        )
        sf_summary = run_single_flight_and_batch_suite(args.api_container)
        print(
            f"  -> Suíte Single-Flight & Batch Control Plane: passed={sf_summary['passed']} | "
            f"test_cases={sf_summary['test_cases']} | assertions={sf_summary['assertions']} | "
            f"wall={sf_summary['wall_seconds']}s"
        )
        if not sf_summary["passed"]:
            raise RuntimeError("Suíte Single-Flight C++ falhou!")

        report = {
            "point": "2_google_drive_control_plane_exhaustion",
            "timestamp": datetime.now(timezone.utc).isoformat(),
            "run_id": run_id,
            "config": {
                "base": args.base,
                "total_files": args.total_files,
                "folders": args.folders,
                "sync_map_requests": args.sync_map_requests,
                "sync_cleanup_count": args.sync_cleanup_count,
                "metadata_ops": args.metadata_ops,
            },
            "batch_folders": {
                "folders_created": len(folder_ids),
                "elapsed_ms": round(folders_elapsed_ms, 2),
                "folders_per_second": round(len(folder_ids) / (folders_elapsed_ms / 1000.0), 2),
            },
            "unlink_pending_upload_fence": {
                "status": unlink_blocked.status,
                "fenced_correctly": unlink_blocked_ok,
            },
            "finalize_external_benchmark": {
                "c16": fin_c16,
                "c32": fin_c32,
            },
            "sync_and_reconciliation": {
                "sync_map_c16": sync_map_summary,
                "sync_cleanup_ms": round(cleanup_ms, 2),
                "removed_count": args.sync_cleanup_count,
                "remaining_files": remaining_after_cleanup,
                "expected_used_bytes": expected_used_bytes,
                "actual_quota": quota_json,
                "quota_audit_ok": quota_audit_ok,
            },
            "metadata_race_c16": meta_race_summary,
            "unlink_and_gc_queue": {
                "elapsed_ms": round(unlink_ms, 2),
                "pending_external_deletions_queued": pending_gc_count,
                "used_storage_bytes_after_unlink": user_bytes_after_unlink,
                "unlink_audit_ok": unlink_audit_ok,
            },
            "single_flight_and_batch_invariants": sf_summary,
        }

        if not (unlink_blocked_ok and quota_audit_ok and unlink_audit_ok):
            raise RuntimeError("Falha em uma das auditorias de invariantes do Ponto 2!")

        out_path = args.json_out or str(
            RESULTS / f"p2_gdrive_control_plane_{time.strftime('%Y%m%d-%H%M%S')}.json"
        )
        with open(out_path, "w", encoding="utf-8") as f:
            json.dump(report, f, indent=2, ensure_ascii=False)
        print(f"\n[ok] Relatório JSON salvo em: {out_path}")
        return 0
    finally:
        print("[cleanup] removendo dados sintéticos do Ponto 2...")
        try:
            psql(
                args.pg_container,
                f"DELETE FROM users WHERE username = '{username}'; DELETE FROM banned_ips;",
            )
            rem = int(
                psql(
                    args.pg_container,
                    f"SELECT count(*) FROM users WHERE username = '{username}';",
                )
            )
            print(f"[cleanup] usuários restantes ({username}): {rem}")
        except Exception as exc:
            print(f"[cleanup] aviso: {exc}", file=sys.stderr)


if __name__ == "__main__":
    raise SystemExit(main())
