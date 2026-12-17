#!/usr/bin/env python3
"""Ponto 1 — Benchmark de Exaustão de CPU, Fila de Autenticação e Share com Senha.

Avalia três dimensões reais do caminho crítico de criptografia de senha (Argon2id):
  1. Curva de saturação de Login (POST /login) em 1 -> 4 -> 8 -> 16 -> 32 workers
     simultâneos (mix de credenciais válidas e inválidas).
  2. Impacto colateral (Head-of-Line / contenção de CPU e DatabasePool): mede a
     latência de rotas leves (GET /health, GET /folders/contents, GET /pubshare/config)
     em repouso versus durante uma tempestade contínua de Argon2id em background.
  3. Compartilhamento público protegido por senha (GET /share/<uuid> com
     X-Share-Password-UTF8): compara Cold Miss (verificação Argon2id completa),
     Invalid Password Miss e Warm Cache Hit (SHARE_PASSWORD_CACHE_TTL em memória
     sob rajada de 32 workers concorrentes).

Limpa todos os dados sintéticos no Postgres ao final e grava relatório JSON.
"""

from __future__ import annotations

import argparse
import base64
import json
import math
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
from typing import Callable

sys.path.insert(0, str(Path(__file__).resolve().parent))
from http_bench import HttpClient, Response  # noqa: E402

ROOT = Path(__file__).resolve().parents[2]
RESULTS = ROOT / "tools" / "performance" / "results"
PASSWORD = "BenchP1-Strong-Password-2026!"
SHARE_PASSWORD = "ShareP1-Secret-Key-99!"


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
    a = 10 + (seed_idx % 200)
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
            "error_rate_pct": (self.error_count / total * 100.0) if total else 0.0,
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


def setup_test_Accounts(base: str, pg_container: str, run_id: str, count: int) -> list[dict]:
    accounts = []
    client = HttpClient(base, timeout=60.0)
    for idx in range(count):
        username = f"bench_p1_{run_id}_{idx}"
        ip = random_ip(idx + 1)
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
            headers={"Content-Type": "application/json", "X-Real-IP": ip},
        )
        if reg.status not in (200, 201):
            raise RuntimeError(f"falha ao registrar {username}: HTTP {reg.status} {reg.body!r}")
        login = client.request(
            "POST",
            "/login",
            body=json.dumps({"username": username, "password": PASSWORD}).encode(),
            headers={"Content-Type": "application/json", "X-Real-IP": random_ip(idx + 500)},
        )
        if login.status != 200:
            raise RuntimeError(f"falha ao logar {username}: HTTP {login.status} {login.body!r}")
        token = json.loads(login.body)["token"]
        accounts.append({"username": username, "token": token})

    # Obtém os IDs no banco e cria uma pasta raiz para o probe autenticado
    primary = accounts[0]
    user_id = int(
        psql(
            pg_container,
            f"SELECT id FROM users WHERE username = '{primary['username']}';",
        )
    )
    primary["user_id"] = user_id
    client.auth_token = primary["token"]
    folder_res = client.request(
        "POST",
        "/folders",
        body=json.dumps(
            {
                "encrypted_name": "p1_root_folder",
                "name_hash": f"p1_root_hash_{run_id}",
            }
        ).encode(),
        headers={"Content-Type": "application/json", "X-Real-IP": random_ip(999)},
        auth="bearer",
    )
    if folder_res.status not in (200, 201):
        raise RuntimeError(f"falha ao criar pasta: HTTP {folder_res.status}")
    folder_data = json.loads(folder_res.body)
    primary["folder_id"] = int(folder_data.get("folder_id") or folder_data["id"])
    return accounts


def create_password_protected_shares(
    base: str, pg_container: str, account: dict, run_id: str, share_count: int
) -> list[str]:
    """Insere arquivos completos sintéticos e cria links /files/<id>/share com senha Argon2id."""
    user_id = account["user_id"]
    folder_id = account["folder_id"]
    sql_values = []
    for i in range(share_count):
        sql_values.append(
            f"({user_id}, {folder_id}, 'enc_p1_{i}', 'hash_p1_{run_id}_{i}', 'fdk_p1_{i}', "
            f"1024, 1, 1, TRUE, FALSE, 'local')"
        )
    inserted = psql(
        pg_container,
        "INSERT INTO files (user_id, folder_id, encrypted_name, name_hash, encrypted_fdk, "
        "size_bytes, total_chunks, uploaded_chunks_count, is_upload_complete, is_hidden, storage_provider) "
        f"VALUES {', '.join(sql_values)} RETURNING id;",
    )
    file_ids = [int(line.strip()) for line in inserted.splitlines() if line.strip().isdigit()]

    client = HttpClient(base, timeout=60.0)
    client.auth_token = account["token"]
    share_uuids: list[str] = []
    for idx, fid in enumerate(file_ids):
        res = client.request(
            "POST",
            f"/files/{fid}/share",
            body=json.dumps(
                {
                    "encrypted_name_fdk": f"share_fdk_{idx}",
                    "create_only": True,
                    "password": SHARE_PASSWORD,
                    "expires_in_hours": 24,
                }
            ).encode(),
            headers={"Content-Type": "application/json", "X-Real-IP": random_ip(2000 + idx)},
            auth="bearer",
        )
        if res.status != 200:
            raise RuntimeError(f"falha ao criar share para file {fid}: HTTP {res.status} {res.body!r}")
        share_uuids.append(json.loads(res.body)["share_uuid"])
    return share_uuids


def measure_light_routes(
    base: str, token: str, folder_id: int, samples_per_route: int
) -> dict[str, dict]:
    routes = [
        ("GET /health", "/health", None),
        ("GET /folders/:id/contents", f"/folders/{folder_id}/contents", "bearer"),
        ("GET /pubshare/config", "/pubshare/config", None),
    ]
    out: dict[str, dict] = {}
    for label, path, auth_mode in routes:
        client = HttpClient(base, timeout=30.0)
        client.auth_token = token
        bucket = MetricBucket(name=label)
        started = time.perf_counter()
        for i in range(samples_per_route):
            res = client.request(
                "GET",
                path,
                headers={"X-Real-IP": random_ip(5000 + i)},
                auth=auth_mode,
            )
            bucket.record(res.status, res.elapsed, res.ttfb, res.status == 200)
        bucket.wall_seconds = time.perf_counter() - started
        out[label] = bucket.summary()
    return out


def main() -> int:
    parser = argparse.ArgumentParser(
        description="Ponto 1: Exaustão de CPU (Argon2id), Fila de Auth e Share com Senha"
    )
    parser.add_argument("--base", default="http://127.0.0.1:8180")
    parser.add_argument("--pg-container", default="nanika_dev_postgres")
    parser.add_argument("--levels", default="1,4,8,16,32")
    parser.add_argument("--requests-per-level", type=int, default=32)
    parser.add_argument("--bg-stampede-workers", type=int, default=12)
    parser.add_argument("--probe-samples", type=int, default=40)
    parser.add_argument("--cold-shares", type=int, default=16)
    parser.add_argument("--warm-requests", type=int, default=128)
    parser.add_argument("--warm-concurrency", type=int, default=32)
    parser.add_argument("--json-out", default=None)
    args = parser.parse_args()

    levels = [int(x.strip()) for x in args.levels.split(",") if x.strip()]
    run_id = f"{int(time.time())}_{uuid.uuid4().hex[:6]}"
    RESULTS.mkdir(parents=True, exist_ok=True)

    print("==================================================================")
    print(f" Ponto 1 — Exaustão de Auth & Share Password (run_id={run_id})")
    print("==================================================================")

    try:
        print("[setup] preparando contas de teste e pasta autenticada...")
        accounts = setup_test_Accounts(args.base, args.pg_container, run_id, count=9)
        primary = accounts[0]
        stampede_accounts = accounts[1:]

        # ------------------------------------------------------------------
        # Parte 1: Curva de Saturação de Login Argon2id
        # ------------------------------------------------------------------
        print("\n[1/3] Curva de saturação de Login (Argon2id: 75% válidos / 25% inválidos)...")
        login_curve: list[dict] = []
        tls_clients = threading.local()

        def login_worker(worker_id: int, req_idx: int) -> tuple[int, float, float, bool]:
            client = getattr(tls_clients, "client", None)
            if client is None:
                client = HttpClient(args.base, timeout=60.0)
                tls_clients.client = client
            acct = stampede_accounts[req_idx % len(stampede_accounts)]
            is_valid = (req_idx % 4) != 3
            pwd = PASSWORD if is_valid else (PASSWORD + "_wrong")
            expected_status = 200 if is_valid else 401
            res = client.request(
                "POST",
                "/login",
                body=json.dumps({"username": acct["username"], "password": pwd}).encode(),
                headers={
                    "Content-Type": "application/json",
                    "X-Real-IP": random_ip(10000 + worker_id * 1000 + req_idx),
                },
            )
            return res.status, res.elapsed, res.ttfb, (res.status == expected_status)

        for conc in levels:
            total_reqs = max(conc * 2, args.requests_per_level)
            tls_clients = threading.local()
            summary = run_concurrent_pool(
                name=f"login_c{conc}",
                concurrency=conc,
                total_requests=total_reqs,
                worker_fn=login_worker,
            )
            summary["concurrency"] = conc
            login_curve.append(summary)
            print(
                f"  -> c={conc:2d} | reqs={summary['requests']:3d} | "
                f"RPS={summary['rps']:6.2f} | p50={summary['p50_ms']:7.1f}ms | "
                f"p95={summary['p95_ms']:7.1f}ms | p99={summary['p99_ms']:7.1f}ms | "
                f"erros={summary['errors']}"
            )

        # ------------------------------------------------------------------
        # Parte 2: Impacto Colateral sob Saturação de CPU (Argon2id Background)
        # ------------------------------------------------------------------
        print("\n[2/3] Medindo impacto colateral em rotas leves (Idle vs Argon2id Stampede)...")
        idle_probes = measure_light_routes(
            args.base, primary["token"], primary["folder_id"], args.probe_samples
        )

        stop_bg = threading.Event()
        bg_logins_completed = 0
        bg_lock = threading.Lock()

        def bg_stampede_loop(worker_id: int) -> None:
            nonlocal bg_logins_completed
            client = HttpClient(args.base, timeout=60.0)
            step = 0
            while not stop_bg.is_set():
                acct = stampede_accounts[(worker_id + step) % len(stampede_accounts)]
                step += 1
                try:
                    res = client.request(
                        "POST",
                        "/login",
                        body=json.dumps({"username": acct["username"], "password": PASSWORD}).encode(),
                        headers={
                            "Content-Type": "application/json",
                            "X-Real-IP": random_ip(30000 + worker_id * 1000 + step),
                        },
                    )
                    if res.status == 200:
                        with bg_lock:
                            bg_logins_completed += 1
                except Exception:
                    pass

        bg_threads = [
            threading.Thread(target=bg_stampede_loop, args=(w,), daemon=True)
            for w in range(args.bg_stampede_workers)
        ]
        for t in bg_threads:
            t.start()
        # Aguarda 0.4s para garantir que todas as threads entraram no Argon2id
        time.sleep(0.4)

        stressed_probes = measure_light_routes(
            args.base, primary["token"], primary["folder_id"], args.probe_samples
        )
        stop_bg.set()
        for t in bg_threads:
            t.join(timeout=10.0)

        collateral_comparison: list[dict] = []
        for route_name, idle_stat in idle_probes.items():
            stress_stat = stressed_probes[route_name]
            p50_ratio = (
                round(stress_stat["p50_ms"] / max(idle_stat["p50_ms"], 0.01), 2)
                if idle_stat["p50_ms"] > 0
                else 1.0
            )
            p95_ratio = (
                round(stress_stat["p95_ms"] / max(idle_stat["p95_ms"], 0.01), 2)
                if idle_stat["p95_ms"] > 0
                else 1.0
            )
            item = {
                "route": route_name,
                "idle_p50_ms": idle_stat["p50_ms"],
                "idle_p95_ms": idle_stat["p95_ms"],
                "stressed_p50_ms": stress_stat["p50_ms"],
                "stressed_p95_ms": stress_stat["p95_ms"],
                "p50_degradation_x": p50_ratio,
                "p95_degradation_x": p95_ratio,
                "stressed_errors": stress_stat["errors"],
            }
            collateral_comparison.append(item)
            print(
                f"  -> {route_name:22s} | idle p95={idle_stat['p95_ms']:6.2f}ms | "
                f"stressed p95={stress_stat['p95_ms']:6.2f}ms ({p95_ratio:.2f}x) | "
                f"erros={stress_stat['errors']}"
            )
        print(f"  -> Logins Argon2id concluídos em background durante a sonda: {bg_logins_completed}")

        # ------------------------------------------------------------------
        # Parte 3: Share Protegido por Senha (Cold Miss vs Invalid vs Warm Cache)
        # ------------------------------------------------------------------
        print(f"\n[3/3] Criando {args.cold_shares} links /share/<uuid> protegidos por senha...")
        share_uuids = create_password_protected_shares(
            args.base, args.pg_container, primary, run_id, args.cold_shares
        )

        # 3a. Cold Miss: primeiro acesso a cada UUID com a senha correta (força Argon2id)
        cold_tls = threading.local()

        def cold_share_worker(worker_id: int, req_idx: int) -> tuple[int, float, float, bool]:
            client = getattr(cold_tls, "client", None)
            if client is None:
                client = HttpClient(args.base, timeout=60.0)
                cold_tls.client = client
            suuid = share_uuids[req_idx]
            res = client.request(
                "GET",
                f"/share/{suuid}",
                headers={
                    "X-Share-Password-UTF8": base64.urlsafe_b64encode(SHARE_PASSWORD.encode()).decode().rstrip("="),
                    "X-Real-IP": random_ip(50000 + req_idx),
                },
            )
            return res.status, res.elapsed, res.ttfb, (res.status == 200)

        cold_concurrency = min(4, len(share_uuids))
        cold_summary = run_concurrent_pool(
            name="share_password_cold_miss",
            concurrency=cold_concurrency,
            total_requests=len(share_uuids),
            worker_fn=cold_share_worker,
        )

        # 3b. Warm Cache Hit: rajada de warm_concurrency workers no mesmo link já em cache
        warm_tls = threading.local()
        hot_uuid = share_uuids[0]

        def warm_share_worker(worker_id: int, req_idx: int) -> tuple[int, float, float, bool]:
            client = getattr(warm_tls, "client", None)
            if client is None:
                client = HttpClient(args.base, timeout=60.0)
                warm_tls.client = client
            res = client.request(
                "GET",
                f"/share/{hot_uuid}",
                headers={
                    "X-Share-Password-UTF8": base64.urlsafe_b64encode(SHARE_PASSWORD.encode()).decode().rstrip("="),
                    "X-Real-IP": random_ip(60000 + worker_id * 1000 + req_idx),
                },
            )
            return res.status, res.elapsed, res.ttfb, (res.status == 200)

        warm_summary = run_concurrent_pool(
            name="share_password_warm_cache_hit",
            concurrency=args.warm_concurrency,
            total_requests=args.warm_requests,
            worker_fn=warm_share_worker,
        )

        # 3c. Invalid Password Miss: senhas incorretas nunca entram no cache positivo
        invalid_tls = threading.local()

        def invalid_share_worker(worker_id: int, req_idx: int) -> tuple[int, float, float, bool]:
            client = getattr(invalid_tls, "client", None)
            if client is None:
                client = HttpClient(args.base, timeout=60.0)
                invalid_tls.client = client
            res = client.request(
                "GET",
                f"/share/{hot_uuid}",
                headers={
                    "X-Share-Password-UTF8": base64.urlsafe_b64encode(
                        f"{SHARE_PASSWORD}_invalid_{req_idx}".encode()
                    ).decode().rstrip("="),
                    "X-Real-IP": random_ip(70000 + worker_id * 1000 + req_idx),
                },
            )
            return res.status, res.elapsed, res.ttfb, (res.status == 401)

        invalid_summary = run_concurrent_pool(
            name="share_password_invalid_miss",
            concurrency=cold_concurrency,
            total_requests=len(share_uuids),
            worker_fn=invalid_share_worker,
        )

        cache_rps_speedup = round(
            warm_summary["rps"] / max(cold_summary["rps"], 0.01), 2
        )
        cache_p95_speedup = round(
            cold_summary["p95_ms"] / max(warm_summary["p95_ms"], 0.01), 2
        )

        print(
            f"  -> Cold Miss (Argon2id):   RPS={cold_summary['rps']:7.2f} | "
            f"p50={cold_summary['p50_ms']:7.2f}ms | p95={cold_summary['p95_ms']:7.2f}ms | erros={cold_summary['errors']}"
        )
        print(
            f"  -> Invalid Password Miss:  RPS={invalid_summary['rps']:7.2f} | "
            f"p50={invalid_summary['p50_ms']:7.2f}ms | p95={invalid_summary['p95_ms']:7.2f}ms | erros={invalid_summary['errors']}"
        )
        print(
            f"  -> Warm Hit (Cache 5min):  RPS={warm_summary['rps']:7.2f} | "
            f"p50={warm_summary['p50_ms']:7.2f}ms | p95={warm_summary['p95_ms']:7.2f}ms | erros={warm_summary['errors']}"
        )
        print(
            f"  -> Ganho do Cache:         {cache_rps_speedup:.2f}x mais RPS | "
            f"{cache_p95_speedup:.2f}x menor latência p95"
        )

        report = {
            "point": "1_auth_and_share_password_stampede",
            "timestamp": datetime.now(timezone.utc).isoformat(),
            "run_id": run_id,
            "config": {
                "base": args.base,
                "levels": levels,
                "requests_per_level": args.requests_per_level,
                "bg_stampede_workers": args.bg_stampede_workers,
                "probe_samples": args.probe_samples,
                "cold_shares": args.cold_shares,
                "warm_requests": args.warm_requests,
                "warm_concurrency": args.warm_concurrency,
            },
            "login_saturation_curve": login_curve,
            "collateral_impact": {
                "bg_logins_completed": bg_logins_completed,
                "routes": collateral_comparison,
            },
            "share_password_benchmark": {
                "cold_miss": cold_summary,
                "invalid_password_miss": invalid_summary,
                "warm_cache_hit": warm_summary,
                "cache_rps_speedup_x": cache_rps_speedup,
                "cache_p95_speedup_x": cache_p95_speedup,
            },
        }

        out_path = args.json_out or str(
            RESULTS / f"p1_auth_share_stampede_{time.strftime('%Y%m%d-%H%M%S')}.json"
        )
        with open(out_path, "w", encoding="utf-8") as f:
            json.dump(report, f, indent=2, ensure_ascii=False)
        print(f"\n[ok] Relatório JSON salvo em: {out_path}")
        return 0
    finally:
        print("[cleanup] removendo usuários e arquivos sintéticos do Ponto 1...")
        try:
            psql(
                args.pg_container,
                f"DELETE FROM users WHERE username LIKE 'bench_p1_{run_id}_%'; "
                "DELETE FROM banned_ips;",
            )
            rem = int(
                psql(
                    args.pg_container,
                    f"SELECT count(*) FROM users WHERE username LIKE 'bench_p1_{run_id}_%';",
                )
            )
            print(f"[cleanup] usuários restantes do run_id={run_id}: {rem}")
        except Exception as exc:
            print(f"[cleanup] aviso: {exc}", file=sys.stderr)


if __name__ == "__main__":
    raise SystemExit(main())
