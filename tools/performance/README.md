# Performance Benchmarks

Suite in `tools/performance/` to measure API latency, database load, cryptography, chunk I/O, media playback, and concurrent traffic. Local results and baselines are stored under `tools/performance/results/` and `tools/performance/baselines/` (both ignored by Git).

## Main Scripts

| Script | Scope |
| --- | --- |
| [mixed-soak/run.sh](mixed-soak/run.sh) | Isolated API, PostgreSQL, Nginx and Chromium workload with recovery and storage accounting. |
| `http_bench.py` | End-to-end API flows (`health`, `auth`, `folders`, `upload`, `download`, `share`, `trash`, `storage`, `ttfb`, `payload`, `scale`, `stress`, `rate`, `mixed`). |
| `auth_share_stampede_bench.py` | Argon2id CPU saturation (`POST /login`) and password caching on `/share/:uuid`. |
| `gdrive_control_plane_bench.py` | Batch folders, concurrent external uploads, `sync-map`, `sync-cleanup`, and Single-Flight OAuth/quota calls. |
| `gdrive_public_share_bench.py` | Load on `/share/:uuid` metadata and concurrent download limits. |
| `pubshare_dataplane_bench.py` | Multi-chunk XChaCha20-Poly1305 encrypted uploads, `Range 206`, mixed R/W load, and quota enforcement. |
| `pubshare_range_bench.py` | Byte-range reads on Pubshare and `206` digest verification. |
| `pubshare-quota.sh` | Isolated PostgreSQL baseline and candidate for 100,000 files and 1/8/32 clients. Includes cancellation and usage verification. |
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

### Batch writes and paged changes

With a native `savebox_tests` binary, run `bash tools/performance/catalog-scale/delta.sh 100000` or `bash tools/performance/catalog-scale/delta.sh 1000000`. Override `NANIKA_TEST_BINARY` and `NANIKA_TEST_IMAGE` when the matching executable and runtime are outside `backend/build` and `nanika-dev-backend:latest`. The script creates an internal Docker network, runs isolated PostgreSQL with `pg_stat_statements`, mounts only the test executable read-only and removes the containers and network on exit. No credentials or database from an installation are needed.

The hidden `[.catalog_delta]` test moves 10 or 100 items per transaction, alternates two destinations and measures contention on one account. It reports elapsed time, PostgreSQL commands per batch including transaction boundaries, and time executing the account lock command. This last value includes the cost of an uncontended acquisition. It also applies 501 and 10,000 updates in a single statement each, exercises the tree handler and checks that all changes arrive. Elapsed time includes response parsing and excludes HTTP. For the Chromium counterpart use `npm run bench:catalog-delta -- --batches` in `frontend`. That fixture measures client reconciliation independently, with synthetic JSON, no network delay and validation of every surviving reference.

### Transfer fault injection

Use a disposable PostgreSQL instance on a private Docker network and a copy of the test build. Create an empty database named `nanika_transfer_lab` and set `DB_NAME` accordingly. The three hidden Catch2 tests require explicit selection.

- Run `savebox_tests '[.disk_lab]'` in a disposable test runner with Docker option `--tmpfs /fault:rw,size=10m`. The test checks capacity and emptiness before filling it, triggers ENOSPC and resumes.
- For `savebox_tests '[.outage_lab]'`, use an additional dedicated PostgreSQL container. When stdout shows `ready-for-outage`, stop only that disposable database for three seconds and start it again. The test expects ten consecutive successful reads after a failure.
- Run `savebox_tests '[.transfer_soak]'` against a separate empty lab database for 180 seconds. It exercises upload cancellation before confirmation, completed uploads, deletion and orphan collection. Do not share this database with any service since the collector applies retention and cleanup rules.

Delete the isolated containers and their test volumes when done. The browser regression for missing IndexedDB metadata is `node benchmarks/cache-recovery-browser.mjs` in `frontend`.

## Mixed transfer and playback soak

Run from the repository root on Linux with a local Docker Engine, the frontend's Node 22 dependencies, Playwright Chromium and FFmpeg with libx264. Prepare the local backend and frontend images from the same checkout. Preload `postgres:15-alpine` and the development image that can run the `nanika_e2e_fixture` test target. No registry publication or live application credentials are needed.

```bash
export NANIKA_SOAK_API_IMAGE=nanika-soak-backend:local
export NANIKA_SOAK_WEB_IMAGE=nanika-soak-frontend:local
export NANIKA_TEST_IMAGE=nanika-dev-backend:latest
export NANIKA_SOAK_FIXTURE="$PWD/backend/build/nanika_e2e_fixture"
mkdir -p tools/performance/results
bash tools/performance/mixed-soak/run.sh 300 tools/performance/results/mixed-5m
bash tools/performance/mixed-soak/run.sh 28800 tools/performance/results/mixed-8h
```

Run each duration separately with a new output directory. The wrapper creates a private bridge, ephemeral storage, an empty database, one synthetic account and a generated MP4. It accepts no server URL or database target. The test temporarily disables connections only to its own database and restores access before retrying a confirmed upload block. It runs a Pubshare transfer and two Drive transfers every five seconds. Every third cycle opens the Vue player through Nginx, checks frame progression and seeks. Playwright navigation recreates the page while the browser process remains open.

The short profile backdates one reservation to exercise the regular five-minute janitor. At 7,800 seconds and above the reservation ages naturally. The first outage occurs after 90 seconds in both documented profiles and repeats hourly. Outputs are `samples.jsonl` and `result.json`. Review latency percentiles, process memory, browser heap, file descriptors, queue depth, storage discrepancies and final counters. Samples are taken between transfer cycles, so instantaneous peaks and maximum pool occupancy during active requests can be higher. Process crashes and unexpected HTTP errors stop the run. A short pass does not establish long-term stability.
