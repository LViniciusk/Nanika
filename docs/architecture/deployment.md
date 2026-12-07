# Deployment Architecture

## Documentation Status

Describes the topology defined in the Compose and Nginx files versioned in the repository.

## Authoritative repository sources

- `docker-compose.yml` — defines the `frontend`, `backend`, and `postgres-db` services.
- `Dockerfile` — multi-stage backend build running as non-root user (`10001:10001`).
- `frontend/nginx.conf` — SPA static file server and internal API forwarding.
- `frontend/docker-entrypoint.d/15-nanika-upload-origin.sh` — runtime injection of the upload origin.
- `deploy/nginx/nanika.conf` — host reverse proxy configuration.
- `deploy/cloudflared/config.yml.example` — tunnel template without direct upload routing.

## Out of Scope

Production secrets, instance TLS certificates, and the development stack (`deploy/dev/README.md`).

---

## Network and Service Topology

```mermaid
flowchart TB
    INET[Internet] -->|general traffic| CF[Cloudflare Tunnel / CDN]
    CF --> HOST[Host Nginx]
    INET -->|DNS-only upload via NANIKA_UPLOAD_ORIGIN| HOST

    HOST -->|127.0.0.1:6742| FE[Frontend Container / Nginx]
    HOST -->|127.0.0.1:8080| BE[Backend Container / Crow]
    FE -->|/backend/| BE

    BE --> PG[(Internal PostgreSQL)]
    BE --> ST[(nanika_storage volume)]
```

- **Loopback binding:** `frontend` (`127.0.0.1:6742`) and `backend` (`127.0.0.1:8080`) are not bound directly to public interfaces; the host Nginx terminates TLS and sanitizes headers (`X-Real-IP`).
- **Isolated PostgreSQL:** remains reachable only on the internal Docker network `nanika_network` (override `deploy/dev/docker-compose.test.yml` exposes `127.0.0.1:5433` only for native tests).
- **Dedicated upload origin (`NANIKA_UPLOAD_ORIGIN`):** required in both `public` and `self-hosted` profiles to route chunk uploads directly without hitting CDN proxy timeouts or size limits.

## Profiles and Limits

- **Profiles:** `NANIKA_DEPLOYMENT_MODE` sets `public` (fail-closed default) or `self-hosted` (enables optional internal modules such as Kasumi).
- **Payload limits:** Nginx enforces `client_max_body_size 16m` by default and `64m` specifically for batch folder creation (`/folders/batch-create`).
- **Execution identity:** the backend runs as `USER 10001:10001` with the `nanika_storage` Docker volume mounted at `/app/nanika_storage` (optional bind-mount override documented in `deploy/README.md`).
