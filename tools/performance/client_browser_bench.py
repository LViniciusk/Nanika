#!/usr/bin/env python3
"""Ponto 7 — Orquestrador do Benchmark de Exaustão Client-Side no Browser.

Sobe uma instância isolada e headless do Google Chrome for Testing (cacheado em
~/.cache/ms-playwright/chromium-*/chrome-linux*/chrome) com CDP habilitado, executa
o benchmark real em Chromium via Playwright (tools/performance/client_browser_bench.mjs)
contra o frontend Vue/Vite e verifica também o tempo de build de produção Vue + Vite
(frontend_bench.sh) se --with-build for informado.

Uso:
  python3 tools/performance/client_browser_bench.py
  python3 tools/performance/client_browser_bench.py --grid-files 500 --viewer-cycles 50 --with-build
"""

from __future__ import annotations

import argparse
import glob
import os
import shutil
import subprocess
import sys
import tempfile
import time
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
RESULTS = ROOT / "tools" / "performance" / "results"


def find_chromium_binary() -> str:
    env_bin = os.environ.get("NANIKA_CHROMIUM_BIN")
    if env_bin and os.path.isfile(env_bin):
        return env_bin
    candidates = sorted(
        glob.glob(
            os.path.expanduser(
                "~/.cache/ms-playwright/chromium-*/chrome-linux*/chrome"
            )
        )
    )
    if candidates:
        return candidates[-1]
    for name in ("google-chrome", "chromium", "chromium-browser"):
        found = shutil.which(name)
        if found:
            return found
    raise SystemExit(
        "Binário Chromium não encontrado em ~/.cache/ms-playwright nem no PATH."
    )


def find_node_modules_volume() -> str:
    res = subprocess.run(
        ["docker", "volume", "ls", "--format", "{{.Name}}"],
        text=True,
        capture_output=True,
        check=True,
    )
    for line in res.stdout.splitlines():
        if line.strip().endswith("frontend_node_modules"):
            return line.strip()
    raise SystemExit("Volume Docker frontend_node_modules não encontrado.")


def main() -> int:
    parser = argparse.ArgumentParser(
        description="Ponto 7: Benchmark de Exaustão Client-Side no Browser"
    )
    parser.add_argument("--frontend-url", default="http://127.0.0.1:4300")
    parser.add_argument("--cdp-port", type=int, default=19225)
    parser.add_argument("--grid-files", type=int, default=500)
    parser.add_argument("--grid-folders", type=int, default=50)
    parser.add_argument("--viewer-cycles", type=int, default=50)
    parser.add_argument("--guard-iterations", type=int, default=250)
    parser.add_argument("--stream-mib", type=int, default=16)
    parser.add_argument("--with-build", action="store_true")
    parser.add_argument("--json-out", default=None)
    args = parser.parse_args()

    RESULTS.mkdir(parents=True, exist_ok=True)
    out_json = args.json_out or str(
        RESULTS / f"p7_client_browser_{time.strftime('%Y%m%d-%H%M%S')}.json"
    )
    out_json_in_container = "/src/" + os.path.relpath(out_json, ROOT)

    chrome_bin = find_chromium_binary()
    node_modules_vol = find_node_modules_volume()
    user_data_dir = tempfile.mkdtemp(prefix="nanika_p7_chrome_")

    chrome_proc = subprocess.Popen(
        [
            chrome_bin,
            "--headless=new",
            "--no-sandbox",
            "--disable-gpu",
            "--disable-dev-shm-usage",
            f"--remote-debugging-port={args.cdp_port}",
            f"--user-data-dir={user_data_dir}",
            "about:blank",
        ],
        stdout=subprocess.DEVNULL,
        stderr=subprocess.DEVNULL,
    )

    try:
        # Aguarda o endpoint CDP responder
        import urllib.request

        cdp_ready = False
        for _ in range(40):
            try:
                with urllib.request.urlopen(
                    f"http://127.0.0.1:{args.cdp_port}/json/version", timeout=1
                ) as resp:
                    if resp.status == 200:
                        cdp_ready = True
                        break
            except Exception:
                time.sleep(0.25)
        if not cdp_ready:
            raise RuntimeError("Chromium CDP não respondeu na porta esperada.")

        docker_cmd = [
            "docker",
            "run",
            "--rm",
            "--network",
            "host",
            "-v",
            f"{ROOT}:/src",
            "-v",
            f"{node_modules_vol}:/app/node_modules:ro",
            "-e",
            "NODE_PATH=/app/node_modules",
            "-e",
            f"NANIKA_CDP_URL=http://127.0.0.1:{args.cdp_port}",
            "-e",
            f"NANIKA_FRONTEND_URL={args.frontend_url}",
            "-e",
            f"NANIKA_P7_GRID_FILES={args.grid_files}",
            "-e",
            f"NANIKA_P7_GRID_FOLDERS={args.grid_folders}",
            "-e",
            f"NANIKA_P7_VIEWER_CYCLES={args.viewer_cycles}",
            "-e",
            f"NANIKA_P7_GUARD_ITERATIONS={args.guard_iterations}",
            "-e",
            f"NANIKA_P7_STREAM_MIB={args.stream_mib}",
            "-e",
            f"NANIKA_P7_JSON_OUT={out_json_in_container}",
            "node:22-alpine",
            "node",
            "/src/tools/performance/client_browser_bench.mjs",
        ]
        res = subprocess.run(docker_cmd)
        if res.returncode != 0:
            return res.returncode

        if args.with_build:
            print("\n[build] Executando frontend_bench.sh (Vue 3 + Vite)...")
            bres = subprocess.run(
                [str(ROOT / "tools" / "performance" / "frontend_bench.sh"), "--runs", "1"]
            )
            if bres.returncode != 0:
                return bres.returncode

        return 0
    finally:
        chrome_proc.terminate()
        try:
            chrome_proc.wait(timeout=5)
        except Exception:
            chrome_proc.kill()
        shutil.rmtree(user_data_dir, ignore_errors=True)


if __name__ == "__main__":
    raise SystemExit(main())
