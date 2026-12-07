# Performance Benchmarks

Suite in `tools/performance/` to measure API latency, database load, cryptography, chunk I/O, media playback, and concurrent traffic. Local results and baselines are stored under `tools/performance/results/` and `tools/performance/baselines/` (both ignored by Git).

## Main Scripts

| Script | Scope |
| --- | --- |
| `http_bench.py` | End-to-end API flows (`health`, `auth`, `folders`, `upload`, `download`, `share`, `trash`, `storage`, `ttfb`, `payload`, `scale`, `stress`, `rate`, `mixed`). |
| `auth_share_stampede_bench.py` | Argon2id CPU saturation (`POST /login`) and password caching on `/share/:uuid`. |
| `gdrive_control_plane_bench.py` | Batch folders, concurrent external uploads, `sync-map`, `sync-cleanup`, and Single-Flight OAuth/quota calls. |
| `gdrive_public_share_bench.py` | Load on `/share/:uuid` metadata and concurrent download limits. |
| `pubshare_dataplane_bench.py` | Multi-chunk XChaCha20-Poly1305 encrypted uploads, `Range 206`, mixed R/W load, and quota enforcement. |
| `pubshare_range_bench.py` | Byte-range reads on Pubshare and `206` digest verification. |
| `db_bench.py` | `pgbench` on synthetic catalogs and PostgreSQL probes. |
| `soak_endurance_bench.py` | Continuous soak monitoring `VmRSS`, file descriptors, and Postgres connections. |
| `client_browser_bench.py` / `.mjs` | WASM cryptography, E2EE grid rendering, and `MediaViewer` cycles in real Chromium. |
| `video_playback_bench.mjs` | First frame, seek latency, stalls, and memory usage in the player with `local` and `restricted` profiles. |
| `kasumi_real_playback_bench.cjs` | FastCDC video playback in a linked Kasumi vault. |
| `lifecycle_bench.py` | Complete multi-user lifecycles and cross-user isolation checks. |
| `network_bench.py` | DNS, TCP connect, TLS handshake, and cold-connection TTFB. |
| `frontend_bench.sh` | `vue-tsc` + `vite build` duration and bundle sizes. |
| `run_all.sh` / `cleanup_dev.sh` | Full orchestration and cleanup of synthetic benchmark users/files in dev. |

## Requirements and Quick Usage

Requires a running dev stack (`deploy/dev/dev.sh up`), Python 3.10+, Docker, and `curl`:

```bash
# Direct dev API (quick mode)
python3 tools/performance/http_bench.py --quick

# API via public proxy with Basic Auth gate
python3 tools/performance/http_bench.py \
  --public-base https://dev.example.com \
  --basic user:password --username existing_account --password 'password' --quick

# Network and PostgreSQL benchmarks
python3 tools/performance/network_bench.py https://dev.example.com/ --basic user:password --runs 20
python3 tools/performance/db_bench.py --files 10000 --pending 500 --folders 50 --clients 4 --seconds 15

# C++ microbenchmarks and frontend build
docker exec nanika_dev_api sh -c 'cd /src/backend && cmake -B build-bench -DCMAKE_BUILD_TYPE=Release -DBUILD_TESTS=OFF -DBUILD_MICROBENCHMARKS=ON && cmake --build build-bench --target nanika_microbench --parallel 4 && /src/backend/build-bench/nanika_microbench --json /src/tools/performance/results/microbench.json'
tools/performance/frontend_bench.sh --runs 2
```

## Video Benchmark and Paired Comparison

Requires Node 22, Chromium, FFmpeg (`libx264`/AAC), and Vite on port 4300 (`NANIKA_CHROMIUM_BIN` and `NANIKA_FFMPEG_BIN` override binary paths):

```bash
node tools/performance/video_playback_bench.mjs --out tools/performance/results/before.json
node tools/performance/video_playback_bench.mjs --out tools/performance/results/after.json
node tools/performance/video_playback_bench.mjs --compare \
  tools/performance/results/before.json \
  tools/performance/results/after.json \
  --out tools/performance/results/diff.json
```

Use `--runs 1 --scenario drive-google --profile local` for quick runs. When measuring the backend in a production-like configuration, build an isolated `Release` binary and clean up synthetic benchmark data afterward:

```bash
tools/performance/cleanup_dev.sh --yes
```
