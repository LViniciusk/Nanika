# Pubshare

Public sharing area accessible without an account at `/pubshare`.

## Model

- Does not use private Vaults or browser-side E2EE: content is encrypted **at rest on the backend** (`PUBSHARE_MASTER_KEY`).
- Any visitor who can reach the route can list, upload, download, and delete items; to restrict public access, guard the host in Nginx (Basic Auth or VPN).
- Storage and quota are isolated from private user accounts (`pubshare_settings`).

## Encryption and Storage

- **`PUBSHARE_MASTER_KEY`:** 32-byte Base64 key stored outside the database (without it, Pubshare starts disabled).
- **Per file:** each item receives a random FDK wrapped with `crypto_secretbox`; 4 MiB chunks (`<id>/<index>.enc`) and thumbnails (`<id>/thumb.enc`) are encrypted with XChaCha20-Poly1305.
- **Opaque paths:** uploaded filenames never become filesystem paths on disk.
- **Quota and GC:** uploads reserve quota up front; incomplete uploads are reaped after 2 hours by the GC, and disk byte writes/`stat` calls execute outside PostgreSQL `FOR UPDATE` locks.
- **Retention (`pubshare_settings.retention_days`):** `0` disables automatic cleanup; `1..3650` periodically purges expired completed files during listings or settings updates (managed by users listed in `PUBSHARE_ADMIN_USERNAMES`).

## Navigation and HTTP Security

- `/pubshare/tree` returns the complete tree serialized directly via `JsonBuffer`, enabling in-memory folder navigation and direct `/pubshare/<public_id>` links.
- **Response headers:** safe media types (images, video, audio, PDF) allow inline preview; HTML, SVG, JS, and unknown binaries are served as `application/octet-stream` with `Content-Disposition: attachment`, `X-Content-Type-Options: nosniff`, `sandbox` CSP, and `X-Robots-Tag: noindex`.

## Tests

- Frontend: `frontend/src/pages/pubshare/ui/PubsharePage.spec.ts`, `frontend/src/entities/pubshare/model/pubshare-state.spec.ts`, and `frontend/src/entities/pubshare/api/pubshare-api.spec.ts`.
- Backend: `backend/tests/integration/test_api_pubshare.cpp`.
