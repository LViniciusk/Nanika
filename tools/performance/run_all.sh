#!/usr/bin/env bash
# Orquestra a suíte de desempenho do Nanika.
#
# Etapas:
#   1. microbenchmarks C++ (cripto, JWT, JSON, I/O de chunks)
#   2. benchmark HTTP ponta a ponta + rede (DNS/TCP/TLS/TTFB)
#   3. fluxos de exaustão (P1 Auth, P2 GDrive Control Plane, P3 Pubshare I/O, P5 GDrive Share)
#   4. soak / endurance + checagem de vazamentos (P6)
#   5. benchmark de banco (P4 pgbench multi-patamar + EXPLAIN)
#   6. benchmark client-side no browser (P7 Chromium) + build Vue/Vite
#   7. snapshot de CPU/memória dos containers
#
# Uso:
#   tools/performance/run_all.sh                 # modo rápido
#   tools/performance/run_all.sh --mode full     # volumes completos + soak
#   tools/performance/run_all.sh --public        # inclui URL pública configurada (NANIKA_PUBLIC_URL)
#   tools/performance/run_all.sh --skip-http --skip-lifecycle --skip-db --skip-frontend
#
# O modo público exige NANIKA_DEV_BASIC=usuario:senha (ou --basic) e NANIKA_PUBLIC_URL (ex.: https://dev.example.com).
#
# O benchmark HTTP mede o stack dev em execução. O dev compila em Debug por
# padrão; para números comparáveis a produção, suba o servidor Release isolado
# conforme tools/performance/README.md.

set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
RESULTS_DIR="$ROOT_DIR/tools/performance/results"
TIMESTAMP="$(date +%Y%m%d-%H%M%S)"
LOG_FILE="$RESULTS_DIR/run_${TIMESTAMP}.log"

MODE="quick"
PUBLIC=0
BASIC="${NANIKA_DEV_BASIC:-}"
SKIP_MICRO=0
SKIP_HTTP=0
SKIP_LIFECYCLE=0
SKIP_DB=0
SKIP_FRONTEND=0

while [[ $# -gt 0 ]]; do
    case "$1" in
        --mode) MODE="${2:?--mode exige quick ou full}"; shift 2 ;;
        --public) PUBLIC=1; shift ;;
        --basic) BASIC="${2:?--basic exige usuario:senha}"; shift 2 ;;
        --skip-micro) SKIP_MICRO=1; shift ;;
        --skip-http) SKIP_HTTP=1; shift ;;
        --skip-lifecycle) SKIP_LIFECYCLE=1; shift ;;
        --skip-db) SKIP_DB=1; shift ;;
        --skip-frontend) SKIP_FRONTEND=1; shift ;;
        -h|--help)
            sed -n '2,16p' "$0" | sed 's/^# \{0,1\}//'
            exit 0
            ;;
        *) echo "opção desconhecida: $1" >&2; exit 2 ;;
    esac
done

if [[ "$MODE" != "quick" && "$MODE" != "full" ]]; then
    echo "--mode deve ser quick ou full" >&2
    exit 2
fi
if [[ "$PUBLIC" -eq 1 && -z "$BASIC" ]]; then
    echo "modo --public exige --basic usuario:senha ou NANIKA_DEV_BASIC" >&2
    exit 2
fi

mkdir -p "$RESULTS_DIR"
exec > >(tee -a "$LOG_FILE") 2>&1

echo "============================================================"
echo " Nanika performance suite — $(date -Is)"
echo " modo=$MODE público=$PUBLIC"
echo "============================================================"

if ! curl -fsS -m 5 http://127.0.0.1:8180/health >/dev/null; then
    echo "[erro] API dev não respondeu em http://127.0.0.1:8180/health" >&2
    exit 1
fi
if ! docker ps --format '{{.Names}}' | grep -qx 'nanika_dev_api'; then
    echo "[erro] container nanika_dev_api não está rodando" >&2
    exit 1
fi

# ------------------------------------------------------------------
# 1. Microbenchmarks C++
# ------------------------------------------------------------------
if [[ "$SKIP_MICRO" -eq 0 ]]; then
    echo
    echo "--- 1/6 microbenchmarks C++ (Release, build separado) ---"
    # build-bench evita disputar o build dir do hot reload (que é Debug) e
    # reutiliza as dependências já baixadas pelo stack dev.
    docker exec nanika_dev_api sh -c '
        set -e
        cd /src/backend
        OPTS=""
        for dep in jwt_cpp cpr pqxx; do
            src="/src/backend/build/_deps/${dep}-src"
            if [ -d "$src" ]; then
                upper=$(echo "$dep" | tr "[:lower:]" "[:upper:]")
                OPTS="$OPTS -DFETCHCONTENT_SOURCE_DIR_${upper}=$src"
            fi
        done
        cmake -B build-bench -DCMAKE_BUILD_TYPE=Release -DBUILD_TESTS=OFF \
            -DBUILD_MICROBENCHMARKS=ON $OPTS >/dev/null
        cmake --build build-bench --target nanika_microbench --parallel "$(nproc)" >/dev/null
    '
    docker exec nanika_dev_api \
        /src/backend/build-bench/nanika_microbench \
        --json "/src/tools/performance/results/microbench_${TIMESTAMP}.json"
else
    echo "[skip] microbenchmarks"
fi

# ------------------------------------------------------------------
# 2. Benchmark HTTP
# ------------------------------------------------------------------
if [[ "$SKIP_HTTP" -eq 0 ]]; then
    echo
    echo "--- 2/6 benchmark HTTP direto ---"
    if [[ "$MODE" == "quick" ]]; then
        python3 "$ROOT_DIR/tools/performance/http_bench.py" --quick
    else
        python3 "$ROOT_DIR/tools/performance/http_bench.py" \
            --small-files 300 --auth-samples 12 --soak-seconds 120
    fi

    echo
    echo "--- benchmark de rede (DNS/TCP/TLS/TTFB) ---"
    python3 "$ROOT_DIR/tools/performance/network_bench.py" \
        "http://127.0.0.1:8180/health" --runs 20 \
        --json-out "$RESULTS_DIR/network_direct_${TIMESTAMP}.json"

    if [[ "$PUBLIC" -eq 1 ]]; then
        PUBLIC_URL="${NANIKA_PUBLIC_URL:?modo --public exige NANIKA_PUBLIC_URL}"
        echo
        echo "--- benchmark HTTP público (TLS + gate) ---"
        if [[ "$MODE" == "quick" ]]; then
            python3 "$ROOT_DIR/tools/performance/http_bench.py" \
                --public-base "$PUBLIC_URL" --basic "$BASIC" --quick
        else
            python3 "$ROOT_DIR/tools/performance/http_bench.py" \
                --public-base "$PUBLIC_URL" --basic "$BASIC" \
                --small-files 100 --auth-samples 8 --soak-seconds 60
        fi
        python3 "$ROOT_DIR/tools/performance/network_bench.py" \
            "${PUBLIC_URL%/}/" --basic "$BASIC" --runs 10 \
            --json-out "$RESULTS_DIR/network_public_${TIMESTAMP}.json"
    fi
else
    echo "[skip] benchmark HTTP"
fi

# ------------------------------------------------------------------
# 3. Fluxos de exaustão dedicados (P1, P2, P3, P5) e Soak/Endurance (P6)
# ------------------------------------------------------------------
if [[ "$SKIP_LIFECYCLE" -eq 0 ]]; then
    echo
    echo "--- 3/7 fluxos de exaustão dedicados (P1, P2, P3, P5) ---"
    if [[ "$MODE" == "quick" ]]; then
        python3 "$ROOT_DIR/tools/performance/auth_share_stampede_bench.py" \
            --levels 1,4,8 --requests-per-level 16 --cold-shares 8 --warm-requests 64
        python3 "$ROOT_DIR/tools/performance/gdrive_control_plane_bench.py" \
            --total-files 400 --sync-cleanup-count 100 --metadata-ops 100
        python3 "$ROOT_DIR/tools/performance/pubshare_dataplane_bench.py" \
            --video-chunks 4 --parallel-uploaders 4 --range-requests-c16 32 --range-requests-c32 32
        python3 "$ROOT_DIR/tools/performance/gdrive_public_share_bench.py" \
            --metadata-requests 200 --ringbuffer-downloads 120
        python3 "$ROOT_DIR/tools/performance/soak_endurance_bench.py" \
            --workers 8 --duration-seconds 15
    else
        python3 "$ROOT_DIR/tools/performance/auth_share_stampede_bench.py"
        python3 "$ROOT_DIR/tools/performance/gdrive_control_plane_bench.py"
        python3 "$ROOT_DIR/tools/performance/pubshare_dataplane_bench.py"
        python3 "$ROOT_DIR/tools/performance/gdrive_public_share_bench.py"
        python3 "$ROOT_DIR/tools/performance/soak_endurance_bench.py" \
            --workers 12 --duration-seconds 60
    fi
else
    echo "[skip] fluxos de exaustão e soak"
fi

# ------------------------------------------------------------------
# 4. Banco de dados (P4 — pgbench com queries reais)
# ------------------------------------------------------------------
if [[ "$SKIP_DB" -eq 0 ]]; then
    echo
    echo "--- 4/7 benchmark de banco (P4 — pgbench multi-patamar) ---"
    if [[ "$MODE" == "quick" ]]; then
        python3 "$ROOT_DIR/tools/performance/db_bench.py" \
            --tiers 2000,10000 --pending 200 --folders 20 --pubshare-items 1000 --clients 4 --seconds 3
    else
        python3 "$ROOT_DIR/tools/performance/db_bench.py" \
            --tiers 10000,50000,100000 --pending 500 --folders 100 --pubshare-items 5000 --clients 8 --seconds 5
    fi
else
    echo "[skip] benchmark de banco"
fi

# ------------------------------------------------------------------
# 5. Browser Client-Side (P7) + Build do frontend Vue/Vite
# ------------------------------------------------------------------
if [[ "$SKIP_FRONTEND" -eq 0 ]]; then
    echo
    echo "--- 5/7 exaustão client-side (P7) e build de produção do frontend ---"
    if [[ "$MODE" == "quick" ]]; then
        python3 "$ROOT_DIR/tools/performance/client_browser_bench.py" \
            --grid-files 200 --grid-folders 20 --viewer-cycles 10 --with-build
    else
        python3 "$ROOT_DIR/tools/performance/client_browser_bench.py" \
            --grid-files 500 --grid-folders 50 --viewer-cycles 50 --with-build
    fi
else
    echo "[skip] frontend/browser"
fi

# ------------------------------------------------------------------
# 4. Recursos dos containers
# ------------------------------------------------------------------
echo
echo "--- 6/6 recursos dos containers ---"
docker stats --no-stream --format \
    'table {{.Name}}\t{{.CPUPerc}}\t{{.MemUsage}}\t{{.MemPerc}}\t{{.NetIO}}\t{{.BlockIO}}' \
    nanika_dev_api nanika_dev_postgres nanika_dev_frontend || true

echo
echo "[ok] resultados em $RESULTS_DIR"
ls -1t "$RESULTS_DIR" | head -10
