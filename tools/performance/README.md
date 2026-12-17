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

### Isolated catalog scale lab

Run `bash tools/performance/catalog-scale/run.sh` from the repository root with Docker and Python 3. This creates a disposable PostgreSQL 15 container with no network access and no host database volume. Allow several minutes and a few GB of temporary disk. The script prints the temporary report directory, retains JSON plans there, and stops its own container on exit.

The fixture has 10,000 folders, a chain of 1,000 levels, 10,000 files in a single folder and 5% of files in trash. The two databases contain 100,000 and 1,000,000 files. Each plan has one warmup and five measured runs. Each pgbench iteration issues five reads. Latency excludes HTTP and encryption. The lock probe uses rollback and checks that a read can proceed while a second writer waits.

For a native pool run, use an isolated Docker network shared only by the test build and a disposable database. Load the same schema and seed under the same database names. For each database, run the test binary with its standard test DB environment and `savebox_tests '[.catalog_scale]'`. This explicit test runs 8 readers and 120 queries per pool capacity. The stock suite skips this benchmark.

### Transfer fault injection

Use a disposable PostgreSQL instance on a private Docker network and a copy of the test build. Create an empty database named `nanika_transfer_lab` and set `DB_NAME` accordingly. The three hidden Catch2 tests require explicit selection.

- Run `savebox_tests '[.disk_lab]'` in a disposable test runner with Docker option `--tmpfs /fault:rw,size=10m`. The test checks capacity and emptiness before filling it, triggers ENOSPC and resumes.
- For `savebox_tests '[.outage_lab]'`, use an additional dedicated PostgreSQL container. When stdout shows `ready-for-outage`, stop only that disposable database for three seconds and start it again. The test expects ten consecutive successful reads after a failure.
- Run `savebox_tests '[.transfer_soak]'` against a separate empty lab database for 180 seconds. It exercises upload cancellation before confirmation, completed uploads, deletion and orphan collection. Do not share this database with any service since the collector applies retention and cleanup rules.

Delete the isolated containers and their test volumes when done. The browser regression for missing IndexedDB metadata is `node benchmarks/cache-recovery-browser.mjs` in `frontend`.
