#!/usr/bin/env python3
"""Ponto 5 — Benchmark de Exaustão do Compartilhamento Público Google Drive (/share/:uuid).

Valida a capacidade, atomicidade e invariantes do compartilhamento público zero-bandwidth:
  1. Tempestade de leitura de metadados públicos (GET /share/<uuid> em c=32 e c=64
     com 1.000 requisições), validando a entrega de storage_provider='google_drive',
     external_file_id e google_api_key sem tráfego de bytes do arquivo pela VPS.
  2. Viral Link / Thundering Herd (POST /share/<uuid>/download-count): 100 requisições
     simultâneas (c=50 sincronizadas por barreira) contra um link com max_downloads=10.
     Audita que EXATAMENTE 10 recebem 200 OK, EXATAMENTE 90 recebem 410 Gone
     (SHARE_DOWNLOAD_LIMIT_REACHED) e download_count no Postgres termina em 10.
  3. Ring-buffer de auditoria de acessos (share_access_logs) e expiração temporal:
     250 downloads concorrentes (c=25) de sub-redes /24 distintas, validando que
     download_count == 250 enquanto share_access_logs permanece estritamente limitado
     a 100 linhas por link, seguido de transição atômica para 410 SHARE_EXPIRED.
  4. Verificação C++ dos callbacks de permissão pública no Google Drive ([share]:
     set_public_read_permission e revoke_public_read_permission).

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
PASSWORD = "BenchP5-GDriveShare-2026!"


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
    a = 15 + (seed_idx % 200)
    b = (seed_idx // 200) % 250 + 1
    c = (seed_idx * 7) % 250 + 1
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


def run_cpp_share_permission_suite(api_container: str) -> dict:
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
        "cp -f /src/backend/build/savebox_tests /tmp/p5_savebox_tests && "
        "rm -rf /tmp/p5_run && mkdir -p /tmp/p5_run/config && "
        "cp /src/backend/config/disposable_domains.txt /tmp/p5_run/config/ && "
        "grep -E '^(DB_|PASS_PEPPER|NANIKA_JWT_SECRET|RESEND_API_KEY|EMAIL_VALIDATION_API_KEY|NANIKA_STORAGE_PATH)' /src/.env > /tmp/p5_run/.env && "
        "cd /tmp/p5_run && "
        "unset NANIKA_DEV_AUTO_VERIFY CORS_ALLOWED_ORIGINS PUBSHARE_MAX_FILE_BYTES PUBSHARE_ADMIN_USERNAMES GOOGLE_PUBLIC_API_KEY && "
        "/tmp/p5_savebox_tests '[share]' && "
        "rm -rf /tmp/p5_savebox_tests /tmp/p5_run",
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
        description="Ponto 5: Exaustão do Compartilhamento Público Google Drive"
    )
    parser.add_argument("--base", default="http://127.0.0.1:8180")
    parser.add_argument("--pg-container", default="nanika_dev_postgres")
    parser.add_argument("--api-container", default="nanika_dev_api")
    parser.add_argument("--metadata-requests", type=int, default=500)
    parser.add_argument("--viral-herd-requests", type=int, default=100)
    parser.add_argument("--viral-max-downloads", type=int, default=10)
    parser.add_argument("--ringbuffer-downloads", type=int, default=250)
    parser.add_argument("--json-out", default=None)
    args = parser.parse_args()

    run_id = f"{int(time.time())}_{uuid.uuid4().hex[:6]}"
    username = f"bench_p5_{run_id}"
    RESULTS.mkdir(parents=True, exist_ok=True)

    print("==================================================================")
    print(f" Ponto 5 — Exaustão de Share Público Google Drive (run_id={run_id})")
    print("==================================================================")

    try:
        client = HttpClient(args.base, timeout=60.0)
        client.request(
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
        login_res = client.request(
            "POST",
            "/login",
            body=json.dumps({"username": username, "password": PASSWORD}).encode(),
            headers={"Content-Type": "application/json", "X-Real-IP": random_ip(2)},
        )
        if login_res.status != 200:
            raise RuntimeError(f"falha no login: HTTP {login_res.status}")
        token = json.loads(login_res.body)["token"]
        client.auth_token = token

        user_id = int(
            psql(args.pg_container, f"SELECT id FROM users WHERE username = '{username}';")
        )
        storage_id = int(
            psql(
                args.pg_container,
                f"INSERT INTO user_external_storages "
                f"(user_id, provider, account_email, refresh_token, root_folder_id, is_unlinking) "
                f"VALUES ({user_id}, 'google_drive', '{username}@gdrive.test', "
                f"'mock_refresh_token', 'root_p5_{run_id}', FALSE) RETURNING id;",
            )
        )

        # Cria 3 arquivos Google Drive completos e seus respectivos links em shared_links
        uuid_meta = f"p5m{uuid.uuid4().hex[:4]}"
        uuid_viral = f"p5v{uuid.uuid4().hex[:4]}"
        uuid_ring = f"p5r{uuid.uuid4().hex[:4]}"

        setup_shares_sql = f"""
WITH f1 AS (
    INSERT INTO files (user_id, encrypted_name, name_hash, encrypted_fdk, size_bytes,
                       total_chunks, uploaded_chunks_count, is_upload_complete, is_hidden,
                       storage_provider, external_storage_id, external_file_id)
    VALUES ({user_id}, 'enc_gshare_meta', 'h_meta_{run_id}', 'fdk_meta', 1073741824,
            0, 0, TRUE, FALSE, 'google_drive', {storage_id}, 'gdrive_file_meta_{run_id}')
    RETURNING id
),
f2 AS (
    INSERT INTO files (user_id, encrypted_name, name_hash, encrypted_fdk, size_bytes,
                       total_chunks, uploaded_chunks_count, is_upload_complete, is_hidden,
                       storage_provider, external_storage_id, external_file_id)
    VALUES ({user_id}, 'enc_gshare_viral', 'h_viral_{run_id}', 'fdk_viral', 536870912,
            0, 0, TRUE, FALSE, 'google_drive', {storage_id}, 'gdrive_file_viral_{run_id}')
    RETURNING id
),
f3 AS (
    INSERT INTO files (user_id, encrypted_name, name_hash, encrypted_fdk, size_bytes,
                       total_chunks, uploaded_chunks_count, is_upload_complete, is_hidden,
                       storage_provider, external_storage_id, external_file_id)
    VALUES ({user_id}, 'enc_gshare_ring', 'h_ring_{run_id}', 'fdk_ring', 268435456,
            0, 0, TRUE, FALSE, 'google_drive', {storage_id}, 'gdrive_file_ring_{run_id}')
    RETURNING id
),
s1 AS (
    INSERT INTO shared_links (file_id, share_uuid, encrypted_name_fdk, max_downloads, download_count, access_count)
    SELECT id, '{uuid_meta}', 'share_fdk_meta', NULL, 0, 0 FROM f1 RETURNING id
),
s2 AS (
    INSERT INTO shared_links (file_id, share_uuid, encrypted_name_fdk, max_downloads, download_count, access_count)
    SELECT id, '{uuid_viral}', 'share_fdk_viral', {args.viral_max_downloads}, 0, 0 FROM f2 RETURNING id
),
s3 AS (
    INSERT INTO shared_links (file_id, share_uuid, encrypted_name_fdk, max_downloads, download_count, access_count)
    SELECT id, '{uuid_ring}', 'share_fdk_ring', NULL, 0, 0 FROM f3 RETURNING id
)
SELECT (SELECT id FROM f3), (SELECT id FROM s2), (SELECT id FROM s3);
"""
        ring_file_id_str, viral_share_id_str, ring_share_id_str = psql(
            args.pg_container, setup_shares_sql
        ).split("|")
        ring_file_id = int(ring_file_id_str)
        viral_share_id = int(viral_share_id_str)
        ring_share_id = int(ring_share_id_str)

        # ------------------------------------------------------------------
        # Fase 1: Tempestade de Metadados Zero-Bandwidth (GET /share/<uuid>)
        # ------------------------------------------------------------------
        print(
            f"\n[1/4] Tempestade de metadados públicos Google Drive (GET /share/{uuid_meta} em c=32 e c=64)..."
        )
        meta_tls = threading.local()

        def meta_worker(worker_id: int, req_idx: int) -> tuple[int, float, float, bool]:
            c = getattr(meta_tls, "client", None)
            if c is None:
                c = HttpClient(args.base, timeout=60.0)
                meta_tls.client = c
            res = c.request(
                "GET",
                f"/share/{uuid_meta}",
                headers={"X-Real-IP": random_ip(1000 + worker_id * 1000 + req_idx)},
            )
            ok = False
            if res.status == 200:
                payload = json.loads(res.body)
                ok = (
                    payload.get("storage_provider") == "google_drive"
                    and payload.get("external_file_id") == f"gdrive_file_meta_{run_id}"
                    and "google_api_key" in payload
                )
            return res.status, res.elapsed, res.ttfb, ok

        meta_tls = threading.local()
        meta_c32 = run_concurrent_pool(
            name="share_gdrive_metadata_c32",
            concurrency=32,
            total_requests=args.metadata_requests,
            worker_fn=meta_worker,
        )
        meta_tls = threading.local()
        meta_c64 = run_concurrent_pool(
            name="share_gdrive_metadata_c64",
            concurrency=64,
            total_requests=args.metadata_requests,
            worker_fn=meta_worker,
        )
        print(
            f"  -> GET /share/:uuid (c=32, {args.metadata_requests} reqs): "
            f"RPS={meta_c32['rps']:7.2f} | p50={meta_c32['p50_ms']:6.2f}ms | "
            f"p95={meta_c32['p95_ms']:6.2f}ms | erros={meta_c32['errors']}"
        )
        print(
            f"  -> GET /share/:uuid (c=64, {args.metadata_requests} reqs): "
            f"RPS={meta_c64['rps']:7.2f} | p50={meta_c64['p50_ms']:6.2f}ms | "
            f"p95={meta_c64['p95_ms']:6.2f}ms | erros={meta_c64['errors']}"
        )

        # ------------------------------------------------------------------
        # Fase 2: Viral Link / Thundering Herd (max_downloads=10 vs 100 clientes simultâneos)
        # ------------------------------------------------------------------
        print(
            f"\n[2/4] Thundering Herd: {args.viral_herd_requests} downloads simultâneos (c=50) "
            f"contra link com max_downloads={args.viral_max_downloads}..."
        )
        viral_tls = threading.local()

        def viral_worker(worker_id: int, req_idx: int) -> tuple[int, float, float, bool]:
            c = getattr(viral_tls, "client", None)
            if c is None:
                c = HttpClient(args.base, timeout=60.0)
                viral_tls.client = c
            res = c.request(
                "POST",
                f"/share/{uuid_viral}/download-count",
                headers={"X-Real-IP": random_ip(20000 + req_idx)},
            )
            ok = res.status in (200, 410)
            return res.status, res.elapsed, res.ttfb, ok

        viral_summary = run_concurrent_pool(
            name="viral_share_download_count_c50",
            concurrency=min(50, args.viral_herd_requests),
            total_requests=args.viral_herd_requests,
            worker_fn=viral_worker,
        )
        count_200 = viral_summary["statuses"].get("200", 0)
        count_410 = viral_summary["statuses"].get("410", 0)
        expected_410 = args.viral_herd_requests - args.viral_max_downloads
        db_viral_count = int(
            psql(
                args.pg_container,
                f"SELECT download_count FROM shared_links WHERE id = {viral_share_id};",
            )
        )
        post_limit_meta = client.request(
            "GET",
            f"/share/{uuid_viral}",
            headers={"X-Real-IP": random_ip(29999)},
        )
        viral_atomic_ok = (
            count_200 == args.viral_max_downloads
            and count_410 == expected_410
            and db_viral_count == args.viral_max_downloads
            and post_limit_meta.status == 410
        )
        print(
            f"  -> Resultado Thundering Herd: HTTP 200={count_200} (esperado {args.viral_max_downloads}) | "
            f"HTTP 410={count_410} (esperado {expected_410}) | "
            f"DB download_count={db_viral_count} | GET após limite=HTTP {post_limit_meta.status} | "
            f"atomic_ok={viral_atomic_ok}"
        )

        # ------------------------------------------------------------------
        # Fase 3: Ring-Buffer de share_access_logs (teto de 100) + Expiração Temporal
        # ------------------------------------------------------------------
        print(
            f"\n[3/4] Ring-buffer de auditoria ({args.ringbuffer_downloads} downloads concorrentes) e expiração temporal..."
        )
        ring_tls = threading.local()

        def ring_worker(worker_id: int, req_idx: int) -> tuple[int, float, float, bool]:
            c = getattr(ring_tls, "client", None)
            if c is None:
                c = HttpClient(args.base, timeout=60.0)
                ring_tls.client = c
            res = c.request(
                "POST",
                f"/share/{uuid_ring}/download-count",
                headers={"X-Real-IP": random_ip(40000 + req_idx)},
            )
            return res.status, res.elapsed, res.ttfb, (res.status == 200)

        ring_summary = run_concurrent_pool(
            name="share_access_log_ringbuffer_c25",
            concurrency=25,
            total_requests=args.ringbuffer_downloads,
            worker_fn=ring_worker,
        )
        db_ring_downloads = int(
            psql(
                args.pg_container,
                f"SELECT download_count FROM shared_links WHERE id = {ring_share_id};",
            )
        )
        db_ring_logs = int(
            psql(
                args.pg_container,
                f"SELECT count(*) FROM share_access_logs WHERE share_id = {ring_share_id};",
            )
        )
        access_api_res = client.request(
            "GET",
            f"/files/{ring_file_id}/share/accesses",
            headers={"X-Real-IP": random_ip(49000)},
            auth="bearer",
        )
        access_api_count = len(json.loads(access_api_res.body).get("accesses", []))

        # Expira o link e verifica transição imediata para 410 SHARE_EXPIRED
        psql(
            args.pg_container,
            f"UPDATE shared_links SET expires_at = NOW() - INTERVAL '2 seconds' WHERE id = {ring_share_id};",
        )
        expired_get = client.request(
            "GET", f"/share/{uuid_ring}", headers={"X-Real-IP": random_ip(49001)}
        )
        expired_post = client.request(
            "POST",
            f"/share/{uuid_ring}/download-count",
            headers={"X-Real-IP": random_ip(49002)},
        )
        ring_and_expiry_ok = (
            ring_summary["errors"] == 0
            and db_ring_downloads == args.ringbuffer_downloads
            and db_ring_logs == 100
            and access_api_count == 50
            and expired_get.status == 410
            and b"SHARE_EXPIRED" in expired_get.body
            and expired_post.status == 410
        )
        print(
            f"  -> {args.ringbuffer_downloads} downloads (RPS={ring_summary['rps']:.1f}): "
            f"DB download_count={db_ring_downloads} | share_access_logs={db_ring_logs} (teto=100) | "
            f"API accesses={access_api_count} | expiração=HTTP {expired_get.status} | ok={ring_and_expiry_ok}"
        )

        # ------------------------------------------------------------------
        # Fase 4: Suíte C++ [share] (Permissão anyoneWithLink & Revogação Google Drive)
        # ------------------------------------------------------------------
        print(
            "\n[4/4] Validando ciclo de permissões públicas Google Drive na suíte C++ ([share])..."
        )
        cpp_share = run_cpp_share_permission_suite(args.api_container)
        print(
            f"  -> Suíte C++ [share]: passed={cpp_share['passed']} | "
            f"test_cases={cpp_share['test_cases']} | assertions={cpp_share['assertions']} | "
            f"wall={cpp_share['wall_seconds']}s"
        )

        if not (
            meta_c32["errors"] == 0
            and meta_c64["errors"] == 0
            and viral_atomic_ok
            and ring_and_expiry_ok
            and cpp_share["passed"]
        ):
            raise RuntimeError("Falha em uma das invariantes do Ponto 5!")

        report = {
            "point": "5_google_drive_public_share_exhaustion",
            "timestamp": datetime.now(timezone.utc).isoformat(),
            "run_id": run_id,
            "metadata_storm": {
                "c32": meta_c32,
                "c64": meta_c64,
            },
            "viral_link_thundering_herd": {
                "max_downloads": args.viral_max_downloads,
                "concurrent_requests": args.viral_herd_requests,
                "http_200_counted": count_200,
                "http_410_rejected": count_410,
                "db_final_download_count": db_viral_count,
                "post_limit_get_status": post_limit_meta.status,
                "atomic_invariant_ok": viral_atomic_ok,
                "metrics": viral_summary,
            },
            "access_log_ringbuffer_and_expiry": {
                "downloads_executed": args.ringbuffer_downloads,
                "db_download_count": db_ring_downloads,
                "db_share_access_logs_rows": db_ring_logs,
                "api_share_accesses_returned": access_api_count,
                "expired_get_status": expired_get.status,
                "expired_post_status": expired_post.status,
                "invariant_ok": ring_and_expiry_ok,
                "metrics": ring_summary,
            },
            "google_drive_permission_callbacks_suite": cpp_share,
        }

        out_path = args.json_out or str(
            RESULTS / f"p5_gdrive_public_share_{time.strftime('%Y%m%d-%H%M%S')}.json"
        )
        with open(out_path, "w", encoding="utf-8") as f:
            json.dump(report, f, indent=2, ensure_ascii=False)
        print(f"\n[ok] Relatório JSON salvo em: {out_path}")
        return 0
    finally:
        print("[cleanup] removendo dados sintéticos do Ponto 5...")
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
