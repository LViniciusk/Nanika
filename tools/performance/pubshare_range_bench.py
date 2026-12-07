#!/usr/bin/env python3
"""Measure real Pubshare Range responses over loopback without changing stored data."""
import argparse
import concurrent.futures
import hashlib
import http.client
import json
import math
import statistics
import time
from pathlib import Path

MIB = 1024 * 1024
CASES = ((64 * 1024, 1), (64 * 1024, 8), (4 * MIB, 8), (8 * MIB, 8))
DEFAULT_ADDRESS = "127.0.0.1:8180"


def fetch(address, item, start, length, timed):
    connection = http.client.HTTPConnection(address, timeout=20)
    end = start + length - 1
    before = time.perf_counter()
    try:
        connection.request("GET", f"/pubshare/items/{item}/content", headers={"Range": f"bytes={start}-{end}"})
        response = connection.getresponse()
        first = time.perf_counter()
        body = response.read()
        complete = time.perf_counter()
        if response.status != 206 or not (response.getheader("Content-Range") or "").startswith(f"bytes {start}-{end}/") or len(body) != length:
            raise RuntimeError(f"Unexpected Range response: status {response.status}, {len(body)} bytes")
        result = hashlib.sha256(body).hexdigest()
        return (result, (first - before) * 1_000, (complete - before) * 1_000) if timed else result
    finally:
        connection.close()


def stats(values):
    ordered = sorted(values)
    return {"p50": round(statistics.median(ordered), 2), "p95": round(ordered[math.ceil(.95 * len(ordered)) - 1], 2)}


def run(item, count, address=DEFAULT_ADDRESS):
    results = []
    for length, concurrency in CASES:
        offsets = [0, MIB // 2, 4 * MIB, 7 * MIB + 3147]
        expected = {start: fetch(address, item, start, length, False) for start in offsets}
        requests = [offsets[i % len(offsets)] for i in range(count)]
        with concurrent.futures.ThreadPoolExecutor(concurrency) as executor:
            responses = list(executor.map(lambda start: fetch(address, item, start, length, True), requests))
        if any(actual != expected[start] for start, (actual, _, _) in zip(requests, responses)):
            raise RuntimeError("Range bytes changed during the benchmark.")
        results.append({
            "rangeBytes": length, "concurrency": concurrency, "samples": count,
            "digests": list(expected.values()),
            "ttfbMs": stats([wait for _, wait, _ in responses]),
            "totalMs": stats([elapsed for _, _, elapsed in responses]),
        })
    return {"item": item, "results": results}


def main():
    cli = argparse.ArgumentParser(description=__doc__)
    cli.add_argument("--item", required=True, type=int)
    cli.add_argument("--address", default=DEFAULT_ADDRESS, help="Direct HTTP host:port")
    cli.add_argument("--samples", default=32, type=int)
    cli.add_argument("--out", required=True, type=Path)
    args = cli.parse_args()
    if args.item < 1 or args.samples < 8:
        cli.error("Use a valid item and at least eight samples.")
    report = run(args.item, args.samples, args.address)
    args.out.parent.mkdir(parents=True, exist_ok=True)
    with args.out.open("x") as report_file:
        json.dump(report, report_file, indent=2)
        report_file.write("\n")
    for case in report["results"]:
        print(case["rangeBytes"], case["concurrency"], case["ttfbMs"], case["totalMs"])


if __name__ == "__main__":
    main()
