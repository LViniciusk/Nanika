#!/usr/bin/env bash
# Mede o build de produção do frontend Vue + Vite + TypeScript dentro do container Node.
#
# Reporta tempo de build (`vue-tsc --noEmit` + `vite build`), tamanho total dos
# artefatos, pacotes inicial vs lazy e maiores bundles (bruto e gzip). Não interfere
# no `vite` do ambiente dev porque usa um diretório de saída e cache Vite separados.
#
# Uso:
#   tools/performance/frontend_bench.sh [--runs 2] [--cold]
#
# --cold limpa o cache do Vite antes da primeira execução (build frio).

set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
FRONTEND_DIR="$ROOT_DIR/frontend"
RESULTS_DIR="$ROOT_DIR/tools/performance/results"
TIMESTAMP="$(date +%Y%m%d-%H%M%S)"
OUT_DIR="/tmp/nanika-frontend-dist"
CACHE_DIR="/tmp/nanika-vite-bench-cache"
IMAGE="${NANIKA_NODE_IMAGE:-node:22-alpine}"
RUNS=2
COLD=0

while [[ $# -gt 0 ]]; do
    case "$1" in
        --runs) RUNS="${2:?--runs exige um número}"; shift 2 ;;
        --cold) COLD=1; shift ;;
        -h|--help)
            sed -n '2,12p' "$0" | sed 's/^# \{0,1\}//'
            exit 0
            ;;
        *) echo "opção desconhecida: $1" >&2; exit 2 ;;
    esac
done

if ! command -v docker >/dev/null 2>&1; then
    echo "docker não encontrado" >&2
    exit 1
fi

NODE_MODULES_VOLUME="$(docker volume ls --format '{{.Name}}' \
    | grep -E 'frontend_node_modules$' | head -1 || true)"
if [[ -z "$NODE_MODULES_VOLUME" ]]; then
    echo "volume de node_modules não encontrado; rode o stack dev antes" >&2
    exit 1
fi

mkdir -p "$RESULTS_DIR" "$OUT_DIR" "$CACHE_DIR"
if [[ "$COLD" -eq 1 ]]; then
    echo "[frontend] limpando cache Vite (build frio)..."
    rm -rf "${CACHE_DIR:?}"/*
fi

echo "[frontend] stack=Vue3+Vite node_modules=$NODE_MODULES_VOLUME runs=$RUNS cold=$COLD"
TIMES_FILE="$(mktemp /tmp/nanika-frontend-times.XXXXXX)"
BUILD_LOG="$(mktemp /tmp/nanika-frontend-build.XXXXXX)"
trap 'rm -f "$TIMES_FILE" "$BUILD_LOG"' EXIT

clean_output() {
    docker run --rm -v "$OUT_DIR:/out" alpine sh -c 'rm -rf /out/*'
}

for run in $(seq 1 "$RUNS"); do
    clean_output
    echo "[frontend] execução $run/$RUNS (vue-tsc + vite build)..."
    docker run --rm \
        -v "$FRONTEND_DIR:/app" \
        -v "$NODE_MODULES_VOLUME:/app/node_modules" \
        -v "$CACHE_DIR:/tmp/vite-cache" \
        -v "$OUT_DIR:/tmp/dist-bench" \
        -w /app \
        -e CI=true \
        -e VITE_CACHE_DIR=/tmp/vite-cache \
        "$IMAGE" \
        node -e '
const { spawnSync } = require("child_process");
const started = process.hrtime.bigint();
const tc = spawnSync("npx", ["vue-tsc", "--noEmit"], { stdio: "inherit" });
const afterTc = process.hrtime.bigint();
if (tc.status !== 0) process.exit(tc.status === null ? 1 : tc.status);
const vb = spawnSync("npx", ["vite", "build", "--outDir", "/tmp/dist-bench", "--emptyOutDir"], { stdio: "inherit" });
const finished = process.hrtime.bigint();
const tcSeconds = Number(afterTc - started) / 1e9;
const viteSeconds = Number(finished - afterTc) / 1e9;
const totalSeconds = Number(finished - started) / 1e9;
console.log(`NANIKA_TSC_SECONDS=${tcSeconds.toFixed(3)}`);
console.log(`NANIKA_VITE_SECONDS=${viteSeconds.toFixed(3)}`);
console.log(`NANIKA_BUILD_SECONDS=${totalSeconds.toFixed(3)}`);
process.exit(vb.status === null ? 1 : vb.status);
' 2>&1 | tee "$BUILD_LOG"
    seconds="$(sed -n 's/.*NANIKA_BUILD_SECONDS=//p' "$BUILD_LOG" | tail -1)"
    tsc_sec="$(sed -n 's/.*NANIKA_TSC_SECONDS=//p' "$BUILD_LOG" | tail -1)"
    vite_sec="$(sed -n 's/.*NANIKA_VITE_SECONDS=//p' "$BUILD_LOG" | tail -1)"
    if [[ -z "$seconds" ]]; then
        echo "[frontend] não foi possível medir o tempo do build" >&2
        exit 1
    fi
    echo "$seconds,$tsc_sec,$vite_sec" >> "$TIMES_FILE"
    echo "[frontend] execução $run: total=${seconds}s (vue-tsc=${tsc_sec}s, vite=${vite_sec}s)"
done

python3 - "$OUT_DIR" "$RESULTS_DIR" "$TIMESTAMP" "$RUNS" "$TIMES_FILE" <<'PY'
import gzip
import json
import os
import re
import sys

out_dir, results_dir, timestamp, runs = sys.argv[1], sys.argv[2], sys.argv[3], int(sys.argv[4])
times_file = sys.argv[5]
build_seconds, tsc_seconds, vite_seconds = [], [], []
with open(times_file, encoding="utf-8") as handle:
    for line in handle:
        parts = [p.strip() for p in line.strip().split(",") if p.strip()]
        if len(parts) == 3:
            build_seconds.append(float(parts[0]))
            tsc_seconds.append(float(parts[1]))
            vite_seconds.append(float(parts[2]))

index_path = os.path.join(out_dir, "index.html")
initial_refs = set()
if os.path.isfile(index_path):
    with open(index_path, encoding="utf-8", errors="replace") as handle:
        html = handle.read()
    for ref in re.findall(r'(?:src|href)="([^"]+)"', html):
        if ref.startswith(("http://", "https://", "data:", "#")):
            continue
        clean = ref.lstrip("/")
        if clean and clean != ".":
            initial_refs.add(clean)

files = []
for root, _, names in os.walk(out_dir):
    for name in names:
        path = os.path.join(root, name)
        relative = os.path.relpath(path, out_dir)
        raw = os.path.getsize(path)
        with open(path, "rb") as handle:
            data = handle.read()
        files.append({
            "path": relative,
            "bytes": raw,
            "gzip_bytes": len(gzip.compress(data, 9)),
            "initial": relative in initial_refs,
        })

files.sort(key=lambda item: item["bytes"], reverse=True)
total = sum(item["bytes"] for item in files)
total_gzip = sum(item["gzip_bytes"] for item in files)
initial = [item for item in files if item["initial"]]
initial_bytes = sum(item["bytes"] for item in initial)
initial_gzip = sum(item["gzip_bytes"] for item in initial)
lazy_bytes = total - initial_bytes

report = {
    "environment": {
        "timestamp": timestamp,
        "bundler": "vue-tsc + vite",
        "runs": runs,
        "output_dir": out_dir,
        "image": os.environ.get("NANIKA_NODE_IMAGE", "node:22-alpine"),
        "build_seconds": build_seconds,
        "vue_tsc_seconds": tsc_seconds,
        "vite_build_seconds": vite_seconds,
        "build_seconds_mean": round(sum(build_seconds) / len(build_seconds), 3) if build_seconds else 0.0,
    },
    "totals": {
        "files": len(files),
        "bytes": total,
        "mib": round(total / (1024 * 1024), 4),
        "gzip_bytes": total_gzip,
        "gzip_mib": round(total_gzip / (1024 * 1024), 4),
        "initial_bytes": initial_bytes,
        "initial_mib": round(initial_bytes / (1024 * 1024), 4),
        "initial_gzip_bytes": initial_gzip,
        "initial_gzip_mib": round(initial_gzip / (1024 * 1024), 4),
        "lazy_mib": round(lazy_bytes / (1024 * 1024), 4),
        "initial_files": len(initial),
    },
    "largest": files[:20],
}
path = os.path.join(results_dir, f"frontend_{timestamp}.json")
with open(path, "w", encoding="utf-8") as handle:
    json.dump(report, handle, indent=2, ensure_ascii=False)

print("\n| Arquivo | Bruto | Gzip | Inicial |")
print("|---|---:|---:|:---:|")
for item in files[:12]:
    flag = "sim" if item["initial"] else "lazy"
    print(f"| {item['path']} | {item['bytes']/1024:.1f} KiB | {item['gzip_bytes']/1024:.1f} KiB | {flag} |")
print(f"| **total ({len(files)} arquivos)** | **{total/1024/1024:.2f} MiB** | "
      f"**{total_gzip/1024/1024:.2f} MiB** | — |")
print(f"| **inicial ({len(initial)} arquivos)** | **{initial_bytes/1024/1024:.2f} MiB** | "
      f"**{initial_gzip/1024/1024:.2f} MiB** | — |")
print(f"| **lazy** | **{lazy_bytes/1024/1024:.2f} MiB** | — | — |")
print(f"\n[frontend] JSON: {path}")
PY

echo "[frontend] artefatos em $OUT_DIR"
