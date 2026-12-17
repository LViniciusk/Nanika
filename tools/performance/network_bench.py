#!/usr/bin/env python3
"""Benchmark de rede: DNS, TCP, TLS, TTFB e total por conexão nova.

Complementa o http_bench.py (que mede keep-alive) mostrando onde o tempo é
gasto antes do primeiro byte. Somente stdlib.

Uso:
  python3 tools/performance/network_bench.py https://dev.example.com/ \
      --basic usuario:senha --runs 20
  python3 tools/performance/network_bench.py http://127.0.0.1:8180/health --runs 100
"""

from __future__ import annotations

import argparse
import base64
import json
import math
import os
import socket
import ssl
import statistics
import time
import urllib.parse
from dataclasses import dataclass, field
from datetime import datetime, timezone


@dataclass
class Run:
    dns: float
    tcp: float
    tls: float
    ttfb: float
    total: float
    status: int
    nbytes: int


def percentile(values: list[float], p: float) -> float:
    if not values:
        return 0.0
    ordered = sorted(values)
    idx = min(len(ordered) - 1, max(0, math.ceil(p / 100.0 * len(ordered)) - 1))
    return ordered[idx] * 1000.0


def summarize(name: str, values: list[float]) -> str:
    if not values:
        return f"| {name} | — | — | — |"
    return (f"| {name} | {statistics.fmean(values) * 1000:.2f} ms | "
            f"{percentile(values, 50):.2f} ms | {percentile(values, 95):.2f} ms |")


def measure(url: str, runs: int, insecure: bool, basic: str | None,
            timeout: float) -> list[Run]:
    parsed = urllib.parse.urlsplit(url)
    host = parsed.hostname or "127.0.0.1"
    port = parsed.port or (443 if parsed.scheme == "https" else 80)
    path = parsed.path or "/"
    if parsed.query:
        path += "?" + parsed.query
    use_tls = parsed.scheme == "https"
    host_header = host if port in (80, 443) else f"{host}:{port}"

    auth = ""
    if basic:
        auth = "Authorization: Basic " + base64.b64encode(basic.encode()).decode() + "\r\n"

    context = ssl.create_default_context()
    if insecure:
        context.check_hostname = False
        context.verify_mode = ssl.CERT_NONE

    results: list[Run] = []
    for _ in range(runs):
        t0 = time.perf_counter()
        infos = socket.getaddrinfo(host, port, type=socket.SOCK_STREAM)
        dns = time.perf_counter() - t0

        family, socktype, proto, _, sockaddr = infos[0]
        raw = socket.socket(family, socktype, proto)
        raw.settimeout(timeout)
        t1 = time.perf_counter()
        raw.connect(sockaddr)
        tcp = time.perf_counter() - t1

        tls = 0.0
        sock = raw
        if use_tls:
            t2 = time.perf_counter()
            sock = context.wrap_socket(raw, server_hostname=host)
            tls = time.perf_counter() - t2

        request = (
            f"GET {path} HTTP/1.1\r\n"
            f"Host: {host_header}\r\n"
            f"{auth}"
            "User-Agent: nanika-network-bench/1.0\r\n"
            "Accept: */*\r\n"
            "Connection: close\r\n\r\n"
        ).encode()

        t3 = time.perf_counter()
        sock.sendall(request)
        received = b""
        while b"\r\n\r\n" not in received:
            chunk = sock.recv(4096)
            if not chunk:
                break
            received += chunk
        ttfb = time.perf_counter() - t3
        body = received.split(b"\r\n\r\n", 1)[0]
        status = 0
        first_line = body.split(b"\r\n", 1)[0].decode("latin-1", "replace")
        parts = first_line.split()
        if len(parts) >= 2 and parts[1].isdigit():
            status = int(parts[1])
        payload = received.split(b"\r\n\r\n", 1)[1] if b"\r\n\r\n" in received else b""
        while True:
            chunk = sock.recv(65536)
            if not chunk:
                break
            payload += chunk
        total = time.perf_counter() - t3
        sock.close()
        results.append(Run(dns, tcp, tls, ttfb, total, status, len(payload)))
    return results


def main() -> int:
    parser = argparse.ArgumentParser(description="Benchmark DNS/TCP/TLS/TTFB")
    parser.add_argument("url", help="URL completa (http:// ou https://)")
    parser.add_argument("--runs", type=int, default=20)
    parser.add_argument("--timeout", type=float, default=30.0)
    parser.add_argument("--basic", default=None, help="usuario:senha do Basic Auth")
    parser.add_argument("--insecure", action="store_true")
    parser.add_argument("--json-out", default=None)
    args = parser.parse_args()

    results = measure(args.url, max(1, args.runs), args.insecure, args.basic,
                      args.timeout)
    ok = [r for r in results if 200 <= r.status < 400]
    dns = [r.dns for r in ok]
    tcp = [r.tcp for r in ok]
    tls = [r.tls for r in ok if r.tls > 0]
    ttfb = [r.ttfb for r in ok]
    total = [r.total for r in ok]

    print(f"# Nanika — rede: {args.url}")
    print()
    print(f"- Execuções: {len(results)} (ok: {len(ok)})")
    print(f"- Status: {sorted({r.status for r in results})}")
    print()
    print("| Etapa | Média | p50 | p95 |")
    print("|---|---:|---:|---:|")
    print(summarize("DNS", dns))
    print(summarize("TCP connect", tcp))
    if tls:
        print(summarize("TLS handshake", tls))
    print(summarize("TTFB (após request)", ttfb))
    print(summarize("Total (headers+body)", total))

    if ok:
        print()
        print(f"- Bytes recebidos (média): {statistics.fmean(r.nbytes for r in ok):.0f}")
        first_byte = statistics.fmean(r.tcp + r.tls + r.ttfb for r in ok) * 1000
        print(f"- Primeiro byte desde o início (média): {first_byte:.2f} ms")

    report = {
        "environment": {
            "timestamp": datetime.now(timezone.utc).isoformat(),
            "url": args.url,
            "runs": len(results),
            "host": socket.gethostname(),
        },
        "summary": {
            "dns_ms": {"mean": statistics.fmean(dns) * 1000 if dns else 0,
                       "p50": percentile(dns, 50), "p95": percentile(dns, 95)},
            "tcp_ms": {"mean": statistics.fmean(tcp) * 1000 if tcp else 0,
                       "p50": percentile(tcp, 50), "p95": percentile(tcp, 95)},
            "tls_ms": {"mean": statistics.fmean(tls) * 1000 if tls else 0,
                       "p50": percentile(tls, 50), "p95": percentile(tls, 95)},
            "ttfb_ms": {"mean": statistics.fmean(ttfb) * 1000 if ttfb else 0,
                        "p50": percentile(ttfb, 50), "p95": percentile(ttfb, 95)},
            "total_ms": {"mean": statistics.fmean(total) * 1000 if total else 0,
                         "p50": percentile(total, 50), "p95": percentile(total, 95)},
            "status_counts": {str(status): sum(1 for r in results if r.status == status)
                              for status in sorted({r.status for r in results})},
        },
        "runs": [{
            "dns_ms": r.dns * 1000, "tcp_ms": r.tcp * 1000, "tls_ms": r.tls * 1000,
            "ttfb_ms": r.ttfb * 1000, "total_ms": r.total * 1000,
            "status": r.status, "bytes": r.nbytes,
        } for r in results],
    }
    path = args.json_out
    if path:
        with open(path, "w", encoding="utf-8") as handle:
            json.dump(report, handle, indent=2, ensure_ascii=False)
        print(f"\nJSON: {path}")
    return 0 if ok else 1


if __name__ == "__main__":
    raise SystemExit(main())
