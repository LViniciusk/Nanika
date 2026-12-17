# Backend Architecture

## Documentation Status

Describes the modules and flows of the C++20 server in `backend/`.

## Authoritative repository sources

- `backend/CMakeLists.txt` — server and Catch2 test suite build definition.
- `backend/src/main.cpp` — process entry point.
- `backend/src/app/bootstrap.cpp` — initialization, graceful shutdown, and pool setup.
- `backend/src/app/ApiRouter.cpp` — HTTP module route registration.
- `backend/src/app/CrowApp.hpp` — HTTP middleware and CORS configuration.
- `backend/src/app/DeploymentConfig.cpp` — environment and profile (`public` / `self-hosted`) validation.
- `backend/src/modules/` — domain modules (`auth`, `users`, `drive`, `sharing`, `google_drive`, `pubshare`, `kasumi`, `system`).
- `backend/src/infrastructure/database/` — `DatabasePool` and `DatabaseMigration`.
- `backend/src/infrastructure/storage/` — `FileChunker` and `GarbageCollector`.
- `backend/src/infrastructure/google_drive/` — Google Drive HTTP client and reconciliation.
- `backend/src/shared/http/` — HTTP utilities, JWT handling, and `JsonBuffer` serialization.

## Out of Scope

Individual HTTP payload schemas (see `docs/swagger.yaml`) and production operations (`deploy/README.md`).

---

## Startup and Middleware

1. `main.cpp` delegates to `bootstrap.cpp`, which validates `DeploymentConfig`, initializes `libsodium`/OpenSSL, and opens `DatabasePool` (`libpqxx`).
2. `DatabaseMigration` verifies schema compatibility against `backend/schema/authority.json` / `baseline.sql`.
3. `GarbageCollector` starts periodic cleanup of orphaned local artifacts and pending external deletions.
4. `CrowApp` installs middleware (per-route body limits, security headers, CORS, tracing/telemetry) and `ApiRouter` registers all module routes.

## Domain Modules (`backend/src/modules/`)

- `auth`: registration, email verification, login, Google OAuth, JWT with rotation/revocation (`sessions` / JTI).
- `users`: profile, local/external quota, trash retention, profile avatar upload/serving, and account deletion.
- `drive`: cursor-paginated catalog, folders and pinning (`FolderManager`), files and chunks (`FileManager`), trash, pending transfers, and cross-provider move engine (`storage_moves`).
- `sharing`: local E2EE public links with optional password protection and access logging.
- `google_drive`: OAuth2 linking (`drive.file`), resumable upload session creation, and synchronization.
- `pubshare`: public sharing with server-side per-block encrypted storage (`PubshareStorage`, `PubshareManager`).
- `kasumi`: vault listing and reading via Service Account (enabled in `self-hosted`).
- `system`: `/health`, `/ready` (checks PostgreSQL), and `/api/docs`.

## Storage, Performance, and Concurrency

- **Contiguous serialization:** `GET /tree` and `GET /pubshare/tree` write JSON directly into `nanika::http::JsonBuffer` without building an intermediate DOM tree.
- **Chunked I/O and short locks:** `FileChunker` and `PubshareStorage` operate on 4 MiB chunks with striped locks (`m_locks`) and reusable `thread_local` buffers; encryption and disk I/O in `PubshareManager` run outside PostgreSQL `FOR UPDATE` transactions.
