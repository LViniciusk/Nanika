#!/usr/bin/env python3
"""Ponto 6 — Benchmark de Soak / Endurance e Telemetria de Recursos (soak_endurance_bench.py).

Executa ciclos completos e contínuos da arquitetura atual (Cofre Google Drive +
Compartilhamento Público /share/:uuid + Pubshare Data Plane XChaCha20-Poly1305 +
Lixeira/Hard Delete) sob múltiplos workers concorrentes durante uma janela de tempo,
amostrando continuamente a saúde física do processo C++ (savebox_server) e do Postgres:
  1. RSS real do processo C++ (VmRSS em /proc/<pid>/status) e memória dos containers.
  2. File descriptors abertos pelo savebox_server (/proc/<pid>/fd).
  3. Conexões totais e ativas no Postgres (pg_stat_activity).
  4. Cálculo de inclinação (drift slope em MiB/min e FDs/min) pós-warmup para
     detectar vazamentos lentos.
  5. Auditoria estrita Zero-Leak ao final: todos os usuários do soak devem terminar
     com 0 arquivos, 0 pastas, 0 shares, used_storage_bytes == 0, e o Pubshare deve
     retornar exatamente ao baseline_used_bytes com 0 arquivos .dat órfãos.
"""

from __future__ import annotations

import argparse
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
from http_bench import HttpClient  # noqa: E402

ROOT = Path(__file__).resolve().parents[2]
RESULTS = ROOT / "tools" / "performance" / "results"
PASSWORD = "BenchP6-Soak-Endurance-2026!"
METADATA_COST = 2048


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
    a = 16 + (seed_idx % 200)
    b = random.randrange(1, 254)
    c = random.randrange(1, 254)
    d = random.randrange(1, 254)
    return f"{a}.{b}.{c}.{d}"


def sample_process_telemetry(api_container: str, pg_container: str) -> dict:
    """Coleta VmRSS (MiB) e FDs abertos do savebox_server + conexões do Postgres."""
    probe_cmd = (
        "pid=$(pidof savebox_server | awk '{print $1}'); "
        "if [ -n \"$pid\" ] && [ -r \"/proc/$pid/status\" ]; then "
        "  rss_kb=$(awk '/^VmRSS:/ {print $2}' /proc/$pid/status); "
        "  fds=$(ls -1 /proc/$pid/fd 2>/dev/null | wc -l); "
        "  threads=$(awk '/^Threads:/ {print $2}' /proc/$pid/status); "
        "  echo \"${pid}|${rss_kb:-0}|${fds:-0}|${threads:-0}\"; "
        "else echo '0|0|0|0'; fi"
    )
    res = subprocess.run(
        ["docker", "exec", api_container, "sh", "-c", probe_cmd],
        text=True,
        capture_output=True,
    )
    pid, rss_kb, fds, threads = 0, 0, 0, 0
    if res.returncode == 0 and "|" in res.stdout:
        parts = res.stdout.strip().split("|")
        if len(parts) == 4:
            pid = int(parts[0] or 0)
            rss_kb = int(parts[1] or 0)
            fds = int(parts[2] or 0)
            threads = int(parts[3] or 0)

    _, db_name = _dev_db_credentials()
    pg_raw = psql(
        pg_container,
        f"SELECT count(*), count(*) FILTER (WHERE state = 'active'), "
        f"count(*) FILTER (WHERE state = 'idle in transaction') "
        f"FROM pg_stat_activity WHERE datname = '{db_name}';",
    )
    pg_total, pg_active, pg_idle_in_tx = 0, 0, 0
    if "|" in pg_raw:
        p = pg_raw.split("|")
        pg_total, pg_active, pg_idle_in_tx = int(p[0]), int(p[1]), int(p[2])

    return {
        "timestamp": round(time.time(), 3),
        "pid": pid,
        "rss_mib": round(rss_kb / 1024.0, 2),
        "open_fds": fds,
        "threads": threads,
        "pg_connections_total": pg_total,
        "pg_connections_active": pg_active,
        "pg_idle_in_transaction": pg_idle_in_tx,
    }


def linear_slope_per_minute(samples: list[dict], key: str, t0: float) -> float:
    """Calcula a inclinação por minuto via regressão linear simples."""
    if len(samples) < 2:
        return 0.0
    xs = [(s["timestamp"] - t0) / 60.0 for s in samples]
    ys = [float(s[key]) for s in samples]
    x_mean = statistics.fmean(xs)
    y_mean = statistics.fmean(ys)
    denom = sum((x - x_mean) ** 2 for x in xs)
    if denom <= 1e-12:
        return 0.0
    numer = sum((x - x_mean) * (y - y_mean) for x, y in zip(xs, ys))
    return round(numer / denom, 4)


@dataclass
class SoakMetrics:
    op_latencies_ms: dict[str, list[float]] = field(default_factory=dict)
    op_errors: dict[str, int] = field(default_factory=dict)
    completed_cycles: int = 0
    failed_cycles: int = 0
    bytes_verified: int = 0
    lock: threading.Lock = field(default_factory=threading.Lock)

    def record_op(self, name: str, elapsed_s: float, ok: bool, nbytes: int = 0) -> None:
        with self.lock:
            if ok:
                self.op_latencies_ms.setdefault(name, []).append(elapsed_s * 1000.0)
                self.bytes_verified += nbytes
            else:
                self.op_errors[name] = self.op_errors.get(name, 0) + 1

    def record_cycle(self, ok: bool) -> None:
        with self.lock:
            if ok:
                self.completed_cycles += 1
            else:
                self.failed_cycles += 1

    def summary(self, wall_s: float) -> dict:
        ops_out = {}
        total_ops = 0
        total_errs = sum(self.op_errors.values())
        for name in sorted(set(self.op_latencies_ms.keys()) | set(self.op_errors.keys())):
            lats = sorted(self.op_latencies_ms.get(name, []))
            errs = self.op_errors.get(name, 0)
            count = len(lats) + errs
            total_ops += count

            def pct(p: float) -> float:
                if not lats:
                    return 0.0
                idx = min(len(lats) - 1, max(0, math.ceil(p / 100.0 * len(lats)) - 1))
                return round(lats[idx], 2)

            ops_out[name] = {
                "requests": count,
                "ok": len(lats),
                "errors": errs,
                "p50_ms": pct(50),
                "p95_ms": pct(95),
                "p99_ms": pct(99),
            }
        return {
            "wall_seconds": round(wall_s, 3),
            "completed_cycles": self.completed_cycles,
            "failed_cycles": self.failed_cycles,
            "cycles_per_second": round(self.completed_cycles / wall_s, 2)
            if wall_s > 0
            else 0.0,
            "total_operations": total_ops,
            "ops_per_second": round(total_ops / wall_s, 2) if wall_s > 0 else 0.0,
            "total_errors": total_errs,
            "verified_data_mib": round(self.bytes_verified / (1024.0 * 1024.0), 2),
            "operations": ops_out,
        }


def setup_soak_users(
    base: str, pg_container: str, run_id: str, workers: int
) -> list[dict]:
    users = []
    client = HttpClient(base, timeout=60.0)
    for w in range(workers):
        uname = f"soak_p6_{run_id}_{w}"
        reg = client.request(
            "POST",
            "/register",
            body=json.dumps(
                {
                    "username": uname,
                    "email": f"{uname}@example.com",
                    "password": PASSWORD,
                }
            ).encode(),
            headers={"Content-Type": "application/json", "X-Real-IP": random_ip(w + 1)},
        )
        if reg.status not in (200, 201):
            raise RuntimeError(f"falha ao registrar {uname}: HTTP {reg.status}")
        login = client.request(
            "POST",
            "/login",
            body=json.dumps({"username": uname, "password": PASSWORD}).encode(),
            headers={
                "Content-Type": "application/json",
                "X-Real-IP": random_ip(w + 500),
            },
        )
        if login.status != 200:
            raise RuntimeError(f"falha ao logar {uname}: HTTP {login.status}")
        token = json.loads(login.body)["token"]
        client.auth_token = token
        client.request(
            "POST",
            "/api/vault/init",
            body=json.dumps({"operation": "create", "vault_verification": f"soak_vault_{uname}"}).encode(),
            headers={
                "Content-Type": "application/json",
                "X-Real-IP": random_ip(w + 1000),
            },
            auth="bearer",
        )
        uid = int(
            psql(pg_container, f"SELECT id FROM users WHERE username = '{uname}';")
        )
        sid = int(
            psql(
                pg_container,
                f"INSERT INTO user_external_storages "
                f"(user_id, provider, account_email, refresh_token, root_folder_id, is_unlinking) "
                f"VALUES ({uid}, 'google_drive', '{uname}@gdrive.test', "
                f"'soak_refresh_tok', 'root_soak_{w}', FALSE) RETURNING id;",
            )
        )
        users.append(
            {
                "worker_id": w,
                "username": uname,
                "user_id": uid,
                "storage_id": sid,
                "token": token,
            }
        )
    return users


def execute_one_soak_cycle(
    client: HttpClient,
    pg_container: str,
    user: dict,
    pubshare_parent_id: int,
    payload_bytes: bytes,
    payload_sha256: str,
    cycle_idx: int,
    metrics: SoakMetrics,
) -> None:
    uid = user["user_id"]
    sid = user["storage_id"]
    wid = user["worker_id"]
    ip_base = 10000 + wid * 5000 + (cycle_idx % 1000) * 20
    client.auth_token = user["token"]

    folder_id: int | None = None
    file_id: int | None = None
    pub_item_id: int | None = None

    try:
        # 1. Criar pasta -> fixar -> desafixar
        res = client.request(
            "POST",
            "/folders",
            body=json.dumps(
                {
                    "parent_id": None,
                    "encrypted_name": f"soak_folder_{wid}_{cycle_idx}",
                    "name_hash": f"soak_fhash_{wid}_{cycle_idx}_{uuid.uuid4().hex[:8]}",
                }
            ).encode(),
            headers={"Content-Type": "application/json", "X-Real-IP": random_ip(ip_base)},
            auth="bearer",
        )
        metrics.record_op("1_folder_create", res.elapsed, res.status in (200, 201))
        if res.status not in (200, 201):
            raise RuntimeError(f"folder_create HTTP {res.status}")
        f_json = json.loads(res.body)
        folder_id = int(f_json.get("id") or f_json["folder_id"])

        pin_res = client.request(
            "PUT",
            f"/folders/{folder_id}/pin",
            headers={"X-Real-IP": random_ip(ip_base + 1)},
            auth="bearer",
        )
        metrics.record_op("2_folder_pin", pin_res.elapsed, pin_res.status == 204)

        unpin_res = client.request(
            "DELETE",
            f"/folders/{folder_id}/pin",
            headers={"X-Real-IP": random_ip(ip_base + 2)},
            auth="bearer",
        )
        metrics.record_op("2_folder_unpin", unpin_res.elapsed, unpin_res.status == 204)

        # 2. Semear arquivo Google Drive pendente (+2048 B) e finalizar via API
        file_hash = f"soak_ghash_{wid}_{cycle_idx}_{uuid.uuid4().hex[:8]}"
        file_id = int(
            psql(
                pg_container,
                f"UPDATE users SET used_storage_bytes = used_storage_bytes + {METADATA_COST} WHERE id = {uid}; "
                f"INSERT INTO files (user_id, folder_id, encrypted_name, name_hash, encrypted_fdk, "
                f"size_bytes, total_chunks, uploaded_chunks_count, is_upload_complete, is_hidden, "
                f"storage_provider, external_storage_id) "
                f"VALUES ({uid}, {folder_id}, 'enc_gfile', '{file_hash}', 'fdk_gfile', "
                f"65536, 0, 0, FALSE, FALSE, 'google_drive', {sid}) RETURNING id;",
            )
        )

        fin_res = client.request(
            "POST",
            f"/files/{file_id}/finalize-external",
            body=json.dumps(
                {"external_file_id": f"gext_{wid}_{cycle_idx}_{file_id}"}
            ).encode(),
            headers={
                "Content-Type": "application/json",
                "X-Real-IP": random_ip(ip_base + 3),
            },
            auth="bearer",
        )
        metrics.record_op("3_gdrive_finalize", fin_res.elapsed, fin_res.status == 200)
        if fin_res.status != 200:
            raise RuntimeError(f"finalize HTTP {fin_res.status}")

        ren_res = client.request(
            "PUT",
            f"/files/{file_id}",
            body=json.dumps(
                {
                    "encrypted_name": f"enc_renamed_{cycle_idx}",
                    "name_hash": f"{file_hash}_ren",
                }
            ).encode(),
            headers={
                "Content-Type": "application/json",
                "X-Real-IP": random_ip(ip_base + 4),
            },
            auth="bearer",
        )
        metrics.record_op("4_file_rename", ren_res.elapsed, ren_res.status == 200)

        # 3. Share público Google Drive: metadados + download-count + revoke
        suuid = f"sk{wid:02d}{uuid.uuid4().hex[:3]}"
        psql(
            pg_container,
            f"INSERT INTO shared_links (file_id, share_uuid, encrypted_name_fdk, max_downloads, download_count, access_count) "
            f"VALUES ({file_id}, '{suuid}', 'soak_share_fdk', 5, 0, 0);",
        )
        smeta_res = client.request(
            "GET",
            f"/share/{suuid}",
            headers={"X-Real-IP": random_ip(ip_base + 5)},
        )
        metrics.record_op("5_share_metadata", smeta_res.elapsed, smeta_res.status == 200)

        scount_res = client.request(
            "POST",
            f"/share/{suuid}/download-count",
            headers={"X-Real-IP": random_ip(ip_base + 6)},
        )
        metrics.record_op(
            "6_share_download_count", scount_res.elapsed, scount_res.status == 200
        )

        # Remove shared_link no banco antes de enviar para a lixeira (evita chamada externa de revoke no mock)
        psql(pg_container, f"DELETE FROM shared_links WHERE share_uuid = '{suuid}';")

        # 4. Pubshare Data Plane: upload -> chunk -> complete -> Range download (SHA-256) -> delete
        pub_init = client.request(
            "POST",
            "/pubshare/uploads",
            body=json.dumps(
                {
                    "name": f"soak_{wid}_{cycle_idx}_{uuid.uuid4().hex[:6]}.bin",
                    "mime_type": "application/octet-stream",
                    "size_bytes": len(payload_bytes),
                    "parent_id": pubshare_parent_id,
                }
            ).encode(),
            headers={
                "Content-Type": "application/json",
                "X-Real-IP": random_ip(ip_base + 7),
            },
        )
        metrics.record_op("7_pubshare_init", pub_init.elapsed, pub_init.status == 201)
        if pub_init.status != 201:
            raise RuntimeError(f"pubshare_init HTTP {pub_init.status}")
        pub_data = json.loads(pub_init.body)
        pub_item_id = int(pub_data["id"])
        pub_token = str(pub_data["upload_token"])

        pub_chunk = client.request(
            "PUT",
            f"/pubshare/uploads/{pub_item_id}/chunks/0",
            body=payload_bytes,
            headers={
                "Content-Type": "application/octet-stream",
                "X-Pubshare-Upload-Token": pub_token,
                "X-Real-IP": random_ip(ip_base + 8),
            },
        )
        metrics.record_op(
            "8_pubshare_chunk_write",
            pub_chunk.elapsed,
            pub_chunk.status == 200,
            len(payload_bytes),
        )

        pub_comp = client.request(
            "POST",
            f"/pubshare/uploads/{pub_item_id}/complete",
            headers={
                "X-Pubshare-Upload-Token": pub_token,
                "X-Real-IP": random_ip(ip_base + 9),
            },
        )
        metrics.record_op(
            "9_pubshare_complete", pub_comp.elapsed, pub_comp.status == 200
        )

        pub_dl = client.request(
            "GET",
            f"/pubshare/items/{pub_item_id}/download",
            headers={
                "Range": f"bytes=0-{len(payload_bytes) - 1}",
                "X-Real-IP": random_ip(ip_base + 10),
            },
        )
        dl_ok = (
            pub_dl.status == 206
            and hashlib.sha256(pub_dl.body).hexdigest() == payload_sha256
        )
        metrics.record_op(
            "10_pubshare_range_read", pub_dl.elapsed, dl_ok, len(pub_dl.body)
        )
        if not dl_ok:
            raise RuntimeError(f"pubshare_range_read falhou: HTTP {pub_dl.status}")

        pub_del = client.request(
            "DELETE",
            f"/pubshare/items/{pub_item_id}",
            headers={"X-Real-IP": random_ip(ip_base + 11)},
        )
        metrics.record_op("11_pubshare_delete", pub_del.elapsed, pub_del.status == 200)
        if pub_del.status == 200:
            pub_item_id = None

        # 5. Lixeira -> Restaurar -> Lixeira -> Hard Delete de arquivo e pasta
        tr_res = client.request(
            "DELETE",
            f"/files/{file_id}",
            headers={"X-Real-IP": random_ip(ip_base + 12)},
            auth="bearer",
        )
        metrics.record_op("12_file_trash", tr_res.elapsed, tr_res.status == 200)

        rest_res = client.request(
            "POST",
            f"/files/{file_id}/restore",
            headers={"X-Real-IP": random_ip(ip_base + 13)},
            auth="bearer",
        )
        metrics.record_op("13_file_restore", rest_res.elapsed, rest_res.status == 200)

        tr2_res = client.request(
            "DELETE",
            f"/files/{file_id}",
            headers={"X-Real-IP": random_ip(ip_base + 14)},
            auth="bearer",
        )
        metrics.record_op("14_file_trash_again", tr2_res.elapsed, tr2_res.status == 200)

        hd_res = client.request(
            "DELETE",
            f"/trash/files/{file_id}",
            headers={"X-Real-IP": random_ip(ip_base + 15)},
            auth="bearer",
        )
        metrics.record_op("15_file_hard_delete", hd_res.elapsed, hd_res.status == 200)
        if hd_res.status == 200:
            file_id = None

        ftr_res = client.request(
            "DELETE",
            f"/folders/{folder_id}",
            headers={"X-Real-IP": random_ip(ip_base + 16)},
            auth="bearer",
        )
        metrics.record_op("16_folder_trash", ftr_res.elapsed, ftr_res.status == 200)

        fhd_res = client.request(
            "DELETE",
            f"/trash/folders/{folder_id}",
            headers={"X-Real-IP": random_ip(ip_base + 17)},
            auth="bearer",
        )
        metrics.record_op(
            "17_folder_hard_delete", fhd_res.elapsed, fhd_res.status == 200
        )
        if fhd_res.status == 200:
            folder_id = None

        metrics.record_cycle(True)
    except Exception:
        metrics.record_cycle(False)
        # Limpeza compensatória para preservar a invariante zero-leak caso um ciclo falhe
        try:
            if pub_item_id is not None:
                client.request(
                    "DELETE",
                    f"/pubshare/items/{pub_item_id}",
                    headers={"X-Real-IP": random_ip(ip_base + 18)},
                )
            if file_id is not None:
                client.request(
                    "DELETE",
                    f"/files/{file_id}",
                    headers={"X-Real-IP": random_ip(ip_base + 19)},
                    auth="bearer",
                )
                client.request(
                    "DELETE",
                    f"/trash/files/{file_id}",
                    headers={"X-Real-IP": random_ip(ip_base + 19)},
                    auth="bearer",
                )
            if folder_id is not None:
                client.request(
                    "DELETE",
                    f"/folders/{folder_id}",
                    headers={"X-Real-IP": random_ip(ip_base + 19)},
                    auth="bearer",
                )
                client.request(
                    "DELETE",
                    f"/trash/folders/{folder_id}",
                    headers={"X-Real-IP": random_ip(ip_base + 19)},
                    auth="bearer",
                )
        except Exception:
            pass


def main() -> int:
    parser = argparse.ArgumentParser(
        description="Ponto 6: Benchmark de Soak / Endurance e Telemetria de Recursos"
    )
    parser.add_argument("--base", default="http://127.0.0.1:8180")
    parser.add_argument("--pg-container", default="nanika_dev_postgres")
    parser.add_argument("--api-container", default="nanika_dev_api")
    parser.add_argument("--workers", type=int, default=12)
    parser.add_argument("--duration-seconds", type=int, default=25)
    parser.add_argument("--sample-interval", type=float, default=2.5)
    parser.add_argument("--payload-size", type=int, default=65536)
    parser.add_argument("--json-out", default=None)
    args = parser.parse_args()

    run_id = f"{int(time.time())}_{uuid.uuid4().hex[:6]}"
    RESULTS.mkdir(parents=True, exist_ok=True)

    print("==================================================================")
    print(
        f" Ponto 6 — Soak / Endurance & Telemetria (workers={args.workers}, "
        f"duration={args.duration_seconds}s, run_id={run_id})"
    )
    print("==================================================================")

    ctrl_client = HttpClient(args.base, timeout=60.0)
    pub_cfg_before = json.loads(
        ctrl_client.request(
            "GET", "/pubshare/config", headers={"X-Real-IP": random_ip(1)}
        ).body
    )
    baseline_pubshare_used = int(pub_cfg_before["used_bytes"])
    pubshare_folder_id: int | None = None

    try:
        print(f"[setup] registrando {args.workers} usuários de soak e pasta Pubshare...")
        users = setup_soak_users(args.base, args.pg_container, run_id, args.workers)
        pf_res = ctrl_client.request(
            "POST",
            "/pubshare/folders",
            body=json.dumps({"name": f"soak_p6_{run_id}", "parent_id": None}).encode(),
            headers={"Content-Type": "application/json", "X-Real-IP": random_ip(2)},
        )
        if pf_res.status != 201:
            raise RuntimeError(f"falha ao criar pasta pubshare: HTTP {pf_res.status}")
        pubshare_folder_id = int(json.loads(pf_res.body)["id"])

        payload_bytes = os.urandom(args.payload_size)
        payload_sha256 = hashlib.sha256(payload_bytes).hexdigest()

        telemetry_samples: list[dict] = []
        initial_sample = sample_process_telemetry(args.api_container, args.pg_container)
        telemetry_samples.append(initial_sample)
        print(
            f"[telemetry] inicial: PID={initial_sample['pid']} | "
            f"RSS={initial_sample['rss_mib']:.2f} MiB | "
            f"FDs={initial_sample['open_fds']} | "
            f"PG conns={initial_sample['pg_connections_total']} (ativas={initial_sample['pg_connections_active']})"
        )

        stop_soak = threading.Event()
        stop_sampler = threading.Event()
        metrics = SoakMetrics()
        barrier = threading.Barrier(args.workers)

        def worker_loop(u: dict) -> None:
            c = HttpClient(args.base, timeout=60.0)
            cycle_idx = 0
            barrier.wait()
            while not stop_soak.is_set():
                execute_one_soak_cycle(
                    c,
                    args.pg_container,
                    u,
                    pubshare_folder_id,
                    payload_bytes,
                    payload_sha256,
                    cycle_idx,
                    metrics,
                )
                cycle_idx += 1

        def sampler_loop() -> None:
            while not stop_sampler.wait(args.sample_interval):
                snap = sample_process_telemetry(args.api_container, args.pg_container)
                telemetry_samples.append(snap)
                print(
                    f"  [sample +{snap['timestamp'] - initial_sample['timestamp']:5.1f}s] "
                    f"RSS={snap['rss_mib']:6.2f} MiB | FDs={snap['open_fds']:3d} | "
                    f"PG={snap['pg_connections_total']:2d} (act={snap['pg_connections_active']:2d}, "
                    f"idle_tx={snap['pg_idle_in_transaction']}) | "
                    f"ciclos={metrics.completed_cycles} (falhas={metrics.failed_cycles})"
                )

        worker_threads = [
            threading.Thread(target=worker_loop, args=(u,), daemon=True) for u in users
        ]
        sampler_thread = threading.Thread(target=sampler_loop, daemon=True)

        print(
            f"\n[soak] iniciando {args.workers} workers contínuos por {args.duration_seconds}s..."
        )
        t_start = time.perf_counter()
        sampler_thread.start()
        for t in worker_threads:
            t.start()

        time.sleep(args.duration_seconds)
        stop_soak.set()
        for t in worker_threads:
            t.join()
        wall_s = time.perf_counter() - t_start
        stop_sampler.set()
        sampler_thread.join()

        final_sample = sample_process_telemetry(args.api_container, args.pg_container)
        telemetry_samples.append(final_sample)

        # Descarta a amostra 0 (pré-warmup) para medir inclinação em regime permanente
        steady_samples = (
            telemetry_samples[1:] if len(telemetry_samples) > 2 else telemetry_samples
        )
        rss_slope = linear_slope_per_minute(
            steady_samples, "rss_mib", steady_samples[0]["timestamp"]
        )
        fd_slope = linear_slope_per_minute(
            steady_samples, "open_fds", steady_samples[0]["timestamp"]
        )
        warmup_sample = steady_samples[0]

        # Auditoria Zero-Leak no Postgres e no Pubshare
        print("\n[audit] executando auditoria estrita Zero-Leak após término dos ciclos...")
        audit_rows = psql(
            args.pg_container,
            f"""
SELECT u.username,
       u.used_storage_bytes,
       (SELECT count(*) FROM files f WHERE f.user_id = u.id),
       (SELECT count(*) FROM folders fo WHERE fo.user_id = u.id),
       (SELECT count(*) FROM shared_links s JOIN files f ON f.id = s.file_id WHERE f.user_id = u.id)
FROM users u
WHERE u.username LIKE 'soak_p6_{run_id}_%'
ORDER BY u.id;
""",
        )
        leaked_users: list[dict] = []
        for line in audit_rows.splitlines():
            if not line.strip():
                continue
            uname, used_b, f_cnt, fo_cnt, sh_cnt = line.split("|")
            rec = {
                "username": uname,
                "used_storage_bytes": int(used_b),
                "files": int(f_cnt),
                "folders": int(fo_cnt),
                "shares": int(sh_cnt),
            }
            if any(
                rec[k] != 0
                for k in ("used_storage_bytes", "files", "folders", "shares")
            ):
                leaked_users.append(rec)

        # Remove a pasta vazia do pubshare criada para o soak e confere used_bytes
        if pubshare_folder_id is not None:
            ctrl_client.request(
                "DELETE",
                f"/pubshare/items/{pubshare_folder_id}",
                headers={"X-Real-IP": random_ip(99998)},
            )
            pubshare_folder_id = None

        pub_cfg_after = json.loads(
            ctrl_client.request(
                "GET", "/pubshare/config", headers={"X-Real-IP": random_ip(99999)}
            ).body
        )
        final_pubshare_used = int(pub_cfg_after["used_bytes"])
        rss_delta_after_warmup = round(
            final_sample["rss_mib"] - warmup_sample["rss_mib"], 2
        )
        fd_delta_after_warmup = final_sample["open_fds"] - warmup_sample["open_fds"]

        fd_delta_vs_initial = final_sample["open_fds"] - initial_sample["open_fds"]

        soak_summary = metrics.summary(wall_s)
        zero_leak_ok = (
            soak_summary["failed_cycles"] == 0
            and soak_summary["total_errors"] == 0
            and len(leaked_users) == 0
            and final_pubshare_used == baseline_pubshare_used
            and final_sample["pg_idle_in_transaction"] == 0
            and fd_delta_vs_initial <= 8
            and fd_delta_after_warmup <= 8
            and rss_delta_after_warmup <= 50.0
        )

        print(
            f"  -> Ciclos completos: {soak_summary['completed_cycles']} "
            f"({soak_summary['cycles_per_second']:.2f} ciclos/s) | "
            f"Operações: {soak_summary['total_operations']} ({soak_summary['ops_per_second']:.1f} ops/s) | "
            f"Erros: {soak_summary['total_errors']}"
        )
        print(
            f"  -> Telemetria pós-warmup: RSS {warmup_sample['rss_mib']:.2f} -> {final_sample['rss_mib']:.2f} MiB "
            f"(Δ={rss_delta_after_warmup:+.2f} MiB, slope={rss_slope:+.2f} MiB/min) | "
            f"FDs {warmup_sample['open_fds']} -> {final_sample['open_fds']} (Δ={fd_delta_after_warmup:+d})"
        )
        print(
            f"  -> Zero-Leak Audit: usuários com resíduo={len(leaked_users)} | "
            f"pubshare used_bytes={final_pubshare_used} (baseline={baseline_pubshare_used}) | "
            f"pg_idle_in_tx={final_sample['pg_idle_in_transaction']} | zero_leak_ok={zero_leak_ok}"
        )

        if not zero_leak_ok:
            raise RuntimeError(
                f"Falha na auditoria do Ponto 6: leaked_users={leaked_users}, "
                f"failed_cycles={soak_summary['failed_cycles']}, errors={soak_summary['total_errors']}"
            )

        report = {
            "point": "6_soak_endurance_and_resource_telemetry",
            "timestamp": datetime.now(timezone.utc).isoformat(),
            "run_id": run_id,
            "config": {
                "workers": args.workers,
                "duration_seconds": args.duration_seconds,
                "sample_interval": args.sample_interval,
                "payload_size_bytes": args.payload_size,
            },
            "soak_throughput": soak_summary,
            "resource_telemetry": {
                "initial": initial_sample,
                "post_warmup": warmup_sample,
                "final": final_sample,
                "rss_delta_post_warmup_mib": rss_delta_after_warmup,
                "rss_slope_mib_per_min": rss_slope,
                "fd_delta_post_warmup": fd_delta_after_warmup,
                "fd_slope_per_min": fd_slope,
                "samples": telemetry_samples,
            },
            "zero_leak_audit": {
                "users_checked": len(users),
                "leaked_users": leaked_users,
                "baseline_pubshare_used_bytes": baseline_pubshare_used,
                "final_pubshare_used_bytes": final_pubshare_used,
                "pg_idle_in_transaction_at_rest": final_sample["pg_idle_in_transaction"],
                "zero_leak_ok": zero_leak_ok,
            },
        }

        out_path = args.json_out or str(
            RESULTS / f"p6_soak_endurance_{time.strftime('%Y%m%d-%H%M%S')}.json"
        )
        with open(out_path, "w", encoding="utf-8") as f:
            json.dump(report, f, indent=2, ensure_ascii=False)
        print(f"\n[ok] Relatório JSON salvo em: {out_path}")
        return 0
    finally:
        print("[cleanup] removendo usuários de soak do Ponto 6...")
        try:
            if pubshare_folder_id is not None:
                ctrl_client.request(
                    "DELETE",
                    f"/pubshare/items/{pubshare_folder_id}",
                    headers={"X-Real-IP": random_ip(99997)},
                )
            psql(
                args.pg_container,
                f"DELETE FROM users WHERE username LIKE 'soak_p6_{run_id}_%'; "
                "DELETE FROM banned_ips;",
            )
            rem = int(
                psql(
                    args.pg_container,
                    f"SELECT count(*) FROM users WHERE username LIKE 'soak_p6_{run_id}_%';",
                )
            )
            print(f"[cleanup] usuários restantes do soak (run_id={run_id}): {rem}")
        except Exception as exc:
            print(f"[cleanup] aviso: {exc}", file=sys.stderr)


if __name__ == "__main__":
    raise SystemExit(main())
