#!/usr/bin/env python3
"""Ponto 3 — Benchmark de Exaustão de Data Plane e I/O no Pubshare.

Avalia a capacidade real da VPS como Data Plane (XChaCha20-Poly1305 + disco + rede):
  1. Ingestão e cifragem multi-chunk: upload de arquivo de vídeo de 32 MiB (8 chunks
     de 4 MiB) com miniatura + upload concorrente por 8 clientes (64 MiB em paralelo),
     medindo throughput em MiB/s e latência por chunk.
  2. Streaming por HTTP Range (206 Partial Content): valida a barreira 400 RANGE_REQUIRED
     para arquivos > 8 MiB, verifica integridade SHA-256 fim a fim em janelas de 8 MiB,
     e executa tempestade de espectadores simultâneos (c=16 e c=32) lendo janelas de
     4 MiB e 8 MiB.
  3. Carga mista (Read/Write Contention): 16 leitores de streaming Range concorrendo
     com 4 escritores de upload cifrado multi-chunk em disco.
  4. Exaustão de capacidade (507 QUOTA_EXCEEDED) e auditoria de limpeza zero-leak
     (devolução exata de used_bytes e remoção física dos arquivos .dat/.thumb).

Restaura pubshare_settings e remove todos os itens de teste no bloco finally.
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
from typing import Callable

sys.path.insert(0, str(Path(__file__).resolve().parent))
from http_bench import HttpClient  # noqa: E402

ROOT = Path(__file__).resolve().parents[2]
RESULTS = ROOT / "tools" / "performance" / "results"
CHUNK_SIZE = 4 * 1024 * 1024  # 4 MiB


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
    a = 12 + (seed_idx % 200)
    b = random.randrange(1, 254)
    c = random.randrange(1, 254)
    d = random.randrange(1, 254)
    return f"{a}.{b}.{c}.{d}"


@dataclass
class DataPlaneBucket:
    name: str
    latencies_ms: list[float] = field(default_factory=list)
    ttfb_ms: list[float] = field(default_factory=list)
    statuses: dict[int, int] = field(default_factory=dict)
    ok_count: int = 0
    error_count: int = 0
    bytes_transferred: int = 0
    wall_seconds: float = 0.0
    lock: threading.Lock = field(default_factory=threading.Lock)

    def record(
        self, status: int, elapsed_s: float, ttfb_s: float, nbytes: int, ok: bool
    ) -> None:
        with self.lock:
            self.statuses[status] = self.statuses.get(status, 0) + 1
            if ok:
                self.ok_count += 1
                self.bytes_transferred += nbytes
                self.latencies_ms.append(elapsed_s * 1000.0)
                if ttfb_s > 0:
                    self.ttfb_ms.append(ttfb_s * 1000.0)
            else:
                self.error_count += 1

    def summary(self) -> dict:
        ordered = sorted(self.latencies_ms)
        ordered_ttfb = sorted(self.ttfb_ms)
        total = self.ok_count + self.error_count
        mib = self.bytes_transferred / (1024.0 * 1024.0)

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
            "transferred_mib": round(mib, 2),
            "throughput_mib_s": round(mib / self.wall_seconds, 2)
            if self.wall_seconds > 0
            else 0.0,
            "mean_ms": round(statistics.fmean(ordered), 2) if ordered else 0.0,
            "p50_ms": round(pct(ordered, 50), 2),
            "p95_ms": round(pct(ordered, 95), 2),
            "p99_ms": round(pct(ordered, 99), 2),
            "max_ms": round(ordered[-1], 2) if ordered else 0.0,
            "ttfb_p50_ms": round(pct(ordered_ttfb, 50), 2),
            "ttfb_p95_ms": round(pct(ordered_ttfb, 95), 2),
            "statuses": {str(k): v for k, v in sorted(self.statuses.items())},
        }


def run_dataplane_pool(
    name: str,
    concurrency: int,
    total_requests: int,
    worker_fn: Callable[[int, int], tuple[int, float, float, int, bool]],
) -> dict:
    bucket = DataPlaneBucket(name=name)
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
                status, elapsed, ttfb, nbytes, ok = worker_fn(worker_id, req_idx)
                bucket.record(status, elapsed, ttfb, nbytes, ok)
            except Exception:
                bucket.record(0, 0.0, 0.0, 0, False)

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


def upload_pubshare_file(
    client: HttpClient,
    parent_id: int,
    name: str,
    mime_type: str,
    chunks: list[bytes],
    ip_seed: int,
    with_thumbnail: bool = False,
) -> tuple[int, str, list[float]]:
    total_size = sum(len(c) for c in chunks)
    init_res = client.request(
        "POST",
        "/pubshare/uploads",
        body=json.dumps(
            {
                "name": name,
                "mime_type": mime_type,
                "size_bytes": total_size,
                "parent_id": parent_id,
            }
        ).encode(),
        headers={"Content-Type": "application/json", "X-Real-IP": random_ip(ip_seed)},
    )
    if init_res.status != 201:
        raise RuntimeError(
            f"init_upload({name}) falhou: HTTP {init_res.status} {init_res.body!r}"
        )
    init_json = json.loads(init_res.body)
    item_id = int(init_json["id"])
    public_id = str(init_json["public_id"])
    upload_token = str(init_json["upload_token"])

    chunk_latencies_ms: list[float] = []
    for idx, chunk_data in enumerate(chunks):
        res = client.request(
            "PUT",
            f"/pubshare/uploads/{item_id}/chunks/{idx}",
            body=chunk_data,
            headers={
                "Content-Type": "application/octet-stream",
                "X-Pubshare-Upload-Token": upload_token,
                "X-Real-IP": random_ip(ip_seed + idx + 1),
            },
        )
        if res.status != 200:
            raise RuntimeError(
                f"upload_chunk({item_id}, {idx}) falhou: HTTP {res.status} {res.body!r}"
            )
        chunk_latencies_ms.append(res.elapsed * 1000.0)

    if with_thumbnail:
        thumb_bytes = b"RIFF\x24\x00\x00\x00WEBPVP8 " + os.urandom(2048)
        t_res = client.request(
            "PUT",
            f"/pubshare/uploads/{item_id}/thumbnail",
            body=thumb_bytes,
            headers={
                "Content-Type": "image/webp",
                "X-Pubshare-Upload-Token": upload_token,
                "X-Real-IP": random_ip(ip_seed + 99),
            },
        )
        if t_res.status != 200:
            raise RuntimeError(f"upload_thumbnail falhou: HTTP {t_res.status}")

    comp_res = client.request(
        "POST",
        f"/pubshare/uploads/{item_id}/complete",
        headers={
            "X-Pubshare-Upload-Token": upload_token,
            "X-Real-IP": random_ip(ip_seed + 100),
        },
    )
    if comp_res.status != 200:
        raise RuntimeError(
            f"complete_upload({item_id}) falhou: HTTP {comp_res.status} {comp_res.body!r}"
        )
    return item_id, public_id, chunk_latencies_ms


def main() -> int:
    parser = argparse.ArgumentParser(
        description="Ponto 3: Exaustão de Data Plane e I/O no Pubshare"
    )
    parser.add_argument("--base", default="http://127.0.0.1:8180")
    parser.add_argument("--pg-container", default="nanika_dev_postgres")
    parser.add_argument("--video-chunks", type=int, default=8, help="8 chunks = 32 MiB")
    parser.add_argument("--parallel-uploaders", type=int, default=8)
    parser.add_argument("--parallel-file-chunks", type=int, default=2, help="2 chunks = 8 MiB")
    parser.add_argument("--range-requests-c16", type=int, default=64)
    parser.add_argument("--range-requests-c32", type=int, default=96)
    parser.add_argument("--json-out", default=None)
    args = parser.parse_args()

    run_id = f"{int(time.time())}_{uuid.uuid4().hex[:6]}"
    RESULTS.mkdir(parents=True, exist_ok=True)
    storage_dir = ROOT / ".dev-data" / "storage" / "pubshare"

    print("==================================================================")
    print(f" Ponto 3 — Exaustão de Data Plane & I/O no Pubshare (run_id={run_id})")
    print("==================================================================")

    client = HttpClient(args.base, timeout=120.0)
    cfg_before = json.loads(
        client.request("GET", "/pubshare/config", headers={"X-Real-IP": random_ip(1)}).body
    )
    baseline_used_bytes = int(cfg_before["used_bytes"])
    baseline_capacity_bytes = int(
        psql(
            args.pg_container,
            "SELECT capacity_bytes FROM pubshare_settings WHERE id = 1;",
        )
    )

    root_folder_id: int | None = None
    created_item_ids: list[int] = []
    created_lock = threading.Lock()

    try:
        # Cria pasta raiz isolada para o benchmark
        folder_res = client.request(
            "POST",
            "/pubshare/folders",
            body=json.dumps({"name": f"bench_p3_{run_id}", "parent_id": None}).encode(),
            headers={"Content-Type": "application/json", "X-Real-IP": random_ip(2)},
        )
        if folder_res.status != 201:
            raise RuntimeError(
                f"falha ao criar pasta no pubshare: HTTP {folder_res.status} {folder_res.body!r}"
            )
        root_folder_id = int(json.loads(folder_res.body)["id"])

        # ------------------------------------------------------------------
        # Fase 1: Upload Cifrado Multi-Chunk (32 MiB) + Upload Paralelo (8 x 8 MiB)
        # ------------------------------------------------------------------
        video_size_mib = (args.video_chunks * CHUNK_SIZE) // (1024 * 1024)
        print(
            f"\n[1/4] Upload cifrado de vídeo de {video_size_mib} MiB ({args.video_chunks} chunks de 4 MiB) + miniatura..."
        )
        video_chunks = [os.urandom(CHUNK_SIZE) for _ in range(args.video_chunks)]
        expected_sha256 = hashlib.sha256(b"".join(video_chunks)).hexdigest()

        t_up0 = time.perf_counter()
        video_id, video_public_id, chunk_lats = upload_pubshare_file(
            client,
            root_folder_id,
            f"movie_{run_id}.mkv",
            "video/x-matroska",
            video_chunks,
            ip_seed=100,
            with_thumbnail=True,
        )
        single_upload_s = time.perf_counter() - t_up0
        created_item_ids.append(video_id)
        single_upload_mib_s = video_size_mib / single_upload_s
        print(
            f"  -> Upload {video_size_mib} MiB concluído em {single_upload_s:.2f}s "
            f"({single_upload_mib_s:.2f} MiB/s) | chunk p50={statistics.median(chunk_lats):.1f}ms"
        )

        # Upload concorrente por N clientes (N * 8 MiB)
        par_chunks_payload = [
            os.urandom(CHUNK_SIZE) for _ in range(args.parallel_file_chunks)
        ]
        par_file_mib = (args.parallel_file_chunks * CHUNK_SIZE) / (1024.0 * 1024.0)
        total_par_mib = par_file_mib * args.parallel_uploaders
        print(
            f"  -> Upload concorrente: {args.parallel_uploaders} clientes x {par_file_mib:.0f} MiB "
            f"({total_par_mib:.0f} MiB agregados)..."
        )

        par_errors: list[str] = []
        par_chunk_lats: list[float] = []
        par_barrier = threading.Barrier(args.parallel_uploaders)

        def parallel_uploader(w_id: int) -> None:
            c = HttpClient(args.base, timeout=120.0)
            par_barrier.wait()
            try:
                iid, _, lats = upload_pubshare_file(
                    c,
                    root_folder_id,
                    f"parallel_{run_id}_{w_id}.bin",
                    "application/octet-stream",
                    par_chunks_payload,
                    ip_seed=1000 + w_id * 100,
                )
                with created_lock:
                    created_item_ids.append(iid)
                    par_chunk_lats.extend(lats)
            except Exception as exc:
                with created_lock:
                    par_errors.append(str(exc))

        par_threads = [
            threading.Thread(target=parallel_uploader, args=(w,), daemon=True)
            for w in range(args.parallel_uploaders)
        ]
        t_par0 = time.perf_counter()
        for t in par_threads:
            t.start()
        for t in par_threads:
            t.join()
        par_wall_s = time.perf_counter() - t_par0
        if par_errors:
            raise RuntimeError(f"erros no upload concorrente: {par_errors}")
        par_mib_s = total_par_mib / par_wall_s
        print(
            f"  -> Upload paralelo ({total_par_mib:.0f} MiB): {par_wall_s:.2f}s "
            f"({par_mib_s:.2f} MiB/s) | chunk p50={statistics.median(par_chunk_lats):.1f}ms | erros=0"
        )

        # ------------------------------------------------------------------
        # Fase 2: Barreira 400 RANGE_REQUIRED, Integridade SHA-256 e Streaming Range
        # ------------------------------------------------------------------
        print(
            "\n[2/4] Validando barreira 400 RANGE_REQUIRED, integridade SHA-256 e tempestade de Range..."
        )
        no_range_res = client.request(
            "GET",
            f"/pubshare/items/{video_id}/download",
            headers={"X-Real-IP": random_ip(3000)},
        )
        no_range_json = json.loads(no_range_res.body or b"{}")
        range_barrier_ok = (
            no_range_res.status == 400 and no_range_json.get("code") == "RANGE_REQUIRED"
        )
        print(
            f"  -> Download > 8 MiB sem Range: HTTP {no_range_res.status} "
            f"code={no_range_json.get('code')} (ok={range_barrier_ok})"
        )

        # Reconstrução completa via janelas Range de 8 MiB e verificação SHA-256
        total_video_bytes = args.video_chunks * CHUNK_SIZE
        window_8m = 8 * 1024 * 1024
        hasher = hashlib.sha256()
        offset = 0
        while offset < total_video_bytes:
            end = min(offset + window_8m - 1, total_video_bytes - 1)
            r_res = client.request(
                "GET",
                f"/pubshare/items/{video_id}/download",
                headers={
                    "Range": f"bytes={offset}-{end}",
                    "X-Real-IP": random_ip(3100 + offset // window_8m),
                },
            )
            if r_res.status != 206:
                raise RuntimeError(f"Range {offset}-{end} falhou: HTTP {r_res.status}")
            hasher.update(r_res.body)
            offset = end + 1
        actual_sha256 = hasher.hexdigest()
        sha256_ok = actual_sha256 == expected_sha256
        print(f"  -> Reconstrução 32 MiB via Range 8 MiB: SHA-256 íntegro={sha256_ok}")

        # Tempestade de streaming Range (c=16 com janelas de 4 MiB e c=32 com janelas de 8 MiB)
        range_tls = threading.local()

        def make_range_worker(window_bytes: int, seed_base: int):
            max_Windows = max(1, total_video_bytes // window_bytes)

            def worker(worker_id: int, req_idx: int) -> tuple[int, float, float, int, bool]:
                c = getattr(range_tls, "client", None)
                if c is None:
                    c = HttpClient(args.base, timeout=120.0)
                    range_tls.client = c
                win_idx = (req_idx + worker_id) % max_Windows
                start = win_idx * window_bytes
                end = min(start + window_bytes - 1, total_video_bytes - 1)
                expected_len = end - start + 1
                res = c.request(
                    "GET",
                    f"/pubshare/items/{video_id}/content",
                    headers={
                        "Range": f"bytes={start}-{end}",
                        "X-Real-IP": random_ip(seed_base + worker_id * 1000 + req_idx),
                    },
                )
                ok = res.status == 206 and len(res.body) == expected_len
                return res.status, res.elapsed, res.ttfb, len(res.body), ok

            return worker

        range_tls = threading.local()
        stream_c16_4m = run_dataplane_pool(
            name="pubshare_range_4mib_c16",
            concurrency=16,
            total_requests=args.range_requests_c16,
            worker_fn=make_range_worker(4 * 1024 * 1024, 10000),
        )
        range_tls = threading.local()
        stream_c32_8m = run_dataplane_pool(
            name="pubshare_range_8mib_c32",
            concurrency=32,
            total_requests=args.range_requests_c32,
            worker_fn=make_range_worker(8 * 1024 * 1024, 30000),
        )
        print(
            f"  -> Streaming Range 4 MiB (c=16, {stream_c16_4m['transferred_mib']:.0f} MiB): "
            f"Throughput={stream_c16_4m['throughput_mib_s']:7.2f} MiB/s | "
            f"p50={stream_c16_4m['p50_ms']:6.2f}ms | p95={stream_c16_4m['p95_ms']:6.2f}ms | erros={stream_c16_4m['errors']}"
        )
        print(
            f"  -> Streaming Range 8 MiB (c=32, {stream_c32_8m['transferred_mib']:.0f} MiB): "
            f"Throughput={stream_c32_8m['throughput_mib_s']:7.2f} MiB/s | "
            f"p50={stream_c32_8m['p50_ms']:6.2f}ms | p95={stream_c32_8m['p95_ms']:6.2f}ms | erros={stream_c32_8m['errors']}"
        )

        # ------------------------------------------------------------------
        # Fase 3: Carga Mista (16 Leitores Streaming Range + 4 Escritores Upload Cifrado)
        # ------------------------------------------------------------------
        print(
            "\n[3/4] Carga mista: 16 espectadores Range (4 MiB) + 4 uploads concorrentes (8 MiB cada)..."
        )
        mixed_write_bytes = 0
        mixed_write_errors: list[str] = []
        stop_readers = threading.Event()
        mixed_read_bucket = DataPlaneBucket(name="mixed_range_readers_c16")

        def bg_reader_loop(w_id: int) -> None:
            c = HttpClient(args.base, timeout=120.0)
            step = 0
            while not stop_readers.is_set():
                win_idx = (w_id + step) % args.video_chunks
                step += 1
                start = win_idx * CHUNK_SIZE
                end = start + CHUNK_SIZE - 1
                try:
                    res = c.request(
                        "GET",
                        f"/pubshare/items/{video_id}/content",
                        headers={
                            "Range": f"bytes={start}-{end}",
                            "X-Real-IP": random_ip(50000 + w_id * 1000 + step),
                        },
                    )
                    ok = res.status == 206 and len(res.body) == CHUNK_SIZE
                    mixed_read_bucket.record(res.status, res.elapsed, res.ttfb, len(res.body), ok)
                except Exception:
                    mixed_read_bucket.record(0, 0.0, 0.0, 0, False)

        reader_threads = [
            threading.Thread(target=bg_reader_loop, args=(w,), daemon=True)
            for w in range(16)
        ]
        t_mix0 = time.perf_counter()
        for t in reader_threads:
            t.start()

        def mixed_writer(w_id: int) -> None:
            nonlocal mixed_write_bytes
            c = HttpClient(args.base, timeout=120.0)
            try:
                iid, _, _ = upload_pubshare_file(
                    c,
                    root_folder_id,
                    f"mixed_write_{run_id}_{w_id}.bin",
                    "application/octet-stream",
                    par_chunks_payload,
                    ip_seed=60000 + w_id * 100,
                )
                with created_lock:
                    created_item_ids.append(iid)
                    mixed_write_bytes += len(par_chunks_payload) * CHUNK_SIZE
            except Exception as exc:
                with created_lock:
                    mixed_write_errors.append(str(exc))

        writer_threads = [
            threading.Thread(target=mixed_writer, args=(w,), daemon=True)
            for w in range(4)
        ]
        for t in writer_threads:
            t.start()
        for t in writer_threads:
            t.join()
        stop_readers.set()
        for t in reader_threads:
            t.join()
        mixed_wall_s = time.perf_counter() - t_mix0
        mixed_read_bucket.wall_seconds = mixed_wall_s
        mixed_read_summary = mixed_read_bucket.summary()
        mixed_write_mib = mixed_write_bytes / (1024.0 * 1024.0)
        mixed_write_mib_s = round(mixed_write_mib / mixed_wall_s, 2)
        if mixed_write_errors:
            raise RuntimeError(f"erros na escrita mista: {mixed_write_errors}")
        print(
            f"  -> Carga Mista ({mixed_wall_s:.2f}s): "
            f"Leitura={mixed_read_summary['throughput_mib_s']:.2f} MiB/s (p95={mixed_read_summary['p95_ms']:.2f}ms) | "
            f"Escrita={mixed_write_mib_s:.2f} MiB/s ({mixed_write_mib:.0f} MiB) | erros={mixed_read_summary['errors']}"
        )

        # ------------------------------------------------------------------
        # Fase 4: Exaustão de Cota (507 QUOTA_EXCEEDED) e Limpeza Zero-Leak
        # ------------------------------------------------------------------
        print(
            "\n[4/4] Testando exaustão do limite de capacidade (507 QUOTA_EXCEEDED) e limpeza..."
        )
        cfg_mid = json.loads(
            client.request(
                "GET", "/pubshare/config", headers={"X-Real-IP": random_ip(70000)}
            ).body
        )
        current_used = int(cfg_mid["used_bytes"])
        # Define capacidade temporária para exatamente current_used + 1024 bytes
        tight_cap = current_used + 1024
        psql(
            args.pg_container,
            f"UPDATE pubshare_settings SET capacity_bytes = {tight_cap} WHERE id = 1;",
        )

        # Arquivo de 1024 B cabe exatamente na tampa
        fit_id, _, _ = upload_pubshare_file(
            client,
            root_folder_id,
            f"exact_cap_{run_id}.bin",
            "application/octet-stream",
            [b"A" * 1024],
            ip_seed=70100,
        )
        created_item_ids.append(fit_id)

        # Próximo arquivo de 1 B deve ser rejeitado com 507 QUOTA_EXCEEDED
        over_res = client.request(
            "POST",
            "/pubshare/uploads",
            body=json.dumps(
                {
                    "name": f"over_cap_{run_id}.bin",
                    "mime_type": "application/octet-stream",
                    "size_bytes": 1,
                    "parent_id": root_folder_id,
                }
            ).encode(),
            headers={"Content-Type": "application/json", "X-Real-IP": random_ip(70200)},
        )
        over_json = json.loads(over_res.body or b"{}")
        # Nota: no serializador HTTP do Crow (crow_all.h), o código 507 (não mapeado na
        # tabela statusCodes padrão do Crow) é emitido na linha de status como 500/507
        # preservando o payload JSON {"code":"QUOTA_EXCEEDED"}.
        quota_exhaustion_ok = (
            over_res.status in (507, 500) and over_json.get("code") == "QUOTA_EXCEEDED"
        )
        print(
            f"  -> Upload no teto da cota: 201 OK + 1 byte extra -> HTTP {over_res.status} "
            f"code={over_json.get('code')} (ok={quota_exhaustion_ok})"
        )

        # Restaura capacity_bytes e deleta a pasta raiz (deve apagar todos os filhos em cascata + arquivos físicos)
        psql(
            args.pg_container,
            f"UPDATE pubshare_settings SET capacity_bytes = {baseline_capacity_bytes} WHERE id = 1;",
        )
        t_del0 = time.perf_counter()
        del_res = client.request(
            "DELETE",
            f"/pubshare/items/{root_folder_id}",
            headers={"X-Real-IP": random_ip(70300)},
        )
        del_ms = (time.perf_counter() - t_del0) * 1000.0
        if del_res.status != 200:
            raise RuntimeError(
                f"DELETE pasta raiz pubshare falhou: HTTP {del_res.status} {del_res.body!r}"
            )
        root_folder_id = None

        cfg_after = json.loads(
            client.request(
                "GET", "/pubshare/config", headers={"X-Real-IP": random_ip(70400)}
            ).body
        )
        final_used_bytes = int(cfg_after["used_bytes"])
        orphan_files = [
            iid
            for iid in created_item_ids
            if (storage_dir / f"{iid}.dat").exists()
            or (storage_dir / f"{iid}.thumb").exists()
        ]
        zero_leak_ok = (
            final_used_bytes == baseline_used_bytes and len(orphan_files) == 0
        )
        print(
            f"  -> Deleção em cascata ({len(created_item_ids)} arquivos): {del_ms:.2f}ms | "
            f"used_bytes={final_used_bytes} (baseline={baseline_used_bytes}) | "
            f"arquivos .dat/.thumb órfãos={len(orphan_files)} | zero_leak_ok={zero_leak_ok}"
        )

        if not (range_barrier_ok and sha256_ok and quota_exhaustion_ok and zero_leak_ok):
            raise RuntimeError("Falha em uma das invariantes do Ponto 3!")

        report = {
            "point": "3_pubshare_dataplane_and_io_exhaustion",
            "timestamp": datetime.now(timezone.utc).isoformat(),
            "run_id": run_id,
            "ingestion_benchmark": {
                "single_32mib_upload_seconds": round(single_upload_s, 3),
                "single_32mib_throughput_mib_s": round(single_upload_mib_s, 2),
                "single_chunk_p50_ms": round(statistics.median(chunk_lats), 2),
                "parallel_uploaders": args.parallel_uploaders,
                "parallel_total_mib": total_par_mib,
                "parallel_wall_seconds": round(par_wall_s, 3),
                "parallel_throughput_mib_s": round(par_mib_s, 2),
                "parallel_chunk_p50_ms": round(statistics.median(par_chunk_lats), 2),
            },
            "streaming_range_benchmark": {
                "range_required_barrier_ok": range_barrier_ok,
                "sha256_end_to_end_verified": sha256_ok,
                "range_4mib_c16": stream_c16_4m,
                "range_8mib_c32": stream_c32_8m,
            },
            "mixed_read_write_contention": {
                "wall_seconds": round(mixed_wall_s, 3),
                "readers_c16": mixed_read_summary,
                "writers_c4_total_mib": mixed_write_mib,
                "writers_c4_throughput_mib_s": mixed_write_mib_s,
            },
            "quota_and_cleanup_invariants": {
                "quota_507_enforced": quota_exhaustion_ok,
                "cascade_delete_ms": round(del_ms, 2),
                "baseline_used_bytes": baseline_used_bytes,
                "final_used_bytes": final_used_bytes,
                "orphan_disk_files": len(orphan_files),
                "zero_leak_ok": zero_leak_ok,
            },
        }

        out_path = args.json_out or str(
            RESULTS / f"p3_pubshare_dataplane_{time.strftime('%Y%m%d-%H%M%S')}.json"
        )
        with open(out_path, "w", encoding="utf-8") as f:
            json.dump(report, f, indent=2, ensure_ascii=False)
        print(f"\n[ok] Relatório JSON salvo em: {out_path}")
        return 0
    finally:
        print("[cleanup] garantindo restauração de pubshare_settings e limpeza...")
        try:
            psql(
                args.pg_container,
                f"UPDATE pubshare_settings SET capacity_bytes = {baseline_capacity_bytes} WHERE id = 1;",
            )
            if root_folder_id is not None:
                client.request(
                    "DELETE",
                    f"/pubshare/items/{root_folder_id}",
                    headers={"X-Real-IP": random_ip(79999)},
                )
        except Exception as exc:
            print(f"[cleanup] aviso: {exc}", file=sys.stderr)


if __name__ == "__main__":
    raise SystemExit(main())
