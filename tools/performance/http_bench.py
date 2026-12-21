#!/usr/bin/env python3
"""Benchmark HTTP ponta a ponta do Nanika.

Cobre as áreas funcionais da aplicação:
  * autenticação (registro, login, refresh, validação de token)
  * cofre (vault verification)
  * pastas (criação, listagem, árvore, paginação)
  * upload (chunk único, múltiplos chunks, lote)
  * download (completo, Range/resume, share público)
  * compartilhamento (criação, metadados, download)
  * lixeira (delete em lote, listagem, restauração)
  * armazenamento (targets, contas Google, árvore local, moves ativos)
  * concorrência / escalabilidade 1→32 / carga mista / soak
  * limites (rate limit, payloads inválidos, token inválido)

Somente biblioteca padrão do Python. Uso:

  python3 tools/performance/http_bench.py --base http://127.0.0.1:8180
  python3 tools/performance/http_bench.py --public-base https://dev.example.com \
      --basic usuario:senha --quick

O modo direto (127.0.0.1:8180) aceita --spoof-ip e envia X-Real-IP por worker,
o que evita o limite de 5 autenticações/min por IP e simula clientes distintos.
O modo público usa o cookie do gate (Basic Auth -> Set-Cookie) e o prefixo
/backend, exatamente como o navegador.
"""

from __future__ import annotations

import argparse
import base64
import hashlib
import http.client
import json
import math
import os
import platform
import random
import socket
import ssl
import statistics
import sys
import threading
import time
import urllib.parse
import uuid
from dataclasses import dataclass, field
from datetime import datetime, timezone
from typing import Callable, Iterable, Optional


# ---------------------------------------------------------------------------
# Infraestrutura HTTP
# ---------------------------------------------------------------------------

@dataclass
class Response:
    status: int
    body: bytes
    headers: dict[str, str]
    elapsed: float
    ttfb: float = 0.0
    connect: float = 0.0


class HttpClient:
    """Cliente HTTP com conexão persistente por thread e retry único."""

    def __init__(self, base: str, basic: Optional[str] = None, cookie: Optional[str] = None,
                 timeout: float = 180.0, verify_tls: bool = True):
        parsed = urllib.parse.urlsplit(base)
        self.scheme = parsed.scheme
        self.host = parsed.hostname or "127.0.0.1"
        self.port = parsed.port or (443 if self.scheme == "https" else 80)
        self.base_path = parsed.path.rstrip("/")
        self.basic = basic
        self.cookie = cookie
        self.timeout = timeout
        self.verify_tls = verify_tls
        self._local = threading.local()
        self._auth_header = (
            "Basic " + base64.b64encode(basic.encode()).decode() if basic else None
        )

    # -- conexão ---------------------------------------------------------
    def _connection(self) -> http.client.HTTPConnection:
        conn = getattr(self._local, "conn", None)
        if conn is not None:
            return conn
        if self.scheme == "https":
            context = ssl.create_default_context()
            if not self.verify_tls:
                context.check_hostname = False
                context.verify_mode = ssl.CERT_NONE
            conn = http.client.HTTPSConnection(self.host, self.port, timeout=self.timeout,
                                               context=context)
        else:
            conn = http.client.HTTPConnection(self.host, self.port, timeout=self.timeout)
        self._local.conn = conn
        return conn

    def _drop(self) -> None:
        conn = getattr(self._local, "conn", None)
        if conn is not None:
            try:
                conn.close()
            except Exception:
                pass
            self._local.conn = None

    def _renew_gate(self) -> bool:
        """Renova o cookie nanika_dev via Basic Auth no gate do nginx."""
        if not self.basic:
            return False
        conn = self._connection()
        try:
            conn.request("GET", self.base_path + "/",
                         headers={"Authorization": self._auth_header})
            raw = conn.getresponse()
            raw.read()
            headers = {k.lower(): v for k, v in raw.getheaders()}
            cookie = headers.get("set-cookie", "")
            if "nanika_dev=" in cookie:
                self.cookie = cookie.split(";", 1)[0]
                return True
        except (http.client.HTTPException, ConnectionError, socket.timeout, OSError):
            self._drop()
        return False

    # -- request ---------------------------------------------------------
    def request(self, method: str, path: str, body: Optional[bytes] = None,
                headers: Optional[dict[str, str]] = None,
                auth: Optional[str] = None, timeout: Optional[float] = None,
                fresh: bool = False) -> Response:
        url = self.base_path + path
        hdrs = dict(headers or {})
        if auth == "basic" and self._auth_header:
            hdrs["Authorization"] = self._auth_header
        if auth == "bearer" and self.auth_token:
            hdrs["Authorization"] = "Bearer " + self.auth_token
        if self.cookie and auth != "basic":
            hdrs["Cookie"] = self.cookie

        for attempt in range(2):
            connect_seconds = 0.0
            if fresh:
                self._drop()
            started = time.perf_counter()
            conn = self._connection()
            try:
                if timeout is not None:
                    conn.timeout = timeout
                if fresh:
                    connect_started = time.perf_counter()
                    conn.connect()
                    connect_seconds = time.perf_counter() - connect_started
                conn.request(method, url, body=body, headers=hdrs)
                raw = conn.getresponse()
                ttfb = time.perf_counter() - started
                payload = raw.read()
                elapsed = time.perf_counter() - started
                response_headers = {k.lower(): v for k, v in raw.getheaders()}
                if "set-cookie" in response_headers and "nanika_dev=" in response_headers["set-cookie"]:
                    self.cookie = response_headers["set-cookie"].split(";", 1)[0]
                if fresh:
                    self._drop()
                self._local.last_ttfb = ttfb
                self._local.last_connect = connect_seconds
                if (raw.status == 403 and attempt == 0 and self.basic
                        and auth != "basic" and self._renew_gate()):
                    continue
                return Response(raw.status, payload, response_headers, elapsed,
                                ttfb, connect_seconds)
            except (http.client.HTTPException, ConnectionError, socket.timeout, OSError):
                self._drop()
                self._local.last_ttfb = 0.0
                self._local.last_connect = 0.0
                if attempt == 1:
                    raise
        raise RuntimeError("unreachable")

    def last_metrics(self) -> tuple[float, float]:
        return (getattr(self._local, "last_ttfb", 0.0),
                getattr(self._local, "last_connect", 0.0))

    # atribuído pelo benchmark
    auth_token: Optional[str] = None


# ---------------------------------------------------------------------------
# Coleta e estatística
# ---------------------------------------------------------------------------

@dataclass
class Sample:
    ok: bool
    status: int
    latency: float
    nbytes: int
    ttfb: float = 0.0
    connect: float = 0.0


@dataclass
class Result:
    name: str
    samples: list[Sample] = field(default_factory=list)
    notes: str = ""
    wall: float = 0.0

    def add(self, sample: Sample) -> None:
        self.samples.append(sample)

    def summary(self) -> dict:
        ok = [s for s in self.samples if s.ok]
        lat = sorted(s.latency for s in ok)
        errors = len(self.samples) - len(ok)
        total_bytes = sum(s.nbytes for s in self.samples)
        count = len(self.samples)
        status_counts: dict[int, int] = {}
        for sample in self.samples:
            status_counts[sample.status] = status_counts.get(sample.status, 0) + 1

        ttfb = sorted(s.ttfb for s in ok if s.ttfb > 0)
        connect = sorted(s.connect for s in ok if s.connect > 0)
        transferred = [s for s in ok if s.nbytes > 0]
        transfer_seconds = sum(max(s.latency - s.ttfb, 1e-9) for s in transferred)

        def pct(p: float, values: Optional[list[float]] = None) -> float:
            ordered = lat if values is None else values
            if not ordered:
                return 0.0
            idx = min(len(ordered) - 1, max(0, math.ceil(p / 100.0 * len(ordered)) - 1))
            return ordered[idx] * 1000.0

        return {
            "name": self.name,
            "requests": count,
            "ok": len(ok),
            "errors": errors,
            "error_rate": (errors / count * 100.0) if count else 0.0,
            "rps": (count / self.wall) if self.wall > 0 else 0.0,
            "mean_ms": (statistics.fmean(lat) * 1000.0) if lat else 0.0,
            "p50_ms": pct(50),
            "p90_ms": pct(90),
            "p95_ms": pct(95),
            "p99_ms": pct(99),
            "max_ms": (lat[-1] * 1000.0) if lat else 0.0,
            "ttfb_p50_ms": pct(50, ttfb),
            "ttfb_p95_ms": pct(95, ttfb),
            "ttfb_p99_ms": pct(99, ttfb),
            "connect_p50_ms": pct(50, connect),
            "connect_p95_ms": pct(95, connect),
            "mbps": (total_bytes / (1024 * 1024) / self.wall) if self.wall > 0 else 0.0,
            "transfer_mbps": (total_bytes / (1024 * 1024) / transfer_seconds)
                             if transfer_seconds > 0 else 0.0,
            "status_counts": {str(k): v for k, v in sorted(status_counts.items())},
            "notes": self.notes,
        }


class ThreadPool:
    """Pool simples com fila estática e resultados agregados."""

    @staticmethod
    def run(fn: Callable[[HttpClient, object], tuple[int, int]],
            items: list[object], clients: list[HttpClient],
            result: Result, ok_status: Callable[[int], bool] = lambda s: 200 <= s < 300) -> None:
        if not items:
            return
        workers = max(1, min(len(clients), len(items)))
        chunks: list[list[object]] = [[] for _ in range(workers)]
        for index, item in enumerate(items):
            chunks[index % workers].append(item)

        lock = threading.Lock()
        started = time.perf_counter()

        def worker(client: HttpClient, chunk: list[object]) -> None:
            local: list[Sample] = []
            for item in chunk:
                t0 = time.perf_counter()
                try:
                    value = fn(client, item)
                    if isinstance(value, Response):
                        local.append(Sample(ok_status(value.status), value.status,
                                            value.elapsed, len(value.body),
                                            value.ttfb, value.connect))
                    else:
                        status, nbytes = value
                        ttfb, connect = client.last_metrics()
                        local.append(Sample(ok_status(status), status,
                                            time.perf_counter() - t0, nbytes,
                                            ttfb, connect))
                except Exception:
                    local.append(Sample(False, 0, time.perf_counter() - t0, 0))
            with lock:
                for sample in local:
                    result.add(sample)

        threads = [
            threading.Thread(target=worker, args=(clients[i], chunks[i]), daemon=True)
            for i in range(workers)
        ]
        for thread in threads:
            thread.start()
        for thread in threads:
            thread.join()
        result.wall = time.perf_counter() - started


def percentile(values: Iterable[float], p: float) -> float:
    ordered = sorted(values)
    if not ordered:
        return 0.0
    idx = min(len(ordered) - 1, max(0, math.ceil(p / 100.0 * len(ordered)) - 1))
    return ordered[idx]


# ---------------------------------------------------------------------------
# Contexto do benchmark
# ---------------------------------------------------------------------------

class Bench:
    def __init__(self, args: argparse.Namespace):
        self.args = args
        self.mode = "public" if args.public_base else "direct"
        base = args.public_base or args.base
        # Até 64 conexões ficam disponíveis para as fases de stress, mesmo que
        # a concorrência padrão dos cenários seja menor.
        client_count = max(args.concurrency, 64)
        self.clients = [
            HttpClient(base, basic=args.basic, timeout=args.timeout,
                       verify_tls=not args.insecure)
            for _ in range(client_count)
        ]
        self.api_prefix = "/backend" if self.mode == "public" else ""
        self.spoof = args.spoof_ip and self.mode == "direct"
        self.username = args.username or f"bench_{int(time.time())}_{random.randrange(1000, 9999)}"
        self.password = args.password or "Bench-Senha-Forte-123!"
        self.token: Optional[str] = None
        self.refresh_cookie: Optional[str] = None
        self.folder_id: Optional[int] = None
        self.small_file_ids: list[int] = []
        self.medium_file_id: Optional[int] = None
        self.large_file_id: Optional[int] = None
        self.sweep_file_ids: dict[int, int] = {}
        self.share_uuid: Optional[str] = None
        self.results: list[Result] = []
        self.ip_counter = 0
        self.payload_4mb = os.urandom(4 * 1024 * 1024)
        self.payload_1kb = os.urandom(1024)
        self.payload_1mb = os.urandom(1024 * 1024)

    # -- helpers ---------------------------------------------------------
    def path(self, path: str) -> str:
        return self.api_prefix + path

    def client(self, index: int = 0) -> HttpClient:
        client = self.clients[index % len(self.clients)]
        client.auth_token = self.token
        return client

    def next_ip(self) -> str:
        # IPs aleatórios evitam colidir com o limite de 3 contas/IP/24h do
        # registro quando a suíte é executada repetidas vezes no mesmo dev.
        self.ip_counter += 1
        return (f"10.{random.randrange(1, 255)}.{random.randrange(0, 255)}."
                f"{self.ip_counter % 254 + 1}")

    def headers(self, ip: Optional[str] = None, json_body: bool = False) -> dict[str, str]:
        headers: dict[str, str] = {}
        if json_body:
            headers["Content-Type"] = "application/json"
        if self.spoof:
            headers["X-Real-IP"] = ip or self.next_ip()
        return headers

    def call(self, client: HttpClient, method: str, path: str, *,
             body: Optional[bytes] = None, headers: Optional[dict[str, str]] = None,
             auth: str = "bearer", ip: Optional[str] = None,
             fresh: bool = False) -> Response:
        merged = self.headers(ip)
        if headers:
            merged.update(headers)
        return client.request(method, self.path(path), body=body, headers=merged,
                              auth=auth, fresh=fresh)

    def json_call(self, client: HttpClient, method: str, path: str, payload: object,
                  ip: Optional[str] = None) -> Response:
        return self.call(client, method, path,
                         body=json.dumps(payload).encode(),
                         headers={"Content-Type": "application/json"}, ip=ip)

    # -- setup -----------------------------------------------------------
    def bootstrap(self) -> None:
        client = self.client(0)
        if self.mode == "public":
            if not self.args.basic:
                raise SystemExit("modo público exige --basic usuario:senha")
            page = client.request("GET", "/", auth="basic")
            if page.status != 200:
                raise SystemExit(f"gate público falhou: HTTP {page.status}")
            if not client.cookie:
                raise SystemExit("gate público não retornou cookie nanika_dev")
            for other in self.clients:
                other.cookie = client.cookie
        else:
            health = client.request("GET", "/health")
            if health.status != 200:
                raise SystemExit(f"API indisponível em {self.args.base}: HTTP {health.status}")

        # Registro + login. Cada tentativa usa um IP distinto para não colidir
        # com o limite de 5 autenticações/min do RateLimitMiddleware.
        if self.args.username:
            status = self.login_status(self.next_ip())
            if status != 200:
                print(f"[setup] login de {self.username} retornou {status}; registrando...")
                self.register(self.next_ip())
                self.login(self.next_ip())
        else:
            self.register(self.next_ip())
            self.login(self.next_ip())

        vault = self.json_call(client, "POST", "/api/vault/init",
                               {"operation": "create", "vault_verification": "bench-verification-" + uuid.uuid4().hex})
        if vault.status != 204 and not (self.args.username and vault.status == 409):
            raise SystemExit(f"inicialização do cofre falhou: HTTP {vault.status}")
        response = self.json_call(client, "POST", "/folders",
                                  {"encrypted_name": self.encrypted_name(),
                                   "name_hash": self.name_hash("folder")})
        if response.status not in (200, 201):
            raise SystemExit(f"criação de pasta falhou: {response.status} {response.body[:200]!r}")
        payload = json.loads(response.body)
        self.folder_id = payload.get("id") or payload.get("folder_id")
        if not self.folder_id:
            raise SystemExit(f"resposta de pasta sem id: {payload}")

        print(f"[setup] usuário={self.username} pasta={self.folder_id} modo={self.mode}")

    def register(self, ip: str) -> None:
        response = self.json_call(self.client(0), "POST", "/register",
                                  {"username": self.username,
                                   "email": f"{self.username}@example.com",
                                   "password": self.password}, ip=ip)
        if response.status not in (200, 201):
            raise SystemExit(f"registro falhou: {response.status} {response.body[:300]!r}")

    def login_status(self, ip: str) -> int:
        response = self.json_call(self.client(0), "POST", "/login",
                                  {"username": self.username,
                                   "password": self.password}, ip=ip)
        if response.status != 200:
            return response.status
        self.token = json.loads(response.body)["token"]
        for client in self.clients:
            client.auth_token = self.token
        cookie = response.headers.get("set-cookie", "")
        if "jwt=" in cookie:
            self.refresh_cookie = cookie.split(";", 1)[0]
        return 200

    def login(self, ip: str) -> None:
        status = self.login_status(ip)
        if status != 200:
            raise SystemExit(f"login falhou: HTTP {status}")

    @staticmethod
    def encrypted_name() -> str:
        return base64.b64encode(os.urandom(32)).decode()

    @staticmethod
    def name_hash(label: str) -> str:
        return hashlib.sha256(f"{label}-{uuid.uuid4()}".encode()).hexdigest()

    def init_file(self, client: HttpClient, size: int, total_chunks: int,
                  folder_id: Optional[int] = None, ip: Optional[str] = None) -> int:
        payload = {
            "folder_id": self.folder_id if folder_id is None else folder_id,
            "encrypted_name": self.encrypted_name(),
            "name_hash": self.name_hash("file"),
            "encrypted_fdk": base64.b64encode(os.urandom(48)).decode(),
            "size_bytes": size,
            "total_chunks": total_chunks,
            "storage_provider": "local",
        }
        response = self.json_call(client, "POST", "/files", payload, ip=ip)
        if response.status != 201:
            raise RuntimeError(f"init file {response.status}: {response.body[:200]!r}")
        return int(json.loads(response.body)["file_id"])

    def upload_chunk(self, client: HttpClient, file_id: int, index: int,
                     data: bytes, ip: Optional[str] = None) -> Response:
        return self.call(client, "POST", f"/files/{file_id}/chunks", body=data,
                         headers={"Content-Type": "application/octet-stream",
                                  "X-Chunk-Index": str(index)}, ip=ip)

    def upload_file(self, client: HttpClient, size: int, total_chunks: int,
                    ip: Optional[str] = None) -> int:
        file_id = self.init_file(client, size, total_chunks, ip=ip)
        for index in range(total_chunks):
            remaining = size - index * 4 * 1024 * 1024
            chunk_size = min(4 * 1024 * 1024, remaining)
            chunk = self.payload_4mb[:chunk_size]
            response = self.upload_chunk(client, file_id, index, chunk, ip=ip)
            if response.status not in (200, 201):
                raise RuntimeError(f"chunk {index} HTTP {response.status}: {response.body[:200]!r}")
        return file_id

    def seed(self) -> None:
        print("[setup] criando arquivos de apoio...")
        # 1KB x 200 (listagem/paginação/lixeira)
        def make_small(client: HttpClient, index: int) -> tuple[int, int]:
            file_id = self.upload_file(client, 1024, 1, ip=self.next_ip())
            self.small_file_ids.append(file_id)
            return 201, 0

        result = Result("seed_small_files")
        ThreadPool.run(make_small, list(range(self.args.small_files)),
                       [self.client(i) for i in range(min(8, self.args.concurrency))], result)
        if result.summary()["errors"]:
            raise SystemExit("falha ao semear arquivos pequenos")

        # 4MB (download completo no limite permitido)
        self.medium_file_id = self.upload_file(self.client(0), 4 * 1024 * 1024, 1,
                                               ip=self.next_ip())
        # 32MB (8 chunks) para range/resume
        self.large_file_id = self.upload_file(self.client(0), 32 * 1024 * 1024, 8,
                                              ip=self.next_ip())
        # Arquivos para a varredura de payload (1 KB, 64 KB, 1 MB, 4 MB)
        sweep_64kb = self.upload_file(self.client(0), 64 * 1024, 1, ip=self.next_ip())
        sweep_1mb = self.upload_file(self.client(0), 1024 * 1024, 1, ip=self.next_ip())
        self.sweep_file_ids = {
            1024: self.small_file_ids[0],
            64 * 1024: sweep_64kb,
            1024 * 1024: sweep_1mb,
            4 * 1024 * 1024: self.medium_file_id,
        }
        print(f"[setup] {len(self.small_file_ids)} arquivos de 1KB, "
              f"4MB=#{self.medium_file_id}, 32MB=#{self.large_file_id}, "
              f"64KB=#{sweep_64kb}, 1MB=#{sweep_1mb}")

    # -- execução --------------------------------------------------------
    def measure(self, name: str, fn: Callable[[HttpClient, object], object],
                items: list[object], workers: int = 1,
                ok_status: Callable[[int], bool] = lambda s: 200 <= s < 300) -> Result:
        result = Result(name)
        clients = [self.client(i) for i in range(max(1, workers))]
        ThreadPool.run(fn, items, clients, result, ok_status)
        self.results.append(result)
        summary = result.summary()
        ttfb = (f" ttfb50={summary['ttfb_p50_ms']:7.2f}ms"
                if summary["ttfb_p50_ms"] else "")
        print(f"  {name:<32} n={summary['requests']:<6} "
              f"p50={summary['p50_ms']:8.2f}ms p95={summary['p95_ms']:8.2f}ms "
              f"p99={summary['p99_ms']:8.2f}ms{ttfb} erro={summary['error_rate']:.1f}%")
        return result

    # -- cenários --------------------------------------------------------
    def scenario_health(self) -> None:
        result = Result("health")
        ThreadPool.run(lambda client, _: (client.request("GET", self.path("/health")).status, 0),
                       list(range(200)), [self.client(0)], result)
        self.results.append(result)
        print(f"  {'health':<28} p50={result.summary()['p50_ms']:.2f}ms "
              f"p99={result.summary()['p99_ms']:.2f}ms")

    def scenario_first_byte(self) -> None:
        """TTFB em conexão quente (keep-alive) e fria (TCP/TLS novo)."""
        def health_warm(client: HttpClient, _: int) -> Response:
            return client.request("GET", self.path("/health"))

        def health_cold(client: HttpClient, _: int) -> Response:
            return client.request("GET", self.path("/health"), fresh=True)

        def auth_warm(client: HttpClient, _: int) -> Response:
            return self.call(client, "GET", "/users/me/quota")

        def auth_cold(client: HttpClient, _: int) -> Response:
            return self.call(client, "GET", "/users/me/quota", fresh=True)

        def download_warm(client: HttpClient, _: int) -> Response:
            return self.call(client, "GET", f"/files/{self.medium_file_id}/download")

        def download_cold(client: HttpClient, _: int) -> Response:
            return self.call(client, "GET", f"/files/{self.medium_file_id}/download",
                             fresh=True)

        def range_warm(client: HttpClient, offset: int) -> Response:
            return self.call(client, "GET", f"/files/{self.large_file_id}/download",
                             headers={"Range": f"bytes={offset}-{offset + 65535}"})

        self.measure("ttfb_health_warm", health_warm, [0] * 500, workers=1)
        self.measure("ttfb_health_cold", health_cold, [0] * 200, workers=1)
        self.measure("ttfb_auth_warm", auth_warm, [0] * 300, workers=1)
        self.measure("ttfb_auth_cold", auth_cold, [0] * 100, workers=1)
        self.measure("ttfb_download4mb_warm", download_warm, [0] * 50, workers=1)
        self.measure("ttfb_download4mb_cold", download_cold, [0] * 30, workers=1)
        offsets = [(i * 65536) % (32 * 1024 * 1024) for i in range(200)]
        self.measure("ttfb_range64kb_warm", range_warm, offsets, workers=1)

    def scenario_payload_sweep(self) -> None:
        sizes = [(1024, "1kb"), (64 * 1024, "64kb"),
                 (1024 * 1024, "1mb"), (4 * 1024 * 1024, "4mb")]
        for size, label in sizes:
            file_id = self.sweep_file_ids[size]

            def download(client: HttpClient, _: int, fid: int = file_id) -> Response:
                return self.call(client, "GET", f"/files/{fid}/download")

            def upload(client: HttpClient, _: int, nbytes: int = size) -> tuple[int, int]:
                new_id = self.init_file(client, nbytes, 1, ip=self.next_ip())
                response = self.upload_chunk(client, new_id, 0,
                                             self.payload_4mb[:nbytes],
                                             ip=self.next_ip())
                return response.status, nbytes

            self.measure(f"payload_download_{label}", download,
                         [0] * (20 if size >= 1024 * 1024 else 50), workers=1)
            self.measure(f"payload_upload_{label}", upload,
                         [0] * (10 if size >= 1024 * 1024 else 30), workers=1)

        for range_size, label in [(4 * 1024, "4kb"), (64 * 1024, "64kb"),
                                  (256 * 1024, "256kb"), (1024 * 1024, "1mb")]:
            offsets = [(i * range_size) % (32 * 1024 * 1024 - range_size)
                       for i in range(100)]

            def range_get(client: HttpClient, offset: int, nbytes: int = range_size) -> Response:
                return self.call(client, "GET", f"/files/{self.large_file_id}/download",
                                 headers={"Range": f"bytes={offset}-{offset + nbytes - 1}"})

            self.measure(f"range_{label}", range_get, offsets, workers=1)

    def scenario_pagination(self) -> None:
        def tree(client: HttpClient, cursor: int) -> tuple[int, int]:
            response = self.call(client, "GET",
                                 f"/tree?file_limit=100&after_id={cursor}")
            return response.status, len(response.body)

        sorted_ids = sorted(self.small_file_ids)
        for offset in (0, 100, 250):
            if offset < len(sorted_ids):
                cursor = sorted_ids[offset - 1] if offset else 0
                self.measure(f"tree_cursor_after_{offset}_files", tree, [cursor] * 100, workers=1)

        def tree_small_page(client: HttpClient, _: int) -> tuple[int, int]:
            response = self.call(client, "GET", "/tree?file_limit=10&after_id=0")
            return response.status, len(response.body)

        self.measure("tree_limit_10", tree_small_page, [0] * 100, workers=1)

    def scenario_options(self) -> None:
        origin = self.args.cors_origin
        headers = {
            "Origin": origin,
            "Access-Control-Request-Method": "POST",
            "Access-Control-Request-Headers": "authorization,content-type",
        }

        def preflight(client: HttpClient, _: int) -> tuple[int, int]:
            response = client.request("OPTIONS", self.path("/files"), headers=headers,
                                      auth="none")
            return response.status, len(response.body)

        self.measure("options_preflight", preflight, [0] * 200, workers=1,
                     ok_status=lambda status: status == 204)

    def scenario_negative(self) -> None:
        def wrong_password(client: HttpClient, _: int) -> tuple[int, int]:
            response = self.json_call(client, "POST", "/login",
                                      {"username": self.username,
                                       "password": "Senha-Errada-123!"},
                                      ip=self.next_ip())
            return response.status, 0

        self.measure("auth_wrong_password", wrong_password, [0] * 10, workers=1,
                     ok_status=lambda status: status == 401)

        def not_found(client: HttpClient, _: int) -> tuple[int, int]:
            response = self.call(client, "GET", "/files/999999999/download")
            return response.status, len(response.body)

        self.measure("error_404_download", not_found, [0] * 50, workers=1,
                     ok_status=lambda status: status == 404)

        def method_not_allowed(client: HttpClient, _: int) -> tuple[int, int]:
            response = client.request("POST", self.path("/health"), body=b"",
                                      auth="none")
            return response.status, 0

        self.measure("error_405_method", method_not_allowed, [0] * 20, workers=1,
                     ok_status=lambda status: status == 405)

        def range_not_satisfiable(client: HttpClient, _: int) -> tuple[int, int]:
            response = self.call(client, "GET", f"/files/{self.large_file_id}/download",
                                 headers={"Range": "bytes=999999999-"})
            return response.status, 0

        self.measure("error_416_range", range_not_satisfiable, [0] * 20, workers=1,
                     ok_status=lambda status: status == 416)

        def oauth_failure(client: HttpClient, _: int) -> tuple[int, int]:
            response = self.json_call(client, "POST", "/api/auth/google",
                                      {"id_token": "invalido", "nonce": "n"}, ip=self.next_ip())
            return response.status, 0

        self.measure("error_google_token", oauth_failure, [0] * 10, workers=1,
                     ok_status=lambda status: status in (400, 401))

    def scenario_resume(self) -> None:
        def resume(client: HttpClient, _: int) -> tuple[int, int]:
            file_id = self.init_file(client, 32 * 1024 * 1024, 8, ip=self.next_ip())
            for index in range(4):
                self.upload_chunk(client, file_id, index, self.payload_4mb,
                                  ip=self.next_ip())
            recon = self.call(client, "GET", f"/files/{file_id}/uploaded-chunks")
            if recon.status != 200:
                return recon.status, len(recon.body)
            pending = self.call(client, "GET", "/pending-uploads?limit=200&offset=0")
            if pending.status != 200:
                return pending.status, len(pending.body)
            last = pending
            for index in range(4, 8):
                last = self.upload_chunk(client, file_id, index, self.payload_4mb,
                                         ip=self.next_ip())
            return last.status, 32 * 1024 * 1024

        self.measure("upload_resume_32mb", resume, [0] * 3, workers=1)

    def scenario_stress(self) -> None:
        duration = self.args.stress_seconds
        if self.args.quick:
            duration = min(duration, 5.0)

        self.measure("storm_download_4mb", lambda client, _: self.call(
            client, "GET", f"/files/{self.medium_file_id}/download"),
            [0] * 128, workers=32)
        offsets = [(i * 65536) % (32 * 1024 * 1024) for i in range(320)]
        self.measure("storm_range_64kb", lambda client, offset: self.call(
            client, "GET", f"/files/{self.large_file_id}/download",
            headers={"Range": f"bytes={offset}-{offset + 65535}"}),
            offsets, workers=64)
        def storm_upload(client: HttpClient, _: int) -> tuple[int, int]:
            file_id = self.init_file(client, 4 * 1024 * 1024, 1, ip=self.next_ip())
            response = self.upload_chunk(client, file_id, 0, self.payload_4mb,
                                         ip=self.next_ip())
            return response.status, 4 * 1024 * 1024

        self.measure("storm_upload_4mb", storm_upload, [0] * 32, workers=16)

        def cold_health(client: HttpClient, _: int) -> Response:
            return client.request("GET", self.path("/health"), headers=self.headers(), fresh=True)

        self.measure("spike_cold_256", cold_health, [0] * 256, workers=64)

        for concurrency in (16, 32, 64):
            self.scenario_mixed(duration, concurrency=concurrency,
                                name=f"stress_mixed_c{concurrency}")

    def scenario_auth(self) -> None:
        count = self.args.auth_samples

        # No modo público não é possível forjar IP: o registro é limitado a
        # 3 contas/IP/24h e o login a 5/min. Medimos só as rotas autenticadas.
        if self.mode == "public":
            def authenticated_get(client: HttpClient, _: int) -> tuple[int, int]:
                response = self.call(client, "GET", "/users/me/quota")
                return response.status, len(response.body)

            self.measure("auth_authenticated_get", authenticated_get,
                         list(range(100)), workers=1)
            self.measure("auth_authenticated_concurrent", authenticated_get,
                         list(range(100)), workers=8)
            return

        def register(client: HttpClient, index: int) -> tuple[int, int]:
            username = f"benchr_{int(time.time())}_{index}_{random.randrange(100000)}"
            response = self.json_call(client, "POST", "/register",
                                      {"username": username,
                                       "email": f"{username}@example.com",
                                       "password": self.password},
                                      ip=self.next_ip())
            return response.status, 0

        self.measure("auth_register", register, list(range(count)), workers=1)

        def login(client: HttpClient, index: int) -> tuple[int, int]:
            response = self.json_call(client, "POST", "/login",
                                      {"username": self.username,
                                       "password": self.password},
                                      ip=self.next_ip())
            return response.status, len(response.body)

        self.measure("auth_login", login, list(range(count)), workers=1)

        # Cada login cria uma sessão e o servidor mantém no máximo 10 por
        # usuário. Renovamos o token da suíte para as etapas seguintes.
        self.login(self.next_ip())

        def refresh(client: HttpClient, _: int) -> tuple[int, int]:
            headers = {"Cookie": self.refresh_cookie} if self.refresh_cookie else {}
            response = client.request("GET", self.path("/api/auth/refresh"),
                                      headers=headers, auth="none")
            return response.status, len(response.body)

        if self.refresh_cookie:
            self.measure("auth_refresh", refresh, list(range(count)), workers=1)

        def authenticated_get(client: HttpClient, _: int) -> tuple[int, int]:
            response = self.call(client, "GET", "/users/me/quota")
            return response.status, len(response.body)

        self.measure("auth_authenticated_get", authenticated_get,
                     list(range(200)), workers=1)
        self.measure("auth_authenticated_concurrent", authenticated_get,
                     list(range(200)), workers=8)

    def scenario_folders(self) -> None:
        def create(client: HttpClient, _: int) -> tuple[int, int]:
            response = self.json_call(client, "POST", "/folders",
                                      {"encrypted_name": self.encrypted_name(),
                                       "name_hash": self.name_hash("folder")},
                                      ip=self.next_ip())
            return response.status, len(response.body)

        self.measure("folders_create", create, list(range(50)), workers=1)

        def batch_create(client: HttpClient, _: int) -> tuple[int, int]:
            folders = [{
                "client_ref": f"f-{i}-{uuid.uuid4().hex[:8]}",
                "parent_client_ref": None,
                "encrypted_name": self.encrypted_name(),
                "name_hash": self.name_hash("batch-folder"),
            } for i in range(50)]
            response = self.json_call(client, "POST", "/folders/batch-create",
                                      {"root_parent_id": None, "folders": folders},
                                      ip=self.next_ip())
            return response.status, len(response.body)

        self.measure("folders_batch_create_50", batch_create, list(range(4)), workers=1)

        def tree(client: HttpClient, cursor: int) -> tuple[int, int]:
            response = self.call(client, "GET",
                                 f"/tree?file_limit=100&after_id={cursor}")
            return response.status, len(response.body)

        self.measure("tree_page_0", tree, [0] * 100, workers=1)
        if len(self.small_file_ids) > 200:
            self.measure("tree_page_deep", tree, [sorted(self.small_file_ids)[199]] * 100, workers=1)
        self.measure("tree_concurrent", tree, [0] * 100, workers=8)

    def scenario_upload(self) -> None:
        def one_chunk(client: HttpClient, _: int) -> tuple[int, int]:
            file_id = self.init_file(client, 1024, 1, ip=self.next_ip())
            response = self.upload_chunk(client, file_id, 0, self.payload_1kb,
                                         ip=self.next_ip())
            return response.status, 1024

        self.measure("upload_1kb", one_chunk, list(range(50)), workers=1)

        def single_4mb(client: HttpClient, _: int) -> tuple[int, int]:
            file_id = self.init_file(client, 4 * 1024 * 1024, 1, ip=self.next_ip())
            response = self.upload_chunk(client, file_id, 0, self.payload_4mb,
                                         ip=self.next_ip())
            return response.status, len(self.payload_4mb)

        self.measure("upload_4mb", single_4mb, list(range(10)), workers=1)
        self.measure("upload_4mb_concurrent", single_4mb, list(range(16)), workers=8)

        def multi(client: HttpClient, _: int) -> tuple[int, int]:
            file_id = self.init_file(client, 32 * 1024 * 1024, 8, ip=self.next_ip())
            for index in range(8):
                response = self.upload_chunk(client, file_id, index,
                                             self.payload_4mb, ip=self.next_ip())
                if response.status not in (200, 201):
                    return response.status, 0
            return 200, 32 * 1024 * 1024

        self.measure("upload_32mb_8chunks", multi, list(range(3)), workers=1)

        def batch(client: HttpClient, _: int) -> tuple[int, int]:
            files = [{
                "client_ref": f"ref-{i}-{uuid.uuid4().hex[:8]}",
                "folder_id": self.folder_id,
                "encrypted_name": self.encrypted_name(),
                "name_hash": self.name_hash("batch"),
                "encrypted_fdk": base64.b64encode(os.urandom(48)).decode(),
                "size_bytes": 1024,
                "total_chunks": 1,
                "storage_provider": "local",
            } for i in range(100)]
            response = self.json_call(client, "POST", "/files/batch-init",
                                      {"files": files}, ip=self.next_ip())
            return response.status, len(response.body)

        self.measure("batch_init_100", batch, list(range(6)), workers=1)

    def scenario_download(self) -> None:
        def full(client: HttpClient, _: int) -> tuple[int, int]:
            response = self.call(client, "GET",
                                 f"/files/{self.medium_file_id}/download")
            return response.status, len(response.body)

        self.measure("download_4mb", full, list(range(20)), workers=1)
        self.measure("download_4mb_concurrent", full, list(range(20)), workers=8)

        def range_64kb(client: HttpClient, offset: int) -> tuple[int, int]:
            end = offset + 65535
            response = self.call(client, "GET",
                                 f"/files/{self.large_file_id}/download",
                                 headers={"Range": f"bytes={offset}-{end}"})
            return response.status, len(response.body)

        offsets = [(i * 65536) % (32 * 1024 * 1024) for i in range(200)]
        self.measure("download_range_64kb", range_64kb, offsets, workers=1)
        self.measure("download_range_concurrent", range_64kb, offsets, workers=8)

        def invalid_full(client: HttpClient, _: int) -> tuple[int, int]:
            response = self.call(client, "GET",
                                 f"/files/{self.large_file_id}/download")
            return response.status, 0

        self.measure("download_32mb_sem_range", invalid_full, [0] * 10, workers=1,
                     ok_status=lambda status: status == 400)

    def scenario_share(self) -> None:
        def create(client: HttpClient, file_id: int) -> tuple[int, int]:
            response = self.json_call(client, "POST", f"/files/{file_id}/share",
                                      {"encrypted_name_fdk": base64.b64encode(os.urandom(48)).decode(),
                                       "create_only": True},
                                      ip=self.next_ip())
            if response.status == 200:
                self.share_uuid = json.loads(response.body)["share_uuid"]
            return response.status, len(response.body)

        self.measure("share_create", create, self.small_file_ids[:5], workers=1)
        if not self.share_uuid:
            print("  [aviso] não foi possível criar share")
            return

        def metadata(client: HttpClient, _: int) -> tuple[int, int]:
            response = client.request("GET", self.path(f"/share/{self.share_uuid}"),
                                      headers=self.headers(), auth="none")
            return response.status, len(response.body)

        self.measure("share_metadata", metadata, list(range(10 if self.args.quick else 100)), workers=1)

        def download(client: HttpClient, _: int) -> tuple[int, int]:
            response = client.request("GET", self.path(f"/share/{self.share_uuid}/download"),
                                      headers=self.headers(), auth="none")
            return response.status, len(response.body)

        self.measure("share_download_1kb", download, list(range(10 if self.args.quick else 50)), workers=1)

    def scenario_trash(self) -> None:
        ids = self.small_file_ids[-40:]

        def batch_delete(client: HttpClient, chunk_index: int) -> tuple[int, int]:
            chunk = ids[chunk_index * 20:(chunk_index + 1) * 20]
            response = client.request("DELETE", self.path("/files/batch-delete"),
                                      body=json.dumps({"file_ids": chunk}).encode(),
                                      headers={"Content-Type": "application/json",
                                               **self.headers(self.next_ip())},
                                      auth="bearer")
            return response.status, len(response.body)

        self.measure("trash_batch_delete_20", batch_delete, [0, 1], workers=1)

        def list_trash(client: HttpClient, _: int) -> tuple[int, int]:
            response = self.call(client, "GET", "/trash")
            return response.status, len(response.body)

        self.measure("trash_list", list_trash, list(range(50)), workers=1)

        def restore(client: HttpClient, file_id: int) -> tuple[int, int]:
            response = self.call(client, "POST", f"/files/{file_id}/restore", body=b"")
            return response.status, len(response.body)

        self.measure("trash_restore", restore, ids[:10], workers=1)

    def scenario_misc(self) -> None:
        def quota(client: HttpClient, _: int) -> tuple[int, int]:
            response = self.call(client, "GET", "/users/me/quota")
            return response.status, len(response.body)

        self.measure("users_quota", quota, list(range(100)), workers=1)

        def profile_update(client: HttpClient, index: int) -> tuple[int, int]:
            response = self.json_call(client, "PUT", "/users/me/profile",
                                      {"full_name": f"Bench User {index}",
                                       "avatar_url": "https://example.com/a.png"},
                                      ip=self.next_ip())
            return response.status, len(response.body)

        self.measure("users_profile_update", profile_update, list(range(30)), workers=1)

        def pending(client: HttpClient, _: int) -> tuple[int, int]:
            response = self.call(client, "GET", "/pending-uploads?limit=200&offset=0")
            return response.status, len(response.body)

        self.measure("pending_uploads", pending, list(range(50)), workers=1)

        def pending_page(client: HttpClient, _: int) -> tuple[int, int]:
            response = self.call(client, "GET", "/pending-uploads?limit=100")
            return response.status, len(response.body)

        self.measure("pending_uploads_limit_100", pending_page,
                     list(range(50)), workers=1)

        def folder_contents(client: HttpClient, _: int) -> tuple[int, int]:
            response = self.call(client, "GET", f"/folders/{self.folder_id}/contents")
            return response.status, len(response.body)

        self.measure("folders_contents_50", folder_contents, list(range(100)), workers=1)

        def folder_contents_page(client: HttpClient, _: int) -> tuple[int, int]:
            response = self.call(client, "GET",
                                 f"/folders/{self.folder_id}/contents?file_limit=10")
            return response.status, len(response.body)

        self.measure("folders_contents_limit_10", folder_contents_page,
                     list(range(100)), workers=1)

        def pin(client: HttpClient, _: int) -> tuple[int, int]:
            response = self.call(client, "PUT", f"/folders/{self.folder_id}/pin")
            return response.status, 0

        def unpin(client: HttpClient, _: int) -> tuple[int, int]:
            response = self.call(client, "DELETE", f"/folders/{self.folder_id}/pin")
            return response.status, 0

        self.measure("folders_pin", pin, [0] * 20, workers=1)

        def pinned_list(client: HttpClient, _: int) -> tuple[int, int]:
            response = self.call(client, "GET", "/folders/pinned")
            return response.status, len(response.body)

        self.measure("folders_pinned_list", pinned_list, list(range(50)), workers=1)
        self.measure("folders_unpin", unpin, [0] * 20, workers=1)

        if self.small_file_ids:
            file_id = self.small_file_ids[0]

            def rename(client: HttpClient, index: int) -> tuple[int, int]:
                response = self.json_call(client, "PUT", f"/files/{file_id}",
                                          {"encrypted_name": self.encrypted_name(),
                                           "name_hash": self.name_hash("rename")},
                                          ip=self.next_ip())
                return response.status, len(response.body)

            self.measure("files_rename", rename, list(range(30)), workers=1)

        def list_shares(client: HttpClient, _: int) -> tuple[int, int]:
            response = self.call(client, "GET",
                                 f"/files/{self.small_file_ids[0]}/shares")
            return response.status, len(response.body)

        self.measure("shares_list", list_shares, list(range(50)), workers=1)

        if self.share_uuid:
            def revoke(client: HttpClient, _: int) -> tuple[int, int]:
                response = self.call(client, "DELETE", f"/shares/{self.share_uuid}")
                return response.status, len(response.body)

            self.measure("shares_revoke", revoke, [0], workers=1)

    def scenario_storage(self) -> None:
        def targets(client: HttpClient, _: int) -> tuple[int, int]:
            response = self.call(client, "GET", "/api/storage/targets")
            return response.status, len(response.body)

        self.measure("storage_targets", targets, list(range(50)), workers=1)

        def google_accounts(client: HttpClient, _: int) -> tuple[int, int]:
            response = self.call(client, "GET", "/api/storage/google/accounts")
            return response.status, len(response.body)

        self.measure("storage_google_accounts", google_accounts, list(range(50)), workers=1)

        def storage_tree(client: HttpClient, _: int) -> tuple[int, int]:
            response = self.call(client, "GET",
                                 "/api/storage/tree?provider=local&file_limit=100")
            return response.status, len(response.body)

        self.measure("storage_tree_local", storage_tree, list(range(100)), workers=1)

        def active_moves(client: HttpClient, _: int) -> tuple[int, int]:
            response = self.call(client, "GET", "/storage-moves/active")
            return response.status, len(response.body)

        self.measure("storage_moves_active", active_moves, list(range(50)), workers=1)

    def scenario_scaling(self) -> None:
        def tree(client: HttpClient, _: int) -> tuple[int, int]:
            response = self.call(client, "GET", "/tree?file_limit=100&after_id=0")
            return response.status, len(response.body)

        def authenticated(client: HttpClient, _: int) -> tuple[int, int]:
            response = self.call(client, "GET", "/users/me/quota")
            return response.status, len(response.body)

        def range_64kb(client: HttpClient, offset: int) -> tuple[int, int]:
            end = offset + 65535
            response = self.call(client, "GET",
                                 f"/files/{self.large_file_id}/download",
                                 headers={"Range": f"bytes={offset}-{end}"})
            return response.status, len(response.body)

        offsets = [(i * 65536) % (32 * 1024 * 1024) for i in range(300)]
        for concurrency in (1, 4, 8, 16, 32):
            self.measure(f"scale_tree_c{concurrency}", tree, [0] * 300,
                         workers=concurrency)
        for concurrency in (1, 4, 8, 16, 32):
            self.measure(f"scale_auth_c{concurrency}", authenticated, [0] * 300,
                         workers=concurrency)
        for concurrency in (1, 4, 8, 16):
            self.measure(f"scale_range_c{concurrency}", range_64kb, offsets,
                         workers=concurrency)

    def scenario_errors(self) -> None:
        def bad_token(client: HttpClient, _: int) -> tuple[int, int]:
            old = client.auth_token
            client.auth_token = "invalido"
            response = self.call(client, "GET", "/users/me/quota")
            client.auth_token = old
            return response.status, 0

        self.measure("error_token_invalido", bad_token, [0] * 50, workers=1,
                     ok_status=lambda status: status == 401)

        def bad_json(client: HttpClient, _: int) -> tuple[int, int]:
            response = self.json_call(client, "POST", "/register", {}, ip=self.next_ip())
            return response.status, 0

        self.measure("error_registro_vazio", bad_json, [0] * 20, workers=1,
                     ok_status=lambda status: status == 400)

        def oversized_chunk(client: HttpClient, _: int) -> tuple[int, int]:
            file_id = self.init_file(client, 4 * 1024 * 1024, 1, ip=self.next_ip())
            response = self.upload_chunk(client, file_id, 0,
                                         self.payload_4mb + b"x", ip=self.next_ip())
            return response.status, 0

        self.measure("error_chunk_4mb_mais_1", oversized_chunk, [0] * 5, workers=1,
                     ok_status=lambda status: status == 400)

    def scenario_rate_limit(self) -> None:
        ip = self.next_ip()
        statuses: list[int] = []
        for _ in range(8):
            response = self.json_call(self.client(0), "POST", "/login",
                                      {"username": self.username,
                                       "password": self.password}, ip=ip)
            statuses.append(response.status)
        ok = sum(1 for status in statuses if status == 200)
        limited = sum(1 for status in statuses if status == 429)
        print(f"  rate_limit_auth              8 tentativas -> {statuses}")
        result = Result("rate_limit_auth", notes=f"200={ok} 429={limited}")
        for status in statuses:
            result.add(Sample(status in (200, 429), status, 0.0, 0))
        result.wall = 1.0
        self.results.append(result)

    def scenario_mixed(self, duration: float, concurrency: Optional[int] = None,
                       name: str = "mixed_workload") -> Result:
        workers = concurrency or self.args.concurrency
        deadline = time.perf_counter() + duration
        result = Result(name)
        lock = threading.Lock()
        operations = 0
        bytes_moved = 0

        def worker(index: int) -> None:
            nonlocal operations, bytes_moved
            client = self.client(index)
            random.seed(1234 + index)
            while time.perf_counter() < deadline:
                choice = random.random()
                t0 = time.perf_counter()
                try:
                    if choice < 0.40:
                        response = self.call(client, "GET",
                                             "/tree?file_limit=100&after_id=0",
                                             ip=self.next_ip())
                    elif choice < 0.60:
                        offset = random.randrange(0, 32 * 1024 * 1024, 65536)
                        response = self.call(client, "GET",
                                             f"/files/{self.large_file_id}/download",
                                             headers={"Range": f"bytes={offset}-{offset + 65535}"},
                                             ip=self.next_ip())
                    elif choice < 0.75:
                        response = self.call(client, "GET", "/users/me/quota",
                                             ip=self.next_ip())
                    elif choice < 0.90:
                        file_id = self.init_file(client, 1024, 1, ip=self.next_ip())
                        response = self.upload_chunk(client, file_id, 0,
                                                     self.payload_1kb, ip=self.next_ip())
                    else:
                        response = self.call(client, "GET", "/trash",
                                             ip=self.next_ip())
                    with lock:
                        operations += 1
                        bytes_moved += len(response.body)
                        result.add(Sample(200 <= response.status < 300,
                                          response.status,
                                          time.perf_counter() - t0,
                                          len(response.body),
                                          response.ttfb,
                                          response.connect))
                except Exception:
                    with lock:
                        result.add(Sample(False, 0, time.perf_counter() - t0, 0))

        threads = [threading.Thread(target=worker, args=(i,), daemon=True)
                   for i in range(workers)]
        started = time.perf_counter()
        for thread in threads:
            thread.start()
        for thread in threads:
            thread.join()
        result.wall = time.perf_counter() - started
        self.results.append(result)
        summary = result.summary()
        print(f"  {name:<32} {summary['requests']} ops, "
              f"{summary['rps']:.1f} req/s, p95={summary['p95_ms']:.1f}ms, "
              f"ttfb50={summary['ttfb_p50_ms']:.1f}ms, "
              f"erro={summary['error_rate']:.2f}%")
        return result

    # -- relatório -------------------------------------------------------
    def report(self) -> dict:
        environment = {
            "timestamp": datetime.now(timezone.utc).isoformat(),
            "mode": self.mode,
            "base": self.args.public_base or self.args.base,
            "host": platform.node(),
            "platform": platform.platform(),
            "python": platform.python_version(),
            "cpu_count": os.cpu_count(),
            "concurrency": self.args.concurrency,
            "username": self.username,
            "folder_id": self.folder_id,
        }
        return {"environment": environment,
                "results": [result.summary() for result in self.results]}


def markdown(report: dict) -> str:
    lines = [
        "# Nanika — benchmark HTTP",
        "",
        f"- Data: `{report['environment']['timestamp']}`",
        f"- Modo: `{report['environment']['mode']}` — `{report['environment']['base']}`",
        f"- Concorrência: {report['environment']['concurrency']}",
        "",
        "| Cenário | N | Erros | p50 | p95 | p99 | TTFB p50 | TTFB p95 | conexão p50 | req/s | MB/s |",
        "|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|",
    ]
    for item in report["results"]:
        ttfb50 = f"{item['ttfb_p50_ms']:.1f} ms" if item.get("ttfb_p50_ms") else "—"
        ttfb95 = f"{item['ttfb_p95_ms']:.1f} ms" if item.get("ttfb_p95_ms") else "—"
        conn50 = f"{item['connect_p50_ms']:.1f} ms" if item.get("connect_p50_ms") else "—"
        lines.append(
            f"| {item['name']} | {item['requests']} | {item['error_rate']:.1f}% | "
            f"{item['p50_ms']:.1f} ms | {item['p95_ms']:.1f} ms | "
            f"{item['p99_ms']:.1f} ms | {ttfb50} | {ttfb95} | {conn50} | "
            f"{item['rps']:.1f} | {item['mbps']:.2f} |"
        )
    notes = [item for item in report["results"] if item.get("notes")]
    if notes:
        lines += ["", "## Observações", ""]
        for item in notes:
            lines.append(f"- **{item['name']}**: {item['notes']}")
    return "\n".join(lines) + "\n"


def main() -> int:
    parser = argparse.ArgumentParser(description="Benchmark HTTP do Nanika")
    parser.add_argument("--base", default="http://127.0.0.1:8180",
                        help="API direta (modo local)")
    parser.add_argument("--public-base", default=None,
                        help="ex.: https://dev.example.com (usa gate Basic+cookie)")
    parser.add_argument("--basic", default=None, help="usuário:senha do Basic Auth")
    parser.add_argument("--username", default=None,
                        help="reutiliza uma conta existente em vez de registrar outra")
    parser.add_argument("--password", default=None,
                        help="senha da conta informada em --username")
    parser.add_argument("--concurrency", type=int, default=8)
    parser.add_argument("--small-files", type=int, default=200)
    parser.add_argument("--auth-samples", type=int, default=10)
    parser.add_argument("--soak-seconds", type=float, default=20.0)
    parser.add_argument("--stress-seconds", type=float, default=20.0,
                        help="duração de cada fase do stress progressivo")
    parser.add_argument("--cors-origin", default="http://127.0.0.1:5173",
                        help="Origin usado no cenário de preflight CORS")
    parser.add_argument("--timeout", type=float, default=180.0)
    parser.add_argument("--insecure", action="store_true")
    parser.add_argument("--no-spoof-ip", dest="spoof_ip", action="store_false",
                        default=True)
    parser.add_argument("--quick", action="store_true",
                        help="reduz volumes para uma execução rápida")
    parser.add_argument("--only", default="all",
                        help="lista separada por vírgula: health,ttfb,payload,pagination,"
                             "options,negative,resume,auth,folders,upload,download,share,"
                             "trash,misc,storage,scale,errors,rate,mixed,stress")
    parser.add_argument("--json-out", default=None)
    parser.add_argument("--markdown-out", default=None)
    args = parser.parse_args()

    if args.quick:
        args.small_files = min(args.small_files, 50)
        args.auth_samples = min(args.auth_samples, 4)
        args.soak_seconds = min(args.soak_seconds, 8.0)
    if args.concurrency < 1:
        parser.error("--concurrency deve ser >= 1")

    bench = Bench(args)
    print(f"[bench] modo={bench.mode} base={args.public_base or args.base}")
    bench.bootstrap()
    bench.scenario_health()
    bench.seed()

    selected = {item.strip() for item in args.only.split(",") if item.strip()}
    run_all = "all" in selected

    def enabled(name: str) -> bool:
        return run_all or name in selected

    if enabled("ttfb"):
        bench.scenario_first_byte()
    if enabled("payload"):
        bench.scenario_payload_sweep()
    if enabled("pagination"):
        bench.scenario_pagination()
    if enabled("options"):
        bench.scenario_options()
    if enabled("negative"):
        bench.scenario_negative()
    if enabled("resume"):
        bench.scenario_resume()
    if enabled("auth"):
        bench.scenario_auth()
    if enabled("folders"):
        bench.scenario_folders()
    if enabled("upload"):
        bench.scenario_upload()
    if enabled("download"):
        bench.scenario_download()
    if enabled("share"):
        bench.scenario_share()
    if enabled("trash"):
        bench.scenario_trash()
    if enabled("misc"):
        bench.scenario_misc()
    if enabled("storage"):
        bench.scenario_storage()
    if enabled("scale"):
        if bench.mode == "direct":
            bench.scenario_scaling()
        else:
            print("  [skip] scaling: limite global de 5000 req/min por IP no modo público")
    if enabled("errors"):
        if bench.mode == "direct":
            bench.scenario_errors()
        else:
            print("  [skip] errors: cenários negativos já cobertos no modo direto")
    if enabled("rate"):
        if bench.mode == "direct":
            bench.scenario_rate_limit()
        else:
            print("  [skip] rate_limit_auth: IP real compartilhado no modo público")
    if enabled("mixed"):
        if bench.mode == "direct":
            bench.scenario_mixed(args.soak_seconds)
        else:
            print("  [skip] mixed_workload: limite global de 5000 req/min por IP no modo público")
    if enabled("stress"):
        if bench.mode == "direct":
            bench.scenario_stress()
        else:
            print("  [skip] stress: limite global de 5000 req/min por IP no modo público")

    report = bench.report()
    text = markdown(report)
    print("\n" + text)

    timestamp = datetime.now().strftime("%Y%m%d-%H%M%S")
    base_dir = os.path.join(os.path.dirname(os.path.abspath(__file__)), "results")
    os.makedirs(base_dir, exist_ok=True)
    json_path = args.json_out or os.path.join(base_dir, f"http_{bench.mode}_{timestamp}.json")
    md_path = args.markdown_out or os.path.join(base_dir, f"http_{bench.mode}_{timestamp}.md")
    with open(json_path, "w", encoding="utf-8") as handle:
        json.dump(report, handle, indent=2, ensure_ascii=False)
    with open(md_path, "w", encoding="utf-8") as handle:
        handle.write(text)
    print(f"[bench] JSON: {json_path}")
    print(f"[bench] Markdown: {md_path}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
